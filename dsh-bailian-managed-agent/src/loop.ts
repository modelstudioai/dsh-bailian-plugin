import type { EnvironmentState, RemoteCloudSession } from './environment.ts'
import { isAgentsApiModel } from './agent-models.ts'

export const reasoningEfforts = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'] as const
export const reasoningSummaries = ['auto', 'concise', 'detailed', 'none'] as const
export const modelId = /^[a-zA-Z0-9][a-zA-Z0-9_.:/-]{0,255}$/
export const instructionLimit = 1_048_576

export function serviceMcpReference(origin: string, code: string) {
  return { type: 'mcp', server_label: code, connection_origin: 'service',
    transport: { type: 'http', server_url: origin + '/api/v1/mcps/' + encodeURIComponent(code) + '/mcp' } }
}

export interface CloudLoop {
  cloudModel?: string
  cloudInstructions?: string
  cloudEffort?: '' | typeof reasoningEfforts[number]
  cloudSummary?: '' | typeof reasoningSummaries[number]
  cloudAgentId?: string
  cloudEnvironmentType?: 'none' | 'openai_hosted'
  cloudEnvironmentId?: string
  cloudAgentOptions?: string
  cloudMcp?: string
  cloudSkills?: string
  cloudEnvironmentOptions?: string
  cloudSessionOptions?: string
  sandboxRevision?: string
}

export type CustomAgent = Pick<CloudLoop, 'cloudModel' | 'cloudInstructions' | 'cloudEffort' | 'cloudSummary' | 'cloudAgentOptions' | 'cloudMcp' | 'cloudSkills'>
export type SavedAgent = { id: string; name: string; model: string }

export function withAgent(loop: CloudLoop, agent: SavedAgent | CustomAgent): CloudLoop {
  const defaults = { ...loop, cloudAgentId: '', cloudModel: '', cloudInstructions: '',
    cloudEffort: '' as const, cloudSummary: '' as const, cloudAgentOptions: '', cloudMcp: '' }
  return 'id' in agent ? { ...defaults, cloudAgentId: agent.id } : { ...defaults, ...agent }
}

export type SandboxChoice =
  | { mode: 'none' | 'new' }
  | { mode: 'existing'; id: string }

export type SandboxBinding = { type: 'none' | 'openai_hosted'; origin: string; id?: string }
export type RuntimeCloudLoop = CloudLoop & { boundSandbox?: SandboxBinding; remote?: RemoteCloudSession; localCollaboration?: boolean }

export function sandboxBinding(state: EnvironmentState | null | undefined): SandboxBinding | undefined {
  if (state?.current) return { type: 'openai_hosted', ...state.current }
  if (state?.remote) return { type: state.remote.environmentType ?? 'none', origin: state.remote.origin }
}

export function defaultSandbox(loop: CloudLoop): SandboxChoice {
  const id = loop.cloudEnvironmentId?.trim()
  if (loop.cloudEnvironmentType !== 'openai_hosted') return { mode: 'none' }
  return id ? { mode: 'existing', id } : { mode: 'new' }
}

export function withSandbox(loop: CloudLoop, choice: SandboxChoice): CloudLoop {
  return {
    ...loop,
    cloudEnvironmentType: choice.mode === 'none' ? 'none' : 'openai_hosted',
    cloudEnvironmentId: choice.mode === 'existing' ? choice.id : '',
    cloudSkills: choice.mode === 'new' ? loop.cloudSkills : '',
    cloudEnvironmentOptions: choice.mode === 'new' ? loop.cloudEnvironmentOptions : '',
  }
}

function jsonField(value: string | undefined, label: string, allowed?: string[]) {
  if (!value?.trim()) return allowed ? {} : []
  let output
  try { output = JSON.parse(value) }
  catch { throw new Error(label + '必须是有效的 JSON。') }
  if (allowed) {
    if (!output || typeof output !== 'object' || Array.isArray(output)) throw new Error(label + '必须是 JSON 对象。')
    const unknown = Object.keys(output).find(key => !allowed.includes(key))
    if (unknown) throw new Error(label + '含有未识别的字段 ' + unknown + '。')
  } else if (!Array.isArray(output)) throw new Error(label + '必须是 JSON 数组。')
  return output
}

function parseSkills(value: string | undefined) {
  const skills = jsonField(value, 'Skill 配置')
  if (skills.length > 32 || skills.some((skill: { type?: string; skill_id?: string; version?: string } | null) =>
    skill?.type !== 'skill_reference' || typeof skill.skill_id !== 'string' || !skill.skill_id.trim()
    || (skill.version !== undefined && typeof skill.version !== 'string'))) {
    throw new Error('最多可配置 32 项 Skill。每项需要 type=skill_reference 和 skill_id。')
  }
  return skills
}

export function validateCustomAgent({ cloudSkills, ...agent }: CustomAgent) {
  if (!isAgentsApiModel(agent.cloudModel)) throw new Error('请选择阿里云百炼 Agents API 支持的模型。')
  parseLoop(withAgent({}, agent))
  parseSkills(cloudSkills)
}

export function parseLoop(loop: CloudLoop) {
  const agent = jsonField(loop.cloudAgentOptions, 'Agent 高级配置', ['name', 'text', 'tools', 'multi_agent'])
  const mcp = jsonField(loop.cloudMcp, 'MCP 配置')
  const skills = parseSkills(loop.cloudSkills)
  const hosted = jsonField(loop.cloudEnvironmentOptions, 'Environment 高级配置',
    ['environment_template_id', 'env', 'packages', 'network', 'files', 'desktop', 'setup_commands', 'capability_directories'])
  const session = jsonField(loop.cloudSessionOptions, 'Session 高级配置', ['metadata', 'vault_ids', 'stream', 'input'])
  const environmentId = loop.cloudEnvironmentId?.trim()
  const type = loop.cloudEnvironmentType ?? 'none'
  if ((type === 'none' || environmentId) && (skills.length || Object.keys(hosted).length)) {
    throw new Error('Skill 和内联环境配置只适用于新建托管沙箱。')
  }
  if (type === 'none' && environmentId) throw new Error('引用环境 ID 需要启用托管沙箱。')
  if (session.stream !== undefined && typeof session.stream !== 'boolean') throw new Error('stream 必须是布尔值。')
  if (session.input != null && !(typeof session.input === 'string' && session.input.trim()) && !Array.isArray(session.input)) {
    throw new Error('高级配置的 input 必须是非空文本或 user 消息数组。')
  }
  if (agent.tools !== undefined && !Array.isArray(agent.tools)) throw new Error('tools 必须是数组。')
  if (mcp.some((tool: { type?: string; server_label?: string; transport?: { type?: string } } | null) =>
    tool?.type !== 'mcp' || !tool.server_label || !['http', 'stdio'].includes(tool.transport?.type ?? ''))) {
    throw new Error('每项 MCP 需要 type=mcp、server_label 和 HTTP 或 stdio transport。')
  }
  if (mcp.length) agent.tools = [...(agent.tools ?? []), ...mcp]
  const mcpLabels = (agent.tools ?? []).filter((tool: { type?: string } | null) => tool?.type === 'mcp')
    .map((tool: { server_label?: string }) => tool.server_label)
  if (new Set(mcpLabels).size !== mcpLabels.length) throw new Error('MCP 服务标识 server_label 不能重复。')
  if (type === 'none' && agent.tools?.some((tool: { transport?: { type?: string } } | null) => tool?.transport?.type === 'stdio')) {
    throw new Error('stdio MCP 需要托管沙箱。')
  }
  return { agent, session, environment: {
    type, ...(environmentId ? { environment_id: environmentId } : hosted),
    ...(skills.length ? { skills } : {}),
  } }
}
