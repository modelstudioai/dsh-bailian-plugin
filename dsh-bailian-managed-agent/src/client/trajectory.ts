import type { Context } from '@deepseek-ai/cordis'
import type { SessionEventLike } from '@deepseek-ai/dsh-api-session-controller/client'
import type {
  AssistantBlock, AssistantMessageNode, ConversationMatch, ConversationNodeContext,
} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { TrajectoryConversationViewNode, TrajectorySnapshot } from '@deepseek-ai/dsh-client-ui-trajectory/client'
import type { ChatNode } from '@deepseek-ai/dsh-client-ui-chat/client'
import { PartialArguments } from '@deepseek-ai/dsh-util-values'
import { cloudTraceEvent, type TraceRecord, type TraceTool } from '../trace.ts'

type ToolRecord = TraceRecord & TraceTool
type ToolState = { record: ToolRecord; event: SessionEventLike }
type ProcessBlock = { block: AssistantBlock; seq: number; time: number; order?: number }
const processes = new WeakMap<AssistantMessageNode, { step: number; entries: readonly ProcessBlock[] }>()
const orderedSnapshots = new WeakMap<TrajectorySnapshot, TrajectorySnapshot>()

function read(event: SessionEventLike): TraceRecord | undefined {
  if (String(event.type) !== cloudTraceEvent || !('ignorable' in event) || event.ignorable !== true) return
  const data = event.data as Partial<TraceRecord> | null
  if (!data || !Number.isSafeInteger(data.turn) || !Number.isSafeInteger(data.step)
    || typeof data.id !== 'string' || !data.id) return
  if (data.archived !== undefined && (!Number.isSafeInteger(data.archived?.seq) || !Number.isSafeInteger(data.archived?.time))) return
  if (data.order !== undefined && (!Number.isSafeInteger(data.order) || data.order < 0)) return
  if (data.kind === 'reasoning' && typeof data.text === 'string' && typeof data.delta === 'boolean') return data as TraceRecord
  if (data.kind === 'tool' && typeof data.name === 'string' && typeof data.args === 'string'
    && typeof data.settled === 'boolean' && (data.output === undefined || typeof data.output === 'string')
    && (data.error === undefined || typeof data.error === 'string')) return data as ToolRecord
}

const callId = (data: ToolRecord) => `bailian:${data.turn}:${data.step}:${data.id}`

function contribution(
  context: ConversationNodeContext,
  data: TrajectoryConversationViewNode['data'],
): TrajectoryConversationViewNode | null {
  if (!context.start) return null
  return {
    target: 'trajectory', key: context.key, kind: context.kind, id: context.id,
    anchorSeq: read(context.start.event)?.archived?.seq ?? context.start.event.seq, location: context.start.location, data,
  }
}

function collect(
  previous: ReadonlyMap<string, ProcessBlock>,
  match: ConversationMatch,
): ReadonlyMap<string, ProcessBlock> {
  const record = read(match.event)
  if (!record) return previous
  const blocks = new Map(previous)
  const prior = previous.get(record.id)
  const block: AssistantBlock = record.kind === 'tool'
    ? { kind: 'tool-call', callId: callId(record), name: record.name, argsRaw: record.args }
    : { kind: 'reasoning', text: (record.delta && prior?.block.kind === 'reasoning' ? prior.block.text : '') + record.text }
  blocks.set(record.id, {
    block, seq: prior?.seq ?? match.event.seq, time: prior?.time ?? record.archived?.time ?? match.event.time,
    order: record.order ?? prior?.order,
  })
  return blocks
}

export function orderCloudTrajectory(snapshot: TrajectorySnapshot): TrajectorySnapshot {
  const cached = orderedSnapshots.get(snapshot)
  if (cached) return cached
  const cloudSteps = new Set<string>()
  const eventNodes = snapshot.eventNodes.flatMap(node => {
    const process = node.kind === 'assistant' ? processes.get(node) : undefined
    if (!process || node.kind !== 'assistant') return [node]
    cloudSteps.add(stepKey(node.turn, process.step))
    const ordered = process.entries.every(entry => entry.order !== undefined)
      ? [...process.entries].sort((left, right) => left.order! - right.order!)
      : process.entries
    const stages: ProcessBlock[][] = []
    for (const entry of ordered) {
      const stage = stages.at(-1)
      if (entry.block.kind === 'reasoning' || !stage) stages.push([entry])
      else stage.push(entry)
    }
    return stages.map((stage, index): AssistantMessageNode => ({
      ...node, seq: node.seq + index / (stages.length + 1),
      step: -1 - stage[0]!.seq, time: stage[0]!.time, blocks: stage.map(entry => entry.block),
    }))
  })
  if (!cloudSteps.size) {
    orderedSnapshots.set(snapshot, snapshot)
    return snapshot
  }
  // DSH adds the final assistant to its request group even if later groups
  // already exist. Keep inputs and prompt notices ahead of the cloud process
  // without letting them create the reply's group early.
  const eventLocations = new Map(snapshot.eventLocations)
  for (const [seq, location] of eventLocations) {
    if (location.kind === 'step' && cloudSteps.has(stepKey(location.turn.turn, location.step.step))) {
      eventLocations.set(seq, { kind: 'turn', turn: location.turn })
    }
  }
  const systemPrompts = [...snapshot.systemPrompts ?? []]
  const promptSeqs = new Set(systemPrompts.map(prompt => prompt.seq))
  const requests = snapshot.requests.map(request => {
    if (request.purpose !== 'assistant' || !cloudSteps.has(stepKey(request.turn, request.step))
      || request.promptChange === undefined) return request
    const { promptChange, ...rest } = request
    if (request.prompt && promptChange.kind !== 'tools' && !promptSeqs.has(promptChange.seq)) {
      const { seq, time, kind } = promptChange
      systemPrompts.push({
        seq, time, turn: request.turn, step: request.step, text: request.prompt.system, update: kind !== 'initial',
      })
      promptSeqs.add(seq)
    }
    return rest
  })
  // Before any visible reply delta, an empty partial keeps the request
  // placeholder from creating its group before the process.
  const active = snapshot.partial === null ? snapshot.requests.findLast(request =>
    request.purpose === 'assistant' && request.status === 'running'
      && cloudSteps.has(stepKey(request.turn, request.step))) : undefined
  const partial = active?.purpose === 'assistant'
    ? { turn: active.turn, step: active.step, blocks: [] } : snapshot.partial
  const result = { ...snapshot, eventLocations, eventNodes, partial, requests, systemPrompts }
  orderedSnapshots.set(snapshot, result)
  return result
}

const stepKey = (turn: number, step: number) => `${turn}:${step}`

function toolRoot(context: ConversationNodeContext, state: ToolState) {
  const start = context.start?.event ?? state.event
  const { record, event } = state
  const { name, args: argsRaw, error, output } = record
  const time = read(start)?.archived?.time ?? start.time
  const base = { callId: context.id, name, args: PartialArguments.fromText(argsRaw), subCalls: [] }
  return record.settled ? {
    ...base, kind: 'tool-result' as const, seq: event.seq, time: record.archived?.time ?? event.time, callTime: time,
    call: { name, argsRaw }, isError: error !== undefined,
    content: output === undefined ? [] : [{ type: 'text' as const, text: output }],
    ...(error === undefined ? {} : { error: { name: 'Bailian', code: 'BAILIAN_TOOL_ERROR', reason: error } }),
  } : {
    ...base, phase: 'start' as const, argsRaw, turn: record.turn, step: record.step, time,
  }
}

const toolMatch = { [cloudTraceEvent]: (event: SessionEventLike) => {
  const record = read(event)
  return record?.kind === 'tool' ? { id: callId(record), role: 'start' as const } : null
} }
const toolState = (match: ConversationMatch): ToolState => ({ record: read(match.event) as ToolRecord, event: match.event })

function chatPosition(context: ConversationNodeContext) {
  if (!context.start) return null
  const { event, location } = context.start
  const archived = read(event)?.archived
  return {
    target: 'chat' as const, key: context.key, id: context.id, location, visibility: 'visible' as const,
    // Older records were appended during migration. Their reserved source
    // sequence lies just before the original answer, with room for each item.
    anchorSeq: archived ? archived.seq + 1 - 1 / (Math.max(0, event.seq - archived.seq) + 2) : event.seq,
  }
}

export function mountCloudChatProcess(ctx: Context) {
  ctx.uiConversation.events.register({
    kind: 'bailian-chat-reasoning', target: 'chat',
    match: { [cloudTraceEvent]: event => {
      const record = read(event)
      return record?.kind === 'reasoning' ? { id: stepKey(record.turn, record.step) + ':' + record.id, role: 'start' } : null
    } },
    start: (_context, match) => collect(new Map(), match),
    update: (context, match) => collect(context.state as ReadonlyMap<string, ProcessBlock>, match),
    buildViewNode: (context): ChatNode<'assistant-step'> | null => {
      const start = context.start?.event
      const record = start && read(start)
      const position = chatPosition(context)
      const entry = record && (context.state as ReadonlyMap<string, ProcessBlock> | undefined)?.get(record.id)
      if (!position || !record || !entry || entry.block.kind !== 'reasoning' || !entry.block.text.trim()) return null
      const latest = context.matches.at(-1)?.event
      const current = latest && read(latest)
      const active = position.location.kind === 'step' && position.location.step.status === 'open'
      return {
        ...position, kind: 'assistant-step', data: {
          status: active && current?.kind === 'reasoning' && current.delta ? 'running' : 'settled',
          turn: record.turn, step: record.step, blocks: [entry.block], time: entry.time,
        },
      }
    },
  })
  ctx.uiConversation.events.register({
    kind: 'bailian-chat-tool', target: 'chat', match: toolMatch,
    start: (_context, match) => toolState(match),
    update: (_context, match) => toolState(match),
    buildViewNode: (context): ChatNode<'tool-call'> | null => {
      const position = chatPosition(context)
      const state = context.state as ToolState | undefined
      return position && state ? { ...position, kind: 'tool-call', data: { root: toolRoot(context, state) } } : null
    },
  })
}

export function mountCloudTrajectory(ctx: Context) {
  ctx.uiConversation.events.register({
    kind: 'bailian-cloud-process', target: 'trajectory',
    match: { [cloudTraceEvent]: event => {
      const record = read(event)
      return record ? { id: stepKey(record.turn, record.step), role: 'start' } : null
    } },
    start: (_context, match) => collect(new Map(), match),
    update: (context, match) => collect(context.state as ReadonlyMap<string, ProcessBlock>, match),
    buildViewNode: context => {
      const start = context.start?.event
      const record = start && read(start)
      const blocks = context.state as ReadonlyMap<string, ProcessBlock> | undefined
      if (!start || !record || !blocks?.size) return null
      const entries = [...blocks.values()]
      const node: AssistantMessageNode = {
        kind: 'assistant', seq: record.archived?.seq ?? start.seq, time: record.archived?.time ?? start.time,
        turn: record.turn, step: 0, blocks: entries.map(entry => entry.block),
      }
      processes.set(node, { step: record.step, entries })
      return contribution(context, { kind: 'node', node })
    },
  })

  ctx.uiConversation.events.register({
    kind: 'bailian-cloud-tool', target: 'trajectory', match: toolMatch,
    start: (_context, match) => toolState(match),
    update: (_context, match) => toolState(match),
    buildViewNode: context => {
      const state = context.state as ToolState | undefined
      return state ? contribution(context, { kind: 'tool', root: toolRoot(context, state) }) : null
    },
  })
}
