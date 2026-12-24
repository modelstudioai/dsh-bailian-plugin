import { useEffect, useState, useSyncExternalStore, type ReactNode } from 'react'
import { CloudArtifacts } from './artifacts.tsx'
import { CloudUsage } from './usage.tsx'
import { LocalCollaborationControl } from './local-collaboration.tsx'
import type { Context } from '@deepseek-ai/cordis'
import { Button, Checkbox, IconChevronDownOutlineRegular, IconPlusOutlineRegular, Menu, Modal, Tag } from '@deepseek-ai/dsh-client-ui-primitives'
import type { ConnectionHandle } from '@deepseek-ai/dsh-client-connection/client'
import type {} from '@deepseek-ai/dsh-api-session-controller/client'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type {} from '@deepseek-ai/dsh-client-ui-workspace/client'
import type {} from '@deepseek-ai/dsh-client-ui-session-panel/client'
import type { WorkspaceId } from '@deepseek-ai/dsh-api-workspace-controller/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { registerBailianSettings } from '../../../shared/src/client.tsx'
import { cloudRoute, localRoute, modeOf } from '../modes.ts'
import { defaultAgentsModel, isAgentsApiModel, preferredAgentsModel } from '../agent-models.ts'
import { defaultSandbox, sandboxBinding, type CloudLoop, type SandboxChoice } from '../loop.ts'
import css from './modes.css?inline'
import { desktopIcon } from './desktop-icon.ts'
import { folderIcon } from './folder-icon.ts'
import { createListCatalog } from './configuration.tsx'
import type { SandboxPage } from '../agents-api.ts'
import type { AgentChoice, EnvironmentState } from '../environment.ts'
import { SandboxPicker } from './sandbox-picker.tsx'
import { AgentPicker } from './agent-picker.tsx'
import type { LocalAgentTemplate } from '../agent-templates.ts'
import { SandboxUpload } from './sandbox-upload.tsx'
import type { PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'

const localModeLabel = '阿里云百炼本地模式'
const sandboxStatusLabels = new Map([
  ['pending', '准备中'], ['ready', '可用'], ['connected', '可用'], ['disconnected', '已断开'],
  ['suspended', '已休眠'], ['expired', '已过期'], ['failed', '失败'],
])

export function mountModes(ctx: Context) {
  const list = ctx.sessions.list
  const workspaces = ctx.workspaces.list
  const form = ctx.configForms.get<CloudLoop & {
    cloudChat?: boolean; localToolChat?: boolean; models?: string[]; localAgentTemplates?: LocalAgentTemplate[];
  }>('bailian-managed-agent')
  const credentials = registerBailianSettings(ctx).form
  const sandboxChanges = new EventTarget()
  const workspaceChanges = new EventTarget()
  let cloudWorkspaceId: WorkspaceId | undefined
  let workspaceRequest: AbortController | undefined
  function refreshCloudWorkspace() {
    workspaceRequest?.abort()
    const request = workspaceRequest = new AbortController()
    const rpc = (ctx.get('connection') as ConnectionHandle).rpc
    void rpc.call('/api', 'bailianAgentStudioCatalog/getCloudWorkspace', { args: {} }, request.signal).then(result => {
      if (!request.signal.aborted && result.ok) {
        const next = (result.value as WorkspaceId | null) ?? undefined
        if (next === cloudWorkspaceId) return
        cloudWorkspaceId = next
        workspaceChanges.dispatchEvent(new Event('change'))
      }
    }).catch(error => { if (!request.signal.aborted) ctx.logger.warn(error) })
  }
  const subscribeCloudWorkspace = (listener: () => void) => {
    workspaceChanges.addEventListener('change', listener)
    return () => workspaceChanges.removeEventListener('change', listener)
  }
  const getCloudWorkspace = () => cloudWorkspaceId
  const isManaged = (id: SessionId) => cloudWorkspaceId !== undefined && workspaces.getSnapshot().items
    .some(workspace => workspace.workspaceId === cloudWorkspaceId && workspace.sessionIds.includes(id))
  function useManagedWorkspace(sessionId: SessionId | undefined) {
    const cloudId = useSyncExternalStore(subscribeCloudWorkspace, getCloudWorkspace)
    const { items } = useSyncExternalStore(workspaces.subscribe.bind(workspaces), workspaces.getSnapshot.bind(workspaces))
    return sessionId !== undefined && cloudId !== undefined && items.some(workspace =>
      workspace.workspaceId === cloudId && workspace.sessionIds.includes(sessionId))
  }
  const listCatalog = createListCatalog(ctx)
  async function saveTemplate(draft: Omit<LocalAgentTemplate, 'id'>, original?: LocalAgentTemplate) {
    const snapshot = form.getSnapshot()
    if (snapshot.status !== 'ready' || !snapshot.writable) throw new Error('当前 DSH profile 无法保存模板。')
    const templates = snapshot.value?.localAgentTemplates ?? []
    if (original && JSON.stringify(templates.find(item => item.id === original.id)) !== JSON.stringify(original)) {
      throw new Error('模板已被改动，请重新打开后编辑。')
    }
    if (templates.some(item => item.id !== original?.id && item.name.toLowerCase() === draft.name.toLowerCase())) {
      throw new Error('已有同名本地模板，请使用其他名称。')
    }
    const id = original?.id ?? Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, '0')).join('')
    const template = { id, ...draft }
    const next = original ? templates.map(item => item.id === id ? template : item) : [...templates, template]
    if (!await form.mutate([{ op: 'set', path: ['localAgentTemplates'], value: next }], snapshot.revision)) {
      throw new Error('未能保存本地模板，请重试。')
    }
    return template
  }
  async function listEnvironments(after: string, signal: AbortSignal): Promise<SandboxPage> {
    const rpc = (ctx.get('connection') as ConnectionHandle).rpc
    const result = await rpc.call('/api', 'bailianAgentStudioCatalog/listEnvironments', { args: { after } }, signal)
    if (!result.ok) throw new Error('无法读取阿里云百炼沙箱列表。')
    return result.value as SandboxPage
  }
  function useConversation(sessionId: SessionId | undefined) {
    const snapshot = useSyncExternalStore(list.subscribe.bind(list), list.getSnapshot.bind(list))
    return sessionId === undefined ? undefined : snapshot.byId[sessionId]
  }
  function useMode(sessionId: SessionId | undefined) {
    const preset = useConversation(sessionId)?.projectionValues?.agentPreset
    return modeOf(useManagedWorkspace(sessionId) ? cloudRoute : preset)
  }
  function useCloudContext(sessionId: SessionId | undefined) {
    const session = useConversation(sessionId)
    const mode = modeOf(useManagedWorkspace(sessionId) ? cloudRoute : session?.projectionValues?.agentPreset)
    const settings = useSyncExternalStore(form.subscribe.bind(form), form.getSnapshot.bind(form))
    const config = settings.value
    const workspaceId = useSyncExternalStore(credentials.subscribe.bind(credentials), credentials.getSnapshot.bind(credentials)).value?.workspaceId
    const running = session?.running === true
    const updatedAt = session?.updatedAt
    const [observed, setObserved] = useState<{
      sessionId: SessionId; running: boolean; updatedAt: number | undefined; value: EnvironmentState | null
    }>()
    useEffect(() => {
      if (!sessionId || mode?.id !== cloudRoute) return
      let request: AbortController | undefined
      const refresh = async () => {
        request?.abort()
        const active = request = new AbortController()
        try {
          const rpc = (ctx.get('connection') as ConnectionHandle).rpc
          const result = await rpc.call('/api', 'bailianAgentStudioCatalog/getEnvironment', { args: { sessionId } }, active.signal)
          if (!active.signal.aborted && result.ok) {
            setObserved({ sessionId, running, updatedAt, value: result.value as EnvironmentState | null })
          }
        } catch (error) {
          if (!active.signal.aborted) ctx.logger.warn(error)
        }
      }
      void refresh()
      sandboxChanges.addEventListener(sessionId, refresh)
      return () => { request?.abort(); sandboxChanges.removeEventListener(sessionId, refresh) }
    }, [mode?.id, sessionId, running, updatedAt, workspaceId])
    const origin = workspaceId && `https://${workspaceId}.cn-beijing.maas.aliyuncs.com`
    const environment = observed?.sessionId === sessionId ? observed?.value : undefined
    const agent = environment?.agent?.origin === origin ? environment?.agent?.choice : undefined
    const selected = environment?.selected
    const choice = selected?.choice ?? defaultSandbox(config ?? {})
    const binding = sandboxBinding(environment)
    const currentId = binding?.origin === origin ? binding?.id : undefined
    const checkingBinding = observed?.sessionId !== sessionId || observed?.running !== running || observed?.updatedAt !== updatedAt
    let sandboxStatus: string | undefined
    if (binding?.type === 'none') sandboxStatus = '无沙箱'
    else if (binding?.type === 'openai_hosted') {
      sandboxStatus = binding.origin === origin ? currentId ?? '确认沙箱中' : '原工作空间的沙箱'
    } else if (running) sandboxStatus = choice.mode === 'none' ? '无沙箱' : '准备中'
    else if (session?.blank === false && checkingBinding) sandboxStatus = '读取中'
    return {
      mode, workspaceId, config, templatesWritable: settings.status === 'ready' && settings.writable,
      running,
      agent,
      agentStale: Boolean(environment?.agent && (!agent
        || !isAgentsApiModel(agent.mode === 'saved' ? agent.value.model : agent.value.cloudModel))),
      defaultModel: preferredAgentsModel([config?.cloudModel, ...(config?.models ?? [])]),
      choice: selected?.choice.mode === 'existing' && selected.origin !== origin ? { mode: 'existing' as const, id: '' } : choice,
      currentId, sandboxStatus,
      remoteSessionId: environment?.remote?.origin === origin ? environment?.remote?.sessionId : undefined,
      collaborationEnabled: !!origin && environment?.localCollaboration?.origin === origin,
    }
  }
  function ConversationAgent({ sessionId }: { sessionId?: SessionId }) {
    const { mode, workspaceId, config, templatesWritable, agent, agentStale, defaultModel } = useCloudContext(sessionId)
    if (mode?.id !== cloudRoute || !sessionId) return null
    const key = `${sessionId}:${workspaceId ?? ''}`
    return <AgentPicker key={key} choice={agent} stale={agentStale} listCatalog={listCatalog}
        templates={config?.localAgentTemplates ?? []} templatesWritable={templatesWritable} saveTemplate={saveTemplate}
        defaults={{ ...config, cloudModel: defaultModel }}
        save={async (choice: AgentChoice | null) => {
          const rpc = (ctx.get('connection') as ConnectionHandle).rpc
          const result = await rpc.call('/api', 'bailianAgentStudioCatalog/selectAgent', { args: { sessionId, workspaceId: workspaceId ?? '', choice } })
          if (!result.ok) throw new Error('无法保存 Agent 选择。请在当前轮结束后重试。')
          sandboxChanges.dispatchEvent(new Event(sessionId))
        }} />
  }
  function ConversationSandbox({ sessionId, inputActions }: PropsRuntime<'conversation.input.left'>) {
    const { mode, workspaceId, choice, currentId, remoteSessionId, running, sandboxStatus } = useCloudContext(sessionId)
    if (mode?.id !== cloudRoute || !sessionId) return null
    const key = `${sessionId}:${workspaceId ?? ''}`
    const rpc = (ctx.get('connection') as ConnectionHandle).rpc
    const refresh = () => sandboxChanges.dispatchEvent(new Event(sessionId))
    const environmentId = currentId ?? (!remoteSessionId && choice.mode === 'existing' ? choice.id || null : null)
    const canUpload = environmentId !== null || (!remoteSessionId && choice.mode === 'new')
    const uploadUnavailable = !workspaceId ? '请先在设置中保存阿里云百炼工作空间和 API Key。'
      : canUpload ? undefined : '请先为对话选择可用的云端沙箱。'
    async function save(choice: SandboxChoice) {
      const result = await rpc.call('/api', 'bailianAgentStudioCatalog/selectEnvironment', {
        args: { sessionId, workspaceId: workspaceId ?? '', choice },
      })
      if (!result.ok) throw new Error('无法保存沙箱选择。请在当前轮结束后重试。')
      refresh()
    }
    return <div className="bailian-sandbox-controls">
      {currentId && workspaceId
        ? <BoundSandbox key={`${key}:${currentId}`} sessionId={sessionId} workspaceId={workspaceId} id={currentId} running={running} />
        : sandboxStatus
          ? <Tag tone="neutral"><span className="bailian-picker-value bailian-sandbox-status" data-bailian-sandbox-status="" title={sandboxStatus}>
            沙箱 · {sandboxStatus}
          </span></Tag>
          : <SandboxPicker key={key} choice={choice} list={listEnvironments} save={save} />}
      <SandboxUpload key={`${key}:upload`} sessionId={sessionId} workspaceId={workspaceId} environmentId={environmentId}
        unavailable={uploadUnavailable} running={running} inputActions={inputActions} rpc={rpc} refresh={refresh} />
    </div>
  }
  function ConversationCollaboration({ sessionId }: { sessionId?: SessionId }) {
    const { mode, workspaceId, agent, config, collaborationEnabled, running } = useCloudContext(sessionId)
    if (mode?.id !== cloudRoute || !sessionId || !workspaceId) return null
    return <LocalCollaborationControl key={`${sessionId}:${workspaceId}`} sessionId={sessionId} workspaceId={workspaceId}
      rpc={(ctx.get('connection') as ConnectionHandle).rpc} enabled={collaborationEnabled}
      available={agent ? agent.mode !== 'saved' : !config?.cloudAgentId} running={running}
      refresh={() => sandboxChanges.dispatchEvent(new Event(sessionId))} />
  }
  function LocalModelPicker({ sessionId }: { sessionId: SessionId }) {
    const sessions = useSyncExternalStore(list.subscribe.bind(list), list.getSnapshot.bind(list))
    const [models, setModels] = useState<readonly string[]>()
    const next = sessions.projectionsBySession[sessionId]?.values.modelSelection?.next
    const model = next?.provider === localRoute && isAgentsApiModel(next.model) ? next.model : defaultAgentsModel
    const [open, setOpen] = useState(false)
    const [saving, setSaving] = useState(false)
    const [error, setError] = useState('')
    const locked = saving || sessions.byId[sessionId]?.running === true

    useEffect(() => {
      if (!open) return
      const request = new AbortController()
      const rpc = (ctx.get('connection') as ConnectionHandle).rpc
      void rpc.call('/api', 'bailianAgentStudioCatalog/listLocalModels', { args: {} }, request.signal).then(result => {
        if (request.signal.aborted) return
        if (result.ok) setModels(result.value as string[])
        else setError('无法读取阿里云百炼模型。')
      }).catch(() => { if (!request.signal.aborted) setError('无法读取阿里云百炼模型。') })
      return () => request.abort()
    }, [open])

    async function select(model: string) {
      setSaving(true)
      setError('')
      try {
        const rpc = (ctx.get('connection') as ConnectionHandle).rpc
        const result = await rpc.call('/api', 'bailianAgentStudioCatalog/selectLocalModel', { args: { sessionId, model } })
        if (result.ok) setOpen(false)
        else setError('无法切换模型，请在当前轮结束后重试。')
      } catch { setError('无法切换模型，请在当前轮结束后重试。') }
      finally { setSaving(false) }
    }

    return <Menu portal side="top" align="end" open={open} onClose={() => setOpen(false)}
      className="bailian-local-model-picker" listClassName="bailian-local-model-menu" selectedId={model} maxVisibleRows={7}
      items={models?.map(id => ({ id, label: id, disabled: locked }))}
      onSelect={id => void select(id)}
      anchor={<Button size="sm" variant="outline" data-bailian-local-model="" disabled={locked}
        aria-label={`阿里云百炼模型 ${model}`} aria-haspopup="menu" aria-expanded={open} title={model}
        onClick={() => { setError(''); if (!open) setModels(undefined); setOpen(!open) }}>
        <span className="bailian-picker-value">{model}</span><IconChevronDownOutlineRegular size={12} />
      </Button>}>
      {error ? <p className="bailian-picker-status" role="alert">{error}</p>
        : models === undefined ? <p className="bailian-picker-status" role="status">正在读取模型…</p>
          : models.length === 0 && <p className="bailian-picker-status" role="status">当前没有可用的阿里云百炼模型。</p>}
    </Menu>
  }
  function LocalModelControl({ sessionId }: { sessionId?: SessionId }) {
    const mode = useMode(sessionId)
    return mode?.id === localRoute && sessionId ? <LocalModelPicker key={sessionId} sessionId={sessionId} /> : null
  }
  function BoundSandbox({ sessionId, workspaceId, id, running }: {
    sessionId: SessionId; workspaceId: string; id: string; running: boolean
  }) {
    const [status, setStatus] = useState<string | null>()
    useEffect(() => {
      let request: AbortController | undefined
      const refresh = async () => {
        if (document.hidden || request) return
        const active = request = new AbortController()
        try {
          const rpc = (ctx.get('connection') as ConnectionHandle).rpc
          const result = await rpc.call('/api', 'bailianAgentStudioCatalog/getSandboxStatus', { args: { sessionId } }, active.signal)
          if (active.signal.aborted) return
          const value = result.ok ? result.value as { id: string; status: string } | null : null
          setStatus(value?.id === id ? value.status : null)
        } catch {
          if (!active.signal.aborted) setStatus(null)
        } finally {
          request = undefined
        }
      }
      void refresh()
      const timer = window.setInterval(refresh, 30_000)
      document.addEventListener('visibilitychange', refresh)
      return () => {
        request?.abort()
        window.clearInterval(timer)
        document.removeEventListener('visibilitychange', refresh)
      }
    }, [sessionId, id, running])
    const available = status === 'ready' || status === 'connected'
    const tone = status === undefined ? 'neutral' : available ? 'success' : 'danger'
    const label = status === undefined ? '查询中' : sandboxStatusLabels.get(status ?? '') ?? '状态未知'
    const badge = <Tag tone={tone} className="bailian-sandbox-badge">
      <span className="bailian-picker-value bailian-sandbox-status" data-bailian-sandbox-status="" title={id}>沙箱 · {id}</span>
      <span className="bailian-sandbox-lifecycle" data-bailian-sandbox-lifecycle={tone}>{label}</span>
    </Tag>
    return <ReuseSandbox sessionId={sessionId} workspaceId={workspaceId} environmentId={id} running={running} badge={badge} />
  }
  function ComposerMode({ sessionId }: { sessionId?: SessionId }) {
    const mode = useMode(sessionId)
    return mode ? <span data-bailian-mode={mode.id} hidden /> : null
  }
  function HeaderMode({ sessionId }: { sessionId?: SessionId }) {
    const { mode, workspaceId, remoteSessionId, currentId } = useCloudContext(sessionId)
    if (!mode) return null
    const rpc = (ctx.get('connection') as ConnectionHandle).rpc
    return <>
      <span data-bailian-header-mode={mode.id} hidden />
      {mode.id === cloudRoute && sessionId && remoteSessionId && <div className="bailian-session-tools" key={[sessionId, workspaceId, remoteSessionId].join(':')}>
        <CloudUsage sessionId={sessionId} rpc={rpc} />
        {currentId && <CloudArtifacts sessionId={sessionId} rpc={rpc} />}
      </div>}
    </>
  }
  function LocalSessionBadge({ sessionId }: { sessionId: SessionId }) {
    const mode = useMode(sessionId)
    return mode?.id === localRoute ? <span data-bailian-local-badge title={localModeLabel} aria-label={localModeLabel} role="img" /> : null
  }
  function ReuseSandbox({ sessionId, workspaceId, environmentId, running, badge }: {
    sessionId: SessionId; workspaceId: string; environmentId: string; running: boolean; badge?: ReactNode
  }) {
    const [expanded, setExpanded] = useState(false)
    const [includeHistory, setIncludeHistory] = useState(false)
    const [working, setWorking] = useState(false)
    const [error, setError] = useState('')
    async function start() {
      setWorking(true)
      setError('')
      try {
        const rpc = (ctx.get('connection') as ConnectionHandle).rpc
        const result = await rpc.call('/api', 'bailianAgentStudioCatalog/reuseSandbox', {
          args: { sessionId, workspaceId, environmentId, includeHistory },
        })
        if (!result.ok) throw new Error('无法用当前沙箱新开对话。请确认沙箱仍可用并重试。')
        setExpanded(false)
        ctx.uiWorkspace.openSession((result.value as { sessionId: SessionId }).sessionId)
      } catch (error) { setError((error as Error).message) }
      finally { setWorking(false) }
    }
    const title = '用同一沙箱新开对话'
    const open = () => { setIncludeHistory(false); setError(''); setExpanded(true) }
    return <>
      {badge ? <Button size="sm" variant="outline" className="bailian-sandbox-reuse-trigger" data-bailian-sandbox-reuse=""
        aria-label={title} aria-haspopup="dialog" aria-expanded={expanded} title={title}
        disabled={running || working} onClick={open}>
        {badge}<IconChevronDownOutlineRegular size={12} />
      </Button> : <section className="bailian-current-sandbox" aria-label="当前沙箱">
        <strong>当前沙箱</strong>
        <dl className="bailian-loop-environment"><dt>Environment ID</dt><dd><code>{environmentId}</code></dd></dl>
        <Button size="sm" variant="outline" icon={<IconPlusOutlineRegular size={14} />} aria-haspopup="dialog"
          aria-expanded={expanded} disabled={running || working} onClick={open}>{title}</Button>
      </section>}
      {expanded && <Modal open onClose={() => { if (!working) setExpanded(false) }} title={title}
        description="新对话会继续使用这个沙箱里的文件。" closeLabel="关闭" footer={<>
          <Button size="sm" disabled={working} onClick={() => setExpanded(false)}>取消</Button>
          <Button size="sm" variant="primary" disabled={working || running} onClick={() => void start()}>新开对话</Button>
        </>}>
        <dl className="bailian-loop-environment"><dt>Environment ID</dt><dd><code>{environmentId}</code></dd></dl>
        <Checkbox label="带入当前对话的历史消息" checked={includeHistory} onChange={setIncludeHistory} disabled={working} />
        {error && <p role="alert">{error}</p>}
      </Modal>}
    </>
  }
  function CloudDetails({ sessionId }: { sessionId?: SessionId }) {
    const { mode, config, workspaceId, choice, currentId, sandboxStatus, agent, agentStale, remoteSessionId, running, defaultModel } = useCloudContext(sessionId)
    if (mode?.id !== cloudRoute || !sessionId) return null
    const model = agentStale ? undefined : agent?.mode === 'saved' ? agent.value.model : agent?.mode === 'custom' ? agent.value.cloudModel
      : config?.cloudAgentId ? undefined : defaultModel
    return <div className="bailian-cloud-details" data-bailian-loop-environment="">
      <dl className="bailian-loop-environment">
        <dt>Workspace</dt><dd>{workspaceId || '待配置'}</dd>
        <dt>Agent</dt><dd>{agentStale ? '待重新选择' : agent?.mode === 'saved' ? agent.value.name
          : agent?.mode === 'custom' ? agent.template?.name ?? '本次自定义' : config?.cloudAgentId || '默认助手'}</dd>
        {model && <><dt>模型</dt><dd>{model}</dd></>}
        {remoteSessionId && <><dt>Session ID</dt><dd><code>{remoteSessionId}</code></dd></>}
        {!currentId && <><dt>{sandboxStatus ? '沙箱' : '沙箱选择'}</dt>
          <dd>{sandboxStatus ?? (choice.mode === 'new' ? '新建沙箱' : choice.mode === 'existing' ? choice.id || '待重新选择' : '无沙箱')}</dd></>}
      </dl>
      {currentId && workspaceId && <ReuseSandbox key={`${sessionId}:${workspaceId}:${currentId}`}
        sessionId={sessionId} workspaceId={workspaceId} environmentId={currentId} running={running} />}
    </div>
  }
  ctx.slots.inject('conversation.input.left', () => ctx.slots.register({
    name: 'conversation.input.left', id: 'bailian-workspace-mode', order: -20,
  }, ComposerMode))
  ctx.slots.inject('conversation.input.left', () => ctx.slots.register({
    name: 'conversation.input.left', id: 'bailian-cloud-sandbox', order: 10,
  }, ConversationSandbox))
  ctx.slots.inject('conversation.input.left', () => ctx.slots.register({
    name: 'conversation.input.left', id: 'bailian-cloud-collaboration', order: 12,
  }, ConversationCollaboration))
  ctx.slots.inject('conversation.input.right', () => ctx.slots.register({
    name: 'conversation.input.right', id: 'bailian-cloud-agent', order: -1,
  }, ConversationAgent))
  ctx.slots.inject('conversation.input.right', () => ctx.slots.register({
    name: 'conversation.input.right', id: 'bailian-local-model', order: -1,
  }, LocalModelControl))
  ctx.slots.inject('conversation.session.panel.environment.row', () => ctx.slots.register({
    name: 'conversation.session.panel.environment.row', id: 'bailian-cloud-environment',
  }, CloudDetails))
  ctx.slots.inject('conversation.session.header.actions', () => ctx.slots.register({
    name: 'conversation.session.header.actions', id: 'bailian-workspace-header-marker',
  }, HeaderMode))
  ctx.slots.inject('sidebar.session.row.trailing', () => ctx.slots.register({
    name: 'sidebar.session.row.trailing', id: 'bailian-local-mode-badge',
  }, LocalSessionBadge))
  ctx.effect(() => {
    let disposed = false
    const navigation = ctx.uiWorkspace
    const previousOpenWorkspace = Object.getOwnPropertyDescriptor(navigation, 'openWorkspace')
    const openWorkspace = navigation.openWorkspace
    const openBailianWorkspace: typeof openWorkspace = (workspaceId, beforeOpen, options) => {
      if (disposed) return openWorkspace.call(navigation, workspaceId, beforeOpen, options)
      const main = Object.values(list.getSnapshot().byId).find(session => session?.retainedBy.mainView > 0)
      const currentPreset = main?.projectionValues?.agentPreset
      const inBailian = modeOf(currentPreset) !== undefined || (main !== undefined && isManaged(main.id))
      const defaultPreset = workspaceId === cloudWorkspaceId ? cloudRoute
        : inBailian && form.getSnapshot().value?.localToolChat !== false ? localRoute : undefined
      return openWorkspace.call(navigation, workspaceId, beforeOpen,
        options?.agentPreset !== undefined || defaultPreset === undefined ? options : { agentPreset: defaultPreset })
    }
    navigation.openWorkspace = openBailianWorkspace
    const style = document.createElement('style')
    style.textContent = `${css}\n[data-bailian-sidebar-list] { --bailian-desktop-icon: url("${desktopIcon}"); }`
    document.head.append(style)
    let sidebarList: Element | null = null
    const localRows = new Map<SessionId, boolean>()
    const sidebarBadges = new Map<SessionId, HTMLElement>()
    let cloudRow: HTMLElement | null = null
    const cloudDetails = document.createElement('span')
    cloudDetails.className = 'bailian-cloud-workspace-details'
    const workspaceLabel = document.createElement('span')
    workspaceLabel.className = 'bailian-cloud-workspace-id'
    const cloudStatus = document.createElement('span')
    cloudStatus.setAttribute('role', 'img')
    cloudDetails.append(workspaceLabel, cloudStatus)
    let cloudConnection: 'checking' | 'online' | 'offline' = 'checking'
    let cloudConnectionRevision: string | undefined
    let healthRequest: AbortController | undefined
    function updateCloudDetails() {
      const view = credentials.getSnapshot().value
      const enabled = form.getSnapshot().value?.cloudChat !== false
      const state = cloudConnectionRevision ? cloudConnection : 'inactive'
      const labels = {
        checking: '正在检查阿里云百炼云端连接', online: '阿里云百炼云端连接正常', offline: '阿里云百炼云端当前不可达',
        inactive: enabled ? '待配置阿里云百炼连接' : '云端对话已关闭',
      }
      const id = view?.workspaceId ?? ''
      workspaceLabel.hidden = !id
      if (workspaceLabel.textContent !== id) workspaceLabel.textContent = workspaceLabel.title = id
      cloudStatus.dataset.bailianCloudStatus = state
      cloudStatus.title = labels[state]
      cloudStatus.setAttribute('aria-label', labels[state])
    }
    async function checkCloudConnection() {
      const workspaceId = credentials.getSnapshot().value?.workspaceId
      if (!cloudConnectionRevision || !workspaceId || healthRequest || document.hidden) return
      const request = healthRequest = new AbortController()
      let online = false
      try {
        const rpc = (ctx.get('connection') as ConnectionHandle).rpc
        const result = await rpc.call('/api', 'bailianAgentStudioCatalog/checkCloudConnection', { args: { workspaceId } },
          AbortSignal.any([request.signal, AbortSignal.timeout(10_000)]))
        online = result.ok && result.value === true
      } catch {
        // A failed Host connection is also reflected in the workspace status.
      } finally {
        if (healthRequest === request) healthRequest = undefined
      }
      if (request.signal.aborted) return
      cloudConnection = online ? 'online' : 'offline'
      updateCloudDetails()
    }
    function syncCloudConnection() {
      const view = credentials.getSnapshot().value
      const revision = cloudWorkspaceId && form.getSnapshot().value?.cloudChat !== false
        && view?.keyConfigured && view.workspaceId ? view.revision : undefined
      if (revision !== cloudConnectionRevision) {
        healthRequest?.abort()
        healthRequest = undefined
        cloudConnectionRevision = revision
        cloudConnection = 'checking'
        void checkCloudConnection()
      }
      updateCloudDetails()
    }
    const section = document.createElement('section')
    section.className = 'bailian-conversations'
    section.setAttribute('aria-label', '云端对话')
    const header = document.createElement('div')
    header.className = 'bailian-conversations-header'
    const toggle = document.createElement('button')
    toggle.type = 'button'
    toggle.className = 'bailian-folder-toggle'
    toggle.setAttribute('aria-expanded', 'true')
    const leading = document.createElement('span')
    leading.className = 'bailian-folder-leading'
    leading.setAttribute('aria-hidden', 'true')
    const icon = document.createElement('img')
    icon.src = folderIcon
    icon.alt = ''
    const caret = document.createElement('span')
    caret.className = 'bailian-folder-caret'
    leading.append(icon, caret)
    const title = document.createElement('strong')
    title.textContent = '历史云端对话'
    toggle.append(leading, title)
    header.append(toggle)
    const rows = document.createElement('div')
    const hiddenRows = document.createElement('style')
    section.append(header, rows, hiddenRows)
    toggle.addEventListener('click', () => {
      rows.hidden = !rows.hidden
      toggle.setAttribute('aria-expanded', String(!rows.hidden))
    })
    const render = () => {
      const snapshot = list.getSnapshot()
      const archived = new Set(workspaces.getSnapshot().archivedSessionIds)
      const sessions = []
      const rules = []
      localRows.clear()
      for (const id of snapshot.ids) {
        const session = snapshot.byId[id]
        if (!session || archived.has(id)) continue
        const mode = modeOf(session.projectionValues?.agentPreset)
        const nativeRow = `[data-bailian-sidebar-list] [data-row-key="${CSS.escape('session:' + id)}"]`
        if (mode?.id === localRoute) {
          if (!session.blank || session.retainedBy.mainView > 0) localRows.set(id, session.blank)
        } else if (mode?.id === cloudRoute && !session.parentId && !isManaged(id)) {
          rules.push(`${nativeRow} {display:none}`)
          if (!session.blank || session.retainedBy.mainView > 0) sessions.push({ session, mode })
        }
      }
      hiddenRows.textContent = rules.join('\n')
      section.hidden = sessions.length === 0
      sessions.sort((a, b) => b.session.updatedAt - a.session.updatedAt)
      rows.replaceChildren(...sessions.map(({ session, mode }) => {
        const button = document.createElement('button')
        button.type = 'button'
        button.className = 'bailian-conversations-row'
        button.dataset.bailianCloudSession = session.id
        if (session.retainedBy.mainView > 0) button.setAttribute('aria-current', 'true')
        const label = document.createElement('span')
        label.className = 'bailian-conversations-title'
        label.textContent = session.blank ? '新对话' : session.displayTitle
        label.title = label.textContent
        const icon = document.createElement('span')
        icon.textContent = mode.icon
        icon.setAttribute('aria-label', mode.name)
        icon.title = mode.name
        button.append(label, icon)
        button.addEventListener('click', () => ctx.uiWorkspace.openSession(session.id))
        return button
      }))
    }
    const attach = () => {
      const modernList = document.querySelector('[data-sidebar-scrollport] [data-sidebar-list-area]')
      // The older workspace browser exposes the slot and the native row keys.
      const area = modernList ?? document.querySelector(
        '[data-slot="sidebar.workspaces"] [role="tree"]:has([data-row-key])',
      )?.parentElement ?? null
      if (area !== sidebarList) {
        sidebarList?.removeAttribute('data-bailian-sidebar-list')
        sidebarList = area
        sidebarList?.setAttribute('data-bailian-sidebar-list', '')
      }
      for (const [id, badge] of sidebarBadges) {
        if (area && localRows.has(id) && (!modernList || localRows.get(id))) continue
        badge.remove()
        sidebarBadges.delete(id)
      }
      for (const [id, blank] of localRows) {
        // Blank rows omit the trailing slot. Older hosts omit it for all rows.
        if (modernList && !blank) continue
        const row = area?.querySelector(`[data-row-key="${CSS.escape('session:' + id)}"]`)
        if (!row) continue
        let badge = sidebarBadges.get(id)
        if (!badge) {
          badge = document.createElement('span')
          badge.setAttribute('data-bailian-local-badge', '')
          badge.setAttribute('role', 'img')
          badge.setAttribute('aria-label', localModeLabel)
          badge.title = localModeLabel
          sidebarBadges.set(id, badge)
        }
        if (badge.parentElement !== row) row.append(badge)
      }
      const row = area && cloudWorkspaceId ? area.querySelector<HTMLElement>(
        `[data-row-key="${CSS.escape('workspace:' + cloudWorkspaceId)}"]`,
      ) : null
      if (row !== cloudRow) {
        cloudRow?.removeAttribute('data-bailian-cloud-workspace')
        cloudDetails.remove()
        cloudRow = row
        cloudRow?.setAttribute('data-bailian-cloud-workspace', '')
      }
      if (cloudRow && cloudDetails.parentElement !== cloudRow) cloudRow.append(cloudDetails)
      if (area && cloudRow && area.lastElementChild !== section) area.append(section)
      if (area && !cloudRow && area.firstElementChild !== section) area.prepend(section)
      if (!area && section.isConnected) section.remove()
    }
    const renderSidebar = () => {
      render()
      attach()
    }
    const subscriptions = [list.subscribe(renderSidebar), workspaces.subscribe(() => {
      if (cloudWorkspaceId === undefined || !workspaces.getSnapshot().items.some(item => item.workspaceId === cloudWorkspaceId)) refreshCloudWorkspace()
      renderSidebar()
    }), form.subscribe(() => {
      refreshCloudWorkspace()
      syncCloudConnection()
    }), credentials.subscribe(syncCloudConnection), subscribeCloudWorkspace(() => {
      renderSidebar()
      syncCloudConnection()
    })]
    const refreshHealth = () => { void checkCloudConnection() }
    const healthTimer = window.setInterval(refreshHealth, 30_000)
    document.addEventListener('visibilitychange', refreshHealth)
    const stopReset = ctx.on('connection/reset', () => { refreshCloudWorkspace(); refreshHealth() })
    const observer = new MutationObserver(attach)
    observer.observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ['data-sidebar-scrollport'] })
    updateCloudDetails()
    renderSidebar()
    refreshCloudWorkspace()
    return () => {
      disposed = true
      workspaceRequest?.abort()
      healthRequest?.abort()
      clearInterval(healthTimer)
      document.removeEventListener('visibilitychange', refreshHealth)
      stopReset()
      if (Object.getOwnPropertyDescriptor(navigation, 'openWorkspace')?.value === openBailianWorkspace) {
        if (previousOpenWorkspace) Object.defineProperty(navigation, 'openWorkspace', previousOpenWorkspace)
        else Reflect.deleteProperty(navigation, 'openWorkspace')
      }
      observer.disconnect()
      for (const unsubscribe of subscriptions) unsubscribe()
      cloudRow?.removeAttribute('data-bailian-cloud-workspace')
      cloudDetails.remove()
      sidebarList?.removeAttribute('data-bailian-sidebar-list')
      for (const badge of sidebarBadges.values()) badge.remove()
      section.remove()
      style.remove()
    }
  })
}
