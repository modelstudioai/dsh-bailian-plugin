import { useEffect, useId, useRef, useState } from 'react'
import type { CatalogKind, CatalogPage } from '../catalog.ts'
import { agentsApiModels, isAgentsApiModel } from '../agent-models.ts'

export function LoopModel({ value, onChange }: { value: string; onChange: (value: string) => void }) {
  const supported = isAgentsApiModel(value)
  const warning = useId()
  const needsModel = Boolean(value) && !supported
  return <>
    <label>模型（必填）
      <select value={supported ? value : ''} onChange={event => onChange(event.target.value)} required
        aria-describedby={needsModel ? warning : undefined}>
        <option value="">请选择模型</option>
        {agentsApiModels.map(([brand, id, vision]) => <option key={id} value={id}>
          {brand} · {id} · 推理、文本生成{vision ? '、视觉理解' : ''}
        </option>)}
      </select>
    </label>
    {needsModel && <small id={warning} role="status">原模型不受阿里云百炼 Agents API 支持，请重新选择。</small>}
  </>
}

export type ListCatalog = (kind: CatalogKind, query: string, page: number, signal: AbortSignal) => Promise<CatalogPage>

export function CatalogPicker({ kind, list, value, onChange }: {
  kind: CatalogKind; list: ListCatalog; value: string; onChange: (value: string) => void
}) {
  const [open, setOpen] = useState(false)
  const dialog = useRef<HTMLDialogElement>(null)
  const search = useRef<HTMLInputElement>(null)
  const [keywords, setKeywords] = useState('')
  const [page, setPage] = useState(1)
  const [result, setResult] = useState<CatalogPage>()
  const [failed, setFailed] = useState(false)
  const [retry, setRetry] = useState(0)
  const label = kind === 'mcp' ? 'MCP 服务' : 'Skill'
  const idField = kind === 'mcp' ? 'server_label' : 'skill_id'
  let selected: Record<string, unknown>[] = []
  let invalid = false
  try {
    const parsed: unknown = value.trim() ? JSON.parse(value) : []
    if (!Array.isArray(parsed)) invalid = true
    else selected = parsed
  } catch { invalid = true }

  useEffect(() => {
    if (!open) return
    const controller = new AbortController()
    const timer = setTimeout(() => {
      void list(kind, keywords, page, controller.signal).then(items => {
        if (!controller.signal.aborted) setResult(items)
      }).catch(() => {
        if (!controller.signal.aborted) setFailed(true)
      })
    }, 250)
    return () => { clearTimeout(timer); controller.abort() }
  }, [kind, keywords, list, open, page, retry])

  function reset() {
    setResult(undefined)
    setFailed(false)
  }
  return <div className="bailian-loop-catalog">
    <div className="bailian-catalog-heading">
      <strong>{label}</strong>
      <button type="button" className="bailian-loop-button" disabled={invalid} onClick={() => {
        setKeywords(''); setPage(1); reset(); setOpen(true)
        dialog.current?.showModal()
        search.current?.focus()
      }}>＋ 选择{label}</button>
    </div>
    {invalid && <small>请先修正手动配置中的 JSON。</small>}
    {selected.length > 0 && <ul>{selected.map((row, index) => <li key={index}>
      <span>{String(row?.[idField] ?? '自定义条目')}</span>
      <button type="button" aria-label={'移除 ' + String(row?.[idField] ?? '自定义条目')}
        onClick={() => onChange(JSON.stringify(selected.filter((_, i) => i !== index), null, 2))}>×</button>
    </li>)}</ul>}
    <dialog ref={dialog} className="bailian-catalog-dialog" aria-label={'选择' + label} onClose={() => setOpen(false)}>
      <header><h2>选择{label}</h2><button className="bailian-loop-button" type="button"
        aria-label={'关闭' + label + '搜索'} onClick={() => dialog.current?.close()}>×</button></header>
      <input ref={search} aria-label={'搜索' + label} placeholder={'搜索' + label} type="search" value={keywords}
        maxLength={200} onKeyDown={event => { if (event.key === 'Enter') event.preventDefault() }} onChange={event => {
        setKeywords(event.target.value); setPage(1); reset()
      }} />
      <div className="bailian-catalog-results" aria-label={label + '搜索结果'}>
        {(!result || !result.items.length) && <p role="status">{failed ? '加载失败' : !result ? '加载中…' : '本页没有符合条件的资源'}</p>}
        {result?.items.map(item => {
          const added = selected.some(row => row?.[idField] === item.id)
          return <button type="button" key={item.id} disabled={added || invalid} className="bailian-catalog-result" onClick={() =>
            onChange(JSON.stringify([...selected, item.reference], null, 2))}>
            <span><strong>{item.name}</strong><small>{item.id}{item.detail && ' · ' + item.detail}</small></span>
            <span>{added ? '已添加' : '＋'}</span>
          </button>
        })}
      </div>
      <footer className="bailian-catalog-footer">
        <div>
          {page > 1 && <button type="button" className="bailian-loop-button" onClick={() => { setPage(page - 1); reset() }}>上一页</button>}
          {result?.more && <button type="button" className="bailian-loop-button" onClick={() => { setPage(page + 1); reset() }}>下一页</button>}
          {failed && <button type="button" className="bailian-loop-button" onClick={() => { setRetry(retry + 1); reset() }}>重试</button>}
        </div>
        <button type="button" className="bailian-loop-button primary" onClick={() => dialog.current?.close()}>完成</button>
      </footer>
    </dialog>
  </div>
}
