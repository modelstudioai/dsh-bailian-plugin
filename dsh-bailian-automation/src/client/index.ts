import type { Context } from '@deepseek-ai/cordis'
import { mountBailianComponents } from '../../../shared/src/client-components.ts'
import { mountAutomation } from './automation.tsx'

export const inject = ['slots', 'locale', 'configForms', 'connection', 'remote', 'remote.credentials']

export const feature = { name: 'bailian-automation', inject, apply: mountAutomation }

export function apply(ctx: Context) {
  mountBailianComponents(ctx, [{ moduleName: 'dsh-bailian-automation', plugin: feature }])
}
