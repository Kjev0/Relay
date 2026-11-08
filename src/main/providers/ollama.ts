// Ollama native chat API (POST /api/chat, newline-delimited JSON). The native
// API is the only one that lets us set num_ctx, think and keep_alive; Ollama's
// default context is too small for an agent prompt plus tool schemas.

import type { Effort, ModelInfo } from '@shared/types'
import {
  baseUrl,
  classifyCode,
  configHeaders,
  extraNumber,
  extraString,
  findModel,
  imagePlaceholder,
  parseToolArguments,
  pdfPlaceholder,
  requestJSON,
  streamEndedEarly,
  streamNDJSON,
  syntheticId,
  unwrapReplay,
  type Wire
} from './http'
import { ProviderError, type ChatRequest, type ProviderContext, type ProviderDefinition, type StreamEvent } from './types'

const DEFAULT_BASE = 'http://127.0.0.1:11434'
/** Used only when the model does not report its trained context length. */
const FALLBACK_NUM_CTX = 32_768

/** Accept base URLs pasted with /v1 or /api. */
function apiBase(ctx: ProviderContext): string {
  return baseUrl(ctx, DEFAULT_BASE).replace(/\/(v1|api)$/, '')
}

function headers(ctx: ProviderContext): Record<string, string> {
  const h = configHeaders(ctx)
  // only needed for Ollama's cloud (https://ollama.com); local servers ignore it
  if (ctx.apiKey) h.authorization = `Bearer ${ctx.apiKey}`
  return h
}

/** think is only sent to models that report the "thinking" capability; others answer 400. */
function thinkValue(model: string, info: ModelInfo | undefined, effort: Effort | undefined): boolean | string | undefined {
  if (info?.reasoning !== true || effort === undefined) return undefined
  // gpt-oss takes a level and cannot turn thinking off
  if (/gpt-oss/i.test(model)) return effort === 'none' ? 'low' : effort === 'max' ? 'high' : effort
  return effort !== 'none'
}

function buildBody(ctx: ProviderContext, req: ChatRequest): Record<string, unknown> {
  const info = findModel(ctx, req.model)
  const vision = info?.vision !== false
  const messages: Wire[] = []
  if (req.system) messages.push({ role: 'system', content: req.system })
  for (const m of req.messages) {
    if (m.role === 'user') {
      const texts: string[] = []
      const images: string[] = []
      for (const p of m.content) {
        if (p.type === 'text') texts.push(p.text)
        else if (p.type === 'image') {
          if (vision) images.push(p.base64)
          else texts.push(imagePlaceholder())
        } else texts.push(pdfPlaceholder(p.name))
      }
      messages.push({ role: 'user', content: texts.join('\n\n'), ...(images.length ? { images } : {}) })
    } else if (m.role === 'assistant') {
      const rep: { thinking?: string } | undefined = m.replay !== undefined ? unwrapReplay(m.replay) : undefined
      messages.push({
        role: 'assistant',
        content: m.text,
        ...(rep?.thinking ? { thinking: rep.thinking } : {}),
        ...(m.toolCalls?.length
          ? { tool_calls: m.toolCalls.map((c, i) => ({ type: 'function', function: { index: i, name: c.name, arguments: c.input } })) }
          : {})
      })
    } else {
      messages.push({ role: 'tool', tool_name: m.name, content: m.content || '(no output)' })
    }
  }

  // 0 or unset follows the model's own context window; a set value is a cap, never more than the model allows
  const modelCtx = info?.contextWindow ?? FALLBACK_NUM_CTX
  const numCtx = Math.min(extraNumber(ctx, 'numCtx', modelCtx), modelCtx)
  const think = thinkValue(req.model, info, req.effort)
  return {
    model: req.model,
    messages,
    stream: true,
    ...(req.tools.length
      ? { tools: req.tools.map((t) => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.parameters } })) }
      : {}),
    ...(think !== undefined ? { think } : {}),
    options: {
      num_ctx: Math.floor(numCtx),
      num_predict: Math.max(1, Math.floor(req.maxTokens)),
      ...(req.temperature !== undefined ? { temperature: req.temperature } : {})
    },
    keep_alive: extraString(ctx, 'keepAlive', '10m')
  }
}

async function* mapStream(chunks: AsyncIterable<Wire>): AsyncGenerator<StreamEvent> {
  let thinking = ''
  let sawCall = false
  let done = false
  let doneReason: string | undefined
  let usage: { inputTokens?: number; outputTokens?: number } | undefined

  for await (const c of chunks) {
    if (c?.error) {
      const message = String(c.error)
      throw new ProviderError(message, classifyCode(undefined, message))
    }
    const m = c?.message
    if (m?.thinking) {
      thinking += m.thinking
      yield { type: 'reasoning', delta: m.thinking }
    }
    if (m?.content) yield { type: 'text', delta: m.content }
    for (const tc of Array.isArray(m?.tool_calls) ? m.tool_calls : []) {
      // calls arrive complete; arguments is an object and the native API has no call id
      const name: string | undefined = tc?.function?.name
      if (!name) continue
      sawCall = true
      const id: string = tc.id ?? syntheticId('ollama_call_')
      let input: Record<string, unknown> = {}
      let parseError: string | undefined
      const args = tc.function.arguments
      if (typeof args === 'string') {
        // parseToolArguments handles the empty-string case, logs the raw text on failure
        // and surfaces the error back to the model as a tool-use failure.
        const parsed = parseToolArguments(args)
        input = parsed.value
        parseError = parsed.error
      } else if (args && typeof args === 'object') {
        input = args as Record<string, unknown>
      }
      yield { type: 'tool_call_start', id, name }
      yield { type: 'tool_call', call: { id, name, input, ...(parseError ? { parseError } : {}) } }
    }
    if (c?.done) {
      done = true
      doneReason = c.done_reason
      usage = { inputTokens: c.prompt_eval_count, outputTokens: c.eval_count }
    }
  }
  if (!done) throw streamEndedEarly()
  if (usage) yield { type: 'usage', usage }
  yield { type: 'replay', data: { thinking } }
  yield { type: 'done', stopReason: sawCall ? 'tool_use' : doneReason === 'length' ? 'max_tokens' : 'end' }
}

/** Per-model details from /api/show: capabilities and the trained context length. */
async function showModel(ctx: ProviderContext, base: string, name: string, signal?: AbortSignal): Promise<Partial<ModelInfo>> {
  try {
    const res = await requestJSON<Wire>(ctx, { url: `${base}/api/show`, method: 'POST', body: { model: name }, headers: headers(ctx), signal, timeoutMs: 10_000 })
    const caps: unknown = res?.capabilities
    const info = res?.model_info ?? {}
    const arch = info['general.architecture']
    const ctxLen = typeof arch === 'string' ? info[`${arch}.context_length`] : undefined
    const out: Partial<ModelInfo> = {}
    if (Array.isArray(caps)) {
      out.vision = caps.includes('vision')
      out.tools = caps.includes('tools')
      out.reasoning = caps.includes('thinking')
    }
    if (typeof ctxLen === 'number') out.contextWindow = ctxLen
    return out
  } catch {
    return {}
  }
}

export const ollama: ProviderDefinition = {
  kind: 'ollama',
  label: 'Ollama',
  description: 'Models running on this computer through Ollama. No key needed for a local server.',
  icon: 'hard-drive',
  defaultBaseUrl: DEFAULT_BASE,
  baseUrlEditable: true,
  needsKey: false,
  keyUrl: 'https://ollama.com/settings/keys',
  docsUrl: 'https://docs.ollama.com/api/chat',
  canListModels: true,
  defaultModels: [],
  extraFields: [
    {
      key: 'numCtx',
      label: 'Context length',
      type: 'number',
      default: 0,
      help: "Tokens of context Ollama loads the model with. 0 uses each model's own limit; a lower number saves memory."
    },
    { key: 'keepAlive', label: 'Keep model loaded for', type: 'text', default: '10m', placeholder: '10m' }
  ],

  async *stream(ctx, req) {
    const base = apiBase(ctx)
    try {
      yield* mapStream(
        streamNDJSON(ctx, {
          url: `${base}/api/chat`,
          headers: headers(ctx),
          body: buildBody(ctx, req),
          signal: req.signal,
          // a cold model load plus a long agent prompt on a home server can take minutes, wherever it runs
          firstByteMs: 600_000,
          idleMs: 300_000
        })
      )
    } catch (e) {
      if (e instanceof ProviderError && e.kind === 'not_found' && /model/i.test(e.message)) {
        throw new ProviderError(`Model "${req.model}" is not installed. Run: ollama pull ${req.model}`, 'not_found', e.status)
      }
      if (e instanceof ProviderError && e.kind === 'network' && e.message.startsWith('Could not connect')) {
        throw new ProviderError(`Could not reach Ollama at ${base}. Is it running?`, 'network', e.status)
      }
      throw e
    }
  },

  async listModels(ctx, signal) {
    const base = apiBase(ctx)
    const res = await requestJSON<Wire>(ctx, { url: `${base}/api/tags`, headers: headers(ctx), signal })
    const names: string[] = (Array.isArray(res?.models) ? res.models : [])
      .map((m: Wire) => (typeof m?.name === 'string' ? m.name : m?.model))
      .filter((n: unknown): n is string => typeof n === 'string' && !!n)
      .sort((a: string, b: string) => a.localeCompare(b))
    const out: ModelInfo[] = []
    // a few /api/show calls at a time keeps a large library from flooding the server
    for (let i = 0; i < names.length; i += 4) {
      const batch = names.slice(i, i + 4)
      const details = await Promise.all(batch.map((n) => showModel(ctx, base, n, signal)))
      batch.forEach((id, j) => out.push({ id, ...details[j] }))
    }
    return out
  }
}
