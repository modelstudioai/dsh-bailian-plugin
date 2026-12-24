/** U-9: the Deployment (定时任务) transport with an injected fetcher. */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { AutomationApi, AutomationError, nativeEndpoint } from '../src/host/automation-api.ts'
import { createTaskSchema, taskFieldsSchema, taskText, automationId } from '../src/automation-types.ts'

const ENDPOINT = 'https://e2e-mock-ws.cn-beijing.maas.aliyuncs.com/api/v1/agentstudio'
const KEY = 'sk-mock-key-123'
const signal = () => new AbortController().signal

/** A fetch replacement that records calls, honors aborts, and replies from a route table. */
function mockFetch(routes = []) {
  const requests = []
  const fetcher = async (url, init) => {
    requests.push({ url: String(url), init })
    if (init?.signal?.aborted) throw init.signal.reason
    const bodyText = init?.body === undefined ? undefined : String(init.body)
    const route = routes.find(route => route.match(String(url), init?.method, bodyText))
    if (!route) throw new TypeError('fetch failed')
    return route.response()
  }
  return { fetcher, requests }
}
const jsonResponse = (payload, status = 200) => new Response(JSON.stringify(payload), { status, headers: { 'content-type': 'application/json' } })

const settings = () => ({ baseURL: ENDPOINT, requestTimeoutMs: 5000 })

test('nativeEndpoint accepts only the Beijing AgentStudio shape', () => {
  assert.equal(nativeEndpoint(`${ENDPOINT}/`), ENDPOINT)
  for (const bad of [
    'http://e2e-ws.cn-beijing.maas.aliyuncs.com/api/v1/agentstudio',
    'https://e2e-ws.cn-hangzhou.maas.aliyuncs.com/api/v1/agentstudio',
    'https://e2e-ws.cn-beijing.maas.aliyuncs.com/api/v2/agentstudio',
    'https://e2e-ws.cn-beijing.maas.aliyuncs.com/agentstudio',
    `https://${ENDPOINT.slice(8)}/?x=1`,
  ]) {
    assert.throws(() => nativeEndpoint(bad), error => error instanceof AutomationError && error.code === 'configuration', bad)
  }
})

test('a missing key fails auth before any request', async () => {
  const { fetcher, requests } = mockFetch()
  const api = new AutomationApi(settings(), async () => undefined, fetcher)
  await assert.rejects(api.catalog('', signal()), error => error instanceof AutomationError && error.code === 'auth')
  assert.equal(requests.length, 0)
})

test('the catalog request carries the archived flag, pagination, and Bearer auth', async () => {
  const { fetcher, requests } = mockFetch([{ match: url => url.includes('deployments'), response: () => jsonResponse({ data: [], next_page: null }) }])
  const api = new AutomationApi(settings(), async () => KEY, fetcher)
  await api.catalog('', signal())
  const { url, init } = requests[0]
  assert.match(url, /^https:\/\/e2e-mock-ws\.cn-beijing\.maas\.aliyuncs\.com\/api\/v1\/agentstudio\/deployments\?include_archived=true&limit=100$/)
  assert.equal(init.headers.Authorization, `Bearer ${KEY}`)
  assert.equal(init.headers.BAILIAN_AGENTS_API_ORIGIN, 'dsh-bailian-plugin')
  await api.catalog('page-2', signal())
  assert.match(requests[1].url, /[?&]page=page-2$/)
})

test('the archived filter advances past upstream pages containing only live tasks', async () => {
  const task = {
    id: 'dep_1', name: 'report', status: 'paused', agent: { id: 'agent_1', version: 1 },
    initial_events: [], updated_at: '2026-01-01T00:00:00Z',
  }
  const archived = { ...task, id: 'dep_2', archived_at: '2026-01-01T00:00:00Z' }
  const { fetcher, requests } = mockFetch([
    { match: url => new URL(url).searchParams.get('page') === 'mixed-page', response: () => jsonResponse({ data: [task, archived], next_page: null }) },
    { match: () => true, response: () => jsonResponse({ data: [task], next_page: 'mixed-page' }) },
  ])
  const api = new AutomationApi(settings(), async () => KEY, fetcher)
  const result = await api.taskList('', { keyword: 'report', status: 'archived' }, signal())
  assert.deepEqual(result.data.map(task => task.id), ['dep_2'])
  assert.equal(result.next_page, null)
  assert.deepEqual(requests.map(({ url }) => Object.fromEntries(new URL(url).searchParams)), [
    { include_archived: 'true', keyword: 'report', limit: '10' },
    { include_archived: 'true', keyword: 'report', limit: '10', page: 'mixed-page' },
  ])
})

test('status codes map to sanitized failure codes', async () => {
  const rows = [[401, 'auth'], [403, 'permission'], [404, 'not-found'], [409, 'conflict'], [429, 'rate-limit'], [500, 'request']]
  for (const [status, code] of rows) {
    const { fetcher } = mockFetch([{ match: () => true, response: () => jsonResponse({ error: 'x' }, status) }])
    const api = new AutomationApi(settings(), async () => KEY, fetcher)
    await assert.rejects(api.detail(automationId('dep_1'), signal()), error => error instanceof AutomationError && error.code === code && !error.uncertain, `${status}`)
  }
})

test('a 5xx response to a mutation marks the outcome uncertain', async () => {
  const { fetcher } = mockFetch([{ match: (url, method) => method === 'POST', response: () => jsonResponse({ error: 'x' }, 502) }])
  const api = new AutomationApi(settings(), async () => KEY, fetcher)
  await assert.rejects(api.create({ name: 't' }, signal()), error => error instanceof AutomationError && error.code === 'request' && error.uncertain)
})

test('a transport failure on a mutation is uncertain, on a read it is not', async () => {
  const { fetcher } = mockFetch()
  const api = new AutomationApi(settings(), async () => KEY, fetcher)
  await assert.rejects(api.create({}, signal()), error => error instanceof AutomationError && error.code === 'transport' && error.uncertain)
  await assert.rejects(api.catalog('', signal()), error => error instanceof AutomationError && error.code === 'transport' && !error.uncertain)
})

test('an invalid JSON body fails invalid-response', async () => {
  const { fetcher } = mockFetch([{ match: () => true, response: () => new Response('not json', { status: 200, headers: { 'content-type': 'application/json' } }) }])
  const api = new AutomationApi(settings(), async () => KEY, fetcher)
  await assert.rejects(api.runs(automationId('dep_1'), '', signal()), error => error instanceof AutomationError && error.code === 'invalid-response')
})

test('artifact downloads verify session ownership before fetching content', async () => {
  const file = { id: 'file_1', filename: 'report.bin', size_bytes: 3, downloadable: true,
    scope: { type: 'session', id: 'ses_1' } }
  const { fetcher, requests } = mockFetch([{ match: url => url.endsWith('/files/file_1'), response: () => jsonResponse(file) }])
  const api = new AutomationApi(settings(), async () => KEY, fetcher)
  await assert.rejects(api.downloadArtifact(automationId('ses_2'), automationId(file.id), signal()), error => error.code === 'not-found')
  assert.equal(requests.length, 1)
})

test('artifact downloads enforce the byte limit even if metadata understates the size', async () => {
  const file = { id: 'file_1', filename: 'report.bin', size_bytes: 3, downloadable: true,
    scope: { type: 'session', id: 'ses_1' } }
  let cancelled = false
  const { fetcher } = mockFetch([
    { match: url => url.endsWith('/files/file_1'), response: () => jsonResponse(file) },
    { match: url => url.endsWith('/files/file_1/content'), response: () => new Response(new ReadableStream({
      pull(controller) { controller.enqueue(new Uint8Array(3 * 1024 * 1024)) },
      cancel() { cancelled = true },
    })) },
  ])
  const api = new AutomationApi(settings(), async () => KEY, fetcher)
  await assert.rejects(api.downloadArtifact(automationId('ses_1'), automationId(file.id), signal()), error => error.code === 'request')
  assert.equal(cancelled, true)
})

test('the events projection renders status, errors, and paired tool calls', async () => {
  const events = [
    { id: 'ev_1', type: 'message', role: 'assistant', content: [{ type: 'text', text: 'hello' }] },
    { id: 'ev_2', type: 'session_status', role: '', content: [{ type: 'data', data: { session_status: 'completed', stop_reason: { type: 'stop' } } }] },
    { id: 'ev_3', type: 'error', role: '', content: [], error: { code: 'E_X', message: 'boom' } },
    { id: 'ev_4', type: 'tool_call', role: '', content: [{ type: 'data', data: { call_id: 'c1', name: 'search', arguments: { q: 'x' } } }] },
    { id: 'ev_5', type: 'tool_call_output', role: '', content: [{ type: 'data', data: { call_id: 'c1', output: 'result text' } }], is_error: false },
  ]
  const { fetcher } = mockFetch([{ match: url => url.includes('/events'), response: () => jsonResponse({ data: events, next_page: null }) }])
  const api = new AutomationApi(settings(), async () => KEY, fetcher)
  const page = await api.events(automationId('ses_1'), '', signal())
  assert.equal(page.next_page, null)
  const [message, status, error, call, output] = page.data
  assert.equal(message.text, 'hello')
  assert.equal(status.text, 'completed · stop')
  assert.equal(error.text, 'E_X: boom')
  assert.deepEqual([call.tool.name, call.tool.arguments, call.tool.failed], ['search', '{"q":"x"}', false])
  assert.equal(output.tool.output, 'result text')
})

test('taskText admits one plain user message and rejects anything richer', () => {
  const plain = {
    id: automationId('dep_1'), name: 't', agent: { id: automationId('ag_1'), version: 1 }, status: 'active',
    initial_events: [{ type: 'message', role: 'user', content: [{ type: 'text', text: 'run this' }] }],
    updated_at: '2026-01-01T00:00:00Z',
  }
  assert.equal(taskText(plain), 'run this')
  const rich = { ...plain, initial_events: [{ type: 'message', role: 'user', content: [{ type: 'image_url', image_url: {} }] }] }
  assert.equal(taskText(rich), null)
})

test('the create schema pins the cron shape and the timezone', () => {
  const base = { name: 'task', prompt: 'do', expression: '0 9 * * *', timezone: 'Asia/Shanghai', agentId: 'ag_1', version: 1, environmentId: '' }
  assert.equal(createTaskSchema.safeParse(base).success, true)
  assert.equal(createTaskSchema.safeParse({ ...base, expression: '0 9 * *' }).success, false)
  assert.equal(createTaskSchema.safeParse({ ...base, timezone: 'Mars/Olympus' }).success, false)
  assert.equal(createTaskSchema.safeParse({ ...base, name: '   ' }).success, false)
  assert.equal(taskFieldsSchema.safeParse({ name: 'task', prompt: 'do', expression: '*/5 * * * *', timezone: 'UTC' }).success, true)
})
