/** Bailian MCP search and Host-confirmed bindings for the retained main session's workspace. */
import { type ReactNode, useEffect, useMemo, useRef, useState } from 'react'
import DOMPurify from 'dompurify'
import { z } from 'zod'
import {
  Button, IconChevronDownOutlineRegular, IconChevronLeftOutlineRegular, IconDeliverDocRegular, IconLinkOutlineRegular,
  IconLoadingOutlineRegular, IconRefreshOutlineRegular, IconSearchOutlineRegular, IconRightUpOutlineRegular,
  IconUsersOutlineRegular, IconWarningOutlineRegular, Input, MarkdownText, Menu, Pill, SegmentedControl, Switch, Tag, type TagTone,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { HostObservable, InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type { ConfigFormSnapshot } from '@deepseek-ai/dsh-client-ui-settings/client'
import type { WorkspaceSnapshot } from '@deepseek-ai/dsh-api-workspace-controller/client'
import type { WorkspaceId } from '@deepseek-ai/dsh-workspace/types'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-client-ui-layout/client'
import type {} from '@deepseek-ai/dsh-client-ui-session/client'
import type {
  McpChargeItem, McpClassification, McpDetailResult, McpDisplay, McpDisplayResult, McpListFailure,
  McpListResult, McpServerOwner, McpServerSummary, McpToolsResult,
} from '../mcp-types.ts'
import { canAuthorizeMcp } from '../mcp-types.ts'
import type { WorkspaceMcpBindingView, WorkspaceMcpFailure, WorkspaceMcpSnapshot } from '../workspace-types.ts'
import type { ReadWorkspaceBindings, SetWorkspaceBinding } from './workspace-bindings.ts'
import type { ListClassifications, ListServers, ListTools, ReadDisplay, ReadServer } from './list-servers.ts'
import type { McpDirectoryKey } from './locales.ts'
import { ErrorDetails } from './ErrorDetails.tsx'
import css from './McpDirectoryPage.module.css'

/** Workspace source, configuration revision, and Host query/binding callbacks. */
export interface McpDirectoryInjected {
  hooks: {
    configuration: HostObservable<Pick<ConfigFormSnapshot<unknown>, 'revision'>>
    configured: HostObservable<boolean>
    workspaces: HostObservable<WorkspaceSnapshot>
  }
  listServers: ListServers
  listClassifications: ListClassifications
  readServer: ReadServer
  readDisplay: ReadDisplay
  listTools: ListTools
  readWorkspaceBindings: ReadWorkspaceBindings
  setWorkspaceBinding: SetWorkspaceBinding
  multipleWorkspaceGrants?: boolean
}

type WorkspacePageProps = PropsRuntime<'main'> & PropsLocale<'mcpDirectory'> & InjectFace<McpDirectoryInjected>
type CommonPageProps = Omit<WorkspacePageProps, 'useWorkspaces'>

const PAGE_SIZE = 20
const SEARCH_DELAY_MS = 300
const SKELETON_ROWS = 6
const TABS_ID = 'mcp-directory-ownership'

type DirectoryTab = McpServerOwner | 'WORKSPACE'

type LoadState =
  | { status: 'loading' }
  | { status: 'ready'; page: Extract<McpListResult, { ok: true }> }
  | { status: 'failed'; error: McpListFailure }

type ClassificationState =
  | { status: 'loading' }
  | { status: 'ready'; items: McpClassification[] }
  | { status: 'failed' }

const FAILURE_COPY: Record<McpListFailure['kind'], McpDirectoryKey> = {
  'unconfigured': 'errorUnconfigured',
  'denied': 'errorDenied',
  'rejected': 'errorRejected',
  'unavailable': 'errorUnavailable',
  'timeout': 'errorTimeout',
  'invalid-response': 'errorInvalid',
}

/**
 * @param props - locale, configuration readiness, workspace selectors, and Host callbacks.
 * @returns a configuration prompt without queries, or the marketplace with Host-confirmed workspace bindings.
 */
export function McpDirectoryPage(props: WorkspacePageProps) {
  const configured = props.useConfigured(value => value)
  return configured ? <WorkspaceMcpDirectoryPage {...props} /> : <ConfigurationPrompt t={props.t} />
}

export function InstalledMcpDirectoryPage(props: CommonPageProps) {
  const configured = props.useConfigured(value => value)
  return configured ? <ConfiguredInstalledMcpDirectoryPage {...props} /> : <ConfigurationPrompt t={props.t} />
}

function ConfigurationPrompt({ t }: { t: Translate }) {
  return <section className={css.page} aria-labelledby="mcp-directory-title" data-mcp-directory>
    <div className={css.content}>
      <header className={css.heading}>
        <h1 id="mcp-directory-title">{t('title')}</h1>
        <p>{t('intro')}</p>
      </header>
      <div className={css.empty} role="alert"><p className={css.failure}>{t('errorUnconfigured')}</p></div>
    </div>
  </section>
}

function ConfiguredInstalledMcpDirectoryPage(props: CommonPageProps) {
  const revision = props.useConfiguration(value => value.revision)
  const workspace = useWorkspaceBindings(undefined, undefined, revision, props.readWorkspaceBindings, props.setWorkspaceBinding, undefined, true)
  return <ConfiguredMcpDirectoryPage {...props} revision={revision} workspace={workspace} targetPicker={null} />
}

function WorkspaceMcpDirectoryPage(props: WorkspacePageProps) {
  const { t, useConfiguration, useSessions, useWorkspaces, readWorkspaceBindings, setWorkspaceBinding, multipleWorkspaceGrants } = props
  const revision = useConfiguration(value => value.revision)
  const sessions = useSessions(value => value.byId)
  const workspaces = useWorkspaces(value => value)
  const [target, setTarget] = useState<{ workspaceId: string; sessionId?: string }>()
  const mainSession = Object.values(sessions).find(session => (session.retainedBy.mainView ?? 0) > 0)?.id
  const targetWorkspace = workspaces.items.find(workspace => target === undefined
    ? mainSession !== undefined && workspace.sessionIds.includes(mainSession)
    : workspace.workspaceId === target.workspaceId)
  const sessionIds = targetWorkspace?.sessionIds.filter(id => !workspaces.archivedSessionIds?.includes(id)) ?? []
  const sessionId = multipleWorkspaceGrants ? undefined : sessionIds.find(id => id === (target === undefined ? mainSession : target.sessionId))
  const workspaceId = multipleWorkspaceGrants ? undefined : targetWorkspace?.workspaceId
  const grantWorkspaces = multipleWorkspaceGrants
    ? workspaces.items.map(item => ({ workspaceId: item.workspaceId, title: item.title === 'default-workspace' ? t('defaultWorkspaceTitle') : item.title }))
    : undefined
  const bindingState = useWorkspaceBindings(workspaceId, sessionId, revision, readWorkspaceBindings, setWorkspaceBinding, grantWorkspaces)
  const conversationWorkspaceId = bindingState.snapshot?.conversationWorkspaceId
  const workspace = conversationWorkspaceId !== undefined && grantWorkspaces !== undefined ? {
    ...bindingState, grantWorkspaces: [...grantWorkspaces, { workspaceId: conversationWorkspaceId, title: t('bailianConversationsTitle') }],
  } : bindingState
  const targetPicker = multipleWorkspaceGrants ? null : <div className={css.workspaceTarget}>
    <label>{t('workspaceTarget')}
      <select aria-label={t('workspaceTarget')} value={workspaceId ?? ''} onChange={event => { setTarget({ workspaceId: event.target.value }) }}>
        <option value="" disabled>{t('workspaceTargetPlaceholder')}</option>
        {workspaces.items.map(item => <option key={item.workspaceId} value={item.workspaceId}>{item.title}</option>)}
      </select>
    </label>
    <label>{t('sessionTarget')}
      <select aria-label={t('sessionTarget')} value={sessionId ?? ''} disabled={sessionIds.length === 0}
        onChange={event => { if (workspaceId !== undefined) setTarget({ workspaceId, sessionId: event.target.value }) }}>
        <option value="">{t('sessionTargetPlaceholder')}</option>
        {sessionIds.map(id => <option key={id} value={id}>{sessions[id]?.displayTitle || id}</option>)}
      </select>
    </label>
    <Button variant="outline" size="sm" disabled={!workspace.canRead || workspace.status === 'loading' || workspace.pending !== undefined}
      onClick={workspace.retry}>{t('refreshBindingStatus')}</Button>
  </div>
  return <ConfiguredMcpDirectoryPage {...props} revision={revision} workspace={workspace} targetPicker={targetPicker} />
}

function ConfiguredMcpDirectoryPage({ t, listServers, listClassifications, readServer, readDisplay, listTools, revision, workspace, targetPicker }:
  CommonPageProps & { revision: number | undefined; workspace: WorkspaceBindingsView; targetPicker: ReactNode }) {
  const [owner, setOwner] = useState<DirectoryTab>('OFFICIAL')
  const [draft, setDraft] = useState('')
  const [keywords, setKeywords] = useState('')
  const [classification, setClassification] = useState('')
  const [pageNo, setPageNo] = useState(1)
  const [attempt, setAttempt] = useState(0)
  const [state, setState] = useState<LoadState>({ status: 'loading' })
  const [loadedRevision, setLoadedRevision] = useState(revision)
  const [detailCode, setDetailCode] = useState<string>()
  const listRoot = useRef<HTMLElement>(null)
  const returnTarget = useRef<{ code: string; scrollTop: number }>()
  useEffect(() => {
    if (detailCode !== undefined || returnTarget.current === undefined || listRoot.current === null) return
    const target = returnTarget.current
    listRoot.current.scrollTop = target.scrollTop
    Array.from(listRoot.current.querySelectorAll<HTMLButtonElement>('[data-mcp-open]'))
      .find(button => button.dataset.mcpOpen === target.code)?.focus({ preventScroll: true })
    returnTarget.current = undefined
  }, [detailCode])
  const openDetail = (code: string) => {
    returnTarget.current = { code, scrollTop: listRoot.current?.scrollTop ?? 0 }
    setDetailCode(code)
  }
  // Another account may not have the current page or category, so a settings change restarts from all categories on page 1.
  if (revision !== loadedRevision) {
    setLoadedRevision(revision)
    setClassification('')
    setPageNo(1)
  }
  const classifications = useClassifications(listClassifications, loadedRevision)

  useEffect(() => {
    const next = draft.trim()
    if (next === keywords) return
    const timer = setTimeout(() => { setKeywords(next); setPageNo(1) }, SEARCH_DELAY_MS)
    return () => { clearTimeout(timer) }
  }, [draft, keywords])

  useEffect(() => {
    if (owner === 'WORKSPACE') return
    const controller = new AbortController()
    setState({ status: 'loading' })
    listServers({
      type: owner,
      ...(keywords === '' ? {} : { keywords }),
      ...(owner === 'OFFICIAL' && classification !== '' ? { classification } : {}),
      pageNo, pageSize: PAGE_SIZE,
    }, controller.signal)
      .then(result => {
        if (!controller.signal.aborted) setState(result.ok ? { status: 'ready', page: result } : { status: 'failed', error: result.error })
      })
      .catch(() => {
        // A superseded request is aborted by this effect's cleanup; any other rejection is a transport failure.
        if (!controller.signal.aborted) setState({ status: 'failed', error: { kind: 'unavailable' } })
      })
    return () => { controller.abort() }
  }, [listServers, owner, keywords, classification, pageNo, attempt, loadedRevision])

  const selectOwner = (next: DirectoryTab) => { setOwner(next); setPageNo(1) }
  const selectClassification = (next: string) => { setClassification(next); setPageNo(1) }

  return (
    <>
    <section ref={listRoot} hidden={detailCode !== undefined} className={css.page} aria-labelledby="mcp-directory-title" data-mcp-directory>
      <div className={css.content}>
        <header className={css.heading}>
          <h1 id="mcp-directory-title">{t('title')}</h1>
          <p>{t('intro')}</p>
        </header>
        {detailCode === undefined && targetPicker}
        <div className={css.toolbar}>
          <SegmentedControl
            id={TABS_ID}
            className={css.tabs}
            value={owner}
            label={t('ownershipLabel')}
            options={[
              { value: 'OFFICIAL', label: t('tabOfficial') },
              { value: 'CUSTOMER', label: t('tabCustom') },
              { value: 'WORKSPACE', label: t('tabWorkspace') },
            ]}
            onChange={selectOwner}
          />
          {owner !== 'WORKSPACE' && <Input
            className={css.search ?? ''}
            type="search"
            icon={<IconSearchOutlineRegular size={16} />}
            value={draft}
            maxLength={100}
            placeholder={t('searchPlaceholder')}
            aria-label={t('searchLabel')}
            onChange={event => { setDraft(event.target.value) }}
          />}
        </div>
        {owner === 'OFFICIAL' && <ClassificationFilter t={t} state={classifications} selected={classification} onSelect={selectClassification} />}
        <div
          className={css.panel}
          id={`${TABS_ID}-${owner}-panel`}
          role="tabpanel"
          aria-labelledby={`${TABS_ID}-${owner}`}
        >
          {owner === 'WORKSPACE' && <WorkspaceServers key={`${workspace.workspaceId}:${revision}`} t={t} workspace={workspace} readServer={readServer} onOpen={openDetail} />}
          {owner !== 'WORKSPACE' && state.status === 'loading' && <ListSkeleton label={t('loading')} />}
          {owner !== 'WORKSPACE' && state.status === 'failed' && (
            <FailureNotice t={t} error={state.error} onRetry={() => { setAttempt(value => value + 1) }} />
          )}
          {owner !== 'WORKSPACE' && state.status === 'ready' && (
            <>
              <WorkspaceNotice t={t} workspace={workspace} />
              <ServerPage t={t} page={state.page} searching={keywords !== ''} onPage={setPageNo} workspace={workspace} onOpen={openDetail} />
            </>
          )}
        </div>
      </div>
    </section>
    {detailCode !== undefined && <ServerDetail key={`${detailCode}:${revision}`} t={t} code={detailCode}
      targetPicker={targetPicker} workspace={workspace} readDisplay={readDisplay} listTools={listTools} onBack={() => { setDetailCode(undefined) }} />}
    </>
  )
}

type Translate = CommonPageProps['t']

function useClassifications(listClassifications: ListClassifications, revision: number | undefined) {
  const [state, setState] = useState<ClassificationState>({ status: 'loading' })
  const [attempt, setAttempt] = useState(0)
  useEffect(() => {
    const controller = new AbortController()
    setState({ status: 'loading' })
    listClassifications(controller.signal).then(result => {
      if (!controller.signal.aborted) setState(result.ok ? { status: 'ready', items: result.items } : { status: 'failed' })
    }).catch(() => {
      // Cleanup aborts superseded reads; any other rejection leaves the list usable without category filters.
      if (!controller.signal.aborted) setState({ status: 'failed' })
    })
    return () => { controller.abort() }
  }, [listClassifications, revision, attempt])
  return { ...state, retry: () => { setAttempt(value => value + 1) } }
}

function ClassificationFilter({ t, state, selected, onSelect }: {
  t: Translate
  state: ClassificationState & { retry: () => void }
  selected: string
  onSelect: (code: string) => void
}) {
  if (state.status === 'failed') {
    return <div className={css.filters} role="alert">
      <span className={css.filterNotice}>{t('classificationFailed')}</span>
      <Button variant="outline" size="sm" onClick={state.retry}>{t('retry')}</Button>
    </div>
  }
  return <div className={css.filters} role="group" aria-label={t('classificationLabel')}>
    <Pill active={selected === ''} aria-pressed={selected === ''} onClick={() => { onSelect('') }}>{t('classificationAll')}</Pill>
    {state.status === 'loading' && <span role="status" aria-label={t('classificationLoading')} className={css.filterSkeleton}>
      {Array.from({ length: 4 }, (_, index) => <span key={index} aria-hidden="true" className={`${css.skeletonPill} ${css.skeletonFill}`} />)}
    </span>}
    {state.status === 'ready' && state.items.map(item => (
      <Pill key={item.code} active={selected === item.code} aria-pressed={selected === item.code} onClick={() => { onSelect(item.code) }}>
        {t('classificationCount', { name: item.name, count: fullCount(t('numberLocale'), item.count) })}
      </Pill>
    ))}
  </div>
}

type BindingState = {
  workspaceId: WorkspaceId | undefined
  sessionId: SessionId | undefined
  configRevision: number | undefined
  status: 'loading' | 'ready' | 'failed'
  snapshot: WorkspaceMcpSnapshot | undefined
  pending: string | undefined
  error: WorkspaceMcpFailure | undefined
  writeError: WorkspaceMcpFailure | undefined
}

type WorkspaceBindingsView = BindingState & {
  canRead: boolean
  hostInstallations: boolean
  grantWorkspaces: readonly GrantWorkspace[] | undefined
  retry: () => void
  setBinding: (code: string, enabled: boolean, action?: 'select', grantWorkspaceId?: WorkspaceId) => Promise<void>
}

type GrantWorkspace = Pick<WorkspaceSnapshot['items'][number], 'workspaceId' | 'title'>

const WORKSPACE_FAILURE_COPY: Record<WorkspaceMcpFailure['kind'], McpDirectoryKey> = {
  ...FAILURE_COPY,
  'workspace-missing': 'bindingWorkspaceMissing',
  'session-missing': 'bindingSessionMissing',
  'not-authorized': 'bindingNotAuthorized',
  'not-active': 'bindingNotActive',
  'unsupported-endpoint': 'bindingUnsupported',
  'conflict': 'bindingConflict',
  'storage': 'bindingStorage',
  'unknown-state': 'bindingUnknown',
  'cleanup': 'bindingCleanup',
}

function initialBindings(workspaceId: WorkspaceId | undefined, sessionId: SessionId | undefined, configRevision: number | undefined): BindingState {
  return { workspaceId, sessionId, configRevision, status: 'loading', snapshot: undefined, pending: undefined, error: undefined, writeError: undefined }
}

function useWorkspaceBindings(targetWorkspaceId: WorkspaceId | undefined, sessionId: SessionId | undefined, configRevision: number | undefined,
  readWorkspaceBindings: ReadWorkspaceBindings, setWorkspaceBinding: SetWorkspaceBinding,
  grantWorkspaces: readonly GrantWorkspace[] | undefined, hostInstallations = false): WorkspaceBindingsView {
  const workspaceId = targetWorkspaceId
  const includeGrants = grantWorkspaces === undefined ? undefined : true
  const canRead = hostInstallations || workspaceId !== undefined || includeGrants === true
  const [state, setState] = useState(() => initialBindings(workspaceId, sessionId, configRevision))
  const [attempt, setAttempt] = useState(0)
  const operation = useRef<{
    workspaceId: WorkspaceId | undefined
    sessionId: SessionId | undefined
    configRevision: number | undefined
    controller: AbortController
    pending: boolean
    read: () => Promise<void>
  }>()

  useEffect(() => {
    setState(value => value.workspaceId === workspaceId && value.sessionId === sessionId && value.configRevision === configRevision
      ? { ...value, status: 'loading', pending: undefined, error: undefined, writeError: undefined }
      : initialBindings(workspaceId, sessionId, configRevision))
    if (!canRead) return
    const controller = new AbortController()
    const current = {
      workspaceId, sessionId, configRevision, controller, pending: false,
      read: async () => {
        setState(value => ({ ...value, status: 'loading', error: undefined }))
        try {
          const result = await readWorkspaceBindings({ ...(workspaceId === undefined ? {} : { workspaceId }), ...(sessionId === undefined ? {} : { sessionId }),
            ...(includeGrants === undefined ? {} : { includeGrants }) }, controller.signal)
          if (controller.signal.aborted) return
          setState(value => ({ ...value, pending: undefined,
            status: result.ok ? 'ready' : 'failed',
            snapshot: result.ok ? result.value : value.snapshot,
            error: result.ok ? undefined : result.error,
          }))
        } catch (error) {
          // Transport diagnostics are not safe UI copy; canceled scopes cannot publish results.
          if (!controller.signal.aborted) setState(value => ({ ...value, status: 'failed', pending: undefined, error: { kind: 'unavailable' } }))
        } finally {
          current.pending = false
        }
      },
    }
    operation.current = current
    void current.read()
    return () => { controller.abort() }
  }, [workspaceId, sessionId, configRevision, includeGrants, canRead, readWorkspaceBindings, setWorkspaceBinding, attempt])

  // The old workspace's checked values must disappear before the replacement effect runs.
  const shown = state.workspaceId === workspaceId && state.sessionId === sessionId && state.configRevision === configRevision
    ? state : initialBindings(workspaceId, sessionId, configRevision)
  const setBinding = async (code: string, enabled: boolean, action?: 'select', grantWorkspaceId?: WorkspaceId) => {
    const current = operation.current
    if (current === undefined || current.controller.signal.aborted || current.workspaceId !== workspaceId
      || current.sessionId !== sessionId || current.configRevision !== configRevision || current.pending
      || shown.status !== 'ready' || shown.snapshot === undefined) return
    const destination = grantWorkspaceId ?? current.workspaceId
    if (destination === undefined && !hostInstallations) return
    current.pending = true
    setState(value => ({ ...value, pending: code, writeError: undefined }))
    try {
      const result = await setWorkspaceBinding({ ...(destination === undefined ? {} : { workspaceId: destination }), code, enabled,
        ...(destination === current.workspaceId && sessionId !== undefined ? { sessionId } : {}),
        ...(includeGrants === undefined ? {} : { includeGrants }), ...(action === undefined ? {} : { action }),
        expectedRevision: shown.snapshot.revision }, current.controller.signal)
      if (current.controller.signal.aborted) return
      if (result.ok) {
        setState(value => ({ ...value, pending: undefined,
          snapshot: destination === current.workspaceId || value.snapshot === undefined ? result.value
            : { ...value.snapshot, revision: result.value.revision, grants: result.value.grants,
              conversationWorkspaceId: result.value.conversationWorkspaceId } }))
        current.pending = false
        return
      }
      setState(value => ({ ...value, writeError: result.error }))
    } catch (error) {
      if (current.controller.signal.aborted) return
      setState(value => ({ ...value, writeError: { kind: 'unknown-state' } }))
    }
    // A failed or canceled transport can follow a committed write. Only a fresh read confirms the state.
    await current.read()
  }
  return { ...shown, canRead, hostInstallations, grantWorkspaces,
    retry: () => { setAttempt(value => value + 1) }, setBinding }
}

function WorkspaceNotice({ t, workspace }: { t: Translate; workspace: WorkspaceBindingsView }) {
  if (!workspace.canRead) return <p className={css.workspaceNotice}>{t('workspaceRequired')}</p>
  return (
    <>
      {workspace.writeError !== undefined && <div className={css.workspaceNotice} role="alert">
        <span>{t(WORKSPACE_FAILURE_COPY[workspace.writeError.kind])}</span>
        <ErrorDetails t={t} error={workspace.writeError} />
      </div>}
      {workspace.status === 'loading' && workspace.pending === undefined && <p className={css.workspaceNotice} role="status">{t('workspaceLoading')}</p>}
      {workspace.error !== undefined && (
        <div className={css.workspaceNotice} role="alert">
          <span>{t(WORKSPACE_FAILURE_COPY[workspace.error.kind])}</span>
          <ErrorDetails t={t} error={workspace.error} />
          <Button variant="outline" size="sm" onClick={workspace.retry}>{t('retry')}</Button>
        </div>
      )}
    </>
  )
}

function WorkspaceServers({ t, workspace, readServer, onOpen }: {
  t: Translate; workspace: WorkspaceBindingsView; readServer: ReadServer; onOpen: (code: string) => void
}) {
  const multiple = workspace.grantWorkspaces !== undefined
  const codes = multiple ? workspace.snapshot?.grants?.map(grant => grant.code)
    : workspace.snapshot?.bindings.map(binding => binding.code)
  const services = codes === undefined ? undefined : [...new Set(codes)]
  return <>
    <WorkspaceNotice t={t} workspace={workspace} />
    {workspace.canRead && services === undefined && workspace.status === 'loading' && <ListSkeleton label={t('loading')} />}
    {services?.length === 0 && workspace.status === 'ready' && <div className={css.empty}>
      <IconLinkOutlineRegular size={32} />
      <h2>{t(multiple ? 'grantListEmpty' : 'workspaceEmpty')}</h2>
    </div>}
    {services !== undefined && services.length > 0 && <>
      <ul className={css.list}>
        {services.map(code => <WorkspaceServerRow key={code} t={t} code={code} workspace={workspace} readServer={readServer} onOpen={onOpen} />)}
      </ul>
      <footer className={css.pager}><span>{t('total', { count: services.length })}</span></footer>
    </>}
  </>
}

function WorkspaceServerRow({ t, code, workspace, readServer, onOpen }: {
  t: Translate; code: string; workspace: WorkspaceBindingsView; readServer: ReadServer; onOpen: (code: string) => void
}) {
  const [result, setResult] = useState<McpDetailResult>()
  const [attempt, setAttempt] = useState(0)
  useEffect(() => {
    const controller = new AbortController()
    setResult(undefined)
    readServer({ code }, controller.signal).then(value => {
      if (!controller.signal.aborted) setResult(value)
    }).catch(() => {
      if (!controller.signal.aborted) setResult({ ok: false, error: { kind: 'unavailable' } })
    })
    return () => { controller.abort() }
  }, [code, readServer, attempt])
  return <ServerRow t={t} code={code} server={result?.ok ? result.server : undefined} workspace={workspace}
    detailError={result !== undefined && !result.ok ? result.error : undefined} onRetry={() => { setAttempt(value => value + 1) }} onOpen={onOpen} />
}

function ServerPage({ t, page, searching, onPage, workspace, onOpen }: {
  t: Translate
  page: Extract<McpListResult, { ok: true }>
  searching: boolean
  onPage: (pageNo: number) => void
  workspace: WorkspaceBindingsView
  onOpen: (code: string) => void
}) {
  if (page.items.length === 0) {
    return (
      <div className={css.empty}>
        <IconLinkOutlineRegular size={32} />
        <h2>{t(searching ? 'noResultTitle' : 'emptyTitle')}</h2>
        <p>{t(searching ? 'noResultDescription' : 'emptyDescription')}</p>
      </div>
    )
  }
  const pages = Math.max(1, Math.ceil(Math.min(page.total, 10000) / page.pageSize))
  return (
    <>
      <ul className={css.list}>
        {page.items.map(server => <ServerRow key={server.code} t={t} code={server.code} server={server} workspace={workspace} onOpen={onOpen} />)}
      </ul>
      <footer className={css.pager}>
        <span>{t('total', { count: page.total })}</span>
        {pages > 1 && (
          <div className={css.pagerControls}>
            <Button variant="outline" size="sm" disabled={page.pageNo <= 1} onClick={() => { onPage(page.pageNo - 1) }}>
              {t('previousPage')}
            </Button>
            <span>{t('pageStatus', { page: page.pageNo, pages })}</span>
            <Button variant="outline" size="sm" disabled={page.pageNo >= pages} onClick={() => { onPage(page.pageNo + 1) }}>
              {t('nextPage')}
            </Button>
          </div>
        )}
      </footer>
    </>
  )
}

const OFFICIAL_STATUS_COPY: ReadonlyMap<string, McpDirectoryKey> = new Map([
  ['ACTIVATED', 'officialActivated'], ['INACTIVE', 'officialInactive'],
  ['ACTIVATING', 'officialActivating'], ['ACTIVATE_FAILED', 'officialFailed'],
])

const BINDING_STATE_COPY: Record<WorkspaceMcpBindingView['state'], McpDirectoryKey> = {
  saved: 'bindingSaved', connecting: 'bindingConnecting', ready: 'bindingReady', failed: 'bindingFailed',
  unsupported: 'bindingModeUnsupported',
}

function ServerRow({ t, code, server, workspace, detailError, onRetry, onOpen }: {
  t: Translate
  code: string
  server: McpServerSummary | undefined
  workspace: WorkspaceBindingsView
  detailError?: McpListFailure | undefined
  onRetry?: () => void
  onOpen: (code: string) => void
}) {
  const title = server?.name ?? code
  const showCode = server?.name != null
  return (
    <li className={`${css.row} ${css.serverCard}`} data-mcp-code={code}>
      <div className={css.cardHeader}>
        <ServerIcon icon={server?.icon ?? null} title={title} />
        <div className={css.rowMain}>
          <div className={css.titleRow}>
            <button type="button" className={`${css.rowTitle} ${css.cardOpen}`} title={showCode ? `${title}\n${code}` : title}
              data-mcp-open={code} onClick={() => { onOpen(code) }}>{title}</button>
            <ServerTags t={t} server={server} />
          </div>
          {showCode && <div className={css.serverCode}>{code}</div>}
        </div>
      </div>
      <div className={css.rowDescription} title={server?.description ?? undefined}>
        {server?.description}
        {server === undefined && detailError === undefined && <span role="status" aria-label={t('loading')} className={css.skeletonText}>
          <span aria-hidden="true" className={`${css.skeletonBar} ${css.skeletonDescription} ${css.skeletonFill}`} />
        </span>}
      </div>
      {server !== undefined ? <ServerMetadata t={t} server={server} /> : <div className={css.metadata} />}
      {detailError !== undefined && <div className={css.detailFailure} role="alert">
        <p>{t('detailFailed')}</p>
        <p>{t(FAILURE_COPY[detailError.kind])}</p>
        <Button variant="outline" size="sm" onClick={onRetry}>{t('retry')}</Button>
      </div>}
      <div className={css.bindingFooter}><BindingControl t={t} code={code} server={server} workspace={workspace} /></div>
    </li>
  )
}

function ServerTags({ t, server }: { t: Translate; server: McpServerSummary | undefined }) {
  const officialStatus = server?.type === 'OFFICIAL' && server.status !== null ? OFFICIAL_STATUS_COPY.get(server.status) : undefined
  const statusText = officialStatus === undefined ? server?.statusText ?? null : t(officialStatus)
  return <div className={css.statusRow}>
    {server?.type === 'CUSTOMER' && server.serverType !== null && <Tag tone="neutral">
      <span className={css.statusText} title={server.serverType}>{server.serverType}</span>
    </Tag>}
    {server?.type === 'OFFICIAL' && server.isOnekey === true ? <>
      <Tag tone="success"><span className={css.statusText} title={t('officialNoActivation')}>{t('officialNoActivation')}</span></Tag>
      <Tag tone="info"><span className={css.statusText} title={t('officialPayAsYouGo')}>{t('officialPayAsYouGo')}</span></Tag>
    </> : statusText !== null && <Tag tone={statusTone(server?.status ?? null)}>
      <span className={css.statusText} title={statusText}>{statusText}</span>
    </Tag>}
  </div>
}

function BindingControl({ t, code, server, workspace }: {
  t: Translate; code: string; server: McpServerSummary | undefined; workspace: WorkspaceBindingsView
}) {
  const [grantsOpen, setGrantsOpen] = useState(false)
  const binding = workspace.snapshot?.bindings.find(value => value.code === code)
  const eligible = server !== undefined && canAuthorizeMcp(server)
  const grantWorkspaces = workspace.grantWorkspaces
  const grantedIds = new Set(workspace.snapshot?.grants?.filter(grant => grant.code === code).map(grant => grant.workspaceId))
  const grantCount = grantWorkspaces === undefined ? 0 : grantWorkspaces.filter(item => grantedIds.has(item.workspaceId)).length
  const granted = grantWorkspaces === undefined ? binding !== undefined : grantCount > 0
  const saving = workspace.pending === code
  const bindingStatus = saving ? t('bindingSaving')
    : workspace.hostInstallations && binding !== undefined ? t(BINDING_STATE_COPY[binding.state])
    : granted ? (grantWorkspaces === undefined ? t('bindingAuthorized') : t('bindingAuthorizedCount', { count: grantCount }))
    : server !== undefined && !eligible ? t(server.type === 'OFFICIAL' ? 'bindingActivateFirst' : 'bindingEnableFirst')
    : workspace.status === 'ready' && workspace.snapshot !== undefined ? t('bindingNotAdded') : ''
  const disabled = workspace.status !== 'ready' || workspace.pending !== undefined
  return <div className={css.bindingControls}>
    <div className={css.bindingControl}>
      <div className={css.bindingLabel}>
        <span>{t('addToWorkspace')}</span>
        <span className={css.bindingStatus}><span role={saving ? 'status' : undefined}>{bindingStatus}</span>
          {!eligible && server?.type === 'OFFICIAL' && server.status === 'INACTIVE' && <>{' · '}
            <a href={`https://agent.console.aliyun.com/store/mcp/detail/${encodeURIComponent(code)}`} target="_blank" rel="noopener noreferrer"
              className={`${css.billLink} ${css.activationLink}`}>{t('activateInBailian')}<IconRightUpOutlineRegular size={14} /></a>
          </>}
        </span>
      </div>
      {grantWorkspaces === undefined
        ? <Switch label={`${t('addToWorkspace')} · ${server?.name ?? code}`} checked={binding !== undefined}
          disabled={!workspace.canRead || disabled || (!eligible && !granted)}
          onChange={enabled => { void workspace.setBinding(code, enabled) }} />
        : <Menu open={grantsOpen} onClose={() => setGrantsOpen(false)} align="end" portal autoFocus maxVisibleRows={8}
          anchor={<Button variant="outline" size="sm" aria-haspopup="menu" aria-expanded={grantsOpen}
            aria-label={`${t('addToWorkspace')} · ${server?.name ?? code}`}
            icon={<IconChevronDownOutlineRegular size={14} />}
            disabled={grantWorkspaces.length === 0 || (!grantsOpen && (disabled || (!eligible && !granted)))}
            onClick={() => setGrantsOpen(open => !open)}>{t('chooseGrantWorkspaces')}</Button>}
          items={grantWorkspaces.map(item => ({
            id: item.workspaceId,
            label: grantedIds.has(item.workspaceId) ? `${item.title} · ${t('bindingAuthorized')}` : item.title,
            disabled: disabled || (!eligible && !grantedIds.has(item.workspaceId)),
          }))}
          selectedIds={[...grantedIds]}
          onSelect={id => {
            const item = grantWorkspaces.find(option => option.workspaceId === id)
            if (item !== undefined) void workspace.setBinding(code, !grantedIds.has(item.workspaceId), undefined, item.workspaceId)
          }} />}
    </div>
    {!workspace.hostInstallations && binding !== undefined && <div className={css.bindingControl}>
      <div className={css.bindingLabel}>
        <span>{t('useInSession')}</span>
        <span className={css.bindingStatus}>{workspace.sessionId === undefined ? t('sessionTargetPlaceholder')
          : binding.selected ? t(BINDING_STATE_COPY[binding.state]) : t('bindingNotSelected')}</span>
      </div>
      <Switch label={`${t('useInSession')} · ${server?.name ?? code}`} checked={binding.selected}
        disabled={workspace.sessionId === undefined || disabled}
        onChange={enabled => { void workspace.setBinding(code, enabled, 'select') }} />
    </div>}
    {binding?.state === 'ready' && <details className={css.bindingTools}>
      <summary>{t('registeredTools', { count: binding.tools.length })}</summary>
      {binding.tools.length > 0 && <ul>{binding.tools.map(tool => <li key={tool}><code>{tool}</code></li>)}</ul>}
    </details>}
  </div>
}

function ServerDetail({ t, code, targetPicker, workspace, readDisplay, listTools, onBack }: {
  t: Translate; code: string; targetPicker: ReactNode; workspace: WorkspaceBindingsView; readDisplay: ReadDisplay; listTools: ListTools; onBack: () => void
}) {
  const [result, setResult] = useState<McpDisplayResult>()
  const [tools, setTools] = useState<McpToolsResult>()
  const [attempt, setAttempt] = useState(0)
  const [toolsAttempt, setToolsAttempt] = useState(0)
  useEffect(() => {
    const controller = new AbortController()
    setResult(undefined)
    readDisplay({ code }, controller.signal).then(value => {
      if (!controller.signal.aborted) setResult(value)
    }).catch(() => {
      if (!controller.signal.aborted) setResult({ ok: false, error: { kind: 'unavailable' } })
    })
    return () => { controller.abort() }
  }, [code, readDisplay, attempt])
  useEffect(() => {
    const controller = new AbortController()
    setTools(undefined)
    listTools({ code }, controller.signal).then(value => {
      if (!controller.signal.aborted) setTools(value)
    }).catch(() => {
      if (!controller.signal.aborted) setTools({ ok: false, error: { kind: 'unavailable' } })
    })
    return () => { controller.abort() }
  }, [code, listTools, toolsAttempt])
  return <section className={css.page} aria-labelledby="mcp-detail-title" data-mcp-detail={code}>
    <div className={css.content}>
      <header className={`${css.heading} ${css.detailHeader}`}>
        <Button variant="ghost" size="sm" autoFocus className={css.back}
          icon={<IconChevronLeftOutlineRegular size={16} />} onClick={onBack}>{t('detailBack')}</Button>
        {result?.ok !== true && <h1 id="mcp-detail-title">{code}</h1>}
      </header>
      {targetPicker}
      {result === undefined && <div className={css.empty} role="status" aria-label={t('detailLoading')}>
        <IconLoadingOutlineRegular size={24} className={css.spinner} />
      </div>}
      {result !== undefined && !result.ok && <FailureNotice t={t} error={result.error} onRetry={() => { setAttempt(value => value + 1) }} />}
      {result?.ok === true && <DetailContent t={t} display={result.display} tools={tools} workspace={workspace}
        retryTools={() => { setToolsAttempt(value => value + 1) }} />}
    </div>
  </section>
}

type DetailTab = 'overview' | 'tools' | 'charge'
const DETAIL_TABS_ID = 'mcp-detail-tabs'
const BILL_URL = 'https://billing-cost.console.aliyun.com/finance/expense-report/expense-detail-by-instance'

function DetailContent({ t, display, tools, workspace, retryTools }: {
  t: Translate; display: McpDisplay; tools: McpToolsResult | undefined; workspace: WorkspaceBindingsView; retryTools: () => void
}) {
  const { server } = display
  const title = server.name ?? server.code
  const tabs: { value: DetailTab; label: string }[] = [
    ...(display.overview !== null ? [{ value: 'overview' as const, label: t('tabOverview') }] : []),
    { value: 'tools', label: tools?.ok === true ? t('tabToolsCount', { count: tools.tools.length }) : t('tabTools') },
    ...(display.chargeItems.length > 0 ? [{ value: 'charge' as const, label: t('tabCharge') }] : []),
  ]
  const [selected, setSelected] = useState<DetailTab>(tabs[0]!.value)
  const tab = tabs.some(value => value.value === selected) ? selected : tabs[0]!.value
  const locale = t('numberLocale')
  const count = (value: number | null) => value === null ? t('statUnavailable') : fullCount(locale, value)
  return <>
    <div className={css.detailHeading}>
      <div className={css.identity}>
        <ServerIcon icon={server.icon} title={title} />
        <div className={css.nameBlock}>
          <div className={css.detailTitleRow}><h1 id="mcp-detail-title">{title}</h1><ServerTags t={t} server={server} /></div>
          {server.name !== null && <div className={css.detailCode}>{server.code}</div>}
          {server.classification !== null && <div className={css.detailClassification}><Tag tone="neutral">{server.classification}</Tag></div>}
        </div>
      </div>
      <div className={css.detailBinding}><BindingControl t={t} code={server.code} server={server} workspace={workspace} /></div>
    </div>
    {server.description !== null && <p className={css.detailDescription}>{server.description}</p>}
    <div className={css.detailNotice}><WorkspaceNotice t={t} workspace={workspace} /></div>
    <dl className={css.statistics}>
      {server.type === 'OFFICIAL' && <div className={css.stat}><dt>{t('statUsers')}</dt><dd>{count(server.activateUserCount)}</dd></div>}
      <div className={css.stat}><dt>{t('statCalls')}</dt><dd>{count(server.callTotalCount)}</dd></div>
      <div className={css.stat}><dt>{t('statAverageTime')}</dt><dd>{count(display.averageCallTime)}
        {display.averageCallTime !== null && <small>{t('millisecondsUnit')}</small>}</dd></div>
      <div className={css.stat}><dt>{t('statTools')}</dt><dd>{tools?.ok === true ? count(tools.tools.length) : t('statUnavailable')}</dd></div>
    </dl>
    <SegmentedControl id={DETAIL_TABS_ID} value={tab} options={tabs} label={t('detailTabsLabel')}
      onChange={setSelected} className={css.detailTabs} />
    {tabs.map(option => <div key={option.value} id={`${DETAIL_TABS_ID}-${option.value}-panel`} role="tabpanel"
      aria-labelledby={`${DETAIL_TABS_ID}-${option.value}`} hidden={tab !== option.value} className={css.detailPanel}>
      {option.value === 'overview' && <Overview t={t} display={display} />}
      {option.value === 'tools' && <ToolsPanel t={t} result={tools} onRetry={retryTools} />}
      {option.value === 'charge' && <ChargePanel t={t} items={display.chargeItems} />}
    </div>)}
  </>
}

function sanitizeOverviewHtml(text: string): string {
  const fragment = DOMPurify.sanitize(text, { USE_PROFILES: { html: true }, RETURN_DOM_FRAGMENT: true,
    FORBID_TAGS: ['style', 'form', 'input', 'button', 'select', 'textarea'], FORBID_ATTR: ['style', 'id', 'name', 'srcset'] })
  for (const link of fragment.querySelectorAll('a')) {
    const href = link.getAttribute('href')
    if (href === null || !/^https?:\/\//i.test(href)) link.removeAttribute('href')
    link.setAttribute('target', '_blank')
    link.setAttribute('rel', 'noopener noreferrer')
  }
  for (const image of fragment.querySelectorAll('img')) {
    const src = image.getAttribute('src')
    if (src === null || !/^https?:\/\//i.test(src)) image.removeAttribute('src')
    image.setAttribute('referrerpolicy', 'no-referrer')
    image.setAttribute('loading', 'lazy')
  }
  const container = document.createElement('div')
  container.append(fragment)
  return container.innerHTML
}

function Overview({ t, display }: { t: Translate; display: McpDisplay }) {
  const labels = useMemo(() => ({ code: { copyLabel: t('copyCode'), copiedLabel: t('codeCopied') }, footnotes: t('footnotes') }), [t])
  const html = useMemo(() => display.overviewType !== 'HTML' || display.overview === null ? '' : sanitizeOverviewHtml(display.overview),
    [display.overview, display.overviewType])
  if (display.overview === null) return null
  if (display.overviewType === 'MARKDOWN') return <MarkdownText text={display.overview} labels={labels} omitHtml />
  if (display.overviewType === 'HTML') return <div className={css.overviewHtml} dangerouslySetInnerHTML={{ __html: html }} />
  return <JsonOverview t={t} text={display.overview} />
}

const JSON_OVERVIEW = z.object({
  introduction: z.string().nullish(), keyFeatures: z.string().nullish(), useCases: z.string().nullish(),
  faq: z.string().nullish(), pictureAndVideo: z.string().nullish(),
})
const OVERVIEW_PAIR = z.object({ name: z.string().trim(), description: z.string().trim() })
const OVERVIEW_FAQ = z.object({ question: z.string().trim(), answer: z.string().trim() })
const OVERVIEW_MEDIA = z.object({ name: z.string().trim(), value: z.string().trim(), type: z.string(), sortIndex: z.number().default(0) })

type JsonOverviewContent =
  | { kind: 'sections'; introductionHtml: string; keyFeatures: z.infer<typeof OVERVIEW_PAIR>[];
    useCases: z.infer<typeof OVERVIEW_PAIR>[]; faq: z.infer<typeof OVERVIEW_FAQ>[]; media: z.infer<typeof OVERVIEW_MEDIA>[] }
  | { kind: 'raw'; text: string; invalid: boolean }

function overviewList<T>(text: string | null | undefined, item: z.ZodType<T>): T[] {
  return text == null || text.trim() === '' ? [] : z.array(item).parse(JSON.parse(text))
}

/** Invalid overview fields retain the full source as inert text, without partially interpreted sections. */
function parseJsonOverview(text: string): JsonOverviewContent {
  let raw = text
  try {
    const value: unknown = JSON.parse(text)
    raw = JSON.stringify(value, null, 2)
    const overview = JSON_OVERVIEW.parse(value)
    if (Object.keys(overview).length === 0) return { kind: 'raw', text: raw, invalid: false }
    const keyFeatures = overviewList(overview.keyFeatures, OVERVIEW_PAIR).filter(item => item.name !== '' || item.description !== '')
    const useCases = overviewList(overview.useCases, OVERVIEW_PAIR).filter(item => item.name !== '' || item.description !== '')
    const faq = overviewList(overview.faq, OVERVIEW_FAQ).filter(item => item.question !== '' || item.answer !== '')
    const media = overviewList(overview.pictureAndVideo, OVERVIEW_MEDIA).filter(item => {
      const url = URL.parse(item.value)
      return (item.type === 'image' || item.type === 'video') && url !== null
        && (url.protocol === 'https:' || url.protocol === 'http:') && url.username === '' && url.password === ''
    }).toSorted((a, b) => a.sortIndex - b.sortIndex)
    const introductionHtml = sanitizeOverviewHtml(overview.introduction?.trim() ?? '').trim()
    return { kind: 'sections', introductionHtml, keyFeatures, useCases, faq, media }
  } catch (error) {
    return { kind: 'raw', text: raw, invalid: true }
  }
}

function JsonOverview({ t, text }: { t: Translate; text: string }) {
  const content = useMemo(() => parseJsonOverview(text), [text])
  if (content.kind === 'raw') return <>
    {content.invalid && <p role="alert" className={css.overviewNotice}>{t('overviewInvalid')}</p>}
    <pre className={css.overviewJson}><code>{content.text}</code></pre>
  </>
  return <div className={css.overviewSections}>
    {content.introductionHtml !== '' && <section aria-label={t('overviewIntroduction')}>
      <h2>{t('overviewIntroduction')}</h2>
      <div className={`${css.overviewHtml} ${css.overviewIntroduction}`} dangerouslySetInnerHTML={{ __html: content.introductionHtml }} />
    </section>}
    {content.keyFeatures.length > 0 && <section aria-label={t('overviewFeatures')}>
      <h2>{t('overviewFeatures')}</h2><ul className={css.overviewFeatures}>
        {content.keyFeatures.map(item => <li key={`${item.name}:${item.description}`}>
          <strong>{item.name}</strong>{item.name !== '' && item.description !== '' && t('overviewSeparator')}{item.description}
        </li>)}
      </ul>
    </section>}
    {content.useCases.length > 0 && <section aria-label={t('overviewUseCases')}>
      <h2>{t('overviewUseCases')}</h2><div className={css.overviewEntries}>
        {content.useCases.map(item => <div key={`${item.name}:${item.description}`}>
          {item.name !== '' && <h3>{item.name}</h3>}{item.description !== '' && <p>{item.description}</p>}
        </div>)}
      </div>
    </section>}
    {content.faq.length > 0 && <section aria-label={t('overviewFaq')}>
      <h2>{t('overviewFaq')}</h2><div className={css.overviewEntries}>
        {content.faq.map(item => <div key={`${item.question}:${item.answer}`}>
          <p className={css.overviewQuestion}><span>{t('overviewQuestion')}</span>{item.question}</p>
          <p><span>{t('overviewAnswer')}</span>{item.answer}</p>
        </div>)}
      </div>
    </section>}
    {content.media.length > 0 && <section aria-label={t('overviewMedia')}>
      <h2>{t('overviewMedia')}</h2><div className={css.overviewEntries}>
        {content.media.map(item => <OverviewMedia key={`${item.type}:${item.value}`} t={t} item={item} />)}
      </div>
    </section>}
  </div>
}

function OverviewMedia({ t, item }: { t: Translate; item: z.infer<typeof OVERVIEW_MEDIA> }) {
  const [failed, setFailed] = useState(false)
  return <figure className={css.overviewMedia}>
    {failed ? <p role="alert">{t('overviewMediaFailed')} {' '}
      <a href={item.value} target="_blank" rel="noopener noreferrer" referrerPolicy="no-referrer">{t('overviewOpenMedia')}</a>
    </p> : item.type === 'image'
      ? <img src={item.value} alt={item.name} loading="lazy" referrerPolicy="no-referrer" onError={() => { setFailed(true) }} />
      : <video src={item.value} controls preload="none" aria-label={item.name} onError={() => { setFailed(true) }} />}
  </figure>
}

function ToolsPanel({ t, result, onRetry }: { t: Translate; result: McpToolsResult | undefined; onRetry: () => void }) {
  return <>
    <div className={css.toolsIntro}><h2>{t('toolsTitle')}</h2><p>{t('toolsHint')}</p></div>
    {result === undefined && <div className={css.empty} role="status" aria-label={t('toolsLoading')}>
      <IconLoadingOutlineRegular size={24} className={css.spinner} />
    </div>}
    {result !== undefined && !result.ok && <FailureNotice t={t} error={result.error} onRetry={onRetry} />}
    {result?.ok === true && result.tools.length === 0 && <p className={css.toolsEmpty}>{t('toolsEmpty')}</p>}
    {result?.ok === true && result.tools.map(tool => <details key={tool.name} className={css.toolItem}>
      <summary><div className={css.toolName}><code>{tool.name}</code>{tool.description !== null && <p>{tool.description}</p>}</div>
        <IconChevronDownOutlineRegular size={16} className={css.toolChevron} /></summary>
      <div className={css.parameters}><h3>{t('toolParameters')}</h3>
        {tool.parameters.length === 0 && <p>{t('toolNoParameters')}</p>}
        {tool.parameters.map(parameter => <div key={parameter.name} className={css.parameter}>
          <div className={css.parameterKey}><code>{parameter.name}</code>{parameter.type !== null && <Tag tone="neutral">{parameter.type}</Tag>}
            <span>{t(parameter.required ? 'parameterRequired' : 'parameterOptional')}</span></div>
          {parameter.description !== null && <p>{parameter.description}</p>}
        </div>)}
      </div>
    </details>)}
  </>
}

function ChargePanel({ t, items }: { t: Translate; items: McpChargeItem[] }) {
  return <>
    <h2>{t('chargeItemsTitle')}</h2>
    <div className={css.chargeItems}>{items.map((item, index) => <div key={index} className={css.chargeItem}>
      <div className={css.chargeIdentity}>
        <div className={css.chargeIcon} aria-hidden="true">{item.kind === 'metered'
          ? <IconDeliverDocRegular size={20} /> : <span className={css.chargeBag} />}</div>
        <div className={css.chargeCopy}>
          <h3>{item.kind === 'metered'
            ? item.conditions.length === 0 ? item.name : t('chargeMeteredName', { name: item.name, conditions: item.conditions.join(t('conditionSeparator')) })
            : t('chargeFreePlan')}</h3>
          <div className={css.chargeMetadata}>
            <span className={css.chargeFact}><span className={css.chargeCoin} aria-hidden="true" />
              {t(item.kind === 'metered' ? 'chargeFixedPrice' : 'chargeFree')}</span>
            {item.kind === 'free-plan' && (item.creditValue !== null || item.planValue !== null) && <span className={css.chargeFact}>
              <IconDeliverDocRegular size={14} /><span>{t('chargeQuota')}{' '}
                <strong>{item.creditValue !== null ? t('chargeCredits', { amount: item.creditValue }) : `${item.planValue}${item.planUnit ?? ''}`}</strong>
                {item.creditValue !== null && <>{' '}<span>{t('chargeCreditRate')}</span></>}
              </span>
            </span>}
          </div>
        </div>
      </div>
      {item.kind === 'metered' && <div className={css.chargePrice}>
        <span>{t('chargeUnitPrice')}</span><strong>{item.price === null ? t('statUnavailable') : t('chargePrice', { price: item.price })}</strong>
        {item.unit !== null && <span>{t('chargePerUnit', { unit: item.unit })}</span>}
      </div>}
    </div>)}</div>
    <div className={css.chargeNote}><h2>{t('chargeNoteTitle')}</h2><p>{t('chargeNote')} {' '}
      <a href={BILL_URL} target="_blank" rel="noopener noreferrer" className={css.billLink}>{t('chargeBill')}<IconRightUpOutlineRegular size={14} /></a>
    </p></div>
  </>
}

function ServerMetadata({ t, server }: { t: Translate; server: McpServerSummary }) {
  // Custom services have no marketplace activations, so only official cards show the user count.
  const users = server.type === 'OFFICIAL' ? server.activateUserCount : null
  const locale = t('numberLocale')
  return (
    <div className={css.metadata}>
      {server.classification !== null && <Tag tone="neutral" className={css.classification}>
        <span className={css.classificationText} title={server.classification}>{server.classification}</span>
      </Tag>}
      {(users !== null || server.callTotalCount !== null) && <span className={css.stats}>
        {users !== null && <Metric locale={locale} kind="users" label={t('activatedUsers', { count: fullCount(locale, users) })} value={users} />}
        {server.callTotalCount !== null && <Metric locale={locale} kind="calls" label={t('callCount', { count: fullCount(locale, server.callTotalCount) })} value={server.callTotalCount} />}
      </span>}
    </div>
  )
}

function Metric({ locale, kind, label, value }: { locale: string; kind: 'users' | 'calls'; label: string; value: number }) {
  return (
    <span className={css.metric} role="img" aria-label={label} title={label}>
      <span aria-hidden="true" className={css.metricIcon}>
        {kind === 'users' ? <IconUsersOutlineRegular size={16} /> : <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor"
          strokeWidth="1" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M2 2v12h12M5 11V8M8.5 11V4M12 11V6" />
        </svg>}
      </span>
      <span aria-hidden="true" className={css.metricValue}>
        {new Intl.NumberFormat(locale, { notation: 'compact', maximumFractionDigits: 1 }).format(value)}
      </span>
    </span>
  )
}

function fullCount(locale: string, value: number): string {
  return new Intl.NumberFormat(locale).format(value)
}

function ServerIcon({ icon, title }: { icon: string | null; title: string }) {
  const [broken, setBroken] = useState(false)
  return (
    <span className={css.rowIcon} aria-hidden="true">
      {icon !== null && !broken
        ? <img src={icon} alt="" width={28} height={28} referrerPolicy="no-referrer" onError={() => { setBroken(true) }} />
        : <span className={css.initial}>{Array.from(title)[0]?.toUpperCase()}</span>}
    </span>
  )
}

function statusTone(status: string | null): TagTone {
  switch (status) {
    case 'ACTIVATED': return 'success'
    case 'ACTIVATING': return 'info'
    case 'ACTIVATE_FAILED': return 'danger'
    default: return 'quiet'
  }
}

function ListSkeleton({ label }: { label: string }) {
  return (
    <div role="status" aria-label={label} className={css.list}>
      {Array.from({ length: SKELETON_ROWS }, (_, index) => (
        <div key={index} className={css.row} aria-hidden="true">
          <span className={`${css.rowIcon} ${css.skeletonIcon} ${css.skeletonFill}`} />
          <div className={css.rowMain}>
            <span className={css.skeletonText}><span className={`${css.skeletonBar} ${css.skeletonTitle} ${css.skeletonFill}`} /></span>
            <span className={css.skeletonText}><span className={`${css.skeletonBar} ${css.skeletonDescription} ${css.skeletonFill}`} /></span>
          </div>
        </div>
      ))}
    </div>
  )
}

function FailureNotice({ t, error, onRetry }: { t: Translate; error: McpListFailure; onRetry: () => void }) {
  return (
    <div className={css.empty} role="alert">
      <IconWarningOutlineRegular size={32} />
      <p className={css.failure}>{t(FAILURE_COPY[error.kind])}</p>
      <ErrorDetails t={t} error={error} />
      <Button variant="outline" size="sm" icon={<IconRefreshOutlineRegular size={16} />} onClick={onRetry}>
        {t('retry')}
      </Button>
    </div>
  )
}
