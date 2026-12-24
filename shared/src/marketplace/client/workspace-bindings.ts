/** Browser callers for Host-owned Bailian workspace bindings; no credentials reach the view. */
import type { ClientConnectionRpc } from '@deepseek-ai/dsh-client-connection/client'
import type {
  SetWorkspaceMcpRequest, WorkspaceMcpBindingView, WorkspaceMcpFailure, WorkspaceMcpGrant, WorkspaceMcpRequest, WorkspaceMcpResult,
} from '../workspace-types.ts'

/** Read confirmed bindings; caller cancellation rejects, other failures are classified. */
export type ReadWorkspaceBindings = (request: WorkspaceMcpRequest, signal: AbortSignal) => Promise<WorkspaceMcpResult>

/** Write once with a revision guard; transport failure has unknown effects and requires a fresh read. */
export type SetWorkspaceBinding = (request: SetWorkspaceMcpRequest, signal: AbortSignal) => Promise<WorkspaceMcpResult>

const FAILURE_KINDS: ReadonlySet<string> = new Set<WorkspaceMcpFailure['kind']>([
  'unconfigured', 'denied', 'rejected', 'unavailable', 'timeout', 'invalid-response',
  'workspace-missing', 'session-missing', 'not-authorized', 'not-active', 'unsupported-endpoint', 'conflict', 'storage', 'unknown-state', 'cleanup',
])

/**
 * @param rpc - connection RPC caller.
 * @returns read and single-write callbacks; callers must reread after an unconfirmed write, never retry it automatically.
 */
export function createWorkspaceBindings(rpc: Pick<ClientConnectionRpc, 'call'>): {
  readWorkspaceBindings: ReadWorkspaceBindings
  setWorkspaceBinding: SetWorkspaceBinding
} {
  const call = async (method: 'list' | 'set', request: WorkspaceMcpRequest | SetWorkspaceMcpRequest, signal: AbortSignal): Promise<WorkspaceMcpResult> => {
    const unknownEffect: WorkspaceMcpResult = { ok: false, error: { kind: 'unknown-state' } }
    try {
      signal.throwIfAborted()
      const result = await rpc.call('/api', `bailianWorkspaceMcp/${method}`, { args: { request } }, signal)
      signal.throwIfAborted()
      if (!result.ok) return method === 'set' ? unknownEffect : { ok: false, error: { kind: 'unavailable' } }
      return readResult(result.value, request) ?? (method === 'set' ? unknownEffect : { ok: false, error: { kind: 'invalid-response' } })
    } catch (error) {
      if (signal.aborted) throw error
      return method === 'set' ? unknownEffect : { ok: false, error: { kind: 'unavailable' } }
    }
  }
  return {
    readWorkspaceBindings: (request, signal) => call('list', request, signal),
    setWorkspaceBinding: (request, signal) => call('set', request, signal),
  }
}

function readResult(value: unknown, request: WorkspaceMcpRequest): WorkspaceMcpResult | undefined {
  if (!isRecord(value)) return undefined
  if (value.ok === false) {
    const error = isRecord(value.error) ? value.error : undefined
    if (typeof error?.kind !== 'string' || !FAILURE_KINDS.has(error.kind)) return undefined
    return { ok: false, error: {
      kind: error.kind as WorkspaceMcpFailure['kind'],
      ...(typeof error.status === 'number' ? { status: error.status } : {}),
      ...(typeof error.code === 'string' ? { code: error.code } : {}),
      ...(typeof error.requestId === 'string' ? { requestId: error.requestId } : {}),
      ...(typeof error.detail === 'string' ? { detail: error.detail } : {}),
    } }
  }
  if (value.ok !== true || !isRecord(value.value)) return undefined
  const snapshot = value.value
  if (snapshot.workspaceId !== request.workspaceId || snapshot.sessionId !== request.sessionId || typeof snapshot.revision !== 'number'
    || !Number.isSafeInteger(snapshot.revision) || snapshot.revision < 0
    || !Array.isArray(snapshot.bindings) || !snapshot.bindings.every(isBinding)
    || new Set(snapshot.bindings.map(binding => binding.code)).size !== snapshot.bindings.length) return undefined
  const grants = snapshot.grants
  if (request.includeGrants && (!Array.isArray(grants) || !grants.every(isGrant))) return undefined
  const conversationWorkspaceId = snapshot.conversationWorkspaceId
  if (conversationWorkspaceId !== undefined && (typeof conversationWorkspaceId !== 'string' || conversationWorkspaceId.length === 0)) return undefined
  return { ok: true, value: {
    ...(request.workspaceId === undefined ? {} : { workspaceId: request.workspaceId }),
    ...(request.sessionId === undefined ? {} : { sessionId: request.sessionId }),
    revision: snapshot.revision,
    bindings: snapshot.bindings.map(({ code, selected, state, tools }) => ({ code, selected, state, tools })),
    ...(request.includeGrants && Array.isArray(grants)
      ? { grants: grants.map(({ workspaceId, code }) => ({ workspaceId, code })) } : {}),
    ...(request.includeGrants && typeof conversationWorkspaceId === 'string'
      ? { conversationWorkspaceId: conversationWorkspaceId as WorkspaceMcpGrant['workspaceId'] } : {}),
  } }
}

function isGrant(value: unknown): value is WorkspaceMcpGrant {
  return isRecord(value) && typeof value.workspaceId === 'string' && value.workspaceId.length > 0
    && typeof value.code === 'string' && value.code.length > 0
}

function isBinding(value: unknown): value is WorkspaceMcpBindingView {
  return isRecord(value) && typeof value.code === 'string' && value.code.trim() !== ''
    && typeof value.selected === 'boolean' && Array.isArray(value.tools) && value.tools.every(tool => typeof tool === 'string')
    && (value.state === 'saved' || value.state === 'connecting' || value.state === 'ready' || value.state === 'failed' || value.state === 'unsupported')
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
