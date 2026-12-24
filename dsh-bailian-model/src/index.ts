import type { Context } from '@deepseek-ai/cordis'
import { LlmError, resolveRetryPolicy } from '@deepseek-ai/dsh-llm'
import { PiAiAdapter, type ResolvedPiAiProviderProfile } from '@deepseek-ai/dsh-llm-pi-ai'
import { defaultProviderAuthContext, InMemoryCredentialStore, type Model, type Provider } from '@earendil-works/pi-ai'
import { openAICompletionsApi } from '@earendil-works/pi-ai/api/openai-completions.lazy'
import { BailianMarket } from './market.ts'
import type { MarketModel } from './market-types.ts'
import { bailianAccount } from '../../shared/src/account.ts'
import { bailianOriginHeaders } from '../../shared/src/config.js'
import { keyRef } from '../../shared/src/index.js'

export const name = 'bailian-model'
export const inject = ['bailianWorkspace', 'llm']

const route = 'bailian-beijing'
const displayName = '阿里云百炼 · 北京'
const api = openAICompletionsApi()

function profile(origin: string, catalog: MarketModel[]): ResolvedPiAiProviderProfile {
  const baseURL = `${origin}/compatible-mode/v1`
  const models: Model<'openai-completions'>[] = catalog.map(model => ({
    id: model.id,
    name: model.name,
    provider: route,
    api: 'openai-completions',
    baseUrl: baseURL,
    reasoning: false,
    input: ['text'],
    contextWindow: model.contextWindow ?? 32768,
    maxTokens: model.maxOutputTokens ?? model.contextWindow ?? 32768,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    compat: { thinkingFormat: 'qwen', supportsDeveloperRole: false, supportsStore: false, maxTokensField: 'max_tokens' },
  }))
  const piProvider: Provider = {
    id: route, name: displayName, baseUrl: baseURL,
    auth: { apiKey: { name: displayName, resolve: async ({ credential }) => ({ auth: { apiKey: credential?.key }, source: displayName }) } },
    getModels: () => models,
    stream: (model, context, options) => api.stream(model, context, options),
    streamSimple: (model, context, options) => options?.maxTokens === undefined
      ? api.stream(model, context, options)
      : api.streamSimple(model, context, options),
  }
  return {
    provider: route, displayName, api: 'openai-completions', apiKeyEnv: keyRef, baseURL, piProvider,
    headers: bailianOriginHeaders,
    streamIdleTimeoutMs: 120_000,
    maxRequestImageBytes: 1, maxRequestImages: 1, imageOffloadCountQuantum: 1,
    requestImageBudgetCount: 1, requestImagePixelBudget: 1,
    retryPolicy: resolveRetryPolicy({ mode: 'normal', maxRetries: 0 }, displayName),
    modelErrors: new Map(), configuredMaxTokens: new Map(),
  }
}

export function apply(ctx: Context) {
  const account = bailianAccount(ctx)
  ctx.plugin(BailianMarket, {
    regions: () => {
      const origin = account.apiHost.get()
      return origin ? { beijing: { baseURL: origin, apiKeyEnv: keyRef } } : {}
    },
    readKey: account.apiKey.get,
    requestHeaders: account.requestHeaders,
    timeoutMs: account.requestTimeout,
  })
  ctx.inject(['bailianMarket'], scope => {
    const lifetime = new AbortController()
    let profiles = new Map<string, ResolvedPiAiProviderProfile>()
    let active: { origin: string; key: string; task: Promise<ResolvedPiAiProviderProfile> } | undefined
    const clear = () => { active = undefined; profiles = new Map() }
    account.observeCredential(scope, clear)
    scope.effect(() => () => { lifetime.abort(); clear() })

    async function discover() {
      const origin = account.apiHost.get()
      const key = await account.apiKey.get()
      if (!origin || !key) {
        clear()
        return false
      }
      if (active?.origin !== origin || active.key !== key) {
        clear()
        const task = scope.bailianMarket.textModels('beijing', lifetime.signal).then(result => {
          if (!result.ok) throw new LlmError('无法加载模型目录，请检查阿里云百炼配置。', 'MODEL_CATALOG_UNAVAILABLE')
          return profile(origin, result.models)
        })
        active = { origin, key, task }
      }
      const pending = active
      try {
        const resolved = await pending.task
        if (pending !== active || origin !== account.apiHost.get()) return false
        if (profiles.get(route) !== resolved) profiles = new Map([[route, resolved]])
        return true
      } catch (error) {
        if (pending === active) clear()
        throw error
      }
    }

    class CatalogAdapter extends PiAiAdapter {
      override async listModels(provider: string) {
        return await discover() ? super.listModels(provider) : []
      }
      override async resolveModel(provider: string, model: string, signal?: AbortSignal) {
        await discover()
        return super.resolveModel(provider, model, signal)
      }
      override async prepareCall(provider: string, model: string, signal?: AbortSignal) {
        await discover()
        return super.prepareCall(provider, model, signal)
      }
    }
    const adapter = new CatalogAdapter({
      profiles: () => profiles,
      resolveApiKey: async (_provider, selected) => {
        const key = await account.apiKey.get()
        if (!key || selected.baseURL !== `${account.apiHost.get()}/compatible-mode/v1`) {
          throw new LlmError('请检查设置中的阿里云百炼配置。', 'MISSING_CREDENTIAL')
        }
        return key
      },
      auth: { credentials: new InMemoryCredentialStore(), authContext: defaultProviderAuthContext() },
    })
    scope.effect(() => scope.llm.registerAdapter([route], adapter))
  })
}
