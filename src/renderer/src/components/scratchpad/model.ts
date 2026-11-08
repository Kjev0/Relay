// Pure helpers for the scratchpad panel: file grouping, icons, unsaved drafts and the live task list.

import { File, FileBraces, FileCode, FileTerminal, FileText, type LucideIcon } from 'lucide-react'
import type { Chat, ID, ScratchFile, TodoItem } from '@shared/types'
import { basename, dirname, extname } from '../../lib/format'

/** Folder where run_command spills long output. Listed under "Command logs", collapsed. */
export const LOG_DIR = '.tool-output'

export interface FileGroup {
  /** '' for top-level files, the folder path, or LOG_DIR. */
  key: string
  kind: 'root' | 'folder' | 'logs'
  files: ScratchFile[]
}

/** Top-level files first, then folders by name, then command logs. Newest first inside each group. */
export function groupFiles(files: ScratchFile[]): FileGroup[] {
  const root: ScratchFile[] = []
  const logs: ScratchFile[] = []
  const folders = new Map<string, ScratchFile[]>()
  for (const f of files) {
    if (f.name === LOG_DIR || f.name.startsWith(`${LOG_DIR}/`)) {
      logs.push(f)
      continue
    }
    const dir = dirname(f.name)
    if (!dir) root.push(f)
    else {
      const list = folders.get(dir)
      if (list) list.push(f)
      else folders.set(dir, [f])
    }
  }
  const newest = (a: ScratchFile, b: ScratchFile) => b.updatedAt - a.updatedAt || a.name.localeCompare(b.name)
  const groups: FileGroup[] = []
  if (root.length) groups.push({ key: '', kind: 'root', files: root.sort(newest) })
  for (const dir of [...folders.keys()].sort((a, b) => a.localeCompare(b))) {
    groups.push({ key: dir, kind: 'folder', files: folders.get(dir)!.sort(newest) })
  }
  if (logs.length) groups.push({ key: LOG_DIR, kind: 'logs', files: logs.sort(newest) })
  return groups
}

const CODE_EXT = new Set([
  'ts', 'tsx', 'js', 'jsx', 'mjs', 'cjs', 'py', 'rb', 'go', 'rs', 'java', 'kt', 'c', 'h', 'cpp', 'hpp', 'cs',
  'swift', 'php', 'sql', 'css', 'scss', 'html', 'xml', 'vue', 'svelte', 'lua'
])
const SHELL_EXT = new Set(['sh', 'bash', 'zsh', 'ps1', 'psm1', 'bat', 'cmd', 'log'])
const DATA_EXT = new Set(['json', 'jsonc', 'json5', 'yaml', 'yml', 'toml', 'ini', 'csv', 'tsv'])

export function fileIcon(name: string): LucideIcon {
  const ext = extname(name)
  if (ext === 'md' || ext === 'markdown' || ext === 'txt' || ext === '') return FileText
  if (CODE_EXT.has(ext)) return FileCode
  if (SHELL_EXT.has(ext)) return FileTerminal
  if (DATA_EXT.has(ext)) return FileBraces
  return File
}

export const isMarkdown = (name: string): boolean => ['md', 'markdown'].includes(extname(name))
export const isLog = (name: string): boolean => name.startsWith(`${LOG_DIR}/`) || extname(name) === 'log'
export const displayName = (name: string): string => basename(name)

/**
 * Unsaved editor text, kept per chat and file while the viewer is closed, so switching chats or going
 * back to the list never throws edits away. `seenAt` is the file version the edit started from.
 */
export interface Draft {
  text: string
  seenAt: number
}
const drafts = new Map<string, Draft>()
const draftKey = (chatId: ID, name: string) => `${chatId}\n${name}`

export const getDraft = (chatId: ID, name: string): Draft | undefined => drafts.get(draftKey(chatId, name))
export const hasDraft = (chatId: ID, name: string): boolean => drafts.has(draftKey(chatId, name))
export function setDraft(chatId: ID, name: string, draft: Draft | null): void {
  if (draft) drafts.set(draftKey(chatId, name), draft)
  else drafts.delete(draftKey(chatId, name))
}
export function clearDrafts(chatId: ID): void {
  for (const k of [...drafts.keys()]) if (k.startsWith(`${chatId}\n`)) drafts.delete(k)
}

/** Absolute path of a scratchpad file, using the separator of the scratchpad folder. */
export function absolutePath(dir: string, name: string): string {
  const sep = dir.includes('\\') && !dir.includes('/') ? '\\' : '/'
  return `${dir.replace(/[\\/]+$/, '')}${sep}${name.split('/').join(sep)}`
}

/** First free name like note.md, note-2.md, note-3.md. */
export function uniqueName(existing: Set<string>, base = 'note', ext = 'md'): string {
  const lower = new Set([...existing].map((n) => n.toLowerCase()))
  if (!lower.has(`${base}.${ext}`)) return `${base}.${ext}`
  for (let i = 2; ; i++) {
    const name = `${base}-${i}.${ext}`
    if (!lower.has(name)) return name
  }
}

const STATUSES = new Set<TodoItem['status']>(['pending', 'in_progress', 'completed'])

function parseTodos(raw: unknown): TodoItem[] | null {
  if (!Array.isArray(raw)) return null
  const out: TodoItem[] = []
  for (const item of raw) {
    if (!item || typeof item !== 'object') return null
    const t = item as Record<string, unknown>
    if (typeof t.content !== 'string' || !STATUSES.has(t.status as TodoItem['status'])) return null
    const active = t.activeForm ?? t.active_form
    out.push({
      content: t.content,
      status: t.status as TodoItem['status'],
      ...(typeof active === 'string' && active.trim() ? { activeForm: active.trim() } : {})
    })
  }
  return out
}

/**
 * The task list to show. chat.todos is only refreshed when a run ends, so while the chat is busy the
 * newest finished todo_write call in the streamed messages is used instead.
 */
export function currentTodos(chat: Chat | null, busy: boolean): TodoItem[] {
  if (!chat) return []
  if (busy) {
    for (let i = chat.messages.length - 1; i >= 0; i--) {
      const m = chat.messages[i]
      if (!m || m.role !== 'assistant') continue
      for (let j = m.blocks.length - 1; j >= 0; j--) {
        const b = m.blocks[j]
        if (!b || b.type !== 'tool' || b.name !== 'todo_write' || b.status !== 'done') continue
        const parsed = parseTodos(b.input.todos)
        if (parsed) return parsed
      }
    }
  }
  return chat.todos ?? []
}

/** Error text without Electron's "Error invoking remote method 'x': Error:" prefix. */
export function errorText(err: unknown): string {
  const msg = err instanceof Error ? err.message : String(err)
  return msg.replace(/^Error invoking remote method '[^']*': (?:\w*Error: )?/, '')
}

/** Scratchpad-relative name as main stores it: forward slashes, no empty or "." segments. */
export function normalizeName(name: string): string {
  return name
    .trim()
    .replace(/\\/g, '/')
    .split('/')
    .filter((s) => s !== '' && s !== '.')
    .join('/')
}
