import { promises as fs } from 'node:fs'
import path from 'node:path'
import { scratchpad } from '../scratchpad'
import { isInside, resolvePath } from './sandbox'
import { ToolError, type Tool, type ToolContext } from './types'
import {
  errCode,
  formatSize,
  languageOf,
  optionalBool,
  optionalInt,
  pageLines,
  requireString,
  splitLines
} from './util'

// The scratchpad is the AI's private folder for this chat (plans, notes,
// intermediate results, long command output). It lives in Relay's user data,
// never in the user's project, and the user sees it in the Scratchpad panel.
// None of these tools ask for approval in any mode.

const MAX_READ_LINES = 2000
const MAX_READ_BYTES = 256 * 1024
const PREVIEW_CHARS = 4000

/**
 * A scratchpad-relative name with forward slashes. Absolute paths inside the
 * scratchpad are accepted too, since the system prompt shows its location.
 */
function scratchName(raw: string, ctx: ToolContext): string {
  let name = raw.trim()
  if (path.isAbsolute(name)) {
    const abs = path.resolve(name)
    if (!isInside(abs, ctx.scratchpadDir)) {
      throw new ToolError(`${name} is not in your scratchpad. Use a relative path such as notes.md, or read_file for project files.`)
    }
    name = path.relative(ctx.scratchpadDir, abs)
  }
  name = name.replace(/\\/g, '/').replace(/^(\.\/)+/, '').replace(/^scratchpad\//i, '')
  const parts = name.split('/')
  if (!name || parts.some((s) => !s || s === '.' || s === '..')) {
    throw new ToolError(`"${raw}" is not a valid scratchpad path. Use a relative path such as notes.md or data/rows.json.`)
  }
  if (name.includes('\0')) throw new ToolError('path contains a NUL character.')
  return name
}

function notFound(name: string): ToolError {
  return new ToolError(`There is no scratchpad file named ${name}. Use scratchpad_list to see what is there.`)
}

async function readScratch(ctx: ToolContext, name: string): Promise<string> {
  try {
    return await scratchpad.read(ctx.chatId, name)
  } catch (err) {
    if (errCode(err) === 'ENOENT') throw notFound(name)
    const message = err instanceof Error ? err.message : String(err)
    const hint = /too large/i.test(message)
      ? ` Page through it with read_file on ${path.join(ctx.scratchpadDir, name)} instead.`
      : ' Use scratchpad_list to see what is there.'
    throw new ToolError(`${message}.${hint}`)
  }
}

function ago(ms: number): string {
  const s = Math.max(0, Math.round((Date.now() - ms) / 1000))
  if (s < 60) return 'just now'
  if (s < 3600) return `${Math.round(s / 60)} min ago`
  if (s < 86400) return `${Math.round(s / 3600)} h ago`
  return `${Math.round(s / 86400)} d ago`
}

type WriteInput = { path: string; content: string; append?: boolean }

export const scratchpadWriteTool: Tool<WriteInput> = {
  spec: {
    name: 'scratchpad_write',
    description:
      'Write a file in your scratchpad: a private folder for this chat, outside the user\'s project, that the user ' +
      'can see in the Scratchpad panel. No approval needed. Use it for plans, notes, intermediate results, helper ' +
      'scripts and long outputs. On long tasks keep notes.md current (goal, decisions, files touched, next steps). ' +
      'Set append to add to the end of an existing file. Deliverables the user asked for belong in the project, not here.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        path: { type: 'string', description: 'Path inside the scratchpad, e.g. notes.md or data/rows.json.' },
        content: { type: 'string', description: 'Text to write.' },
        append: { type: 'boolean', description: 'Add to the end of the file instead of replacing it. Default false.' }
      },
      required: ['path', 'content']
    }
  },
  permission: 'scratchpad',

  describe: (input) => `${input.append ? 'Append to' : 'Write'} ${String(input.path ?? '')} in scratchpad`,

  validate(input) {
    return {
      path: requireString(input, 'path'),
      content: requireString(input, 'content', { allowEmpty: true }),
      append: optionalBool(input, 'append')
    }
  },

  async run(input, ctx) {
    const name = scratchName(input.path, ctx)
    let next = input.content
    if (input.append) {
      try {
        await fs.stat(path.join(ctx.scratchpadDir, name))
        next = (await readScratch(ctx, name)) + input.content
      } catch (err) {
        if (errCode(err) !== 'ENOENT') throw err
      }
    }
    const bytes = Buffer.byteLength(next)
    try {
      await scratchpad.write(ctx.chatId, name, next, 'ai')
    } catch (err) {
      throw new ToolError(`Could not write ${name}: ${err instanceof Error ? err.message : String(err)}`)
    }
    ctx.scratchpadChanged()

    const lines = splitLines(next).length
    const verb = input.append ? 'Appended to' : 'Wrote'
    return {
      output: `${verb} ${name} in the scratchpad (${lines} lines, ${formatSize(bytes)}).`,
      display: {
        kind: 'file',
        path: `scratchpad/${name}`,
        language: languageOf(name),
        preview: input.content.slice(0, PREVIEW_CHARS)
      }
    }
  }
}

type ReadInput = { path: string; offset?: number; limit?: number }

export const scratchpadReadTool: Tool<ReadInput> = {
  spec: {
    name: 'scratchpad_read',
    description:
      'Read a file from your scratchpad, including files the user edited and command logs saved under .tool-output/. ' +
      'Same line-numbered format and paging as read_file (at most 2000 lines per call; use offset to continue).',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        path: { type: 'string', description: 'Path inside the scratchpad, e.g. notes.md.' },
        offset: { type: 'integer', minimum: 1, description: '1-based line to start at. Default 1.' },
        limit: { type: 'integer', minimum: 1, maximum: MAX_READ_LINES, description: 'Maximum lines to return. Default 2000.' }
      },
      required: ['path']
    }
  },
  permission: 'scratchpad',

  describe: (input) => `Read ${String(input.path ?? '')} from scratchpad`,

  validate(input) {
    return {
      path: requireString(input, 'path'),
      offset: optionalInt(input, 'offset', 1, Number.MAX_SAFE_INTEGER),
      limit: optionalInt(input, 'limit', 1, MAX_READ_LINES)
    }
  },

  async run(input, ctx) {
    const name = scratchName(input.path, ctx)
    const text = await readScratch(ctx, name)
    const lines = splitLines(text.replace(/^\uFEFF/, ''))
    if (!lines.length) return { output: `${name} is empty.` }
    const offset = input.offset ?? 1
    if (offset > lines.length) throw new ToolError(`${name} has ${lines.length} lines, so offset ${offset} is past the end.`)
    const page = pageLines(lines, offset, input.limit ?? MAX_READ_LINES, MAX_READ_BYTES)

    // Count it as read for edit_file, which also accepts absolute scratchpad paths.
    try {
      const abs = await resolvePath(path.join(ctx.scratchpadDir, name), ctx, 'read')
      const st = await fs.stat(abs)
      const prev = ctx.readState.get(abs)
      const full = page.first === 1 && page.last === page.total
      ctx.readState.set(abs, { mtimeMs: st.mtimeMs, full: full || (prev?.mtimeMs === st.mtimeMs && prev.full) })
    } catch {
      // bookkeeping only
    }

    const more =
      page.last < page.total
        ? `\n\n(PARTIAL view: lines ${page.first}-${page.last} of ${page.total}. Call scratchpad_read with offset=${page.last + 1} to continue.)`
        : ''
    return { output: page.text + more }
  }
}

export const scratchpadListTool: Tool<Record<string, never>> = {
  spec: {
    name: 'scratchpad_list',
    description: 'List the files in your scratchpad with size, last change and who changed it last (you or the user).',
    parameters: { type: 'object', additionalProperties: false, properties: {}, required: [] }
  },
  permission: 'scratchpad',

  describe: () => 'List scratchpad',

  validate: () => ({}),

  async run(_input, ctx) {
    const files = await scratchpad.list(ctx.chatId)
    if (!files.length) return { output: `The scratchpad is empty. Its folder is ${ctx.scratchpadDir}.` }
    const rows = [...files]
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .map((f) => {
        const by = f.by === 'user' ? ', edited by the user' : f.by === 'ai' ? ', written by you' : ''
        return `${f.name}  ${formatSize(f.size)}, ${ago(f.updatedAt)}${by}`
      })
    return {
      output: `${files.length} file${files.length === 1 ? '' : 's'} in ${ctx.scratchpadDir}:\n${rows.join('\n')}`,
      display: { kind: 'list', items: files.map((f) => f.name) }
    }
  }
}

type DeleteInput = { path: string }

export const scratchpadDeleteTool: Tool<DeleteInput> = {
  spec: {
    name: 'scratchpad_delete',
    description: 'Delete a file or folder from your scratchpad.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: { path: { type: 'string', description: 'Path inside the scratchpad, e.g. old-plan.md.' } },
      required: ['path']
    }
  },
  permission: 'scratchpad',

  describe: (input) => `Delete ${String(input.path ?? '')} from scratchpad`,

  validate(input) {
    return { path: requireString(input, 'path') }
  },

  async run(input, ctx) {
    const name = scratchName(input.path, ctx)
    try {
      await fs.stat(path.join(ctx.scratchpadDir, name))
    } catch (err) {
      if (errCode(err) === 'ENOENT') throw notFound(name)
    }
    try {
      await scratchpad.remove(ctx.chatId, name)
    } catch (err) {
      throw new ToolError(`Could not delete ${name}: ${err instanceof Error ? err.message : String(err)}`)
    }
    ctx.scratchpadChanged()
    return { output: `Deleted ${name} from the scratchpad.` }
  }
}
