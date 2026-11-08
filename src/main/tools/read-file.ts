import { createReadStream, promises as fs } from 'node:fs'
import path from 'node:path'
import { createInterface } from 'node:readline'
import { resolvePath } from './sandbox'
import { ToolError, type Tool, type ToolContext } from './types'
import {
  decodeText,
  displayPath,
  formatSize,
  fsErrorMessage,
  languageOf,
  looksBinary,
  numberLine,
  optionalInt,
  pageLines,
  requireString,
  shortPath,
  splitLines
} from './util'

const MAX_LINES = 2000
const MAX_OUTPUT_BYTES = 256 * 1024
/** Bigger files are streamed line by line instead of loaded whole. */
const STREAM_ABOVE = 8 * 1024 * 1024
const PREVIEW_CHARS = 4000

const IMAGE_EXT = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.ico', '.tif', '.tiff', '.avif', '.heic'])

type ReadInput = { path: string; offset?: number; limit?: number }

// A file longer than one page can still count as fully read once the model
// has paged through all of it. Coverage is tracked per chat (keyed by the
// chat's readState map) and per file version (mtime).
const coverage = new WeakMap<object, Map<string, { mtimeMs: number; total: number; ranges: [number, number][] }>>()

function recordRead(ctx: ToolContext, file: string, mtimeMs: number, first: number, last: number, total: number): boolean {
  let perChat = coverage.get(ctx.readState)
  if (!perChat) {
    perChat = new Map()
    coverage.set(ctx.readState, perChat)
  }
  let entry = perChat.get(file)
  if (!entry || entry.mtimeMs !== mtimeMs || entry.total !== total) {
    entry = { mtimeMs, total, ranges: [] }
    perChat.set(file, entry)
  }
  if (last >= first) entry.ranges.push([first, last])
  entry.ranges.sort((a, b) => a[0] - b[0])
  let reached = 0
  for (const [a, b] of entry.ranges) {
    if (a > reached + 1) break
    reached = Math.max(reached, b)
  }
  const full = reached >= total
  const prev = ctx.readState.get(file)
  ctx.readState.set(file, { mtimeMs, full: full || (prev?.mtimeMs === mtimeMs && prev.full) })
  return full
}

export const readFileTool: Tool<ReadInput> = {
  spec: {
    name: 'read_file',
    description:
      'Read a text file from a workspace folder, your scratchpad or an attached file. Returns lines prefixed with ' +
      'their 1-based line number and a tab (cat -n style). Returns at most 2000 lines or 256 KB per call; for longer ' +
      'files call again with offset. Lines over 2000 characters are cut. Read a file before editing or overwriting it, ' +
      'and never copy the line-number prefixes into edits.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        path: { type: 'string', description: 'Absolute path, or relative to the primary workspace folder.' },
        offset: { type: 'integer', minimum: 1, description: '1-based line to start at. Default 1.' },
        limit: { type: 'integer', minimum: 1, maximum: MAX_LINES, description: 'Maximum lines to return. Default 2000.' }
      },
      required: ['path']
    }
  },
  permission: 'read',

  describe: (input) => `Read ${shortPath(input.path)}`,

  validate(input) {
    return {
      path: requireString(input, 'path'),
      offset: optionalInt(input, 'offset', 1, Number.MAX_SAFE_INTEGER),
      limit: optionalInt(input, 'limit', 1, MAX_LINES)
    }
  },

  async run(input, ctx) {
    const file = await resolvePath(input.path, ctx, 'read')
    const offset = input.offset ?? 1
    const limit = input.limit ?? MAX_LINES

    let st
    try {
      st = await fs.stat(file)
    } catch (err) {
      throw new ToolError(`${fsErrorMessage(err, file)} Use glob or list_dir to find the right path.`)
    }
    if (st.isDirectory()) throw new ToolError(`${file} is a folder. Use list_dir to see what is inside.`)

    const ext = path.extname(file).toLowerCase()
    if (IMAGE_EXT.has(ext)) {
      return {
        output:
          `${file} is an image (${ext.slice(1)}, ${formatSize(st.size)}). read_file only returns text. ` +
          'If you need to see it, ask the user to attach it with the file button next to the message box.'
      }
    }
    if (ext === '.pdf') {
      return {
        output:
          `${file} is a PDF (${formatSize(st.size)}). read_file only returns text. ` +
          'Ask the user to attach it with the file button so its content is sent to you.'
      }
    }
    if (st.size === 0) {
      ctx.readState.set(file, { mtimeMs: st.mtimeMs, full: true })
      return { output: `${file} is empty (0 bytes).` }
    }

    if (st.size > STREAM_ABOVE) return readLarge(file, st.size, st.mtimeMs, offset, limit, ctx)

    let buf: Buffer
    try {
      buf = await fs.readFile(file)
    } catch (err) {
      throw new ToolError(fsErrorMessage(err, file))
    }
    const decoded = decodeText(buf)
    if (!decoded) {
      throw new ToolError(`${file} is a binary file (${formatSize(st.size)}). read_file only reads text.`)
    }

    const lines = splitLines(decoded.text)
    if (offset > lines.length) {
      throw new ToolError(`${file} has ${lines.length} lines, so offset ${offset} is past the end.`)
    }
    const page = pageLines(lines, offset, limit, MAX_OUTPUT_BYTES)
    const full = recordRead(ctx, file, st.mtimeMs, page.first, page.last, page.total)

    const notes: string[] = []
    if (decoded.encoding !== 'utf8') notes.push(`(Decoded from ${decoded.encoding === 'utf16le' ? 'UTF-16 LE' : 'UTF-16 BE'}.)`)
    else if (!decoded.valid) notes.push('(The file is not valid UTF-8; unreadable bytes are shown as �.)')
    if (page.last < page.total) {
      const why = page.clipped ? ' (256 KB per call)' : ''
      notes.push(
        `(PARTIAL view: lines ${page.first}-${page.last} of ${page.total}${why}. ` +
          `Call read_file with offset=${page.last + 1} to continue.)`
      )
    } else if (page.first > 1 && !full) {
      notes.push(`(Showing lines ${page.first}-${page.last} of ${page.total}.)`)
    }

    const shown = lines.slice(page.first - 1, page.last).join('\n')
    return {
      output: notes.length ? `${page.text}\n\n${notes.join('\n')}` : page.text,
      display: {
        kind: 'file',
        path: displayPath(file, ctx),
        language: languageOf(file),
        preview: shown.slice(0, PREVIEW_CHARS)
      }
    }
  }
}

/** Page through a very large file without loading it into memory. */
async function readLarge(
  file: string,
  size: number,
  mtimeMs: number,
  offset: number,
  limit: number,
  ctx: ToolContext
): Promise<{ output: string }> {
  const handle = await fs.open(file, 'r')
  try {
    const head = Buffer.alloc(8192)
    const { bytesRead } = await handle.read(head, 0, head.length, 0)
    if (looksBinary(head.subarray(0, bytesRead))) {
      throw new ToolError(`${file} is a binary file (${formatSize(size)}). read_file only reads text.`)
    }
  } finally {
    await handle.close()
  }

  const stream = createReadStream(file, { encoding: 'utf8' })
  const rl = createInterface({ input: stream, crlfDelay: Infinity })
  const out: string[] = []
  let bytes = 0
  let n = 0
  try {
    for await (const line of rl) {
      n++
      if (n < offset) continue
      if (ctx.signal.aborted) break
      const row = numberLine(n, n === 1 ? line.replace(/^\uFEFF/, '') : line)
      bytes += Buffer.byteLength(row) + 1
      if (out.length >= limit || (bytes > MAX_OUTPUT_BYTES && out.length > 0)) break
      out.push(row)
    }
  } finally {
    rl.close()
    stream.destroy()
  }
  if (!out.length) throw new ToolError(`${file} has fewer than ${offset} lines.`)

  const last = offset + out.length - 1
  // The total line count is unknown without reading everything, so this never counts as a full read.
  const prev = ctx.readState.get(file)
  ctx.readState.set(file, { mtimeMs, full: prev?.mtimeMs === mtimeMs && prev.full })
  return {
    output:
      `${out.join('\n')}\n\n(PARTIAL view of a large file (${formatSize(size)}): lines ${offset}-${last}. ` +
      `Call read_file with offset=${last + 1} to continue, or use grep to find what you need.)`
  }
}
