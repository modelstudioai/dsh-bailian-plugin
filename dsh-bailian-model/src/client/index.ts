import type { Context } from '@deepseek-ai/cordis'
import type { ConnectionHandle } from '@deepseek-ai/dsh-client-connection/client'
import { registerBailianSettings } from '../../../shared/src/client.tsx'
import { mountBailianComponents } from '../../../shared/src/client-components.ts'
import type { MarketQuery, MarketResult } from '../market-types.ts'
import { ModelStudioPage, ModelStudioIcon } from './page.tsx'

export const inject = ['slots', 'configForms', 'connection', 'remote', 'remote.credentials']

function mount(ctx: Context) {
  const { configured, form } = registerBailianSettings(ctx)
  const rpc = (ctx.get('connection') as ConnectionHandle).rpc
  async function list(query: MarketQuery, signal: AbortSignal): Promise<MarketResult> {
    const response = await rpc.call('/api', 'bailianMarket/list', { args: { query } }, signal)
    return response.ok ? response.value as MarketResult : { ok: false, code: 'unavailable' }
  }
  ctx.slots.inject('main', () => ctx.slots.register({
    name: 'main', key: 'bailian-modelstudio',
    inject: () => ({ hooks: { configured, configuration: form }, list }),
  }, ModelStudioPage))
  ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
    name: 'sidebar.panellist', id: 'bailian-modelstudio', order: 22,
    label: () => '阿里云百炼模型广场',
  }, ModelStudioIcon))
}

export const feature = { name: 'bailian-model', inject, apply: mount }

export function apply(ctx: Context) {
  mountBailianComponents(ctx, [{ moduleName: 'dsh-bailian-model', plugin: feature }])
}
