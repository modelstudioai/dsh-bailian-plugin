import { z } from 'zod'
import { setTimeout as delay } from 'node:timers/promises'
import { readArtifactBytes } from '../../../shared/src/artifact-bytes.ts'
import { bailianOriginHeaders } from '../../../shared/src/config.js'
import {
  automationIdSchema, deploymentSchema, nativeAgentSchema, nativeEnvironmentSchema, nativeRunSchema, taskFileSchema,
  tasksPerPage, type AutomationArtifacts, type AutomationCode, type AutomationId, type NativeEvent, type NativePage, type TaskFile, type TaskListQuery,
} from '../automation-types.ts'

const maxArtifactBytes = 4 * 1024 * 1024
const artifactSchema = z.object({
  id: automationIdSchema, filename: z.string().min(1), size_bytes: z.number().int().nonnegative(),
  downloadable: z.boolean(), scope: z.object({ type: z.string(), id: z.string() }).nullish(),
})

/** Transport settings the Deployment operations read per call. */
export interface AutomationTransportSettings { baseURL: string; requestTimeoutMs: number }

/** A sanitized failure; uncertain means a submitted mutation may already have committed. */
export class AutomationError extends Error {
  constructor(readonly code: AutomationCode, readonly uncertain = false, readonly requestId?: string) { super(code) }
}

/** Validate a native endpoint before attaching workspace credentials. */
export function nativeEndpoint(value: string): string {
  let url: URL
  try { url = new URL(value) } catch (error) { throw new AutomationError('configuration') }
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash
    || !url.hostname.endsWith('.cn-beijing.maas.aliyuncs.com') || url.port
    || url.pathname.replace(/\/$/, '') !== '/api/v1/agentstudio') throw new AutomationError('configuration')
  return url.href.replace(/\/$/, '')
}

/** Native Deployment and history operations, each bounded by the supplied timeout and signal. */
export class AutomationApi {
  private readonly base: string
  constructor(
    private readonly settings: AutomationTransportSettings,
    private readonly readKey: () => Promise<string | undefined>, private readonly fetcher: typeof fetch = fetch,
  ) { this.base = nativeEndpoint(settings.baseURL) }

  private async exchange(path: string, signal: AbortSignal, body?: object) {
    signal.throwIfAborted()
    const key = await this.readKey()
    if (!key?.trim()) throw new AutomationError('auth')
    signal.throwIfAborted()
    let response: Response
    try {
      const multipart = body instanceof FormData
      response = await this.fetcher(`${this.base}/${path}`, {
        method: body === undefined ? 'GET' : 'POST', redirect: 'error',
        headers: { ...bailianOriginHeaders, Authorization: `Bearer ${key}`, ...(!multipart && { 'Content-Type': 'application/json' }) },
        body: multipart ? body : JSON.stringify(body),
        signal: AbortSignal.any([signal, AbortSignal.timeout(this.settings.requestTimeoutMs)]),
      })
    } catch (error) { throw new AutomationError('transport', body !== undefined) }
    const rawId = response.headers.get('x-request-id')
    const requestId = rawId && /^[\w.-]{1,160}$/.test(rawId) ? rawId : undefined
    if (!response.ok) {
      await response.body?.cancel()
      const code = response.status === 401 ? 'auth' : response.status === 403 ? 'permission'
        : response.status === 404 ? 'not-found' : response.status === 409 ? 'conflict'
          : response.status === 429 ? 'rate-limit' : 'request'
      throw new AutomationError(code, body !== undefined && response.status >= 500, requestId)
    }
    return { response, requestId }
  }
  private async request<T>(path: string, schema: z.ZodType<T>, signal: AbortSignal, body?: object): Promise<T> {
    const { response, requestId } = await this.exchange(path, signal, body)
    let raw: unknown
    try { raw = await response.json() } catch (error) { throw new AutomationError('invalid-response', body !== undefined, requestId) }
    const parsed = schema.safeParse(raw)
    if (!parsed.success) throw new AutomationError('invalid-response', body !== undefined, requestId)
    return parsed.data
  }
  private page<T>(path: string, schema: z.ZodType<T>, page: string, signal: AbortSignal, limit = 100): Promise<NativePage<T>> {
    const query = new URLSearchParams({ limit: String(limit), ...(page ? { page } : {}) })
    return this.request(`${path}${path.includes('?') ? '&' : '?'}${query}`, z.object({
      data: z.array(schema), next_page: z.string().min(1).nullish().transform(value => value ?? null),
    }), signal)
  }
  /** Browse all visible tasks, including archived tasks; callers apply their display filter. */
  catalog(page: string, signal: AbortSignal) { return this.page('deployments?include_archived=true', deploymentSchema, page, signal) }
  /** Page the requested task status and keyword over the entire workspace. */
  async taskList(page: string, query: TaskListQuery, signal: AbortSignal) {
    const archived = query.status === 'archived'
    const params = new URLSearchParams({ include_archived: String(archived || query.status === 'all') })
    if (query.keyword) params.set('keyword', query.keyword)
    if (query.status === 'active' || query.status === 'paused') params.set('status', query.status)
    const cursors = new Set<string>()
    let cursor = page
    for (;;) {
      cursors.add(cursor)
      const result = await this.page('deployments?' + params, deploymentSchema, cursor, signal, tasksPerPage)
      if (result.next_page && cursors.has(result.next_page)) throw new AutomationError('invalid-response')
      const data = archived ? result.data.filter(task => !!task.archived_at) : result.data
      if (data.length || !result.next_page) return { data, next_page: result.next_page }
      cursor = result.next_page
    }
  }
  /** List existing native Agent definitions without creating resources. */
  agents(page: string, signal: AbortSignal) { return this.page('agents', nativeAgentSchema, page, signal) }
  /** Read a specific Agent version before binding a schedule. */
  agent(id: AutomationId, version: number, signal: AbortSignal) {
    return this.request(`agents/${encodeURIComponent(id)}?version=${version}`, nativeAgentSchema, signal)
  }
  /** List optional native environments. */
  environments(page: string, signal: AbortSignal) { return this.page('environments', nativeEnvironmentSchema, page, signal) }
  /** Read authoritative task configuration. */
  detail(id: AutomationId, signal: AbortSignal) { return this.request(`deployments/${encodeURIComponent(id)}`, deploymentSchema, signal) }
  /** Create one task; the caller stamps its metadata marker into the body. */
  create(body: object, signal: AbortSignal) { return this.request('deployments', deploymentSchema, signal, body) }
  /** Submit a complete set of supported writable fields without changing the Agent version. */
  update(id: AutomationId, body: object, signal: AbortSignal) { return this.request(`deployments/${encodeURIComponent(id)}`, deploymentSchema, signal, body) }
  /** Pause, resume or archive future triggering. */
  action(id: AutomationId, action: 'pause' | 'unpause' | 'archive', signal: AbortSignal) {
    return this.request(`deployments/${encodeURIComponent(id)}/${action}`, deploymentSchema, signal, {})
  }
  /** Trigger exactly one manual execution; a returned record need not have a Session yet. */
  run(id: AutomationId, signal: AbortSignal) { return this.request(`deployments/${encodeURIComponent(id)}/run`, nativeRunSchema, signal, {}) }
  /** Read one known run after a previously accepted request. */
  runDetail(run: AutomationId, signal: AbortSignal) {
    return this.request(`deployment_runs/${encodeURIComponent(run)}`, nativeRunSchema, signal)
  }
  /** Read a page of native run records. */
  runs(id: AutomationId, page: string, signal: AbortSignal) { return this.page(`deployments/${encodeURIComponent(id)}/runs`, nativeRunSchema, page, signal) }
  /** Submit a local input file and wait for Bailian to approve it for mounting. */
  async uploadTaskFile(filename: string, bytes: Uint8Array<ArrayBuffer>, signal: AbortSignal): Promise<TaskFile> {
    const body = new FormData()
    body.set('file', new Blob([bytes]), filename)
    const schema = z.object({ id: automationIdSchema, status: z.string() })
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(35_000)])
    let file = await this.request('files', schema, deadline, body)
    const id = file.id
    while (file.status === 'checking') {
      await delay(1500, undefined, { signal: deadline })
      file = await this.request(`files/${encodeURIComponent(id)}`, schema, deadline)
      if (file.id !== id) throw new AutomationError('invalid-response')
    }
    if (file.status !== 'available') throw new AutomationError('request')
    const resource = taskFileSchema.safeParse({ type: 'file', file_id: id, mount_path: `/uploads/${id}/${filename}` })
    if (!resource.success) throw new AutomationError('invalid-response')
    return resource.data
  }
  /** List the published output files of a native run's session. */
  async artifacts(sessionId: AutomationId, signal: AbortSignal): Promise<AutomationArtifacts> {
    const query = new URLSearchParams({ scope_type: 'session', scope_id: sessionId })
    const files = new Map<AutomationId, AutomationArtifacts['files'][number]>()
    const cursors = new Set<string>()
    let cursor = ''
    for (;;) {
      const page = await this.page(`files?${query}`, artifactSchema, cursor, signal)
      for (const { id, filename, size_bytes, downloadable, scope } of page.data) {
        if (downloadable && (!scope || (scope.type === 'session' && scope.id === sessionId))) {
          files.set(id, { id, filename, size_bytes })
        }
      }
      if (!page.next_page) return { files: [...files.values()], maxBytes: maxArtifactBytes }
      if (cursors.has(page.next_page)) throw new AutomationError('invalid-response')
      cursor = page.next_page
      cursors.add(cursor)
    }
  }
  /** Resolve file ownership again before returning bounded, authenticated bytes. */
  async downloadArtifact(sessionId: AutomationId, id: AutomationId, signal: AbortSignal) {
    const path = `files/${encodeURIComponent(id)}`
    const file = await this.request(path, artifactSchema, signal)
    if (file.id !== id || !file.downloadable || file.scope?.type !== 'session' || file.scope.id !== sessionId) {
      throw new AutomationError('not-found')
    }
    if (file.size_bytes > maxArtifactBytes) throw new AutomationError('request')
    const { response, requestId } = await this.exchange(`${path}/content`, signal)
    if (!response.body) throw new AutomationError('invalid-response', false, requestId)
    const bytes = await readArtifactBytes(response.body, maxArtifactBytes, new AutomationError('request', false, requestId))
    return { base64: Buffer.from(bytes).toString('base64'), filename: file.filename.split(/[/\\]/).at(-1) || id }
  }
  /** Project native Event history into inert text, preserving unknown event kinds. */
  async events(id: AutomationId, page: string, signal: AbortSignal): Promise<NativePage<NativeEvent>> {
    const schema = z.object({ id: automationIdSchema, type: z.string(), role: z.string().optional(),
      content: z.array(z.object({ type: z.string(), text: z.string().optional(), data: z.json().optional() })).nullish(),
      is_error: z.boolean().optional(), error: z.object({ code: z.string(), message: z.string() }).nullish(),
    })
    const result = await this.page(`sessions/${encodeURIComponent(id)}/events`, schema, page, signal)
    return { next_page: result.next_page, data: result.data.map(event => {
      const projected: NativeEvent = { id: event.id, type: event.type, role: event.role ?? '',
        text: event.content?.filter(block => block.type === 'text').map(block => block.text ?? '').join('\n') ?? '' }
      const data = event.content?.find(block => block.type === 'data')?.data
      if (event.type === 'session_status') {
        const status = z.object({ session_status: z.string(), stop_reason: z.object({ type: z.string() }).nullish() }).safeParse(data)
        if (status.success) projected.text = [status.data.session_status, status.data.stop_reason?.type].filter(Boolean).join(' · ')
      } else if (event.type === 'error' && event.error) {
        projected.text = `${event.error.code}: ${event.error.message}`
      } else if (['tool_call', 'mcp_call', 'function_call', 'tool_call_output', 'mcp_call_output', 'function_call_output'].includes(event.type)) {
        const tool = z.object({ call_id: automationIdSchema, name: z.string().optional(), arguments: z.json().optional(), output: z.json().optional() }).safeParse(data)
        if (tool.success) projected.tool = { callId: tool.data.call_id, name: tool.data.name ?? '',
          arguments: typeof tool.data.arguments === 'string' ? tool.data.arguments : JSON.stringify(tool.data.arguments ?? {}),
          ...(event.type.endsWith('_output') ? { output: typeof tool.data.output === 'string' ? tool.data.output : JSON.stringify(tool.data.output ?? null) } : {}),
          failed: event.is_error === true }
      }
      return projected
    }) }
  }
}
