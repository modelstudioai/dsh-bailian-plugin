/** Durable workspace bindings and Agent-scoped MCP connections, separate from the global MCP manager. */
import { createHash } from 'node:crypto'
import { type Context, type Fiber, Service } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/cordis-plugin-loader'
import { brandString, type Branded } from '@deepseek-ai/dsh-brand'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-workspace'
import type { WorkspaceId } from '@deepseek-ai/dsh-workspace/types'
import { defineDomain, domainTable, type Domain, type KvTable } from '@deepseek-ai/dsh-storage-domain'
import { Remote, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import { z } from 'zod'
import type { McpDirectoryControllerConfig } from './controller.ts'
import type {} from './controller.ts'
import { canAuthorizeMcp } from './mcp-types.ts'
import * as connection from './workspace-connection.ts'
import type { SetWorkspaceMcpRequest, WorkspaceMcpBindingView, WorkspaceMcpGrant, WorkspaceMcpRequest, WorkspaceMcpResult, WorkspaceMcpSnapshot } from './workspace-types.ts'

/** Per-operation and shutdown budgets for workspace MCP connections. */
export interface WorkspaceMcpConfig extends McpDirectoryControllerConfig {
  toolCallTimeout: number
  closeTimeout: number
  observeCredential?: (ctx: Context, changed: () => void) => void
  supportsAgent?: (agent: Agent) => boolean
  hostInstallations?: boolean
  automaticWorkspaceGrants?: boolean
  conversationWorkspace?: { id: WorkspaceId; enabled: () => boolean; includes: (agent: Agent) => boolean }
}

type BindingId = string & Branded<'BailianWorkspaceMcpBinding'>
const bindingSchema = z.object({
  workspaceId: z.string().min(1).transform(value => brandString<WorkspaceId>(value)).optional(),
  apiHost: z.url(),
  code: z.string().min(1).max(200),
  endpoint: z.url(),
  transport: z.enum(['streamable-http', 'sse']),
  selectedSessionIds: z.array(z.string().min(1).transform(value => brandString<SessionId>(value))).optional(),
})
type Binding = z.infer<typeof bindingSchema>
const spec = defineDomain({ name: 'bailian_workspace_mcp', version: 1, tables: {
  bindings: domainTable<BindingId, Binding>(bindingSchema),
} })
const installedSpec = defineDomain({ ...spec, name: 'bailian_installed_mcp' })

interface Mounted {
  agent: Agent
  binding: Binding
  apiKey: string
  sessionId: SessionId
  fiber: Fiber
  status: {
    state: WorkspaceMcpBindingView['state']
    tools: string[]
    retired: boolean
    attempts: number
    retryReady?: boolean
    retryTimer?: ReturnType<typeof setTimeout>
    /** Absent only until connection apply starts; disposal then prevents startup. */
    close?: () => Promise<void>
  }
  cleanupFailed: boolean
}

/** Installations and workspace grants survive Host restarts; tools mount in eligible Agent scopes. */
export class WorkspaceMcpController extends TypertRemoteService {
  static inject = ['mcpDirectory', 'workspaceRegistry', 'storageDomain', 'agents', 'tools']
  private domain!: Domain<typeof spec> | Domain<typeof installedSpec>
  private table!: KvTable<BindingId, Binding>
  private readonly mounted = new Map<Agent, Map<BindingId, Mounted>>()
  private revision = 0
  private stopped = false
  private tail: Promise<void> = Promise.resolve()
  private shutdownPromise: Promise<void> | undefined

  /** @param ctx - Host context with workspace, storage, and Agent services. @param config - live account settings and connection budgets. */
  constructor(ctx: Context, private readonly config: WorkspaceMcpConfig) {
    super(ctx, 'bailianWorkspaceMcp')
  }

  protected async [Service.init](): Promise<void> {
    this.domain = this.config.hostInstallations
      ? await this.ctx.storageDomain.open(installedSpec)
      : await this.ctx.storageDomain.open(spec)
    this.table = this.domain.table('bindings')
    this.ctx.effect(() => () => this.shutdown(), 'bailian-workspace-mcp.shutdown')
    // Final unload must interrupt restored connections that keep initialization pending.
    this.ctx.on('internal/plugin', fiber => {
      if (fiber === this.ctx.fiber && fiber.uid === null) return this.shutdown()
    }, { global: true })
    this.ctx.on('agent/created', async () => { await this.enqueue(() => this.reconcile()) }, { global: true })
    this.ctx.on('agent/disposed', async ({ agent }) => {
      await this.enqueue(async () => {
        for (const record of this.mounted.get(agent)?.values() ?? []) await this.unmount(record)
        this.mounted.delete(agent)
      })
    }, { global: true })
    this.ctx.on('agent/pre-step', async (_payload, next) => {
      await this.enqueue(() => this.reconcile())
      return next()
    }, { global: true })
    this.ctx.on('domain/changed', (change) => {
      if (this.config.hostInstallations || change.domain !== 'workspace') return
      this.observeReconcile()
    })
    this.ctx.on('loader/volatile-update', () => {
      this.revision++
      this.observeReconcile()
    })
    this.config.observeCredential?.(this.ctx, () => {
      this.revision++
      this.observeReconcile()
    })
    await this.reconcile()
  }

  /**
   * Read saved installations or grants and connection state for the current account.
   * @param request - installation or workspace selector.
   * @param signal - read cancellation.
   * @returns current state, or a failure when workspace or stored state is unavailable.
   */
  @Remote
  async list(request: WorkspaceMcpRequest, signal: AbortSignal): Promise<WorkspaceMcpResult> {
    signal.throwIfAborted()
    await this.tail
    signal.throwIfAborted()
    if (this.stopped) return rejected('unavailable')
    const failure = this.validateTarget(request)
    if (failure !== undefined) return rejected(failure)
    try {
      return { ok: true, value: this.snapshot(request) }
    } catch {
      return rejected('unknown-state')
    }
  }

  /**
   * Save or remove this plugin's local installation or grant.
   * @param request - scope, server code, requested state, and last read revision.
   * @param signal - cancellation before the durable commit; cancellation afterward needs a fresh read.
   * @returns committed bindings and connection states; storage or cleanup failures remain visible.
   */
  @Remote
  async set(request: SetWorkspaceMcpRequest, signal: AbortSignal): Promise<WorkspaceMcpResult> {
    return this.enqueue(async () => {
      signal.throwIfAborted()
      if (this.stopped) return rejected('unavailable')
      const failure = this.validateTarget(request)
      if (failure !== undefined) return rejected(failure)
      if (!this.config.hostInstallations && request.workspaceId === undefined) return rejected('workspace-missing')
      if (!Number.isSafeInteger(request.expectedRevision) || request.expectedRevision !== this.revision) return rejected('conflict')
      if (typeof request.code !== 'string' || request.code.length === 0 || request.code.length > 200
        || typeof request.enabled !== 'boolean'
        || (request.action !== undefined && (request.action !== 'select' || this.config.automaticWorkspaceGrants
          || this.config.hostInstallations))) return rejected('rejected')
      const apiHost = this.config.apiHost.get()
      const apiKey = await this.config.apiKey.get()
      if (!apiHost || !apiKey) return rejected('unconfigured')
      const id = bindingId(request.workspaceId, apiHost, request.code)
      if (request.action === 'select') {
        const sessionId = request.sessionId
        if (sessionId === undefined) return rejected('session-missing')
        const binding = this.table.get(id)
        if (binding === undefined) return rejected('not-authorized')
        const selectedSessionIds = binding.selectedSessionIds ?? []
        if (selectedSessionIds.includes(sessionId) !== request.enabled) {
          if (!request.enabled && !await this.withdraw(id, sessionId)) return rejected('cleanup')
          try {
            signal.throwIfAborted()
            await this.table.put(id, { ...binding, selectedSessionIds: request.enabled
              ? [...selectedSessionIds, sessionId] : selectedSessionIds.filter(id => id !== sessionId) })
          } catch (error) {
            await this.reconcile()
            signal.throwIfAborted()
            return storageFailure(error)
          }
        }
      } else if (request.enabled) {
        const detail = await this.ctx.mcpDirectory.detail(request.code, signal)
        if (!detail.ok) return detail
        if (!canAuthorizeMcp(detail.server)) return rejected('not-active')
        if (detail.server.type === 'CUSTOMER' && detail.server.serverType !== 'HTTP' && detail.server.serverType !== 'SSE') {
          return rejected('unsupported-endpoint')
        }
        const endpoint = detail.endpoint ?? (detail.server.type === 'OFFICIAL' && detail.server.isOnekey === true
          ? new URL(`/api/v1/mcps/${encodeURIComponent(request.code)}/mcp`, apiHost).href : null)
        const transport = endpointTransport(endpoint, apiHost)
        if (transport === undefined || endpoint === null) return rejected('unsupported-endpoint')
        const currentKey = await this.config.apiKey.get()
        if (request.expectedRevision !== this.revision || apiHost !== this.config.apiHost.get() || apiKey !== currentKey) {
          return rejected('conflict')
        }
        const failure = this.validateTarget(request)
        if (failure !== undefined) return rejected(failure)
        signal.throwIfAborted()
        try {
          await this.table.put(id, { apiHost, code: request.code, endpoint, transport,
            ...(request.workspaceId === undefined ? {} : { workspaceId: request.workspaceId,
              selectedSessionIds: this.table.get(id)?.selectedSessionIds ?? [] }) })
        } catch (error) {
          return storageFailure(error)
        }
      } else {
        // Removing the saved binding is permitted only after all owned tools are withdrawn.
        if (!await this.withdraw(id)) return rejected('cleanup')
        try {
          signal.throwIfAborted()
          await this.table.delete(id)
        } catch (error) {
          await this.reconcile()
          signal.throwIfAborted()
          return storageFailure(error)
        }
      }
      this.revision++
      await this.reconcile()
      return { ok: true, value: this.snapshot(request) }
    })
  }

  /** Wait until saved MCP installations reflect the latest Agent preset and model. */
  reconcilePresetChange(): Promise<void> {
    return this.enqueue(() => this.reconcile())
  }

  /** Model adapters may forward only registered tools owned by this live session. */
  registeredToolNames(sessionId: SessionId): string[] {
    const agent = this.ctx.agents.get(sessionId)
    if (agent === undefined) return []
    return [...(this.mounted.get(agent)?.values() ?? [])]
      .flatMap(record => record.status.state === 'ready' && !record.status.retired ? record.status.tools : [])
  }

  private validateTarget({ workspaceId, sessionId, includeGrants }: WorkspaceMcpRequest): 'workspace-missing' | 'session-missing' | undefined {
    if (this.config.hostInstallations) {
      if (workspaceId !== undefined || includeGrants !== undefined) return 'workspace-missing'
      return sessionId === undefined ? undefined : 'session-missing'
    }
    if (workspaceId === undefined) return includeGrants && sessionId === undefined ? undefined : 'workspace-missing'
    if (workspaceId === this.config.conversationWorkspace?.id && this.config.conversationWorkspace.enabled()) {
      return sessionId === undefined ? undefined : 'session-missing'
    }
    const workspace = this.ctx.workspaceRegistry.get(workspaceId)
    if (workspace === undefined) return 'workspace-missing'
    if (sessionId !== undefined && !workspace.sessionIds.includes(sessionId)) return 'session-missing'
  }

  private snapshot({ workspaceId, sessionId, includeGrants }: WorkspaceMcpRequest): WorkspaceMcpSnapshot {
    const host = this.config.apiHost.get()
    const agent = sessionId === undefined ? undefined : this.ctx.agents.get(sessionId)
    const mounted = agent === undefined ? undefined : this.mounted.get(agent)
    const unsupported = agent !== undefined && this.config.supportsAgent?.(agent) === false
    const bindings: WorkspaceMcpBindingView[] = []
    const grants: WorkspaceMcpGrant[] = []
    const visible = includeGrants === true ? new Set(this.ctx.workspaceRegistry.list().map(workspace => workspace.id)) : undefined
    const conversation = this.config.conversationWorkspace
    const conversationWorkspaceId = visible !== undefined && conversation?.enabled() ? conversation.id : undefined
    if (conversationWorkspaceId !== undefined) visible?.add(conversationWorkspaceId)
    for (const [id, binding] of this.table.entries()) {
      if (binding.apiHost !== host) continue
      if (binding.workspaceId !== undefined && visible?.has(binding.workspaceId)) grants.push({ workspaceId: binding.workspaceId, code: binding.code })
      if (binding.workspaceId !== workspaceId) continue
      if (this.config.hostInstallations) {
        const statuses = [...this.mounted.values()].flatMap(entries => {
          const record = entries.get(id)
          return record === undefined ? [] : [record.status]
        })
        const states = statuses.map(status => status.state)
        const state = states.includes('failed') ? 'failed' : states.includes('connecting') ? 'connecting'
          : states.includes('ready') ? 'ready' : 'saved'
        const tools = state === 'ready' ? [...new Set(statuses.flatMap(status => status.tools))] : []
        bindings.push({ code: binding.code, selected: true, state, tools })
        continue
      }
      const selected = sessionId !== undefined && (this.config.automaticWorkspaceGrants || binding.selectedSessionIds?.includes(sessionId)) === true
      const status = mounted?.get(id)?.status
      const state = selected ? (unsupported ? 'unsupported' : status?.state ?? 'saved') : 'saved'
      bindings.push({ code: binding.code, selected, state, tools: state === 'ready' ? status?.tools ?? [] : [] })
    }
    return { ...(workspaceId === undefined ? {} : { workspaceId }), ...(sessionId === undefined ? {} : { sessionId }),
      revision: this.revision, bindings, ...(visible === undefined ? {} : { grants }),
      ...(conversationWorkspaceId === undefined ? {} : { conversationWorkspaceId }) }
  }

  private workspaceOf(agent: Agent): { workspaceId: WorkspaceId; sessionId: SessionId } | undefined {
    const seen = new Set<string>()
    let session = agent.session
    while (!seen.has(session.id)) {
      seen.add(session.id)
      const workspace = this.ctx.workspaceRegistry.list().find(item => item.sessionIds.includes(session.id))
      if (workspace !== undefined) return { workspaceId: workspace.id, sessionId: session.id }
      const parent = session.header.parentSession
      if (parent === undefined) return undefined
      const parentWorkspace = this.ctx.workspaceRegistry.list().find(item => item.sessionIds.includes(parent))
      if (parentWorkspace !== undefined) return { workspaceId: parentWorkspace.id, sessionId: parent }
      const parentAgent = this.ctx.agents.get(parent)
      if (parentAgent === undefined) return undefined
      session = parentAgent.session
    }
    return undefined
  }

  private async withdraw(id: BindingId, sessionId?: SessionId): Promise<boolean> {
    let clean = true
    for (const entries of this.mounted.values()) {
      const record = entries.get(id)
      if (record === undefined || (sessionId !== undefined && record.sessionId !== sessionId)) continue
      if (await this.unmount(record)) entries.delete(id)
      else clean = false
    }
    if (!clean) await this.reconcile()
    return clean
  }

  private grantsFor(agent: Agent, target: ReturnType<WorkspaceMcpController['workspaceOf']>,
    host: string | undefined, bindings: Iterable<[BindingId, Binding]>): Map<BindingId, Binding> {
    if (this.config.hostInstallations) {
      return new Map([...bindings].filter(([, binding]) => binding.apiHost === host && binding.workspaceId === undefined))
    }
    const conversation = this.config.conversationWorkspace
    const conversationId = conversation?.enabled() && conversation.includes(agent) ? conversation.id : undefined
    const byCode = new Map<string, [BindingId, Binding]>()
    for (const [id, binding] of bindings) {
      if (binding.apiHost !== host || binding.workspaceId === undefined) continue
      if (target !== undefined && binding.workspaceId === target.workspaceId
        && (this.config.automaticWorkspaceGrants || binding.selectedSessionIds?.includes(target.sessionId))) {
        byCode.set(binding.code, [id, binding])
      } else if (binding.workspaceId === conversationId && !byCode.has(binding.code)) {
        byCode.set(binding.code, [id, binding])
      }
    }
    return new Map(byCode.values())
  }

  private async reconcile(): Promise<void> {
    if (this.stopped) return
    const host = this.config.apiHost.get()
    const apiKey = await this.config.apiKey.get()
    const bindings = [...this.table.entries()]
    const agents = new Map(this.ctx.agents.list().filter(agent => this.config.supportsAgent?.(agent) !== false).map(agent => {
      const target = this.config.hostInstallations ? undefined : this.workspaceOf(agent)
      return [agent, { sessionId: target?.sessionId ?? agent.session.id, grants: this.grantsFor(agent, target, host, bindings) }] as const
    }))
    const retries = new Map<Agent, Map<BindingId, number>>()
    for (const [agent, entries] of this.mounted) {
      const target = agents.get(agent)
      for (const [id, record] of entries) {
        const current = target?.grants.get(id)
        const valid = current !== undefined && target?.sessionId === record.sessionId
          && record.apiKey === apiKey && current.endpoint === record.binding.endpoint && current.transport === record.binding.transport
        const retry = valid && record.status.retryReady === true
        if (valid && !record.status.retired && !retry) continue
        if (await this.unmount(record)) {
          entries.delete(id)
          if (retry) {
            let byBinding = retries.get(agent)
            if (!byBinding) retries.set(agent, byBinding = new Map())
            byBinding.set(id, record.status.attempts + 1)
          }
        }
      }
      if (entries.size === 0) this.mounted.delete(agent)
    }
    if (!host || !apiKey) return
    const startup: Promise<void>[] = []
    for (const [agent, target] of agents) {
      for (const [id, binding] of target.grants) {
        let entries = this.mounted.get(agent)
        if (entries?.has(id)) continue
        if (entries === undefined) this.mounted.set(agent, entries = new Map())
        const status: Mounted['status'] = { state: 'connecting', tools: [], retired: false, attempts: retries.get(agent)?.get(id) ?? 0 }
        const onState = (state: typeof status.state) => {
          if (status.retired) return
          status.state = state
          if (state === 'ready') status.attempts = 0
          if (state === 'failed' && status.retryTimer === undefined && status.attempts < 3) {
            const delay = 1000 * 3 ** status.attempts
            status.retryTimer = setTimeout(() => { status.retryReady = true; this.observeReconcile() }, delay)
          }
        }
        const fiber = agent.ctx.plugin(connection, {
          serverName: `bailian_${id.slice(0, 24)}`, endpoint: binding.endpoint, transport: binding.transport, apiKey,
          requestHeaders: this.config.requestHeaders,
          startupTimeoutMs: this.config.requestTimeout, toolCallTimeoutMs: this.config.toolCallTimeout,
          closeTimeoutMs: this.config.closeTimeout,
          onCleanupReady: (close) => { status.close = close },
          onState,
          onTools: (tools) => { if (!status.retired) status.tools = tools },
        })
        const record: Mounted = { agent, binding, apiKey, sessionId: target.sessionId, fiber, status, cleanupFailed: false }
        entries.set(id, record)
        startup.push(fiber.await().then(() => {}, () => { onState('failed') }))
      }
    }
    await Promise.all(startup)
  }

  private async unmount(record: Mounted): Promise<boolean> {
    if (record.cleanupFailed) return false
    record.status.retired = true
    clearTimeout(record.status.retryTimer)
    let clean = true
    try {
      // An unstarted apply has no handle; do not yield before disposing that Fiber.
      if (record.status.close !== undefined) await record.status.close()
    } catch (error) {
      clean = false
    }
    try {
      await Promise.resolve(record.fiber.dispose())
    } catch (error) {
      clean = false
    }
    try {
      while (record.fiber.inertia !== undefined) await record.fiber.inertia
    } catch (error) {
      clean = false
    }
    if (clean) return true
    record.cleanupFailed = true
    record.status.state = 'failed'
    this.ctx.logger.error('Bailian workspace MCP cleanup could not be confirmed. Restart the Host before reconnecting.')
    return false
  }

  /** One shutdown owner keeps storage available until queued work and connection disposal settle. */
  private shutdown(): Promise<void> {
    if (this.shutdownPromise !== undefined) return this.shutdownPromise
    this.stopped = true
    this.shutdownPromise = this.tail.then(async () => {
      let clean = true
      for (const entries of this.mounted.values()) {
        for (const record of entries.values()) if (!await this.unmount(record)) clean = false
      }
      this.mounted.clear()
      try {
        await this.domain.close()
      } catch (error) {
        clean = false
      }
      if (!clean) throw new Error('Bailian workspace MCP cleanup failed; restart the Host before reconnecting')
    })
    return this.shutdownPromise
  }

  private observeReconcile(): void {
    void this.enqueue(() => this.reconcile()).catch(() => {
      this.ctx.logger.error('Bailian workspace MCP state could not be reconciled. Reopen the marketplace to inspect saved bindings.')
    })
  }

  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.tail.then(operation)
    this.tail = result.then(() => {}, () => {})
    return result
  }
}

function bindingId(workspaceId: WorkspaceId | undefined, apiHost: string, code: string): BindingId {
  const identity = workspaceId === undefined ? [apiHost, code] : [workspaceId, apiHost, code]
  return brandString<BindingId>(createHash('sha256').update(JSON.stringify(identity)).digest('hex'))
}

function endpointTransport(endpoint: string | null, apiHost: string): Binding['transport'] | undefined {
  if (endpoint === null) return undefined
  try {
    const url = new URL(endpoint)
    const host = new URL(apiHost)
    if (url.protocol !== 'https:' || url.username !== '' || url.password !== '' || url.search !== '' || url.hash !== '') return undefined
    if (url.origin !== host.origin && !(url.hostname.endsWith('.maas.aliyuncs.com') && url.port === '')) return undefined
    if (url.pathname.endsWith('/mcp')) return 'streamable-http'
    if (url.pathname.endsWith('/sse')) return 'sse'
    return undefined
  } catch {
    return undefined
  }
}

function rejected(kind: Extract<WorkspaceMcpResult, { ok: false }>['error']['kind']): WorkspaceMcpResult {
  return { ok: false, error: { kind } }
}

function storageFailure(error: unknown): WorkspaceMcpResult {
  return rejected(typeof error === 'object' && error !== null && 'code' in error && error.code === 'unknown-state'
    ? 'unknown-state' : 'storage')
}
