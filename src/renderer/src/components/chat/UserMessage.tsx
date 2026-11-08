// A user turn: a right-aligned ink card with the text as typed, its attachments, and Copy / Edit on
// hover. Editing resends from this point, which removes every reply after it.

import { memo, useEffect, useRef, useState, type KeyboardEvent } from 'react'
import { Check, ChevronRight, Copy, File, FileText, FileType, Image as ImageIcon, Pencil, Scissors } from 'lucide-react'
import type { Attachment, ID, UserMessage as UserMsg } from '@shared/types'
import { api } from '../../lib/bridge'
import { formatBytes, formatDateTime, formatTime } from '../../lib/format'
import { useApp } from '../../store/app'
import { Button, Chip, IconButton, TextArea, cx } from '../ui'
import { useCopy } from './useCopy'

const KIND_ICON = { text: FileText, image: ImageIcon, pdf: FileType, binary: File } as const

// data: URLs survive chat switches; small cap so a long session does not hoard images
const previews = new Map<ID, string | null>()
const MAX_PREVIEWS = 48

function remember(id: ID, url: string | null): void {
  previews.set(id, url)
  if (previews.size > MAX_PREVIEWS) previews.delete(previews.keys().next().value as ID)
}

function attachmentTitle(a: Attachment): string {
  return `${a.originalPath ?? a.name}, ${formatBytes(a.size)}`
}

function ImageAttachment({ chatId, attachment }: { chatId: ID; attachment: Attachment }) {
  const [src, setSrc] = useState<string | null | undefined>(() => previews.get(attachment.id))
  useEffect(() => {
    if (previews.has(attachment.id)) return
    let live = true
    api.workspace
      .attachmentPreview(chatId, attachment.id)
      .catch(() => null)
      .then((url) => {
        remember(attachment.id, url)
        if (live) setSrc(url)
      })
    return () => {
      live = false
    }
  }, [chatId, attachment.id])

  if (!src) return <Chip icon={ImageIcon} label={attachment.name} title={attachmentTitle(attachment)} />
  return <img className="msg-user__thumb" src={src} alt={attachment.name} title={attachmentTitle(attachment)} draggable={false} />
}

const LONG_CHARS = 1200
const LONG_LINES = 16

const SUMMARY_OPEN = '<prior_conversation_summary>\n'
const SUMMARY_CLOSE = '\n</prior_conversation_summary>'

/** Return just the summary body for display (the model still sees the full text). */
function stripWrapper(text: string): string {
  if (text.startsWith(SUMMARY_OPEN) && text.endsWith(SUMMARY_CLOSE)) {
    return text.slice(SUMMARY_OPEN.length, text.length - SUMMARY_CLOSE.length)
  }
  return text
}

export interface UserMessageProps {
  message: UserMsg
  chatId: ID
  attachments: Attachment[]
  busy: boolean
  /** Play the send hand-off (only for messages sent while this chat is open). */
  animate: boolean
}

export const UserMessage = memo(function UserMessage({ message, chatId, attachments, busy, animate }: UserMessageProps) {
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState(message.text)
  const [expanded, setExpanded] = useState(false)
  const [copied, copy] = useCopy()
  const editRef = useRef<HTMLTextAreaElement>(null)

  if (message.compacted) {
    // Synthesized by auto-compaction. Not editable, not resendable; its
    // "text" is the summary the model will see on its next turn, shown here
    // in a collapsed disclosure so the transcript stays tidy.
    const summary = stripWrapper(message.text)
    return (
      <article className={cx('msg msg--compacted', animate && 'anim-rise')} aria-label="Older messages compacted">
        <details className="msg-compact">
          <summary className="msg-compact__head">
            <Scissors size={14} aria-hidden className="msg-compact__icon" />
            <span className="msg-compact__label">Older messages compacted into a summary</span>
            <ChevronRight size={14} aria-hidden className="msg-compact__chevron" />
          </summary>
          <pre className="msg-compact__body selectable">{summary || '(empty summary)'}</pre>
        </details>
      </article>
    )
  }

  const files = message.attachmentIds
    .map((id) => attachments.find((a) => a.id === id))
    .filter((a): a is Attachment => !!a)
  const images = files.filter((a) => a.kind === 'image')
  const others = files.filter((a) => a.kind !== 'image')
  const long = message.text.length > LONG_CHARS || message.text.split('\n').length > LONG_LINES

  useEffect(() => {
    if (!editing) return
    const el = editRef.current
    if (!el) return
    el.focus({ preventScroll: true })
    el.setSelectionRange(el.value.length, el.value.length)
  }, [editing])

  const startEdit = () => {
    setDraft(message.text)
    setEditing(true)
  }

  const submit = () => {
    const text = draft.trim()
    if (!text || busy) return
    setEditing(false)
    void useApp.getState().editAndResend(message.id, text)
  }

  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.nativeEvent.isComposing) return
    if (e.key === 'Escape') {
      // handled here so the app-level Escape (stop the run) does not fire too
      e.preventDefault()
      setEditing(false)
    } else if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault()
      submit()
    }
  }

  if (editing) {
    return (
      <article className="msg msg--user is-editing">
        <TextArea
          ref={editRef}
          className="msg-user__edit"
          aria-label="Edit message"
          autoGrow
          maxRows={14}
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={onKeyDown}
        />
        <div className="msg-user__edit-bar">
          <span className="msg-user__edit-hint t-meta">
            {files.length
              ? 'Sending removes the replies after this message. Its attachments are sent again.'
              : 'Sending removes the replies after this message.'}
          </span>
          <Button size="sm" variant="ghost" onClick={() => setEditing(false)}>
            Cancel
          </Button>
          <Button size="sm" variant="primary" disabled={!draft.trim() || busy} onClick={submit}>
            Send
          </Button>
        </div>
      </article>
    )
  }

  return (
    <article className={cx('msg msg--user', animate && 'anim-rise')}>
      {files.length > 0 && (
        <div className="msg-user__files">
          {images.map((a) => (
            <ImageAttachment key={a.id} chatId={chatId} attachment={a} />
          ))}
          {others.map((a) => (
            <Chip key={a.id} icon={KIND_ICON[a.kind]} label={a.name} title={attachmentTitle(a)} />
          ))}
        </div>
      )}
      <div className="msg-user__row">
        {/* actions sit beside the card so they take no vertical space when hidden */}
        <div className="msg__foot msg__foot--user">
          <time className="num" dateTime={new Date(message.createdAt).toISOString()} title={formatDateTime(message.createdAt)}>
            {formatTime(message.createdAt)}
          </time>
          {message.text && (
            <IconButton size="sm" icon={copied ? Check : Copy} label={copied ? 'Copied' : 'Copy message'} onClick={() => copy(message.text)} />
          )}
          <IconButton
            size="sm"
            icon={Pencil}
            label={busy ? 'Stop the reply to edit' : 'Edit and resend'}
            disabled={busy}
            onClick={startEdit}
          />
        </div>
        {message.text && (
          <div className="msg-user__card">
            <div className={cx('msg-user__text selectable', long && !expanded && 'is-clamped')}>{message.text}</div>
            {long && (
              <button type="button" className="msg-user__more" aria-expanded={expanded} onClick={() => setExpanded((x) => !x)}>
                {expanded ? 'Show less' : 'Show all'}
              </button>
            )}
          </div>
        )}
      </div>
    </article>
  )
})
