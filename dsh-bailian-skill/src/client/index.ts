import type { Context } from '@deepseek-ai/cordis'
import type { ConnectionHandle } from '@deepseek-ai/dsh-client-connection/client'
import { InstalledSkillMarketplacePage } from '../../../shared/src/marketplace/client/SkillMarketplacePage.tsx'
import { SkillMarketplaceIcon } from '../../../shared/src/marketplace/client/SkillMarketplaceIcon.tsx'
import { createSkillApi } from '../../../shared/src/marketplace/client/skill-api.ts'
import { en, zh, type McpDirectoryKey } from '../../../shared/src/marketplace/client/locales.ts'
import { registerBailianSettings } from '../../../shared/src/client.tsx'
import { mountBailianComponents } from '../../../shared/src/client-components.ts'

export const inject = ['slots', 'locale', 'configForms', 'connection', 'remote', 'remote.credentials']

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface LocaleNamespaceMap {
    bailianSkill: McpDirectoryKey
  }
}

function mount(ctx: Context) {
  const namespace = 'bailianSkill'
  const messages = {
    zh: {
      ...zh,
      errorUnconfigured: '请先在设置 → 阿里云百炼配置中填写 Workspace ID 和 API Key。',
      tabWorkspace: '已安装', addToWorkspace: '安装到 DSH',
      skillWorkspaceEmpty: '暂无已安装的技能', skillWorkspaceLoading: '正在读取已安装的技能',
      skillDetailFailed: '未能读取技能详情，仍可移除该技能。', skillSaved: '已安装', skillNotActive: '该技能当前不可安装。',
      skillConflict: '安装记录已更改，请检查最新状态后重试。', skillNameConflict: '已有同名技能，请移除冲突技能后重试。',
    },
    en: {
      ...en,
      errorUnconfigured: 'Enter your Workspace ID and API Key in Settings → 阿里云百炼配置.',
      tabWorkspace: 'Installed', addToWorkspace: 'Install in DSH',
      skillWorkspaceEmpty: 'No installed skills', skillWorkspaceLoading: 'Reading installed skills',
      skillDetailFailed: 'Could not read skill details. You can still remove this skill.',
      skillSaved: 'Installed', skillNotActive: 'This skill is unavailable for installation.',
      skillConflict: 'The installation changed. Check its current state before retrying.',
      skillNameConflict: 'A skill with this name already exists. Remove the conflicting skill before retrying.',
    },
  }
  ctx.effect(() => ctx.locale.register(namespace, messages), 'bailian-skill: dictionaries')
  const t = ctx.locale.bind(namespace)
  const { form, configured } = registerBailianSettings(ctx)
  const api = createSkillApi((ctx.get('connection') as ConnectionHandle).rpc)
  ctx.slots.inject('main', () => ctx.slots.register({
    name: 'main', key: 'bailian-skill-marketplace', locale: namespace,
    inject: () => ({ hooks: { configured, configuration: form }, ...api }),
  }, InstalledSkillMarketplacePage))
  ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
    name: 'sidebar.panellist', id: 'bailian-skill-marketplace', order: 21,
    locale: namespace, label: () => t('skillTitle'),
  }, SkillMarketplaceIcon))
}

export const feature = { name: 'bailian-skill', inject, apply: mount }

export function apply(ctx: Context) {
  mountBailianComponents(ctx, [{ moduleName: 'dsh-bailian-skill', plugin: feature }])
}
