import { promises as fs } from 'node:fs'
import { resolvePath, writePermission } from './sandbox'
import { ToolError, type Tool, type ToolContext } from './types'
import {
  decodeText,
  diffDisplay,
  displayPath,
  errCode,
  fsErrorMessage,
  lineStats,
  requireString,
  shortPath,
  splitLines,
  toCrlf,
  usesCrlf,
  writeFileAtomic
} from './util'

type WriteInput = { path: string; content: string }

export const writeFileTool: Tool<WriteInput> = {
  spec: {
    name: 'write_file',
    description:
      'Create a new file or replace the whole content of an existing one. Missing parent folders are created. ' +
      'An existing file must have been read completely with read_file in this chat and not changed since. ' +
      'Prefer edit_file for changes to part of a file.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        path: { type: 'string', description: 'Absolute path, or relative to the primary workspace folder.' },
        content: { type: 'string', description: 'The complete file content.' }
      },
      required: ['path', 'content']
    }
  },
  permission: 'write',

  describe: (input) => `Write ${shortPath(input.path)}`,

  validate(input) {
    return { path: requireString(input, 'path'), content: requireString(input, 'content', { allowEmpty: true }) }
  },

  async checkPermission(input, ctx) {
    const verdict = await writePermission(input.path, ctx)
    // Refuse before the approval card: asking the user to approve an overwrite run() will reject wastes their click.
    const file = await resolvePath(input.path, ctx, 'write')
    try {
      const st = await fs.stat(file)
      if (st.isFile()) {
        const problem = overwriteProblem(file, st.mtimeMs, ctx)
        if (problem) throw new ToolError(problem)
      }
    } catch (err) {
      if (err instanceof ToolError) throw err
      // missing file: a plain create
    }
    return verdict
  },

  async run(input, ctx) {
    const file = await resolvePath(input.path, ctx, 'write')
    const name = displayPath(file, ctx)

    let existing: { mtimeMs: number; isFile: boolean } | null = null
    try {
      const st = await fs.stat(file)
      existing = { mtimeMs: st.mtimeMs, isFile: st.isFile() }
    } catch (err) {
      if (errCode(err) !== 'ENOENT') throw new ToolError(fsErrorMessage(err, file))
    }

    let before = ''
    let content = input.content
    let note = ''
    if (existing) {
      if (!existing.isFile) throw new ToolError(`${file} is a folder, not a file.`)
      const problem = overwriteProblem(file, existing.mtimeMs, ctx)
      if (problem) throw new ToolError(problem)

      const decoded = decodeText(await fs.readFile(file))
      if (!decoded) note = ' It was a binary file before.'
      else if (decoded.encoding !== 'utf8') note = ' It was UTF-16 before and is UTF-8 now.'
      if (decoded) {
        before = decoded.text
        // keep the file's conventions so a rewrite does not show up as every line changed
        if (decoded.encoding === 'utf8' && usesCrlf(before) && !content.includes('\r\n')) content = toCrlf(content)
        if (decoded.bom && decoded.encoding === 'utf8' && !content.startsWith('\uFEFF')) content = `\uFEFF${content}`
      }
      if (decoded && decoded.encoding === 'utf8' && (decoded.bom ? `\uFEFF${before}` : before) === content) {
        return { output: `No changes: ${file} already has exactly this content.` }
      }
    }

    try {
      await writeFileAtomic(file, content)
    } catch (err) {
      throw new ToolError(fsErrorMessage(err, file))
    }
    const st = await fs.stat(file)
    ctx.readState.set(file, { mtimeMs: st.mtimeMs, full: true })

    const after = content.replace(/^\uFEFF/, '')
    const display = diffDisplay(name, before, after)
    if (!existing) {
      return { output: `Created ${file} (${splitLines(after).length} lines).`, display }
    }
    const { added, removed } = lineStats(before, after)
    return { output: `Wrote ${file} (+${added} -${removed} lines).${note}`, display }
  }
}

/** Why an existing file may not be replaced yet, or null when the model has read all of its current version. */
function overwriteProblem(file: string, mtimeMs: number, ctx: ToolContext): string | null {
  const state = ctx.readState.get(file)
  if (!state) {
    return `${file} already exists. Read it with read_file before overwriting it, or use edit_file to change part of it.`
  }
  if (state.mtimeMs !== mtimeMs) return `${file} changed on disk since you read it. Read it again before overwriting it.`
  if (!state.full) {
    return (
      `You have only read part of ${file}. Read the rest (read_file with offset) before replacing the whole file, ` +
      'or use edit_file for a targeted change.'
    )
  }
  return null
}
