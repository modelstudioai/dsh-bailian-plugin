/** Workspace-scoped HTTP operations adapted from integrations/bailian/src/agents-api.ts. */
import { setTimeout as delay } from 'node:timers/promises'
import { bailianOriginHeaders } from '../../shared/src/config.js'
import { upstreamError } from '../../shared/src/upstream-error.ts'
import { z } from 'zod'

export interface MessagePart {
  type: 'input_text'
  text: string
}

export interface ToolDeclaration {
  type: 'function'
  name: string
  description: string
  parameters: Record<string, unknown>
}

export interface Action {
  type?: 'function_call'
  turn_id: string
  call_id: string
  name: string
  arguments: Record<string, unknown>
}

export interface HostedSession {
  id: string
  status: string
  agent?: { model?: string; multi_agent?: { enabled?: boolean } | null }
  usage?: unknown
  environment?: { type: string; id?: string } | null
  required_actions?: Action[]
}

interface Turn {
  id: string
  status: string
  subagent_id?: string | null
  completed_at?: number | null
  usage?: unknown
  error?: unknown
}

export interface Item {
  id: string
  type: string
  role?: string
  status?: string
  turn_id?: string
  phase?: string | null
  content?: { type: string; text?: string }[]
  summary?: { type: string; text?: string }[] | null
  call_id?: string
  name?: string
  server_label?: string
  arguments?: unknown
  output?: unknown
  error?: string | null
  action?: unknown
  command?: string
  cwd?: string | null
  exit_code?: number | null
}

export interface AgentEvent {
  type: string
  event_id?: string
  session_id?: string
  turn_id?: string | null
  turn?: Turn
  session?: HostedSession
  item?: Item
  item_id?: string
  output_index?: number
  content_index?: number
  summary_index?: number
  delta?: string
}

interface Page<T> {
  data: T[]
  has_more: boolean
  last_id?: string | null
}

export type SandboxPage = { items: { id: string; status: 'ready' | 'connected' | 'pending' }[]; cursor: string | null }
type HostedEnvironment = { id: string; status: string }
const artifactId = z.string().regex(/^[a-zA-Z0-9_-]{1,256}$/)
const artifact = z.object({ id: artifactId, path: z.string().min(1), size_bytes: z.number().int().nonnegative() })
const artifactPage = z.object({ data: z.array(artifact), has_more: z.boolean(), last_id: artifactId.nullish() })
const sourceFile = z.object({ id: artifactId, status: z.string() })
export type SessionArtifact = z.infer<typeof artifact>
export type ArtifactPage = { items: SessionArtifact[]; cursor: string | null }
export const maxArtifactBytes = 4 * 1024 * 1024

const userInput = (content: MessagePart[]) => [{ role: 'user', content }]

export class AgentsApi {
  constructor(
    private readonly origin: string,
    private readonly apiKey: string,
    private readonly request: typeof fetch = fetch,
  ) {}

  private async exchange(path: string, signal: AbortSignal, body?: object, key?: string, stream = false, binary = false) {
    const headers = new Headers({
      ...bailianOriginHeaders,
      Authorization: 'Bearer ' + this.apiKey,
      'OpenAI-Beta': 'agents=v1',
      Accept: stream ? 'text/event-stream' : binary ? 'application/octet-stream' : 'application/json',
    })
    if (body && !(body instanceof FormData)) headers.set('Content-Type', 'application/json')
    if (key) headers.set('Idempotency-Key', key)
    const response = await this.request(this.origin + '/compatible-mode/v1/agents' + path, {
      method: body ? 'POST' : 'GET',
      headers,
      redirect: 'error',
      signal: stream ? signal : AbortSignal.any([signal, AbortSignal.timeout(20_000)]),
      body: body instanceof FormData ? body : body ? JSON.stringify(body) : undefined,
    })
    if (!response.ok) {
      const data = await response.json().catch(() => null)
      throw new Error(this.failure('阿里云百炼 HTTP ' + response.status, data, response.headers))
    }
    return response
  }

  failure(summary: string, error: unknown, headers?: Headers) {
    const { detail, code, requestId } = upstreamError(error, this.apiKey, undefined, headers)
    return [summary, detail, code && `错误码 ${code}`, requestId && `请求 ID ${requestId}`].filter(Boolean).join(' · ')
  }

  private async json<T>(path: string, signal: AbortSignal, body?: object): Promise<T> {
    return (await this.exchange('/sessions' + path, signal, body)).json()
  }

  private path(id: string) { return '/' + encodeURIComponent(id) }

  async artifacts(session: string, after: string, signal: AbortSignal): Promise<ArtifactPage> {
    const query = new URLSearchParams({ limit: '30', order: 'desc' })
    if (after) query.set('after', artifactId.parse(after))
    const page = artifactPage.parse(await this.json(this.path(session) + '/artifacts?' + query, signal))
    if (page.has_more && (!page.last_id || page.last_id === after)) throw new Error('无效的阿里云百炼产物分页。')
    return { items: page.data, cursor: page.has_more ? page.last_id! : null }
  }

  async downloadArtifact(session: string, id: string, signal: AbortSignal) {
    const path = this.path(session) + '/artifacts' + this.path(artifactId.parse(id))
    const file = artifact.parse(await this.json(path, signal))
    if (file.id !== id) throw new Error('阿里云百炼产物标识不匹配。')
    if (file.size_bytes > maxArtifactBytes) throw new Error('阿里云百炼产物超过大小限制。')
    const response = await this.exchange('/sessions' + path + '/content', signal, undefined, undefined, false, true)
    if (!response.body) throw new Error('阿里云百炼未返回产物内容。')
    const reader = response.body.getReader()
    const bytes = Buffer.alloc(file.size_bytes)
    let offset = 0
    try {
      for (;;) {
        const chunk = await reader.read()
        if (chunk.done) break
        if (chunk.value.byteLength > bytes.length - offset) throw new Error('阿里云百炼产物的内容大小与声明不符。')
        bytes.set(chunk.value, offset)
        offset += chunk.value.byteLength
      }
    } finally {
      await reader.cancel().catch(() => {})
      reader.releaseLock()
    }
    if (offset !== bytes.length) throw new Error('阿里云百炼产物下载不完整。')
    return { base64: bytes.toString('base64') }
  }

  async create(payload: Record<string, unknown>, input: MessagePart[], signal: AbortSignal) {
    const extra = payload.input
    const body = { ...payload, input: [
      ...(typeof extra === 'string' ? userInput([{ type: 'input_text', text: extra }]) : Array.isArray(extra) ? extra : []),
      ...userInput(input),
    ] }
    if (payload.stream !== true) return { session: await this.json<HostedSession>('', signal, body) }
    const response = await this.exchange('/sessions', signal, body, undefined, true)
    if (!response.headers.get('content-type')?.includes('text/event-stream')) {
      return { session: await response.json() as HostedSession }
    }
    const events = readEvents(response)
    try {
      for (;;) {
        const entry = await events.next()
        if (entry.done) break
        const event = entry.value
        if (event.type === 'agent.session.created' && typeof event.session?.id === 'string') {
          return { session: event.session, events }
        }
      }
      throw new Error('阿里云百炼未返回 Session ID。')
    } catch (error) {
      await events.return(undefined)
      throw error
    }
  }

  async events(id: string, signal: AbortSignal) {
    const connection = new AbortController()
    const timer = setTimeout(() => connection.abort(), 5000)
    try {
      const response = await this.exchange('/sessions' + this.path(id) + '/events', AbortSignal.any([signal, connection.signal]), undefined, undefined, true)
      if (response.headers.get('content-type')?.includes('text/event-stream')) return readEvents(response)
      await response.body?.cancel()
    } finally {
      clearTimeout(timer)
    }
  }

  session(id: string, signal: AbortSignal) {
    return this.json<HostedSession>(this.path(id), signal)
  }

  async checkConnection(signal: AbortSignal): Promise<boolean> {
    const page = await this.json<Page<HostedSession>>('?limit=1&order=desc', signal)
    return Array.isArray(page?.data)
  }

  async createEnvironment(environment: Record<string, unknown>, vaultIds: unknown, signal: AbortSignal) {
    const response = await this.exchange('/environments', signal, {
      environment, ...(Array.isArray(vaultIds) && vaultIds.length ? { vault_ids: vaultIds } : {}),
    })
    const created: HostedEnvironment = await response.json()
    if (typeof created?.id !== 'string' || !created.id) throw new Error('阿里云百炼未返回新沙箱的 Environment ID。')
    return created
  }

  async environment(id: string, signal: AbortSignal): Promise<HostedEnvironment> {
    const response = await this.exchange('/environments' + this.path(id), signal)
    return response.json()
  }

  async waitForEnvironment(id: string, status: string, signal: AbortSignal) {
    const deadline = Date.now() + 240_000
    while (status === 'pending' && Date.now() < deadline) {
      await delay(1_000, undefined, { signal })
      status = (await this.environment(id, signal)).status
    }
    if (status !== 'ready' && status !== 'connected') {
      throw new Error(status === 'pending' ? '等待阿里云百炼沙箱就绪超时。' : '阿里云百炼沙箱当前不可用。')
    }
  }

  async uploadSourceFile(filename: string, bytes: Uint8Array<ArrayBuffer>, signal: AbortSignal) {
    const form = new FormData()
    form.set('file', new Blob([bytes]), filename)
    const checking = (status: string) => status === 'uploaded' || status === 'checking'
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(40_000)])
    const response = await this.exchange('/file', deadline, form)
    const source = sourceFile.parse(await response.json())
    const id = source.id
    let status = source.status
    while (checking(status)) {
      await delay(1_500, undefined, { signal: deadline })
      const response = await this.exchange('/file' + this.path(id), deadline)
      const file = sourceFile.parse(await response.json())
      if (file.id !== id) throw new Error('阿里云百炼源文件标识不匹配。')
      status = file.status
    }
    if (status !== 'processed' && status !== 'available') throw new Error('阿里云百炼源文件审核未通过。')
    return id
  }

  async writeEnvironmentFile(environmentId: string, fileId: string, path: string, size: number, signal: AbortSignal) {
    const response = await this.exchange('/environments' + this.path(environmentId) + '/files', signal,
      { type: 'file_id', file_id: fileId, path })
    const file = await response.json()
    if (file?.environment_id !== environmentId || file.path !== path || file.size_bytes !== size) {
      throw new Error('阿里云百炼沙箱文件写入回执不匹配。')
    }
    return path
  }

  async environments(after: string, signal: AbortSignal): Promise<SandboxPage> {
    const params = new URLSearchParams({ limit: '50', order: 'desc' })
    if (after) params.set('after', after)
    const response = await this.exchange('/environments?' + params, signal)
    const page: Page<{ id?: unknown; type?: unknown; status?: unknown }> = await response.json()
    if (!Array.isArray(page?.data) || typeof page.has_more !== 'boolean'
      || (page.has_more && (typeof page.last_id !== 'string' || !page.last_id || page.last_id === after))) {
      throw new Error('阿里云百炼返回了无效的沙箱列表。')
    }
    const items: SandboxPage['items'] = []
    for (const row of page.data) {
      if (row?.type === 'openai_hosted' && typeof row.id === 'string' && row.id
        && (row.status === 'ready' || row.status === 'connected' || row.status === 'pending')) items.push({ id: row.id, status: row.status })
    }
    return { items, cursor: page.has_more ? page.last_id! : null }
  }

  async latestTurn(id: string, signal: AbortSignal) {
    const page = await this.turns(id, 10, signal)
    return page.data.find(turn => !turn.subagent_id)
  }

  turns(id: string, limit: number, signal: AbortSignal) {
    return this.json<Page<Turn>>(this.path(id) + '/turns?order=desc&limit=' + limit, signal)
  }

  async items(id: string, signal: AbortSignal) {
    const items: Item[] = []
    const params = new URLSearchParams({ order: 'asc', limit: '100' })
    const seen = new Set<string>()
    for (;;) {
      const page = await this.json<Page<Item>>(this.path(id) + '/items?' + params, signal)
      items.push(...page.data)
      if (!page.has_more) return items
      if (!page.last_id || seen.has(page.last_id)) throw new Error('阿里云百炼返回了无效的分页游标')
      seen.add(page.last_id)
      params.set('after', page.last_id)
    }
  }

  private async post(id: string, event: object, key: string, signal: AbortSignal) {
    const response = await this.exchange('/sessions' + this.path(id) + '/events', signal, { events: [event] }, key)
    await response.body?.cancel()
  }

  send(id: string, input: MessagePart[], key: string, signal: AbortSignal) {
    return this.post(id, { type: 'agent.session.input.message', input: userInput(input) }, key, signal)
  }

  result(id: string, turn: string, call: string, result: { success: true; output: string } | { success: false; error: string }, key: string, signal: AbortSignal) {
    return this.post(id, { type: 'agent.session.input.tool_result', turn_id: turn, call_id: call, ...result }, key, signal)
  }

  cancel(id: string, key: string, signal: AbortSignal) {
    return this.post(id, { type: 'agent.session.input.cancel' }, key, signal)
  }
}

async function* readEvents(response: Response): AsyncGenerator<AgentEvent> {
  const reader = response.body?.pipeThrough(new TextDecoderStream()).getReader()
  if (!reader) return
  let pending = ''
  try {
    for (;;) {
      const chunk = await reader.read()
      if (chunk.done) return
      pending += chunk.value
      let split = /\r?\n\r?\n/.exec(pending)
      while (split) {
        const data = pending.slice(0, split.index).split(/\r?\n/)
          .flatMap(line => line.startsWith('data:') ? [line.slice(5).trimStart()] : []).join('\n')
        pending = pending.slice(split.index + split[0].length)
        if (data === '[DONE]') return
        split = /\r?\n\r?\n/.exec(pending)
        if (!data) continue
        let event: AgentEvent | null
        try { event = JSON.parse(data) } catch { continue }
        if (typeof event?.type === 'string') yield event
      }
      if (pending.length > 16_777_216) throw new Error('Session 事件过大。')
    }
  } finally {
    void reader.cancel().catch(() => {})
  }
}
