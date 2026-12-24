/**
 * Agent-scoped Bailian MCP connection. The Host owns this plugin's Fiber and
 * disposes it when its workspace binding ends. Server instructions, resources,
 * prompts, and automatic reconnection are not supported by this tool-only bridge.
 * @module
 */
import { createHash } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import { createMcpToolDefinition } from '@deepseek-ai/dsh-mcp-client'
import {
  Client,
  SSEClientTransport,
  StreamableHTTPClientTransport,
  type Transport,
} from '@modelcontextprotocol/client'

/** Internal programmatic plugin name. */
export const name = 'bailian-workspace-connection'

/** Registration is scoped by the injected Agent tool registry. */
export const inject = ['tools']

/** Resolved Host configuration; credentials remain in this connection only. */
export interface Config {
  /** Stable workspace-local namespace for model-facing tool names. */
  serverName: string
  /** HTTP or HTTPS MCP endpoint, without URL credentials. */
  endpoint: string
  /** Transport selected by the workspace binding. */
  transport: 'streamable-http' | 'sse'
  /** Bearer credential sent on GET and POST, never persisted by this module. */
  apiKey: string
  requestHeaders?: Readonly<Record<string, string>>
  /** Total connection and initial discovery budget in milliseconds. */
  startupTimeoutMs: number
  /** Per-call and subsequent discovery budget in milliseconds. */
  toolCallTimeoutMs: number
  /** Budget for transport closure and owned request settlement in milliseconds. */
  closeTimeoutMs: number
  /**
   * Deliver the owned cleanup function synchronously before connection work starts.
   * @param close - aborts requests and withdraws tools; repeated calls return the same
   * bounded promise, rejecting generically when cleanup cannot be confirmed.
   */
  onCleanupReady: (close: () => Promise<void>) => void
  /**
   * Report readiness only after initial registration; failed requires off/on to retry.
   * @param state - connection state; ordinary binding disposal emits no new state.
   */
  onState: (state: 'connecting' | 'ready' | 'failed') => void
  onTools?: (names: string[]) => void
}

/** SDK-listed tool, retained intact for v2 call validation. */
type ListedTool = Awaited<ReturnType<Client['listTools']>>['tools'][number]

/** Normalize lossy names with the same identity hash as the public MCP bridge. */
function toolName(serverName: string, rawName: string): string {
  const joined = `mcp__${serverName}__${rawName}`
  const normalized = joined.replace(/[^A-Za-z0-9_-]/g, '_')
  if (normalized === joined && normalized.length <= 64) return normalized
  const hash = createHash('sha256').update(`${serverName}\0${rawName}`).digest('hex').slice(0, 12)
  return `${normalized.slice(0, 51)}_${hash}`
}

/** Redact all JSON text; only canonical content-block payloads retain their binary encoding. */
function redactResult(
  value: unknown,
  redact: (text: string) => string,
  location: 'result' | 'content' | 'resource' | 'json' = 'result',
): unknown {
  if (typeof value === 'string') return redact(value)
  if (Array.isArray(value)) return value.map(item => redactResult(item, redact, 'json'))
  if (typeof value !== 'object' || value === null) return value
  const record = value as Record<string, unknown>
  return Object.fromEntries(Object.entries(record).map(([key, item]) => {
    if (location === 'result' && key === 'content' && Array.isArray(item)) {
      return [key, item.map(block => redactResult(block, redact, 'content'))]
    }
    const binary = (location === 'content' && key === 'data' && (record.type === 'image' || record.type === 'audio'))
      || (location === 'resource' && key === 'blob')
    const nested = location === 'content' && record.type === 'resource' && key === 'resource' ? 'resource' : 'json'
    return [redact(key), binary ? item : redactResult(item, redact, nested)]
  }))
}

/** Await a request without letting an uncooperative SDK delay cancellation. */
function interrupt<T>(task: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = (): void => reject(new Error('MCP workspace operation cancelled'))
    signal.addEventListener('abort', abort, { once: true })
    if (signal.aborted) abort()
    void task.then(
      value => { signal.removeEventListener('abort', abort); resolve(value) },
      () => { signal.removeEventListener('abort', abort); reject(new Error('MCP workspace operation failed')) },
    )
  })
}

/** Bound cleanup separately from the already-aborted connection lifetime. */
async function closeWithin(task: Promise<void>, timeoutMs: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    await Promise.race([
      task,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error('MCP workspace cleanup timed out')), timeoutMs)
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

/**
 * Connect and register tools in the caller's Agent scope. Startup failure rejects
 * with safe diagnostics after bounded cleanup. Disposal aborts requests, removes
 * tools before closing, and rejects the delivered cleanup promise with a generic
 * error if cleanup fails or does not settle. The Host must await that promise;
 * Cordis disposal completion does not confirm cleanup success.
 * Transport or discovery failure removes tools and reports failed without retry.
 * @param ctx - Agent plugin context providing its scoped tools service.
 * @param config - resolved transport, credential, deadlines, cleanup owner, and state observer.
 * @returns connection readiness after the initial tool generation is registered.
 */
export async function apply(ctx: Context, config: Config): Promise<void> {
  const owner = new AbortController()
  const pending = new Set<Promise<unknown>>()
  const registrations = new Set<() => void>()
  let client: Client | undefined
  let transport: Transport | undefined
  let stopping: Promise<void> | undefined
  let cleanupFailed = false
  let state: Parameters<Config['onState']>[0] | undefined
  let syncChain: Promise<void> = Promise.resolve()
  const redact = (text: string): string => config.apiKey.length === 0
    ? text
    : text.split(config.apiKey).join('[redacted]')

  function report(next: Parameters<Config['onState']>[0]): void {
    if (state === next) return
    state = next
    try { config.onState(next) }
    catch (error) {
      // Callback diagnostics may contain credentials; never propagate them.
      throw new Error('MCP workspace state reporting failed')
    }
  }

  function reportFailed(): void {
    try { report('failed') }
    catch (error) {
      cleanupFailed = true
      ctx.logger.error('MCP workspace state reporting failed; disable this binding and restart the Host')
    }
  }

  function clearTools(): void {
    config.onTools?.([])
    for (const dispose of registrations) {
      try {
        dispose()
        registrations.delete(dispose)
      } catch (error) {
        // Unknown registry state prevents a successful cleanup report.
        cleanupFailed = true
      }
    }
  }

  function stop(): Promise<void> {
    if (stopping !== undefined) return stopping
    const completion = Promise.withResolvers<void>()
    stopping = completion.promise
    owner.abort()
    clearTools()
    const work = async (): Promise<void> => {
      try {
        if (client?.transport !== undefined) await client.close()
        else if (transport !== undefined) await transport.close()
      } catch (error) {
        // Still await requests even when transport closure fails.
        cleanupFailed = true
      }
      await Promise.allSettled([...pending])
      await syncChain
    }
    void closeWithin(work(), config.closeTimeoutMs).then(() => {
      if (cleanupFailed) {
        reportFailed()
        completion.reject(new Error('MCP workspace cleanup failed; disable this binding and restart the Host'))
      } else completion.resolve()
    }, () => {
      cleanupFailed = true
      reportFailed()
      completion.reject(new Error('MCP workspace cleanup failed; disable this binding and restart the Host'))
    })
    return stopping
  }

  function lost(): void {
    if (owner.signal.aborted) return
    const closure = stop()
    reportFailed()
    void closure.catch(() => {
      // The effect retains this same rejection for its disposal caller.
      ctx.logger.error('MCP workspace cleanup failed; disable this binding and restart the Host')
    })
  }

  // Cordis announces final unload before waiting for an unfinished async apply.
  ctx.on('internal/plugin', fiber => {
    if (fiber === ctx.fiber && fiber.uid === null) return stop()
  }, { global: true })
  ctx.effect(() => stop, 'bailian-workspace-connection')

  function request<T>(signal: AbortSignal, operation: (signal: AbortSignal) => Promise<T>): Promise<T> {
    if (signal.aborted || owner.signal.aborted) return Promise.reject(new Error('MCP workspace operation cancelled'))
    const combined = AbortSignal.any([signal, owner.signal])
    const task = Promise.resolve().then(() => {
      if (combined.aborted) throw new Error('MCP workspace operation cancelled')
      return operation(combined)
    })
    pending.add(task)
    void task.then(() => pending.delete(task), () => pending.delete(task))
    return interrupt(task, combined)
  }

  async function sync(signal: AbortSignal): Promise<void> {
    const connected = client
    if (connected === undefined || owner.signal.aborted) return
    if (signal.aborted) throw new Error('MCP workspace tool discovery cancelled')
    const response = connected.getServerCapabilities()?.tools === undefined
      ? { tools: [] }
      : await request(signal, cancellation => connected.listTools(undefined, {
        signal: cancellation, timeout: config.toolCallTimeoutMs, cacheMode: 'refresh',
      }))
    if (owner.signal.aborted) return
    if (signal.aborted) throw new Error('MCP workspace tool discovery cancelled')
    const definitions = new Map<string, ReturnType<typeof createMcpToolDefinition>>()
    for (const tool of response.tools) {
      const publicName = toolName(config.serverName, tool.name)
      if (definitions.has(publicName)) throw new Error('MCP workspace tool discovery failed')
      definitions.set(publicName, definition(connected, tool, publicName))
    }
    if (owner.signal.aborted) return
    if (signal.aborted) throw new Error('MCP workspace tool discovery cancelled')
    clearTools()
    if (cleanupFailed) throw new Error('MCP workspace tool cleanup failed')
    for (const tool of definitions.values()) {
      if (owner.signal.aborted) return
      if (signal.aborted) throw new Error('MCP workspace tool discovery cancelled')
      registrations.add(ctx.tools.register(tool))
      if (owner.signal.aborted) clearTools()
    }
    if (!owner.signal.aborted) config.onTools?.([...definitions.keys()])
  }

  function definition(connected: Client, tool: ListedTool, publicName: string): ReturnType<typeof createMcpToolDefinition> {
    return createMcpToolDefinition(ctx, {
      name: publicName,
      rawName: tool.name,
      description: redact(tool.description ?? ''),
      inputSchema: tool.inputSchema,
      outputSchema: tool.outputSchema,
      taskRequired: tool.execution?.taskSupport === 'required',
      call: async (args, execution) => {
        const deadline = new AbortController()
        const timer = setTimeout(() => deadline.abort(), config.toolCallTimeoutMs)
        try {
          const result = await request(AbortSignal.any([execution.signal, deadline.signal]), signal => connected.callTool(
            { name: tool.name, arguments: args },
            { signal, timeout: config.toolCallTimeoutMs, toolDefinition: tool },
          ))
          if (owner.signal.aborted || execution.signal.aborted || deadline.signal.aborted) {
            throw new Error('MCP workspace tool call cancelled')
          }
          if (result.isError === true) {
            return { isError: true, content: [{ type: 'text', text: 'MCP workspace tool call failed' }] }
          }
          return redactResult(result, redact)
        } catch (error) {
          throw new Error('MCP workspace tool call failed or was cancelled')
        } finally {
          clearTimeout(timer)
        }
      },
    })
  }

  function enqueueSync(signal: AbortSignal): Promise<void> {
    const next = syncChain.then(() => sync(signal))
    syncChain = next.then(() => undefined, () => undefined)
    return interrupt(next, AbortSignal.any([owner.signal, signal]))
  }

  const startup = new AbortController()
  const timer = setTimeout(() => startup.abort(), config.startupTimeoutMs)
  try {
    config.onCleanupReady(stop)
    if (owner.signal.aborted) throw new Error('MCP workspace connection cancelled')
    report('connecting')
    const url = new URL(config.endpoint)
    if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) {
      throw new Error('MCP workspace endpoint is invalid')
    }
    const authHeaders = { ...config.requestHeaders, Authorization: `Bearer ${config.apiKey}` }
    const authenticatedFetch: typeof fetch = (input, init) => {
      const headers = new Headers(init?.headers)
      for (const [name, value] of Object.entries(authHeaders)) headers.set(name, value)
      const signals = [owner.signal]
      if (init?.signal) signals.push(init.signal)
      return fetch(input, { ...init, headers, signal: AbortSignal.any(signals), redirect: 'error' })
    }
    const options = {
      authProvider: { token: async () => config.apiKey },
      requestInit: { headers: authHeaders },
      fetch: authenticatedFetch,
    }
    transport = config.transport === 'sse'
      ? new SSEClientTransport(url, options)
      : new StreamableHTTPClientTransport(url, {
        ...options,
        reconnectionOptions: {
          maxRetries: 0,
          maxReconnectionDelay: config.toolCallTimeoutMs,
          initialReconnectionDelay: config.toolCallTimeoutMs,
          reconnectionDelayGrowFactor: 1,
        },
      })
    const wire = transport
    const start = wire.start.bind(wire)
    const close = wire.close.bind(wire)
    wire.start = async () => {
      if (owner.signal.aborted) throw new Error('MCP workspace connection cancelled')
      await start()
      if (owner.signal.aborted) {
        try { await close() }
        catch (error) { cleanupFailed = true }
        throw new Error('MCP workspace connection cancelled')
      }
    }
    client = new Client({ name, version: '1.0.0' }, { capabilities: {} })
    const connected = client
    connected.onclose = lost
    connected.onerror = lost
    connected.setNotificationHandler('notifications/tools/list_changed', async () => {
      const deadline = new AbortController()
      const notificationTimer = setTimeout(() => deadline.abort(), config.toolCallTimeoutMs)
      try { await enqueueSync(deadline.signal) }
      catch (error) { lost() }
      finally { clearTimeout(notificationTimer) }
    })
    await request(startup.signal, signal => connected.connect(wire, { signal, timeout: config.startupTimeoutMs }))
    if (startup.signal.aborted || owner.signal.aborted) throw new Error('MCP workspace connection cancelled')
    await enqueueSync(startup.signal)
    if (startup.signal.aborted || owner.signal.aborted) throw new Error('MCP workspace connection cancelled')
    report('ready')
  } catch (error) {
    if (!owner.signal.aborted) reportFailed()
    await stop()
    throw new Error('MCP workspace connection failed or was cancelled; disable and enable this binding to retry')
  } finally {
    clearTimeout(timer)
  }
}
