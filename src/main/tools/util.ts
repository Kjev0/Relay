import { promises as fs } from 'node:fs'
import { isUtf8 } from 'node:buffer'
import { randomBytes } from 'node:crypto'
import path from 'node:path'
import fg from 'fast-glob'
import ignore, { type Ignore } from 'ignore'
import { diffLines } from 'diff'
import type { ToolDisplay } from '@shared/types'
import { CASE_INSENSITIVE, allowedRoots, isInside, samePath } from './sandbox'
import { ToolError, type ToolContext } from './types'

// Helpers shared by the built-in tools: input validation, text decoding,
// line numbering, atomic writes, diff stats and .gitignore filtering.

type Input = Record<string, unknown>

// Input validation. Models sometimes send numbers and booleans as strings, so
// those are accepted when they parse cleanly.

export function requireString(input: Input, key: string, opts: { allowEmpty?: boolean } = {}): string {
  const v = input[key]
  if (typeof v !== 'string') throw new ToolError(`"${key}" is required and must be a string.`)
  if (!opts.allowEmpty && v.length === 0) throw new ToolError(`"${key}" must not be empty.`)
  return v
}

export function optionalString(input: Input, key: string): string | undefined {
  const v = input[key]
  if (v === undefined || v === null || v === '') return undefined
  if (typeof v !== 'string') throw new ToolError(`"${key}" must be a string.`)
  return v
}

export function optionalInt(input: Input, key: string, min: number, max: number): number | undefined {
  let v = input[key]
  if (v === undefined || v === null || v === '') return undefined
  if (typeof v === 'string' && /^\s*-?\d+\s*$/.test(v)) v = Number(v)
  if (typeof v !== 'number' || !Number.isInteger(v)) throw new ToolError(`"${key}" must be an integer.`)
  if (v < min || v > max) throw new ToolError(`"${key}" must be between ${min} and ${max}.`)
  return v
}

export function optionalBool(input: Input, key: string): boolean | undefined {
  const v = input[key]
  if (v === undefined || v === null || v === '') return undefined
  if (typeof v === 'boolean') return v
  if (v === 'true') return true
  if (v === 'false') return false
  throw new ToolError(`"${key}" must be true or false.`)
}

export function optionalEnum<T extends string>(input: Input, key: string, values: readonly T[]): T | undefined {
  const v = input[key]
  if (v === undefined || v === null || v === '') return undefined
  if (typeof v !== 'string' || !values.includes(v as T)) {
    throw new ToolError(`"${key}" must be one of: ${values.join(', ')}.`)
  }
  return v as T
}

// Text files

export const MAX_LINE_CHARS = 2000

export type Encoding = 'utf8' | 'utf16le' | 'utf16be'

export interface DecodedText {
  text: string
  encoding: Encoding
  bom: boolean
  /** False when the bytes are not valid UTF-8 (decoded with replacement characters). */
  valid: boolean
}

/** NUL bytes in the first 8 KB mean binary (UTF-16 is recognised by its BOM first). */
export function looksBinary(buf: Uint8Array): boolean {
  const n = Math.min(buf.length, 8192)
  for (let i = 0; i < n; i++) if (buf[i] === 0) return true
  return false
}

/** Decode a file's bytes, or null when it is binary. */
export function decodeText(buf: Buffer): DecodedText | null {
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) {
    return { text: buf.subarray(2).toString('utf16le'), encoding: 'utf16le', bom: true, valid: true }
  }
  if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) {
    const body = Buffer.from(buf.subarray(2))
    body.swap16()
    return { text: body.toString('utf16le'), encoding: 'utf16be', bom: true, valid: true }
  }
  if (looksBinary(buf)) return null
  const bom = buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf
  const body = bom ? buf.subarray(3) : buf
  return { text: body.toString('utf8'), encoding: 'utf8', bom, valid: isUtf8(body) }
}

/** Split into lines without the trailing empty line a final newline produces. */
export function splitLines(text: string): string[] {
  if (!text) return []
  const lines = text.split('\n')
  if (lines[lines.length - 1] === '') lines.pop()
  return lines.map((l) => (l.endsWith('\r') ? l.slice(0, -1) : l))
}

/** True when CRLF is the file's dominant line ending. */
export function usesCrlf(text: string): boolean {
  const crlf = text.split('\r\n').length - 1
  if (crlf === 0) return false
  const lf = text.split('\n').length - 1
  return crlf * 2 >= lf
}

export function toCrlf(s: string): string {
  return s.replace(/\r?\n/g, '\r\n')
}

export function toLf(s: string): string {
  return s.replace(/\r\n/g, '\n')
}

/** cat -n style numbering; lines over MAX_LINE_CHARS are cut. */
export function numberLine(n: number, line: string): string {
  const body = line.length > MAX_LINE_CHARS ? `${line.slice(0, MAX_LINE_CHARS)} [line cut at ${MAX_LINE_CHARS} chars]` : line
  return `${String(n).padStart(6)}\t${body}`
}

export interface Page {
  text: string
  first: number
  last: number
  total: number
  /** The page stopped early because it hit the byte budget. */
  clipped: boolean
}

/** Number a window of lines, stopping at `limit` lines or `maxBytes` of output. */
export function pageLines(lines: string[], offset: number, limit: number, maxBytes: number): Page {
  const out: string[] = []
  let bytes = 0
  let last = offset - 1
  let clipped = false
  for (let i = offset - 1; i < lines.length && out.length < limit; i++) {
    const row = numberLine(i + 1, lines[i])
    bytes += Buffer.byteLength(row) + 1
    if (bytes > maxBytes && out.length > 0) {
      clipped = true
      break
    }
    out.push(row)
    last = i + 1
  }
  return { text: out.join('\n'), first: offset, last, total: lines.length, clipped }
}

// Files

export function errCode(err: unknown): string | undefined {
  return (err as NodeJS.ErrnoException | null)?.code
}

/** Write via a temp file in the same folder and rename it over the target. */
export async function writeFileAtomic(file: string, data: string | Buffer): Promise<void> {
  const dir = path.dirname(file)
  await fs.mkdir(dir, { recursive: true })
  let mode: number | undefined
  try {
    mode = (await fs.stat(file)).mode
  } catch {
    // new file: default mode
  }
  const tmp = path.join(dir, `.${path.basename(file)}.${randomBytes(4).toString('hex')}.tmp`)
  try {
    await fs.writeFile(tmp, data, mode === undefined ? undefined : { mode })
    await renameWithRetry(tmp, file)
  } catch (err) {
    await fs.rm(tmp, { force: true }).catch(() => {})
    throw err
  }
}

// Windows antivirus and indexers briefly lock freshly written files.
async function renameWithRetry(from: string, to: string): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      await fs.rename(from, to)
      return
    } catch (err) {
      const code = errCode(err)
      if (attempt >= 6 || (code !== 'EPERM' && code !== 'EBUSY' && code !== 'EACCES')) throw err
      await new Promise((r) => setTimeout(r, 30 * (attempt + 1)))
    }
  }
}

/** Turn a file system error into a message the model can act on. */
export function fsErrorMessage(err: unknown, file: string): string {
  switch (errCode(err)) {
    case 'ENOENT':
      return `${file} does not exist.`
    case 'EACCES':
    case 'EPERM':
      return `Permission denied for ${file}. It may be read-only or open in another program.`
    case 'EISDIR':
      return `${file} is a folder, not a file.`
    case 'ENOTDIR':
      return `A part of ${file} is a file, not a folder.`
    case 'EBUSY':
      return `${file} is locked by another program.`
    case 'ENOSPC':
      return 'The disk is full.'
    default:
      return `Could not access ${file}: ${err instanceof Error ? err.message : String(err)}`
  }
}

// Formatting

export function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`
}

/** Shorten a path for a one-line label: forward slashes, last three segments. */
export function shortPath(p: unknown): string {
  if (typeof p !== 'string' || !p) return ''
  const parts = p.replace(/\\/g, '/').split('/').filter(Boolean)
  if (parts.length <= 3) return parts.join('/') || p
  return `.../${parts.slice(-3).join('/')}`
}

export function clip(s: string, max: number): string {
  return s.length > max ? `${s.slice(0, max - 3)}...` : s
}

/** Keep the head and tail of a long text with a marker in between. */
export function headTail(text: string, max: number, headShare = 0.3): string {
  if (text.length <= max) return text
  const head = Math.floor(max * headShare)
  const tail = max - head
  const omitted = text.length - head - tail
  return `${text.slice(0, head)}\n\n[... ${omitted.toLocaleString('en-US')} chars omitted ...]\n\n${text.slice(-tail)}`
}

/** Path for the UI: relative to its workspace folder, or under "scratchpad/". */
export function displayPath(abs: string, ctx: ToolContext): string {
  const rel = (root: string): string | null => {
    const r = path.relative(root, abs)
    return r && !r.startsWith('..') && !path.isAbsolute(r) ? r.replace(/\\/g, '/') : null
  }
  const scratch = rel(ctx.scratchpadDir)
  if (scratch) return `scratchpad/${scratch}`
  for (const folder of ctx.folders) {
    const r = rel(folder)
    if (r) return ctx.folders.length > 1 ? `${path.basename(folder)}/${r}` : r
  }
  return abs
}

const LANGUAGES: Record<string, string> = {
  ts: 'typescript', tsx: 'tsx', js: 'javascript', jsx: 'jsx', mjs: 'javascript', cjs: 'javascript',
  json: 'json', jsonc: 'json', md: 'markdown', mdx: 'markdown', css: 'css', scss: 'scss', less: 'less',
  html: 'html', htm: 'html', vue: 'vue', svelte: 'svelte', py: 'python', rb: 'ruby', go: 'go', rs: 'rust',
  java: 'java', kt: 'kotlin', swift: 'swift', c: 'c', h: 'c', cpp: 'cpp', cc: 'cpp', hpp: 'cpp', cs: 'csharp',
  php: 'php', sh: 'bash', bash: 'bash', zsh: 'bash', ps1: 'powershell', psm1: 'powershell', bat: 'dos',
  cmd: 'dos', sql: 'sql', yaml: 'yaml', yml: 'yaml', toml: 'toml', ini: 'ini', xml: 'xml', svg: 'xml',
  lua: 'lua', dart: 'dart', r: 'r', scala: 'scala', ex: 'elixir', exs: 'elixir', zig: 'zig', txt: 'plaintext',
  log: 'plaintext', dockerfile: 'dockerfile', graphql: 'graphql', proto: 'protobuf'
}

export function languageOf(file: string): string | undefined {
  const base = path.basename(file).toLowerCase()
  if (base === 'dockerfile') return 'dockerfile'
  if (base === 'makefile') return 'makefile'
  return LANGUAGES[path.extname(base).slice(1)]
}

// Diffs

/** Lines added and removed between two texts. */
export function lineStats(before: string, after: string): { added: number; removed: number } {
  const a = splitLines(before)
  const b = splitLines(after)
  // Trim the shared head and tail first so a small edit in a big file diffs fast.
  let start = 0
  while (start < a.length && start < b.length && a[start] === b[start]) start++
  let endA = a.length
  let endB = b.length
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--
    endB--
  }
  const midA = a.slice(start, endA)
  const midB = b.slice(start, endB)
  if (!midA.length || !midB.length) return { added: midB.length, removed: midA.length }
  const changes = diffLines(`${midA.join('\n')}\n`, `${midB.join('\n')}\n`, { maxEditLength: 5000 })
  if (!changes) return { added: midB.length, removed: midA.length }
  let added = 0
  let removed = 0
  for (const c of changes) {
    if (c.added) added += c.count
    else if (c.removed) removed += c.count
  }
  return { added, removed }
}

const MAX_DIFF_DISPLAY_CHARS = 300_000
const DIFF_CONTEXT_LINES = 40

/**
 * A 'diff' display for the tool card. Line endings are normalised to LF. Very
 * large files are cut down to the changed region plus some context, so the
 * chat file stays small.
 */
export function diffDisplay(displayName: string, before: string, after: string): ToolDisplay {
  const a = toLf(before)
  const b = toLf(after)
  if (a.length + b.length <= MAX_DIFF_DISPLAY_CHARS) return { kind: 'diff', path: displayName, before: a, after: b }
  const la = a.split('\n')
  const lb = b.split('\n')
  let start = 0
  while (start < la.length && start < lb.length && la[start] === lb[start]) start++
  let endA = la.length
  let endB = lb.length
  while (endA > start && endB > start && la[endA - 1] === lb[endB - 1]) {
    endA--
    endB--
  }
  const from = Math.max(0, start - DIFF_CONTEXT_LINES)
  const note = from > 0 ? [`[${from} unchanged lines above not shown]`] : []
  const cut = (lines: string[], end: number): string => {
    const stop = Math.min(lines.length, end + DIFF_CONTEXT_LINES)
    const tail = stop < lines.length ? [`[${lines.length - stop} unchanged lines below not shown]`] : []
    return [...note, ...lines.slice(from, stop), ...tail].join('\n').slice(0, MAX_DIFF_DISPLAY_CHARS / 2)
  }
  return { kind: 'diff', path: displayName, before: cut(la, endA), after: cut(lb, endB) }
}

// Ignore rules for glob and grep

/** Folders never searched by glob/grep (list_dir shows them but does not open them). */
export const HEAVY_DIRS = [
  'node_modules',
  '.git',
  'dist',
  'out',
  '.next',
  '.nuxt',
  '.turbo',
  '.cache',
  '__pycache__',
  '.venv',
  'venv'
]

export const HEAVY_DIR_GLOBS = HEAVY_DIRS.map((d) => `**/${d}/**`)

export interface IgnoreFilter {
  /** True when a path under the search root is excluded by a .gitignore. */
  ignores(abs: string, isDir?: boolean): boolean
}

interface IgnoreLayer {
  dir: string
  ig: Ignore
}

const MAX_GITIGNORE_FILES = 300
const IGNORE_CACHE_MS = 5000
const ignoreCache = new Map<string, { at: number; filter: IgnoreFilter }>()

/**
 * Build a .gitignore filter for a search root: the .gitignore files in the
 * root's ancestors (up to its workspace folder) and every nested one below it.
 * Cached for a few seconds because the model often runs several searches in a row.
 */
export async function gitignoreFilter(root: string, ctx: ToolContext): Promise<IgnoreFilter> {
  const cached = ignoreCache.get(root)
  if (cached && Date.now() - cached.at < IGNORE_CACHE_MS) return cached.filter

  const files = new Set<string>()
  const roots = await allowedRoots(ctx)
  const top = [...roots.workspace, roots.scratchpad].find((f) => isInside(root, f)) ?? root
  for (let dir = root; ; dir = path.dirname(dir)) {
    files.add(path.join(dir, '.gitignore'))
    if (samePath(dir, top) || path.dirname(dir) === dir) break
  }
  const nested = await fg('**/.gitignore', {
    cwd: root,
    absolute: true,
    dot: true,
    onlyFiles: true,
    followSymbolicLinks: false,
    suppressErrors: true,
    ignore: HEAVY_DIR_GLOBS
  }).catch(() => [] as string[])
  for (const f of nested.slice(0, MAX_GITIGNORE_FILES)) files.add(path.resolve(f))

  const layers: IgnoreLayer[] = []
  await Promise.all(
    [...files].map(async (file) => {
      try {
        const text = await fs.readFile(file, 'utf8')
        layers.push({ dir: path.dirname(file), ig: ignore({ ignorecase: CASE_INSENSITIVE }).add(text) })
      } catch {
        // no .gitignore here
      }
    })
  )

  const filter: IgnoreFilter = {
    ignores(abs, isDir) {
      for (const layer of layers) {
        const rel = path.relative(layer.dir, abs)
        if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) continue
        const posix = rel.split(path.sep).join('/') + (isDir ? '/' : '')
        try {
          if (layer.ig.ignores(posix)) return true
        } catch {
          // ignore() throws on paths it considers invalid; treat them as not ignored
        }
      }
      return false
    }
  }
  ignoreCache.set(root, { at: Date.now(), filter })
  if (ignoreCache.size > 50) ignoreCache.delete(ignoreCache.keys().next().value as string)
  return filter
}
