// One tool call in the transcript: a 28px row (icon, label, meta, status) that opens in place.
// A call waiting for approval is always open and carries the approval row.

import { memo, useEffect, useId, useMemo, useRef, useState, type KeyboardEvent } from 'react'
import { Ban, Check, ChevronRight, Clock, Pause, X } from 'lucide-react'
import type { ApprovalDecision, ToolStatus } from '@shared/types'
import { formatDuration, plural } from '../../lib/format'
import { useApp } from '../../store/app'
import { Button, Spinner, TextField, cx } from '../ui'
import { DiffStatsLabel, diffStats } from './DiffView'
import { ToolDetails } from './ToolDetails'
import { alwaysAllowScope, approvalQuestion, labelText, toolIcon, toolLabel, type ToolBlock } from './toolMeta'

const str = (v: unknown): string => (typeof v === 'string' ? v : '')

function StatusMark({ status }: { status: ToolStatus }) {
  switch (status) {
    case 'running':
      return (
        <span className="tool__status">
          <Spinner size={14} label="Running" />
        </span>
      )
    case 'pending':
      return (
        <span className="tool__status">
          <Clock size={14} aria-hidden />
          <span className="sr-only">Queued</span>
        </span>
      )
    case 'done':
      return (
        <span className="tool__status tool__status--done">
          <Check size={14} aria-hidden />
          <span className="sr-only">Done</span>
        </span>
      )
    case 'error':
      return (
        <span className="tool__status tool__status--error">
          <X size={14} aria-hidden />
          Failed
        </span>
      )
    case 'denied':
      return (
        <span className="tool__status tool__status--quiet">
          <Ban size={14} aria-hidden />
          Denied
        </span>
      )
    case 'interrupted':
      return (
        <span className="tool__status tool__status--quiet">
          <Pause size={14} aria-hidden />
          Stopped
        </span>
      )
    case 'awaiting_approval':
      return <span className="tool__status tool__status--waiting">Needs your approval</span>
  }
}

/** Short facts shown at the right end of the row. */
function Meta({ block }: { block: ToolBlock }) {
  const d = block.display
  const input = block.input
  // edit_file previews are exact; a write_file without a result may overwrite a file we have not seen
  const before = d?.kind === 'diff' ? d.before : !d && block.name === 'edit_file' ? str(input.old_string) : undefined
  const after = d?.kind === 'diff' ? d.after : !d && block.name === 'edit_file' ? str(input.new_string) : undefined
  const stats = useMemo(
    () => (before !== undefined && after !== undefined ? diffStats(before, after) : null),
    [before, after]
  )

  const parts: string[] = []
  if (d?.kind === 'command') {
    if (d.exitCode !== 0 && d.exitCode !== null) parts.push(`exit ${d.exitCode}`)
    if (block.startedAt && block.endedAt && block.endedAt - block.startedAt >= 1000) {
      parts.push(formatDuration(block.endedAt - block.startedAt))
    }
  } else if (d?.kind === 'list' && block.name !== 'todo_write') {
    const n = d.items.length
    if (block.name === 'list_dir') parts.push(plural(n, 'entry', 'entries'))
    else if (block.name === 'grep') parts.push(plural(n, 'match', 'matches'))
    else parts.push(plural(n, 'file'))
  }

  if (!stats && parts.length === 0) return null
  return (
    <span className="tool__meta">
      {stats && <DiffStatsLabel stats={stats} />}
      {parts.map((p) => (
        <span key={p} className="num">
          {p}
        </span>
      ))}
    </span>
  )
}

function ApprovalRow({ block, question }: { block: ToolBlock; question: string }) {
  const [feedback, setFeedback] = useState('')
  const [sent, setSent] = useState<ApprovalDecision | null>(null)
  const groupRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    // take focus only when nobody is typing elsewhere (the composer keeps its caret). It goes to the card,
    // never to Allow, so a stray Enter or Space cannot approve a call nobody has read; Tab reaches the buttons
    const active = document.activeElement
    if (!active || active === document.body) groupRef.current?.focus({ preventScroll: true })
  }, [])

  const respond = (decision: ApprovalDecision) => {
    if (sent) return
    const note = decision === 'deny' ? feedback.trim() || undefined : undefined
    setSent(decision)
    void useApp
      .getState()
      .respondApproval(block.id, decision, note)
      .finally(() => setSent(null))
  }

  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Enter' && !e.nativeEvent.isComposing && feedback.trim()) {
      e.preventDefault()
      respond('deny')
    }
  }

  const hasNote = feedback.trim() !== ''
  return (
    <div ref={groupRef} className="tool-approval" role="group" aria-label={question} tabIndex={-1}>
      <div className="tool-approval__question">{question}</div>
      <div className="tool-approval__actions">
        <Button variant="primary" size="sm" loading={sent === 'allow'} disabled={!!sent} onClick={() => respond('allow')}>
          Allow once
        </Button>
        <Button
          size="sm"
          title={alwaysAllowScope(block.name)}
          loading={sent === 'allow-always'}
          disabled={!!sent}
          onClick={() => respond('allow-always')}
        >
          Always allow in this chat
        </Button>
        <Button
          size="sm"
          variant="ghost"
          title={hasNote ? 'Deny and send your note to the AI' : 'Deny and stop this reply'}
          loading={sent === 'deny'}
          disabled={!!sent}
          onClick={() => respond('deny')}
        >
          {hasNote ? 'Deny and send' : 'Deny'}
        </Button>
        <TextField
          size="sm"
          className="tool-approval__feedback"
          aria-label="Tell the AI what to do instead"
          placeholder="Tell the AI what to do instead"
          value={feedback}
          disabled={!!sent}
          onChange={(e) => setFeedback(e.target.value)}
          onKeyDown={onKeyDown}
        />
      </div>
    </div>
  )
}

export interface ToolCardProps {
  block: ToolBlock
  folders: string[]
}

export const ToolCard = memo(function ToolCard({ block, folders }: ToolCardProps) {
  const [open, setOpen] = useState(false)
  const bodyId = useId()
  const awaiting = block.status === 'awaiting_approval'
  const expanded = awaiting || open
  const Icon = toolIcon(block.name)
  const label = toolLabel(block, folders)
  const title = labelText(label)

  const rowContent = (
    <>
      <Icon className="tool__icon" aria-hidden />
      <span className="tool__label truncate">
        <span className="tool__verb">{label.verb}</span>
        {label.target && <span className="tool__target mono-id">{label.target}</span>}
        {label.note && <span className="tool__note">{label.note}</span>}
      </span>
      <Meta block={block} />
      <StatusMark status={block.status} />
      {!awaiting && <ChevronRight size={14} className="tool__chev" aria-hidden />}
    </>
  )

  return (
    <div className={cx('tool', `tool--${block.status}`, expanded && 'is-open', awaiting && 'tool--approval')}>
      {awaiting ? (
        <div className="tool__row" title={title}>
          {rowContent}
        </div>
      ) : (
        <button
          type="button"
          className="tool__row"
          title={title}
          aria-expanded={open}
          aria-controls={open ? bodyId : undefined}
          onClick={() => setOpen((o) => !o)}
        >
          {rowContent}
        </button>
      )}
      {expanded && (
        <div id={bodyId} className="tool__body">
          <ToolDetails block={block} folders={folders} />
        </div>
      )}
      {awaiting && <ApprovalRow block={block} question={approvalQuestion(block)} />}
    </div>
  )
})
