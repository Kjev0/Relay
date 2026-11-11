import { createHash, randomUUID } from 'node:crypto'
import type {
  AgentEvent,
  ApprovalDecision,
  AppSettings,
  AssistantMessage,
  Attachment,
  Block,
  Chat,
  ID,
  ModelInfo,
  ProviderConfig,
  ProviderDefinitionInfo,
  SkillInfo,
  TodoItem,
  Usage,
  UserMessage
} from '@shared/types'
import { MAX_STEPS_LIMIT } from '@shared/types'
import type { AgentRunner } from '../contracts'
import { chatStore } from '../chats'
import { streamWithRetry, toProviderError } from '../providers/http'
import { providerService } from '../providers/service'
import {
  ProviderError,
  type ChatRequest,
  type ProviderContext,
  type ProviderDefinition,
  type StopReason,
  type ToolCallRequest,
  type ToolSpec
} from '../providers/types'
import { instructionStore } from '../instructions'
import { mcp } from '../mcp'
import { modelPromptsStore } from '../model-prompts'
import { scratchpad } from '../scratchpad'
import { scrub } from '../security-scrub'
import { settingsStore } from '../settings'
import { skillStore } from '../skills'
import { availableTools, getTool } from '../tools/registry'
import type { Tool, ToolContext, ToolResult } from '../tools/types'
import { Emitter } from '../util/emitter'
import { requestAttention } from '../window'
import { compactIfNeeded, compactOnOverflow } from './compact'
import { buildContext, type InvokedSkill } from './context'
import { toProviderMessages } from './history'
import { decide, type PermissionDecision } from './permissions'
import { buildSystemPrompt } from './prompt'
import { generateTitle } from './title'

/**
 * Session-scoped system prompt override, set by a host that keeps its prompt
 * outside the app's stored settings (the CLI's --system-prompt). The resolver
 * runs once per step; returning an entry with empty text means "no override",
 * which also suppresses model-prompts.json for that step.
 */
export type PromptOverrideResolver = (
  providerId: ID,
  model: string
) => { text: string; replace: boolean }

let promptOverride: PromptOverrideResolver | undefined

/** Install (or clear with undefined) the session-scoped prompt override. */
export function setPromptOverride(resolver: PromptOverrideResolver | undefined): void {
  promptOverride = resolver
}

// The agent loop. One run per chat: stream a model step, record its blocks,
// gate and execute the tool calls it asked for (exactly one result each),
// then loop until a step has no tool calls, the user stops it, or maxSteps.
//
// Concurrency rule: the user can change folders, mode or attachments while a
// run is going, so the runner never keeps its own copy of the chat. It owns
// one AssistantMessage and writes it back into the latest chat object by id.

type ToolBlock = Extract<Block, { type: 'tool' }>

const DEFAULT_TITLE = 'New chat'
const TITLE_MAX = 60
const OUTPUT_LIMIT = 64 * 1024
const EMIT_INTERVAL_MS = 50
/** While a step streams, its text reaches the chat file at least this often. */
const COMMIT_INTERVAL_MS = 2000
/** The same call this many times in a row is refused (report 06, section 3.2). */
const MAX_IDENTICAL_CALLS = 3

interface Target {
  providerId: ID
  model: string
  info?: ModelInfo
}

interface Approval {
  decision: ApprovalDecision
  feedback?: string
}

interface Run {
  chatId: ID
  controller: AbortController
  message: AssistantMessage
  /** Resolvers of calls waiting for the user; null means the run was stopped. */
  approvals: Map<string, (answer: Approval | null) => void>
  /** Calls whose start arrived but whose complete arguments did not (yet). */
  streamingCalls: Set<string>
  /** Set by a plain deny: the remaining calls of the step are denied and the run ends. */
  endAfterStep: boolean
  /** True once busy was cleared (normal end, or stop() detaching the run). */
  released: boolean
  lastEmit: number
  emitTimer?: ReturnType<typeof setTimeout>
  lastCommit: number
  /** The previous tool call (name + input) and how many times in a row it came. */
  lastCall?: { key: string; count: number }
  /** Lowered output budget after a request overflowed the context window. */
  maxTokensCap?: number
  /** Raised output budget after a step was cut off by the output limit (thinking can use it all). */
  maxTokensBoost?: number
  /** Step at which the run last compacted on overflow; a second overflow there is final. */
  compactedAt?: number
}

/** Output budget a cut-off step may grow to when the model declares no limit of its own. */
const BOOST_CEILING = 64_000

/** Smallest output budget tried when a request overflows the context window. */
const MIN_RETRY_TOKENS = 1024

const runs = new Map<ID, Run>()
/** Every run that has not finished yet, including ones stop() detached. */
const unsettled = new Set<{ chatId: ID; done: Promise<void> }>()
/** Files the model has read, per chat. Kept in memory for the app session. */
const readStates = new Map<ID, ToolContext['readState']>()
const events = new Emitter<AgentEvent>()

// Forget what the model read in chats that were deleted.
chatStore.onListChanged((list) => {
  if (readStates.size === 0) return
  const live = new Set(list.map((c) => c.id))
  for (const id of readStates.keys()) if (!live.has(id)) readStates.delete(id)
})

// Reads from replies that were cut off (edit, retry) must not authorize writes
// in the new branch: the model no longer has that content in its context.
chatStore.onHistoryCut((chatId) => readStates.delete(chatId))

export const agentRunner: AgentRunner = {
  async send(chatId, input) {
    if (runs.has(chatId)) throw new Error('This chat is still working. Stop it or wait for it to finish.')
    const chat = requireChat(chatId)
    const text = typeof input?.text === 'string' ? input.text : ''
    const ids = Array.isArray(input?.attachmentIds) ? input.attachmentIds : []
    const attachments = ids
      .map((id) => chat.attachments.find((a) => a.id === id))
      .filter((a): a is Attachment => !!a)
    const invokedNames = Array.isArray(input?.skills) ? input.skills : []
    if (!text.trim() && !attachments.length && !invokedNames.length) throw new Error('Type a message or attach a file first.')

    const target = resolveTarget(chat)
    const settings = settingsStore.get()
    const skills = await skillStore.forChat(chat)
    const invoked = await invokedSkills(skills, input?.skills)
    const built = buildContext(chat, {
      attachments,
      customInstructions: instructionStore.text(),
      shell: settings.agent.shell,
      skills,
      invoked
    })
    const message: UserMessage = {
      id: randomUUID(),
      role: 'user',
      createdAt: Date.now(),
      text,
      attachmentIds: attachments.map((a) => a.id),
      ...(built.context ? { context: built.context } : {}),
      contextState: built.state
    }
    chat.messages.push(message)
    if (!chat.providerId || !chat.modelId) {
      chat.providerId = target.providerId
      chat.modelId = target.model
    }
    const needsTitle = chat.title === DEFAULT_TITLE
    if (needsTitle) {
      const first = chat.messages.find((m): m is UserMessage => m.role === 'user') ?? message
      // interim title keeps the sidebar from reading "New chat" while the model is thinking
      chat.title = titleFrom(first.text, attachments)
    }
    chat.updatedAt = Date.now()
    chatStore.save(chat)
    events.emit({ type: 'message', chatId, message })
    start(chat, target)
    if (needsTitle) {
      const first = chat.messages.find((m): m is UserMessage => m.role === 'user') ?? message
      // fire-and-forget: a slow or failing title must never hold up the real run
      void generateTitle(chatId, target.providerId, target.model, chat.title, first.text, attachments).catch(() => {})
    }
  },

  async regenerate(chatId) {
    if (runs.has(chatId)) throw new Error('This chat is still working. Stop it or wait for it to finish.')
    const chat = requireChat(chatId)
    let last = -1
    for (let i = chat.messages.length - 1; i >= 0; i--) {
      if (chat.messages[i].role === 'user') {
        last = i
        break
      }
    }
    if (last === -1) throw new Error('There is no message to answer yet.')
    const target = resolveTarget(chat)

    // Refresh the reminder of the message being answered again: folders or the
    // mode may have changed since it failed. Only this last message changes, so
    // replayed reasoning in earlier turns stays valid.
    const user = chat.messages[last] as UserMessage
    const settings = settingsStore.get()
    const attachments = (user.attachmentIds ?? [])
      .map((id) => chat.attachments.find((a) => a.id === id))
      .filter((a): a is Attachment => !!a)
    const earlier = { ...chat, messages: chat.messages.slice(0, last) }
    const skills = await skillStore.forChat(chat)
    // keep the skills the user invoked for this message
    const invoked = await invokedSkills(skills, invokedNamesIn(user.context))
    const built = buildContext(earlier, {
      attachments,
      customInstructions: instructionStore.text(),
      shell: settings.agent.shell,
      skills,
      invoked
    })
    const refreshed: UserMessage = { ...user, contextState: built.state }
    if (built.context) refreshed.context = built.context
    else delete refreshed.context

    chat.messages = [...chat.messages.slice(0, last), refreshed]
    // what the model read in the discarded reply is not in its context anymore
    readStates.delete(chatId)
    if (!chat.providerId || !chat.modelId) {
      chat.providerId = target.providerId
      chat.modelId = target.model
    }
    chat.updatedAt = Date.now()
    chatStore.save(chat)
    events.emit({ type: 'message', chatId, message: refreshed })
    start(chat, target)
  },

  stop(chatId) {
    const run = runs.get(chatId)
    if (!run) return
    run.controller.abort()
    for (const settle of run.approvals.values()) settle(null)
    run.approvals.clear()
    dropStreamingCalls(run)
    closeOpenBlocks(run.message, 'interrupted', 'Interrupted by the user.')
    run.message.status = 'aborted'
    commit(run)
    // The chat keeps a copy of this state. The detached run below still finishes
    // in the background (a running tool may complete after all), and its real
    // result replaces the copy only while no newer message follows: once the
    // user sent again, the model has already been told this state.
    snapshotIntoChat(run)
    // Release right away so the stop button responds instantly.
    release(run)
  },

  respondApproval(chatId, toolCallId, decision, feedback) {
    const run = runs.get(chatId)
    const settle = run?.approvals.get(toolCallId)
    if (!run || !settle) return
    run.approvals.delete(toolCallId)
    const safe: ApprovalDecision = decision === 'allow' || decision === 'allow-always' ? decision : 'deny'
    const text = typeof feedback === 'string' ? feedback.trim() : ''
    settle({ decision: safe, ...(text ? { feedback: text } : {}) })
  },

  isBusy(chatId) {
    return runs.has(chatId)
  },

  async whenSettled(chatIds, limitMs) {
    const wanted = new Set(chatIds)
    const pending = [...unsettled].filter((u) => wanted.has(u.chatId)).map((u) => u.done)
    if (!pending.length) return
    let timer: ReturnType<typeof setTimeout> | undefined
    const limit = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, limitMs)
    })
    await Promise.race([Promise.allSettled(pending), limit])
    clearTimeout(timer)
  },

  onEvent(cb) {
    return events.on(cb)
  }
}

// Run lifecycle

function start(chat: Chat, target: Target): void {
  const message: AssistantMessage = {
    id: randomUUID(),
    role: 'assistant',
    createdAt: Date.now(),
    providerId: target.providerId,
    model: target.model,
    blocks: [],
    status: 'streaming'
  }
  chat.messages.push(message)
  chat.updatedAt = Date.now()
  chatStore.save(chat)

  const run: Run = {
    chatId: chat.id,
    controller: new AbortController(),
    message,
    approvals: new Map(),
    streamingCalls: new Set(),
    endAfterStep: false,
    released: false,
    lastEmit: 0,
    lastCommit: Date.now()
  }
  runs.set(chat.id, run)
  chatStore.setBusy(chat.id, true)
  events.emit({ type: 'status', chatId: chat.id, busy: true })
  emitNow(run)
  const entry = {
    chatId: chat.id,
    done: execute(run, target).catch((err) => console.error('[agent] run crashed', err))
  }
  unsettled.add(entry)
  void entry.done.finally(() => unsettled.delete(entry))
}

async function execute(run: Run, target: Target): Promise<void> {
  const { chatId, message } = run
  const signal = run.controller.signal
  try {
    const { definition, ctx } = providerService.resolve(target.providerId)
    const stepSetting = clampInt(settingsStore.get().agent.maxSteps, 1, MAX_STEPS_LIMIT + 1, 50)
    const maxSteps = stepSetting > MAX_STEPS_LIMIT ? Number.POSITIVE_INFINITY : stepSetting
    const scratchpadDir = await scratchpad.dir(chatId)
    // servers still starting up get a bounded wait so the first step already has their tools
    await mcp.ready()
    let hitLimit = false
    for (let step = 0; ; step++) {
      if (signal.aborted) break
      if (!messageInChat(run)) {
        // the chat was deleted or truncated under us
        run.controller.abort()
        break
      }
      if (step >= maxSteps) {
        hitLimit = true
        break
      }
      // One-shot auto-compaction, right before the first model call. The chat
      // was just extended with the new user turn and the empty assistant
      // message; if the estimate crosses Settings > Agent > Context compaction's
      // threshold, older history collapses into one dense summary and the run
      // continues on the smaller conversation. Compaction never runs mid-run:
      // once the model has started producing blocks for this turn, rewriting
      // history would invalidate the step's replay data.
      if (step === 0) {
        try {
          const outcome = await compactIfNeeded(
            chatId,
            { providerId: target.providerId, model: target.model, vision: target.info?.vision },
            definition,
            ctx,
            message.id,
            signal
          )
          if (outcome) {
            // Reads done in the discarded history are no longer in the model's
            // context, so they must not authorize later writes.
            readStates.delete(chatId)
            notice(
              chatId,
              'info',
              `Auto-compacted older messages (context ~${outcome.beforePercent}% → ~${outcome.afterPercent}%).`
            )
          }
        } catch (err) {
          // Compaction is a best-effort optimization; errors never block the run.
          console.warn('[agent] auto-compaction crashed', err)
        }
        if (signal.aborted) break
        if (!messageInChat(run)) {
          run.controller.abort()
          break
        }
      }
      let finished: boolean
      try {
        finished = await runStep(run, target, definition, ctx, step, scratchpadDir)
      } catch (err) {
        const next = await recoverOverflow(run, target, definition, ctx, step, err)
        if (next === undefined) throw err
        step = next - 1
        continue
      }
      if (!commit(run)) run.controller.abort()
      if (finished || run.endAfterStep || signal.aborted) break
    }
    if (!signal.aborted) {
      message.status = 'done'
      if (hitLimit) {
        message.stopReason = 'max_steps'
        notice(chatId, 'warn', `Stopped after ${maxSteps} steps (Settings > Agent). Send "continue" to keep going.`)
      }
    }
  } catch (err) {
    // Only the user's stop is a stop. A provider can cancel too (Gemini's 499
    // CANCELLED); that is an error the user can retry, not "Interrupted by the user".
    if (signal.aborted) {
      message.status = 'aborted'
    } else {
      console.error('[agent] run failed', err)
      message.status = 'error'
      message.error = friendlyError(err, target)
    }
  } finally {
    finish(run)
  }
}

/**
 * Recovers from "the context window is full". A large output budget alone can
 * overflow (input + max_tokens > window, even on a short chat), so a smaller
 * budget is tried first; then, with Settings > Agent > Compact when the context
 * is full on, the history is summarized and the step runs again. Returns the
 * step to run next, or undefined to fail with err.
 */
async function recoverOverflow(
  run: Run,
  target: Target,
  definition: ProviderDefinition,
  pctx: ProviderContext,
  step: number,
  err: unknown
): Promise<number | undefined> {
  const signal = run.controller.signal
  if (signal.aborted || toProviderError(err).kind !== 'context_length') return undefined
  const settings = settingsStore.get()
  // output streamed before the overflow: the window really is full
  const partial = run.message.blocks.some((b) => b.step === step)
  const budget = Math.min(outputBudget(settings, target.info), run.maxTokensCap ?? Number.POSITIVE_INFINITY)
  if (!partial && budget > MIN_RETRY_TOKENS) {
    run.maxTokensCap = Math.max(MIN_RETRY_TOKENS, Math.floor(budget / 4))
    return step
  }
  if (!settings.agent.autoCompact.onOverflow || run.compactedAt === step) return undefined
  run.compactedAt = step
  notice(run.chatId, 'info', 'The context window is full. Compacting the conversation...')
  if (partial) closeOpenBlocks(run.message, 'error', 'Not run: the context window filled up and the conversation was compacted.')
  const foldBefore = partial ? step + 1 : step
  let outcome
  try {
    outcome = await compactOnOverflow(
      run.chatId,
      { providerId: target.providerId, model: target.model, vision: target.info?.vision },
      definition,
      pctx,
      run.message,
      foldBefore,
      signal
    )
  } catch (compactErr) {
    console.warn('[agent] overflow compaction failed', compactErr)
    return undefined
  }
  if (!outcome || signal.aborted) return undefined
  // reads in the folded history are no longer in the model's context
  readStates.delete(run.chatId)
  run.maxTokensCap = undefined
  commit(run)
  notice(run.chatId, 'info', 'Compacted the conversation. Continuing.')
  return foldBefore
}

/** Desktop notification for how a run ended (only while the window is in the background). */
function notifyEnd(run: Run): void {
  const { message } = run
  if (!settingsStore.get().agent.notifications || message.status === 'aborted') return
  const title = chatStore.get(run.chatId)?.title ?? 'Chat'
  const lastText = [...message.blocks].reverse().find((b): b is Extract<Block, { type: 'text' }> => b.type === 'text' && !!b.text.trim())
  const [head, body] =
    message.status === 'error'
      ? ['Relay: the reply failed', message.error ?? 'The provider returned an error.']
      : message.stopReason === 'refusal'
        ? ['Relay: the model declined', lastText?.text ?? 'The model declined this request.']
        : ['Relay finished', lastText?.text ?? 'The reply is ready.']
  requestAttention(head, `${title}: ${body.replace(/\s+/g, ' ').trim()}`, run.chatId)
}

function finish(run: Run): void {
  if (run.emitTimer) {
    clearTimeout(run.emitTimer)
    run.emitTimer = undefined
  }
  const aborted = run.message.status === 'aborted' || run.controller.signal.aborted
  dropStreamingCalls(run)
  if (aborted) closeOpenBlocks(run.message, 'interrupted', 'Interrupted by the user.')
  else closeOpenBlocks(run.message, 'error', 'Not run: the run ended with an error before this call was executed.')
  if (run.message.status === 'streaming') run.message.status = aborted ? 'aborted' : 'done'
  for (const settle of run.approvals.values()) settle(null)
  run.approvals.clear()
  const present = commit(run)
  if (!run.released) release(run)
  else if (present) emitNow(run)
  if (present) notifyEnd(run)
}

function release(run: Run): void {
  run.released = true
  if (run.emitTimer) {
    clearTimeout(run.emitTimer)
    run.emitTimer = undefined
  }
  if (runs.get(run.chatId) === run) runs.delete(run.chatId)
  emitNow(run)
  // also clears the "needs approval" flag
  chatStore.setBusy(run.chatId, false)
  events.emit({ type: 'status', chatId: run.chatId, busy: false })
  chatStore.flush(run.chatId).catch((err) => console.error('[agent] could not save chat', err))
}

// One model step

async function runStep(
  run: Run,
  target: Target,
  definition: ProviderDefinition,
  pctx: ProviderContext,
  step: number,
  scratchpadDir: string
): Promise<boolean> {
  const { chatId, message } = run
  const signal = run.controller.signal
  const chat = requireChat(chatId)
  const settings = settingsStore.get()

  // Declare the same tool set every step (and every turn) so the prompt prefix
  // stays cacheable and replayed reasoning stays valid: availability that
  // depends on the chat or on settings (web_fetch turned off) is checked when a
  // call runs instead.
  const tools: Tool[] = target.info?.tools === false ? [] : availableTools({ enableWebFetch: true, hasFolders: true })
  const specs: ToolSpec[] = tools.map((t) => t.spec)
  const builtIn = buildSystemPrompt({
    chat,
    scratchpadDir,
    toolNames: specs.map((s) => s.name),
    vision: target.info?.vision
  })
  const override = promptOverride
    ? promptOverride(target.providerId, target.model)
    : modelPromptsStore.get(target.providerId, target.model)
  const overrideText = override?.text?.trim() ? override.text : ''
  // When the "Obfuscate token" switch is on for this model, every streamed
  // text / reasoning delta is run through scrub() before it is appended to the
  // message or sent to the renderer. Provider errors and raw-chunk logs are
  // scrubbed unconditionally in the HTTP layer; this is the extra pass that
  // catches the model itself echoing a key back in its visible output.
  const obfuscate =
    typeof override === 'object' && override !== null && (override as { obfuscateTokens?: boolean }).obfuscateTokens === true
  const maybeScrub = (s: string): string => (obfuscate && s ? scrub(s) : s)
  const ultra = settings.agent.ultracode
  // Ultracode routing: when the composer toggle is on, its instructions mode
  // decides the host's system prompt, too. The dispatch engine (helpers across
  // providers, bounded by agentLimit + scope) reuses this same resolver for
  // each helper, so the whole fleet shares one source of truth.
  let system: string
  if (ultra.enabled && ultra.instructionsMode === 'global') {
    const custom = instructionStore.text().trim()
    system = custom ? (ultra.overwriteSystemPrompt ? custom : `${builtIn}\n\n${custom}`) : builtIn
  } else if (ultra.enabled && ultra.instructionsMode === 'specific') {
    // Specific mode uses the per-model system prompt *only when the chosen
    // model has one*. A model without a saved override falls through to the
    // built-in prompt, so helpers without an entry still run with safe defaults.
    system = overrideText ? (override!.replace ? overrideText : `${builtIn}\n\n${overrideText}`) : builtIn
  } else if (overrideText) {
    // Default (ultracode off, or ultracode mode 'default'): the per-model
    // override still wins so saved prompts keep working outside ultracode.
    system = override!.replace ? overrideText : `${builtIn}\n\n${overrideText}`
  } else if (settings.agent.useCustomSystemPrompt) {
    const custom = instructionStore.text().trim()
    system = custom || builtIn
  } else {
    system = builtIn
  }
  const promptKey = createHash('sha256').update(system).update('\u0000').update(JSON.stringify(specs)).digest('hex').slice(0, 16)
  const view: Chat = { ...chat, messages: chat.messages.map((m) => (m.id === message.id ? message : m)) }
  const messages = await toProviderMessages(view, {
    providerId: target.providerId,
    model: target.model,
    vision: target.info?.vision,
    promptKey
  })
  if (signal.aborted) return true

  const maxTokens = Math.min(
    Math.max(outputBudget(settings, target.info), run.maxTokensBoost ?? 0),
    run.maxTokensCap ?? Number.POSITIVE_INFINITY
  )
  const req: ChatRequest = {
    model: target.model,
    system,
    messages,
    tools: specs,
    maxTokens,
    ...(typeof settings.agent.temperature === 'number' ? { temperature: settings.agent.temperature } : {}),
    effort: settings.agent.effort,
    ...(settings.agent.prefill && settings.agent.prefill.trim() ? { prefill: settings.agent.prefill } : {}),
    signal
  }

  const calls: ToolCallRequest[] = []
  let stopReason: StopReason | undefined
  let usage: Usage | undefined
  /** Any text, reasoning, or tool_call event was observed during this step. */
  let producedVisible = false

  // Some local servers number their calls call_0, call_1... again on every
  // step. Block ids must be unique in the whole chat (Anthropic rejects a
  // conversation with duplicate tool_use ids once the user switches to Claude),
  // so a reused id gets a suffix, consistently for its start and complete events.
  const taken = toolIdsIn(chat)
  const idMap = new Map<string, string>()
  const blockId = (raw: string): string => {
    if (!raw) return `call_${randomUUID().slice(0, 8)}`
    let id = idMap.get(raw)
    if (id) return id
    // short enough that safeToolId's 64-character cut keeps the suffix
    id = taken.has(raw) || findToolBlock(message, raw) ? `${raw.slice(0, 48)}_${randomUUID().slice(0, 8)}` : raw
    idMap.set(raw, id)
    return id
  }

  /**
   * Drop every block and replay entry belonging to this step, clear the local
   * accumulators that fed them, and clear the id map so the retried attempt
   * can mint fresh ids from scratch. Called when streamWithRetry asks for a
   * rollback after a mid-reply failure (truncated / parse).
   */
  const rollbackStep = (): void => {
    message.blocks = message.blocks.filter((b) => b.step !== step)
    if (message.replay) message.replay = message.replay.filter((r) => r.step !== step)
    calls.length = 0
    usage = undefined
    producedVisible = false
    idMap.clear()
    run.streamingCalls.clear()
  }

  try {
    // Max-attempt count for the UI notice, matched to streamWithRetry's own caps.
    // Keep this in sync with KIND_MAX_ATTEMPTS in src/main/providers/http.ts.
    const maxAttemptsFor = (kind: ProviderError['kind']): number => (kind === 'truncated' || kind === 'parse' ? 3 : 4)
    const stream = streamWithRetry(definition, pctx, req, {
      onRetry: (attempt, _delayMs, err) => {
        if (err.kind === 'truncated' || err.kind === 'parse') {
          // Mid-reply retry. The retry_rollback handler already rolled back the
          // partial step; just show the discreet status line.
          notice(chatId, 'warn', `${retryLabel(err)} — retrying (${attempt}/${maxAttemptsFor(err.kind)})`)
          return
        }
        notice(chatId, 'warn', `${retryLabel(err)}. Retrying in ${Math.ceil(_delayMs / 1000)} s (attempt ${attempt}).`)
      }
    })
    for await (const ev of stream) {
      if (signal.aborted) break
      switch (ev.type) {
        case 'text':
          if (ev.delta) producedVisible = true
          appendText(message, step, 'text', maybeScrub(ev.delta))
          scheduleEmit(run)
          commitSoon(run)
          break
        case 'reasoning':
          if (ev.delta) producedVisible = true
          appendText(message, step, 'reasoning', maybeScrub(ev.delta))
          scheduleEmit(run)
          commitSoon(run)
          break
        case 'tool_call_start':
          if (ev.id) {
            const id = blockId(ev.id)
            ensureToolBlock(message, step, id, ev.name)
            run.streamingCalls.add(id)
            producedVisible = true
            emitNow(run)
          }
          break
        case 'tool_call_delta':
          break
        case 'tool_call': {
          const call: ToolCallRequest = { ...ev.call, id: blockId(ev.call.id) }
          if (calls.some((c) => c.id === call.id)) break
          const block = ensureToolBlock(message, step, call.id, call.name)
          block.input = isRecord(call.input) ? call.input : {}
          run.streamingCalls.delete(call.id)
          calls.push(call)
          producedVisible = true
          scheduleEmit(run)
          break
        }
        case 'replay':
          message.replay = (message.replay ?? []).filter((r) => r.step !== step)
          // The replay carries the provider's own call ids. After a rename it no
          // longer matches the tool results, which use the block ids, so this step
          // is sent from its portable text and calls instead.
          if (![...idMap].some(([raw, id]) => raw !== id)) {
            message.replay.push({ step, providerId: target.providerId, kind: definition.kind, model: target.model, data: ev.data, promptKey })
          }
          break
        case 'usage':
          usage = mergeStepUsage(usage, ev.usage)
          break
        case 'notice':
          notice(chatId, ev.level, ev.text)
          break
        case 'retry_rollback':
          // Discard every artifact of the aborted attempt. The retrying status
          // itself is shown by onRetry just below, so the user sees the clean
          // (collapsed) step followed by the one-line "retrying N/M" notice.
          rollbackStep()
          emitNow(run)
          break
        case 'done':
          stopReason = ev.stopReason
          break
      }
    }
  } finally {
    // A call whose arguments never finished streaming cannot be replayed or answered.
    dropStreamingCalls(run)
    addUsage(message, usage)
    // how full the window is now, for auto-compaction; usage itself sums every step
    const occupied = (usage?.inputTokens ?? 0) + (usage?.cacheReadTokens ?? 0) + (usage?.cacheWriteTokens ?? 0) + (usage?.outputTokens ?? 0)
    if (occupied > 0) message.contextTokens = occupied
  }
  emitNow(run)
  if (signal.aborted || stopReason === 'aborted') return true

  // Empty-step guard. Some providers (notably Qwen3-Coder on text-only backends)
  // close the socket after sending a finish_reason:'stop' with zero visible
  // content. mapStream has to pass that through verbatim (an empty assistant
  // reply is legal), but at the runner level it is almost always a silent server
  // failure the user cannot act on. Surface it as a provider error so the UI
  // shows a clear message instead of a blank bubble, and so streamWithRetry
  // can treat the retried step the same way as any other transient failure.
  if (!producedVisible && (stopReason === undefined || stopReason === 'end')) {
    throw new ProviderError('The provider returned an empty response (no text, reasoning or tool calls).', 'truncated')
  }

  if (stopReason === 'error') {
    throw new ProviderError('The response ended unexpectedly.', 'server')
  }
  if (stopReason === 'context_window') {
    throw new ProviderError('The conversation is too long for this model.', 'context_length')
  }
  if (stopReason === 'refusal') {
    failCalls(run, calls, 'Not run: the model declined this request.')
    message.stopReason = 'refusal'
    notice(chatId, 'warn', 'The model declined this request.')
    return true
  }
  if (stopReason === 'max_tokens') {
    // A low "Max output tokens" with high effort lets thinking use the whole budget, so
    // the step is cut off with the context nearly empty. Retry it with a bigger budget
    // (up to the model's own limit) instead of ending the run. Not while an overflow
    // has lowered the budget: that would just overflow again.
    const ceiling = target.info?.maxOutput ?? BOOST_CEILING
    const boosted = Math.min(ceiling, maxTokens * 4)
    if (boosted > maxTokens && run.maxTokensCap === undefined) {
      run.maxTokensBoost = boosted
      message.blocks = message.blocks.filter((b) => b.step !== step)
      message.replay = message.replay?.filter((r) => r.step !== step)
      emitNow(run)
      notice(chatId, 'info', `The reply hit the ${maxTokens}-token output limit. Retrying this step with ${boosted} tokens.`)
      return runStep(run, target, definition, pctx, step, scratchpadDir)
    }
    // Arguments may be cut off; never execute calls from a truncated reply.
    failCalls(run, calls, 'Not run: the reply hit the output token limit before it was complete.')
    message.stopReason = 'max_tokens'
    notice(
      chatId,
      'warn',
      `The reply hit the output limit of ${maxTokens} tokens (Settings > Agent). Send "continue" to pick up where it stopped.`
    )
    return true
  }
  if (!calls.length) return true

  for (const call of calls) {
    const block = findToolBlock(message, call.id)
    if (!block) continue
    if (signal.aborted) {
      interrupt(block)
      continue
    }
    if (run.endAfterStep) {
      block.status = 'denied'
      block.isError = true
      block.output = 'Not run: the user denied an earlier call in this step.'
      block.endedAt = Date.now()
      continue
    }
    await runToolCall(run, block, call, scratchpadDir)
    emitNow(run)
    commit(run)
  }
  return false
}

// Tool calls

async function runToolCall(run: Run, block: ToolBlock, call: ToolCallRequest, scratchpadDir: string): Promise<void> {
  const { chatId } = run
  const signal = run.controller.signal
  const fail = (text: string): void => {
    block.status = 'error'
    block.isError = true
    block.output = capOutput(text)
    block.endedAt = Date.now()
  }

  if (call.parseError) {
    return fail(
      `The arguments for ${call.name} were not valid JSON (${call.parseError}). Call it again with valid JSON arguments.`
    )
  }
  const tool = getTool(call.name)
  if (!tool) {
    const names = availableTools({ enableWebFetch: true, hasFolders: true })
      .map((t: Tool) => t.spec.name)
      .join(', ')
    return fail(`Unknown tool "${call.name}". Available tools: ${names || 'none'}.`)
  }

  let chat = chatStore.get(chatId)
  if (!chat) return interrupt(block)
  let settings = settingsStore.get()
  // Only settings switch tools off (web_fetch); folders are checked by the tools themselves.
  if (tool.enabled && !tool.enabled({ enableWebFetch: settings.agent.enableWebFetch, hasFolders: chat.folders.length > 0 })) {
    return fail(
      `${call.name} is turned off in Relay's settings (Settings > Agent). Do without it, or ask the user to turn it on.`
    )
  }

  let input: Record<string, unknown>
  try {
    input = tool.validate ? tool.validate(isRecord(call.input) ? call.input : {}) : isRecord(call.input) ? call.input : {}
  } catch (err) {
    return fail(`Invalid input for ${call.name}: ${errorText(err)}`)
  }
  block.input = input

  // A model stuck in a loop repeats the same failing call until maxSteps runs out.
  const key = `${call.name}\u0000${stableJson(input)}`
  run.lastCall = run.lastCall?.key === key ? { key, count: run.lastCall.count + 1 } : { key, count: 1 }
  if (run.lastCall.count >= MAX_IDENTICAL_CALLS) {
    return fail(`Identical call repeated ${MAX_IDENTICAL_CALLS} times in a row; change approach.`)
  }

  let ctx = toolContext(run, chat, block, scratchpadDir, settings, await skillStore.forChat(chat))
  let decision: PermissionDecision
  try {
    decision = await decide(tool, input, ctx, chat)
  } catch (err) {
    return fail(errorText(err))
  }

  if (signal.aborted) return interrupt(block)
  if (decision.kind === 'deny') {
    block.status = 'denied'
    block.isError = true
    block.output = decision.reason ?? `${call.name} is not allowed right now.`
    block.endedAt = Date.now()
    return
  }

  if (decision.kind === 'ask') {
    block.status = 'awaiting_approval'
    emitNow(run)
    commit(run)
    // Approvals never time out, so a chat in the background must say that it waits.
    chatStore.setAwaitingApproval(chatId, true)
    if (settingsStore.get().agent.notifications) {
      requestAttention('Relay needs your approval', `${chat.title}: ${describeCall(tool, input)}`, chatId)
    }
    const answer = await waitForApproval(run, block.id)
    chatStore.setAwaitingApproval(chatId, false)
    if (!answer) return interrupt(block)
    if (answer.decision === 'deny') {
      block.status = 'denied'
      block.isError = true
      block.endedAt = Date.now()
      if (answer.feedback) {
        block.feedback = answer.feedback
        block.output = `The user denied this and said: ${answer.feedback}`
      } else {
        // Claude Code semantics: a bare "no" stops the turn.
        block.output = 'The user denied this tool call.'
        run.endAfterStep = true
        run.message.stopReason = 'denied'
      }
      return
    }
    if (answer.decision === 'allow-always') allowAlways(chatId, tool.spec.name)
    // The user may have changed folders or the mode while the card waited.
    chat = chatStore.get(chatId)
    if (!chat) return interrupt(block)
    settings = settingsStore.get()
    ctx = toolContext(run, chat, block, scratchpadDir, settings, await skillStore.forChat(chat))
  }

  if (signal.aborted) return interrupt(block)
  await execTool(run, tool, block, input, ctx)
}

async function execTool(
  run: Run,
  tool: Tool,
  block: ToolBlock,
  input: Record<string, unknown>,
  ctx: ToolContext
): Promise<void> {
  const signal = run.controller.signal
  block.status = 'running'
  block.startedAt = Date.now()
  emitNow(run)

  let result: ToolResult | undefined
  let failure: string | undefined
  try {
    result = await tool.run(input, ctx)
  } catch (err) {
    failure = isToolError(err) ? errorText(err) : `${tool.spec.name} failed: ${errorText(err)}`
  }
  block.endedAt = Date.now()
  if (result?.display) block.display = result.display

  if (signal.aborted) {
    // Keep what really happened: the call may have finished despite the stop.
    block.status = 'interrupted'
    block.isError = true
    block.output = result?.output
      ? capOutput(`${result.output}\n\n[The user stopped the run while this call was running.]`)
      : 'Interrupted by the user.'
  } else if (result) {
    block.status = result.isError ? 'error' : 'done'
    block.isError = !!result.isError
    block.output = capOutput(typeof result.output === 'string' ? result.output : String(result.output ?? ''))
  } else {
    block.status = 'error'
    block.isError = true
    block.output = capOutput(failure ?? `${tool.spec.name} failed.`)
  }
}

function toolContext(
  run: Run,
  chat: Chat,
  block: ToolBlock,
  scratchpadDir: string,
  settings: AppSettings,
  skills: SkillInfo[]
): ToolContext {
  const { chatId } = run
  return {
    chatId,
    folders: [...chat.folders],
    scratchpadDir,
    attachments: [...chat.attachments],
    permissionMode: chat.permissionMode,
    signal: run.controller.signal,
    shell: settings.agent.shell,
    commandTimeoutSec: settings.agent.commandTimeoutSec,
    progress(partial) {
      // partial = the output so far; the latest part matters most while it runs
      if (block.status !== 'running' || typeof partial !== 'string') return
      block.output = partial.length > OUTPUT_LIMIT ? partial.slice(-OUTPUT_LIMIT) : partial
      scheduleEmit(run)
    },
    scratchpadChanged() {
      scratchpad.notify(chatId).catch((err) => console.error('[agent] scratchpad notify failed', err))
    },
    setTodos(todos) {
      const live = chatStore.get(chatId)
      if (!live) return
      live.todos = sanitizeTodos(todos)
      live.updatedAt = Date.now()
      chatStore.save(live)
      emitNow(run)
    },
    readState: readStateFor(chatId),
    skills
  }
}

/** Load the skills the user invoked with /name. Unknown names are an error the user sees. */
async function invokedSkills(available: SkillInfo[], names: unknown): Promise<InvokedSkill[]> {
  if (!Array.isArray(names) || !names.length) return []
  const out: InvokedSkill[] = []
  for (const raw of [...new Set(names.filter((n): n is string => typeof n === 'string'))]) {
    const name = raw.replace(/^\//, '').trim().toLowerCase()
    const skill = available.find((s) => s.name === name)
    if (!skill) throw new Error(`There is no enabled skill named /${name} in this chat.`)
    out.push({ name, body: await skillStore.body(skill) })
  }
  return out
}

/** Names of skills invoked in a stored context (regenerate keeps them). */
function invokedNamesIn(context: string | undefined): string[] {
  if (!context) return []
  return [...context.matchAll(/^<skill name="([a-z0-9-]+)">$/gm)].map((m) => m[1])
}

function waitForApproval(run: Run, toolCallId: string): Promise<Approval | null> {
  return new Promise((resolve) => {
    if (run.controller.signal.aborted) return resolve(null)
    run.approvals.set(toolCallId, resolve)
  })
}

function allowAlways(chatId: ID, toolName: string): void {
  const chat = chatStore.get(chatId)
  if (!chat) return
  const list = chat.alwaysAllow ?? []
  if (list.includes(toolName)) return
  chat.alwaysAllow = [...list, toolName]
  chatStore.save(chat)
}

function readStateFor(chatId: ID): ToolContext['readState'] {
  let state = readStates.get(chatId)
  if (!state) {
    state = new Map()
    readStates.set(chatId, state)
  }
  return state
}

function interrupt(block: ToolBlock): void {
  block.status = 'interrupted'
  block.isError = true
  block.output = 'Interrupted by the user.'
  block.endedAt = Date.now()
}

function failCalls(run: Run, calls: ToolCallRequest[], text: string): void {
  for (const call of calls) {
    const block = findToolBlock(run.message, call.id)
    if (!block) continue
    block.status = 'error'
    block.isError = true
    block.output = text
    block.endedAt = Date.now()
  }
}

/** Give every unfinished call a final state so each one has exactly one result. */
function closeOpenBlocks(message: AssistantMessage, status: 'interrupted' | 'error', text: string): void {
  const now = Date.now()
  for (const b of message.blocks) {
    if (b.type !== 'tool') continue
    if (b.status === 'pending' || b.status === 'awaiting_approval' || b.status === 'running') {
      const partial = b.status === 'running' && b.output ? `${b.output}\n\n[${text}]` : text
      b.status = status
      b.isError = true
      b.output = capOutput(partial)
      b.endedAt = now
    }
  }
}

function dropStreamingCalls(run: Run): void {
  if (!run.streamingCalls.size) return
  const ids = run.streamingCalls
  // the step's replay still holds these calls (cut off at max_tokens); replayed without a result it is a 400
  const steps = new Set(run.message.blocks.filter((b) => b.type === 'tool' && ids.has(b.id)).map((b) => b.step))
  if (run.message.replay) run.message.replay = run.message.replay.filter((r) => !steps.has(r.step))
  run.message.blocks = run.message.blocks.filter((b) => b.type !== 'tool' || !ids.has(b.id))
  run.streamingCalls = new Set()
}

// Blocks

function appendText(message: AssistantMessage, step: number, type: 'text' | 'reasoning', delta: string): void {
  if (!delta) return
  const last = message.blocks[message.blocks.length - 1]
  if (last && last.type === type && last.step === step) {
    last.text += delta
    return
  }
  message.blocks.push({ type, step, text: delta })
}

function ensureToolBlock(message: AssistantMessage, step: number, id: string, name: string): ToolBlock {
  const existing = findToolBlock(message, id)
  if (existing) {
    if (name && !existing.name) existing.name = name
    return existing
  }
  const block: ToolBlock = { type: 'tool', step, id, name: name || 'unknown', input: {}, status: 'pending' }
  message.blocks.push(block)
  return block
}

function findToolBlock(message: AssistantMessage, id: string): ToolBlock | undefined {
  for (const b of message.blocks) if (b.type === 'tool' && b.id === id) return b
  return undefined
}

/** Every tool call id already used in the chat. */
function toolIdsIn(chat: Chat): Set<string> {
  const ids = new Set<string>()
  for (const m of chat.messages) {
    if (m.role !== 'assistant') continue
    for (const b of m.blocks) if (b.type === 'tool') ids.add(b.id)
  }
  return ids
}

// Persistence and events

/**
 * Write the run's message into the latest chat object. Returns false when the
 * chat or message is gone, or when a stopped run may no longer change it.
 */
function commit(run: Run): boolean {
  const chat = chatStore.get(run.chatId)
  if (!chat) return false
  const i = chat.messages.findIndex((m) => m.id === run.message.id)
  if (i === -1) return false
  // After stop() a newer turn may already have sent this message's stopped state to the model.
  if (run.released && i !== chat.messages.length - 1) return false
  chat.messages[i] = run.message
  chat.updatedAt = Date.now()
  run.lastCommit = Date.now()
  chatStore.save(chat)
  return true
}

/** Streaming text reaches the chat file every few seconds, not only at step ends. */
function commitSoon(run: Run): void {
  if (Date.now() - run.lastCommit >= COMMIT_INTERVAL_MS) commit(run)
}

/** Give the chat its own copy of the run's message, which the run keeps mutating. */
function snapshotIntoChat(run: Run): void {
  const chat = chatStore.get(run.chatId)
  const i = chat ? chat.messages.findIndex((m) => m.id === run.message.id) : -1
  if (chat && i !== -1) chat.messages[i] = structuredClone(run.message)
}

function messageInChat(run: Run): boolean {
  return !!chatStore.get(run.chatId)?.messages.some((m) => m.id === run.message.id)
}

/** True while a stopped run may still update its message: it is the chat's last one. */
function messageIsLast(run: Run): boolean {
  const messages = chatStore.get(run.chatId)?.messages
  return !!messages?.length && messages[messages.length - 1].id === run.message.id
}

function emitNow(run: Run): void {
  if (run.emitTimer) {
    clearTimeout(run.emitTimer)
    run.emitTimer = undefined
  }
  // A stopped run that is still winding down must not resurrect a message the
  // user removed since (regenerate, edit and resend), nor show a state that
  // differs from the chat's: the renderer upserts by id.
  if (run.released && !messageIsLast(run)) return
  run.lastEmit = Date.now()
  // Replay data (whole tool inputs, encrypted reasoning) is for the provider
  // only; snapshots go out up to 20 times a second, so they leave it behind.
  const { replay: _replay, ...ui } = run.message
  events.emit({ type: 'message', chatId: run.chatId, message: ui })
}

function scheduleEmit(run: Run): void {
  if (run.emitTimer) return
  const wait = Math.max(0, EMIT_INTERVAL_MS - (Date.now() - run.lastEmit))
  run.emitTimer = setTimeout(() => {
    run.emitTimer = undefined
    emitNow(run)
  }, wait)
}

function notice(chatId: ID, level: 'info' | 'warn' | 'error', text: string): void {
  events.emit({ type: 'notice', chatId, level, text })
}

// Helpers

function requireChat(chatId: ID): Chat {
  const chat = chatStore.get(chatId)
  if (!chat) throw new Error('This chat no longer exists.')
  return chat
}

function resolveTarget(chat: Chat): Target {
  const settings = settingsStore.get()
  let providerId: ID | undefined
  let model: string | undefined
  if (chat.providerId && chat.modelId) {
    providerId = chat.providerId
    model = chat.modelId
  } else if (settings.defaultProviderId && settings.defaultModelId) {
    providerId = settings.defaultProviderId
    model = settings.defaultModelId
  } else if (chat.providerId) {
    providerId = chat.providerId
    model = providerService.get(chat.providerId)?.models[0]?.id
  }
  if (!providerId || !model) {
    throw new Error('No model is selected. Add a provider in Settings > Providers, then pick a model.')
  }
  const config: ProviderConfig | undefined = providerService.get(providerId)
  if (!config) throw new Error('The provider for this chat was removed. Pick another model.')
  if (!config.enabled) throw new Error(`${config.name} is turned off. Turn it on in Settings > Providers or pick another model.`)
  const info =
    config.models.find((m) => m.id === model) ??
    providerService
      .definitions()
      .find((d: ProviderDefinitionInfo) => d.kind === config.kind)
      ?.defaultModels.find((m: ModelInfo) => m.id === model)
  return { providerId, model, info }
}

function outputBudget(settings: AppSettings, info: ModelInfo | undefined): number {
  const requested = clampInt(settings.agent.maxTokens, 256, 1_000_000, 16_000)
  const cap = info?.maxOutput ?? info?.contextWindow
  return cap ? Math.min(requested, cap) : requested
}

function titleFrom(text: string, attachments: Attachment[]): string {
  const line =
    text
      .split(/\r?\n/)
      .map((l) => l.replace(/\s+/g, ' ').trim())
      .find((l) => l.length > 0) ??
    attachments[0]?.name ??
    DEFAULT_TITLE
  if (line.length <= TITLE_MAX) return line
  const cut = line.slice(0, TITLE_MAX - 1)
  const space = cut.lastIndexOf(' ')
  return `${(space > TITLE_MAX * 0.6 ? cut.slice(0, space) : cut).trimEnd()}…`
}

/** Keep the head and the tail; the middle of a huge output is rarely what matters. */
function capOutput(text: string): string {
  if (text.length <= OUTPUT_LIMIT) return text
  const head = Math.floor(OUTPUT_LIMIT * 0.75)
  const tail = OUTPUT_LIMIT - head
  const omitted = text.length - head - tail
  return `${text.slice(0, head)}\n\n[${omitted} characters omitted]\n\n${text.slice(-tail)}`
}

const USAGE_KEYS = ['inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens'] as const

/** Providers report cumulative counts within a step; keep the largest value seen per field. */
function mergeStepUsage(prev: Usage | undefined, next: Usage): Usage {
  const out: Usage = { ...prev }
  for (const k of USAGE_KEYS) {
    const v = next?.[k]
    if (typeof v === 'number' && Number.isFinite(v)) out[k] = Math.max(out[k] ?? 0, v)
  }
  return out
}

function addUsage(message: AssistantMessage, step: Usage | undefined): void {
  if (!step) return
  const total: Usage = { ...message.usage }
  for (const k of USAGE_KEYS) {
    const v = step[k]
    if (typeof v === 'number') total[k] = (total[k] ?? 0) + v
  }
  message.usage = total
}

function sanitizeTodos(todos: TodoItem[]): TodoItem[] {
  if (!Array.isArray(todos)) return []
  const statuses = new Set(['pending', 'in_progress', 'completed'])
  return todos
    .filter((t) => t && typeof t.content === 'string' && statuses.has(t.status))
    .slice(0, 100)
    .map((t) => ({
      content: t.content.slice(0, 500),
      status: t.status,
      ...(typeof t.activeForm === 'string' && t.activeForm ? { activeForm: t.activeForm.slice(0, 500) } : {})
    }))
}

function retryLabel(err: ProviderError): string {
  switch (err.kind) {
    case 'rate_limit':
      return 'Rate limited by the provider'
    case 'overloaded':
      return 'The provider is overloaded'
    case 'timeout':
      return 'The provider timed out'
    case 'network':
      return 'Connection problem'
    case 'truncated':
      return 'The provider sent a truncated stream'
    default:
      return 'The provider returned an error'
  }
}

function friendlyError(err: unknown, target: Target): string {
  const e = toProviderError(err)
  let text: string
  switch (e.kind) {
    case 'auth':
      text = 'The API key was rejected. Check it in Settings > Providers.'
      break
    case 'permission':
      text = 'This API key has no access to this model or endpoint. Check its permissions with the provider.'
      break
    case 'quota':
      text = 'The provider says the account is out of credits or reached its spend limit. Check billing with the provider.'
      break
    case 'rate_limit':
      // a daily quota answers with a wait of hours, which is not retried silently
      text =
        (e.retryAfterMs ?? 0) > 60_000
          ? `The provider asked to wait ${waitText(e.retryAfterMs ?? 0)} before the next request. ${sentence(e.message)}`.trim()
          : 'The provider kept rate limiting the request. Wait a minute and try again.'
      break
    case 'overloaded':
      text = 'The provider is overloaded right now. Try again in a moment.'
      break
    case 'context_length':
      text = settingsStore.get().agent.autoCompact.onOverflow
        ? 'The conversation is too long for this model, even after compacting. Start a new chat, or pick a model with a larger context window.'
        : 'The conversation is too long for this model. Turn on "Compact when the context is full" in Settings > Agent, start a new chat, or pick a model with a larger context window.'
      break
    case 'not_found':
      // a 404 is as often a wrong base URL (a missing /v1) as a wrong model id
      text = [
        `The provider could not find the model "${target.model}" or the API endpoint.`,
        'Check the model id and the base URL in Settings > Providers.',
        sentence(e.message)
      ]
        .filter(Boolean)
        .join(' ')
      break
    case 'timeout':
      text = ['The provider stopped responding.', sentence(e.message), 'Try again.'].filter(Boolean).join(' ')
      break
    case 'network':
      text = e.message ? sentence(e.message) : 'Could not reach the provider. Check your connection.'
      break
    case 'bad_request':
      text = `The provider rejected the request: ${sentence(e.message)}`
      break
    case 'server':
      text = `The provider had a problem: ${sentence(e.message)} Try again.`
      break
    case 'parse':
      text = `The provider sent malformed data: ${sentence(e.message)} Check the main-process log for the raw payload, then try again.`
      break
    case 'truncated':
      text = `The provider sent a truncated stream: ${sentence(e.message)} Try again.`
      break
    case 'aborted':
      // the user's stop never gets here (execute checks the signal first)
      text = 'The provider cancelled the request. Try again.'
      break
    default:
      text = e.message || 'Something went wrong.'
  }
  if (e.requestId) text += ` (request ${e.requestId})`
  return text
}

function waitText(ms: number): string {
  const min = Math.ceil(ms / 60_000)
  return min < 120 ? `${min} min` : `${Math.round(min / 60)} h`
}

function sentence(text: string): string {
  const t = (text ?? '').trim()
  if (!t) return ''
  return /[.!?)]$/.test(t) ? t : `${t}.`
}

function errorText(err: unknown): string {
  if (err instanceof Error) return err.message
  return typeof err === 'string' ? err : String(err)
}

/** JSON with object keys sorted, so the same input always gives the same text. */
function stableJson(value: unknown): string {
  return JSON.stringify(value, (_key, v: unknown) =>
    isRecord(v) ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, v[k]])) : v
  )
}

/** One line for a notification: the tool's own summary, or its name. */
function describeCall(tool: Tool, input: Record<string, unknown>): string {
  try {
    return tool.describe?.(input) || tool.spec.name
  } catch {
    return tool.spec.name
  }
}

function isToolError(err: unknown): boolean {
  return err instanceof Error && err.name === 'ToolError'
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v)
}

function clampInt(v: unknown, min: number, max: number, fallback: number): number {
  const n = typeof v === 'number' && Number.isFinite(v) ? Math.round(v) : fallback
  return Math.min(max, Math.max(min, n))
}
