// OpenAI Responses API (POST /responses, SSE), stateless (store: false): we own
// the transcript and replay output items verbatim, including encrypted
// reasoning. Also serves Azure OpenAI v1 (api-key header) and xAI.

import { promises as fs } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import type { Effort, ModelInfo } from '@shared/types'
import {
  baseUrl,
  classifyCode,
  clampMaxTokens,
  configHeaders,
  extraBool,
  extraString,
  findModel,
  imagePlaceholder,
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

const DEFAULT_BASE = 'https://api.openai.com/v1'
const REASONING_IDLE_MS = 600_000

export const OPENAI_MODELS: ModelInfo[] = [
  { id: 'gpt-6.1-sol', label: 'GPT-6.1 Sol', vision: true, tools: true, reasoning: true },
  { id: 'gpt-6-astra', label: 'GPT-6 Astra', contextWindow: 1_050_000, maxOutput: 128_000, vision: true, tools: true, reasoning: true },
  { id: 'gpt-6-luna', label: 'GPT-6 Luna', vision: true, tools: true, reasoning: true }
]

/**
 * Reasoning effort for a model id. `send: false` drops the reasoning object
 * (non-reasoning models and Grok reject it). Unknown ids, such as Azure
 * deployment names, fall back to the model's `reasoning` flag.
 */
function reasoningFor(model: string, info: ModelInfo | undefined, effort: Effort | undefined): { send: boolean; effort?: string } {
  const id = model.toLowerCase()
  const pick = (none: string, max: string): { send: boolean; effort?: string } => ({
    send: true,
    effort: effort === undefined ? undefined : effort === 'none' ? none : effort === 'max' ? max : effort
  })
  if (/^gpt-6/.test(id)) return pick(id.includes('luna') ? 'none' : 'low', 'max')
  const minor = /^gpt-5\.(\d+)/.exec(id)
  if (minor) return pick('none', Number(minor[1]) >= 2 ? 'xhigh' : 'high')
  if (/^gpt-5(-|$)/.test(id)) return pick('minimal', 'high')
  if (/^o\d/.test(id) || /gpt-oss/.test(id)) return pick('low', 'high')
  if (/^(grok|gpt-4|gpt-3|chatgpt)/.test(id)) return { send: false }
  if (info?.reasoning) return pick('low', 'high')
  return { send: false }
}

// Request

function userContent(parts: InputPart[], vision: boolean): Wire[] {
  const out: Wire[] = []
  for (const p of parts) {
    if (p.type === 'text') {
      if (p.text) out.push({ type: 'input_text', text: p.text })
    } else if (p.type === 'image') {
      out.push(
        vision
          ? { type: 'input_image', image_url: `data:${p.mediaType};base64,${p.base64}`, detail: 'auto' }
          : { type: 'input_text', text: imagePlaceholder() }
      )
    } else {
      out.push({ type: 'input_file', filename: p.name, file_data: `data:application/pdf;base64,${p.base64}` })
    }
  }
  return out
}

function replayItems(replay: unknown): Wire[] | undefined {
  const items = unwrapReplay(replay)?.items
  if (!Array.isArray(items) || items.length === 0) return undefined
  const valid = items.filter((it: Wire) => it && typeof it === 'object')
  // With store:false a reasoning item without encrypted_content cannot be resolved by the server.
  const kept = valid.filter((it: Wire) => !(it.type === 'reasoning' && !it.encrypted_content))
  if (kept.length === valid.length) return kept
  // Items that still carry server ids would then point at a reasoning item that is
  // not in the request ("provided without its required reasoning item"), so send them as new items.
  return kept.map((it: Wire) => {
    const { id: _id, ...rest } = it
    return rest
  })
}

/** Whether to ask for encrypted reasoning: models that reason, never others (they answer 400). */
function wantsEncryptedReasoning(info: ModelInfo | undefined, reasoning: { send: boolean }): boolean {
  return reasoning.send || info?.reasoning === true
}

function buildBody(ctx: ProviderContext, req: ChatRequest): Record<string, unknown> {
  const info = findModel(ctx, req.model)
  const input: Wire[] = []
  for (const m of req.messages) {
    if (m.role === 'user') {
      const content = userContent(m.content, info?.vision !== false)
      if (content.length) input.push({ role: 'user', content })
    } else if (m.role === 'assistant') {
      const items = m.replay !== undefined ? replayItems(m.replay) : undefined
      if (items) {
        // stateless continuation: reasoning (encrypted_content), message and function_call items verbatim
        input.push(...items)
      } else {
        if (m.text) input.push({ role: 'assistant', content: m.text })
        for (const c of m.toolCalls ?? []) {
          input.push({ type: 'function_call', call_id: safeToolId(c.id), name: c.name, arguments: JSON.stringify(c.input) })
        }
      }
    } else {
      input.push({ type: 'function_call_output', call_id: safeToolId(m.toolCallId), output: m.content || '(no output)' })
    }
  }

  const reasoning = reasoningFor(req.model, info, req.effort)
  const summaries = extraBool(ctx, 'reasoningSummary', true)
  const body: Record<string, unknown> = {
    model: req.model,
    input,
    stream: true,
    store: false,
    max_output_tokens: clampMaxTokens(ctx, req.model, req.maxTokens, /^gpt-6/i.test(req.model) ? 128_000 : undefined)
  }
  // OpenAI returns encrypted reasoning by default under store:false, but xAI and
  // some Azure versions only when asked; without it every replayed step loses its reasoning.
  if (wantsEncryptedReasoning(info, reasoning)) body.include = ['reasoning.encrypted_content']
  // instructions are not carried between responses: resend every request
  if (req.system) body.instructions = req.system
  if (req.tools.length) {
    // strict:false because our schemas are not strict-mode compatible (the default silently tries strict)
    body.tools = req.tools.map((t) => ({ type: 'function', name: t.name, description: t.description, parameters: t.parameters, strict: false }))
    body.tool_choice = 'auto'
    body.parallel_tool_calls = true
  }
  if (reasoning.send && (reasoning.effort || summaries)) {
    body.reasoning = { ...(reasoning.effort ? { effort: reasoning.effort } : {}), ...(summaries ? { summary: 'auto' } : {}) }
  }
  if (req.temperature !== undefined && !reasoning.send) body.temperature = req.temperature
  return body
}

// Stream

async function* mapStream(sse: AsyncIterable<SSEMessage>): AsyncGenerator<StreamEvent> {
  /** Completed output items in output_index order: the stateless replay payload. */
  const items: Wire[] = []
  const fnByItemId = new Map<string, string>()
  let sawFunctionCall = false
  let usage: { inputTokens?: number; outputTokens?: number; cacheReadTokens?: number } | undefined
  let stop: StopReason = 'end'
  let refused = false
  let finished = false
  let reasoningOpen = false

  for await (const msg of sse) {
    if (!msg.data || msg.data === '[DONE]') continue
    const ev: Wire = parseWire(msg.data, 'openai')
    switch (ev.type) {
      case 'response.output_item.added': {
        const it = ev.item
        if (it?.type === 'function_call') {
          fnByItemId.set(it.id, it.call_id)
          yield { type: 'tool_call_start', id: it.call_id, name: it.name }
        }
        break
      }
      case 'response.output_text.delta':
        if (ev.delta) yield { type: 'text', delta: ev.delta }
        break
      case 'response.refusal.delta':
        if (ev.delta) yield { type: 'text', delta: ev.delta }
        refused = true
        break
      case 'response.reasoning_summary_text.delta':
      case 'response.reasoning_text.delta':
        if (ev.delta) {
          reasoningOpen = true
          yield { type: 'reasoning', delta: ev.delta }
        }
        break
      case 'response.reasoning_summary_part.done':
        if (reasoningOpen) yield { type: 'reasoning', delta: '\n\n' }
        break
      case 'response.function_call_arguments.delta': {
        const callId = fnByItemId.get(ev.item_id)
        if (callId && ev.delta) yield { type: 'tool_call_delta', id: callId, delta: ev.delta }
        break
      }
      case 'response.output_item.done': {
        const it = ev.item
        if (!it) break
        items[typeof ev.output_index === 'number' ? ev.output_index : items.length] = it
        if (it.type === 'reasoning') reasoningOpen = false
        if (it.type === 'function_call') {
          sawFunctionCall = true
          if (!fnByItemId.has(it.id)) yield { type: 'tool_call_start', id: it.call_id, name: it.name }
          const parsed = parseToolArguments(it.arguments)
          yield {
            type: 'tool_call',
            call: { id: it.call_id, name: it.name, input: parsed.value, ...(parsed.error ? { parseError: parsed.error } : {}) }
          }
        }
        break
      }
      case 'response.completed':
      case 'response.incomplete': {
        finished = true
        const r = ev.response ?? {}
        if (r.usage) {
          const cached = r.usage.input_tokens_details?.cached_tokens
          usage = {
            // input_tokens includes cached tokens; report the uncached part like the other providers
            inputTokens: typeof r.usage.input_tokens === 'number' ? r.usage.input_tokens - (cached ?? 0) : undefined,
            outputTokens: r.usage.output_tokens,
            cacheReadTokens: cached
          }
        }
        if (ev.type === 'response.incomplete') {
          const reason = r.incomplete_details?.reason
          stop = reason === 'max_output_tokens' ? 'max_tokens' : reason === 'content_filter' ? 'refusal' : 'end'
        } else if (refused) {
          stop = 'refusal'
        } else if (sawFunctionCall) {
          stop = 'tool_use'
        }
        break
      }
      case 'response.failed': {
        const e = ev.response?.error ?? {}
        const message = e.message ?? 'The response failed.'
        throw new ProviderError(message, classifyCode(e.code, message))
      }
      case 'error': {
        const e = ev.error ?? ev
        const message = e.message ?? 'Stream error'
        throw new ProviderError(message, classifyCode(e.code ?? e.type, message))
      }
      default:
        break // built-in tool progress, annotations, content parts: ignore
    }
  }
  if (!finished) throw streamEndedEarly()
  if (usage) yield { type: 'usage', usage }
  yield { type: 'replay', data: { items: items.filter(Boolean) } }
  yield { type: 'done', stopReason: stop }
}

// Codex (ChatGPT subscription) OAuth credential reader + refresher. Mirrors the
// Claude Code path in anthropic.ts: read the local Codex CLI token, refresh it,
// and send it as a Bearer. Subscription tokens only work against the ChatGPT
// backend, never api.openai.com, so the toggle also overrides the base URL.
const CODEX_CRED_PATH = join(homedir(), '.codex', 'auth.json')
const CODEX_CLIENT_ID = 'app_EMoamEEZ73f0CkXaXp7hrann'
const CODEX_TOKEN_URL = 'https://auth.openai.com/oauth/token'
export const CODEX_BASE = 'https://chatgpt.com/backend-api/codex'
const CODEX_REFRESH_SKEW_MS = 60_000

interface CodexCreds {
  token: string
  accountId?: string
}
interface CodexStored {
  raw: Record<string, unknown>
  tokens: Record<string, unknown>
  accessToken: string
  refreshToken?: string
  accountId?: string
}

let codexCache: { token: string; accountId?: string; readAt: number; expiresAt?: number } | undefined
let codexRefreshInFlight: Promise<CodexCreds> | null = null

/** access_token is a JWT; expiry comes from its `exp` claim (Codex stores no expiresAt). */
function jwtExpiryMs(jwt: string): number | undefined {
  try {
    const payload = jwt.split('.')[1]
    if (!payload) return undefined
    const json = Buffer.from(payload.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8')
    const exp = (JSON.parse(json) as { exp?: number }).exp
    return typeof exp === 'number' ? exp * 1000 : undefined
  } catch {
    return undefined
  }
}

async function loadCodexAuth(): Promise<CodexStored | undefined> {
  let raw: Record<string, unknown>
  try {
    raw = JSON.parse(await fs.readFile(CODEX_CRED_PATH, 'utf8')) as Record<string, unknown>
  } catch {
    return undefined
  }
  // auth.json ships as { tokens: { access_token, refresh_token, account_id, id_token }, ... }
  const tokens = (raw.tokens && typeof raw.tokens === 'object' ? raw.tokens : raw) as Record<string, unknown>
  const accessToken = typeof tokens.access_token === 'string' ? tokens.access_token : undefined
  if (!accessToken) return undefined
  return {
    raw,
    tokens,
    accessToken,
    refreshToken: typeof tokens.refresh_token === 'string' ? tokens.refresh_token : undefined,
    accountId: typeof tokens.account_id === 'string' ? tokens.account_id : undefined
  }
}

async function refreshCodexToken(stored: CodexStored): Promise<CodexCreds> {
  if (!stored.refreshToken) {
    throw new ProviderError(
      'Codex OAuth access token has expired and no refresh token is stored. Run `codex login` to re-authenticate.',
      'auth'
    )
  }
  let res: Response
  try {
    res = await fetch(CODEX_TOKEN_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({
        client_id: CODEX_CLIENT_ID,
        grant_type: 'refresh_token',
        refresh_token: stored.refreshToken,
        scope: 'openid profile email'
      })
    })
  } catch (e) {
    throw new ProviderError(
      `Failed to reach OpenAI OAuth token endpoint: ${(e as Error)?.message ?? String(e)}`,
      'network'
    )
  }
  if (!res.ok) {
    const body = await res.text().catch(() => '')
    throw new ProviderError(
      `Codex OAuth refresh failed (${res.status}). Run \`codex login\` to re-authenticate.${body ? ` Server: ${body.slice(0, 200)}` : ''}`,
      'auth',
      res.status
    )
  }
  const data = (await res.json().catch(() => ({}))) as {
    access_token?: string
    refresh_token?: string
    id_token?: string
  }
  if (!data.access_token) throw new ProviderError('Codex OAuth refresh returned no access_token.', 'auth')
  const nextTokens = {
    ...stored.tokens,
    access_token: data.access_token,
    ...(data.refresh_token ? { refresh_token: data.refresh_token } : {}),
    ...(data.id_token ? { id_token: data.id_token } : {})
  }
  const out = { ...stored.raw, tokens: nextTokens, last_refresh: new Date().toISOString() }
  // Write back so the next Codex CLI run reuses the rotated token; best-effort (file may be read-only).
  await fs
    .writeFile(CODEX_CRED_PATH, JSON.stringify(out, null, 2), { encoding: 'utf8', mode: 0o600 })
    .catch(() => {})
  const creds: CodexCreds = { token: data.access_token, accountId: stored.accountId }
  codexCache = { ...creds, readAt: Date.now(), expiresAt: jwtExpiryMs(data.access_token) }
  return creds
}

async function readCodexCreds(forceRefresh = false): Promise<CodexCreds | undefined> {
  const now = Date.now()
  if (
    !forceRefresh &&
    codexCache &&
    now - codexCache.readAt < 30_000 &&
    (!codexCache.expiresAt || codexCache.expiresAt - now > CODEX_REFRESH_SKEW_MS)
  ) {
    return { token: codexCache.token, accountId: codexCache.accountId }
  }
  const stored = await loadCodexAuth()
  if (!stored) return undefined
  const expiresAt = jwtExpiryMs(stored.accessToken)
  const needsRefresh = forceRefresh || (expiresAt !== undefined && expiresAt - now <= CODEX_REFRESH_SKEW_MS)
  if (needsRefresh && stored.refreshToken) {
    // Coalesce concurrent refreshes to a single POST.
    if (!codexRefreshInFlight) {
      codexRefreshInFlight = refreshCodexToken(stored).finally(() => {
        codexRefreshInFlight = null
      })
    }
    return codexRefreshInFlight
  }
  if (needsRefresh && !stored.refreshToken) {
    throw new ProviderError(
      'Codex OAuth access token has expired and no refresh token is stored. Run `codex login` to re-authenticate.',
      'auth'
    )
  }
  codexCache = { token: stored.accessToken, accountId: stored.accountId, readAt: now, expiresAt }
  return { token: stored.accessToken, accountId: stored.accountId }
}

export function openaiHeaders(ctx: ProviderContext, codex?: CodexCreds): Record<string, string> {
  const h = configHeaders(ctx)
  if (codex) {
    h.authorization = `Bearer ${codex.token}`
    if (codex.accountId) h['chatgpt-account-id'] = codex.accountId
    h['OpenAI-Beta'] = 'responses=experimental'
    h.originator = 'codex_cli_rs'
    h.session_id = randomUUID()
    return h
  }
  if (ctx.apiKey) {
    if (extraString(ctx, 'authHeader', 'bearer') === 'api-key') h['api-key'] = ctx.apiKey
    else h.authorization = `Bearer ${ctx.apiKey}`
  }
  return h
}

async function codexCredsOrThrow(force: boolean): Promise<CodexCreds> {
  const creds = await readCodexCreds(force)
  if (!creds) {
    throw new ProviderError(
      'Could not read Codex credentials from ~/.codex/auth.json. Is the Codex CLI installed and logged in with ChatGPT?',
      'auth'
    )
  }
  return creds
}

// The ChatGPT backend lists the plan's models at /models, gated on a Codex CLI version.
// The CLI caches that list (and the version it sent) in models_cache.json.
const CODEX_MODELS_CACHE = join(homedir(), '.codex', 'models_cache.json')
const CODEX_CLIENT_VERSION = '0.169.0'

function codexModelInfo(m: Wire): ModelInfo | undefined {
  if (typeof m?.slug !== 'string' || m.visibility === 'hide') return undefined
  const known = OPENAI_MODELS.find((k) => k.id === m.slug)
  return {
    ...known,
    id: m.slug,
    ...(typeof m.display_name === 'string' ? { label: m.display_name } : {}),
    ...(typeof m.context_window === 'number' ? { contextWindow: m.context_window } : {}),
    ...(Array.isArray(m.input_modalities) ? { vision: m.input_modalities.includes('image') } : {}),
    tools: true,
    reasoning: Array.isArray(m.supported_reasoning_levels) ? m.supported_reasoning_levels.length > 0 : known?.reasoning
  }
}

/** Live list first, then the Codex CLI's cache, then the built-in defaults. */
async function codexModels(ctx: ProviderContext, signal?: AbortSignal): Promise<ModelInfo[]> {
  const cache = (await fs.readFile(CODEX_MODELS_CACHE, 'utf8').then(JSON.parse).catch(() => undefined)) as Wire | undefined
  const version = typeof cache?.client_version === 'string' ? cache.client_version : CODEX_CLIENT_VERSION
  let list: unknown
  try {
    const res = await requestJSON<Wire>(ctx, {
      url: `${CODEX_BASE}/models?client_version=${encodeURIComponent(version)}`,
      headers: openaiHeaders(ctx, await codexCredsOrThrow(false)),
      signal
    })
    list = res?.models
  } catch (e) {
    if (!Array.isArray(cache?.models)) throw e
  }
  const models = (Array.isArray(list) ? list : (cache?.models ?? [])).map(codexModelInfo).filter(Boolean) as ModelInfo[]
  return models.length ? models : OPENAI_MODELS.map((m) => ({ ...m }))
}

const NOT_CHAT = /embed|tts|whisper|dall-e|transcribe|audio|realtime|image|moderation|search|davinci|babbage|sora|computer-use/i

function guessCaps(id: string): ModelInfo {
  const known = OPENAI_MODELS.find((m) => m.id === id)
  if (known) return { ...known }
  const lower = id.toLowerCase()
  const reasoning = /^(gpt-5|gpt-6|o\d)/.test(lower) || lower.includes('gpt-oss') || undefined
  const vision = /^(gpt-4o|gpt-4\.1|gpt-5|gpt-6|o3|o4)/.test(lower) || undefined
  return { id, tools: true, ...(reasoning ? { reasoning } : {}), ...(vision ? { vision } : {}) }
}

export const openai: ProviderDefinition = {
  kind: 'openai',
  label: 'OpenAI',
  description: 'GPT models through the OpenAI Responses API. Also used for Azure OpenAI and xAI.',
  icon: 'OA',
  defaultBaseUrl: DEFAULT_BASE,
  baseUrlEditable: true,
  needsKey: true,
  keyUrl: 'https://platform.openai.com/api-keys',
  docsUrl: 'https://developers.openai.com/api/docs/guides/migrate-to-responses',
  canListModels: true,
  defaultModels: OPENAI_MODELS,
  extraFields: [
    {
      key: 'authHeader',
      label: 'Send the key as',
      type: 'select',
      default: 'bearer',
      options: [
        { value: 'bearer', label: 'Authorization: Bearer' },
        { value: 'api-key', label: 'api-key header (Azure)' }
      ]
    },
    {
      key: 'reasoningSummary',
      label: 'Show reasoning summaries',
      type: 'toggle',
      default: true,
      help: 'Turn off if the API says your organization must be verified to see summaries.'
    },
    {
      key: 'codexAuth',
      label: 'Use Codex credentials',
      type: 'toggle',
      default: false,
      help: 'Read the OAuth token from your local Codex CLI install (~/.codex/auth.json), refreshing automatically, and route requests through the ChatGPT backend with Codex\'s identity headers. No API key needed. Pick a model your ChatGPT plan allows (e.g. gpt-5-codex).'
    }
  ],

  async *stream(ctx, req) {
    const useCodex = extraBool(ctx, 'codexAuth', false)
    const base = useCodex ? CODEX_BASE : baseUrl(ctx, DEFAULT_BASE)
    const info = findModel(ctx, req.model)
    // Responses sends nothing while a model reasons (no keep-alives), and at high
    // effort that silence can outlast the default idle limit; a timeout then
    // re-runs and re-bills the whole step.
    const reasons = wantsEncryptedReasoning(info, reasoningFor(req.model, info, req.effort))
    const openOnce = async (force: boolean): Promise<AsyncIterable<SSEMessage>> =>
      streamSSE(ctx, {
        url: `${base}/responses`,
        headers: openaiHeaders(ctx, useCodex ? await codexCredsOrThrow(force) : undefined),
        body: buildBody(ctx, req),
        signal: req.signal,
        ...(reasons ? { idleMs: REASONING_IDLE_MS } : {})
      })
    let sse: AsyncIterable<SSEMessage>
    try {
      sse = await openOnce(false)
    } catch (e) {
      // Stale cached token or clock skew: force a refresh and retry once.
      if (useCodex && e instanceof ProviderError && e.kind === 'auth') sse = await openOnce(true)
      else throw e
    }
    yield* mapStream(sse)
  },

  async listModels(ctx, signal) {
    if (extraBool(ctx, 'codexAuth', false)) return codexModels(ctx, signal)
    const base = baseUrl(ctx, DEFAULT_BASE)
    const res = await requestJSON<Wire>(ctx, { url: `${base}/models`, headers: openaiHeaders(ctx), signal })
    const data: Wire[] = Array.isArray(res?.data) ? res.data : []
    return data
      .filter((m) => typeof m?.id === 'string' && !NOT_CHAT.test(m.id))
      .map((m) => guessCaps(m.id))
      .sort((a, b) => a.id.localeCompare(b.id))
  }
}
