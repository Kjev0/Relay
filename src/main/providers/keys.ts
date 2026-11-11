// API key vault. Keys are encrypted with Electron safeStorage (DPAPI on
// Windows, Keychain on macOS, libsecret/kwallet on Linux), stored base64 in
// paths.keys and cached decrypted in memory. They never leave the main process:
// the renderer only ever sees ProviderConfig.hasKey.

import { app, safeStorage } from 'electron'
import { promises as fs } from 'node:fs'
import { paths } from '../paths'
import { registerSecret, unregisterSecret } from '../security-scrub'
import { readJson, writeJson } from '../util/json-store'

/** Which API produced a blob. The sync and async APIs must not be mixed on one blob. */
type Encoding = 'async' | 'sync' | 'plain'

interface StoredKey {
  /** base64 of the ciphertext, or of the UTF-8 key when enc is 'plain'. */
  v: string
  enc: Encoding
}

interface KeyFile {
  version: 1
  keys: Record<string, StoredKey>
}

const cache = new Map<string, string>()
let stored: Record<string, StoredKey> = {}
let loading: Promise<void> | undefined
let asyncAvailable: boolean | undefined
/** keys.json exists but could not be read: writing now would replace every key in it. */
let readFailed = false

async function whenReady(): Promise<void> {
  if (!app.isReady()) await app.whenReady()
}

async function canEncryptAsync(): Promise<boolean> {
  if (asyncAvailable !== undefined) return asyncAvailable
  try {
    asyncAvailable =
      typeof safeStorage.encryptStringAsync === 'function' &&
      typeof safeStorage.isAsyncEncryptionAvailable === 'function' &&
      (await safeStorage.isAsyncEncryptionAvailable())
  } catch {
    asyncAvailable = false
  }
  return asyncAvailable
}

function canEncryptSync(): boolean {
  try {
    return safeStorage.isEncryptionAvailable()
  } catch {
    return false
  }
}

async function encrypt(plain: string): Promise<StoredKey> {
  // the async API is the recommended one (supports key rotation); the sync API is the fallback
  if (await canEncryptAsync()) return { v: (await safeStorage.encryptStringAsync(plain)).toString('base64'), enc: 'async' }
  if (canEncryptSync()) return { v: safeStorage.encryptString(plain).toString('base64'), enc: 'sync' }
  console.warn('[keys] OS encryption is unavailable; storing the API key without encryption')
  return { v: Buffer.from(plain, 'utf8').toString('base64'), enc: 'plain' }
}

async function decrypt(s: StoredKey): Promise<{ plain: string; reencrypt: boolean }> {
  const buf = Buffer.from(s.v, 'base64')
  if (s.enc === 'plain') {
    // upgrade to real encryption as soon as the OS offers it
    return { plain: buf.toString('utf8'), reencrypt: (await canEncryptAsync()) || canEncryptSync() }
  }
  if (s.enc === 'sync') return { plain: safeStorage.decryptString(buf), reencrypt: await canEncryptAsync() }
  const { result, shouldReEncrypt } = await safeStorage.decryptStringAsync(buf)
  return { plain: result, reencrypt: shouldReEncrypt }
}

function normalize(raw: unknown): Record<string, StoredKey> {
  const out: Record<string, StoredKey> = {}
  if (!raw || typeof raw !== 'object') return out
  const keys = (raw as Partial<KeyFile>).keys
  if (keys && typeof keys === 'object') {
    for (const [id, s] of Object.entries(keys)) {
      if (s && typeof s.v === 'string' && (s.enc === 'async' || s.enc === 'sync' || s.enc === 'plain')) out[id] = { v: s.v, enc: s.enc }
    }
    return out
  }
  // older flat layout { [providerId]: base64(encryptStringAsync(key)) }
  for (const [id, v] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof v === 'string') out[id] = { v, enc: 'async' }
  }
  return out
}

async function persist(): Promise<void> {
  if (readFailed) {
    throw new Error('Relay could not read its saved API keys at startup, so it will not overwrite them. Restart Relay and try again.')
  }
  const data: KeyFile = { version: 1, keys: stored }
  await writeJson(paths.keys, data)
  if (process.platform !== 'win32') await fs.chmod(paths.keys, 0o600).catch(() => {})
}

/** Environment variable that supplies a key the OS key store cannot hold (headless CLI, CI). */
export function envKeyName(id: string): string {
  return `PRISM_KEY_${id.replace(/[^A-Za-z0-9]+/g, '_').toUpperCase()}`
}

async function loadOnce(): Promise<void> {
  await whenReady()
  let raw: unknown = {}
  try {
    raw = await readJson<unknown>(paths.keys, {})
  } catch (err) {
    readFailed = true
    console.error('[keys] could not read keys.json; providers start without keys and the file is left untouched', err)
  }
  const entries = normalize(raw)
  let changed = false
  stored = {}
  for (const [id, s] of Object.entries(entries)) {
    try {
      const { plain, reencrypt } = await decrypt(s)
      cache.set(id, plain)
      registerSecret(plain)
      if (reencrypt) {
        stored[id] = await encrypt(plain)
        if (stored[id].enc !== s.enc || stored[id].v !== s.v) changed = true
      } else {
        stored[id] = s
      }
    } catch (err) {
      // keep the blob: a keychain that is locked right now should not destroy the key
      stored[id] = s
      // A headless host (the CLI) has no OS key store, so a blob written by the
      // desktop app is unreadable there. The provider can still work from an
      // environment variable, which is also how CI supplies keys.
      const fromEnv = process.env[envKeyName(id)]
      if (fromEnv) {
        cache.set(id, fromEnv)
        registerSecret(fromEnv)
        console.warn(`[keys] could not decrypt the saved key for ${id}; using ${envKeyName(id)} from the environment`)
      } else {
        console.warn(`[keys] could not decrypt the saved key for ${id}: ${(err as Error).message}`)
      }
    }
  }
  if (changed) {
    // only an upgrade of the stored form; the keys already work from memory
    await persist().catch((err) => console.error('[keys] could not save re-encrypted keys', err))
  }
}

export const keyStore = {
  /** Decrypts every stored key into memory. Safe to call more than once. */
  load(): Promise<void> {
    loading ??= loadOnce().catch((err) => {
      loading = undefined
      throw err
    })
    return loading
  },

  get(id: string): string | undefined {
    return cache.get(id)
  },

  has(id: string): boolean {
    return cache.has(id)
  },

  ids(): string[] {
    return Object.keys(stored)
  },

  async set(id: string, key: string): Promise<void> {
    await keyStore.load()
    const previous = cache.get(id)
    stored[id] = await encrypt(key)
    cache.set(id, key)
    if (previous && previous !== key) unregisterSecret(previous)
    registerSecret(key)
    await persist()
  },

  async delete(id: string): Promise<void> {
    await keyStore.load()
    const had = id in stored || cache.has(id)
    const previous = cache.get(id)
    delete stored[id]
    cache.delete(id)
    if (previous) unregisterSecret(previous)
    if (had) await persist()
  }
}

/**
 * False when keys are stored without real protection: OS encryption is
 * unavailable, or Linux fell back to the 'basic_text' backend (a hardcoded
 * password). The settings UI warns in that case (providers.keyStorage over IPC).
 */
export async function isKeyStorageSecure(): Promise<boolean> {
  try {
    await whenReady()
    if (process.platform === 'linux' && safeStorage.getSelectedStorageBackend() === 'basic_text') return false
    return (await canEncryptAsync()) || canEncryptSync()
  } catch {
    return false
  }
}
