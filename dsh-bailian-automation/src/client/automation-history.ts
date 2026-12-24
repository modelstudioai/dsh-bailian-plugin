import type { NativeEvent } from '../automation-types.ts'

const hidden = new Set(['reasoning', 'session_status', 'model_request_start', 'model_request_end'])

export function automationHistory(events: NativeEvent[]): { event: NativeEvent; output?: string }[] {
  const outputs = new Map(events.filter(event => event.tool?.output !== undefined).map(event => [event.tool!.callId, event.tool!.output]))
  const calls = new Set(events.filter(event => event.tool && event.tool.output === undefined).map(event => event.tool!.callId))
  return events.flatMap(event => {
    if (event.role === 'user' || hidden.has(event.type)) return []
    if (event.tool?.output !== undefined && calls.has(event.tool.callId)) return []
    return [{ event, output: event.tool && outputs.get(event.tool.callId) }]
  })
}
