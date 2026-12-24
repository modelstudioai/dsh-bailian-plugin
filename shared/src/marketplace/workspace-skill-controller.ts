/** Durable, pinned Bailian Skill bindings with Host or Agent visibility. */
import { createHash } from 'node:crypto'
import { lstat, realpath, rm } from 'node:fs/promises'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { type Context, type Fiber, Service } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/cordis-plugin-loader'
import { brandString, type Branded } from '@deepseek-ai/dsh-brand'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { scopeOf } from '@deepseek-ai/dsh-scope'
import type {} from '@deepseek-ai/dsh-workspace'
import type { WorkspaceId } from '@deepseek-ai/dsh-workspace/types'
import { defineDomain, domainTable, type Domain, type KvTable } from '@deepseek-ai/dsh-storage-domain'
import { Remote, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import { z } from 'zod'
import type { InstalledSkill, SkillControllerConfig } from './skill-controller.ts'
import type {} from './skill-controller.ts'
import { skillCachePrefix } from './skill-install.ts'
import type { SetWorkspaceSkillRequest, SkillFailure, SkillId, WorkspaceSkillBindingView, WorkspaceSkillRequest, WorkspaceSkillResult, WorkspaceSkillSnapshot } from './skill-types.ts'
import * as provider from './workspace-skill-provider.ts'

type BindingId = string & Branded<'BailianWorkspaceSkillBinding'>
const bindingSchema = z.object({
  workspaceId: z.string().min(1).transform(value => brandString<WorkspaceId>(value)).optional(),
  apiHost: z.url(),
  id: z.string().regex(/^[A-Za-z0-9_-]{1,200}$/).transform(value => brandString<SkillId>(value)),
  version: z.string().min(1).max(100),
  name: z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/),
  root: z.string().min(1),
})
type Binding = z.infer<typeof bindingSchema>
type MountTarget = 'host' | Agent
const spec = defineDomain({ name: 'bailian_workspace_skill', version: 1, tables: {
  bindings: domainTable<BindingId, Binding>(bindingSchema),
} })
const installedSpec = defineDomain({ ...spec, name: 'bailian_installed_skill' })

interface Mounted {
  binding: Binding
  apiKey: string
  fiber: Fiber
  mount: provider.WorkspaceSkillMount | undefined
  state: WorkspaceSkillBindingView['state']
  retired: boolean
  cleanupFailed: boolean
}

/** Restore verified providers for saved Skill versions. */
export class WorkspaceSkillController extends TypertRemoteService {
  static inject = ['bailianSkills', 'workspaceRegistry', 'storageDomain', 'agents', 'skills']
  private domain!: Domain<typeof spec> | Domain<typeof installedSpec>
  private table!: KvTable<BindingId, Binding>
  private readonly mounted = new Map<MountTarget, Map<BindingId, Mounted>>()
  private readonly lifecycle = new AbortController()
  private revision = 0
  private stopped = false
  private uncertain = false
  private tail: Promise<void> = Promise.resolve()
  private shutdownPromise: Promise<void> | undefined

  /** @param ctx - Host services. @param config - live credentials, read budget, and controlled private cache. */
  constructor(ctx: Context, private readonly config: SkillControllerConfig) {
    super(ctx, 'bailianWorkspaceSkill')
  }

  protected async [Service.init](): Promise<void> {
    this.domain = this.config.hostInstallations
      ? await this.ctx.storageDomain.open(installedSpec)
      : await this.ctx.storageDomain.open(spec)
    this.table = this.domain.table('bindings')
    this.ctx.effect(() => () => this.shutdown(), 'bailian-workspace-skill.shutdown')
    this.ctx.on('internal/plugin', fiber => {
      if (fiber === this.ctx.fiber && fiber.uid === null) return this.shutdown()
    }, { global: true })
    this.ctx.on('agent/created', async () => { await this.enqueue(() => this.reconcile()) }, { global: true })
    this.ctx.on('agent/disposed', async ({ agent }) => {
      for (const record of this.mounted.get(agent)?.values() ?? []) record.mount?.suspend()
      await this.enqueue(async () => {
        const entries = this.mounted.get(agent)
        if (entries === undefined) return
        for (const [id, record] of entries) if (await this.unmount(record)) entries.delete(id)
        if (entries.size === 0) this.mounted.delete(agent)
      })
    }, { global: true })
    this.ctx.on('agent/pre-step', async (_payload, next) => {
      await this.enqueue(() => this.reconcile())
      return next()
    }, { global: true })
    this.ctx.on('domain/changed', change => {
      if (this.config.hostInstallations || change.domain !== 'workspace') return
      this.revision++
      for (const entries of this.mounted.values()) for (const record of entries.values()) record.mount?.suspend()
      this.observeReconcile()
    })
    const accountChanged = () => {
      this.revision++
      // Withdrawal is synchronous: account changes cannot leave readable old contributions while an install awaits.
      for (const entries of this.mounted.values()) for (const record of entries.values()) record.mount?.suspend()
      this.observeReconcile()
    }
    this.ctx.on('loader/volatile-update', accountChanged)
    this.config.observeCredential?.(this.ctx, accountChanged)
    await this.reconcile()
  }

  /**
   * Read confirmed installations or workspace bindings for the current API Host.
   * @param request - installation or workspace selector.
   * @param signal - read cancellation.
   * @returns saved/ready/failed states, or unknown-state until restart after an unreadable commit.
   */
  @Remote
  async list(request: WorkspaceSkillRequest, signal: AbortSignal): Promise<WorkspaceSkillResult> {
    signal.throwIfAborted()
    return provider.abortable(() => this.enqueue<WorkspaceSkillResult>(async () => {
      signal.throwIfAborted()
      if (this.stopped) return rejected('unavailable')
      if (this.target(request.workspaceId) === undefined) return rejected('workspace-missing')
      if (this.uncertain) return rejected('unknown-state')
      await this.reconcile()
      signal.throwIfAborted()
      try { return { ok: true, value: this.snapshot(request.workspaceId) } }
      catch (error) { return rejected('unknown-state') }
    }), signal)
  }

  /**
   * Install an active package once, or withdraw its registration in the selected scope.
   * @param request - Skill id, desired state, and revision from list.
   * @param signal - abort before put/delete rejects and cleans new packages; once writing starts its confirmed result wins cancellation.
   * @returns confirmed state or classified failure. Unreadable write outcomes retain packages, withdraw providers, and require restart; writes never retry.
   */
  @Remote
  async set(request: SetWorkspaceSkillRequest, signal: AbortSignal): Promise<WorkspaceSkillResult> {
    return this.enqueue(async () => {
      signal.throwIfAborted()
      if (this.stopped) return rejected('unavailable')
      if (this.uncertain) return rejected('unknown-state')
      const workspaceId = request.workspaceId
      const target = this.target(workspaceId)
      if (target === undefined) return rejected('workspace-missing')
      if (!Number.isSafeInteger(request.expectedRevision) || request.expectedRevision !== this.revision) return rejected('conflict')
      if (!/^[A-Za-z0-9_-]{1,200}$/.test(request.id) || typeof request.enabled !== 'boolean') return rejected('rejected')
      const apiHost = this.config.apiHost.get()
      const apiKey = await this.config.apiKey.get()
      if (!apiHost || !apiKey) return rejected('unconfigured')
      const id = bindingId(workspaceId, apiHost, request.id)
      if (request.enabled && this.table.get(id) !== undefined) {
        await this.reconcile()
        return { ok: true, value: this.snapshot(workspaceId) }
      }
      if (!request.enabled) {
        for (const entries of this.mounted.values()) {
          const record = entries.get(id)
          if (record === undefined) continue
          if (!await this.unmount(record)) return rejected('cleanup')
          entries.delete(id)
        }
        signal.throwIfAborted()
        if (this.stopped) return rejected('unavailable')
        try { await this.table.delete(id) }
        catch (error) { return this.writeFailure(error) }
      } else {
        const combined = AbortSignal.any([signal, this.lifecycle.signal, AbortSignal.timeout(this.config.requestTimeout)])
        const retainedRoots = new Set([...this.table.entries()].map(([, binding]) => resolve(binding.root)))
        let abandoned = false
        let delivered: InstalledSkill | undefined
        const installation = this.ctx.bailianSkills.install({ id: request.id, ...(workspaceId === undefined ? {} : { workspaceId }) }, combined)
        // Late completion is read-only with respect to bindings and needs no open storage handle.
        const discardDelivered = async (): Promise<void> => {
          if (delivered === undefined || retainedRoots.has(resolve(delivered.root))) return
          if (!await this.cleanupNew(workspaceId, delivered.root)) {
            this.ctx.logger.error('Bailian Skill cancelled package cleanup failed. Inspect the private cache before installing again.')
          }
        }
        void installation.then(async result => {
          if (result.ok) delivered = result.installed
          if (abandoned) await discardDelivered()
        }, () => {})
        let result: Awaited<typeof installation>
        try { result = await provider.abortable(() => installation, combined) }
        catch (error) {
          abandoned = true
          await discardDelivered()
          signal.throwIfAborted()
          return rejected(this.stopped ? 'unavailable' : combined.aborted ? 'timeout' : 'unavailable')
        }
        if (!result.ok) { signal.throwIfAborted(); return result }
        const installed = result.installed
        // A successful install transfers only a fresh private directory, never ownership of an existing package.
        if (retainedRoots.has(resolve(installed.root))) return rejected('invalid-package')
        let committed = false
        let keep = false
        let owned = false
        try {
          owned = await controlledRoot(this.config.skillCacheDir, workspaceId, installed.root)
          if (!owned) return rejected('invalid-package')
          signal.throwIfAborted()
          if (this.stopped) return rejected('unavailable')
          if (apiKey !== await this.config.apiKey.get() || request.expectedRevision !== this.revision || apiHost !== this.config.apiHost.get()) return rejected('conflict')
          if (this.target(workspaceId) !== target) return rejected('workspace-missing')
          if (await this.nameConflict(workspaceId, apiHost, installed.name, combined)) return rejected('name-conflict')
          signal.throwIfAborted()
          if (this.stopped) return rejected('unavailable')
          if (apiKey !== await this.config.apiKey.get() || request.expectedRevision !== this.revision || apiHost !== this.config.apiHost.get()) return rejected('conflict')
          if (this.target(workspaceId) !== target) return rejected('workspace-missing')
          const binding: Binding = { apiHost, id: request.id, ...installed, ...(workspaceId === undefined ? {} : { workspaceId }) }
          try { await this.table.put(id, binding); committed = true }
          catch (error) {
            // Domain reads quarantine on unknown-state; retain the package whenever readback cannot establish absence.
            try { keep = [...this.table.entries()].some(([, saved]) => resolve(saved.root) === resolve(installed.root)) }
            catch (readError) { keep = true; this.uncertain = true }
            return await this.writeFailure(error)
          }
        } catch (error) {
          signal.throwIfAborted()
          return rejected(this.stopped ? 'unavailable' : combined.aborted ? 'timeout' : 'unavailable')
        } finally {
          if (owned && !committed && !keep && !await this.cleanupNew(workspaceId, installed.root)) {
            this.ctx.logger.error('Bailian Skill package cleanup could not be confirmed. Inspect the private cache before installing again.')
            return rejected('cleanup')
          }
        }
      }
      this.revision++
      await this.reconcile()
      return { ok: true, value: this.snapshot(workspaceId) }
    })
  }

  private target(workspaceId: WorkspaceId | undefined) {
    if (this.config.hostInstallations) return workspaceId === undefined ? 'host' : undefined
    return workspaceId === undefined ? undefined : this.ctx.workspaceRegistry.get(workspaceId)
  }

  private matchesAgent(workspaceId: WorkspaceId | undefined, agent: Agent): boolean {
    if (this.config.hostInstallations) return workspaceId === undefined && this.config.supportsCwd?.(agent.session.header.cwd) !== false
    return workspaceId !== undefined && workspaceId === this.workspaceOf(agent)
  }

  private matchesTarget(workspaceId: WorkspaceId | undefined, target: MountTarget): boolean {
    return target === 'host' ? this.config.hostInstallations === true && workspaceId === undefined : this.matchesAgent(workspaceId, target)
  }

  private async nameConflict(workspaceId: WorkspaceId | undefined, host: string, name: string, signal: AbortSignal): Promise<boolean> {
    if ([...this.table.entries()].some(([, binding]) => binding.workspaceId === workspaceId && binding.apiHost === host && binding.name === name)) return true
    // Global entries remain visible even when no Agent is attached yet.
    if ((await provider.abortable(() => this.ctx.skills.list({ signal }), signal)).some(skill => skill.name === name)) return true
    for (const agent of this.ctx.agents.list()) {
      if (!this.matchesAgent(workspaceId, agent)) continue
      const scope = scopeOf(agent.ctx)
      if (scope === undefined) continue
      const skills = await provider.abortable(() => this.ctx.skills.list({ scope, signal, cwd: agent.session.header.cwd }), signal)
      if (skills.some(skill => skill.name === name)) return true
    }
    return false
  }

  private snapshot(workspaceId: WorkspaceId | undefined): WorkspaceSkillSnapshot {
    const bindings: WorkspaceSkillBindingView[] = []
    for (const [id, binding] of this.table.entries()) {
      if (binding.workspaceId !== workspaceId || binding.apiHost !== this.config.apiHost.get()) continue
      const states = [...this.mounted.values()].flatMap(entries => {
        const record = entries.get(id)
        return record === undefined ? [] : [record.state]
      })
      bindings.push({ id: binding.id, version: binding.version, name: binding.name,
        state: states.includes('failed') ? 'failed' : states.includes('ready') ? 'ready' : 'saved' })
    }
    return { ...(workspaceId === undefined ? {} : { workspaceId }), revision: this.revision, bindings }
  }

  private workspaceOf(agent: Agent): WorkspaceId | undefined {
    const seen = new Set<string>()
    let session = agent.session
    const workspaces = this.ctx.workspaceRegistry.list()
    while (!seen.has(session.id)) {
      seen.add(session.id)
      const workspace = workspaces.find(item => item.sessionIds.includes(session.id))
      if (workspace !== undefined) return workspace.id
      const parent = session.header.parentSession
      if (parent === undefined) return undefined
      const parentWorkspace = workspaces.find(item => item.sessionIds.includes(parent))
      if (parentWorkspace !== undefined) return parentWorkspace.id
      const parentAgent = this.ctx.agents.get(parent)
      if (parentAgent === undefined) return undefined
      session = parentAgent.session
    }
    return undefined
  }

  private async reconcile(): Promise<void> {
    if (this.stopped) return
    // A draft can request its catalog during reconciliation. Keep the verified Host
    // provider published until its binding, credentials, or package no longer match.
    for (const [target, entries] of this.mounted) {
      if (target === 'host') continue
      for (const record of entries.values()) { record.mount?.suspend(); record.state = 'failed' }
    }
    let bindings: [BindingId, Binding][]
    try { bindings = [...this.table.entries()] }
    catch (error) { this.uncertain = true; await this.withdrawAll(); return }
    const host = this.config.apiHost.get()
    const key = await this.config.apiKey.get()
    const targets: MountTarget[] = this.config.hostInstallations ? ['host'] : this.ctx.agents.list()
    for (const [target, entries] of this.mounted) {
      for (const [id, record] of entries) {
        const current = bindings.find(([savedId]) => savedId === id)?.[1]
        const valid = current !== undefined && targets.includes(target) && this.matchesTarget(current.workspaceId, target)
          && current.apiHost === host && key === record.apiKey && current.root === record.binding.root
        if (valid && !record.retired) continue
        if (await this.unmount(record)) entries.delete(id)
      }
      if (entries.size === 0) this.mounted.delete(target)
    }
    if (!host || !key || this.uncertain) return
    const signal = AbortSignal.any([this.lifecycle.signal, AbortSignal.timeout(this.config.requestTimeout)])
    for (const target of targets) {
      const workspaceId = target === 'host' ? undefined : this.workspaceOf(target)
      if (!this.matchesTarget(workspaceId, target)) continue
      const owner = target === 'host' ? this.ctx : target.ctx
      const scope = scopeOf(owner)
      if (target !== 'host' && scope === undefined) continue
      const options = { scope, cwd: target === 'host' ? undefined : target.session.header.cwd, signal }
      let visible: Map<string, string>
      try { visible = new Map((await provider.abortable(() => this.ctx.skills.list(options), signal)).map(skill => [skill.name, skill.provider])) }
      catch (error) { continue }
      for (const [id, binding] of bindings) {
        if (signal.aborted) return
        if (binding.workspaceId !== workspaceId || binding.apiHost !== host) continue
        let entries = this.mounted.get(target)
        if (entries === undefined) this.mounted.set(target, entries = new Map())
        let record = entries.get(id)
        if (record === undefined) {
          let applied: provider.WorkspaceSkillMount | undefined
          const fiber = owner.plugin(provider, {
            root: binding.root, skillName: binding.name, providerName: `bailian_skill_${id}`,
            ...(target === 'host' ? { supportsCwd: this.config.supportsCwd } : {}),
            onMount: mount => { applied = mount; if (record !== undefined) record.mount = mount },
          } satisfies provider.Config)
          record = { binding, apiKey: key, fiber, mount: applied, state: 'failed', retired: false, cleanupFailed: false }
          entries.set(id, record)
          try { await provider.abortable(() => fiber.await().then(() => {}), signal) }
          catch (error) { continue }
        }
        if (record.retired || record.mount === undefined) continue
        const mount = record.mount
        const existing = visible.get(binding.name)
        record.state = 'failed'
        if ((existing !== undefined && existing !== mount.name)
          || bindings.some(([otherId, other]) => otherId !== id && other.workspaceId === workspaceId && other.apiHost === host && other.name === binding.name)) {
          mount.suspend()
          continue
        }
        try {
          if (!await controlledRoot(this.config.skillCacheDir, workspaceId, binding.root) || !await mount.probe(options)
            || key !== await this.config.apiKey.get() || this.stopped || host !== this.config.apiHost.get() || !this.matchesTarget(workspaceId, target)) {
            mount.suspend()
            continue
          }
          mount.enable()
          const listed = (await provider.abortable(() => this.ctx.skills.list(options), signal)).find(skill => skill.name === binding.name)
          const loaded = await provider.abortable(() => this.ctx.skills.get(binding.name, options), signal)
          if (listed?.provider === mount.name && loaded?.provider === mount.name && !this.stopped
            && key === await this.config.apiKey.get() && host === this.config.apiHost.get() && this.matchesTarget(workspaceId, target)) {
            record.state = 'ready'
          } else mount.suspend()
        } catch (error) { mount.suspend() }
      }
    }
  }

  private async unmount(record: Mounted): Promise<boolean> {
    if (record.cleanupFailed) return false
    record.retired = true
    record.state = 'failed'
    let clean = true
    try { if (record.mount !== undefined) await record.mount.close() }
    catch (error) { clean = false }
    try { await record.fiber.dispose(); while (record.fiber.inertia !== undefined) await record.fiber.inertia }
    catch (error) { clean = false }
    if (!clean) {
      record.cleanupFailed = true
      this.ctx.logger.error('Bailian Skill provider cleanup failed. Restart the Host before removing this binding.')
    }
    return clean
  }

  private async withdrawAll(): Promise<void> {
    for (const entries of this.mounted.values()) for (const record of entries.values()) await this.unmount(record)
  }

  private async writeFailure(error: unknown): Promise<WorkspaceSkillResult> {
    this.revision++
    try { [...this.table.entries()] }
    catch (readError) { this.uncertain = true }
    if (this.uncertain) await this.withdrawAll()
    else await this.reconcile()
    this.ctx.logger.error('Bailian Skill binding write failed. Read saved bindings again; restart the Host if their state is unknown.')
    return rejected(this.uncertain || hasCode(error, 'unknown-state') ? 'unknown-state' : 'storage')
  }

  private async cleanupNew(workspaceId: WorkspaceId | undefined, root: InstalledSkill['root']): Promise<boolean> {
    try {
      if (!await controlledRoot(this.config.skillCacheDir, workspaceId, root)) return false
      await rm(root, { recursive: true })
      return true
    } catch (error) { return hasCode(error, 'ENOENT') }
  }

  private shutdown(): Promise<void> {
    if (this.shutdownPromise !== undefined) return this.shutdownPromise
    this.stopped = true
    this.lifecycle.abort(new Error('Bailian workspace Skill controller disposed'))
    for (const entries of this.mounted.values()) for (const record of entries.values()) record.mount?.suspend()
    this.shutdownPromise = this.tail.then(async () => {
      let clean = true
      for (const entries of this.mounted.values()) for (const record of entries.values()) if (!await this.unmount(record)) clean = false
      this.mounted.clear()
      try { await this.domain.close() }
      catch (error) { clean = false }
      if (!clean) throw new Error('Bailian Skill cleanup failed; restart the Host before installing again')
    })
    return this.shutdownPromise
  }

  private observeReconcile(): void {
    void this.enqueue(() => this.reconcile()).catch(() => {
      this.ctx.logger.error('Bailian Skill providers could not be reconciled. Reopen the marketplace to inspect saved bindings.')
    })
  }

  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.tail.then(operation)
    this.tail = result.then(() => {}, () => {})
    return result
  }
}

function bindingId(workspaceId: WorkspaceId | undefined, apiHost: string, id: SkillId): BindingId {
  const identity = workspaceId === undefined ? [apiHost, id] : [workspaceId, apiHost, id]
  return brandString<BindingId>(createHash('sha256').update(JSON.stringify(identity)).digest('hex'))
}

/** Only the installer's private directories for this scope may be deleted or mounted. */
async function controlledRoot(cache: string, workspaceId: WorkspaceId | undefined, root: string): Promise<boolean> {
  if (!isAbsolute(cache) || !isAbsolute(root)) return false
  const base = resolve(cache)
  const child = relative(base, resolve(root))
  const prefix = skillCachePrefix(workspaceId)
  if (child.includes(sep) || !child.startsWith(prefix) || !/^[A-Za-z0-9]+$/.test(child.slice(prefix.length))) return false
  // Only direct mkdtemp children qualify; never follow a cache/root symlink during recursive removal.
  for (const path of [base, resolve(root)]) {
    const info = await lstat(path)
    if (!info.isDirectory() || info.isSymbolicLink()) return false
  }
  return await realpath(root) === join(await realpath(base), child)
}

function rejected(kind: SkillFailure['kind']): WorkspaceSkillResult { return { ok: false, error: { kind } } }
function hasCode(error: unknown, code: string): boolean { return typeof error === 'object' && error !== null && 'code' in error && error.code === code }
