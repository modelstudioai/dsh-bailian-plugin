import type { Context } from '@deepseek-ai/cordis'
import { realpath } from 'node:fs/promises'
import { homedir } from 'node:os'
import { resolve, sep } from 'node:path'
import { BailianSkillController } from '../../shared/src/marketplace/skill-controller.ts'
import { WorkspaceSkillController } from '../../shared/src/marketplace/workspace-skill-controller.ts'
import { bailianAccount } from '../../shared/src/account.ts'
import { bailianCloudWorkspaceDirectory } from '../../shared/src/config.js'
import type { SkillControllerConfig } from '../../shared/src/marketplace/skill-controller.ts'

export const name = 'bailian-skill'
export const inject = ['bailianWorkspace']

export async function apply(ctx: Context) {
  const home = resolve(process.env.DSH_HOME ?? resolve(homedir(), '.dsh'))
  const cloudPath = resolve(home, bailianCloudWorkspaceDirectory)
  const canonicalHome = await realpath(home).catch(() => home)
  const cloudPaths = [cloudPath, await realpath(cloudPath).catch(() => resolve(canonicalHome, bailianCloudWorkspaceDirectory))]
  const config: SkillControllerConfig = {
    ...bailianAccount(ctx),
    hostInstallations: true,
    skillCacheDir: resolve(home, 'cache', 'bailian-skills'),
    supportsCwd(cwd) {
      if (cwd === undefined) return true
      const directory = resolve(cwd)
      return !cloudPaths.some(path => directory === path || directory.startsWith(path + sep))
    },
  }
  ctx.plugin(BailianSkillController, config)
  ctx.plugin(WorkspaceSkillController, config)
}
