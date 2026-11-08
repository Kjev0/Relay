// Per-tool presentation: icon, a human label built from the input ("Read src/app.ts", "Run npm test")
// and the wording of approval prompts. Unknown tools (new ones added in src/main/tools) fall back to
// a generic label, so adding a tool never needs a change here.

import type { LucideIcon } from 'lucide-react'
import { FilePen, FilePlus, FileText, Folder, Globe, ListTodo, NotebookPen, Search, SquareTerminal, Wrench } from 'lucide-react'
import type { Block } from '@shared/types'
import { basename, shortenPath } from '../../lib/format'

export type ToolBlock = Extract<Block, { type: 'tool' }>

const ICONS: Record<string, LucideIcon> = {
  list_dir: Folder,
  read_file: FileText,
  write_file: FilePlus,
  edit_file: FilePen,
  glob: Search,
  grep: Search,
  run_command: SquareTerminal,
  todo_write: ListTodo,
  web_fetch: Globe
}

export function toolIcon(name: string): LucideIcon {
  if (name.startsWith('scratchpad_')) return NotebookPen
  return ICONS[name] ?? Wrench
}

export interface ToolLabel {
  verb: string
  /** Path, pattern, command or URL; rendered in the mono face. */
  target?: string
  /** Quiet suffix such as "in scratchpad". */
  note?: string
}

const str = (v: unknown): string => (typeof v === 'string' ? v : '')
const oneLine = (s: string): string => s.replace(/\s+/g, ' ').trim()
const norm = (p: string): string => p.replace(/\\/g, '/').replace(/(.)\/+$/, '$1')

/** Path relative to the workspace folder that contains it; other paths are shortened in place. */
export function relativePath(path: string, folders: string[]): string {
  const p = norm(path)
  const lower = p.toLowerCase()
  for (const folder of folders) {
    const root = norm(folder)
    const rootLower = root.toLowerCase()
    if (lower === rootLower) return basename(root)
    if (lower.startsWith(rootLower + '/')) return p.slice(root.length + 1)
  }
  return shortenPath(path, 60)
}

function urlLabel(raw: string): string {
  try {
    const u = new URL(raw)
    return u.host + (u.pathname === '/' ? '' : u.pathname)
  } catch {
    return raw
  }
}

function humanize(name: string): string {
  const words = name.replace(/[_-]+/g, ' ').trim()
  return words ? words[0]!.toUpperCase() + words.slice(1) : 'Tool call'
}

export function toolLabel(block: ToolBlock, folders: string[]): ToolLabel {
  const input = block.input
  const path = str(input.path)
  const rel = path ? relativePath(path, folders) : ''
  switch (block.name) {
    case 'list_dir':
      return rel ? { verb: 'List', target: rel } : { verb: 'List the workspace folder' }
    case 'read_file':
      return { verb: 'Read', target: rel }
    case 'write_file': {
      const created = block.status === 'done' && block.display?.kind === 'diff' && block.display.before === ''
      return { verb: created ? 'Create' : 'Write', target: rel }
    }
    case 'edit_file':
      return { verb: 'Edit', target: rel }
    case 'glob':
      return { verb: 'Find', target: str(input.pattern), note: rel ? `in ${rel}` : undefined }
    case 'grep': {
      const where = rel || str(input.glob)
      return { verb: 'Search for', target: str(input.pattern), note: where ? `in ${where}` : undefined }
    }
    case 'run_command':
      return { verb: 'Run', target: oneLine(str(input.command)) }
    case 'scratchpad_write':
      return { verb: input.append === true || input.mode === 'append' ? 'Append to' : 'Write', target: path, note: 'in scratchpad' }
    case 'scratchpad_read':
      return { verb: 'Read', target: path, note: 'in scratchpad' }
    case 'scratchpad_list':
      return { verb: 'List scratchpad files' }
    case 'scratchpad_delete':
      return { verb: 'Delete', target: path, note: 'from scratchpad' }
    case 'todo_write': {
      const todos = Array.isArray(input.todos) ? (input.todos as { status?: unknown }[]) : []
      const done = todos.filter((t) => t?.status === 'completed').length
      return { verb: 'Update todos', note: todos.length ? `${done} of ${todos.length} done` : undefined }
    }
    case 'web_fetch':
      return { verb: 'Fetch', target: urlLabel(str(input.url)) }
    default: {
      const first = Object.values(input).find((v): v is string => typeof v === 'string' && v.trim() !== '')
      return { verb: humanize(block.name), target: first ? oneLine(first).slice(0, 120) : undefined }
    }
  }
}

/** Plain-text label for tooltips and accessible names. */
export function labelText(label: ToolLabel): string {
  return [label.verb, label.target, label.note].filter(Boolean).join(' ')
}

/** The question on an approval card. */
export function approvalQuestion(block: ToolBlock): string {
  switch (block.name) {
    case 'write_file':
      return 'Allow the AI to write this file?'
    case 'edit_file':
      return 'Allow this edit?'
    case 'run_command':
      return 'Allow the AI to run this command?'
    case 'web_fetch':
      return 'Allow the AI to fetch this page?'
    default:
      return `Allow ${humanize(block.name).toLowerCase()}?`
  }
}

/** What "Always allow in this chat" stops asking about (approvals are remembered per tool). */
export function alwaysAllowScope(name: string): string {
  switch (name) {
    case 'write_file':
      return 'Write any file in this chat without asking again'
    case 'edit_file':
      return 'Edit any file in this chat without asking again'
    case 'run_command':
      return 'Run any command in this chat without asking again'
    case 'web_fetch':
      return 'Fetch any page in this chat without asking again'
    default:
      return `Allow ${name} in this chat without asking again`
  }
}

/** Language hint for highlight.js from a file name (highlight.js resolves most extensions as aliases). */
export function languageFromPath(path: string): string {
  const base = basename(path).toLowerCase()
  if (base === 'dockerfile') return 'dockerfile'
  if (base === 'makefile') return 'makefile'
  const dot = base.lastIndexOf('.')
  return dot > 0 ? base.slice(dot + 1) : ''
}
