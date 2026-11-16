// Interfaces of the main-process services. Each service lives in its own module
// and exports a singleton implementing one of these; src/main/ipc.ts wires them
// to IPC channels. Keeping the contracts here lets modules be written and
// tested independently.
//
//   settings.ts            export const settingsStore: SettingsStore
//   providers/service.ts   export const providerService: ProviderService
//   chats.ts               export const chatStore: ChatStore
//   scratchpad.ts          export const scratchpad: ScratchpadService
//   agent/runner.ts        export const agentRunner: AgentRunner

import type {
  AgentEvent,
  ApprovalDecision,
  AppSettings,
  Attachment,
  Chat,
  ChatPatch,
  ChatSummary,
  DeepPartial,
  ID,
  ModelInfo,
  ProviderConfig,
  ProviderDefinitionInfo,
  ProviderPreset,
  ProviderUpsert,
  ScratchFile
} from '@shared/types'
import type { ProviderContext, ProviderDefinition } from './providers/types'

export type Listener<T> = (value: T) => void
export type Off = () => void

export interface SettingsStore {
  /** Loads from disk (merging defaults). Call once at startup before get(). */
  load(): Promise<void>
  get(): AppSettings
  update(patch: DeepPartial<AppSettings>): AppSettings
  onChanged(cb: Listener<AppSettings>): Off
}

export interface ProviderService {
  load(): Promise<void>
  definitions(): ProviderDefinitionInfo[]
  presets(): ProviderPreset[]
  list(): ProviderConfig[]
  get(id: ID): ProviderConfig | undefined
  upsert(input: ProviderUpsert): Promise<ProviderConfig>
  remove(id: ID): Promise<void>
  refreshModels(id: ID): Promise<ModelInfo[]>
  test(id: ID): Promise<{ ok: boolean; message: string }>
  /** Resolve the implementation + decrypted key for a configured provider. Throws if missing/disabled. */
  resolve(id: ID): { definition: ProviderDefinition; ctx: ProviderContext }
  onChanged(cb: Listener<ProviderConfig[]>): Off
}

export interface ChatStore {
  load(): Promise<void>
  list(): ChatSummary[]
  get(id: ID): Chat | null
  /** Default folders that are missing or do not answer within a moment are skipped. */
  create(init?: {
    providerId?: ID
    modelId?: string
    folders?: string[]
    parentChatId?: ID
    branchFromMessageId?: ID
    branchLabel?: string
    title?: string
  }): Promise<Chat>
  update(id: ID, patch: ChatPatch): Chat
  /** Clear providerId and modelId on every chat that uses this provider (it was removed). */
  forgetProvider(providerId: ID): void
  /** Replace the whole chat object (used by the agent runner) and schedule a debounced save. */
  save(chat: Chat): void
  /** Persist immediately (awaits disk) when the chat has unsaved changes. */
  flush(id: ID): Promise<void>
  /** Write every chat with unsaved changes synchronously (the OS is ending the session). */
  flushSync(): void
  remove(id: ID): Promise<void>
  truncate(id: ID, fromMessageId: ID): Chat
  /** Fires with the chat id after truncate() cut messages off the end of a chat. */
  onHistoryCut(cb: Listener<ID>): Off
  addFolders(id: ID, paths: string[]): Promise<Chat>
  removeFolder(id: ID, path: string): Chat
  addAttachments(id: ID, paths: string[]): Promise<Attachment[]>
  addAttachmentData(id: ID, name: string, mediaType: string, base64: string): Promise<Attachment>
  removeAttachment(id: ID, attachmentId: ID): Promise<Chat>
  attachmentPreview(id: ID, attachmentId: ID): Promise<string | null>
  /** Set by the agent runner so summaries can show a spinner. */
  setBusy(id: ID, busy: boolean): void
  /** Set by the agent runner while a tool call waits for approval (cleared with busy). */
  setAwaitingApproval(id: ID, waiting: boolean): void
  onListChanged(cb: Listener<ChatSummary[]>): Off
}

export interface ScratchpadService {
  /** Absolute dir for the chat, created on demand. */
  dir(chatId: ID): Promise<string>
  list(chatId: ID): Promise<ScratchFile[]>
  read(chatId: ID, name: string): Promise<string>
  write(chatId: ID, name: string, content: string, by: 'ai' | 'user'): Promise<void>
  remove(chatId: ID, name: string): Promise<void>
  clear(chatId: ID): Promise<void>
  /** Remove the whole directory (when a chat is deleted). */
  destroy(chatId: ID): Promise<void>
  /** Re-list and emit a change event. */
  notify(chatId: ID): Promise<void>
  onChanged(cb: Listener<{ chatId: ID; files: ScratchFile[] }>): Off
}

export interface AgentRunner {
  /** skills: names the user invoked with /name; their instructions are sent with the message. */
  send(chatId: ID, input: { text: string; attachmentIds: ID[]; skills?: string[]; lane?: 'start' | 'partner' }): Promise<void>
  regenerate(chatId: ID): Promise<void>
  stop(chatId: ID): void
  respondApproval(chatId: ID, toolCallId: string, decision: ApprovalDecision, feedback?: string): void
  isBusy(chatId: ID): boolean
  /**
   * Resolves once the runs of these chats, including ones stop() detached, have
   * written their final state, or after limitMs.
   */
  whenSettled(chatIds: ID[], limitMs: number): Promise<void>
  onEvent(cb: Listener<AgentEvent>): Off
}
