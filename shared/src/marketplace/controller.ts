/** Host proxy for Bailian MCP queries; the API key never leaves this process. */
import type { Context } from '@deepseek-ai/cordis'
import { Remote, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import { upstreamError, type UpstreamErrorDetails } from '../upstream-error.ts'
import type {
  McpChargeItem, McpClassification, McpClassificationResult, McpDetailRequest, McpDetailResult, McpDisplay, McpDisplayResult, McpListFailure,
  McpListRequest, McpListResult, McpOverviewType, McpServerSummary, McpTool, McpToolParameter, McpToolsResult,
} from './mcp-types.ts'

/** Settings read once per request. */
export interface McpDirectoryControllerConfig {
  apiHost: { get(): string | undefined }
  apiKey: { get(): string | undefined | Promise<string | undefined> }
  requestHeaders?: Readonly<Record<string, string>>
  requestTimeout: number
}

const MAX_PAGE_SIZE = 100
const MAX_WINDOW = 10000
const MAX_KEYWORDS = 200
const MAX_CODE = 200
const VIRTUAL_CLASSIFICATIONS: ReadonlySet<string> = new Set(['ALL', 'MY_ACTIVATION'])

/** Host-only detail used to validate a workspace binding; `requestId` preserves Bailian's `request_id` when available. */
export type McpServerDetailResult =
  | { ok: true; requestId?: string; server: McpServerSummary; endpoint: string | null }
  | { ok: false; error: McpListFailure }

declare module '@deepseek-ai/cordis' {
  interface Context {
    mcpDirectory: McpDirectoryController
  }
}

/** Remote `mcpDirectory/*` operations backed by the configured Bailian account. */
export class McpDirectoryController extends TypertRemoteService {
  private readonly config: McpDirectoryControllerConfig

  /**
   * @param ctx - Host plugin context.
   * @param config - live connection settings and request timeout.
   */
  constructor(ctx: Context, config: McpDirectoryControllerConfig) {
    super(ctx, 'mcpDirectory')
    this.config = config
  }

  /**
   * List one page of official or custom servers.
   * @param request - ownership tab, optional keywords and category code, and page; out-of-range values throw `RangeError`.
   * @param signal - caller cancellation; aborting rejects instead of returning a failure.
   * @returns the page, or a classified failure such as `unconfigured` or `timeout`.
   */
  @Remote
  async list(request: McpListRequest, signal: AbortSignal): Promise<McpListResult> {
    const response = await this.get('/api/v1/mcp/servers/list', listQuery(request), signal)
    return 'error' in response ? failure(response.error) : readPage(response.envelope, response.diagnostics)
  }

  /**
   * List the official categories offered as list filters.
   * @param signal - caller cancellation; aborts reject.
   * @returns categories in Bailian's configured order, or a classified failure.
   */
  @Remote
  async classifications(signal: AbortSignal): Promise<McpClassificationResult> {
    const response = await this.get('/api/v1/mcp/servers/classifications', undefined, signal)
    if ('error' in response) return { ok: false, error: response.error }
    const { envelope, diagnostics } = response
    const items = envelope?.success === true && Array.isArray(envelope.data) ? readClassifications(envelope.data) : undefined
    return items === undefined
      ? { ok: false, error: { kind: 'invalid-response', ...diagnostics } }
      : { ok: true, items, ...requestIdMetadata(diagnostics) }
  }

  /**
   * @param request - saved server code; blank or oversized codes throw `RangeError`.
   * @param signal - caller cancellation; aborts reject.
   * @returns display fields or a classified failure, never connection addresses or credentials.
   */
  @Remote
  async readServer(request: McpDetailRequest, signal: AbortSignal): Promise<McpDetailResult> {
    const code = requireCode(request, signal)
    const result = await this.detail(code, signal)
    signal.throwIfAborted()
    return result.ok
      ? { ok: true, server: result.server, ...(result.requestId === undefined ? {} : { requestId: result.requestId }) }
      : result
  }

  /**
   * @param request - server code; blank or oversized codes throw `RangeError`.
   * @param signal - caller cancellation; aborts reject.
   * @returns detail-page fields or a classified failure, never connection addresses or credentials.
   */
  @Remote
  async readDisplay(request: McpDetailRequest, signal: AbortSignal): Promise<McpDisplayResult> {
    const code = requireCode(request, signal)
    const response = await this.get(`/api/v1/mcp/servers/${encodeURIComponent(code)}/display`, undefined, signal)
    signal.throwIfAborted()
    if ('error' in response) return { ok: false, error: response.error }
    const { envelope, diagnostics } = response
    const data = envelope?.success === true && isRecord(envelope.data) ? envelope.data : undefined
    const server = readServer(data)
    if (data === undefined || server === undefined || server.code !== code) {
      return { ok: false, error: { kind: 'invalid-response', ...diagnostics } }
    }
    return { ok: true, display: readDisplayFields(server, data), ...requestIdMetadata(diagnostics) }
  }

  /**
   * List a server's tools. Bailian may activate a one-key server to answer and rejects inactive servers otherwise.
   * @param request - server code; blank or oversized codes throw `RangeError`.
   * @param signal - caller cancellation; aborts reject.
   * @returns tools with their input parameters, or a classified failure.
   */
  @Remote
  async listTools(request: McpDetailRequest, signal: AbortSignal): Promise<McpToolsResult> {
    const code = requireCode(request, signal)
    const response = await this.get(`/api/v1/mcp/servers/${encodeURIComponent(code)}/tools`, undefined, signal)
    signal.throwIfAborted()
    if ('error' in response) return { ok: false, error: response.error }
    const { envelope, diagnostics } = response
    if (envelope?.success !== true || !Array.isArray(envelope.data)) {
      return { ok: false, error: { kind: 'invalid-response', ...diagnostics } }
    }
    return { ok: true, tools: envelope.data.flatMap(readTool), ...requestIdMetadata(diagnostics) }
  }

  /**
   * Read a server's current state and endpoint without exposing its saved secrets.
   * @param code - Bailian server code, encoded as one URL segment.
   * @param signal - caller cancellation; aborts reject.
   * @returns validated display fields and endpoint, or a classified failure.
   */
  async detail(code: string, signal: AbortSignal): Promise<McpServerDetailResult> {
    const response = await this.get(`/api/v1/mcp/servers/${encodeURIComponent(code)}`, undefined, signal)
    if ('error' in response) return { ok: false, error: response.error }
    const { envelope, diagnostics } = response
    const data = envelope?.success === true && isRecord(envelope.data) ? envelope.data : undefined
    const server = readServer(data)
    if (server === undefined || server.code !== code) {
      return { ok: false, error: { kind: 'invalid-response', ...diagnostics } }
    }
    return { ok: true, server, endpoint: text(data?.dashscope_endpoint), ...requestIdMetadata(diagnostics) }
  }

  private async get(path: string, query: URLSearchParams | undefined, signal: AbortSignal): Promise<
    { envelope: Record<string, unknown> | undefined; diagnostics: UpstreamErrorDetails } | { error: McpListFailure }
  > {
    const apiHost = this.config.apiHost.get()
    const apiKey = await this.config.apiKey.get()
    if (!apiHost || !apiKey) return { error: { kind: 'unconfigured' } }
    const url = new URL(`${apiHost.replace(/\/+$/, '')}${path}`)
    if (query !== undefined) url.search = query.toString()
    const timeout = AbortSignal.timeout(this.config.requestTimeout)
    try {
      const response = await fetch(url.href, {
        headers: { ...this.config.requestHeaders, Authorization: `Bearer ${apiKey}`, Accept: 'application/json' },
        signal: AbortSignal.any([signal, timeout]),
      })
      const body: unknown = await response.json().catch((error: unknown) => {
        // A non-JSON body is classified from the HTTP status; aborts still propagate.
        if (signal.aborted || timeout.aborted) throw error
        return undefined
      })
      const envelope = isRecord(body) ? body : undefined
      const diagnostics = upstreamError(envelope, apiKey, response.status, response.headers)
      const error = responseFailure(response.status, envelope, diagnostics)
      return error ? { error } : { envelope, diagnostics }
    } catch (error) {
      if (signal.aborted) throw error
      return { error: { kind: timeout.aborted ? 'timeout' : 'unavailable' } }
    }
  }
}

function listQuery(request: McpListRequest): URLSearchParams {
  const { type, keywords, classification, pageNo, pageSize } = request
  if (type !== 'OFFICIAL' && type !== 'CUSTOMER') throw new RangeError('type must be OFFICIAL or CUSTOMER')
  if (!Number.isSafeInteger(pageNo) || pageNo < 1) throw new RangeError('pageNo must be a positive integer')
  if (!Number.isSafeInteger(pageSize) || pageSize < 1 || pageSize > MAX_PAGE_SIZE) {
    throw new RangeError(`pageSize must be an integer from 1 to ${MAX_PAGE_SIZE}`)
  }
  if (pageNo * pageSize > MAX_WINDOW) throw new RangeError(`pageNo × pageSize must not exceed ${MAX_WINDOW}`)
  if (keywords !== undefined && typeof keywords !== 'string') throw new RangeError('keywords must be a string')
  const trimmed = keywords?.trim() ?? ''
  if (trimmed.length > MAX_KEYWORDS) throw new RangeError(`keywords must not exceed ${MAX_KEYWORDS} characters`)
  if (classification !== undefined && typeof classification !== 'string') throw new RangeError('classification must be a string')
  const category = classification?.trim() ?? ''
  if (category.length > MAX_CODE) throw new RangeError(`classification must not exceed ${MAX_CODE} characters`)
  const query = new URLSearchParams({ type })
  if (trimmed !== '') query.set('keywords', trimmed)
  if (category !== '') query.set('classification', category)
  query.set('pageNo', String(pageNo))
  query.set('pageSize', String(pageSize))
  return query
}

function failure(error: McpListFailure): McpListResult {
  return { ok: false, error }
}

function readPage(envelope: Record<string, unknown> | undefined, diagnostics: UpstreamErrorDetails): McpListResult {
  const data = envelope?.success === true && isRecord(envelope.data) ? envelope.data : undefined
  const items = Array.isArray(data?.items) ? data.items.map(readServer) : undefined
  const total = data?.total
  const pageNo = data?.page_no
  const pageSize = data?.page_size
  if (items === undefined || items.some(item => item === undefined)
    || !isCount(total) || !isCount(pageNo) || pageNo < 1 || !isCount(pageSize) || pageSize < 1 || pageSize > MAX_PAGE_SIZE
    || pageNo * pageSize > MAX_WINDOW || items.length > pageSize) {
    return failure({ kind: 'invalid-response', ...diagnostics })
  }
  return { ok: true, items: items as McpServerSummary[], total, pageNo, pageSize, ...requestIdMetadata(diagnostics) }
}

function requestIdMetadata({ requestId }: UpstreamErrorDetails): Pick<McpListFailure, 'requestId'> {
  return requestId ? { requestId } : {}
}

function responseFailure(status: number, envelope: Record<string, unknown> | undefined, diagnostics: UpstreamErrorDetails): McpListFailure | undefined {
  if (status === 401 || status === 403) return { kind: 'denied', ...diagnostics }
  if (status === 408 || status === 504) return { kind: 'timeout', ...diagnostics }
  if (status === 429 || status >= 500) return { kind: 'unavailable', ...diagnostics }
  if (status < 200 || status >= 300 || envelope?.success === false) return { kind: 'rejected', ...diagnostics }
  return undefined
}

function readServer(value: unknown): McpServerSummary | undefined {
  if (!isRecord(value)) return undefined
  const code = shortString(value.mcp_code)
  const type = value.type
  if (code === null || (type !== 'OFFICIAL' && type !== 'CUSTOMER')) return undefined
  const meta = isRecord(value.meta_info) ? value.meta_info : {}
  return {
    code,
    name: text(value.server_name),
    description: text(value.description),
    type,
    serverType: shortString(value.server_type),
    status: shortString(value.server_status),
    statusText: shortString(value.server_status_text),
    provider: text(meta.provider),
    isOnekey: type === 'OFFICIAL' && typeof meta.is_onekey === 'boolean' ? meta.is_onekey : null,
    icon: httpsUrl(meta.icon),
    classification: text(meta.classification),
    activateUserCount: isCount(meta.activate_user_count) ? meta.activate_user_count : null,
    callTotalCount: isCount(meta.call_total_count) ? meta.call_total_count : null,
  }
}

function readClassifications(values: unknown[]): McpClassification[] | undefined {
  const items: McpClassification[] = []
  const codes = new Set<string>()
  for (const value of values) {
    if (!isRecord(value)) return undefined
    const code = shortString(value.code)
    const name = text(value.name)
    // Unnamed entries cannot be shown; ALL and MY_ACTIVATION are counters, not list filters.
    if (code === null || code.trim() === '' || name === null || VIRTUAL_CLASSIFICATIONS.has(code.toUpperCase()) || codes.has(code)) continue
    if (!isCount(value.count)) return undefined
    codes.add(code)
    items.push({ code, name, count: value.count })
  }
  return items
}

function requireCode(request: McpDetailRequest, signal: AbortSignal): string {
  if (typeof request.code !== 'string' || request.code.trim() === '' || request.code.length > MAX_CODE) {
    throw new RangeError(`code must contain 1–${MAX_CODE} characters`)
  }
  signal.throwIfAborted()
  return request.code
}

function readDisplayFields(server: McpServerSummary, data: Record<string, unknown>): McpDisplay {
  const meta = isRecord(data.meta_info) ? data.meta_info : {}
  const overviewType = isOverviewType(data.overview_type) ? data.overview_type : null
  const overview = overviewType === null ? null : text(data.overview)
  return {
    server,
    averageCallTime: isCount(meta.average_call_time) ? meta.average_call_time : null,
    overview,
    overviewType: overview === null ? null : overviewType,
    chargeItems: Array.isArray(data.charge_info) ? data.charge_info.flatMap(readChargeItem) : [],
  }
}

function isOverviewType(value: unknown): value is McpOverviewType {
  return value === 'HTML' || value === 'MARKDOWN' || value === 'JSON'
}

function readChargeItem(value: unknown): McpChargeItem[] {
  if (!isRecord(value)) return []
  const conditions = Array.isArray(value.conditions) ? value.conditions.filter(isRecord) : []
  if (value.type === 'freePlan') {
    const condition = (key: string) => conditionValue(conditions.find(item => Object.hasOwn(item, key))?.[key])
    return [{ kind: 'free-plan', planValue: condition('plan_value'), planUnit: condition('plan_unit'), creditValue: condition('credit_value') }]
  }
  const name = text(value.name)
  if (name === null) return []
  return [{
    kind: 'metered',
    name,
    conditions: conditions.flatMap(item => Object.values(item).flatMap(entry => {
      const label = conditionValue(entry)
      return label === null ? [] : [label]
    })),
    price: text(value.price),
    unit: text(value.unit),
  }]
}

function conditionValue(value: unknown): string | null {
  return typeof value === 'number' && Number.isFinite(value) ? String(value) : text(value)
}

function readTool(value: unknown): McpTool[] {
  if (!isRecord(value)) return []
  const name = text(value.name)
  if (name === null) return []
  const schema = isRecord(value.inputSchema) ? value.inputSchema : {}
  const required = new Set(Array.isArray(schema.required) ? schema.required.filter((item): item is string => typeof item === 'string') : [])
  const properties = isRecord(schema.properties) ? Object.entries(schema.properties) : []
  return [{
    name,
    description: text(value.description),
    parameters: properties.map(([key, property]) => readParameter(key, property, required)),
  }]
}

function readParameter(name: string, value: unknown, required: ReadonlySet<string>): McpToolParameter {
  const property = isRecord(value) ? value : {}
  const types = (Array.isArray(property.type) ? property.type : [property.type]).flatMap(item => {
    const type = text(item)
    return type === null ? [] : [type]
  })
  return { name, type: types.length === 0 ? null : types.join(' | '), required: required.has(name), description: text(property.description) }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isCount(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 0
}

function text(value: unknown): string | null {
  return typeof value === 'string' && value.trim() !== '' ? value : null
}

function shortString(value: unknown): string | null {
  return typeof value === 'string' && value !== '' && value.length <= 200 ? value : null
}

function httpsUrl(value: unknown): string | null {
  if (typeof value !== 'string') return null
  try {
    return new URL(value).protocol === 'https:' ? value : null
  } catch {
    // An unparsable icon is dropped; the card falls back to its initial.
    return null
  }
}
