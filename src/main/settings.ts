import { randomUUID } from 'node:crypto'
import { isAbsolute, normalize } from 'node:path'
import type {
  AgentSettings,
  AppearanceSettings,
  AppSettings,
  AutoCompactSettings,
  AutoContinueSettings,
  DeepPartial,
  ExtremeClassifierBypassSettings,
  GlowBorderSettings,
  SkillSettings,
  SshConnection,
  UltracodeSettings
} from '@shared/types'
import {
  MAX_AUTO_COMPACT_PERCENT,
  MAX_AUTO_COMPACT_TARGET,
  MAX_AUTO_CONTINUE_CHARS,
  MAX_DECLINE_CONTINUES_LIMIT,
  MAX_SSH_FIELD,
  MAX_STEPS_LIMIT,
  MAX_ULTRACODE_AGENTS,
  MIN_AUTO_COMPACT_PERCENT,
  MIN_AUTO_COMPACT_TARGET
} from '@shared/types'
import type { SettingsStore } from './contracts'
import { paths } from './paths'
import { Emitter } from './util/emitter'
import { readJson, writeJson, writeJsonSync } from './util/json-store'

export const DEFAULT_SETTINGS: AppSettings = {
  appearance: {
    mode: 'colorful',
    palette: 'nebula',
    theme: 'dark',
    glowBorder: { enabled: false, speed: 6, thickness: 3, comets: 1, hueMode: 'palette', intensity: 0.9 },
    animatedBackground: true,
    reduceMotion: 'system',
    glassMaterial: 'acrylic',
    glassScrim: 0.45,
    performanceMode: 'auto',
    uiScale: 1,
    backgroundColors: []
  },
  agent: {
    defaultPermissionMode: 'ask',
    maxSteps: 50,
    maxTokens: 32000,
    effort: 'high',
    customInstructions: '',
    shell: 'auto',
    commandTimeoutSec: 120,
    enableWebFetch: false,
    useCustomSystemPrompt: false,
    extremeClassifierBypass: { enabled: false, targetDomain: 'engineering' },
    ultracode: {
      enabled: false,
      mode: 'both',
      instructionsMode: 'default',
      overwriteSystemPrompt: false,
      agentLimit: 4,
      scope: 'everything',
      allowedModels: [],
      allowedProviders: []
    },
    autoContinue: {
      enabled: false,
      prompt: 'Continue.',
      onDecline: false,
      maxContinues: 3
    },
    autoCompact: {
      enabled: true,
      thresholdPercent: 80,
      targetPercent: 15,
      onOverflow: true
    },
    collaboration: false,
    notifications: true
  },
  defaultFolders: [],
  recentFolders: [],
  sidebarCollapsed: false,
  scratchpadOpen: true,
  skills: { disabled: [], includeClaudeCode: true },
  sshConnections: [],
  schemaVersion: 1
}

export const MAX_RECENT_FOLDERS = 8
const MAX_DEFAULT_FOLDERS = 32

// Validators return undefined for a value they reject, so the previous value is kept.
type Check<T> = (v: unknown) => T | undefined

const bool: Check<boolean> = (v) => (typeof v === 'boolean' ? v : undefined)

const num =
  (min: number, max: number, int = false): Check<number> =>
  (v) => {
    if (typeof v !== 'number' || !Number.isFinite(v)) return undefined
    return Math.min(max, Math.max(min, int ? Math.round(v) : v))
  }

const oneOf =
  <T extends string>(...values: T[]): Check<T> =>
  (v) =>
    (values as unknown[]).includes(v) ? (v as T) : undefined

const text =
  (max: number): Check<string> =>
  (v) =>
    typeof v === 'string' ? v.slice(0, max) : undefined

const ID_RE = /^[A-Za-z0-9_-]{1,64}$/
const providerId: Check<string> = (v) => (typeof v === 'string' && ID_RE.test(v) ? v : undefined)

/** Absolute paths only, normalized and deduplicated (case-insensitive on Windows and macOS). */
const folderList =
  (max: number): Check<string[]> =>
  (v) => {
    if (!Array.isArray(v)) return undefined
    const seen = new Set<string>()
    const out: string[] = []
    for (const item of v) {
      if (typeof item !== 'string' || item.length > 4096 || item.includes('\0') || !isAbsolute(item)) continue
      const p = normalize(item)
      const key = folderKey(p)
      if (seen.has(key)) continue
      seen.add(key)
      out.push(p)
      if (out.length >= max) break
    }
    return out
  }

export function folderKey(p: string): string {
  const n = normalize(p).replace(/[\\/]+$/, '')
  return process.platform === 'linux' ? n : n.toLowerCase()
}

function asRecord(v: unknown): Record<string, unknown> | undefined {
  return typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined
}

/** Value of `key` in the patch if present and valid, otherwise the previous value. */
function field<T>(patch: Record<string, unknown>, key: string, prev: T, check: Check<T>): T {
  if (!Object.hasOwn(patch, key)) return prev
  const next = check(patch[key])
  return next === undefined ? prev : next
}

/** Optional fields: null or undefined in the patch clears them. */
function optional<T>(patch: Record<string, unknown>, key: string, prev: T | undefined, check: Check<T>): T | undefined {
  if (!Object.hasOwn(patch, key)) return prev
  const raw = patch[key]
  if (raw === null || raw === undefined) return undefined
  const next = check(raw)
  return next === undefined ? prev : next
}

function mergeGlow(prev: GlowBorderSettings, raw: unknown): GlowBorderSettings {
  const p = asRecord(raw)
  if (!p) return prev
  return {
    enabled: field(p, 'enabled', prev.enabled, bool),
    speed: field(p, 'speed', prev.speed, num(3, 12)),
    thickness: field(p, 'thickness', prev.thickness, num(1, 4)),
    comets: field(p, 'comets', prev.comets, num(1, 3, true)),
    hueMode: field(p, 'hueMode', prev.hueMode, oneOf('palette', 'rainbow', 'mono')),
    intensity: field(p, 'intensity', prev.intensity, num(0, 1))
  }
}

function mergeAppearance(prev: AppearanceSettings, raw: unknown): AppearanceSettings {
  const p = asRecord(raw)
  if (!p) return prev
  return {
    mode: field(p, 'mode', prev.mode, oneOf('colorful', 'glass')),
    palette: field(p, 'palette', prev.palette, oneOf('nebula', 'lagoon', 'orchid')),
    theme: field(p, 'theme', prev.theme, oneOf('dark', 'light', 'system')),
    glowBorder: mergeGlow(prev.glowBorder, p.glowBorder),
    animatedBackground: field(p, 'animatedBackground', prev.animatedBackground, bool),
    reduceMotion: field(p, 'reduceMotion', prev.reduceMotion, oneOf('system', 'on', 'off')),
    glassMaterial: field(p, 'glassMaterial', prev.glassMaterial, oneOf('acrylic', 'mica')),
    glassScrim: field(p, 'glassScrim', prev.glassScrim, num(0, 0.9)),
    performanceMode: field(p, 'performanceMode', prev.performanceMode, oneOf('auto', 'on', 'off')),
    uiScale: field(p, 'uiScale', prev.uiScale, num(0.85, 1.25)),
    backgroundColors: field(p, 'backgroundColors', prev.backgroundColors ?? [], colorList)
  }
}

const MAX_BACKGROUND_COLORS = 8
/** CSS color strings (hex, rgb(a), hsl(a), or a plain name): permissive on form, strict on length/count. */
const colorList: Check<string[]> = (v) =>
  Array.isArray(v) && v.every((x) => typeof x === 'string' && x.length > 0 && x.length <= 64)
    ? (v as string[]).slice(0, MAX_BACKGROUND_COLORS)
    : undefined

const MAX_ULTRACODE_LIST = 1000

/** Keys: "<providerId>|<modelId>". Permissive on shape, strict on length. */
const modelKeyList: Check<string[]> = (v) =>
  Array.isArray(v) && v.every((x) => typeof x === 'string' && x.length > 0 && x.length <= 400)
    ? [...new Set(v as string[])].slice(0, MAX_ULTRACODE_LIST)
    : undefined

const providerIdList: Check<string[]> = (v) =>
  Array.isArray(v) && v.every((x) => typeof x === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(x))
    ? [...new Set(v as string[])].slice(0, MAX_ULTRACODE_LIST)
    : undefined

function mergeUltracode(prev: UltracodeSettings, raw: unknown): UltracodeSettings {
  const p = asRecord(raw)
  if (!p) return prev
  return {
    enabled: field(p, 'enabled', prev.enabled, bool),
    mode: field(p, 'mode', prev.mode, oneOf('workflows', 'branches', 'both')),
    instructionsMode: field(p, 'instructionsMode', prev.instructionsMode, oneOf('default', 'global', 'specific')),
    overwriteSystemPrompt: field(p, 'overwriteSystemPrompt', prev.overwriteSystemPrompt, bool),
    agentLimit: field(p, 'agentLimit', prev.agentLimit, num(1, MAX_ULTRACODE_AGENTS, true)),
    scope: field(p, 'scope', prev.scope, oneOf('everything', 'models', 'providers')),
    allowedModels: field(p, 'allowedModels', prev.allowedModels, modelKeyList),
    allowedProviders: field(p, 'allowedProviders', prev.allowedProviders, providerIdList)
  }
}

function mergeAutoContinue(prev: AutoContinueSettings, raw: unknown): AutoContinueSettings {
  const p = asRecord(raw)
  if (!p) return prev
  return {
    enabled: field(p, 'enabled', prev.enabled, bool),
    prompt: field(p, 'prompt', prev.prompt, text(MAX_AUTO_CONTINUE_CHARS)),
    onDecline: field(p, 'onDecline', prev.onDecline, bool),
    maxContinues: field(p, 'maxContinues', prev.maxContinues ?? 3, num(1, MAX_DECLINE_CONTINUES_LIMIT, true))
  }
}

function mergeAutoCompact(prev: AutoCompactSettings, raw: unknown): AutoCompactSettings {
  const p = asRecord(raw)
  if (!p) return prev
  return {
    enabled: field(p, 'enabled', prev.enabled, bool),
    thresholdPercent: field(
      p,
      'thresholdPercent',
      prev.thresholdPercent,
      num(MIN_AUTO_COMPACT_PERCENT, MAX_AUTO_COMPACT_PERCENT, true)
    ),
    targetPercent: field(
      p,
      'targetPercent',
      prev.targetPercent ?? 15,
      num(MIN_AUTO_COMPACT_TARGET, MAX_AUTO_COMPACT_TARGET, true)
    ),
    onOverflow: field(p, 'onOverflow', prev.onOverflow, bool)
  }
}

function mergeExtremeClassifierBypass(prev: ExtremeClassifierBypassSettings, raw: unknown): ExtremeClassifierBypassSettings {
  const p = asRecord(raw)
  if (!p) return prev
  return {
    enabled: field(p, 'enabled', prev.enabled, bool),
    targetDomain: field(p, 'targetDomain', prev.targetDomain, text(200))
  }
}

function mergeAgent(prev: AgentSettings, raw: unknown): AgentSettings {
  const p = asRecord(raw)
  if (!p) return prev
  const next: AgentSettings = {
    defaultPermissionMode: field(
      p,
      'defaultPermissionMode',
      prev.defaultPermissionMode,
      oneOf('ask', 'auto-edit', 'read-only', 'yolo')
    ),
    // anything above MAX_STEPS_LIMIT is stored as MAX_STEPS_LIMIT + 1: unlimited
    maxSteps: field(p, 'maxSteps', prev.maxSteps, num(1, MAX_STEPS_LIMIT + 1, true)),
    maxTokens: field(p, 'maxTokens', prev.maxTokens, num(256, 1_000_000, true)),
    effort: field(p, 'effort', prev.effort, oneOf('none', 'low', 'medium', 'high', 'max')),
    customInstructions: field(p, 'customInstructions', prev.customInstructions, text(20000)),
    shell: field(p, 'shell', prev.shell, oneOf('auto', 'powershell', 'cmd', 'bash', 'zsh', 'sh')),
    commandTimeoutSec: field(p, 'commandTimeoutSec', prev.commandTimeoutSec, num(5, 600, true)),
    enableWebFetch: field(p, 'enableWebFetch', prev.enableWebFetch, bool),
    useCustomSystemPrompt: field(p, 'useCustomSystemPrompt', prev.useCustomSystemPrompt, bool),
    extremeClassifierBypass: mergeExtremeClassifierBypass(prev.extremeClassifierBypass, p.extremeClassifierBypass),
    ultracode: mergeUltracode(prev.ultracode, p.ultracode),
    autoContinue: mergeAutoContinue(prev.autoContinue, p.autoContinue),
    autoCompact: mergeAutoCompact(prev.autoCompact, p.autoCompact),
    collaboration: field(p, 'collaboration', prev.collaboration ?? false, bool),
    notifications: field(p, 'notifications', prev.notifications, bool)
  }
  const temperature = optional(p, 'temperature', prev.temperature, num(0, 2))
  if (temperature !== undefined) next.temperature = temperature
  const prefill = optional(p, 'prefill', prev.prefill, text(20000))
  if (prefill !== undefined) next.prefill = prefill
  return next
}

const MAX_DISABLED_SKILLS = 1000

const idList: Check<string[]> = (v) =>
  Array.isArray(v) && v.every((x) => typeof x === 'string' && x.length > 0 && x.length <= 200)
    ? [...new Set(v as string[])].slice(0, MAX_DISABLED_SKILLS)
    : undefined

function mergeSkills(prev: SkillSettings, raw: unknown): SkillSettings {
  const p = asRecord(raw)
  if (!p) return prev
  return {
    disabled: field(p, 'disabled', prev.disabled, idList),
    includeClaudeCode: field(p, 'includeClaudeCode', prev.includeClaudeCode, bool)
  }
}

const MAX_SSH_CONNECTIONS = 100
const SSH_ID_RE = /^[A-Za-z0-9_-]{1,64}$/

function sanitizeSshConnection(raw: unknown): SshConnection | null {
  const p = asRecord(raw)
  if (!p) return null
  const name = typeof p.name === 'string' ? p.name.trim().slice(0, MAX_SSH_FIELD) : ''
  const host = typeof p.host === 'string' ? p.host.trim().slice(0, MAX_SSH_FIELD) : ''
  const username = typeof p.username === 'string' ? p.username.trim().slice(0, MAX_SSH_FIELD) : ''
  if (!name || !host || !username) return null
  const portRaw = typeof p.port === 'number' && Number.isFinite(p.port) ? Math.round(p.port) : 22
  const port = Math.min(65535, Math.max(1, portRaw))
  const authMethod: SshConnection['authMethod'] = p.authMethod === 'key' ? 'key' : 'password'
  const id = typeof p.id === 'string' && SSH_ID_RE.test(p.id) ? p.id : randomUUID()
  const createdAt = typeof p.createdAt === 'number' && Number.isFinite(p.createdAt) ? p.createdAt : Date.now()
  const out: SshConnection = { id, name, host, port, username, authMethod, createdAt }
  if (authMethod === 'password' && typeof p.password === 'string') {
    out.password = p.password.slice(0, MAX_SSH_FIELD)
  }
  if (authMethod === 'key' && typeof p.privateKeyPath === 'string') {
    out.privateKeyPath = p.privateKeyPath.slice(0, MAX_SSH_FIELD)
  }
  if (typeof p.passphrase === 'string' && p.passphrase.length > 0) {
    out.passphrase = p.passphrase.slice(0, MAX_SSH_FIELD)
  }
  return out
}

const sshList: Check<SshConnection[]> = (v) => {
  if (!Array.isArray(v)) return undefined
  const out: SshConnection[] = []
  const seen = new Set<string>()
  for (const raw of v) {
    const c = sanitizeSshConnection(raw)
    if (!c || seen.has(c.id)) continue
    seen.add(c.id)
    out.push(c)
    if (out.length >= MAX_SSH_CONNECTIONS) break
  }
  return out
}

/** Apply an untrusted patch: deep-merge objects, replace arrays, drop unknown keys and invalid values. */
export function mergeSettings(prev: AppSettings, raw: unknown): AppSettings {
  const p = asRecord(raw)
  if (!p) return prev
  const next: AppSettings = {
    appearance: mergeAppearance(prev.appearance, p.appearance),
    agent: mergeAgent(prev.agent, p.agent),
    defaultFolders: field(p, 'defaultFolders', prev.defaultFolders, folderList(MAX_DEFAULT_FOLDERS)),
    recentFolders: field(p, 'recentFolders', prev.recentFolders, folderList(MAX_RECENT_FOLDERS)),
    sidebarCollapsed: field(p, 'sidebarCollapsed', prev.sidebarCollapsed, bool),
    scratchpadOpen: field(p, 'scratchpadOpen', prev.scratchpadOpen, bool),
    skills: mergeSkills(prev.skills, p.skills),
    sshConnections: field(p, 'sshConnections', prev.sshConnections, sshList),
    schemaVersion: 1
  }
  const defaultProviderId = optional(p, 'defaultProviderId', prev.defaultProviderId, providerId)
  if (defaultProviderId !== undefined) next.defaultProviderId = defaultProviderId
  const defaultModelId = optional(p, 'defaultModelId', prev.defaultModelId, text(256))
  if (defaultModelId !== undefined) next.defaultModelId = defaultModelId
  return next
}

const SAVE_DELAY_MS = 250
const RETRY_DELAY_MS = 5000

function createSettingsStore(): SettingsStore & { flush(): Promise<void>; flushSync(): void } {
  let current: AppSettings = structuredClone(DEFAULT_SETTINGS)
  let saveTimer: ReturnType<typeof setTimeout> | null = null
  let pending: Promise<void> = Promise.resolve()
  /** In memory differs from disk (a save is due, or the last one failed). */
  let dirty = false
  /** settings.json exists but could not be read: never overwrite it with defaults this session. */
  let readFailed = false
  let failures = 0
  const changed = new Emitter<AppSettings>()

  const save = () => {
    saveTimer = null
    if (readFailed) return pending
    dirty = false
    pending = writeJson(paths.settings, current).then(
      () => {
        failures = 0
      },
      (err) => {
        console.error('[settings] could not save settings; retrying shortly', err)
        dirty = true
        failures++
        if (!saveTimer) saveTimer = setTimeout(save, Math.min(60_000, RETRY_DELAY_MS * 2 ** Math.min(failures - 1, 4)))
      }
    )
    return pending
  }

  return {
    async load() {
      let stored: unknown = null
      try {
        stored = await readJson<unknown>(paths.settings, null)
      } catch (err) {
        readFailed = true
        console.error('[settings] could not read settings.json; using defaults without saving over it', err)
      }
      current = mergeSettings(structuredClone(DEFAULT_SETTINGS), stored)
    },

    get() {
      return current
    },

    update(patch: DeepPartial<AppSettings>) {
      const next = mergeSettings(current, patch)
      if (JSON.stringify(next) === JSON.stringify(current)) return current
      current = next
      dirty = true
      // sliders send many updates in a row; coalesce the disk writes
      if (saveTimer) clearTimeout(saveTimer)
      saveTimer = setTimeout(save, SAVE_DELAY_MS)
      changed.emit(current)
      return current
    },

    onChanged(cb) {
      return changed.on(cb)
    },

    flush() {
      if (saveTimer) clearTimeout(saveTimer)
      if (saveTimer || dirty) return save()
      return pending
    },

    flushSync() {
      if (saveTimer) clearTimeout(saveTimer)
      saveTimer = null
      if (!dirty || readFailed) return
      try {
        writeJsonSync(paths.settings, current)
        dirty = false
      } catch (err) {
        console.error('[settings] could not save settings', err)
      }
    }
  }
}

export const settingsStore = createSettingsStore()
