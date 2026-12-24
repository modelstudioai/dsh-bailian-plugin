import { useEffect, useRef, useState } from 'react'
import { Button, Modal } from '@deepseek-ai/dsh-client-ui-primitives'
import type { ConnectionHandle } from '@deepseek-ai/dsh-client-connection/client'
import type { PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { maxCloudUploadBytes } from '../cloud-files.ts'

export function SandboxUpload({ sessionId, workspaceId, environmentId, unavailable, running, refresh, rpc, inputActions }: {
  sessionId: SessionId; workspaceId?: string; environmentId: string | null; unavailable?: string; running: boolean; refresh(): void
  rpc: ConnectionHandle['rpc']; inputActions: PropsRuntime<'conversation.input.left'>['inputActions']
}) {
  const [open, setOpen] = useState(false)
  const [file, setFile] = useState<File>()
  const [busy, setBusy] = useState(false)
  const [path, setPath] = useState('')
  const [error, setError] = useState('')
  const active = useRef<AbortController | undefined>(undefined)
  useEffect(() => () => active.current?.abort(), [])

  const close = () => {
    active.current?.abort()
    active.current = undefined
    setOpen(false)
    setBusy(false)
    setFile(undefined)
    setPath('')
    setError('')
    refresh()
  }

  async function upload() {
    if (!file || !workspaceId || unavailable || running || active.current) return
    if (!file.size || file.size > maxCloudUploadBytes) {
      setError('请选择不超过 4 MiB 的非空文件。')
      return
    }
    const request = active.current = new AbortController()
    setError('')
    setPath('')
    setBusy(true)
    try {
      const bytes = new Uint8Array(await file.arrayBuffer())
      request.signal.throwIfAborted()
      let binary = ''
      for (let start = 0; start < bytes.length; start += 16_384) binary += String.fromCharCode(...bytes.subarray(start, start + 16_384))
      const result = await rpc.call('/api', 'bailianAgentStudioCatalog/uploadSandboxFile', {
        args: { sessionId, workspaceId, environmentId, filename: file.name, base64: btoa(binary) },
      }, AbortSignal.any([request.signal, AbortSignal.timeout(310_000)]))
      if (!result.ok || typeof result.value !== 'string') throw new Error('上传失败')
      if (!request.signal.aborted) setPath(result.value)
    } catch {
      if (!request.signal.aborted) setError('上传失败。请检查沙箱状态或更换文件后重试。')
    } finally {
      if (!request.signal.aborted) {
        active.current = undefined
        setBusy(false)
        refresh()
      }
    }
  }

  function insertPath() {
    if (inputActions?.captureInsertion && inputActions?.insertText
      && inputActions.insertText(`\n请使用已上传到云端沙箱的文件 ${path}\n`, inputActions.captureInsertion())) close()
    else setError('请复制沙箱路径到消息中。')
  }

  return <>
    <Button size="sm" variant="outline" disabled={running} onClick={() => setOpen(true)}>上传本地文件</Button>
    {open && <Modal open title="上传本地文件" closeLabel="关闭" onClose={close} footer={path
      ? <Button size="sm" disabled={running} onClick={insertPath}>将路径加入消息</Button>
      : !unavailable && <Button size="sm" disabled={running || busy || !file} onClick={() => { void upload() }}>上传到沙箱</Button>}>
      <p>{unavailable ?? (environmentId ? '文件会写入当前对话的云端沙箱。' : '上传时会先为当前对话创建云端沙箱。')}</p>
      {!path && !unavailable && <input type="file" aria-label="选择本地文件" disabled={busy} onChange={event => {
        setFile(event.target.files?.[0])
        setError('')
      }} />}
      {busy && <p role="status">正在准备沙箱并上传文件…</p>}
      {path && <p role="status">文件已上传。沙箱路径 <code>{path}</code></p>}
      {error && <p role="alert">{error}</p>}
    </Modal>}
  </>
}
