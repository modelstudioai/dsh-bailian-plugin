import assert from 'node:assert/strict'
import test from 'node:test'
import type { TestContext } from 'node:test'
import type { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import { createAssistantMessage, createToolResultMessage } from '@deepseek-ai/dsh-llm'
import { AgentsAdapter, cloudRoute, localRoute } from '../src/adapter.ts'
import { AgentsApi } from '../src/agents-api.ts'
import type { RemoteCloudSession } from '../src/environment.ts'
import type { SandboxBinding } from '../src/loop.ts'
import type { GenerateOptions, RequestMessage, StreamChunk, ToolCallId } from '@deepseek-ai/dsh-llm'
import type { TraceEntry } from '../src/trace.ts'
import { LocalCollaboration } from '../src/local-collaboration.ts'

const origin = 'https://ws-test.cn-beijing.maas.aliyuncs.com'
const account = { apiHost: { get: () => origin }, apiKey: { get: async () => 'fixture-key' } }
const tools = [{ name: 'read', description: 'Read a file', parameters: { type: 'object' } }]
const request = (provider: string, messages: RequestMessage[]): GenerateOptions => ({
  provider, model: 'test-model', sessionId: brandString<NonNullable<GenerateOptions['sessionId']>>('dsh-test-session'), messages, tools,
})
const user = (text: string): RequestMessage => ({ role: 'user', content: [{ type: 'text', text }] })
const skillContext = (kind: 'skill-catalog' | 'skill-invocation', text: string): RequestMessage =>
  ({ ...user(text), source: { kind } }) as RequestMessage
const skillTools = [...tools, { name: 'skill', description: 'Load a skill', parameters: { type: 'object' } }]
const messagesWithText = (...texts: string[]) => [{ role: 'user', content: texts.map(text => ({ type: 'input_text', text })) }]
const consume = async (stream: AsyncIterable<StreamChunk>) => {
  const chunks: StreamChunk[] = []
  for await (const chunk of stream) chunks.push(chunk)
  return chunks
}

function adapter() {
  return new AgentsAdapter(account, () => [cloudRoute, localRoute], ['test-model'], ['read'])
}

function fixture(t: TestContext, actionName?: string, extraItems: Record<string, unknown>[] = []) {
  const creations: { agent: { tools: { name: string; description: string }[] }; input: unknown; environment?: unknown; metadata?: unknown; agent_id?: string }[] = []
  const sandboxes: unknown[] = []
  const events: Record<string, unknown>[] = []
  let turn = 1
  let status = actionName ? 'waiting' : 'completed'
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    assert.equal(new URL(url).origin, origin)
    assert.equal(new Headers(init.headers).get('Authorization'), 'Bearer fixture-key')
    assert.equal(new Headers(init.headers).get('BAILIAN_AGENTS_API_ORIGIN'), 'dsh-bailian-plugin')
    assert.equal(init.redirect, 'error')
    const pathname = new URL(url).pathname
    if (pathname.endsWith('/agents/environments')) {
      sandboxes.push(JSON.parse(String(init.body)).environment)
      return Response.json({ id: 'ccarenv_new', status: 'ready' })
    }
    const path = pathname.split('/agents/sessions')[1]
    if (path === '') {
      creations.push(JSON.parse(String(init.body)))
      return Response.json({ id: 'session-1' })
    }
    if (path.endsWith('/turns')) return Response.json({ data: [{ id: 'turn-' + turn, status }] })
    if (path.endsWith('/items')) return Response.json({ has_more: false, data: status === 'completed'
      ? [...extraItems, { id: 'item-' + turn, turn_id: 'turn-' + turn, type: 'message', role: 'assistant', status: 'completed',
        content: [{ type: 'output_text', text: 'answer ' + turn }] }]
      : [] })
    if (path.endsWith('/events')) {
      if (!init.body) return new Response(null, { status: 204 })
      const [event] = JSON.parse(String(init.body)).events
      events.push(event)
      assert.ok(new Headers(init.headers).get('Idempotency-Key'))
      if (event.type === 'agent.session.input.message') turn++
      status = 'completed'
      return new Response(null, { status: 204 })
    }
    return Response.json({ id: 'session-1', status: 'requires_action', required_actions: [
      { type: 'function_call', turn_id: 'turn-1', call_id: 'cloud-call', name: actionName, arguments: { path: 'example.txt' } },
    ] })
  })
  return { creations, events, sandboxes }
}

function assistant(provider: string, chunks: StreamChunk[]): RequestMessage {
  const finish = chunks.at(-1)
  assert.equal(finish?.type, 'finish')
  return createAssistantMessage({
    content: chunks.flatMap(chunk => chunk.type === 'block-end' ? [chunk.block] : []),
    source: { provider, model: 'test-model', replayState: finish.replayState },
  })
}

test('cloud mode omits DSH tools and sends the next message to the same cloud session', async t => {
  const f = fixture(t)
  const route = adapter()
  const first = user('hello')
  const reply = await consume(route.stream(request(cloudRoute, [first])))
  assert.deepEqual(f.creations[0].agent.tools, [])
  const next = await consume(route.stream(request(cloudRoute, [first, assistant(cloudRoute, reply), user('again')])))
  assert.equal(f.creations.length, 1)
  assert.equal(f.events[0].type, 'agent.session.input.message')
  assert.ok(next.some(chunk => chunk.type === 'text-delta' && chunk.text === 'answer 2'))
})

test('cloud timeout keeps the turn available for retry without resending the prompt', async t => {
  const realTimeout = AbortSignal.timeout.bind(AbortSignal)
  const deadline = new AbortController()
  let persisted: RemoteCloudSession | undefined
  let completed = false
  let creations = 0
  let writes = 0
  t.mock.method(AbortSignal, 'timeout', (ms: number) => {
    assert.notEqual(ms, 300_000)
    return ms === 1_800_000 && !completed ? deadline.signal : realTimeout(ms)
  })
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    const path = new URL(url).pathname.split('/agents/sessions')[1]
    if (path === '') { creations++; return Response.json({ id: 'cloud-timeout' }) }
    if (init.method === 'POST') { writes++; return new Response(null, { status: 204 }) }
    if (path.endsWith('/turns')) return Response.json({ data: [{ id: 'turn-1', status: completed ? 'completed' : 'in_progress' }] })
    if (path.endsWith('/items')) return Response.json({ has_more: false, data: [{
      id: 'output-1', turn_id: 'turn-1', type: 'message', role: 'assistant', status: 'completed',
      content: [{ type: 'output_text', text: 'Recovered cloud response' }],
    }] })
    if (path.endsWith('/events')) return new Response(null, { status: 204 })
    assert.ok(persisted?.submission)
    deadline.abort(new DOMException('test deadline', 'TimeoutError'))
    return Response.json({ status: 'in_progress' })
  })
  const createAdapter = () => new AgentsAdapter(account, () => [cloudRoute], ['test-model'], [],
    () => ({ remote: persisted }), undefined, undefined, (_owner, remote) => { persisted = remote })
  const prompt = request(cloudRoute, [user('run a long job')])
  await assert.rejects(consume(createAdapter().stream(prompt)), /30 分钟.*cloud-timeout.*turn-1/)
  completed = true
  const recovered = await consume(createAdapter().stream(prompt))
  assert.deepEqual(assistant(cloudRoute, recovered).content, [{ type: 'text', text: 'Recovered cloud response' }])
  assert.equal(creations, 1)
  assert.equal(writes, 0)
})

test('cloud follow-up reconciles a failed turn after an older successful checkpoint', async t => {
  let status = 'completed'
  let turn = 1
  let creations = 0
  const submitted: unknown[] = []
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    const path = new URL(url).pathname.split('/agents/sessions')[1]
    if (path === '') { creations++; return Response.json({ id: 'cloud-legacy' }) }
    if (path.endsWith('/turns')) return Response.json({ data: [{ id: 'turn-' + turn, status,
      error: status === 'failed' ? { code: 'TOOL_TIMEOUT', message: 'Command failed for fixture-key' } : undefined }] })
    if (path.endsWith('/items')) return Response.json({ has_more: false, data: [{
      id: 'output-' + turn, turn_id: 'turn-' + turn, type: 'message', role: 'assistant', status: 'completed',
      content: [{ type: 'output_text', text: 'Result ' + turn }],
    }] })
    if (path.endsWith('/events') && init.body) {
      const [event] = JSON.parse(String(init.body)).events
      submitted.push(event.input)
      turn++
      status = turn === 2 ? 'failed' : 'completed'
    }
    return new Response(null, { status: 204 })
  })
  const route = adapter()
  const first = user('first prompt')
  const reply = await consume(route.stream(request(cloudRoute, [first])))
  const history = [first, assistant(cloudRoute, reply), user('failed prompt')]
  await assert.rejects(consume(route.stream(request(cloudRoute, history))), {
    message: '阿里云百炼轮次执行失败 · Command failed for [已隐藏] · 错误码 TOOL_TIMEOUT · 会话 ID cloud-legacy · 轮次 ID turn-2',
  })
  const recovered = await consume(route.stream(request(cloudRoute, [...history, user('what happened?')])))
  assert.deepEqual(assistant(cloudRoute, recovered).content, [{ type: 'text', text: 'Result 3' }])
  assert.equal(creations, 1)
  assert.deepEqual(submitted, [messagesWithText('failed prompt'), messagesWithText('what happened?')])
})

test('local collaboration reuses a decision for the same call and drops requests after switching workspace', async () => {
  const ctx = { workspaceRegistry: { list: () => [] } } as unknown as Context
  let endpoint = origin
  const collaboration = new LocalCollaboration(ctx, () => endpoint, () => undefined)
  const owner = request(cloudRoute, []).sessionId!
  const signal = new AbortController().signal
  const task = { task: '整理本地用户提供的摘要' }
  const pending = collaboration.request(owner, endpoint, 'call-1', task, signal)
  const status = collaboration.view(owner)
  assert.equal(status?.state, 'pending')
  collaboration.decide(owner, status!.id, 'decline', '', '')
  const denied = await pending
  assert.equal(denied.success, false)
  assert.deepEqual(await collaboration.request(owner, endpoint, 'call-1', task, signal), denied)
  assert.equal(collaboration.view(owner), null)
  const outdated = collaboration.request(owner, endpoint, 'call-2', task, signal)
  endpoint = 'https://ws-other.cn-beijing.maas.aliyuncs.com'
  collaboration.refreshAccount()
  await assert.rejects(outdated, /工作空间已切换/)
  assert.equal(collaboration.view(owner), null)
})

for (const api of ['setExecutor', 'setRoot', 'native', 'nativeWithScopedTool', 'unsupported'] as const) {
  const title = api === 'unsupported'
    ? 'local collaboration refuses to start when the host cannot isolate tools'
    : api === 'nativeWithScopedTool'
    ? 'local collaboration refuses a legacy agent with a scoped tool after setup'
    : `local collaboration isolates text agents via ${api} and waits for review`
  test(title, async () => {
    let guard: (() => string) | undefined
    let mask: unknown
    let presentation: string | undefined
    let inspected: unknown
    let setupComplete = false
    let executor: { describe(): unknown; execute(): Promise<unknown> } | undefined
    let registry: {
      include(source: unknown): () => void
      register(tool: unknown): void
      get(name: string): unknown
      getAll(): unknown[]
    } | undefined
    const scopedTools = {
      restrict(value: unknown) { mask = value },
      guard(check: () => string) { guard = check },
      ...(api === 'setRoot' ? { setRoot(value: typeof registry) { registry = value } } : {}),
      ...(api === 'setExecutor' ? { setExecutor(value: typeof executor) { executor = value } } : {}),
      ...(api === 'native' || api === 'nativeWithScopedTool' ? {
        presentAs(mode: string) { presentation = mode },
        schemas(scope: unknown) {
          inspected = scope
          return setupComplete && api === 'nativeWithScopedTool' ? tools : []
        },
      } : {}),
    }
    let disposed = false
    let started = false
    const agent = {
      followup() { started = true },
      async whenIdle() {},
      session: { deriveMessages: () => [{ role: 'assistant', content: [{ type: 'text', text: 'summary' }] }] },
    }
    const ctx = {
      workspaceRegistry: { list: () => [], get: () => ({ path: '/workspace' }) },
      agentDefaultModel: { currentSelection: () => ({ provider: 'local', model: 'test' }) },
      agents: {
        async create({ setup }: { setup(scope: unknown, agent: unknown): void }) {
          setup({ tools: scopedTools }, agent)
          setupComplete = true
          return { agent, dispose() { disposed = true } }
        },
      },
    } as unknown as Context
    const collaboration = new LocalCollaboration(ctx, () => origin, () => undefined)
    const owner = request(cloudRoute, []).sessionId!
    const pending = collaboration.request(owner, origin, 'run', { task: 'summarize' }, new AbortController().signal)
    const id = collaboration.view(owner)!.id
    collaboration.decide(owner, id, 'run', 'local', 'text')
    await new Promise<void>(resolve => setImmediate(resolve))
    if (api === 'native' || api === 'nativeWithScopedTool') {
      assert.equal(presentation, 'native')
      assert.equal(inspected, agent)
      assert.equal(disposed, true)
    }
    if (api === 'unsupported' || api === 'nativeWithScopedTool') {
      assert.equal(started, false)
      assert.equal(collaboration.view(owner)?.state, 'pending')
      assert.ok(collaboration.view(owner)?.error)
      collaboration.decide(owner, id, 'decline', '', '')
      assert.equal((await pending).success, false)
      return
    }
    assert.equal(started, true)
    assert.equal(collaboration.view(owner)?.state, 'review')
    assert.equal(disposed, true)
    assert.deepEqual(mask, { allow: [] })
    assert.ok(guard?.())
    if (api === 'setRoot') {
      assert.ok(registry)
      const undo = registry.include({ get: () => tools[0], getAll: () => tools })
      assert.deepEqual(registry.getAll(), [])
      assert.equal(registry.get('read'), undefined)
      assert.throws(() => registry!.register(tools[0]))
      undo()
    } else if (api === 'setExecutor') {
      assert.ok(executor)
      assert.deepEqual(executor.describe(), { schemas: [] })
      await assert.rejects(executor.execute())
    }
    collaboration.decide(owner, id, 'share', '', '')
    assert.deepEqual(await pending, { success: true, output: 'summary' })
  })
}

test('cloud traces retain public summaries and correlated tool output without making DSH execute them', async t => {
  const items = [
    { id: 'thought', type: 'reasoning', summary: [
      { type: 'summary_text', text: 'Verify the source.' }, { type: 'encrypted_content', text: 'private' },
    ], content: [{ type: 'output_text', text: 'hidden reasoning' }] },
    { id: 'search', type: 'mcp_call', server_label: 'WebSearch', name: 'bailian_web_search', status: 'completed',
      arguments: { query: 'fixture' }, output: [{ type: 'text', text: 'search result' }] },
    { id: 'function', type: 'function_call', call_id: 'same-turn', name: 'read', arguments: '{"path":"example.txt"}', status: 'completed' },
    { id: 'output', type: 'function_call_output', call_id: 'same-turn', status: 'failed', output: null, error: 'source unavailable' },
    { id: 'shell', type: 'command_execution', command: 'ls missing.txt', cwd: '/workspace', exit_code: 1, output: 'No such file', status: 'completed' },
    { id: 'empty', type: 'reasoning', summary: null },
  ]
  const f = fixture(t, undefined, [
    ...items.map(item => ({ ...item, turn_id: 'turn-1' })),
    { id: 'other-turn', turn_id: 'turn-0', type: 'function_call_output', call_id: 'same-turn', output: 'unrelated' },
    { id: 'progress', turn_id: 'turn-1', type: 'message', role: 'assistant', status: 'completed', phase: 'commentary',
      content: [{ type: 'output_text', text: 'Checking the source.' }] },
  ])
  const entries: TraceEntry[] = []
  const route = new AgentsAdapter(account, () => [cloudRoute], ['test-model'], [], undefined, undefined, () => entry => entries.push(entry))
  const chunks = await consume(route.stream(request(cloudRoute, [user('check this')])))
  assert.deepEqual(assistant(cloudRoute, chunks).content, [{ type: 'text', text: 'answer 1' }])
  assert.deepEqual(entries[0], { kind: 'reasoning', id: 'thought', text: 'Verify the source.', delta: false, order: 0 })
  assert.ok(entries.some(entry => entry.kind === 'tool' && entry.name === 'WebSearch / bailian_web_search'
    && entry.settled && entry.output?.includes('search result')))
  assert.ok(entries.some(entry => entry.kind === 'tool' && entry.name === 'read' && entry.error === 'source unavailable'))
  const shell = entries.find(entry => entry.kind === 'tool' && entry.name === 'command_execution')
  assert.ok(shell?.kind === 'tool' && shell.settled && shell.error === '退出码 1' && shell.output === 'No such file')
  assert.deepEqual(JSON.parse(shell.args), { command: 'ls missing.txt', cwd: '/workspace' })
  assert.ok(chunks.some(chunk => chunk.type === 'finish' && chunk.reason.kind === 'stop'))
  assert.deepEqual(f.events, [])
})

test('cloud SSE streams unphased answers during a pending poll and reconciles the trace after disconnect', async t => {
  const entries: TraceEntry[] = []
  const session = 'session-stream'
  const turn = 'turn-stream'
  const send = (type: string, fields = {}) => 'data: ' + JSON.stringify({
    type: 'agent.session.' + type, session_id: session, turn_id: turn, ...fields,
  }) + '\n\n'
  let completed = false
  let requests = 0
  const poll = Promise.withResolvers<void>()
  let controller: ReadableStreamDefaultController<Uint8Array>
  const encoder = new TextEncoder()
  const write = (value: string) => controller.enqueue(encoder.encode(value))
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    const path = new URL(url).pathname.split('/agents/sessions')[1]
    if (path === '') {
      requests++
      assert.equal(JSON.parse(String(init.body)).stream, true)
      const stream = new ReadableStream<Uint8Array>({ start(readable) {
        controller = readable
        write([
          send('created', { session: { id: session } }),
          send('turn.in_progress', { turn_id: 'child-turn', turn: { id: 'child-turn', subagent_id: 'child' } }),
          send('turn.reasoning_summary_text.delta', { turn_id: 'child-turn', item_id: 'hidden', delta: 'Private child summary' }),
          send('turn.in_progress', { turn: { id: turn, subagent_id: null } }),
          send('turn.reasoning_summary_text.delta', { item_id: 'thought', delta: 'Public summary' }),
          send('turn.item.added', { item: { id: 'tool', type: 'function_call', call_id: 'cloud-tool', name: 'search' } }),
          send('turn.item.done', { item: { id: 'tool', type: 'function_call', call_id: 'cloud-tool', name: 'search' } }),
          'data: {broken\n\n',
          send('turn.item.added', { item: { id: 'comment', type: 'message', role: 'assistant', phase: 'commentary' } }),
          send('turn.output_text.delta', { item_id: 'comment', delta: 'Progress' }),
          send('turn.output_text.delta', { item_id: 'final', delta: 'First', event_id: 'first' }),
          send('turn.output_text.delta', { item_id: 'final', delta: 'First', event_id: 'first' }),
          send('turn.item.added', { item: { id: 'final', type: 'message', role: 'assistant' } }),
        ].join(''))
      } })
      return new Response(stream, { headers: { 'content-type': 'text/event-stream' } })
    }
    if (path.endsWith('/turns')) {
      await poll.promise
      return Response.json({ data: [{ id: turn, status: 'completed' }] })
    }
    if (path.endsWith('/items')) {
      assert.ok(completed)
      return Response.json({ data: [
        { id: 'tool', turn_id: turn, type: 'function_call', call_id: 'cloud-tool', name: 'search' },
        { id: 'tool-output', turn_id: turn, type: 'function_call_output', call_id: 'cloud-tool', output: 'result' },
        { id: 'final', turn_id: turn, type: 'message', role: 'assistant', status: 'completed',
          content: [{ type: 'output_text', text: 'First, second and last' }] },
      ], has_more: false })
    }
    return Response.json({ id: session, status: 'in_progress' })
  })
  const route = new AgentsAdapter(account, () => [cloudRoute], ['test-model'], [],
    () => ({ cloudSessionOptions: '{"stream":false}' }), undefined, () => entry => entries.push(entry))
  const chunks: StreamChunk[] = []
  for await (const chunk of route.stream({ ...request(cloudRoute, [user('stream this')]), signal: AbortSignal.timeout(5000) })) {
    chunks.push(chunk)
    if (chunk.type === 'text-delta' && chunk.text === 'First') {
      assert.deepEqual(entries.map(entry => entry.kind), ['reasoning', 'tool'])
      assert.ok(entries[0]?.kind === 'reasoning' && entries[0].delta && entries[0].text === 'Public summary')
      assert.ok(entries[1]?.kind === 'tool' && !entries[1].settled)
      write(send('turn.output_text.delta', { item_id: 'final', delta: ', second' }))
    } else if (chunk.type === 'text-delta' && chunk.text === ', second') {
      completed = true
      controller!.close()
      poll.resolve()
    }
  }
  assert.equal(requests, 1)
  assert.deepEqual(chunks.filter(chunk => chunk.type === 'text-delta').map(chunk => chunk.text), ['First', ', second', ' and last'])
  assert.deepEqual(assistant(cloudRoute, chunks).content, [{ type: 'text', text: 'First, second and last' }])
  assert.ok(entries.some(entry => entry.kind === 'tool' && entry.settled && entry.output === 'result'))
})

test('local first turn and follow-up stream native reasoning and text in the same session', async t => {
  const session = 'local-stream'
  let sequence = 0
  let completed = false
  let controller: ReadableStreamDefaultController<string> | undefined
  const open = () => new Response(new ReadableStream<string>({ start(readable) { controller = readable } })
    .pipeThrough(new TextEncoderStream()), { headers: { 'Content-Type': 'text/event-stream' } })
  const write = (type: string, fields: object) => controller?.enqueue('data: ' + JSON.stringify({ type: 'agent.session.' + type,
    session_id: session, turn_id: 'turn-' + sequence, ...fields }) + '\n\n')
  const thought = () => 'thought-' + sequence
  const message = () => ({ id: 'answer-' + sequence, type: 'message', role: 'assistant' })
  function begin() {
    completed = false
    sequence++
    write('turn.in_progress', { turn: { id: 'turn-' + sequence } })
    write('turn.reasoning_summary_text.delta', { item_id: thought(), delta: 'Public local summary' })
    write('turn.item.added', { item: message() })
    write('turn.output_text.delta', { item_id: message().id, delta: 'Local ' })
  }
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    const path = new URL(url).pathname.split('/agents/sessions')[1]
    if (path === '') {
      assert.equal(JSON.parse(String(init.body)).stream, true)
      const response = open()
      write('created', { session: { id: session } })
      begin()
      return response
    }
    if (path.endsWith('/turns')) return Response.json({ data: [{ id: 'turn-' + sequence, status: completed ? 'completed' : 'in_progress' }] })
    if (path.endsWith('/items')) return Response.json({ has_more: false, data: [
      { id: thought(), turn_id: 'turn-' + sequence, type: 'reasoning', summary: [{ type: 'summary_text', text: 'Public local summary' }] },
      { ...message(), turn_id: 'turn-' + sequence, status: 'completed', content: [{ type: 'output_text', text: 'Local reply' }] },
    ] })
    if (path.endsWith('/events')) {
      if (!init.body) return open()
      assert.ok(controller, 'the SSE subscription must be open before the follow-up POST')
      begin()
      return new Response(null, { status: 202 })
    }
    return Response.json({ id: session, status: 'in_progress' })
  })
  const route = adapter()
  const prompt = user('local first turn')
  async function run(messages: RequestMessage[]) {
    const chunks: StreamChunk[] = []
    for await (const chunk of route.stream({ ...request(localRoute, messages), signal: AbortSignal.timeout(5000) })) {
      if (chunk.type === 'text-delta' && chunk.text === 'Local ') {
        assert.equal(completed, false)
        assert.ok(chunks.some(previous => previous.type === 'reasoning-delta' && previous.text === 'Public local summary'))
        write('turn.output_text.delta', { item_id: message().id, delta: 'reply' })
      } else if (chunk.type === 'text-delta' && chunk.text === 'reply') {
        assert.equal(completed, false)
        completed = true
        controller?.close()
        controller = undefined
      }
      chunks.push(chunk)
    }
    assert.deepEqual(chunks.filter(chunk => chunk.type === 'text-delta').map(chunk => chunk.text), ['Local ', 'reply'])
    return assistant(localRoute, chunks)
  }
  const first = await run([prompt])
  const second = await run([prompt, first, user('local second turn')])
  assert.deepEqual(second.content, [{ type: 'reasoning', text: 'Public local summary' }, { type: 'text', text: 'Local reply' }])
  assert.equal(sequence, 2)
})

test('cloud mode uses explicitly configured MCP and omits Host tools and Skill context', async t => {
  const f = fixture(t)
  const selected = {
    type: 'mcp', server_label: 'WebSearch', connection_origin: 'service',
    transport: { type: 'http', server_url: origin + '/api/v1/mcps/WebSearch/mcp' },
  }
  const route = new AgentsAdapter(account, () => [cloudRoute], ['test-model'], ['read', 'skill'],
    () => ({ cloudMcp: JSON.stringify([selected]) }), () => { throw new Error('Cloud mode looked up Host tools') })
  await consume(route.stream({ ...request(cloudRoute, [user('use WebSearch'),
    skillContext('skill-catalog', 'private catalog'), skillContext('skill-invocation', 'private instructions')]), tools: skillTools }))
  assert.deepEqual(f.creations[0].agent.tools, [selected])
  assert.deepEqual(f.creations[0].input, messagesWithText('use WebSearch'))
  assert.deepEqual(f.creations[0].environment, { type: 'none' })
})

test('local Skill context reaches first and later turns without replaying old instructions', async t => {
  const f = fixture(t)
  const route = new AgentsAdapter(account, () => [localRoute], ['test-model'], ['skill'])
  const run = (messages: RequestMessage[]) => consume(route.stream({ ...request(localRoute, messages), tools: skillTools }))
  const first = [user('/fixture'), skillContext('skill-catalog', 'catalog'), skillContext('skill-invocation', 'body')]
  const firstReply = await run(first)
  assert.deepEqual(f.creations[0].agent.tools, [{ type: 'function', ...skillTools[1] }])
  assert.deepEqual(f.creations[0].input, messagesWithText('catalog', '/fixture', 'body'))
  const second = [...first, assistant(localRoute, firstReply), user('next')]
  const secondReply = await run(second)
  assert.deepEqual(f.events[0].input, messagesWithText('next'))
  await run([...second, assistant(localRoute, secondReply), user('removed?'), skillContext('skill-catalog', 'replacement catalog is empty')])
  assert.deepEqual(f.events[1].input, messagesWithText('replacement catalog is empty', 'removed?'))
  assert.equal(f.creations.length, 1)
})

test('a Skill catalog update during a pending tool call does not start a new turn', async t => {
  const f = fixture(t, 'skill')
  const route = new AgentsAdapter(account, () => [localRoute], ['test-model'], ['skill'])
  const run = (messages: RequestMessage[]) => consume(route.stream({ ...request(localRoute, messages), tools: skillTools }))
  const first = [user('use the fixture'), skillContext('skill-catalog', 'catalog')]
  const firstReply = assistant(localRoute, await run(first))
  const result = createToolResultMessage({ callId: brandString<ToolCallId>('turn-1:cloud-call'),
    content: [{ type: 'text', text: 'loaded body' }], isError: false })
  const second = [...first, firstReply, result, skillContext('skill-catalog', 'replacement catalog')]
  const secondReply = await run(second)
  assert.equal(f.events[0].type, 'agent.session.input.tool_result')
  assert.equal(f.events[0].output, 'loaded body')
  await run([...second, assistant(localRoute, secondReply), user('next')])
  assert.deepEqual(f.events[1].input, messagesWithText('replacement catalog', 'next'))
})

test('local mode declares and accepts only selected workspace MCP tools present in the session schema', async t => {
  const selected = 'mcp__bailian_123456789012345678901234__weather'
  const unrelated = 'mcp__bailian_123456789012345678901234__other'
  const f = fixture(t, selected)
  const input = request(localRoute, [user('use weather')])
  const route = new AgentsAdapter(account, () => [localRoute], ['test-model'], ['read'], undefined, sessionId =>
    sessionId === input.sessionId ? [selected, 'stale-tool'] : [])
  const chunks = await consume(route.stream({ ...input, tools: [
    { ...tools[0], description: '' },
    { ...tools[0], name: selected, description: '天气预报'.repeat(150) },
    { ...tools[0], name: unrelated },
  ] }))
  assert.deepEqual(f.creations[0].agent.tools.map(tool => tool.name), ['read', selected])
  assert.deepEqual(f.creations[0].agent.tools.map(tool => tool.description), ['read', '天气预报'.repeat(85) + '天'])
  assert.ok(assistant(localRoute, chunks).content.some(block => block.type === 'tool-call' && block.name === selected))
})

test('local mode emits a DSH tool call and posts its correlated tool result', async t => {
  const f = fixture(t, 'read', [
    { turn_id: 'turn-1', id: 'function', type: 'function_call', call_id: 'cloud-call', name: 'read' },
    { turn_id: 'turn-1', id: 'output', type: 'function_call_output', call_id: 'cloud-call', output: 'file contents' },
  ])
  const prompt = user('read this')
  const first = await consume(adapter().stream(request(localRoute, [prompt])))
  assert.deepEqual(f.creations[0].agent.tools.map(tool => tool.name), ['read'])
  const call = first.find(chunk => chunk.type === 'tool-call-delta')
  assert.equal(call?.type, 'tool-call-delta')
  const id = call.id
  const result = createToolResultMessage({ callId: id, isError: false, content: [{ type: 'text', text: 'file contents' }] })
  const modelNotice = { ...user('The session continues with a different model'), source: { kind: 'model-selection' } } as RequestMessage
  const last = await consume(adapter().stream(request(localRoute, [prompt, assistant(localRoute, first), result, modelNotice])))
  assert.equal(f.creations.length, 1, 'A model notice must not start a new cloud turn in place of the pending tool result')
  assert.deepEqual(f.events[0], {
    type: 'agent.session.input.tool_result', turn_id: 'turn-1', call_id: 'cloud-call', success: true, output: 'file contents',
  })
  assert.deepEqual(assistant(localRoute, last).content, [{ type: 'text', text: 'answer 1' }])
})

test('unexpected cloud requests cannot invoke an unregistered local tool', async t => {
  const f = fixture(t, 'unregistered')
  await assert.rejects(consume(adapter().stream(request(localRoute, [user('hello')]))), /未声明/)
  assert.deepEqual(f.events.map(event => event.type), ['agent.session.input.cancel'])
})

test('cloud Loop fields are sent when creating the Session', async t => {
  const f = fixture(t)
  const route = new AgentsAdapter(account, () => [cloudRoute], ['test-model', 'qwen3.7-plus'], [], () => ({
    cloudModel: 'qwen3.7-plus',
    cloudInstructions: '回答简洁。',
    cloudEffort: 'low',
    cloudSummary: 'concise',
  }))
  await consume(route.stream(request(cloudRoute, [user('你好')])))
  assert.deepEqual(f.creations[0].agent, {
    model: 'qwen3.7-plus', instructions: '回答简洁。', tools: [],
    reasoning: { effort: 'low', summary: 'concise' }, multi_agent: { enabled: false },
  })
  assert.deepEqual(f.creations[0].input, [{ role: 'user', content: [{ type: 'input_text', text: '你好' }] }])
})

test('an unsupported model override never reaches Agents API', async t => {
  const f = fixture(t)
  const route = new AgentsAdapter(account, () => [cloudRoute], ['test-model'], [], () => ({
    cloudModel: 'legacy-model',
  }))
  await assert.rejects(consume(route.stream(request(cloudRoute, [user('你好')]))), /不受阿里云百炼 Agents API 支持/)
  assert.equal(f.creations.length, 0)
})

test('new sandboxes send Skills at Environment creation and MCP tools at Session creation', async t => {
  const f = fixture(t)
  const skill = { type: 'skill_reference', skill_id: 'skill_example', version: '1.0' }
  const mcp = { type: 'mcp', server_label: 'example', transport: { type: 'http', server_url: 'https://example.com/api/v1/mcps/example/mcp' } }
  const route = new AgentsAdapter(account, () => [cloudRoute], ['test-model'], [], () => ({
    cloudAgentId: 'agent_example', cloudEnvironmentType: 'openai_hosted',
    cloudSkills: JSON.stringify([skill]), cloudMcp: JSON.stringify([mcp]),
    cloudSessionOptions: '{"metadata":{"source":"dsh"}}',
  }))
  await consume(route.stream(request(cloudRoute, [user('hello')])))
  assert.equal(f.creations[0].agent_id, 'agent_example')
  assert.deepEqual(f.creations[0].agent, { tools: [mcp] })
  assert.deepEqual(f.sandboxes, [{ type: 'openai_hosted', skills: [skill] }])
  assert.deepEqual(f.creations[0].environment, { type: 'openai_hosted', environment_id: 'ccarenv_new' })
  assert.deepEqual(f.creations[0].metadata, { source: 'dsh' })
})

test('follow-ups keep the Session and an Agent change keeps its sandbox', async t => {
  const environments: unknown[] = []
  const sandboxes: unknown[] = []
  const followups: string[] = []
  let boundSandbox: SandboxBinding | undefined
  let instructions = 'First Agent'
  let turn = 1
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    const pathname = new URL(url).pathname
    if (pathname.endsWith('/agents/environments')) {
      sandboxes.push(JSON.parse(String(init.body)).environment)
      return Response.json({ id: 'ccarenv_shared', status: 'ready' })
    }
    const path = pathname.split('/agents/sessions')[1]
    if (path === '') {
      const { environment } = JSON.parse(String(init.body))
      environments.push(environment)
      turn = 1
      return Response.json({ id: 'session-' + environments.length })
    }
    if (path.endsWith('/turns')) return Response.json({ data: [{ id: 'turn-' + turn, status: 'completed' }] })
    if (path.endsWith('/items')) return Response.json({ has_more: false, data: [{
      id: 'item-' + turn, turn_id: 'turn-' + turn, type: 'message', role: 'assistant', status: 'completed',
      content: [{ type: 'output_text', text: 'answer ' + turn }],
    }] })
    if (path.endsWith('/events')) {
      if (init.method !== 'POST') return new Response(null, { status: 404 })
      followups.push(path)
      turn++
      return new Response(null, { status: 204 })
    }
    assert.equal(path, '/session-' + environments.length)
    return Response.json({ environment: { type: 'openai_hosted', id: 'ccarenv_shared' } })
  })
  const skill = { type: 'skill_reference', skill_id: 'skill_example' }
  const route = new AgentsAdapter(account, () => [cloudRoute], ['test-model'], [],
    () => ({ cloudEnvironmentType: 'openai_hosted', cloudSkills: JSON.stringify([skill]), cloudInstructions: instructions, boundSandbox }),
    undefined, undefined,
    (_owner, remote, id) => { boundSandbox = { type: remote.environmentType ?? 'none', id, origin: remote.origin } })
  const first = user('write a file')
  const firstReply = await consume(route.stream(request(cloudRoute, [first])))
  assert.deepEqual(boundSandbox, { type: 'openai_hosted', id: 'ccarenv_shared', origin })
  const previous = [first, assistant(cloudRoute, firstReply), user('read the file')]
  const secondReply = await consume(route.stream(request(cloudRoute, previous)))
  assert.equal(environments.length, 1)
  assert.deepEqual(followups, ['/session-1/events'])
  instructions = 'Second Agent'
  const changed = [...previous, assistant(cloudRoute, secondReply), user('try the new Agent')]
  const changedReply = await consume(route.stream(request(cloudRoute, changed)))
  assert.deepEqual(environments, [
    { type: 'openai_hosted', environment_id: 'ccarenv_shared' },
    { type: 'openai_hosted', environment_id: 'ccarenv_shared' },
  ])
  assert.deepEqual(sandboxes, [{ type: 'openai_hosted', skills: [skill] }])
  await consume(route.stream(request(cloudRoute, [...changed, assistant(cloudRoute, changedReply), user('again')])))
  assert.equal(environments.length, 2)
  assert.deepEqual(followups, ['/session-1/events', '/session-2/events'])
})

test('the sandbox picker lists pending, connected and ready hosted environments with server cursors', async () => {
  const seen: string[] = []
  const api = new AgentsApi(origin, 'fixture-key', async (url, init) => {
    const request = new URL(String(url))
    assert.equal(request.pathname, '/compatible-mode/v1/agents/environments')
    assert.equal(new Headers(init?.headers).get('OpenAI-Beta'), 'agents=v1')
    seen.push(request.searchParams.get('after') ?? '')
    if (seen.length === 1) return Response.json({ has_more: true, last_id: 'last', data: [
      { id: 'pending', type: 'openai_hosted', status: 'pending' },
      { id: 'connected', type: 'openai_hosted', status: 'connected' },
      { id: 'other', type: 'self_hosted', status: 'ready' },
    ] })
    return Response.json({ has_more: false, data: [{ id: 'ready', type: 'openai_hosted', status: 'ready' }] })
  })
  const signal = new AbortController().signal
  const first = await api.environments('', signal)
  assert.deepEqual(first, { items: [{ id: 'pending', status: 'pending' }, { id: 'connected', status: 'connected' }], cursor: 'last' })
  assert.deepEqual(await api.environments(first.cursor!, signal), { items: [{ id: 'ready', status: 'ready' }], cursor: null })
  assert.deepEqual(seen, ['', 'last'])
})

test('neither preset appears in the standard model catalog and the modes can be disabled independently', async () => {
  let routes: readonly (typeof cloudRoute | typeof localRoute)[] = [cloudRoute, localRoute]
  const adapter = new AgentsAdapter(account, () => routes, ['test-model'], [])
  routes = [cloudRoute]
  assert.deepEqual(await adapter.listModels(cloudRoute), [])
  assert.deepEqual(await adapter.listModels(localRoute), [])
  assert.equal((await adapter.resolveModel(cloudRoute, 'test-model')).id, 'test-model')
  await assert.rejects(consume(adapter.stream(request(localRoute, [user('hello')]))), /未启用/)
  routes = [localRoute]
  assert.deepEqual(await adapter.listModels(cloudRoute), [])
  assert.equal((await adapter.resolveModel(localRoute, 'test-model')).id, 'test-model')
})
