import { z } from 'zod'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '../../dsh-bailian-model/src/market.ts'
import type { MarketModel } from '../../dsh-bailian-model/src/market-types.ts'
import type { AgentsApi } from './agents-api.ts'

const count = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER)
const counters = z.object({
  input_tokens: count,
  output_tokens: count,
  total_tokens: count,
  input_tokens_details: z.object({ cached_tokens: count }).nullish(),
  output_tokens_details: z.object({ reasoning_tokens: count }).nullish(),
}).refine(value => (value.input_tokens_details?.cached_tokens ?? 0) <= value.input_tokens)

function tokens(value: unknown) {
  const result = counters.safeParse(value)
  if (!result.success) return null
  return { input: result.data.input_tokens, output: result.data.output_tokens, total: result.data.total_tokens,
    cached: result.data.input_tokens_details?.cached_tokens ?? null,
    reasoning: result.data.output_tokens_details?.reasoning_tokens ?? null }
}

function perToken(model: MarketModel, labels: string[]) {
  const entries = model.prices.flatMap(range => range.items.filter(item =>
    labels.includes(item.name.toLowerCase().replace(/\s+/g, '').replaceAll('（', '(').replaceAll('）', ')'))))
  if (entries.length !== 1) return undefined
  const { price, unit } = entries[0]
  const normalizedUnit = unit.toLowerCase().replace(/\s+/g, '').replace(/^元\//, '').replace(/^每/, '')
  const divisor = /^(?:千|1,?000)tokens?$/.test(normalizedUnit) ? 1_000
    : /^(?:百万|1,?000,?000)tokens?$/.test(normalizedUnit) ? 1_000_000 : undefined
  const amount = Number(price)
  if (divisor && /^\d+(?:\.\d+)?$/.test(price) && Number.isFinite(amount)) return amount / divisor
}

async function estimate(ctx: Context, modelId: string, usage: NonNullable<ReturnType<typeof tokens>>, signal: AbortSignal) {
  const directory = ctx.get('bailianMarket')
  if (!directory || usage.cached === null) return null
  const found = await directory.list({ region: 'beijing', search: modelId, page: 1, capability: '', provider: '', language: 'zh-CN' }, signal)
  const model = found.ok && found.models.find(item => item.id === modelId)
  if (!model || model.prices.length !== 1) return null
  const input = perToken(model, ['输入', 'input', '输入(缓存未命中)'])
  const output = perToken(model, ['输出', 'output'])
  const cached = perToken(model, ['输入(缓存命中)', 'cachedinput', '缓存命中'])
  if (input === undefined || output === undefined || (usage.cached > 0 && cached === undefined)) return null
  return (usage.input - usage.cached) * input + usage.cached * (cached ?? 0) + usage.output * output
}

export async function readUsage(ctx: Context, api: AgentsApi, id: string, signal: AbortSignal) {
  const [session, page] = await Promise.all([api.session(id, signal), api.turns(id, 20, signal)])
  if (session.id !== id || !Array.isArray(page.data)) throw new Error('阿里云百炼返回了无效的会话用量。')
  const model = typeof session.agent?.model === 'string' ? session.agent.model : null
  const usage = tokens(session.usage)
  const estimateCny = model && usage && session.agent?.multi_agent?.enabled !== true ? await estimate(ctx, model, usage, signal) : null
  return { model, usage, estimateCny, turns: page.data.filter(turn => !turn.subagent_id && typeof turn.id === 'string').map(turn => ({
    id: turn.id, status: turn.status, completedAt: count.safeParse(turn.completed_at).data ?? null, usage: tokens(turn.usage),
  })) }
}

export type SessionUsage = Awaited<ReturnType<typeof readUsage>>
