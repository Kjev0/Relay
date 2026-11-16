import { randomUUID } from 'node:crypto'
import { promises as fs } from 'node:fs'
import { isAbsolute, join, resolve } from 'node:path'
import type {
  AppSettings,
  AssistantMessage,
  Attachment,
  Block,
  Chat,
  ChatPatch,
  ChatSummary,
  ID,
  PermissionMode,
  TodoItem,
  UIMessage,
  UserMessage
} from '@shared/types'
import type { ChatStore } from './contracts'
import { copyIntoStore, isInside, pathKey, previewDataUrl, removeStore, removeStoredCopy, writeDataIntoStore } from './attachments'
import { paths, safeId } from './paths'
import { scratchpad } from './scratchpad'
import { settingsStore } from './settings'
import { Emitter } from './util/emitter'
import { readJson, writeJson, writeJsonSync } from './util/json-store'

// One JSON file per chat in paths.chatsDir, all held in memory after load().
// Chat objects are mutated in place: the agent runner keeps the object it got
// from get() and hands it back to save(), so changes made here (folders,
// attachments, title) and changes made by the runner land on the same object.

const SAVE_DELAY_MS = 400
// a streaming run saves continuously; still write at least this often
const SAVE_MAX_WAIT_MS = 2000
// a failed write is tried again after 1 s, 2 s, 4 s... up to a minute
const RETRY_BASE_MS = 1000
const RETRY_MAX_MS = 60_000
// chat files read at once on startup (a large history must not exhaust file handles)
const LOAD_BATCH = 16
// a default folder on a sleeping network drive must not hold up a new chat
const FOLDER_CHECK_MS = 2000
const LIST_THROTTLE_MS = 150
const PREVIEW_LENGTH = 90
const TITLE_MAX = 200
const DEFAULT_TITLE = 'New chat'

const MODES: readonly PermissionMode[] = ['ask', 'auto-edit', 'read-only', 'yolo']
const ASSISTANT_STATUS = new Set(['streaming', 'done', 'error', 'aborted'])
const TODO_STATUS = new Set(['pending', 'in_progress', 'completed'])
const ATTACHMENT_KINDS = new Set(['text', 'image', 'pdf', 'binary'])
const UNFINISHED_TOOL = new Set(['pending', 'running', 'awaiting_approval'])

const chats = new Map<ID, Chat>()
const busy = new Set<ID>()
const awaiting = new Set<ID>()
/** Removed (or being removed) chats; a late save() from a finishing run must not bring one back. */
const removed = new Set<ID>()
const pendingSaves = new Map<ID, { timer: NodeJS.Timeout; since: number }>()
const writes = new Map<ID, Promise<void>>()
/** Chats whose in-memory state is not on disk yet (a save is due or the last one failed). */
const dirty = new Set<ID>()
/** Consecutive failed writes per chat, for the retry backoff. */
const failures = new Map<ID, number>()
const listChanged = new Emitter<ChatSummary[]>()
const historyCut = new Emitter<ID>()
let listTimer: NodeJS.Timeout | null = null
let lastListEmit = 0

// Loose value helpers for data read from disk or passed over IPC

type Loose = Record<string, unknown>

const isObj = (v: unknown): v is Loose => typeof v === 'object' && v !== null && !Array.isArray(v)
const optStr = (v: unknown): string | undefined => (typeof v === 'string' && v ? v : undefined)
const numOr = (v: unknown, fallback: number): number => (typeof v === 'number' && Number.isFinite(v) ? v : fallback)
const strings = (v: unknown): string[] =>
  Array.isArray(v) ? v.filter((s): s is string => typeof s === 'string' && s.length > 0) : []
const isMode = (v: unknown): v is PermissionMode => MODES.includes(v as PermissionMode)

function asError(err: unknown): Error {
  return err instanceof Error ? err : new Error(String(err))
}

function settings(): AppSettings | null {
  try {
    return settingsStore.get()
  } catch {
    return null
  }
}

function defaultMode(): PermissionMode {
  const mode = settings()?.agent.defaultPermissionMode
  return isMode(mode) ? mode : 'ask'
}

function must(id: ID): Chat {
  const chat = typeof id === 'string' ? chats.get(id) : undefined
  if (!chat) throw new Error('Chat not found')
  return chat
}

// Loading and migration

function repairBlock(b: Loose): Block {
  if (b.type === 'tool' && typeof b.status === 'string' && UNFINISHED_TOOL.has(b.status)) {
    // Relay quit mid-run; the model still needs exactly one result per tool call
    return {
      ...b,
      status: 'interrupted',
      isError: true,
      output: optStr(b.output) ?? 'Interrupted: Relay closed before this tool finished.'
    } as Block
  }
  return b as Block
}

function repairMessage(m: Loose): UIMessage | null {
  const id = optStr(m.id)
  if (!id) return null
  const createdAt = numOr(m.createdAt, 0)
  if (m.role === 'user') {
    const msg = { ...m, id, role: 'user', createdAt } as unknown as UserMessage
    msg.text = typeof m.text === 'string' ? m.text : ''
    msg.attachmentIds = strings(m.attachmentIds)
    return msg
  }
  if (m.role === 'assistant') {
    const msg = { ...m, id, role: 'assistant', createdAt } as unknown as AssistantMessage
    msg.blocks = (Array.isArray(m.blocks) ? m.blocks : [])
      .filter((b): b is Loose => isObj(b) && typeof b.type === 'string')
      .map(repairBlock)
    const status = typeof m.status === 'string' && ASSISTANT_STATUS.has(m.status) ? m.status : 'done'
    // a message still "streaming" on disk was cut off when the app closed
    msg.status = status === 'streaming' ? 'aborted' : (status as AssistantMessage['status'])
    return msg
  }
  return null
}

function repairAttachment(a: Loose): Attachment | null {
  const id = optStr(a.id)
  const path = optStr(a.path)
  if (!id || !path) return null
  return {
    ...a,
    id,
    path,
    name: optStr(a.name) ?? path.split(/[\\/]/).pop() ?? 'file',
    mediaType: optStr(a.mediaType) ?? 'application/octet-stream',
    size: numOr(a.size, 0),
    kind: typeof a.kind === 'string' && ATTACHMENT_KINDS.has(a.kind) ? (a.kind as Attachment['kind']) : 'binary',
    addedAt: numOr(a.addedAt, 0)
  }
}

function repairTodo(t: Loose): TodoItem | null {
  if (typeof t.content !== 'string' || typeof t.status !== 'string' || !TODO_STATUS.has(t.status)) return null
  return t as unknown as TodoItem
}

function present<T>(v: T | null): v is T {
  return v !== null
}

/**
 * Bring a chat read from disk up to the current shape. Unknown fields are kept
 * so data written by newer modules survives a round trip.
 */
function migrate(raw: unknown, id: ID): Chat | null {
  if (!isObj(raw)) return null
  const createdAt = numOr(raw.createdAt, numOr(raw.updatedAt, Date.now()))
  return {
    ...raw,
    // the file name is authoritative, so the chat always saves back to where it came from
    id,
    title: typeof raw.title === 'string' && raw.title.trim() ? raw.title : DEFAULT_TITLE,
    createdAt,
    updatedAt: numOr(raw.updatedAt, createdAt),
    pinned: raw.pinned === true,
    providerId: optStr(raw.providerId),
    modelId: optStr(raw.modelId),
    partnerProviderId: optStr(raw.partnerProviderId),
    partnerModelId: optStr(raw.partnerModelId),
    permissionMode: isMode(raw.permissionMode) ? raw.permissionMode : defaultMode(),
    folders: strings(raw.folders),
    attachments: (Array.isArray(raw.attachments) ? raw.attachments : []).filter(isObj).map(repairAttachment).filter(present),
    messages: (Array.isArray(raw.messages) ? raw.messages : []).filter(isObj).map(repairMessage).filter(present),
    alwaysAllow: strings(raw.alwaysAllow),
    todos: (Array.isArray(raw.todos) ? raw.todos : []).filter(isObj).map(repairTodo).filter(present),
    schemaVersion: 1
  }
}

function isValidId(id: string): boolean {
  try {
    safeId(id)
    return true
  } catch {
    return false
  }
}

// Persistence

function cancelPendingSave(id: ID): boolean {
  const pending = pendingSaves.get(id)
  if (!pending) return false
  clearTimeout(pending.timer)
  pendingSaves.delete(id)
  return true
}

/**
 * Write a chat now. On failure the chat stays dirty and another attempt is
 * scheduled with backoff, so a locked file costs no data (flush() on quit
 * writes it again too).
 */
function persist(id: ID): Promise<void> {
  cancelPendingSave(id)
  const chat = chats.get(id)
  if (!chat || removed.has(id)) return Promise.resolve()
  // changes made while this write runs mark the chat dirty again
  dirty.delete(id)
  const write = writeJson(paths.chat(id), chat)
  writes.set(id, write)
  const done = () => {
    if (writes.get(id) === write) writes.delete(id)
  }
  write.then(
    () => {
      failures.delete(id)
      done()
    },
    () => {
      done()
      if (removed.has(id) || !chats.has(id)) return
      dirty.add(id)
      retryLater(id)
    }
  )
  return write
}

function retryLater(id: ID): void {
  if (pendingSaves.has(id)) return
  const n = (failures.get(id) ?? 0) + 1
  failures.set(id, n)
  const delay = Math.min(RETRY_MAX_MS, RETRY_BASE_MS * 2 ** Math.min(n - 1, 6))
  const timer = setTimeout(() => {
    pendingSaves.delete(id)
    persist(id).catch((err) => console.error(`[chats] could not save chat ${id}`, err))
  }, delay)
  pendingSaves.set(id, { timer, since: Date.now() })
}

function scheduleSave(id: ID): void {
  dirty.add(id)
  const now = Date.now()
  const since = pendingSaves.get(id)?.since ?? now
  cancelPendingSave(id)
  const delay = Math.max(0, Math.min(SAVE_DELAY_MS, since + SAVE_MAX_WAIT_MS - now))
  const timer = setTimeout(() => {
    pendingSaves.delete(id)
    persist(id).catch((err) => console.error(`[chats] could not save chat ${id}`, err))
  }, delay)
  pendingSaves.set(id, { timer, since })
}

// Sidebar list

function flatten(text: string): string {
  // only the start matters, so long messages are not scanned in full on every list refresh
  return text.trimStart().slice(0, PREVIEW_LENGTH * 4).replace(/\s+/g, ' ').trim()
}

function previewOf(messages: UIMessage[]): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]
    let text = ''
    if (m.role === 'user') {
      text = flatten(m.text)
    } else {
      for (const b of m.blocks) {
        if (b.type !== 'text') continue
        const part = flatten(b.text)
        if (part) text = text ? `${text} ${part}` : part
        if (text.length >= PREVIEW_LENGTH) break
      }
    }
    if (text) return text.slice(0, PREVIEW_LENGTH)
  }
  return ''
}

function summarize(chat: Chat): ChatSummary {
  return {
    id: chat.id,
    title: chat.title,
    createdAt: chat.createdAt,
    updatedAt: chat.updatedAt,
    pinned: chat.pinned,
    preview: previewOf(chat.messages),
    messageCount: chat.messages.length,
    busy: busy.has(chat.id),
    awaitingApproval: awaiting.has(chat.id),
    ...(chat.parentChatId ? { parentChatId: chat.parentChatId } : {}),
    ...(chat.branchLabel ? { branchLabel: chat.branchLabel } : {})
  }
}

function listSummaries(): ChatSummary[] {
  return [...chats.values()]
    .map(summarize)
    .sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.updatedAt - a.updatedAt)
}

/** Throttled: the first change goes out at once, a burst ends with one trailing update. */
function emitList(): void {
  if (listTimer) return
  const wait = LIST_THROTTLE_MS - (Date.now() - lastListEmit)
  const fire = () => {
    listTimer = null
    lastListEmit = Date.now()
    listChanged.emit(listSummaries())
  }
  if (wait <= 0) fire()
  else listTimer = setTimeout(fire, wait)
}

/** Record a change: `activity` moves the chat to the top of the sidebar. */
function touch(chat: Chat, activity: boolean): void {
  if (activity) chat.updatedAt = Date.now()
  scheduleSave(chat.id)
  emitList()
}

// Folders

function normalizeFolder(p: string): string {
  const abs = resolve(p)
  // one spelling per drive so the sidebar and prompts look consistent
  return process.platform === 'win32' && /^[a-z]:/.test(abs) ? abs[0].toUpperCase() + abs.slice(1) : abs
}

/** Comparison key: case-insensitive on Windows and macOS, like their file systems. */
function folderKey(p: string): string {
  return pathKey(normalizeFolder(p))
}

/** Validate the input and return the normalized path; existence is checked separately. */
function resolveFolder(input: unknown): string {
  if (typeof input !== 'string' || !input || input.length > 4096 || input.includes('\0')) {
    throw new Error('Invalid folder path')
  }
  if (!isAbsolute(input)) throw new Error(`Folder paths must be absolute: ${input}`)
  const p = normalizeFolder(input)
  // userData holds the API keys and every chat; the AI never gets it as a workspace
  if (isInside(p, paths.root)) throw new Error("Relay's own data folder can't be added as a workspace folder")
  return p
}

function mergeFolders(existing: string[], added: string[]): string[] {
  const seen = new Set(existing.map(folderKey))
  const out = [...existing]
  for (const f of added) {
    const k = folderKey(f)
    if (seen.has(k)) continue
    seen.add(k)
    out.push(f)
  }
  return out
}

/**
 * For create(): folders that vanished since they were remembered, or that do
 * not answer quickly (an offline network drive), are skipped, not fatal.
 */
async function foldersForNewChat(input: unknown): Promise<string[]> {
  if (!Array.isArray(input)) return []
  const checked = await Promise.all(
    input.map(async (raw): Promise<string | null> => {
      let timer: NodeJS.Timeout | undefined
      try {
        const p = resolveFolder(raw)
        const slow = new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error(`no answer within ${FOLDER_CHECK_MS / 1000} s: ${p}`)), FOLDER_CHECK_MS)
        })
        if ((await Promise.race([fs.stat(p), slow])).isDirectory()) return p
        console.warn(`[chats] not a folder, skipped: ${p}`)
      } catch (err) {
        console.warn(`[chats] folder skipped for new chat: ${asError(err).message}`)
      } finally {
        clearTimeout(timer)
      }
      return null
    })
  )
  return mergeFolders([], checked.filter((p): p is string => p !== null))
}

async function assertDirectory(p: string): Promise<void> {
  let isDir: boolean
  try {
    isDir = (await fs.stat(p)).isDirectory()
  } catch {
    throw new Error(`Folder not found: ${p}`)
  }
  if (!isDir) throw new Error(`Not a folder: ${p}`)
}

// Patch validation

function optionalText(v: unknown, field: string, max: number): string | undefined {
  if (v === null || v === '') return undefined
  if (typeof v !== 'string' || v.length > max) throw new Error(`Invalid ${field}`)
  return v
}

function validatePatch(patch: unknown): Partial<Chat> {
  if (!isObj(patch)) throw new Error('Invalid chat update')
  const p = patch as ChatPatch & Loose
  const out: Partial<Chat> = {}
  if (p.title !== undefined) {
    if (typeof p.title !== 'string') throw new Error('The title must be text')
    out.title = p.title.replace(/\s+/g, ' ').trim().slice(0, TITLE_MAX) || DEFAULT_TITLE
  }
  if (p.pinned !== undefined) {
    if (typeof p.pinned !== 'boolean') throw new Error('Pinned must be true or false')
    out.pinned = p.pinned
  }
  if (p.providerId !== undefined) out.providerId = optionalText(p.providerId, 'provider id', 256)
  if (p.modelId !== undefined) out.modelId = optionalText(p.modelId, 'model id', 256)
  if (p.partnerProviderId !== undefined) out.partnerProviderId = optionalText(p.partnerProviderId, 'partner provider id', 256)
  if (p.partnerModelId !== undefined) out.partnerModelId = optionalText(p.partnerModelId, 'partner model id', 256)
  if (p.permissionMode !== undefined) {
    if (!isMode(p.permissionMode)) throw new Error(`Unknown permission mode: ${String(p.permissionMode)}`)
    out.permissionMode = p.permissionMode
  }
  return out
}

export const chatStore: ChatStore = {
  async load() {
    await fs.mkdir(paths.chatsDir, { recursive: true })
    const names = await fs.readdir(paths.chatsDir)
    // temp files of writes that were cut off (older versions named them <id>.json.<pid>.tmp)
    await Promise.all(
      names.filter((n) => n.endsWith('.tmp')).map((n) => fs.rm(join(paths.chatsDir, n), { force: true }).catch(() => {}))
    )
    const ids = names
      .filter((name) => name.endsWith('.json'))
      .map((name) => name.slice(0, -'.json'.length))
      .filter(isValidId)
    for (let i = 0; i < ids.length; i += LOAD_BATCH) {
      const loaded = await Promise.all(
        ids.slice(i, i + LOAD_BATCH).map(async (id) => {
          let raw: unknown
          try {
            // a file that is not JSON is moved aside as <id>.json.corrupt-<time>
            raw = await readJson<unknown>(paths.chat(id), null)
          } catch (err) {
            // locked or unreadable right now: left as is, so it loads again next time
            console.error(`[chats] could not read ${id}.json; skipped for this session`, err)
            return null
          }
          if (raw === null) return null
          const chat = migrate(raw, id)
          if (!chat) console.error(`[chats] skipped ${id}.json: it does not contain a chat`)
          return chat
        })
      )
      for (const chat of loaded) {
        if (chat && !removed.has(chat.id)) chats.set(chat.id, chat)
      }
    }
    emitList()
  },

  list() {
    return listSummaries()
  },

  get(id) {
    return (typeof id === 'string' && chats.get(id)) || null
  },

  async create(init) {
    const opts: Loose = isObj(init) ? init : {}
    const folders = await foldersForNewChat(opts.folders)
    const now = Date.now()
    // Branch metadata: a chat may be spawned as a child of another so the
    // sidebar can render the tree and tools can walk up/down the chain.
    const parentChatId = optStr(opts.parentChatId)
    const branchFromMessageId = optStr(opts.branchFromMessageId)
    const branchLabel = optStr(opts.branchLabel)
    const title = optStr(opts.title) || DEFAULT_TITLE
    const chat: Chat = {
      id: randomUUID(),
      title,
      createdAt: now,
      updatedAt: now,
      pinned: false,
      providerId: optStr(opts.providerId),
      modelId: optStr(opts.modelId),
      permissionMode: defaultMode(),
      folders,
      attachments: [],
      messages: [],
      alwaysAllow: [],
      todos: [],
      ...(parentChatId && chats.has(parentChatId) ? { parentChatId } : {}),
      ...(branchFromMessageId ? { branchFromMessageId } : {}),
      ...(branchLabel ? { branchLabel: branchLabel.slice(0, 120) } : {}),
      schemaVersion: 1
    }
    chats.set(chat.id, chat)
    persist(chat.id).catch((err) => console.error(`[chats] could not save new chat ${chat.id}`, err))
    emitList()
    return chat
  },

  update(id, patch) {
    const chat = must(id)
    const changes = validatePatch(patch)
    Object.assign(chat, changes)
    // renaming, pinning or switching model is not activity; the sidebar order stays put
    touch(chat, false)
    return chat
  },

  forgetProvider(providerId) {
    for (const chat of chats.values()) {
      if (removed.has(chat.id)) continue
      let changed = false
      if (chat.providerId === providerId) {
        // the model id belongs to that provider, so it goes too; the next send picks the default model
        delete chat.providerId
        delete chat.modelId
        changed = true
      }
      if (chat.partnerProviderId === providerId) {
        delete chat.partnerProviderId
        delete chat.partnerModelId
        changed = true
      }
      if (changed) touch(chat, false)
    }
  },

  save(chat) {
    if (!isObj(chat) || typeof chat.id !== 'string') throw new Error('Invalid chat')
    safeId(chat.id)
    if (removed.has(chat.id)) return
    chats.set(chat.id, chat)
    touch(chat, true)
  },

  async flush(id) {
    if (removed.has(id)) return
    must(id)
    // Only write when something changed (unsaved changes, including a failed
    // write, or a run that is still mutating the chat): on quit this is called for every chat.
    if (dirty.has(id) || pendingSaves.has(id) || busy.has(id)) {
      await persist(id)
      return
    }
    await writes.get(id)
  },

  flushSync() {
    for (const id of new Set([...dirty, ...pendingSaves.keys(), ...busy])) {
      const chat = chats.get(id)
      if (!chat || removed.has(id)) continue
      cancelPendingSave(id)
      try {
        writeJsonSync(paths.chat(id), chat)
        dirty.delete(id)
      } catch (err) {
        console.error(`[chats] could not save chat ${id}`, err)
      }
    }
  },

  async remove(id) {
    must(id)
    removed.add(id)
    cancelPendingSave(id)
    dirty.delete(id)
    failures.delete(id)
    await writes.get(id)?.catch(() => {})
    try {
      await fs.rm(paths.chat(id), { force: true, maxRetries: 5, retryDelay: 50 })
    } catch (err) {
      console.error(`[chats] could not delete chat file ${id}`, err)
      removed.delete(id)
      if (chats.has(id)) scheduleSave(id)
      throw new Error('Could not delete this chat. Another program may be using its file; try again.')
    }
    chats.delete(id)
    busy.delete(id)
    awaiting.delete(id)
    emitList()
    const cleanup = await Promise.allSettled([removeStore(id), scratchpad.destroy(id)])
    for (const r of cleanup) {
      if (r.status === 'rejected') console.error(`[chats] leftover files for removed chat ${id}`, r.reason)
    }
  },

  truncate(id, fromMessageId) {
    const chat = must(id)
    const index = chat.messages.findIndex((m) => m.id === fromMessageId)
    if (index < 0) throw new Error('Message not found')
    chat.messages = chat.messages.slice(0, index)
    touch(chat, true)
    historyCut.emit(chat.id)
    return chat
  },

  onHistoryCut(cb) {
    return historyCut.on(cb)
  },

  async addFolders(id, list) {
    must(id)
    if (!Array.isArray(list)) throw new Error('Invalid folder list')
    // all or nothing: a bad path is reported instead of being dropped silently
    const folders = list.map(resolveFolder)
    await Promise.all(folders.map(assertDirectory))
    const chat = must(id)
    const next = mergeFolders(chat.folders, folders)
    if (next.length !== chat.folders.length) {
      chat.folders = next
      touch(chat, true)
    }
    return chat
  },

  removeFolder(id, folder) {
    const chat = must(id)
    if (typeof folder !== 'string' || !folder) throw new Error('Invalid folder path')
    const k = folderKey(folder)
    const next = chat.folders.filter((f) => folderKey(f) !== k)
    if (next.length !== chat.folders.length) {
      chat.folders = next
      touch(chat, true)
    }
    return chat
  },

  async addAttachments(id, list) {
    must(id)
    if (!Array.isArray(list)) throw new Error('Invalid file list')
    if (list.length === 0) return []
    const results = await Promise.allSettled(list.map((p) => copyIntoStore(id, p)))
    const added = results.flatMap((r) => (r.status === 'fulfilled' ? [r.value] : []))
    const failed = results.find((r): r is PromiseRejectedResult => r.status === 'rejected')
    const chat = chats.get(id)
    if (failed || !chat || removed.has(id)) {
      // all or nothing, so the composer never shows half of what the user picked
      await Promise.allSettled(added.map((a) => removeStoredCopy(id, a)))
      if (!chat || removed.has(id)) {
        await removeStore(id).catch(() => {})
        throw new Error('Chat not found')
      }
      throw asError(failed?.reason)
    }
    chat.attachments.push(...added)
    touch(chat, true)
    return added
  },

  async addAttachmentData(id, name, mediaType, base64) {
    must(id)
    const att = await writeDataIntoStore(id, name, mediaType, base64)
    const chat = chats.get(id)
    if (!chat || removed.has(id)) {
      await removeStore(id).catch(() => {})
      throw new Error('Chat not found')
    }
    chat.attachments.push(att)
    touch(chat, true)
    return att
  },

  async removeAttachment(id, attachmentId) {
    const chat = must(id)
    const att = chat.attachments.find((a) => a.id === attachmentId)
    if (!att) return chat
    // a sent message replays its attachments on every later turn, so keep those
    if (chat.messages.some((m) => m.role === 'user' && m.attachmentIds.includes(attachmentId))) return chat
    chat.attachments = chat.attachments.filter((a) => a.id !== attachmentId)
    touch(chat, false)
    await removeStoredCopy(id, att).catch((err) => console.error(`[chats] could not delete attachment ${att.path}`, err))
    return chat
  },

  async attachmentPreview(id, attachmentId) {
    const att = must(id).attachments.find((a) => a.id === attachmentId)
    return att ? previewDataUrl(att) : null
  },

  setBusy(id, value) {
    const was = busy.has(id)
    const wasWaiting = awaiting.has(id)
    // a run can finish after its chat was deleted; that is not an error
    if (value && chats.has(id)) busy.add(id)
    else {
      busy.delete(id)
      awaiting.delete(id)
    }
    if (was !== busy.has(id) || wasWaiting !== awaiting.has(id)) emitList()
  },

  setAwaitingApproval(id, waiting) {
    const was = awaiting.has(id)
    if (waiting && busy.has(id)) awaiting.add(id)
    else awaiting.delete(id)
    if (was !== awaiting.has(id)) emitList()
  },

  onListChanged(cb) {
    return listChanged.on(cb)
  }
}
