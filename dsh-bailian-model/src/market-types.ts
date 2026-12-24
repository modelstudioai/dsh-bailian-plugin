/** Official model-directory data exposed to the market UI. @module */
export interface MarketModel {
  id: string
  name: string
  description: string
  provider: string
  capabilities: string[]
  features: string[]
  inputs: string[]
  outputs: string[]
  contextWindow: number | null
  maxOutputTokens: number | null
  prices: { range: string; items: { name: string; price: string; unit: string }[] }[]
  published: string | null
}
/** One regional, server-filtered directory page. */
export type MarketResult = { ok: true; models: MarketModel[]; total: number } | {
  ok: false
  code: 'key-required' | 'endpoint-required' | 'unauthorized' | 'unavailable' | 'invalid-response' | 'invalid-query'
}
/** User-selected directory filters; pages start at one. */
export interface MarketQuery {
  region: string
  search: string
  capability: string
  provider: string
  page: number
  language: 'zh-CN' | 'en-US'
}
/**
 * Whether the current text adapter can expose this model for conversation.
 * @param model - official directory metadata.
 * @returns true for text generation with text input and text-only output; tool support is separate.
 */
export function supportsChat(model: MarketModel): boolean {
  return model.capabilities.includes('TG') && model.inputs.includes('Text') && model.outputs.length === 1 && model.outputs[0] === 'Text'
}
