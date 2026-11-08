// Google Gemini Developer API, generateContent streaming
// (POST /v1beta/models/<model>:streamGenerateContent?alt=sse, x-goog-api-key).
// Model parts are kept verbatim for replay because Gemini 3 binds a
// thoughtSignature to the part it arrived on.

import type { Effort, ModelInfo } from '@shared/types'
import {
  baseUrl,
  classifyCode,
  classifyStatus,
  clampMaxTokens,
  configHeaders,
  parseWire,
  requestJSON,
  streamEndedEarly,
  streamSSE,
  syntheticId,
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

const DEFAULT_BASE = 'https://generativelanguage.googleapis.com'
/** Documented signature for function calls Gemini did not produce (other models, rebuilt history). */
export const GEMINI_SKIP_SIGNATURE = 'skip_thought_signature_validator'
/** Ids we invent for calls that arrived without one; never sent back to the API. */
const SYNTHETIC_PREFIX = 'gemini_call_'

export const GEMINI_MODELS: ModelInfo[] = [
  { id: 'gemini-3.8-flash', label: 'Gemini 3.8 Flash', contextWindow: 1_048_576, maxOutput: 65_536, vision: true, tools: true, reasoning: true },
  { id: 'gemini-3.1-pro-preview', label: 'Gemini 3.1 Pro (preview)', maxOutput: 65_536, vision: true, tools: true, reasoning: true },
  { id: 'gemini-3.5-flash-lite', label: 'Gemini 3.5 Flash-Lite', maxOutput: 65_536, vision: true, tools: true, reasoning: true }
]

/** Output cap of the Gemini 2.5 and 3.x families, for configs saved before their models had maxOutput. */
const FAMILY_MAX_OUTPUT = 65_536

const modelPath = (model: string): string => model.replace(/^models\//, '')

/** Gemma and other open models served by the API take neither system instructions nor tools. */
const isGeminiModel = (model: string): boolean => modelPath(model).toLowerCase().startsWith('gemini')

/** Gemini 3 uses thinkingLevel, 2.5 uses thinkingBudget; other models (Gemma...) get no thinking config. */
function thinkingConfig(model: string, effort: Effort | undefined): Record<string, unknown> | undefined {
  const id = modelPath(model).toLowerCase()
  const m = /^gemini-(\d+)(?:\.(\d+))?/.exec(id)
  if (!m) return undefined
  const major = Number(m[1])
  const minor = m[2] ? Number(m[2]) : 0
  if (major >= 3) {
    // minimal exists only on Flash-Lite; Pro and Flash cannot turn thinking off
    const level =
      effort === undefined ? undefined : effort === 'none' ? (id.includes('flash-lite') ? 'minimal' : 'low') : effort === 'max' ? 'high' : effort
    return { includeThoughts: true, ...(level ? { thinkingLevel: level } : {}) }
  }
  if (major === 2 && minor === 5) {
    const pro = id.includes('pro')
    if (effort === undefined) return { includeThoughts: true }
    const budgets: Record<Effort, number> = { none: pro ? 128 : 0, low: 1024, medium: 8192, high: 24_576, max: pro ? 32_768 : 24_576 }
    const thinkingBudget = budgets[effort]
    return { thinkingBudget, ...(thinkingBudget > 0 ? { includeThoughts: true } : {}) }
  }
  return undefined
}

// Request

type GPart = Record<string, unknown>

function userParts(parts: InputPart[]): GPart[] {
  const out: GPart[] = []
  for (const p of parts) {
    if (p.type === 'text') {
      if (p.text) out.push({ text: p.text })
    } else {
      // images and PDFs are both accepted inline (20 MB per request)
      out.push({ inlineData: { mimeType: p.mediaType, data: p.base64 } })
    }
  }
  return out
}

function replayParts(replay: unknown): GPart[] | undefined {
  const parts = unwrapReplay(replay)?.parts
  return Array.isArray(parts) && parts.length > 0 ? (parts as GPart[]) : undefined
}

function buildBody(ctx: ProviderContext, req: ChatRequest): Record<string, unknown> {
  const contents: Array<{ role: 'user' | 'model'; parts: GPart[] }> = []
  const push = (role: 'user' | 'model', parts: GPart[]): void => {
    if (parts.length === 0) return
    const last = contents[contents.length - 1]
    if (last && last.role === role) last.parts.push(...parts)
    else contents.push({ role, parts })
  }

  for (const m of req.messages) {
    if (m.role === 'user') {
      push('user', userParts(m.content))
    } else if (m.role === 'assistant') {
      const exact = m.replay !== undefined ? replayParts(m.replay) : undefined
      if (exact) {
        push('model', exact)
      } else {
        const parts: GPart[] = m.text ? [{ text: m.text }] : []
        ;(m.toolCalls ?? []).forEach((c, i) =>
          parts.push({
            functionCall: { ...(c.id.startsWith(SYNTHETIC_PREFIX) ? {} : { id: c.id }), name: c.name, args: c.input },
            // the first call of every step must carry a signature
            ...(i === 0 ? { thoughtSignature: GEMINI_SKIP_SIGNATURE } : {})
          })
        )
        push('model', parts)
      }
    } else {
      // all responses of a step go in one user turn after the model turn: FC1, FC2, then FR1, FR2
      push('user', [
        {
          functionResponse: {
            ...(m.toolCallId.startsWith(SYNTHETIC_PREFIX) ? {} : { id: m.toolCallId }),
            name: m.name,
            response: m.isError ? { error: m.content } : { output: m.content }
          }
        }
      ])
    }
  }

  const gemini = isGeminiModel(req.model)
  const thinking = thinkingConfig(req.model, req.effort)
  const family = /^gemini-(2\.5|[3-9])/.test(modelPath(req.model).toLowerCase())
  const body: Record<string, unknown> = {
    contents,
    generationConfig: {
      maxOutputTokens: clampMaxTokens(ctx, req.model, req.maxTokens, family ? FAMILY_MAX_OUTPUT : undefined),
      ...(thinking ? { thinkingConfig: thinking } : {})
    }
  }
  if (req.system && gemini) {
    body.systemInstruction = { parts: [{ text: req.system }] }
  } else if (req.system) {
    // "Developer instruction is not enabled" for Gemma: the instructions lead the first user turn instead
    if (contents[0]?.role === 'user') contents[0].parts.unshift({ text: req.system })
    else contents.unshift({ role: 'user', parts: [{ text: req.system }] })
  }
  if (req.tools.length && gemini) {
    body.tools = [
      {
        functionDeclarations: req.tools.map((t) => ({ name: t.name, description: t.description, parametersJsonSchema: t.parameters }))
      }
    ]
    body.toolConfig = { functionCallingConfig: { mode: 'AUTO' } }
  }
  // sampling parameters are deprecated on Gemini (2026-07-21), so temperature is never sent
  return body
}

// Stream

const FINISH_MAP: Record<string, StopReason> = {
  STOP: 'end',
  MAX_TOKENS: 'max_tokens',
  SAFETY: 'refusal',
  RECITATION: 'refusal',
  LANGUAGE: 'refusal',
  BLOCKLIST: 'refusal',
  PROHIBITED_CONTENT: 'refusal',
  SPII: 'refusal',
  IMAGE_SAFETY: 'refusal'
}

async function* mapStream(sse: AsyncIterable<SSEMessage>): AsyncGenerator<StreamEvent> {
  const parts: Wire[] = [] // model parts in arrival order, for verbatim replay
  let usage: { inputTokens?: number; outputTokens?: number; cacheReadTokens?: number } | undefined
  let finish: string | undefined
  let sawCall = false

  for await (const msg of sse) {
    if (!msg.data) continue
    const chunk: Wire = parseWire(msg.data, 'gemini')
    if (chunk.error) {
      const e = chunk.error
      const message = e.message ?? 'Gemini error'
      throw new ProviderError(message, typeof e.code === 'number' ? classifyStatus(e.code, message, e.status) : classifyCode(e.status, message))
    }
    if (chunk.promptFeedback?.blockReason) {
      throw new ProviderError(`Gemini blocked the prompt (${chunk.promptFeedback.blockReason}).`, 'bad_request')
    }
    const u = chunk.usageMetadata
    if (u) {
      const cached = u.cachedContentTokenCount
      usage = {
        inputTokens: typeof u.promptTokenCount === 'number' ? u.promptTokenCount - (cached ?? 0) : undefined,
        // thought tokens are billed as output
        outputTokens: (u.candidatesTokenCount ?? 0) + (u.thoughtsTokenCount ?? 0),
        cacheReadTokens: cached
      }
    }
    const cand = chunk.candidates?.[0]
    if (!cand) continue
    for (const p of (cand.content?.parts ?? []) as Wire[]) {
      if (!p || typeof p !== 'object') continue
      if (p.functionCall) {
        sawCall = true
        const id: string = p.functionCall.id ?? syntheticId(SYNTHETIC_PREFIX)
        parts.push({ ...p }) // verbatim: never alter a part that may carry a thoughtSignature
        yield { type: 'tool_call_start', id, name: p.functionCall.name }
        // function calls arrive complete in one chunk
        const args = p.functionCall.args
        yield { type: 'tool_call', call: { id, name: p.functionCall.name, input: args && typeof args === 'object' ? args : {} } }
        continue
      }
      if (typeof p.text === 'string' && p.text) {
        yield p.thought ? { type: 'reasoning', delta: p.text } : { type: 'text', delta: p.text }
      }
      // merge adjacent unsigned text parts of the same kind; never merge a signed part with anything
      const last = parts[parts.length - 1]
      const mergeable =
        last &&
        typeof last.text === 'string' &&
        typeof p.text === 'string' &&
        !last.thoughtSignature &&
        !p.thoughtSignature &&
        !!last.thought === !!p.thought &&
        Object.keys(p).every((k) => k === 'text' || k === 'thought')
      if (mergeable) last.text += p.text
      else parts.push({ ...p })
    }
    if (cand.finishReason) finish = cand.finishReason
  }
  if (!finish) throw streamEndedEarly()
  if (finish === 'MALFORMED_FUNCTION_CALL') throw new ProviderError('Gemini produced a malformed tool call.', 'server')
  if (finish === 'MISSING_THOUGHT_SIGNATURE' || finish === 'UNEXPECTED_TOOL_CALL' || finish === 'TOO_MANY_TOOL_CALLS') {
    throw new ProviderError(`Gemini stopped with ${finish}.`, 'bad_request')
  }
  if (usage) yield { type: 'usage', usage }
  yield { type: 'replay', data: { parts } }
  const stop: StopReason = sawCall && finish === 'STOP' ? 'tool_use' : (FINISH_MAP[finish] ?? 'end')
  yield { type: 'done', stopReason: stop }
}

function headers(ctx: ProviderContext): Record<string, string> {
  const h = configHeaders(ctx)
  if (ctx.apiKey) h['x-goog-api-key'] = ctx.apiKey
  return h
}

/** Accept base URLs pasted with a /v1beta suffix. */
function apiBase(ctx: ProviderContext): string {
  return baseUrl(ctx, DEFAULT_BASE).replace(/\/v1(beta\d*)?$/, '')
}

const NOT_CHAT = /embedding|aqa|imagen|veo|tts|image|native-audio|live|robotics/i

export const gemini: ProviderDefinition = {
  kind: 'gemini',
  label: 'Google Gemini',
  description: 'Gemini models through the Gemini Developer API with an AI Studio key.',
  icon: 'Ge',
  defaultBaseUrl: DEFAULT_BASE,
  baseUrlEditable: true,
  needsKey: true,
  keyUrl: 'https://aistudio.google.com/apikey',
  docsUrl: 'https://ai.google.dev/gemini-api/docs',
  canListModels: true,
  defaultModels: GEMINI_MODELS,

  async *stream(ctx, req) {
    const url = `${apiBase(ctx)}/v1beta/models/${encodeURIComponent(modelPath(req.model))}:streamGenerateContent?alt=sse`
    yield* mapStream(streamSSE(ctx, { url, headers: headers(ctx), body: buildBody(ctx, req), signal: req.signal }))
  },

  async listModels(ctx, signal) {
    const base = apiBase(ctx)
    const out: ModelInfo[] = []
    let token: string | undefined
    do {
      const page = await requestJSON<Wire>(ctx, {
        url: `${base}/v1beta/models?pageSize=1000${token ? `&pageToken=${encodeURIComponent(token)}` : ''}`,
        headers: headers(ctx),
        signal
      })
      for (const m of Array.isArray(page?.models) ? page.models : []) {
        if (typeof m?.name !== 'string') continue
        const methods: unknown = m.supportedGenerationMethods
        if (Array.isArray(methods) && !methods.includes('generateContent')) continue
        const id = modelPath(m.name)
        if (NOT_CHAT.test(id)) continue
        const isGemini = isGeminiModel(id)
        out.push({
          id,
          label: typeof m.displayName === 'string' ? m.displayName : undefined,
          contextWindow: typeof m.inputTokenLimit === 'number' ? m.inputTokenLimit : undefined,
          maxOutput: typeof m.outputTokenLimit === 'number' ? m.outputTokenLimit : undefined,
          vision: isGemini || undefined,
          // the API offers function calling only for Gemini models (not Gemma)
          tools: isGemini,
          reasoning: m.thinking === true || undefined
        })
      }
      token = typeof page?.nextPageToken === 'string' && page.nextPageToken ? page.nextPageToken : undefined
    } while (token)
    return out
  }
}
