import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { bailianOriginHeaders } from './config.js'
import type { BailianWorkspace } from './workspace.ts'

export interface BailianConversations {
  enabled(): boolean
  routeOf(agent: Agent): string | undefined
  isTextCollaboration?(agent: Agent): boolean
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    bailianWorkspace: BailianWorkspace
  }
}

export function bailianAccount(ctx: Context) {
  const workspace = ctx.bailianWorkspace
  return {
    apiHost: { get() {
      const id = workspace.workspaceId()
      return id ? `https://${id}.cn-beijing.maas.aliyuncs.com` : undefined
    } },
    apiKey: { get: workspace.apiKey },
    requestHeaders: bailianOriginHeaders,
    requestTimeout: 15_000,
    observeCredential(scope: Context, changed: () => void) {
      scope.effect(() => workspace.subscribe(changed))
    },
  }
}
