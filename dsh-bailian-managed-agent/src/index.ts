import { mkdir, realpath } from 'node:fs/promises'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/cordis-plugin-loader'
import type {} from '@deepseek-ai/dsh-app-boot'
import type {} from '@deepseek-ai/dsh-api-workspace-controller'
import type { Agent, ModelSelection } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-agent-default-model'
import type { PresetDefinition } from '@deepseek-ai/dsh-agent-preset-registry'
import type { AdapterRegistrationHandle } from '@deepseek-ai/dsh-llm'
import * as sessionApi from '@deepseek-ai/dsh-session'
import type { WorkspaceMcpController } from '../../shared/src/marketplace/workspace-controller.ts'
import Schema from '@deepseek-ai/schemastery'
import { bailianAccount, type BailianConversations } from '../../shared/src/account.ts'
import { bailianCloudWorkspaceDirectory } from '../../shared/src/config.js'
import { AgentsAdapter, cloudRoute, localRoute } from './adapter.ts'
import { cloudWorkspaceTitle, modeOf, modes } from './modes.ts'
import { LoopCatalog } from './catalog.ts'
import { defaultSandbox, instructionLimit, reasoningEfforts, reasoningSummaries, sandboxBinding, withAgent, withSandbox } from './loop.ts'
import { environmentDomain } from './environment.ts'
import { agentsApiModelIds, defaultAgentsModel, isAgentsApiModel, preferredAgentsModel } from './agent-models.ts'
import { agentTemplateNameLimit } from './agent-templates.ts'
import { cloudTraceEvent, type TraceRecord } from './trace.ts'
import { sessionControls } from './session-controls.ts'
import { LocalCollaboration } from './local-collaboration.ts'

declare module '@deepseek-ai/dsh-session/types' {
  interface PluginRecordMap {
    [cloudTraceEvent]: TraceRecord
  }
}

export const name = 'bailian-managed-agent'
export const inject = ['bailianWorkspace', 'llm', 'agents', 'agentPresets', 'agentDefaultModel', 'storageDomain', 'workspaceRegistry', 'dshHomePath']

type TraceWriter = (session: Agent['session'], type: typeof cloudTraceEvent, data: TraceRecord) => void

async function resolveTraceWriter(): Promise<TraceWriter> {
  const legacy = (sessionApi as { appendPluginRecord?: TraceWriter }).appendPluginRecord
  if (typeof legacy === 'function') return legacy
  // DSH moved writes to the store package while keeping the same record format.
  const storePackage = '@deepseek-ai/dsh-session-store'
  const { appendPluginRecord } = await import(storePackage) as { appendPluginRecord?: TraceWriter }
  if (typeof appendPluginRecord !== 'function') throw new Error('DSH session store does not expose appendPluginRecord')
  return appendPluginRecord
}

export const Config = Schema.object({
  cloudChat: Schema.boolean().default(true).description('启用阿里云百炼 Agents API 云端对话').volatile(),
  localToolChat: Schema.boolean().default(true).description('启用阿里云百炼 Agents API 本地工具对话').volatile(),
  models: Schema.array(Schema.string().min(1)).min(1).default([defaultAgentsModel]).description('预设模型偏好，使用首个受阿里云百炼 Agents API 支持的模型'),
  cloudModel: Schema.string().pattern(/^(?:[a-zA-Z0-9][a-zA-Z0-9_.:/-]{0,255})?$/).default('').volatile(),
  cloudInstructions: Schema.string().max(instructionLimit).default('').volatile(),
  cloudEffort: Schema.union(['', ...reasoningEfforts]).default('').volatile(),
  cloudSummary: Schema.union(['', ...reasoningSummaries]).default('').volatile(),
  cloudAgentId: Schema.string().max(64).default('').volatile(),
  cloudEnvironmentType: Schema.union(['none', 'openai_hosted']).default('none').volatile(),
  cloudEnvironmentId: Schema.string().default('').volatile(),
  cloudAgentOptions: Schema.string().default('').volatile(),
  cloudMcp: Schema.string().default('').volatile(),
  localAgentTemplates: Schema.array(Schema.object({
    id: Schema.string().pattern(/^[a-f0-9]{32}$/).required(),
    name: Schema.string().min(1).max(agentTemplateNameLimit).required(),
    value: Schema.object({
      cloudModel: Schema.string().pattern(/^[a-zA-Z0-9][a-zA-Z0-9_.:/-]{0,255}$/).required(),
      cloudInstructions: Schema.string().max(instructionLimit),
      cloudEffort: Schema.union(['', ...reasoningEfforts]),
      cloudSummary: Schema.union(['', ...reasoningSummaries]),
      cloudAgentOptions: Schema.string(),
      cloudMcp: Schema.string(),
      cloudSkills: Schema.string(),
    }).required(),
  })).default([]).volatile(),
  cloudSkills: Schema.string().default('').volatile(),
  cloudEnvironmentOptions: Schema.string().default('').volatile(),
  cloudSessionOptions: Schema.string().default('').volatile(),
  localTools: Schema.array(Schema.string().pattern(/^[a-zA-Z0-9_-]{1,64}$/)).max(32)
    .default(['glob', 'grep', 'read', 'write', 'edit', 'bash', 'pwsh', 'skill']).description('可声明给阿里云百炼的 DSH 工具名'),
})

const localPlugins: PresetDefinition['plugins'] = [
  { name: process.platform === 'win32' ? '@deepseek-ai/dsh-tool-pwsh' : '@deepseek-ai/dsh-tool-bash' },
  { name: '@deepseek-ai/dsh-tool-fs', config: { applyPatch: false } },
  { name: '@deepseek-ai/dsh-tool-fs-search', config: { sampleOverCapGlobResults: false } },
  { name: '@deepseek-ai/dsh-agent-instructions', config: { maxBytes: 65_536 } },
  { name: '@deepseek-ai/dsh-skill-filesystem' },
  { name: '@deepseek-ai/dsh-tool-skill' },
]

export async function apply(ctx: Context, config: ReturnType<typeof Config>) {
  const appendPluginRecord = await resolveTraceWriter().catch(error => {
    ctx.logger.warn('当前 DSH 无法记录阿里云百炼云端轨迹。', error)
    return undefined
  })
  const enabledRoutes = () => [
    ...(config.cloudChat.get() ? [cloudRoute] as const : []),
    ...(config.localToolChat.get() ? [localRoute] as const : []),
  ]
  const presetModel = preferredAgentsModel(config.models)
  const account = bailianAccount(ctx)
  const reservedPath = ctx.dshHomePath!(bailianCloudWorkspaceDirectory)
  let cloudPath = await realpath(reservedPath).catch(error => {
    if (error.code !== 'ENOENT') throw error
    return reservedPath
  })
  const cloudWorkspace = () => ctx.workspaceRegistry.list().find(workspace => workspace.path === cloudPath)
  const collaboration = new LocalCollaboration(ctx, account.apiHost.get, () => cloudWorkspace()?.id)
  ctx.effect(() => () => collaboration.dispose())
  account.observeCredential(ctx, () => collaboration.refreshAccount())
  const session = sessionControls(ctx)
  const routeFor = (agent: Agent, preset = session.preset(agent)) =>
    agent.session.header.cwd === cloudPath ? cloudRoute : modeOf(preset)?.id

  ctx.provide('bailianConversations', {
    enabled: () => enabledRoutes().length > 0,
    routeOf: agent => routeFor(agent),
    isTextCollaboration: agent => collaboration.isTextAgent(agent),
  } satisfies BailianConversations)
  const domain = await ctx.storageDomain.open(environmentDomain)
  ctx.effect(() => () => domain.close())
  const environments = domain.table('environments')
  const attempts = new WeakMap<Agent, { turn: number; step: number }>()
  ctx.on('agent/assistant-stream', ({ agent, frame }) => {
    if (frame.type === 'start') attempts.set(agent, { turn: frame.turn, step: frame.step })
    if (frame.type === 'end') attempts.delete(agent)
  })
  const workspaceMcp = () => ctx.get('bailianWorkspaceMcp') as WorkspaceMcpController | undefined
  const readLoop = () => {
    const cloudModel = config.cloudModel.get()
    return {
      cloudModel: isAgentsApiModel(cloudModel) ? cloudModel : '', cloudInstructions: config.cloudInstructions.get(),
      cloudEffort: config.cloudEffort.get(), cloudSummary: config.cloudSummary.get(),
      cloudAgentId: config.cloudAgentId.get(), cloudEnvironmentType: config.cloudEnvironmentType.get(),
      cloudEnvironmentId: config.cloudEnvironmentId.get(), cloudAgentOptions: config.cloudAgentOptions.get(),
      cloudMcp: config.cloudMcp.get(),
      cloudSkills: config.cloudSkills.get(), cloudEnvironmentOptions: config.cloudEnvironmentOptions.get(),
      cloudSessionOptions: config.cloudSessionOptions.get(),
    }
  }
  ctx.plugin(LoopCatalog, {
    account, environments, cloudWorkspace, collaboration, routeOf: routeFor, setModel: session.selectModel,
    cloudEnabled: () => config.cloudChat.get(), cloudDefaults: readLoop,
    localModels: () => config.localToolChat.get() ? agentsApiModelIds : [],
  })
  const adapter = new AgentsAdapter(account, enabledRoutes, agentsApiModelIds, config.localTools, (owner, origin) => {
    const loop = readLoop()
    const state = owner ? environments.get(owner) : undefined
    const selected = state?.selected
    const boundSandbox = sandboxBinding(state)
    let choice = selected?.choice ?? defaultSandbox(loop)
    if (boundSandbox?.type === 'openai_hosted') {
      if (boundSandbox.origin !== origin) throw new Error('当前沙箱属于之前的工作空间。请切回原工作空间，或新开对话。')
      // Keep the initial new-sandbox recipe for the Session fingerprint.
      if (choice.mode !== 'new') choice = boundSandbox.id ? { mode: 'existing', id: boundSandbox.id } : { mode: 'new' }
    } else if (boundSandbox?.type === 'none') {
      choice = { mode: 'none' }
    } else if (selected?.choice.mode === 'existing' && selected.origin !== origin) {
      throw new Error('阿里云百炼工作空间已更改，请为当前对话重新选择沙箱。')
    }
    if (state?.agent && state.agent.origin !== origin) throw new Error('阿里云百炼工作空间已更改，请为当前对话重新选择 Agent。')
    if (state?.agent?.choice.mode === 'saved' && !isAgentsApiModel(state.agent.choice.value.model)) {
      throw new Error('当前 Agent 的模型不受阿里云百炼 Agents API 支持，请重新选择 Agent。')
    }
    const agent = state?.agent ? withAgent(loop, state.agent.choice.value) : loop
    return { ...withSandbox(agent, choice), sandboxRevision: selected?.revision, boundSandbox, remote: state?.remote,
      localCollaboration: state?.localCollaboration?.origin === origin,
    }
  }, sessionId => workspaceMcp()?.registeredToolNames(sessionId) ?? [], sessionId => {
    const agent = ctx.agents.get(sessionId)
    const location = agent && attempts.get(agent)
    if (!agent || !location || !appendPluginRecord) return
    return entry => {
      if (attempts.get(agent) !== location) return
      appendPluginRecord(agent.session, cloudTraceEvent, { ...entry, ...location })
    }
  }, async (owner, remote, id) => {
    const state = environments.get(owner)
    const current = state?.current
    const next = id ? { id, origin: remote.origin }
      : remote.environmentType === 'openai_hosted' && current?.origin === remote.origin ? current : null
    const saved = state?.remote
    if (saved?.sessionId === remote.sessionId && saved.origin === remote.origin && saved.environmentType === remote.environmentType
      && saved.fingerprint === remote.fingerprint && saved.submission?.inputId === remote.submission?.inputId
      && saved.submission?.baseline === remote.submission?.baseline && current?.id === next?.id && current?.origin === next?.origin) return
    await environments.put(owner, { ...state, selected: state?.selected ?? null, current: next, remote })
      .catch(error => ctx.logger.warn(error))
  }, collaboration)
  let registration: AdapterRegistrationHandle | undefined
  const presets = new Map<string, () => Promise<void>>()
  let disposed = false
  let update = Promise.resolve()
  let pinTimer: ReturnType<typeof setTimeout> | undefined
  let previous: string | undefined
  const pinCloudWorkspace = async () => {
    if (disposed || !config.cloudChat.get()) return
    const [first, ...rest] = ctx.workspaceRegistry.list()
    const cloud = rest.find(workspace => workspace.path === cloudPath)
    if (first && cloud) await ctx.workspaceRegistry.insertBefore(cloud.id, first.id)
  }
  ctx.on('domain/changed', change => {
    if (change.domain !== 'workspace' || change.table !== '' || pinTimer !== undefined || !config.cloudChat.get()) return
    // The registry installs its new order after the storage event returns.
    pinTimer = setTimeout(() => {
      pinTimer = undefined
      update = update.then(pinCloudWorkspace).catch(error => ctx.logger.warn(error))
    }, 0)
  })
  const registry = ctx.agentPresets
  const listPresets = registry.list
  // Keep the historical preset resolvable for cold Sessions without offering it to new conversations.
  const visiblePresets: typeof listPresets = async function () {
    return (await listPresets.call(registry)).filter(preset => preset.id !== cloudRoute)
  }
  registry.list = visiblePresets
  ctx.effect(() => () => { if (registry.list === visiblePresets) registry.list = listPresets })
  const refresh = async () => {
    if (disposed) return
    const routes = enabledRoutes()
    const signature = routes.join(',')
    if (signature === previous) return
    if (registration) registration.replace(routes)
    else registration = ctx.llm.registerAdapter(routes, adapter)
    const definitions = [...new Set<keyof typeof modes>([cloudRoute, ...routes])]
    for (const [id, unregister] of presets) {
      if (definitions.some(route => route === id)) continue
      await unregister()
      presets.delete(id)
    }
    for (const route of definitions) {
      if (presets.has(route)) continue
      const { id, name, description } = modes[route]
      const unregister = await ctx.agentPresets.register({ id, name, description,
        order: route === cloudRoute ? 5 : 6, plugins: route === cloudRoute ? [] : localPlugins })
      presets.set(id, unregister)
    }
    if (config.cloudChat.get() && !cloudWorkspace()) {
      // Preserve DSH's first-use local workspace before adding the managed entry.
      if (ctx.workspaceRegistry.list().length === 0) {
        await ctx.get('workspaceController')?.initializeDefault(AbortSignal.timeout(5000)).catch(error => ctx.logger.debug(error))
      }
      await mkdir(reservedPath, { recursive: true, mode: 0o700 })
      cloudPath = (await ctx.workspaceRegistry.create(reservedPath, cloudWorkspaceTitle)).path
    }
    await pinCloudWorkspace().catch(error => ctx.logger.warn(error))
    previous = signature
  }
  const originalModels = new WeakMap<Agent, Readonly<ModelSelection>>()
  function selectModel(agent: Agent, preset: string | null | undefined) {
    const current = session.currentModel(agent)
    const mode = modeOf(routeFor(agent, preset ?? null))
    if (!mode) {
      if (modeOf(current?.provider)) {
        const fallback = originalModels.get(agent) ?? ctx.agentDefaultModel.currentSelection()
        if (!modeOf(fallback.provider)) session.selectModel(agent, fallback)
      }
      originalModels.delete(agent)
      return
    }
    if (current?.provider === mode.id && isAgentsApiModel(current.model)) return
    if (current && !modeOf(current.provider)) originalModels.set(agent, current)
    session.selectModel(agent, { provider: mode.id, model: presetModel })
  }
  ctx.on('agent/created', async ({ agent }) => {
    const preset = ctx.agentPresets.composedPreset(agent.ctx) ?? session.preset(agent)
    if (agent.session.header.cwd === cloudPath && preset !== cloudRoute) await ctx.agentPresets.recompose(agent.ctx, cloudRoute)
    if (routeFor(agent, preset)) selectModel(agent, preset)
  })
  const presetChanges = new WeakMap<Agent, { preset: string }>()
  ctx.on('agent-preset/selected', (id, preset) => {
    const agent = ctx.agents.get(id)
    if (!agent) return
    const pending = presetChanges.get(agent)
    if (pending) {
      pending.preset = preset
      return
    }
    if (!routeFor(agent, preset) && !modeOf(session.currentModel(agent)?.provider)) return
    const change = { preset }
    presetChanges.set(agent, change)
    const reportFailure = (error: unknown) => {
      if (presetChanges.get(agent) === change) presetChanges.delete(agent)
      ctx.logger.error('Could not prepare the Agent after changing its preset.', error)
    }
    try {
      void agent.runMaintenance(async signal => {
        // The preset event is emitted during Session publication. Append the model
        // selection afterward, with the turn held until MCP registrations are ready.
        await Promise.resolve()
        try {
          let selected: string
          do {
            signal.throwIfAborted()
            selected = change.preset
            const wasCloud = session.currentModel(agent)?.provider === cloudRoute
            if (agent.session.header.cwd === cloudPath && selected !== cloudRoute) await ctx.agentPresets.recompose(agent.ctx, cloudRoute)
            selectModel(agent, selected)
            if (wasCloud !== (session.currentModel(agent)?.provider === cloudRoute)) {
              await workspaceMcp()?.reconcilePresetChange()
            }
          } while (selected !== change.preset)
        } finally {
          presetChanges.delete(agent)
        }
      }).catch(reportFailure)
    } catch (error) {
      reportFailure(error)
    }
  })
  ctx.on('loader/volatile-update', () => {
    update = update.then(refresh).catch(error => { ctx.logger.error(error) })
  })
  ctx.effect(() => async () => {
    disposed = true
    clearTimeout(pinTimer)
    await update
    registration?.()
    await Promise.all([...presets.values()].map(unregister => unregister()))
  })
  await refresh()
}
