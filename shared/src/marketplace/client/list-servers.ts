/** Browser MCP callers preserve upstream `requestId` metadata while omitting credentials and connection addresses. */
import type { ClientConnectionRpc } from '@deepseek-ai/dsh-client-connection/client'
import type {
  McpChargeItem, McpClassification, McpClassificationResult, McpDetailRequest, McpDetailResult, McpDisplay, McpDisplayResult, McpListFailure,
  McpListFailureKind, McpListRequest, McpListResult, McpServerSummary, McpTool, McpToolParameter, McpToolsResult,
} from '../mcp-types.ts'

/** List one page; rejects with an `AbortError` only when `signal` aborts. */
export type ListServers = (request: McpListRequest, signal: AbortSignal) => Promise<McpListResult>

const FAILURE_KINDS: ReadonlySet<string> = new Set<McpListFailureKind>(
  ['unconfigured', 'denied', 'rejected', 'unavailable', 'timeout', 'invalid-response'],
)

/**
 * @param rpc - connection RPC caller.
 * @returns a caller that maps transport failures and unreadable results to classified failures.
 */
export function createListServers(rpc: Pick<ClientConnectionRpc, 'call'>): ListServers {
  return async (request, signal) => {
    try {
      const result = await rpc.call('/api', 'mcpDirectory/list', { args: { request } }, signal)
      signal.throwIfAborted()
      if (!result.ok) return { ok: false, error: { kind: 'unavailable' } }
      return readResult(result.value) ?? { ok: false, error: { kind: 'invalid-response', ...requestIdMetadata(result.value) } }
    } catch (error) {
      if (signal.aborted) throw error
      return { ok: false, error: { kind: 'unavailable' } }
    }
  }
}

/** Read one saved code; caller cancellation rejects, other failures are classified. */
export type ReadServer = (request: McpDetailRequest, signal: AbortSignal) => Promise<McpDetailResult>

/**
 * @param rpc - connection RPC caller.
 * @returns a display-only detail reader that rejects mismatched codes and strips non-display fields.
 */
export function createReadServer(rpc: Pick<ClientConnectionRpc, 'call'>): ReadServer {
  return async (request, signal) => {
    try {
      signal.throwIfAborted()
      const result = await rpc.call('/api', 'mcpDirectory/readServer', { args: { request } }, signal)
      signal.throwIfAborted()
      if (!result.ok) return { ok: false, error: { kind: 'unavailable' } }
      const value: unknown = result.value
      if (isRecord(value) && value.ok === false) {
        const failure = readResult(value)
        if (failure !== undefined && !failure.ok) return failure
      }
      if (isRecord(value) && value.ok === true && isServer(value.server) && value.server.code === request.code) {
        return { ok: true, server: copyServer(value.server), ...requestIdMetadata(value) }
      }
      return { ok: false, error: { kind: 'invalid-response', ...requestIdMetadata(value) } }
    } catch (error) {
      if (signal.aborted) throw error
      return { ok: false, error: { kind: 'unavailable' } }
    }
  }
}

/** Official categories and counts; cancellation rejects, other failures are classified. */
export type ListClassifications = (signal: AbortSignal) => Promise<McpClassificationResult>

/** Read detail-page fields; caller cancellation rejects, other failures are classified. */
export type ReadDisplay = (request: McpDetailRequest, signal: AbortSignal) => Promise<McpDisplayResult>

/**
 * @param rpc - connection RPC caller.
 * @returns a detail-page reader that rejects mismatched codes and copies only declared fields.
 */
export function createReadDisplay(rpc: Pick<ClientConnectionRpc, 'call'>): ReadDisplay {
  return async (request, signal) => {
    try {
      signal.throwIfAborted()
      const result = await rpc.call('/api', 'mcpDirectory/readDisplay', { args: { request } }, signal)
      signal.throwIfAborted()
      if (!result.ok) return { ok: false, error: { kind: 'unavailable' } }
      const value: unknown = result.value
      if (!isRecord(value)) return { ok: false, error: { kind: 'invalid-response' } }
      if (value.ok === false) {
        const error = readFailure(value)
        if (error !== undefined) return { ok: false, error }
      }
      const display = value.ok === true ? readDisplay(value.display, request.code) : undefined
      return display === undefined
        ? { ok: false, error: { kind: 'invalid-response', ...requestIdMetadata(value) } }
        : { ok: true, display, ...requestIdMetadata(value) }
    } catch (error) {
      if (signal.aborted) throw error
      return { ok: false, error: { kind: 'unavailable' } }
    }
  }
}

/** List a server's tools; caller cancellation rejects, other failures are classified. */
export type ListTools = (request: McpDetailRequest, signal: AbortSignal) => Promise<McpToolsResult>

/**
 * @param rpc - connection RPC caller.
 * @returns a tool reader that copies only names, descriptions, and parameters.
 */
export function createListTools(rpc: Pick<ClientConnectionRpc, 'call'>): ListTools {
  return async (request, signal) => {
    try {
      signal.throwIfAborted()
      const result = await rpc.call('/api', 'mcpDirectory/listTools', { args: { request } }, signal)
      signal.throwIfAborted()
      if (!result.ok) return { ok: false, error: { kind: 'unavailable' } }
      const value: unknown = result.value
      if (!isRecord(value)) return { ok: false, error: { kind: 'invalid-response' } }
      if (value.ok === false) {
        const error = readFailure(value)
        if (error !== undefined) return { ok: false, error }
      }
      if (value.ok === true && Array.isArray(value.tools) && value.tools.every(isTool)) {
        return { ok: true, ...requestIdMetadata(value), tools: value.tools.map(({ name, description, parameters }) => ({
          name, description,
          parameters: parameters.map(({ name, type, required, description }) => ({ name, type, required, description })),
        })) }
      }
      return { ok: false, error: { kind: 'invalid-response', ...requestIdMetadata(value) } }
    } catch (error) {
      if (signal.aborted) throw error
      return { ok: false, error: { kind: 'unavailable' } }
    }
  }
}

function readDisplay(value: unknown, code: string): McpDisplay | undefined {
  if (!isRecord(value) || !isServer(value.server) || value.server.code !== code) return undefined
  const { averageCallTime, overview, overviewType, chargeItems } = value
  if ((averageCallTime !== null && !isCount(averageCallTime)) || !isNullableString(overview)
    || (overviewType !== null && overviewType !== 'HTML' && overviewType !== 'MARKDOWN' && overviewType !== 'JSON')
    || (overview === null) !== (overviewType === null)
    || !Array.isArray(chargeItems) || !chargeItems.every(isChargeItem)) return undefined
  return {
    server: copyServer(value.server), averageCallTime, overview, overviewType,
    chargeItems: chargeItems.map(item => item.kind === 'metered'
      ? { kind: 'metered', name: item.name, conditions: [...item.conditions], price: item.price, unit: item.unit }
      : { kind: 'free-plan', planValue: item.planValue, planUnit: item.planUnit, creditValue: item.creditValue }),
  }
}

function isChargeItem(value: unknown): value is McpChargeItem {
  if (!isRecord(value)) return false
  if (value.kind === 'free-plan') return isNullableString(value.planValue) && isNullableString(value.planUnit) && isNullableString(value.creditValue)
  return value.kind === 'metered' && typeof value.name === 'string' && Array.isArray(value.conditions)
    && value.conditions.every(item => typeof item === 'string') && isNullableString(value.price) && isNullableString(value.unit)
}

function isTool(value: unknown): value is McpTool {
  return isRecord(value) && typeof value.name === 'string' && isNullableString(value.description)
    && Array.isArray(value.parameters) && value.parameters.every(isParameter)
}

function isParameter(value: unknown): value is McpToolParameter {
  return isRecord(value) && typeof value.name === 'string' && isNullableString(value.type)
    && typeof value.required === 'boolean' && isNullableString(value.description)
}

function isNullableString(value: unknown): value is string | null {
  return value === null || typeof value === 'string'
}

function copyServer(server: McpServerSummary): McpServerSummary {
  const {
    code, name, description, type, serverType, status, statusText, provider, isOnekey, icon, classification, activateUserCount, callTotalCount,
  } = server
  return { code, name, description, type, serverType, status, statusText, provider, isOnekey, icon, classification, activateUserCount, callTotalCount }
}

/**
 * @param rpc - connection RPC caller.
 * @returns a reader of validated category codes, names, and counts, omitting other fields.
 */
export function createListClassifications(rpc: Pick<ClientConnectionRpc, 'call'>): ListClassifications {
  return async signal => {
    try {
      const result = await rpc.call('/api', 'mcpDirectory/classifications', { args: {} }, signal)
      signal.throwIfAborted()
      if (!result.ok) return { ok: false, error: { kind: 'unavailable' } }
      const value: unknown = result.value
      if (!isRecord(value)) return { ok: false, error: { kind: 'invalid-response' } }
      if (value.ok === false) {
        const error = readFailure(value)
        if (error !== undefined) return { ok: false, error }
      }
      if (value.ok === true && Array.isArray(value.items) && value.items.every(isClassification)) {
        return { ok: true, items: value.items.map(({ code, name, count }) => ({ code, name, count })), ...requestIdMetadata(value) }
      }
      return { ok: false, error: { kind: 'invalid-response', ...requestIdMetadata(value) } }
    } catch (error) {
      if (signal.aborted) throw error
      return { ok: false, error: { kind: 'unavailable' } }
    }
  }
}

function requestIdMetadata(value: unknown): Pick<McpListFailure, 'requestId'> {
  return isRecord(value) && typeof value.requestId === 'string' ? { requestId: value.requestId } : {}
}

function readFailure(value: Record<string, unknown>): McpListFailure | undefined {
  const error = isRecord(value.error) ? value.error : undefined
  if (typeof error?.kind !== 'string' || !FAILURE_KINDS.has(error.kind)) return undefined
  return {
    kind: error.kind as McpListFailureKind,
    ...(typeof error.status === 'number' ? { status: error.status } : {}),
    ...(typeof error.code === 'string' ? { code: error.code } : {}),
    ...(typeof error.requestId === 'string' ? { requestId: error.requestId } : {}),
    ...(typeof error.detail === 'string' ? { detail: error.detail } : {}),
  }
}

function isClassification(value: unknown): value is McpClassification {
  return isRecord(value) && typeof value.code === 'string' && value.code.trim() !== '' && typeof value.name === 'string'
    && isCount(value.count)
}

function readResult(value: unknown): McpListResult | undefined {
  if (!isRecord(value)) return undefined
  if (value.ok === false) {
    const error = readFailure(value)
    return error === undefined ? undefined : { ok: false, error }
  }
  if (value.ok !== true || !Array.isArray(value.items) || !value.items.every(isServer)) return undefined
  const { total, pageNo, pageSize } = value
  if (!isCount(total) || !isCount(pageNo) || pageNo < 1 || !isCount(pageSize) || pageSize < 1 || pageSize > 100
    || pageNo * pageSize > 10000 || value.items.length > pageSize) return undefined
  return { ok: true, items: value.items, total, pageNo, pageSize, ...requestIdMetadata(value) }
}

function isServer(value: unknown): value is McpServerSummary {
  return isRecord(value) && typeof value.code === 'string'
    && (value.type === 'OFFICIAL' || value.type === 'CUSTOMER')
    && ['name', 'description', 'serverType', 'status', 'statusText', 'provider', 'icon', 'classification']
      .every(key => value[key] === null || typeof value[key] === 'string')
    && (value.isOnekey === null || typeof value.isOnekey === 'boolean')
    && ['activateUserCount', 'callTotalCount'].every(key => value[key] === null || isCount(value[key]))
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isCount(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 0
}
