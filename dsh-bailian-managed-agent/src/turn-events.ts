import type { StreamChunk } from '@deepseek-ai/dsh-llm'
import type { AgentEvent, AgentsApi } from './agents-api.ts'
import { CloudTrace, type TraceEntry } from './trace.ts'

export const isFinalMessage = (phase?: string | null) => !phase || phase === 'final_answer'
export type OutputDelta = { id: string; type: 'text' | 'reasoning'; text: string }

export class TurnEvents {
  private readonly controller = new AbortController()
  private readonly queued = new Map<string, AgentEvent[]>()
  private readonly eventIds = new Set<string>()
  private readonly messages = new Map<string, boolean>()
  private readonly pendingText = new Map<string, string>()
  private readonly summaryParts = new Map<string, number>()
  private activeTurn?: string
  private revision = 0
  private wake?: () => void
  error?: unknown
  readonly trace?: CloudTrace

  constructor(private readonly cloud: boolean, publish?: (entry: TraceEntry) => void) {
    if (publish) this.trace = new CloudTrace(publish)
  }

  signal(signal: AbortSignal) { return AbortSignal.any([signal, this.controller.signal]) }
  stop() { this.controller.abort() }

  select(turn: string) {
    if (this.activeTurn && this.activeTurn !== turn) throw new Error('云端轮次已改变')
    this.activeTurn = turn
    for (const id of this.queued.keys()) if (id !== turn) this.queued.delete(id)
  }

  async subscribe(api: AgentsApi, session: string, signal: AbortSignal, baseline?: string) {
    const events = await api.events(session, signal).catch(() => undefined)
    signal.throwIfAborted()
    if (events) this.observe(events, session, baseline)
  }

  observe(events: AsyncIterable<AgentEvent>, session: string, baseline?: string) {
    void (async () => {
      for await (const event of events) {
        if (this.controller.signal.aborted) break
        const turn = event.turn_id ?? event.turn?.id ?? event.item?.turn_id
        if (!turn || turn === baseline || (event.session_id != null && event.session_id !== session)
          || event.turn?.subagent_id || (this.activeTurn && turn !== this.activeTurn)) continue
        if (event.event_id) {
          if (this.eventIds.has(event.event_id)) continue
          this.eventIds.add(event.event_id)
        }
        // A lifecycle event can identify the root before the turns endpoint sees it.
        if (event.turn && event.type.startsWith('agent.session.turn.') && (event.turn.id == null || event.turn.id === turn)) this.select(turn)
        const queue = this.queued.get(turn) ?? []
        if (!queue.length) this.queued.set(turn, queue)
        queue.push(event)
        this.notify()
      }
    })().catch(() => {})
  }

  private notify() {
    this.revision++
    this.wake?.()
  }

  // Keep forwarding available events while an independent HTTP request or poll delay is pending.
  async *until<T>(operation: Promise<T>, flush: () => Iterable<StreamChunk>, signal: AbortSignal): AsyncGenerator<StreamChunk, T> {
    let result: { value: T } | { error: unknown } | undefined
    void operation.then(value => { result = { value }; this.notify() }, error => { result = { error }; this.notify() })
    const onAbort = () => this.notify()
    signal.addEventListener('abort', onAbort, { once: true })
    try {
      for (;;) {
        signal.throwIfAborted()
        const revision = this.revision
        yield* flush()
        if (revision !== this.revision) continue
        if (result) {
          if ('error' in result) throw result.error
          return result.value
        }
        await new Promise<void>(resolve => { this.wake = resolve })
        this.wake = undefined
      }
    } finally {
      this.wake = undefined
      signal.removeEventListener('abort', onAbort)
    }
  }

  *drain(): Iterable<OutputDelta> {
    if (!this.activeTurn) return
    const events = this.queued.get(this.activeTurn)
    if (!events) return
    this.queued.delete(this.activeTurn)
    for (const event of events) {
      if (event.type === 'agent.session.turn.failed' || event.type === 'agent.session.turn.cancelled') {
        this.error = event.turn?.error
      }
      if (event.type === 'agent.session.turn.item.added' || event.type === 'agent.session.turn.item.done') {
        const item = event.item
        if (!item?.id) continue
        const done = event.type === 'agent.session.turn.item.done'
        if (item.type !== 'reasoning') this.trace?.flush()
        this.trace?.item(item, done, event.output_index)
        if (item.type === 'message' && item.role === 'assistant') {
          const allowed = !this.cloud || isFinalMessage(item.phase)
          this.messages.set(item.id, allowed)
          const text = this.pendingText.get(item.id)
          this.pendingText.delete(item.id)
          if (allowed && text) yield { id: item.id, type: 'text', text }
        }
        continue
      }
      const { item_id: id, delta } = event
      if (!id || typeof delta !== 'string' || !delta) continue
      if (event.type === 'agent.session.turn.reasoning_summary_text.delta') {
        const part = event.summary_index ?? 0
        const previous = this.summaryParts.get(id)
        this.summaryParts.set(id, part)
        const text = previous !== undefined && part > previous ? '\n\n' + delta : delta
        if (this.cloud) this.trace?.delta(id, text, event.output_index)
        else yield { id, type: 'reasoning', text }
      } else if (event.type === 'agent.session.turn.output_text.delta') {
        const allowed = this.messages.get(id)
        if (allowed === undefined) this.pendingText.set(id, (this.pendingText.get(id) ?? '') + delta)
        else if (allowed) {
          this.trace?.flush()
          yield { id, type: 'text', text: delta }
        }
      }
    }
    this.trace?.flush()
  }
}
