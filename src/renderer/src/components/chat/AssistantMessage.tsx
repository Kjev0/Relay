// An assistant turn: no bubble, just its blocks in order. Text is markdown, reasoning is a collapsed
// "Thinking" disclosure, consecutive tool calls stack as dense rows. A caret marks where text is still
// arriving; a one-line note says why a reply ended early; the footer (copy, model, tokens) shows on hover.

import { memo, useEffect, useMemo, useState } from 'react'
import { Ban, ChevronRight, CirclePause, CircleStop, Copy, Check, Hand, Play, RotateCw, TriangleAlert, type LucideIcon } from 'lucide-react'
import type { AssistantMessage as AssistantMsg, AssistantStopReason, Block } from '@shared/types'
import { formatDateTime, formatNumber, formatTime, formatTokens } from '../../lib/format'
import { useApp } from '../../store/app'
import { Button, IconButton, Spinner, cx } from '../ui'
import { Markdown } from './Markdown'
import { ToolCard } from './ToolCard'
import type { ToolBlock } from './toolMeta'
import { useCopy } from './useCopy'

type Group =
  | { kind: 'text'; key: string; text: string; last: boolean }
  | { kind: 'reasoning'; key: string; text: string; last: boolean }
  | { kind: 'tools'; key: string; tools: ToolBlock[] }

function groupBlocks(blocks: Block[]): Group[] {
  const groups: Group[] = []
  blocks.forEach((b, i) => {
    const last = i === blocks.length - 1
    if (b.type === 'tool') {
      const prev = groups[groups.length - 1]
      if (prev?.kind === 'tools') prev.tools.push(b)
      else groups.push({ kind: 'tools', key: `tools-${b.id}`, tools: [b] })
    } else if (b.text.trim() || (last && b.type === 'reasoning')) {
      groups.push({ kind: b.type, key: `${b.type}-${i}`, text: b.text, last })
    }
  })
  return groups
}

function Reasoning({ text, active }: { text: string; active: boolean }) {
  const [open, setOpen] = useState(false)
  return (
    <div className={cx('msg-think', open && 'is-open')}>
      <button type="button" className="msg-think__toggle" aria-expanded={open} onClick={() => setOpen((o) => !o)}>
        <ChevronRight size={14} className="msg-think__chev" aria-hidden />
        <span>Thinking</span>
        {active && <Spinner size={12} />}
      </button>
      {open && (text.trim() ? <Markdown text={text} className="msg-think__body" /> : <div className="msg-think__body t-meta">Nothing yet</div>)}
    </div>
  )
}

function ErrorPanel({ error, canRetry, busy }: { error?: string; canRetry: boolean; busy: boolean }) {
  return (
    <div className="msg-error" role="alert">
      <TriangleAlert size={16} className="msg-error__icon" aria-hidden />
      <div className="msg-error__body">
        <div className="msg-error__title">The reply stopped with an error</div>
        <div className="msg-error__text selectable">{error?.trim() || 'The provider returned no details.'}</div>
      </div>
      {canRetry && (
        <Button size="sm" icon={RotateCw} disabled={busy} onClick={() => void useApp.getState().regenerate()}>
          Retry
        </Button>
      )}
    </div>
  )
}

interface StopNoteText {
  icon: LucideIcon
  text: string
}

// Worded after how main ends a run (agent/runner.ts). A normal end has no stopReason and shows nothing.
const STOP_NOTES: Record<AssistantStopReason, StopNoteText> = {
  max_steps: { icon: CirclePause, text: 'Step limit reached (Settings > Agent). Send "continue" to keep going.' },
  max_tokens: { icon: CirclePause, text: 'The reply hit the output token limit. Send "continue" to pick up where it stopped.' },
  refusal: { icon: Ban, text: 'The model declined this request.' },
  denied: { icon: Hand, text: 'Stopped because you denied a tool call.' }
}
const STOPPED: StopNoteText = { icon: CircleStop, text: 'Stopped' }

// shortcut: a phrase match on how the reply opens, so it misses declines worded some other way
const DECLINE_RE =
  /^\s*(?:i'?m sorry,? but |sorry,? (?:but )?|i apologi[sz]e,? but |unfortunately,? )?i(?:'m| am) (?:not able|unable) to\b|^\s*(?:i'?m sorry,? but |sorry,? (?:but )?|i apologi[sz]e,? but |unfortunately,? )?i (?:can'?t|cannot|can not|won'?t|will not|must decline|have to decline|don'?t feel comfortable)\b/i

/** Stopped by the output token or step limit: "Continue." picks it up (also on the first prompt's reply). */
function hitLimit(message: AssistantMsg): boolean {
  return message.status === 'done' && (message.stopReason === 'max_tokens' || message.stopReason === 'max_steps')
}

/** The model refused: a refusal stop, or a reply whose text opens with a decline. */
function declined(message: AssistantMsg): boolean {
  if (message.status !== 'done') return false
  if (message.stopReason === 'refusal') return true
  const first = message.blocks.find((b): b is Extract<Block, { type: 'text' }> => b.type === 'text' && !!b.text.trim())
  return !!first && DECLINE_RE.test(first.text.replace(/[‘’]/g, "'"))
}

/** Why the reply ended early: the user's stop, or a stopReason main recorded on a finished reply. */
function StopNote({ message }: { message: AssistantMsg }) {
  const reason = message.stopReason
  const note =
    message.status === 'aborted'
      ? STOPPED
      : // a reason written by a newer version has no note
        message.status === 'done' && reason && Object.hasOwn(STOP_NOTES, reason)
        ? STOP_NOTES[reason]
        : undefined
  if (!note) return null
  const { icon: Icon, text } = note
  return (
    <div className="msg__stopped t-meta">
      <Icon size={14} aria-hidden />
      {text}
    </div>
  )
}

function Footer({ message, isLast, busy }: { message: AssistantMsg; isLast: boolean; busy: boolean }) {
  const [copied, copy] = useCopy()
  const text = message.blocks
    .filter((b): b is Extract<Block, { type: 'text' }> => b.type === 'text')
    .map((b) => b.text.trim())
    .filter(Boolean)
    .join('\n\n')
  const u = message.usage
  const usageTitle = u
    ? [
        u.inputTokens !== undefined && `${formatNumber(u.inputTokens)} input tokens`,
        u.cacheReadTokens ? `${formatNumber(u.cacheReadTokens)} read from cache` : '',
        u.cacheWriteTokens ? `${formatNumber(u.cacheWriteTokens)} written to cache` : '',
        u.outputTokens !== undefined && `${formatNumber(u.outputTokens)} output tokens`
      ]
        .filter(Boolean)
        .join(', ')
    : undefined

  return (
    <div className={cx('msg__foot', isLast && 'is-pinned')}>
      {text && <IconButton size="sm" icon={copied ? Check : Copy} label={copied ? 'Copied' : 'Copy reply'} onClick={() => copy(text)} />}
      {isLast && message.status !== 'error' && (
        <IconButton size="sm" icon={RotateCw} label="Regenerate reply" disabled={busy} onClick={() => void useApp.getState().regenerate()} />
      )}
      {message.model && <span className="msg__model mono-id truncate">{message.model}</span>}
      {u && (u.inputTokens !== undefined || u.outputTokens !== undefined) && (
        <span className="num" title={usageTitle}>
          {formatTokens(u.inputTokens)} in, {formatTokens(u.outputTokens)} out
        </span>
      )}
      <time className="num" dateTime={new Date(message.createdAt).toISOString()} title={formatDateTime(message.createdAt)}>
        {formatTime(message.createdAt)}
      </time>
    </div>
  )
}

/**
 * Idle filler shown while the model is between steps (no visible text yet or
 * right after a tool returned). Rotates a short pool of friendly phrases every
 * few seconds so a long stall never looks stuck. A blinking caret rides along.
 */
const WORKING_PHRASES: string[] = [
  'Working on it, boss',
  'Cooking something up',
  'Looking at today\'s weather',
  'Threading the needle',
  'Reading between the lines',
  'Checking the map',
  'Warming up the kettle',
  'Sharpening my pencil',
  'Chewing on it',
  'Peering into the void',
  'Consulting the oracle',
  'Tying my shoelaces',
  'Rolling up my sleeves'
]
const IDLE_SWITCH_MS = 3200

function WorkingPlaceholder() {
  const [i, setI] = useState(() => Math.floor(Math.random() * WORKING_PHRASES.length))
  useEffect(() => {
    const t = window.setInterval(() => setI((v) => (v + 1) % WORKING_PHRASES.length), IDLE_SWITCH_MS)
    return () => window.clearInterval(t)
  }, [])
  return (
    <div className="msg__working" aria-live="polite">
      <span key={i} className="msg__working-text">
        {WORKING_PHRASES[i]}
      </span>
      <span className="msg__working-dots" aria-hidden>
        <span />
        <span />
        <span />
      </span>
    </div>
  )
}

export interface AssistantMessageProps {
  message: AssistantMsg
  folders: string[]
  isLast: boolean
  /** False for the reply to the chat's first message, which gets no Continue button. */
  afterFirstPrompt: boolean
  busy: boolean
}

export const AssistantMessage = memo(function AssistantMessage({ message, folders, isLast, afterFirstPrompt, busy }: AssistantMessageProps) {
  const streaming = message.status === 'streaming'
  const groups = useMemo(() => groupBlocks(message.blocks), [message.blocks])
  const last = message.blocks[message.blocks.length - 1]
  // the model is between steps (nothing visible is moving): show a lone caret so the turn never looks stuck
  const idle =
    streaming &&
    (!last ||
      (last.type === 'text' && !last.text.trim()) ||
      (last.type === 'tool' && (last.status === 'done' || last.status === 'error' || last.status === 'denied')))

  return (
    <article className="msg msg--assistant" aria-busy={streaming || undefined}>
      {groups.map((g) => {
        if (g.kind === 'text') {
          return <Markdown key={g.key} text={g.text} className={cx('msg-text', streaming && g.last && 'is-streaming')} />
        }
        if (g.kind === 'reasoning') return <Reasoning key={g.key} text={g.text} active={streaming && g.last} />
        return (
          <div key={g.key} className="msg-tools">
            {g.tools.map((t) => (
              <ToolCard key={t.id} block={t} folders={folders} />
            ))}
          </div>
        )
      })}
      {idle && <WorkingPlaceholder />}
      {message.status === 'error' && <ErrorPanel error={message.error} canRetry={isLast} busy={busy} />}
      <StopNote message={message} />
      {isLast && ((afterFirstPrompt && declined(message)) || hitLimit(message)) && (
        <div className="msg__continue">
          <Button size="sm" icon={Play} disabled={busy} onClick={() => void useApp.getState().sendText('Continue.')}>
            Continue
          </Button>
        </div>
      )}
      {!streaming && <Footer message={message} isLast={isLast} busy={busy} />}
    </article>
  )
})
