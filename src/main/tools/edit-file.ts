import { isUtf8 } from 'node:buffer'
import { promises as fs } from 'node:fs'
import { resolvePath, writePermission } from './sandbox'
import { ToolError, type Tool } from './types'
import {
  diffDisplay,
  displayPath,
  errCode,
  fsErrorMessage,
  lineStats,
  numberLine,
  optionalBool,
  requireString,
  shortPath,
  splitLines,
  toCrlf,
  toLf,
  usesCrlf,
  writeFileAtomic
} from './util'

type EditInput = { path: string; old_string: string; new_string: string; replace_all?: boolean }

const SNIPPET_CONTEXT = 4

function occurrences(text: string, needle: string): number[] {
  const found: number[] = []
  for (let i = text.indexOf(needle); i !== -1; i = text.indexOf(needle, i + needle.length)) found.push(i)
  return found
}

function lineAt(text: string, index: number): number {
  let line = 1
  for (let i = text.indexOf('\n'); i !== -1 && i < index; i = text.indexOf('\n', i + 1)) line++
  return line
}

function squash(s: string): string {
  return s.replace(/\s+/g, ' ').trim()
}

export const editFileTool: Tool<EditInput> = {
  spec: {
    name: 'edit_file',
    description:
      'Replace an exact piece of text in a file. old_string must match the file exactly, including whitespace and ' +
      'indentation, and must occur exactly once unless replace_all is true; include enough surrounding lines to make ' +
      'it unique. Read the file with read_file first. Do not include the line-number prefixes from read_file. ' +
      'Line endings (CRLF or LF) and a UTF-8 BOM are preserved. For several changes, call edit_file several times.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        path: { type: 'string', description: 'Absolute path, or relative to the primary workspace folder.' },
        old_string: { type: 'string', description: 'Exact text to replace. Must not be empty.' },
        new_string: { type: 'string', description: 'Replacement text. Must differ from old_string.' },
        replace_all: { type: 'boolean', description: 'Replace every occurrence instead of exactly one. Default false.' }
      },
      required: ['path', 'old_string', 'new_string']
    }
  },
  permission: 'write',

  describe: (input) => `Edit ${shortPath(input.path)}`,

  validate(input) {
    const value: EditInput = {
      path: requireString(input, 'path'),
      old_string: requireString(input, 'old_string'),
      new_string: requireString(input, 'new_string', { allowEmpty: true }),
      replace_all: optionalBool(input, 'replace_all')
    }
    if (value.old_string === value.new_string) throw new ToolError('old_string and new_string are identical; nothing to change.')
    return value
  },

  checkPermission: (input, ctx) => writePermission(input.path, ctx),

  async run(input, ctx) {
    const file = await resolvePath(input.path, ctx, 'write')
    const name = displayPath(file, ctx)

    let buf: Buffer
    let mtimeMs: number
    try {
      const st = await fs.stat(file)
      if (!st.isFile()) throw new ToolError(`${file} is a folder, not a file.`)
      mtimeMs = st.mtimeMs
      buf = await fs.readFile(file)
    } catch (err) {
      if (err instanceof ToolError) throw err
      if (errCode(err) === 'ENOENT') throw new ToolError(`${file} does not exist. Use write_file to create a new file.`)
      throw new ToolError(fsErrorMessage(err, file))
    }

    // Any read counts here, even a partial one: the exact, unique match below
    // already proves the model knows the text it is replacing.
    const state = ctx.readState.get(file)
    if (!state) throw new ToolError(`Read ${file} with read_file before editing it.`)
    const stale = state.mtimeMs !== mtimeMs

    if ((buf[0] === 0xff && buf[1] === 0xfe) || (buf[0] === 0xfe && buf[1] === 0xff)) {
      throw new ToolError(`${file} is UTF-16 encoded. edit_file only edits UTF-8 files; rewrite it with write_file if the user agrees.`)
    }
    if (buf.subarray(0, 8192).includes(0)) throw new ToolError(`${file} is a binary file and cannot be edited as text.`)
    const bom = buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf
    const body = bom ? buf.subarray(3) : buf
    if (!isUtf8(body)) {
      throw new ToolError(`${file} is not valid UTF-8. Saving it as UTF-8 would corrupt it, so edit_file refuses.`)
    }
    const text = body.toString('utf8')

    // Models write \n; match the file's line endings first, then try the text as given.
    const variants: { from: string; to: string }[] = []
    if (usesCrlf(text)) variants.push({ from: toCrlf(input.old_string), to: toCrlf(input.new_string) })
    else if (input.old_string.includes('\r\n')) variants.push({ from: toLf(input.old_string), to: toLf(input.new_string) })
    variants.push({ from: input.old_string, to: input.new_string })

    let chosen = variants[0]
    let hits: number[] = []
    for (const v of variants) {
      hits = occurrences(text, v.from)
      chosen = v
      if (hits.length) break
    }

    if (!hits.length) {
      if (stale) throw new ToolError(`${file} changed on disk since you read it and old_string is not in it. Read it again.`)
      const hints: string[] = []
      if (/^\s*\d+\t/m.test(input.old_string)) {
        hints.push('old_string seems to contain line-number prefixes from read_file; remove them.')
      } else if (squash(text).includes(squash(input.old_string))) {
        hints.push('The text exists with different whitespace or indentation; copy it exactly from read_file output.')
      }
      throw new ToolError(
        `old_string was not found in ${file}. It must match exactly, including whitespace and indentation.` +
          (hints.length ? ` ${hints.join(' ')}` : ' Read the file again if unsure of its current content.')
      )
    }
    if (hits.length > 1 && !input.replace_all) {
      const lines = hits.slice(0, 10).map((i) => lineAt(text, i))
      const more = hits.length > 10 ? ` and ${hits.length - 10} more` : ''
      throw new ToolError(
        `old_string occurs ${hits.length} times in ${file} (lines ${lines.join(', ')}${more}). ` +
          'Add surrounding lines to make it unique, or set replace_all to true to change every occurrence.'
      )
    }

    const next = input.replace_all
      ? text.split(chosen.from).join(chosen.to)
      : text.slice(0, hits[0]) + chosen.to + text.slice(hits[0] + chosen.from.length)

    try {
      await writeFileAtomic(file, Buffer.from(bom ? `\uFEFF${next}` : next, 'utf8'))
    } catch (err) {
      throw new ToolError(fsErrorMessage(err, file))
    }
    const st = await fs.stat(file)
    ctx.readState.set(file, { mtimeMs: st.mtimeMs, full: state.full })

    // A few numbered lines around the first change so the model can check the result.
    const allLines = splitLines(next)
    const startLine = lineAt(next, hits[0])
    const changedLines = Math.max(1, splitLines(chosen.to).length)
    const from = Math.max(1, startLine - SNIPPET_CONTEXT)
    const to = Math.min(allLines.length, startLine + changedLines - 1 + SNIPPET_CONTEXT)
    const snippet = allLines
      .slice(from - 1, to)
      .map((l, i) => numberLine(from + i, l))
      .join('\n')

    const { added, removed } = lineStats(text, next)
    const count = input.replace_all ? ` (${hits.length} replacement${hits.length === 1 ? '' : 's'})` : ''
    const staleNote = stale ? '\n(Note: the file had changed on disk since you read it; the edit was applied to its current content.)' : ''
    return {
      output: `Edited ${file}${count}: +${added} -${removed} lines.${staleNote}\n${snippet}`,
      display: diffDisplay(name, text, next)
    }
  }
}
