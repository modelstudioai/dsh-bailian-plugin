import type { Item } from './agents-api.ts'

export const cloudTraceEvent = 'plugin:bailian-agentstudio/trace'
export type TraceTool = {
  kind: 'tool'
  id: string
  name: string
  args: string
  output?: string
  error?: string
  settled: boolean
}
export type TraceEntry = (TraceTool | { kind: 'reasoning'; id: string; text: string; delta: boolean }) & {
  order?: number
}
export type TraceRecord = TraceEntry & {
  turn: number
  step: number
  /** Source position retained when moving an older assistant block into the trace. */
  archived?: { seq: number; time: number }
}

export function readText(parts: Item['summary'], type: string, separator = ''): string {
  if (!Array.isArray(parts)) return ''
  return parts.flatMap(part => part?.type === type && typeof part.text === 'string' ? [part.text] : []).join(separator)
}

function jsonText(value: unknown): string {
  return typeof value === 'string' ? value : JSON.stringify(value ?? null, null, 2)
}

export class CloudTrace {
  private readonly calls = new Map<string, Item>()
  private readonly results = new Map<string, Item>()
  private readonly published = new Map<string, string>()
  private readonly pendingReasoning = new Map<string, string>()
  private readonly reasoning = new Set<string>()
  private readonly positions = new Map<string, number>()

  constructor(private readonly publish: (entry: TraceEntry) => void) {}

  delta(id: string, text: string, order?: number) {
    if (order !== undefined) this.positions.set(id, order)
    if (!this.reasoning.has(id)) this.pendingReasoning.set(id, (this.pendingReasoning.get(id) ?? '') + text)
  }

  flush() {
    for (const [id, text] of this.pendingReasoning) {
      if (text) this.publish(this.positioned({ kind: 'reasoning', id, text, delta: true }))
    }
    this.pendingReasoning.clear()
  }

  item(item: Item, done: boolean, order?: number) {
    if (order !== undefined) this.positions.set(item.id, order)
    if (item.type === 'reasoning') {
      if (!done) return
      const text = readText(item.summary, 'summary_text', '\n\n')
      if (text.trim()) {
        this.pendingReasoning.delete(item.id)
        this.reasoning.add(item.id)
        this.record({ kind: 'reasoning', id: item.id, text, delta: false })
      }
      return
    }
    if (item.type === 'function_call_output' && item.call_id) {
      if (!done && item.status !== 'completed' && item.status !== 'failed' && item.status !== 'cancelled') return
      this.results.set(item.call_id, item)
      const call = this.calls.get(item.call_id)
      if (call) this.tool(call, true)
      return
    }
    if (!['function_call', 'mcp_call', 'web_search_call', 'command_execution'].includes(item.type)) return
    if (item.type === 'function_call' && item.call_id) this.calls.set(item.call_id, item)
    this.tool(item, done)
  }

  private tool(item: Item, done: boolean) {
    const result = item.type === 'function_call' && item.call_id ? this.results.get(item.call_id) : undefined
    const outcome = result ?? item
    const failed = outcome.status === 'failed' || outcome.status === 'cancelled' ? outcome.status : undefined
    const exit = typeof item.exit_code === 'number' && item.exit_code !== 0 ? `退出码 ${item.exit_code}` : undefined
    const error = outcome.error || exit || failed
    const waitingForOutput = item.type === 'function_call' && item.call_id && item.output == null
    const args = item.type === 'command_execution' ? { command: item.command, cwd: item.cwd } : item.arguments ?? item.action ?? {}
    this.record({
      kind: 'tool', id: item.id,
      name: [item.server_label, item.name].filter(Boolean).join(' / ') || item.type,
      args: jsonText(args),
      ...(outcome.output == null ? {} : { output: jsonText(outcome.output) }),
      ...(error ? { error } : {}),
      settled: Boolean(result || error) || (done && !waitingForOutput),
    })
  }

  private record(entry: TraceEntry) {
    entry = this.positioned(entry)
    const next = JSON.stringify(entry)
    if (this.published.get(entry.id) === next) return
    this.published.set(entry.id, next)
    this.publish(entry)
  }

  private positioned(entry: TraceEntry): TraceEntry {
    const order = this.positions.get(entry.id)
    return order === undefined ? entry : { ...entry, order }
  }
}
