import { createHash } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'
import { brandString } from '@deepseek-ai/dsh-brand'
import { LlmAdapter, resolveRetryPolicy } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, RequestMessage, StreamChunk, ToolCallId, ToolResultMessage } from '@deepseek-ai/dsh-llm'
import { AgentsApi } from './agents-api.ts'
import type { HostedSession, MessagePart, ToolDeclaration } from './agents-api.ts'
import type { RemoteCloudSession } from './environment.ts'
import { cloudRoute, localRoute } from './modes.ts'
import { parseLoop, type RuntimeCloudLoop } from './loop.ts'
import { readText, type TraceEntry } from './trace.ts'
import { isFinalMessage, TurnEvents, type OutputDelta } from './turn-events.ts'
import { localCollaborationTool, type LocalCollaboration } from './local-collaboration.ts'

export { cloudRoute, localRoute } from './modes.ts'
const names = { [cloudRoute]: '阿里云百炼 Agents API · 云端对话', [localRoute]: '阿里云百炼 Agents API · 本地工具' }
type Route = keyof typeof names
type Account = { apiHost: { get(): string | undefined }; apiKey: { get(): Promise<string | undefined> } }
type Owner = NonNullable<GenerateOptions['sessionId']>
type Checkpoint = {
  version: 1
  owner: string
  origin: string
  fingerprint: string
  session: string
  environmentId?: string
  skillCatalog?: string
  turn: string
  calls: string[]
  items: string[]
  delivered: string[]
}

const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const text = (message: RequestMessage) => message.content.flatMap(block => block.type === 'text' ? [block.text] : []).join('\n')
const skillCatalog = (message: RequestMessage) => message.role === 'user' && String(message.source?.kind) === 'skill-catalog'
const skillInvocation = (message: RequestMessage) => message.role === 'user' && String(message.source?.kind) === 'skill-invocation'
const user = (message: RequestMessage) => message.role === 'user'
  && !['runtime-context', 'model-selection'].includes(String(message.source?.kind))
  && !skillCatalog(message) && !skillInvocation(message)
const inputText = (value: string): MessagePart => ({ type: 'input_text', text: value })
const inputId = (message: RequestMessage) => hash(message.id ?? text(message))
const terminal = (status: string) => ['completed', 'failed', 'cancelled'].includes(status)
const unsuccessful = (status: string) => status === 'failed' || status === 'cancelled'
const cloudTurnMinutes = 30
const toolName = /^[a-zA-Z0-9_-]{1,64}$/
const maxToolDescriptionBytes = 1024

function toolDescription(description: string | undefined, name: string): string {
  const text = description?.trim() ? description : name
  const bytes = Buffer.from(text)
  if (bytes.length <= maxToolDescriptionBytes) return text
  let end = maxToolDescriptionBytes
  // Back up to a UTF-8 character boundary before decoding the prefix.
  while ((bytes[end] & 0xc0) === 0x80) end--
  return bytes.subarray(0, end).toString('utf8')
}

const environmentOf = (session: HostedSession | undefined) =>
  session?.environment?.type === 'openai_hosted' && typeof session.environment.id === 'string' && session.environment.id
    ? session.environment.id : undefined

function readCheckpoint(replay: unknown): Checkpoint | undefined {
  if (!replay || typeof replay !== 'object' || !('response' in replay)
    || !replay.response || typeof replay.response !== 'object') return
  const state = replay.response as Partial<Checkpoint>
  if (state.version === 1 && typeof state.owner === 'string' && typeof state.origin === 'string'
    && typeof state.session === 'string' && typeof state.turn === 'string' && typeof state.fingerprint === 'string'
    && (state.environmentId === undefined || typeof state.environmentId === 'string')
    && (state.skillCatalog === undefined || typeof state.skillCatalog === 'string')
    && Array.isArray(state.calls) && state.calls.every(id => typeof id === 'string')
    && Array.isArray(state.items) && state.items.every(id => typeof id === 'string')
    && Array.isArray(state.delivered) && state.delivered.every(id => typeof id === 'string')) return state as Checkpoint
}

export class AgentsAdapter extends LlmAdapter {
  private readonly active = new Set<string>()

  constructor(
    private readonly account: Account,
    private readonly routes: () => readonly Route[],
    private readonly models: readonly string[],
    private readonly localTools: readonly string[],
    private readonly cloudLoop: (owner: Owner | undefined, origin: string) => RuntimeCloudLoop = () => ({}),
    private readonly registeredMcpTools: (sessionId: NonNullable<GenerateOptions['sessionId']>) => readonly string[] = () => [],
    private readonly traceSink: (sessionId: NonNullable<GenerateOptions['sessionId']>) => ((entry: TraceEntry) => void) | undefined = () => undefined,
    private readonly recordSession?: (owner: Owner, remote: RemoteCloudSession, environmentId: string | undefined) => void | Promise<void>,
    private readonly localCollaboration?: LocalCollaboration,
  ) { super() }

  override providerInfo(provider: Route) {
    return { id: provider, name: names[provider] ?? provider }
  }

  override providerRetryPolicy() {
    return resolveRetryPolicy({ mode: 'normal', maxRetries: 0 }, '阿里云百炼 Agents API')
  }

  override async resolveModel(provider: Route, model: string) {
    if (!this.routes().includes(provider) || !this.models.includes(model)) throw new Error('所选对话模式或模型未启用')
    return { provider, id: model, name: model, inputModalities: ['text'] as const }
  }

  override async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    const provider = options.provider as Route
    await this.resolveModel(provider, options.model)
    const origin = this.account.apiHost.get()
    const key = await this.account.apiKey.get()
    if (!origin || !key || origin !== this.account.apiHost.get()) throw new Error('请检查 DSH 设置中的阿里云百炼 Workspace ID 和 API Key')
    const owner = options.purpose ? undefined : options.sessionId
    if (owner && this.active.has(owner)) throw new Error('此 DSH 会话已有进行中的云端请求')
    if (owner) this.active.add(owner)
    try {
      const loop = provider === cloudRoute ? this.cloudLoop(owner, origin) : {}
      const model = loop.cloudModel || options.model
      if (!this.models.includes(model)) throw new Error('此模型不受阿里云百炼 Agents API 支持，请重新选择。')
      yield* this.run({ ...options, model }, new AgentsApi(origin, key), origin, owner, loop)
    } finally {
      if (owner) this.active.delete(owner)
    }
  }

  private async *run(options: GenerateOptions, api: AgentsApi, origin: string, owner: Owner | undefined, loop: RuntimeCloudLoop): AsyncIterable<StreamChunk> {
    const interactive = !options.purpose
    const cloud = options.provider === cloudRoute && interactive
    const local = options.provider === localRoute && interactive
    const trace = cloud && options.sessionId !== undefined ? this.traceSink(options.sessionId) : undefined
    const live = new TurnEvents(cloud, trace)
    const timeout = AbortSignal.timeout((cloud ? cloudTurnMinutes : 5) * 60_000)
    const signal = live.signal(options.signal ? AbortSignal.any([options.signal, timeout]) : timeout)
    const messages = options.messages
    const instructions = options.provider === cloudRoute
      ? loop.cloudInstructions || '你是阿里云百炼云端对话助手。请根据对话内容直接回答。你无法访问用户的本地工作区或运行本地工具。'
      : [options.system, ...messages.filter(message => message.role === 'system').map(text)].filter(Boolean).join('\n\n')
    const tools: ToolDeclaration[] = []
    if (local) {
      const allowed = new Set(this.localTools)
      if (options.sessionId !== undefined) {
        for (const name of this.registeredMcpTools(options.sessionId)) allowed.add(name)
      }
      for (const { name, description, parameters } of options.tools ?? []) {
        if (allowed.has(name) && toolName.test(name)) tools.push({ type: 'function', name, description: toolDescription(description, name), parameters })
      }
    }
    const reasoning = {
      ...(loop.cloudEffort ? { effort: loop.cloudEffort } : {}),
      ...(loop.cloudSummary ? { summary: loop.cloudSummary } : {}),
    }
    const advanced = parseLoop(loop)
    const catalog = local && tools.some(tool => tool.name === 'skill') ? messages.findLast(skillCatalog) : undefined
    const catalogBody = catalog === undefined ? '' : text(catalog)
    const catalogHash = catalogBody ? hash(catalogBody) : undefined
    const agentId = loop.cloudAgentId?.trim()
    const collaboration = cloud && owner && !agentId && loop.localCollaboration ? this.localCollaboration : undefined
    const agent = {
      ...(!agentId || loop.cloudModel ? { model: options.model } : {}),
      ...(!agentId || loop.cloudInstructions ? { instructions } : {}),
      ...(!agentId ? { tools, multi_agent: { enabled: false } } : {}),
      ...(Object.keys(reasoning).length ? { reasoning } : {}),
      ...advanced.agent,
    }
    if (collaboration) {
      const configured = (agent.tools ?? []) as { type?: string; name?: string }[]
      agent.tools = [...configured.filter(tool => tool?.name !== localCollaborationTool.name), localCollaborationTool]
    }
    const payload = {
      stream: false, ...advanced.session, environment: advanced.environment,
      ...(agentId ? { agent_id: agentId } : {}),
      ...(Object.keys(agent).length ? { agent } : {}),
    }
    const fingerprint = !agentId && !Object.keys(advanced.agent).length && !Object.keys(advanced.session).length
      && advanced.environment.type === 'none'
      ? hash([options.provider, options.model, instructions, agent.tools, ...(agent.reasoning ? [reasoning] : [])])
      : hash([options.provider, payload, ...(loop.sandboxRevision ? [loop.sandboxRevision] : [])])
    const last = messages.findLastIndex(message => message.role === 'assistant')
    const assistant = messages[last]
    const previous = owner && assistant?.role === 'assistant' && assistant.source.provider === options.provider
      ? readCheckpoint(assistant.source.replayState)
      : undefined
    const bound = previous && previous.owner === owner && previous.origin === origin ? previous : undefined
    const tail = messages.slice(last + 1)
    const pending = bound?.calls.length ? bound : undefined
    const continuing = pending && !tail.some(user) ? pending : undefined
    const remote = cloud && loop.remote?.origin === origin ? loop.remote : undefined
    const saved = remote?.fingerprint === fingerprint ? remote : undefined
    let session: string | undefined
    let turn: string | undefined
    let environmentId: string | undefined
    let submission: RemoteCloudSession['submission']
    let sentCatalog = continuing?.skillCatalog
    let baseline: string | undefined
    const submitted = new Set<string>(continuing?.delivered)
    const items = new Set<string>(continuing?.items)
    let index = 0
    const streamed = new Map<string, { index: number; type: OutputDelta['type']; text: string }>()
    const emit = function* ({ id, type, text }: OutputDelta): Iterable<StreamChunk> {
      let block = streamed.get(id)
      if (!block) {
        block = { index: index++, type, text: '' }
        streamed.set(id, block)
        yield { type: 'block-start', index: block.index, blockType: type }
      }
      block.text += text
      yield { type: type === 'text' ? 'text-delta' : 'reasoning-delta', index: block.index, text }
    }
    const flush = function* (): Iterable<StreamChunk> {
      for (const delta of live.drain()) if (!items.has(delta.id)) yield* emit(delta)
    }
    const wait = <T>(operation: Promise<T>) => live.until(operation, flush, signal)
    const remember = async () => {
      if (owner && cloud && session && this.recordSession) {
        await this.recordSession(owner, {
          sessionId: session, origin, fingerprint, submission, environmentType: advanced.environment.type,
        }, environmentId)
      }
    }
    let finished = false
    let admitted = false
    try {
      if (continuing) {
        session = continuing.session
        turn = continuing.turn
        const current = await api.latestTurn(session, signal)
        if (current?.id !== turn) throw new Error('云端轮次已改变，无法回传本地工具结果')
        admitted = !terminal(current.status)
        live.select(turn)
        if (admitted && interactive) await live.subscribe(api, session, signal)
        const results = new Map(tail.flatMap(message => message.role === 'tool' ? [[message.toolCallId, message] as const] : []))
        for (const call of continuing.calls) {
          const result = results.get(nativeId(turn, call))
          if (!result) throw new Error('缺少 DSH 本地工具结果')
          if (admitted) yield* wait(api.result(session, turn, call, toolResult(result), hash([session, turn, call]), signal))
          submitted.add(call)
        }
      } else {
        const reusable = !pending && bound?.fingerprint === fingerprint
          && (!remote || remote.sessionId === bound.session) ? bound : undefined
        let current = tail.filter(user)
        const firstPrompt = current[0]
        if (!firstPrompt) throw new Error('没有可提交给阿里云百炼的用户消息')
        if (current.some(message => message.content.some(block => block.type === 'image' || block.type === 'file'))) {
          throw new Error('阿里云百炼对话模式当前仅支持文本消息')
        }
        let input = tail.filter(message => user(message) || (local && skillInvocation(message))).map(text).filter(Boolean).map(inputText)
        if (!input.length) throw new Error('请输入文本消息')
        if (catalogHash && catalogHash !== reusable?.skillCatalog) input.unshift(inputText(catalogBody))
        sentCatalog = catalogHash ?? reusable?.skillCatalog
        if (pending) {
          const latest = await api.latestTurn(pending.session, signal)
          if (latest?.id === pending.turn && !terminal(latest.status)) {
            await api.cancel(pending.session, hash([pending.session, pending.turn, 'cancel']), signal)
          }
        }
        if (reusable || saved) {
          session = saved?.sessionId ?? reusable!.session
          environmentId = reusable?.environmentId ?? loop.boundSandbox?.id
          let latest = await api.latestTurn(session, signal)
          if (cloud && !latest) {
            const deadline = Date.now() + 30_000
            while (!latest && Date.now() < deadline) {
              await sleep(500, undefined, { signal })
              latest = await api.latestTurn(session, signal)
            }
          }
          if (!latest || (!cloud && (latest.id !== reusable?.turn || !terminal(latest.status)))) {
            throw new Error('阿里云百炼会话仍有未确认的轮次')
          }
          const lastPrompt = current.at(-1)!
          const lastInputId = inputId(lastPrompt)
          const previousSubmission = saved?.submission
          const accepted = previousSubmission && latest.id !== previousSubmission.baseline
          if (accepted && previousSubmission.inputId === lastInputId && !unsuccessful(latest.status)) {
            turn = latest.id
            submission = previousSubmission
            live.select(turn)
            if (!terminal(latest.status)) await live.subscribe(api, session, signal)
            admitted = true
          } else {
            while (cloud && !terminal(latest.status)) {
              await sleep(500, undefined, { signal })
              const refreshed = await api.latestTurn(session, signal)
              if (refreshed) latest = refreshed
            }
            if (cloud && latest.id !== reusable?.turn && latest.id !== previousSubmission?.baseline) {
              const acceptedIndex = previousSubmission ? current.findIndex(message => inputId(message) === previousSubmission.inputId) : -1
              current = acceptedIndex >= 0 && acceptedIndex < current.length - 1 ? current.slice(acceptedIndex + 1) : [lastPrompt]
              input = current.map(text).filter(Boolean).map(inputText)
              if (!input.length) throw new Error('请输入文本消息')
            }
            baseline = latest.id
            submission = { inputId: lastInputId, baseline }
            if (interactive) await live.subscribe(api, session, signal, baseline)
            if (cloud) yield* wait(remember())
            admitted = true
            yield* wait(api.send(session, input, hash([session, baseline, current.map(message => message.id ?? text(message)), input]), signal))
          }
        } else {
          const history = messages.slice(0, messages.indexOf(firstPrompt)).flatMap(message => {
            const value = text(message)
            return (user(message) || message.role === 'assistant') && value ? [{ role: message.role, text: value }] : []
          })
          if (history.length) input.unshift(inputText('此前的会话记录：\n' + JSON.stringify(history)))
          let environment = advanced.environment
          if (loop.boundSandbox?.type === 'openai_hosted') {
            const id = loop.boundSandbox.id ?? bound?.environmentId
            if (!id) throw new Error('当前对话的沙箱 ID 尚未确认。请稍后重试或新开对话。')
            environment = { type: 'openai_hosted', environment_id: id }
          } else if (!options.purpose && environment.type === 'openai_hosted' && !loop.cloudEnvironmentId?.trim()) {
            const initial = await api.createEnvironment(environment, advanced.session.vault_ids, signal)
            await api.waitForEnvironment(initial.id, initial.status, signal)
            environment = { type: 'openai_hosted', environment_id: initial.id }
          }
          const created = await api.create(
            { ...payload, environment, stream: interactive }, input, signal,
          )
          session = created.session.id
          if (!session) throw new Error('阿里云百炼未返回会话 ID')
          admitted = true
          if (created.events) live.observe(created.events, session)
          else if (interactive) void live.subscribe(api, session, signal).catch(() => {})
          environmentId = environmentOf(created.session) ?? environment.environment_id
          submission = { inputId: inputId(current.at(-1)!) }
          if (cloud) yield* wait(remember())
        }
      }

      const visibilityDeadline = Date.now() + (advanced.environment.type === 'openai_hosted' ? 240_000 : 30_000)
      let completedAt: number | undefined
      for (;;) {
        signal.throwIfAborted()
        const current = yield* wait(api.latestTurn(session, signal))
        if (current && current.id !== baseline) {
          if (turn && current.id !== turn) throw new Error('云端轮次已改变')
          turn = current.id
          live.select(turn)
          yield* flush()
          if (unsuccessful(current.status)) {
            finished = true
            const summary = current.status === 'failed' ? '阿里云百炼轮次执行失败' : '阿里云百炼轮次已取消'
            throw new Error(api.failure(summary, { error: current.error ?? live.error }))
          }
          const completed = current.status === 'completed'
          const remote = completed ? undefined : yield* wait(api.session(session, signal))
          environmentId ??= environmentOf(remote)
          const actions = remote?.status === 'requires_action'
            ? (remote.required_actions ?? []).filter(action => action.turn_id === turn && !submitted.has(action.call_id))
            : []
          if (collaboration && owner && actions.length > 0) {
            for (const action of actions) {
              if (!action.call_id || submitted.has(action.call_id) || (action.type && action.type !== 'function_call')
                || action.name !== localCollaborationTool.name || !action.arguments || typeof action.arguments !== 'object'
                || Array.isArray(action.arguments)) throw new Error('阿里云百炼请求了未声明或无效的本地协作。')
              const idempotencyKey = hash([session, turn, action.call_id])
              const result = yield* wait(collaboration.request(owner, origin, idempotencyKey, action.arguments, signal))
              signal.throwIfAborted()
              if (origin !== this.account.apiHost.get()) throw new Error('阿里云百炼工作空间已切换，请重试。')
              yield* wait(api.result(session, turn, action.call_id, result, idempotencyKey, signal))
              submitted.add(action.call_id)
            }
            continue
          }
          if (completed || actions.length > 0) {
            const rows = (yield* wait(api.items(session, signal))).filter(item => item.turn_id === turn && !items.has(item.id))
            const responses = rows.flatMap((row): (OutputDelta & { final: boolean })[] => {
              if (interactive && !cloud && row.type === 'reasoning') {
                const text = readText(row.summary, 'summary_text', '\n\n')
                return text ? [{ id: row.id, type: 'reasoning', text, final: false }] : []
              }
              if (row.type !== 'message' || row.role !== 'assistant' || row.status !== 'completed') return []
              const final = isFinalMessage(row.phase)
              const text = readText(row.content, 'output_text')
              return text && (!cloud || final) ? [{ id: row.id, type: 'text', text, final }] : []
            })
            if (!completed || responses.some(response => response.final)) {
              if (owner && this.recordSession && cloud && advanced.environment.type === 'openai_hosted') {
                if (!environmentId && completed) {
                  environmentId = environmentOf(yield* wait(api.session(session, signal).catch(() => undefined)))
                  signal.throwIfAborted()
                }
                if (environmentId) yield* wait(remember())
              }
              const calls = new Set<string>()
              for (const action of actions) {
                if (!action.call_id || calls.has(action.call_id) || (action.type && action.type !== 'function_call')
                  || !tools.some(tool => tool.name === action.name)
                  || !action.arguments || typeof action.arguments !== 'object' || Array.isArray(action.arguments)) {
                  throw new Error('阿里云百炼请求了未声明或无效的本地工具')
                }
                calls.add(action.call_id)
              }
              yield* flush()
              for (const [order, row] of rows.entries()) live.trace?.item(row, true, order)
              for (const { id, type, text } of responses) {
                items.add(id)
                const prior = streamed.get(id)?.text
                if (prior === undefined || text.startsWith(prior)) {
                  const remaining = text.slice(prior?.length ?? 0)
                  if (remaining) yield* emit({ id, type, text: remaining })
                }
                yield { type: 'block-end', index: streamed.get(id)!.index, block: { type, text } }
              }
              for (const [id, block] of streamed) {
                if (items.has(id)) continue
                items.add(id)
                yield { type: 'block-end', index: block.index, block: { type: block.type, text: block.text } }
              }
              for (const action of actions) {
                const id = nativeId(turn, action.call_id)
                const block = { type: 'tool-call' as const, id, name: action.name, arguments: JSON.stringify(action.arguments) }
                yield { type: 'block-start', index, blockType: 'tool-call' }
                yield { type: 'tool-call-delta', index, id, name: block.name, argumentsDelta: block.arguments }
                yield { type: 'block-end', index: index++, block }
              }
              finished = true
              yield {
                type: 'finish',
                reason: completed ? { kind: 'stop' } : { kind: 'tool-calls' },
                replayState: owner ? { response: {
                  version: 1, owner, origin, fingerprint: continuing?.fingerprint ?? fingerprint,
                  session, turn, ...(environmentId ? { environmentId } : {}), ...(sentCatalog ? { skillCatalog: sentCatalog } : {}),
                  calls: [...calls], items: [...items], delivered: [...submitted],
                } satisfies Checkpoint } : undefined,
              }
              return
            }
            completedAt ??= Date.now()
            if (Date.now() - completedAt >= 30_000) throw new Error('云端轮次已结束，最终回复尚未可读')
          }
        } else if (Date.now() >= visibilityDeadline) {
          throw new Error('阿里云百炼尚未返回可关联的轮次')
        }
        yield* wait(sleep(500, undefined, { signal }))
      }
    } catch (error) {
      if (!cloud || options.signal?.aborted) throw error
      const message = timeout.aborted
        ? `本地已等待阿里云百炼云端对话 ${cloudTurnMinutes} 分钟。重试同一条消息可继续等待原轮次。`
        : error instanceof Error && error.name === 'TimeoutError' ? '请求阿里云百炼云端接口超时，可在当前会话重试。' : error instanceof Error ? error.message : String(error)
      throw new Error([message, session && `会话 ID ${session}`, turn && `轮次 ID ${turn}`].filter(Boolean).join(' · '), { cause: error })
    } finally {
      live.stop()
      if (session && admitted && !finished && (!cloud || options.signal?.aborted)) {
        const stop = AbortSignal.timeout(5_000)
        try {
          const current = await api.latestTurn(session, stop)
          if (current && current.id !== baseline && (!turn || turn === current.id) && !terminal(current.status)) {
            await api.cancel(session, hash([session, current.id, 'cancel']), stop)
          }
        } catch { /* Preserve the original request error. */ }
      }
    }
  }
}

function nativeId(turn: string, call: string): ToolCallId {
  return brandString<ToolCallId>(encodeURIComponent(turn) + ':' + encodeURIComponent(call))
}

function toolResult(message: ToolResultMessage) {
  const output = text(message) || '(工具没有文本输出)'
  return message.isError ? { success: false as const, error: output } : { success: true as const, output }
}
