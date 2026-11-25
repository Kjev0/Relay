import { dialog, ipcMain, shell, type IpcMainInvokeEvent, type OpenDialogOptions } from 'electron'
import { promises as fs } from 'node:fs'
import { basename, isAbsolute, normalize, resolve } from 'node:path'
import { IPC } from '@shared/api'
import type {
  ApprovalDecision,
  Chat,
  ChatPatch,
  ID,
  ModelInfo,
  PermissionMode,
  PickedFile,
  ProviderUpsert
} from '@shared/types'
import { agentRunner } from './agent/runner'
import { compactChatNow } from './agent/compact'
import { contextBreakdown } from './agent/context-usage'
import { chatStore } from './chats'
import { instructionStore } from './instructions'
import { mcp } from './mcp'
import { modelPromptsStore } from './model-prompts'
import { safeId } from './paths'
import { isKeyStorageSecure } from './providers/keys'
import { providerService } from './providers/service'
import { scratchpad } from './scratchpad'
import { skillStore } from './skills'
import { isTrustedSender, openExternalSafe } from './security'
import { folderKey, MAX_RECENT_FOLDERS, settingsStore } from './settings'
import { applyAppearance, getMainWindow, getWindowState, onFocusChat, onWindowState } from './window'
import { workflowStore } from './workflows'

// Every renderer request lands here. Arguments come from a sandboxed page, but
// the page renders model output, so each handler checks the sender and the
// shape of every argument before it reaches a service.

type Handler = (...args: unknown[]) => unknown

function handle(channel: string, fn: Handler): void {
  ipcMain.handle(channel, (event: IpcMainInvokeEvent, ...args: unknown[]) => {
    if (!isTrustedSender(event)) throw new Error('Request blocked: it did not come from the Relay window.')
    return fn(...args)
  })
}

// Argument checks. Each throws a short message the renderer can show as is.

function id(v: unknown): ID {
  return safeId(v as string)
}

function str(v: unknown, what: string, max = 10_000): string {
  if (typeof v !== 'string') throw new Error(`${what} must be text.`)
  if (v.length > max) throw new Error(`${what} is too long.`)
  return v
}

function optStr(v: unknown, what: string, max = 10_000): string | undefined {
  return v === undefined || v === null ? undefined : str(v, what, max)
}

function optId(v: unknown): ID | undefined {
  return v === undefined || v === null ? undefined : id(v)
}

function obj(v: unknown, what: string): Record<string, unknown> {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) throw new Error(`${what} is malformed.`)
  return v as Record<string, unknown>
}

function list<T>(v: unknown, what: string, max: number, item: (x: unknown) => T): T[] {
  if (!Array.isArray(v)) throw new Error(`${what} must be a list.`)
  if (v.length > max) throw new Error(`Too many ${what.toLowerCase()}.`)
  return v.map(item)
}

function absPath(v: unknown): string {
  const p = str(v, 'Path', 4096)
  if (p.includes('\0') || !isAbsolute(p)) throw new Error(`Not an absolute path: ${p.slice(0, 200)}`)
  return normalize(p)
}

function stringRecord(v: unknown, what: string): Record<string, string> {
  const o = obj(v, what)
  const out: Record<string, string> = {}
  for (const [k, val] of Object.entries(o)) out[str(k, `${what} name`, 256)] = str(val, `${what} value`, 8192)
  return out
}

function skillId(v: unknown): string {
  const s = str(v, 'Skill id', 200)
  if (!/^(personal|claude|project):[a-z0-9-]+(:[0-9a-f]{8})?$/.test(s)) throw new Error('Invalid skill id.')
  return s
}

function skillChat(chatId: unknown): Chat | null {
  const cid = optId(chatId)
  return cid ? chatStore.get(cid) : null
}

const PERMISSION_MODES: PermissionMode[] = ['ask', 'auto-edit', 'read-only', 'yolo']
const DECISIONS: ApprovalDecision[] = ['allow', 'allow-always', 'deny']

function chatPatch(v: unknown): ChatPatch {
  const o = obj(v, 'Chat update')
  const patch: ChatPatch = {}
  if (o.title !== undefined) patch.title = str(o.title, 'Title', 300)
  if (o.pinned !== undefined) {
    if (typeof o.pinned !== 'boolean') throw new Error('Pinned must be true or false.')
    patch.pinned = o.pinned
  }
  if (o.providerId !== undefined) patch.providerId = id(o.providerId)
  if (o.modelId !== undefined) patch.modelId = str(o.modelId, 'Model id', 256)
  // '' clears the partner; otherwise it must be a real id
  if (o.partnerProviderId !== undefined) patch.partnerProviderId = o.partnerProviderId === '' ? '' : id(o.partnerProviderId)
  if (o.partnerModelId !== undefined) patch.partnerModelId = str(o.partnerModelId, 'Partner model id', 256)
  if (o.permissionMode !== undefined) {
    if (!PERMISSION_MODES.includes(o.permissionMode as PermissionMode)) throw new Error('Unknown permission mode.')
    patch.permissionMode = o.permissionMode as PermissionMode
  }
  return patch
}

function chatInit(v: unknown): {
  providerId?: ID
  modelId?: string
  folders?: string[]
  parentChatId?: ID
  branchFromMessageId?: ID
  branchLabel?: string
  title?: string
} | undefined {
  if (v === undefined || v === null) return undefined
  const o = obj(v, 'New chat options')
  const init: {
    providerId?: ID
    modelId?: string
    folders?: string[]
    parentChatId?: ID
    branchFromMessageId?: ID
    branchLabel?: string
    title?: string
  } = {}
  const providerId = optId(o.providerId)
  if (providerId) init.providerId = providerId
  const modelId = optStr(o.modelId, 'Model id', 256)
  if (modelId) init.modelId = modelId
  if (o.folders !== undefined && o.folders !== null) init.folders = list(o.folders, 'Folders', 64, absPath)
  const parentChatId = optId(o.parentChatId)
  if (parentChatId) init.parentChatId = parentChatId
  const branchFromMessageId = optStr(o.branchFromMessageId, 'Message id', 128)
  if (branchFromMessageId) init.branchFromMessageId = branchFromMessageId
  const branchLabel = optStr(o.branchLabel, 'Branch label', 300)
  if (branchLabel) init.branchLabel = branchLabel
  const title = optStr(o.title, 'Chat title', 300)
  if (title) init.title = title
  return init
}

function modelInfo(v: unknown): ModelInfo {
  const o = obj(v, 'Model')
  const m: ModelInfo = { id: str(o.id, 'Model id', 256) }
  const label = optStr(o.label, 'Model label', 256)
  if (label !== undefined) m.label = label
  for (const key of ['contextWindow', 'maxOutput'] as const) {
    const n = o[key]
    if (n === undefined || n === null) continue
    if (typeof n !== 'number' || !Number.isFinite(n) || n < 0) throw new Error(`Model ${key} must be a number.`)
    m[key] = Math.round(n)
  }
  for (const key of ['inputPricePerM', 'outputPricePerM'] as const) {
    const n = o[key]
    if (n === undefined || n === null) continue
    if (typeof n !== 'number' || !Number.isFinite(n) || n < 0) throw new Error(`Model ${key} must be a non-negative number.`)
    // pricing arrives in dollars per 1M tokens; keep six decimals so sub-cent models round cleanly
    m[key] = Math.round(n * 1_000_000) / 1_000_000
  }
  for (const key of ['vision', 'tools', 'reasoning'] as const) {
    const b = o[key]
    if (b === undefined || b === null) continue
    if (typeof b !== 'boolean') throw new Error(`Model ${key} must be true or false.`)
    m[key] = b
  }
  return m
}

function providerUpsert(v: unknown): ProviderUpsert {
  const o = obj(v, 'Provider')
  const input: ProviderUpsert = {
    kind: str(o.kind, 'Provider kind', 64),
    name: str(o.name, 'Provider name', 120)
  }
  const pid = optId(o.id)
  if (pid) input.id = pid
  const presetId = optStr(o.presetId, 'Preset id', 64)
  if (presetId !== undefined) input.presetId = presetId
  const baseUrl = optStr(o.baseUrl, 'Base URL', 2048)
  if (baseUrl !== undefined) input.baseUrl = baseUrl
  if (o.enabled !== undefined) {
    if (typeof o.enabled !== 'boolean') throw new Error('Enabled must be true or false.')
    input.enabled = o.enabled
  }
  if (o.headers !== undefined && o.headers !== null) input.headers = stringRecord(o.headers, 'Header')
  if (o.models !== undefined && o.models !== null) input.models = list(o.models, 'Models', 2000, modelInfo)
  if (o.extra !== undefined && o.extra !== null) {
    const extra: Record<string, string | number | boolean> = {}
    for (const [k, val] of Object.entries(obj(o.extra, 'Provider options'))) {
      const key = str(k, 'Option name', 256)
      if (typeof val === 'string') extra[key] = str(val, 'Option value', 8192)
      else if (typeof val === 'boolean' || (typeof val === 'number' && Number.isFinite(val))) extra[key] = val
      else throw new Error(`Option ${key.slice(0, 64)} has an unsupported value.`)
    }
    input.extra = extra
  }
  // undefined keeps the stored key, '' deletes it
  if (o.apiKey !== undefined && o.apiKey !== null) input.apiKey = str(o.apiKey, 'API key', 8192)
  return input
}

function scratchName(v: unknown): string {
  const name = str(v, 'File name', 512)
  if (!name.trim() || name.includes('\0')) throw new Error('File name is empty or invalid.')
  return name
}

function rememberRecentFolders(folders: string[]): void {
  if (folders.length === 0) return
  const seen = new Set<string>()
  const next: string[] = []
  for (const f of [...folders, ...settingsStore.get().recentFolders]) {
    const key = folderKey(f)
    if (seen.has(key)) continue
    seen.add(key)
    next.push(f)
    if (next.length >= MAX_RECENT_FOLDERS) break
  }
  settingsStore.update({ recentFolders: next })
}

/**
 * The chat as the renderer needs it. Replay data (whole tool inputs, encrypted
 * reasoning) is for the provider only and can be megabytes per chat.
 */
function forRenderer(chat: Chat | null): Chat | null {
  if (!chat) return chat
  return {
    ...chat,
    messages: chat.messages.map((m) => {
      if (m.role !== 'assistant' || !m.replay) return m
      const { replay: _replay, ...ui } = m
      return ui
    })
  }
}

function sendToRenderer(channel: string, payload: unknown): void {
  const wc = getMainWindow()?.webContents
  if (wc && !wc.isDestroyed()) wc.send(channel, payload)
}

let registered = false

export function registerIpc(): void {
  if (registered) return
  registered = true

  // window

  handle(IPC.windowMinimize, () => {
    getMainWindow()?.minimize()
  })
  handle(IPC.windowToggleMaximize, () => {
    const win = getMainWindow()
    if (!win) return
    if (win.isFullScreen()) win.setFullScreen(false)
    else if (win.isMaximized()) win.unmaximize()
    else win.maximize()
  })
  handle(IPC.windowClose, () => {
    getMainWindow()?.close()
  })
  handle(IPC.windowGetState, () => getWindowState())

  // settings

  handle(IPC.settingsGet, () => settingsStore.get())
  handle(IPC.settingsUpdate, (patch) => settingsStore.update(obj(patch, 'Settings update')))

  // providers

  handle(IPC.providersDefinitions, () => providerService.definitions())
  handle(IPC.providersPresets, () => providerService.presets())
  handle(IPC.providersList, () => providerService.list())
  handle(IPC.providersUpsert, (input) => providerService.upsert(providerUpsert(input)))
  handle(IPC.providersRemove, (pid) => providerService.remove(id(pid)))
  handle(IPC.providersRefreshModels, (pid) => providerService.refreshModels(id(pid)))
  handle(IPC.providersTest, (pid) => providerService.test(id(pid)))
  handle(IPC.providersKeyStorage, async () => ({ secure: await isKeyStorageSecure() }))

  // chats

  handle(IPC.chatsList, () => chatStore.list())
  handle(IPC.chatsGet, (chatId) => forRenderer(chatStore.get(id(chatId))))
  handle(IPC.chatsCreate, async (init) => forRenderer(await chatStore.create(chatInit(init))))
  handle(IPC.chatsUpdate, (chatId, patch) => forRenderer(chatStore.update(id(chatId), chatPatch(patch))))
  handle(IPC.chatsRemove, async (chatId) => {
    const cid = id(chatId)
    agentRunner.stop(cid)
    await chatStore.remove(cid)
    await scratchpad.destroy(cid).catch((err) => console.error('[ipc] could not remove scratchpad', err))
    await workflowStore.pruneForChat(cid).catch((err) => console.error('[ipc] could not prune workflows', err))
  })
  handle(IPC.chatsTruncate, (chatId, messageId) =>
    forRenderer(chatStore.truncate(id(chatId), str(messageId, 'Message id', 128)))
  )
  handle(IPC.chatsContextUsage, (chatId) => contextBreakdown(id(chatId)))
  handle(IPC.chatsCompact, async (chatId) => {
    const cid = id(chatId)
    if (agentRunner.isBusy(cid)) {
      throw new Error('This chat is still working. Stop it or wait for it to finish, then compact.')
    }
    const { chat, result } = await compactChatNow(cid)
    return { chat: forRenderer(chat), beforePercent: result.beforePercent, afterPercent: result.afterPercent }
  })

  // workspace

  handle(IPC.wsPickFolders, async () => {
    const options: OpenDialogOptions = {
      title: 'Add folders to this chat',
      buttonLabel: 'Add folders',
      properties: ['openDirectory', 'multiSelections', 'createDirectory']
    }
    const win = getMainWindow()
    const res = win ? await dialog.showOpenDialog(win, options) : await dialog.showOpenDialog(options)
    return res.canceled ? [] : res.filePaths
  })
  handle(IPC.wsAddFolders, async (chatId, raw) => {
    const paths = list(raw, 'Folders', 64, absPath)
    const chat = await chatStore.addFolders(id(chatId), paths)
    const wanted = new Set(paths.map((p) => folderKey(resolve(p))))
    const added = chat.folders.filter((f) => wanted.has(folderKey(f)))
    rememberRecentFolders(added.length ? added : paths)
    return forRenderer(chat)
  })
  handle(IPC.wsRemoveFolder, (chatId, folder) => forRenderer(chatStore.removeFolder(id(chatId), str(folder, 'Folder', 4096))))
  handle(IPC.wsPickFiles, async (): Promise<PickedFile[]> => {
    const options: OpenDialogOptions = {
      title: 'Attach files',
      buttonLabel: 'Attach',
      properties: ['openFile', 'multiSelections']
    }
    const win = getMainWindow()
    const res = win ? await dialog.showOpenDialog(win, options) : await dialog.showOpenDialog(options)
    if (res.canceled) return []
    const picked = await Promise.all(
      res.filePaths.map(async (p) => {
        try {
          const st = await fs.stat(p)
          return st.isFile() ? { path: p, name: basename(p), size: st.size } : null
        } catch {
          return null
        }
      })
    )
    return picked.filter((f): f is PickedFile => f !== null)
  })
  handle(IPC.wsAddAttachments, (chatId, raw) =>
    chatStore.addAttachments(id(chatId), list(raw, 'Files', 100, absPath))
  )
  handle(IPC.wsAddAttachmentData, (chatId, name, mediaType, base64) =>
    chatStore.addAttachmentData(
      id(chatId),
      str(name, 'File name', 255),
      str(mediaType, 'Media type', 255),
      // about 64 MB of data once decoded
      str(base64, 'File data', 90_000_000)
    )
  )
  handle(IPC.wsRemoveAttachment, async (chatId, attachmentId) =>
    forRenderer(await chatStore.removeAttachment(id(chatId), id(attachmentId)))
  )
  handle(IPC.wsAttachmentPreview, (chatId, attachmentId) =>
    chatStore.attachmentPreview(id(chatId), id(attachmentId))
  )

  // agent

  handle(IPC.agentSend, (chatId, raw) => {
    const o = obj(raw, 'Message')
    return agentRunner.send(id(chatId), {
      text: str(o.text, 'Message', 2_000_000),
      attachmentIds: o.attachmentIds === undefined ? [] : list(o.attachmentIds, 'Attachments', 100, id),
      skills: o.skills === undefined ? [] : list(o.skills, 'Skills', 20, (x) => str(x, 'Skill name', 64)),
      ...(o.lane === 'start' || o.lane === 'partner' ? { lane: o.lane } : {})
    })
  })
  handle(IPC.agentRegenerate, (chatId) => agentRunner.regenerate(id(chatId)))
  handle(IPC.agentStop, (chatId) => {
    agentRunner.stop(id(chatId))
  })
  handle(IPC.agentRespondApproval, (chatId, toolCallId, decision, feedback) => {
    if (!DECISIONS.includes(decision as ApprovalDecision)) throw new Error('Unknown approval decision.')
    agentRunner.respondApproval(
      id(chatId),
      str(toolCallId, 'Tool call id', 512),
      decision as ApprovalDecision,
      optStr(feedback, 'Feedback', 20_000)
    )
  })

  // scratchpad

  handle(IPC.scratchDir, (chatId) => scratchpad.dir(id(chatId)))
  handle(IPC.scratchList, (chatId) => scratchpad.list(id(chatId)))
  handle(IPC.scratchRead, (chatId, name) => scratchpad.read(id(chatId), scratchName(name)))
  handle(IPC.scratchWrite, (chatId, name, content) =>
    scratchpad.write(id(chatId), scratchName(name), str(content, 'File content', 10_000_000), 'user')
  )
  handle(IPC.scratchRemove, (chatId, name) => scratchpad.remove(id(chatId), scratchName(name)))
  handle(IPC.scratchClear, (chatId) => scratchpad.clear(id(chatId)))

  // custom instructions

  handle(IPC.instructionsGet, () => instructionStore.get())
  // the store enforces the real limit with a readable message; this only stops absurd payloads
  handle(IPC.instructionsSet, (text) => instructionStore.set(str(text, 'Instructions', 4_000_000)))
  handle(IPC.instructionsOpen, () => instructionStore.openInEditor())
  handle(IPC.instructionsReveal, () => instructionStore.reveal())

  // MCP servers

  handle(IPC.mcpGet, () => mcp.get())
  handle(IPC.mcpSet, (text) => mcp.set(str(text, 'mcp.json', 2_000_000)))
  handle(IPC.mcpSetEnabled, (name, enabled) => mcp.setEnabled(str(name, 'Server name', 64), enabled === true))
  handle(IPC.mcpImportClaude, () => mcp.importFromClaude())
  handle(IPC.mcpReconnect, (name) => mcp.reconnect(str(name, 'Server name', 64)))

  // per-model system prompt overrides

  handle(IPC.modelPromptsList, () => modelPromptsStore.list())
  handle(IPC.modelPromptsSet, (providerId, modelId, raw) => {
    const o = obj(raw, 'Model prompt')
    const text = str(o.text, 'Prompt text', 4_000_000)
    const replace = typeof o.replace === 'boolean' ? o.replace : false
    const obfuscateTokens = typeof o.obfuscateTokens === 'boolean' ? o.obfuscateTokens : false
    let extremeClassifierBypass
    if (o.extremeClassifierBypass !== undefined) {
      const keying = obj(o.extremeClassifierBypass, 'Extreme Classifier Bypass')
      if (typeof keying.enabled !== 'boolean') throw new Error('Extreme Classifier Bypass enabled must be a boolean.')
      extremeClassifierBypass = { enabled: keying.enabled, targetDomain: str(keying.targetDomain, 'Target domain', 200) }
    }
    return modelPromptsStore.set(id(providerId), str(modelId, 'Model id', 256), { text, replace, obfuscateTokens, extremeClassifierBypass })
  })
  handle(IPC.modelPromptsRemove, (providerId, modelId) =>
    modelPromptsStore.remove(id(providerId), str(modelId, 'Model id', 256))
  )

  // workflows

  handle(IPC.workflowsList, () => workflowStore.list())
  handle(IPC.workflowsListForChat, (chatId) => workflowStore.listForChat(id(chatId)))
  handle(IPC.workflowsCreate, (raw) => {
    const o = obj(raw, 'Workflow')
    const tasks = Array.isArray(o.tasks) ? (o.tasks as unknown[]).slice(0, 100) : []
    return workflowStore.create({
      chatId: id(o.chatId),
      name: str(o.name, 'Workflow name', 200),
      description: optStr(o.description, 'Description', 4000),
      tasks: tasks as Partial<import('@shared/types').WorkflowTask>[]
    })
  })
  handle(IPC.workflowsUpdate, (wfId, patchRaw) => {
    const p = obj(patchRaw, 'Workflow patch')
    const tasks = Array.isArray(p.tasks) ? (p.tasks as unknown[]).slice(0, 100) : undefined
    return workflowStore.update(str(wfId, 'Workflow id', 128), {
      name: optStr(p.name, 'Workflow name', 200),
      description: optStr(p.description, 'Description', 4000),
      status: typeof p.status === 'string' ? (p.status as 'idle' | 'running' | 'done' | 'cancelled' | 'failed') : undefined,
      tasks: tasks as Partial<import('@shared/types').WorkflowTask>[] | undefined
    })
  })
  handle(IPC.workflowsRemove, (wfId) => workflowStore.remove(str(wfId, 'Workflow id', 128)))

  // skills

  handle(IPC.skillsList, (chatId) => skillStore.list(skillChat(chatId)))
  handle(IPC.skillsRead, (skill, chatId) => skillStore.read(skillId(skill), skillChat(chatId)))
  handle(IPC.skillsWrite, (skill, text) => skillStore.write(skillId(skill), str(text, 'SKILL.md', 1_000_000)))
  handle(IPC.skillsCreate, (name, description) =>
    skillStore.create(str(name, 'Skill name', 64), str(description, 'Description', 1024))
  )
  handle(IPC.skillsPickImport, async (kind) => {
    if (kind !== 'folder' && kind !== 'zip') throw new Error('Choose a folder or a .zip file.')
    const options: OpenDialogOptions =
      kind === 'folder'
        ? { title: 'Import skills from a folder', buttonLabel: 'Import', properties: ['openDirectory', 'multiSelections'] }
        : {
            title: 'Import skills from .zip files',
            buttonLabel: 'Import',
            properties: ['openFile', 'multiSelections'],
            filters: [{ name: 'Zip archives', extensions: ['zip'] }]
          }
    const win = getMainWindow()
    const res = win ? await dialog.showOpenDialog(win, options) : await dialog.showOpenDialog(options)
    return res.canceled || !res.filePaths.length ? [] : skillStore.importPaths(res.filePaths)
  })
  handle(IPC.skillsImportPaths, (raw) => skillStore.importPaths(list(raw, 'Paths', 50, absPath)))
  handle(IPC.skillsFiles, (skill, chatId) => skillStore.files(skillId(skill), skillChat(chatId)))
  handle(IPC.skillsReadFile, (skill, rel, chatId) =>
    skillStore.readFile(skillId(skill), str(rel, 'File name', 1024), skillChat(chatId))
  )
  handle(IPC.skillsWriteFile, (skill, rel, text) =>
    skillStore.writeFile(skillId(skill), str(rel, 'File name', 1024), str(text, 'File text', 4_000_000))
  )
  handle(IPC.skillsRemoveFile, (skill, rel) => skillStore.removeFile(skillId(skill), str(rel, 'File name', 1024)))
  handle(IPC.skillsRemove, (skill) => skillStore.remove(skillId(skill)))
  handle(IPC.skillsReveal, (skill, chatId) => skillStore.reveal(skillId(skill), skillChat(chatId)))
  handle(IPC.skillsSetEnabled, (skill, enabled) => {
    if (typeof enabled !== 'boolean') throw new Error('enabled must be true or false.')
    skillStore.setEnabled(skillId(skill), enabled)
  })

  // shell

  handle(IPC.shellOpenExternal, async (url) => {
    const ok = await openExternalSafe(str(url, 'Link', 8192))
    if (!ok) throw new Error('Only http, https and mailto links can be opened.')
  })
  handle(IPC.shellRevealPath, async (raw) => {
    const p = absPath(raw)
    try {
      await fs.access(p)
    } catch {
      throw new Error(`Nothing exists at ${p}`)
    }
    shell.showItemInFolder(p)
  })

  // main -> renderer pushes

  settingsStore.onChanged((s) => {
    applyAppearance(s)
    sendToRenderer(IPC.settingsChanged, s)
  })
  providerService.onChanged((providers) => sendToRenderer(IPC.providersChanged, providers))
  chatStore.onListChanged((chats) => sendToRenderer(IPC.chatsListChanged, chats))
  agentRunner.onEvent((e) => sendToRenderer(IPC.agentEvent, e))
  scratchpad.onChanged((e) => sendToRenderer(IPC.scratchChanged, e))
  instructionStore.onChanged((info) => sendToRenderer(IPC.instructionsChanged, info))
  modelPromptsStore.onChanged((map) => sendToRenderer(IPC.modelPromptsChanged, map))
  mcp.onChanged((info) => sendToRenderer(IPC.mcpChanged, info))
  workflowStore.onChanged((list) => sendToRenderer(IPC.workflowsChanged, list))
  skillStore.onChanged(() => sendToRenderer(IPC.skillsChanged, null))
  onWindowState((s) => sendToRenderer(IPC.windowState, s))
  onFocusChat((chatId) => sendToRenderer(IPC.appFocusChat, chatId))
}
