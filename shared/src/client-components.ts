import type { Context } from '@deepseek-ai/cordis'
import type { ClientWorkspaceModel } from '@deepseek-ai/dsh-api-workspace-controller/client'
import type { ConnectionHandle } from '@deepseek-ai/dsh-client-connection/client'
import type { PluginInventorySnapshot } from '@deepseek-ai/dsh-host-plugin-inventory/types'
import { registerBailianSettings } from './client.tsx'

type Component = {
  moduleName: string
  plugin: { name: string; inject: string[]; apply(ctx: Context): void }
}

const initialRetryMs = 500
const maxRetryMs = 30_000

function hideManagedWorkspace(ctx: Context, id: string): () => void {
  const list = ctx.get('workspaces', false)?.list as ClientWorkspaceModel | undefined
  if (!list || typeof list.upsertView !== 'function') {
    const style = document.createElement('style')
    style.textContent = `[data-row-key="${CSS.escape('workspace:' + id)}"] { display: none }`
    document.head.append(style)
    return () => style.remove()
  }
  const original = Object.getOwnPropertyDescriptor(list, 'getSnapshot')
  const read = list.getSnapshot.bind(list)
  type Snapshot = ReturnType<typeof read>
  let projection: { source: Snapshot; visible: Snapshot } | undefined
  const readVisibleWorkspaces = () => {
    const current = read()
    if (current !== projection?.source) {
      projection = { source: current, visible: { ...current, items: current.items.filter(item => item.workspaceId !== id) } }
    }
    return projection.visible
  }
  // Refresh native subscribers without changing the Host's workspace or Session records.
  const refresh = () => {
    const workspace = read().items.find(item => item.workspaceId === id)
    if (workspace) list.upsertView(workspace)
  }
  list.getSnapshot = readVisibleWorkspaces
  refresh()
  return () => {
    if (Object.getOwnPropertyDescriptor(list, 'getSnapshot')?.value !== readVisibleWorkspaces) return
    if (original) Object.defineProperty(list, 'getSnapshot', original)
    else Reflect.deleteProperty(list, 'getSnapshot')
    refresh()
  }
}

/** A package's browser module can outlive the Host entries for its individual features. */
export function mountBailianComponents(ctx: Context, components: readonly Component[]): void {
  registerBailianSettings(ctx)
  const { rpc } = ctx.get('connection') as ConnectionHandle
  const mounted = new Map<Component, ReturnType<typeof ctx.plugin>>()
  const agent = components.find(component => component.plugin.name === 'bailian-managed-agent')
  let hiddenWorkspace: string | undefined
  let restoreWorkspace: (() => void) | undefined
  let request: AbortController | undefined
  let reconcile = Promise.resolve()
  let retry: ReturnType<typeof setTimeout> | undefined
  let retryDelay = initialRetryMs

  function refresh() {
    clearTimeout(retry)
    request?.abort()
    const current = request = new AbortController()
    reconcile = reconcile.then(async () => {
      if (current.signal.aborted) return
      const response = await rpc.call('/api', 'pluginInventory/list', { args: {} },
        AbortSignal.any([current.signal, AbortSignal.timeout(10_000)])).catch(() => undefined)
      if (current.signal.aborted) return
      const inventory = response?.ok ? response.value as PluginInventorySnapshot : undefined
      if (!Array.isArray(inventory?.entries)) {
        // A failed startup read supplies no enablement state. Existing menus stay mounted
        // and a fresh query can populate a newly opened browser even without another event.
        retry = setTimeout(refresh, retryDelay)
        retryDelay = Math.min(retryDelay * 2, maxRetryMs)
        return
      }
      retryDelay = initialRetryMs
      const { entries } = inventory
      const enabled = new Set(entries.filter(entry => entry.enabled).map(entry => entry.moduleName))
      const unloading: Promise<unknown>[] = []
      for (const [component, fiber] of mounted) {
        if (enabled.has(component.moduleName)) continue
        mounted.delete(component)
        unloading.push(Promise.resolve(fiber.dispose()))
      }
      await Promise.allSettled(unloading)
      if (current.signal.aborted) return
      for (const component of components) {
        if (enabled.has(component.moduleName) && !mounted.has(component)) {
          mounted.set(component, ctx.plugin(component.plugin))
        }
      }
      if (agent) {
        let hidden: string | undefined
        if (!enabled.has(agent.moduleName)) {
          const workspace = await rpc.call('/api', 'bailianConfiguration/managedWorkspaceId', { args: {} },
            AbortSignal.any([current.signal, AbortSignal.timeout(10_000)]))
          if (current.signal.aborted || !workspace.ok) return
          if (typeof workspace.value === 'string') hidden = workspace.value
        }
        if (hidden !== hiddenWorkspace) {
          restoreWorkspace?.()
          hiddenWorkspace = hidden
          restoreWorkspace = hidden ? hideManagedWorkspace(ctx, hidden) : undefined
        }
      }
    }).catch(error => { if (!current.signal.aborted) ctx.logger.warn(error) })
  }

  ctx.effect(() => {
    const sync = () => {
      retryDelay = initialRetryMs
      refresh()
    }
    const stopChanges = ctx.remote.$on('plugin-manager/changed', sync)
    const stopReset = ctx.on('connection/reset', sync)
    refresh()
    return () => {
      stopChanges()
      stopReset()
      request?.abort()
      clearTimeout(retry)
      restoreWorkspace?.()
    }
  }, 'bailian: synchronize component menus')
}
