import { promises as fs, type Dirent } from 'node:fs'
import path from 'node:path'
import { NO_FOLDER_MESSAGE, privateDataFilter, resolvePath } from './sandbox'
import { ToolError, type Tool, type ToolContext } from './types'
import { HEAVY_DIRS, formatSize, fsErrorMessage, optionalInt, optionalString, shortPath } from './util'

type ListInput = { path?: string; depth?: number }

const MAX_ENTRIES = 400
const HEAVY = new Set(HEAVY_DIRS)

function byKindThenName(a: Dirent, b: Dirent): number {
  const ad = a.isDirectory() ? 0 : 1
  const bd = b.isDirectory() ? 0 : 1
  if (ad !== bd) return ad - bd
  return a.name.localeCompare(b.name, undefined, { sensitivity: 'base', numeric: true })
}

export const listDirTool: Tool<ListInput> = {
  spec: {
    name: 'list_dir',
    description:
      'List a folder inside a workspace folder or your scratchpad. Folders end with "/", files show their size, ' +
      'symlinks end with "@". Heavy folders such as node_modules, .git, dist and out are listed but not opened. ' +
      'To find files by name pattern across folders use glob.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        path: {
          type: 'string',
          description: 'Absolute path, or relative to the primary workspace folder. Default: the primary workspace folder.'
        },
        depth: { type: 'integer', minimum: 1, maximum: 3, description: 'How many levels to show, 1 to 3. Default 1.' }
      },
      required: []
    }
  },
  permission: 'read',

  describe: (input) => (input.path ? `List ${shortPath(input.path)}` : 'List workspace folder'),

  validate(input) {
    return { path: optionalString(input, 'path'), depth: optionalInt(input, 'depth', 1, 3) }
  },

  async run(input, ctx) {
    let root: string
    if (input.path) root = await resolvePath(input.path, ctx, 'read')
    else if (ctx.folders.length) root = await resolvePath(ctx.folders[0], ctx, 'read')
    else throw new ToolError(NO_FOLDER_MESSAGE)

    try {
      const st = await fs.stat(root)
      if (!st.isDirectory()) throw new ToolError(`${root} is a file. Use read_file to read it.`)
    } catch (err) {
      if (err instanceof ToolError) throw err
      throw new ToolError(fsErrorMessage(err, root))
    }

    const lines: string[] = []
    const state = { count: 0, truncated: false, isPrivate: await privateDataFilter(ctx) }
    await walk(root, 1, input.depth ?? 1, '', lines, state, ctx)

    const header = `${root}${path.sep}`
    if (!lines.length) return { output: `${header}\n(empty folder)` }
    const footer = state.truncated
      ? `\n\n(Stopped after ${MAX_ENTRIES} entries. List a subfolder or use a smaller depth.)`
      : ''
    return { output: `${header}\n${lines.join('\n')}${footer}` }
  }
}

async function walk(
  dir: string,
  level: number,
  maxDepth: number,
  indent: string,
  lines: string[],
  state: { count: number; truncated: boolean; isPrivate: (abs: string) => boolean },
  ctx: ToolContext
): Promise<void> {
  let entries: Dirent[]
  try {
    entries = await fs.readdir(dir, { withFileTypes: true })
  } catch (err) {
    lines.push(`${indent}(cannot open: ${(err as NodeJS.ErrnoException).code ?? 'error'})`)
    return
  }
  // Prism's own data folder (other chats, keys) is not listed, even inside a workspace folder
  entries = entries.filter((e) => !state.isPrivate(path.join(dir, e.name)))
  entries.sort(byKindThenName)
  // nothing past the entry budget is printed, so don't stat it
  entries = entries.slice(0, Math.max(0, MAX_ENTRIES - state.count) + 1)

  const sizes = await Promise.all(
    entries.map(async (e) => (e.isFile() ? fs.stat(path.join(dir, e.name)).then((s) => s.size, () => -1) : -1))
  )

  for (let i = 0; i < entries.length; i++) {
    if (ctx.signal.aborted) return
    if (state.count >= MAX_ENTRIES) {
      state.truncated = true
      return
    }
    const e = entries[i]
    state.count++
    if (e.isSymbolicLink()) {
      lines.push(`${indent}${e.name}@`)
    } else if (e.isDirectory()) {
      const heavy = HEAVY.has(e.name)
      lines.push(`${indent}${e.name}/${heavy && level < maxDepth ? ' (not opened)' : ''}`)
      if (!heavy && level < maxDepth) await walk(path.join(dir, e.name), level + 1, maxDepth, `${indent}  `, lines, state, ctx)
    } else {
      lines.push(`${indent}${e.name}${sizes[i] >= 0 ? `  ${formatSize(sizes[i])}` : ''}`)
    }
  }
}
