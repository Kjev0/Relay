import { promises as fs } from 'node:fs'
import path from 'node:path'
import fg, { type Entry } from 'fast-glob'
import { CASE_INSENSITIVE, NO_FOLDER_MESSAGE, isInside, privateDataFilter, resolvePath, samePath } from './sandbox'
import { ToolError, type Tool, type ToolContext } from './types'
import { HEAVY_DIR_GLOBS, clip, fsErrorMessage, gitignoreFilter, optionalString, requireString } from './util'

type GlobInput = { pattern: string; path?: string }

const MAX_RESULTS = 100
/** Stop walking after this many matches; the newest-first sort only sees these. */
const MAX_SCAN = 20_000

const MAGIC = /[*?[\]{}()!]/

/**
 * Normalise a pattern for fast-glob: forward slashes, no leading "./", and an
 * absolute pattern split into its literal base folder and the glob below it.
 */
export function splitPattern(raw: string): { base?: string; pattern: string } {
  let p = raw.trim()
  if (process.platform === 'win32') p = p.replace(/\\/g, '/')
  let base: string | undefined
  if (path.isAbsolute(p)) {
    const parts = p.split('/')
    const i = parts.findIndex((s, n) => n > 0 && MAGIC.test(s))
    if (i === -1) {
      base = parts.slice(0, -1).join('/') || '/'
      p = parts[parts.length - 1]
    } else {
      base = parts.slice(0, i).join('/') || '/'
      p = parts.slice(i).join('/')
    }
  }
  p = p.replace(/^(\.\/)+/, '')
  if (!p) throw new ToolError('pattern is empty.')
  // brace alternatives are expanded into separate walks, so {..,x} or {C:/x,y} would start one outside the folder
  if (p.split(/[/{},]/).includes('..')) {
    throw new ToolError('pattern must not contain "..". Pass the folder to search as path instead.')
  }
  if (/[{,]\s*(\/|[a-zA-Z]:)/.test(p)) {
    throw new ToolError('Absolute paths inside a pattern\'s { } alternatives are not allowed. Pass the folder to search as path instead.')
  }
  return { base, pattern: p }
}

/** The folders to search: an explicit path, an absolute pattern's base, or every workspace folder. */
export async function searchRoots(explicit: string | undefined, ctx: ToolContext): Promise<string[]> {
  if (explicit) return [await resolvePath(explicit, ctx, 'read')]
  if (!ctx.folders.length) throw new ToolError(NO_FOLDER_MESSAGE)
  const roots = await Promise.all(ctx.folders.map((f) => resolvePath(f, ctx, 'read')))
  // a folder inside another one (or listed twice) would be searched twice
  return roots.filter((r, i) => !roots.some((o, j) => j !== i && isInside(r, o) && (!samePath(r, o) || j < i)))
}

export const globTool: Tool<GlobInput> = {
  spec: {
    name: 'glob',
    description:
      'Find files by name with a glob pattern, e.g. "**/*.ts", "src/**/*.{css,scss}" or "**/README*". Searches every ' +
      'workspace folder unless path is given. Returns absolute paths, newest first, at most 100. Files ignored by ' +
      '.gitignore and folders such as node_modules, .git, dist and out are skipped.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        pattern: { type: 'string', description: 'Glob pattern, relative to the folder searched.' },
        path: { type: 'string', description: 'Folder to search in. Default: all workspace folders.' }
      },
      required: ['pattern']
    }
  },
  permission: 'read',

  describe: (input) => `Find ${clip(String(input.pattern ?? ''), 60)}`,

  validate(input) {
    return { pattern: requireString(input, 'pattern'), path: optionalString(input, 'path') }
  },

  async run(input, ctx) {
    const { base, pattern } = splitPattern(input.pattern)
    const roots = await searchRoots(base ?? input.path, ctx)

    const found = new Map<string, number>()
    const isPrivate = await privateDataFilter(ctx)
    let scanned = 0
    outer: for (const root of roots) {
      try {
        if (!(await fs.stat(root)).isDirectory()) throw new ToolError(`${root} is a file, not a folder.`)
      } catch (err) {
        if (err instanceof ToolError) throw err
        throw new ToolError(fsErrorMessage(err, root))
      }
      const ignored = await gitignoreFilter(root, ctx)
      const stream = fg.stream(pattern, {
        cwd: root,
        absolute: true,
        dot: true,
        onlyFiles: true,
        stats: true,
        followSymbolicLinks: false,
        suppressErrors: true,
        caseSensitiveMatch: !CASE_INSENSITIVE,
        ignore: HEAVY_DIR_GLOBS
      })
      for await (const item of stream as AsyncIterable<Entry>) {
        if (ctx.signal.aborted) break outer
        const file = path.resolve(item.path)
        // brace patterns can still point fast-glob outside the folder; Relay's own data stays hidden
        if (!isInside(file, root) || isPrivate(file) || ignored.ignores(file)) continue
        found.set(file, item.stats?.mtimeMs ?? 0)
        if (++scanned >= MAX_SCAN) break outer
      }
    }

    const where = roots.length === 1 ? roots[0] : `${roots.length} workspace folders`
    if (!found.size) return { output: `No files match "${pattern}" in ${where}.` }

    const sorted = [...found.entries()].sort((a, b) => b[1] - a[1]).map(([f]) => f)
    const shown = sorted.slice(0, MAX_RESULTS)
    let note = ''
    if (scanned >= MAX_SCAN) note = `\n\n(Stopped after ${MAX_SCAN} matches. Use a narrower pattern or path.)`
    else if (sorted.length > shown.length) {
      note = `\n\n(Showing the ${shown.length} newest of ${sorted.length} matches. Use a narrower pattern or path to see others.)`
    }
    return { output: `${shown.join('\n')}${note}`, display: { kind: 'list', items: shown } }
  }
}
