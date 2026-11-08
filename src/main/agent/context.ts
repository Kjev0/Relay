import { createHash } from 'node:crypto'
import type { AgentSettings, Attachment, Chat, PermissionMode, SkillInfo } from '@shared/types'
import { describeShell } from './prompt'

// Workspace state that can change during a chat (folders, permission mode,
// shell, available skills, custom instructions) is sent inside the next user
// message instead of the system prompt, so the prompt prefix stays
// byte-identical and provider caches keep working. Each section is repeated
// only when it changed since the model last saw it: every user message stores a
// fingerprint per section (UserMessage.contextState), so even custom
// instructions thousands of lines long go out once per chat, and their content
// can never confuse the bookkeeping. Messages from before contextState existed
// are read back from their stored context text.

type SectionKey = 'workspace_folders' | 'permission_mode' | 'shell' | 'skills' | 'custom_instructions'

/** Fingerprint of a section that is absent (nothing to say, or removed). */
const NONE = 'none'

const MODE_TEXT: Record<PermissionMode, string> = {
  ask: 'ask. Reading files and using the scratchpad need no approval. File writes, edits and commands wait for the user to approve them.',
  'auto-edit':
    'auto-edit. File writes and edits inside the workspace folders run without asking (protected paths still ask). Commands and web requests wait for approval.',
  'read-only':
    'read-only (plan mode). Do not modify project files or run commands; those calls will be denied. Investigate with read tools, use the scratchpad freely, then present a concrete plan (files, changes, risks). The user will switch modes to apply it.',
  yolo: 'yolo. Every tool call runs without asking, except calls a tool flags as dangerous. Be careful: nothing stands between your calls and the user\'s files.'
}

const REMOVED_SKILLS = 'None. No skills are available in this chat anymore; do not call use_skill.'
const REMOVED_INSTRUCTIONS = 'None. The user removed their custom instructions.'

export interface InvokedSkill {
  name: string
  /** SKILL.md without its front matter. */
  body: string
}

export interface ContextInput {
  /** Attachments sent with the new message. */
  attachments: Attachment[]
  /** The custom instructions (instructions.md). */
  customInstructions: string
  /** Settings > Agent > shell used by run_command. */
  shell: AgentSettings['shell']
  /** Skills the model may load with use_skill in this chat. */
  skills: SkillInfo[]
  /** Skills the user invoked with /name for this message. */
  invoked?: InvokedSkill[]
}

export interface BuiltContext {
  /** Text for UserMessage.context, undefined when nothing needs to be said. */
  context?: string
  /** Store as UserMessage.contextState. */
  state: Record<SectionKey, string>
}

function fingerprint(body: string): string {
  return createHash('sha256').update(body).digest('hex').slice(0, 16)
}

function section(key: string, body: string): string {
  return `<${key}>\n${body}\n</${key}>`
}

/**
 * Build the context for a new user message from the chat's current state.
 * Call it before appending the message (pass the earlier messages only).
 */
export function buildContext(chat: Chat, input: ContextInput): BuiltContext {
  const previous = previousState(chat)
  const state = {} as Record<SectionKey, string>
  const out: string[] = []

  const track = (key: SectionKey, body: string | null, removedNotice?: string): void => {
    const fp = body === null ? NONE : fingerprint(body)
    state[key] = fp
    const before = previous.get(key)
    if (before === fp) return
    if (body !== null) out.push(section(key, body))
    else if (before !== undefined && before !== NONE && removedNotice) out.push(section(key, removedNotice))
  }

  track('workspace_folders', foldersBody(chat.folders))
  track('permission_mode', `Permission mode: ${MODE_TEXT[chat.permissionMode] ?? chat.permissionMode}`)
  const shell = describeShell(input.shell)
  track('shell', `run_command uses ${shell.name}. ${shell.syntax}`)
  track('skills', input.skills.length ? skillsBody(input.skills) : null, REMOVED_SKILLS)

  // Attachments and invoked skills belong to this message only, so they are listed every time.
  if (input.attachments.length) out.push(section('attachments', attachmentsBody(input.attachments)))
  for (const skill of input.invoked ?? []) {
    out.push(
      `<skill name="${skill.name}">\n` +
        `The user invoked the skill "${skill.name}" with /${skill.name} for this message. Follow its instructions.\n\n` +
        `${skill.body.trim()}\n</skill>`
    )
  }

  // last on purpose: older chats stored it last too, and the fallback parser relies on that
  const custom = input.customInstructions.trim()
  track('custom_instructions', custom || null, REMOVED_INSTRUCTIONS)

  return { context: out.length ? out.join('\n') : undefined, state }
}

/** What the model last saw for each section, newest user message first. */
function previousState(chat: Chat): Map<SectionKey, string> {
  const found = new Map<SectionKey, string>()
  for (let i = chat.messages.length - 1; i >= 0; i--) {
    const m = chat.messages[i]
    if (m.role !== 'user') continue
    if (m.contextState) {
      // a full snapshot: anything older is already folded into it
      for (const [key, fp] of Object.entries(m.contextState)) {
        if (!found.has(key as SectionKey)) found.set(key as SectionKey, fp)
      }
      return found
    }
    if (m.context) for (const [key, body] of legacySections(m.context)) if (!found.has(key)) found.set(key, body)
  }
  return found
}

const LEGACY_RE = /<(workspace_folders|permission_mode|shell)>\n([\s\S]*?)\n<\/\1>/g
const CUSTOM_OPEN = '<custom_instructions>\n'
const CUSTOM_CLOSE = '\n</custom_instructions>'

/** Sections of a context string written before contextState existed, as fingerprints. */
function legacySections(context: string): [SectionKey, string][] {
  const out: [SectionKey, string][] = []
  // custom instructions were always the last section; take everything up to the
  // final closing tag so instructions that mention the tag cannot cut it short
  const start = context.startsWith(CUSTOM_OPEN) ? 0 : context.indexOf(`\n${CUSTOM_OPEN}`)
  const head = start === -1 ? context : context.slice(0, start)
  for (const match of head.matchAll(LEGACY_RE)) out.push([match[1] as SectionKey, fingerprint(match[2])])
  if (start !== -1) {
    const from = start + (start === 0 ? 0 : 1) + CUSTOM_OPEN.length
    const end = context.lastIndexOf(CUSTOM_CLOSE)
    if (end >= from) {
      const body = context.slice(from, end)
      out.push(['custom_instructions', body === REMOVED_INSTRUCTIONS ? NONE : fingerprint(body)])
    }
  }
  return out
}

function foldersBody(folders: string[]): string {
  if (!folders.length) {
    return (
      'No workspace folders are open. You can talk, use the scratchpad and read attached files, ' +
      'but project file tools and commands have nowhere to work. If the task needs a project, ' +
      'ask the user to add its folder with the folder button next to the message box.'
    )
  }
  const lines = folders.map((f, i) => `- ${f}${i === 0 ? ' (primary: relative paths and commands start here)' : ''}`)
  return `Workspace folders you can work in:\n${lines.join('\n')}`
}

function skillsBody(skills: SkillInfo[]): string {
  const lines = skills.map((s) => `- ${s.name}: ${s.description.replace(/\s+/g, ' ').trim()}`)
  return (
    'Skills are folders of instructions for particular kinds of tasks. When a request matches a skill\'s ' +
    'description, call use_skill with its name before you start and follow what it says. Load a skill only ' +
    'when it applies. Available skills:\n' +
    lines.join('\n')
  )
}

function attachmentsBody(attachments: Attachment[]): string {
  const lines = attachments.map((a) => `- ${a.name} (${kindLabel(a)}, ${formatSize(a.size)}), stored at ${a.path}`)
  return (
    'The user attached these files to this message. Their contents follow the message when they could be included. ' +
    'The stored copies stay readable with the file tools for the rest of the chat.\n' +
    lines.join('\n')
  )
}

function kindLabel(a: Attachment): string {
  if (a.kind === 'binary') return `binary, ${a.mediaType || 'unknown type'}`
  return a.mediaType ? `${a.kind}, ${a.mediaType}` : a.kind
}

export function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`
}
