// Global renderer state. Components read slices with selectors:
//   const chats = useApp((s) => s.chats)
// and call actions directly: useApp.getState().selectChat(id)
//
// Main is the source of truth for chats/settings/providers; this store mirrors
// it and applies pushed events (agent snapshots, list changes).

import { create } from 'zustand'
import type {
  AppSettings,
  ApprovalDecision,
  Attachment,
  Chat,
  ChatPatch,
  ChatSummary,
  CollabLane,
  DeepPartial,
  ID,
  KeyingProgress,
  ModelInfo,
  PermissionMode,
  ProviderConfig,
  ProviderDefinitionInfo,
  ProviderPreset,
  ProviderUpsert,
  ScratchFile,
  UIMessage,
  WindowState,
  Workflow
} from '@shared/types'
import { api } from '../lib/bridge'
import { afterFirstPrompt, declined } from '../lib/decline'
import { clearDrafts as clearScratchDrafts } from '../components/scratchpad/model'

export type SettingsTab = 'providers' | 'appearance' | 'agent' | 'skills' | 'mcp' | 'about'

export interface Notice {
  id: string
  chatId?: ID
  level: 'info' | 'warn' | 'error'
  text: string
}

export interface Draft {
  text: string
  /** Attachments added in the composer but not yet sent. */
  attachments: Attachment[]
}

export interface QueuedPrompt {
  id: string
  text: string
  attachments: Attachment[]
  skills?: string[]
  queuedAt: number
  /** /timer: epoch ms before which the prompt is held; cleared when it comes due. */
  sendAt?: number
}

export interface ModelChoice {
  providerId: ID
  modelId: string
}

interface AppState {
  ready: boolean
  settings: AppSettings | null
  windowState: WindowState
  definitions: ProviderDefinitionInfo[]
  presets: ProviderPreset[]
  providers: ProviderConfig[]
  chats: ChatSummary[]
  activeChatId: ID | null
  activeChat: Chat | null
  busy: Record<ID, boolean>
  /** Keyed by assistant-message/run id so lanes and stale cleanup cannot overwrite each other. */
  keyingProgress: Record<ID, KeyingProgress & { chatId: ID }>
  /** Chats whose run is paused on a tool call that needs the user's approval. */
  awaiting: Record<ID, boolean>
  drafts: Record<ID | '__new__', Draft>
  /** Messages the user sent while the AI was still working. Each queued item
   *  is sent automatically the moment the current run finishes. */
  queued: Record<ID, QueuedPrompt[]>
  scratchFiles: Record<ID, ScratchFile[]>
  workflows: Workflow[]
  notices: Notice[]
  search: string
  settingsOpen: boolean
  settingsTab: SettingsTab
  /** Specific-models sub-view inside Settings. Takes over the tab column. */
  modelPromptsOpen: boolean

  init(): Promise<void>

  // chats
  selectChat(id: ID | null): Promise<void>
  newChat(): void
  /** Returns the active chat, creating one first if none is selected. */
  ensureChat(): Promise<Chat>
  updateChat(id: ID, patch: ChatPatch): Promise<void>
  removeChat(id: ID): Promise<void>
  /** Collapse the chat into one synthetic summary message. Refuses while busy. */
  compactChat(id: ID): Promise<void>
  setSearch(q: string): void

  // composer
  setDraftText(text: string): void
  addFolders(): Promise<void>
  addFolderPaths(paths: string[]): Promise<void>
  removeFolder(path: string): Promise<void>
  pickAttachments(): Promise<void>
  addAttachmentPaths(paths: string[]): Promise<void>
  addAttachmentData(name: string, mediaType: string, base64: string): Promise<void>
  removeDraftAttachment(id: ID): Promise<void>
  /** skills: names of skills the user invoked with /name at the start of the message.
   *  sendAt (/timer): hold the draft in the queue until that time. */
  send(opts?: { skills?: string[]; sendAt?: number }): Promise<void>
  /** Sends a fixed message in the active chat without touching the draft (the "Continue." button). */
  sendText(text: string): Promise<void>
  /** `/partner <model>`: send `text` in the active chat directed at one collaboration lane. */
  sendToLane(text: string, lane: CollabLane): Promise<void>
  /** Remove a queued prompt that hasn't been sent yet. */
  removeQueued(chatId: ID, queuedId: string): void
  stop(): Promise<void>
  regenerate(): Promise<void>
  editAndResend(messageId: ID, text: string): Promise<void>
  respondApproval(toolCallId: string, decision: ApprovalDecision, feedback?: string): Promise<void>
  setModel(choice: ModelChoice): Promise<void>
  /** The chat's optional second "partner" model. null clears it (collaboration off). */
  setPartnerModel(choice: ModelChoice | null): Promise<void>
  /** `/btw`: open a linked "aside" chat off the active one and optionally send `text` in it. */
  startAside(text: string): Promise<void>
  setPermissionMode(mode: PermissionMode): Promise<void>

  // providers
  upsertProvider(input: ProviderUpsert): Promise<ProviderConfig>
  removeProvider(id: ID): Promise<void>
  refreshModels(id: ID): Promise<ModelInfo[]>

  // settings & ui
  updateSettings(patch: DeepPartial<AppSettings>): Promise<void>
  openSettings(tab?: SettingsTab): void
  closeSettings(): void
  openModelPrompts(): void
  closeModelPrompts(): void
  toggleSidebar(): void
  toggleScratchpad(): void
  pushNotice(n: Omit<Notice, 'id'>): void
  dismissNotice(id: string): void

  // scratchpad
  refreshScratchpad(chatId?: ID): Promise<void>
}

const NEW = '__new__' as const
const emptyDraft = (): Draft => ({ text: '', attachments: [] })
let noticeSeq = 0

function upsertMessage(chat: Chat, msg: UIMessage): Chat {
  const i = chat.messages.findIndex((m) => m.id === msg.id)
  const messages = i === -1 ? [...chat.messages, msg] : chat.messages.map((m, j) => (j === i ? msg : m))
  return { ...chat, messages, updatedAt: Date.now() }
}

const waitsForApproval = (m: UIMessage): boolean =>
  m.role === 'assistant' && m.blocks.some((b) => b.type === 'tool' && b.status === 'awaiting_approval')

function without<T>(rec: Record<ID, T>, id: ID): Record<ID, T> {
  if (!(id in rec)) return rec
  const next = { ...rec }
  delete next[id]
  return next
}

// init() subscribes to main-process events, so it runs once per store whoever calls it (StrictMode's
// double effects, a Fast Refresh of App.tsx); a failed start may be retried
let initRun: Promise<void> | null = null
let subscribed = false

// Auto-continue tracking: at most one automatic retry per chat per user turn,
// so a provider that keeps 5xx-ing cannot send the retry prompt forever.
const autoContinuedThisTurn = new Set<ID>()
/** Automatic "Continue." sends after declines in a row, per chat; the user's own send resets it. */
const declineStreak = new Map<ID, number>()

/**
 * Errors that will not benefit from a "Continue." prompt: the model is unreachable,
 * the key is bad, the quota is gone, the chat is simply too long. Everything else
 * (overloaded, server 5xx, timeout, network, truncated stream, cancelled) is a
 * transient failure a retry can clear.
 */
function isRecoverableError(text: string): boolean {
  const t = (text ?? '').toLowerCase()
  if (!t) return false
  const stops = [
    'api key',
    'no access to this model',
    'reached its spend limit',
    'out of credits',
    'conversation is too long',
    'could not find the model',
    'turn it on'
  ]
  if (stops.some((s) => t.includes(s))) return false
  const signals = [
    'provider had a problem',
    'provider is overloaded',
    'provider stopped responding',
    'provider sent a truncated',
    'provider sent malformed',
    'provider cancelled',
    'could not reach the provider',
    'rate limit'
  ]
  return signals.some((s) => t.includes(s))
}

/** Resolve the model a chat should use: chat → settings default → first enabled provider. */
export function resolveModel(
  chat: Chat | null,
  settings: AppSettings | null,
  providers: ProviderConfig[]
): ModelChoice | null {
  const enabled = providers.filter((p) => p.enabled)
  const valid = (pid?: ID, mid?: string) => {
    const p = enabled.find((x) => x.id === pid)
    return p && mid ? { providerId: p.id, modelId: mid } : null
  }
  return (
    valid(chat?.providerId, chat?.modelId) ??
    valid(settings?.defaultProviderId, settings?.defaultModelId) ??
    (enabled[0] && enabled[0].models[0] ? { providerId: enabled[0].id, modelId: enabled[0].models[0].id } : null)
  )
}

export const useApp = create<AppState>((set, get) => {
  const draftKey = () => get().activeChatId ?? NEW
  const getDraft = () => get().drafts[draftKey()] ?? emptyDraft()
  const setDraft = (d: Partial<Draft>, key: ID = draftKey()) =>
    set((s) => ({ drafts: { ...s.drafts, [key]: { ...(s.drafts[key] ?? emptyDraft()), ...d } } }))
  // keyed by the chat the files went to: the user may have switched chats while they were copied
  const addDraftAttachments = (chatId: ID, added: Attachment[]) =>
    set((s) => {
      const d = s.drafts[chatId] ?? emptyDraft()
      return { drafts: { ...s.drafts, [chatId]: { ...d, attachments: [...d.attachments, ...added] } } }
    })

  /** Renderer state that belongs to chats which no longer exist. */
  const forgetChats = (ids: ID[]) => {
    if (ids.length === 0) return
    for (const id of ids) clearScratchDrafts(id)
    set((s) => {
      let { drafts, scratchFiles, awaiting, queued } = s
      for (const id of ids) {
        drafts = without(drafts, id)
        scratchFiles = without(scratchFiles, id)
        awaiting = without(awaiting, id)
        queued = without(queued, id)
      }
      const keyingProgress = Object.fromEntries(Object.entries(s.keyingProgress).filter(([, progress]) => !ids.includes(progress.chatId)))
      return { drafts, scratchFiles, awaiting, queued, keyingProgress }
    })
  }

  // one chat creation at a time, so a folder drop and Enter in quick succession land in the same chat
  let creating: Promise<Chat> | null = null
  const createChat = async (): Promise<Chat> => {
    const { settings, providers } = get()
    const model = resolveModel(null, settings, providers)
    const chat = await api.chats.create({
      providerId: model?.providerId,
      modelId: model?.modelId,
      folders: settings?.defaultFolders ?? []
    })
    // carry the "new chat" draft over to the real chat
    set((s) => {
      const { [NEW]: pending, ...rest } = s.drafts
      // the user may have opened another chat while this one was created
      const open = s.activeChatId === null
      return {
        ...(open ? { activeChatId: chat.id, activeChat: chat } : {}),
        drafts: { ...rest, [chat.id]: pending ?? emptyDraft() }
      }
    })
    void get().refreshScratchpad(chat.id)
    return chat
  }

  /**
   * Points the chat at the model the picker shows when they differ (its own provider was removed or
   * turned off), so main runs that model instead of refusing. False when no provider is set up.
   */
  const syncModel = async (chat: Chat): Promise<boolean> => {
    const model = resolveModel(chat, get().settings, get().providers)
    if (!model) {
      get().pushNotice({ level: 'warn', text: 'Add an AI provider first. Opening Settings.' })
      get().openSettings('providers')
      return false
    }
    if (model.providerId !== chat.providerId || model.modelId !== chat.modelId) {
      const updated = await api.chats.update(chat.id, { providerId: model.providerId, modelId: model.modelId })
      if (get().activeChatId === chat.id) set({ activeChat: updated })
    }
    return true
  }

  /** Starts a run with this input. Throws when main refused to start it. */
  const startRun = async (chatId: ID, text: string, attachments: Attachment[], skills: string[] = [], lane?: CollabLane) => {
    // A user turn resets the auto-continue allowance for this chat.
    autoContinuedThisTurn.delete(chatId)
    set((s) => ({ busy: { ...s.busy, [chatId]: true } }))
    try {
      await api.agent.send(chatId, { text, attachmentIds: attachments.map((a) => a.id), ...(skills.length ? { skills } : {}), ...(lane ? { lane } : {}) })
    } catch (err) {
      set((s) => ({ busy: { ...s.busy, [chatId]: false } }))
      throw err
    }
    // the run is going; a failed refresh only means the next snapshot fills the view in
    const fresh = await api.chats.get(chatId).catch(() => null)
    if (fresh && get().activeChatId === chatId) {
      // keep any assistant snapshot that streamed in while we were fetching
      const live = get().activeChat
      const merged = live?.id === chatId ? fresh.messages.reduce((c, m) => upsertMessage(c, m), live) : fresh
      set({ activeChat: { ...fresh, messages: merged.messages } })
    }
  }

  /**
   * After a run ends, pop the oldest queued prompt (user typed while the AI was
   * working) and start a run with it. Returns true when it fired. Short delay
   * so the "run ended" status event resolves before the next run starts.
   */
  const drainQueuedPrompt = (chatId: ID): boolean => {
    const list = get().queued[chatId]
    // timed prompts wait for their timer, which clears sendAt and drains again
    const next = list?.find((q) => !q.sendAt)
    if (!list || !next) return false
    set((s) => ({
      queued: { ...s.queued, [chatId]: list.filter((q) => q !== next) }
    }))
    // reset auto-continue counter since this is a fresh user turn
    autoContinuedThisTurn.delete(chatId)
    setTimeout(() => {
      if (get().busy[chatId]) return
      void startRun(chatId, next.text, next.attachments, next.skills).catch(() => {
        // startRun shows its own notice; drop the prompt rather than keeping it stuck in the queue
      })
    }, 200)
    return true
  }

  /**
   * /timer: re-checks the clock at most every minute (survives sleep and setTimeout's
   * 24.8-day cap), then marks the prompt due and sends it, or leaves it queued behind
   * a running turn. shortcut: timers live in renderer memory and are lost when Relay
   * restarts; persist them in main if that bites.
   */
  const armTimer = (chatId: ID, queuedId: string, sendAt: number): void => {
    const left = sendAt - Date.now()
    if (left > 0) {
      setTimeout(() => armTimer(chatId, queuedId, sendAt), Math.min(left, 60_000))
      return
    }
    // removed by the user, or the chat was deleted
    if (!get().queued[chatId]?.some((q) => q.id === queuedId)) return
    set((s) => ({
      queued: { ...s.queued, [chatId]: (s.queued[chatId] ?? []).map((q) => (q.id === queuedId ? { ...q, sendAt: undefined } : q)) }
    }))
    if (!get().busy[chatId]) drainQueuedPrompt(chatId)
  }

  /**
   * After a run ends, check the latest assistant message. If it is in error
   * state with a recoverable cause and auto-continue is on, send the configured
   * prompt once per user turn so the agent resumes without the user typing it.
   */
  const maybeAutoContinue = async (chatId: ID): Promise<void> => {
    const settings = get().settings
    const auto = settings?.agent.autoContinue
    if (!auto?.enabled && !auto?.onDecline) return

    const chat = await api.chats.get(chatId).catch(() => null)
    if (!chat) return
    const at = chat.messages.length - 1
    const last = chat.messages[at]
    if (!last || last.role !== 'assistant') return

    if (auto.onDecline && declined(last) && afterFirstPrompt(chat, at)) {
      const streak = declineStreak.get(chatId) ?? 0
      const maxContinues = auto.maxContinues ?? 3
      if (streak >= maxContinues) {
        get().pushNotice({ chatId, level: 'warn', text: `The model declined ${streak + 1} times in a row, so auto-continue stopped. Send a message to go on.` })
        return
      }
      declineStreak.set(chatId, streak + 1)
      get().pushNotice({ chatId, level: 'info', text: 'The model declined. Auto-continuing with "Continue."' })
      setTimeout(() => {
        if (get().busy[chatId]) return
        void startRun(chatId, 'Continue.', []).catch(() => {})
      }, 400)
      return
    }

    if (!auto.enabled || autoContinuedThisTurn.has(chatId)) return
    if (last.status !== 'error') return
    if (!isRecoverableError(last.error ?? '')) return

    const promptRaw = auto.prompt
    const prompt = promptRaw && promptRaw.trim() ? promptRaw : 'Continue.'

    autoContinuedThisTurn.add(chatId)
    get().pushNotice({ chatId, level: 'info', text: `Server error — auto-continuing with "${prompt.length > 40 ? prompt.slice(0, 37) + '…' : prompt}"` })
    // Small delay so the user can see the error land before the retry starts.
    setTimeout(() => {
      // The user may have sent their own message or opened another chat meanwhile.
      if (get().busy[chatId]) return
      void startRun(chatId, prompt, []).catch(() => {
        // startRun already shows its own notice; keep the flag set to prevent loops.
      })
    }, 400)
  }

  const subscribe = () => {
    api.settings.onChanged((settings) => set({ settings }))
    api.providers.onChanged((providers) => set({ providers }))
    api.window.onState((windowState) => set({ windowState }))
    api.chats.onListChanged((chats) => {
      const gone = get().chats.filter((c) => !chats.some((x) => x.id === c.id)).map((c) => c.id)
      set((s) => ({
        chats,
        busy: Object.fromEntries(chats.filter((c) => c.busy).map((c) => [c.id, true])),
        // the active chat was deleted elsewhere
        ...(s.activeChatId && !chats.some((c) => c.id === s.activeChatId) ? { activeChatId: null, activeChat: null } : {})
      }))
      forgetChats(gone)
    })
    api.scratchpad.onChanged(({ chatId, files }) =>
      set((s) => ({ scratchFiles: { ...s.scratchFiles, [chatId]: files } }))
    )
    api.workflows.onChanged((workflows) => set({ workflows }))
    api.agent.onEvent((e) => {
      if (e.type === 'message') {
        const chat = get().activeChat
        if (chat && chat.id === e.chatId) set({ activeChat: upsertMessage(chat, e.message) })
        const waiting = waitsForApproval(e.message)
        if (!!get().awaiting[e.chatId] !== waiting) {
          set((s) => ({ awaiting: waiting ? { ...s.awaiting, [e.chatId]: true } : without(s.awaiting, e.chatId) }))
          // a chat in the background would otherwise look like it is still working until someone opens it
          if (waiting && get().activeChatId !== e.chatId) {
            get().pushNotice({ chatId: e.chatId, level: 'info', text: 'Waiting for your approval.' })
          }
        }
      } else if (e.type === 'keying_progress') {
        set((s) => ({ keyingProgress: e.progress.phase === 'clear'
          ? without(s.keyingProgress, e.progress.runId)
          : { ...s.keyingProgress, [e.progress.runId]: { ...e.progress, chatId: e.chatId } }
        }))
      } else if (e.type === 'status') {
        set((s) => ({
          busy: { ...s.busy, [e.chatId]: e.busy },
          awaiting: e.busy ? s.awaiting : without(s.awaiting, e.chatId),
          keyingProgress: e.busy ? s.keyingProgress
            : Object.fromEntries(Object.entries(s.keyingProgress).filter(([, progress]) => progress.chatId !== e.chatId))
        }))
        // re-sync the full chat once a run ends (titles, attachments, persisted state)
        if (!e.busy && get().activeChatId === e.chatId) {
          void api.chats.get(e.chatId).then((c) => c && get().activeChatId === e.chatId && set({ activeChat: c }))
        }
        // Drain the queue (user-typed while busy). Auto-continue takes priority
        // over queue drain so a server failure recovery goes first; otherwise
        // pop the oldest queued item and start a run with it.
        if (!e.busy) {
          const drained = drainQueuedPrompt(e.chatId)
          if (!drained) maybeAutoContinue(e.chatId)
        }
      } else if (e.type === 'notice') {
        get().pushNotice({ chatId: e.chatId, level: e.level, text: e.text })
      }
    })
    // the user clicked the OS notification about a call waiting for approval: show that chat's card
    api.app?.onFocusChat((chatId) => {
      if (typeof chatId !== 'string' || !get().chats.some((c) => c.id === chatId)) return
      // Settings is modal and would hide the card
      get().closeSettings()
      if (get().activeChatId !== chatId) void get().selectChat(chatId)
    })
  }

  const guard = async <T,>(fn: () => Promise<T>): Promise<T | undefined> => {
    try {
      return await fn()
    } catch (err) {
      const raw = err instanceof Error ? err.message : String(err)
      // main's messages arrive wrapped as "Error invoking remote method 'x': Error: ..."
      const text = raw.replace(/^Error invoking remote method '[^']*':\s*/, '').replace(/^(\w*Error):\s*/, '')
      get().pushNotice({ level: 'error', text })
      return undefined
    }
  }

  return {
    ready: false,
    settings: null,
    windowState: {
      maximized: false,
      focused: true,
      fullscreen: false,
      material: 'none',
      glassSupported: false,
      cornerRadius: 8,
      reducedTransparency: false,
      onBattery: false,
      platform: api.platform
    },
    definitions: [],
    presets: [],
    providers: [],
    chats: [],
    activeChatId: null,
    activeChat: null,
    busy: {},
    keyingProgress: {},
    awaiting: {},
    drafts: {},
    queued: {},
    scratchFiles: {},
    workflows: [],
    notices: [],
    search: '',
    settingsOpen: false,
    settingsTab: 'providers',
    modelPromptsOpen: false,

    init() {
      initRun ??= (async () => {
        const [settings, definitions, presets, providers, chats, windowState, workflows] = await Promise.all([
          api.settings.get(),
          api.providers.definitions(),
          api.providers.presets(),
          api.providers.list(),
          api.chats.list(),
          api.window.getState(),
          api.workflows.list().catch(() => [] as Workflow[])
        ])
        set({ settings, definitions, presets, providers, chats, windowState, workflows, ready: true })

        if (!subscribed) {
          subscribed = true
          subscribe()
        }

        const first = chats[0]
        if (first) await get().selectChat(first.id)
      })().catch((err: unknown) => {
        initRun = null
        throw err
      })
      return initRun
    },

    async selectChat(id) {
      if (id === null) {
        set({ activeChatId: null, activeChat: null })
        return
      }
      set({ activeChatId: id })
      const chat = await api.chats.get(id)
      if (get().activeChatId !== id) return
      set({ activeChat: chat })
      void get().refreshScratchpad(id)
    },

    newChat() {
      // the "new chat" draft stays: text typed there survives a look at another chat
      set({ activeChatId: null, activeChat: null })
    },

    async ensureChat() {
      const { activeChatId, activeChat } = get()
      if (activeChatId) {
        if (activeChat?.id === activeChatId) return activeChat
        // selectChat has not loaded it yet; never fall back to the chat that was open before
        const chat = await api.chats.get(activeChatId)
        if (!chat) throw new Error('This chat no longer exists.')
        return chat
      }
      creating ??= createChat().finally(() => {
        creating = null
      })
      return creating
    },

    async updateChat(id, patch) {
      await guard(async () => {
        const chat = await api.chats.update(id, patch)
        if (get().activeChatId === id) set({ activeChat: chat })
      })
    },

    async removeChat(id) {
      await guard(async () => {
        await api.chats.remove(id)
        if (get().activeChatId === id) set({ activeChatId: null, activeChat: null })
        set((s) => ({ chats: s.chats.filter((c) => c.id !== id) }))
        forgetChats([id])
      })
    },

    async compactChat(id) {
      if (get().busy[id]) {
        get().pushNotice({ chatId: id, level: 'warn', text: 'Stop the current reply before compacting.' })
        return
      }
      await guard(async () => {
        const { chat, beforePercent, afterPercent } = await api.chats.compact(id)
        if (get().activeChatId === id) set({ activeChat: chat })
        get().pushNotice({
          chatId: id,
          level: 'info',
          text: `Compacted conversation (context ~${beforePercent}% → ~${afterPercent}%).`
        })
      })
    },

    setSearch(search) {
      set({ search })
    },

    setDraftText(text) {
      setDraft({ text })
    },

    async addFolders() {
      const paths = await api.workspace.pickFolders()
      if (paths.length) await get().addFolderPaths(paths)
    },

    async addFolderPaths(paths) {
      await guard(async () => {
        const chat = await get().ensureChat()
        const updated = await api.workspace.addFolders(chat.id, paths)
        // checking a slow path can take a while; the user may be in another chat by now
        if (get().activeChatId === chat.id) set({ activeChat: updated })
      })
    },

    async removeFolder(path) {
      const id = get().activeChatId
      if (!id) return
      await guard(async () => {
        const updated = await api.workspace.removeFolder(id, path)
        if (get().activeChatId === id) set({ activeChat: updated })
      })
    },

    async pickAttachments() {
      const files = await api.workspace.pickFiles()
      if (files.length) await get().addAttachmentPaths(files.map((f) => f.path))
    },

    async addAttachmentPaths(paths) {
      await guard(async () => {
        const chat = await get().ensureChat()
        const added = await api.workspace.addAttachments(chat.id, paths)
        addDraftAttachments(chat.id, added)
        const fresh = await api.chats.get(chat.id)
        if (fresh && get().activeChatId === chat.id) set({ activeChat: fresh })
      })
    },

    async addAttachmentData(name, mediaType, base64) {
      await guard(async () => {
        const chat = await get().ensureChat()
        const att = await api.workspace.addAttachmentData(chat.id, name, mediaType, base64)
        addDraftAttachments(chat.id, [att])
        // same as addAttachmentPaths: keep activeChat.attachments in step with main
        const fresh = await api.chats.get(chat.id)
        if (fresh && get().activeChatId === chat.id) set({ activeChat: fresh })
      })
    },

    async removeDraftAttachment(attachmentId) {
      const id = get().activeChatId
      setDraft({ attachments: getDraft().attachments.filter((a) => a.id !== attachmentId) })
      if (!id) return
      await guard(async () => {
        const updated = await api.workspace.removeAttachment(id, attachmentId)
        if (get().activeChatId === id) set({ activeChat: updated })
      })
    },

    async send(opts) {
      const draft = getDraft()
      const text = draft.text.trim()
      if (!text && draft.attachments.length === 0) return
      const { settings, providers } = get()
      if (!resolveModel(get().activeChat, settings, providers)) {
        get().pushNotice({ level: 'warn', text: 'Add an AI provider first. Opening Settings.' })
        get().openSettings('providers')
        return
      }
      await guard(async () => {
        const chat = await get().ensureChat()
        if (!(await syncModel(chat))) return
        declineStreak.delete(chat.id)
        // Queueing: if the AI is still working, stash the message and clear the
        // draft so the user can type another one. drainQueue() in the status
        // handler will send it when busy goes back to false.
        const isBusy = !!get().busy[chat.id]
        if (isBusy || opts?.sendAt) {
          const item: QueuedPrompt = {
            id: `q_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
            text,
            attachments: draft.attachments,
            ...(opts?.skills?.length ? { skills: opts.skills } : {}),
            queuedAt: Date.now(),
            ...(opts?.sendAt ? { sendAt: opts.sendAt } : {})
          }
          set((s) => ({
            queued: { ...s.queued, [chat.id]: [...(s.queued[chat.id] ?? []), item] }
          }))
          setDraft({ text: '', attachments: [] }, chat.id)
          if (item.sendAt) armTimer(chat.id, item.id, item.sendAt)
          return
        }
        setDraft({ text: '', attachments: [] }, chat.id)
        try {
          await startRun(chat.id, text, draft.attachments, opts?.skills)
        } catch (err) {
          // the run never started: give the text back
          setDraft({ text: draft.text, attachments: draft.attachments }, chat.id)
          throw err
        }
      })
    },

    removeQueued(chatId, queuedId) {
      set((s) => {
        const list = s.queued[chatId]
        if (!list) return s
        const next = list.filter((q) => q.id !== queuedId)
        if (next.length === list.length) return s
        return { queued: { ...s.queued, [chatId]: next } }
      })
    },

    async sendText(text) {
      const chat = get().activeChat
      if (!chat || chat.id !== get().activeChatId || get().busy[chat.id]) return
      declineStreak.delete(chat.id)
      await guard(async () => {
        if (await syncModel(chat)) await startRun(chat.id, text, [])
      })
    },

    async sendToLane(text, lane) {
      const chat = get().activeChat
      if (!chat || chat.id !== get().activeChatId || get().busy[chat.id]) return
      declineStreak.delete(chat.id)
      await guard(async () => {
        if (await syncModel(chat)) await startRun(chat.id, text, [], [], lane)
      })
    },

    async stop() {
      const id = get().activeChatId
      if (id) await guard(() => api.agent.stop(id))
    },

    async regenerate() {
      const id = get().activeChatId
      const chat = get().activeChat
      if (!id || chat?.id !== id) return
      await guard(async () => {
        if (!(await syncModel(chat))) return
        set((s) => ({ busy: { ...s.busy, [id]: true } }))
        try {
          await api.agent.regenerate(id)
        } catch (err) {
          set((s) => ({ busy: { ...s.busy, [id]: false } }))
          throw err
        }
        const fresh = await api.chats.get(id)
        if (fresh && get().activeChatId === id) set({ activeChat: fresh })
      })
    },

    async editAndResend(messageId, text) {
      const id = get().activeChatId
      const before = get().activeChat
      if (!id || before?.id !== id || get().busy[id]) return
      await guard(async () => {
        // the edited message keeps its attachments; truncate leaves them in chat.attachments
        const original = before.messages.find((m) => m.id === messageId)
        const kept =
          original?.role === 'user'
            ? original.attachmentIds
                .map((aid) => before.attachments.find((a) => a.id === aid))
                .filter((a): a is Attachment => !!a)
            : []
        // truncating cannot be undone, so make sure the run can start first
        if (!(await syncModel(before))) return
        const chat = await api.chats.truncate(id, messageId)
        if (get().activeChatId === id) set({ activeChat: chat })
        // sent as given: the composer's own draft is left alone
        try {
          await startRun(id, text, kept)
        } catch (err) {
          // nothing was sent; hand the edited text to the composer unless it holds a draft of its own
          const draft = get().drafts[id]
          if (!draft || (!draft.text.trim() && draft.attachments.length === 0)) setDraft({ text, attachments: kept }, id)
          throw err
        }
      })
    },

    async respondApproval(toolCallId, decision, feedback) {
      const id = get().activeChatId
      if (id) await guard(() => api.agent.respondApproval(id, toolCallId, decision, feedback))
    },

    async setModel(choice) {
      const id = get().activeChatId
      if (id) await get().updateChat(id, { providerId: choice.providerId, modelId: choice.modelId })
      // also remember it as the default for new chats
      await get().updateSettings({ defaultProviderId: choice.providerId, defaultModelId: choice.modelId })
    },

    async setPartnerModel(choice) {
      const id = get().activeChatId
      if (!id) return
      // '' clears the partner (see ChatPatch convention); chat-only, no settings default.
      await get().updateChat(
        id,
        choice
          ? { partnerProviderId: choice.providerId, partnerModelId: choice.modelId }
          : { partnerProviderId: '', partnerModelId: '' }
      )
    },

    async startAside(text) {
      const { settings, providers, activeChat } = get()
      const model = resolveModel(null, settings, providers)
      const chat = await api.chats.create({
        parentChatId: activeChat?.id,
        branchLabel: 'aside',
        title: 'Aside',
        providerId: model?.providerId,
        modelId: model?.modelId,
        folders: activeChat?.folders ?? settings?.defaultFolders ?? []
      })
      set((s) => ({ activeChatId: chat.id, activeChat: chat, drafts: { ...s.drafts, [chat.id]: emptyDraft() } }))
      void get().refreshScratchpad(chat.id)
      const rest = text.trim()
      if (rest) await get().sendText(rest)
    },

    async setPermissionMode(mode) {
      const chat = await guard(() => get().ensureChat())
      if (chat) await get().updateChat(chat.id, { permissionMode: mode })
    },

    async upsertProvider(input) {
      const cfg = await api.providers.upsert(input)
      set({ providers: await api.providers.list() })
      return cfg
    },

    async removeProvider(id) {
      await guard(async () => {
        await api.providers.remove(id)
        set({ providers: await api.providers.list() })
        // main cleared the provider and model of every chat that used it; mirror that on the open chat
        const chatId = get().activeChatId
        if (!chatId || get().activeChat?.providerId !== id) return
        const fresh = await api.chats.get(chatId)
        const live = get().activeChat
        if (fresh && get().activeChatId === chatId && live?.id === chatId) {
          set({ activeChat: { ...live, providerId: fresh.providerId, modelId: fresh.modelId } })
        }
      })
    },

    async refreshModels(id) {
      const models = await api.providers.refreshModels(id)
      set({ providers: await api.providers.list() })
      return models
    },

    async updateSettings(patch) {
      await guard(async () => set({ settings: await api.settings.update(patch) }))
    },

    openSettings(tab) {
      set((s) => ({ settingsOpen: true, settingsTab: tab ?? s.settingsTab, modelPromptsOpen: false }))
    },

    closeSettings() {
      set({ settingsOpen: false, modelPromptsOpen: false })
    },

    openModelPrompts() {
      set({ settingsOpen: true, settingsTab: 'agent', modelPromptsOpen: true })
    },

    closeModelPrompts() {
      set({ modelPromptsOpen: false })
    },

    toggleSidebar() {
      const s = get().settings
      if (s) void get().updateSettings({ sidebarCollapsed: !s.sidebarCollapsed })
    },

    toggleScratchpad() {
      const s = get().settings
      if (s) void get().updateSettings({ scratchpadOpen: !s.scratchpadOpen })
    },

    pushNotice(n) {
      const id = `n${++noticeSeq}`
      set((s) => ({ notices: [...s.notices.slice(-4), { ...n, id }] }))
      setTimeout(() => get().dismissNotice(id), n.level === 'error' ? 9000 : 5000)
    },

    dismissNotice(id) {
      set((s) => ({ notices: s.notices.filter((n) => n.id !== id) }))
    },

    async refreshScratchpad(chatId) {
      const id = chatId ?? get().activeChatId
      if (!id) return
      const files = await guard(() => api.scratchpad.list(id))
      if (files) set((s) => ({ scratchFiles: { ...s.scratchFiles, [id]: files } }))
    }
  }
})

/** Draft for the active chat (or the "new chat" screen). */
export const useDraft = (): Draft => useApp((s) => s.drafts[s.activeChatId ?? NEW]) ?? EMPTY_DRAFT
const EMPTY_DRAFT: Draft = emptyDraft()
