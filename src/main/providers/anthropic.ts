// src/main/providers/anthropic.ts
// Anthropic Messages API (POST /v1/messages, SSE). Also works for
// Anthropic-compatible endpoints (DeepSeek /anthropic, Ollama /v1/messages):
// request fields only Claude understands are sent only to Claude model ids.

import { promises as fs } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { Effort, ModelInfo } from '@shared/types'
import {
  baseUrl,
  clampMaxTokens,
  CONTEXT_RE,
  configHeaders,
  extraBool,
  parseToolArguments,
  parseWire,
  requestJSON,
  safeToolId,
  streamEndedEarly,
  streamSSE,
  unwrapReplay,
  type SSEMessage,
  type Wire
} from './http'
import {
  ProviderError,
  type ChatRequest,
  type InputPart,
  type ProviderContext,
  type ProviderDefinition,
  type StopReason,
  type StreamEvent
} from './types'

const API_VERSION = '2023-06-01'
const DEFAULT_BASE = 'https://api.anthropic.com'
const FALLBACK_BETA = 'server-side-fallback-2026-07-01'
const IMAGE_TYPES = new Set(['image/jpeg', 'image/png', 'image/gif', 'image/webp'])

const claude = (id: string, label: string): ModelInfo => ({
  id,
  label,
  contextWindow: 1_000_000,
  maxOutput: 128_000,
  vision: true,
  tools: true,
  reasoning: true
})

export const ANTHROPIC_MODELS: ModelInfo[] = [
  claude('claude-opus-5-5', 'Claude Opus 5.5'),
  claude('claude-sonnet-5-5', 'Claude Sonnet 5.5'),
  claude('claude-haiku-5-5', 'Claude Haiku 5.5'),
  claude('claude-fable-5-1', 'Claude Fable 5.1')
]

// Model capabilities. The Models API has exact flags, but ModelInfo does not
// carry them, so the request shape is derived from the model id.

interface ClaudeCaps {
  /** modern = adaptive thinking + effort; budget = thinking.budget_tokens; legacy = no thinking; other = not a Claude id */
  style: 'modern' | 'budget' | 'legacy' | 'other'
  display: boolean
  maxEffort: boolean
  /** How effort 'none' is honoured. */
  off: 'omit' | 'disabled' | 'between_tools' | 'impossible'
  /** Rejects temperature / top_p / top_k. */
  noSampling: boolean
}

const OTHER: ClaudeCaps = { style: 'other', display: false, maxEffort: false, off: 'omit', noSampling: false }
const LEGACY: ClaudeCaps = { ...OTHER, style: 'legacy' }
const BUDGET: ClaudeCaps = { ...OTHER, style: 'budget' }

export function claudeCaps(model: string): ClaudeCaps {
  const id = model.toLowerCase()
  const m = /claude-(opus|sonnet|haiku|fable|mythos)-(\d+)(?:-(\d{1,2})(?!\d))?/.exec(id)
  if (!m) return id.includes('claude') ? LEGACY : OTHER
  const line = m[1]
  const v = Number(m[2]) * 100 + (m[3] ? Number(m[3]) : 0)
  if (line === 'fable' || line === 'mythos') {
    return { style: 'modern', display: true, maxEffort: true, off: 'impossible', noSampling: true }
  }
  if (line === 'opus') {
    if (v < 406) return BUDGET
    return { style: 'modern', display: v >= 407, maxEffort: true, off: v >= 500 ? 'impossible' : 'omit', noSampling: v >= 407 }
  }
  if (line === 'sonnet') {
    if (v < 406) return BUDGET
    return { style: 'modern', display: v >= 500, maxEffort: v >= 500, off: v >= 500 ? 'between_tools' : 'omit', noSampling: false }
  }
  // haiku
  if (v < 500) return BUDGET
  return { style: 'modern', display: true, maxEffort: true, off: 'disabled', noSampling: false }
}

const BUDGETS: Record<Exclude<Effort, 'none'>, number> = { low: 2048, medium: 8192, high: 16_384, max: 32_768 }

function thinkingFields(caps: ClaudeCaps, effort: Effort | undefined, maxTokens: number): { fields: Record<string, unknown>; thinking: boolean } {
  if (caps.style === 'modern') {
    const adaptive = { type: 'adaptive', ...(caps.display ? { display: 'summarized' } : {}) }
    if (effort === undefined) return { fields: { thinking: adaptive }, thinking: true }
    if (effort === 'none') {
      const low = { output_config: { effort: 'low' } }
      if (caps.off === 'impossible') return { fields: { thinking: adaptive, ...low }, thinking: true }
      if (caps.off === 'between_tools') return { fields: { thinking: { type: 'between_tools' }, ...low }, thinking: true }
      if (caps.off === 'disabled') return { fields: { thinking: { type: 'disabled' }, ...low }, thinking: false }
      return { fields: low, thinking: false }
    }
    const level = effort === 'max' && !caps.maxEffort ? 'high' : effort
    return { fields: { thinking: adaptive, output_config: { effort: level } }, thinking: true }
  }
  if (caps.style === 'budget' && effort && effort !== 'none') {
    // budget_tokens must be at least 1024 and below max_tokens
    const budget = Math.min(BUDGETS[effort], maxTokens - 1)
    if (budget >= 1024) return { fields: { thinking: { type: 'enabled', budget_tokens: budget } }, thinking: true }
  }
  return { fields: {}, thinking: false }
}

// Request

type ABlock = Record<string, unknown>

function userBlocks(parts: InputPart[]): ABlock[] {
  const out: ABlock[] = []
  for (const p of parts) {
    if (p.type === 'text') {
      if (p.text) out.push({ type: 'text', text: p.text })
    } else if (p.type === 'image') {
      if (IMAGE_TYPES.has(p.mediaType)) out.push({ type: 'image', source: { type: 'base64', media_type: p.mediaType, data: p.base64 } })
      else out.push({ type: 'text', text: `[Image in ${p.mediaType} format was skipped: Claude accepts JPEG, PNG, GIF and WebP.]` })
    } else {
      out.push({ type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: p.base64 }, title: p.name })
    }
  }
  return out
}

/**
 * Replayed content for Claude is only usable when every thinking block is
 * intact (signed). Anthropic-compatible servers (DeepSeek, Ollama) never sign
 * their thinking but may need it back during tool use, so theirs is replayed as is.
 */
function replayContent(replay: unknown, requireSignatures: boolean, callIds: string[]): ABlock[] | undefined {
  const data = unwrapReplay(replay)
  const content = data?.content
  if (!Array.isArray(content) || content.length === 0) return undefined
  const used: string[] = []
  for (const b of content) {
    if (!b || typeof b !== 'object') return undefined
    if (requireSignatures && b.type === 'thinking' && !b.signature) return undefined
    if (b.type === 'tool_use') used.push(String(b.id))
  }
  // every tool_use needs a tool_result next; a call the history dropped (chats saved before the runner fix) has none
  if (used.length !== callIds.length || used.some((id) => !callIds.includes(id))) return undefined
  return content as ABlock[]
}

function buildBody(ctx: ProviderContext, req: ChatRequest, firstParty: boolean): Record<string, unknown> {
  const caps = claudeCaps(req.model)
  const messages: Array<{ role: 'user' | 'assistant'; content: ABlock[] }> = []
  const push = (role: 'user' | 'assistant', blocks: ABlock[]): void => {
    if (blocks.length === 0) return
    const last = messages[messages.length - 1]
    if (last && last.role === role) last.content.push(...blocks)
    else messages.push({ role, content: blocks })
  }

  for (const m of req.messages) {
    if (m.role === 'user') {
      push('user', userBlocks(m.content))
    } else if (m.role === 'assistant') {
      // Same provider and model: the exact block array (thinking signatures, order) or the API answers 400.
      const exact =
        m.replay !== undefined
          ? replayContent(m.replay, caps.style !== 'other', (m.toolCalls ?? []).map((c) => c.id))
          : undefined
      push(
        'assistant',
        exact ?? [
          // whitespace-only text blocks are rejected with a 400
          ...(m.text.trim() ? [{ type: 'text', text: m.text }] : []),
          ...(m.toolCalls ?? []).map((c) => ({ type: 'tool_use', id: safeToolId(c.id), name: c.name, input: c.input }))
        ]
      )
    } else {
      // Consecutive results merge into the single user turn the API requires, tool_result blocks first.
      push('user', [
        {
          type: 'tool_result',
          tool_use_id: safeToolId(m.toolCallId),
          content: m.content || '(no output)',
          ...(m.isError ? { is_error: true } : {})
        }
      ])
    }
  }

  const maxTokens = clampMaxTokens(ctx, req.model, req.maxTokens, caps.style === 'modern' ? 128_000 : undefined)
  // Anthropic rejects prefill combined with extended thinking, so drop thinking when a prefill is set.
  const { fields, thinking } = req.prefill?.trim()
    ? { fields: {} as Record<string, unknown>, thinking: false }
    : thinkingFields(caps, req.effort, maxTokens)

  if (req.prefill?.trim()) {
    push('assistant', [{ type: 'text', text: req.prefill }])
  }

  // Prompt caching: one breakpoint after tools + system, one at the end of the conversation.
  if (firstParty && caps.style !== 'other') {
    const last = messages[messages.length - 1]
    const tail = last?.role === 'user' ? last.content[last.content.length - 1] : undefined
    if (tail) last!.content[last!.content.length - 1] = { ...tail, cache_control: { type: 'ephemeral' } }
  }

  const body: Record<string, unknown> = {
    model: req.model,
    max_tokens: maxTokens,
    stream: true,
    messages,
    ...fields
  }
  if (req.system) {
    body.system = [{ type: 'text', text: req.system, ...(firstParty && caps.style !== 'other' ? { cache_control: { type: 'ephemeral' } } : {}) }]
  }
  if (req.tools.length) {
    body.tools = req.tools.map((t) => ({
      name: t.name,
      description: t.description,
      input_schema: t.parameters,
      // stream large inputs (file contents) as they are generated instead of after a long silent gap
      ...(firstParty && caps.style === 'modern' ? { eager_input_streaming: true } : {})
    }))
  }
  if (req.temperature !== undefined && !thinking && !caps.noSampling) body.temperature = req.temperature
  if (firstParty && caps.style === 'modern' && extraBool(ctx, 'serverFallback', false)) body.fallbacks = 'default'
  return body
}

// Stream

const STOP_MAP: Record<string, StopReason> = {
  end_turn: 'end',
  stop_sequence: 'end',
  pause_turn: 'end',
  tool_use: 'tool_use',
  max_tokens: 'max_tokens',
  model_context_window_exceeded: 'context_window',
  refusal: 'refusal'
}

function errorFromEvent(ev: Wire): ProviderError {
  const t: string = ev?.error?.type ?? 'api_error'
  const msg: string = ev?.error?.message ?? t
  const kind =
    t === 'overloaded_error'
      ? 'overloaded'
      : t === 'rate_limit_error'
        ? 'rate_limit'
        : t === 'api_error' || t === 'timeout_error'
          ? 'server'
          : t === 'invalid_request_error'
            ? CONTEXT_RE.test(msg)
              ? 'context_length'
              : 'bad_request'
            : t === 'authentication_error'
              ? 'auth'
              : t === 'permission_error'
                ? 'permission'
                : t === 'billing_error'
                  ? 'quota'
                  : 'unknown'
  return new ProviderError(msg, kind)
}

async function* mapStream(sse: AsyncIterable<SSEMessage>): AsyncGenerator<StreamEvent> {
  // Every block in arrival order, kept verbatim for replay (thinking signatures, server-tool and unknown blocks).
  const blocks: Wire[] = []
  const json = new Map<number, string>()
  const usage: { inputTokens?: number; outputTokens?: number; cacheReadTokens?: number; cacheWriteTokens?: number } = {}
  let providerStop: string | undefined
  let finished = false

  for await (const msg of sse) {
    if (msg.event === 'ping' || !msg.data) continue
    const ev: Wire = parseWire(msg.data, 'anthropic')
    switch (ev.type) {
      case 'message_start': {
        const u = ev.message?.usage ?? {}
        usage.inputTokens = u.input_tokens
        usage.outputTokens = u.output_tokens
        usage.cacheReadTokens = u.cache_read_input_tokens ?? undefined
        usage.cacheWriteTokens = u.cache_creation_input_tokens ?? undefined
        break
      }
      case 'content_block_start': {
        const cb = ev.content_block ?? {}
        if (cb.type === 'tool_use') {
          blocks[ev.index] = { type: 'tool_use', id: cb.id, name: cb.name, input: {} }
          json.set(ev.index, '')
          yield { type: 'tool_call_start', id: cb.id, name: cb.name }
        } else if (cb.type === 'thinking') {
          blocks[ev.index] = { type: 'thinking', thinking: cb.thinking ?? '', signature: cb.signature ?? '' }
        } else if (cb.type === 'text') {
          blocks[ev.index] = { type: 'text', text: cb.text ?? '' }
          if (cb.text) yield { type: 'text', delta: cb.text }
        } else {
          blocks[ev.index] = structuredClone(cb) // redacted_thinking (complete at start), server tools, fallback, future types
        }
        break
      }
      case 'content_block_delta': {
        const b = blocks[ev.index]
        const d = ev.delta ?? {}
        if (!b) break
        if (d.type === 'text_delta' && b.type === 'text') {
          b.text += d.text ?? ''
          if (d.text) yield { type: 'text', delta: d.text }
        } else if (d.type === 'thinking_delta' && b.type === 'thinking') {
          b.thinking += d.thinking ?? ''
          if (d.thinking) yield { type: 'reasoning', delta: d.thinking }
        } else if (d.type === 'signature_delta' && b.type === 'thinking') {
          b.signature += d.signature ?? ''
        } else if (d.type === 'input_json_delta' && b.type === 'tool_use') {
          json.set(ev.index, (json.get(ev.index) ?? '') + (d.partial_json ?? ''))
          if (d.partial_json) yield { type: 'tool_call_delta', id: b.id, delta: d.partial_json }
        } else if (d.type === 'citations_delta' && b.type === 'text') {
          ;(b.citations ??= []).push(d.citation)
        }
        break
      }
      case 'content_block_stop': {
        const b = blocks[ev.index]
        if (b?.type === 'tool_use') {
          const parsed = parseToolArguments(json.get(ev.index))
          b.input = parsed.value
          yield {
            type: 'tool_call',
            call: { id: b.id, name: b.name, input: parsed.value, ...(parsed.error ? { parseError: parsed.error } : {}) }
          }
        }
        break
      }
      case 'message_delta': {
        if (ev.delta?.stop_reason) providerStop = ev.delta.stop_reason
        const u = ev.usage ?? {} // cumulative counts
        if (u.output_tokens != null) usage.outputTokens = u.output_tokens
        if (u.input_tokens != null) usage.inputTokens = u.input_tokens
        if (u.cache_read_input_tokens != null) usage.cacheReadTokens = u.cache_read_input_tokens
        if (u.cache_creation_input_tokens != null) usage.cacheWriteTokens = u.cache_creation_input_tokens
        break
      }
      case 'message_stop':
        finished = true
        break
      case 'error':
        throw errorFromEvent(ev)
      default:
        break // unknown event types must be ignored (Anthropic versioning policy)
    }
  }
  if (!finished && !providerStop) throw streamEndedEarly()

  // Empty and whitespace-only text blocks are rejected on replay; everything else goes back untouched.
  const content = blocks.filter((b) => b && !(b.type === 'text' && !String(b.text ?? '').trim()))
  yield { type: 'usage', usage }
  yield { type: 'replay', data: { content } }
  yield { type: 'done', stopReason: STOP_MAP[providerStop ?? ''] ?? 'end' }
}

// Claude Code OAuth credential reader + refresher
const CLAUDE_CODE_CRED_PATHS = [
  join(homedir(), '.claude', '.credentials.json'),
  join(homedir(), '.claude', 'credentials.json')
]
// Public Claude Code OAuth client id. The refresh endpoint rejects anything else.
const CLAUDE_CODE_CLIENT_ID = '9d1c250a-e61b-44d9-88ed-5944d1962f5e'
const CLAUDE_CODE_OAUTH_TOKEN_URL = 'https://api.anthropic.com/v1/oauth/token'
// Refresh when the access token is this close to expiry (ms).
const REFRESH_SKEW_MS = 60_000

interface ClaudeCodeCreds {
  token: string
}

interface StoredCreds {
  path: string
  raw: Record<string, unknown>
  /** Which nested key holds the oauth object: '' means top-level. */
  nest: '' | 'claudeAiOauth'
  accessToken: string
  refreshToken?: string
  expiresAt?: number
}

let cachedCreds: { token: string; readAt: number; expiresAt?: number } | undefined
let refreshInFlight: Promise<string> | null = null

async function loadStoredCreds(): Promise<StoredCreds | undefined> {
  for (const p of CLAUDE_CODE_CRED_PATHS) {
    try {
      const raw = await fs.readFile(p, 'utf8')
      const data = JSON.parse(raw) as Record<string, unknown>
      // the file ships as { claudeAiOauth: { accessToken, refreshToken, expiresAt } }
      // or flat { accessToken, refreshToken, expiresAt } / legacy { token }
      const inner =
        data.claudeAiOauth && typeof data.claudeAiOauth === 'object'
          ? (data.claudeAiOauth as Record<string, unknown>)
          : undefined
      const nest: '' | 'claudeAiOauth' = inner ? 'claudeAiOauth' : ''
      const src = inner ?? data
      const accessToken =
        typeof src.accessToken === 'string'
          ? (src.accessToken as string)
          : typeof src.oauthAccessToken === 'string'
            ? (src.oauthAccessToken as string)
            : typeof (data as { token?: unknown }).token === 'string'
              ? (data as { token: string }).token
              : undefined
      if (!accessToken) continue
      const refreshToken = typeof src.refreshToken === 'string' ? (src.refreshToken as string) : undefined
      const expiresAt = typeof src.expiresAt === 'number' ? (src.expiresAt as number) : undefined
      return { path: p, raw: data, nest, accessToken, refreshToken, expiresAt }
    } catch {
      /* file missing or unreadable, try next */
    }
  }
  return undefined
}

async function writeStoredCreds(
  stored: StoredCreds,
  next: { accessToken: string; refreshToken?: string; expiresAt?: number }
): Promise<void> {
  const patch: Record<string, unknown> = {
    accessToken: next.accessToken,
    ...(next.refreshToken ? { refreshToken: next.refreshToken } : {}),
    ...(next.expiresAt ? { expiresAt: next.expiresAt } : {})
  }
  const out: Record<string, unknown> = { ...stored.raw }
  if (stored.nest === 'claudeAiOauth') {
    const inner = {
      ...((stored.raw.claudeAiOauth as Record<string, unknown> | undefined) ?? {}),
      ...patch
    }
    out.claudeAiOauth = inner
  } else {
    Object.assign(out, patch)
  }
  // 0o600 matches the Claude CLI default; harmless on Windows where mode bits are ignored.
  await fs.writeFile(stored.path, JSON.stringify(out, null, 2), { encoding: 'utf8', mode: 0o600 })
}

async function refreshAccessToken(stored: StoredCreds): Promise<string> {
  if (!stored.refreshToken) {
    throw new ProviderError(
      'Claude Code OAuth access token has expired and no refresh token is stored. Run `claude login` to re-authenticate.',
      'auth'
    )
  }
  let res: Response
  try {
    res = await fetch(CLAUDE_CODE_OAUTH_TOKEN_URL, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json',
        'user-agent': CLAUDE_CODE_USER_AGENT
      },
      body: JSON.stringify({
        grant_type: 'refresh_token',
        refresh_token: stored.refreshToken,
        client_id: CLAUDE_CODE_CLIENT_ID
      })
    })
  } catch (e) {
    throw new ProviderError(
      `Failed to reach Claude OAuth token endpoint: ${(e as Error)?.message ?? String(e)}`,
      'network'
    )
  }
  if (!res.ok) {
    const body = await res.text().catch(() => '')
    throw new ProviderError(
      `Claude Code OAuth refresh failed (${res.status}). Run \`claude login\` to re-authenticate.${body ? ` Server: ${body.slice(0, 200)}` : ''}`,
      'auth',
      res.status
    )
  }
  const data = (await res.json().catch(() => ({}))) as {
    access_token?: string
    refresh_token?: string
    expires_in?: number
  }
  if (!data.access_token) {
    throw new ProviderError('Claude Code OAuth refresh returned no access_token.', 'auth')
  }
  const expiresAt =
    typeof data.expires_in === 'number' ? Date.now() + data.expires_in * 1000 : undefined
  await writeStoredCreds(stored, {
    accessToken: data.access_token,
    refreshToken: data.refresh_token ?? stored.refreshToken,
    expiresAt
  })
  cachedCreds = { token: data.access_token, readAt: Date.now(), expiresAt }
  return data.access_token
}

async function readClaudeCodeCreds(forceRefresh = false): Promise<ClaudeCodeCreds | undefined> {
  const now = Date.now()
  if (!forceRefresh && cachedCreds && now - cachedCreds.readAt < 30_000) {
    if (!cachedCreds.expiresAt || cachedCreds.expiresAt - now > REFRESH_SKEW_MS) {
      return { token: cachedCreds.token }
    }
  }
  const stored = await loadStoredCreds()
  if (!stored) return undefined
  const needsRefresh =
    forceRefresh ||
    (stored.expiresAt !== undefined && stored.expiresAt - now <= REFRESH_SKEW_MS)
  if (needsRefresh && stored.refreshToken) {
    // Coalesce concurrent refreshes to a single POST.
    if (!refreshInFlight) {
      refreshInFlight = refreshAccessToken(stored).finally(() => {
        refreshInFlight = null
      })
    }
    const token = await refreshInFlight
    return { token }
  }
  if (needsRefresh && !stored.refreshToken) {
    throw new ProviderError(
      'Claude Code OAuth access token has expired and no refresh token is stored. Run `claude login` to re-authenticate.',
      'auth'
    )
  }
  cachedCreds = { token: stored.accessToken, readAt: now, expiresAt: stored.expiresAt }
  return { token: stored.accessToken }
}

// Anthropic rejects OAuth requests unless the first system block is exactly this string.
const CLAUDE_CODE_IDENTITY = "You are Claude Code, Anthropic's official CLI for Claude."
// Server gates OAuth requests on a minimum Claude Code version; keep this at or above it.
const CLAUDE_CODE_USER_AGENT = 'claude-cli/2.1.321 (external, cli)'

function headers(ctx: ProviderContext, betas: string[], oauthToken?: string): Record<string, string> {
  const h: Record<string, string> = { 'anthropic-version': API_VERSION, ...configHeaders(ctx) }
  if (oauthToken) {
    h['authorization'] = `Bearer ${oauthToken}`
    // x-api-key must not travel with a Bearer token: the server picks the wrong auth path and 401s.
    for (const k of Object.keys(h)) if (k.toLowerCase() === 'x-api-key') delete h[k]
    if (!Object.keys(h).some((k) => k.toLowerCase() === 'user-agent')) h['User-Agent'] = CLAUDE_CODE_USER_AGENT
  } else if (ctx.apiKey) {
    h['x-api-key'] = ctx.apiKey
  }
  const allBetas = betas.filter(Boolean).join(',')
  if (allBetas) {
    const existing = Object.keys(h).find((k) => k.toLowerCase() === 'anthropic-beta')
    if (existing) h[existing] = `${h[existing]},${allBetas}`
    else h['anthropic-beta'] = allBetas
  }
  return h
}

/** Accept base URLs pasted with or without the /v1 suffix. */
function apiBase(ctx: ProviderContext): string {
  return baseUrl(ctx, DEFAULT_BASE).replace(/\/v1$/, '')
}

function isFirstParty(base: string): boolean {
  try {
    return new URL(base).hostname === 'api.anthropic.com'
  } catch {
    return false
  }
}

export const anthropic: ProviderDefinition = {
  kind: 'anthropic',
  label: 'Anthropic',
  description: 'Claude models through the Anthropic Messages API. Also works with Anthropic-compatible endpoints.',
  icon: 'An',
  defaultBaseUrl: DEFAULT_BASE,
  baseUrlEditable: true,
  needsKey: true,
  keyUrl: 'https://platform.claude.com/settings/keys',
  docsUrl: 'https://platform.claude.com/docs/en/api/messages/create',
  canListModels: true,
  defaultModels: ANTHROPIC_MODELS,
  extraFields: [
    {
      key: 'serverFallback',
      label: 'Retry refusals on a fallback model',
      type: 'toggle',
      default: false,
      help: 'When Claude declines a request, api.anthropic.com can reroute it to another Claude model. Uses a beta header.'
    },
    {
      key: 'claudeCodeAuth',
      label: 'Use Claude Code credentials',
      type: 'toggle',
      default: false,
      help: 'Read the OAuth token from your local Claude CLI install (~/.claude/.credentials.json). Refreshes automatically. Sends requests with Claude Code\'s identity headers. No API key needed.'
    }
  ],

  async *stream(ctx, req) {
    const base = apiBase(ctx)
    const firstParty = isFirstParty(base)
    const useCC = extraBool(ctx, 'claudeCodeAuth', false)
    const body = buildBody(ctx, req, firstParty)
    const betas: string[] = []
    if (body.fallbacks) betas.push(FALLBACK_BETA)

    const prepareOAuthBody = (): void => {
      // OAuth requires the identity string to live in its OWN system block ahead of everything else.
      const identityBlock = { type: 'text', text: CLAUDE_CODE_IDENTITY }
      const existing = body.system
      const first = Array.isArray(existing) ? existing[0] : undefined
      const alreadyPrefixed =
        first && typeof first === 'object' && (first as { text?: unknown }).text === CLAUDE_CODE_IDENTITY
      if (alreadyPrefixed) return
      body.system = Array.isArray(existing)
        ? [identityBlock, ...existing]
        : typeof existing === 'string' && existing.trim()
          ? [identityBlock, { type: 'text', text: existing }]
          : [identityBlock]
    }

    const openOnce = async (force: boolean): Promise<AsyncIterable<SSEMessage>> => {
      let oauthToken: string | undefined
      if (useCC) {
        const creds = await readClaudeCodeCreds(force)
        if (!creds) {
          throw new ProviderError(
            'No usable Claude Code login in ~/.claude/.credentials.json (file missing, or token empty because the login expired). Run `claude`, then `/login`, and retry.',
            'auth'
          )
        }
        oauthToken = creds.token
        prepareOAuthBody()
      }
      return streamSSE(ctx, {
        url: `${base}/v1/messages`,
        headers: headers(ctx, betas, oauthToken),
        body,
        signal: req.signal
      })
    }

    let sse: AsyncIterable<SSEMessage>
    try {
      sse = await openOnce(false)
    } catch (e) {
      // Stale cached token or clock skew: force a refresh and retry once.
      if (useCC && e instanceof ProviderError && e.kind === 'auth') {
        sse = await openOnce(true)
      } else {
        throw e
      }
    }
    yield* mapStream(sse)
  },

  async listModels(ctx, signal) {
    const base = apiBase(ctx)
    const useCC = extraBool(ctx, 'claudeCodeAuth', false)
    const fetchPage = async (force: boolean, after?: string): Promise<Wire> => {
      let oauthToken: string | undefined
      if (useCC) {
        const creds = await readClaudeCodeCreds(force)
        if (creds) oauthToken = creds.token
      }
      return requestJSON<Wire>(ctx, {
        url: `${base}/v1/models?limit=1000${after ? `&after_id=${encodeURIComponent(after)}` : ''}`,
        headers: headers(ctx, [], oauthToken),
        signal
      })
    }
    const out: ModelInfo[] = []
    let after: string | undefined
    do {
      let page: Wire
      try {
        page = await fetchPage(false, after)
      } catch (e) {
        if (useCC && e instanceof ProviderError && e.kind === 'auth') page = await fetchPage(true, after)
        else throw e
      }
      for (const m of Array.isArray(page?.data) ? page.data : []) {
        if (typeof m?.id !== 'string') continue
        if (m.lifecycle === 'retired') continue
        const caps = m.capabilities ?? {}
        out.push({
          id: m.id,
          label: typeof m.display_name === 'string' ? m.display_name : undefined,
          contextWindow: typeof m.max_input_tokens === 'number' ? m.max_input_tokens : undefined,
          maxOutput: typeof m.max_tokens === 'number' ? m.max_tokens : undefined,
          vision: caps.image_input?.supported ?? true,
          tools: true,
          reasoning: caps.thinking?.supported ?? claudeCaps(m.id).style !== 'legacy'
        })
      }
      after = page?.has_more ? (page.last_id ?? undefined) : undefined
    } while (after)
    return out
  }
}