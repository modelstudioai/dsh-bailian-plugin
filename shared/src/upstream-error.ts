export interface UpstreamErrorDetails {
  status?: number
  code?: string
  requestId?: string
  detail?: string
}

const record = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined

export function upstreamError(body: unknown, apiKey: string, status?: number, headers?: Headers): UpstreamErrorDetails {
  const data = record(body)
  const error = record(data?.error)
  const identifier = (value: unknown) => typeof value === 'string' && /^[\w.-]{1,200}$/.test(value)
    && (!apiKey || !value.includes(apiKey)) ? value : undefined
  const code = identifier(error?.code ?? data?.error_code ?? data?.code)
  const requestId = identifier(data?.request_id ?? error?.request_id ?? headers?.get('x-request-id') ?? headers?.get('x-acs-request-id'))
  const message = [error?.message, data?.error_msg, data?.error_message, data?.message, data?.error, body]
    .find(value => typeof value === 'string' && value.trim())
  const hidden = '[已隐藏]'
  const detail = typeof message === 'string' ? (apiKey ? message.replaceAll(apiKey, hidden) : message)
    .replace(/\b(?:https?|wss?):\/\/[^\s<>"']+/gi, hidden)
    .replace(/\bBearer\s+[^\s,;<>"']+/gi, `Bearer ${hidden}`)
    .replace(/\b(api[_ -]?key|access[_ -]?token|token|password|secret|authorization|cookie|signature)\s*[:=]\s*(?:"[^"]*"|'[^']*'|[^\s,;<>]+)/gi, `$1=${hidden}`)
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, ' ').trim().slice(0, 2000) : undefined
  return {
    ...(status === undefined ? {} : { status }),
    ...(code ? { code } : {}),
    ...(requestId ? { requestId } : {}),
    ...(detail ? { detail } : {}),
  }
}
