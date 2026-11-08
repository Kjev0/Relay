// Tool contract. To add a new tool the AI can call:
//   1. create src/main/tools/<name>.ts exporting a Tool
//   2. add it to the list in src/main/tools/registry.ts
// The agent loop advertises every enabled tool to the model, runs the approval
// flow based on `permission`, and renders the result in a tool card.

import type { Attachment, PermissionMode, SkillInfo, TodoItem, ToolDisplay } from '@shared/types'
import type { ToolSpec } from '../providers/types'

/**
 * How dangerous a tool is:
 *  - 'read'       never asks (reads inside workspace folders / attachments / scratchpad)
 *  - 'scratchpad' never asks (writes only inside the chat's scratchpad)
 *  - 'write'      asks in 'ask' mode, auto in 'auto-edit'/'yolo', denied in 'read-only'
 *  - 'execute'    asks in 'ask'/'auto-edit', auto in 'yolo', denied in 'read-only'
 *  - 'network'    same as 'execute'
 */
export type ToolPermission = 'read' | 'scratchpad' | 'write' | 'execute' | 'network'

export interface ToolContext {
  chatId: string
  /** Absolute, normalized workspace folders. folders[0] is the default cwd. */
  folders: string[]
  /** Absolute path of this chat's scratchpad directory (exists). */
  scratchpadDir: string
  attachments: Attachment[]
  permissionMode: PermissionMode
  signal: AbortSignal
  /** Settings snapshot relevant to tools. */
  shell: string
  commandTimeoutSec: number
  /** Report incremental output (e.g. streaming command stdout) to the UI. */
  progress(partial: string): void
  /** Notify that a file in the scratchpad changed (refreshes the panel). */
  scratchpadChanged(): void
  /** Replace the chat's todo list (todo_write). */
  setTodos(todos: TodoItem[]): void
  /**
   * Files the model has read in this chat: absolute path -> mtime at read time
   * and whether the whole file was read. edit_file/write_file use it to require
   * read-before-edit and to detect files that changed since they were read.
   */
  readState: Map<string, { mtimeMs: number; full: boolean }>
  /** Skills the model may load in this chat (enabled, one per name). Their folders are readable. */
  skills: SkillInfo[]
}

export interface ToolResult {
  /** Text returned to the model. Keep it compact; it is truncated if huge. */
  output: string
  isError?: boolean
  /** Optional rich rendering for the UI. */
  display?: ToolDisplay
}

export interface Tool<I extends Record<string, unknown> = Record<string, unknown>> {
  spec: ToolSpec
  permission: ToolPermission
  /** Optional: one-line human summary shown on the tool card / approval prompt. */
  describe?(input: I): string
  /**
   * Optional: refuse calls unless this returns true (e.g. web_fetch toggled off).
   * The tool stays declared to the model, so the tool list never changes mid-chat.
   */
  enabled?(opts: { enableWebFetch: boolean; hasFolders: boolean }): boolean
  /**
   * Optional: make the approval rule stricter for this particular input, e.g. a
   * write to a protected path (.git, .env, shell rc files) must 'ask' even in
   * auto-edit mode, or a destructive command must 'ask' even in yolo mode.
   * Return 'allow' only for inputs that are provably harmless (a read-only command).
   * null = use the default rule for `permission`.
   */
  checkPermission?(input: I, ctx: ToolContext): Promise<'allow' | 'ask' | 'deny' | null>
  /** Throw ToolError for invalid input; the message is returned to the model. */
  validate?(input: Record<string, unknown>): I
  run(input: I, ctx: ToolContext): Promise<ToolResult>
}

export class ToolError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ToolError'
  }
}
