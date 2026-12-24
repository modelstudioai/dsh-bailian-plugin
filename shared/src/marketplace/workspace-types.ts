/** Workspace binding DTOs; credentials and endpoint headers never cross to the browser. */
import type { WorkspaceId } from '@deepseek-ai/dsh-workspace/types'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { McpListFailure } from './mcp-types.ts'
import type { UpstreamErrorDetails } from '../upstream-error.ts'

/** Read Host installations, a workspace's bindings, or all grants with includeGrants. */
export interface WorkspaceMcpRequest {
  workspaceId?: WorkspaceId
  sessionId?: SessionId
  includeGrants?: true
}

/** Change a Host installation, a workspace grant, or a session's use of that grant. */
export interface SetWorkspaceMcpRequest extends WorkspaceMcpRequest {
  action?: 'select'
  code: string
  enabled: boolean
  expectedRevision: number
}

/** A workspace grant and its state in the requested session. */
export interface WorkspaceMcpBindingView {
  code: string
  selected: boolean
  state: 'saved' | 'connecting' | 'ready' | 'failed' | 'unsupported'
  tools: string[]
}

/** Host-confirmed bindings for the configured Bailian account. */
export interface WorkspaceMcpSnapshot extends Omit<WorkspaceMcpRequest, 'includeGrants'> {
  revision: number
  bindings: WorkspaceMcpBindingView[]
  grants?: WorkspaceMcpGrant[]
  conversationWorkspaceId?: WorkspaceId
}

export interface WorkspaceMcpGrant {
  workspaceId: WorkspaceId
  code: string
}

/** A rejected write leaves bindings unchanged; unknown effects require a fresh read. */
export type WorkspaceMcpFailure = McpListFailure | (UpstreamErrorDetails & {
  kind: 'workspace-missing' | 'session-missing' | 'not-authorized' | 'not-active' | 'unsupported-endpoint' | 'conflict' | 'storage' | 'unknown-state' | 'cleanup'
})

/** Workspace configuration read or mutation outcome, safe for localized display. */
export type WorkspaceMcpResult =
  | { ok: true; value: WorkspaceMcpSnapshot }
  | { ok: false; error: WorkspaceMcpFailure }
