import type { Context } from '@deepseek-ai/cordis'
import type { ConnectionHandle } from '@deepseek-ai/dsh-client-connection/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import { InstalledMcpDirectoryPage } from '../../../shared/src/marketplace/client/McpDirectoryPage.tsx'
import { McpDirectoryIcon } from '../../../shared/src/marketplace/client/McpDirectoryIcon.tsx'
import { createListClassifications, createListServers, createListTools, createReadDisplay, createReadServer } from '../../../shared/src/marketplace/client/list-servers.ts'
import { createWorkspaceBindings } from '../../../shared/src/marketplace/client/workspace-bindings.ts'
import { en, zh } from '../../../shared/src/marketplace/client/locales.ts'
import { registerBailianSettings } from '../../../shared/src/client.tsx'
import { mountBailianComponents } from '../../../shared/src/client-components.ts'

export const inject = ['slots', 'locale', 'configForms', 'connection', 'remote', 'remote.credentials']

function mount(ctx: Context): void {
  const namespace = 'mcpDirectory'
  const messages = {
    zh: {
      ...zh,
      errorUnconfigured: '请先在设置 → 阿里云百炼配置中填写 Workspace ID 和 API Key。',
      tabWorkspace: '已安装', workspaceEmpty: '暂无已安装的 MCP', addToWorkspace: '安装到 DSH',
      detailFailed: '未能读取服务详情，仍可移除该服务。', workspaceLoading: '正在读取已安装的 MCP',
      bindingSaved: '已安装', bindingNotAdded: '未安装', bindingNotActive: '服务尚未开通，无法安装。',
      bindingUnknown: '未能确认安装状态，请刷新后再操作。', bindingConflict: '安装记录已更改，请检查最新状态后重试。',
      bindingStorage: '安装记录未能保存，请检查主机存储后重试。',
      bindingCleanup: '连接清理未能确认，请重启 DSH 后重新移除该服务。',
    },
    en: {
      ...en,
      errorUnconfigured: 'Enter your Workspace ID and API Key in Settings → 阿里云百炼配置.',
      tabWorkspace: 'Installed', workspaceEmpty: 'No installed MCP services', addToWorkspace: 'Install in DSH',
      detailFailed: 'Could not read service details. You can still remove this service.', workspaceLoading: 'Reading installed MCP services',
      bindingSaved: 'Installed', bindingNotAdded: 'Not installed', bindingNotActive: 'Activate this service before installing it.',
      bindingUnknown: 'Could not confirm the installation state. Refresh before trying again.',
      bindingConflict: 'The installation changed. Check its current state before retrying.',
      bindingStorage: 'Could not save the installation. Check host storage before retrying.',
      bindingCleanup: 'Connection cleanup could not be confirmed. Restart DSH, then remove this service again.',
    },
  }
  ctx.effect(() => ctx.locale.register(namespace, messages), 'bailian-mcp: dictionaries')
  const t = ctx.locale.bind(namespace)
  const { form, configured } = registerBailianSettings(ctx)
  const rpc = (ctx.get('connection') as ConnectionHandle).rpc
  const queries = {
    listServers: createListServers(rpc),
    listClassifications: createListClassifications(rpc),
    readServer: createReadServer(rpc),
    readDisplay: createReadDisplay(rpc),
    listTools: createListTools(rpc),
    ...createWorkspaceBindings(rpc),
  }
  ctx.slots.inject('main', () => ctx.slots.register({
    name: 'main', key: 'mcp-directory', locale: namespace,
    inject: () => ({ hooks: { configuration: form, configured }, ...queries }),
  }, InstalledMcpDirectoryPage))
  ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
    name: 'sidebar.panellist', id: 'mcp-directory', order: 20, locale: namespace,
    label: () => t('title'),
  }, McpDirectoryIcon))
}

export const feature = { name: 'bailian-mcp', inject, apply: mount }

export function apply(ctx: Context) {
  mountBailianComponents(ctx, [{ moduleName: 'dsh-bailian-mcp', plugin: feature }])
}
