import { randomUUID } from 'node:crypto'
import { Service, type Context } from '@deepseek-ai/cordis'
import { Remote, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { createTaskSchema, taskFieldsSchema, taskListQuerySchema, automationIdSchema, taskText, maxTaskUploadBytes,
  type AutomationId, type AutomationResult, type AutomationConnectionView, type NativePage,
  type Deployment, type NativeAgent, type NativeEnvironment, type NativeEvent,
  type NativeRun, type CreateCloudTask, type TaskFields, type DeploymentAction, type AutomationArtifacts, type TaskFile, type TaskListQuery } from '../automation-types.ts'
import { AutomationApi, AutomationError } from './automation-api.ts'
import type { bailianAccount } from '../../../shared/src/account.ts'
import { ResultDelivery } from './result-delivery.ts'

/** Manages AgentStudio deployments using the profile's shared credentials. */
export class BailianAutomation extends TypertRemoteService {
  static inject = ['workspaceRegistry', 'sessionController', 'storageDomain']
  private readonly lifetime = new AbortController()
  private readonly delivery: ResultDelivery
  private readonly operations = new Set<Promise<unknown>>()
  private mutating = false
  constructor(ctx: Context, private readonly account: ReturnType<typeof bailianAccount>) {
    super(ctx, 'bailianAutomation')
    this.delivery = new ResultDelivery(ctx, () => this.account.apiHost.get(), () => this.api(), this.lifetime.signal)
  }
  async [Service.init](): Promise<void> {
    await this.delivery.start()
    this.ctx.effect(() => async () => {
      this.lifetime.abort()
      await Promise.allSettled([...this.operations])
      await this.delivery.stop()
    })
  }
  private async result<T>(operation: () => Promise<T>, mutate = false): Promise<AutomationResult<T>> {
    if (mutate && this.mutating) return { ok: false, code: 'busy' }
    if (mutate) this.mutating = true
    const pending = Promise.resolve().then(() => { this.lifetime.signal.throwIfAborted(); return operation() })
    this.operations.add(pending)
    try { return { ok: true, value: await pending } }
    catch (error) {
      return { ok: false, code: error instanceof AutomationError ? (error.uncertain ? 'unconfirmed' : error.code) : 'transport' }
    } finally { this.operations.delete(pending); if (mutate) this.mutating = false }
  }
  /** Build one transport per call from the live settings; an unconfigured
   * workspace reads as `configuration`, never a transport error. */
  private api(): AutomationApi {
    const origin = this.account.apiHost.get()
    if (!origin) throw new AutomationError('configuration')
    return new AutomationApi({ baseURL: origin + '/api/v1/agentstudio', requestTimeoutMs: this.account.requestTimeout }, async () => {
      const key = await this.account.apiKey.get()
      if (origin !== this.account.apiHost.get()) throw new AutomationError('conflict')
      return key
    })
  }
  private checkWorkspace(token: string): void {
    if (!token || token !== this.account.apiHost.get()) throw new AutomationError('conflict')
  }
  private id(value: string): AutomationId {
    const parsed = automationIdSchema.safeParse(value)
    if (!parsed.success) throw new AutomationError('request')
    return parsed.data
  }
  /** Read connection metadata; no secret leaves the Host. */
  @Remote
  async connection(): Promise<AutomationResult<AutomationConnectionView>> {
    return this.result(async () => {
      const origin = this.account.apiHost.get()
      const key = origin && await this.account.apiKey.get()
      if (origin !== this.account.apiHost.get()) throw new AutomationError('conflict')
      return { token: origin ?? '', configured: !!key?.trim(), pollIntervalMs: 10_000 }
    })
  }
  /** List cloud tasks, independently of the Host task store. */
  @Remote
  async tasks(page: string, query?: TaskListQuery, token?: string): Promise<AutomationResult<NativePage<Deployment>>> {
    return this.result(() => {
      if (query === undefined) return this.api().catalog(page, this.lifetime.signal)
      this.checkWorkspace(token ?? '')
      const parsed = taskListQuerySchema.safeParse(query)
      if (!parsed.success) throw new AutomationError('request')
      return this.api().taskList(page, parsed.data, this.lifetime.signal)
    })
  }
  /** Discover saved native Agents for task creation. */
  @Remote
  async agents(page: string): Promise<AutomationResult<NativePage<NativeAgent>>> {
    return this.result(() => this.api().agents(page, this.lifetime.signal))
  }
  /** Discover optional existing cloud environments. */
  @Remote
  async environments(page: string): Promise<AutomationResult<NativePage<NativeEnvironment>>> {
    return this.result(() => this.api().environments(page, this.lifetime.signal))
  }
  /** Read task details. */
  @Remote
  async detail(id: string): Promise<AutomationResult<Deployment>> {
    return this.result(() => this.api().detail(this.id(id), this.lifetime.signal))
  }
  /** Create one scheduled task with a pinned native Agent version and a durable metadata marker. */
  @Remote
  async create(token: string, input: CreateCloudTask): Promise<AutomationResult<Deployment>> {
    return this.result(() => {
      this.checkWorkspace(token)
      const parsed = createTaskSchema.safeParse(input)
      if (!parsed.success) throw new AutomationError('request')
      return this.createTask(parsed.data)
    }, true)
  }
  private async createTask(input: CreateCloudTask): Promise<Deployment> {
    const api = this.api()
    const agent = await api.agent(input.agentId, input.version, this.lifetime.signal)
    if (agent.id !== input.agentId || agent.version !== input.version) throw new AutomationError('conflict')
    return api.create({
      name: input.name, agent: { id: agent.id, version: agent.version },
      ...(input.environmentId ? { environment_id: input.environmentId } : {}),
      initial_events: [{ type: 'message', role: 'user', content: [{ type: 'text', text: input.prompt }] }],
      ...(input.addedFiles?.length ? { resources: input.addedFiles } : {}),
      schedule: { type: 'cron', expression: input.expression, timezone: input.timezone },
      metadata: { dsh_operation_id: randomUUID() },
    }, this.lifetime.signal)
  }
  /** Edit supported task fields with stale-edit detection and preserved pinned references. */
  @Remote
  async update(token: string, id: string, revision: string, fields: TaskFields): Promise<AutomationResult<Deployment>> {
    return this.result(() => {
      this.checkWorkspace(token)
      const parsed = taskFieldsSchema.safeParse(fields)
      if (!parsed.success) throw new AutomationError('request')
      return this.updateTask(this.id(id), revision, parsed.data)
    }, true)
  }
  private async updateTask(id: AutomationId, revision: string, fields: TaskFields): Promise<Deployment> {
    const api = this.api()
    const task = await api.detail(id, this.lifetime.signal)
    if (task.updated_at !== revision) throw new AutomationError('conflict')
    if (taskText(task) === null || (task.schedule && task.schedule.type !== 'cron')) throw new AutomationError('unsupported')
    const known = new Set(['id', 'type', 'name', 'description', 'agent', 'environment_id', 'schedule', 'initial_events',
      'resources', 'vault_ids', 'environment_variables', 'metadata', 'status', 'paused_reason', 'archived_at', 'created_at', 'updated_at', 'request_id'])
    if (Object.keys(task).some(key => !known.has(key))) throw new AutomationError('unsupported')
    const removed = new Set<string>(fields.removedFileIds)
    const resources = (task.resources ?? []).filter(resource => resource.type !== 'file' || typeof resource.file_id !== 'string' || !removed.has(resource.file_id))
    const paths = new Set(resources.map(resource => resource.mount_path))
    for (const file of fields.addedFiles ?? []) {
      if (paths.has(file.mount_path)) throw new AutomationError('conflict')
      paths.add(file.mount_path)
      resources.push(file)
    }
    return api.update(id, {
      name: fields.name, description: task.description ?? '', agent: task.agent,
      environment_id: task.environment_id ?? null, schedule: { type: 'cron', expression: fields.expression, timezone: fields.timezone },
      initial_events: [{ type: 'message', role: 'user', content: [{ type: 'text', text: fields.prompt }] }],
      resources, vault_ids: task.vault_ids ?? [], metadata: task.metadata ?? {},
      ...(task.environment_variables ? { environment_variables: task.environment_variables } : {}),
    }, this.lifetime.signal)
  }
  /** Pause, resume or archive a task; existing runs remain cloud-owned. */
  @Remote
  async action(token: string, id: string, action: DeploymentAction): Promise<AutomationResult<Deployment>> {
    return this.result(() => {
      this.checkWorkspace(token)
      if (!['pause', 'unpause', 'archive'].includes(action)) throw new AutomationError('request')
      return this.api().action(this.id(id), action, this.lifetime.signal)
    }, true)
  }
  /** Trigger one run without automatically repeating uncertain submissions. */
  @Remote
  async run(token: string, id: string): Promise<AutomationResult<NativeRun>> {
    return this.result(() => {
      this.checkWorkspace(token)
      return this.api().run(this.id(id), this.lifetime.signal)
    }, true)
  }
  /** List run history without activating a local Session. */
  @Remote
  async runs(id: string, page: string): Promise<AutomationResult<NativePage<NativeRun>>> {
    return this.result(() => this.api().runs(this.id(id), page, this.lifetime.signal))
  }
  /** Refresh a selected run even after it leaves the loaded history pages. */
  @Remote
  async runDetail(id: string): Promise<AutomationResult<NativeRun>> {
    return this.result(() => this.api().runDetail(this.id(id), this.lifetime.signal))
  }
  /** Read inert native Event results for a run's Session. */
  @Remote
  async events(sessionId: string, page: string): Promise<AutomationResult<NativePage<NativeEvent>>> {
    return this.result(() => this.api().events(this.id(sessionId), page, this.lifetime.signal))
  }
  @Remote
  async resultDestination(token: string, taskId: string) {
    return this.result(async () => {
      this.checkWorkspace(token)
      return this.delivery.destination(token, this.id(taskId))
    })
  }
  @Remote
  async selectResultDestination(token: string, taskId: string, workspaceId: string) {
    return this.result(async () => {
      this.checkWorkspace(token)
      const id = this.id(taskId)
      if (workspaceId) await this.api().detail(id, this.lifetime.signal)
      this.checkWorkspace(token)
      await this.delivery.select(token, id, workspaceId)
      return this.delivery.destination(token, id)
    }, true)
  }
  @Remote
  async uploadTaskFile(token: string, filename: string, base64: string): Promise<AutomationResult<TaskFile>> {
    return this.result(() => {
      this.checkWorkspace(token)
      if (typeof filename !== 'string' || !/^[^/\\\x00-\x1f\x7f]{1,240}$/.test(filename) || filename === '.' || filename === '..'
        || typeof base64 !== 'string' || base64.length > Math.ceil(maxTaskUploadBytes / 3) * 4
        || !/^[A-Za-z0-9+/]*={0,2}$/.test(base64)) throw new AutomationError('request')
      const bytes = Buffer.from(base64, 'base64')
      if (bytes.length > maxTaskUploadBytes || bytes.toString('base64') !== base64) throw new AutomationError('request')
      return this.api().uploadTaskFile(filename, bytes, this.lifetime.signal)
    })
  }
  /** Retrieve published artifacts for the selected session in the current workspace. */
  @Remote
  async artifacts(token: string, sessionId: string): Promise<AutomationResult<AutomationArtifacts>> {
    return this.result(() => {
      this.checkWorkspace(token)
      return this.api().artifacts(this.id(sessionId), this.lifetime.signal)
    })
  }
  /** Download a published artifact using the workspace credentials held by the Host. */
  @Remote
  async downloadArtifact(token: string, sessionId: string, id: string): Promise<AutomationResult<{ base64: string; filename: string }>> {
    return this.result(() => {
      this.checkWorkspace(token)
      return this.api().downloadArtifact(this.id(sessionId), this.id(id), this.lifetime.signal)
    })
  }

  @Remote({ resources: { session: (sessionId: SessionId) => sessionId } })
  hasDeliveredArtifacts(sessionId: SessionId): boolean {
    return this.delivery.hasArtifactSource(sessionId, this.account.apiHost.get())
  }

  private async withDeliveredArtifacts<T>(sessionId: SessionId, signal: AbortSignal,
    load: (api: AutomationApi, sourceId: AutomationId, signal: AbortSignal) => Promise<T>): Promise<T> {
    const api = this.api()
    const active = AbortSignal.any([signal, this.lifetime.signal])
    const source = await this.delivery.artifactSource(sessionId, api, active)
    if (!source) throw new AutomationError('not-found')
    this.checkWorkspace(source.origin)
    const result = await load(api, source.sessionId, active)
    this.checkWorkspace(source.origin)
    return result
  }

  @Remote({ resources: { session: (sessionId: SessionId) => sessionId } })
  deliveredArtifacts(sessionId: SessionId, signal: AbortSignal): Promise<AutomationResult<AutomationArtifacts>> {
    return this.result(() => this.withDeliveredArtifacts(sessionId, signal,
      (api, sourceId, signal) => api.artifacts(sourceId, signal)))
  }

  @Remote({ resources: { session: (sessionId: SessionId) => sessionId } })
  downloadDeliveredArtifact(sessionId: SessionId, id: string, signal: AbortSignal): Promise<AutomationResult<{ base64: string; filename: string }>> {
    return this.result(() => this.withDeliveredArtifacts(sessionId, signal,
      (api, sourceId, signal) => api.downloadArtifact(sourceId, this.id(id), signal)))
  }
}
