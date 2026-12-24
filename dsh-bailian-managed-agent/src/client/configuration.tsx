import { useMemo, useRef, useState, useSyncExternalStore } from 'react'
import type { Context } from '@deepseek-ai/cordis'
import { Button } from '@deepseek-ai/dsh-client-ui-primitives'
import type { ConnectionHandle } from '@deepseek-ai/dsh-client-connection/client'
import { isAgentsApiModel, preferredAgentsModel } from '../agent-models.ts'
import { defaultSandbox, instructionLimit, parseLoop, reasoningEfforts, reasoningSummaries, withSandbox, type CloudLoop, type CustomAgent } from '../loop.ts'
import { CatalogPicker, LoopModel, type ListCatalog } from './catalog-picker.tsx'
import type { CatalogPage } from '../catalog.ts'

export function createListCatalog(ctx: Context): ListCatalog {
  return async (kind, keywords, page, signal) => {
    const rpc = (ctx.get('connection') as ConnectionHandle).rpc
    const result = await rpc.call('/api', 'bailianAgentStudioCatalog/list', { args: { kind, keywords, page } }, signal)
    if (!result.ok) throw new Error('无法读取阿里云百炼资源列表。')
    return result.value as CatalogPage
  }
}

export function InlineAgentFields<T extends CustomAgent>({ draft, setDraft, listCatalog }: {
  draft: T; setDraft: (draft: T) => void; listCatalog: ListCatalog
}) {
  return <>
    <LoopModel value={draft.cloudModel ?? ''} onChange={cloudModel => setDraft({ ...draft, cloudModel })} />
    <label>系统指令
      <textarea rows={4} value={draft.cloudInstructions ?? ''} maxLength={instructionLimit}
        placeholder="留空使用插件默认指令"
        onChange={event => setDraft({ ...draft, cloudInstructions: event.target.value })} />
    </label>
    <CatalogPicker kind="mcp" list={listCatalog} value={draft.cloudMcp ?? ''}
      onChange={cloudMcp => setDraft({ ...draft, cloudMcp })} />
    <small>这里选择的 MCP 由云端执行。</small>
    <details><summary>Agent 高级配置</summary>
    <details><summary>手动配置 MCP</summary><label>MCP 服务（JSON 数组）
      <textarea rows={4} value={draft.cloudMcp ?? ''}
        placeholder={'[{"type":"mcp","server_label":"my-mcp","transport":{"type":"http","server_url":"https://example.com/api/v1/mcps/my-mcp/mcp"}}]'}
        onChange={event => setDraft({ ...draft, cloudMcp: event.target.value })} />
    </label></details>
    <label>Agent 扩展（JSON）
      <textarea rows={4} value={draft.cloudAgentOptions ?? ''}
        placeholder={'{"tools":[{"type":"web_search"}]}'}
        onChange={event => setDraft({ ...draft, cloudAgentOptions: event.target.value })} />
    </label>
    <small>支持 name、text、tools 和 multi_agent。MCP 会合并到 Agent 的 tools 列表。</small>
    <div className="bailian-loop-reasoning">
      <label>推理强度
        <select value={draft.cloudEffort ?? ''} onChange={event => setDraft({ ...draft, cloudEffort: event.target.value as CloudLoop['cloudEffort'] })}>
          <option value="">服务默认</option>
          {reasoningEfforts.map(value => <option key={value}>{value}</option>)}
        </select>
      </label>
      <label>推理摘要
        <select value={draft.cloudSummary ?? ''} onChange={event => setDraft({ ...draft, cloudSummary: event.target.value as CloudLoop['cloudSummary'] })}>
          <option value="">服务默认</option>
          {reasoningSummaries.map(value => <option key={value}>{value}</option>)}
        </select>
      </label>
    </div>
    </details>
  </>
}

export function CloudDefaults({ ctx }: { ctx: Context }) {
  const form = ctx.configForms.get<CloudLoop & { models?: string[] }>('bailian-managed-agent')
  const listCatalog = useMemo(() => createListCatalog(ctx), [ctx])
  const snapshot = useSyncExternalStore(form.subscribe.bind(form), form.getSnapshot.bind(form))
  const dialog = useRef<HTMLDialogElement>(null)
  const [draft, setDraft] = useState<CloudLoop>({})
  const [savedAgent, setSavedAgent] = useState(false)
  const [reuseDefault, setReuseDefault] = useState(false)
  const [error, setError] = useState('')
  const [saving, setSaving] = useState(false)
  if (snapshot.status !== 'ready') return null
  async function save() {
    const model = draft.cloudModel?.trim() ?? ''
    if (reuseDefault && !draft.cloudEnvironmentId?.trim()) {
      setError('请输入已有沙箱的 Environment ID。')
      return
    }
    if (!savedAgent && !isAgentsApiModel(model)) {
      setError('请选择阿里云百炼 Agents API 支持的模型。')
      return
    }
    if (savedAgent && !draft.cloudAgentId?.trim()) {
      setError('请输入已有 Agent ID。')
      return
    }
    const values: Omit<Required<CloudLoop>, 'sandboxRevision'> = {
      cloudModel: savedAgent ? '' : model, cloudAgentId: savedAgent ? draft.cloudAgentId!.trim() : '',
      cloudInstructions: savedAgent ? '' : draft.cloudInstructions ?? '',
      cloudEffort: savedAgent ? '' : draft.cloudEffort ?? '',
      cloudSummary: savedAgent ? '' : draft.cloudSummary ?? '',
      cloudAgentOptions: savedAgent ? '' : draft.cloudAgentOptions ?? '',
      cloudMcp: savedAgent ? '' : draft.cloudMcp ?? '',
      cloudEnvironmentType: draft.cloudEnvironmentType ?? 'none',
      cloudEnvironmentId: draft.cloudEnvironmentType === 'openai_hosted' ? draft.cloudEnvironmentId?.trim() ?? '' : '',
      cloudSkills: draft.cloudSkills ?? '',
      cloudEnvironmentOptions: draft.cloudEnvironmentOptions ?? '',
      cloudSessionOptions: draft.cloudSessionOptions ?? '',
    }
    try { parseLoop(withSandbox(values, { mode: 'new' }))
      parseLoop(withSandbox(values, defaultSandbox(values))) }
    catch (error) { setError((error as Error).message); return }
    setSaving(true)
    setError('')
    try {
      if (await form.mutate(Object.entries(values).map(([key, value]) =>
        ({ op: 'set', path: [key], value })), snapshot.revision)) dialog.current?.close()
      else setError('保存失败，请重试。')
    } catch { setError('保存失败，请重试。') }
    finally { setSaving(false) }
  }
  return <>
    <Button variant="outline" size="sm" onClick={() => {
      const config = snapshot.value
      setSavedAgent(Boolean(config?.cloudAgentId))
      setReuseDefault(defaultSandbox(config ?? {}).mode === 'existing')
      setDraft({ ...config, cloudModel: config?.cloudModel || (config?.cloudAgentId ? '' : preferredAgentsModel(config?.models)) })
      setError('')
      dialog.current?.showModal()
    }}>编辑云端对话默认值</Button>
    <dialog ref={dialog} className="bailian-loop-dialog" aria-label="云端对话默认值">
      <form onSubmit={event => { event.preventDefault(); void save() }}>
        <header className="bailian-loop-header">
          <h2>云端对话默认值</h2>
          <p>对话开始时使用这些默认值，也可以在输入框底栏为单个对话选择 Agent 或沙箱。</p>
        </header>
        <div className="bailian-loop-body">
        <fieldset disabled={!snapshot.writable || saving}>
          <legend>Agent（智能体）</legend>
          <label>Agent 来源
            <select value={savedAgent ? 'saved' : 'inline'} onChange={event => {
              const saved = event.target.value === 'saved'
              setSavedAgent(saved)
              if (!saved && !draft.cloudModel) setDraft({ ...draft, cloudModel: preferredAgentsModel(snapshot.value?.models) })
            }}>
              <option value="inline">内联配置</option><option value="saved">引用已有 Agent</option>
            </select>
          </label>
          {savedAgent ? <label>Agent ID（必填）<input required maxLength={64} value={draft.cloudAgentId ?? ''}
            onChange={event => setDraft({ ...draft, cloudAgentId: event.target.value })} /></label> : <>
          <InlineAgentFields draft={draft} setDraft={setDraft} listCatalog={listCatalog} />
          </>}
        </fieldset>
        <fieldset disabled={!snapshot.writable || saving}>
          <legend>沙箱</legend>
          <label>默认沙箱
            <select value={reuseDefault ? "existing" : defaultSandbox(draft).mode} onChange={event => {
              const mode = event.target.value
              setDraft({ ...draft, cloudEnvironmentType: mode === 'none' ? 'none' : 'openai_hosted',
                cloudEnvironmentId: mode === 'existing' ? draft.cloudEnvironmentId || '' : '' })
              setReuseDefault(mode === 'existing')
            }}>
              <option value="none">无沙箱</option>
              <option value="new">新建沙箱</option>
              <option value="existing">复用已有沙箱</option>
            </select>
          </label>
          {reuseDefault && <label>默认 Environment ID
            <input required maxLength={256} value={draft.cloudEnvironmentId ?? ''}
              onChange={event => setDraft({ ...draft, cloudEnvironmentId: event.target.value })} />
          </label>}
          <details><summary>新建沙箱默认配置</summary>
          <CatalogPicker kind="skill" list={listCatalog} value={draft.cloudSkills ?? ''}
            onChange={cloudSkills => setDraft({ ...draft, cloudSkills })} />
          <details><summary>Environment 高级配置</summary>
              <details><summary>手动配置 Skill</summary><label>Skill 引用（JSON 数组）<textarea rows={3} value={draft.cloudSkills ?? ''}
                placeholder={'[{"type":"skill_reference","skill_id":"skill_xxx"}]'}
                onChange={event => setDraft({ ...draft, cloudSkills: event.target.value })} /></label></details>
              <label>环境扩展（JSON）<textarea rows={4} value={draft.cloudEnvironmentOptions ?? ''}
                placeholder={'{"network":{"access":"disabled"}}'}
                onChange={event => setDraft({ ...draft, cloudEnvironmentOptions: event.target.value })} /></label>
              <small>支持模板、环境变量、依赖包、网络、文件、桌面、初始化命令和能力目录。</small>
          </details>
          </details>
        </fieldset>
        <fieldset disabled={!snapshot.writable || saving}>
          <details><summary>Session 高级配置</summary>

            <label>Session 扩展（JSON）<textarea rows={4} value={draft.cloudSessionOptions ?? ''}
              placeholder={'{"metadata":{},"vault_ids":[]}'}
              onChange={event => setDraft({ ...draft, cloudSessionOptions: event.target.value })} /></label>
            <small>支持 metadata、vault_ids 和 input。额外 input 加在聊天消息前面。</small>
          </details>
        </fieldset>
        {error && <p role="alert">{error}</p>}
        </div>
        <footer className="bailian-loop-footer">
          <Button onClick={() => dialog.current?.close()}>取消</Button>
          <Button variant="primary" type="submit" disabled={!snapshot.writable || saving}>保存</Button>
        </footer>
      </form>
    </dialog>
  </>
}
