import { realpath } from 'node:fs/promises'
import type { Context } from '@deepseek-ai/cordis'
import { Remote, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import type {} from '@deepseek-ai/dsh-workspace'
import { bailianCloudWorkspaceDirectory, bailianOriginHeaders, workspaceIdPattern } from './config.js'
import { workspaceView, type BailianWorkspace, type WorkspaceView } from './workspace.ts'

export type SaveWorkspaceResult =
  | { status: 'saved' | 'conflict'; view: WorkspaceView }
  | { status: 'invalid' | 'unreachable' | 'storage' }

export class BailianConfigurationController extends TypertRemoteService {
  constructor(ctx: Context, private readonly workspace: BailianWorkspace) {
    super(ctx, 'bailianConfiguration')
  }

  @Remote
  async describe(): Promise<WorkspaceView> {
    return workspaceView(await this.workspace.refresh())
  }

  /** Identify the saved workspace even while the Agent component is stopped. */
  @Remote
  async managedWorkspaceId(): Promise<string | null> {
    const reservedPath = this.ctx.dshHomePath?.(bailianCloudWorkspaceDirectory)
    if (!reservedPath) return null
    const path = await realpath(reservedPath).catch(() => reservedPath)
    return this.ctx.get('workspaceRegistry', false)?.list().find(workspace => workspace.path === path)?.id ?? null
  }

  @Remote
  async save(workspaceId: string, revision: string, apiKey: string | undefined, signal: AbortSignal): Promise<SaveWorkspaceResult> {
    if (typeof workspaceId !== 'string' || !workspaceIdPattern.test(workspaceId)) return { status: 'invalid' }
    const previous = await this.workspace.refresh()
    if (revision !== previous.revision) return { status: 'conflict', view: workspaceView(previous) }
    const key = apiKey ?? previous.apiKey
    if (typeof key !== 'string' || !/^\S+$/.test(key) || key.length > 4096) return { status: 'invalid' }
    const url = new URL(`https://${workspaceId}.cn-beijing.maas.aliyuncs.com/api/v1/models`)
    url.search = new URLSearchParams({ page_no: '1', page_size: '1' }).toString()
    try {
      const response = await fetch(url, {
        headers: { ...bailianOriginHeaders, Authorization: `Bearer ${key}` },
        redirect: 'error',
        signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
      })
      void response.body?.cancel().catch(() => {})
      if (!response.ok) return { status: [400, 401, 403, 404].includes(response.status) ? 'invalid' : 'unreachable' }
    } catch {
      return { status: 'unreachable' }
    }
    try {
      const { saved, view } = await this.workspace.commit(previous, workspaceId, key, signal)
      return { status: saved ? 'saved' : 'conflict', view }
    } catch {
      return { status: 'storage' }
    }
  }
}
