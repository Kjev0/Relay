// The typed bridge exposed by the preload script as `window.prism`.
// Main implements every channel in src/main/ipc.ts; the renderer only talks
// to main through this interface (see src/renderer/src/lib/bridge.ts).

import type {
  AgentEvent,
  ApprovalDecision,
  AppSettings,
  Attachment,
  Chat,
  ChatPatch,
  ChatSummary,
  ContextBreakdown,
  DeepPartial,
  ID,
  InstructionsInfo,
  McpInfo,
  ModelInfo,
  ModelPromptsMap,
  PickedFile,
  ProviderConfig,
  ProviderDefinitionInfo,
  ProviderPreset,
  ProviderUpsert,
  ScratchFile,
  SkillFile,
  SkillInfo,
  WindowState,
  Workflow,
  WorkflowTask
} from './types'

export type Unsubscribe = () => void

export interface PrismAPI {
  platform: 'win32' | 'darwin' | 'linux' | 'web'

  window: {
    minimize(): Promise<void>
    toggleMaximize(): Promise<void>
    close(): Promise<void>
    getState(): Promise<WindowState>
    onState(cb: (s: WindowState) => void): Unsubscribe
  }

  settings: {
    get(): Promise<AppSettings>
    update(patch: DeepPartial<AppSettings>): Promise<AppSettings>
    onChanged(cb: (s: AppSettings) => void): Unsubscribe
  }

  providers: {
    definitions(): Promise<ProviderDefinitionInfo[]>
    presets(): Promise<ProviderPreset[]>
    list(): Promise<ProviderConfig[]>
    upsert(input: ProviderUpsert): Promise<ProviderConfig>
    remove(id: ID): Promise<void>
    /** Fetch the live model list from the provider and store it on the config. */
    refreshModels(id: ID): Promise<ModelInfo[]>
    /** Cheap connectivity check (list models or a 1-token request). */
    test(id: ID): Promise<{ ok: boolean; message: string }>
    /**
     * Whether API keys are stored encrypted by the OS. secure is false when OS
     * encryption is unavailable (keys are kept as plain base64) or Linux uses its
     * hardcoded-password fallback. The settings should warn then. Optional:
     * the browser preview may not implement it.
     */
    keyStorage?(): Promise<{ secure: boolean }>
    onChanged(cb: (list: ProviderConfig[]) => void): Unsubscribe
  }

  chats: {
    list(): Promise<ChatSummary[]>
    get(id: ID): Promise<Chat | null>
    create(init?: {
      providerId?: ID
      modelId?: string
      folders?: string[]
      /** Mark the new chat as a branch of parentChatId. */
      parentChatId?: ID
      /** Message id in the parent chat the branch was spawned from. */
      branchFromMessageId?: ID
      /** Short human label for the branch, shown in the sidebar tree. */
      branchLabel?: string
      /** Initial title; otherwise derived from the first user message. */
      title?: string
    }): Promise<Chat>
    update(id: ID, patch: ChatPatch): Promise<Chat>
    remove(id: ID): Promise<void>
    /** Remove the given message and everything after it (used for edit & retry). */
    truncate(id: ID, fromMessageId: ID): Promise<Chat>
    /** Estimate what the next request to the model will contain, bucketed by category. */
    contextUsage(id: ID): Promise<ContextBreakdown>
    /**
     * Summarize the chat with its current model and replace its messages with
     * one synthetic marker carrying the summary. Refuses while a run is active.
     * Resolves with the fresh chat and rough before/after percent of the
     * model's context window, for a user-facing notice.
     */
    compact(id: ID): Promise<{ chat: Chat; beforePercent: number; afterPercent: number }>
    onListChanged(cb: (list: ChatSummary[]) => void): Unsubscribe
  }

  /** Workflows: named multi-step plans the host AI (or the user) maintains. */
  workflows: {
    /** Every workflow across every chat, newest first. */
    list(): Promise<Workflow[]>
    /** Workflows attached to a specific chat. */
    listForChat(chatId: ID): Promise<Workflow[]>
    create(input: {
      chatId: ID
      name: string
      description?: string
      tasks?: Partial<WorkflowTask>[]
    }): Promise<Workflow>
    update(id: string, patch: {
      name?: string
      description?: string
      tasks?: Partial<WorkflowTask>[]
      status?: Workflow['status']
    }): Promise<Workflow | null>
    remove(id: string): Promise<void>
    onChanged(cb: (list: Workflow[]) => void): Unsubscribe
  }

  workspace: {
    /** Native folder picker (multi-select). Returns [] when cancelled. */
    pickFolders(): Promise<string[]>
    addFolders(chatId: ID, paths: string[]): Promise<Chat>
    removeFolder(chatId: ID, path: string): Promise<Chat>
    /** Native file picker (multi-select). Returns [] when cancelled. */
    pickFiles(): Promise<PickedFile[]>
    /** Copy files into the chat's attachment store. */
    addAttachments(chatId: ID, paths: string[]): Promise<Attachment[]>
    /** Store raw bytes (drag-drop / paste from clipboard) as an attachment. */
    addAttachmentData(chatId: ID, name: string, mediaType: string, base64: string): Promise<Attachment>
    removeAttachment(chatId: ID, attachmentId: ID): Promise<Chat>
    /** Returns a data: URL for image attachments (thumbnails). */
    attachmentPreview(chatId: ID, attachmentId: ID): Promise<string | null>
  }

  agent: {
    /**
     * Append a user message and start the agent loop. Resolves when the run has started.
     * skills: names the user invoked with /name for this message; their instructions go with it.
     * lane: set by `/partner <model>` to direct this message at one collaboration lane; absent = both.
     */
    send(chatId: ID, input: { text: string; attachmentIds: ID[]; skills?: string[]; lane?: 'start' | 'partner' }): Promise<void>
    /** Re-run the last user turn (after truncate or error). */
    regenerate(chatId: ID): Promise<void>
    stop(chatId: ID): Promise<void>
    /** feedback: optional text sent to the model with a deny (the run continues); a bare deny stops the run. */
    respondApproval(chatId: ID, toolCallId: string, decision: ApprovalDecision, feedback?: string): Promise<void>
    onEvent(cb: (e: AgentEvent) => void): Unsubscribe
  }

  scratchpad: {
    dir(chatId: ID): Promise<string>
    list(chatId: ID): Promise<ScratchFile[]>
    read(chatId: ID, name: string): Promise<string>
    write(chatId: ID, name: string, content: string): Promise<void>
    remove(chatId: ID, name: string): Promise<void>
    clear(chatId: ID): Promise<void>
    onChanged(cb: (e: { chatId: ID; files: ScratchFile[] }) => void): Unsubscribe
  }

  /** Custom instructions, stored in userData/instructions.md (editable in any editor). */
  instructions: {
    get(): Promise<InstructionsInfo>
    /** Replace the instructions. Rejects text over MAX_INSTRUCTIONS_CHARS instead of cutting it. */
    set(text: string): Promise<InstructionsInfo>
    /** Open instructions.md in the system's default app (creates it when missing). */
    openInEditor(): Promise<void>
    reveal(): Promise<void>
    /** Fires after every change, including edits made outside Relay. */
    onChanged(cb: (info: InstructionsInfo) => void): Unsubscribe
  }

  /** MCP servers, stored in userData/mcp.json (the same shape Claude Code and Claude Desktop use). */
  mcp: {
    get(): Promise<McpInfo>
    /** Replace mcp.json. Rejects invalid text without saving it. */
    set(text: string): Promise<McpInfo>
    setEnabled(name: string, enabled: boolean): Promise<McpInfo>
    /** Copy the servers from Claude Code (~/.claude.json) and Claude Desktop; names already in use are skipped. */
    importFromClaude(): Promise<{ added: string[]; info: McpInfo }>
    reconnect(name: string): Promise<McpInfo>
    /** Fires on every change, including servers connecting or failing. */
    onChanged(cb: (info: McpInfo) => void): Unsubscribe
  }

  /** Per-model system prompt overrides, stored in userData/model-prompts.json. */
  modelPrompts: {
    /** Every stored override, keyed by "<providerId>|<modelId>". */
    list(): Promise<ModelPromptsMap>
    /** Save or replace one entry. Rejects text over MAX_MODEL_PROMPT_CHARS. Empty text + no obfuscateTokens removes it. */
    set(
      providerId: ID,
      modelId: string,
      entry: { text: string; replace: boolean; obfuscateTokens?: boolean }
    ): Promise<ModelPromptsMap>
    /** Drop the entry for one model. No-op when none is stored. */
    remove(providerId: ID, modelId: string): Promise<ModelPromptsMap>
    /** Fires after every list/set/remove. */
    onChanged(cb: (map: ModelPromptsMap) => void): Unsubscribe
  }

  /** Skills: folders with a SKILL.md the AI loads when a task matches. */
  skills: {
    /** All skills; pass a chat id to include that chat's project skills. */
    list(chatId?: ID): Promise<SkillInfo[]>
    /** Raw SKILL.md text. */
    read(id: string, chatId?: ID): Promise<string>
    /** Save SKILL.md of one of your own skills. */
    write(id: string, text: string): Promise<void>
    create(name: string, description: string): Promise<SkillInfo>
    /**
     * Pick a folder or a .zip and import every skill in it (each gets its own folder).
     * Resolves to [] when the picker is cancelled.
     */
    pickAndImport(kind: 'folder' | 'zip'): Promise<SkillInfo[]>
    /** Import dropped skill folders or .zip files. */
    importPaths(paths: string[]): Promise<SkillInfo[]>
    /** Files in the skill's folder. */
    files(id: string, chatId?: ID): Promise<SkillFile[]>
    readFile(id: string, path: string, chatId?: ID): Promise<string>
    /** Create or replace a file in one of your own skills (subfolders are created). */
    writeFile(id: string, path: string, text: string): Promise<void>
    removeFile(id: string, path: string): Promise<void>
    remove(id: string): Promise<void>
    reveal(id: string, chatId?: ID): Promise<void>
    setEnabled(id: string, enabled: boolean): Promise<void>
    /** Something changed on disk or in settings: list again. */
    onChanged(cb: () => void): Unsubscribe
  }

  shell: {
    openExternal(url: string): Promise<void>
    revealPath(path: string): Promise<void>
  }

  /** Optional: a bridge from an older preload may not have it. */
  app?: {
    /** The user clicked an OS notification about this chat (a call waiting for approval). */
    onFocusChat(cb: (chatId: ID) => void): Unsubscribe
  }

  /** Absolute path of a dropped File (drag & drop). null in the browser preview or for non-disk files. */
  pathForFile(file: File): string | null
}

/** IPC channel names. invoke = renderer→main request; event = main→renderer push. */
export const IPC = {
  windowMinimize: 'window:minimize',
  windowToggleMaximize: 'window:toggle-maximize',
  windowClose: 'window:close',
  windowGetState: 'window:get-state',
  windowState: 'window:state', // event

  settingsGet: 'settings:get',
  settingsUpdate: 'settings:update',
  settingsChanged: 'settings:changed', // event

  providersDefinitions: 'providers:definitions',
  providersPresets: 'providers:presets',
  providersList: 'providers:list',
  providersUpsert: 'providers:upsert',
  providersRemove: 'providers:remove',
  providersRefreshModels: 'providers:refresh-models',
  providersTest: 'providers:test',
  providersKeyStorage: 'providers:key-storage',
  providersChanged: 'providers:changed', // event

  chatsList: 'chats:list',
  chatsGet: 'chats:get',
  chatsCreate: 'chats:create',
  chatsUpdate: 'chats:update',
  chatsRemove: 'chats:remove',
  chatsTruncate: 'chats:truncate',
  chatsContextUsage: 'chats:context-usage',
  chatsCompact: 'chats:compact',
  chatsListChanged: 'chats:list-changed', // event

  wsPickFolders: 'workspace:pick-folders',
  wsAddFolders: 'workspace:add-folders',
  wsRemoveFolder: 'workspace:remove-folder',
  wsPickFiles: 'workspace:pick-files',
  wsAddAttachments: 'workspace:add-attachments',
  wsAddAttachmentData: 'workspace:add-attachment-data',
  wsRemoveAttachment: 'workspace:remove-attachment',
  wsAttachmentPreview: 'workspace:attachment-preview',

  instructionsGet: 'instructions:get',
  instructionsSet: 'instructions:set',
  instructionsOpen: 'instructions:open',
  instructionsReveal: 'instructions:reveal',
  instructionsChanged: 'instructions:changed', // event

  mcpGet: 'mcp:get',
  mcpSet: 'mcp:set',
  mcpSetEnabled: 'mcp:set-enabled',
  mcpImportClaude: 'mcp:import-claude',
  mcpReconnect: 'mcp:reconnect',
  mcpChanged: 'mcp:changed', // event

  modelPromptsList: 'model-prompts:list',
  modelPromptsSet: 'model-prompts:set',
  modelPromptsRemove: 'model-prompts:remove',
  modelPromptsChanged: 'model-prompts:changed', // event

  workflowsList: 'workflows:list',
  workflowsListForChat: 'workflows:list-for-chat',
  workflowsCreate: 'workflows:create',
  workflowsUpdate: 'workflows:update',
  workflowsRemove: 'workflows:remove',
  workflowsChanged: 'workflows:changed', // event

  skillsList: 'skills:list',
  skillsRead: 'skills:read',
  skillsWrite: 'skills:write',
  skillsCreate: 'skills:create',
  skillsPickImport: 'skills:pick-import',
  skillsImportPaths: 'skills:import-paths',
  skillsFiles: 'skills:files',
  skillsReadFile: 'skills:read-file',
  skillsWriteFile: 'skills:write-file',
  skillsRemoveFile: 'skills:remove-file',
  skillsRemove: 'skills:remove',
  skillsReveal: 'skills:reveal',
  skillsSetEnabled: 'skills:set-enabled',
  skillsChanged: 'skills:changed', // event

  agentSend: 'agent:send',
  agentRegenerate: 'agent:regenerate',
  agentStop: 'agent:stop',
  agentRespondApproval: 'agent:respond-approval',
  agentEvent: 'agent:event', // event

  scratchDir: 'scratchpad:dir',
  scratchList: 'scratchpad:list',
  scratchRead: 'scratchpad:read',
  scratchWrite: 'scratchpad:write',
  scratchRemove: 'scratchpad:remove',
  scratchClear: 'scratchpad:clear',
  scratchChanged: 'scratchpad:changed', // event

  shellOpenExternal: 'shell:open-external',
  shellRevealPath: 'shell:reveal-path',

  appFocusChat: 'app:focus-chat' // event
} as const

export type IpcChannel = (typeof IPC)[keyof typeof IPC]
