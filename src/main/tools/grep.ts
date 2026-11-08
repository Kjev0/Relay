import { promises as fs } from 'node:fs'
import path from 'node:path'
import { Worker } from 'node:worker_threads'
import fg, { type Entry } from 'fast-glob'
import { CASE_INSENSITIVE, isInside, privateDataFilter } from './sandbox'
import { searchRoots, splitPattern } from './glob'
import { ToolError, type Tool } from './types'
import {
  HEAVY_DIR_GLOBS,
  clip,
  fsErrorMessage,
  gitignoreFilter,
  optionalBool,
  optionalEnum,
  optionalInt,
  optionalString,
  requireString
} from './util'

const MODES = ['files_with_matches', 'content', 'count'] as const
type Mode = (typeof MODES)[number]

type GrepInput = {
  pattern: string
  path?: string
  glob?: string
  ignore_case?: boolean
  output_mode?: Mode
  context?: number
}

const MAX_FILE_BYTES = 2 * 1024 * 1024
const MAX_FILES_SCANNED = 50_000
const MAX_FILES_LISTED = 200
const MAX_MATCH_LINES = 300
const MAX_LINE_CHARS = 400
const MAX_OUTPUT_CHARS = 30_000
const TIMEOUT_MS = 60_000

// The search runs in a worker thread: a pathological regular expression from
// the model can backtrack for minutes, and on the main thread that would
// freeze the whole app. The worker is terminated on timeout or stop.
// Plain JavaScript, evaluated with { eval: true }, so it needs no bundling.
const WORKER_SOURCE = `
const { parentPort, workerData } = require('node:worker_threads')
const fs = require('node:fs')
const { files, source, flags, mode, context, maxFiles, maxLines, maxLineChars } = workerData
const re = new RegExp(source, flags)
const clipLine = (l) => (l.length > maxLineChars ? l.slice(0, maxLineChars) + ' [...]' : l)
let fileHits = 0
let lineHits = 0
let truncated = false
let batch = []
const flush = () => {
  if (batch.length) parentPort.postMessage({ type: 'files', items: batch })
  batch = []
}
for (const file of files) {
  if (truncated) break
  let buf
  try {
    buf = fs.readFileSync(file)
  } catch (e) {
    continue
  }
  if (buf.subarray(0, 8192).indexOf(0) !== -1) continue
  let text = buf.toString('utf8')
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1)
  const lines = text.split('\\n')
  if (lines.length && lines[lines.length - 1] === '') lines.pop()
  for (let i = 0; i < lines.length; i++) if (lines[i].endsWith('\\r')) lines[i] = lines[i].slice(0, -1)

  if (mode === 'files_with_matches' || mode === 'count') {
    let n = 0
    for (const l of lines) {
      if (re.test(l)) {
        n++
        if (mode === 'files_with_matches') break
      }
    }
    if (n) {
      batch.push({ file, count: n })
      if (++fileHits >= maxFiles) truncated = true
    }
  } else {
    const hits = []
    for (let i = 0; i < lines.length; i++) {
      if (re.test(lines[i])) {
        hits.push(i)
        if (lineHits + hits.length >= maxLines) {
          truncated = true
          break
        }
      }
    }
    if (hits.length) {
      lineHits += hits.length
      const hitSet = new Set(hits)
      const rows = []
      let lastEnd = -1
      for (const h of hits) {
        const from = Math.max(0, h - context, lastEnd + 1)
        const to = Math.min(lines.length - 1, h + context)
        if (from > to) continue
        if (lastEnd >= 0 && from > lastEnd + 1) rows.push(null)
        for (let i = from; i <= to; i++) rows.push([i + 1, hitSet.has(i), clipLine(lines[i])])
        lastEnd = to
      }
      batch.push({ file, count: hits.length, rows })
    }
  }
  if (batch.length >= 50) flush()
}
flush()
parentPort.postMessage({ type: 'done', truncated })
`

type Row = [number, boolean, string] | null
interface FileResult {
  file: string
  count: number
  rows?: Row[]
}
type WorkerMessage = { type: 'files'; items: FileResult[] } | { type: 'done'; truncated: boolean }

interface SearchOutcome {
  results: FileResult[]
  truncated: boolean
  stopped?: 'timeout' | 'aborted' | 'error'
  error?: string
}

function search(
  job: { files: string[]; source: string; flags: string; mode: Mode; context: number },
  signal: AbortSignal
): Promise<SearchOutcome> {
  return new Promise((resolve) => {
    const results: FileResult[] = []
    const worker = new Worker(WORKER_SOURCE, {
      eval: true,
      workerData: { ...job, maxFiles: MAX_FILES_LISTED, maxLines: MAX_MATCH_LINES, maxLineChars: MAX_LINE_CHARS },
      resourceLimits: { maxOldGenerationSizeMb: 512 }
    })
    let settled = false
    const finish = (outcome: Omit<SearchOutcome, 'results'>): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal.removeEventListener('abort', onAbort)
      void worker.terminate()
      resolve({ results, ...outcome })
    }
    const onAbort = (): void => finish({ truncated: true, stopped: 'aborted' })
    const timer = setTimeout(() => finish({ truncated: true, stopped: 'timeout' }), TIMEOUT_MS)
    signal.addEventListener('abort', onAbort)
    worker.on('message', (msg: WorkerMessage) => {
      if (msg.type === 'files') results.push(...msg.items)
      else finish({ truncated: msg.truncated })
    })
    worker.on('error', (err) => finish({ truncated: true, stopped: 'error', error: err.message }))
    worker.on('exit', () => finish({ truncated: true, stopped: 'error', error: 'the search worker exited early' }))
  })
}

/** Accept a leading (?i) as ripgrep does; JavaScript has no inline flags. */
function compile(pattern: string, ignoreCase: boolean): { source: string; flags: string } {
  let source = pattern
  let insensitive = ignoreCase
  if (source.startsWith('(?i)')) {
    source = source.slice(4)
    insensitive = true
  }
  const flags = insensitive ? 'i' : ''
  try {
    new RegExp(source, flags)
  } catch (err) {
    throw new ToolError(
      `Invalid regular expression: ${(err as Error).message}. Patterns use JavaScript RegExp syntax; escape ( ) [ ] { } . * + ? with a backslash to match them literally.`
    )
  }
  return { source, flags }
}

export const grepTool: Tool<GrepInput> = {
  spec: {
    name: 'grep',
    description:
      'Search file contents with a regular expression (JavaScript RegExp syntax, matched line by line). Searches every ' +
      'workspace folder unless path is given, skipping binary files, files over 2 MB, .gitignore entries and folders ' +
      'such as node_modules, .git, dist and out. output_mode: files_with_matches (default) lists files, content shows ' +
      'matching lines as "line:text" (context lines as "line-text"), count shows matches per file.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        pattern: { type: 'string', description: 'Regular expression, e.g. "function\\s+load" or "TODO|FIXME".' },
        path: { type: 'string', description: 'File or folder to search. Default: all workspace folders.' },
        glob: { type: 'string', description: 'Only search files matching this glob, e.g. "*.tsx" or "src/**/*.ts".' },
        ignore_case: { type: 'boolean', description: 'Case-insensitive match. Default false.' },
        output_mode: { type: 'string', enum: [...MODES], description: 'Default files_with_matches.' },
        context: {
          type: 'integer',
          minimum: 0,
          maximum: 10,
          description: 'Lines of context around each match (content mode only). Default 0.'
        }
      },
      required: ['pattern']
    }
  },
  permission: 'read',

  describe: (input) => `Search for "${clip(String(input.pattern ?? ''), 50)}"`,

  validate(input) {
    return {
      pattern: requireString(input, 'pattern'),
      path: optionalString(input, 'path'),
      glob: optionalString(input, 'glob'),
      ignore_case: optionalBool(input, 'ignore_case'),
      output_mode: optionalEnum(input, 'output_mode', MODES),
      context: optionalInt(input, 'context', 0, 10)
    }
  },

  async run(input, ctx) {
    const mode = input.output_mode ?? 'files_with_matches'
    const { source, flags } = compile(input.pattern, input.ignore_case ?? false)

    let globPattern = '**/*'
    if (input.glob) {
      const split = splitPattern(input.glob)
      if (split.base) throw new ToolError('glob must be relative, e.g. "*.ts" or "src/**/*.tsx". Put the folder in path.')
      globPattern = split.pattern
    }

    const roots = await searchRoots(input.path, ctx)
    const isPrivate = await privateDataFilter(ctx)
    const files: string[] = []
    const mtimes = new Map<string, number>()
    let tooMany = false

    outer: for (const root of roots) {
      let st
      try {
        st = await fs.stat(root)
      } catch (err) {
        throw new ToolError(fsErrorMessage(err, root))
      }
      if (st.isFile()) {
        if (st.size > MAX_FILE_BYTES) throw new ToolError(`${root} is larger than 2 MB; read it in pages with read_file.`)
        files.push(root)
        mtimes.set(root, st.mtimeMs)
        continue
      }
      const ignored = await gitignoreFilter(root, ctx)
      const stream = fg.stream(globPattern, {
        cwd: root,
        absolute: true,
        dot: true,
        onlyFiles: true,
        stats: true,
        followSymbolicLinks: false,
        suppressErrors: true,
        caseSensitiveMatch: !CASE_INSENSITIVE,
        baseNameMatch: !globPattern.includes('/'),
        ignore: HEAVY_DIR_GLOBS
      })
      for await (const item of stream as AsyncIterable<Entry>) {
        if (ctx.signal.aborted) break outer
        const file = path.resolve(item.path)
        // brace patterns such as {/etc/*,x} can point fast-glob outside cwd; Relay's own data stays hidden
        if (!isInside(file, root) || isPrivate(file) || ignored.ignores(file)) continue
        if ((item.stats?.size ?? 0) > MAX_FILE_BYTES) continue
        files.push(file)
        mtimes.set(file, item.stats?.mtimeMs ?? 0)
        if (files.length >= MAX_FILES_SCANNED) {
          tooMany = true
          break outer
        }
      }
    }

    const where = roots.length === 1 ? roots[0] : `${roots.length} workspace folders`
    if (!files.length) return { output: `No files to search in ${where}${input.glob ? ` matching "${input.glob}"` : ''}.` }

    const outcome = await search({ files, source, flags, mode, context: input.context ?? 0 }, ctx.signal)
    if (outcome.stopped === 'error' && !outcome.results.length) {
      throw new ToolError(`The search failed: ${outcome.error ?? 'unknown error'}`)
    }

    const notes: string[] = []
    if (outcome.stopped === 'timeout') notes.push(`The search timed out after ${TIMEOUT_MS / 1000} s; results are incomplete. Narrow path or glob, or simplify the pattern.`)
    if (outcome.stopped === 'aborted') notes.push('The search was stopped.')
    if (tooMany) notes.push(`Only the first ${MAX_FILES_SCANNED} files were searched. Narrow path or glob.`)

    const results = outcome.results
    if (!results.length) {
      return { output: [`No matches for /${input.pattern}/ in ${where}.`, ...notes].join('\n') }
    }

    let body: string
    if (mode === 'files_with_matches') {
      const list = results.map((r) => r.file).sort((a, b) => (mtimes.get(b) ?? 0) - (mtimes.get(a) ?? 0))
      if (outcome.truncated && !outcome.stopped) notes.push(`Stopped at ${MAX_FILES_LISTED} files. Narrow the search to see others.`)
      body = `${list.length} file${list.length === 1 ? '' : 's'} match:\n${list.join('\n')}`
    } else if (mode === 'count') {
      const total = results.reduce((n, r) => n + r.count, 0)
      if (outcome.truncated && !outcome.stopped) notes.push(`Stopped at ${MAX_FILES_LISTED} files. Narrow the search to see others.`)
      body = `${total} matching line${total === 1 ? '' : 's'} in ${results.length} file${results.length === 1 ? '' : 's'}:\n` +
        results.map((r) => `${r.file}: ${r.count}`).join('\n')
    } else {
      if (outcome.truncated && !outcome.stopped) notes.push(`Stopped at ${MAX_MATCH_LINES} matching lines. Narrow the search to see others.`)
      body = results
        .map((r) => {
          const rows = (r.rows ?? []).map((row) => (row ? `${row[0]}${row[1] ? ':' : '-'}${row[2]}` : '--'))
          return `${r.file}\n${rows.join('\n')}`
        })
        .join('\n\n')
    }

    if (body.length > MAX_OUTPUT_CHARS) {
      const cut = body.lastIndexOf('\n', MAX_OUTPUT_CHARS)
      body = body.slice(0, cut > 0 ? cut : MAX_OUTPUT_CHARS)
      notes.push(`Output cut at ${MAX_OUTPUT_CHARS.toLocaleString('en-US')} characters. Narrow the search to see the rest.`)
    }
    return { output: notes.length ? `${body}\n\n(${notes.join(' ')})` : body }
  }
}
