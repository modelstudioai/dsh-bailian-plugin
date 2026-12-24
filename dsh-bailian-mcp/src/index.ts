import type { Context } from '@deepseek-ai/cordis'
import { McpDirectoryController } from '../../shared/src/marketplace/controller.ts'
import { WorkspaceMcpController, type WorkspaceMcpConfig } from '../../shared/src/marketplace/workspace-controller.ts'
import { bailianAccount, type BailianConversations } from '../../shared/src/account.ts'
import { bailianCloudRoute } from '../../shared/src/config.js'

export const name = 'bailian-mcp'
export const inject = ['bailianWorkspace']

export function apply(ctx: Context): void {
  const conversations = () => ctx.get('bailianConversations') as BailianConversations | undefined
  const config: WorkspaceMcpConfig = {
    ...bailianAccount(ctx),
    toolCallTimeout: 60_000,
    closeTimeout: 5_000,
    hostInstallations: true,
    supportsAgent: agent => {
      const session = conversations()
      return !session?.isTextCollaboration?.(agent) && (session?.routeOf(agent) ?? agent.model?.current()?.provider
        ?? agent.session.requestHeader()?.config.provider) !== bailianCloudRoute
    },
  }
  ctx.plugin(McpDirectoryController, config)
  ctx.plugin(WorkspaceMcpController, config)
}
