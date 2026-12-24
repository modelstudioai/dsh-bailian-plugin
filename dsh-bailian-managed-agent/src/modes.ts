import { bailianCloudRoute as cloudRoute } from '../../shared/src/config.js'
export { cloudRoute }
export const localRoute = 'bailian-agents-local'
export const cloudWorkspaceTitle = '阿里云百炼云端'

export const modes = {
  [cloudRoute]: {
    id: cloudRoute, name: '阿里云百炼模式', icon: '☁',
    description: '阿里云百炼在云端回答。无需选择本地目录，不读取本机文件或执行本地命令。',
  },
  [localRoute]: {
    id: localRoute, name: '阿里云百炼模式',
    description: '在「阿里云百炼云端」工作区运行对话。在本地工作区由 DSH 按本机权限调用工具。',
  },
} as const

export type Mode = (typeof modes)[keyof typeof modes]

export function modeOf(value: unknown): Mode | undefined {
  if (value === cloudRoute || value === localRoute) return modes[value]
}
