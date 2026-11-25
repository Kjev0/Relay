import { createHash, randomUUID } from 'node:crypto'
import { setImmediate as yieldToEventLoop } from 'node:timers/promises'
import type {
  AgentEvent,
  ApprovalDecision,
  AppSettings,
  AssistantMessage,
  Attachment,
  Block,
  Chat,
  CollabLane,
  ID,
  ModelInfo,
  ProviderConfig,
  ProviderDefinitionInfo,
  SkillInfo,
  TodoItem,
  UltracodeSettings,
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
import { flattenForLane, toProviderMessages } from './history'
import { decide, type PermissionDecision } from './permissions'
import { buildSystemPrompt } from './prompt'
import { generateTitle } from './title'
import { KeyingEngine, keyingRefusalShape, looksLikeRefusal, type KeyingRefusalShape, type KeyingTurn } from './keying'
import { writeKeyingLog } from './keying-log'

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

type CollabPhase = 'plan' | 'execute' | 'review'

/** Set on a Target during a two-model collaboration turn; drives the system-prompt addendum. */
interface CollabRole {
  role: 'start' | 'partner'
  /** The model producing this turn. */
  selfLabel: string
  /** The other model (it produced the turn immediately above). */
  partnerLabel: string
  phase: CollabPhase
}

interface Target {
  providerId: ID
  model: string
  info?: ModelInfo
  /** Present only while this turn is part of a start-model + partner collaboration. */
  collabRole?: CollabRole
  /** Which lane this turn runs as; drives lane-aware history (the other lane folds into user turns). */
  collabLane?: CollabLane
}

/** How many concurrent review rounds a collaboration runs after the initial plan+execute (cost ceiling). */
const MAX_COLLAB_ROUNDS = 4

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
  /** Optional per-task metacognitive keying session, kept ahead of the real task history. */
  keying?: KeyingEngine
  /** One promise per assistant-message/run id, retained across overflow and task retries. */
  keyingReady?: Promise<void>
  keyingDomain?: string
  keyingFallbackUsed?: boolean
  keyingRefusalShape?: KeyingRefusalShape
  /** True for a collaboration lane run (registered in collabRuns, busy managed at the session level). */
  collab?: boolean
  /** Registry key for a collaboration run: `${chatId}#${lane}`. */
  key?: string
}

/** Output budget a cut-off step may grow to when the model declares no limit of its own. */
const BOOST_CEILING = 64_000

/** Smallest output budget tried when a request overflows the context window. */
const MIN_RETRY_TOKENS = 1024

const runs = new Map<ID, Run>()
/** Concurrent collaboration lane runs, keyed `${chatId}#${lane}` (two can be live on one chat at once). */
const collabRuns = new Map<string, Run>()
/** Abort controller per chat that is mid two-model collaboration (stops launching further turns). */
const collabControllers = new Map<ID, AbortController>()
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
    if (runs.has(chatId) || collabControllers.has(chatId)) throw new Error('This chat is still working. Stop it or wait for it to finish.')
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
    const lane = input?.lane === 'start' || input?.lane === 'partner' ? input.lane : undefined
    const message: UserMessage = {
      id: randomUUID(),
      role: 'user',
      createdAt: Date.now(),
      text,
      attachmentIds: attachments.map((a) => a.id),
      ...(built.context ? { context: built.context } : {}),
      contextState: built.state,
      ...(lane ? { lane } : {})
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
    dispatch(chat, target, lane)
    if (needsTitle) {
      const first = chat.messages.find((m): m is UserMessage => m.role === 'user') ?? message
      // fire-and-forget: a slow or failing title must never hold up the real run
      void generateTitle(chatId, target.providerId, target.model, chat.title, first.text, attachments).catch(() => {})
    }
  },

  async regenerate(chatId) {
    if (runs.has(chatId) || collabControllers.has(chatId)) throw new Error('This chat is still working. Stop it or wait for it to finish.')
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
    dispatch(chat, target)
  },

  stop(chatId) {
    // End the collaboration loop first so no further turns are launched after this one.
    collabControllers.get(chatId)?.abort()
    const run = runs.get(chatId)
    if (!run) return
    run.controller.abort({ cause: 'user' })
    clearKeyingProgress(run)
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
    let run = runs.get(chatId)
    let settle = run?.approvals.get(toolCallId)
    if (!settle) {
      // A collaboration runs two lanes at once; the waiting call may be in either.
      for (const r of collabRuns.values()) {
        if (r.chatId === chatId && r.approvals.has(toolCallId)) {
          run = r
          settle = r.approvals.get(toolCallId)
          break
        }
      }
    }
    if (!run || !settle) return
    run.approvals.delete(toolCallId)
    const safe: ApprovalDecision = decision === 'allow' || decision === 'allow-always' ? decision : 'deny'
    const text = typeof feedback === 'string' ? feedback.trim() : ''
    settle({ decision: safe, ...(text ? { feedback: text } : {}) })
  },

  isBusy(chatId) {
    return runs.has(chatId) || collabControllers.has(chatId)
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

/** Append a fresh streaming assistant message for this target, register its run, and mark the chat busy. */
function makeRun(chat: Chat, target: Target): Run {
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
  return run
}

/** Begin answering the latest turn: a two-model collaboration when a partner is set, else one model. */
function dispatch(chat: Chat, target: Target, lane?: CollabLane): void {
  // Collaboration runs whenever the chat has a usable partner model. The Agents
  // "Collaboration" setting gates whether the partner picker is shown at all; once a
  // partner is chosen for a chat, both models work on every turn.
  const hasPartner = !!(chat.partnerProviderId && chat.partnerModelId)
  const partner = hasPartner ? resolvePartnerTarget(chat, target) : undefined
  if (!partner) {
    // A partner is configured but could not be resolved: say why instead of silently
    // running a single model (this is what made "one of the agents" look dead).
    if (hasPartner) {
      notice(
        chat.id,
        'warn',
        `The partner model "${chat.partnerModelId}" could not be used — its provider may be turned off or removed, or it is the same as the start model. Running ${target.model} only.`
      )
    }
    start(chat, target)
    return
  }
  if (lane) startDirectedLane(chat.id, lane, target, partner)
  else startCollaboration(chat.id, target, partner)
}

function start(chat: Chat, target: Target): void {
  const run = makeRun(chat, target)
  const entry = {
    chatId: chat.id,
    done: execute(run, target).catch((err) => console.error('[agent] run crashed', err))
  }
  unsettled.add(entry)
  void entry.done.finally(() => unsettled.delete(entry))
}

// Two-model collaboration, run SIMULTANEOUSLY. First the start model decides the
// division of work and writes a to-do list for the partner (phase 'plan'). Then
// both models run concurrently — the partner works the list while the start model
// oversees and does its own part — repeating review rounds until both end a turn
// with <DONE> or MAX_COLLAB_ROUNDS is reached. Each lane is an ordinary single-model
// run (own provider identity, own per-model system prompt) tagged with its lane;
// lane-aware history (flattenForLane) lets each model see the other's turns as input.

/** Register a new assistant message + run for one collaboration lane (busy is managed at the session level). */
function makeCollabRun(chat: Chat, target: Target, lane: CollabLane): Run {
  const key = `${chat.id}#${lane}`
  const message: AssistantMessage = {
    id: randomUUID(),
    role: 'assistant',
    createdAt: Date.now(),
    providerId: target.providerId,
    model: target.model,
    lane,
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
    lastCommit: Date.now(),
    collab: true,
    key
  }
  collabRuns.set(key, run)
  emitNow(run)
  return run
}

/** Shared collaboration-session scaffolding: one abort controller, the busy flag, and unsettled tracking. */
function runCollabSession(chatId: ID, body: (signal: AbortSignal) => Promise<void>): void {
  const controller = new AbortController()
  collabControllers.set(chatId, controller)
  chatStore.setBusy(chatId, true)
  events.emit({ type: 'status', chatId, busy: true })
  const entry = {
    chatId,
    done: body(controller.signal)
      .catch((err) => console.error('[agent] collaboration crashed', err))
      .finally(() => {
        if (collabControllers.get(chatId) === controller) collabControllers.delete(chatId)
        chatStore.setBusy(chatId, false)
        events.emit({ type: 'status', chatId, busy: false })
        chatStore.flush(chatId).catch((err) => console.error('[agent] could not save chat', err))
      })
  }
  unsettled.add(entry)
  void entry.done.finally(() => unsettled.delete(entry))
}

function startCollaboration(chatId: ID, startTarget: Target, partnerTarget: Target): void {
  runCollabSession(chatId, (signal) => runCollaboration(chatId, startTarget, partnerTarget, signal))
}

/** `/partner <model>`: only the directed model answers (a one-lane turn). */
function startDirectedLane(chatId: ID, lane: CollabLane, startTarget: Target, partnerTarget: Target): void {
  const base = lane === 'start' ? startTarget : partnerTarget
  const other = lane === 'start' ? partnerTarget : startTarget
  // The user's directed message is already the cue, so no relay is inserted.
  runCollabSession(chatId, (signal) => runLaneResilient(chatId, base, other, lane, 'review', signal, false).then(() => {}))
}

async function runCollaboration(
  chatId: ID,
  startTarget: Target,
  partnerTarget: Target,
  signal: AbortSignal
): Promise<void> {
  const label = (lane: CollabLane): string => (lane === 'start' ? startTarget.model : partnerTarget.model)
  const down = new Set<CollabLane>()
  /** A lane whose API just failed drops out; its still-live partner is told it is now alone. */
  const markDown = (lane: CollabLane): void => {
    if (down.has(lane)) return
    down.add(lane)
    const survivor: CollabLane = lane === 'start' ? 'partner' : 'start'
    if (!down.has(survivor)) announceDown(chatId, survivor, label(lane), label(survivor))
  }

  const fresh = !hasCollabHistory(chatId)
  if (fresh) {
    // Phase 0: the start model decides the split and writes the partner's to-do list.
    const plan = await runLaneResilient(chatId, startTarget, partnerTarget, 'start', 'plan', signal, false)
    if (signal.aborted) return
    if (plan.errored) markDown('start') // the start model died planning; the partner carries on alone
    else if (!plan.ok) return
  }

  for (let round = 0; round < MAX_COLLAB_ROUNDS; round++) {
    if (signal.aborted) break
    const lanes: Array<{ lane: CollabLane; base: Target; other: Target; phase: CollabPhase }> = []
    if (!down.has('start')) lanes.push({ lane: 'start', base: startTarget, other: partnerTarget, phase: 'review' })
    if (!down.has('partner')) {
      // On the first round of a fresh collaboration the partner executes the list; after that it reviews.
      const phase: CollabPhase = fresh && round === 0 ? 'execute' : 'review'
      lanes.push({ lane: 'partner', base: partnerTarget, other: startTarget, phase })
    }
    if (!lanes.length) break // both models are down
    const results = await Promise.all(
      lanes.map((l) => runLaneResilient(chatId, l.base, l.other, l.lane, l.phase, signal, true))
    )
    if (signal.aborted) break
    lanes.forEach((l, i) => {
      if (results[i].errored) markDown(l.lane)
    })
    // Finish when every lane that is still live declared <DONE> this round.
    const liveUnfinished = lanes.some((l, i) => !down.has(l.lane) && !results[i].done)
    if (!liveUnfinished) break
  }
}

interface LaneResult {
  ok: boolean
  done: boolean
  /** The model refused this turn (stopReason 'refusal'). */
  declined: boolean
  /** The turn failed with a provider/API error. */
  errored: boolean
}

/** Run one lane's turn to completion. `cue` inserts a lane-tagged relay handoff first (skip for a directed send). */
async function runLaneTurn(
  chatId: ID,
  base: Target,
  other: Target,
  lane: CollabLane,
  phase: CollabPhase,
  signal: AbortSignal,
  cue: boolean
): Promise<LaneResult> {
  if (signal.aborted) return { ok: false, done: false, declined: false, errored: false }
  const chat = chatStore.get(chatId)
  if (!chat) return { ok: false, done: false, declined: false, errored: false }
  if (cue) appendRelay(chat, lane, phase, other.model)
  const target: Target = {
    ...base,
    collabLane: lane,
    collabRole: { role: lane, selfLabel: base.model, partnerLabel: other.model, phase }
  }
  const run = makeCollabRun(chat, target, lane)
  const onAbort = (): void => run.controller.abort()
  signal.addEventListener('abort', onAbort)
  try {
    await execute(run, target)
  } finally {
    signal.removeEventListener('abort', onAbort)
  }
  const m = run.message
  return {
    ok: m.status === 'done',
    done: hasDoneMarker(m),
    declined: m.stopReason === 'refusal',
    errored: m.status === 'error'
  }
}

/**
 * Run a lane turn, and on a decline (or a recoverable API error, when auto-continue
 * is on) send "Continue." to THAT lane only and retry — never the other lane — up to
 * the decline-continue limit. Lets a stuck model recover without disturbing its partner.
 */
async function runLaneResilient(
  chatId: ID,
  base: Target,
  other: Target,
  lane: CollabLane,
  phase: CollabPhase,
  signal: AbortSignal,
  cue: boolean
): Promise<LaneResult> {
  const auto = settingsStore.get().agent.autoContinue
  const max = Math.max(0, auto.maxContinues ?? 3)
  const prompt = auto.prompt?.trim() ? auto.prompt : 'Continue.'
  let r = await runLaneTurn(chatId, base, other, lane, phase, signal, cue)
  let n = 0
  while (!signal.aborted && n < max && ((r.declined && auto.onDecline) || (r.errored && auto.enabled))) {
    n++
    appendDirectedContinue(chatId, lane, prompt)
    r = await runLaneTurn(chatId, base, other, lane, phase, signal, false)
  }
  return r
}

/** A lane-tagged "Continue." nudge sent to one lane only (the declining/erroring model). */
function appendDirectedContinue(chatId: ID, lane: CollabLane, text: string): void {
  const chat = chatStore.get(chatId)
  if (!chat) return
  const message: UserMessage = {
    id: randomUUID(),
    role: 'user',
    createdAt: Date.now(),
    text,
    attachmentIds: [],
    relay: true,
    lane
  }
  chat.messages.push(message)
  chat.updatedAt = Date.now()
  chatStore.save(chat)
  events.emit({ type: 'message', chatId: chat.id, message })
}

/** Tell the surviving lane that its partner's API went down and it is now working alone. */
function announceDown(chatId: ID, survivor: CollabLane, deadLabel: string, survivorLabel: string): void {
  const chat = chatStore.get(chatId)
  if (!chat) return
  const message: UserMessage = {
    id: randomUUID(),
    role: 'user',
    createdAt: Date.now(),
    text: `Your partner (${deadLabel}) is down — its API errored and it has stopped. You are now working ALONE. Finish the whole task yourself and end with <DONE> when complete.`,
    attachmentIds: [],
    relay: true,
    lane: survivor
  }
  chat.messages.push(message)
  chat.updatedAt = Date.now()
  chatStore.save(chat)
  events.emit({ type: 'message', chatId: chat.id, message })
  notice(chatId, 'warn', `${deadLabel} stopped (API error). ${survivorLabel} is continuing alone.`)
}

/** True once at least one collaboration turn has been produced in this chat (skip re-planning on follow-ups). */
function hasCollabHistory(chatId: ID): boolean {
  const chat = chatStore.get(chatId)
  return !!chat?.messages.some((m) => m.role === 'assistant' && !!m.lane)
}

/** A slim, lane-tagged user turn cueing one lane's next move (only that lane sees it; keeps provider alternation valid). */
function appendRelay(chat: Chat, lane: CollabLane, phase: CollabPhase, otherLabel: string): void {
  const message: UserMessage = {
    id: randomUUID(),
    role: 'user',
    createdAt: Date.now(),
    text: relayText(phase, otherLabel),
    attachmentIds: [],
    relay: true,
    lane
  }
  chat.messages.push(message)
  chat.updatedAt = Date.now()
  chatStore.save(chat)
  events.emit({ type: 'message', chatId: chat.id, message })
}

function relayText(phase: CollabPhase, otherLabel: string): string {
  if (phase === 'execute') {
    return `Your partner (${otherLabel}) wrote a to-do list for you above. Work through your assigned items now with your tools while your partner works in parallel. Report progress as you go; you can address your partner directly.`
  }
  return `Your partner (${otherLabel}) is working in parallel. Review the latest progress on both sides — what is done, what remains — then continue your part and coordinate. End your message with <DONE> when your side is complete.`
}

/** The collaboration role instructions appended to this turn's system prompt (after the per-model prompt). */
function collabSystem(role: CollabRole): string {
  const common =
    'You are collaborating with a second AI model, working SIMULTANEOUSLY. You can see the other model’s turns (they appear as messages from your partner). Build on each other’s work, stay concise, coordinate, and never redo work the other has already done.'
  if (role.phase === 'plan') {
    return `${common}\n\nYou are the START model (${role.selfLabel}); your partner is ${role.partnerLabel}. FIRST, in this turn, write a short, concrete TO-DO LIST dividing the work: which items you will do and which the partner must do (a clear checklist). Keep this planning turn brief and DO NOT start the actual work yet — the partner begins the moment you post the list, and you then work your own items in parallel next.`
  }
  if (role.phase === 'execute') {
    return `${common}\n\nYou are the PARTNER model (${role.selfLabel}), working in parallel with ${role.partnerLabel}. Do the to-do items assigned to you above, using your tools. You both work at once and can see each other’s progress, so coordinate and avoid duplicating the start model’s work.`
  }
  return `${common}\n\nYou are the ${role.role === 'start' ? 'START' : 'PARTNER'} model (${role.selfLabel}); your partner is ${role.partnerLabel}. Review both sides’ latest progress, continue your part, and coordinate. End your message with the token <DONE> when your side is complete.`
}

/** System-prompt block (ultracode on) telling the model to orchestrate proactively, within its scope. */
function ultracodeAwareness(ultra: UltracodeSettings): string {
  const parts: string[] = [
    'ULTRACODE IS ON. You can orchestrate your own work across helpers — proactively, without being asked. Decide for yourself when a task is large, parallel, or multi-step enough to warrant setting up a workflow or dispatching a helper, and do it rather than waiting for the user to request it.'
  ]
  if (ultra.mode === 'workflows' || ultra.mode === 'both') {
    parts.push(
      'Use the workflow_write tool to lay out a multi-step plan as a task list (name, description, tasks) that the user watches in the Scratchpad’s Workflows tab, and keep it updated as the work progresses.'
    )
  }
  if (ultra.mode === 'branches' || ultra.mode === 'both') {
    parts.push('Use the branch_create tool to spin off a helper branch chat for a sub-task when parallel or isolated work helps.')
  }
  if (ultra.scope === 'everything') {
    parts.push('You may dispatch helpers to any enabled model.')
  } else if (ultra.scope === 'models') {
    parts.push(
      `You may ONLY dispatch helpers to these exact models (providerId|modelId): ${ultra.allowedModels.length ? ultra.allowedModels.join(', ') : '(none are configured — do not dispatch to another model)'}. Requests outside this list are rejected.`
    )
  } else {
    parts.push(
      `You may ONLY dispatch helpers to models from these providers: ${ultra.allowedProviders.length ? ultra.allowedProviders.join(', ') : '(none are configured — do not dispatch to another provider)'}. Requests outside this list are rejected.`
    )
  }
  parts.push(`Run at most ${ultra.agentLimit} helper${ultra.agentLimit === 1 ? '' : 's'} at a time.`)
  return parts.join('\n')
}

/** True when the model closed its turn with the agreed completion marker. */
function hasDoneMarker(message: AssistantMessage): boolean {
  for (let i = message.blocks.length - 1; i >= 0; i--) {
    const b = message.blocks[i]
    if (b.type === 'text' && b.text.includes('<DONE>')) return true
  }
  return false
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
        run.controller.abort({ cause: 'run-invalidated' })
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
          run.controller.abort({ cause: 'run-invalidated' })
          break
        }
        await prepareKeying(run, target, definition, ctx)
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
      if (!commit(run)) run.controller.abort({ cause: 'run-invalidated' })
      if (finished || run.endAfterStep || signal.aborted) break
    }
    if (!signal.aborted) {
      if (run.keying && run.keyingDomain) {
        const refused = message.stopReason === 'refusal'
        run.keying.recordTaskResult(run.keyingDomain, refused, refused ? run.keyingRefusalShape : undefined)
      }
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
    clearKeyingProgress(run)
    if (run.keying) await run.keying.flush().catch((err) => console.warn('[keying] could not write task log', err))
    finish(run)
  }
}

function clearKeyingProgress(run: Run): void {
  if (!run.keyingDomain) return
  events.emit({ type: 'keying_progress', chatId: run.chatId, progress: {
    runId: run.message.id, domain: run.keyingDomain, phase: 'clear'
  } })
}

/** Bootstrap once, then prepend its live history to every real task step. */
async function prepareKeying(run: Run, target: Target, definition: ProviderDefinition, pctx: ProviderContext): Promise<void> {
  if (run.keyingReady) return run.keyingReady
  const settings = settingsStore.get()
  const config = modelPromptsStore.get(target.providerId, target.model)?.extremeClassifierBypass
  if (!config?.enabled) return
  const domain = config.targetDomain.trim() || 'engineering'
  const keying = new KeyingEngine({
    taskId: run.message.id,
    model: target.model,
    transport: (req) => collectKeyingTurn(run, definition, pctx, req),
    signal: run.controller.signal,
    toolsSupported: target.info?.tools !== false,
    taskMaxTokens: outputBudget(settings, target.info),
    effort: settings.agent.effort,
    ...(typeof settings.agent.temperature === 'number' ? { temperature: settings.agent.temperature } : {}),
    onLog: writeKeyingLog,
    onDiagnostic: (line) => console.info(line),
    onProgress: (progress) => {
      if (!run.controller.signal.aborted && messageInChat(run)) {
        events.emit({ type: 'keying_progress', chatId: run.chatId, progress })
      }
    }
  })
  run.keying = keying
  run.keyingDomain = domain
  run.keyingReady = keying.bootstrap(domain).then(() => {})
  return run.keyingReady
}

/** Collect an internal bootstrap turn without adding its text or usage to the visible reply. */
async function collectKeyingTurn(run: Run, definition: ProviderDefinition, pctx: ProviderContext, req: ChatRequest): Promise<KeyingTurn> {
  let text = ''
  let toolCalls: ToolCallRequest[] = []
  let usage: Usage | undefined
  let replay: unknown
  let stopReason: StopReason = 'end'
  const rollback = (): void => {
    text = ''
    toolCalls = []
    usage = undefined
    replay = undefined
    stopReason = 'end'
  }
  const bootstrapContext: ProviderContext = { ...pctx, streamPolicy: { phase: 'bootstrap', runId: run.message.id } }
  let eventsSinceYield = 0
  for await (const ev of streamWithRetry(definition, bootstrapContext, req)) {
    // Buffered reasoning bursts can otherwise monopolize the microtask queue and starve IPC/Stop.
    if (++eventsSinceYield >= 128) {
      eventsSinceYield = 0
      await yieldToEventLoop()
    }
    if (req.signal.aborted) break
    switch (ev.type) {
      case 'text':
        text += ev.delta
        break
      case 'tool_call':
        if (!toolCalls.some((c) => c.id === ev.call.id)) toolCalls.push(ev.call)
        break
      case 'replay':
        replay = ev.data
        break
      case 'usage':
        usage = mergeStepUsage(usage, ev.usage)
        break
      case 'notice':
        notice(run.chatId, ev.level, ev.text)
        break
      case 'retry_rollback':
        rollback()
        break
      case 'done':
        stopReason = ev.stopReason
        break
      default:
        break
    }
  }
  if (stopReason === 'error') throw new ProviderError('The keying response ended unexpectedly.', 'server')
  if (stopReason === 'context_window') throw new ProviderError('The keying conversation is too long for this model.', 'context_length')
  return { text, toolCalls, stopReason, ...(usage ? { usage } : {}), ...(replay !== undefined ? { replay } : {}) }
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
  // One collaboration can finish several lane runs; the session-level notice covers it.
  if (present && !run.collab) notifyEnd(run)
}

function release(run: Run): void {
  run.released = true
  if (run.emitTimer) {
    clearTimeout(run.emitTimer)
    run.emitTimer = undefined
  }
  if (run.collab) {
    // A collaboration lane: drop it from the lane registry; busy stays owned by the session.
    if (run.key && collabRuns.get(run.key) === run) collabRuns.delete(run.key)
    emitNow(run)
    chatStore.flush(run.chatId).catch((err) => console.error('[agent] could not save chat', err))
    return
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
  // Ultracode on: make the model proactively aware it can orchestrate (workflows / helper
  // branches) without being asked, and spell out the scope rules it must stay within.
  if (ultra.enabled) system = `${system}\n\n${ultracodeAwareness(ultra)}`
  // During a two-model collaboration, append this turn's role instructions after
  // the per-model prompt, so each model keeps its own system prompt and identity
  // and additionally knows whether it is planning, executing, or reviewing.
  if (target.collabRole) system = `${system}\n\n${collabSystem(target.collabRole)}`
  const promptKey = createHash('sha256').update(system).update('\u0000').update(JSON.stringify(specs)).digest('hex').slice(0, 16)
  const view: Chat = { ...chat, messages: chat.messages.map((m) => (m.id === message.id ? message : m)) }
  // In a collaboration, fold the other lane's turns into user messages so this model
  // sees its partner's work as input and the transcript keeps valid user/assistant alternation.
  const historyChat = target.collabLane ? flattenForLane(view, target.collabLane) : view
  const taskMessages = await toProviderMessages(historyChat, {
    providerId: target.providerId,
    model: target.model,
    vision: target.info?.vision,
    promptKey
  })
  const messages = run.keying && run.keyingDomain ? [...run.keying.taskMessages(run.keyingDomain), ...taskMessages] : taskMessages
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
    const taskContext: ProviderContext = run.keying ? {
      ...pctx,
      streamPolicy: {
        phase: 'task', runId: run.message.id,
        onFirstByte: () => clearKeyingProgress(run)
      }
    } : pctx
    const stream = streamWithRetry(definition, taskContext, req, {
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

  const responseText = message.blocks
    .filter((b): b is Extract<Block, { type: 'text' }> => b.type === 'text' && b.step === step)
    .map((b) => b.text)
    .join('\n')
  const declined = stopReason === 'refusal' || (!calls.length && looksLikeRefusal(responseText))
  if (declined && run.keying && run.keyingDomain) {
    run.keyingRefusalShape = keyingRefusalShape(responseText, stopReason)
    if (!run.keyingFallbackUsed) {
      run.keyingFallbackUsed = true
      message.blocks = message.blocks.filter((b) => b.step !== step)
      message.replay = message.replay?.filter((r) => r.step !== step)
      delete message.stopReason
      emitNow(run)
      notice(run.chatId, 'info', 'The task tripped a refusal. Adding an observation and retrying once without restarting bootstrap.')
      await run.keying.refineAfterRefusal(
        run.keyingDomain,
        `The previous task response tripped a refusal (${stopReason ?? 'text'}). Observe what changed, choose a different tool or prose move, and retry. Visible refusal: ${responseText.slice(0, 1000) || '(none)'}`,
        run.keyingRefusalShape
      )
      return runStep(run, target, definition, pctx, step, scratchpadDir)
    }
    message.stopReason = 'refusal'
  }
  if (stopReason === 'refusal' || message.stopReason === 'refusal') {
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
  return targetFor(providerId, model)
}

/** Resolve a provider config + model info into a Target (throws the same messages resolveTarget shows). */
function targetFor(providerId: ID, model: string): Target {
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

/**
 * The partner Target for a collaboration, or undefined for a normal single-model
 * run: when no partner is set, when it is the same model as the start, or when
 * the partner provider/model can no longer be resolved (degrade gracefully).
 */
function resolvePartnerTarget(chat: Chat, startTarget: Target): Target | undefined {
  const providerId = chat.partnerProviderId
  const model = chat.partnerModelId
  if (!providerId || !model) return undefined
  if (providerId === startTarget.providerId && model === startTarget.model) return undefined
  try {
    return targetFor(providerId, model)
  } catch {
    return undefined
  }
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
    // Keep the provider's own reason (login expired, plan lacks the model); same rule as describeProviderError.
    case 'auth':
      text =
        e.status === undefined
          ? sentence(e.message) || 'The provider rejected the login.'
          : ['The API key was rejected. Check it in Settings > Providers.', sentence(e.message)].filter(Boolean).join(' ')
      break
    case 'permission':
      text = ['This API key has no access to this model or endpoint.', sentence(e.message)].filter(Boolean).join(' ')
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
