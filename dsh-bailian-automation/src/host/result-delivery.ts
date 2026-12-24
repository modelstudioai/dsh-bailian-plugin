import { createHash } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-api-session-controller'
import { createAssistantMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { defineDomain, domainTable, type Domain } from '@deepseek-ai/dsh-storage-domain'
import type {} from '@deepseek-ai/dsh-workspace'
import type { WorkspaceId } from '@deepseek-ai/dsh-workspace/types'
import { z } from 'zod'
import { automationIdSchema, taskText, type AutomationId, type NativePage, type NativeRun } from '../automation-types.ts'
import { AutomationError, type AutomationApi } from './automation-api.ts'

const binding = z.object({ origin: z.string(), taskId: automationIdSchema, workspaceId: z.string(), since: z.number() })
type Binding = z.infer<typeof binding>
const artifactSource = z.object({ origin: z.string(), sessionId: automationIdSchema })
const schema = defineDomain({ name: 'bailian_automation_delivery', version: 1, tables: {
  destinations: domainTable<string, Binding>(binding),
  delivered: domainTable<string, string>(z.string()),
  artifact_sources: domainTable<SessionId, z.infer<typeof artifactSource>>(artifactSource),
} })
const key = (...values: string[]) => createHash('sha256').update(JSON.stringify(values)).digest('hex')
const sessionPrefix = 'session-bailian-run-'

async function* rows<T>(load: (cursor: string) => Promise<NativePage<T>>) {
  const seen = new Set<string>()
  let cursor = ''
  for (;;) {
    const page = await load(cursor)
    yield* page.data
    if (!page.next_page) return
    if (seen.has(page.next_page)) throw new AutomationError('invalid-response')
    cursor = page.next_page
    seen.add(cursor)
  }
}

/** Materialize finished runs as DSH conversations in destinations chosen on this Host. */
export class ResultDelivery {
  private domain!: Domain<typeof schema>
  private timer?: ReturnType<typeof setTimeout>
  private pending?: Promise<void>

  constructor(private readonly ctx: Context, private readonly origin: () => string | undefined,
    private readonly api: () => AutomationApi, private readonly signal: AbortSignal) {}

  async start(): Promise<void> {
    this.domain = await this.ctx.storageDomain.open(schema)
    this.refresh()
  }

  async stop(): Promise<void> {
    clearTimeout(this.timer)
    await this.pending
    await this.domain.close()
  }

  destination(origin: string, taskId: AutomationId) {
    return {
      selected: this.domain.table('destinations').get(key(origin, taskId))?.workspaceId ?? '',
      workspaces: this.ctx.workspaceRegistry.list().map(({ id, title }) => ({ id: String(id), title })),
    }
  }

  hasArtifactSource(sessionId: SessionId, origin: string | undefined) {
    const source = this.domain.table('artifact_sources').get(sessionId)
    return !!origin && (source ? source.origin === origin : this.hasReceipt(sessionId))
  }

  private hasReceipt(sessionId: SessionId) {
    return sessionId.startsWith(sessionPrefix) && this.domain.table('delivered').get(sessionId.slice(sessionPrefix.length)) === sessionId
  }

  async artifactSource(sessionId: SessionId, api: AutomationApi, signal: AbortSignal) {
    const sources = this.domain.table('artifact_sources')
    const saved = sources.get(sessionId)
    const origin = this.origin()
    if (saved || !origin || !this.hasReceipt(sessionId)) return saved

    // A legacy transcript may be unreadable after a Host restart. Match its receipt
    // to the original cloud run without opening or rewriting the local history.
    const workspaceIds = this.ctx.workspaceRegistry.list().map(workspace => workspace.id)
    for await (const task of rows(cursor => api.catalog(cursor, signal))) {
      for await (const run of rows(cursor => api.runs(task.id, cursor, signal))) {
        signal.throwIfAborted()
        if (this.origin() !== origin) return
        if (run.deployment_id !== task.id || !run.session_id || !workspaceIds.some(workspaceId =>
          sessionId === sessionPrefix + key(origin, task.id, run.id, workspaceId))) continue
        const source = { origin, sessionId: run.session_id }
        await sources.put(sessionId, source)
        return source
      }
    }
  }

  async select(origin: string, taskId: AutomationId, workspaceId: string): Promise<void> {
    const id = key(origin, taskId)
    const destinations = this.domain.table('destinations')
    if (!workspaceId) { await destinations.delete(id); return }
    if (!this.ctx.workspaceRegistry.get(workspaceId as WorkspaceId)) throw new AutomationError('not-found')
    if (destinations.get(id)?.workspaceId !== workspaceId) {
      await destinations.put(id, { origin, taskId, workspaceId, since: Date.now() })
    }
    this.refresh()
  }

  private refresh(): void {
    if (this.pending || this.signal.aborted) return
    clearTimeout(this.timer)
    this.pending = this.collect().catch(() => {
      if (!this.signal.aborted) this.ctx.logger.warn('阿里云百炼定时任务结果同步失败，将再次尝试。')
    }).finally(() => {
      this.pending = undefined
      if (!this.signal.aborted) this.timer = setTimeout(() => this.refresh(), 10_000)
    })
  }

  private async collect(): Promise<void> {
    const origin = this.origin()
    const destinations = this.domain.table('destinations')
    const bindings = [...destinations.entries()].filter(([, binding]) => binding.origin === origin)
    if (!bindings.length) return
    const api = this.api()
    for (const [id, binding] of bindings) {
      const current = () => {
        const value = destinations.get(id)
        return !this.signal.aborted && this.origin() === origin && value?.workspaceId === binding.workspaceId && value.since === binding.since
          && !!this.ctx.workspaceRegistry.get(binding.workspaceId as WorkspaceId)
      }
      if (!current()) continue
      try {
        let cursor = ''
        const seen = new Set<string>()
        while (current()) {
          const page = await api.runs(binding.taskId, cursor, this.signal)
          for (const run of page.data) {
            if (!current()) break
            if (run.deployment_id === binding.taskId && ['succeeded', 'failed'].includes(run.status)
              && Date.parse(run.finished_at ?? '') >= binding.since) await this.deliver(api, binding, run, current)
          }
          if (!page.next_page || seen.has(page.next_page)) break
          cursor = page.next_page
          seen.add(cursor)
        }
      } catch {
        if (current()) this.ctx.logger.warn('阿里云百炼定时任务结果同步失败，将再次尝试。')
      }
    }
  }

  private async deliver(api: AutomationApi, binding: Binding, run: NativeRun, current: () => boolean): Promise<void> {
    const id = key(binding.origin, binding.taskId, run.id, binding.workspaceId)
    const receipts = this.domain.table('delivered')
    const sources = this.domain.table('artifact_sources')
    const delivered = receipts.get(id) as SessionId | undefined
    if (delivered) {
      // Earlier bundles stored only the receipt. Restore the link when the run is polled again.
      if (run.session_id && !sources.get(delivered) && current()) {
        await sources.put(delivered, { origin: binding.origin, sessionId: run.session_id })
      }
      return
    }
    const task = await api.detail(binding.taskId, this.signal)
    const excerpts: string[] = []
    if (run.session_id) {
      let cursor = ''
      const seen = new Set<string>()
      while (current()) {
        const page = await api.events(run.session_id, cursor, this.signal)
        excerpts.push(...page.data.filter(event => event.type === 'message' && event.role === 'assistant' && event.text).map(event => event.text))
        if (!page.next_page || seen.has(page.next_page)) break
        cursor = page.next_page
        seen.add(cursor)
      }
    }
    if (!current()) return
    const workspaceId = binding.workspaceId as WorkspaceId
    const requested = `${sessionPrefix}${id}` as SessionId
    const workspace = this.ctx.workspaceRegistry.get(workspaceId)!
    const sessionId = workspace.sessionIds.includes(requested) ? requested
      : (await this.ctx.sessionController.create({ workspaceId, sessionId: requested })).sessionId
    const resolved = await this.ctx.sessionController.resolveAgent(sessionId)
    if ('error' in resolved) throw new AutomationError('request')
    await resolved.agent.runMaintenance(async () => {
      if (!current()) return
      if (run.session_id) await sources.put(sessionId, { origin: binding.origin, sessionId: run.session_id })
      const session = resolved.agent.session
      if (!session.deriveMessages().length) {
        if (!current()) return
        const title = `${task.name.trim().slice(0, 55)} · 云端任务结果`
        await this.ctx.sessionController.rename({ sessionId, title })
        if (!current()) return
        const status = run.status === 'succeeded' ? '已成功' : '已失败'
        const summary = `云端定时任务 · ${status} · ${run.finished_at}\n\n运行 ID：${run.id}\n\n${excerpts.join('\n\n') || '此次运行没有助手文本。'}`
        const turn = 1
        session.append('turn/start', { turn })
        session.append('user/message', createUserMessage({ content: [{ type: 'text', text: taskText(task) ?? task.name }],
          source: { kind: 'user' },
        }), { surfaceOp: 'append' })
        session.append('step/start', { turn, step: 1 })
        session.append('assistant/message', { turn, step: 1, stream: [], message: createAssistantMessage({
          content: [{ type: 'text', text: summary }], source: { provider: 'bailian-automation', model: 'cloud-task-result' },
        }) }, { surfaceOp: 'append' })
        session.append('step/end', { turn, step: 1 })
        session.append('turn/end', { turn, reason: { kind: 'completed' } })
      }
      await receipts.put(id, sessionId)
    })
  }
}
