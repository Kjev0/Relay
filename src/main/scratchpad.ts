import { randomUUID } from 'node:crypto'
import { promises as fs, watch, type Dirent, type FSWatcher } from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path'
import type { ID, ScratchFile } from '@shared/types'
import type { ScratchpadService } from './contracts'
import { paths, safeId } from './paths'
import { Emitter } from './util/emitter'
import { writeJson } from './util/json-store'

// The AI's private notes for a chat, in userData/scratchpads/<chatId>/. Both the
// scratchpad_* tools and the user's panel write through this module, so every
// path is validated here and every change refreshes the panel. Edits made by
// commands or other programs are picked up by a watcher.

/** Sidecar remembering who last wrote each file (keys are lower-cased on case-insensitive systems). */
const META = '.prism-meta.json'
/** Suffix of the temp files used for atomic writes; hidden from listings. */
const TMP_SUFFIX = '.prism-tmp'

const MAX_WRITE_BYTES = 2 * 1024 * 1024
const MAX_READ_BYTES = 10 * 1024 * 1024
const MAX_DEPTH = 6
const MAX_LISTED = 2000
const WATCH_DEBOUNCE_MS = 150
const WATCH_MIN_INTERVAL_MS = 1000
// one per recently viewed chat; the open chat is always among them
const MAX_WATCHERS = 8

const CASE_INSENSITIVE = process.platform === 'win32' || process.platform === 'darwin'
const WIN_RESERVED = /^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(\..*)?$/i
const BAD_CHARS = /[\x00-\x1f\x7f<>:"|?*]/

type Author = 'ai' | 'user'
type Meta = Record<string, Author>

interface Watch {
  watcher: FSWatcher
  timer: NodeJS.Timeout | null
  usedAt: number
  /** When the watcher last triggered a re-list. */
  refreshedAt: number
}

const changed = new Emitter<{ chatId: ID; files: ScratchFile[] }>()
const watches = new Map<ID, Watch>()
const locks = new Map<ID, Promise<unknown>>()
/** Last list sent per chat, so watcher echoes of our own writes don't re-send the same list. */
const lastSent = new Map<ID, string>()
/** Chats whose scratchpad was destroyed; late calls must not recreate the folder. */
const destroyed = new Set<ID>()

const key = (name: string) => (CASE_INSENSITIVE ? name.toLowerCase() : name)

function isInside(child: string, parent: string): boolean {
  const rel = relative(key(parent), key(child))
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
}

function formatMB(bytes: number): string {
  return `${(bytes / 1024 / 1024).toFixed(2)} MB`
}

/**
 * Prism's own bookkeeping files, never shown or writable by name. `rel` is
 * relative to the scratchpad with forward slashes. The file tools check it too,
 * so the model cannot rewrite who authored a file.
 */
export function isInternal(rel: string): boolean {
  const k = key(rel)
  return k === META || k.startsWith(`${META}.`) || k.endsWith(TMP_SUFFIX)
}

/**
 * Validate a scratchpad-relative name and return it normalized to forward
 * slashes ("./a\\b.md" -> "a/b.md"). Rejects anything that could leave the
 * scratchpad or that Windows would silently rename.
 */
export function cleanScratchName(name: unknown): string {
  if (typeof name !== 'string' || !name.trim() || name.length > 1024) throw new Error('Invalid scratchpad file name')
  if (name.includes('\0')) throw new Error('File names cannot contain NUL characters')
  const slashed = name.replace(/\\/g, '/')
  if (slashed.startsWith('/') || /^[a-zA-Z]:/.test(slashed)) {
    throw new Error(`Use a path relative to the scratchpad, like notes.md, not ${name}`)
  }
  const segments = slashed.split('/').filter((s) => s !== '' && s !== '.')
  if (segments.length === 0) throw new Error('Invalid scratchpad file name')
  if (segments.length > MAX_DEPTH) throw new Error(`Scratchpad paths can be at most ${MAX_DEPTH} levels deep`)
  for (const seg of segments) {
    if (seg === '..') throw new Error('".." is not allowed in scratchpad paths')
    if (seg.length > 255) throw new Error('A scratchpad file or folder name is longer than 255 characters')
    if (BAD_CHARS.test(seg)) throw new Error(`"${seg}" contains characters that are not allowed in file names`)
    if (/[. ]$/.test(seg)) throw new Error(`"${seg}" cannot end with a dot or a space`)
    if (WIN_RESERVED.test(seg)) throw new Error(`"${seg}" is a reserved name on Windows`)
  }
  const clean = segments.join('/')
  if (isInternal(clean)) throw new Error(`"${clean}" is reserved by Prism`)
  return clean
}

function notFound(rel: string): Error {
  return new Error(`No scratchpad file named ${rel}`)
}

function outside(rel: string): Error {
  return new Error(`${rel} resolves to a location outside the scratchpad`)
}

function assertAlive(chatId: ID): void {
  safeId(chatId)
  if (destroyed.has(chatId)) throw new Error('Chat not found')
}

/** Serialize the read-modify-write steps of one chat's scratchpad. */
function withLock<T>(chatId: ID, fn: () => Promise<T>): Promise<T> {
  const prev = locks.get(chatId) ?? Promise.resolve()
  const next = prev.catch(() => {}).then(fn)
  locks.set(chatId, next)
  const cleanup = () => {
    if (locks.get(chatId) === next) locks.delete(chatId)
  }
  next.then(cleanup, cleanup)
  return next
}

/** realpath of the longest existing prefix, with the missing tail re-appended. */
async function realpathLoose(abs: string): Promise<string> {
  const tail: string[] = []
  let cur = abs
  for (;;) {
    try {
      const real = await fs.realpath(cur)
      return tail.length ? join(real, ...tail.reverse()) : real
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code
      if (code !== 'ENOENT' && code !== 'ENOTDIR') throw err
      const parent = dirname(cur)
      if (parent === cur) throw err
      tail.push(basename(cur))
      cur = parent
    }
  }
}

/**
 * Resolve a name to an absolute path inside the chat's scratchpad. The parent
 * folder is canonicalized so a junction or symlink inside the scratchpad cannot
 * lead out of it. With `create`, the scratchpad and the parent folders are made.
 */
async function locate(chatId: ID, name: unknown, create: boolean): Promise<{ root: string; abs: string; rel: string }> {
  const rel = cleanScratchName(name)
  const dir = paths.scratchpadDir(chatId)
  if (create) await fs.mkdir(dir, { recursive: true })
  let root: string
  try {
    root = await fs.realpath(dir)
  } catch {
    throw notFound(rel)
  }
  const abs = join(root, ...rel.split('/'))
  const parent = dirname(abs)
  if (!isInside(await realpathLoose(parent), root)) throw outside(rel)
  if (create && parent !== root) {
    try {
      await fs.mkdir(parent, { recursive: true })
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code
      if (code === 'EEXIST' || code === 'ENOTDIR') throw new Error(`Can't create ${rel}: part of that path is a file, not a folder`)
      throw err
    }
    if (!isInside(await fs.realpath(parent), root)) throw outside(rel)
  }
  return { root, abs, rel }
}

async function readMeta(root: string): Promise<Meta> {
  const meta: Meta = Object.create(null)
  try {
    const raw: unknown = JSON.parse(await fs.readFile(join(root, META), 'utf8'))
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
      for (const [name, by] of Object.entries(raw)) if (by === 'ai' || by === 'user') meta[name] = by
    }
  } catch {
    // missing or damaged sidecar only loses the "who wrote it" badges
  }
  return meta
}

function writeMeta(root: string, meta: Meta): Promise<void> {
  return writeJson(join(root, META), meta)
}

async function renameWithRetry(from: string, to: string): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      await fs.rename(from, to)
      return
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code
      if (attempt >= 5 || (code !== 'EPERM' && code !== 'EBUSY' && code !== 'EACCES')) throw err
      await new Promise((r) => setTimeout(r, 40 * (attempt + 1)))
    }
  }
}

/** Write through a temp file so the panel and the watcher never see a half-written file. */
async function atomicWrite(file: string, content: string): Promise<void> {
  const tmp = join(dirname(file), `.${randomUUID().slice(0, 8)}${TMP_SUFFIX}`)
  await fs.writeFile(tmp, content, 'utf8')
  try {
    await renameWithRetry(tmp, file)
  } catch (err) {
    await fs.rm(tmp, { force: true }).catch(() => {})
    throw err
  }
}

async function walk(root: string, dir: string, depth: number, meta: Meta, out: ScratchFile[]): Promise<void> {
  // a full listing ends the walk: an npm install or a clone here must not be read in full on every refresh
  if (out.length >= MAX_LISTED) return
  let entries: Dirent[]
  try {
    entries = await fs.readdir(dir, { withFileTypes: true })
  } catch {
    return
  }
  const subdirs: string[] = []
  await Promise.all(
    entries.map(async (entry) => {
      const abs = join(dir, entry.name)
      const rel = relative(root, abs).split(sep).join('/')
      if (isInternal(rel)) return
      // symlinks and junctions are skipped: they may point anywhere
      if (entry.isDirectory()) {
        if (depth < MAX_DEPTH) subdirs.push(abs)
        return
      }
      if (!entry.isFile() || out.length >= MAX_LISTED) return
      try {
        const st = await fs.stat(abs)
        const by = meta[key(rel)]
        if (out.length < MAX_LISTED) out.push({ name: rel, size: st.size, updatedAt: Math.round(st.mtimeMs), ...(by ? { by } : {}) })
      } catch {
        // removed while we were listing
      }
    })
  )
  for (const sub of subdirs) {
    if (out.length >= MAX_LISTED) return
    await walk(root, sub, depth + 1, meta, out)
  }
}

function unwatch(chatId: ID): void {
  const w = watches.get(chatId)
  if (!w) return
  watches.delete(chatId)
  if (w.timer) clearTimeout(w.timer)
  try {
    w.watcher.close()
  } catch {
    // already closed
  }
}

function onFsEvent(chatId: ID, filename: string | null): void {
  if (filename && isInternal(filename.split(/[\\/]/).join('/'))) return
  const w = watches.get(chatId)
  if (!w) return
  if (w.timer) clearTimeout(w.timer)
  // trailing debounce, but at most one re-list per interval while a command keeps writing
  const wait = Math.max(WATCH_DEBOUNCE_MS, w.refreshedAt + WATCH_MIN_INTERVAL_MS - Date.now())
  w.timer = setTimeout(() => {
    w.timer = null
    w.refreshedAt = Date.now()
    refresh(chatId, false).catch((err) => console.error('[scratchpad] refresh failed', err))
  }, wait)
}

/** Start watching a scratchpad that exists, so edits from commands or other programs reach the panel. */
function ensureWatcher(chatId: ID): void {
  const existing = watches.get(chatId)
  if (existing) {
    existing.usedAt = Date.now()
    return
  }
  if (destroyed.has(chatId)) return
  const dir = paths.scratchpadDir(chatId)
  const listener = (_event: string, filename: string | null) => onFsEvent(chatId, filename)
  let watcher: FSWatcher
  try {
    watcher = watch(dir, { recursive: true, persistent: false }, listener)
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code
    if (code === 'ENOENT') return
    try {
      // platforms without recursive watching still see top-level changes
      watcher = watch(dir, { persistent: false }, listener)
    } catch {
      console.warn(`[scratchpad] cannot watch ${dir}`, err)
      return
    }
  }
  // the folder was deleted or became unreadable; the next list or write starts a new watcher
  watcher.on('error', () => unwatch(chatId))
  watches.set(chatId, { watcher, timer: null, usedAt: Date.now(), refreshedAt: 0 })

  if (watches.size > MAX_WATCHERS) {
    let oldest: [ID, Watch] | null = null
    for (const entry of watches) {
      if (entry[0] !== chatId && (!oldest || entry[1].usedAt < oldest[1].usedAt)) oldest = entry
    }
    if (oldest) unwatch(oldest[0])
  }
}

async function listFiles(chatId: ID): Promise<ScratchFile[]> {
  if (destroyed.has(chatId)) return []
  let root: string
  try {
    root = await fs.realpath(paths.scratchpadDir(chatId))
  } catch {
    // nothing written yet; the folder is created on the first write
    return []
  }
  ensureWatcher(chatId)
  const meta = await readMeta(root)
  const files: ScratchFile[] = []
  await walk(root, root, 1, meta, files)
  files.sort((a, b) => b.updatedAt - a.updatedAt || a.name.localeCompare(b.name))
  return files
}

/** Re-list and emit; unless forced, skip the emit when nothing changed since the last one. */
async function refresh(chatId: ID, force: boolean): Promise<void> {
  if (destroyed.has(chatId)) return
  const files = await listFiles(chatId)
  const signature = JSON.stringify(files)
  if (!force && lastSent.get(chatId) === signature) return
  lastSent.set(chatId, signature)
  changed.emit({ chatId, files })
}

export const scratchpad: ScratchpadService = {
  async dir(chatId) {
    const dir = paths.scratchpadDir(chatId)
    assertAlive(chatId)
    await fs.mkdir(dir, { recursive: true })
    return dir
  },

  list(chatId) {
    safeId(chatId)
    return listFiles(chatId)
  },

  async read(chatId, name) {
    assertAlive(chatId)
    const { root, abs, rel } = await locate(chatId, name, false)
    let real: string
    try {
      real = await fs.realpath(abs)
    } catch {
      throw notFound(rel)
    }
    if (!isInside(real, root)) throw outside(rel)
    const st = await fs.stat(real)
    if (st.isDirectory()) throw new Error(`${rel} is a folder`)
    if (st.size > MAX_READ_BYTES) throw new Error(`${rel} is ${formatMB(st.size)}, too large to open here`)
    const buf = await fs.readFile(real)
    if (buf.subarray(0, 8192).includes(0)) throw new Error(`${rel} is a binary file and can't be shown as text`)
    const text = buf.toString('utf8')
    return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text
  },

  async write(chatId, name, content, by) {
    assertAlive(chatId)
    if (typeof content !== 'string') throw new Error('Scratchpad content must be text')
    const bytes = Buffer.byteLength(content, 'utf8')
    if (bytes > MAX_WRITE_BYTES) {
      throw new Error(`Scratchpad files can be at most 2 MB; this content is ${formatMB(bytes)}`)
    }
    const author: Author = by === 'ai' ? 'ai' : 'user'
    await withLock(chatId, async () => {
      const { root, abs, rel } = await locate(chatId, name, true)
      const existing = await fs.lstat(abs).catch(() => null)
      if (existing?.isDirectory()) throw new Error(`${rel} is a folder`)
      // a symlink at the target is replaced by the rename, never written through
      await atomicWrite(abs, content)
      const meta = await readMeta(root)
      meta[key(rel)] = author
      await writeMeta(root, meta)
    })
    await refresh(chatId, true)
  },

  async remove(chatId, name) {
    assertAlive(chatId)
    await withLock(chatId, async () => {
      const { root, abs, rel } = await locate(chatId, name, false)
      if (!(await fs.lstat(abs).catch(() => null))) throw notFound(rel)
      // removes a whole folder too; links are unlinked, not followed
      await fs.rm(abs, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
      const meta = await readMeta(root)
      const k = key(rel)
      let dirty = false
      for (const entry of Object.keys(meta)) {
        if (entry === k || entry.startsWith(`${k}/`)) {
          delete meta[entry]
          dirty = true
        }
      }
      if (dirty) await writeMeta(root, meta)
    })
    await refresh(chatId, true)
  },

  async clear(chatId) {
    const dir = paths.scratchpadDir(chatId)
    assertAlive(chatId)
    await withLock(chatId, async () => {
      const entries = await fs.readdir(dir).catch(() => [] as string[])
      await Promise.all(
        entries.map((entry) => fs.rm(join(dir, entry), { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }))
      )
    })
    await refresh(chatId, true)
  },

  async destroy(chatId) {
    const dir = paths.scratchpadDir(chatId)
    destroyed.add(chatId)
    unwatch(chatId)
    lastSent.delete(chatId)
    await withLock(chatId, () => fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }))
  },

  notify(chatId) {
    safeId(chatId)
    return refresh(chatId, true)
  },

  onChanged(cb) {
    return changed.on(cb)
  }
}
