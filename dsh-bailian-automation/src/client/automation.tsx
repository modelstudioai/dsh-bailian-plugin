import { useEffect, useId, useRef, useState } from 'react'
import type { Context } from '@deepseek-ai/cordis'
import { Button, Input, Modal, Toast, MarkdownText, IconAlarmClockOutlineRegular, IconLoadingOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives'
import type { HostObservable, InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type {} from '@deepseek-ai/dsh-client-ui-layout/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { ConnectionHandle } from '@deepseek-ai/dsh-client-connection/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { workspaceDisplayTitle } from '@deepseek-ai/dsh-api-workspace-controller/default-workspace'
import { registerBailianSettings } from '../../../shared/src/client.tsx'
import { AutomationController, type AutomationView, type AutomationRemote } from './automation-controller.ts'
import { automationEn, automationZh, type AutomationLocaleKey } from './automation-locales.ts'
import { automationHistory } from './automation-history.ts'
import { frequencies, intervals, scheduleDraft, scheduleExpression, weekdays, type Frequency } from './schedule.ts'
import { ArtifactList, type ArtifactActions } from '../../../shared/src/artifact-list.tsx'
import { createTaskSchema, taskFieldsSchema, taskText, automationId, maxTaskUploadBytes, type CreateCloudTask, type Deployment, type TaskFields, type TaskFile,
  type AutomationResult, type NativeAgent, type NativeEnvironment, type ResultDestination, type TaskListQuery } from '../automation-types.ts'
import './automation.css'

declare module '@deepseek-ai/dsh-client-ui-slots' { interface LocaleNamespaceMap { 'bailian-automation': AutomationLocaleKey } }
type Translate = PropsLocale<'bailian-automation'>['t']
interface Actions extends ArtifactActions<AutomationId, AutomationId> {
  refresh(): void; choices(): void; more(kind: 'agents' | 'environments' | 'runs' | 'events'): void
  filterTasks(query: TaskListQuery, token: string): void; turnTaskPage(direction: -1 | 1): void
  select(task: Deployment | null): void; selectRun(run: AutomationView['runs']['data'][number]): void; closeRun(): void
  create(input: CreateCloudTask): Promise<boolean>; update(task: Deployment, fields: TaskFields): Promise<boolean>
  upload(file: File, signal: AbortSignal): Promise<AutomationResult<TaskFile>>
  resultDestination(id: AutomationId, workspaceId: string | undefined, signal: AbortSignal): Promise<AutomationResult<ResultDestination>>
  action(task: Deployment, action: 'pause' | 'unpause' | 'archive'): void; run(task: Deployment): void
}
interface PanelInjected { hooks: { automation: HostObservable<AutomationView> }; actions: Actions }

/** Task editor snapshots the selected revision; background refresh cannot silently overwrite its draft. */
export function CloudTaskForm({ task, agents, environments, busy, onSave, onClose, upload, moreAgents, moreEnvironments, t }: {
  task: Deployment | null; agents: NativeAgent[]; environments: NativeEnvironment[]; busy: boolean
  onSave(input: CreateCloudTask): Promise<boolean>; onClose(): void; upload: Actions['upload']; moreAgents?: () => void; moreEnvironments?: () => void; t: Translate
}) {
  const [draft, setDraft] = useState<Omit<CreateCloudTask, 'expression'>>(() => ({ name: task?.name ?? '', prompt: task ? taskText(task) ?? '' : '',
    timezone: task?.schedule?.timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone,
    agentId: task?.agent.id ?? automationId(''), version: task?.agent.version ?? 1, environmentId: task?.environment_id ?? '' }))
  const [invalid, setInvalid] = useState(false)
  const [schedule, setSchedule] = useState(() => scheduleDraft(task?.schedule?.expression))
  const [uploading, setUploading] = useState(false)
  const [uploadError, setUploadError] = useState<'uploadFailed' | 'uploadTooLarge' | null>(null)
  const lifetime = useRef<AbortController | null>(null)
  useEffect(() => {
    const controller = new AbortController()
    lifetime.current = controller
    return () => { controller.abort(); lifetime.current = null }
  }, [])
  const uid = useId()
  const field = (key: 'name' | 'prompt' | 'timezone' | 'environmentId', value: string) => { setDraft(current => ({ ...current, [key]: value })) }
  const save = async () => {
    const input = { ...draft, expression: scheduleExpression(schedule), timezone: draft.timezone.trim() }
    const parsed = (task ? taskFieldsSchema : createTaskSchema).safeParse(input)
    if (!parsed.success) { setInvalid(true); return }
    if (await onSave(input)) onClose()
  }
  const pick = async (file: File) => {
    const signal = lifetime.current?.signal
    if (!signal) return
    if (file.size > maxTaskUploadBytes) { setUploadError('uploadTooLarge'); return }
    setUploading(true)
    setUploadError(null)
    try {
      const result = await upload(file, signal)
      if (signal.aborted) return
      if (result.ok) setDraft(current => ({ ...current, addedFiles: [...current.addedFiles ?? [], result.value] }))
      else setUploadError('uploadFailed')
    } catch { if (!signal.aborted) setUploadError('uploadFailed') }
    finally { if (!signal.aborted) setUploading(false) }
  }
  const files = (task?.resources ?? []).flatMap(resource => resource.type === 'file' && typeof resource.file_id === 'string'
    && typeof resource.mount_path === 'string' && !draft.removedFileIds?.includes(automationId(resource.file_id))
    ? [{ id: automationId(resource.file_id), path: resource.mount_path, added: false }] : [])
  for (const file of draft.addedFiles ?? []) files.push({ id: file.file_id, path: file.mount_path, added: true })
  /* 宽屏浮窗：左侧基本信息与右侧任务指令并排，执行计划横跨两列，
     避免七个字段纵向堆叠把弹窗拉到视口之外。 */
  return <Modal open title={t(task ? 'edit' : 'create')} closeLabel={t('close')} className="bailian-automation-task-modal"
    onClose={() => { if (!busy) onClose() }}
    footer={<><Button variant="outline" disabled={busy} onClick={onClose}>{t('cancel')}</Button>
      <Button variant="primary" disabled={busy || uploading} onClick={() => { void save() }}>{t(task ? 'save' : 'enable')}</Button></>}>
    <div className="bailian-automation-form">
      <div className="bailian-automation-form-grid">
        <section className="bailian-automation-form-section">
          <h3>{t('basics')}</h3>
          <label className="bailian-automation-form-field">{t('name')}<Input value={draft.name} placeholder={t('namePlaceholder')}
            onChange={e => { field('name', e.target.value) }} data-modal-autofocus /></label>
          <div className="bailian-automation-form-field">
            <div className="bailian-automation-form-head"><label htmlFor={`${uid}-agent`}>{t('agent')}</label>
              <span className="bailian-automation-form-tag">{t('version')} {draft.version}</span>
              {moreAgents && <button type="button" className="bailian-automation-form-more" onClick={moreAgents}>{t('more')}</button>}</div>
            <select id={`${uid}-agent`} disabled={!!task} value={draft.agentId} onChange={e => {
              const agent = agents.find(row => row.id === e.target.value)
              if (agent) setDraft(current => ({ ...current, agentId: agent.id, version: agent.version }))
            }}><option value="">{t('choose')}</option>
              {task ? <option value={task.agent.id}>{task.agent.id}</option> : agents.map(agent => <option key={agent.id} value={agent.id}>{agent.name || agent.id}</option>)}
            </select>
            {!task && !agents.length && <p className="bailian-automation-form-hint">{t('noAgents')}</p>}
          </div>
          <div className="bailian-automation-form-field">
            <div className="bailian-automation-form-head"><label htmlFor={`${uid}-environment`}>{t('environment')}</label>
              {moreEnvironments && <button type="button" className="bailian-automation-form-more" onClick={moreEnvironments}>{t('more')}</button>}</div>
            <select id={`${uid}-environment`} disabled={!!task} value={draft.environmentId} onChange={e => { field('environmentId', e.target.value) }}>
              <option value="">{t('optional')}</option>
              {task?.environment_id ? <option value={task.environment_id}>{task.environment_id}</option>
                : environments.map(environment => <option key={environment.id} value={environment.id}>{environment.name || environment.id}</option>)}
            </select>
          </div>
        </section>
        <section className="bailian-automation-form-section bailian-automation-form-instruction">
          <h3>{t('prompt')}</h3>
          <textarea aria-label={t('prompt')} value={draft.prompt} onChange={e => { field('prompt', e.target.value) }} />
          <p className="bailian-automation-form-hint">{t('promptHint')}</p>
        </section>
      </div>
      <section className="bailian-automation-form-section bailian-automation-form-schedule">
        <h3>{t('schedule')}</h3>
        <div className="bailian-automation-form-field">
          <label htmlFor={`${uid}-frequency`}>{t('frequency')}</label>
          <select id={`${uid}-frequency`} value={schedule.frequency} onChange={e => {
            const frequency = e.target.value as Frequency
            setSchedule(current => ({ ...current, frequency,
              cron: frequency === 'custom' ? scheduleExpression(current) || current.cron : current.cron }))
          }}>
            {frequencies.map(value => <option key={value} value={value}>{t(value)}</option>)}
          </select>
        </div>
        <label>{t('zone')}
          <Input list={`${uid}-zones`} value={draft.timezone} onChange={e => { field('timezone', e.target.value) }} />
          <datalist id={`${uid}-zones`}>
            {['UTC', ...Intl.supportedValuesOf('timeZone')].map(zone => <option key={zone} value={zone} />)}
          </datalist>
        </label>
        {schedule.frequency === 'custom' ? <label>{t('cron')}
          <Input value={schedule.cron} onChange={e => { setSchedule({ ...schedule, cron: e.target.value }) }} />
          <span className="bailian-automation-form-hint">{t('cronHint')}</span>
        </label> : schedule.frequency === 'interval' ? <label>{t('repeatInterval')}
          <select value={schedule.interval} onChange={e => { setSchedule({ ...schedule, interval: e.target.value }) }}>
            {intervals.map(value => <option key={value} value={value}>{t('repeatMinutes', { count: value })}</option>)}
          </select>
        </label> : <label>{t('time')}
          <Input type="time" value={schedule.time} onChange={e => { setSchedule({ ...schedule, time: e.target.value }) }} />
        </label>}
        {schedule.frequency === 'weekly' && <fieldset className="bailian-automation-weekdays">
          <legend>{t('weekday')}</legend>
          <div>{weekdays.map(day => <button key={day} type="button" aria-pressed={schedule.days.includes(day)}
            onClick={() => setSchedule(current => ({ ...current, days: current.days.includes(day)
              ? current.days.filter(value => value !== day) : [...current.days, day] }))}>
            {t(`weekday.${day}`)}
          </button>)}</div>
        </fieldset>}
        {schedule.frequency === 'monthly' && <label>{t('monthDay')}
          <Input type="number" min={1} max={31} step={1} value={schedule.monthDay}
            onChange={e => { setSchedule({ ...schedule, monthDay: e.target.value }) }} />
          <span className="bailian-automation-form-hint">{t('monthDayHint')}</span>
        </label>}
      </section>
      <section className="bailian-automation-form-section">
        <h3>{t('inputFiles')}</h3>
        <label className="bailian-automation-form-field">{t('uploadFile')}
          <input type="file" disabled={busy || uploading} onChange={event => {
            const file = event.target.files?.[0]
            event.target.value = ''
            if (file) void pick(file)
          }} />
        </label>
        {uploading && <p role="status">{t('uploadingFile')}</p>}
        {uploadError && <p role="alert">{t(uploadError)}</p>}
        {files.length > 0 && <ul className="bailian-automation-input-files">{files.map(file => <li key={`${file.id}:${file.path}`}>
          <code>{file.path.startsWith('/mnt/session/') ? file.path : `/mnt/session${file.path}`}</code>
          <Button size="sm" variant="outline" disabled={busy} onClick={() => setDraft(current => file.added
            ? { ...current, addedFiles: current.addedFiles?.filter(item => item.file_id !== file.id) }
            : { ...current, removedFileIds: [...current.removedFileIds ?? [], file.id] })}>{t('removeFile')}</Button>
        </li>)}</ul>}
      </section>
      {invalid && <p role="alert">{t('validation')}</p>}
    </div>
  </Modal>
}
function statusLabel(status: string, t: Translate): string {
  if (status === 'active' || status === 'paused' || status === 'running' || status === 'succeeded' || status === 'failed') return t(status)
  return status
}

function ResultDestinationSelect({ taskId, actions, t }: { taskId: AutomationId; actions: Actions; t: Translate }) {
  const [value, setValue] = useState<ResultDestination>()
  const [error, setError] = useState(false)
  const [busy, setBusy] = useState(false)
  const lifetime = useRef<AbortController | null>(null)
  const load = async (workspaceId?: string) => {
    const signal = lifetime.current?.signal
    if (!signal) return
    setBusy(true)
    setError(false)
    const result = await actions.resultDestination(taskId, workspaceId, signal)
    if (signal.aborted) return
    if (result.ok) setValue(result.value)
    else setError(true)
    setBusy(false)
  }
  useEffect(() => {
    const controller = new AbortController()
    lifetime.current = controller
    void load()
    return () => { controller.abort(); lifetime.current = null }
  }, [actions, taskId])
  return <section className="bailian-automation-result-destination">
    <label className="bailian-automation-form-field">{t('resultDestination')}
      <select disabled={busy || !value} value={value?.selected ?? ''} onChange={event => { void load(event.target.value) }}>
        <option value="">{t('noResultDestination')}</option>
        {value?.workspaces.map(workspace => <option key={workspace.id} value={workspace.id}>{workspaceDisplayTitle(workspace.title, t('defaultWorkspace'))}</option>)}
      </select>
    </label>
    <p className="bailian-automation-form-hint">{t('resultDestinationHint')}</p>
    {error && <p role="alert">{t('resultDestinationFailed')} <Button size="sm" onClick={() => { void load() }}>{t('refresh')}</Button></p>}
  </section>
}
type StandaloneProps = PropsRuntime<'main'> & InjectFace<PanelInjected> & PropsLocale<'bailian-automation'>
/** Cloud deployments have their own sidebar page. */
export function CloudAutomationPage({ useAutomation, actions, t }: StandaloneProps) {
  const view = useAutomation(value => value)
  return <CloudAutomationView key={view.connection?.token ?? 'disconnected'} view={view} actions={actions} t={t} />
}
/** Run history lives in its own dialog: the task page keeps metadata and
    lifecycle actions, the dialog owns the runs list and the selected run's
    read-only results side by side, so neither pile drives the page's length. */
export function RunHistoryModal({ task, view, actions, t, onClose }: {
  task: Deployment; view: AutomationView; actions: Actions; t: Translate
} & { onClose(): void }) {
  return <Modal open title={`${task.name} · ${t('history')}`} closeLabel={t('close')} className="bailian-automation-history-modal"
    contentClassName="bailian-automation-history-content" onClose={onClose}
    footer={<Button variant="outline" onClick={onClose}>{t('close')}</Button>}>
    <div className="bailian-automation-history">
      <div className="bailian-automation-history-runs">
        {view.runsLoading && <p role="status">{t('loading')}</p>}
        {!view.runsLoading && !view.error && !view.runs.data.length && <p>{t('noRuns')}</p>}
        <ul className="bailian-automation-list">{view.runs.data.map(run => {
          const selected = view.run?.id === run.id
          return <li key={run.id}><button type="button" aria-current={selected || undefined}
            className={selected ? 'bailian-automation-run-current' : undefined} onClick={() => { if (!selected) actions.selectRun(run) }}>
            <strong className={`bailian-automation-run-status bailian-automation-run-${run.status}`}>{statusLabel(run.status, t)}</strong>
            <span>{run.started_at} {run.finished_at ? `→ ${run.finished_at}` : ''}</span>
            <span>{run.trigger_source === 'manual' ? t('manual') : ['schedule', 'scheduled'].includes(run.trigger_source) ? t('scheduled') : run.trigger_source}</span>
          </button></li>
        })}</ul>
        {view.runs.next_page && <Button variant="outline" onClick={() => { actions.more('runs') }}>{t('more')}</Button>}
      </div>
      <div className="bailian-automation-history-detail">
        {!view.run ? <p className="bailian-automation-form-hint">{t('historyHint')}</p> : <>
          <div className="bailian-automation-history-detail-head">
            <strong className={`bailian-automation-run-status bailian-automation-run-${view.run.status}`}>{statusLabel(view.run.status, t)}</strong>
            <span>{view.run.started_at} {view.run.finished_at ? `→ ${view.run.finished_at}` : ''}</span>
            <span>{view.run.trigger_source === 'manual' ? t('manual') : ['schedule', 'scheduled'].includes(view.run.trigger_source) ? t('scheduled') : view.run.trigger_source}</span>
          </div>
          <p className="bailian-automation-form-hint">{t('readonly')}</p>
          {view.run.error != null && <pre className="bailian-automation-text">{JSON.stringify(view.run.error, null, 2)}</pre>}
          {!view.run.session_id ? <p>{t(view.run.status === 'running' ? 'preparing' : 'noSession')}</p> : <>
            {view.connection?.configured && <ArtifactList key={JSON.stringify([view.run.id, view.run.session_id])}
              token={view.connection.token} sessionId={view.run.session_id} pollIntervalMs={view.connection.pollIntervalMs} actions={actions} t={t} />}
            {view.eventsLoading && <p role="status">{t('loading')}</p>}
            {!view.eventsLoading && !view.error && !view.events.data.length && <p>{t('noEvents')}</p>}
            {automationHistory(view.events.data).map(({ event, output }) => <section key={event.id} className="bailian-automation-event"><small>{event.role || event.type}</small>
              {event.tool ? <details><summary>{event.tool.name || event.type}</summary>
                <pre className="bailian-automation-text">{event.tool.arguments}</pre>
                {output !== undefined && <pre className="bailian-automation-text">{output}</pre>}
              </details> : event.text ? <MarkdownText text={event.text} streaming={false} labels={{ code: { copyLabel: t('copy'), copiedLabel: t('copied') }, footnotes: t('footnotes') }} />
                : <p>{t('unsupported')}: {event.type}</p>}
            </section>)}
            {view.events.next_page && <Button variant="outline" onClick={() => { actions.more('events') }}>{t('more')}</Button>}
          </>}
        </>}
      </div>
    </div>
  </Modal>
}
/** Decorative sidebar glyph; the sidebar owns navigation and accessibility. */
export function CloudAutomationIcon({ size }: PropsRuntime<'sidebar.panellist'>) {
  return <IconAlarmClockOutlineRegular size={size} />
}
/** Connection-keyed drafts cannot survive a workspace switch. */
export function CloudAutomationView({ view, actions, t }: { view: AutomationView; actions: Actions; t: Translate }) {
  const [search, setSearch] = useState('')
  const [filter, setFilter] = useState<TaskListQuery['status']>('active')
  const [form, setForm] = useState<{ task: Deployment | null } | null>(null)
  const [archive, setArchive] = useState<Deployment | null>(null)
  const [history, setHistory] = useState(false)
  const task = view.selected
  const rows = view.tasks.data
  const filterTasks = actions.filterTasks
  const token = view.connection?.token
  useEffect(() => {
    if (!token) return
    const timer = setTimeout(() => filterTasks({ keyword: search.trim(), status: filter }, token), 200)
    return () => clearTimeout(timer)
  }, [filterTasks, search, filter, token])
  return <section className="bailian-automation">
    <header><h1>{t('title')}</h1><div className="bailian-automation-actions">
      <Button variant="outline" disabled={view.busy} onClick={actions.refresh}>{t('refresh')}</Button>
      <Button variant="primary" disabled={!view.connection?.configured || view.busy} onClick={() => { actions.choices(); setForm({ task: null }) }}>{t('create')}</Button>
    </div></header>
    <p>{t('ownership')}</p>
    {view.connection && !view.connection.configured && !view.loading && <p role="alert">{t('configure')}</p>}
    {view.error && <p role="alert">{t(`error.${view.error}`)} <Button variant="outline" onClick={actions.refresh}>{t('refresh')}</Button></p>}
    {view.loading && <div className="bailian-automation-loading" role="status"><IconLoadingOutlineRegular size={24} /></div>}
    {view.connection?.configured && (!task ? <>
      <div className="bailian-automation-actions bailian-automation-toolbar"><Input aria-label={t('search')} placeholder={t('search')} value={search} onChange={e => { setSearch(e.target.value) }} />
        <select aria-label={t('filter')} value={filter} onChange={e => { setFilter(e.target.value as TaskListQuery['status']) }}>
          {(['active', 'paused', 'archived', 'all'] as const).map(value => <option key={value} value={value}>{t(value)}</option>)}
        </select></div>
      {!view.loading && !view.taskPageLoading && !view.error && !rows.length && <p>{t('empty')}</p>}
      <ul className="bailian-automation-list bailian-automation-task-list">{rows.map(row => <li key={row.id}><button type="button" onClick={() => { actions.select(row) }}>
        <strong>{row.name}</strong><span className="bailian-automation-task-status" data-status={row.archived_at ? 'archived' : row.status}>{row.archived_at ? t('archived') : statusLabel(row.status, t)}</span>
        <span>{row.schedule?.expression} · {row.schedule?.timezone}</span><span>{t('next')}: {row.schedule?.next_run_at ?? t('unavailable')}</span>
      </button></li>)}</ul>
      {(view.taskPage > 1 || view.tasks.next_page || view.taskPageLoading) && <nav className="bailian-automation-pagination" aria-label={t('taskPagination')}>
        <Button variant="outline" disabled={view.taskPageLoading || view.busy || view.taskPage === 1} onClick={() => actions.turnTaskPage(-1)}>{t('previousPage')}</Button>
        <span aria-live="polite">{view.taskPageLoading ? t('taskPageLoading') : t('taskPage', { page: view.taskPage })}</span>
        <Button variant="outline" disabled={view.taskPageLoading || view.busy || !view.tasks.next_page} onClick={() => actions.turnTaskPage(1)}>{t('nextPage')}</Button>
      </nav>}
    </> : <>
      <Button variant="outline" onClick={() => { actions.select(null) }}>{t('back')}</Button><h2>{task.name}</h2>
      <p>{t('agent')}: {task.agent.id} · {t('version')}: {task.agent.version}</p>
      <p>{task.schedule?.expression} · {task.schedule?.timezone} · {t('next')}: {task.schedule?.next_run_at ?? t('unavailable')}</p>
      <div className="bailian-automation-actions">
        <Button variant="outline" disabled={view.busy || !!task.archived_at || taskText(task) === null || (task.schedule != null && task.schedule.type !== 'cron')} onClick={() => { setForm({ task }) }}>{t('edit')}</Button>
        <Button variant="outline" disabled={view.busy || !!task.archived_at} onClick={() => { actions.run(task) }}>{t('run')}</Button>
        <Button variant="outline" disabled={view.busy || !!task.archived_at} onClick={() => { actions.action(task, task.status === 'paused' ? 'unpause' : 'pause') }}>{t(task.status === 'paused' ? 'resume' : 'pause')}</Button>
        <Button variant="outline" disabled={view.busy || !!task.archived_at} onClick={() => { setArchive(task) }}>{t('archive')}</Button>
        <Button variant="outline" onClick={() => { setHistory(true) }}>{t('history')}</Button>
      </div>
      {taskText(task) === null ? <p>{t('complex')}</p> : <p className="bailian-automation-text">{taskText(task)}</p>}
      {view.connection?.configured && <ResultDestinationSelect key={task.id} taskId={task.id} actions={actions} t={t} />}
      {history && <RunHistoryModal task={task} view={view} actions={actions} t={t}
        onClose={() => { setHistory(false); actions.closeRun() }} />}
    </>)}
    {form && <CloudTaskForm key={view.connection?.token} task={form.task} agents={view.agents.data} environments={view.environments.data}
      busy={view.busy} t={t} upload={actions.upload} onClose={() => { setForm(null) }}
      moreAgents={view.agents.next_page ? () => { actions.more('agents') } : undefined}
      moreEnvironments={view.environments.next_page ? () => { actions.more('environments') } : undefined}
      onSave={input => form.task ? actions.update(form.task, input) : actions.create(input)} />}
    <Modal open={!!archive} title={t('archiveTitle')} description={t('archiveNote')} closeLabel={t('close')}
      onClose={() => { setArchive(null) }} footer={<Button disabled={view.busy} onClick={() => { if (archive) actions.action(archive, 'archive'); setArchive(null) }}>{t('archive')}</Button>} />
  </section>
}
interface NoticeInjected { hooks: { automationNotice: AutomationController['notices'] }; dismiss(): void }
function AutomationNotice({ useAutomationNotice, dismiss, t }: PropsRuntime<'shell.overlay'> & InjectFace<NoticeInjected> & PropsLocale<'bailian-automation'>) {
  const notice = useAutomationNotice(value => value)
  return notice && <Toast key={notice.sequence} text={t(notice.code ? `error.${notice.code}` : 'success')} tone={notice.code ? undefined : 'success'} onDone={dismiss} />
}

function DeliveredArtifacts({ sessionId, available, actions, t }: {
  sessionId: SessionId; available(sessionId: SessionId, signal: AbortSignal): Promise<boolean>
  actions: ArtifactActions<SessionId, AutomationId>; t: Translate
}) {
  const [visible, setVisible] = useState(false)
  const [open, setOpen] = useState(false)
  useEffect(() => {
    const request = new AbortController()
    let timer: ReturnType<typeof setTimeout>
    const refresh = async () => {
      const found = await available(sessionId, request.signal)
      if (request.signal.aborted) return
      setVisible(found)
      if (!found) setOpen(false)
      timer = setTimeout(() => { void refresh() }, 10_000)
    }
    void refresh()
    return () => { request.abort(); clearTimeout(timer) }
  }, [available, sessionId])
  if (!visible) return null
  return <>
    <Button size="sm" variant="outline" onClick={() => setOpen(true)}>{t('resultFiles')}</Button>
    {open && <Modal open title={t('resultFiles')} closeLabel={t('close')} onClose={() => setOpen(false)}>
      <ArtifactList token="" sessionId={sessionId} pollIntervalMs={10_000} actions={actions} t={t} />
    </Modal>}
  </>
}

export function mountAutomation(ctx: Context): void {
  ctx.effect(() => ctx.locale.register('bailian-automation', { en: automationEn, zh: automationZh }))
  const { form } = registerBailianSettings(ctx)
  const { rpc } = ctx.get('connection') as ConnectionHandle
  const call = async <T,>(method: string, args: Record<string, unknown> = {}, mutation = false, signal?: AbortSignal): Promise<AutomationResult<T>> => {
    try {
      const timeout = AbortSignal.timeout(45_000)
      const result = await rpc.call('/api', `bailianAutomation/${method}`, { args }, signal ? AbortSignal.any([signal, timeout]) : timeout)
      if (result.ok) return result.value as AutomationResult<T>
    } catch {
      // Losing the Gateway response can leave a cloud mutation in flight.
    }
    return { ok: false, code: mutation ? 'unconfirmed' : 'transport' }
  }
  const token = (): string => controller.view.getSnapshot().connection?.token ?? ''
  const remote: AutomationRemote = {
    connection: () => call('connection'),
    tasks: (page, query, token) => call('tasks', { page, query, token }),
    agents: page => call('agents', { page }),
    environments: page => call('environments', { page }),
    detail: id => call('detail', { id }),
    create: input => call('create', { token: token(), input }, true),
    update: (id, revision, fields) => call('update', { token: token(), id, revision, fields }, true),
    action: (id, action) => call('action', { token: token(), id, action }, true),
    run: id => call('run', { token: token(), id }, true),
    runs: (id, page) => call('runs', { id, page }),
    runDetail: id => call('runDetail', { id }),
    events: (sessionId, page) => call('events', { sessionId, page }),
  }
  const controller = new AutomationController(remote)
  ctx.effect(() => () => { controller.dispose() })
  ctx.on('connection/reset', () => { controller.reset() })
  ctx.effect(() => form.subscribe(() => { controller.reset() }))
  const actions: Actions = {
    refresh: () => { void controller.refresh() }, choices: () => { void controller.choices() }, more: kind => { void controller.more(kind) },
    filterTasks: (query, token) => controller.filterTasks(query, token), turnTaskPage: direction => { void controller.turnTaskPage(direction) },
    select: task => { controller.select(task) }, selectRun: run => { void controller.selectRun(run) },
    closeRun: () => { controller.closeRun() },
    resultDestination: (taskId, workspaceId, signal) => workspaceId === undefined
      ? call('resultDestination', { token: token(), taskId }, false, signal)
      : call('selectResultDestination', { token: token(), taskId, workspaceId }, true, signal),
    async upload(file, signal) {
      const workspace = token()
      const bytes = new Uint8Array(await file.arrayBuffer())
      if (signal.aborted || workspace !== token()) return { ok: false, code: 'conflict' }
      let binary = ''
      for (let start = 0; start < bytes.length; start += 16_384) binary += String.fromCharCode(...bytes.subarray(start, start + 16_384))
      return call('uploadTaskFile', { token: workspace, filename: file.name, base64: btoa(binary) }, false, signal)
    },
    artifacts: (token, sessionId, signal) => call('artifacts', { token, sessionId }, false, signal),
    downloadArtifact: (token, sessionId, id, signal) => call('downloadArtifact', { token, sessionId, id }, false, signal),
    create: input => controller.create(input), update: (task, fields) => controller.update(task, fields),
    action: (task, action) => { void controller.action(task, action) }, run: task => { void controller.run(task) },
  }
  const t = ctx.locale.bind('bailian-automation')
  const available = async (sessionId: SessionId, signal: AbortSignal) => {
    try {
      const result = await rpc.call('/api', 'bailianAutomation/hasDeliveredArtifacts', { args: { sessionId } },
        AbortSignal.any([signal, AbortSignal.timeout(10_000)]))
      return result.ok && result.value === true
    } catch { return false }
  }
  const deliveredActions: ArtifactActions<SessionId, AutomationId> = {
    artifacts: (_, sessionId, signal) => call('deliveredArtifacts', { sessionId }, false, signal),
    downloadArtifact: (_, sessionId, id, signal) => call('downloadDeliveredArtifact', { sessionId, id }, false, signal),
  }
  ctx.slots.inject('conversation.session.header.utilities', () => ctx.slots.register({
    name: 'conversation.session.header.utilities', id: 'bailian-automation-delivered-artifacts', locale: 'bailian-automation',
  }, ({ sessionId, t }: PropsRuntime<'conversation.session.header.utilities'> & PropsLocale<'bailian-automation'>) =>
    sessionId?.startsWith('session-bailian-run-')
      ? <DeliveredArtifacts key={sessionId} sessionId={sessionId} available={available} actions={deliveredActions} t={t} /> : null))
  ctx.slots.inject('main', () => ctx.slots.register({
    name: 'main', key: 'bailian-automation', locale: 'bailian-automation',
    inject: (): PanelInjected => ({ hooks: { automation: controller.view }, actions }),
  }, CloudAutomationPage))
  ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
    name: 'sidebar.panellist', id: 'bailian-automation', order: 11,
    locale: 'bailian-automation', label: () => t('panel'),
  }, CloudAutomationIcon))
  ctx.effect(() => ctx.slots.inject('shell.overlay', () => ctx.slots.register({
    name: 'shell.overlay', id: 'bailian-automation-notice', locale: 'bailian-automation',
    inject: (): NoticeInjected => ({ hooks: { automationNotice: controller.notices }, dismiss: () => { controller.dismiss() } }),
  }, AutomationNotice)))
}
