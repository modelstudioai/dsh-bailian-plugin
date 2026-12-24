/** Version-scoped Skill previews and ZIP downloads without workspace installation. */
import { useEffect, useMemo, useState } from 'react'
import {
  Button, IconChevronLeftOutlineRegular, IconDownloadOutlineRegular, IconLoadingOutlineRegular, MarkdownText, SegmentedControl,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import type {
  SkillDetailResult, SkillFailure, SkillFileContentResult, SkillFileNode, SkillFileTreeResult,
  SkillId, SkillVersionsResult,
} from '../skill-types.ts'
import type { DownloadSkillPackage, ListSkillVersions, ReadSkill, ReadSkillFileContent, ReadSkillFileTree } from './skill-api.ts'
import type { McpDirectoryKey } from './locales.ts'
import css from './McpDirectoryPage.module.css'
import { ErrorDetails } from './ErrorDetails.tsx'

type Translate = PropsLocale<'mcpDirectory'>['t']
type DetailSkill = Extract<SkillDetailResult, { ok: true }>['skill']
type PreviewApi = { listSkillVersions: ListSkillVersions; readSkillFileTree: ReadSkillFileTree; readSkillFileContent: ReadSkillFileContent; downloadSkillPackage: DownloadSkillPackage }
type DetailProps = PreviewApi & { t: Translate; id: SkillId; readSkill: ReadSkill; onBack: () => void }

/** @param props - read-only callbacks and identity, remounted on account changes. @returns cancellable Skill metadata and version-scoped previews. */
export function SkillDetailPage({ t, id, readSkill, onBack, ...api }: DetailProps) {
  const [result, setResult] = useState<SkillDetailResult>()
  const [attempt, setAttempt] = useState(0)
  useEffect(() => {
    const controller = new AbortController()
    setResult(undefined)
    readSkill({ id }, controller.signal).then(value => {
      if (!controller.signal.aborted) setResult(value)
    }).catch(() => {
      if (!controller.signal.aborted) setResult({ ok: false, error: { kind: 'unavailable' } })
    })
    return () => { controller.abort() }
  }, [id, readSkill, attempt])
  return <section className={css.page} aria-labelledby="skill-detail-title" data-skill-detail={id}
    onKeyDown={event => { if (event.key === 'Escape') { event.stopPropagation(); onBack() } }}>
    <div className={css.content}>
      <header className={`${css.heading} ${css.detailHeader}`}>
        <Button variant="ghost" size="sm" autoFocus className={css.back}
          icon={<IconChevronLeftOutlineRegular size={16} />} onClick={onBack}>{t('skillDetailBack')}</Button>
        {result?.ok !== true && <h1 id="skill-detail-title">{id}</h1>}
      </header>
      {result === undefined && <Loading t={t} />}
      {result !== undefined && !result.ok && <PreviewFailure t={t} error={result.error} onRetry={() => { setAttempt(value => value + 1) }} />}
      {result?.ok === true && <DetailContent key={result.skill.id} t={t} skill={result.skill} {...api} />}
    </div>
  </section>
}

function DetailContent({ t, skill, ...api }: PreviewApi & { t: Translate; skill: DetailSkill }) {
  const [version, setVersion] = useState(skill.latestVersion)
  const [tab, setTab] = useState<'overview' | 'files'>('overview')
  const [pageNo, setPageNo] = useState(1)
  const [attempt, setAttempt] = useState(0)
  const [result, setResult] = useState<SkillVersionsResult>()
  useEffect(() => {
    const controller = new AbortController()
    setResult(undefined)
    api.listSkillVersions({ id: skill.id, pageNo, pageSize: 100 }, controller.signal).then(value => {
      if (!controller.signal.aborted) setResult(value)
    }).catch(() => {
      if (!controller.signal.aborted) setResult({ ok: false, error: { kind: 'unavailable' } })
    })
    return () => { controller.abort() }
  }, [skill.id, api.listSkillVersions, pageNo, attempt])
  const choices = result?.ok === true ? result.items.map(item => item.version) : []
  if (!choices.includes(version)) choices.unshift(version)
  const pages = result?.ok === true ? Math.max(1, Math.ceil(result.total / result.pageSize)) : 1
  return <>
    <div className={css.detailTitleRow}>
      <h1 id="skill-detail-title">{skill.displayName}</h1>
      <select className={css.skillVersion} aria-label={t('skillVersionLabel')} value={version}
        onChange={event => { setVersion(event.target.value) }}>
        {choices.map(value => <option key={value} value={value}>{t('skillVersionOption', { version: value })}</option>)}
      </select>
    </div>
    <p className={css.detailDescription}>{skill.displayDescription}</p>
    {result === undefined && <p role="status" className={css.workspaceNotice}>{t('skillVersionsLoading')}</p>}
    {result !== undefined && !result.ok && <PreviewFailure t={t} error={result.error} onRetry={() => { setAttempt(value => value + 1) }} />}
    {result?.ok === true && result.items.length === 0 && <p className={css.workspaceNotice}>{t('skillVersionsEmpty')}</p>}
    {pages > 1 && <div className={css.pager} aria-label={t('skillVersionLabel')}>
      <Button variant="outline" size="sm" disabled={pageNo <= 1} onClick={() => { setPageNo(value => value - 1) }}>{t('previousPage')}</Button>
      <span>{t('pageStatus', { page: pageNo, pages })}</span>
      <Button variant="outline" size="sm" disabled={pageNo >= pages} onClick={() => { setPageNo(value => value + 1) }}>{t('nextPage')}</Button>
    </div>}
    <VersionPreview key={version} t={t} skill={skill} version={version} tab={tab} setTab={setTab} {...api} />
  </>
}

function VersionPreview({ t, skill, version, tab, setTab, readSkillFileTree, readSkillFileContent, downloadSkillPackage }: PreviewApi & {
  t: Translate; skill: DetailSkill; version: string; tab: 'overview' | 'files'; setTab: (tab: 'overview' | 'files') => void
}) {
  const [tree, setTree] = useState<SkillFileTreeResult>()
  const [attempt, setAttempt] = useState(0)
  const [selectedPath, setSelectedPath] = useState<string>()
  useEffect(() => {
    const controller = new AbortController()
    setTree(undefined)
    readSkillFileTree({ id: skill.id, version }, controller.signal).then(value => {
      if (!controller.signal.aborted) setTree(value)
    }).catch(() => {
      if (!controller.signal.aborted) setTree({ ok: false, error: { kind: 'unavailable' } })
    })
    return () => { controller.abort() }
  }, [skill.id, version, readSkillFileTree, attempt])
  const files = tree?.ok === true ? tree.files : []
  const overview = files.find(node => node.type === 'file' && node.name === 'SKILL.md')
  const selected = selectedPath !== undefined && hasFile(files, selectedPath) ? selectedPath : overview?.path
  const path = tab === 'overview' ? overview?.path : selected
  const source = skill.metaInfo?.source?.trim()
  const author = skill.metaInfo?.author?.trim() || t('skillUnknownAuthor')
  return <>
    <SegmentedControl id="skill-detail-tabs" className={css.detailTabs} value={tab} label={t('skillDetailTabs')}
      options={[{ value: 'overview', label: t('tabOverview') }, { value: 'files', label: t('skillFilesTab') }]} onChange={setTab} />
    <div id={`skill-detail-tabs-${tab}-panel`} role="tabpanel" aria-labelledby={`skill-detail-tabs-${tab}`} className={css.detailPanel}>
      <div className={tab === 'overview' ? css.skillOverviewLayout : css.skillFilesLayout}>
        {tab === 'files' && <nav className={css.skillFileTree} aria-label={t('skillFilesTab')}>
          {tree === undefined && <Loading t={t} />}
          {tree !== undefined && !tree.ok && <PreviewFailure t={t} error={tree.error} onRetry={() => { setAttempt(value => value + 1) }} />}
          {tree?.ok === true && files.length === 0 && <p>{t('skillFilesEmpty')}</p>}
          {tree?.ok === true && <FileTree nodes={files} selected={selected} onSelect={setSelectedPath} />}
        </nav>}
        <div className={css.skillPreview}>
          {tab === 'overview' && tree === undefined && <Loading t={t} />}
          {tab === 'overview' && tree !== undefined && !tree.ok && <PreviewFailure t={t} error={tree.error} onRetry={() => { setAttempt(value => value + 1) }} />}
          {tree?.ok === true && path === undefined && <p className={css.toolsEmpty}>{t(tab === 'overview' ? 'skillOverviewMissing' : 'skillSelectFile')}</p>}
          {tree?.ok === true && path !== undefined && <FilePreview key={`${tab}:${path}`} t={t} id={skill.id} version={version}
            path={path} markdown={tab === 'overview'} readSkillFileContent={readSkillFileContent} />}
        </div>
        {tab === 'overview' && <aside className={css.skillSidebar} aria-label={t('skillBasicInfo')}>
          <section className={css.skillFacts}>
            <h2>{t('skillBasicInfo')}</h2>
            <dl>
              <div><dt>{t('skillIdLabel')}</dt><dd>{skill.id}</dd></div>
              {skill.source === 'official' && <div><dt>{t('skillSourceLabel')}</dt><dd className={css.skillSource}>
                {source && <span className={css.skillSourcePlatform}>{source}</span>}
                <span>{t('skillSourceAuthor', { author })}</span>
                {t('skillSourceProvided') && <span className={css.skillSourceCaption}>{t('skillSourceProvided')}</span>}
              </dd></div>}
              {skill.source === 'official' && skill.licence?.trim() && <div><dt>{t('skillLicenceLabel')}</dt><dd>{skill.licence.trim()}</dd></div>}
              <div><dt>{t('skillUpdatedLabel')}</dt><dd><time dateTime={skill.updatedAt}>{skill.updatedAt.slice(0, 10)}</time></dd></div>
            </dl>
          </section>
          <PackageDownload t={t} id={skill.id} version={version} downloadSkillPackage={downloadSkillPackage} />
        </aside>}
      </div>
    </div>
  </>
}

function PackageDownload({ t, id, version, downloadSkillPackage }: {
  t: Translate; id: SkillId; version: string; downloadSkillPackage: DownloadSkillPackage
}) {
  const [attempt, setAttempt] = useState(0)
  const [state, setState] = useState<'idle' | 'pending' | 'started' | SkillFailure>('idle')
  useEffect(() => {
    if (attempt === 0) return
    const controller = new AbortController()
    let address: string | undefined
    let revokeTimer: ReturnType<typeof setTimeout> | undefined
    downloadSkillPackage({ id, version }, controller.signal).then(result => {
      if (controller.signal.aborted) return
      if (!result.ok) { setState(result.error); return }
      const bytes = Uint8Array.from(atob(result.base64), character => character.charCodeAt(0))
      address = URL.createObjectURL(new Blob([bytes], { type: 'application/zip' }))
      const link = document.createElement('a')
      link.href = address
      link.download = `${id}-${version}.zip`
      document.body.append(link)
      try { link.click() } finally { link.remove() }
      // Keep the object URL alive until the browser consumes the download click.
      revokeTimer = setTimeout(() => {
        if (address !== undefined) URL.revokeObjectURL(address)
        address = undefined
      }, 1000)
      setState('started')
    }).catch(() => {
      if (address !== undefined) URL.revokeObjectURL(address)
      address = undefined
      if (!controller.signal.aborted) setState({ kind: 'unavailable' })
    })
    return () => {
      controller.abort()
      clearTimeout(revokeTimer)
      if (address !== undefined) URL.revokeObjectURL(address)
    }
  }, [id, version, downloadSkillPackage, attempt])
  return <section className={css.skillZip} aria-label={t('skillZipTitle')}>
    <h2>{t('skillZipTitle')}</h2>
    <Button variant="outline" disabled={state === 'pending'}
      icon={state === 'pending' ? <IconLoadingOutlineRegular size={16} className={css.spinner} /> : <IconDownloadOutlineRegular size={16} />}
      onClick={() => { setState('pending'); setAttempt(value => value + 1) }}>
      {t(state === 'pending' ? 'skillZipDownloading' : 'skillZipDownload')}
    </Button>
    {typeof state === 'object' && <div className={css.skillZipNotice} role="alert">
      <p>{t('skillZipFailed')}</p>
      <ErrorDetails t={t} error={state} />
    </div>}
    {state === 'started' && <p className={css.skillZipNotice} role="status">{t('skillZipStarted')}</p>}
  </section>
}

function hasFile(nodes: SkillFileNode[], path: string): boolean {
  return nodes.some(node => node.type === 'file' ? node.path === path : hasFile(node.children, path))
}

function FileTree({ nodes, selected, onSelect }: { nodes: SkillFileNode[]; selected: string | undefined; onSelect: (path: string) => void }) {
  return <ul className={css.skillFileList}>{nodes.map(node => <li key={node.path}>
    {node.type === 'dir' ? <details open><summary>{node.name}</summary>
      <FileTree nodes={node.children} selected={selected} onSelect={onSelect} />
    </details> : <button type="button" className={css.skillFileButton} aria-current={selected === node.path ? 'true' : undefined}
      onClick={() => { onSelect(node.path) }}>{node.name}</button>}
  </li>)}</ul>
}

function FilePreview({ t, id, version, path, markdown, readSkillFileContent }: {
  t: Translate; id: SkillId; version: string; path: string; markdown: boolean; readSkillFileContent: ReadSkillFileContent
}) {
  const [result, setResult] = useState<SkillFileContentResult>()
  const [attempt, setAttempt] = useState(0)
  useEffect(() => {
    const controller = new AbortController()
    setResult(undefined)
    readSkillFileContent({ id, version, path }, controller.signal).then(value => {
      if (!controller.signal.aborted) setResult(value)
    }).catch(() => {
      if (!controller.signal.aborted) setResult({ ok: false, error: { kind: 'unavailable' } })
    })
    return () => { controller.abort() }
  }, [id, version, path, readSkillFileContent, attempt])
  const labels = useMemo(() => ({ code: { copyLabel: t('copyCode'), copiedLabel: t('codeCopied') }, footnotes: t('footnotes') }), [t])
  const file = result?.ok === true ? result.file : undefined
  const address = file?.downloadUrl == null ? null : safeAddress(file.downloadUrl)
  return <>
    {!markdown && <h2 className={css.skillFilePath}>{path}</h2>}
    {result === undefined && <Loading t={t} />}
    {result !== undefined && !result.ok && <PreviewFailure t={t} error={result.error} onRetry={() => { setAttempt(value => value + 1) }} />}
    {file !== undefined && <>
      {file.truncated && <p role="status" className={css.overviewNotice}>{t('skillFileTruncated')}</p>}
      {file.type === 'text' && (file.content === '' ? <p className={css.toolsEmpty}>{t('skillFileEmpty')}</p>
        : markdown ? <MarkdownText text={stripFrontmatter(file.content ?? '')} labels={labels} omitHtml />
        : <pre className={css.overviewJson}><code>{file.content}</code></pre>)}
      {file.type === 'image' && address !== null && <PreviewImage key={address} t={t} address={address} path={path}
        onRefresh={() => { setAttempt(value => value + 1) }} />}
      {file.type === 'binary' && <p className={css.overviewNotice}>{t('skillFileBinary')}</p>}
      {address !== null && <div className={css.skillFileActions}>
        <a className={css.billLink} href={address} target="_blank" rel="noopener noreferrer" referrerPolicy="no-referrer">{t('skillDownloadFile')}</a>
        <Button variant="ghost" size="sm" onClick={() => { setAttempt(value => value + 1) }}>{t('skillRefreshLink')}</Button>
      </div>}
    </>}
  </>
}

function PreviewImage({ t, address, path, onRefresh }: { t: Translate; address: string; path: string; onRefresh: () => void }) {
  const [failed, setFailed] = useState(false)
  return failed ? <div className={css.detailFailure} role="alert"><p>{t('skillImageFailed')}</p>
    <Button variant="outline" size="sm" onClick={onRefresh}>{t('retry')}</Button>
  </div> : <img className={css.skillPreviewImage} src={address} alt={path} loading="lazy" referrerPolicy="no-referrer"
    onError={() => { setFailed(true) }} />
}

function stripFrontmatter(text: string): string {
  return text.replace(/^\uFEFF?---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/, '')
}

function safeAddress(value: string): string | null {
  const url = URL.parse(value)
  return url !== null && (url.protocol === 'http:' || url.protocol === 'https:') && url.username === '' && url.password === '' ? value : null
}

function Loading({ t }: { t: Translate }) {
  return <div className={css.empty} role="status" aria-label={t('skillPreviewLoading')}>
    <IconLoadingOutlineRegular size={24} className={css.spinner} />
  </div>
}

function PreviewFailure({ t, error, onRetry }: { t: Translate; error: SkillFailure; onRetry: () => void }) {
  const copy: Partial<Record<SkillFailure['kind'], McpDirectoryKey>> = {
    unconfigured: 'errorUnconfigured', denied: 'skillErrorDenied', rejected: 'skillErrorRejected',
    unavailable: 'skillErrorUnavailable', timeout: 'skillErrorTimeout', 'invalid-response': 'skillErrorInvalid',
  }
  return <div className={css.detailFailure} role="alert">
    <p>{t(copy[error.kind] ?? 'skillErrorUnavailable')}</p>
    <ErrorDetails t={t} error={error} />
    <Button variant="outline" size="sm" onClick={onRetry}>{t('retry')}</Button>
  </div>
}
