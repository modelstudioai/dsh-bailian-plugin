import type { Context } from '@deepseek-ai/cordis'
import { readProfilePatches } from '@deepseek-ai/dsh-app-boot'
import type {} from '../../shared/src/account.ts'
import { settingsId, workspaceIdPattern } from '../../shared/src/config.js'
import { applyWorkspace, inject, name } from '../../shared/src/index.js'
import { migrateComponentPatches } from './component-migration.ts'

export { inject, name }

export async function apply(ctx: Context) {
  await applyWorkspace(ctx, () => {
    const profile = ctx.get('profileContext')
    if (!profile) return
    // The old entry's object config is incompatible with the workspace group's list config.
    // Read the old setting in the same precedence order DSH applies overlays.
    const patch = readProfilePatches('dsh', profile).findLast(item =>
      item.id === settingsId && item.insert === undefined && Object.hasOwn(item, 'config')
      && (!item.name || item.name === 'dsh-bailian-plugin'),
    )
    const workspaceId = (patch?.config as { workspaceId?: unknown } | undefined)?.workspaceId
    if (typeof workspaceId === 'string' && workspaceIdPattern.test(workspaceId)) return workspaceId
  })
  // DSH reconciles group entries after a component toggle. Keep the workspace
  // service and its revision alive while updating the legacy overlay fallback.
  ctx.on('internal/update', async () => { await ctx.bailianWorkspace.refresh() })
  migrateComponentPatches(ctx)
}
