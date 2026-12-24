import { appendFileSync } from 'node:fs'
const original = globalThis.fetch
const origin = process.env.DSH_E2E_LIVE_ORIGIN
const dest = process.env.DSH_E2E_WIRE_LOG
const routes = [
  ['/api/v1/models', 'models'], ['/api/v1/mcp/servers', 'mcp'], ['/api/v1/skills', 'skills'],
  ['/api/v1/agentstudio/deployments', 'deployments'], ['/compatible-mode/v1/agents/sessions', 'agents'],
  ['/compatible-mode/v1/agents/environments', 'sandboxes'],
  ['/compatible-mode/v1/chat/completions', 'model-inference'],
]
globalThis.fetch = async function (input, init) {
  const url = new URL(input instanceof Request ? input.url : input)
  let operation = init?.method ?? (input instanceof Request ? input.method : 'GET')
  const health = operation === 'GET' && url.pathname === '/compatible-mode/v1/agents/sessions' && url.searchParams.get('limit') === '1'
  const label = url.origin === origin ? (health ? 'cloud-connection' : routes.find(([prefix]) => url.pathname.startsWith(prefix))?.[1]) : undefined
  const sessionId = label === 'agents' ? url.pathname.match(/^\/compatible-mode\/v1\/agents\/sessions\/([A-Za-z0-9_-]+)(?:\/|$)/)?.[1] : undefined
  if (label === 'agents') {
    if (url.pathname.endsWith('/turns')) operation += ' turns'
    if (url.pathname.endsWith('/items')) operation += ' items'
    if (url.pathname.endsWith('/events')) operation += ' events'
  }
  try {
    const response = await original(input, init)
    if (label) {
      const sse = label === 'agents' && response.headers.get('content-type')?.includes('text/event-stream')
      appendFileSync(dest, JSON.stringify({ label, operation, status: response.status, ...(sse ? { sse } : {}), sessionId }) + '\n')
    }
    return response
  } catch (error) {
    if (label) appendFileSync(dest, JSON.stringify({ label, operation, failure: error.cause?.code ?? error.name }) + '\n')
    throw error
  }
}
