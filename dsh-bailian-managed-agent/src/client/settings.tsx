import { useState, useSyncExternalStore } from 'react'
import type { Context } from '@deepseek-ai/cordis'
import { Switch } from '@deepseek-ai/dsh-client-ui-primitives'
import { registerBailianSettings } from '../../../shared/src/client.tsx'
import { CloudDefaults } from './configuration.tsx'
import css from './settings.module.css'

export const inject = ['slots', 'configForms', 'connection', 'remote', 'remote.credentials']

type Modes = { cloudChat?: boolean; localToolChat?: boolean }

export function apply(ctx: Context) {
  const settings = registerBailianSettings(ctx)
  const form = ctx.configForms.get<Modes>('bailian-managed-agent')

  function AgentStudioSettings() {
    const snapshot = useSyncExternalStore(form.subscribe.bind(form), form.getSnapshot.bind(form))
    const [saving, setSaving] = useState(false)
    const [message, setMessage] = useState('')
    async function change(mode: keyof Modes, checked: boolean) {
      setSaving(true)
      setMessage('')
      try {
        const accepted = await form.mutate([{ op: 'set', path: [mode], value: checked }], snapshot.revision)
        if (!accepted) setMessage('保存失败，请刷新设置后重试。')
      } catch {
        setMessage('保存失败，请刷新设置后重试。')
      } finally {
        setSaving(false)
      }
    }
    if (snapshot.status !== 'ready') return null
    const disabled = !snapshot.writable || saving
    return <section className={css.section} aria-label="阿里云百炼 AgentStudio">
      <h3>阿里云百炼 AgentStudio</h3>
      <div className={css.card}>
        <div className={css.row}>
          <span>云端对话</span>
          <Switch label="云端对话" checked={snapshot.value?.cloudChat ?? true} disabled={disabled}
            onChange={checked => void change('cloudChat', checked)} />
        </div>
        <div className={css.row}>
          <span>本地工具对话</span>
          <Switch label="本地工具对话" checked={snapshot.value?.localToolChat ?? true} disabled={disabled}
            onChange={checked => void change('localToolChat', checked)} />
        </div>
        <div className={css.row}>
          <span>云端对话默认值</span>
          <CloudDefaults ctx={ctx} />
        </div>
        {message && <p className={css.error} role="status">{message}</p>}
      </div>
    </section>
  }

  ctx.effect(() => settings.registerSection('bailian-managed-agent', AgentStudioSettings), 'bailian-managed-agent: settings')
}
