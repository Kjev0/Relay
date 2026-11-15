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
  extraBool,
  parseWire,
  requestJSON,
  streamEndedEarly,
  streamSSE,
  syntheticId,
  unwrapReplay,
  type SSEMessage,
  type Wire
} from './http'
import { readAntigravityCreds } from './gemini-antigravity'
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
  { id: 'gemini-3.5-flash-lite', label: 'Gemini 3.5 Flash-Lite', maxOutput: 65_536, vision: true, tools: true, reasoning: true },
  // Code Assist / Antigravity-only ids
  { id: 'antigravity-preview-09-2026', label: 'Antigravity Preview (Sep 2026)', maxOutput: 65_536, vision: true, tools: true, reasoning: true },
  { id: 'antigravity-preview-05-2026', label: 'Antigravity Preview (May 2026)', maxOutput: 65_536, vision: true, tools: true, reasoning: true }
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

function headers(ctx: ProviderContext, oauthToken?: string): Record<string, string> {
  const h = configHeaders(ctx)
  if (oauthToken) {
    h['authorization'] = `Bearer ${oauthToken}`
    // Never send both auth paths together; the server picks the wrong one.
    for (const k of Object.keys(h)) if (k.toLowerCase() === 'x-goog-api-key') delete h[k]
  } else if (ctx.apiKey) {
    h['x-goog-api-key'] = ctx.apiKey
  }
  return h
}

async function resolveAntigravityToken(force = false): Promise<string> {
  const creds = await readAntigravityCreds(force)
  if (!creds) {
    throw new ProviderError(
      'Could not read Antigravity credentials. Sign in from Google Antigravity (or Gemini CLI), then try again.',
      'auth'
    )
  }
  return creds.token
}

// ---------------------------------------------------------------------------
// Code Assist backend
//
// Antigravity's OAuth token is scoped for Google's internal Code Assist
// backend, not the public AI Studio API. The request/response shapes are the
// Gemini ones wrapped in a { model, project, request: {...} } / { response:
// {...} } envelope, and the host is `cloudcode-pa.googleapis.com`.

const CODE_ASSIST_BASE = process.env.RELAY_CODE_ASSIST_BASE ?? 'https://daily-cloudcode-pa.googleapis.com'
const CODE_ASSIST_API_VERSION = 'v1internal'
// Honour overrides so the same path can masquerade as a different client when
// Google changes the enum values or when the user wants to use a gemini-cli
// license instead. Defaults match the strings baked into Antigravity's
// language_server.exe: both IdeType and PluginType only define _UNSPECIFIED,
// and the Antigravity identity is carried in User-Agent / X-User-Agent /
// --override_ide_name instead of the proto enums.
const ANTIGRAVITY_IDE_TYPE = process.env.RELAY_ANTIGRAVITY_IDE_TYPE ?? 'IDE_UNSPECIFIED'
const ANTIGRAVITY_PLUGIN_TYPE = process.env.RELAY_ANTIGRAVITY_PLUGIN_TYPE ?? 'PLUGIN_UNSPECIFIED'
const ANTIGRAVITY_IDE_VERSION = process.env.RELAY_ANTIGRAVITY_IDE_VERSION ?? '1.0.0'
const ANTIGRAVITY_PLUGIN_VERSION = process.env.RELAY_ANTIGRAVITY_PLUGIN_VERSION ?? '1.0.0'
const ANTIGRAVITY_USER_AGENT = process.env.RELAY_ANTIGRAVITY_USER_AGENT ?? `antigravity/${ANTIGRAVITY_IDE_VERSION}`

function clientPlatform(): string {
  const arch = process.arch === 'arm64' ? 'ARM64' : 'AMD64'
  switch (process.platform) {
    case 'win32':
      return `WINDOWS_${arch}`
    case 'darwin':
      return `DARWIN_${arch}`
    case 'linux':
      return `LINUX_${arch}`
    default:
      return 'PLATFORM_UNSPECIFIED'
  }
}

const CODE_ASSIST_CLIENT_METADATA = {
  ideType: ANTIGRAVITY_IDE_TYPE,
  ideVersion: ANTIGRAVITY_IDE_VERSION,
  platform: clientPlatform(),
  pluginType: ANTIGRAVITY_PLUGIN_TYPE,
  pluginVersion: ANTIGRAVITY_PLUGIN_VERSION
}

function codeAssistHeaders(token: string): Record<string, string> {
  return {
    'content-type': 'application/json',
    authorization: `Bearer ${token}`,
    'user-agent': ANTIGRAVITY_USER_AGENT,
    // Antigravity's LS sets its identity through these two headers in addition
    // to the --override_ide_name CLI flag. Mirroring them here routes the
    // request through the "antigravity" license bucket on the server.
    'x-user-agent': 'antigravity',
    'x-goog-api-client': `gl-node/${process.versions.node} antigravity/${ANTIGRAVITY_IDE_VERSION}`
  }
}

let cachedProject: { id: string; readAt: number } | undefined

async function loadCodeAssistProject(ctx: ProviderContext, token: string): Promise<string> {
  const envProject = (process.env.GOOGLE_CLOUD_PROJECT ?? '').trim()
  if (envProject) return envProject
  if (cachedProject && Date.now() - cachedProject.readAt < 10 * 60_000) return cachedProject.id
  const url = `${CODE_ASSIST_BASE}/${CODE_ASSIST_API_VERSION}:loadCodeAssist`
  const body: Record<string, unknown> = { metadata: CODE_ASSIST_CLIENT_METADATA }
  const page = await requestJSON<Wire>(ctx, {
    url,
    method: 'POST',
    headers: codeAssistHeaders(token),
    body
  })
  const project =
    (typeof page?.cloudaicompanionProject === 'string' && page.cloudaicompanionProject) ||
    (typeof page?.allowedTiers?.[0]?.id === 'string' && page.allowedTiers[0].id) ||
    ''
  if (!project) {
    // Trigger onboarding so Google provisions a free-tier project tied to the account.
    try {
      await requestJSON<Wire>(ctx, {
        url: `${CODE_ASSIST_BASE}/${CODE_ASSIST_API_VERSION}:onboardUser`,
        method: 'POST',
        headers: codeAssistHeaders(token),
        body: {
          tierId: 'free-tier',
          cloudaicompanionProject: 'default',
          metadata: CODE_ASSIST_CLIENT_METADATA
        }
      })
    } catch {
      /* best effort */
    }
    const retry = await requestJSON<Wire>(ctx, {
      url,
      method: 'POST',
      headers: codeAssistHeaders(token),
      body
    })
    const second =
      (typeof retry?.cloudaicompanionProject === 'string' && retry.cloudaicompanionProject) ||
      (typeof retry?.allowedTiers?.[0]?.id === 'string' && retry.allowedTiers[0].id) ||
      ''
    if (!second) {
      throw new ProviderError(
        'Antigravity account has no Code Assist project. Open Antigravity once to finish setup, or set GOOGLE_CLOUD_PROJECT.',
        'permission'
      )
    }
    cachedProject = { id: second, readAt: Date.now() }
    return second
  }
  cachedProject = { id: project, readAt: Date.now() }
  return project
}

/** Unwrap each SSE message's `{ response: {...} }` envelope so mapStream sees a plain Gemini chunk. */
async function* unwrapCodeAssistSSE(src: AsyncIterable<SSEMessage>): AsyncGenerator<SSEMessage> {
  for await (const msg of src) {
    if (!msg.data) {
      yield msg
      continue
    }
    try {
      const parsed = JSON.parse(msg.data) as { response?: unknown; error?: unknown }
      if (parsed.error) {
        yield { ...msg, data: JSON.stringify({ error: parsed.error }) }
        continue
      }
      if (parsed.response !== undefined) {
        yield { ...msg, data: JSON.stringify(parsed.response) }
        continue
      }
    } catch {
      /* not JSON, pass through */
    }
    yield msg
  }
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
  extraFields: [
    {
      key: 'antigravityAuth',
      label: 'Use Antigravity credentials',
      type: 'toggle',
      default: false,
      help:
        "Read the OAuth token your Google Antigravity IDE / Gemini CLI install already stores (Windows Credential Manager target 'gemini:antigravity', or ~/.gemini/oauth_creds.json). Refreshes automatically. Lets you call every Gemini model your Antigravity account has access to without a separate API key."
    }
  ],

  async *stream(ctx, req) {
    const useAg = extraBool(ctx, 'antigravityAuth', false)
    if (useAg) {
      const token = await resolveAntigravityToken()
      const project = await loadCodeAssistProject(ctx, token)
      const inner = buildBody(ctx, req)
      const body = { model: modelPath(req.model), project, request: inner }
      const url = `${CODE_ASSIST_BASE}/${CODE_ASSIST_API_VERSION}:streamGenerateContent?alt=sse`
      const sse = streamSSE(ctx, {
        url,
        headers: codeAssistHeaders(token),
        body,
        signal: req.signal
      })
      yield* mapStream(unwrapCodeAssistSSE(sse))
      return
    }
    const url = `${apiBase(ctx)}/v1beta/models/${encodeURIComponent(modelPath(req.model))}:streamGenerateContent?alt=sse`
    yield* mapStream(streamSSE(ctx, { url, headers: headers(ctx), body: buildBody(ctx, req), signal: req.signal }))
  },

  async listModels(ctx, signal) {
    const useAg = extraBool(ctx, 'antigravityAuth', false)
    if (useAg) {
      const token = await resolveAntigravityToken()
      const res = await requestJSON<Wire>(ctx, {
        url: `${CODE_ASSIST_BASE}/${CODE_ASSIST_API_VERSION}:fetchAvailableModels`,
        method: 'POST',
        headers: codeAssistHeaders(token),
        body: {},
        signal
      })
      const models: Record<string, Wire> = res?.models && typeof res.models === 'object' ? res.models : {}
      const out: ModelInfo[] = []
      for (const [id, info] of Object.entries(models)) {
        if (!id || NOT_CHAT.test(id)) continue
        if (info && typeof info === 'object' && (info as Wire).deprecated === true) continue
        out.push({
          id,
          label: typeof info?.displayName === 'string' ? info.displayName : undefined,
          contextWindow: typeof info?.maxTokens === 'number' ? info.maxTokens : undefined,
          maxOutput: typeof info?.maxOutputTokens === 'number' ? info.maxOutputTokens : undefined,
          vision: info?.supportsImages === true || undefined,
          tools: true,
          reasoning: info?.supportsThinking === true || undefined
        })
      }
      // stable order: recommended first, then alpha
      out.sort((a, b) => {
        const ra = (models[a.id] as Wire)?.recommended === true ? 0 : 1
        const rb = (models[b.id] as Wire)?.recommended === true ? 0 : 1
        return ra - rb || a.id.localeCompare(b.id)
      })
      return out
    }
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
