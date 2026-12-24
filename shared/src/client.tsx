import { useEffect, useId, useState, useSyncExternalStore, type ComponentType, type FormEvent } from 'react'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-api-remotes/client'
import type {} from '@deepseek-ai/dsh-client-ui-settings/client'
import type { ConnectionHandle } from '@deepseek-ai/dsh-client-connection/client'
import { Button, IconQuestionOutlineRegular, Input, Tag, Tooltip } from '@deepseek-ai/dsh-client-ui-primitives'
import { keyName, settingsId, workspaceIdPattern } from './config.js'
import type { WorkspaceView } from './workspace.ts'
import type { SaveWorkspaceResult } from './validation.ts'
import css from './configuration.module.css'

type WorkspaceSettings = { workspaceId?: string }

export function registerBailianSettings(ctx: Context) {
  const existing = ctx.get('bailianClientSettings', false) as ReturnType<typeof createBailianSettings> | undefined
  if (existing) return existing
  const settings = createBailianSettings(ctx)
  ctx.provide('bailianClientSettings', settings)
  return settings
}

function createBailianSettings(ctx: Context) {
  let sections: readonly { id: string; Component: ComponentType }[] = []
  const sectionListeners = new Set<() => void>()
  function subscribeSections(listener: () => void) {
    sectionListeners.add(listener)
    return () => { sectionListeners.delete(listener) }
  }
  const getSections = () => sections
  function registerSection(id: string, Component: ComponentType) {
    function update(next: typeof sections) {
      sections = next
      for (const listener of sectionListeners) listener()
    }
    const section = { id, Component }
    update([...sections, section])
    return () => update(sections.filter(existing => existing !== section))
  }
  const legacyForm = ctx.configForms.get<WorkspaceSettings>(settingsId)
  const rpc = (ctx.get('connection') as ConnectionHandle).rpc
  const listeners = new Set<() => void>()
  let snapshot: { revision: number | undefined; value: WorkspaceView | undefined } = { revision: undefined, value: undefined }
  let requestId = 0
  function publish(view: WorkspaceView) {
    if (view.revision === snapshot.value?.revision) return
    snapshot = { revision: (snapshot.revision ?? 0) + 1, value: view }
    for (const listener of listeners) listener()
  }
  async function refreshWorkspace() {
    const id = ++requestId
    const result = await rpc.call('/api', 'bailianConfiguration/describe', { args: {} }, AbortSignal.timeout(10_000))
    if (id === requestId && result.ok) publish(result.value as WorkspaceView)
  }
  const subscribe = (listener: () => void) => {
    listeners.add(listener)
    return () => { listeners.delete(listener) }
  }
  const form = { getSnapshot: () => snapshot, subscribe }
  const refresh = () => { void refreshWorkspace().catch(() => {}) }
  ctx.effect(() => {
    refresh()
    const stopLegacy = legacyForm.subscribe(refresh)
    const stopRecord = ctx.remote.$on('credentials/record-updated', key => {
      if (key.startsWith(settingsId + '/account-')) refresh()
    })
    const stopReference = ctx.remote.$on('credentials/reference-updated', key => { if (key === keyName) refresh() })
    return () => { ++requestId; stopLegacy(); stopRecord(); stopReference() }
  }, 'bailian: observe workspace settings')
  ctx.on('connection/reset', refresh)

  function BailianSettings() {
    const contributedSections = useSyncExternalStore(subscribeSections, getSections)
    const view = useSyncExternalStore(form.subscribe, form.getSnapshot).value
    const keyConfigured = view?.keyConfigured ?? false
    const [workspaceDraft, setWorkspace] = useState<string>()
    const [draftRevision, setDraftRevision] = useState<string>()
    const [apiKey, setApiKey] = useState('')
    const [busy, setBusy] = useState(false)
    const [feedback, setFeedback] = useState<{ tone: 'success' | 'error'; text: string }>()
    const id = useId()
    useEffect(refresh, [])
    const workspaceId = (workspaceDraft ?? view?.workspaceId ?? '').trim()
    const enabled = view !== undefined && !busy && workspaceIdPattern.test(workspaceId) && Boolean(apiKey.trim() || keyConfigured)
    const showError = (text: string) => setFeedback({ tone: 'error', text })
    function edit() {
      setDraftRevision(revision => revision ?? view?.revision)
      setFeedback(undefined)
    }
    async function save(event: FormEvent) {
      event.preventDefault()
      if (!enabled || !view) return
      const key = apiKey.trim()
      setBusy(true)
      setFeedback(undefined)
      try {
        const result = await rpc.call('/api', 'bailianConfiguration/save', {
          args: { workspaceId, revision: draftRevision ?? view.revision, ...(key ? { apiKey: key } : {}) },
        }, AbortSignal.timeout(45_000))
        if (!result.ok) throw new Error('保存结果未确认。')
        const response = result.value as SaveWorkspaceResult
        if ('view' in response && view.revision === snapshot.value?.revision) {
          ++requestId
          publish(response.view)
        }
        switch (response.status) {
          case 'saved':
            setWorkspace(undefined)
            setApiKey('')
            setDraftRevision(undefined)
            setFeedback({ tone: 'success', text: '验证通过，已保存。' })
            break
          case 'conflict':
            setDraftRevision(undefined)
            showError('阿里云百炼配置已被修改，请核对当前配置后再试。')
            break
          case 'invalid': showError('验证未通过，请检查 Workspace ID、API Key 和模型列表访问权限。'); break
          case 'unreachable': showError('暂时无法访问阿里云百炼模型列表，请稍后重试。'); break
          case 'storage': showError('阿里云百炼配置保存失败，请重试。'); break
        }
      } catch {
        showError('操作未确认，请重新打开设置后检查。')
      } finally {
        refresh()
        setBusy(false)
      }
    }
    const configured = Boolean(view?.workspaceId && keyConfigured)
    return <section className={css.section} aria-labelledby={id}>
      <header className={css.header}>
        <div><h2 id={id}>阿里云百炼配置</h2><p>为当前 DSH 环境设置工作空间和 API Key。</p></div>
        <Tag tone={configured ? 'success' : 'neutral'}>{configured ? '已配置' : '待配置'}</Tag>
      </header>
      <form className={css.card} onSubmit={save} aria-busy={busy}>
        <div className={css.fields}>
          <div className={css.field}>
            <div className={css.label}>
              <label htmlFor={`${id}-api-key`}>API Key</label>
              <Tooltip label="用于验权的 API Key，保存在 DSH 本地凭据中，界面不会明文显示。" portal openOnClick>
                <button className={css.help} type="button" aria-label="API Key 说明"><IconQuestionOutlineRegular size={15} /></button>
              </Tooltip>
            </div>
            <Input id={`${id}-api-key`} type="password" value={apiKey} autoComplete="new-password" spellCheck={false}
              placeholder={keyConfigured ? '留空保留已保存的 API Key' : '输入阿里云百炼 API Key'}
              disabled={!view || busy}
              onChange={event => { edit(); setWorkspace(value => value ?? view?.workspaceId); setApiKey(event.target.value) }} />
          </div>
          <div className={css.field}>
            <div className={css.label}>
              <label htmlFor={`${id}-workspace`}>Workspace ID</label>
              <Tooltip label="阿里云百炼业务空间 ID，使用 Agent 相关功能时必填。" portal openOnClick>
                <button className={css.help} type="button" aria-label="Workspace ID 说明"><IconQuestionOutlineRegular size={15} /></button>
              </Tooltip>
            </div>
            <Input id={`${id}-workspace`} value={workspaceDraft ?? snapshot.value?.workspaceId ?? ''} placeholder="ws-..." required
              autoComplete="off" spellCheck={false} disabled={!view || busy}
              onChange={event => { edit(); setWorkspace(event.target.value) }} />
          </div>
        </div>
        <footer className={css.footer}>
          <div role="status" data-tone={feedback?.tone}>
            {feedback?.text ?? '保存前将通过模型列表接口验证凭据。'}
          </div>
          <Button type="submit" variant="primary" disabled={!enabled}>{busy ? '验证并保存中…' : '验证并保存'}</Button>
        </footer>
      </form>
      {contributedSections.map(({ id, Component }) => <Component key={id} />)}
    </section>
  }
  ctx.slots.inject('settings.section', () => ctx.slots.register({
    name: 'settings.section',
    id: 'bailian-configuration',
    order: 26,
    label: () => '阿里云百炼配置',
  }, BailianSettings))

  return {
    form,
    registerSection,
    configured: {
      getSnapshot: () => Boolean(snapshot.value?.workspaceId && snapshot.value.keyConfigured),
      subscribe,
    },
  }
}
