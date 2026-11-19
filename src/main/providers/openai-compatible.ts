// Generic OpenAI Chat Completions adapter (POST /chat/completions, SSE) for every
// server that speaks that protocol: LM Studio, OpenRouter, Groq, DeepSeek,
// Mistral, Together, Fireworks, vLLM, llama.cpp... Differences between servers
// are table-driven quirks read from config.extra (presets fill them in).

import { createHash } from 'node:crypto'
import type { Effort, ModelInfo } from '@shared/types'
import { KIMI_CODE_AUTH_FIELD } from '@shared/kimi-code'
import { kimiCodeContext } from './kimi-code-auth'
import {
  baseUrl,
  classifyCode,
  classifyStatus,
  clampOutputByContext,
  configHeaders,
  estimateInputTokens,
  extraBool,
  extraString,
  findModel,
  imagePlaceholder,
  parseToolArguments,
  parseTokenLimitHint,
  pdfPlaceholder,
  requestJSON,
  streamEndedEarly,
  streamSSE,
  syntheticId,
  truncatedStream,
  tryParseWire,
  unwrapReplay,
  safeToolId,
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

// Quirks

export interface CompatQuirks {
  maxTokensField: 'max_tokens' | 'max_completion_tokens'
  /** Send stream_options.include_usage so the last chunk carries token counts. */
  streamUsage: boolean
  systemRole: 'system' | 'developer'
  /** Send tool_choice: "auto" (some servers reject the field entirely). */
  supportsToolChoice: boolean
  /** Send PDFs as {type:"file"} parts; otherwise a text placeholder. */
  supportsPdf: boolean
  /** Put reasoning text back on assistant messages (DeepSeek with tools requires it). */
  replayReasoning: boolean
  /** How effort is requested: not at all, reasoning_effort, DeepSeek thinking switch, or OpenRouter's reasoning object. */
  effortStyle: 'off' | 'reasoning_effort' | 'deepseek' | 'openrouter' | 'kimi'
  /** reasoning_effort accepts "none" (Mistral). */
  effortNone: boolean
  /** Mistral validates tool call ids as 9 alphanumerics: remap foreign ids deterministically. */
  toolIdStyle: 'any' | 'mistral'
  /** Split <think>...</think> at the start of content into reasoning (local reasoning models). */
  thinkTags: boolean
  authHeader: 'bearer' | 'api-key'
  /** JSON object merged into every request body, for gateway-specific parameters. */
  extraBody: string
}

const DEFAULT_QUIRKS: CompatQuirks = {
  maxTokensField: 'max_tokens',
  streamUsage: true,
  systemRole: 'system',
  supportsToolChoice: false,
  supportsPdf: false,
  replayReasoning: false,
  effortStyle: 'off',
  effortNone: false,
  toolIdStyle: 'any',
  thinkTags: false,
  authHeader: 'bearer',
  extraBody: ''
}

function oneOf<T extends string>(value: string, allowed: readonly T[], fallback: T): T {
  return (allowed as readonly string[]).includes(value) ? (value as T) : fallback
}

export function readQuirks(ctx: ProviderContext): CompatQuirks {
  const d = DEFAULT_QUIRKS
  return {
    maxTokensField: oneOf(extraString(ctx, 'maxTokensField', d.maxTokensField), ['max_tokens', 'max_completion_tokens'], d.maxTokensField),
    streamUsage: extraBool(ctx, 'streamUsage', d.streamUsage),
    systemRole: oneOf(extraString(ctx, 'systemRole', d.systemRole), ['system', 'developer'], d.systemRole),
    supportsToolChoice: extraBool(ctx, 'supportsToolChoice', d.supportsToolChoice),
    supportsPdf: extraBool(ctx, 'supportsPdf', d.supportsPdf),
    replayReasoning: extraBool(ctx, 'replayReasoning', d.replayReasoning),
    effortStyle: oneOf(extraString(ctx, 'effortStyle', d.effortStyle), ['off', 'reasoning_effort', 'deepseek', 'openrouter', 'kimi'], d.effortStyle),
    effortNone: extraBool(ctx, 'effortNone', d.effortNone),
    toolIdStyle: oneOf(extraString(ctx, 'toolIdStyle', d.toolIdStyle), ['any', 'mistral'], d.toolIdStyle),
    thinkTags: extraBool(ctx, 'thinkTags', d.thinkTags),
    authHeader: oneOf(extraString(ctx, 'authHeader', d.authHeader), ['bearer', 'api-key'], d.authHeader),
    extraBody: extraString(ctx, 'extraBody', d.extraBody)
  }
}

// Request

/** Replay data this adapter emits for each step. */
export interface ChatReplayData {
  /** Which key carried reasoning text: reasoning_content (DeepSeek, Together) or reasoning (OpenRouter, Groq). */
  reasoningKey?: 'reasoning_content' | 'reasoning'
  reasoning?: string
  /** OpenRouter structured reasoning; passed back unmodified during tool use. */
  reasoningDetails?: unknown[]
  /** Unknown per-call fields to replay verbatim (e.g. extra_content with a thought signature). */
  toolCallExtras?: Record<string, Record<string, unknown>>
}

function mistralId(id: string): string {
  if (/^[A-Za-z0-9]{9}$/.test(id)) return id
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789'
  const bytes = createHash('sha256').update(id).digest()
  let out = ''
  for (let i = 0; i < 9; i++) out += alphabet[bytes[i] % alphabet.length]
  return out
}

function effortFields(q: CompatQuirks, info: ModelInfo | undefined, effort: Effort | undefined): Record<string, unknown> {
  if (effort === undefined || q.effortStyle === 'off') return {}
  if (q.effortStyle === 'kimi') {
    if (effort === 'none' && /^k3\.1-pro(?:-|$)/.test(info?.id ?? '')) {
      throw new ProviderError('This Kimi Code model requires reasoning. Choose Low, Medium, High or Max effort.', 'bad_request')
    }
    if (info?.id === 'kimi-for-coding-highspeed' && effort !== 'none') return {}
    return { reasoning_effort: effort === 'medium' ? 'high' : effort }
  }
  if (q.effortStyle === 'openrouter') {
    // enabled:false is a 400 on endpoints where reasoning is mandatory, and the
    // model list does not say which those are. Without the object, models whose
    // reasoning is optional do not reason and the others use their default.
    if (effort === 'none') return {}
    return { reasoning: { effort: effort === 'max' ? 'high' : effort } }
  }
  // servers reject reasoning parameters on models that cannot reason, so require the model flag
  if (info?.reasoning !== true) return {}
  if (q.effortStyle === 'deepseek') {
    if (effort === 'none') return { thinking: { type: 'disabled' } }
    return { reasoning_effort: effort === 'max' ? 'high' : effort }
  }
  if (effort === 'none') return q.effortNone ? { reasoning_effort: 'none' } : {}
  return { reasoning_effort: effort === 'max' ? 'high' : effort }
}

/** Side-channel counter so the stream caller can tell the user how many images were dropped. */
interface ContentReport {
  imagesStripped: number
  pdfsStripped: number
}

/**
 * Build the user message's `content` field. The core rule — enforced strictly
 * here to avoid the "ValueError: Received multimodal data but multimodal
 * processing is not enabled" error from text-only servers — is:
 *
 *   The content is an ARRAY only when at least one part survives as a true
 *   multimodal part (image on a vision model, or PDF on a server that opted
 *   in to supportsPdf). Otherwise it is a plain STRING, even if the request
 *   originally carried images.
 *
 * Images sent to non-vision models are replaced with a short text placeholder
 * and the stripped count is reported back to the caller, which emits a notice
 * so the UI can tell the user "N images were removed because this model has
 * no vision support."
 */
function userContent(parts: InputPart[], q: CompatQuirks, vision: boolean, report: ContentReport): string | Wire[] {
  // Step 1: classify each part into what it will become on the wire.
  type Resolved =
    | { kind: 'text'; text: string }
    | { kind: 'image_url'; url: string }
    | { kind: 'file'; filename: string; dataUrl: string }
  const resolved: Resolved[] = []
  for (const p of parts) {
    if (p.type === 'text') {
      if (p.text) resolved.push({ kind: 'text', text: p.text })
    } else if (p.type === 'image') {
      if (vision) resolved.push({ kind: 'image_url', url: `data:${p.mediaType};base64,${p.base64}` })
      else {
        report.imagesStripped++
        resolved.push({ kind: 'text', text: imagePlaceholder() })
      }
    } else {
      if (q.supportsPdf) resolved.push({ kind: 'file', filename: p.name, dataUrl: `data:application/pdf;base64,${p.base64}` })
      else {
        report.pdfsStripped++
        resolved.push({ kind: 'text', text: pdfPlaceholder(p.name) })
      }
    }
  }
  if (resolved.length === 0) return ''
  // Step 2: if everything collapsed to text, send a plain string so the server
  // never sees the multimodal content-array shape it may not accept.
  if (resolved.every((r) => r.kind === 'text')) {
    return resolved.map((r) => (r as { text: string }).text).join('\n\n')
  }
  // Step 3: real multimodal content stays as an array.
  return resolved.map((r) => {
    if (r.kind === 'text') return { type: 'text', text: r.text }
    if (r.kind === 'image_url') return { type: 'image_url', image_url: { url: r.url } }
    return { type: 'file', file: { filename: r.filename, file_data: r.dataUrl } }
  })
}

function parseExtraBody(raw: string): Record<string, unknown> {
  if (!raw) return {}
  try {
    const v: unknown = JSON.parse(raw)
    if (v && typeof v === 'object' && !Array.isArray(v)) return v as Record<string, unknown>
  } catch {
    // fall through
  }
  throw new ProviderError('The "Extra request body" setting is not a valid JSON object.', 'bad_request')
}

interface BuiltBody {
  body: Record<string, unknown>
  report: ContentReport
  /** The max_tokens we actually sent, so the retry on token-limit can halve it if needed. */
  maxTokens: number
}

function buildBody(ctx: ProviderContext, req: ChatRequest, q: CompatQuirks): BuiltBody {
  const info = findModel(ctx, req.model)
  const vision = info?.vision === true // strict: only models flagged vision get image_url parts
  const toolId = (id: string): string => (q.toolIdStyle === 'mistral' ? mistralId(id) : safeToolId(id))
  const report: ContentReport = { imagesStripped: 0, pdfsStripped: 0 }
  const messages: Wire[] = []
  if (req.system) messages.push({ role: q.systemRole, content: req.system })
  for (const m of req.messages) {
    if (m.role === 'user') {
      messages.push({ role: 'user', content: userContent(m.content, q, vision, report) })
    } else if (m.role === 'assistant') {
      const rep: ChatReplayData | undefined = m.replay !== undefined ? unwrapReplay(m.replay) : undefined
      const msg: Wire = { role: 'assistant', content: m.text || null }
      if (m.toolCalls?.length) {
        msg.tool_calls = m.toolCalls.map((c) => ({
          id: toolId(c.id),
          type: 'function',
          function: { name: c.name, arguments: JSON.stringify(c.input) },
          ...(rep?.toolCallExtras?.[c.id] ?? {})
        }))
      }
      if (rep && q.replayReasoning && rep.reasoningKey && rep.reasoning) msg[rep.reasoningKey] = rep.reasoning
      if (rep?.reasoningDetails?.length) msg.reasoning_details = rep.reasoningDetails
      messages.push(msg)
    } else {
      messages.push({ role: 'tool', tool_call_id: toolId(m.toolCallId), content: m.content || '(no output)' })
    }
  }

  // Context-aware clamp: never ask for more output than (contextWindow - inputTokens - margin)
  // allows, even when the user cranked the output budget up high in settings.
  const inputTokens = estimateInputTokens(req)
  const maxTokens = clampOutputByContext(ctx, req.model, req.maxTokens, inputTokens)

  const body: Record<string, unknown> = {
    model: req.model,
    messages,
    stream: true,
    [q.maxTokensField]: maxTokens,
    ...effortFields(q, info, req.effort)
  }
  if (q.streamUsage) body.stream_options = { include_usage: true }
  if (req.tools.length) {
    body.tools = req.tools.map((t) => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.parameters } }))
    if (q.supportsToolChoice) body.tool_choice = 'auto'
  }
  if (req.temperature !== undefined) body.temperature = req.temperature
  return { body: { ...body, ...parseExtraBody(q.extraBody) }, report, maxTokens }
}

// <think> tag splitting for local reasoning models that inline their reasoning

class ThinkSplitter {
  private inThink = false
  private pending = ''
  /** <think> only counts before any visible text, so prose that mentions the tag is left alone. */
  private openAllowed = true

  push(chunk: string): StreamEvent[] {
    const out: StreamEvent[] = []
    let buf = this.pending + chunk
    this.pending = ''
    for (;;) {
      const tag = this.inThink ? '</think>' : '<think>'
      if (!this.inThink && !this.openAllowed) {
        this.emit(out, buf)
        return out
      }
      const at = buf.indexOf(tag)
      if (at !== -1) {
        if (!this.inThink && buf.slice(0, at).trim()) {
          // visible text came first: this is prose that mentions the tag
          this.emit(out, buf)
          return out
        }
        this.emit(out, buf.slice(0, at))
        buf = buf.slice(at + tag.length)
        this.inThink = !this.inThink
        if (!this.inThink) buf = buf.replace(/^\s+/, '')
        continue
      }
      // keep a possible partial tag at the end for the next chunk
      let keep = 0
      for (let n = Math.min(tag.length - 1, buf.length); n > 0; n--) {
        if (tag.startsWith(buf.slice(buf.length - n))) {
          keep = n
          break
        }
      }
      this.emit(out, buf.slice(0, buf.length - keep))
      this.pending = buf.slice(buf.length - keep)
      return out
    }
  }

  flush(): StreamEvent[] {
    const out: StreamEvent[] = []
    const rest = this.pending
    this.pending = ''
    this.openAllowed = false
    this.emit(out, rest)
    return out
  }

  private emit(out: StreamEvent[], text: string): void {
    if (!text) return
    if (this.inThink) {
      out.push({ type: 'reasoning', delta: text })
    } else {
      if (this.openAllowed && !text.trim()) return // whitespace before <think> is dropped
      this.openAllowed = false
      out.push({ type: 'text', delta: text })
    }
  }
}

// Stream

interface ToolAcc {
  id: string
  name: string
  args: string
  started: boolean
  extra?: Record<string, unknown>
}

const FINISH_MAP: Record<string, StopReason> = {
  stop: 'end',
  length: 'max_tokens',
  tool_calls: 'tool_use',
  function_call: 'tool_use',
  content_filter: 'refusal',
  error: 'error'
}

/** Trim a raw chunk for logging (first/last window) so a huge write_file arg does not land in the log whole. */
function truncatedPreview(raw: string, max = 300): string {
  if (raw.length <= max) return raw
  return `${raw.slice(0, max / 2)}…[${raw.length - max} elided]…${raw.slice(-max / 2)}`
}

async function* mapStream(sse: AsyncIterable<SSEMessage>, q: CompatQuirks): AsyncGenerator<StreamEvent> {
  /** Set the first time we yield any visible event (text / reasoning / tool_call_start). */
  let producedVisible = false
  const tools: ToolAcc[] = []
  const byId = new Map<string, number>()
  /** The server's tool call index -> our slot (the latest call that used it). */
  const byIndex = new Map<number, number>()
  const replay: ChatReplayData = {}
  const think = q.thinkTags ? new ThinkSplitter() : undefined
  let usage: { inputTokens?: number; outputTokens?: number; cacheReadTokens?: number } | undefined
  let finish: string | undefined
  let sawDone = false
  /**
   * How many events we had to skip because their JSON would not parse. Each
   * skip is logged. We never throw mid-stream for a parse failure anymore:
   * one bad event out of many should not kill a long chat. The count is used
   * at end-of-stream to decide whether to raise 'truncated' (retryable).
   */
  let skippedEvents = 0
  /**
   * Set when a skipped event happened AFTER any tool_call accumulator was
   * opened. The skipped event may have contained a tool-call arguments delta
   * we will never recover, so the final parseToolArguments will likely fail —
   * surface that as a retryable 'truncated' instead of letting the model see
   * garbled tool input.
   */
  let toolStreamDirty = false

  const text = (s: string): StreamEvent[] => (think ? think.push(s) : [{ type: 'text', delta: s }])

  for await (const msg of sse) {
    const data = msg.data.trim()
    if (data === '[DONE]') {
      sawDone = true
      break
    }
    if (!data) continue

    // Try the tolerant parse first; on failure log, mark the stream, and move
    // on to the next event instead of throwing. This keeps one bad frame from
    // taking down the whole chat.
    const chunk: Wire | null = tryParseWire(data)
    if (chunk === null) {
      skippedEvents++
      if (tools.length > 0) toolStreamDirty = true
      // eslint-disable-next-line no-console -- surface each skip for debugging
      console.warn(
        `[provider:openai-compatible] skipping unparseable SSE event ` +
          `(skipped=${skippedEvents}, toolsOpen=${tools.length}, dataLen=${data.length})\n  raw=${JSON.stringify(truncatedPreview(data))}`
      )
      continue
    }
    // OpenRouter and some proxies report failures inside a 200 stream
    if (chunk.error) {
      const e = chunk.error
      const message = String(e.message ?? e ?? 'Upstream error')
      throw new ProviderError(message, typeof e.code === 'number' ? classifyStatus(e.code, message) : classifyCode(e.code ?? e.type, message))
    }
    if (chunk.usage) {
      const u = chunk.usage
      const cached = u.prompt_tokens_details?.cached_tokens ?? u.prompt_cache_hit_tokens
      usage = {
        inputTokens: typeof u.prompt_tokens === 'number' ? u.prompt_tokens - (cached ?? 0) : undefined,
        outputTokens: u.completion_tokens,
        cacheReadTokens: cached
      }
    }

    const choice = chunk.choices?.[0]
    if (!choice) continue // the trailing usage-only chunk has choices: []
    const d = choice.delta ?? choice.message ?? {}

    const key = typeof d.reasoning_content === 'string' ? 'reasoning_content' : typeof d.reasoning === 'string' ? 'reasoning' : undefined
    if (key) {
      const r: string = d[key]
      if (r) {
        replay.reasoningKey = key
        replay.reasoning = (replay.reasoning ?? '') + r
        producedVisible = true
        yield { type: 'reasoning', delta: r }
      }
    }
    if (Array.isArray(d.reasoning_details)) (replay.reasoningDetails ??= []).push(...d.reasoning_details)

    if (typeof d.content === 'string') {
      if (d.content) {
        producedVisible = true
        yield* text(d.content)
      }
    } else if (Array.isArray(d.content)) {
      // Mistral-style typed chunks: [{type:'text',text}, {type:'thinking', thinking:[{type:'text',text}]}]
      for (const c of d.content) {
        if (c?.type === 'text' && c.text) {
          producedVisible = true
          yield* text(c.text)
        } else if (c?.type === 'thinking') {
          const t = Array.isArray(c.thinking) ? c.thinking.map((x: Wire) => x?.text ?? '').join('') : String(c.thinking ?? '')
          if (t) {
            producedVisible = true
            yield { type: 'reasoning', delta: t }
          }
        }
      }
    }
    if (typeof d.refusal === 'string' && d.refusal) {
      producedVisible = true
      yield { type: 'text', delta: d.refusal }
    }

    for (const tc of Array.isArray(d.tool_calls) ? d.tool_calls : []) {
      // A known id first, then the index (OpenAI spec), then "new call if it has an id, else the last call".
      let slot: number | undefined
      if (tc.id && byId.has(tc.id)) slot = byId.get(tc.id)!
      else if (typeof tc.index === 'number') {
        slot = byIndex.get(tc.index)
        const cur = slot === undefined ? undefined : tools[slot]
        // Some servers stream each parallel call complete, all with index 0 and their own ids.
        // Only a delta that starts a call (it has a name) opens a new slot: a few servers vary ids on argument deltas.
        if (cur && tc.id && cur.id && tc.id !== cur.id && tc.function?.name) slot = undefined
        if (slot === undefined) {
          slot = tools.length
          byIndex.set(tc.index, slot)
        }
      } else slot = tc.id || tools.length === 0 ? tools.length : tools.length - 1
      let acc = tools[slot]
      if (!acc) acc = tools[slot] = { id: tc.id ?? '', name: '', args: '', started: false }
      if (tc.id && !acc.id) acc.id = tc.id
      if (acc.id) byId.set(acc.id, slot)
      if (tc.function?.name && !acc.name) acc.name = tc.function.name // some servers repeat the name: never append
      if (tc.extra_content) acc.extra = { extra_content: tc.extra_content }
      if (!acc.started && acc.name) {
        if (!acc.id) acc.id = syntheticId('call_')
        acc.started = true
        producedVisible = true
        yield { type: 'tool_call_start', id: acc.id, name: acc.name }
      }
      const a = tc.function?.arguments
      if (a != null && a !== '') {
        const piece = typeof a === 'string' ? a : JSON.stringify(a) // a few servers send an object
        acc.args += piece
        if (acc.started) yield { type: 'tool_call_delta', id: acc.id, delta: piece }
      }
    }
    if (choice.finish_reason) finish = choice.finish_reason // keep reading: the usage chunk may follow
  }

  // End-of-stream damage assessment. Four cases make a retry worth attempting:
  //   1. We skipped at least one event AND the stream never produced a finish_reason.
  //      The missing event may well have been the terminal one; replay the whole call.
  //   2. A skipped event happened while tool_calls were being streamed; the arg
  //      buffer is almost certainly incomplete and parseToolArguments will fail
  //      on garbled input. Rebuild rather than hand the model broken args.
  //   3. There are tool calls whose assembled args string does not parse. Even
  //      without a dirty flag, this is unrecoverable truncation of a tool call.
  //   4. Empty stream: no visible content, no finish_reason. Qwen in particular
  //      can close the socket without ever sending a usable chunk; without this
  //      check the user sees a blank assistant message and no error at all.
  if (skippedEvents > 0 && !finish) {
    throw truncatedStream(`stream ended without finish_reason after ${skippedEvents} skipped event(s)`)
  }
  if (toolStreamDirty) {
    throw truncatedStream(`tool-call arguments stream had ${skippedEvents} skipped event(s)`)
  }
  const toolArgsBroken = tools.some((t) => t && t.name && parseToolArguments(t.args).error)
  if (toolArgsBroken && skippedEvents > 0) {
    throw truncatedStream(`tool-call arguments did not parse after ${skippedEvents} skipped event(s)`)
  }
  if (!producedVisible && !finish) {
    throw truncatedStream('stream ended with no content and no finish_reason')
  }
  if (!sawDone && !finish) throw streamEndedEarly()
  if (think) yield* think.flush()

  if (skippedEvents > 0) {
    // We got a usable final shape despite the damage: tell the UI without failing.
    yield { type: 'notice', level: 'warn', text: `Skipped ${skippedEvents} malformed stream event(s) from the provider.` }
  }

  const calls = tools.filter((t) => t && t.name)
  for (const t of calls) {
    if (!t.id) t.id = syntheticId('call_')
    if (!t.started) yield { type: 'tool_call_start', id: t.id, name: t.name }
    const parsed = parseToolArguments(t.args)
    yield { type: 'tool_call', call: { id: t.id, name: t.name, input: parsed.value, ...(parsed.error ? { parseError: parsed.error } : {}) } }
    if (t.extra) (replay.toolCallExtras ??= {})[t.id] = t.extra
  }
  if (usage) yield { type: 'usage', usage }
  yield { type: 'replay', data: replay }
  // several servers answer finish_reason "stop" even when they emitted tool calls
  const stop: StopReason =
    calls.length > 0 && (finish === 'stop' || finish === 'tool_calls' || finish === undefined) ? 'tool_use' : (FINISH_MAP[finish ?? ''] ?? 'end')
  yield { type: 'done', stopReason: stop }
}

export function compatHeaders(ctx: ProviderContext, q: CompatQuirks): Record<string, string> {
  const h = configHeaders(ctx)
  if (ctx.apiKey) {
    if (q.authHeader === 'api-key') h['api-key'] = ctx.apiKey
    else h.authorization = `Bearer ${ctx.apiKey}`
  }
  return h
}

const NOT_CHAT = /embed|whisper|tts|rerank|moderation|transcri|dall-e|speech/i

export const openaiCompatible: ProviderDefinition = {
  kind: 'openai-compatible',
  label: 'OpenAI-compatible',
  description: 'Any server that speaks the OpenAI Chat Completions API: LM Studio, OpenRouter, Groq, vLLM, llama.cpp and more.',
  icon: 'server',
  baseUrlEditable: true,
  needsKey: false,
  docsUrl: 'https://developers.openai.com/api/reference/resources/chat',
  canListModels: true,
  defaultModels: [],
  extraFields: [
    {
      key: 'maxTokensField',
      label: 'Output limit field',
      type: 'select',
      default: 'max_tokens',
      options: [
        { value: 'max_tokens', label: 'max_tokens' },
        { value: 'max_completion_tokens', label: 'max_completion_tokens' }
      ]
    },
    { key: 'streamUsage', label: 'Ask for token usage', type: 'toggle', default: true, help: 'Sends stream_options.include_usage.' },
    { key: 'supportsToolChoice', label: 'Send tool_choice', type: 'toggle', default: false },
    { key: 'supportsPdf', label: 'Send PDFs as files', type: 'toggle', default: false, help: 'Off: PDFs are replaced by a short note.' },
    {
      key: 'effortStyle',
      label: 'Reasoning effort',
      type: 'select',
      default: 'off',
      options: [
        { value: 'off', label: 'Do not send' },
        { value: 'reasoning_effort', label: 'reasoning_effort' },
        { value: 'deepseek', label: 'DeepSeek thinking switch' },
        { value: 'openrouter', label: 'OpenRouter reasoning object' },
        { value: 'kimi', label: 'Kimi Code (low / high / max)' }
      ]
    },
    KIMI_CODE_AUTH_FIELD,
    { key: 'replayReasoning', label: 'Send reasoning back', type: 'toggle', default: false, help: 'Needed by DeepSeek when tools are used.' },
    { key: 'thinkTags', label: 'Read <think> tags as reasoning', type: 'toggle', default: false },
    {
      key: 'authHeader',
      label: 'Send the key as',
      type: 'select',
      default: 'bearer',
      options: [
        { value: 'bearer', label: 'Authorization: Bearer' },
        { value: 'api-key', label: 'api-key header' }
      ]
    },
    {
      key: 'extraBody',
      label: 'Extra request body',
      type: 'text',
      placeholder: '{"top_k": 40}',
      help: 'JSON object merged into every request.'
    }
  ],

  async *stream(ctx, req) {
    ctx = await kimiCodeContext(ctx, req.signal)
    const q = readQuirks(ctx)
    const base = baseUrl(ctx, undefined)
    const url = `${base}/chat/completions`
    const headers = compatHeaders(ctx, q)
    const built = buildBody(ctx, req, q)
    let body = built.body
    let currentMax = built.maxTokens

    // Up-front user-visible notice when images / PDFs were stripped for a non-vision
    // or non-PDF model. The runner forwards 'notice' events as warnings in the UI.
    if (built.report.imagesStripped > 0) {
      yield {
        type: 'notice',
        level: 'warn',
        text:
          built.report.imagesStripped === 1
            ? 'This model has no vision support; the attached image was replaced with a short note.'
            : `This model has no vision support; ${built.report.imagesStripped} attached images were replaced with short notes.`
      }
    }
    if (built.report.pdfsStripped > 0) {
      yield {
        type: 'notice',
        level: 'warn',
        text: `This provider is not configured to send PDFs; ${built.report.pdfsStripped} attached PDF(s) were replaced with short notes.`
      }
    }

    // One self-correcting retry if the server tells us max_tokens is too high.
    // We retry only when nothing visible has streamed yet (openStream throws its
    // 400 before mapStream yields a single event), so there is no risk of
    // double-counting output. Only one retry: if the smaller value is still
    // rejected something else is wrong and the real error should surface.
    let producedAny = false
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        for await (const ev of mapStream(streamSSE(ctx, { url, headers, body, signal: req.signal }), q)) {
          producedAny = true
          yield ev
        }
        return
      } catch (e) {
        if (producedAny || attempt > 0) throw e
        if (!(e instanceof ProviderError)) throw e
        if (e.kind !== 'bad_request') throw e
        const hint = parseTokenLimitHint(e.message)
        if (!hint || hint >= currentMax) throw e
        // eslint-disable-next-line no-console -- surface the self-correction
        console.warn(`[provider:openai-compatible] server rejected max_tokens=${currentMax}; retrying with ${hint}. message=${e.message}`)
        yield {
          type: 'notice',
          level: 'warn',
          text: `Provider's token limit was lower than expected. Retrying with max_tokens=${hint}.`
        }
        currentMax = hint
        body = { ...body, [q.maxTokensField]: hint }
      }
    }
  },

  async listModels(ctx, signal) {
    ctx = await kimiCodeContext(ctx, signal)
    const base = baseUrl(ctx, undefined)
    const res = await requestJSON<Wire>(ctx, { url: `${base}/models`, headers: compatHeaders(ctx, readQuirks(ctx)), signal })
    const data: Wire[] = Array.isArray(res?.data) ? res.data : Array.isArray(res) ? res : []
    const out: ModelInfo[] = []
    for (const m of data) {
      if (typeof m?.id !== 'string' || NOT_CHAT.test(m.id)) continue
      const info: ModelInfo = { id: m.id }
      if (typeof m.name === 'string' && m.name !== m.id) info.label = m.name
      // OpenRouter-style metadata when present
      const ctxLen = m.context_length ?? m.context_window ?? m.max_context_length
      if (typeof ctxLen === 'number') info.contextWindow = ctxLen
      const maxOut = m.top_provider?.max_completion_tokens
      if (typeof maxOut === 'number') info.maxOutput = maxOut
      const modalities = m.architecture?.input_modalities
      if (Array.isArray(modalities)) info.vision = modalities.includes('image')
      const params = m.supported_parameters
      if (Array.isArray(params)) {
        info.tools = params.includes('tools')
        if (params.includes('reasoning')) info.reasoning = true
      }
      if (ctx.config.presetId === 'kimi-code' || extraBool(ctx, 'kimiCodeAuth', false)) {
        if (typeof m.display_name === 'string') info.label = m.display_name
        if (typeof m.supports_reasoning === 'boolean') info.reasoning = m.supports_reasoning
        if (typeof m.supports_image_in === 'boolean') info.vision = m.supports_image_in
        if (Number.isSafeInteger(m.limit?.context) && m.limit.context > 0) info.contextWindow = m.limit.context
        if (Array.isArray(m.modalities?.input)) info.vision = m.modalities.input.includes('image')
        if (['only', 'both', 'none'].includes(m.reasoning?.type)) info.reasoning = m.reasoning.type !== 'none'
        info.tools = typeof m.supports_tool_use === 'boolean' ? m.supports_tool_use : true
      }
      out.push(info)
    }
    return out
  }
}
