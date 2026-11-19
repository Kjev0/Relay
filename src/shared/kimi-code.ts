import type { ProviderField, ProviderPreset } from './types'

// API/model IDs: https://www.kimi.com/code/docs/en/kimi-code/models.html
// Account-specific context limits are fetched from /models, not assumed from the plan's maximum.
export const KIMI_CODE_PRESET: ProviderPreset = {
  id: 'kimi-code',
  kind: 'openai-compatible',
  label: 'Kimi Code',
  description: 'Kimi Code with your local Kimi login, or a Kimi Code API key.',
  baseUrl: 'https://api.kimi.com/coding/v1',
  keyUrl: 'https://www.kimi.com/code/console',
  headers: { 'User-Agent': 'Relay' },
  needsKey: true,
  defaultModels: [
    { id: 'kimi-for-coding', label: 'Kimi for Coding', tools: true, vision: true, reasoning: true },
    { id: 'k3.1-pro', label: 'K3.1 Pro', tools: true, vision: true, reasoning: true },
    { id: 'k3.1-pro-highspeed', label: 'K3.1 Pro Highspeed', tools: true, vision: true, reasoning: true },
    { id: 'k3', label: 'K3', tools: true, vision: true, reasoning: true },
    { id: 'k3-256k', label: 'K3 256K', contextWindow: 262_144, tools: true, vision: true, reasoning: true },
    { id: 'kimi-for-coding-highspeed', label: 'Kimi for Coding Highspeed', contextWindow: 262_144, tools: true, vision: true, reasoning: true }
  ],
  extra: { kimiCodeAuth: true, streamUsage: true, supportsToolChoice: true, replayReasoning: true, effortStyle: 'kimi' }
}

export const KIMI_CODE_AUTH_FIELD: ProviderField = {
  key: 'kimiCodeAuth',
  label: 'Use Kimi credentials',
  type: 'toggle',
  default: false,
  help: 'Automatically find your Kimi CLI profile and reuse its login, credential slot and API region. Supports current and legacy installs, environment overrides and CLI-saved keys. OAuth tokens refresh automatically. Turn this off to enter a Kimi Code API key here instead.'
}
