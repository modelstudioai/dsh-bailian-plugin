// https://help.aliyun.com/zh/model-studio/openai-compatible-agents-api-agent-create#h-oa-agent-create-models
export const agentsApiModels = [
  ['千问', 'qwen4-max', true], ['千问', 'qwen3.8-max', true],
  ['千问', 'qwen3.7-max', false], ['千问', 'qwen3.7-plus', true], ['千问', 'qwen3.6-plus', true],
  ['DeepSeek', 'deepseek-v4-pro', false], ['智谱 AI', 'glm-5.3', false], ['智谱 AI', 'glm-5.2', false],
  ['月之暗面', 'kimi-k3', true],
] as const

export const agentsApiModelIds = agentsApiModels.map(([, id]) => id)
export const defaultAgentsModel = 'qwen3.8-max'

export function isAgentsApiModel(model: unknown): model is typeof agentsApiModelIds[number] {
  return agentsApiModelIds.some(id => id === model)
}

export function preferredAgentsModel(models: readonly (string | undefined)[] = []) {
  return models.find(isAgentsApiModel) ?? defaultAgentsModel
}
