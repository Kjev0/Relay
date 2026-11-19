// relay — the Relay agent loop in a terminal.
//
// Nothing here reimplements the agent. The main process modules do the work and
// this file only boots them without Electron (see electron-shim.ts), chooses a
// provider, and paints the event stream. Everything that touches the model, the
// filesystem or the approval rules is the same code the desktop app runs, so a
// chat opened here is the same chat the app shows in the sidebar.

import { promises as fs } from 'node:fs'
import { basename, isAbsolute, resolve } from 'node:path'
import type { AgentEvent, AppSettings, Block, Chat, ChatSummary, ID } from '@shared/types'
import { agentRunner, setPromptOverride } from '../main/agent/runner'
import { chatStore } from '../main/chats'
import { instructionStore } from '../main/instructions'
import { modelPromptsStore } from '../main/model-prompts'
import { providerService } from '../main/providers/service'
import { describeProviderError } from '../main/providers/http'
import { settingsStore } from '../main/settings'
import { skillStore } from '../main/skills'
import { paths } from '../main/paths'
import { workflowStore } from '../main/workflows'
import { parseArgs, USAGE, type CliOptions } from './args'
import { LineReader } from './input'
import { formatUsage, paint, Renderer } from './render'

const VERSION = typeof __PRISM_VERSION__ === 'string' ? __PRISM_VERSION__ : '0.0.0'
const PREFERRED_MODEL = /^claude-opus-5-5$/

interface Session {
  chat: Chat
  providerId: ID
  model: string
}

class Cli {
  private readonly color: boolean
  private readonly renderer: Renderer
  private readonly input = new LineReader()
  private session?: Session
  private busy = false
  private interrupted = false
  private pendingApproval: string | undefined

  constructor(private readonly opts: CliOptions) {
    this.color = !opts.noColor && process.stdout.isTTY === true
    this.renderer = new Renderer(this.color, opts.showReasoning)
  }

  // Boot

  async run(): Promise<number> {
    await Promise.all([
      settingsStore.load(),
      chatStore.load(),
      instructionStore.load(),
      modelPromptsStore.load(),
      workflowStore.load(),
      skillStore.load(),
      providerService.load()
    ])
    await this.installPromptOverride()

    const target = this.resolveProvider()
    if (this.opts.listProviders) return this.listProviders(target)
    if (this.opts.listChats) return this.listChats()
    if (this.opts.listModels) return this.listModels(target)

    this.session = await this.openSession(target)
    this.subscribe()

    if (this.opts.maxSteps !== undefined) {
      const n = Number.isFinite(this.opts.maxSteps) ? Math.max(1, Math.trunc(this.opts.maxSteps)) : undefined
      if (n) settingsStore.update({ agent: { maxSteps: n } })
    }

    if (this.opts.prompt && this.opts.prompt.trim()) return this.runOneShot(this.opts.prompt)
    return this.runInteractive()
  }

  /** --system-prompt / --append-prompt, session only, never written to disk. */
  private async installPromptOverride(): Promise<void> {
    const { systemPromptFile, appendPromptFile } = this.opts
    if (!systemPromptFile && !appendPromptFile) return
    const read = async (file: string): Promise<string> => {
      const abs = isAbsolute(file) ? file : resolve(process.cwd(), file)
      try {
        return await fs.readFile(abs, 'utf8')
      } catch (err) {
        throw new Error(`Could not read ${abs}: ${(err as Error).message}`)
      }
    }
    const replacement = systemPromptFile ? await read(systemPromptFile) : undefined
    const addition = appendPromptFile ? await read(appendPromptFile) : undefined
    if (replacement === undefined && addition === undefined) return
    // resolve() runs per step, so the override lives for every turn of this session
    setPromptOverride(() =>
      replacement !== undefined ? { text: replacement, replace: true } : { text: addition ?? '', replace: false }
    )
    const source = replacement !== undefined ? systemPromptFile! : appendPromptFile!
    const bytes = (replacement ?? addition ?? '').length
    this.note(
      `${replacement !== undefined ? 'replacing' : 'appending'} the system prompt with ${source} ` +
        `(${bytes.toLocaleString('en-US')} chars, this session only)`
    )
  }

  // Provider / model choice

  private resolveProvider(): { config: ReturnType<typeof providerService.list>[number] } {
    const settings = settingsStore.get()
    const list = providerService.list()
    if (!list.length) throw new Error(`No providers are configured. Add one in the Relay app (${paths.providers}).`)

    let config = this.opts.provider
      ? list.find((c) => c.id === this.opts.provider || c.name.toLowerCase() === this.opts.provider!.toLowerCase())
      : undefined
    if (this.opts.provider && !config) {
      throw new Error(`No provider named "${this.opts.provider}". Try --list-providers.`)
    }
    if (!config) config = list.find((c) => c.id === settings.defaultProviderId)
    if (!config || !config.enabled) config = list.find((c) => c.enabled)
    if (!config) throw new Error('Every configured provider is turned off. Turn one on in the Relay app.')
    return { config }
  }

  private pickModel(config: ReturnType<typeof providerService.list>[number]): string {
    if (this.opts.model) return this.opts.model
    const settings = settingsStore.get()
    if (config.id === settings.defaultProviderId && settings.defaultModelId) return settings.defaultModelId
    const preferred = config.models.find((m) => PREFERRED_MODEL.test(m.id))
    if (preferred) return preferred.id
    const first = config.models[0]
    if (!first) throw new Error(`"${config.name}" has no models. Add one in the Relay app, or pass --model.`)
    return first.id
  }

  // Sessions

  private async openSession(target: { config: ReturnType<typeof providerService.list>[number] }): Promise<Session> {
    const providerId = target.config.id
    const model = this.pickModel(target.config)

    if (this.opts.resume) {
      const chat = chatStore.get(this.opts.resume)
      if (!chat) throw new Error(`No chat with id "${this.opts.resume}". Try --list-chats.`)
      return { chat, providerId: chat.providerId ?? providerId, model: chat.modelId ?? model }
    }

    if (this.opts.continueLast) {
      const recent = chatStore.list()[0]
      const chat = recent ? chatStore.get(recent.id) : null
      if (chat) return { chat, providerId: chat.providerId ?? providerId, model: chat.modelId ?? model }
      this.note('No earlier chat to continue; starting a new one.')
    }

    const folders = await this.resolveFolders()
    const chat = await chatStore.create({ providerId, modelId: model, folders })
    if (this.opts.mode) chatStore.update(chat.id, { permissionMode: this.opts.mode })
    return { chat: chatStore.get(chat.id) ?? chat, providerId, model }
  }

  private async resolveFolders(): Promise<string[]> {
    const out: string[] = []
    for (const raw of this.opts.folders) {
      const abs = isAbsolute(raw) ? raw : resolve(process.cwd(), raw)
      const stat = await fs.stat(abs).catch(() => null)
      if (!stat?.isDirectory()) throw new Error(`--folder ${raw} is not a directory.`)
      out.push(abs)
    }
    if (out.length) return out
    const defaults = settingsStore.get().defaultFolders.filter(isAbsolute)
    for (const dir of defaults) {
      const stat = await fs.stat(dir).catch(() => null)
      if (stat?.isDirectory()) out.push(dir)
    }
    if (!out.length) out.push(process.cwd())
    return out
  }

  private current(): Session {
    if (!this.session) throw new Error('No session is open.')
    return this.session
  }

  // One-shot

  private async runOneShot(prompt: string): Promise<number> {
    const session = this.current()
    const done = this.send(prompt)
    await done
    this.renderer.finish()
    const usage = this.lastUsage(session.chat.id)
    if (usage) process.stderr.write(paint(usage, 'grey', this.color) + '\n')
    return this.interrupted ? 130 : 0
  }

  private lastUsage(chatId: ID): string {
    const chat = chatStore.get(chatId)
    const last = [...(chat?.messages ?? [])].reverse().find((m) => m.role === 'assistant')
    if (!last || last.role !== 'assistant') return ''
    const text = formatUsage(last.usage)
    if (!text) return ''
    const stop = last.stopReason ? ` · stopped: ${last.stopReason}` : ''
    return `${text}${stop}`
  }

  // Interactive

  private async runInteractive(): Promise<number> {
    const session = this.current()
    const settings = settingsStore.get()
    this.banner(session, settings)

    // Ctrl+C: stop the running turn, or leave when idle.
    process.on('SIGINT', () => {
      if (this.busy) {
        this.interrupted = true
        agentRunner.stop(this.current().chat.id)
        process.stdout.write(`\n${paint('· stopping', 'grey', this.color)}\n`)
        return
      }
      this.close(0)
    })

    for (;;) {
      // readline's own printing cannot be used here: the approval cards share stdin
      process.stdout.write(paint('❯ ', 'cyan', this.color))
      const line = await this.input.next()
      if (line === null) break
      const text = line.trim()
      if (!text) continue
      if (text.startsWith('/')) {
        const leave = await this.command(text)
        if (leave) break
        continue
      }
      await this.send(text)
      this.renderer.finish()
      const usage = this.lastUsage(session.chat.id)
      if (usage) process.stderr.write(paint(usage, 'grey', this.color) + '\n')
    }
    return 0
  }

  private banner(session: Session, settings: AppSettings): void {
    const folderList = session.chat.folders.map((f) => basename(f) || f).join(', ') || 'none'
    const lines = [
      `${paint('relay', 'bold', this.color)} ${paint(VERSION, 'grey', this.color)} ${paint('/help for commands', 'grey', this.color)}`,
      `${paint('model', 'grey', this.color)}    ${session.model} ${paint(`(${this.providerName(session.providerId)})`, 'grey', this.color)}`,
      `${paint('folders', 'grey', this.color)}  ${folderList}`,
      `${paint('mode', 'grey', this.color)}     ${session.chat.permissionMode} ${paint(`· effort ${settings.agent.effort}`, 'grey', this.color)} ${paint(`· chat ${session.chat.id.slice(0, 8)}`, 'grey', this.color)}`,
      `${paint('prompt', 'grey', this.color)}   ${this.describePrompt(session, settings)}`
    ]
    process.stdout.write(lines.join('\n') + '\n\n')
  }

  /** One line explaining where this chat's system prompt comes from. */
  private describePrompt(session: Session, settings: AppSettings): string {
    const files = modelPromptsStore.list()
    const key = `${session.providerId}|${session.model}`
    const stored = files[key]
    if (this.opts.systemPromptFile) return `--system-prompt (replacement, ${this.opts.systemPromptFile})`
    if (this.opts.appendPromptFile) return `built-in + --append-prompt (${this.opts.appendPromptFile})`
    if (stored?.text?.trim()) {
      const kind = stored.replace ? 'replacement' : 'append'
      return `model-prompts.json for ${key} (${kind}, ${stored.text.length.toLocaleString('en-US')} chars)`
    }
    const custom = instructionStore.text().trim()
    if (settings.agent.useCustomSystemPrompt && custom) return 'instructions.md (useCustomSystemPrompt)'
    return 'built-in'
  }

  private providerName(id: ID): string {
    return providerService.list().find((c) => c.id === id)?.name ?? id
  }

  // Slash commands. Returns true when the session should end.

  private async command(input: string): Promise<boolean> {
    const [name, ...rest] = input.slice(1).split(/\s+/)
    const arg = rest.join(' ').trim()
    const session = this.current()
    switch (name.toLowerCase()) {
      case 'help':
        process.stdout.write(USAGE + '\n')
        return false
      case 'exit':
      case 'quit':
        this.close(0)
        return true
      case 'new': {
        const folders = session.chat.folders
        const chat = await chatStore.create({ providerId: session.providerId, modelId: session.model, folders })
        if (this.opts.mode) chatStore.update(chat.id, { permissionMode: this.opts.mode })
        this.session = { chat: chatStore.get(chat.id) ?? chat, providerId: session.providerId, model: session.model }
        this.renderer.reset()
        this.note(`new chat ${this.session.chat.id.slice(0, 8)}`)
        return false
      }
      case 'chat': {
        if (!arg) {
          this.listChats()
          return false
        }
        const chat = chatStore.get(arg)
        if (!chat) {
          this.note(`no chat with id "${arg}"`)
          return false
        }
        this.session = { chat, providerId: chat.providerId ?? session.providerId, model: chat.modelId ?? session.model }
        this.renderer.reset()
        this.note(`switched to ${chat.title} (${chat.id.slice(0, 8)})`)
        return false
      }
      case 'model': {
        if (!arg) {
          this.listModels({ config: this.providerConfig(session.providerId) })
          return false
        }
        session.model = arg
        chatStore.update(session.chat.id, { modelId: arg })
        session.chat = chatStore.get(session.chat.id) ?? session.chat
        this.note(`model is now ${arg}`)
        return false
      }
      case 'provider': {
        if (!arg) {
          this.listProviders({ config: this.providerConfig(session.providerId) })
          return false
        }
        const target = this.resolveProviderByName(arg)
        session.providerId = target.id
        session.model = this.pickModel(target)
        chatStore.update(session.chat.id, { providerId: target.id, modelId: session.model })
        session.chat = chatStore.get(session.chat.id) ?? session.chat
        this.note(`provider is now ${target.name}, model ${session.model}`)
        return false
      }
      case 'mode': {
        const mode = arg as Chat['permissionMode']
        if (!['ask', 'auto-edit', 'read-only', 'yolo'].includes(mode)) {
          this.note('mode must be ask, auto-edit, read-only or yolo')
          return false
        }
        chatStore.update(session.chat.id, { permissionMode: mode })
        session.chat = chatStore.get(session.chat.id) ?? session.chat
        this.note(`permission mode is now ${mode}`)
        return false
      }
      case 'folders': {
        if (!session.chat.folders.length) this.note('no folders in this chat')
        for (const f of session.chat.folders) process.stdout.write(`  ${f}\n`)
        return false
      }
      case 'add': {
        if (!arg) {
          this.note('usage: /add <dir>')
          return false
        }
        const abs = isAbsolute(arg) ? arg : resolve(process.cwd(), arg)
        const stat = await fs.stat(abs).catch(() => null)
        if (!stat?.isDirectory()) {
          this.note(`${abs} is not a directory`)
          return false
        }
        const chat = await chatStore.addFolders(session.chat.id, [abs])
        session.chat = chat
        this.note(`added ${abs}`)
        return false
      }
      case 'stop':
        if (this.busy) agentRunner.stop(session.chat.id)
        else this.note('nothing is running')
        return false
      default:
        this.note(`unknown command /${name}. Try /help.`)
        return false
    }
  }

  private providerConfig(id: ID) {
    const config = providerService.list().find((c) => c.id === id)
    if (!config) throw new Error(`Provider ${id} disappeared.`)
    return config
  }

  private resolveProviderByName(name: string) {
    const list = providerService.list()
    const found = list.find((c) => c.id === name || c.name.toLowerCase() === name.toLowerCase())
    if (!found) throw new Error(`No provider named "${name}". Try --list-providers.`)
    if (!found.enabled) throw new Error(`"${found.name}" is turned off in the Relay app.`)
    return found
  }

  // Sending a turn

  private send(text: string): Promise<void> {
    const session = this.current()
    this.busy = true
    this.interrupted = false
    this.renderer.reset()
    return new Promise<void>((resolveSend) => {
      const off = agentRunner.onEvent((event) => {
        if (event.chatId !== session.chat.id) return
        if (event.type === 'message' && event.message.role === 'assistant') {
          this.renderer.render(event.message)
          return
        }
        if (event.type === 'notice') {
          process.stdout.write(`\n${paint(`· ${event.text}`, event.level === 'error' ? 'red' : 'grey', this.color)}\n`)
          return
        }
        if (event.type === 'status' && !event.busy) {
          off()
          this.busy = false
          this.pendingApproval = undefined
          const fresh = chatStore.get(session.chat.id)
          if (fresh) this.session = { ...session, chat: fresh }
          resolveSend()
        }
      })
      agentRunner.send(session.chat.id, { text, attachmentIds: [] }).catch((err) => {
        off()
        this.busy = false
        process.stdout.write(`\n${paint(`· ${describeProviderError(err)}`, 'red', this.color)}\n`)
        resolveSend()
      })
    })
  }

  // Events from the runner that are not tied to one turn

  private subscribe(): void {
    agentRunner.onEvent((event: AgentEvent) => {
      if (event.type !== 'message' || event.message.role !== 'assistant') return
      // An approval card is part of the snapshot: ask the moment it appears.
      const waiting = event.message.blocks.find(
        (b): b is Extract<Block, { type: 'tool' }> => b.type === 'tool' && b.status === 'awaiting_approval'
      )
      if (!waiting) {
        this.pendingApproval = undefined
        return
      }
      if (this.pendingApproval === waiting.id) return
      this.pendingApproval = waiting.id
      void this.askApproval(event.chatId, waiting.id, waiting.name, waiting.input as Record<string, unknown>)
    })
  }

  private async askApproval(chatId: ID, toolCallId: string, toolName: string, input: Record<string, unknown>): Promise<void> {
    const detail = summarize(toolName, input)
    process.stdout.write(
      `\n${paint('? ', 'yellow', this.color)}${paint(toolName, 'bold', this.color)} ${detail}\n` +
        `${paint('  allow once [o] · always [a] · deny [d] · deny with a note [n] · ', 'grey', this.color)}`
    )
    const answer = await this.input.next()
    const choice = (answer ?? '').trim().toLowerCase()
    if (choice === 'a') {
      agentRunner.respondApproval(chatId, toolCallId, 'allow-always')
      this.note('allowed for the rest of this chat')
      return
    }
    if (choice === 'd') {
      agentRunner.respondApproval(chatId, toolCallId, 'deny')
      this.note('denied')
      return
    }
    if (choice === 'n') {
      process.stdout.write(paint('  note (sent to the model): ', 'grey', this.color))
      const note = (await this.input.next())?.trim() ?? ''
      agentRunner.respondApproval(chatId, toolCallId, 'deny', note || undefined)
      this.note(`denied${note ? `: ${note}` : ''}`)
      return
    }
    agentRunner.respondApproval(chatId, toolCallId, 'allow')
    this.note('allowed')
  }

  // Listings

  private listProviders(active: { config: ReturnType<typeof providerService.list>[number] }): number {
    const list = providerService.list()
    if (!list.length) {
      process.stdout.write('No providers are configured.\n')
      return 0
    }
    const width = Math.max(...list.map((c) => c.name.length))
    for (const c of list) {
      const flags = [c.enabled ? paint('on', 'green', this.color) : paint('off', 'grey', this.color)]
      if (c.extra?.claudeCodeAuth === true) flags.push(paint('account', 'cyan', this.color))
      else if (c.extra?.antigravityAuth === true) flags.push(paint('account', 'cyan', this.color))
      else if (c.kind === 'openai-compatible' && c.extra?.kimiCodeAuth === true) flags.push(paint('account', 'cyan', this.color))
      else if (c.hasKey) flags.push(paint('key', 'grey', this.color))
      if (c.id === active.config.id) flags.push(paint('← default', 'bold', this.color))
      process.stdout.write(`  ${c.name.padEnd(width)}  ${c.id.padEnd(28)}  ${c.kind.padEnd(18)} ${flags.join(' ')}\n`)
    }
    return 0
  }

  private listModels(target: { config: ReturnType<typeof providerService.list>[number] }): number {
    const config = target.config
    process.stdout.write(`${config.name}: ${config.models.length} models\n`)
    for (const m of config.models) {
      const flags: string[] = []
      if (PREFERRED_MODEL.test(m.id)) flags.push('preferred')
      if (m.contextWindow) flags.push(`${Math.round(m.contextWindow / 1000)}k ctx`)
      process.stdout.write(`  ${m.id.padEnd(40)} ${paint(flags.join(' · '), 'grey', this.color)}\n`)
    }
    return 0
  }

  private listChats(): number {
    const list = chatStore.list()
    if (!list.length) {
      process.stdout.write('No chats yet.\n')
      return 0
    }
    for (const c of list.slice(0, 25)) process.stdout.write(formatChatRow(c, this.color) + '\n')
    return 0
  }

  // Output helpers

  private note(text: string): void {
    process.stdout.write(`${paint(`· ${text}`, 'grey', this.color)}\n`)
  }

  private close(code: number): void {
    this.input.close()
    // the exit happens in shutdown(), after the runner's turn is on disk
    setImmediate(() => void shutdown(code))
  }
}

function summarize(toolName: string, input: Record<string, unknown>): string {
  if (toolName === 'run_command' && typeof input.command === 'string') return input.command.slice(0, 200)
  if (typeof input.path === 'string') return input.path
  if (typeof input.file_path === 'string') return input.file_path
  const json = JSON.stringify(input)
  return json.length > 2 ? json.slice(0, 200) : ''
}

function formatChatRow(c: ChatSummary, color: boolean): string {
  const when = new Date(c.updatedAt).toISOString().slice(0, 16).replace('T', ' ')
  return `  ${c.id.slice(0, 12)}  ${paint(when, 'grey', color)}  ${c.title}${c.busy ? paint(' (busy)', 'yellow', color) : ''}`
}

async function main(): Promise<number> {
  let opts: CliOptions
  try {
    opts = parseArgs(process.argv.slice(2))
  } catch (err) {
    process.stderr.write(`${(err as Error).message}\n`)
    return 2
  }
  if (opts.help) {
    process.stdout.write(USAGE + '\n')
    return 0
  }
  if (opts.version) {
    process.stdout.write(`${VERSION}\n`)
    return 0
  }
  try {
    return await new Cli(opts).run()
  } catch (err) {
    process.stderr.write(`${paint('error', 'red', !opts.noColor && process.stderr.isTTY === true)} ${(err as Error).message}\n`)
    return 1
  }
}

/** Leave, waiting for the runner to write its last turn and the store to reach the disk. */
async function shutdown(code: number): Promise<never> {
  const ids = chatStore.list().map((c) => c.id)
  for (const id of ids) if (agentRunner.isBusy(id)) agentRunner.stop(id)
  await agentRunner.whenSettled(ids, 2000)
  await Promise.allSettled(ids.map((id) => chatStore.flush(id)))
  process.exit(code)
}

void main().then((code) => shutdown(code))