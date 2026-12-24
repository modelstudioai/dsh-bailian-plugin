/** One installed binding's withdrawable filesystem provider, mounted in its owning context. */
import type { Context } from '@deepseek-ai/cordis'
import { FileSystemSkillProvider } from '@deepseek-ai/dsh-skill-filesystem'
import type { SkillCandidate, SkillDefinition, SkillLookupOptions, SkillProviderObservation } from '@deepseek-ai/dsh-skill'

export const name = 'bailian-workspace-skill-provider'
export const inject = ['skills']

/** Controller-owned handle; withdrawal precedes provider and Fiber disposal. */
export interface WorkspaceSkillMount {
  /** Unique registry provider identity for this binding. */
  readonly name: string
  /** Hide contributions and invalidate cached catalogs synchronously. */
  suspend(): void
  /** Publish the verified binding, invalidating cached catalogs. */
  enable(): void
  /** Read the exact pinned skill through the Agent's filesystem service. */
  probe(options: SkillLookupOptions): Promise<boolean>
  /** Withdraw registration and settle owned reads and delegate disposal. */
  close(): Promise<void>
}

/** Only the pinned invocation name may be contributed from the private package root. */
export interface Config {
  root: string
  skillName: string
  providerName: string
  supportsCwd?: (cwd: string | undefined) => boolean
  /** Deliver cleanup ownership synchronously during apply, before discovery. */
  onMount(mount: WorkspaceSkillMount): void
}

/**
 * Register an initially hidden provider in this plugin's scope.
 * @param ctx - owning context; optional fs determines local/remote access.
 * @param config - pinned root and name, plus the controller's mount callback.
 */
export function apply(ctx: Context, config: Config): void {
  const lifecycle = new AbortController()
  const pending = new Set<Promise<unknown>>()
  let enabled = false
  let closing: Promise<void> | undefined
  let delegate!: FileSystemSkillProvider
  let invalidate!: () => void
  const isVisible = (options: SkillLookupOptions) => enabled && !lifecycle.signal.aborted && config.supportsCwd?.(options.cwd) !== false

  function read<T>(operation: (signal: AbortSignal) => Promise<T>, options: SkillLookupOptions): Promise<T> {
    const signal = options.signal === undefined ? lifecycle.signal : AbortSignal.any([lifecycle.signal, options.signal])
    const task = abortable(() => operation(signal), signal)
    pending.add(task)
    void task.then(() => pending.delete(task), () => pending.delete(task))
    return task
  }

  function candidates(options: SkillLookupOptions): Promise<SkillProviderObservation> {
    return read(async signal => {
      const output = await delegate.list({ ...options, signal })
      const observation = 'candidates' in output ? output : { candidates: output, complete: true }
      return { candidates: observation.candidates.filter(item => item.name === config.skillName), complete: observation.complete }
    }, options)
  }

  const unregister = ctx.skills.registerProvider(control => {
    invalidate = control.invalidate
    delegate = new FileSystemSkillProvider(ctx, control, {
      includeDefaultRoots: false, customSkillDirs: [config.root], watch: false,
      providerName: config.providerName,
      // Explicit roots prevent even config-home resolution from consulting user settings.
      dshHome: config.root, agentsHome: config.root,
    })
    return {
      name: delegate.name,
      async list(options): Promise<SkillProviderObservation> {
        if (!isVisible(options)) return { candidates: [], complete: true }
        const result = await candidates(options)
        return isVisible(options) ? result : { candidates: [], complete: false }
      },
      async get(candidate: SkillCandidate, options): Promise<SkillDefinition | undefined> {
        if (!isVisible(options)) return undefined
        const result = await read(signal => delegate.get(candidate, { ...options, signal }), options)
        return isVisible(options) && result?.name === config.skillName ? result : undefined
      },
    }
  })
  const mount: WorkspaceSkillMount = {
    name: config.providerName,
    suspend() { if (enabled) { enabled = false; invalidate() } },
    enable() { if (!enabled && !lifecycle.signal.aborted) { enabled = true; invalidate() } },
    async probe(options) {
      const output = await candidates(options)
      if (!output.complete || output.candidates.length !== 1) return false
      const candidate = output.candidates[0]!
      const loaded = await read(signal => delegate.get(candidate, { ...options, signal }), options)
      return loaded?.name === config.skillName && loaded.provider === config.providerName
    },
    close() {
      if (closing !== undefined) return closing
      enabled = false
      lifecycle.abort(new Error('Workspace Skill provider disposed'))
      // Capture the explicit disposal result before registration abort invokes the delegate's listener.
      const disposal = delegate.dispose()
      unregister()
      closing = (async () => {
        const results = await Promise.allSettled([...pending, disposal])
        const result = results[results.length - 1]!
        if (result.status === 'rejected') throw result.reason
      })()
      return closing
    },
  }
  ctx.effect(() => () => mount.close(), 'bailian-workspace-skill-provider.shutdown')
  config.onMount(mount)
}

/**
 * Bound an owned read even if its borrowed filesystem provider ignores cancellation.
 * @param operation - deferred read, never invoked after cancellation.
 * @param signal - combined lookup and registration lifetime.
 * @returns the read result, or rejects with cancellation; late read failures are observed.
 */
export function abortable<T>(operation: () => Promise<T>, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted()
  return new Promise<T>((resolve, reject) => {
    const abort = (): void => { signal.removeEventListener('abort', abort); reject(signal.reason) }
    signal.addEventListener('abort', abort, { once: true })
    void Promise.resolve().then(() => { signal.throwIfAborted(); return operation() }).then(
      value => { signal.removeEventListener('abort', abort); resolve(value) },
      error => { signal.removeEventListener('abort', abort); reject(error) },
    )
  })
}
