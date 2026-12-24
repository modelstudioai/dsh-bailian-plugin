import Schema from '@deepseek-ai/schemastery'
import { settingsId, workspaceIdPattern } from './config.js'
import { BailianConfigurationController } from './validation.ts'
import { createBailianWorkspace } from './workspace.ts'

export const name = settingsId
export const inject = ['credentials']
export { keyRef } from './workspace.ts'
export const Config = Schema.object({
  workspaceId: Schema.string().pattern(workspaceIdPattern).volatile(),
})

export function apply(ctx, config) {
  return applyWorkspace(ctx, () => config.workspaceId.get())
}

export async function applyWorkspace(ctx, legacyWorkspaceId) {
  const workspace = createBailianWorkspace(ctx, legacyWorkspaceId)
  await workspace.refresh()
  if (ctx.get('bailianWorkspace', false)) {
    throw new Error('Bailian workspace credentials are already managed in this profile')
  }
  ctx.provide('bailianWorkspace', workspace)
  ctx.plugin(BailianConfigurationController, workspace)
}
