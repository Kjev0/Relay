// Auto-compaction. When a chat is about to blow past Settings > Agent >
// Context compaction's threshold on the model's context window, the agent
// runner asks this module to summarize everything before the latest user
// message into one dense note and continue the run on that smaller history.
//
// Two call sites:
//
//   compactIfNeeded(...)   — the runner calls this before step 0 of a user
//                            turn. Preserves [lastUser, runAssistant] at the
//                            tail, only triggers when the estimate crosses
//                            the configured threshold.
//
//   compactOnOverflow(...) — the runner calls this when the provider says the
//                            context window is full (Settings > Agent >
//                            Compact when the context is full). Also folds the
//                            steps of the reply in progress into the summary.
//
//   compactChatNow(id)     — manual trigger from the context-meter popover.
//                            Collapses the entire chat into one synthetic
//                            summary message. Refuses while a run is active.
//
// Both paths share the same summarization request shape (system + ASK), the
// same provider stream code, and the same synthetic-message schema. On any
// failure, compaction is a no-op: the conversation stays as it was.

import { randomUUID } from 'node:crypto'
import type { AssistantMessage, Chat, ID, UserMessage } from '@shared/types'
import { chatStore } from '../chats'
import { streamWithRetry, toProviderError } from '../providers/http'
import { providerService } from '../providers/service'
import { ProviderError, type ChatRequest, type ProviderContext, type ProviderDefinition } from '../providers/types'
import { settingsStore } from '../settings'
import { contextBreakdown } from './context-usage'
import { toProviderMessages } from './history'

/** Hard ceiling on the compaction summary budget regardless of the "compact down to %" setting. */
const SUMMARY_MAX_TOKENS = 32_000
/** Floor on the summary budget so a tiny window still yields a usable recap. */
const SUMMARY_MIN_TOKENS = 1_000

/**
 * Output-token budget for the summary: Settings > Agent > "Compact down to" percent
 * of the context window (so the user controls how much detail survives), capped so
 * the summary never fills more than half the window.
 */
function summaryBudget(window: number): number {
  const pct = settingsStore.get().agent.autoCompact.targetPercent ?? 15
  const target = Math.round((window * pct) / 100)
  return Math.max(SUMMARY_MIN_TOKENS, Math.min(target, SUMMARY_MAX_TOKENS, Math.floor(window / 2)))
}
/**
 * Minimum chat length (pre-run) at which auto-compaction is even considered.
 * Below four messages the chat is: new user, empty assistant (just pushed by
 * the runner). Nothing before the current turn to summarize.
 */
const MIN_MESSAGES_FOR_AUTO = 4
/** Floor on the context window estimate; anything below is too small to bother. */
const MIN_CONTEXT_WINDOW = 4_000
/** Fallback window used when the model has no declared `contextWindow` and no provider-reported usage to go on. */
const FALLBACK_WINDOW = 32_000
/**
 * Timeout per manual compaction call (the whole stream). Summarizing a large
 * chat means prefilling the entire history first; on a slow local GPU that
 * alone can take 1.5-2 min before the first summary token, so 120s aborted
 * mid-prefill (bytes=0). Generous ceiling so local models actually finish.
 * shortcut: fixed 10 min; upgrade is a per-model/size-aware budget if it bites.
 */
const MANUAL_TIMEOUT_MS = 600_000

const SYSTEM = [
  'You compact chat history for an autonomous coding agent so it can keep working after older turns are discarded.',
  'Produce a dense, structured recap of the conversation that preserves every technical fact the agent needs to continue:',
  '- Goal: what the user asked for, in their own terms.',
  '- Decisions: choices made so far (libraries, approaches, file layouts), with brief reasons.',
  '- Code & files: paths touched, functions or structs added/changed, key offsets/identifiers that were measured.',
  '- Tool activity: notable tool calls and the exact outcomes (compile results, test output, errors, command exit codes).',
  '- Pending work: what is explicitly in progress or queued, including anything a todo_write checklist tracked.',
  '- User preferences: style, shell, naming conventions the user stated.',
  'Keep file paths, identifiers, offsets, command output excerpts and error messages exact.',
  'Use short Markdown sections with headings for each of the categories above. No prose flourishes, no meta commentary about summarization. Do not invent next steps. Return only the summary.'
].join('\n')

const ASK =
  'Summarize the conversation above as instructed. Return only the summary — no preamble, no sign-off, no questions.'

export interface CompactTarget {
  providerId: ID
  model: string
  vision?: boolean
}

export interface CompactResult {
  /** Rough token ratio before and after, for the notice shown to the user. */
  beforePercent: number
  afterPercent: number
}

/**
 * Called by the runner at step 0. Returns a result when it rewrote the chat,
 * or null when nothing was done (disabled, below threshold, chat too short,
 * stream failed, or the chat shape changed under us).
 */
export async function compactIfNeeded(
  chatId: ID,
  target: CompactTarget,
  definition: ProviderDefinition,
  pctx: ProviderContext,
  preserveMessageId: ID,
  signal: AbortSignal
): Promise<CompactResult | null> {
  const settings = settingsStore.get()
  const cfg = settings.agent.autoCompact
  if (!cfg.enabled) return null

  const chat = chatStore.get(chatId)
  if (!chat) return null
  if (chat.messages.length < MIN_MESSAGES_FOR_AUTO) return null
  // The runner's new empty assistant must be at the tail; without it the shape
  // is unexpected and compaction would clobber the in-flight turn.
  const tail = chat.messages[chat.messages.length - 1]
  if (!tail || tail.id !== preserveMessageId) return null
  // Second-to-last must be the user whose message just triggered this run.
  const lastUser = chat.messages[chat.messages.length - 2]
  if (!lastUser || lastUser.role !== 'user') return null

  const sized = await sizeChat(chatId)
  if (!sized) return null
  const ratio = sized.estimated / sized.window
  const threshold = cfg.thresholdPercent / 100
  if (ratio < threshold) return null

  const olderChat: Chat = { ...chat, messages: chat.messages.slice(0, -2) }
  if (olderChat.messages.length === 0) return null

  let summary = ''
  try {
    summary = await generateSummary(olderChat, target, definition, pctx, signal, summaryBudget(sized.window))
  } catch (err) {
    // Best-effort: a failed summarization must never block the real run.
    console.warn('[compact] auto-compaction summary failed', err)
    return null
  }
  if (!summary) return null

  const live = chatStore.get(chatId)
  if (!live) return null
  if (live.messages[live.messages.length - 1]?.id !== preserveMessageId) return null
  if (live.messages.length < MIN_MESSAGES_FOR_AUTO) return null
  const liveLastUser = live.messages[live.messages.length - 2]
  if (!liveLastUser || liveLastUser.role !== 'user') return null
  const liveTail = live.messages[live.messages.length - 1]

  const synthetic = buildSyntheticSummary(summary, liveLastUser.createdAt - 1)
  live.messages = [synthetic, liveLastUser, liveTail]
  live.updatedAt = Date.now()
  chatStore.save(live)

  const afterEstimate = roughTokenCount(summary) + sized.staticTokens + userTurnEstimate(liveLastUser)
  return {
    beforePercent: clampPercent(ratio * 100),
    afterPercent: clampPercent((afterEstimate / sized.window) * 100)
  }
}

/**
 * Manual trigger from the context-meter popover. Collapses the chat into one
 * synthetic summary message. Refuses while a run is active, when the chat is
 * empty, or when no provider/model is configured. Returns the updated chat.
 */
export async function compactChatNow(chatId: ID): Promise<{ chat: Chat; result: CompactResult }> {
  const chat = chatStore.get(chatId)
  if (!chat) throw new Error('This chat no longer exists.')
  // At least one assistant turn worth compacting; a lone user message is
  // pointless to summarize (nothing happened yet).
  if (chat.messages.length < 2) throw new Error('There is nothing to compact yet. Send at least one message first.')
  if (chat.messages.length === 1 && chat.messages[0].role === 'user' && chat.messages[0].compacted) {
    throw new Error('This chat is already compacted.')
  }

  const settings = settingsStore.get()
  const providerId = chat.providerId ?? settings.defaultProviderId
  const model = chat.modelId ?? settings.defaultModelId
  if (!providerId || !model) {
    throw new Error('Pick a model in Settings > Providers before compacting.')
  }

  let resolved: ReturnType<typeof providerService.resolve>
  try {
    resolved = providerService.resolve(providerId)
  } catch (err) {
    throw new Error(err instanceof Error ? err.message : String(err))
  }

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), MANUAL_TIMEOUT_MS)
  const preWindow = (await sizeChat(chatId))?.window ?? FALLBACK_WINDOW
  let summary = ''
  try {
    summary = await generateSummary(
      chat,
      { providerId, model, vision: lookupVision(resolved, model) },
      resolved.definition,
      resolved.ctx,
      controller.signal,
      summaryBudget(preWindow)
    )
  } finally {
    clearTimeout(timer)
  }
  if (!summary) throw new Error('The model returned an empty summary.')

  const live = chatStore.get(chatId)
  if (!live) throw new Error('This chat no longer exists.')

  const sized = (await sizeChat(chatId)) ?? { estimated: 0, window: FALLBACK_WINDOW, staticTokens: 0 }
  const beforePercent = clampPercent((sized.estimated / Math.max(1, sized.window)) * 100)

  const synthetic = buildSyntheticSummary(summary, Date.now())
  live.messages = [synthetic]
  live.updatedAt = Date.now()
  chatStore.save(live)

  const afterEstimate = roughTokenCount(summary) + sized.staticTokens
  return {
    chat: live,
    result: {
      beforePercent,
      afterPercent: clampPercent((afterEstimate / Math.max(1, sized.window)) * 100)
    }
  }
}

/**
 * Called by the runner when the provider says the context window is full.
 * Folds the older history and the steps of the running reply before
 * `foldBeforeStep` into one summary, leaving [summary, lastUser, reply]: the
 * user's request stays verbatim and the reply's later steps keep their replay
 * data. Returns null when there is nothing new to fold or the chat changed.
 * Throws when the summary request fails.
 */
export async function compactOnOverflow(
  chatId: ID,
  target: CompactTarget,
  definition: ProviderDefinition,
  pctx: ProviderContext,
  reply: AssistantMessage,
  foldBeforeStep: number,
  signal: AbortSignal
): Promise<CompactResult | null> {
  const chat = chatStore.get(chatId)
  if (!chat) return null
  const at = chat.messages.findIndex((m) => m.id === reply.id)
  const lastUser = chat.messages[at - 1]
  if (at < 1 || lastUser?.role !== 'user') return null
  const older = chat.messages.slice(0, at - 1)
  const foldsSteps = foldBeforeStep > (reply.compactedBeforeStep ?? 0)
  // only an earlier summary before the request and no new steps: nothing left to shrink
  if (!foldsSteps && older.every((m) => m.role === 'user' && m.compacted)) return null

  const source: Chat = {
    ...chat,
    messages: foldsSteps
      ? [...older, lastUser, { ...reply, status: 'done', blocks: reply.blocks.filter((b) => b.step < foldBeforeStep) }]
      : older
  }
  const sized = await sizeChat(chatId)
  const summary = await generateSummary(source, target, definition, pctx, signal, summaryBudget(sized?.window ?? FALLBACK_WINDOW))
  if (!summary || signal.aborted) return null

  const live = chatStore.get(chatId)
  if (!live) return null
  const i = live.messages.findIndex((m) => m.id === reply.id)
  if (i !== at || live.messages[i - 1]?.id !== lastUser.id) return null
  live.messages = [buildSyntheticSummary(summary, lastUser.createdAt - 1), lastUser, live.messages[i]]
  if (foldsSteps) reply.compactedBeforeStep = foldBeforeStep
  live.updatedAt = Date.now()
  chatStore.save(live)

  const window = sized?.window ?? 0
  const after = roughTokenCount(summary) + (sized?.staticTokens ?? 0) + userTurnEstimate(lastUser)
  return {
    beforePercent: window ? 100 : 0,
    afterPercent: window ? clampPercent((after / window) * 100) : 0
  }
}

// Shared helpers ---------------------------------------------------------

/**
 * Stream one summarization call. Returns the raw summary text, or '' on empty
 * output. Throws on provider failure. Caller wraps with try/catch or lets it
 * propagate (manual path surfaces the error, auto path catches).
 */
async function generateSummary(
  chat: Chat,
  target: CompactTarget,
  definition: ProviderDefinition,
  pctx: ProviderContext,
  signal: AbortSignal,
  maxTokens: number
): Promise<string> {
  // The history being summarized can itself be too long for the window (that is
  // why the overflow path runs): drop the oldest half until it fits.
  let messages = chat.messages
  for (;;) {
    try {
      return await summarizeOnce({ ...chat, messages }, target, definition, pctx, signal, maxTokens)
    } catch (err) {
      if (signal.aborted || toProviderError(err).kind !== 'context_length' || messages.length < 2) throw err
      messages = messages.slice(Math.ceil(messages.length / 2))
      // the conversation must open with a user turn
      const first = messages.findIndex((m) => m.role === 'user')
      if (first === -1) throw err
      messages = messages.slice(first)
    }
  }
}

async function summarizeOnce(
  chat: Chat,
  target: CompactTarget,
  definition: ProviderDefinition,
  pctx: ProviderContext,
  signal: AbortSignal,
  maxTokens: number
): Promise<string> {
  const providerMessages = await toProviderMessages(chat, {
    providerId: target.providerId,
    model: target.model,
    vision: target.vision
    // no promptKey: this is a side conversation, not a replay of a prior turn
  })
  // `/no_think`: Qwen3's soft switch to skip the reasoning block for this one turn. Generic
  // openai-compatible servers drop `effort`, so without this a reasoning model thinks instead of
  // answering and, on a context-capped output budget, spends it all on reasoning_content and
  // returns empty `content` — the "empty summary" failure. Harmless on models that ignore it.
  providerMessages.push({ role: 'user', content: [{ type: 'text', text: `${ASK}\n\n/no_think` }] })

  const req: ChatRequest = {
    model: target.model,
    system: SYSTEM,
    messages: providerMessages,
    tools: [],
    maxTokens,
    effort: 'none',
    signal
  }

  let summary = ''
  let reasoning = ''
  const stream = streamWithRetry(definition, pctx, req, { onRetry: () => {} })
  for await (const ev of stream) {
    if (signal.aborted) return ''
    if (ev.type === 'text') summary += ev.delta
    else if (ev.type === 'reasoning') reasoning += ev.delta
    else if (ev.type === 'done') {
      if (ev.stopReason === 'context_window') throw new ProviderError('The conversation is too long for this model.', 'context_length')
      break
    }
  }
  // A model that thought anyway (ignored /no_think) and used its whole budget on the reasoning
  // trace leaves `content` empty; its thinking is itself a usable recap, so fall back to it
  // rather than fail with "empty summary".
  return summary.trim() || reasoning.trim()
}

/**
 * Rough-and-ready view of a chat's token footprint plus the window to measure
 * it against. Prefers the provider's last reported count over the estimate;
 * null when the model has no declared `contextWindow`.
 */
async function sizeChat(
  chatId: ID
): Promise<{ estimated: number; window: number; staticTokens: number } | null> {
  let breakdown
  try {
    breakdown = await contextBreakdown(chatId)
  } catch {
    return null
  }

  // Without a declared window there is nothing to compare against. Guessing one
  // from the last reported input (it used to be input x 1.25) made every chat
  // look ~80% full and compacted with most of the window left; a real overflow
  // is handled by compactOnOverflow instead.
  const window = breakdown.contextWindow ?? 0
  if (window < MIN_CONTEXT_WINDOW) return null

  const staticTokens = (breakdown.totals.system ?? 0) + (breakdown.totals.tools ?? 0)
  const chat = chatStore.get(chatId)
  const measured = chat ? measuredTokens(chat) : undefined
  return { estimated: measured ?? breakdown.estimated, window, staticTokens }
}

/**
 * What the provider last reported as occupying the window, plus a rough count
 * of the user messages added since. Undefined when no reply has a measurement.
 */
export function measuredTokens(chat: Chat): number | undefined {
  for (let i = chat.messages.length - 1; i >= 0; i--) {
    const m = chat.messages[i]
    if (m.role !== 'assistant' || !m.contextTokens) continue
    const later = chat.messages.slice(i + 1).filter((x): x is UserMessage => x.role === 'user')
    return m.contextTokens + later.reduce((n, u) => n + userTurnEstimate(u), 0)
  }
  return undefined
}

function buildSyntheticSummary(summary: string, createdAt: number): UserMessage {
  return {
    id: randomUUID(),
    role: 'user',
    createdAt,
    text: `<prior_conversation_summary>\n${summary}\n</prior_conversation_summary>`,
    attachmentIds: [],
    compacted: true
    // Deliberately no `contextState`: the next user message's workspace reminders
    // re-declare against a clean slate, matching the fresh baseline.
  }
}

function roughTokenCount(text: string): number {
  return Math.ceil(text.length / 4)
}

function userTurnEstimate(m: UserMessage): number {
  const ctx = m.context?.length ?? 0
  const text = m.text?.length ?? 0
  return Math.ceil((ctx + text) / 4)
}

function clampPercent(v: number): number {
  if (!Number.isFinite(v) || v < 0) return 0
  return Math.min(100, Math.round(v))
}

function lookupVision(resolved: ReturnType<typeof providerService.resolve>, modelId: string): boolean | undefined {
  const inList = resolved.ctx.config.models.find((m) => m.id === modelId)
  if (inList?.vision !== undefined) return inList.vision
  return resolved.definition.defaultModels.find((m) => m.id === modelId)?.vision
}
