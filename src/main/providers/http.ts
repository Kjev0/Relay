// Network edge shared by every provider adapter: SSE and NDJSON parsers, error
// normalization into ProviderError, the idle watchdog and the retry wrapper the
// agent runner uses. No provider SDKs: adapters call ctx.fetch through here.

import type { ModelInfo } from '@shared/types'
import { scrub } from '../security-scrub'
import {
  ProviderError,
  type ChatRequest,
  type ProviderContext,
  type ProviderDefinition,
  type ProviderErrorKind,
  type StreamEvent
} from './types'

// Untyped JSON from the wire. Adapters read it defensively.
export type Wire = any

// Parse-error telemetry

/** Trim a raw chunk for logging and bug reports so a 2 MB write_file tool-call does not land in the console whole. */
function truncateForLog(raw: string, max = 2000): string {
  // Scrub registered secrets and token-shaped substrings before any slicing or
  // console logging. We never want a bearer token or a sk-… key reaching the
  // console in one piece, even when the chunk is tiny enough to skip truncation.
  const safe = scrub(raw)
  if (safe.length <= max) return safe
  const head = Math.floor(max * 0.7)
  const tail = max - head - 40
  return `${safe.slice(0, head)}…[${safe.length - head - tail} chars elided]…${safe.slice(-tail)}`
}

/**
 * Length-capped window of raw bytes around the byte offset in a SyntaxError
 * ("Expected ':' after property name in JSON at position 191"). Having the ±80
 * characters around the break point is usually enough to see which key died.
 */
function windowAt(raw: string, msg: string, radius = 80): string | undefined {
  const m = /at position (\d+)/.exec(msg)
  if (!m) return undefined
  const pos = Math.max(0, Math.min(raw.length, Number(m[1])))
  const from = Math.max(0, pos - radius)
  const to = Math.min(raw.length, pos + radius)
  return `${from > 0 ? '…' : ''}${raw.slice(from, to)}${to < raw.length ? '…' : ''}`
}

/**
 * JSON.parse with provider-aware telemetry. On failure logs the raw text
 * (JSON.stringify'd so control characters are visible) plus a ±80-char window
 * around the break point, then throws ProviderError kind:'parse' so the retry
 * wrapper and callers can tell this apart from a transport or server failure.
 *
 * `source` identifies the stream the chunk came from (adapter name, usually)
 * so a bug report tells us which API spat the malformed payload. All adapters
 * must go through this instead of raw JSON.parse on wire data.
 */
export function parseWire<T = Wire>(raw: string, source: string): T {
  try {
    return JSON.parse(raw) as T
  } catch (e) {
    const message = (e as Error).message
    const window = windowAt(raw, message)
    // eslint-disable-next-line no-console -- debug telemetry for a user-facing error
    console.error(
      `[provider:${source}] malformed JSON in stream chunk: ${message}`,
      `\n  rawLength=${raw.length}`,
      window ? `\n  window=${JSON.stringify(window)}` : '',
      `\n  raw=${JSON.stringify(truncateForLog(raw))}`
    )
    throw new ProviderError(`The provider sent malformed data: ${message}`, 'parse')
  }
}

/**
 * Non-throwing peek: returns the parsed value, or null if `raw` is not yet
 * valid JSON. No logging on failure. Adapters that want to tolerate a provider
 * splitting one JSON object across several SSE events use this to hold the
 * current data, concatenate the next event's data onto it, and retry. Only
 * when the stream ends with still-unparsed hold text should parseWire fire.
 */
export function tryParseWire<T = Wire>(raw: string): T | null {
  try {
    return JSON.parse(raw) as T
  } catch {
    return null
  }
}

// SSE / NDJSON parsing

// The SSE parser lives in its own module so it can be unit-tested without
// pulling the ProviderError tree + adapter graph into the test's import tree.
// Re-exported here for backwards compatibility with the rest of the codebase.
import { parseSSE, type SSEMessage } from './sse-parser'
export { parseSSE, type SSEMessage }

interface ParseOptions {
  /** Called for every received chunk with the byte count, including comment-only keep-alives. Feeds the idle watchdog. */
  onActivity?: (bytes: number) => void
}

/**
 * Newline-delimited JSON (Ollama native /api/chat). Buffers an unfinished line
 * across chunk boundaries; TextDecoder's stream mode keeps multibyte code
 * points intact when they land on a chunk edge.
 */
export async function* parseNDJSON<T = Wire>(body: ReadableStream<Uint8Array>, opts: ParseOptions = {}): AsyncGenerator<T> {
  const reader = body.getReader()
  const decoder = new TextDecoder('utf-8')
  let buffer = ''
  try {
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      opts.onActivity?.(value.byteLength)
      buffer += decoder.decode(value, { stream: true })
      let nl: number
      while ((nl = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, nl).trim() // trim swallows a trailing \r from CRLF
        buffer = buffer.slice(nl + 1)
        if (line) yield parseWire<T>(line, 'ndjson')
      }
    }
    const rest = (buffer + decoder.decode()).trim()
    if (rest) yield parseWire<T>(rest, 'ndjson')
  } finally {
    reader.cancel().catch(() => {})
  }
}

// Error normalization

/** 429/402/400 codes that mean "stop and tell the user", never "retry". */
const QUOTA_CODES = new Set([
  'insufficient_quota',
  'credit_balance_exhausted',
  'organization_spend_limit_exceeded',
  'project_spend_limit_exceeded',
  'organization_usage_limit_exceeded',
  'enforced_spend_limit_reached',
  'billing_error',
  'billing_not_active'
])

export const CONTEXT_RE =
  /prompt is too long|context[_ ]length|context window|maximum context|exceeds? (the )?context limit|too many (input )?tokens|exceeds the (maximum|context)|input (is )?too long|reduce the length/i
const BAD_KEY_RE = /api key not valid|api_key_invalid|invalid api key|incorrect api key|invalid x-api-key/i
// Not "exceeded your current quota": Gemini says that for ordinary per-minute
// limits (429 RESOURCE_EXHAUSTED), and OpenAI's real quota error has its own code.
const QUOTA_RE = /specified (workspace )?api usage limits|credit balance is too low|insufficient credits/i

/** retry-after-ms (non-standard, ms) first, then retry-after (seconds or an HTTP date). */
export function parseRetryAfter(headers: Headers): number | undefined {
  const ms = headers.get('retry-after-ms')
  if (ms && /^\d+(\.\d+)?$/.test(ms.trim())) return Math.ceil(Number(ms))
  const ra = headers.get('retry-after')
  if (!ra) return undefined
  const v = ra.trim()
  if (/^\d+(\.\d+)?$/.test(v)) return Math.ceil(Number(v) * 1000)
  const date = Date.parse(v)
  return Number.isNaN(date) ? undefined : Math.max(0, date - Date.now())
}

/** Google RPC RetryInfo inside error.details: { retryDelay: "21s" }. */
function googleRetryDelay(details: unknown): number | undefined {
  if (!Array.isArray(details)) return undefined
  for (const d of details) {
    const delay = (d as { retryDelay?: unknown } | null)?.retryDelay
    if (typeof delay === 'string') {
      const m = /^(\d+(?:\.\d+)?)s$/.exec(delay)
      if (m) return Math.ceil(Number(m[1]) * 1000)
    }
  }
  return undefined
}

/**
 * Pull message + code out of any provider's error body:
 * Anthropic {type,error:{type,message,details?}} | OpenAI {error:{message,type,code}} |
 * Google {error:{code,message,status,details}} (sometimes wrapped in [ ]) | Ollama {error:"..."}.
 */
export function extractError(body: unknown): { message?: string; code?: string; details?: unknown } {
  const root = Array.isArray(body) ? body[0] : body
  const e = (root as { error?: unknown } | undefined)?.error
  if (typeof e === 'string') return { message: e }
  if (e && typeof e === 'object') {
    const o = e as Record<string, unknown>
    const details = o.details
    const detailCode =
      details && typeof details === 'object' && !Array.isArray(details)
        ? (details as { error_code?: unknown }).error_code
        : undefined
    const code = [detailCode, o.code, o.status, o.type].find((x) => typeof x === 'string') as string | undefined
    return { message: typeof o.message === 'string' ? o.message : undefined, code, details }
  }
  const msg = (root as { message?: unknown } | undefined)?.message
  return typeof msg === 'string' ? { message: msg } : {}
}

export function classifyStatus(status: number, message: string, code?: string): ProviderErrorKind {
  if (code && QUOTA_CODES.has(code)) return 'quota'
  // a 429 is a rate limit unless its code says otherwise
  if (status !== 429 && QUOTA_RE.test(message)) return 'quota'
  switch (status) {
    case 401:
      return 'auth'
    case 402:
      return 'quota'
    case 403:
      return BAD_KEY_RE.test(message) ? 'auth' : 'permission'
    case 404:
      return 'not_found'
    case 408:
      return 'timeout'
    case 409:
      return 'server' // Anthropic conflict_error: retrying is the documented fix
    case 413:
      return CONTEXT_RE.test(message) ? 'context_length' : 'bad_request'
    case 429:
      return 'rate_limit'
    case 499:
      return 'aborted' // Google CANCELLED
    case 503:
    case 529:
      return 'overloaded'
  }
  if (status === 400 || status === 422) {
    if (BAD_KEY_RE.test(message)) return 'auth' // Gemini answers a bad key with 400
    if (CONTEXT_RE.test(message)) return 'context_length'
    return 'bad_request'
  }
  return status >= 500 ? 'server' : 'unknown'
}

/** Classify an error object that arrived inside a 200 stream (no HTTP status). */
export function classifyCode(code: string | undefined, message: string): ProviderErrorKind {
  const c = (code ?? '').toLowerCase()
  if (c && QUOTA_CODES.has(c)) return 'quota'
  if (/rate_limit|resource_exhausted|too_many_requests/.test(c)) return 'rate_limit'
  if (QUOTA_RE.test(message)) return 'quota'
  if (/rate limit/i.test(message)) return 'rate_limit'
  if (/overload|unavailable|capacity/.test(c) || /overload|capacity|unavailable/i.test(message)) return 'overloaded'
  if (/context_length|context_window/.test(c) || CONTEXT_RE.test(message)) return 'context_length'
  if (/auth|unauthenticated|invalid_api_key/.test(c) || BAD_KEY_RE.test(message)) return 'auth'
  if (/permission/.test(c)) return 'permission'
  if (/invalid|bad_request/.test(c)) return 'bad_request'
  if (/not_found/.test(c)) return 'not_found'
  if (/timeout|deadline/.test(c)) return 'timeout'
  return 'server'
}

export async function errorFromResponse(res: Response): Promise<ProviderError> {
  const text = await res.text().catch(() => '')
  let body: unknown
  try {
    body = text ? JSON.parse(text) : undefined
  } catch {
    body = undefined
  }
  const ex = extractError(body)
  const fallback = text.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 300)
  const message = ex.message ?? (fallback || `HTTP ${res.status} ${res.statusText}`.trim())
  const requestId =
    res.headers.get('request-id') ??
    res.headers.get('x-request-id') ??
    ((body as { request_id?: string } | undefined)?.request_id || undefined)
  return new ProviderError(
    message,
    classifyStatus(res.status, message, ex.code),
    res.status,
    parseRetryAfter(res.headers) ?? googleRetryDelay(ex.details),
    requestId
  )
}

function abortedError(): ProviderError {
  return new ProviderError('Request cancelled', 'aborted')
}

function hostOf(url: string | undefined): string {
  if (!url) return 'the server'
  try {
    return new URL(url).host
  } catch {
    return 'the server'
  }
}

/**
 * Normalize anything thrown by fetch / reader.read() / adapter code. Handles
 * Node (undici) error codes and Chromium net::ERR_* messages from Electron's net.fetch.
 * The transport wrappers (streamSSE, streamNDJSON, requestJSON) always pass the
 * request `url`; without it a TypeError or an errno code is a local problem
 * (an adapter bug, a file system error), not a network failure worth retrying.
 */
export function toProviderError(err: unknown, signal?: AbortSignal, url?: string): ProviderError {
  if (err instanceof ProviderError) return err
  if (signal?.aborted) {
    return signal.reason instanceof ProviderError ? signal.reason : abortedError()
  }
  const e = err as { name?: string; message?: string; code?: string; cause?: { code?: string; message?: string } } | null
  if (e?.name === 'AbortError') return abortedError()
  // A SyntaxError here means some adapter code called JSON.parse directly on
  // wire data instead of going through parseWire. Keep it a 'parse' error so
  // the retry loop treats it the same way (never retried, surfaced to the user).
  if (err instanceof SyntaxError) return new ProviderError(`The provider sent malformed data: ${err.message}`, 'parse')

  const code = e?.cause?.code ?? e?.code
  const text = `${e?.message ?? ''} ${e?.cause?.message ?? ''}`
  const host = hostOf(url)
  if (code === 'UND_ERR_HEADERS_TIMEOUT' || code === 'UND_ERR_BODY_TIMEOUT' || code === 'ETIMEDOUT' || /ERR_(CONNECTION_)?TIMED_OUT/.test(text))
    return new ProviderError(`Timed out talking to ${host}.`, 'timeout')
  if (code === 'ECONNREFUSED' || /ERR_CONNECTION_REFUSED/.test(text))
    return new ProviderError(`Could not connect to ${host}. Is the server running?`, 'network')
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN' || /ERR_NAME_NOT_RESOLVED/.test(text))
    return new ProviderError(`Could not find ${host}. Check the base URL and your connection.`, 'network')
  if (/ERR_INTERNET_DISCONNECTED|ERR_NETWORK_CHANGED/.test(text))
    return new ProviderError('No internet connection.', 'network')
  if (/ERR_CERT_|ERR_SSL_/.test(text))
    return new ProviderError(`The TLS certificate of ${host} was rejected.`, 'network')
  // fetch refuses header values outside Latin-1 (a key pasted with a zero-width space): retrying cannot help
  if (e?.name === 'TypeError' && /ByteString|invalid header|header (name|value)/i.test(text)) {
    return new ProviderError(
      `A request header could not be sent (${(e.message ?? '').trim()}). Check the API key and custom headers in Settings > Providers for stray characters.`,
      'bad_request'
    )
  }
  const fromTransport = url !== undefined && (e?.name === 'TypeError' || (typeof code === 'string' && /^E[A-Z]+$/.test(code)))
  if (fromTransport || /net::ERR_/.test(text) || (typeof code === 'string' && code.startsWith('UND_ERR_'))) {
    const detail = (e?.cause?.message ?? e?.message ?? '').trim()
    return new ProviderError(`Network error talking to ${host}${detail ? `: ${detail}` : ''}`, 'network')
  }
  const internal = err instanceof TypeError || err instanceof ReferenceError || err instanceof RangeError
  const message = e?.message ?? String(err)
  return new ProviderError(internal ? `Relay hit an internal error: ${message}` : message, 'unknown')
}

/** One line a person can act on, used by the test button and as a chat notice. */
export function describeProviderError(err: unknown): string {
  const e = toProviderError(err)
  const hint: Partial<Record<ProviderErrorKind, string>> = {
    auth: 'The API key was rejected. Check it in Settings > Providers.',
    permission: 'This key has no access to that model or endpoint.',
    quota: 'The account is out of credits or reached its spend limit.',
    rate_limit: 'Rate limited by the provider. Wait a moment and try again.',
    overloaded: 'The provider is overloaded right now. Try again shortly.',
    not_found: 'Not found. Check the base URL and the model id.',
    context_length: 'The conversation is too long for this model. Start a new chat or pick a model with a larger context.',
    parse: 'The provider sent a malformed stream chunk. Check the main-process log for the raw payload.',
    truncated: 'The provider sent a truncated stream (one or more events were cut off). Try again.',
    aborted: 'Stopped.'
  }
  const lead = e.kind === 'auth' && e.status === undefined ? undefined : hint[e.kind]
  let text = [lead, e.message && e.message !== lead ? e.message : undefined].filter(Boolean).join(' ')
  if (e.requestId) text += ` (request ${e.requestId})`
  return text
}

// Requests with a watchdog

const CLOUD_TIMEOUTS = { firstByteMs: 300_000, idleMs: 180_000 }
const LOCAL_TIMEOUTS = { firstByteMs: 600_000, idleMs: 300_000 }
const BOOTSTRAP_TURN_MS = 60_000
const TASK_IDLE_MS = 30_000

/** Loopback, LAN and VPN hosts get longer timeouts (cold model loads on home servers). */
export function isLocalUrl(url: string): boolean {
  let host: string
  try {
    host = new URL(url).hostname.replace(/^\[|\]$/g, '').toLowerCase()
  } catch {
    return false
  }
  if (host === 'localhost' || host === '::1') return true
  if (/\.(local|localhost|lan|internal|home\.arpa|ts\.net)$/.test(host)) return true
  // a single-label name (gpu-box) only resolves on the local network
  if (/^[a-z0-9-]+$/.test(host)) return true
  // IPv6 unique local (fc00::/7) and link-local (fe80::/10)
  if (host.includes(':')) return /^f[cd][0-9a-f]{2}:/.test(host) || /^fe[89ab][0-9a-f]:/.test(host)
  const m = /^(\d+)\.(\d+)\.\d+\.\d+$/.exec(host)
  if (!m) return false
  const a = Number(m[1])
  const b = Number(m[2])
  return (
    a === 127 ||
    a === 10 ||
    (a === 192 && b === 168) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 169 && b === 254) ||
    // carrier-grade NAT range, used by Tailscale
    (a === 100 && b >= 64 && b <= 127)
  )
}

/**
 * Idle timeout, not a total-time timeout. The timer is re-armed on every
 * received chunk through `arm`, so an actively streaming long tool call (even
 * one that runs for an hour) will never be cut off as long as new chunks keep
 * arriving at least once per `ms`. The timeout only fires when the connection
 * stays silent for `ms` straight. Bootstrap calls additionally retain a 60s
 * turn deadline; rearming their idle timer cannot extend it.
 *
 * On fire, the watchdog aborts with a loud log line (host, elapsed time since
 * the stream opened, bytes received) and a ProviderError kind:'timeout' so the
 * caller can distinguish "the watchdog pulled the plug" from "the provider
 * closed the socket" even in a bug report.
 */
function watchdog(parent: AbortSignal, label: { host: string }, policy?: ProviderContext['streamPolicy']) {
  const ctrl = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  const startedAt = Date.now()
  let bytes = 0
  let lastActivityAt = startedAt
  let abortCause: string | undefined
  const log = policy?.log ?? ((line: string) => console.info(line))
  const onParentAbort = (): void => {
    abortCause = parent.reason?.cause === 'timeout-probe' ? 'timeout-probe'
      : parent.reason?.cause === 'stale-bootstrap' ? 'stale-bootstrap'
      : parent.reason?.cause === 'run-invalidated' ? 'run-invalidated' : 'user'
    if (policy) log(`[${policy.phase}] ABORT cause=${abortCause} run=${policy.runId}`)
  }
  parent.addEventListener('abort', onParentAbort, { once: true })
  if (parent.aborted) onParentAbort()
  const arm = (ms: number): void => {
    if (timer) clearTimeout(timer)
    // Only bootstrap has a wall-clock deadline. Task timers reset on raw bytes, including pings.
    const remaining = policy?.phase === 'bootstrap' ? BOOTSTRAP_TURN_MS - (Date.now() - startedAt) : ms
    timer = setTimeout(() => {
      abortCause = policy?.phase === 'bootstrap' ? 'timeout-bootstrap' : 'timeout-idle'
      if (policy) log(`[${policy.phase}] ABORT cause=${abortCause} run=${policy.runId}`)
      const idleFor = Date.now() - lastActivityAt
      const totalMs = Date.now() - startedAt
      // eslint-disable-next-line no-console -- surface that WE pulled the plug, not the provider
      console.warn(
        `[watchdog:abort] ${label.host} idle=${Math.round(idleFor / 1000)}s ` +
          `limit=${Math.round(ms / 1000)}s total=${Math.round(totalMs / 1000)}s bytes=${bytes}`
      )
      ctrl.abort(
        new ProviderError(
          policy?.phase === 'bootstrap'
            ? `Bootstrap turn exceeded ${BOOTSTRAP_TURN_MS / 1000} s (${bytes} bytes).`
            : `No data from ${label.host} for ${Math.round(ms / 1000)} s (watchdog, ${bytes} bytes in ${Math.round(totalMs / 1000)}s).`,
          'timeout'
        )
      )
    }, Math.max(1, Math.min(ms, remaining)))
  }
  const activity = (n: number): void => {
    if (bytes === 0 && n > 0 && policy) {
      log(`[${policy.phase}] FIRST_BYTE run=${policy.runId} elapsed_ms=${Date.now() - startedAt}`)
      policy.onFirstByte?.()
    }
    lastActivityAt = Date.now()
    bytes += n
  }
  return {
    signal: AbortSignal.any([parent, ctrl.signal]),
    arm,
    activity,
    stats: () => ({ bytes, startedAt, elapsedMs: Date.now() - startedAt }),
    reportAbort: (): void => {
      // Some providers cancel without aborting our signal; do not mislabel those as a user stop.
      if (policy && !abortCause) log(`[${policy.phase}] ABORT cause=provider run=${policy.runId}`)
    },
    dispose: (): void => {
      if (timer) clearTimeout(timer)
      parent.removeEventListener('abort', onParentAbort)
    }
  }
}

export interface StreamRequest {
  url: string
  headers: Record<string, string>
  body: unknown
  signal: AbortSignal
  /** Overrides for headers + first byte and for silence between chunks. Defaults depend on isLocalUrl(url). */
  firstByteMs?: number
  idleMs?: number
}

async function openStream(ctx: ProviderContext, o: StreamRequest, accept: string, signal: AbortSignal): Promise<ReadableStream<Uint8Array>> {
  const res = await ctx.fetch(o.url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept, ...o.headers },
    body: JSON.stringify(o.body),
    signal
  })
  if (!res.ok) throw await errorFromResponse(res)
  const ct = res.headers.get('content-type') ?? ''
  // Some gateways answer 200 with a JSON error instead of a stream.
  if (accept === 'text/event-stream' && ct.includes('application/json')) {
    const text = await res.text()
    let body: unknown
    try {
      body = JSON.parse(text)
    } catch {
      body = undefined
    }
    const ex = extractError(body)
    if (ex.message || ex.code) throw new ProviderError(ex.message ?? 'Provider error', classifyCode(ex.code, ex.message ?? ''), res.status)
    throw new ProviderError('The provider answered with JSON instead of a stream.', 'server', res.status)
  }
  if (!res.body) throw new ProviderError('The response has no body.', 'server', res.status)
  return res.body as ReadableStream<Uint8Array>
}

async function* withWatchdog<T>(
  ctx: ProviderContext,
  o: StreamRequest,
  accept: string,
  parse: (body: ReadableStream<Uint8Array>, opts: ParseOptions) => AsyncGenerator<T>
): AsyncGenerator<T> {
  const policy = ctx.streamPolicy
  const defaults = policy?.phase === 'bootstrap' ? { firstByteMs: BOOTSTRAP_TURN_MS, idleMs: BOOTSTRAP_TURN_MS }
    : policy?.phase === 'task' ? { firstByteMs: TASK_IDLE_MS, idleMs: TASK_IDLE_MS }
    : isLocalUrl(o.url) ? LOCAL_TIMEOUTS : CLOUD_TIMEOUTS
  const log = policy?.log ?? ((line: string) => console.info(line))
  if (policy) log(`[${policy.phase}] START run=${policy.runId} timeout_policy=${policy.phase === 'bootstrap' ? 'turn-60s' : 'stream-idle'}`)
  const idle = policy?.phase === 'task' ? defaults.idleMs : o.idleMs ?? defaults.idleMs
  const host = hostOf(o.url)
  const wd = watchdog(o.signal, { host }, policy)
  wd.arm(o.firstByteMs ?? defaults.firstByteMs)
  let failed = false
  try {
    const body = await openStream(ctx, o, accept, wd.signal)
    // every chunk (pings and ':' comments included) re-arms the idle timer
    yield* parse(body, {
      onActivity: (bytes) => {
        wd.activity(bytes)
        wd.arm(idle)
      }
    })
    // Clean end-of-stream: body ended on its own, no timeout fired.
  } catch (e) {
    failed = true
    const { bytes, elapsedMs } = wd.stats()
    const err = toProviderError(e, wd.signal, o.url)
    if (err.kind === 'aborted') wd.reportAbort()
    // eslint-disable-next-line no-console -- one-line audit trail for every stream failure
    console.warn(
      `[stream:fail] ${host} kind=${err.kind} bytes=${bytes} elapsed=${Math.round(elapsedMs / 1000)}s ` +
        `signalAborted=${o.signal.aborted}${policy ? ` phase=${policy.phase} run=${policy.runId}` : ''} msg=${JSON.stringify(err.message)}`
    )
    throw o.signal.aborted ? abortedError() : err
  } finally {
    wd.dispose()
    if (policy && !failed && !wd.signal.aborted) {
      const { bytes, elapsedMs } = wd.stats()
      log(`[${policy.phase}] DONE run=${policy.runId} bytes=${bytes} elapsed_ms=${elapsedMs}`)
    }
  }
}

/** POST a JSON body and parse the response as Server-Sent Events. */
export function streamSSE(ctx: ProviderContext, o: StreamRequest): AsyncGenerator<SSEMessage> {
  return withWatchdog(ctx, o, 'text/event-stream', parseSSE)
}

/** POST a JSON body and parse the response as newline-delimited JSON. */
export function streamNDJSON<T = Wire>(ctx: ProviderContext, o: StreamRequest): AsyncGenerator<T> {
  return withWatchdog(ctx, o, 'application/x-ndjson', (b, p) => parseNDJSON<T>(b, p))
}

/** Small JSON request (model lists, model details). */
export async function requestJSON<T = Wire>(
  ctx: ProviderContext,
  o: { url: string; headers: Record<string, string>; method?: 'GET' | 'POST'; body?: unknown; signal?: AbortSignal; timeoutMs?: number }
): Promise<T> {
  const timeout = AbortSignal.timeout(o.timeoutMs ?? 30_000)
  const signal = o.signal ? AbortSignal.any([o.signal, timeout]) : timeout
  try {
    const res = await ctx.fetch(o.url, {
      method: o.method ?? 'GET',
      headers: { accept: 'application/json', ...(o.body !== undefined ? { 'content-type': 'application/json' } : {}), ...o.headers },
      body: o.body !== undefined ? JSON.stringify(o.body) : undefined,
      signal
    })
    if (!res.ok) throw await errorFromResponse(res)
    return (await res.json()) as T
  } catch (e) {
    if (o.signal?.aborted) throw abortedError()
    if (timeout.aborted) throw new ProviderError(`No answer from ${hostOf(o.url)} within ${Math.round((o.timeoutMs ?? 30_000) / 1000)} s.`, 'timeout')
    throw toProviderError(e, undefined, o.url)
  }
}

// Retry

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(abortedError())
    const onAbort = (): void => {
      clearTimeout(t)
      reject(abortedError())
    }
    const t = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

const MAX_ATTEMPTS = 4
const BASE_DELAY_MS = 1000
const MAX_DELAY_MS = 30_000
/** A server asking us to wait longer than this is surfaced instead of waited out silently. */
const MAX_SERVER_DELAY_MS = 60_000

/**
 * Per-kind attempt cap. The default is MAX_ATTEMPTS; a kind listed here is
 * capped at a specific value.
 *
 * - 'truncated' and 'parse' are the kinds that fire when a stream gets cut off
 *   or a chunk comes in malformed. These usually recover on retry, so we try
 *   up to 3 times total (initial + 2 retries) with fixed, short backoff.
 */
const KIND_MAX_ATTEMPTS: Partial<Record<ProviderErrorKind, number>> = {
  truncated: 3,
  parse: 3
}

/** Kinds that use the fixed 1s/2s/4s backoff instead of the jittered exponential one. */
const KIND_FIXED_BACKOFF = new Set<ProviderErrorKind>(['truncated', 'parse'])

/** Fixed backoff for retries after a cut-off stream. attempt is the number that just failed (1..). */
function fixedBackoffDelay(attempt: number): number {
  // attempt=1 → 1s, attempt=2 → 2s, attempt=3 → 4s. No jitter: these happen
  // mid-step and the user is already watching, so predictable timing is kinder.
  const table = [1_000, 2_000, 4_000]
  return table[Math.min(attempt - 1, table.length - 1)]!
}

/** Full-jitter exponential backoff, never sooner than the server's retry-after hint. */
function backoffDelay(attempt: number, err: ProviderError): number {
  if (KIND_FIXED_BACKOFF.has(err.kind)) {
    return Math.max(err.retryAfterMs ?? 0, fixedBackoffDelay(attempt))
  }
  const exp = Math.min(MAX_DELAY_MS, BASE_DELAY_MS * 2 ** (attempt - 1))
  return Math.max(err.retryAfterMs ?? 0, Math.random() * exp, 250)
}

const RETRY_LABEL: Partial<Record<ProviderErrorKind, string>> = {
  rate_limit: 'Rate limited',
  overloaded: 'Provider overloaded',
  server: 'Provider error',
  network: 'Connection problem',
  timeout: 'Provider timed out',
  truncated: 'Connection dropped mid-reply',
  parse: 'Malformed data from the provider'
}

/**
 * Build the error thrown when a stream ended with uncovered damage — a parse
 * failure that reached the final output. Marked retryable so streamWithRetry
 * will restart the whole call (capped at 2 attempts via KIND_MAX_ATTEMPTS).
 */
export function truncatedStream(detail: string): ProviderError {
  return new ProviderError(`The provider sent a truncated stream: ${detail}`, 'truncated')
}

/** Kinds that retry even when visible content was already streamed — the ones that signal mid-reply damage the retry can repair. */
const KIND_RETRY_AFTER_COMMIT = new Set<ProviderErrorKind>(['truncated', 'parse'])

/**
 * Stream one model turn with per-kind retry. Retryable errors are classified
 * into two groups:
 *
 *   1. Pre-commit retries (rate_limit, overloaded, server, network, timeout):
 *      retried only while nothing visible has streamed yet, so a failed attempt
 *      never leaks text or half tool calls. Usage and notice events are held
 *      back until the first visible event, 4 attempts, jittered exponential
 *      backoff with a 30 s cap.
 *
 *   2. Post-commit retries (truncated, parse): fire when the provider dropped
 *      the socket or sent a malformed chunk partway through a reply. We can
 *      retry even if visible content streamed, but we have to roll it back
 *      first — the consumer receives a 'retry_rollback' event signalling that
 *      every stream event delivered for the current step must be discarded
 *      before the next attempt's events arrive. 3 attempts, fixed 1s/2s/4s
 *      backoff. The user sees one short notice per retry.
 *
 * When `onRetry` is given it is called before each wait; otherwise a 'notice'
 * event is yielded. Throws a ProviderError when retries are exhausted.
 */
export async function* streamWithRetry(
  def: ProviderDefinition,
  ctx: ProviderContext,
  req: ChatRequest,
  opts: { onRetry?(attempt: number, delayMs: number, err: ProviderError): void } = {}
): AsyncGenerator<StreamEvent> {
  for (let attempt = 1; ; attempt++) {
    const held: StreamEvent[] = []
    let committed = false
    try {
      for await (const ev of def.stream(ctx, req)) {
        if (!committed && (ev.type === 'usage' || ev.type === 'notice')) {
          held.push(ev)
          continue
        }
        if (!committed) {
          committed = true
          yield* held
          held.length = 0
        }
        yield ev
      }
      yield* held
      return
    } catch (raw) {
      const err = req.signal.aborted ? abortedError() : toProviderError(raw)
      const tooLong = (err.retryAfterMs ?? 0) > MAX_SERVER_DELAY_MS
      const kindCap = KIND_MAX_ATTEMPTS[err.kind] ?? MAX_ATTEMPTS
      const canRetry =
        err.retryable &&
        attempt < kindCap &&
        !req.signal.aborted &&
        !tooLong &&
        (!committed || KIND_RETRY_AFTER_COMMIT.has(err.kind))
      if (!canRetry) throw err
      const delay = backoffDelay(attempt, err)
      // eslint-disable-next-line no-console -- audit which kind retried, how many bytes we lost
      console.warn(
        `[streamWithRetry] attempt=${attempt} kind=${err.kind} committed=${committed} ` +
          `nextIn=${delay}ms (${attempt + 1}/${kindCap}) msg=${JSON.stringify(err.message)}`
      )
      // If the previous attempt already yielded visible content, tell the runner
      // to discard its partial step before the retried events start arriving.
      // Must come BEFORE any notice/sleep so the UI never shows "retrying" next
      // to half a bubble; the runner is expected to clear the step on receipt.
      if (committed) {
        yield { type: 'retry_rollback', attempt: attempt + 1, maxAttempts: kindCap, delayMs: delay, reason: err.message }
      }
      if (opts.onRetry) {
        opts.onRetry(attempt + 1, delay, err)
      } else {
        yield {
          type: 'notice',
          level: 'warn',
          text: `${RETRY_LABEL[err.kind] ?? 'Error'} — retrying (${attempt + 1}/${kindCap})`
        }
      }
      await sleep(delay, req.signal)
    }
  }
}

// Helpers shared by the adapters

/**
 * Parse the fully-assembled JSON string that the adapters accumulated across
 * tool-call deltas (Anthropic input_json_delta, OpenAI function_call_arguments,
 * OpenAI-compatible tool_calls[].function.arguments). Call this ONCE per tool
 * call, only after the final delta — parsing per delta is guaranteed to fail
 * on anything past the first key. On a bad payload the raw text is logged so
 * the model's actual output is visible for debugging, and a parseError is
 * returned instead of thrown (the runner reports it back to the model as a
 * tool-use failure so the conversation can recover).
 */
export function parseToolArguments(raw: string | undefined): { value: Record<string, unknown>; error?: string } {
  const s = (raw ?? '').trim()
  if (s === '') return { value: {} } // zero-argument tools stream nothing (Anthropic) or "" (OpenAI)
  try {
    const v: unknown = JSON.parse(s)
    if (v && typeof v === 'object' && !Array.isArray(v)) return { value: v as Record<string, unknown> }
    // eslint-disable-next-line no-console -- the model handed us a non-object, surface it for debugging
    console.error(`[provider:tool-args] JSON was not an object: raw=${JSON.stringify(truncateForLog(s))}`)
    return { value: {}, error: 'Tool arguments must be a JSON object.' }
  } catch (e) {
    const message = (e as Error).message
    const window = windowAt(s, message)
    // eslint-disable-next-line no-console -- the model handed us invalid JSON, surface it for debugging
    console.error(
      `[provider:tool-args] malformed JSON: ${message}`,
      `\n  rawLength=${s.length}`,
      window ? `\n  window=${JSON.stringify(window)}` : '',
      `\n  raw=${JSON.stringify(truncateForLog(s))}`
    )
    return { value: {}, error: `Invalid JSON in tool arguments: ${message}` }
  }
}

/** Deterministic id sanitizer, applied to tool calls and their results so they always match. */
export function safeToolId(id: string): string {
  return id.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 64) || 'call'
}

let synthCounter = 0
export function syntheticId(prefix: string): string {
  return `${prefix}${Date.now().toString(36)}${(synthCounter++).toString(36)}`
}

/** Base URL from the config (or the given default) without trailing slashes. */
export function baseUrl(ctx: ProviderContext, fallback: string | undefined): string {
  const raw = (ctx.config.baseUrl || fallback || '').trim().replace(/\/+$/, '')
  if (!raw) throw new ProviderError('No base URL is set for this provider. Add one in Settings > Providers.', 'bad_request')
  return raw
}

export function findModel(ctx: ProviderContext, id: string): ModelInfo | undefined {
  return ctx.config.models.find((m) => m.id === id)
}

/** Never ask for more output than the model allows (a 400 on most APIs). */
export function clampMaxTokens(ctx: ProviderContext, model: string, requested: number, fallbackCap?: number): number {
  const cap = findModel(ctx, model)?.maxOutput ?? fallbackCap
  const n = Math.max(1, Math.floor(requested || 1))
  return cap ? Math.min(n, cap) : n
}

/**
 * Safety margin kept between (contextWindow - estimated_input) and max_tokens.
 * Covers: tokenizer differences between our rough estimate and the real one,
 * tool-schema overhead not counted below, provider-side prompt wrappers.
 */
const CONTEXT_SAFETY_MARGIN = 2048
/** When neither the model's own maxOutput nor its contextWindow are known, cap output at this many tokens. */
const DEFAULT_OUTPUT_CAP = 32_000

/**
 * Rough chars/4 input-token estimate. We never use the provider's real
 * tokenizer (one per model and we would need to ship them all), but even a
 * sloppy estimate is enough to avoid the "combined input + output exceeds
 * context window" 400 that otherwise kills every long-context request.
 *
 * Images and PDFs are given a flat budget because their real token cost
 * depends on provider-side resizing. The estimate is deliberately high: too
 * generous means we ask for fewer output tokens, too stingy means a 400.
 */
export function estimateInputTokens(req: ChatRequest): number {
  let chars = 0
  if (req.system) chars += req.system.length
  for (const m of req.messages) {
    if (m.role === 'user') {
      for (const p of m.content) {
        if (p.type === 'text') chars += p.text.length
      }
    } else if (m.role === 'assistant') {
      chars += m.text?.length ?? 0
      if (m.toolCalls) for (const c of m.toolCalls) chars += JSON.stringify(c.input).length + c.name.length
    } else {
      chars += (m.content?.length ?? 0) + m.name.length
    }
  }
  for (const t of req.tools) chars += t.name.length + t.description.length + JSON.stringify(t.parameters).length
  // image/pdf cost estimated per attachment (not per byte of base64), because
  // vision models downscale server-side; a flat ~1500 tokens per image, 2000 per PDF
  // is a safe over-estimate for the models we talk to.
  let flat = 0
  for (const m of req.messages) {
    if (m.role !== 'user') continue
    for (const p of m.content) {
      if (p.type === 'image') flat += 1500
      else if (p.type === 'document') flat += 2000
    }
  }
  return Math.ceil(chars / 4) + flat
}

/**
 * Compute a safe max_tokens that cannot blow the model's combined-tokens cap.
 *
 * The returned value is the minimum of:
 *   - what the user asked for
 *   - the model's declared maxOutput (if known)
 *   - contextWindow - estimated_input - CONTEXT_SAFETY_MARGIN (if contextWindow known)
 *   - DEFAULT_OUTPUT_CAP (used only when neither contextWindow nor maxOutput is known)
 *
 * Always returns at least 256 so a request that would otherwise clamp to 0 or a
 * negative number is caught earlier (as "context too long") rather than silently
 * passing a nonsense value to the provider.
 */
export function clampOutputByContext(ctx: ProviderContext, model: string, requested: number, inputTokens: number): number {
  const info = findModel(ctx, model)
  const requestedN = Math.max(1, Math.floor(requested || 1))
  const caps: number[] = [requestedN]
  if (typeof info?.maxOutput === 'number' && info.maxOutput > 0) caps.push(info.maxOutput)
  if (typeof info?.contextWindow === 'number' && info.contextWindow > 0) {
    const room = info.contextWindow - Math.max(0, inputTokens) - CONTEXT_SAFETY_MARGIN
    caps.push(room)
  } else if (!info?.maxOutput) {
    caps.push(DEFAULT_OUTPUT_CAP)
  }
  const picked = Math.min(...caps)
  // 256 is a floor; if the real room is less, something upstream (the message
  // trimmer) should have truncated history, not us silently handing the model nothing.
  return Math.max(256, picked)
}

/**
 * Parse a token-limit hint out of a provider's bad_request error so the
 * adapter can retry with a smaller max_tokens instead of just failing. Covers
 * the common shapes:
 *   - "This model configuration accepts at most 1048576 combined input and output tokens.
 *      However, your request has 50977 input tokens and asks for 1000000 output tokens."
 *   - "max_tokens must be at most 16384"
 *   - "maximum context length is 128000 tokens"
 *
 * Returns the number of output tokens that WOULD fit, or undefined if the
 * message doesn't look like a token-limit error (so the caller propagates it
 * instead of retrying blindly).
 */
export function parseTokenLimitHint(message: string): number | undefined {
  if (!message) return undefined
  // Combined-cap form: use (combined - input - margin)
  const combined = /at most\s+(\d+)\s+combined/i.exec(message)
  const inputHad = /has\s+(\d+)\s+input tokens/i.exec(message)
  if (combined) {
    const total = Number(combined[1])
    const input = inputHad ? Number(inputHad[1]) : 0
    const room = total - input - CONTEXT_SAFETY_MARGIN
    if (Number.isFinite(room) && room > 256) return Math.floor(room)
  }
  // Direct max-output caps
  const maxOut =
    /max_tokens must be at most\s+(\d+)/i.exec(message) ??
    /max_completion_tokens.*?at most\s+(\d+)/i.exec(message) ??
    /maximum (?:output|completion) tokens.*?(\d+)/i.exec(message)
  if (maxOut) {
    const n = Number(maxOut[1])
    if (Number.isFinite(n) && n > 256) return Math.floor(n)
  }
  // Pure context-length statement with no input hint: halve conservatively
  const contextLen = /maximum context length is\s+(\d+)/i.exec(message)
  if (contextLen) {
    const n = Number(contextLen[1])
    if (Number.isFinite(n) && n > 256) return Math.max(256, Math.floor(n / 2))
  }
  return undefined
}

export function extraString(ctx: ProviderContext, key: string, fallback: string): string {
  const v = ctx.config.extra?.[key]
  return typeof v === 'string' && v.trim() ? v.trim() : fallback
}

export function extraBool(ctx: ProviderContext, key: string, fallback: boolean): boolean {
  const v = ctx.config.extra?.[key]
  if (typeof v === 'boolean') return v
  if (v === 'true') return true
  if (v === 'false') return false
  return fallback
}

export function extraNumber(ctx: ProviderContext, key: string, fallback: number): number {
  const v = ctx.config.extra?.[key]
  const n = typeof v === 'number' ? v : typeof v === 'string' ? Number(v) : Number.NaN
  return Number.isFinite(n) && n > 0 ? n : fallback
}

/** User-configured headers from the provider config (preset headers are copied there on create). */
export function configHeaders(ctx: ProviderContext): Record<string, string> {
  return { ...(ctx.config.headers ?? {}) }
}

/**
 * The runner passes the step's opaque replay data. Accept both the bare data and
 * a full ReplayMeta wrapper ({ providerId, kind, model, data }).
 */
export function unwrapReplay(replay: unknown): Wire {
  if (replay && typeof replay === 'object' && 'data' in replay && 'providerId' in replay) return (replay as { data: unknown }).data
  return replay
}

export function pdfPlaceholder(name: string): string {
  return `[PDF "${name}" was attached but this provider does not accept PDF input.]`
}

export function imagePlaceholder(): string {
  return '[An image was attached but this model does not accept images.]'
}

export function streamEndedEarly(): ProviderError {
  return new ProviderError('The connection closed before the response finished.', 'network')
}
