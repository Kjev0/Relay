import { contextBridge, ipcRenderer, webUtils, type IpcRendererEvent } from 'electron'
import { IPC, type PrismAPI, type Unsubscribe } from '../shared/api'

const invoke = (channel: string, ...args: unknown[]) => ipcRenderer.invoke(channel, ...args)

function on<T>(channel: string, cb: (payload: T) => void): Unsubscribe {
  const listener = (_e: IpcRendererEvent, payload: T) => cb(payload)
  ipcRenderer.on(channel, listener)
  return () => {
    ipcRenderer.removeListener(channel, listener)
  }
}

const platform = (['win32', 'darwin', 'linux'] as const).includes(process.platform as 'win32')
  ? (process.platform as 'win32' | 'darwin' | 'linux')
  : 'linux'

const api: PrismAPI = {
  platform,

  window: {
    minimize: () => invoke(IPC.windowMinimize),
    toggleMaximize: () => invoke(IPC.windowToggleMaximize),
    close: () => invoke(IPC.windowClose),
    getState: () => invoke(IPC.windowGetState),
    onState: (cb) => on(IPC.windowState, cb)
  },

  settings: {
    get: () => invoke(IPC.settingsGet),
    update: (patch) => invoke(IPC.settingsUpdate, patch),
    onChanged: (cb) => on(IPC.settingsChanged, cb)
  },

  providers: {
    definitions: () => invoke(IPC.providersDefinitions),
    presets: () => invoke(IPC.providersPresets),
    list: () => invoke(IPC.providersList),
    upsert: (input) => invoke(IPC.providersUpsert, input),
    remove: (id) => invoke(IPC.providersRemove, id),
    refreshModels: (id) => invoke(IPC.providersRefreshModels, id),
    test: (id) => invoke(IPC.providersTest, id),
    keyStorage: () => invoke(IPC.providersKeyStorage),
    onChanged: (cb) => on(IPC.providersChanged, cb)
  },

  chats: {
    list: () => invoke(IPC.chatsList),
    get: (id) => invoke(IPC.chatsGet, id),
    create: (init) => invoke(IPC.chatsCreate, init),
    update: (id, patch) => invoke(IPC.chatsUpdate, id, patch),
    remove: (id) => invoke(IPC.chatsRemove, id),
    truncate: (id, fromMessageId) => invoke(IPC.chatsTruncate, id, fromMessageId),
    contextUsage: (id) => invoke(IPC.chatsContextUsage, id),
    compact: (id) => invoke(IPC.chatsCompact, id),
    onListChanged: (cb) => on(IPC.chatsListChanged, cb)
  },

  workflows: {
    list: () => invoke(IPC.workflowsList),
    listForChat: (chatId) => invoke(IPC.workflowsListForChat, chatId),
    create: (input) => invoke(IPC.workflowsCreate, input),
    update: (id, patch) => invoke(IPC.workflowsUpdate, id, patch),
    remove: (id) => invoke(IPC.workflowsRemove, id),
    onChanged: (cb) => on(IPC.workflowsChanged, cb)
  },

  workspace: {
    pickFolders: () => invoke(IPC.wsPickFolders),
    addFolders: (chatId, paths) => invoke(IPC.wsAddFolders, chatId, paths),
    removeFolder: (chatId, path) => invoke(IPC.wsRemoveFolder, chatId, path),
    pickFiles: () => invoke(IPC.wsPickFiles),
    addAttachments: (chatId, paths) => invoke(IPC.wsAddAttachments, chatId, paths),
    addAttachmentData: (chatId, name, mediaType, base64) =>
      invoke(IPC.wsAddAttachmentData, chatId, name, mediaType, base64),
    removeAttachment: (chatId, attachmentId) => invoke(IPC.wsRemoveAttachment, chatId, attachmentId),
    attachmentPreview: (chatId, attachmentId) => invoke(IPC.wsAttachmentPreview, chatId, attachmentId)
  },

  agent: {
    send: (chatId, input) => invoke(IPC.agentSend, chatId, input),
    regenerate: (chatId) => invoke(IPC.agentRegenerate, chatId),
    stop: (chatId) => invoke(IPC.agentStop, chatId),
    respondApproval: (chatId, toolCallId, decision, feedback) =>
      invoke(IPC.agentRespondApproval, chatId, toolCallId, decision, feedback),
    onEvent: (cb) => on(IPC.agentEvent, cb)
  },

  scratchpad: {
    dir: (chatId) => invoke(IPC.scratchDir, chatId),
    list: (chatId) => invoke(IPC.scratchList, chatId),
    read: (chatId, name) => invoke(IPC.scratchRead, chatId, name),
    write: (chatId, name, content) => invoke(IPC.scratchWrite, chatId, name, content),
    remove: (chatId, name) => invoke(IPC.scratchRemove, chatId, name),
    clear: (chatId) => invoke(IPC.scratchClear, chatId),
    onChanged: (cb) => on(IPC.scratchChanged, cb)
  },

  instructions: {
    get: () => invoke(IPC.instructionsGet),
    set: (text) => invoke(IPC.instructionsSet, text),
    openInEditor: () => invoke(IPC.instructionsOpen),
    reveal: () => invoke(IPC.instructionsReveal),
    onChanged: (cb) => on(IPC.instructionsChanged, cb)
  },

  mcp: {
    get: () => invoke(IPC.mcpGet),
    set: (text) => invoke(IPC.mcpSet, text),
    setEnabled: (name, enabled) => invoke(IPC.mcpSetEnabled, name, enabled),
    importFromClaude: () => invoke(IPC.mcpImportClaude),
    reconnect: (name) => invoke(IPC.mcpReconnect, name),
    onChanged: (cb) => on(IPC.mcpChanged, cb)
  },

  modelPrompts: {
    list: () => invoke(IPC.modelPromptsList),
    set: (providerId, modelId, entry) => invoke(IPC.modelPromptsSet, providerId, modelId, entry),
    remove: (providerId, modelId) => invoke(IPC.modelPromptsRemove, providerId, modelId),
    onChanged: (cb) => on(IPC.modelPromptsChanged, cb)
  },

  skills: {
    list: (chatId) => invoke(IPC.skillsList, chatId),
    read: (id, chatId) => invoke(IPC.skillsRead, id, chatId),
    write: (id, text) => invoke(IPC.skillsWrite, id, text),
    create: (name, description) => invoke(IPC.skillsCreate, name, description),
    pickAndImport: (kind) => invoke(IPC.skillsPickImport, kind),
    importPaths: (paths) => invoke(IPC.skillsImportPaths, paths),
    files: (id, chatId) => invoke(IPC.skillsFiles, id, chatId),
    readFile: (id, path, chatId) => invoke(IPC.skillsReadFile, id, path, chatId),
    writeFile: (id, path, text) => invoke(IPC.skillsWriteFile, id, path, text),
    removeFile: (id, path) => invoke(IPC.skillsRemoveFile, id, path),
    remove: (id) => invoke(IPC.skillsRemove, id),
    reveal: (id, chatId) => invoke(IPC.skillsReveal, id, chatId),
    setEnabled: (id, enabled) => invoke(IPC.skillsSetEnabled, id, enabled),
    onChanged: (cb) => on(IPC.skillsChanged, cb)
  },

  shell: {
    openExternal: (url) => invoke(IPC.shellOpenExternal, url),
    revealPath: (path) => invoke(IPC.shellRevealPath, path)
  },

  app: {
    onFocusChat: (cb) => on(IPC.appFocusChat, cb)
  },

  pathForFile: (file) => {
    try {
      return webUtils.getPathForFile(file) || null
    } catch {
      return null
    }
  }
}

contextBridge.exposeInMainWorld('prism', api)
