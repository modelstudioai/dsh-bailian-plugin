import type { Context } from '@deepseek-ai/cordis'
import { mountBailianComponents } from '../../../shared/src/client-components.ts'
import { apply as settings, inject as settingsInject } from './settings.tsx'
import { mountModes } from './modes.tsx'
import { mountCloudChatProcess, mountCloudTrajectory } from './trajectory.ts'
import { mountOrderedTrajectoryView } from './trajectory-view.tsx'

export const inject = [...settingsInject, 'sessions', 'workspaces', 'uiWorkspace', 'uiConversation']

function mount(ctx: Context) {
  settings(ctx)
  mountCloudTrajectory(ctx)
  mountCloudChatProcess(ctx)
  mountOrderedTrajectoryView(ctx)
  mountModes(ctx)
}

export const feature = { name: 'bailian-managed-agent', inject, apply: mount }

export function apply(ctx: Context) {
  mountBailianComponents(ctx, [{ moduleName: 'dsh-bailian-managed-agent', plugin: feature }])
}
