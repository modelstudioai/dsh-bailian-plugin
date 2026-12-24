import { useEffect, useId, useState } from 'react'
import { Button, Modal } from '@deepseek-ai/dsh-client-ui-primitives'
import { workspaceDisplayTitle } from '@deepseek-ai/dsh-api-workspace-controller/default-workspace'
import type { ConnectionHandle } from '@deepseek-ai/dsh-client-connection/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { CollaborationView } from '../local-collaboration.ts'

export function LocalCollaborationControl({ sessionId, workspaceId, rpc, enabled, available, running, refresh }: {
  sessionId: SessionId; workspaceId: string; rpc: ConnectionHandle['rpc']; enabled: boolean; available: boolean; running: boolean; refresh(): void
}) {
  const [open, setOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [task, setTask] = useState<CollaborationView | null>(null)
  useEffect(() => {
    if (!enabled || (!open && !running)) return
    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout> | undefined
    async function load() {
      try {
        const result = await rpc.call('/api', 'bailianAgentStudioCatalog/getCollaboration', { args: { sessionId } }, controller.signal)
        if (result.ok && !controller.signal.aborted) setTask(result.value as CollaborationView | null)
      } finally {
        if (!controller.signal.aborted) timer = setTimeout(() => { void load().catch(() => {}) }, 800)
      }
    }
    void load().catch(() => {})
    return () => { controller.abort(); clearTimeout(timer) }
  }, [enabled, open, running, rpc, sessionId])

  const current = enabled && (open || running) ? task : null
  async function configure() {
    setBusy(true)
    setError('')
    try {
      const reply = await rpc.call('/api', 'bailianAgentStudioCatalog/configureCollaboration', { args: { sessionId, workspaceId, enabled: !enabled } })
      if (!reply.ok) throw new Error()
      refresh()
      setOpen(false)
    } catch { setError('无法更新本地协作设置，请在当前轮结束后重试。') }
    finally { setBusy(false) }
  }

  return <>
    <Button size="sm" variant="outline" onClick={() => { setOpen(true); setError('') }}>
      本地协作{current && <span className="bailian-collaboration-indicator" aria-label="有协作任务" />}
    </Button>
    {open && <Modal open className="bailian-insights-modal" title="本地协作" closeLabel="关闭" onClose={() => setOpen(false)}
      footer={!current && <Button size="sm" variant={enabled ? 'outline' : 'primary'} disabled={busy || running || (!available && !enabled)}
        onClick={() => void configure()}>{enabled ? '关闭本对话协作' : '开启本对话协作'}</Button>}>
      {current ? <CollaborationTask key={current.id} task={current} rpc={rpc} sessionId={sessionId} close={() => setOpen(false)} />
        : <div className="bailian-insights">
          <p>{available ? enabled ? '可请云端 Agent 把文本任务交给本地 DSH Agent。' : '开启后，可以在这段对话里请云端 Agent 发起本地协作。'
            : '请先选择默认助手或自定义 Agent。'}</p>
          <p>本地 Agent 使用 DSH 默认模型。任务执行及结果回传均需要你确认。</p>
          {error && <p role="alert">{error}</p>}
        </div>}
    </Modal>}
  </>
}

function CollaborationTask({ task, rpc, sessionId, close }: {
  task: CollaborationView; rpc: ConnectionHandle['rpc']; sessionId: SessionId; close(): void
}) {
  const [workspaceId, setWorkspaceId] = useState('')
  const [context, setContext] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const workspaceField = useId()
  const contextField = useId()
  async function decide(action: 'run' | 'decline' | 'share') {
    setBusy(true)
    setError('')
    try {
      const result = await rpc.call('/api', 'bailianAgentStudioCatalog/decideCollaboration', { args: {
        sessionId, requestId: task.id, action, workspaceId, context: action === 'run' ? context : '',
      } })
      if (!result.ok) throw new Error()
      if (action !== 'run') close()
    } catch { setError('无法处理该请求，请检查 DSH 默认模型或重新打开协作面板。') }
    finally { setBusy(false) }
  }

  return <div className="bailian-insights bailian-collaboration-task">
    <h3>云端 Agent 请求</h3>
    <p className="bailian-collaboration-text">{task.task}</p>
    {task.state === 'pending' && <>
      <div className="bailian-collaboration-field"><label htmlFor={workspaceField}>本地工作区</label>
        <select id={workspaceField} value={workspaceId} onChange={event => setWorkspaceId(event.target.value)}>
          <option value="">请选择</option>
          {task.workspaces.map(workspace => <option key={workspace.id} value={workspace.id}>{workspaceDisplayTitle(workspace.title, '默认工作区')}</option>)}
        </select>
      </div>
      <div className="bailian-collaboration-field"><label htmlFor={contextField}>补充给本地 Agent 的材料（可选）</label>
        <textarea id={contextField} value={context} rows={4} maxLength={20000} onChange={event => setContext(event.target.value)} />
      </div>
    </>}
    {task.state === 'running' && <p role="status">本地 DSH Agent 正在处理…</p>}
    {task.state === 'review' && <><h3>审阅返回内容</h3><p className="bailian-collaboration-text">{task.result}</p></>}
    {(error || task.error) && <p role="alert">{error || task.error}</p>}
    {task.state !== 'running' && <div className="bailian-collaboration-actions">
      <Button size="sm" variant="outline" disabled={busy} onClick={() => void decide('decline')}>拒绝</Button>
      {task.state === 'pending' ? <Button size="sm" variant="primary" disabled={busy || !workspaceId} onClick={() => void decide('run')}>批准并运行</Button>
        : <Button size="sm" variant="primary" disabled={busy} onClick={() => void decide('share')}>发送结果给云端</Button>}
    </div>}
  </div>
}
