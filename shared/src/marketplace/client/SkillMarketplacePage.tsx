/** Bailian Skill browsing and confirmed, version-pinned installations in the retained session's workspace. */
import { useEffect, useRef, useState } from 'react'
import {
  Button, IconDownloadOutlineRegular, IconSearchOutlineRegular, IconSkillOutlineRegular, Input, Pill, SegmentedControl, Switch, Tag,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { HostObservable, InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type { ConfigFormSnapshot } from '@deepseek-ai/dsh-client-ui-settings/client'
import type { WorkspaceSnapshot } from '@deepseek-ai/dsh-api-workspace-controller/client'
import type { WorkspaceId } from '@deepseek-ai/dsh-workspace/types'
import type {} from '@deepseek-ai/dsh-client-ui-layout/client'
import type {} from '@deepseek-ai/dsh-client-ui-session/client'
import type {
  SkillClassificationsResult, SkillDetailResult, SkillFailure, SkillId, SkillListResult, SkillOwner, SkillSummary,
  WorkspaceSkillBindingView, WorkspaceSkillSnapshot,
} from '../skill-types.ts'
import type { DownloadSkillPackage, ListSkillClassifications, ListSkills, ListSkillVersions, ReadSkill, ReadSkillFileContent, ReadSkillFileTree, ReadWorkspaceSkills, SetWorkspaceSkill } from './skill-api.ts'
import type { McpDirectoryKey } from './locales.ts'
import { SkillDetailPage } from './SkillDetailPage.tsx'
import css from './McpDirectoryPage.module.css'
import { ErrorDetails } from './ErrorDetails.tsx'

/** Configuration readiness, current workspace source, and Host-owned Skill callbacks. */
export interface SkillMarketplaceInjected {
  hooks: {
    configured: HostObservable<boolean>
    configuration: HostObservable<Pick<ConfigFormSnapshot<unknown>, 'revision'>>
    workspaces: HostObservable<WorkspaceSnapshot>
  }
  listSkills: ListSkills
  listSkillClassifications: ListSkillClassifications
  readSkill: ReadSkill
  listSkillVersions: ListSkillVersions
  readSkillFileTree: ReadSkillFileTree
  readSkillFileContent: ReadSkillFileContent
  downloadSkillPackage: DownloadSkillPackage
  readWorkspaceSkills: ReadWorkspaceSkills
  setWorkspaceSkill: SetWorkspaceSkill
}

type WorkspacePageProps = PropsRuntime<'main'> & PropsLocale<'mcpDirectory'> & InjectFace<SkillMarketplaceInjected>
type CommonPageProps = Omit<WorkspacePageProps, 'useWorkspaces'>
type Translate = CommonPageProps['t']
type Tab = SkillOwner | 'WORKSPACE'
const PAGE_SIZE = 20
const SEARCH_DELAY_MS = 300
const TABS_ID = 'skill-marketplace-ownership'
const SKELETON_IDS = ['first', 'second', 'third', 'fourth', 'fifth', 'sixth']
const FAILURE_COPY: Record<SkillFailure['kind'], McpDirectoryKey> = {
  unconfigured: 'errorUnconfigured', denied: 'skillErrorDenied', rejected: 'skillErrorRejected',
  unavailable: 'skillErrorUnavailable', timeout: 'skillErrorTimeout', 'invalid-response': 'skillErrorInvalid',
  'workspace-missing': 'skillWorkspaceMissing', 'not-active': 'skillNotActive', conflict: 'skillConflict',
  storage: 'skillStorage', 'unknown-state': 'skillUnknown', 'invalid-package': 'skillInvalidPackage',
  'download-denied': 'skillDownloadDenied', 'name-conflict': 'skillNameConflict', cleanup: 'skillCleanup',
}
const INSTALL_COPY: Record<WorkspaceSkillBindingView['state'], McpDirectoryKey> = {
  saved: 'skillSaved', ready: 'skillReady', failed: 'skillFailed',
}
type PageState = { query: string } & (
  | { status: 'loading' }
  | { status: 'ready'; page: Extract<SkillListResult, { ok: true }> }
  | { status: 'failed'; error: SkillFailure }
)

/**
 * @param props - localized copy, configuration and workspace selectors, and narrow Host callbacks.
 * @returns a query-free configuration prompt, or searchable Skill pages and removable local installations.
 */
export function SkillMarketplacePage(props: WorkspacePageProps) {
  const configured = props.useConfigured(value => value)
  return configured ? <WorkspaceSkillMarketplace {...props} /> : <ConfigurationPrompt t={props.t} />
}

export function InstalledSkillMarketplacePage(props: CommonPageProps) {
  const configured = props.useConfigured(value => value)
  return configured ? <ConfiguredSkillMarketplace {...props} hostInstallations /> : <ConfigurationPrompt t={props.t} />
}

function ConfigurationPrompt({ t }: { t: Translate }) {
  return <section className={css.page} aria-labelledby="bailian-skill-title" data-skill-marketplace>
    <div className={css.content}>
      <header className={css.heading}>
        <h1 id="bailian-skill-title">{t('skillTitle')}</h1>
        <p>{t('skillIntro')}</p>
      </header>
      <div className={css.empty} role="alert"><p className={css.failure}>{t('errorUnconfigured')}</p></div>
    </div>
  </section>
}

function WorkspaceSkillMarketplace(props: WorkspacePageProps) {
  const sessionId = props.useSessions(value => Object.values(value.byId)
    .find(session => (session.retainedBy.mainView ?? 0) > 0)?.id)
  const workspaceId = props.useWorkspaces(value => sessionId === undefined ? undefined
    : value.items.find(workspace => workspace.sessionIds.includes(sessionId))?.workspaceId)
  return <ConfiguredSkillMarketplace {...props} workspaceId={workspaceId} />
}

function ConfiguredSkillMarketplace({ t, useConfiguration, workspaceId, hostInstallations = false,
  listSkills, listSkillClassifications, readSkill, listSkillVersions, readSkillFileTree, readSkillFileContent, downloadSkillPackage, readWorkspaceSkills, setWorkspaceSkill }:
  CommonPageProps & { workspaceId?: WorkspaceId | undefined; hostInstallations?: boolean }) {
  const revision = useConfiguration(value => value.revision)
  const [detailId, setDetailId] = useState<SkillId>()
  const listRoot = useRef<HTMLElement>(null)
  const returnTarget = useRef<{ id: SkillId; scrollTop: number }>()
  useEffect(() => {
    if (detailId !== undefined || returnTarget.current === undefined || listRoot.current === null) return
    const target = returnTarget.current
    listRoot.current.scrollTop = target.scrollTop
    Array.from(listRoot.current.querySelectorAll<HTMLButtonElement>('[data-skill-open]'))
      .find(button => button.dataset.skillOpen === target.id)?.focus({ preventScroll: true })
    returnTarget.current = undefined
  }, [detailId])
  const openDetail = (id: SkillId) => {
    returnTarget.current = { id, scrollTop: listRoot.current?.scrollTop ?? 0 }
    setDetailId(id)
  }
  const workspace = useWorkspaceSkills(workspaceId, hostInstallations, revision, readWorkspaceSkills, setWorkspaceSkill)
  const [owner, setOwner] = useState<Tab>('OFFICIAL')
  const [draft, setDraft] = useState('')
  const [keywords, setKeywords] = useState('')
  const [classification, setClassification] = useState('')
  const [pageNo, setPageNo] = useState(1)
  const [attempt, setAttempt] = useState(0)
  const [loadedRevision, setLoadedRevision] = useState(revision)
  if (revision !== loadedRevision) {
    setLoadedRevision(revision)
    setClassification('')
    setPageNo(1)
  }
  const query = JSON.stringify([owner, keywords, classification, pageNo, revision, attempt])
  const [state, setState] = useState<PageState>({ query, status: 'loading' })
  useEffect(() => {
    if (owner === 'WORKSPACE' || draft.trim() === keywords) return
    const timer = setTimeout(() => { setKeywords(draft.trim()); setPageNo(1) }, SEARCH_DELAY_MS)
    return () => { clearTimeout(timer) }
  }, [draft, keywords, owner])
  useEffect(() => {
    if (owner === 'WORKSPACE') return
    const controller = new AbortController()
    setState({ query, status: 'loading' })
    listSkills({ type: owner, ...(keywords === '' ? {} : { keywords }),
      ...(owner === 'OFFICIAL' && classification !== '' ? { classification } : {}), pageNo, pageSize: PAGE_SIZE }, controller.signal)
      .then(result => {
        if (!controller.signal.aborted) setState(result.ok
          ? { query, status: 'ready', page: result } : { query, status: 'failed', error: result.error })
      }).catch(() => {
        // Transport details are private; an aborted query cannot publish into a replacement page.
        if (!controller.signal.aborted) setState({ query, status: 'failed', error: { kind: 'unavailable' } })
      })
    return () => { controller.abort() }
  }, [listSkills, owner, keywords, classification, pageNo, query])
  const shown = state.query === query ? state : { status: 'loading' as const }
  return <><section ref={listRoot} hidden={detailId !== undefined} className={css.page} aria-labelledby="bailian-skill-title" data-skill-marketplace>
    <div className={css.content}>
      <header className={css.heading}>
        <h1 id="bailian-skill-title">{t('skillTitle')}</h1>
        <p>{t('skillIntro')}</p>
      </header>
      <div className={css.toolbar}>
        <SegmentedControl id={TABS_ID} className={css.tabs} value={owner} label={t('skillOwnershipLabel')}
          options={[
            { value: 'OFFICIAL', label: t('tabOfficial') },
            { value: 'CUSTOMER', label: t('tabCustom') },
            { value: 'WORKSPACE', label: t('tabWorkspace') },
          ]} onChange={next => { setOwner(next); setPageNo(1) }} />
        {owner !== 'WORKSPACE' && <Input className={css.search ?? ''} type="search"
          icon={<IconSearchOutlineRegular size={16} />} value={draft} maxLength={100}
          placeholder={t('searchPlaceholder')} aria-label={t('skillSearchLabel')}
          onChange={event => { setDraft(event.target.value) }} />}
      </div>
      {owner === 'OFFICIAL' && <SkillClassifications key={revision} t={t} selected={classification}
        listSkillClassifications={listSkillClassifications} onSelect={next => { setClassification(next); setPageNo(1) }} />}
      <div className={css.panel} id={`${TABS_ID}-${owner}-panel`} role="tabpanel" aria-labelledby={`${TABS_ID}-${owner}`}>
        <WorkspaceNotice t={t} workspace={workspace} />
        {owner === 'WORKSPACE'
          ? <WorkspaceSkills key={`${workspaceId}:${revision}`} t={t} workspace={workspace} readSkill={readSkill} onOpen={openDetail} />
          : <>
            {shown.status === 'loading' && <ListSkeleton label={t('skillLoading')} />}
            {shown.status === 'failed' && <div className={css.empty}>
              <FailureText t={t} error={shown.error} />
              <Button variant="outline" size="sm" onClick={() => { setAttempt(value => value + 1) }}>{t('retry')}</Button>
            </div>}
            {shown.status === 'ready' && <SkillPage key={query} t={t} page={shown.page} searching={keywords !== ''}
              onPage={setPageNo} workspace={workspace} readSkill={readSkill} onOpen={openDetail} />}
          </>}
      </div>
    </div>
  </section>
    {detailId !== undefined && <SkillDetailPage key={`${detailId}:${revision}`} t={t} id={detailId} readSkill={readSkill}
      listSkillVersions={listSkillVersions} readSkillFileTree={readSkillFileTree} readSkillFileContent={readSkillFileContent}
      downloadSkillPackage={downloadSkillPackage} onBack={() => { setDetailId(undefined) }} />}
  </>
}

function SkillClassifications({ t, selected, listSkillClassifications, onSelect }: {
  t: Translate; selected: string; listSkillClassifications: ListSkillClassifications; onSelect: (value: string) => void
}) {
  const [result, setResult] = useState<SkillClassificationsResult>()
  const [attempt, setAttempt] = useState(0)
  useEffect(() => {
    const controller = new AbortController()
    setResult(undefined)
    listSkillClassifications({}, controller.signal).then(value => {
      if (!controller.signal.aborted) setResult(value)
    }).catch(() => {
      if (!controller.signal.aborted) setResult({ ok: false, error: { kind: 'unavailable' } })
    })
    return () => { controller.abort() }
  }, [listSkillClassifications, attempt])
  return <div className={css.filters} role="group" aria-label={t('classificationLabel')}>
    <Pill active={selected === ''} aria-pressed={selected === ''} onClick={() => { onSelect('') }}>{t('classificationAll')}</Pill>
    {result === undefined && <span role="status" aria-label={t('classificationLoading')} className={css.filterSkeleton}>
      {SKELETON_IDS.slice(0, 4).map(id => <span key={id} aria-hidden="true" className={`${css.skeletonPill} ${css.skeletonFill}`} />)}
    </span>}
    {result?.ok && result.items.map(item => <Pill key={item.classification} active={selected === item.classification}
      aria-pressed={selected === item.classification} onClick={() => { onSelect(item.classification) }}>
      {t('classificationCount', { name: item.classification, count: item.count.toLocaleString(t('numberLocale')) })}
    </Pill>)}
    {result !== undefined && !result.ok && <div className={css.skillFilterFailure}>
      <span role="alert" className={css.filterNotice}>{t('classificationFailed')}</span>
      <Button variant="outline" size="sm" onClick={() => { setAttempt(value => value + 1) }}>{t('retry')}</Button>
    </div>}
  </div>
}

type WorkspaceState = {
  workspaceId: WorkspaceId | undefined
  configRevision: number | undefined
  status: 'loading' | 'ready' | 'failed'
  snapshot: WorkspaceSkillSnapshot | undefined
  pending: { id: SkillId; enabled: boolean } | undefined
  error: SkillFailure | undefined
  writeError: SkillFailure | undefined
}
type WorkspaceView = WorkspaceState & { canRead: boolean; retry: () => void; setBinding: (id: SkillId, enabled: boolean) => Promise<void> }
function initialWorkspace(workspaceId: WorkspaceId | undefined, configRevision: number | undefined): WorkspaceState {
  return { workspaceId, configRevision, status: 'loading', snapshot: undefined, pending: undefined,
    error: undefined, writeError: undefined }
}

function useWorkspaceSkills(workspaceId: WorkspaceId | undefined, hostInstallations: boolean, configRevision: number | undefined,
  readWorkspaceSkills: ReadWorkspaceSkills, setWorkspaceSkill: SetWorkspaceSkill): WorkspaceView {
  const canRead = hostInstallations || workspaceId !== undefined
  const [state, setState] = useState(() => initialWorkspace(workspaceId, configRevision))
  const [attempt, setAttempt] = useState(0)
  const operation = useRef<{
    workspaceId: WorkspaceId | undefined; configRevision: number | undefined; controller: AbortController
    pending: boolean; read: () => Promise<void>
  }>()
  useEffect(() => {
    setState(value => value.workspaceId === workspaceId && value.configRevision === configRevision
      ? { ...value, status: 'loading', pending: undefined, error: undefined }
      : initialWorkspace(workspaceId, configRevision))
    if (!canRead) return
    const controller = new AbortController()
    const current = {
      workspaceId, configRevision, controller, pending: false,
      read: async () => {
        setState(value => ({ ...value, status: 'loading', error: undefined }))
        try {
          const result = await readWorkspaceSkills(workspaceId === undefined ? {} : { workspaceId }, controller.signal)
          if (controller.signal.aborted) return
          setState(value => ({ ...value, status: result.ok ? 'ready' : 'failed', pending: undefined,
            snapshot: result.ok ? result.value : value.snapshot, error: result.ok ? undefined : result.error }))
        } catch (error) {
          if (!controller.signal.aborted) setState(value => ({ ...value, status: 'failed', pending: undefined,
            error: { kind: 'unavailable' } }))
        } finally {
          current.pending = false
        }
      },
    }
    operation.current = current
    void current.read()
    return () => { controller.abort() }
  }, [workspaceId, canRead, configRevision, readWorkspaceSkills, setWorkspaceSkill, attempt])
  // A workspace or account change hides the predecessor's bindings before effects replace its requests.
  const shown = state.workspaceId === workspaceId && state.configRevision === configRevision
    ? state : initialWorkspace(workspaceId, configRevision)
  const setBinding = async (id: SkillId, enabled: boolean) => {
    const current = operation.current
    if (current === undefined || current.controller.signal.aborted || current.pending
      || current.workspaceId !== workspaceId || current.configRevision !== configRevision
      || shown.status !== 'ready' || shown.snapshot === undefined) return
    current.pending = true
    setState(value => ({ ...value, pending: { id, enabled }, writeError: undefined }))
    try {
      const result = await setWorkspaceSkill({ ...(current.workspaceId === undefined ? {} : { workspaceId: current.workspaceId }), id, enabled,
        expectedRevision: shown.snapshot.revision }, current.controller.signal)
      if (current.controller.signal.aborted) return
      if (result.ok) {
        setState(value => ({ ...value, snapshot: result.value, pending: undefined }))
        current.pending = false
        return
      }
      setState(value => ({ ...value, writeError: result.error }))
    } catch (error) {
      if (current.controller.signal.aborted) return
      setState(value => ({ ...value, writeError: { kind: 'unknown-state' } }))
    }
    // Even a rejected transport can follow a committed install; only a read confirms local state.
    await current.read()
  }
  return { ...shown, canRead, retry: () => { setAttempt(value => value + 1) }, setBinding }
}

function FailureText({ t, error }: { t: Translate; error: SkillFailure }) {
  return <div className={css.detailFailure} role="alert">
    <p>{t(FAILURE_COPY[error.kind])}</p>
    <ErrorDetails t={t} error={error} />
  </div>
}
function WorkspaceNotice({ t, workspace }: { t: Translate; workspace: WorkspaceView }) {
  if (!workspace.canRead) return <p className={css.workspaceNotice}>{t('skillWorkspaceRequired')}</p>
  return <>
    {workspace.writeError !== undefined && <div className={css.workspaceNotice}><FailureText t={t} error={workspace.writeError} /></div>}
    {workspace.status === 'loading' && workspace.pending === undefined && <p className={css.workspaceNotice} role="status">{t('skillWorkspaceLoading')}</p>}
    {workspace.error !== undefined && <div className={css.workspaceNotice}>
      <FailureText t={t} error={workspace.error} />
      <Button variant="outline" size="sm" onClick={workspace.retry}>{t('retry')}</Button>
    </div>}
  </>
}
function WorkspaceSkills({ t, workspace, readSkill, onOpen }: {
  t: Translate; workspace: WorkspaceView; readSkill: ReadSkill; onOpen: (id: SkillId) => void
}) {
  const bindings = workspace.snapshot?.bindings
  if (!workspace.canRead) return null
  if (bindings === undefined) return workspace.status === 'loading' ? <ListSkeleton label={t('skillLoading')} /> : null
  if (bindings.length === 0) return workspace.status === 'ready' ? <EmptySkills t={t} workspace /> : null
  return <>
    <ul className={css.list}>
      {bindings.map(binding => <WorkspaceSkillRow key={binding.id} t={t} binding={binding} workspace={workspace} readSkill={readSkill} onOpen={onOpen} />)}
    </ul>
    <footer className={css.pager}><span>{t('total', { count: bindings.length })}</span></footer>
  </>
}
function WorkspaceSkillRow({ t, binding, workspace, readSkill, onOpen }: {
  t: Translate; binding: WorkspaceSkillBindingView; workspace: WorkspaceView; readSkill: ReadSkill; onOpen: (id: SkillId) => void
}) {
  const [result, setResult] = useState<SkillDetailResult>()
  const [attempt, setAttempt] = useState(0)
  useEffect(() => {
    const controller = new AbortController()
    setResult(undefined)
    readSkill({ id: binding.id }, controller.signal).then(value => {
      if (!controller.signal.aborted) setResult(value)
    }).catch(() => {
      if (!controller.signal.aborted) setResult({ ok: false, error: { kind: 'unavailable' } })
    })
    return () => { controller.abort() }
  }, [binding.id, readSkill, attempt])
  return <SkillRow t={t} id={binding.id} skill={result?.ok ? result.skill : undefined} workspace={workspace}
    downloadCount={result?.ok ? result.skill.metaInfo?.downloadCount ?? null : undefined}
    detailError={result !== undefined && !result.ok ? result.error : undefined}
    onRetry={() => { setAttempt(value => value + 1) }} onOpen={onOpen} />
}
function MarketplaceSkillRow({ t, skill, workspace, readSkill, onOpen }: {
  t: Translate; skill: SkillSummary; workspace: WorkspaceView; readSkill: ReadSkill; onOpen: (id: SkillId) => void
}) {
  const [result, setResult] = useState<SkillDetailResult>()
  const [attempt, setAttempt] = useState(0)
  useEffect(() => {
    if (skill.source !== 'official') return
    const controller = new AbortController()
    setResult(undefined)
    readSkill({ id: skill.id }, controller.signal).then(value => {
      if (!controller.signal.aborted) setResult(value)
    }).catch(() => {
      if (!controller.signal.aborted) setResult({ ok: false, error: { kind: 'unavailable' } })
    })
    return () => { controller.abort() }
  }, [skill.id, skill.source, readSkill, attempt])
  // The list owns installation eligibility; details fill missing display metadata.
  return <SkillRow t={t} id={skill.id} skill={skill} workspace={workspace}
    detailAuthor={result?.ok ? result.skill.metaInfo?.author : undefined}
    downloadCount={result?.ok ? result.skill.metaInfo?.downloadCount ?? null : undefined}
    downloadError={result !== undefined && !result.ok}
    onRetry={() => { setAttempt(value => value + 1) }} onOpen={onOpen} />
}
function SkillPage({ t, page, searching, onPage, workspace, readSkill, onOpen }: {
  t: Translate; page: Extract<SkillListResult, { ok: true }>; searching: boolean
  onPage: (page: number) => void; workspace: WorkspaceView; readSkill: ReadSkill; onOpen: (id: SkillId) => void
}) {
  if (page.items.length === 0) return <EmptySkills t={t} searching={searching} />
  const pages = Math.max(1, Math.ceil(page.total / page.pageSize))
  return <>
    <ul className={css.list}>
      {page.items.map(skill => <MarketplaceSkillRow key={skill.id} t={t} skill={skill} workspace={workspace} readSkill={readSkill} onOpen={onOpen} />)}
    </ul>
    <footer className={css.pager}>
      <span>{t('total', { count: page.total })}</span>
      {pages > 1 && <div className={css.pagerControls}>
        <Button variant="outline" size="sm" disabled={page.pageNo <= 1} onClick={() => { onPage(page.pageNo - 1) }}>{t('previousPage')}</Button>
        <span>{t('pageStatus', { page: page.pageNo, pages })}</span>
        <Button variant="outline" size="sm" disabled={page.pageNo >= pages} onClick={() => { onPage(page.pageNo + 1) }}>{t('nextPage')}</Button>
      </div>}
    </footer>
  </>
}
function EmptySkills({ t, searching = false, workspace = false }: { t: Translate; searching?: boolean; workspace?: boolean }) {
  return <div className={css.empty}>
    <IconSkillOutlineRegular size={32} />
    <h2>{t(workspace ? 'skillWorkspaceEmpty' : searching ? 'skillNoResultTitle' : 'skillEmptyTitle')}</h2>
    {!workspace && <p>{t(searching ? 'noResultDescription' : 'skillEmptyDescription')}</p>}
  </div>
}
function SkillRow({ t, id, skill, workspace, detailError, detailAuthor, downloadCount, downloadError = false, onRetry, onOpen }: {
  t: Translate; id: SkillId; skill: SkillSummary | undefined; workspace: WorkspaceView
  detailError?: SkillFailure | undefined; detailAuthor?: string | null | undefined
  downloadCount?: number | null | undefined; downloadError?: boolean
  onRetry?: () => void; onOpen: (id: SkillId) => void
}) {
  const title = skill?.displayName || id
  const binding = workspace.snapshot?.bindings.find(value => value.id === id)
  const author = skill?.metaInfo?.author || detailAuthor
  const formattedCount = downloadCount === undefined || downloadCount === null ? t('statUnavailable') : downloadCount.toLocaleString(t('numberLocale'))
  return <li className={`${css.row} ${css.serverCard} ${css.skillCard}`} data-skill-id={id}>
    <div className={css.cardHeader}>
      <span className={css.rowIcon} aria-hidden="true"><IconSkillOutlineRegular size={26} /></span>
      <div className={`${css.rowMain} ${css.skillCardMain}`}>
        <div className={css.titleRow}>
          <button type="button" className={`${css.rowTitle} ${css.cardOpen}`} data-skill-open={id}
            onClick={() => { onOpen(id) }}>{title}</button>
          {skill?.status === 'checking' && <Tag tone="quiet">{t('skillChecking')}</Tag>}
          {skill?.status === 'rejected' && <Tag tone="danger">{t('skillRejected')}</Tag>}
        </div>
        <span className={css.rowMeta}>{title !== id ? id : undefined}</span>
      </div>
    </div>
    <p className={`${css.rowDescription} ${css.skillCardDescription}`}>{skill?.displayDescription}</p>
    {skill === undefined && detailError === undefined && <span role="status" aria-label={t('skillLoading')} className={css.skeletonText}>
      <span aria-hidden="true" className={`${css.skeletonBar} ${css.skeletonDescription} ${css.skeletonFill}`} />
    </span>}
    {author && <div className={css.skillCardAuthor}>
      <span className={css.rowMeta}>{t('skillAuthor', { author })}</span>
    </div>}
    {(skill?.classification || skill?.source === 'official') && <div className={css.skillCardMetadata}>
      {skill?.classification && <div className={css.skillCardCategory}>
        <Tag tone="quiet">{skill.classification}</Tag>
      </div>}
      {skill?.source === 'official' && <div className={css.skillDownloads}>
        {downloadError ? <>
          <span role="alert" className={css.rowMeta}>{t('skillDownloadsFailed')}</span>
          <Button variant="outline" size="sm" onClick={onRetry}>{t('retry')}</Button>
        </> : <span className={css.metric} aria-label={t(downloadCount === undefined ? 'skillDownloadsLoading' : 'skillDownloads', { count: formattedCount })}
          role={downloadCount === undefined ? 'status' : undefined}>
          <span className={css.metricIcon} aria-hidden="true"><IconDownloadOutlineRegular size={14} /></span>
          {downloadCount === undefined ? <span aria-hidden="true" className={`${css.skeletonBar} ${css.skillCountSkeleton} ${css.skeletonFill}`} />
            : <span className={css.metricValue}>{formattedCount}</span>}
        </span>}
      </div>}
    </div>}
    {detailError !== undefined && <div className={css.detailFailure}>
      <p>{t('skillDetailFailed')}</p>
      <FailureText t={t} error={detailError} />
      <Button variant="outline" size="sm" onClick={onRetry}>{t('retry')}</Button>
    </div>}
    {(skill?.status === 'active' || binding !== undefined) && <div className={css.bindingFooter}>
      <div className={css.bindingLabel}>
        <span>{t('addToWorkspace')}</span>
        {(binding !== undefined || workspace.pending?.id === id) && <div className={css.skillBindingStatus}>
          {binding !== undefined && <span>{t('skillInstalledVersion', { version: binding.version })}</span>}
          {workspace.pending?.id === id
            ? <span role="status">{t(workspace.pending.enabled ? 'skillInstalling' : 'skillRemoving')}</span>
            : binding !== undefined && <span>{t(INSTALL_COPY[binding.state])}</span>}
        </div>}
      </div>
      <Switch label={`${t('addToWorkspace')} · ${title}`} checked={binding !== undefined}
        disabled={!workspace.canRead || workspace.status !== 'ready' || workspace.pending !== undefined}
        onChange={enabled => { void workspace.setBinding(id, enabled) }} />
    </div>}
  </li>
}
function ListSkeleton({ label }: { label: string }) {
  return <div role="status" aria-label={label} className={css.list}>
    {SKELETON_IDS.map(id => <div key={id} className={css.row} aria-hidden="true">
      <span className={`${css.rowIcon} ${css.skeletonIcon} ${css.skeletonFill}`} />
      <div className={css.rowMain}>
        <span className={css.skeletonText}><span className={`${css.skeletonBar} ${css.skeletonTitle} ${css.skeletonFill}`} /></span>
        <span className={css.skeletonText}><span className={`${css.skeletonBar} ${css.skeletonDescription} ${css.skeletonFill}`} /></span>
      </div>
    </div>)}
  </div>
}
