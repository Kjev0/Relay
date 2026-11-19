// Provider instances the user configured (ProviderConfig), persisted in
// paths.providers without secrets. Keys live in keys.ts. resolve() hands the
// agent runner an implementation plus a ready-to-use context.

import { randomBytes } from 'node:crypto'
import { app, net } from 'electron'
import type { ModelInfo, ProviderConfig, ProviderPreset, ProviderUpsert } from '@shared/types'
import { chatStore } from '../chats'
import type { ProviderService } from '../contracts'
import { paths, safeId } from '../paths'
import { settingsStore } from '../settings'
import { Emitter } from '../util/emitter'
import { readJson, writeJson } from '../util/json-store'
import { baseUrl, describeProviderError, requestJSON, toProviderError, type Wire } from './http'
import { keyStore } from './keys'
import { compatHeaders, readQuirks } from './openai-compatible'
import { getPreset, PRESETS } from './presets'
import { getProvider, providerInfos } from './registry'
import type { ProviderContext, ProviderDefinition } from './types'

type Extra = Record<string, string | number | boolean>

let configs: ProviderConfig[] = []
let loading: Promise<void> | undefined
/** providers.json exists but could not be read: saving now would replace it with a partial list. */
let readFailed = false
const changed = new Emitter<ProviderConfig[]>()

// Mutations run one at a time so concurrent IPC calls cannot interleave read-modify-write.
let queue: Promise<unknown> = Promise.resolve()
function serialize<T>(fn: () => Promise<T>): Promise<T> {
  const next = queue.then(fn)
  queue = next.catch(() => {})
  return next
}

/** Electron's net.fetch uses Chromium's stack (system proxy, OS certificates); Node fetch is the fallback. */
const appFetch: typeof fetch = (input, init) => {
  if (app.isReady() && typeof net?.fetch === 'function') {
    return net.fetch(input instanceof URL ? input.href : input, init)
  }
  return globalThis.fetch(input, init)
}

// Validation of data that arrives over IPC or from disk

function cleanName(v: unknown): string {
  return typeof v === 'string' ? v.replace(/\s+/g, ' ').trim().slice(0, 80) : ''
}

function cleanUrl(v: unknown): string | undefined {
  if (typeof v !== 'string' || !v.trim()) return undefined
  const raw = v.trim().replace(/\/+$/, '')
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    throw new Error(`"${raw.slice(0, 80)}" is not a valid URL.`)
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('The base URL must start with http:// or https://.')
  return raw
}

const HEADER_NAME = /^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/

function cleanHeaders(v: unknown): Record<string, string> | undefined {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return undefined
  const out: Record<string, string> = {}
  for (const [k, val] of Object.entries(v as Record<string, unknown>).slice(0, 50)) {
    const name = k.trim()
    // header values must be Latin-1 without line breaks, or every request fails before it is sent
    if (!HEADER_NAME.test(name) || typeof val !== 'string' || /[\r\n\0]|[^\u0000-ÿ]/.test(val)) continue
    out[name] = val.trim()
  }
  return Object.keys(out).length ? out : undefined
}

const posInt = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.floor(v) : undefined)
const bool = (v: unknown): boolean | undefined => (typeof v === 'boolean' ? v : undefined)

function cleanModel(v: unknown): ModelInfo | undefined {
  if (!v || typeof v !== 'object') return undefined
  const m = v as Record<string, unknown>
  const id = typeof m.id === 'string' ? m.id.trim().slice(0, 200) : ''
  if (!id) return undefined
  const out: ModelInfo = { id }
  if (typeof m.label === 'string' && m.label.trim()) out.label = m.label.trim().slice(0, 120)
  const contextWindow = posInt(m.contextWindow)
  const maxOutput = posInt(m.maxOutput)
  if (contextWindow) out.contextWindow = contextWindow
  if (maxOutput) out.maxOutput = maxOutput
  for (const key of ['vision', 'tools', 'reasoning'] as const) {
    const b = bool(m[key])
    if (b !== undefined) out[key] = b
  }
  return out
}

function cleanModels(v: unknown): ModelInfo[] {
  if (!Array.isArray(v)) return []
  const seen = new Set<string>()
  const out: ModelInfo[] = []
  for (const raw of v.slice(0, 5000)) {
    const m = cleanModel(raw)
    if (!m || seen.has(m.id)) continue
    seen.add(m.id)
    out.push(m)
  }
  return out
}

function cleanExtra(v: unknown): Extra {
  const out: Extra = {}
  if (!v || typeof v !== 'object' || Array.isArray(v)) return out
  for (const [k, val] of Object.entries(v as Record<string, unknown>).slice(0, 64)) {
    if (!k || k.length > 64) continue
    if (typeof val === 'boolean' || (typeof val === 'number' && Number.isFinite(val))) out[k] = val
    else if (typeof val === 'string') out[k] = val.slice(0, 20_000)
  }
  return out
}

function fieldDefaults(def: ProviderDefinition): Extra {
  const out: Extra = {}
  for (const f of def.extraFields ?? []) if (f.default !== undefined) out[f.key] = f.default
  return out
}

function compact(c: ProviderConfig): ProviderConfig {
  const out: ProviderConfig = {
    id: c.id,
    kind: c.kind,
    name: c.name,
    enabled: c.enabled,
    hasKey: c.hasKey,
    models: c.models,
    createdAt: c.createdAt
  }
  if (c.presetId) out.presetId = c.presetId
  if (c.baseUrl) out.baseUrl = c.baseUrl
  if (c.headers && Object.keys(c.headers).length) out.headers = c.headers
  if (c.extra && Object.keys(c.extra).length) out.extra = c.extra
  return out
}

function fromDisk(raw: unknown): ProviderConfig | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const r = raw as Record<string, unknown>
  try {
    safeId(String(r.id))
  } catch {
    return undefined
  }
  if (typeof r.kind !== 'string' || !r.kind) return undefined
  let baseUrl: string | undefined
  try {
    baseUrl = cleanUrl(r.baseUrl)
  } catch {
    baseUrl = undefined
  }
  // unknown kinds are kept (written by a newer version); resolve() reports them clearly
  return compact({
    id: String(r.id),
    kind: r.kind,
    name: cleanName(r.name) || getProvider(r.kind)?.label || r.kind,
    presetId: typeof r.presetId === 'string' ? r.presetId : undefined,
    baseUrl,
    enabled: r.enabled !== false,
    hasKey: keyStore.has(String(r.id)),
    headers: cleanHeaders(r.headers),
    models: cleanModels(r.models),
    extra: cleanExtra(r.extra),
    createdAt: posInt(r.createdAt) ?? Date.now()
  })
}

function newId(kind: string): string {
  const slug = kind.replace(/[^a-z0-9]+/gi, '-').toLowerCase().slice(0, 40) || 'provider'
  for (;;) {
    const id = `${slug}-${randomBytes(4).toString('hex')}`
    if (!configs.some((c) => c.id === id)) return id
  }
}

function keyRequired(config: ProviderConfig, def: ProviderDefinition): boolean {
  if (config.extra?.claudeCodeAuth === true) return false
  if (config.extra?.codexAuth === true) return false
  if (config.extra?.antigravityAuth === true) return false
  if (config.kind === 'openai-compatible' && config.extra?.kimiCodeAuth === true) return false
  return getPreset(config.presetId)?.needsKey ?? def.needsKey
}

/** Fetched models are authoritative; values the user set on a known model (labels, flags, limits) are kept. */
function mergeModels(existing: ModelInfo[], fetched: ModelInfo[]): ModelInfo[] {
  const byId = new Map(existing.map((m) => [m.id, m]))
  return cleanModels(fetched).map((f) => {
    const old = byId.get(f.id)
    if (!old) return f
    // Keep an old field only when the fresh fetch didn't report it, so a stale stored value
    // (e.g. a contextWindow fetched when the server advertised a smaller window) can't mask
    // what the provider now advertises. shortcut: no user-override flag, so an explicit refresh
    // also resets a hand-edited limit to the server's; add a flag if that bites.
    const kept = Object.fromEntries(
      Object.entries(old).filter(([k, v]) => v !== undefined && (f as unknown as Record<string, unknown>)[k] === undefined)
    ) as Partial<ModelInfo>
    return { ...f, ...kept }
  })
}

function persist(): Promise<void> {
  if (readFailed) {
    return Promise.reject(
      new Error('Relay could not read its saved providers at startup, so it will not overwrite them. Restart Relay and try again.')
    )
  }
  return writeJson(paths.providers, configs)
}

function snapshot(): ProviderConfig[] {
  return configs.map((c) => structuredClone(c))
}

function emit(): void {
  changed.emit(snapshot())
}

function resolveConfig(config: ProviderConfig, requireKey: boolean): { definition: ProviderDefinition; ctx: ProviderContext } {
  const definition = getProvider(config.kind)
  if (!definition) throw new Error(`"${config.name}" uses a provider type this version of Relay does not have (${config.kind}).`)
  const apiKey = keyStore.get(config.id)
  if (requireKey && !apiKey && keyRequired(config, definition)) {
    const hint =
      definition.kind === 'gemini'
        ? ' Or tick "Use Antigravity credentials" to sign in with your Google Antigravity account instead.'
        : ''
    throw new Error(`"${config.name}" has no API key. Add one in Settings > Providers.${hint}`)
  }
  return { definition, ctx: { config: structuredClone(config), apiKey, fetch: appFetch } }
}

function findOrThrow(id: string): ProviderConfig {
  const config = configs.find((c) => c.id === id)
  if (!config) throw new Error('That provider no longer exists. Pick another one in Settings > Providers.')
  return config
}

const TEST_PROMPT = 'Reply with the word OK.'

async function testWithRequest(definition: ProviderDefinition, ctx: ProviderContext): Promise<{ ok: boolean; message: string }> {
  // configs get their default models on creation, so an empty list was emptied on purpose (Azure deployments)
  const model = ctx.config.models[0]?.id
  if (!model) return { ok: false, message: 'Add a model id first, then test again.' }
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), 30_000)
  try {
    const stream = definition.stream(ctx, {
      model,
      system: '',
      messages: [{ role: 'user', content: [{ type: 'text', text: TEST_PROMPT }] }],
      tools: [],
      // 16 is the smallest output limit every API accepts (OpenAI Responses rejects less)
      maxTokens: 16,
      effort: 'low',
      signal: ctrl.signal
    })
    // the first event of any kind proves the key, the URL and the model id all work
    for await (const ev of stream) {
      if (ev.type !== 'notice') break
    }
    return { ok: true, message: `Connected. ${model} answered.` }
  } catch (e) {
    if (ctrl.signal.aborted) return { ok: false, message: `${model} did not answer within 30 s.` }
    return { ok: false, message: describeProviderError(e) }
  } finally {
    clearTimeout(timer)
    ctrl.abort()
  }
}

/** OpenRouter lists its models without a key, so a successful listing says nothing about the key. */
function isOpenRouter(ctx: ProviderContext): boolean {
  try {
    return /(^|\.)openrouter\.ai$/i.test(new URL(ctx.config.baseUrl ?? '').hostname)
  } catch {
    return false
  }
}

/** Check the key with OpenRouter's key endpoint (free, authenticated). Returns a problem, or null when the key works. */
async function checkOpenRouterKey(ctx: ProviderContext): Promise<string | null> {
  try {
    const res = await requestJSON<Wire>(ctx, {
      url: `${baseUrl(ctx, undefined)}/key`,
      headers: compatHeaders(ctx, readQuirks(ctx)),
      timeoutMs: 20_000
    })
    const remaining = res?.data?.limit_remaining
    if (typeof remaining === 'number' && remaining <= 0) return 'The key works, but it has reached its credit limit on OpenRouter.'
    return null
  } catch (e) {
    return describeProviderError(e)
  }
}

export const providerService: ProviderService = {
  load(): Promise<void> {
    loading ??= (async () => {
      try {
        await keyStore.load()
      } catch (err) {
        // providers still load; the ones that need a key report it when used
        console.error('[providers] could not load API keys', err)
      }
      let raw: unknown = []
      try {
        raw = await readJson<unknown>(paths.providers, [])
      } catch (err) {
        readFailed = true
        console.error('[providers] could not read providers.json; starting without providers and leaving the file untouched', err)
      }
      const list: unknown[] = Array.isArray(raw) ? raw : Array.isArray((raw as { providers?: unknown })?.providers) ? (raw as { providers: unknown[] }).providers : []
      // keys without a config are left alone: a corrupt providers.json must not cost the user their keys
      const seen = new Set<string>()
      configs = []
      for (const item of list) {
        const c = fromDisk(item)
        if (c && !seen.has(c.id)) {
          seen.add(c.id)
          configs.push(c)
        }
      }
    })().catch((err) => {
      loading = undefined
      throw err
    })
    return loading
  },

  definitions() {
    return providerInfos()
  },

  presets(): ProviderPreset[] {
    return structuredClone(PRESETS)
  },

  list() {
    return snapshot()
  },

  get(id) {
    const c = configs.find((x) => x.id === id)
    return c ? structuredClone(c) : undefined
  },

  upsert(input: ProviderUpsert) {
    return serialize(async () => {
      await providerService.load()
      if (!input || typeof input !== 'object') throw new Error('Invalid provider settings.')
      const def = getProvider(String(input.kind))
      if (!def) throw new Error(`Unknown provider type "${String(input.kind).slice(0, 40)}".`)

      const existing = input.id ? configs.find((c) => c.id === input.id) : undefined
      const id = existing?.id ?? (input.id ? safeId(input.id) : newId(def.kind))
      // a kind change keeps only the id, name and key: models and quirks belong to the old protocol
      const prev = existing && existing.kind === def.kind ? existing : undefined

      const preset = getPreset(input.presetId ?? prev?.presetId)
      if (input.presetId && !preset) throw new Error(`Unknown preset "${String(input.presetId).slice(0, 40)}".`)
      if (input.presetId && preset && preset.kind !== def.kind) throw new Error(`The ${preset.label} preset is for a different provider type.`)
      const usePreset = preset && preset.kind === def.kind ? preset : undefined
      // preset defaults only fill in what the user has not set
      const presetDefaults = input.presetId || !prev ? usePreset : undefined

      const baseUrl =
        input.baseUrl !== undefined
          ? cleanUrl(input.baseUrl)
          : (prev ? prev.baseUrl : undefined) ?? presetDefaults?.baseUrl ?? (prev ? undefined : def.defaultBaseUrl)

      const headers = prev
        ? input.headers !== undefined
          ? cleanHeaders(input.headers)
          : prev.headers
        : cleanHeaders({ ...(presetDefaults?.headers ?? {}), ...(cleanHeaders(input.headers) ?? {}) })

      let models: ModelInfo[]
      if (input.models !== undefined) models = cleanModels(input.models)
      else if (prev && (prev.models.length > 0 || !presetDefaults)) models = prev.models
      else models = cleanModels(presetDefaults ? presetDefaults.defaultModels : def.defaultModels)

      // merged, not replaced: a settings form only sends the fields it shows, and hidden preset quirks must survive
      const extra: Extra = {
        ...(prev ? {} : fieldDefaults(def)),
        ...(presetDefaults?.extra ?? {}),
        ...(prev?.extra ?? {}),
        ...cleanExtra(input.extra)
      }

      if (input.apiKey !== undefined) {
        if (typeof input.apiKey !== 'string') throw new Error('Invalid API key.')
        // keys copied from web pages often carry invisible zero-width characters or a BOM
        const key = input.apiKey.replace(/[\u200B-\u200D\u2060\uFEFF]/g, '').trim()
        if (/[^\x21-\x7e]/.test(key) || key.length > 8192) {
          throw new Error('The API key contains spaces or characters that cannot be sent in a request header. Copy it again from the provider.')
        }
        if (key) await keyStore.set(id, key)
        else await keyStore.delete(id)
      }

      const config = compact({
        id,
        kind: def.kind,
        name: cleanName(input.name) || existing?.name || usePreset?.label || def.label,
        presetId: usePreset?.id,
        baseUrl,
        enabled: typeof input.enabled === 'boolean' ? input.enabled : (existing?.enabled ?? true),
        hasKey: keyStore.has(id),
        headers,
        models,
        extra,
        createdAt: existing?.createdAt ?? Date.now()
      })

      const index = configs.findIndex((c) => c.id === id)
      if (index === -1) configs.push(config)
      else configs[index] = config
      await persist()
      emit()
      return structuredClone(config)
    })
  },

  remove(id) {
    return serialize(async () => {
      await providerService.load()
      const index = configs.findIndex((c) => c.id === id)
      if (index === -1) return
      configs.splice(index, 1)
      await keyStore.delete(id)
      await persist()
      // nothing may keep pointing at the removed provider; the renderer falls back to another model
      if (settingsStore.get().defaultProviderId === id) {
        settingsStore.update({ defaultProviderId: undefined, defaultModelId: undefined })
      }
      chatStore.forgetProvider(id)
      emit()
    })
  },

  async refreshModels(id) {
    await providerService.load()
    const config = findOrThrow(id)
    const { definition, ctx } = resolveConfig(config, true)
    if (!definition.canListModels || !definition.listModels) {
      throw new Error(`${definition.label} cannot list its models. Add model ids by hand.`)
    }
    if (config.extra?.listModels === false) {
      throw new Error(`The model list from ${config.name} does not show what you can call here. Add model ids by hand.`)
    }
    let fetched: ModelInfo[]
    try {
      fetched = await definition.listModels(ctx, AbortSignal.timeout(120_000))
    } catch (e) {
      throw new Error(describeProviderError(e))
    }
    return serialize(async () => {
      const current = findOrThrow(id)
      current.models = mergeModels(current.models, fetched)
      await persist()
      emit()
      return structuredClone(current.models)
    })
  },

  test(id) {
    // an unprotected key store is shown by Settings > Providers itself (providers.keyStorage)
    return testProvider(id)
  },

  resolve(id) {
    const config = findOrThrow(id)
    if (!config.enabled) throw new Error(`"${config.name}" is turned off. Turn it on in Settings > Providers.`)
    return resolveConfig(config, true)
  },

  onChanged(cb) {
    return changed.on(cb)
  }
}

async function testProvider(id: string): Promise<{ ok: boolean; message: string }> {
  await providerService.load()
  let resolved: { definition: ProviderDefinition; ctx: ProviderContext }
  try {
    resolved = resolveConfig(findOrThrow(id), true)
  } catch (e) {
    return { ok: false, message: (e as Error).message }
  }
  const { definition, ctx } = resolved
  if (definition.canListModels && definition.listModels && ctx.config.extra?.listModels !== false) {
    const timeout = AbortSignal.timeout(20_000)
    try {
      const models = await definition.listModels(ctx, timeout)
      if (keyRequired(ctx.config, definition) && isOpenRouter(ctx)) {
        const problem = await checkOpenRouterKey(ctx)
        if (problem) return { ok: false, message: problem }
      }
      if (models.length === 0) {
        return {
          ok: true,
          message: definition.kind === 'ollama' ? 'Connected. No models installed yet: run "ollama pull <model>", then refresh.' : 'Connected, but the server lists no models.'
        }
      }
      return { ok: true, message: `Connected. ${models.length} model${models.length === 1 ? '' : 's'} available.` }
    } catch (e) {
      if (timeout.aborted) return { ok: false, message: 'No answer within 20 s.' }
      // some OpenAI-compatible servers have no /models endpoint but can still chat
      if (toProviderError(e).kind !== 'not_found') return { ok: false, message: describeProviderError(e) }
    }
  }
  return testWithRequest(definition, ctx)
}
