import { useCallback, useEffect, useRef, useState } from 'react'
import { Button, Modal } from '@deepseek-ai/dsh-client-ui-primitives'
import type { ConnectionHandle } from '@deepseek-ai/dsh-client-connection/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { createArtifactDownloader } from '../../../shared/src/artifact-download.ts'
import type { ArtifactPage, SessionArtifact } from '../agents-api.ts'

function filename(path: string) {
  return path.split('/').pop()?.replace(/[\\\x00-\x1f\x7f]/g, '_') || 'artifact'
}

export function CloudArtifacts({ sessionId, rpc }: { sessionId: SessionId; rpc: ConnectionHandle['rpc'] }) {
  const [open, setOpen] = useState(false)
  return <>
    <Button size="sm" variant="outline" onClick={() => setOpen(true)}>结果文件</Button>
    {open && <ArtifactDialog sessionId={sessionId} rpc={rpc} close={() => setOpen(false)} />}
  </>
}

function ArtifactDialog({ sessionId, rpc, close }: { sessionId: SessionId; rpc: ConnectionHandle['rpc']; close(): void }) {
  const [page, setPage] = useState<ArtifactPage & { maxBytes: number }>()
  const [busy, setBusy] = useState(true)
  const [error, setError] = useState('')
  const request = useRef<AbortController | undefined>(undefined)
  const [downloader] = useState(createArtifactDownloader)
  useEffect(() => () => downloader.dispose(), [downloader])

  const load = useCallback(async (after: string) => {
    request.current?.abort()
    const active = request.current = new AbortController()
    setBusy(true)
    setError('')
    try {
      const reply = await rpc.call('/api', 'bailianAgentStudioCatalog/artifacts', { args: { sessionId, after } }, active.signal)
      if (!reply.ok) throw new Error()
      const result = reply.value as ArtifactPage & { maxBytes: number }
      if (active.signal.aborted) return
      setPage(previous => {
        const seen = new Set<string>()
        const items = [...(after ? previous?.items ?? [] : []), ...result.items].filter(file => {
          if (seen.has(file.path)) return false
          seen.add(file.path)
          return true
        })
        return { ...result, items }
      })
    } catch {
      if (!active.signal.aborted) setError('无法读取结果文件，请检查工作空间配置后重试。')
    } finally { if (!active.signal.aborted) setBusy(false) }
  }, [rpc, sessionId])

  useEffect(() => {
    void load('')
    return () => request.current?.abort()
  }, [load])

  async function download(file: SessionArtifact) {
    const active = request.current = new AbortController()
    setBusy(true)
    setError('')
    try {
      const reply = await rpc.call('/api', 'bailianAgentStudioCatalog/downloadArtifact', {
        args: { sessionId, artifactId: file.id },
      }, active.signal)
      if (!reply.ok) throw new Error()
      if (!active.signal.aborted) downloader.save((reply.value as { base64: string }).base64, filename(file.path))
    } catch {
      if (!active.signal.aborted) setError('下载失败，请刷新结果文件后重试。')
    } finally { if (!active.signal.aborted) setBusy(false) }
  }

  return <Modal open title="结果文件" closeLabel="关闭" onClose={close}
    footer={<Button size="sm" disabled={busy} onClick={() => void load('')}>刷新</Button>}>
    {busy && <p role="status">正在读取结果文件…</p>}
    {error && <p role="alert">{error}</p>}
    {page && !page.items.length && <p>暂无已发布的文件。请让 Agent 将结果保存到 <code>/workspace/outputs</code>，本轮完成后刷新。</p>}
    {!!page?.items.length && <ul className="bailian-artifact-list">
      {page.items.map(file => <li key={file.id}>
        <span><strong>{filename(file.path)}</strong><small>{file.path}</small></span>
        {file.size_bytes > page.maxBytes ? <small>超过 {page.maxBytes / 1024 / 1024} MiB 下载限制</small>
          : <Button size="sm" variant="outline" disabled={busy} onClick={() => void download(file)}>下载</Button>}
      </li>)}
    </ul>}
    {page?.cursor && <Button size="sm" disabled={busy} onClick={() => void load(page.cursor!)}>加载更多</Button>}
  </Modal>
}
