import type { Context } from '@deepseek-ai/cordis'
import type { Agent, ModelSelection } from '@deepseek-ai/dsh-agent'

interface LegacyProjections {
  stateOf(session: Agent['session'], key: 'agentPreset'): string | null | undefined
  stateOf(session: Agent['session'], key: 'modelSelection'): { pending: ModelSelection | null } | undefined
}

export function sessionControls(ctx: Context) {
  const projections = ctx.get('sessionProjections') as unknown as LegacyProjections | undefined
  const hooks = new Map<Agent, () => void>()
  function preset(agent: Agent) {
    if (typeof ctx.agentPresets.presetForSession === 'function') return ctx.agentPresets.presetForSession(agent.session)
    return projections?.stateOf?.(agent.session, 'agentPreset') ?? ctx.agentPresets.composedPreset(agent.ctx) ?? null
  }

  function currentModel(agent: Agent): Readonly<ModelSelection> | undefined {
    if (agent.model) return agent.model.current()
    const pending = projections?.stateOf?.(agent.session, 'modelSelection')?.pending
    if (pending) return pending
    const header = agent.session.requestHeader()
    if (!header) return ctx.agentDefaultModel.currentSelection()
    const { provider, model, reasoningEffort } = header.config
    return { provider, model, ...(reasoningEffort === undefined || header.adapterDefaults?.reasoningEffort
      ? {} : { reasoningEffort }) }
  }

  function selectModel(agent: Agent, selection: ModelSelection) {
    if (agent.model) {
      agent.model.select(selection)
      return
    }
    // Older DSH keeps the next selection in the Session Controller. Save the
    // same event and read its projection for prompt assembly and request routing.
    // The scoped override does not save to the Host's profile-wide default.
    agent.session.append('model/selection', selection)
    if (hooks.has(agent)) return
    let assembled: Readonly<ModelSelection> | undefined
    const stopAssembly = agent.ctx.on('system-prompt/assemble', async (_assembly, _context, next) => {
      const selected = currentModel(agent)
      const result = await next()
      assembled = selected
      if (!selected) return result
      const { provider, model } = selected
      return { ...result, variables: { ...result.variables, provider, model } }
    }, { prepend: true })
    const stopRequest = agent.ctx.on('agent/request', async (_payload, next) => {
      const resolved = await next()
      if (!assembled) return resolved
      const { reasoningEffort: _inheritedEffort, ...config } = resolved
      return { ...config, ...assembled }
    }, { prepend: true })
    hooks.set(agent, () => { stopRequest(); stopAssembly() })
  }
  ctx.on('agent/disposed', ({ agent }) => {
    hooks.get(agent)?.()
    hooks.delete(agent)
  }, { global: true })
  ctx.effect(() => () => {
    for (const dispose of hooks.values()) dispose()
    hooks.clear()
  })
  return { preset, currentModel, selectModel }
}
