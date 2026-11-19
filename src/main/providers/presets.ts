// Ready-made provider setups shown in "Add provider". Data only: each preset
// picks a kind from registry.ts and fills in the base URL, headers, models and
// protocol quirks. Adding an OpenAI-compatible service is one more entry here.
//
// `extra` is copied into ProviderConfig.extra when the preset is applied. Keys
// the adapters read:
//   openai-compatible  maxTokensField, streamUsage, systemRole, supportsToolChoice,
//                      supportsPdf, replayReasoning, effortStyle, effortNone,
//                      toolIdStyle, thinkTags, authHeader, extraBody, kimiCodeAuth
//   openai             authHeader, reasoningSummary
//   ollama             numCtx, keepAlive
//   anthropic          serverFallback
//   any kind           listModels: false when the model list endpoint does not
//                      return what can actually be called (Azure deployments)

import type { ModelInfo, ProviderPreset } from '@shared/types'
import { KIMI_CODE_PRESET } from '@shared/kimi-code'
import { ANTHROPIC_MODELS } from './anthropic'
import { GEMINI_MODELS } from './gemini'
import { OPENAI_MODELS } from './openai'

const model = (id: string, label: string, more: Partial<ModelInfo> = {}): ModelInfo => ({ id, label, tools: true, ...more })

export const PRESETS: ProviderPreset[] = [
  {
    id: 'anthropic',
    kind: 'anthropic',
    label: 'Anthropic',
    description: 'Claude models from Anthropic.',
    baseUrl: 'https://api.anthropic.com',
    keyUrl: 'https://platform.claude.com/settings/keys',
    needsKey: true,
    defaultModels: ANTHROPIC_MODELS
  },
  {
    id: 'openai',
    kind: 'openai',
    label: 'OpenAI',
    description: 'GPT models from OpenAI.',
    baseUrl: 'https://api.openai.com/v1',
    keyUrl: 'https://platform.openai.com/api-keys',
    needsKey: true,
    defaultModels: OPENAI_MODELS
  },
  {
    id: 'gemini',
    kind: 'gemini',
    label: 'Google Gemini',
    description: 'Gemini models with a key from Google AI Studio.',
    baseUrl: 'https://generativelanguage.googleapis.com',
    keyUrl: 'https://aistudio.google.com/apikey',
    needsKey: true,
    defaultModels: GEMINI_MODELS
  },
  {
    id: 'ollama',
    kind: 'ollama',
    label: 'Ollama',
    description: 'Models you run on this computer with Ollama. Pull a model, then refresh the list.',
    baseUrl: 'http://127.0.0.1:11434',
    needsKey: false,
    defaultModels: [],
    extra: { numCtx: 0, keepAlive: '10m' }
  },
  {
    id: 'lmstudio',
    kind: 'openai-compatible',
    label: 'LM Studio',
    description: 'Models loaded in LM Studio. Start its local server first.',
    baseUrl: 'http://127.0.0.1:1234/v1',
    needsKey: false,
    defaultModels: [],
    extra: { streamUsage: true, thinkTags: true }
  },
  {
    id: 'openrouter',
    kind: 'openai-compatible',
    label: 'OpenRouter',
    description: 'Hundreds of models from many labs with one key.',
    baseUrl: 'https://openrouter.ai/api/v1',
    keyUrl: 'https://openrouter.ai/settings/keys',
    headers: { 'X-OpenRouter-Title': 'Relay' },
    needsKey: true,
    defaultModels: [],
    extra: { streamUsage: true, effortStyle: 'openrouter', supportsToolChoice: true, supportsPdf: true }
  },
  {
    id: 'groq',
    kind: 'openai-compatible',
    label: 'Groq',
    description: 'Open models on Groq, tuned for fast responses.',
    baseUrl: 'https://api.groq.com/openai/v1',
    keyUrl: 'https://console.groq.com/keys',
    needsKey: true,
    defaultModels: [
      model('openai/gpt-oss-120b', 'GPT-OSS 120B', { contextWindow: 131_072, reasoning: true }),
      model('llama-3.3-70b-versatile', 'Llama 3.3 70B', { contextWindow: 131_072 }),
      model('llama-3.1-8b-instant', 'Llama 3.1 8B', { contextWindow: 131_072 })
    ],
    extra: { streamUsage: true, effortStyle: 'reasoning_effort', supportsToolChoice: true }
  },
  {
    id: 'deepseek',
    kind: 'openai-compatible',
    label: 'DeepSeek',
    description: 'DeepSeek V4 models.',
    baseUrl: 'https://api.deepseek.com',
    keyUrl: 'https://platform.deepseek.com/api_keys',
    needsKey: true,
    defaultModels: [
      model('deepseek-v4-pro', 'DeepSeek V4 Pro', { reasoning: true, vision: false }),
      model('deepseek-flash', 'DeepSeek Flash', { reasoning: true, vision: false })
    ],
    // with tools, DeepSeek rejects the next request unless reasoning_content is sent back
    extra: { streamUsage: true, replayReasoning: true, effortStyle: 'deepseek' }
  },
  KIMI_CODE_PRESET,
  {
    id: 'mistral',
    kind: 'openai-compatible',
    label: 'Mistral',
    description: 'Models from Mistral AI.',
    baseUrl: 'https://api.mistral.ai/v1',
    keyUrl: 'https://console.mistral.ai/api-keys',
    needsKey: true,
    defaultModels: [
      model('mistral-large-latest', 'Mistral Large', { vision: true }),
      model('mistral-medium-latest', 'Mistral Medium'),
      model('mistral-small-latest', 'Mistral Small')
    ],
    // Mistral rejects unknown request fields, so stream_options stays off
    extra: { streamUsage: false, effortStyle: 'reasoning_effort', effortNone: true, toolIdStyle: 'mistral', supportsToolChoice: true }
  },
  {
    id: 'xai',
    kind: 'openai',
    label: 'xAI',
    description: 'Grok models from xAI.',
    baseUrl: 'https://api.x.ai/v1',
    keyUrl: 'https://console.x.ai',
    needsKey: true,
    defaultModels: [model('grok-4.7', 'Grok 4.7', { contextWindow: 500_000, reasoning: true }), model('grok-4.6', 'Grok 4.6', { reasoning: true })]
  },
  {
    id: 'together',
    kind: 'openai-compatible',
    label: 'Together AI',
    description: 'Open models hosted by Together AI.',
    baseUrl: 'https://api.together.ai/v1',
    keyUrl: 'https://api.together.ai/settings/api-keys',
    needsKey: true,
    defaultModels: [],
    extra: { streamUsage: true, replayReasoning: true }
  },
  {
    id: 'fireworks',
    kind: 'openai-compatible',
    label: 'Fireworks AI',
    description: 'Open models hosted by Fireworks.',
    baseUrl: 'https://api.fireworks.ai/inference/v1',
    keyUrl: 'https://fireworks.ai/account/api-keys',
    needsKey: true,
    defaultModels: [],
    extra: { streamUsage: true }
  },
  {
    id: 'azure-openai',
    kind: 'openai',
    label: 'Azure OpenAI',
    description: 'OpenAI models deployed in your Azure resource. Replace YOUR-RESOURCE in the URL and use deployment names as model ids.',
    baseUrl: 'https://YOUR-RESOURCE.openai.azure.com/openai/v1',
    keyUrl: 'https://portal.azure.com',
    needsKey: true,
    defaultModels: [],
    extra: { authHeader: 'api-key', listModels: false }
  },
  {
    id: 'custom',
    kind: 'openai-compatible',
    label: 'Custom server',
    description: 'Any server with an OpenAI-style /chat/completions endpoint, such as vLLM or llama.cpp. The base URL usually ends in /v1.',
    needsKey: false,
    defaultModels: [],
    extra: { streamUsage: true, thinkTags: true }
  }
]

export function getPreset(id: string | undefined): ProviderPreset | undefined {
  return id ? PRESETS.find((p) => p.id === id) : undefined
}
