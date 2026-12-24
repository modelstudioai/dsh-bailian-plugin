import { useEffect, useState } from 'react'
import { Button, IconGlobeOutlineRegular, Input, Tag } from '@deepseek-ai/dsh-client-ui-primitives'
import type { HostObservable, InjectFace, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import { supportsChat, type MarketQuery, type MarketResult } from '../market-types.ts'
import './market.css'

interface Face {
  hooks: {
    configured: HostObservable<boolean>
    configuration: HostObservable<{ revision: number | undefined }>
  }
  list(query: MarketQuery, signal: AbortSignal): Promise<MarketResult>
}

export function ModelStudioIcon({ size }: PropsRuntime<'sidebar.panellist'>) {
  return <IconGlobeOutlineRegular size={size} />
}

const categories = [
  ['', '全部'], ['TG', '文本生成'], ['VU', '视觉理解'], ['IG', '图像生成'],
  ['VG', '视频生成'], ['TTS', '语音合成'], ['TR', '向量化'], ['Realtime-Omni', '实时多模态'],
]

export function ModelStudioPage({ useConfigured, useConfiguration, list }: InjectFace<Face>) {
  const configured = useConfigured(value => value)
  const revision = useConfiguration(value => value.revision)
  const [search, setSearch] = useState('')
  const [query, setQuery] = useState({ search: '', capability: '', provider: '', page: 1 })
  const [refresh, setRefresh] = useState(0)
  const [view, setView] = useState<'grid' | 'list'>('grid')
  const [result, setResult] = useState<MarketResult>()

  useEffect(() => {
    if (!configured) return
    const request = new AbortController()
    setResult(undefined)
    void list({ ...query, region: 'beijing', language: 'zh-CN' }, request.signal).then(
      value => { if (!request.signal.aborted) setResult(value) },
      () => { if (!request.signal.aborted) setResult({ ok: false, code: 'unavailable' }) },
    )
    return () => request.abort()
  }, [configured, revision, query, refresh, list])

  return <main className="bailian-market">
    <header><div><h1>阿里云百炼模型广场</h1><p>浏览当前工作空间可用的模型。</p></div><Tag tone="neutral">北京</Tag></header>
    {!configured ? <section>请先在设置 → 阿里云百炼配置中填写 Workspace ID 和 API Key。</section> : <div className="bailian-square">
      <div className="bailian-catalog-toolbar">
        <form className="bailian-search" onSubmit={event => {
          event.preventDefault()
          setQuery(previous => ({ ...previous, search: search.trim(), page: 1 }))
        }}>
          <Input aria-label="搜索模型" placeholder="搜索模型" value={search} onChange={event => setSearch(event.target.value)} />
          <Button type="submit">搜索</Button>
        </form>
        <div className="bailian-view-switch">
          <Button aria-pressed={view === 'grid'} onClick={() => setView('grid')}>网格</Button>
          <Button aria-pressed={view === 'list'} onClick={() => setView('list')}>列表</Button>
        </div>
        <Button onClick={() => setRefresh(version => version + 1)}>刷新</Button>
      </div>
      <div className="bailian-catalog-layout with-filters">
        <div className="bailian-results" aria-busy={!result}>
          {!result ? <p role="status">正在加载模型目录…</p>
            : !result.ok ? <p role="alert">无法加载模型目录，请检查阿里云百炼配置后重试。</p>
              : <>
                <p className="bailian-catalog-source">共 {result.total} 个模型。支持文本对话的模型会出现在 DSH 模型选择器中。</p>
                {result.models.length === 0 && <p>没有符合条件的模型。</p>}
                <div className={`bailian-model-${view}`}>
                  {result.models.map(model => <article className="bailian-model-card" key={model.id}>
                    <div className="bailian-card-top"><span className="bailian-provider">{model.provider}</span>
                      <Tag tone="neutral">{supportsChat(model) ? '可用于对话' : '目录展示'}</Tag></div>
                    <div className="bailian-model-identity"><h3>{model.name}</h3><code>{model.id}</code></div>
                    {model.description && <p>{model.description}</p>}
                    <dl className="bailian-specs">
                      <div><dt>上下文</dt><dd>{model.contextWindow?.toLocaleString() ?? '—'}</dd></div>
                      <div><dt>最大输出</dt><dd>{model.maxOutputTokens?.toLocaleString() ?? '—'}</dd></div>
                    </dl>
                    {model.prices.length > 0 && <details className="bailian-price"><summary>价格</summary>
                      {model.prices.map((range, index) => <div key={index}><p>{range.range}</p>
                        {range.items.map((item, itemIndex) => <p key={itemIndex}>{item.name} · {item.price} / {item.unit}</p>)}
                      </div>)}
                    </details>}
                  </article>)}
                </div>
                <div className="bailian-pagination">
                  <Button disabled={query.page <= 1} onClick={() => setQuery(previous => ({ ...previous, page: previous.page - 1 }))}>上一页</Button>
                  <span>{query.page} / {Math.max(1, Math.ceil(result.total / 18))}</span>
                  <Button disabled={query.page * 18 >= result.total} onClick={() => setQuery(previous => ({ ...previous, page: previous.page + 1 }))}>下一页</Button>
                </div>
              </>}
        </div>
        <aside className="bailian-filters">
          <h3>模型类别</h3>
          <div className="bailian-category-list">{categories.map(([value, label]) =>
            <Button key={value} aria-pressed={query.capability === value}
              onClick={() => setQuery(previous => ({ ...previous, capability: value, page: 1 }))}>{label}</Button>)}
          </div>
          <label className="bailian-field">模型提供方
            <select value={query.provider} onChange={event => setQuery(previous => ({ ...previous, provider: event.target.value, page: 1 }))}>
              <option value="">全部</option>
              {['qwen', 'deepseek', 'wan', 'zhipu-ai', 'moonshot-ai', 'mini-max'].map(provider => <option key={provider}>{provider}</option>)}
            </select>
          </label>
        </aside>
      </div>
    </div>}
  </main>
}
