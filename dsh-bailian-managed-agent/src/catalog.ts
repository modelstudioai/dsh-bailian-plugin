import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-api-session-controller'
import type {} from '@deepseek-ai/dsh-workspace'
import type { Agent, ModelSelection } from '@deepseek-ai/dsh-agent'
import type { Workspace } from '@deepseek-ai/dsh-workspace/types'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { Remote, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import type { bailianAccount } from '../../shared/src/account.ts'
import { AgentsApi, maxArtifactBytes } from './agents-api.ts'
import { isAgentsApiModel } from './agent-models.ts'
import { sandboxChoice, selectedAgent, type AgentChoice, type EnvironmentTable } from './environment.ts'
import { defaultSandbox, parseLoop, sandboxBinding, serviceMcpReference, validateCustomAgent, withSandbox, type CloudLoop, type SandboxChoice } from './loop.ts'
import { cloudRoute, localRoute } from './modes.ts'
import { maxCloudUploadBytes } from './cloud-files.ts'
import { readUsage } from './usage.ts'
import type { LocalCollaboration } from './local-collaboration.ts'

export type CatalogKind = 'mcp' | 'skill'
export type CatalogItem = { id: string; name: string; detail: string; reference: Record<string, unknown> }
export type CatalogPage = { items: CatalogItem[]; more: boolean }

export function catalogRow(kind: CatalogKind, value: unknown, origin: string): CatalogItem | undefined {
  if (!value || typeof value !== 'object') return
  const row = value as Record<string, unknown>
  if (kind === 'skill') {
    if (row.status !== 'active' || typeof row.id !== 'string' || !row.id) return
    const version = typeof row.latest_version === 'string' && /^\d+\.\d+$/.test(row.latest_version) ? row.latest_version : undefined
    return { id: row.id, name: String(row.display_name || row.id), detail: version ?? '',
      reference: { type: 'skill_reference', skill_id: row.id, ...(version ? { version } : {}) } }
  }
  const meta = row.meta_info as { is_onekey?: unknown } | undefined
  const activated = row.server_status === 'ACTIVATED'
  const oneKey = row.type === 'OFFICIAL' && meta?.is_onekey === true && row.server_status === 'INACTIVE'
  const code = row.mcp_code
  if ((!activated && !oneKey) || typeof code !== 'string' || !/^[A-Za-z0-9_.:-]{1,64}$/.test(code)) return
  return { id: code, name: String(row.server_name || code), detail: activated ? '已启用' : '免开通',
    reference: serviceMcpReference(origin, code) }
}

export class LoopCatalog extends TypertRemoteService {
  static inject = ['sessionController', 'agentPresets', 'workspaceRegistry']

  constructor(ctx: Context, private readonly args: {
    account: ReturnType<typeof bailianAccount>; environments: EnvironmentTable;
    cloudWorkspace: () => Workspace | undefined
    cloudEnabled: () => boolean
    cloudDefaults: () => CloudLoop
    routeOf: (agent: Agent) => string | undefined
    setModel: (agent: Agent, selection: ModelSelection) => void
    localModels: () => readonly string[]
    collaboration: LocalCollaboration
  }) {
    super(ctx, 'bailianAgentStudioCatalog')
    this.account = args.account
    this.environments = args.environments
  }

  private readonly account: ReturnType<typeof bailianAccount>
  private readonly environments: EnvironmentTable

  @Remote({ resources: { session: (sessionId: SessionId) => sessionId } })
  getEnvironment(sessionId: SessionId) { return this.environments.get(sessionId) ?? null }

  private async withCloudSession<T>(sessionId: SessionId, load: (api: AgentsApi, remoteId: string) => Promise<T>, sandbox = false): Promise<T> {
    const remote = this.environments.get(sessionId)?.remote
    if (!remote || (sandbox && remote.environmentType === 'none') || remote.origin !== this.account.apiHost.get()) {
      throw new Error(sandbox ? '当前工作空间没有关联的云端沙箱会话。' : '当前工作空间没有关联的云端会话。')
    }
    const verify = () => {
      const current = this.environments.get(sessionId)?.remote
      if (current?.sessionId !== remote.sessionId || current.origin !== remote.origin || this.account.apiHost.get() !== remote.origin) {
        throw new Error('云端会话或工作空间已切换。')
      }
    }
    const key = await this.account.apiKey.get()
    if (!key) throw new Error('请先配置阿里云百炼 API Key。')
    verify()
    const result = await load(new AgentsApi(remote.origin, key), remote.sessionId)
    verify()
    return result
  }

  @Remote({ resources: { session: (sessionId: SessionId) => sessionId } })
  artifacts(sessionId: SessionId, after: string, signal: AbortSignal) {
    return this.withCloudSession(sessionId, async (api, remoteId) => ({
      ...await api.artifacts(remoteId, after, signal), maxBytes: maxArtifactBytes,
    }), true)
  }

  @Remote({ resources: { session: (sessionId: SessionId) => sessionId } })
  downloadArtifact(sessionId: SessionId, artifactId: string, signal: AbortSignal) {
    return this.withCloudSession(sessionId, (api, remoteId) => api.downloadArtifact(remoteId, artifactId, signal), true)
  }

  @Remote({ resources: { session: (sessionId: SessionId) => sessionId } })
  usage(sessionId: SessionId, signal: AbortSignal) {
    return this.withCloudSession(sessionId, (api, remoteId) => readUsage(this.ctx, api, remoteId, signal))
  }

  @Remote({ resources: { session: (sessionId: SessionId) => sessionId } })
  async configureCollaboration(sessionId: SessionId, workspaceId: string, enabled: boolean) {
    if (typeof enabled !== 'boolean') throw new Error('无效的本地协作设置。')
    const origin = this.sameWorkspace(workspaceId)
    const agent = await this.idleCloudAgent(sessionId)
    await agent.runMaintenance(async () => {
      this.sameWorkspace(workspaceId)
      const state = this.environments.get(sessionId)
      if (enabled && (state?.agent?.choice.mode === 'saved' || (!state?.agent && this.args.cloudDefaults().cloudAgentId))) {
        throw new Error('请为本地协作选择默认助手或自定义 Agent。')
      }
      await this.environments.put(sessionId, { ...state, selected: state?.selected ?? null, current: state?.current ?? null,
        localCollaboration: enabled ? { origin } : undefined,
      })
    })
  }

  @Remote({ resources: { session: (sessionId: SessionId) => sessionId } })
  getCollaboration(sessionId: SessionId) { return this.args.collaboration.view(sessionId) }

  @Remote({ resources: { session: (sessionId: SessionId) => sessionId } })
  decideCollaboration(sessionId: SessionId, requestId: string, action: string, workspaceId: string, context: string) {
    this.args.collaboration.decide(sessionId, requestId, action, workspaceId, context)
    return true
  }

  @Remote({ resources: { session: (sessionId: SessionId) => sessionId } })
  async getSandboxStatus(sessionId: SessionId, signal: AbortSignal) {
    const current = this.environments.get(sessionId)?.current
    if (!current || current.origin !== this.account.apiHost.get()) return null
    const key = await this.account.apiKey.get()
    if (!key || current.origin !== this.account.apiHost.get()) return null
    const { status } = await new AgentsApi(current.origin, key).environment(current.id, signal)
    if (current.origin !== this.account.apiHost.get()) return null
    return { id: current.id, status }
  }

  @Remote
  getCloudWorkspace() { return this.args.cloudWorkspace()?.id ?? null }

  @Remote
  async checkCloudConnection(workspaceId: string, signal: AbortSignal): Promise<boolean> {
    if (!this.args.cloudEnabled()) return false
    const origin = this.sameWorkspace(workspaceId)
    const key = await this.account.apiKey.get()
    if (!key || origin !== this.account.apiHost.get()) return false
    try {
      return await new AgentsApi(origin, key).checkConnection(AbortSignal.any([signal, AbortSignal.timeout(8000)]))
    } catch {
      return false
    }
  }

  @Remote
  listLocalModels() { return this.args.localModels() }

  private sameWorkspace(workspaceId: string) {
    const origin = this.account.apiHost.get()
    if (!origin || origin !== `https://${workspaceId}.cn-beijing.maas.aliyuncs.com`) {
      throw new Error('阿里云百炼工作空间已更改，请重新选择。')
    }
    return origin
  }

  private async resolveAgent(sessionId: SessionId) {
    const resolved = await this.ctx.sessionController.resolveAgent(sessionId)
    if ('error' in resolved) throw new Error('无法打开当前对话。')
    return resolved.agent
  }

  private async idleCloudAgent(sessionId: SessionId) {
    const agent = await this.resolveAgent(sessionId)
    if (this.args.routeOf(agent) !== cloudRoute) throw new Error('此操作仅支持阿里云百炼云端对话。')
    if (agent.status !== 'idle') throw new Error('请在当前轮结束后重试。')
    return agent
  }

  @Remote({ resources: { session: (sessionId: SessionId) => sessionId } })
  async selectLocalModel(sessionId: SessionId, model: string) {
    const agent = await this.resolveAgent(sessionId)
    await agent.runMaintenance(async () => {
      if (this.args.routeOf(agent) !== localRoute || !this.args.localModels().includes(model)) {
        throw new Error('所选对话模式或模型未启用。')
      }
      this.args.setModel(agent, { provider: localRoute, model })
    })
  }

  @Remote({ resources: { session: (sessionId: SessionId) => sessionId } })
  async selectAgent(sessionId: SessionId, workspaceId: string, choice: AgentChoice | null) {
    const selected = selectedAgent.nullable().parse(choice)
    if (selected?.mode === 'custom') validateCustomAgent(selected.value)
    if (selected?.mode === 'saved' && !isAgentsApiModel(selected.value.model)) {
      throw new Error('此 Agent 的模型不受阿里云百炼 Agents API 支持。')
    }
    const origin = this.sameWorkspace(workspaceId)
    const agent = await this.idleCloudAgent(sessionId)
    await agent.runMaintenance(async () => {
      this.sameWorkspace(workspaceId)
      const state = this.environments.get(sessionId)
      await this.environments.put(sessionId, {
        ...state, selected: state?.selected ?? null, current: state?.current ?? null,
        agent: selected ? { origin, choice: selected } : undefined,
      })
    })
  }

  @Remote
  async listEnvironments(after: string, signal: AbortSignal) {
    if (typeof after !== 'string' || after.length > 256) throw new Error('无效的沙箱查询。')
    const origin = this.account.apiHost.get()
    const key = await this.account.apiKey.get()
    if (!origin || !key || origin !== this.account.apiHost.get()) throw new Error('请先保存阿里云百炼工作空间配置。')
    const result = await new AgentsApi(origin, key).environments(after, signal)
    if (origin !== this.account.apiHost.get()) throw new Error('阿里云百炼工作空间已更改。')
    return result
  }

  @Remote({ resources: { session: (sessionId: SessionId) => sessionId } })
  async selectEnvironment(sessionId: SessionId, workspaceId: string, choice: SandboxChoice) {
    const selected = sandboxChoice.parse(choice)
    const origin = this.account.apiHost.get()
    if (selected.mode === 'existing' && (!origin || origin !== `https://${workspaceId}.cn-beijing.maas.aliyuncs.com`)) {
      throw new Error('阿里云百炼工作空间已更改，请重新选择沙箱。')
    }
    const agent = await this.idleCloudAgent(sessionId)
    await agent.runMaintenance(async () => {
      if (selected.mode === 'existing' && origin !== this.account.apiHost.get()) throw new Error('阿里云百炼工作空间已更改。')
      const state = this.environments.get(sessionId)
      if (state?.remote || state?.current) throw new Error('当前对话已绑定运行环境。请新开对话选择其他沙箱。')
      await this.environments.put(sessionId, {
        ...state,
        selected: { choice: selected, ...(selected.mode === 'existing' ? { origin } : {}),
          ...(selected.mode === 'new' ? { revision: randomUUID() } : {}) },
        current: state?.current ?? null,
      })
    })
  }

  @Remote({ resources: { session: (sessionId: SessionId) => sessionId } })
  async uploadSandboxFile(sessionId: SessionId, workspaceId: string, environmentId: string | null,
    filename: string, base64: string, signal: AbortSignal): Promise<string> {
    if (typeof filename !== 'string' || !/^[^/\\\x00-\x1f\x7f]+$/.test(filename) || filename === '.' || filename === '..'
      || Buffer.byteLength(filename) > 200 || typeof base64 !== 'string' || base64.length > Math.ceil(maxCloudUploadBytes / 3) * 4) {
      throw new Error('无效的上传文件。')
    }
    const bytes = Buffer.from(base64, 'base64')
    if (!bytes.length || bytes.length > maxCloudUploadBytes || bytes.toString('base64') !== base64) throw new Error('无效的上传内容。')
    const origin = this.sameWorkspace(workspaceId)
    const agent = await this.idleCloudAgent(sessionId)
    return agent.runMaintenance(async () => {
      const verify = () => {
        signal.throwIfAborted()
        this.sameWorkspace(workspaceId)
        if (!this.args.cloudEnabled() || this.args.routeOf(agent) !== cloudRoute) throw new Error('当前云端对话不可用。')
      }
      verify()
      const state = this.environments.get(sessionId)
      const defaults = this.args.cloudDefaults()
      const choice = state?.selected?.choice ?? defaultSandbox(defaults)
      const binding = sandboxBinding(state)
      if ((binding && (binding.origin !== origin || binding.type !== 'openai_hosted' || !binding.id))
        || (state?.selected?.choice.mode === 'existing' && state.selected.origin !== origin)) {
        throw new Error('当前对话的沙箱或工作空间已更改。')
      }
      const selectedId = state?.current?.id ?? (choice.mode === 'existing' ? choice.id : null)
      if (selectedId !== environmentId || (!selectedId && choice.mode !== 'new')) throw new Error('请重新确认当前对话的沙箱。')
      const key = await this.account.apiKey.get()
      verify()
      if (!key) throw new Error('请先保存阿里云百炼 API Key。')
      const api = new AgentsApi(origin, key)
      let environment
      if (selectedId) environment = await api.environment(selectedId, signal)
      else {
        const params = parseLoop(withSandbox(defaults, { mode: 'new' }))
        environment = await api.createEnvironment(params.environment, params.session.vault_ids, signal)
        // Reuse this environment on retry and when sending the conversation's first message.
        await this.environments.put(sessionId, {
          ...state, current: null, selected: { origin, choice: { mode: 'existing', id: environment.id } },
        })
      }
      const id = selectedId ?? environment.id
      // An already-bound, suspended environment can only be written by the upstream file API.
      if (!(binding?.id === id && environment.status === 'suspended')) await api.waitForEnvironment(id, environment.status, signal)
      verify()
      const fileId = await api.uploadSourceFile(filename, bytes, signal)
      verify()
      const path = await api.writeEnvironmentFile(id, fileId, `/workspace/dsh-${randomUUID()}-${filename}`, bytes.length, signal)
      verify()
      return path
    })
  }

  @Remote({ resources: { session: (sessionId: SessionId) => sessionId } })
  async reuseSandbox(sessionId: SessionId, workspaceId: string, environmentId: string, includeHistory: boolean, signal: AbortSignal) {
    if (typeof includeHistory !== 'boolean') throw new Error('无效的历史消息选项。')
    const origin = this.sameWorkspace(workspaceId)
    const agent = await this.idleCloudAgent(sessionId)
    return agent.runMaintenance(async () => {
      this.sameWorkspace(workspaceId)
      const state = this.environments.get(sessionId)
      if (!state?.current || state.current.origin !== origin || state.current.id !== environmentId) {
        throw new Error('当前沙箱已更改，请刷新后重试。')
      }
      const key = await this.account.apiKey.get()
      this.sameWorkspace(workspaceId)
      if (!key) throw new Error('请先保存阿里云百炼工作空间配置。')
      const { status } = await new AgentsApi(origin, key).environment(environmentId, signal)
      this.sameWorkspace(workspaceId)
      if (status !== 'ready' && status !== 'connected') throw new Error('当前沙箱暂不可复用。')

      const workspace = this.ctx.workspaceRegistry.list().find(item => item.sessionIds.includes(sessionId))
      const created = includeHistory
        ? await this.ctx.sessionController.fork({ sessionId })
        : await this.ctx.sessionController.create({ agentPreset: cloudRoute,
          ...(workspace ? { workspaceId: workspace.id } : { cwd: agent.session.header.cwd }),
        })
      await this.environments.put(created.sessionId, {
        selected: { choice: { mode: 'existing', id: environmentId }, origin }, current: null,
        ...(state.agent?.origin === origin ? { agent: state.agent } : {}),
      })
      this.sameWorkspace(workspaceId)
      return created
    })
  }

  @Remote
  async list(kind: CatalogKind, keywords: string, page: number, signal: AbortSignal): Promise<CatalogPage> {
    if ((kind !== 'skill' && kind !== 'mcp') || typeof keywords !== 'string' || keywords.length > 200
      || !Number.isInteger(page) || page < 1 || page > 200) throw new Error('无效的资源查询。')
    const origin = this.account.apiHost.get()
    const key = await this.account.apiKey.get()
    if (!origin || !key || origin !== this.account.apiHost.get()) throw new Error('请先保存阿里云百炼工作空间配置。')
    const size = 50
    const types = kind === 'mcp' ? ['OFFICIAL', 'CUSTOMER'] : [undefined]
    const pages = await Promise.all(types.map(async type => {
      const url = new URL(kind === 'mcp' ? '/api/v1/mcp/servers/list' : '/api/v1/skills', origin)
      url.search = new URLSearchParams({ pageNo: String(page), pageSize: String(size) }).toString()
      if (keywords.trim()) url.searchParams.set('keywords', keywords.trim())
      if (type) url.searchParams.set('type', type)
      const response = await fetch(url, {
        headers: { ...this.account.requestHeaders, Authorization: 'Bearer ' + key }, redirect: 'error',
        signal: AbortSignal.any([signal, AbortSignal.timeout(this.account.requestTimeout)]),
      })
      if (!response.ok) throw new Error('无法读取阿里云百炼资源列表。')
      const value = await response.json()
      const data = value?.data
      if (value?.success !== true || !Array.isArray(data?.items) || !Number.isSafeInteger(data.total)) {
        throw new Error('阿里云百炼资源列表响应无效。')
      }
      return { more: page * size < data.total, items: data.items.flatMap((row: unknown) => {
        const item = catalogRow(kind, row, origin)
        return item ? [item] : []
      }) as CatalogItem[] }
    }))
    if (origin !== this.account.apiHost.get()) throw new Error('阿里云百炼工作空间已更改。')
    return { items: [...new Map(pages.flatMap(result => result.items).map(item => [item.id, item])).values()],
      more: page < 200 && pages.some(result => result.more) }
  }
}
