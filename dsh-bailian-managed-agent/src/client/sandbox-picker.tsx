import { useEffect, useId, useRef, useState } from 'react'
import { Button, IconChevronDownOutlineRegular, Input, MenuSurface, SegmentedControl, Tag } from '@deepseek-ai/dsh-client-ui-primitives'
import type { SandboxPage } from '../agents-api.ts'
import type { SandboxChoice } from '../loop.ts'
import { usePickerPages } from './picker-pages.ts'

const options = [
  { value: 'none', label: '无沙箱' },
  { value: 'new', label: '新建沙箱' },
  { value: 'existing', label: '复用已有' },
] as const

export function SandboxPicker({ choice, list, save }: {
  choice: SandboxChoice
  list: (after: string, signal: AbortSignal) => Promise<SandboxPage>
  save: (choice: SandboxChoice) => Promise<void>
}) {
  const id = useId()
  const anchor = '--bailian-sandbox-' + id.replaceAll(':', '')
  const popover = useRef<HTMLDivElement>(null)
  const [open, setOpen] = useState(false)
  const [mode, setMode] = useState(choice.mode)
  const [manualId, setManualId] = useState('')
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const pages = usePickerPages(open && mode === 'existing', list)
  useEffect(() => {
    const panel = popover.current
    if (!panel) return
    const sync = () => setOpen(panel.matches(':popover-open'))
    panel.addEventListener('toggle', sync)
    return () => panel.removeEventListener('toggle', sync)
  }, [])

  async function apply(choice: SandboxChoice) {
    setSaving(true)
    setError('')
    try {
      await save(choice)
      popover.current?.hidePopover()
    } catch (error) { setError((error as Error).message) }
    finally { setSaving(false) }
  }

  const label = choice.mode === 'existing' ? choice.id || '待重新选择' : options.find(option => option.value === choice.mode)?.label
  return <div className="bailian-cloud-picker">
    <Button size="sm" variant="outline" data-bailian-sandbox-picker="" aria-haspopup="dialog" aria-expanded={open}
      aria-controls={id} popoverTarget={id} style={{ anchorName: anchor }} title={label} disabled={saving} onClick={() => {
        const panel = popover.current
        if (!panel || panel.matches(':popover-open')) return
        setMode(choice.mode)
        setManualId(choice.mode === 'existing' ? choice.id : '')
        setError('')
        pages.reset()
      }}>
      <span className="bailian-picker-category">沙箱</span><span className="bailian-picker-value">{label}</span><IconChevronDownOutlineRegular size={12} />
    </Button>
    <div ref={popover} id={id} popover="auto" role="dialog" aria-label="选择沙箱" className="bailian-sandbox-popover"
      style={{ positionAnchor: anchor }}>
      {open && <MenuSurface compact className="bailian-sandbox-surface">
        <div className="bailian-picker-heading"><strong>选择沙箱</strong><small>运行命令和存放文件的环境</small></div>
        <SegmentedControl id={id + '-sandbox-mode'} label="沙箱来源" value={mode} options={options} disabled={saving}
          onChange={next => { setMode(next); setError('') }} />
        <div role="tabpanel" id={id + '-sandbox-mode-' + mode + '-panel'} aria-labelledby={id + '-sandbox-mode-' + mode}>
          {mode === 'none' && <>
            <p>使用纯文本对话，不挂载云端沙箱。</p>
            <Button variant="primary" size="sm" disabled={saving} onClick={() => void apply({ mode: 'none' })}>使用无沙箱</Button>
          </>}
          {mode === 'new' && <>
            <p>发送消息时创建新沙箱，使用设置里的新建沙箱默认配置。</p>
            <Button variant="primary" size="sm" disabled={saving} onClick={() => void apply({ mode: 'new' })}>使用新沙箱</Button>
          </>}
          {mode === 'existing' && <>
            <p>已有沙箱</p>
            <div className="bailian-sandbox-options">
              {pages.items.map(item => <Button key={item.id} className="bailian-sandbox-row" data-environment-id={item.id}
                size="sm" disabled={saving || item.status === 'pending'} title={item.id}
                onClick={() => void apply({ mode: 'existing', id: item.id })}>
                <span className="bailian-picker-value">{item.id}</span>
                <Tag tone={item.status === 'pending' ? 'neutral' : 'success'}>
                  {item.status === 'pending' ? '准备中' : item.status === 'connected' ? '已连接' : '就绪'}
                </Tag>
              </Button>)}
            </div>
            {pages.loading && <small role="status">正在加载沙箱…</small>}
            {pages.failed && <div><small role="status">未能加载沙箱列表。</small> <Button size="sm" onClick={pages.retry}>重试</Button></div>}
            {!pages.loading && !pages.failed && !pages.items.length && !pages.cursor && <small role="status">暂无可选沙箱。</small>}
            {pages.cursor && !pages.failed && <Button size="sm" disabled={pages.loading} onClick={pages.more}>加载更多</Button>}
            <details><summary>输入 Environment ID</summary>
              <form className="bailian-sandbox-manual" onSubmit={event => {
                event.preventDefault()
                if (manualId.trim()) void apply({ mode: 'existing', id: manualId.trim() })
              }}>
                <Input required aria-label="Environment ID" maxLength={256} value={manualId} disabled={saving}
                  onChange={event => setManualId(event.target.value)} />
                <Button variant="primary" size="sm" type="submit" disabled={saving || !manualId.trim()}>复用</Button>
              </form>
            </details>
          </>}
          {error && <p role="alert">{error}</p>}
        </div>
      </MenuSurface>}
    </div>
  </div>
}
