// Every provider implementation (one per wire protocol). To add a provider:
//   1. create src/main/providers/<name>.ts exporting a ProviderDefinition
//      (stream() maps the API onto StreamEvent; see anthropic.ts for a full example)
//   2. import it here and append it to PROVIDERS
// The settings form, model picker and agent loop read this list, so nothing else changes.
// A service that speaks an existing protocol only needs a preset in presets.ts.

import type { ProviderDefinitionInfo } from '@shared/types'
import { anthropic } from './anthropic'
import { gemini } from './gemini'
import { ollama } from './ollama'
import { openai } from './openai'
import { openaiCompatible } from './openai-compatible'
import type { ProviderDefinition } from './types'

export const PROVIDERS: ProviderDefinition[] = [
  anthropic,
  openai,
  gemini,
  ollama,
  openaiCompatible
]

export function getProvider(kind: string): ProviderDefinition | undefined {
  return PROVIDERS.find((p) => p.kind === kind)
}

/** Plain data for the renderer (no functions). */
export function providerInfos(): ProviderDefinitionInfo[] {
  return PROVIDERS.map((p) => ({
    kind: p.kind,
    label: p.label,
    description: p.description,
    icon: p.icon,
    defaultBaseUrl: p.defaultBaseUrl,
    baseUrlEditable: p.baseUrlEditable,
    needsKey: p.needsKey,
    keyUrl: p.keyUrl,
    docsUrl: p.docsUrl,
    canListModels: p.canListModels && typeof p.listModels === 'function',
    defaultModels: p.defaultModels.map((m) => ({ ...m })),
    extraFields: p.extraFields?.map((f) => ({ ...f, options: f.options?.map((o) => ({ ...o })) }))
  }))
}
