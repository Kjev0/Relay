// The provider form edits a local draft and only talks to main on Save, Fetch models or Test.
// These helpers turn presets, definitions and saved configs into drafts and back into a ProviderUpsert.

import type {
  ID,
  ModelInfo,
  ProviderConfig,
  ProviderDefinitionInfo,
  ProviderPreset,
  ProviderUpsert
} from '@shared/types'

export type Extra = Record<string, string | number | boolean>

export interface HeaderRow {
  /** Stable React key; rows have no identity of their own. */
  key: number
  name: string
  value: string
}

export interface ProviderDraft {
  id?: ID
  kind: string
  presetId?: string
  name: string
  baseUrl: string
  enabled: boolean
  /** A key is stored in main for this provider (from the saved config). */
  hasKey: boolean
  /** New key typed in the form; empty means "keep what is stored". */
  apiKey: string
  /** The stored key is deleted on save. */
  removeKey: boolean
  headers: HeaderRow[]
  models: ModelInfo[]
  extra: Extra
}

let rowSeq = 0
export const headerRow = (name = '', value = ''): HeaderRow => ({ key: ++rowSeq, name, value })

const rowsFrom = (headers: Record<string, string> | undefined): HeaderRow[] =>
  Object.entries(headers ?? {}).map(([name, value]) => headerRow(name, value))

const cloneModels = (models: ModelInfo[]): ModelInfo[] => models.map((m) => ({ ...m }))

export function fieldDefaults(def: ProviderDefinitionInfo | undefined): Extra {
  const out: Extra = {}
  for (const f of def?.extraFields ?? []) if (f.default !== undefined) out[f.key] = f.default
  return out
}

export function draftFromPreset(preset: ProviderPreset, def: ProviderDefinitionInfo): ProviderDraft {
  return {
    kind: preset.kind,
    presetId: preset.id,
    name: preset.label,
    baseUrl: preset.baseUrl ?? def.defaultBaseUrl ?? '',
    enabled: true,
    hasKey: false,
    apiKey: '',
    removeKey: false,
    headers: rowsFrom(preset.headers),
    // main also prefers the preset's list, even when it is empty (OpenRouter: fetch instead)
    models: cloneModels(preset.defaultModels),
    extra: { ...fieldDefaults(def), ...(preset.extra ?? {}) }
  }
}

export function draftFromDefinition(def: ProviderDefinitionInfo): ProviderDraft {
  return {
    kind: def.kind,
    name: def.label,
    baseUrl: def.defaultBaseUrl ?? '',
    enabled: true,
    hasKey: false,
    apiKey: '',
    removeKey: false,
    headers: [],
    models: cloneModels(def.defaultModels),
    extra: fieldDefaults(def)
  }
}

export function draftFromConfig(cfg: ProviderConfig): ProviderDraft {
  return {
    id: cfg.id,
    kind: cfg.kind,
    presetId: cfg.presetId,
    name: cfg.name,
    baseUrl: cfg.baseUrl ?? '',
    enabled: cfg.enabled,
    hasKey: cfg.hasKey,
    apiKey: '',
    removeKey: false,
    headers: rowsFrom(cfg.headers),
    models: cloneModels(cfg.models),
    extra: { ...(cfg.extra ?? {}) }
  }
}

/** Whether this provider must have a key. A preset can override its kind (LM Studio needs none). */
export function keyRequired(
  kind: string,
  presetId: string | undefined,
  definitions: ProviderDefinitionInfo[],
  presets: ProviderPreset[],
  extra?: Extra
): boolean {
  if (extra?.claudeCodeAuth === true) return false
  if (extra?.codexAuth === true) return false
  if (extra?.antigravityAuth === true) return false
  if (kind === 'openai-compatible' && extra?.kimiCodeAuth === true) return false
  const preset = presetId ? presets.find((p) => p.id === presetId) : undefined
  return preset?.needsKey ?? definitions.find((d) => d.kind === kind)?.needsKey ?? false
}

/** Returns a sentence describing the first problem, or null when the draft can be saved. */
export function validateDraft(d: ProviderDraft, def: ProviderDefinitionInfo | undefined): string | null {
  if (!def) return `This version of Relay has no "${d.kind}" provider type.`
  if (!d.name.trim()) return 'Give the provider a name.'
  const url = d.baseUrl.trim()
  if (def.baseUrlEditable) {
    if (!url && !def.defaultBaseUrl) return 'Enter the server address, for example http://127.0.0.1:8000/v1.'
    if (url) {
      let parsed: URL
      try {
        parsed = new URL(url)
      } catch {
        return `"${url}" is not a valid address. It should start with http:// or https://.`
      }
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return 'The address must start with http:// or https://.'
      // presets ship placeholders such as YOUR-RESOURCE that only the user can fill in
      if (/YOUR[-_][A-Z-]+/.test(url)) return 'Replace the placeholder in the base URL with your own value.'
    }
  }
  const names = new Set<string>()
  for (const h of d.headers) {
    const name = h.name.trim()
    if (!name && !h.value.trim()) continue
    if (!/^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/.test(name)) return `"${name || h.value}" is not a valid header name.`
    if (names.has(name.toLowerCase())) return `The header ${name} is listed twice.`
    names.add(name.toLowerCase())
  }
  return null
}

export function toUpsert(d: ProviderDraft, def: ProviderDefinitionInfo): ProviderUpsert {
  const headers: Record<string, string> = {}
  for (const h of d.headers) if (h.name.trim()) headers[h.name.trim()] = h.value.trim()
  const key = d.apiKey.trim()
  return {
    id: d.id,
    kind: d.kind,
    name: d.name.trim(),
    // only a new provider applies its preset; on edit main keeps what is stored
    presetId: d.id ? undefined : d.presetId,
    baseUrl: def.baseUrlEditable ? d.baseUrl.trim() : undefined,
    enabled: d.enabled,
    // always sent, so removing every row clears them
    headers,
    models: d.models,
    extra: d.extra,
    apiKey: d.removeKey ? '' : key || undefined
  }
}

/** Host and port of a base URL for list rows, or '' when it does not parse. */
export function hostOf(url: string | undefined): string {
  if (!url) return ''
  try {
    return new URL(url).host
  } catch {
    return ''
  }
}

/** Main's errors arrive wrapped by Electron's IPC ("Error invoking remote method 'x': Error: ..."). */
export function errorText(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err)
  return raw.replace(/^Error invoking remote method '[^']*':\s*/, '').replace(/^(\w*Error):\s*/, '')
}
