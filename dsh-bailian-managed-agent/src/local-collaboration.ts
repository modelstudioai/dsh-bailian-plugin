import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-agent-default-model'
import type {} from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-workspace'
import { brandString } from '@deepseek-ai/dsh-brand'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { WorkspaceId } from '@deepseek-ai/dsh-workspace/types'
import type { ToolDeclaration } from './agents-api.ts'
import { cloudRoute } from './modes.ts'

const taskLimit = 6000
const contextLimit = 20000
const outputLimit = 12000

function restrictToText(tools: Context['tools']): ((agent: Agent) => void) | undefined {
  const denial = '此协作仅处理已确认的文本。'
  tools.restrict({ allow: [] })
  tools.guard(() => denial)
  if ('setRoot' in tools && typeof tools.setRoot === 'function') {
    // DSH 0.2.3-alpha.4 includes scoped registrations in the root automatically.
    // Keep this agent's root empty even when the host contributes more tools.
    tools.setRoot({
      include: () => () => {},
      register() { throw new Error(denial) },
      get: () => undefined,
      getAll: () => [],
    })
  } else if ('setExecutor' in tools && typeof tools.setExecutor === 'function') {
    tools.setExecutor({
      describe: () => ({ schemas: [] }),
      async execute() { throw new Error(denial) },
    })
  } else if ('presentAs' in tools && typeof tools.presentAs === 'function'
    && 'schemas' in tools && typeof tools.schemas === 'function') {
    // DSH 0.2.1 has no executor override. Native mode hides the code transport.
    // The allowlist only masks inherited tools, so check after all setup has run.
    tools.presentAs('native')
    const schemas = tools.schemas.bind(tools)
    return agent => {
      if (schemas(agent).length !== 0) throw new Error(denial)
    }
  } else {
    throw new Error('当前 DSH 无法为本地协作禁用工具。')
  }
  return undefined
}

export const localCollaborationTool: ToolDeclaration = {
  type: 'function', name: 'delegate_to_local_agent',
  description: 'Delegate a bounded text analysis, planning or drafting task to the user’s DSH Agent only when the user asks for local collaboration. The user reviews the task and any returned text.',
  parameters: { type: 'object', properties: { task: { type: 'string', maxLength: taskLimit } }, required: ['task'], additionalProperties: false },
}

export type CollaborationResult = { success: true; output: string } | { success: false; error: string }
export type CollaborationView = {
  id: string; task: string; state: 'pending' | 'running' | 'review'; error?: string; result?: string;
  workspaces: { id: string; title: string }[]
}

type Pending = Omit<CollaborationView, 'workspaces'> & {
  origin: string; signal: AbortSignal; settle(result: CollaborationResult): void; cancel(): void
}

export class LocalCollaboration {
  private readonly pending = new Map<SessionId, Pending>()
  private readonly approved = new Map<string, { origin: string; result: CollaborationResult; expires: number }>()
  private readonly textAgents = new WeakSet<Agent>()

  constructor(private readonly ctx: Context, private readonly origin: () => string | undefined,
    private readonly cloudWorkspace: () => WorkspaceId | undefined) {}

  isTextAgent(agent: Agent) { return this.textAgents.has(agent) }

  async request(sessionId: SessionId, origin: string, idempotencyKey: string, args: object, signal: AbortSignal): Promise<CollaborationResult> {
    signal.throwIfAborted()
    const task = 'task' in args && typeof args.task === 'string' ? args.task.trim() : ''
    if (!task || task.length > taskLimit || Object.keys(args).length !== 1) return { success: false, error: '无效的本地协作任务。' }
    if (origin !== this.origin() || this.pending.has(sessionId)) return { success: false, error: '无法打开本地协作请求。' }
    for (const [key, previous] of this.approved) if (previous.expires <= Date.now()) this.approved.delete(key)
    const previous = this.approved.get(idempotencyKey)
    if (previous?.origin === origin) return previous.result
    const reply = Promise.withResolvers<CollaborationResult>()
    const controller = new AbortController()
    const localSignal = AbortSignal.any([signal, controller.signal])
    const request: Pending = { id: randomUUID(), task, state: 'pending', signal: localSignal, origin,
      cancel: () => controller.abort(new Error('本地协作所属的工作空间已切换或关闭。')),
      settle: result => {
        this.approved.set(idempotencyKey, { origin, result, expires: Date.now() + 30 * 60_000 })
        if (this.approved.size > 64) this.approved.delete(this.approved.keys().next().value!)
        reply.resolve(result)
      },
    }
    this.pending.set(sessionId, request)
    const abort = () => reply.reject(localSignal.reason)
    localSignal.addEventListener('abort', abort, { once: true })
    try { return await reply.promise }
    finally {
      localSignal.removeEventListener('abort', abort)
      if (this.pending.get(sessionId) === request) this.pending.delete(sessionId)
    }
  }

  view(sessionId: SessionId): CollaborationView | null {
    const request = this.pending.get(sessionId)
    if (!request || request.signal.aborted || request.origin !== this.origin()) return null
    const { id, task, state, result, error } = request
    return { id, task, state, ...(result ? { result } : {}), ...(error ? { error } : {}),
      workspaces: this.ctx.workspaceRegistry.list().filter(item => item.id !== this.cloudWorkspace()).map(({ id, title }) => ({ id, title })),
    }
  }

  decide(sessionId: SessionId, requestId: string, action: string, workspaceId: string, context: string): void {
    const request = this.pending.get(sessionId)
    if (!request || request.id !== requestId || request.signal.aborted || request.origin !== this.origin()) {
      throw new Error('本地协作请求已结束。')
    }
    if (action === 'decline' && request.state !== 'running') {
      request.settle({ success: false, error: '用户未批准向云端回传本地协作结果。' })
      return
    }
    if (action === 'share' && request.state === 'review' && request.result) {
      request.settle({ success: true, output: request.result })
      return
    }
    if (action !== 'run' || request.state !== 'pending' || typeof context !== 'string' || context.length > contextLimit
      || typeof workspaceId !== 'string' || workspaceId === this.cloudWorkspace()) throw new Error('无效的本地协作操作。')
    const workspace = this.ctx.workspaceRegistry.get(workspaceId as WorkspaceId)
    const model = this.ctx.agentDefaultModel.currentSelection()
    if (!workspace) throw new Error('请选择可用的本地工作区。')
    if (!model || model.provider === cloudRoute) throw new Error('请先配置 DSH 默认对话模型。')
    request.state = 'running'
    request.error = undefined
    void this.run(sessionId, request, workspace.path, model, context.trim())
  }

  dispose() {
    for (const request of this.pending.values()) request.cancel()
    this.approved.clear()
  }

  refreshAccount() {
    const origin = this.origin()
    for (const request of this.pending.values()) if (request.origin !== origin) request.cancel()
    for (const [key, previous] of this.approved) if (previous.origin !== origin) this.approved.delete(key)
  }

  private async run(parentSession: SessionId, request: Pending, cwd: string, model: { provider: string; model: string }, context: string) {
    const signal = AbortSignal.any([request.signal, AbortSignal.timeout(120_000)])
    try {
      let verifyTools: ReturnType<typeof restrictToText>
      const handle = await this.ctx.agents.create({
        sessionId: brandString<SessionId>('session-bailian-collaboration-' + randomUUID()),
        meta: { cwd, parentSession, origin: 'subagent' },
        agentOptions: { provider: model.provider, model: model.model, maxTokens: 2048 },
        signal,
        setup: (scope, agent) => {
          this.textAgents.add(agent)
          verifyTools = restrictToText(scope.tools)
        },
      })
      const { agent } = handle
      const abort = () => agent.cancel({ kind: 'user' })
      signal.addEventListener('abort', abort, { once: true })
      try {
        signal.throwIfAborted()
        verifyTools?.(agent)
        agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text:
          '处理以下经用户确认的文本任务。使用已提供的材料，交付可供用户审阅的文本。\n\n任务\n' + request.task
          + (context ? '\n\n用户补充的材料\n' + context : ''),
        }] }))
        await agent.whenIdle()
        signal.throwIfAborted()
        const messages = agent.session.deriveMessages()
        const assistant = messages.findLast(message => message.role === 'assistant')
        const response = assistant?.content.flatMap(block => block.type === 'text' ? [block.text] : []).join('\n').trim()
        if (!response) throw new Error('本地 Agent 没有返回可审阅文本。')
        request.result = response.slice(0, outputLimit)
        request.state = 'review'
      } finally {
        signal.removeEventListener('abort', abort)
        await handle.dispose()
      }
    } catch {
      if (!request.signal.aborted && this.pending.get(parentSession) === request) {
        request.state = 'pending'
        request.error = signal.aborted ? '本地 Agent 等待超时，可以重试。' : '本地 Agent 未能完成，请检查 DSH 默认模型后重试。'
      }
    }
  }
}
