import { useEffect, useState } from 'react'
import { Button, Modal } from '@deepseek-ai/dsh-client-ui-primitives'
import type { ConnectionHandle } from '@deepseek-ai/dsh-client-connection/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { SessionUsage } from '../usage.ts'

const number = new Intl.NumberFormat('zh-CN')
const yuan = new Intl.NumberFormat('zh-CN', { style: 'currency', currency: 'CNY', maximumFractionDigits: 6 })
const date = new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })
const statuses: Record<string, string> = { completed: '已完成', failed: '失败', cancelled: '已取消', in_progress: '进行中', queued: '排队中' }
const display = (value: number | null | undefined) => value == null ? '—' : number.format(value)

export function CloudUsage({ sessionId, rpc }: { sessionId: SessionId; rpc: ConnectionHandle['rpc'] }) {
  const [open, setOpen] = useState(false)
  const [reload, setReload] = useState(0)
  const [data, setData] = useState<SessionUsage>()
  const [state, setState] = useState<'loading' | 'ready' | 'error'>('loading')
  useEffect(() => {
    if (!open) return
    const request = new AbortController()
    setState('loading')
    void (async () => {
      try {
        const reply = await rpc.call('/api', 'bailianAgentStudioCatalog/usage', { args: { sessionId } }, request.signal)
        if (!reply.ok) throw new Error()
        if (request.signal.aborted) return
        setData(reply.value as SessionUsage)
        setState('ready')
      } catch {
        if (!request.signal.aborted) setState('error')
      }
    })()
    return () => request.abort()
  }, [open, reload, rpc, sessionId])
  return <>
    <Button size="sm" variant="outline" onClick={() => setOpen(true)}>用量与成本</Button>
    {open && <Modal open className="bailian-insights-modal" title="用量与成本" closeLabel="关闭" onClose={() => setOpen(false)}
      footer={<Button size="sm" disabled={state === 'loading'} onClick={() => setReload(value => value + 1)}>刷新用量</Button>}>
      <div className="bailian-insights">
        {state === 'loading' && <p role="status">正在读取阿里云百炼用量…</p>}
        {state === 'error' && <p role="alert">用量读取失败，请刷新重试。</p>}
        {data && state === 'ready' && <>
          <div className="bailian-insights-scope"><span>当前云端会话</span>{data.model && <code>{data.model}</code>}</div>
          <dl className="bailian-insights-metrics">
            <div><dt>总 Token</dt><dd>{display(data.usage?.total)}</dd></div>
            <div><dt>输入 Token</dt><dd>{display(data.usage?.input)}</dd></div>
            <div><dt>输出 Token</dt><dd>{display(data.usage?.output)}</dd></div>
            <div><dt>模型费用估算</dt><dd>{data.estimateCny == null ? '—' : yuan.format(data.estimateCny)}</dd></div>
          </dl>
          {!data.usage && <p>阿里云百炼尚未返回本会话的汇总用量。</p>}
          {data.usage && <p>缓存命中 {display(data.usage.cached)} · 推理 Token {display(data.usage.reasoning)}</p>}
          <p>{data.estimateCny == null && data.usage && '当前单价或用量明细不足，暂无法估算。'}
            估算仅含模型 Token。实际费用以<a href="https://billing-cost.console.aliyun.com/finance/expense-report/expense-detail-by-instance"
              target="_blank" rel="noreferrer">阿里云账单</a>为准。</p>
          {data.turns.length > 0 && <div className="bailian-insights-table"><table>
            <caption>最近轮次</caption><thead><tr><th scope="col">完成时间</th><th scope="col">状态</th><th scope="col">输入</th>
              <th scope="col">输出</th><th scope="col">总 Token</th></tr></thead>
            <tbody>{data.turns.map(turn => <tr key={turn.id}>
              <td>{turn.completedAt !== null && turn.completedAt <= 8_640_000_000_000 ? date.format(turn.completedAt * 1000) : '—'}</td>
              <td>{statuses[turn.status] ?? '未知'}</td><td>{display(turn.usage?.input)}</td>
              <td>{display(turn.usage?.output)}</td><td>{display(turn.usage?.total)}</td>
            </tr>)}</tbody>
          </table></div>}
        </>}
      </div>
    </Modal>}
  </>
}
