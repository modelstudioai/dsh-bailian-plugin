import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { appendFileSync, existsSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { strToU8, zipSync } from 'fflate'
import { sandboxRead, sandboxWrite, sha256 } from './sandbox.mjs'

const localFetch = globalThis.fetch
const logPath = process.env.DSH_E2E_WIRE_LOG
const write = (kind, details = {}) => appendFileSync(logPath, JSON.stringify({ kind, ...details }) + '\n')
const respond = data => Response.json(data)
const envelope = data => respond({ success: true, data })
const page = data => respond({ data, next_page: null })
const empty = () => new Response(null, { status: 204 })
const timestamp = '2026-01-01T01:00:00Z'
const modelId = 'fixture-qwen'
const marketModel = {
  model: modelId, name: 'Fixture Qwen', description: 'Bundle E2E model', provider: 'Alibaba',
  capabilities: ['TG'], features: [], inference_metadata: { request_modality: ['Text'], response_modality: ['Text'] },
  model_info: { context_window: 32768, max_output_tokens: 2048 },
  prices: [{ range_name: 'Fixture pricing', prices: [{ price_name: 'Input', price: '0.001', price_unit: '千 Token' }] }],
}
const usageModel = { ...marketModel, model: 'qwen3.8-max', name: 'Fixture Usage Model', prices: [{ range_name: 'Fixture China pricing', prices: [
  { price_name: '输入', price: '12', price_unit: '百万 Token' },
  { price_name: '输出', price: '36', price_unit: '百万 Token' },
  { price_name: '输入（缓存命中）', price: '1.5', price_unit: '百万 Token' },
] }] }
const tokenUsage = { input_tokens: 1024, output_tokens: 256, total_tokens: 1280,
  input_tokens_details: { cached_tokens: 128 }, output_tokens_details: { reasoning_tokens: 64 } }
const tasksPath = join(process.env.DSH_HOME, 'synthetic-tasks.json')
const automation = existsSync(tasksPath) ? JSON.parse(readFileSync(tasksPath, 'utf8')) : { tasks: {}, runs: {}, polls: {} }
const persist = () => writeFileSync(tasksPath, JSON.stringify(automation))
const agent = { id: 'agent-e2e', name: 'Fixture Agent', version: 3 }
const environment = { id: 'environment-e2e', name: 'Fixture Environment' }
const seedTasksPath = join(process.env.DSH_HOME, 'e2e-seed-automation-tasks')
function taskPage(params) {
  if (existsSync(seedTasksPath)) {
    unlinkSync(seedTasksPath)
    for (let index = 1; index <= 24; index++) {
      const suffix = String(index).padStart(2, '0')
      const id = 'deployment-page-' + suffix
      automation.tasks[id] = {
        id, name: '分页任务 ' + suffix, agent, status: index === 24 ? 'paused' : 'active',
        initial_events: [], updated_at: timestamp,
        schedule: { type: 'cron', expression: '0 8 * * *', timezone: 'Asia/Shanghai' },
      }
    }
    persist()
  }
  const cursor = params.get('page')
  if (cursor) assert.match(cursor, /^fixture-deployments-\d+$/)
  const offset = cursor ? Number(cursor.slice('fixture-deployments-'.length)) : 0
  const limit = Number(params.get('limit') ?? 20)
  const status = params.get('status')
  const keyword = params.get('keyword')?.toLowerCase()
  const tasks = Object.values(automation.tasks).filter(task =>
    (params.get('include_archived') === 'true' || !task.archived_at)
    && (!status || task.status === status)
    && (!keyword || [task.name, task.id].some(value => value.toLowerCase().includes(keyword))),
  )
  write('automation-task-page', { limit, cursor, status, keyword })
  return respond({
    data: tasks.slice(offset, offset + limit),
    next_page: offset + limit < tasks.length ? 'fixture-deployments-' + (offset + limit) : null,
  })
}
const artifactBytes = Uint8Array.of(0, 0xff, 0x5c, 0xd0, 0x0a)
const artifact = { id: 'file-report', filename: '日报.bin', size_bytes: artifactBytes.length,
  downloadable: true, scope: { type: 'session', id: 'automation-e2e-session' } }
let artifactListFailed = false
const scheduleBody = (body) => {
  assert.deepEqual(body.agent, { id: agent.id, version: 3 })
  assert.equal(body.environment_id, environment.id)
  assert.equal(body.schedule.type, 'cron')
  assert.equal(body.schedule.timezone, 'Asia/Shanghai')
  assert.equal(body.initial_events[0].role, 'user')
  assert.ok(body.metadata.dsh_operation_id)
}
function schedule(url, init, tail) {
  const method = init?.method ?? 'GET'
  const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined
  const [root, id, action] = tail.split('/')
  if (root === 'agents') return id ? respond(agent) : page([agent])
  if (root === 'environments') return page([environment])
  if (root === 'files' && !id && method === 'POST') {
    const file = init.body.get('file')
    assert.equal(file.name, '任务输入.txt')
    return file.text().then(text => {
      assert.equal(text, 'AUTOMATION_INPUT_E2E')
      write('automation-upload')
      return respond({ id: 'file-task-input', status: 'checking' })
    })
  }
  if (root === 'files' && id === 'file-task-input' && !action) {
    write('automation-file-available')
    return respond({ id, status: 'available' })
  }
  if (root === 'files' && !id) {
    assert.equal(url.searchParams.get('scope_type'), 'session')
    assert.equal(url.searchParams.get('scope_id'), artifact.scope.id)
    write('automation-artifacts', { page: url.searchParams.get('page') })
    if (!artifactListFailed) {
      artifactListFailed = true
      return new Response(null, { status: 503 })
    }
    if (url.searchParams.get('page') === 'artifact-page-2') return page([artifact])
    return respond({ next_page: 'artifact-page-2', data: [
      { ...artifact, id: 'file-input', filename: 'input.csv', downloadable: false },
      { ...artifact, id: 'file-large', filename: 'large.zip', size_bytes: 5 * 1024 * 1024 },
    ] })
  }
  if (root === 'files' && id === artifact.id) {
    if (!action) return respond(artifact)
    assert.equal(action, 'content')
    write('automation-artifact-content', { id })
    return new Response(artifactBytes, { headers: { 'Content-Type': 'application/octet-stream' } })
  }
  if (root === 'sessions' && action === 'events') {
    write('automation-events')
    return page([
      { id: 'e-message', type: 'message', role: 'assistant', content: [{ type: 'text', text: 'AUTOMATION_E2E_RESULT' }] },
      { id: 'e-tool', type: 'mcp_call', content: [{ type: 'data', data: { call_id: 'e-tool-call', name: 'fixture_automation_tool', arguments: { city: 'Hangzhou' } } }] },
      { id: 'e-output', type: 'mcp_call_output', content: [{ type: 'data', data: { call_id: 'e-tool-call', output: 'AUTOMATION_E2E_TOOL_OUTPUT' } }] },
    ])
  }
  if (root === 'deployment_runs') {
    const run = automation.runs[id]
    if (!run) return new Response(null, { status: 404 })
    write('automation-poll')
    if (automation.polls[id]++ === 0) return respond(run)
    if (run.status !== 'succeeded') Object.assign(run, { status: 'succeeded', session_id: 'automation-e2e-session', finished_at: new Date().toISOString() })
    persist()
    return respond(run)
  }
  if (root !== 'deployments') throw new Error('Unexpected automation route ' + url.pathname)
  if (!id) {
    if (method === 'GET') return taskPage(url.searchParams)
    scheduleBody(body)
    assert.equal(body.schedule.expression, '5 9 * * *')
    assert.deepEqual(body.resources, [{ type: 'file', file_id: 'file-task-input', mount_path: '/uploads/file-task-input/任务输入.txt' }])
    const task = { ...body, id: 'deployment-e2e', status: 'active', updated_at: 'rev-1' }
    automation.tasks[task.id] = task
    persist()
    write('automation-create')
    return respond(task)
  }
  const task = automation.tasks[id]
  if (!task) return new Response(null, { status: 404 })
  if (!action && method === 'GET') return respond(task)
  if (!action) {
    scheduleBody(body)
    assert.equal(body.schedule.expression, '10 9 * * 1,3,5')
    assert.deepEqual(body.resources, task.resources)
    Object.assign(task, body, { updated_at: 'rev-2' })
    persist()
    write('automation-edit')
    return respond(task)
  }
  if (action === 'runs') return page(Object.values(automation.runs))
  if (action === 'run') {
    const run = { id: 'run-e2e', deployment_id: id, status: 'running', trigger_source: 'manual', started_at: timestamp }
    automation.runs[run.id] = run
    automation.polls[run.id] = 0
    persist()
    write('automation-run')
    return respond(run)
  }
  assert.ok(['pause', 'unpause', 'archive'].includes(action))
  task.status = action === 'unpause' ? 'active' : action === 'pause' ? 'paused' : 'archived'
  if (action === 'archive') task.archived_at = timestamp
  persist()
  write('automation-' + action)
  return respond(task)
}

const sessions = new Map()
const agentsPath = '/compatible-mode/v1/agents'
const sessionPath = agentsPath + '/sessions'
const environmentPath = agentsPath + '/environments'
const sourceFilePath = agentsPath + '/file'
const sandboxes = new Map()
const sourceFiles = new Map()
const sandboxStatusPath = join(process.env.DSH_HOME, 'e2e-sandbox-status.json')
async function sourceFilesApi(path, init) {
  if (path === sourceFilePath) {
    assert.equal(init.method, 'POST')
    assert.ok(init.body instanceof FormData)
    const file = init.body.get('file')
    const id = 'source-' + (sourceFiles.size + 1)
    sourceFiles.set(id, { name: file.name, bytes: Buffer.from(await file.arrayBuffer()), processed: false })
    write('sandbox-source-upload', { id, filename: file.name, size: file.size })
    return respond({ id, status: 'uploaded' })
  }
  const id = path.slice(sourceFilePath.length + 1)
  const file = sourceFiles.get(id)
  assert.ok(file)
  file.processed = true
  return respond({ id, status: 'processed' })
}
function sandbox(url, init) {
  if (init?.method === 'POST' && url.pathname.endsWith('/files')) {
    const id = url.pathname.slice(environmentPath.length + 1, -'/files'.length)
    const files = sandboxes.get(id)
    assert.ok(files)
    const { type, file_id, path } = JSON.parse(init.body)
    const file = sourceFiles.get(file_id)
    assert.equal(type, 'file_id')
    assert.ok(file?.processed)
    assert.equal(path.split('/').length, 3)
    assert.ok(path.startsWith('/workspace/dsh-') && path.endsWith('-' + file.name))
    files.set(path, file.bytes)
    write('sandbox-file-written', { environmentId: id, path })
    return Response.json({ environment_id: id, path, size_bytes: file.bytes.length }, { status: 201 })
  }
  if (init?.method === 'POST') {
    const environment = JSON.parse(init.body).environment
    assert.equal(environment.type, 'openai_hosted')
    const id = 'ccarenv_fixture_' + (sandboxes.size + 1)
    sandboxes.set(id, new Map())
    write('sandbox-create', { id, environment })
    return respond({ id, type: 'openai_hosted', status: 'pending' })
  }
  if (url.pathname === environmentPath) {
    const after = url.searchParams.get('after')
    write('sandbox-list', { after })
    if (after === null) return respond({
      data: [{ id: 'ccarenv_pending_fixture', type: 'openai_hosted', status: 'pending' }],
      has_more: true, last_id: 'ccarenv_pending_fixture',
    })
    assert.equal(after, 'ccarenv_pending_fixture')
    return respond({ data: [...sandboxes.keys()].map(id => ({ id, type: 'openai_hosted', status: 'ready' })), has_more: false })
  }
  const id = url.pathname.slice(environmentPath.length + 1)
  assert.ok(sandboxes.has(id))
  const statuses = existsSync(sandboxStatusPath) ? JSON.parse(readFileSync(sandboxStatusPath, 'utf8')) : {}
  const status = statuses[id] ?? 'ready'
  if (status === 'ready') write('sandbox-ready', { id })
  return respond({ id, type: 'openai_hosted', status })
}
const inputTexts = input => input?.flatMap(message => message.content ?? [])
  .filter(block => block.type === 'input_text').map(block => block.text) ?? []
const text = input => inputTexts(input).at(-1) ?? ''
function uploadedFileAnswer(environmentId, prompt) {
  const path = prompt.match(/\/workspace\/dsh-[a-f0-9-]+-对话输入[12]\.txt/)?.[0]
  const bytes = sandboxes.get(environmentId)?.get(path)
  assert.ok(bytes, 'The uploaded file must be in the same environment as the conversation')
  return bytes.toString('utf8')
}
const cloudMcpCode = 'cloud-weather'
const sse = (frames) => new Response(frames.map(frame => 'data: ' + (typeof frame === 'string' ? frame : JSON.stringify(frame)) + '\n\n').join(''),
  { headers: { 'Content-Type': 'text/event-stream' } })
const streamRelease = join(process.env.DSH_HOME, 'e2e-release-replies')
function eventChannel(signal) {
  let controller
  const encoder = new TextEncoder()
  const end = () => {
    controller?.close()
    controller = undefined
    signal?.removeEventListener('abort', end)
  }
  const response = new Response(new ReadableStream({
    start(stream) { controller = stream },
    cancel() { controller = undefined; signal?.removeEventListener('abort', end) },
  }), { headers: { 'Content-Type': 'text/event-stream' } })
  signal?.addEventListener('abort', end, { once: true })
  return {
    response, end,
    send: (...frames) => {
      for (const event of frames) controller?.enqueue(encoder.encode('data: ' + JSON.stringify(event) + '\n\n'))
    },
  }
}
const turnId = entry => entry.id + '-turn-' + entry.turn
const itemId = entry => entry.id + '-answer-' + entry.turn
function frame(entry, name, fields) {
  return { type: 'agent.session.' + name, session_id: entry.id, turn_id: turnId(entry), ...fields }
}
function outputRows(entry) {
  if (!entry.output) return []
  return [
    ...(entry.mode === 'cloud' ? [
      { id: entry.id + '-reasoning-' + entry.turn, type: 'reasoning', summary: [{ type: 'summary_text', text: 'E2E 云端推理摘要' }] },
      { id: entry.id + '-mcp-' + entry.turn, type: 'mcp_call', server_label: cloudMcpCode, name: 'fixture_cloud_weather',
        arguments: { city: 'Hangzhou' }, output: 'CLOUD_MCP_E2E_RESULT', status: 'completed' },
    ] : entry.mode === 'local' ? [
      { id: entry.id + '-reasoning-' + entry.turn, type: 'reasoning', summary: [{ type: 'summary_text', text: 'E2E 本地推理摘要' }] },
    ] : entry.mode === 'sandbox' ? [
      { id: entry.id + '-shell-' + entry.turn, type: 'command_execution', command: 'fixture command',
        cwd: '/workspace', exit_code: 0, output: 'SANDBOX_COMMAND_RESULT', status: 'completed' },
    ] : []),
    { id: itemId(entry), type: 'message', role: 'assistant', status: 'completed', phase: 'final_answer', content: [{ type: 'output_text', text: entry.output }] },
  ].map(row => ({ ...row, turn_id: turnId(entry) }))
}

async function streamReply(entry, answer, channel) {
  assert.ok(channel, 'The client must subscribe before submitting input')
  entry.output = ''
  entry.running = true
  const prefix = answer.slice(0, answer.lastIndexOf('_') + 1)
  const summary = entry.mode === 'cloud' ? 'E2E 云端推理摘要' : 'E2E 本地推理摘要'
  const message = { id: itemId(entry), type: 'message', role: 'assistant', status: 'in_progress' }
  const tool = { id: entry.id + '-mcp-' + entry.turn, type: 'mcp_call', server_label: cloudMcpCode,
    name: 'fixture_cloud_weather', arguments: { city: 'Hangzhou' } }
  channel.send(
    frame(entry, 'turn.in_progress', { turn: { id: turnId(entry), subagent_id: null } }),
    frame(entry, 'turn.reasoning_summary_text.delta', { item_id: entry.id + '-reasoning-' + entry.turn, output_index: 0, delta: summary }),
    ...(entry.mode === 'cloud' ? [frame(entry, 'turn.item.added', { item: tool, output_index: 1 })] : []),
    frame(entry, 'turn.item.added', { item: message }),
    frame(entry, 'turn.output_text.delta', { item_id: message.id, delta: prefix }),
  )
  const deadline = Date.now() + 15_000
  while (Date.now() < deadline) {
    if (existsSync(streamRelease) && readFileSync(streamRelease, 'utf8').split('\n').includes(answer)) break
    await delay(50)
  }
  channel.send(
    ...(entry.mode === 'cloud' ? [frame(entry, 'turn.item.done', { item: { ...tool, output: 'CLOUD_MCP_E2E_RESULT' }, output_index: 1 })] : []),
    frame(entry, 'turn.output_text.delta', { item_id: message.id, delta: answer.slice(prefix.length) }),
  )
  entry.output = answer
  entry.running = false
  channel.end()
}

function chat(url, init) {
  const body = init?.body ? JSON.parse(init.body) : undefined
  const [id, action, artifactId, content] = url.pathname.slice(sessionPath.length + 1).split('/')
  if (!id) {
    const inputs = inputTexts(body.input)
    const skillPrompt = inputs.findLast(value => value.startsWith('/fixture-weather SKILL_BUNDLE') || value === 'SKILL_BUNDLE automatic')
    const prompt = skillPrompt ?? text(body.input)
    const mode = prompt.startsWith(sandboxWrite) || prompt.startsWith(sandboxRead) ? 'sandbox'
      : skillPrompt ? 'skill' : prompt.includes('LOCAL_BUNDLE') ? 'local' : prompt.startsWith('CLOUD_BUNDLE ') ? 'cloud' : 'other'
    const entry = { id: 'chat-' + (sessions.size + 1), turn: 1, mode, prompt, output: mode === 'other' ? '标题' : '' }
    sessions.set(entry.id, entry)
    if (prompt === 'CLOUD_USAGE_E2E') {
      assert.equal(body.agent?.model, usageModel.model)
      entry.usage = tokenUsage
      entry.output = 'CLOUD_USAGE_OK'
    }
    if (prompt.startsWith('CLOUD_COLLABORATION_E2E_')) {
      assert.ok(body.agent?.tools.some(tool => tool.type === 'function' && tool.name === 'delegate_to_local_agent'))
      entry.mode = 'collaboration'
      entry.tool = 'delegate_to_local_agent'
      entry.output = ''
      write('collaboration-request', { id: entry.id })
    }
    if (prompt === 'CLOUD_RECOVERY_FAIL') {
      entry.mode = 'recovery'
      entry.output = ''
      entry.error = { code: 'FIXTURE_TOOL_FAILED', message: 'Fixture cloud command failed', request_id: 'fixture-turn-request' }
      write('agent-cloud-failure', { id: entry.id })
    }
    if (prompt.includes('CLOUD_UPLOAD_E2E')) {
      assert.equal(body.environment?.type, 'openai_hosted')
      entry.mode = 'upload'
      entry.environment = { type: 'openai_hosted', id: body.environment.environment_id }
      entry.output = uploadedFileAnswer(entry.environment.id, prompt)
    }
    if (prompt === 'CLOUD_ARTIFACT_E2E') {
      assert.equal(body.environment?.type, 'openai_hosted')
      entry.environment = { type: 'openai_hosted', id: body.environment.environment_id }
      entry.output = 'CLOUD_ARTIFACT_E2E_OK'
      entry.artifact = { id: 'artifact-chat', path: '/workspace/outputs/对话报告.bin', size_bytes: artifactBytes.length }
      entry.artifactContent = artifactBytes
    }
    if (prompt.startsWith('AGENT_PICKER_')) {
      entry.output = prompt + '_OK'
      write('agent-picker-session', { prompt, agentId: body.agent_id, model: body.agent?.model,
        instructions: body.agent?.instructions, reasoning: body.agent?.reasoning, metadata: body.metadata, environment: body.environment })
    }
    if (mode === 'sandbox') {
      const { type, environment_id: environmentId } = body.environment ?? {}
      const files = sandboxes.get(environmentId)
      const path = prompt.match(/\/workspace\/outputs\/dsh-e2e-sandbox-[a-z0-9-]+\.txt/)?.[0]
      assert.equal(type, 'openai_hosted')
      assert.ok(files && path, 'The new Session must reference a provisioned environment and test path')
      entry.environment = { type, id: environmentId }
      const writing = prompt.startsWith(sandboxWrite)
      if (writing) {
        const contents = randomBytes(24).toString('hex')
        files.set(path, contents)
        entry.output = sha256(contents)
        entry.artifact = { id: 'fixture-artifact', path, size_bytes: Buffer.byteLength(contents) }
        entry.artifactContent = contents
      } else {
        entry.output = files.get(path) ?? 'FILE_MISSING'
      }
      const historyIncluded = body.input.some(message => message.content?.some(part => part.text?.startsWith('此前的会话记录：')
        && part.text.includes(sandboxWrite)))
      const mcp = body.agent?.tools?.filter(tool => tool.type === 'mcp').map(tool => tool.server_label)
      write('sandbox-session', { id: entry.id, environmentId, operation: writing ? 'write' : 'read', historyIncluded, mcp })
    }
    const tools = Array.isArray(body.agent?.tools) ? body.agent.tools : []
    if (mode === 'cloud') {
      const mcp = tools.find(tool => tool.type === 'mcp' && tool.server_label === cloudMcpCode)
      assert.ok(mcp, 'Explicitly selected MCP is missing from cloud agent payload')
      assert.equal(mcp.connection_origin, 'service')
      assert.ok(mcp.transport.server_url.endsWith('/api/v1/mcps/' + cloudMcpCode + '/mcp'))
      write('agent-cloud-create', { stream: body.stream, mcp: mcp.server_label, id: entry.id, environment: body.environment })
    }
    if (mode === 'cloud' || prompt.startsWith('CLOUD_SCOPE_')) {
      assert.deepEqual(tools.filter(tool => tool.type === 'mcp').map(tool => tool.server_label), mode === 'cloud' ? [cloudMcpCode] : [])
      assert.ok(!inputs.some(input => /<available_skills>|<skill_content|Synthetic pinned instructions/.test(input)))
    }
    if (prompt.startsWith('CLOUD_SCOPE_')) {
      entry.output = prompt + '_OK'
      write('agent-cloud-scope', { id: entry.id, prompt })
    }
    if (mode === 'local') {
      entry.tool = tools.find(tool => tool.type === 'function' && tool.name.startsWith('mcp__bailian_'))?.name
      if (!entry.tool) write('agent-local-omitted', { id: entry.id, declared: tools.map(tool => tool.name) })
      assert.ok(entry.tool, 'Host-installed MCP is missing from local DSH tool declarations')
      write('agent-local-create', { tool: entry.tool, id: entry.id, model: body.agent?.model, stream: body.stream })
    }
    if (mode === 'skill') {
      assert.deepEqual(body.environment, { type: 'none' })
      assert.ok(tools.some(tool => tool.type === 'function' && tool.name === 'skill'))
      assert.ok(inputs.some(input => input.includes('<available_skills>') && input.includes('fixture-weather') && input.includes('native-e2e')))
      if (prompt.startsWith('/')) {
        assert.ok(inputs.some(input => input.includes('<skill_content') && input.includes('Synthetic pinned instructions.')))
        entry.output = 'LOCAL_SKILL_EXPLICIT_OK'
        write('agent-local-skill-explicit', { id: entry.id })
      } else {
        assert.ok(!inputs.some(input => input.includes('Native fixture instructions.')))
        entry.tool = 'skill'
      }
    }
    const session = { id: entry.id, environment: entry.environment }
    if (!body.stream) return respond(session)
    if (mode !== 'cloud') return sse([frame(entry, 'created', { session })])
    const channel = eventChannel(init.signal)
    channel.send(frame(entry, 'created', { session }))
    void streamReply(entry, 'CLOUD_BUNDLE_ANSWER_1', channel)
    return channel.response
  }
  const entry = sessions.get(id)
  assert.ok(entry, 'Unknown synthetic chat session')
  if (action === 'artifacts') {
    assert.equal(new Headers(init.headers).get('OpenAI-Beta'), 'agents=v1')
    if (!artifactId) return respond({ data: entry.artifact ? [entry.artifact] : [], has_more: false })
    assert.equal(artifactId, entry.artifact?.id)
    if (!content) return respond(entry.artifact)
    assert.equal(content, 'content')
    assert.equal(new Headers(init.headers).get('Accept'), 'application/octet-stream')
    write('sandbox-artifact-download', { id, artifactId })
    return new Response(entry.artifactContent, { headers: { 'Content-Type': 'application/octet-stream' } })
  }
  if (action === 'turns') return respond({ data: [{ id: turnId(entry), error: entry.error, usage: entry.usage,
    completed_at: entry.usage ? 1796256000 : null,
    status: entry.error ? 'failed' : entry.output ? 'completed' : entry.running ? 'in_progress' : 'waiting' }] })
  if (action === 'items') {
    write('agent-read-items', { id, turn: entry.turn, completed: Boolean(entry.output) })
    return respond({ data: outputRows(entry), has_more: false })
  }
  if (action === 'events') {
    if (!body) {
      entry.channel = eventChannel(init.signal)
      return entry.channel.response
    }
    const [event] = body.events
    if (event.type.endsWith('.cancel')) return empty()
    if (event.type.endsWith('.tool_result')) {
      if (entry.mode === 'collaboration') {
        assert.equal(event.turn_id, turnId(entry))
        assert.equal(event.call_id, 'bundle-weather-call')
        assert.ok(new Headers(init.headers).get('Idempotency-Key'))
        assert.equal(event.success, entry.prompt.endsWith('_RUN'))
        if (event.success) assert.equal(event.output, 'DSH_LOCAL_SUMMARY')
        else assert.match(event.error, /用户未批准/)
        entry.output = event.success ? 'CLOUD_COLLABORATION_OK' : 'CLOUD_COLLABORATION_DECLINED'
        write('collaboration-result', { id, success: event.success })
        return empty()
      }
      assert.equal(event.success, true, JSON.stringify(event))
      if (entry.mode === 'skill') {
        assert.ok(event.output.includes('<skill_content') && event.output.includes('Native fixture instructions.'))
        assert.equal(event.turn_id, turnId(entry))
        entry.output = 'LOCAL_SKILL_AUTOMATIC_OK'
        write('agent-local-skill-result', { id, idempotent: !!new Headers(init.headers).get('Idempotency-Key') })
        return empty()
      }
      assert.ok(event.output.includes('FIXTURE_WEATHER Hangzhou'), 'MCP output was not returned to Agents API')
      assert.ok(entry.channel, 'The client must subscribe before submitting a local tool result')
      void streamReply(entry, 'LOCAL_BUNDLE_ANSWER_OK', entry.channel)
      write('agent-local-tool-result', { id, idempotent: !!new Headers(init.headers).get('Idempotency-Key') })
      return empty()
    }
    assert.ok(event.type.endsWith('.message'))
    entry.turn++
    if (entry.mode === 'cloud') {
      assert.ok(entry.channel, 'The client must subscribe before sending a follow-up')
      void streamReply(entry, 'CLOUD_BUNDLE_ANSWER_' + entry.turn, entry.channel)
    } else if (entry.mode === 'skill') {
      const inputs = inputTexts(event.input)
      assert.equal(inputs.some(input => input.includes('<available_skills>')), false)
      assert.ok(inputs.some(input => input.includes('<skill_content') && input.includes('Synthetic pinned instructions.')))
      entry.output = 'LOCAL_SKILL_FOLLOWUP_OK'
      write('agent-local-skill-followup', { id })
    } else if (entry.mode === 'upload') entry.output = uploadedFileAnswer(entry.environment.id, text(event.input))
    else if (entry.mode === 'recovery') {
      assert.deepEqual(inputTexts(event.input), ['CLOUD_RECOVERY_CONTINUE'])
      entry.error = undefined
      entry.output = 'CLOUD_RECOVERY_OK'
    }
    else entry.output = 'LOCAL_FOLLOWUP_OK'
    write('agent-followup', { id, mode: entry.mode, turn: entry.turn })
    return empty()
  }
  return respond({ id, environment: entry.environment, usage: entry.usage, agent: entry.usage ? { model: usageModel.model } : undefined,
    status: entry.output ? 'completed' : entry.running ? 'in_progress' : 'requires_action', required_actions: entry.output || entry.running ? [] : [
    { type: 'function_call', name: entry.tool, call_id: 'bundle-weather-call', turn_id: turnId(entry),
      arguments: entry.mode === 'skill' ? { name: 'native-e2e' }
        : entry.mode === 'collaboration' ? { task: '协作夹具任务：整理用户提供的文字材料。' } : { city: 'Hangzhou' } },
  ] })
}
const skills = '/api/v1/skills/fixture-weather/versions'
const skillVersion = { id: 'fixture-version', type: 'skill_version', skill_id: 'fixture-weather', version: '1.0', status: 'active',
  display_name: 'Fixture Weather Skill', display_description: 'Version preview', created_at: timestamp, updated_at: timestamp, additional_properties: null }
const fixtureOrigin = 'https://ws-fixture.cn-beijing.maas.aliyuncs.com'
const mcpServer = {
  mcp_code: 'test-weather', type: 'OFFICIAL', server_type: 'HTTP', server_status: 'ACTIVATED',
  server_name: 'Synthetic Weather', description: 'Isolated test weather server.',
  dashscope_endpoint: fixtureOrigin + '/fixture/weather/mcp', meta_info: {},
}
const cloudMcpServer = { ...mcpServer, mcp_code: cloudMcpCode, server_name: 'Synthetic Cloud Weather',
  dashscope_endpoint: fixtureOrigin + '/api/v1/mcps/' + cloudMcpCode + '/mcp' }
const skill = {
  id: 'fixture-weather', source: 'official', status: 'active', latest_version: '1.0',
  display_name: 'Fixture Weather Skill', display_description: 'Synthetic marketplace fixture',
  created_at: timestamp, updated_at: timestamp, classification: null,
  meta_info: { source: 'fixture', author: 'Fixture', download_count: null },
}
const zipUrl = 'https://fixture.oss-cn-beijing.aliyuncs.com/weather.zip?Signature=bundle-e2e'
const skillZip = zipSync({
  'fixture-weather/SKILL.md': strToU8('---\nname: fixture-weather\ndescription: Fixture weather Skill\n---\nSynthetic pinned instructions.\n'),
  'README.txt': strToU8('Archive-level notes'),
  '__MACOSX/fixture-weather/._SKILL.md': strToU8('AppleDouble metadata'),
})

function marketplace(url, apiKey) {
  const available = url.origin === fixtureOrigin
  const route = url.pathname
  if (route.endsWith('/classifications')) return envelope([])
  if (route === '/api/v1/mcp/servers/list' || route === '/api/v1/skills') {
    const keyword = (url.searchParams.get('keywords') ?? '').toLowerCase()
    if (keyword === 'diagnostics e2e') return Response.json({
      success: false, error_code: 'FIXTURE_MARKET_ERROR', request_id: 'fixture-market-request',
      error_msg: 'Fixture catalog unavailable for Bearer ' + apiKey + ' at https://secret.invalid?Signature=example',
    }, { status: 503 })
    const catalog = route.includes('/mcp/') ? [mcpServer, cloudMcpServer] : [skill]
    const items = available ? catalog.filter(item => (item.server_name ?? item.display_name).toLowerCase().includes(keyword)) : []
    return envelope({ items, total: items.length, page_no: 1, page_size: 20 })
  }
  if (route === '/api/v1/mcp/servers/test-weather' || route === '/api/v1/mcp/servers/test-weather/display') return envelope(mcpServer)
  if (route === '/api/v1/mcp/servers/test-weather/tools') return envelope([])
  if (route === '/api/v1/skills/fixture-weather') return envelope({ ...skill, meta_info: { ...skill.meta_info, download_count: 1 } })
  if (route === skills + '/1.0') return envelope(skillVersion)
  if (route === skills + '/1.0/content') return envelope({ skill_id: skill.id, version: '1.0', file_url: zipUrl })
  return new Response(null, { status: 404 })
}

async function mcpTransport(input, init) {
  const method = init?.method ?? (input instanceof Request ? input.method : 'GET')
  if (method === 'GET') return new Response(null, { status: 405 })
  if (method === 'DELETE') return empty()
  const request = JSON.parse(init?.body ?? await input.text())
  write('mcp', { method: request.method, params: request.params })
  const interrupted = join(process.env.DSH_HOME, 'e2e-interrupt-mcp')
  if (request.method === 'tools/call' && existsSync(interrupted)) {
    unlinkSync(interrupted)
    write('mcp-interrupted')
    return new Response(null, { status: 503 })
  }
  if (request.id === undefined) return new Response(null, { status: 202 })
  const handlers = {
    initialize: () => ({ protocolVersion: request.params.protocolVersion, capabilities: { tools: {} },
      serverInfo: { name: 'fixture-weather', version: '1' } }),
    'tools/list': () => ({ tools: [{ name: 'weather', description: 'Look up synthetic weather by city.',
      inputSchema: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] } }] }),
    'tools/call': () => ({ content: [{ type: 'text', text: 'FIXTURE_WEATHER ' + request.params.arguments.city }] }),
  }
  assert.ok(handlers[request.method], 'Unexpected MCP method')
  return respond({ jsonrpc: '2.0', id: request.id, result: handlers[request.method]() })
}

globalThis.fetch = async (input, init) => {
  const url = new URL(input instanceof Request ? input.url : String(input))
  const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined))
  if (url.href === zipUrl) {
    assert.equal(headers.has('Authorization'), false)
    return new Response(skillZip)
  }
  const ws = url.hostname.split('.')[0]
  const fixtureKeys = { 'ws-fixture': 'fixture-secret', 'ws-other': 'fixture-secret', 'ws-rotated': 'fixture-rotated-secret' }
  if (!Object.hasOwn(fixtureKeys, ws) || url.origin !== `https://${ws}.cn-beijing.maas.aliyuncs.com`) {
    if (['127.0.0.1', '::1', '[::1]', 'localhost'].includes(url.hostname)) return localFetch(input, init)
    return new Response(null, { status: 404 })
  }
  const path = url.pathname
  const validation = path === '/api/v1/models' && url.searchParams.get('page_size') === '1'
  const authenticated = headers.get('Authorization') === 'Bearer ' + fixtureKeys[ws]
  if (validation && !authenticated) {
    write('credentials-rejected')
    return new Response(null, { status: 401 })
  }
  assert.ok(authenticated, 'Host did not use the key matching the active Workspace')
  assert.equal(headers.get('BAILIAN_AGENTS_API_ORIGIN'), 'dsh-bailian-plugin', 'Missing origin on ' + path)
  if (validation) write('credentials-validated', { ws })
  if (path === '/api/v1/models') {
    const needle = url.searchParams.get('name')
    const all = needle === usageModel.model ? [usageModel]
      : needle && !marketModel.name.toLowerCase().includes(needle.toLowerCase()) ? [] : [marketModel]
    write('model-catalog', { ws, search: needle, pageSize: url.searchParams.get('page_size') })
    return respond({ success: true, output: { total: all.length, models: all } })
  }
  if (path === '/compatible-mode/v1/chat/completions') {
    const body = init?.body ? JSON.parse(init.body) : await input.json()
    assert.equal(body.model, modelId)
    const skillInvoked = body.messages.some(message => JSON.stringify(message.content).includes('Synthetic pinned instructions.'))
    write('model-chat', { model: body.model, skillInvoked })
    const chunk = (delta, done = Object.keys(delta).length ? null : 'stop') => ({ id: 'completion-e2e', created: 1, model: modelId, object: 'chat.completion.chunk', choices: [{ index: 0, delta, finish_reason: done }] })
    const lastUser = body.messages.findLastIndex(message => message.role === 'user')
    const prompt = JSON.stringify(body.messages[lastUser]?.content ?? '')
    const collaboration = body.messages.find(message => message.role === 'user' && JSON.stringify(message.content).includes('协作夹具任务'))
    if (collaboration) {
      assert.match(JSON.stringify(collaboration.content), /本地验收材料/)
      assert.equal(body.tools?.length ?? 0, 0, 'Delegated text Agent must have no execution tools')
      write('collaboration-local-run')
      return sse([chunk({ role: 'assistant', content: 'DSH_LOCAL_SUMMARY' }), chunk({}), '[DONE]'])
    }
    if (prompt.includes('MODEL_MCP_BUNDLE')) {
      const callId = `standard-weather-e2e-${lastUser}`
      const result = body.messages.slice(lastUser + 1).find(message => message.role === 'tool' && message.tool_call_id === callId)
      if (result) {
        if (prompt.includes('MCP_DROP')) {
          assert.doesNotMatch(JSON.stringify(result.content), /FIXTURE_WEATHER Hangzhou/)
          return sse([chunk({ role: 'assistant', content: 'MODEL_MCP_INTERRUPTED' }), chunk({}), '[DONE]'])
        }
        assert.match(JSON.stringify(result.content), /FIXTURE_WEATHER Hangzhou/)
        write('model-mcp-result')
        return sse([chunk({ role: 'assistant', content: prompt.includes('recovered') ? 'MODEL_MCP_RECOVERED' : 'MODEL_MCP_ANSWER' }), chunk({}), '[DONE]'])
      }
      const tool = body.tools?.find(item => item.function?.name.startsWith('mcp__bailian_'))
      assert.ok(tool, 'Standard mode does not expose the Host-installed MCP')
      const call = { index: 0, id: callId, type: 'function', function: { name: tool.function.name, arguments: '{"city":"Hangzhou"}' } }
      return sse([chunk({ role: 'assistant', tool_calls: [call] }), chunk({}, 'tool_calls'), '[DONE]'])
    }
    return sse([chunk({ role: 'assistant', content: 'MODEL_BUNDLE_ANSWER' }), chunk({}), '[DONE]'])
  }
  if (path === sessionPath && init?.method === 'GET' && url.searchParams.get('limit') === '1') {
    const online = ws !== 'ws-other' && !existsSync(join(process.env.DSH_HOME, 'e2e-cloud-offline'))
    write('cloud-connection', { ws, online })
    return online ? respond({ data: [], has_more: false }) : new Response(null, { status: 503 })
  }
  if (path.startsWith(sessionPath)) return chat(url, init)
  if (path === sourceFilePath || path.startsWith(sourceFilePath + '/')) return sourceFilesApi(path, init)
  if (path === environmentPath || path.startsWith(environmentPath + '/')) return sandbox(url, init)
  if (path === agentsPath) {
    write('workspace-agent-list')
    return respond({ has_more: false, data: [
      { id: 'agent-fixture-analysis', name: '数据分析助手', model: 'qwen3.8-max' },
      { id: 'agent-fixture-document', name: '文档整理助手', model: 'qwen3.8-max' },
    ] })
  }
  if (path.startsWith('/api/v1/agentstudio/')) return schedule(url, init, path.slice('/api/v1/agentstudio/'.length))
  if (path === skills) return envelope({ items: [skillVersion], total: 1, page_no: 1, page_size: Number(url.searchParams.get('pageSize')) })
  if (path === skills + '/1.0/files') return envelope([{ name: 'SKILL.md', path: 'SKILL.md', type: 'file', size: 42, children: null }])
  if (path === skills + '/1.0/files/content') {
    write('skill-preview', { path })
    return envelope({ path: 'SKILL.md', type: 'text', content: '# Fixture Skill Preview', download_url: null, size: 23, truncated: false, language: 'markdown' })
  }
  if (path.includes('/mcp/servers/') || path.includes('/api/v1/skills')) write('market-request', { path })
  if (path === '/fixture/weather/mcp') return mcpTransport(input, init)
  return marketplace(url, fixtureKeys[ws])
}
