import type { ID, ModelPromptEntry, ModelPromptsMap } from '@shared/types'
import { MAX_MODEL_PROMPT_CHARS } from '@shared/types'
import { paths } from './paths'
import { Emitter } from './util/emitter'
import { readJson, writeJson } from './util/json-store'

// Per-model system prompt overrides. One JSON file keyed by "<providerId>|<modelId>".
// A separate file (not settings.json) so the whole settings blob does not grow
// with potentially hundreds of entries, and so changes do not fan out as
// settings-changed events to the renderer.
//
// The map is held entirely in memory; the file on disk is overwritten on every
// write (atomic rename through writeJson).

const KEY_RE = /^[A-Za-z0-9_-]{1,64}\|.{1,512}$/

let data: ModelPromptsMap = {}
const events = new Emitter<ModelPromptsMap>()

function normalize(raw: unknown): ModelPromptsMap {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
  const out: ModelPromptsMap = {}
  for (const [key, val] of Object.entries(raw as Record<string, unknown>)) {
    if (!KEY_RE.test(key)) continue
    if (!val || typeof val !== 'object' || Array.isArray(val)) continue
    const o = val as Record<string, unknown>
    const text = typeof o.text === 'string' ? o.text : ''
    if (!text) continue
    const replace = typeof o.replace === 'boolean' ? o.replace : false
    const obfuscateTokens = typeof o.obfuscateTokens === 'boolean' ? o.obfuscateTokens : false
    const updatedAt =
      typeof o.updatedAt === 'number' && Number.isFinite(o.updatedAt) ? o.updatedAt : Date.now()
    out[key] = {
      text: text.length > MAX_MODEL_PROMPT_CHARS ? text.slice(0, MAX_MODEL_PROMPT_CHARS) : text,
      replace,
      obfuscateTokens,
      updatedAt
    }
  }
  return out
}

function keyFor(providerId: ID, modelId: string): string {
  return `${providerId}|${modelId}`
}

export const modelPromptsStore = {
  async load(): Promise<void> {
    try {
      const raw = await readJson<unknown>(paths.modelPrompts, null)
      data = normalize(raw)
    } catch (err) {
      // the file exists but is unreadable right now (locked, permission). Start
      // empty rather than overwriting it with defaults this session.
      console.error('[model-prompts] could not read model-prompts.json; starting empty', err)
      data = {}
    }
  },

  /** A fresh copy of the full map, safe to hand to the renderer. */
  list(): ModelPromptsMap {
    return { ...data }
  },

  /** The entry for one model, or undefined when none is stored. */
  get(providerId: ID, modelId: string): ModelPromptEntry | undefined {
    return data[keyFor(providerId, modelId)]
  },

  async set(
    providerId: ID,
    modelId: string,
    entry: { text: string; replace: boolean; obfuscateTokens?: boolean }
  ): Promise<ModelPromptsMap> {
    if (typeof entry?.text !== 'string') throw new Error('Prompt text must be text.')
    const text = entry.text
    if (text.length > MAX_MODEL_PROMPT_CHARS) {
      throw new Error(
        `Per-model prompt is limited to ${MAX_MODEL_PROMPT_CHARS.toLocaleString('en-US')} characters. ` +
          `This text has ${text.length.toLocaleString('en-US')}.`
      )
    }
    const key = keyFor(providerId, modelId)
    const obfuscateTokens = !!entry.obfuscateTokens
    // empty text = remove, so the sub-page can clear an override by saving blank.
    // but if the obfuscator flag is on with no prompt, keep the row for that flag alone.
    if (!text.trim() && !obfuscateTokens) {
      if (key in data) {
        const { [key]: _gone, ...rest } = data
        data = rest
        await writeJson(paths.modelPrompts, data)
        events.emit({ ...data })
      }
      return { ...data }
    }
    data = {
      ...data,
      [key]: { text, replace: !!entry.replace, obfuscateTokens, updatedAt: Date.now() }
    }
    await writeJson(paths.modelPrompts, data)
    events.emit({ ...data })
    return { ...data }
  },

  async remove(providerId: ID, modelId: string): Promise<ModelPromptsMap> {
    const key = keyFor(providerId, modelId)
    if (!(key in data)) return { ...data }
    const { [key]: _gone, ...rest } = data
    data = rest
    await writeJson(paths.modelPrompts, data)
    events.emit({ ...data })
    return { ...data }
  },

  onChanged(cb: (map: ModelPromptsMap) => void) {
    return events.on(cb)
  }
}
