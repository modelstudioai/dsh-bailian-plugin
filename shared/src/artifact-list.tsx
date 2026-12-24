import { useEffect, useId, useRef, useState } from 'react'
import { Button } from '@deepseek-ai/dsh-client-ui-primitives'
import { createArtifactDownloader } from './artifact-download.ts'
import './artifact-list.css'

type Result<T> = { ok: true; value: T } | { ok: false }
export type ArtifactCatalog<Id extends string = string> = { files: { id: Id; filename: string; size_bytes: number }[]; maxBytes: number }
export type ArtifactLabel = 'artifacts' | 'artifactsFailed' | 'refresh' | 'artifactDownloadFailed' | 'loading' | 'artifactTooLarge'
  | 'artifactDownloading' | 'artifactDownload' | 'noArtifacts'
export interface ArtifactActions<Session extends string, Id extends string> {
  artifacts(token: string, sessionId: Session, signal: AbortSignal): Promise<Result<ArtifactCatalog<Id>>>
  downloadArtifact(token: string, sessionId: Session, id: Id, signal: AbortSignal): Promise<Result<{ base64: string; filename: string }>>
}

/** List and download the published artifacts of the selected cloud session. */
export function ArtifactList<Session extends string, Id extends string>({ token, sessionId, pollIntervalMs, actions, t }: {
  token: string; sessionId: Session; pollIntervalMs: number; actions: ArtifactActions<Session, Id>
  t(key: ArtifactLabel, values?: { size: number }): string
}) {
  const heading = useId()
  const [catalog, setCatalog] = useState<ArtifactCatalog<Id>>()
  const [listFailed, setListFailed] = useState(false)
  const [attempt, setAttempt] = useState(0)
  const [busy, setBusy] = useState<Id | null>(null)
  const [downloadFailed, setDownloadFailed] = useState(false)
  const lifetime = useRef<AbortController | null>(null)
  const [downloader] = useState(createArtifactDownloader)

  useEffect(() => {
    const controller = new AbortController()
    lifetime.current = controller
    return () => { controller.abort(); lifetime.current = null; downloader.dispose() }
  }, [downloader])

  useEffect(() => {
    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout> | undefined
    const refresh = async () => {
      const result = await actions.artifacts(token, sessionId, controller.signal)
      if (controller.signal.aborted) return
      if (result.ok) setCatalog(result.value)
      setListFailed(!result.ok)
      timer = setTimeout(() => { void refresh() }, pollIntervalMs)
    }
    void refresh()
    return () => { controller.abort(); clearTimeout(timer) }
  }, [actions, attempt, pollIntervalMs, sessionId, token])

  const download = async (id: Id) => {
    const signal = lifetime.current?.signal
    if (!signal || busy) return
    setBusy(id)
    setDownloadFailed(false)
    try {
      const result = await actions.downloadArtifact(token, sessionId, id, signal)
      if (signal.aborted) return
      if (result.ok) downloader.save(result.value.base64, result.value.filename)
      else setDownloadFailed(true)
    } catch {
      if (!signal.aborted) setDownloadFailed(true)
    } finally {
      if (!signal.aborted) setBusy(null)
    }
  }

  return <section className="bailian-run-artifact-list" aria-labelledby={heading}>
    <h3 id={heading}>{t('artifacts')}</h3>
    {listFailed && <div className="bailian-run-artifact-list-actions">
      <span role="alert">{t('artifactsFailed')}</span>
      <Button size="sm" variant="outline" onClick={() => { setListFailed(false); setAttempt(current => current + 1) }}>{t('refresh')}</Button>
    </div>}
    {downloadFailed && <p role="alert">{t('artifactDownloadFailed')}</p>}
    {!catalog && !listFailed && <p role="status">{t('loading')}</p>}
    {catalog && (catalog.files.length ? <ul>{catalog.files.map(file => <li key={file.id}>
      <span>{file.filename}</span>
      {file.size_bytes > catalog.maxBytes
        ? <small>{t('artifactTooLarge', { size: catalog.maxBytes / (1024 * 1024) })}</small>
        : <Button size="sm" variant="outline" disabled={!!busy} onClick={() => { void download(file.id) }}>{t(busy === file.id ? 'artifactDownloading' : 'artifactDownload')}</Button>}
    </li>)}</ul> : !listFailed && <p>{t('noArtifacts')}</p>)}
  </section>
}
