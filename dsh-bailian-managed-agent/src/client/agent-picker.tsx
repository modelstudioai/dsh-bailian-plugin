import { useRef, useState } from 'react'
import { Button, IconCheckOutlineRegular, IconChevronDownOutlineRegular, Input, Menu, MenuItemButton, Modal, Tooltip } from '@deepseek-ai/dsh-client-ui-primitives'
import { agentTemplateNameLimit, builtinAgentTemplates, type LocalAgentTemplate } from '../agent-templates.ts'
import type { AgentChoice } from '../environment.ts'
import { isAgentsApiModel } from '../agent-models.ts'
import { validateCustomAgent, type CustomAgent } from '../loop.ts'
import { CatalogPicker, type ListCatalog } from './catalog-picker.tsx'
import { InlineAgentFields } from './configuration.tsx'

type BuiltinTemplate = typeof builtinAgentTemplates[number]
type TemplatePreview = { name: string; value: CustomAgent; source: '本地模板' | '官方模板' }

function localAgentChoice({ id, name, value }: LocalAgentTemplate): AgentChoice {
  return { mode: 'custom', template: { id: 'local:' + id, name }, value }
}

function configuredCount(value: string | undefined) {
  if (!value?.trim()) return 0
  try {
    const items: unknown = JSON.parse(value)
    return Array.isArray(items) ? items.length : 0
  } catch { return 0 }
}

function configSummary(value: CustomAgent, description?: string) {
  const mcp = configuredCount(value.cloudMcp)
  const skills = configuredCount(value.cloudSkills)
  const tools = [mcp && `MCP 服务 ${mcp} 项`, skills && `Skill ${skills} 项`].filter(Boolean).join(' · ')
  return [
    description || (value.cloudInstructions && '已配置系统指令'),
    value.cloudModel && `模型 · ${value.cloudModel}`,
    tools,
  ].filter(Boolean).join('\n')
}

export function AgentPicker({ choice, stale, defaults, templates, templatesWritable, listCatalog, save, saveTemplate }: {
  choice?: AgentChoice
  stale: boolean
  defaults: CustomAgent & { cloudModel: string; cloudAgentId?: string }
  templates: readonly LocalAgentTemplate[]
  templatesWritable: boolean
  listCatalog: ListCatalog
  save: (choice: AgentChoice | null) => Promise<void>
  saveTemplate: (template: Omit<LocalAgentTemplate, 'id'>, original?: LocalAgentTemplate) => Promise<LocalAgentTemplate>
}) {
  const anchor = useRef<HTMLButtonElement>(null)
  const [open, setOpen] = useState(false)
  const [editor, setEditor] = useState<{ original?: LocalAgentTemplate }>()
  const [preview, setPreview] = useState<TemplatePreview>()
  const [name, setName] = useState('')
  const [query, setQuery] = useState('')
  const [draft, setDraft] = useState<CustomAgent>({})
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const filter = query.trim().toLowerCase()
  const matches = (...values: string[]) => values.some(value => value.toLowerCase().includes(filter))
  const defaultDetail = defaults.cloudAgentId || defaults.cloudModel
  const showDefault = matches('默认助手', defaultDetail)
  const builtins = builtinAgentTemplates.filter(item => matches(item.name, item.detail))
  // New templates are appended to the profile, so display them in reverse creation order.
  const local = templates.filter(item => matches(item.name, item.value.cloudModel)).reverse()

  async function apply(choice: AgentChoice | null) {
    setSaving(true)
    setError('')
    try {
      await save(choice)
      setOpen(false)
      setEditor(undefined)
    } catch (error) { setError((error as Error).message) }
    finally { setSaving(false) }
  }

  function builtinConfig(template: BuiltinTemplate): CustomAgent {
    return { cloudModel: defaults.cloudModel, cloudInstructions: template.instructions }
  }

  function dismissMenu() {
    anchor.current?.focus({ preventScroll: true })
    setOpen(false)
  }

  function openEditor(original?: LocalAgentTemplate) {
    const { cloudModel, cloudInstructions, cloudMcp, cloudEffort, cloudSummary, cloudAgentOptions } = defaults
    setDraft(original?.value ?? (choice?.mode === 'custom' ? choice.value : {
      cloudModel, cloudInstructions, cloudMcp, cloudEffort, cloudSummary, cloudAgentOptions,
    }))
    setName(original?.name ?? '')
    setError('')
    dismissMenu()
    setEditor({ original })
  }

  function select(id: string) {
    if (id === 'custom') return openEditor()
    if (id === 'default') { void apply(null); return }
    const template = local.find(item => id === 'local:' + item.id)
    if (template) {
      void apply(localAgentChoice(template))
      return
    }
    const builtin = builtins.find(item => id === 'builtin:' + item.id)
    if (builtin) {
      void apply({ mode: 'custom', template: { id, name: builtin.name }, value: builtinConfig(builtin) })
    }
  }

  function validatedDraft() {
    const cloudModel = draft.cloudModel?.trim() ?? ''
    const value = { ...draft, cloudModel }
    try { validateCustomAgent(value) }
    catch (error) { setError((error as Error).message); return }
    return value
  }

  async function storeDraft() {
    const value = validatedDraft()
    if (!value || !editor || !name.trim()) return
    setSaving(true)
    setError('')
    let saved: LocalAgentTemplate | undefined
    try {
      saved = await saveTemplate({ name: name.trim(), value }, editor.original)
      if (!editor.original) await save(localAgentChoice(saved))
      setEditor(undefined)
      setQuery('')
      setOpen(Boolean(editor.original))
    } catch (error) {
      if (saved) {
        setEditor(undefined)
        setQuery('')
        setOpen(true)
        setError('模板已保存。' + (error as Error).message)
      } else setError((error as Error).message)
    }
    finally { setSaving(false) }
  }

  const selectedId = choice === undefined ? 'default' : choice.mode === 'custom' ? choice.template?.id : undefined
  const label = stale ? '待重新选择' : choice?.mode === 'saved' ? choice.value.name
    : choice?.mode === 'custom' ? choice.template?.name ?? '本次自定义' : '默认助手'
  function menuOption(id: string, name: string, getSummary: () => string, disabledReason?: string) {
    const current = !stale && id === selectedId
    return <Tooltip label={() => [name, getSummary()].filter(Boolean).join('\n')}
      portal side="left" delayMs={300} focusDelayMs={200} maxWidth={260} disabled={Boolean(disabledReason)}>
      <div role="presentation">
        <MenuItemButton current={current} disabled={saving || disabledReason !== undefined} disabledReason={disabledReason}
          onSelect={() => select(id)}>
          <span className="bailian-agent-option">
            <span className="bailian-agent-name">{name}</span>
            {current && <IconCheckOutlineRegular size={16} aria-hidden="true" />}
          </span>
        </MenuItemButton>
      </div>
    </Tooltip>
  }
  function templateRow(id: string, name: string, { value, description, original }: {
    value: CustomAgent
    description?: string
    original?: LocalAgentTemplate
  }) {
    const disabledReason = isAgentsApiModel(value.cloudModel) ? undefined : '此模板的模型不受支持，请编辑模板。'
    return <div key={id} role="presentation" className="bailian-agent-template-row">
      {menuOption(id, name, () => configSummary(value, description), disabledReason)}
      <div role="presentation" className="bailian-agent-template-actions">
        <Button size="sm" role="menuitem" aria-label={`查看${name}配置`} aria-haspopup="dialog" disabled={saving}
          onClick={() => {
            dismissMenu()
            setPreview({ name, value, source: original ? '本地模板' : '官方模板' })
          }}>查看配置</Button>
        {original && <Button size="sm" role="menuitem" aria-label={`编辑${name}模板`} aria-haspopup="dialog"
          disabled={saving || !templatesWritable} onClick={() => openEditor(original)}>编辑</Button>}
      </div>
    </div>
  }
  return <>
    <Menu portal side="top" align="end" open={open} onClose={() => { if (!saving) setOpen(false) }}
      footer={[{ id: 'custom', label: '自定义 Agent', disabled: saving }]}
      className="bailian-cloud-picker" listClassName="bailian-picker-menu" maxVisibleRows={7}
      onSelect={select}
      anchor={<Button ref={anchor} size="sm" variant="outline" aria-haspopup="menu" aria-expanded={open} data-bailian-agent-picker="" title={label}
        onClick={() => { if (!open) { setQuery(''); setError('') } setOpen(!open) }}>
        <span className="bailian-picker-category">Agent</span><span className="bailian-picker-value">{label}</span><IconChevronDownOutlineRegular size={12} />
      </Button>}>
      <div role="presentation" className="bailian-agent-search">
        <Input type="search" aria-label="搜索 Agent" placeholder="搜索 Agent" value={query}
          onChange={event => setQuery(event.target.value)}
          onKeyDown={event => {
            if (event.nativeEvent.isComposing || !['ArrowDown', 'ArrowUp', 'Enter'].includes(event.key)) return
            event.preventDefault()
            event.stopPropagation()
            const options = event.currentTarget.closest('[role="menu"]')
              ?.querySelectorAll<HTMLButtonElement>('button[role="menuitem"]:not(:disabled):not([aria-disabled="true"])')
            if (!options?.length) return
            if (event.key === 'Enter') {
              if (!event.repeat) options[0]?.click()
            } else options[event.key === 'ArrowDown' ? 0 : options.length - 1]?.focus()
          }} />
      </div>
      {local.length > 0 && <div role="presentation" className="bailian-agent-menu-heading">本地模板</div>}
      {local.map(item => templateRow('local:' + item.id, item.name, { value: item.value, original: item }))}
      {(showDefault || builtins.length > 0) && <div role="presentation" className="bailian-agent-menu-heading">官方模板</div>}
      {showDefault && menuOption('default', '默认助手', () => defaults.cloudAgentId
        ? `Agent ID · ${defaults.cloudAgentId}`
        : configSummary(defaults))}
      {builtins.map(item => templateRow('builtin:' + item.id, item.name, { value: builtinConfig(item), description: item.detail }))}
      {!showDefault && !local.length && !builtins.length && <p className="bailian-picker-status" role="status">没有匹配的模板。</p>}
      {error && <p className="bailian-picker-status" role="alert">{error}</p>}
    </Menu>
    {preview && <Modal open onClose={() => setPreview(undefined)} title={`${preview.name} · 模板配置`}
      description={`${preview.source} · 只读`} closeLabel="关闭" contentClassName="bailian-agent-editor">
      <dl className="bailian-loop-environment bailian-agent-template-config">
        <dt>模型</dt><dd>{preview.value.cloudModel}</dd>
        <dt>系统指令</dt><dd>{preview.value.cloudInstructions || '插件默认'}</dd>
        <dt>推理强度</dt><dd>{preview.value.cloudEffort || '服务默认'}</dd>
        <dt>推理摘要</dt><dd>{preview.value.cloudSummary || '服务默认'}</dd>
        <dt>MCP 服务</dt><dd>{preview.value.cloudMcp || '未配置'}</dd>
        <dt>Skill（新建沙箱）</dt><dd>{preview.value.cloudSkills || '使用新建沙箱默认配置'}</dd>
        <dt>Agent 扩展</dt><dd>{preview.value.cloudAgentOptions || '未配置'}</dd>
      </dl>
    </Modal>}
    <Modal open={editor !== undefined} onClose={() => { if (!saving) setEditor(undefined) }}
      title={editor?.original ? '编辑本地 Agent 模板' : '自定义 Agent'} closeLabel="关闭"
      contentClassName="bailian-agent-editor" footer={<>
        <Button disabled={saving} onClick={() => setEditor(undefined)}>取消</Button>
        <Button variant="outline" disabled={saving} onClick={() => {
          const value = validatedDraft()
          if (value) void apply({ mode: 'custom', value })
        }}>仅本次应用</Button>
        <Button variant="primary" disabled={saving || !templatesWritable || !name.trim()} onClick={() => void storeDraft()}>
          保存到本地
        </Button>
      </>}>
      <fieldset className="bailian-agent-fields" disabled={saving}>
        <label>模板名称
          <Input maxLength={agentTemplateNameLimit} value={name} placeholder="保存为模板时填写" onChange={event => setName(event.target.value)} />
        </label>
        <InlineAgentFields draft={draft} setDraft={setDraft} listCatalog={listCatalog} />
        <CatalogPicker kind="skill" list={listCatalog} value={draft.cloudSkills ?? ''}
          onChange={cloudSkills => setDraft({ ...draft, cloudSkills })} />
        <small>模板中的 Skill 会在新建沙箱时安装。</small>
      </fieldset>
      {error && <p role="alert">{error}</p>}
    </Modal>
  </>
}
