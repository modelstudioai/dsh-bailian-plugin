import { createHash, randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import { credentialKey, credentialRef, type CredentialRecord } from '@deepseek-ai/dsh-credentials'
import type {} from '@deepseek-ai/dsh-app-boot'
import { keyName, settingsId, workspaceIdPattern } from './config.js'

export const keyRef = credentialRef(keyName)

export interface WorkspaceView {
  readonly revision: string
  readonly workspaceId?: string
  readonly keyConfigured: boolean
}

interface Account {
  readonly revision: string
  readonly workspaceId?: string
  readonly apiKey?: string
  readonly managed: boolean
}

function readManaged(record: CredentialRecord | undefined): Account | undefined {
  if (record === undefined) return
  const value = record.kind === 'grant' ? record.payload : undefined
  if (!value || typeof value !== 'object'
    || !('workspaceId' in value) || typeof value.workspaceId !== 'string' || !workspaceIdPattern.test(value.workspaceId)
    || !('apiKey' in value) || typeof value.apiKey !== 'string' || !value.apiKey
    || !('revision' in value) || typeof value.revision !== 'string' || !value.revision) {
    throw new Error('无法读取保存的阿里云百炼配置。')
  }
  return { workspaceId: value.workspaceId, apiKey: value.apiKey, revision: value.revision, managed: true }
}

export function workspaceView(account: Account): WorkspaceView {
  return { revision: account.revision, workspaceId: account.workspaceId, keyConfigured: Boolean(account.apiKey) }
}

export function createBailianWorkspace(ctx: Context, legacyWorkspaceId: () => string | undefined) {
  // DSH shares its credentials file across profiles. Each profile owns its own pair.
  const profile = ctx.get('profileContext')?.name ?? ''
  const recordKey = credentialKey(settingsId, 'account-' + createHash('sha256').update(profile).digest('hex'))
  const credentials = ctx.credentials
  const listeners = new Set<() => void>()
  let current: Account = { revision: randomUUID(), managed: false }
  let generation = 0
  let refreshResult = Promise.resolve(current)

  async function readLegacy() {
    const workspaceId = legacyWorkspaceId()
    const apiKey = (await credentials.resolve(keyRef))?.value
    return { workspaceId, apiKey }
  }

  function refresh(): Promise<Account> {
    const requested = ++generation
    refreshResult = (async () => {
      const managed = readManaged(await credentials.readRecord(recordKey))
      const legacy = managed === undefined ? await readLegacy() : undefined
      if (requested !== generation) return refreshResult
      if (managed?.revision === current.revision
        || (legacy && !current.managed && legacy.workspaceId === current.workspaceId && legacy.apiKey === current.apiKey)) {
        return current
      }
      current = managed ?? { ...legacy, revision: randomUUID(), managed: false }
      for (const listener of listeners) {
        try { listener() } catch { ctx.logger.warn('阿里云百炼配置变更后未能刷新依赖模块。') }
      }
      return current
    })()
    return refreshResult
  }

  const onChange = () => { void refresh().catch(() => ctx.logger.warn('无法刷新保存的阿里云百炼配置。')) }
  ctx.on('credentials/record-updated', key => {
    if (key === recordKey) onChange()
  }, { global: true })
  ctx.on('credentials/reference-updated', ref => {
    if (ref === keyRef && !current.managed) onChange()
  }, { global: true })
  ctx.on('loader/volatile-update', () => { if (!current.managed) onChange() })

  return {
    workspaceId: () => current.workspaceId,
    apiKey: async () => current.apiKey,
    refresh,
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    async commit(base: Account, workspaceId: string, apiKey: string, signal: AbortSignal) {
      const revision = randomUUID()
      const stored = await credentials.modifyRecord(recordKey, async record => {
        const existing = readManaged(record)
        const legacy = existing === undefined && !base.managed ? await readLegacy() : undefined
        if (existing?.revision !== base.revision
          && (!legacy || legacy.workspaceId !== base.workspaceId || legacy.apiKey !== base.apiKey)) return
        signal.throwIfAborted()
        return { kind: 'grant', payload: { workspaceId, apiKey, revision } }
      })
      return { saved: readManaged(stored)?.revision === revision, view: workspaceView(await refresh()) }
    },
  }
}

export type BailianWorkspace = ReturnType<typeof createBailianWorkspace>
