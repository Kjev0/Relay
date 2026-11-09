// MCP servers (Model Context Protocol): outside tool servers the AI can call.
//
// The config lives in userData/mcp.json in the same shape Claude Code and Claude
// Desktop use, so their entries copy over unchanged:
//   { "mcpServers": { "<name>": { "command": "npx", "args": [...], "env": {...} }
//                     "<name>": { "type": "http" | "sse", "url": "...", "headers": {...} } } }
// Each enabled server is connected once and kept open. Its tools are offered to
// the model as mcp__<server>__<tool> and ask for approval like run_command does.

import { promises as fs, readdirSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js'
import { StdioClientTransport, getDefaultEnvironment } from '@modelcontextprotocol/sdk/client/stdio.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import type { McpInfo, McpServerConfig, McpServerStatus } from '@shared/types'
import { paths } from './paths'
import type { Tool } from './tools/types'
import { Emitter } from './util/emitter'

const CONNECT_TIMEOUT_MS = 30_000
const CALL_TIMEOUT_MS = 10 * 60_000
const STDERR_KEEP = 2000
const EMPTY = '{\n  "mcpServers": {}\n}\n'
const NAME_RE = /^[A-Za-z0-9_-]{1,48}$/

interface Conn {
  key: string
  config: McpServerConfig
  client?: Client
  state: McpServerStatus['state']
  error?: string
  tools: Tool[]
  toolNames: string[]
  ready: Promise<void>
}

const conns = new Map<string, Conn>()
let configs: Record<string, McpServerConfig> = {}
let text = EMPTY
let loading: Promise<void> | undefined
const events = new Emitter<McpInfo>()

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)

/** Validate mcp.json text. Throws a message a person can act on. */
export function parseConfig(raw: string): Record<string, McpServerConfig> {
  let data: unknown
  try {
    data = JSON.parse(raw)
  } catch (err) {
    throw new Error(`mcp.json is not valid JSON: ${err instanceof Error ? err.message : String(err)}`)
  }
  const servers = isObj(data) ? (data.mcpServers ?? {}) : undefined
  if (!isObj(servers)) throw new Error('mcp.json must look like { "mcpServers": { "<name>": { ... } } }.')
  const out: Record<string, McpServerConfig> = {}
  for (const [name, c] of Object.entries(servers)) {
    if (!NAME_RE.test(name)) throw new Error(`Server name "${name}" may only use letters, digits, "_" and "-" (up to 48).`)
    if (!isObj(c)) throw new Error(`Server "${name}" must be an object.`)
    if (typeof c.url === 'string') {
      if (!/^https?:\/\//i.test(c.url)) throw new Error(`Server "${name}": "url" must start with http:// or https://.`)
    } else if (typeof c.command !== 'string' || !c.command.trim()) {
      throw new Error(`Server "${name}" needs a "command" (a local server) or a "url" (a remote one).`)
    }
    if (c.args !== undefined && !(Array.isArray(c.args) && c.args.every((a) => typeof a === 'string'))) {
      throw new Error(`Server "${name}": "args" must be a list of strings.`)
    }
    for (const key of ['env', 'headers'] as const) {
      const v = c[key]
      if (v !== undefined && !(isObj(v) && Object.values(v).every((x) => typeof x === 'string'))) {
        throw new Error(`Server "${name}": "${key}" must map names to string values.`)
      }
    }
    out[name] = c as McpServerConfig
  }
  return out
}

function transportOf(c: McpServerConfig): McpServerStatus['transport'] {
  if (!c.url) return 'stdio'
  return c.type === 'sse' ? 'sse' : 'http'
}

function targetOf(c: McpServerConfig): string {
  return c.url ?? [c.command, ...(c.args ?? [])].join(' ')
}

/** mcp__<server>__<tool>, valid for every provider (^[a-zA-Z0-9_-]{1,64}$). */
export function toolName(server: string, tool: string): string {
  return `mcp__${server}__${tool.replace(/[^A-Za-z0-9_-]/g, '_')}`.slice(0, 64)
}

/** The text the model gets back from a tools/call result. */
export function resultText(res: Record<string, unknown>): string {
  const parts: string[] = []
  for (const item of Array.isArray(res.content) ? res.content : []) {
    if (!isObj(item)) continue
    if (item.type === 'text' && typeof item.text === 'string') parts.push(item.text)
    else if (item.type === 'image' || item.type === 'audio') parts.push(`[${item.type} (${String(item.mimeType ?? 'unknown type')}) returned; not shown]`)
    else if (item.type === 'resource' && isObj(item.resource)) {
      parts.push(typeof item.resource.text === 'string' ? item.resource.text : `[resource ${String(item.resource.uri ?? '')}]`)
    } else if (item.type === 'resource_link') parts.push(`[resource ${String(item.uri ?? '')}]`)
    else parts.push(JSON.stringify(item))
  }
  // structured results, and the old protocol's { toolResult } shape
  const rest = res.structuredContent ?? res.toolResult
  if (!parts.length && rest !== undefined) parts.push(typeof rest === 'string' ? rest : JSON.stringify(rest, null, 2))
  return parts.join('\n\n') || '(no output)'
}

function toTool(server: string, t: { name: string; description?: string; inputSchema?: unknown }, client: Client, name: string): Tool {
  const schema = isObj(t.inputSchema) ? t.inputSchema : {}
  return {
    spec: {
      name,
      description: `[MCP server "${server}"] ${t.description?.trim() || t.name}`,
      parameters: { ...schema, type: 'object' }
    },
    permission: 'execute',
    describe: () => `${server}: ${t.name}`,
    async run(input, ctx) {
      const res = await client.callTool({ name: t.name, arguments: input }, undefined, {
        signal: ctx.signal,
        timeout: CALL_TIMEOUT_MS,
        resetTimeoutOnProgress: true
      })
      return { output: resultText(res), isError: res.isError === true }
    }
  }
}

function withTimeout<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const limit = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} did not answer within ${ms / 1000} s.`)), ms)
  })
  return Promise.race([p, limit]).finally(() => clearTimeout(timer))
}

async function connect(name: string, conn: Conn): Promise<void> {
  const c = conn.config
  const kind = transportOf(c)
  let stderr = ''
  const transport =
    kind === 'stdio'
      ? new StdioClientTransport({
          command: c.command!,
          args: c.args ?? [],
          env: { ...getDefaultEnvironment(), ...(c.env ?? {}) },
          ...(c.cwd ? { cwd: c.cwd } : {}),
          stderr: 'pipe'
        })
      : kind === 'sse'
        ? new SSEClientTransport(new URL(c.url!), { requestInit: { headers: c.headers ?? {} } })
        : new StreamableHTTPClientTransport(new URL(c.url!), { requestInit: { headers: c.headers ?? {} } })
  if (transport instanceof StdioClientTransport) {
    transport.stderr?.on('data', (d: Buffer) => {
      stderr = (stderr + d.toString()).slice(-STDERR_KEEP)
    })
  }
  const client = new Client({ name: 'relay', version: '0.1.0' })
  conn.client = client
  try {
    await withTimeout(client.connect(transport), CONNECT_TIMEOUT_MS, `MCP server "${name}"`)
    const listed: { name: string; description?: string; inputSchema?: unknown }[] = []
    let cursor: string | undefined
    do {
      const page = await withTimeout(client.listTools(cursor ? { cursor } : undefined), CONNECT_TIMEOUT_MS, `MCP server "${name}"`)
      listed.push(...page.tools)
      cursor = page.nextCursor
    } while (cursor)
    const taken = new Set<string>()
    conn.tools = []
    conn.toolNames = []
    for (const t of listed) {
      let n = toolName(name, t.name)
      for (let i = 2; taken.has(n); i++) n = `${toolName(name, t.name).slice(0, 60)}_${i}`
      taken.add(n)
      conn.tools.push(toTool(name, t, client, n))
      conn.toolNames.push(t.name)
    }
  } catch (err) {
    await client.close().catch(() => {})
    const msg = err instanceof Error ? err.message : String(err)
    throw new Error(stderr.trim() ? `${msg}\n${stderr.trim()}` : msg)
  }
}

function status(name: string, c: McpServerConfig): McpServerStatus {
  const conn = conns.get(name)
  return {
    name,
    transport: transportOf(c),
    target: targetOf(c),
    disabled: c.disabled === true,
    state: c.disabled ? 'off' : (conn?.state ?? 'connecting'),
    ...(conn?.error ? { error: conn.error } : {}),
    tools: conn?.state === 'connected' ? conn.toolNames : []
  }
}

function info(): McpInfo {
  return { path: paths.mcp, text, servers: Object.entries(configs).map(([n, c]) => status(n, c)) }
}

const emit = () => events.emit(info())

/** Connect what is enabled and new or changed, close what was removed, disabled or changed. */
function sync(): void {
  for (const [name, conn] of conns) {
    const c = configs[name]
    if (!c || c.disabled || JSON.stringify(c) !== conn.key) {
      conns.delete(name)
      void conn.client?.close().catch(() => {})
    }
  }
  for (const [name, c] of Object.entries(configs)) {
    if (c.disabled || conns.has(name)) continue
    const conn: Conn = { key: JSON.stringify(c), config: c, state: 'connecting', tools: [], toolNames: [], ready: Promise.resolve() }
    conns.set(name, conn)
    conn.ready = connect(name, conn).then(
      () => {
        conn.state = 'connected'
      },
      (err) => {
        conn.state = 'error'
        conn.error = err instanceof Error ? err.message : String(err)
        console.warn(`[mcp] ${name} failed:`, conn.error)
      }
    )
    void conn.ready.finally(() => {
      if (conns.get(name) === conn) emit()
    })
  }
  emit()
}

async function write(next: string): Promise<void> {
  const parsed = parseConfig(next)
  await fs.mkdir(path.dirname(paths.mcp), { recursive: true })
  await fs.writeFile(paths.mcp, next, 'utf8')
  text = next
  configs = parsed
  sync()
}

function load(): Promise<void> {
  loading ??= (async () => {
    try {
      text = await fs.readFile(paths.mcp, 'utf8')
    } catch {
      text = EMPTY
    }
    try {
      configs = parseConfig(text)
    } catch (err) {
      // a broken file connects nothing; the settings page shows the text so it can be fixed
      console.warn('[mcp]', err instanceof Error ? err.message : err)
      configs = {}
    }
    sync()
  })()
  return loading
}

function serialize(servers: Record<string, McpServerConfig>): string {
  let base: Record<string, unknown> = {}
  try {
    const parsed: unknown = JSON.parse(text)
    if (isObj(parsed)) base = parsed
  } catch {
    // rewritten from scratch below
  }
  return `${JSON.stringify({ ...base, mcpServers: servers }, null, 2)}\n`
}

/** Where Claude Code (user scope) and Claude Desktop keep their MCP servers. */
function claudeConfigFiles(): string[] {
  const home = os.homedir()
  const desktopDir =
    process.platform === 'win32'
      ? path.join(process.env.APPDATA || path.join(home, 'AppData', 'Roaming'), 'Claude')
      : process.platform === 'darwin'
        ? path.join(home, 'Library', 'Application Support', 'Claude')
        : path.join(process.env.XDG_CONFIG_HOME || path.join(home, '.config'), 'Claude')
  const files = [path.join(home, '.claude.json'), path.join(desktopDir, 'claude_desktop_config.json')]
  // the Store build of Claude Desktop keeps its data in %LOCALAPPDATA%\Claude-Data\<package id>\
  if (process.platform === 'win32') {
    const dataRoot = path.join(process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local'), 'Claude-Data')
    try {
      for (const d of readdirSync(dataRoot)) files.push(path.join(dataRoot, d, 'claude_desktop_config.json'))
    } catch {
      // no Store install
    }
  }
  return files
}

/** Entries from Claude's files that are not in `existing` yet, with names made valid for Relay. */
export function claudeServers(files: unknown[], existing: Record<string, McpServerConfig>): Record<string, McpServerConfig> {
  const added: Record<string, McpServerConfig> = {}
  for (const data of files) {
    const servers = isObj(data) && isObj(data.mcpServers) ? data.mcpServers : {}
    for (const [raw, c] of Object.entries(servers)) {
      const name = raw.replace(/[^A-Za-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48) || 'server'
      if (name in existing || name in added) continue
      try {
        parseConfig(JSON.stringify({ mcpServers: { [name]: c } }))
      } catch {
        continue
      }
      added[name] = c as McpServerConfig
    }
  }
  return added
}

export const mcp = {
  load,

  /** Wait (bounded) for servers still connecting, so a run starts with their tools. */
  async ready(): Promise<void> {
    await load()
    await withTimeout(Promise.allSettled([...conns.values()].map((c) => c.ready)), CONNECT_TIMEOUT_MS + 1000, 'MCP servers').catch(() => {})
  },

  /** Tools of every connected server, in a stable order. */
  tools(): Tool[] {
    return [...conns.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .flatMap(([, c]) => (c.state === 'connected' ? c.tools : []))
  },

  async get(): Promise<McpInfo> {
    await load()
    return info()
  },

  /** Replace mcp.json. Rejects invalid text without writing it. */
  async set(next: string): Promise<McpInfo> {
    await load()
    await write(next)
    return info()
  },

  async setEnabled(name: string, enabled: boolean): Promise<McpInfo> {
    await load()
    const c = configs[name]
    if (!c) throw new Error(`There is no MCP server named "${name}".`)
    const { disabled: _drop, ...rest } = c
    await write(serialize({ ...configs, [name]: enabled ? rest : { ...rest, disabled: true } }))
    return info()
  },

  /** Copy the servers Claude Code and Claude Desktop use into mcp.json; existing names are kept. */
  async importFromClaude(): Promise<{ added: string[]; info: McpInfo }> {
    await load()
    const files: unknown[] = []
    for (const file of claudeConfigFiles()) {
      try {
        files.push(JSON.parse(await fs.readFile(file, 'utf8')))
      } catch {
        // missing or unreadable: nothing to import from it
      }
    }
    const added = claudeServers(files, configs)
    const names = Object.keys(added)
    if (names.length) await write(serialize({ ...configs, ...added }))
    return { added: names, info: info() }
  },

  async reconnect(name: string): Promise<McpInfo> {
    await load()
    const conn = conns.get(name)
    if (conn) {
      conns.delete(name)
      await conn.client?.close().catch(() => {})
    }
    sync()
    return info()
  },

  onChanged(cb: (info: McpInfo) => void) {
    return events.on(cb)
  },

  /** Stop every server (local ones are child processes). */
  async closeAll(): Promise<void> {
    const all = [...conns.values()]
    conns.clear()
    await Promise.allSettled(all.map((c) => c.client?.close()))
  }
}
