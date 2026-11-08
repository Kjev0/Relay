import { promises as fs, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

const LOCK_CODES = new Set(['EPERM', 'EBUSY', 'EACCES'])

const errCode = (err: unknown): string | undefined => (err as NodeJS.ErrnoException | null)?.code

// Windows antivirus, indexers and sync clients briefly lock files.
async function readWithRetry(file: string): Promise<string> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await fs.readFile(file, 'utf8')
    } catch (err) {
      if (attempt >= 5 || !LOCK_CODES.has(errCode(err) ?? '')) throw err
      await new Promise((r) => setTimeout(r, 40 * (attempt + 1)))
    }
  }
}

/**
 * Read a JSON file. Returns `fallback` when the file is missing, and when it is
 * not valid JSON (the broken file is moved aside as <file>.corrupt-<time>).
 * Any other read error is thrown: a file that is locked or unreadable right now
 * is not corrupt, and callers must not overwrite it with defaults.
 */
export async function readJson<T>(file: string, fallback: T): Promise<T> {
  let text: string
  try {
    text = await readWithRetry(file)
  } catch (err) {
    if (errCode(err) === 'ENOENT') return fallback
    throw err
  }
  try {
    // Notepad and some editors save JSON with a BOM
    return JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text) as T
  } catch (err) {
    console.error(`[json-store] ${file} is not valid JSON; it was moved aside and defaults are used`, err)
    // keep the broken file around for inspection instead of silently overwriting it
    await fs.rename(file, `${file}.corrupt-${Date.now()}`).catch(() => {})
    return fallback
  }
}

// Serialize writes per file so concurrent saves can't interleave.
const queues = new Map<string, Promise<void>>()

/** Atomically write JSON (write temp file, then rename over the target). */
export function writeJson(file: string, data: unknown): Promise<void> {
  const prev = queues.get(file) ?? Promise.resolve()
  const next = prev
    .catch(() => {})
    .then(async () => {
      await fs.mkdir(dirname(file), { recursive: true })
      // writes to one file are serialized above, so a fixed temp name is safe and never piles up
      const tmp = `${file}.tmp`
      try {
        await fs.writeFile(tmp, JSON.stringify(data, null, 2), 'utf8')
        await renameWithRetry(tmp, file)
      } catch (err) {
        await fs.rm(tmp, { force: true }).catch(() => {})
        throw err
      }
    })
  queues.set(file, next)
  const cleanup = () => {
    if (queues.get(file) === next) queues.delete(file)
  }
  next.then(cleanup, cleanup)
  return next
}

/**
 * Synchronous atomic write, for the moment the OS ends the session: Windows may
 * kill the process as soon as the session-end handler returns.
 */
export function writeJsonSync(file: string, data: unknown): void {
  mkdirSync(dirname(file), { recursive: true })
  const tmp = `${file}.tmp`
  try {
    writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8')
    renameSync(tmp, file)
  } catch (err) {
    try {
      rmSync(tmp, { force: true })
    } catch {
      // nothing left to clean up
    }
    throw err
  }
}

// Windows antivirus/indexers briefly lock freshly written files; retry the rename.
async function renameWithRetry(from: string, to: string): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      await fs.rename(from, to)
      return
    } catch (err) {
      if (attempt >= 5 || !LOCK_CODES.has(errCode(err) ?? '')) throw err
      await new Promise((r) => setTimeout(r, 40 * (attempt + 1)))
    }
  }
}
