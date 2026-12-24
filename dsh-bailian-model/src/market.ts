/** Authenticated official directory queries; credentials stay on the Host. @module */
import type { Context } from '@deepseek-ai/cordis'
import { Remote, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import { z } from 'zod'
import { supportsChat, type MarketModel, type MarketQuery, type MarketResult } from './market-types.ts'

const number = z.number().int().nullable().optional().transform(value => value != null && value > 0 ? value : null)
const entry = z.object({
  model: z.string().min(1), name: z.string(), description: z.string().default(''), provider: z.string().default(''),
  capabilities: z.array(z.string()).default([]), features: z.array(z.string()).default([]),
  published_time: z.string().nullable().optional(),
  inference_metadata: z.object({ request_modality: z.array(z.string()), response_modality: z.array(z.string()) }),
  model_info: z.object({ context_window: number, max_output_tokens: number }).optional(),
  prices: z.array(z.object({ range_name: z.string(), prices: z.array(z.object({
    price_name: z.string(), price: z.union([z.string(), z.number()]), price_unit: z.string(),
  })) })).default([]),
})
const responseSchema = z.object({ success: z.literal(true), output: z.object({ total: z.number().int().nonnegative(), models: z.array(entry) }) })
const querySchema = z.object({ region: z.string().regex(/^[a-z0-9-]+$/), search: z.string().max(200), capability: z.string().max(80), provider: z.string().max(80), page: z.number().int().min(1), language: z.enum(['zh-CN', 'en-US']) })

/** Host-owned references used by directory requests. */
interface MarketEndpoint { baseURL: string; catalogURL?: string }
export interface MarketOptions {
  regions: () => Readonly<Record<string, MarketEndpoint & { apiKeyEnv: string }>>
  readKey: (reference: string) => Promise<string | undefined>
  requestHeaders?: Readonly<Record<string, string>>
  timeoutMs: number
}
declare module '@deepseek-ai/cordis' { interface Context { bailianMarket: BailianMarket } }

/** Read-only regional catalog; failed queries never change saved model selections. */
export class BailianMarket extends TypertRemoteService {
  private readonly lifetime = new AbortController()
  constructor(ctx: Context, private readonly options: MarketOptions) {
    super(ctx, 'bailianMarket')
    ctx.effect(() => () => { this.lifetime.abort() })
  }

  /**
   * Query one official page with Host-held credentials and no redirect forwarding.
   * @param query - region, search, category, provider, page and display language.
   * @param signal - caller cancellation, combined with plugin lifetime and request timeout.
   * @returns sanitized catalog data or an actionable failure code; no credential or upstream error body is returned.
   */
  @Remote
  async list(query: MarketQuery, signal: AbortSignal): Promise<MarketResult> {
    if (!querySchema.safeParse(query).success) return { ok: false, code: 'invalid-query' }
    const regions = this.options.regions()
    const region = Object.hasOwn(regions, query.region) ? regions[query.region] : undefined
    if (!region) return { ok: false, code: 'invalid-query' }
    return this.readPage(region, query, signal, 18)
  }

  /**
   * Collect the complete regional text catalog before publishing any models.
   * @param regionId - configured region identifier.
   * @param signal - adapter lifetime cancellation.
   * @returns the text models from all pages, or the first failure without partial results.
   */
  async textModels(regionId: string, signal: AbortSignal): Promise<MarketResult> {
    const region = this.options.regions()[regionId]
    if (!region) return { ok: false, code: 'invalid-query' }
    const models = new Map<string, MarketModel>()
    for (let page = 1, total = 1; (page - 1) * 100 < total; page++) {
      if (signal.aborted || this.lifetime.signal.aborted) return { ok: false, code: 'unavailable' }
      const result = await this.readPage(region, { region: regionId, search: '', capability: '', provider: '', page, language: 'zh-CN' }, signal, 100)
      if (!result.ok) return result
      total = result.total
      if (!result.models.length && (page - 1) * 100 < total) return { ok: false, code: 'invalid-response' }
      for (const model of result.models) if (supportsChat(model)) models.set(model.id, model)
    }
    return { ok: true, models: [...models.values()], total: models.size }
  }

  private async readPage(region: ReturnType<MarketOptions['regions']>[string], query: MarketQuery, signal: AbortSignal, pageSize: number): Promise<MarketResult> {
    const endpoint = directoryEndpoint(region)
    if (!endpoint) return { ok: false, code: 'endpoint-required' }
    try {
      const key = await this.options.readKey(region.apiKeyEnv)
      if (!key) return { ok: false, code: 'key-required' }
      const url = new URL(endpoint)
      url.searchParams.set('page_no', String(query.page))
      url.searchParams.set('page_size', String(pageSize))
      url.searchParams.set('language', query.language)
      if (query.search) url.searchParams.set('name', query.search)
      if (query.capability) url.searchParams.set('capabilities', query.capability)
      if (query.provider) url.searchParams.set('providers', query.provider)
      const response = await fetch(url, { headers: { ...this.options.requestHeaders, Authorization: `Bearer ${key}` }, redirect: 'error',
        signal: AbortSignal.any([signal, this.lifetime.signal, AbortSignal.timeout(this.options.timeoutMs)]) })
      if (response.status === 401 || response.status === 403) return { ok: false, code: 'unauthorized' }
      if (!response.ok) return { ok: false, code: 'unavailable' }
      const parsed = responseSchema.safeParse(await response.json())
      if (!parsed.success) {
        this.ctx.logger.warn('Bailian catalog validation failed: %s', JSON.stringify(parsed.error.issues.map(({ path, code }) => ({ path, code }))))
        return { ok: false, code: 'invalid-response' }
      }
      return { ok: true, total: parsed.data.output.total, models: parsed.data.output.models.map(model => ({
        id: model.model, name: model.name, description: model.description, provider: model.provider,
        capabilities: model.capabilities, features: model.features,
        inputs: model.inference_metadata.request_modality, outputs: model.inference_metadata.response_modality,
        contextWindow: model.model_info?.context_window ?? null, maxOutputTokens: model.model_info?.max_output_tokens ?? null,
        published: model.published_time ?? null,
        prices: model.prices.map(range => ({ range: range.range_name, items: range.prices.map(price => ({ name: price.price_name, price: String(price.price), unit: price.price_unit })) })),
      })) }
    } catch (error) {
      // Transport failures and cancellation leave the stored model selection untouched.
      return { ok: false, code: 'unavailable' }
    }
  }
}

/**
 * Resolve the catalog endpoint independently of the inference endpoint.
 * @param region - user-owned HTTPS connection settings.
 * @returns explicit catalog URL, a documented derivation, or null when a workspace URL is required.
 */
export function directoryEndpoint(region: MarketEndpoint): string | null {
  if (region.catalogURL) return region.catalogURL
  const base = new URL(region.baseURL)
  if (base.hostname.endsWith('.maas.aliyuncs.com') || ['dashscope-intl.aliyuncs.com', 'cn-hongkong.dashscope.aliyuncs.com'].includes(base.hostname)) {
    return new URL('/api/v1/models', base).href
  }
  return null
}
