import type { Context } from '@deepseek-ai/cordis'
import { bailianAccount } from '../../shared/src/account.ts'
import { BailianAutomation } from './host/automation.ts'

export const name = 'bailian-automation'
export const inject = ['bailianWorkspace']

export function apply(ctx: Context) {
  ctx.plugin(BailianAutomation, bailianAccount(ctx))
}
