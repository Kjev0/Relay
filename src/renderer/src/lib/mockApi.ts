// In-memory stand-in for the preload bridge, used when the renderer runs in a
// plain browser (`npm run web`). It follows main's behaviour closely enough to
// click through every screen: chats, providers, settings, the scratchpad and a
// simulated agent run that pauses on a tool approval.
//
// URL overrides for screenshots: ?glow=1 ?mode=glass ?palette=lagoon|orchid
// ?theme=light ?empty=1 (start with no chats).

import type { RelayAPI, Unsubscribe } from '@shared/api'
import type {
  AgentEvent,
  ApprovalDecision,
  AppSettings,
  AssistantMessage,
  Attachment,
  Block,
  Chat,
  ChatSummary,
  ID,
  InstructionsInfo,
  ProviderConfig,
  ScratchFile,
  SkillInfo,
  TodoItem,
  ToolDisplay,
  ToolStatus,
  UserMessage,
  WindowState
} from '@shared/types'
import { MAX_INSTRUCTIONS_CHARS } from '@shared/types'
import {
  ATTACHMENT_TEXT,
  LIVE_TODOS,
  OLLAMA_MORE,
  PICK_FILES,
  PICK_FOLDERS,
  PROJECT,
  RSS_DONE_TEXT,
  RSS_PATH,
  RSS_SCRIPT,
  RSS_TODOS_DONE,
  SEED_APPROVAL,
  USER_DATA,
  defaultSettings,
  kindOf,
  lineCount,
  mediaTypeOf,
  numbered,
  planDoc,
  projectListing,
  providerDefinitions,
  providerPresets,
  rssDeniedText,
  screenshotSvg,
  seedChats,
  seedInstructions,
  seedProviders,
  seedScratchpads,
  seedSkills,
  toWire,
  type SeedScratchFile,
  type SeedSkill,
  type ToolBlock
} from './mockData'

type TextBlock = Extract<Block, { type: 'text' | 'reasoning' }>

interface RunCtx {
  chat: Chat
  msg: AssistantMessage
  signal: AbortSignal
  emit(): void
}

interface ToolSim {
  name: string
  input: Record<string, unknown>
  output: string
  /** Rich result shown once the call is done. */
  display?: ToolDisplay
  /** Shown on the approval card while the call waits. */
  preview?: ToolDisplay
  ms?: number
  onDone?(): void
}

type ToolOutcome = { ok: true } | { ok: false; planMode?: boolean; feedback?: string }

interface Approval {
  chatId: ID
  resolve(answer: { decision: ApprovalDecision; feedback?: string }): void
}

/** A bare deny ends the run quietly (Claude Code semantics), unlike an error. */
class RunStopped extends Error {}

const OPEN_STATUSES = new Set<ToolStatus>(['pending', 'awaiting_approval', 'running'])
const WRITE_TOOLS = new Set(['write_file', 'edit_file'])
const EXEC_TOOLS = new Set(['run_command', 'web_fetch'])
const PLAN_MODE_OUTPUT = 'Read only mode is on. Describe the change instead; the user will switch modes to apply it.'
const MAX_RECENT_FOLDERS = 8

function channel<T>() {
  const subs = new Set<(value: T) => void>()
  return {
    on(cb: (value: T) => void): Unsubscribe {
      subs.add(cb)
      return () => {
        subs.delete(cb)
      }
    },
    // every listener gets its own copy, as it would over IPC
    emit(value: T): void {
      for (const cb of [...subs]) {
        try {
          cb(structuredClone(value))
        } catch (err) {
          console.error('[mock] listener failed', err)
        }
      }
    }
  }
}

const clone = <T>(value: T): T => structuredClone(value)
const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))
const abortError = () => new DOMException('The run was stopped.', 'AbortError')

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(abortError())
      return
    }
    const onAbort = () => {
      clearTimeout(timer)
      reject(abortError())
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

let seq = 0
const newId = (prefix: string) =>
  `${prefix}-${Date.now().toString(36)}${(seq++).toString(36)}${Math.random().toString(36).slice(2, 6)}`

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v)

function deepMerge(target: Record<string, unknown>, patch: Record<string, unknown>): void {
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) continue
    const current = target[key]
    if (isPlainObject(value) && isPlainObject(current)) deepMerge(current, value)
    else target[key] = Array.isArray(value) ? [...value] : value
  }
}

function applyQuery(s: AppSettings, q: URLSearchParams): AppSettings {
  if (q.get('glow') === '1') s.appearance.glowBorder.enabled = true
  const mode = q.get('mode')
  if (mode === 'glass' || mode === 'colorful') s.appearance.mode = mode
  const palette = q.get('palette')
  if (palette === 'nebula' || palette === 'lagoon' || palette === 'orchid') s.appearance.palette = palette
  const theme = q.get('theme')
  if (theme === 'light' || theme === 'dark' || theme === 'system') s.appearance.theme = theme
  return s
}

const normalizePath = (p: string) => p.replace(/\\/g, '/').replace(/(.)\/+$/, '$1')
const baseName = (p: string) => normalizePath(p).split('/').pop() || p

function cutWords(s: string, max: number): string {
  if (s.length <= max) return s
  const cut = s.slice(0, max)
  const space = cut.lastIndexOf(' ')
  return (space > max / 2 ? cut.slice(0, space) : cut).replace(/[\s,.;:]+$/, '') + '...'
}

const firstLine = (text: string) => text.trim().split('\n')[0].trim()

const CHARS_PER_TOKEN = 4
const tokens = (s: string | undefined | null) => (s ? Math.ceil(s.length / CHARS_PER_TOKEN) : 0)

function mockContextUsage(chat: Chat): import('@shared/types').ContextBreakdown {
  const totals = {
    system: 1200,
    tools: 2400,
    messages: 0,
    context_reminders: 0,
    assistant: 0,
    tool_results: 0,
    attachments: 0,
    reasoning: 0,
    skills: 0
  }
  const items: import('@shared/types').ContextBreakdown['items'] = []
  items.push({ category: 'system', label: 'Built-in system prompt', tokens: totals.system })
  items.push({ category: 'tools', label: '14 tool definitions', tokens: totals.tools })
  for (const m of chat.messages) {
    if (m.role === 'user') {
      if (m.context) {
        const t = tokens(m.context)
        totals.context_reminders += t
        items.push({ category: 'context_reminders', label: 'Workspace reminder', tokens: t })
      }
      if (m.text) {
        const t = tokens(m.text)
        totals.messages += t
        items.push({ category: 'messages', label: 'User message', tokens: t, detail: m.text.slice(0, 60) })
      }
      for (const id of m.attachmentIds ?? []) {
        const a = chat.attachments.find((x) => x.id === id)
        if (!a) continue
        const t = a.kind === 'text' ? Math.ceil(a.size / CHARS_PER_TOKEN) : 300 + Math.ceil(a.size / CHARS_PER_TOKEN)
        totals.attachments += t
        items.push({ category: 'attachments', label: a.name, tokens: t, detail: `${a.kind}` })
      }
    } else {
      for (const b of m.blocks) {
        if (b.type === 'text') {
          const t = tokens(b.text)
          totals.assistant += t
          items.push({ category: 'assistant', label: 'Assistant reply', tokens: t })
        } else if (b.type === 'reasoning') {
          const t = tokens(b.text)
          totals.reasoning += t
          items.push({ category: 'reasoning', label: 'Reasoning', tokens: t })
        } else if (b.type === 'tool') {
          const inT = tokens(`${b.name} ${JSON.stringify(b.input ?? {})}`)
          totals.assistant += inT
          items.push({ category: 'assistant', label: `${b.name} call`, tokens: inT })
          const outT = tokens(b.output ?? '')
          if (outT) {
            totals.tool_results += outT
            items.push({ category: 'tool_results', label: `${b.name} result`, tokens: outT })
          }
        }
      }
    }
  }
  const estimated = Object.values(totals).reduce((n, v) => n + v, 0)
  return {
    chatId: chat.id,
    providerId: chat.providerId,
    modelId: chat.modelId,
    model: { id: chat.modelId, contextWindow: 200_000, maxOutput: 32_000 },
    updatedAt: Date.now(),
    estimated,
    contextWindow: 200_000,
    totals,
    items: items.sort((a, b) => b.tokens - a.tokens).slice(0, 10)
  }
}

function hash(s: string): number {
  let h = 0
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) | 0
  return Math.abs(h)
}

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`
}

function previewOf(chat: Chat): string {
  const last = chat.messages.at(-1)
  if (!last) return ''
  const raw =
    last.role === 'user'
      ? last.text
      : ([...last.blocks].reverse().find((b): b is TextBlock => b.type === 'text')?.text ?? '')
  return raw.replace(/[`*#>]/g, '').replace(/\s+/g, ' ').trim().slice(0, 140)
}

export function createMockApi(): RelayAPI {
  const query = new URLSearchParams(typeof location === 'undefined' ? '' : location.search)
  const empty = query.get('empty') === '1'
  const startedAt = Date.now()

  const definitions = providerDefinitions()
  const presets = providerPresets()
  const settings = applyQuery(defaultSettings(), query)
  let providers = seedProviders(startedAt)
  const chats = new Map<ID, Chat>((empty ? [] : seedChats(startedAt)).map((c) => [c.id, c]))
  const scratch = new Map<ID, Map<string, SeedScratchFile>>(
    Object.entries(empty ? {} : seedScratchpads(startedAt)).map(([id, files]) => [id, new Map(files.map((f) => [f.name, f]))])
  )
  /** data: URLs of images pasted or dropped into the composer. */
  const imageData = new Map<ID, string>()
  const pickedSizes = new Map<string, number>()
  const runs = new Map<ID, AbortController>()
  const approvals = new Map<string, Approval>()
  let folderPick = 0
  let filePick = 0
  let previewNoticeShown = false

  const windowState: WindowState = {
    maximized: false,
    focused: true,
    fullscreen: false,
    material: 'none',
    glassSupported: false,
    cornerRadius: 10,
    reducedTransparency: false,
    onBattery: false,
    platform: 'web'
  }

  const ev = {
    window: channel<WindowState>(),
    settings: channel<AppSettings>(),
    providers: channel<ProviderConfig[]>(),
    chats: channel<ChatSummary[]>(),
    agent: channel<AgentEvent>(),
    scratch: channel<{ chatId: ID; files: ScratchFile[] }>(),
    instructions: channel<InstructionsInfo>(),
    modelPrompts: channel<import('@shared/types').ModelPromptsMap>(),
    mcp: channel<import('@shared/types').McpInfo>(),
    workflows: channel<import('@shared/types').Workflow[]>(),
    skills: channel<null>()
  }

  const modelPromptsMap: import('@shared/types').ModelPromptsMap = {}
  const workflowsMap: Record<string, import('@shared/types').Workflow> = {}

  // Custom instructions and skills

  const INSTRUCTIONS_PATH = `${USER_DATA}/instructions.md`
  let instructions = empty ? '' : seedInstructions()
  let instructionsAt = startedAt
  const instructionsInfo = (): InstructionsInfo => ({ text: instructions, path: INSTRUCTIONS_PATH, updatedAt: instructionsAt })

  const skillFiles = new Map<string, SeedSkill>(seedSkills().map((s) => [`${s.source}:${s.name}`, s]))
  const SKILL_NAME_RE = /^[a-z0-9][a-z0-9-]{0,63}$/
  const frontMatter = (text: string, key: string) =>
    new RegExp(`^${key}:[ \\t]*(.+)$`, 'm').exec(text.split(/^---$/m)[1] ?? '')?.[1]?.trim() ?? ''

  const skillList = (): SkillInfo[] =>
    [...skillFiles.entries()]
      .filter(([, s]) => s.source !== 'claude' || settings.skills.includeClaudeCode)
      .map(([id, s]) => ({
        id,
        name: s.name,
        description: frontMatter(s.text, 'description'),
        source: s.source,
        dir: s.dir,
        enabled: !settings.skills.disabled.includes(id),
        editable: s.source === 'personal'
      }))

  const ownSkill = (id: string): SeedSkill => {
    const s = skillFiles.get(id)
    if (!s) throw new Error('That skill no longer exists.')
    if (s.source !== 'personal') throw new Error('Only your own skills can be changed in Relay. Edit this one in its folder.')
    return s
  }
  let importedOnce = false

  // Chats

  function getChat(id: ID): Chat {
    const chat = chats.get(id)
    if (!chat) throw new Error('This chat no longer exists.')
    return chat
  }

  const summaries = (): ChatSummary[] =>
    [...chats.values()]
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .map((c) => ({
        id: c.id,
        title: c.title,
        createdAt: c.createdAt,
        updatedAt: c.updatedAt,
        pinned: c.pinned,
        preview: previewOf(c),
        messageCount: c.messages.length,
        busy: runs.has(c.id),
        awaitingApproval: [...approvals.values()].some((a) => a.chatId === c.id)
      }))

  const emitList = () => ev.chats.emit(summaries())

  function titleFrom(text: string, attachments: Attachment[]): string {
    const line = firstLine(text)
    if (line) return cutWords(line, 48)
    return attachments[0] ? `About ${attachments[0].name}` : 'New chat'
  }

  // Scratchpad

  function scratchList(chatId: ID): ScratchFile[] {
    const files = scratch.get(chatId)
    if (!files) return []
    return [...files.values()]
      .map(({ name, size, updatedAt, by }) => ({ name, size, updatedAt, by }))
      .sort((a, b) => b.updatedAt - a.updatedAt)
  }

  const emitScratch = (chatId: ID) => ev.scratch.emit({ chatId, files: scratchList(chatId) })

  function cleanName(name: string): string {
    const clean = normalizePath(name.trim()).replace(/^\/+/, '')
    if (!clean || clean.split('/').some((part) => part === '..' || part === '')) {
      throw new Error(`"${name}" is not a valid scratchpad path.`)
    }
    return clean
  }

  function writeScratch(chatId: ID, name: string, content: string, by: 'ai' | 'user'): void {
    const clean = cleanName(name)
    let files = scratch.get(chatId)
    if (!files) {
      files = new Map()
      scratch.set(chatId, files)
    }
    files.set(clean, { name: clean, content, size: new TextEncoder().encode(content).length, updatedAt: Date.now(), by })
    emitScratch(chatId)
  }

  // Simulated agent runs

  function gateFor(chat: Chat, tool: string): 'allow' | 'ask' | 'deny' {
    const write = WRITE_TOOLS.has(tool)
    if (!write && !EXEC_TOOLS.has(tool)) return 'allow'
    if (chat.permissionMode === 'read-only') return 'deny'
    if (chat.permissionMode === 'yolo' || chat.alwaysAllow.includes(tool)) return 'allow'
    if (chat.permissionMode === 'auto-edit' && write) return 'allow'
    return 'ask'
  }

  function waitForApproval(r: RunCtx, toolCallId: string): Promise<{ decision: ApprovalDecision; feedback?: string }> {
    return new Promise((resolve, reject) => {
      const onAbort = () => {
        approvals.delete(toolCallId)
        reject(abortError())
      }
      if (r.signal.aborted) {
        onAbort()
        return
      }
      r.signal.addEventListener('abort', onAbort, { once: true })
      approvals.set(toolCallId, {
        chatId: r.chat.id,
        resolve(answer) {
          r.signal.removeEventListener('abort', onAbort)
          approvals.delete(toolCallId)
          emitList()
          resolve(answer)
        }
      })
      // like main, the sidebar list says which chats wait for approval
      emitList()
    })
  }

  async function stream(r: RunCtx, step: number, text: string, type: TextBlock['type'] = 'text'): Promise<void> {
    const block: TextBlock = { type, step, text: '' }
    r.msg.blocks.push(block)
    const words = text.match(/\s*\S+\s*/g) ?? [text]
    for (let i = 0; i < words.length; i += 3) {
      await sleep(type === 'reasoning' ? 18 : 28, r.signal)
      block.text += words.slice(i, i + 3).join('')
      r.emit()
    }
  }

  async function settleTool(r: RunCtx, block: ToolBlock, sim: ToolSim): Promise<ToolOutcome> {
    if (block.status !== 'awaiting_approval') {
      const gate = gateFor(r.chat, sim.name)
      if (gate === 'deny') {
        Object.assign(block, { status: 'denied', isError: true, output: PLAN_MODE_OUTPUT, endedAt: Date.now() })
        r.emit()
        return { ok: false, planMode: true }
      }
      if (gate === 'ask') {
        block.status = 'awaiting_approval'
        if (sim.preview) block.display = sim.preview
        r.emit()
      }
    }
    if (block.status === 'awaiting_approval') {
      const { decision, feedback } = await waitForApproval(r, block.id)
      if (decision === 'deny') {
        block.status = 'denied'
        block.feedback = feedback
        block.output = feedback ? `The user denied this call and said: ${feedback}` : 'The user denied this call.'
        block.endedAt = Date.now()
        r.emit()
        if (!feedback) throw new RunStopped()
        return { ok: false, feedback }
      }
      if (decision === 'allow-always' && !r.chat.alwaysAllow.includes(block.name)) r.chat.alwaysAllow.push(block.name)
    }
    block.status = 'running'
    r.emit()
    await sleep(sim.ms ?? 220, r.signal)
    sim.onDone?.()
    block.status = 'done'
    block.output = sim.output
    if (sim.display) block.display = sim.display
    block.endedAt = Date.now()
    r.emit()
    return { ok: true }
  }

  async function runTool(r: RunCtx, step: number, sim: ToolSim): Promise<ToolOutcome> {
    const block: ToolBlock = {
      type: 'tool',
      step,
      id: newId('toolu'),
      name: sim.name,
      input: sim.input,
      status: 'pending',
      startedAt: Date.now()
    }
    r.msg.blocks.push(block)
    r.emit()
    await sleep(140, r.signal)
    return settleTool(r, block, sim)
  }

  function startRun(chat: Chat, msg: AssistantMessage, script: (r: RunCtx) => Promise<void>): void {
    const controller = new AbortController()
    const r: RunCtx = {
      chat,
      msg,
      signal: controller.signal,
      emit: () => ev.agent.emit({ type: 'message', chatId: chat.id, message: msg })
    }
    runs.set(chat.id, controller)
    ev.agent.emit({ type: 'status', chatId: chat.id, busy: true })
    r.emit()
    emitList()
    void (async () => {
      try {
        await script(r)
        msg.status = 'done'
      } catch (err) {
        if (err instanceof RunStopped) {
          msg.status = 'done'
          msg.stopReason = 'denied'
        } else if (controller.signal.aborted) {
          msg.status = 'aborted'
          for (const b of msg.blocks) {
            if (b.type !== 'tool' || !OPEN_STATUSES.has(b.status)) continue
            b.status = 'interrupted'
            b.output ??= 'Interrupted: the user stopped the run.'
            b.endedAt = Date.now()
          }
        } else {
          msg.status = 'error'
          msg.error = err instanceof Error ? err.message : String(err)
        }
      }
      if (runs.get(chat.id) === controller) runs.delete(chat.id)
      chat.updatedAt = Date.now()
      // like main: a run winding down never brings back a message the user removed (edit and resend)
      if (chat.messages.includes(msg)) r.emit()
      ev.agent.emit({ type: 'status', chatId: chat.id, busy: false })
      if (chats.has(chat.id)) emitList()
    })()
  }

  function attachmentReadout(a: Attachment): string {
    const text = ATTACHMENT_TEXT[a.id]
    if (text) return numbered(text)
    if (a.kind === 'image') return `[image ${a.name}, ${formatSize(a.size)}]`
    if (a.kind === 'pdf') return `[pdf ${a.name}, ${formatSize(a.size)}, text extracted]`
    return `Read ${a.name} (${formatSize(a.size)}).`
  }

  function appendNotes(chatId: ID, request: string, planPath: string, planStatus: string): { content: string; added: string } {
    const existing = scratch.get(chatId)?.get('notes.md')?.content ?? '# Notes\n'
    const d = new Date()
    const time = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
    const added = [
      `## ${time}`,
      '',
      `- Asked: ${request}`,
      '- Layout: src/, content/posts/, public/, scripts/ (Vite + React).',
      `- ${planPath}: ${planStatus}.`,
      ''
    ].join('\n')
    return { content: existing.replace(/\n*$/, '\n\n') + added, added }
  }

  function liveFinalText(outcome: ToolOutcome, project: string, planPath: string, plan: string): string {
    if (outcome.ok) {
      return [
        'Here is where things stand:',
        '',
        `- **Layout:** \`${project}\` has \`src/\`, \`content/posts/\`, \`public/\` and \`scripts/\` at the top level, built with Vite.`,
        `- **Plan:** written to \`${planPath}\`, four steps starting with reproducing the issue in \`npm run dev\`.`,
        '- **Notes:** what I found is appended to `notes.md` in the scratchpad.',
        '',
        "Tell me which step to start with, or say go and I'll work through them in order."
      ].join('\n')
    }
    if (outcome.planMode) {
      const steps = plan.split('\n').filter((line) => /^\d+\./.test(line))
      return ["Read only mode is on, so I didn't write anything to the project. Here is the plan:", '', ...steps].join('\n')
    }
    return [
      `I didn't create \`${planPath}\`. You said: "${outcome.feedback ?? ''}"`,
      '',
      'Nothing in the project changed. I noted the request in the scratchpad (`notes.md`). Tell me how you want to continue.'
    ].join('\n')
  }

  async function liveScript(r: RunCtx, user: UserMessage): Promise<void> {
    const chat = r.chat
    const root = chat.folders[0] ?? settings.recentFolders[0] ?? PROJECT
    const project = baseName(root)
    const attached = chat.attachments.filter((a) => user.attachmentIds.includes(a.id))
    const request = cutWords(firstLine(user.text), 100) || `Look at ${attached.map((a) => a.name).join(', ')}`

    await stream(
      r,
      0,
      attached.length
        ? `I'll read what you attached, then look at how \`${project}\` is laid out.`
        : `I'll start by looking at how \`${project}\` is laid out.`
    )
    for (const a of attached.slice(0, 3)) {
      await runTool(r, 0, { name: 'read_file', input: { path: a.path }, output: attachmentReadout(a), ms: 160 })
    }
    const listing = projectListing(1)
    await runTool(r, 0, {
      name: 'list_dir',
      input: { path: root },
      output: listing.output,
      display: { kind: 'list', items: listing.items },
      ms: 260
    })

    chat.todos = LIVE_TODOS
    await runTool(r, 1, { name: 'todo_write', input: { todos: toWire(LIVE_TODOS) }, output: 'Todo list updated (3 items).', ms: 60 })
    await stream(
      r,
      1,
      "It's a Vite + React project with posts in `content/posts` and build scripts in `scripts/`. I'll write the plan into the repo as `docs/next-steps.md` so it shows up in your diff."
    )

    const planPath = 'docs/next-steps.md'
    const plan = planDoc(request)
    const diff: ToolDisplay = { kind: 'diff', path: planPath, before: '', after: plan }
    const outcome = await runTool(r, 1, {
      name: 'write_file',
      input: { path: planPath, content: plan },
      output: `Created ${planPath} (${lineCount(plan)} lines).`,
      display: diff,
      preview: diff,
      ms: 280
    })

    const planStatus = outcome.ok ? 'written' : outcome.planMode ? 'not written (plan mode)' : 'declined by the user'
    const notes = appendNotes(chat.id, request, planPath, planStatus)
    await runTool(r, 2, {
      name: 'scratchpad_write',
      input: { path: 'notes.md', content: notes.added, mode: 'append' },
      output: `Appended ${lineCount(notes.added)} lines to notes.md.`,
      ms: 120,
      onDone: () => writeScratch(chat.id, 'notes.md', notes.content, 'ai')
    })

    const done = LIVE_TODOS.map((t): TodoItem => ({ ...t, status: 'completed' }))
    chat.todos = done
    await runTool(r, 2, { name: 'todo_write', input: { todos: toWire(done) }, output: 'Todo list updated (3 items).', ms: 60 })
    await stream(r, 3, liveFinalText(outcome, project, planPath, plan))
    r.msg.usage = { inputTokens: 6_400 + (hash(user.id) % 2_000), outputTokens: 380 + (hash(user.text) % 200), cacheReadTokens: 4_096 }
  }

  /** Continues the seeded chat that is waiting on approval for scripts/build-rss.mjs. */
  async function resumeRss(r: RunCtx): Promise<void> {
    const block = r.msg.blocks.find((b): b is ToolBlock => b.type === 'tool' && b.id === SEED_APPROVAL.toolCallId)
    if (!block) return
    const outcome = await settleTool(r, block, {
      name: 'write_file',
      input: block.input,
      output: `Created ${RSS_PATH} (${lineCount(RSS_SCRIPT)} lines).`,
      display: { kind: 'diff', path: RSS_PATH, before: '', after: RSS_SCRIPT },
      ms: 300
    })
    if (outcome.ok) {
      r.chat.todos = RSS_TODOS_DONE
      await runTool(r, 2, { name: 'todo_write', input: { todos: toWire(RSS_TODOS_DONE) }, output: 'Todo list updated (3 items).', ms: 60 })
      await stream(r, 3, RSS_DONE_TEXT)
    } else {
      await stream(
        r,
        2,
        outcome.planMode
          ? `Read only mode is on, so I didn't create \`${RSS_PATH}\`. Switch to Ask before changes or Auto-accept edits and I'll write it.`
          : rssDeniedText(outcome.feedback ?? '')
      )
    }
    r.msg.usage = { inputTokens: 14_210, outputTokens: 1_964, cacheReadTokens: 9_880 }
  }

  function startLiveRun(chat: Chat, user: UserMessage): void {
    const provider = providers.find((p) => p.id === chat.providerId && p.enabled) ?? providers.find((p) => p.enabled)
    const msg: AssistantMessage = {
      id: newId('m'),
      role: 'assistant',
      createdAt: Date.now(),
      providerId: provider?.id,
      model: chat.modelId ?? provider?.models[0]?.id,
      blocks: [],
      status: 'streaming'
    }
    chat.messages.push(msg)
    startRun(chat, msg, (r) => liveScript(r, user))
  }

  // the seeded RSS chat is mid-run, waiting for the user to approve a write
  const rssChat = chats.get(SEED_APPROVAL.chatId)
  const rssMsg = rssChat?.messages.at(-1)
  if (rssChat && rssMsg?.role === 'assistant' && rssMsg.status === 'streaming') startRun(rssChat, rssMsg, resumeRss)

  // Providers

  function definitionFor(kind: string) {
    const def = definitions.find((d) => d.kind === kind)
    if (!def) throw new Error(`Unknown provider kind "${kind}".`)
    return def
  }

  const emitProviders = () => ev.providers.emit(providers)

  function getProvider(id: ID): ProviderConfig {
    const cfg = providers.find((p) => p.id === id)
    if (!cfg) throw new Error('This provider no longer exists.')
    return cfg
  }

  const api: RelayAPI = {
    platform: 'web',

    window: {
      async minimize() {},
      async toggleMaximize() {},
      async close() {},
      async getState() {
        return clone(windowState)
      },
      onState: (cb) => ev.window.on(cb)
    },

    settings: {
      async get() {
        return clone(settings)
      },
      async update(patch) {
        deepMerge(settings as unknown as Record<string, unknown>, patch as Record<string, unknown>)
        ev.settings.emit(settings)
        if (patch.skills) ev.skills.emit(null)
        return clone(settings)
      },
      onChanged: (cb) => ev.settings.on(cb)
    },

    providers: {
      async definitions() {
        return clone(definitions)
      },
      async presets() {
        return clone(presets)
      },
      async list() {
        return clone(providers)
      },
      async upsert(input) {
        const def = definitionFor(input.kind)
        const name = input.name.trim()
        if (!name) throw new Error('Give the provider a name.')
        const existing = input.id ? getProvider(input.id) : undefined
        const preset = presets.find((p) => p.id === (input.presetId ?? existing?.presetId))
        // as in main: preset defaults only fill in what the user has not set
        const presetDefaults = input.presetId || !existing ? preset : undefined
        const fieldDefaults = Object.fromEntries(
          (def.extraFields ?? []).filter((f) => f.default !== undefined).map((f) => [f.key, f.default as string | number | boolean])
        )
        const cfg: ProviderConfig = {
          id: existing?.id ?? newId('p'),
          kind: input.kind,
          name,
          presetId: input.presetId ?? existing?.presetId,
          baseUrl: input.baseUrl?.trim() || existing?.baseUrl || preset?.baseUrl || def.defaultBaseUrl,
          enabled: input.enabled ?? existing?.enabled ?? true,
          hasKey: input.apiKey === undefined ? (existing?.hasKey ?? false) : input.apiKey.trim() !== '',
          headers: input.headers ?? existing?.headers ?? preset?.headers,
          models: input.models ?? existing?.models ?? (preset?.defaultModels.length ? preset.defaultModels : def.defaultModels),
          // merged like main, so a form that sends only the fields it shows keeps hidden preset quirks
          extra: { ...(existing ? {} : fieldDefaults), ...(presetDefaults?.extra ?? {}), ...(existing?.extra ?? {}), ...(input.extra ?? {}) },
          createdAt: existing?.createdAt ?? Date.now()
        }
        providers = existing ? providers.map((p) => (p.id === cfg.id ? cfg : p)) : [...providers, cfg]
        emitProviders()
        return clone(cfg)
      },
      async remove(id) {
        // like main: the default model and chats stop pointing at a removed provider
        providers = providers.filter((p) => p.id !== id)
        if (settings.defaultProviderId === id) {
          delete settings.defaultProviderId
          delete settings.defaultModelId
          ev.settings.emit(settings)
        }
        for (const chat of chats.values()) {
          if (chat.providerId !== id) continue
          delete chat.providerId
          delete chat.modelId
        }
        emitProviders()
      },
      async refreshModels(id) {
        await delay(600)
        const cfg = getProvider(id)
        const def = definitionFor(cfg.kind)
        if (def.needsKey && !cfg.hasKey) throw new Error(`Add an API key for ${cfg.name} first.`)
        let models = cfg.models
        if (cfg.kind === 'ollama') {
          models = [...cfg.models, ...OLLAMA_MORE.filter((x) => !cfg.models.some((y) => y.id === x.id))]
        } else {
          const preset = presets.find((p) => p.id === cfg.presetId)
          const known = preset?.defaultModels.length ? preset.defaultModels : def.defaultModels
          models = [...cfg.models, ...known.filter((x) => !cfg.models.some((y) => y.id === x.id))]
        }
        if (models.length === 0) {
          throw new Error(`No models found at ${cfg.baseUrl ?? 'that address'}. Check the base URL and that the server is running.`)
        }
        cfg.models = models
        emitProviders()
        return clone(models)
      },
      async test(id) {
        await delay(450)
        const cfg = getProvider(id)
        const def = definitionFor(cfg.kind)
        if (def.needsKey && !cfg.hasKey) return { ok: false, message: 'No API key saved. Add one and test again.' }
        if (cfg.baseUrl) {
          try {
            new URL(cfg.baseUrl)
          } catch {
            return { ok: false, message: `"${cfg.baseUrl}" is not a valid URL.` }
          }
        }
        const n = cfg.models.length
        return { ok: true, message: `Connected. ${n} ${n === 1 ? 'model' : 'models'} available.` }
      },
      async keyStorage() {
        return { secure: true }
      },
      onChanged: (cb) => ev.providers.on(cb)
    },

    chats: {
      async list() {
        return summaries()
      },
      async get(id) {
        const chat = chats.get(id)
        return chat ? clone(chat) : null
      },
      async create(init) {
        const now = Date.now()
        const folders: string[] = []
        for (const f of init?.folders ?? settings.defaultFolders) {
          const clean = normalizePath(f)
          if (!folders.some((x) => x.toLowerCase() === clean.toLowerCase())) folders.push(clean)
        }
        const chat: Chat = {
          id: newId('chat'),
          title: 'New chat',
          createdAt: now,
          updatedAt: now,
          pinned: false,
          providerId: init?.providerId,
          modelId: init?.modelId,
          permissionMode: settings.agent.defaultPermissionMode,
          folders,
          attachments: [],
          messages: [],
          alwaysAllow: [],
          todos: [],
          schemaVersion: 1
        }
        chats.set(chat.id, chat)
        emitList()
        return clone(chat)
      },
      async update(id, patch) {
        const chat = getChat(id)
        const title = patch.title?.trim()
        if (title) chat.title = title.slice(0, 200)
        if (patch.pinned !== undefined) chat.pinned = patch.pinned
        if (patch.providerId !== undefined) chat.providerId = patch.providerId
        if (patch.modelId !== undefined) chat.modelId = patch.modelId
        if (patch.permissionMode !== undefined) chat.permissionMode = patch.permissionMode
        emitList()
        return clone(chat)
      },
      async remove(id) {
        runs.get(id)?.abort()
        chats.delete(id)
        scratch.delete(id)
        emitList()
      },
      async truncate(id, fromMessageId) {
        const chat = getChat(id)
        const index = chat.messages.findIndex((msg) => msg.id === fromMessageId)
        if (index === -1) throw new Error('That message is no longer in this chat.')
        chat.messages = chat.messages.slice(0, index)
        // main allows this mid-run: the run stops once its message is gone
        runs.get(id)?.abort()
        chat.updatedAt = Date.now()
        emitList()
        return clone(chat)
      },
      async contextUsage(id) {
        const chat = getChat(id)
        return mockContextUsage(chat)
      },
      async compact(id) {
        const chat = getChat(id)
        if (chat.messages.length < 2) throw new Error('There is nothing to compact yet.')
        await delay(600)
        const ids = chat.messages.map((m) => m.id).join(',')
        chat.messages = [
          {
            id: `u_compact_${Date.now()}`,
            role: 'user',
            createdAt: Date.now(),
            text: `<prior_conversation_summary>\n(mock summary of ${chat.messages.length} earlier messages: ${ids.slice(0, 80)}…)\n</prior_conversation_summary>`,
            attachmentIds: [],
            compacted: true
          }
        ]
        chat.updatedAt = Date.now()
        emitList()
        return { chat: clone(chat), beforePercent: 88, afterPercent: 12 }
      },
      onListChanged: (cb) => ev.chats.on(cb)
    },

    workspace: {
      async pickFolders() {
        await delay(150)
        return [...PICK_FOLDERS[folderPick++ % PICK_FOLDERS.length]]
      },
      async addFolders(chatId, paths) {
        const chat = getChat(chatId)
        const added = paths.map(normalizePath)
        for (const p of added) {
          if (!chat.folders.some((f) => f.toLowerCase() === p.toLowerCase())) chat.folders.push(p)
        }
        const recent = [...added, ...settings.recentFolders]
        settings.recentFolders = recent
          .filter((p, i) => recent.findIndex((x) => x.toLowerCase() === p.toLowerCase()) === i)
          .slice(0, MAX_RECENT_FOLDERS)
        ev.settings.emit(settings)
        return clone(chat)
      },
      async removeFolder(chatId, path) {
        const chat = getChat(chatId)
        const target = normalizePath(path).toLowerCase()
        chat.folders = chat.folders.filter((f) => f.toLowerCase() !== target)
        return clone(chat)
      },
      async pickFiles() {
        await delay(150)
        const files = PICK_FILES[filePick++ % PICK_FILES.length]
        for (const f of files) pickedSizes.set(f.path, f.size)
        return clone(files)
      },
      async addAttachments(chatId, paths) {
        const chat = getChat(chatId)
        const added = paths.map((p): Attachment => {
          const name = baseName(p)
          const mediaType = mediaTypeOf(name)
          return {
            id: newId('att'),
            name,
            path: `${USER_DATA}/attachments/${chatId}/${name}`,
            originalPath: normalizePath(p),
            mediaType,
            size: pickedSizes.get(p) ?? 4_096,
            kind: kindOf(mediaType),
            addedAt: Date.now()
          }
        })
        chat.attachments.push(...added)
        return clone(added)
      },
      async addAttachmentData(chatId, name, mediaType, base64) {
        const chat = getChat(chatId)
        const padding = base64.endsWith('==') ? 2 : base64.endsWith('=') ? 1 : 0
        const att: Attachment = {
          id: newId('att'),
          name,
          path: `${USER_DATA}/attachments/${chatId}/${name}`,
          mediaType,
          size: Math.max(0, Math.floor((base64.length * 3) / 4) - padding),
          kind: kindOf(mediaType),
          addedAt: Date.now()
        }
        if (att.kind === 'image') imageData.set(att.id, `data:${mediaType};base64,${base64}`)
        chat.attachments.push(att)
        return clone(att)
      },
      async removeAttachment(chatId, attachmentId) {
        const chat = getChat(chatId)
        chat.attachments = chat.attachments.filter((a) => a.id !== attachmentId)
        imageData.delete(attachmentId)
        return clone(chat)
      },
      async attachmentPreview(chatId, attachmentId) {
        const att = chats.get(chatId)?.attachments.find((a) => a.id === attachmentId)
        if (!att || att.kind !== 'image') return null
        return imageData.get(att.id) ?? screenshotSvg(hash(att.id))
      }
    },

    agent: {
      async send(chatId, input) {
        const chat = getChat(chatId)
        if (runs.has(chatId)) throw new Error('This chat is still working. Stop it or wait for it to finish.')
        const user: UserMessage = {
          id: newId('m'),
          role: 'user',
          createdAt: Date.now(),
          text: input.text.trim(),
          attachmentIds: [...input.attachmentIds]
        }
        chat.messages.push(user)
        chat.updatedAt = user.createdAt
        if (chat.title === 'New chat') {
          chat.title = titleFrom(user.text, chat.attachments.filter((a) => user.attachmentIds.includes(a.id)))
        }
        ev.agent.emit({ type: 'message', chatId, message: user })
        startLiveRun(chat, user)
        if (!previewNoticeShown) {
          previewNoticeShown = true
          ev.agent.emit({
            type: 'notice',
            chatId,
            level: 'info',
            text: 'Browser preview: this reply is simulated. No model is called and no files change.'
          })
        }
      },
      async regenerate(chatId) {
        const chat = getChat(chatId)
        if (runs.has(chatId)) throw new Error('This chat is still working. Stop it or wait for it to finish.')
        const index = chat.messages.findLastIndex((msg) => msg.role === 'user')
        const user = chat.messages[index]
        if (!user || user.role !== 'user') throw new Error('There is no message to answer again.')
        chat.messages = chat.messages.slice(0, index + 1)
        startLiveRun(chat, user)
      },
      async stop(chatId) {
        runs.get(chatId)?.abort()
      },
      async respondApproval(chatId, toolCallId, decision, feedback) {
        const waiting = approvals.get(toolCallId)
        // main ignores a call that is no longer waiting (a double click, a run that already ended)
        if (!waiting || waiting.chatId !== chatId) return
        waiting.resolve({ decision, feedback: feedback?.trim() || undefined })
      },
      onEvent(cb) {
        const off = ev.agent.on(cb)
        // a new subscriber learns which chats are mid-run (the seeded approval chat starts busy)
        setTimeout(() => {
          for (const chatId of runs.keys()) cb({ type: 'status', chatId, busy: true })
        }, 0)
        return off
      }
    },

    scratchpad: {
      async dir(chatId) {
        return `${USER_DATA}/scratchpads/${chatId}`
      },
      async list(chatId) {
        return scratchList(chatId)
      },
      async read(chatId, name) {
        const file = scratch.get(chatId)?.get(cleanName(name))
        if (!file) throw new Error(`${name} is not in the scratchpad.`)
        return file.content
      },
      async write(chatId, name, content) {
        writeScratch(chatId, name, content, 'user')
      },
      async remove(chatId, name) {
        const files = scratch.get(chatId)
        if (!files) return
        const clean = cleanName(name)
        for (const key of [...files.keys()]) {
          if (key === clean || key.startsWith(`${clean}/`)) files.delete(key)
        }
        emitScratch(chatId)
      },
      async clear(chatId) {
        scratch.delete(chatId)
        emitScratch(chatId)
      },
      onChanged: (cb) => ev.scratch.on(cb)
    },

    instructions: {
      async get() {
        return instructionsInfo()
      },
      async set(text) {
        const next = text.replace(/\r\n?/g, '\n')
        if (next.length > MAX_INSTRUCTIONS_CHARS) {
          throw new Error(`Custom instructions are limited to ${MAX_INSTRUCTIONS_CHARS.toLocaleString('en-US')} characters.`)
        }
        instructions = next
        instructionsAt = Date.now()
        ev.instructions.emit(instructionsInfo())
        return instructionsInfo()
      },
      async openInEditor() {
        console.info(`[mock] open ${INSTRUCTIONS_PATH} in the default editor`)
      },
      async reveal() {
        console.info(`[mock] reveal ${INSTRUCTIONS_PATH}`)
      },
      onChanged: (cb) => ev.instructions.on(cb)
    },

    // In-memory stand-in: servers never connect in the browser preview.
    mcp: (() => {
      let text = '{\n  "mcpServers": {\n    "filesystem": { "command": "npx", "args": ["-y", "@modelcontextprotocol/server-filesystem", "C:/Users/you/projects"] }\n  }\n}\n'
      const info = (): import('@shared/types').McpInfo => {
        const servers = (JSON.parse(text).mcpServers ?? {}) as Record<string, import('@shared/types').McpServerConfig>
        return {
          path: `${USER_DATA}/mcp.json`,
          text,
          servers: Object.entries(servers).map(([name, c]) => ({
            name,
            transport: c.url ? (c.type === 'sse' ? 'sse' : 'http') : 'stdio',
            target: c.url ?? [c.command, ...(c.args ?? [])].join(' '),
            disabled: !!c.disabled,
            state: c.disabled ? 'off' : 'connected',
            tools: c.disabled ? [] : ['read_file', 'list_directory', 'search_files']
          }))
        }
      }
      const save = (next: string) => {
        JSON.parse(next)
        text = next
        const i = info()
        ev.mcp.emit(i)
        return i
      }
      return {
        async get() {
          return info()
        },
        async set(next: string) {
          return save(next)
        },
        async setEnabled(name: string, enabled: boolean) {
          const data = JSON.parse(text)
          if (data.mcpServers?.[name]) data.mcpServers[name].disabled = enabled ? undefined : true
          return save(`${JSON.stringify(data, null, 2)}\n`)
        },
        async importFromClaude() {
          return { added: [], info: info() }
        },
        async reconnect() {
          return info()
        },
        onChanged: (cb: (i: import('@shared/types').McpInfo) => void) => ev.mcp.on(cb)
      }
    })(),

    modelPrompts: {
      async list() {
        return { ...modelPromptsMap }
      },
      async set(providerId, modelId, entry) {
        if (typeof entry?.text !== 'string') throw new Error('Prompt text must be text.')
        const key = `${providerId}|${modelId}`
        const extremeClassifierBypass = entry.extremeClassifierBypass ?? modelPromptsMap[key]?.extremeClassifierBypass
        if (!entry.text.trim() && !entry.obfuscateTokens && !extremeClassifierBypass) {
          delete modelPromptsMap[key]
        } else {
          modelPromptsMap[key] = { ...entry, extremeClassifierBypass, updatedAt: Date.now() }
        }
        const next = { ...modelPromptsMap }
        ev.modelPrompts.emit(next)
        return next
      },
      async remove(providerId, modelId) {
        delete modelPromptsMap[`${providerId}|${modelId}`]
        const next = { ...modelPromptsMap }
        ev.modelPrompts.emit(next)
        return next
      },
      onChanged: (cb) => ev.modelPrompts.on(cb)
    },

    workflows: {
      async list() {
        return Object.values(workflowsMap).sort((a, b) => b.updatedAt - a.updatedAt)
      },
      async listForChat(chatId) {
        return Object.values(workflowsMap)
          .filter((w) => w.chatId === chatId)
          .sort((a, b) => b.updatedAt - a.updatedAt)
      },
      async create(input) {
        const now = Date.now()
        const id = `wf_${Math.random().toString(36).slice(2, 10)}`
        const wf: import('@shared/types').Workflow = {
          id,
          chatId: input.chatId,
          name: input.name,
          description: input.description ?? '',
          status: 'idle',
          tasks: (input.tasks ?? []).map((t, i) => ({
            id: `t_${i}_${Math.random().toString(36).slice(2, 6)}`,
            title: t.title ?? `Task ${i + 1}`,
            status: (t.status as import('@shared/types').WorkflowTask['status']) ?? 'pending',
            ...(t.detail ? { detail: t.detail } : {}),
            ...(t.agent ? { agent: t.agent } : {}),
            ...(t.result ? { result: t.result } : {}),
            updatedAt: now
          })),
          createdAt: now,
          updatedAt: now
        }
        workflowsMap[id] = wf
        ev.workflows.emit(Object.values(workflowsMap))
        return wf
      },
      async update(id, patch) {
        const current = workflowsMap[id]
        if (!current) return null
        const now = Date.now()
        const next: import('@shared/types').Workflow = {
          ...current,
          name: patch.name ?? current.name,
          description: patch.description ?? current.description,
          status: patch.status ?? current.status,
          tasks: Array.isArray(patch.tasks)
            ? patch.tasks.map((t, i) => ({
                id: t.id ?? `t_${i}_${Math.random().toString(36).slice(2, 6)}`,
                title: t.title ?? `Task ${i + 1}`,
                status: (t.status as import('@shared/types').WorkflowTask['status']) ?? 'pending',
                ...(t.detail ? { detail: t.detail } : {}),
                ...(t.agent ? { agent: t.agent } : {}),
                ...(t.result ? { result: t.result } : {}),
                updatedAt: now
              }))
            : current.tasks,
          updatedAt: now
        }
        workflowsMap[id] = next
        ev.workflows.emit(Object.values(workflowsMap))
        return next
      },
      async remove(id) {
        delete workflowsMap[id]
        ev.workflows.emit(Object.values(workflowsMap))
      },
      onChanged: (cb) => ev.workflows.on(cb)
    },

    skills: {
      async list() {
        return skillList()
      },
      async read(id) {
        const s = skillFiles.get(id)
        if (!s) throw new Error('That skill no longer exists.')
        return s.text
      },
      async write(id, text) {
        const s = ownSkill(id)
        if (frontMatter(text, 'name') !== s.name) throw new Error(`The name in the front matter must stay "${s.name}".`)
        if (!frontMatter(text, 'description')) throw new Error('The front matter has no description, so the AI cannot tell when to use it.')
        s.text = text.replace(/\r\n?/g, '\n')
        ev.skills.emit(null)
      },
      async create(name, description) {
        const clean = name.trim().toLowerCase()
        if (!SKILL_NAME_RE.test(clean)) throw new Error('Use lowercase letters, numbers and hyphens for the name, for example "release-notes".')
        if (!description.trim()) throw new Error('Add a description: it is how the AI decides when to use the skill.')
        const id = `personal:${clean}`
        if (skillFiles.has(id)) throw new Error(`You already have a skill named ${clean}.`)
        const text = ['---', `name: ${clean}`, `description: ${description.trim()}`, '---', '', `# ${clean}`, '', 'Write the instructions the AI should follow when this skill applies.', ''].join('\n')
        skillFiles.set(id, { name: clean, source: 'personal', dir: `${USER_DATA}/skills/${clean}`, text })
        ev.skills.emit(null)
        return skillList().find((s) => s.id === id)!
      },
      async pickAndImport() {
        // the preview has no picker: the first import adds a sample skill, later ones act as cancelled
        if (importedOnce) return []
        importedOnce = true
        const id = 'personal:meeting-notes'
        skillFiles.set(id, {
          name: 'meeting-notes',
          source: 'personal',
          dir: `${USER_DATA}/skills/meeting-notes`,
          text: ['---', 'name: meeting-notes', 'description: Turns rough meeting notes into decisions, owners and dates. Use it when the user pastes notes from a meeting.', '---', '', '# Meeting notes', '', 'List decisions first, then action items with an owner and a date. See template.md.', ''].join('\n'),
          files: { 'template.md': '## Decisions\n\n## Action items\n| What | Who | When |\n|---|---|---|\n' }
        })
        ev.skills.emit(null)
        return [skillList().find((s) => s.id === id)!]
      },
      async importPaths() {
        throw new Error('Dropping files needs the desktop app; the browser preview cannot read paths from your disk.')
      },
      async files(id) {
        const s = skillFiles.get(id)
        if (!s) throw new Error('That skill no longer exists.')
        const extra = Object.entries(s.files ?? {}).map(([path, text]) => ({ path, size: text.length }))
        return [{ path: 'SKILL.md', size: s.text.length }, ...extra.sort((a, b) => a.path.localeCompare(b.path))]
      },
      async readFile(id, path) {
        const s = skillFiles.get(id)
        if (!s) throw new Error('That skill no longer exists.')
        if (path.toLowerCase() === 'skill.md') return s.text
        const text = s.files?.[path]
        if (text === undefined) throw new Error(`${path} does not exist in this skill.`)
        return text
      },
      async writeFile(id, path, text) {
        if (path.toLowerCase() === 'skill.md') return api.skills.write(id, text)
        const s = ownSkill(id)
        if (!path || path.split('/').some((p) => !p || p === '..')) throw new Error(`"${path}" is not a valid file name inside a skill.`)
        s.files = { ...(s.files ?? {}), [path]: text }
        ev.skills.emit(null)
      },
      async removeFile(id, path) {
        if (path.toLowerCase() === 'skill.md') throw new Error('SKILL.md is what makes the folder a skill. Delete the whole skill instead.')
        const s = ownSkill(id)
        if (s.files) delete s.files[path]
        ev.skills.emit(null)
      },
      async remove(id) {
        ownSkill(id)
        skillFiles.delete(id)
        settings.skills.disabled = settings.skills.disabled.filter((d) => d !== id)
        ev.skills.emit(null)
      },
      async reveal(id) {
        console.info(`[mock] reveal skill ${id}`)
      },
      async setEnabled(id, enabled) {
        const set = new Set(settings.skills.disabled)
        if (enabled) set.delete(id)
        else set.add(id)
        settings.skills.disabled = [...set]
        ev.settings.emit(settings)
        ev.skills.emit(null)
      },
      onChanged: (cb) => ev.skills.on(() => cb())
    },

    shell: {
      async openExternal(url) {
        if (!/^https?:\/\//i.test(url)) throw new Error('Only http and https links can be opened.')
        window.open(url, '_blank', 'noopener,noreferrer')
      },
      async revealPath(path) {
        console.info(`[mock] reveal ${path}`)
      }
    },

    // the preview shows no OS notifications, so nothing asks to focus a chat
    app: {
      onFocusChat: () => () => {}
    },

    pathForFile: () => null
  }

  return api
}
