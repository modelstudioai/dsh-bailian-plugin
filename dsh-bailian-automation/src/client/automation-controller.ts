import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import {
  type AutomationCode, type AutomationConnectionView, type AutomationId,
  type AutomationResult, type CreateCloudTask, type Deployment, type DeploymentAction,
  type NativeAgent, type NativeEnvironment, type NativeEvent, type NativePage, type NativeRun, type TaskFields, type TaskListQuery,
} from '../automation-types.ts'

/** The Host automation service's business surface, already unwrapped from the transport envelope. */
export interface AutomationRemote {
  connection(): Promise<AutomationResult<AutomationConnectionView>>
  tasks(page: string, query: TaskListQuery, token: string): Promise<AutomationResult<NativePage<Deployment>>>
  agents(page: string): Promise<AutomationResult<NativePage<NativeAgent>>>
  environments(page: string): Promise<AutomationResult<NativePage<NativeEnvironment>>>
  detail(id: AutomationId): Promise<AutomationResult<Deployment>>
  create(input: CreateCloudTask): Promise<AutomationResult<Deployment>>
  update(id: AutomationId, revision: string, fields: TaskFields): Promise<AutomationResult<Deployment>>
  action(id: AutomationId, action: DeploymentAction): Promise<AutomationResult<Deployment>>
  run(id: AutomationId): Promise<AutomationResult<NativeRun>>
  runs(id: AutomationId, page: string): Promise<AutomationResult<NativePage<NativeRun>>>
  runDetail(id: AutomationId): Promise<AutomationResult<NativeRun>>
  events(sessionId: AutomationId, page: string): Promise<AutomationResult<NativePage<NativeEvent>>>
}
export interface AutomationView {
  connection: AutomationConnectionView | null; loading: boolean; error: AutomationCode | null; busy: boolean
  tasks: NativePage<Deployment>; agents: NativePage<NativeAgent>; environments: NativePage<NativeEnvironment>
  taskPage: number; taskPageLoading: boolean
  selected: Deployment | null; runs: NativePage<NativeRun>; run: NativeRun | null; events: NativePage<NativeEvent>
  runsLoading: boolean; eventsLoading: boolean
}
const empty = <T>(): NativePage<T> => ({ data: [], next_page: null })
const defaultTaskQuery: TaskListQuery = { keyword: '', status: 'active' }
function initial(): AutomationView {
  return { connection: null, loading: true, error: null, busy: false, tasks: empty(), taskPage: 1, taskPageLoading: false, agents: empty(), environments: empty(),
    selected: null, runs: empty(), run: null, events: empty(), runsLoading: false, eventsLoading: false }
}
class ClientFailure extends Error { constructor(readonly code: AutomationCode) { super(code) } }
function value<T>(result: AutomationResult<T>): T { if (!result.ok) throw new ClientFailure(result.code); return result.value }
function code(error: unknown): AutomationCode { return error instanceof ClientFailure ? error.code : 'transport' }
function append<T extends { id: AutomationId }>(previous: NativePage<T>, next: NativePage<T>): NativePage<T> {
  if (next.next_page && next.next_page === previous.next_page) throw new ClientFailure('invalid-response')
  return { data: [...new Map([...previous.data, ...next.data].map(row => [row.id, row])).values()], next_page: next.next_page }
}

/** Shared object-layer controller with one polling lease per visible source. */
export class AutomationController {
  private readonly state = createSnapshotStore<AutomationView>(initial())
  readonly notices = createSnapshotStore<{ sequence: number; code: AutomationCode | null } | null>(null)
  readonly view = {
    getSnapshot: () => this.state.getSnapshot(),
    subscribe: (listener: () => void): (() => void) => {
      const dispose = this.state.subscribe(listener)
      if (++this.readers === 1) void this.refresh()
      return () => { dispose(); if (--this.readers === 0) { clearTimeout(this.timer); ++this.generation } }
    },
  }
  private readers = 0
  private generation = 0
  private connectionGeneration = 0
  private disposed = false
  private timer?: ReturnType<typeof setTimeout>
  private reading: number | null = null
  private actionBusy = false
  private sequence = 0
  private pages = { runs: 1, events: 1 }
  private taskQuery = defaultTaskQuery
  private taskCursors = ['']
  private paging: number | null = null
  constructor(private readonly remote: AutomationRemote) {}
  private current(generation: number): boolean { return !this.disposed && generation === this.generation }
  /** Invalidate old workspace responses and drafts on connection changes. */
  reset(): void {
    ++this.generation
    ++this.connectionGeneration
    this.pages = { runs: 1, events: 1 }
    this.taskQuery = defaultTaskQuery
    this.taskCursors = ['']
    clearTimeout(this.timer)
    this.notices.set(null)
    this.state.set(initial())
    if (this.readers) void this.refresh()
  }
  private async loaded<T extends { id: AutomationId }>(count: number, fetchPage: (cursor: string) => Promise<AutomationResult<NativePage<T>>>): Promise<NativePage<T>> {
    let page = value(await fetchPage(''))
    const visited = new Set<string>()
    for (let i = 1; i < count && page.next_page; i++) {
      if (visited.has(page.next_page)) throw new ClientFailure('invalid-response')
      visited.add(page.next_page)
      page = append(page, value(await fetchPage(page.next_page)))
    }
    return page
  }
  /** Refresh cloud state only; no missed task is executed by this controller. */
  async refresh(): Promise<void> {
    const generation = this.generation
    if (this.disposed || !this.readers || this.reading === generation || this.paging === generation) return
    this.reading = generation
    clearTimeout(this.timer)
    try {
      const connection = value(await this.remote.connection())
      if (!this.current(generation)) return
      const before = this.state.getSnapshot()
      if (before.connection && before.connection.token !== connection.token) { this.reset(); return }
      this.state.update(state => { state.connection = connection })
      if (connection.configured) {
        const currentPage = this.state.getSnapshot().taskPage
        let index = currentPage - 1
        let response = await this.remote.tasks(this.taskCursors[index], this.taskQuery, connection.token)
        if (!this.current(generation)) return
        while (index > 0 && (response.ok ? response.value.data.length === 0 : response.code === 'not-found')) {
          response = await this.remote.tasks(this.taskCursors[--index], this.taskQuery, connection.token)
          if (!this.current(generation)) return
        }
        const page = value(response)
        if (!this.current(generation)) return
        this.taskCursors.length = index + 1
        this.state.update(state => { state.tasks = page; state.taskPage = index + 1; state.taskPageLoading = false })
        const selected = this.state.getSnapshot().selected
        if (selected) {
          const [detail, history] = await Promise.all([this.remote.detail(selected.id),
            this.loaded(this.pages.runs, cursor => this.remote.runs(selected.id, cursor))])
          if (!this.current(generation) || this.state.getSnapshot().selected?.id !== selected.id) return
          const task = value(detail)
          this.state.update(state => { state.selected = task; state.runs = history; state.runsLoading = false })
          const run = this.state.getSnapshot().run
          if (run) {
            const refreshed = value(await this.remote.runDetail(run.id))
            if (!this.current(generation) || this.state.getSnapshot().run?.id !== run.id) return
            this.state.update(state => { state.run = refreshed })
            if (refreshed.session_id) {
              const session = refreshed.session_id
              const events = await this.loaded(this.pages.events, cursor => this.remote.events(session, cursor))
              if (this.current(generation) && this.state.getSnapshot().run?.id === run.id) this.state.update(state => { state.events = events; state.eventsLoading = false })
            }
          }
        }
      }
      if (this.current(generation)) this.state.update(state => { state.error = null; state.loading = false; state.taskPageLoading = false })
    } catch (error) {
      if (this.current(generation)) this.state.update(state => {
        state.error = code(error); state.loading = false; state.taskPageLoading = false; state.runsLoading = false; state.eventsLoading = false
      })
    } finally {
      if (this.reading === generation) this.reading = null
      if (this.current(generation) && this.readers) {
        const state = this.state.getSnapshot()
        if (state.connection && state.error !== 'auth' && state.error !== 'permission') {
          this.timer = setTimeout(() => { void this.refresh() }, state.connection.pollIntervalMs)
        }
      }
    }
  }
  /** Read additional pages or a selection, retaining current content on failure. */
  private async read(operation: () => Promise<void>): Promise<void> {
    const connection = this.state.getSnapshot().connection
    if (!connection?.configured || this.disposed) return
    const generation = this.generation
    try { await operation(); if (this.current(generation)) this.state.update(state => { state.error = null }) }
    catch (error) { if (this.current(generation)) this.state.update(state => { state.error = code(error) }) }
  }
  /** Populate Agent and Environment choices without creating resources. */
  async choices(): Promise<void> {
    const generation = this.generation
    await this.read(async () => {
      const [agents, environments] = await Promise.all([this.remote.agents(''), this.remote.environments('')])
      const a = value(agents)
      if (this.current(generation)) this.state.update(state => { state.agents = a })
      const e = value(environments)
      if (this.current(generation)) this.state.update(state => { state.environments = e })
    })
  }
  /** Apply a workspace-wide filter and discard cursors from the previous query. */
  filterTasks(query: TaskListQuery, token: string): void {
    if (this.state.getSnapshot().connection?.token !== token) return
    if (this.taskQuery.keyword === query.keyword && this.taskQuery.status === query.status) return
    this.taskQuery = query
    this.taskCursors = ['']
    ++this.generation
    this.state.update(state => { state.tasks = empty(); state.taskPage = 1; state.taskPageLoading = true; state.error = null })
    void this.refresh()
  }

  /** Move one page using the server's opaque cursor and the known previous cursors. */
  async turnTaskPage(direction: -1 | 1): Promise<void> {
    const before = this.state.getSnapshot()
    const { connection } = before
    if (!connection?.configured || before.taskPageLoading || before.busy || before.selected) return
    const index = before.taskPage - 1 + direction
    const cursor = direction === -1 ? this.taskCursors[index] : before.tasks.next_page
    if (cursor == null) return
    const generation = ++this.generation
    this.paging = generation
    clearTimeout(this.timer)
    this.state.update(state => { state.taskPageLoading = true; state.error = null })
    try {
      await this.read(async () => {
        if (direction === 1 && this.taskCursors.includes(cursor)) throw new ClientFailure('invalid-response')
        const page = value(await this.remote.tasks(cursor, this.taskQuery, connection.token))
        if (!this.current(generation)) return
        if (direction === 1 && !page.data.length) {
          this.state.update(state => { state.tasks = { ...state.tasks, next_page: null } })
          return
        }
        this.taskCursors = [...this.taskCursors.slice(0, index), cursor]
        this.state.update(state => { state.tasks = page; state.taskPage = index + 1 })
      })
    } finally {
      if (this.paging === generation) this.paging = null
      if (this.current(generation)) {
        this.state.update(state => { state.taskPageLoading = false })
        if (this.readers) this.timer = setTimeout(() => { void this.refresh() }, connection.pollIntervalMs)
      }
    }
  }
  /** Load an explicit next page of the displayed collection. */
  async more(kind: 'agents' | 'environments' | 'runs' | 'events'): Promise<void> {
    if (this.reading === this.generation || this.paging === this.generation) return
    const generation = this.generation
    this.paging = generation
    clearTimeout(this.timer)
    try {
    await this.read(async () => {
      const before = this.state.getSnapshot()
      const cursor = before[kind].next_page
      if (!cursor) return
      if (kind === 'agents') {
        const next = value(await this.remote.agents(cursor))
        if (this.current(generation)) this.state.update(state => { state.agents = append(state.agents, next) })
      } else if (kind === 'environments') {
        const next = value(await this.remote.environments(cursor))
        if (this.current(generation)) this.state.update(state => { state.environments = append(state.environments, next) })
      } else if (kind === 'runs' && before.selected) {
        const next = value(await this.remote.runs(before.selected.id, cursor))
        if (this.current(generation) && this.state.getSnapshot().selected?.id === before.selected.id) {
          this.state.update(state => { state.runs = append(state.runs, next) }); ++this.pages.runs
        }
      } else if (kind === 'events' && before.run?.session_id) {
        const next = value(await this.remote.events(before.run.session_id, cursor))
        if (this.current(generation) && this.state.getSnapshot().run?.id === before.run.id) {
          this.state.update(state => { state.events = append(state.events, next) }); ++this.pages.events
        }
      }
    })
    } finally {
      if (this.paging === generation) this.paging = null
      const connection = this.state.getSnapshot().connection
      if (this.current(generation) && this.readers && connection) this.timer = setTimeout(() => { void this.refresh() }, connection.pollIntervalMs)
    }
  }
  /** Select a remote task without opening any Harness Session. */
  select(task: Deployment | null): void {
    ++this.generation
    this.pages.runs = 1
    this.pages.events = 1
    this.state.update(state => { state.selected = task; state.run = null; state.runs = empty(); state.events = empty(); state.runsLoading = !!task; state.eventsLoading = false })
    void this.refresh()
  }
  /** Drop the selected run without leaving the task or its loaded history. */
  closeRun(): void {
    this.pages.events = 1
    this.state.update(state => { state.run = null; state.events = empty(); state.eventsLoading = false })
  }
  /** Inspect one run's read-only native history. */
  async selectRun(run: NativeRun): Promise<void> {
    this.pages.events = 1
    this.state.update(state => { state.run = run; state.events = empty(); state.eventsLoading = !!run.session_id })
    if (!run.session_id) return
    const generation = this.generation
    const session = run.session_id
    await this.read(async () => {
      const page = value(await this.remote.events(session, ''))
      if (this.current(generation) && this.state.getSnapshot().run?.id === run.id) this.state.update(state => { state.events = page })
    })
    if (this.current(generation) && this.state.getSnapshot().run?.id === run.id) this.state.update(state => { state.eventsLoading = false })
  }
  private async mutate(operation: () => Promise<void>): Promise<boolean> {
    if (this.actionBusy || this.disposed) return false
    const connectionGeneration = this.connectionGeneration
    this.actionBusy = true
    this.state.update(state => { state.busy = true })
    try {
      await operation()
      if (this.disposed || connectionGeneration !== this.connectionGeneration) return false
      this.notices.set({ sequence: ++this.sequence, code: null })
      return true
    } catch (error) {
      if (!this.disposed && connectionGeneration === this.connectionGeneration) {
        this.notices.set({ sequence: ++this.sequence, code: code(error) })
      }
      return false
    } finally {
      this.actionBusy = false
      if (!this.disposed) this.state.update(state => { state.busy = false })
      void this.refresh()
    }
  }
  create(input: CreateCloudTask): Promise<boolean> { return this.mutate(async () => { value(await this.remote.create(input)) }) }
  update(task: Deployment, fields: TaskFields): Promise<boolean> {
    return this.mutate(async () => { value(await this.remote.update(task.id, task.updated_at, fields)) })
  }
  action(task: Deployment, action: DeploymentAction): Promise<boolean> {
    return this.mutate(async () => { value(await this.remote.action(task.id, action)) })
  }
  run(task: Deployment): Promise<boolean> { return this.mutate(async () => { value(await this.remote.run(task.id)) }) }
  dismiss(): void { this.notices.set(null) }
  /** Release polling and invalidate pending asynchronous reads. */
  dispose(): void { this.disposed = true; ++this.generation; clearTimeout(this.timer) }
}
