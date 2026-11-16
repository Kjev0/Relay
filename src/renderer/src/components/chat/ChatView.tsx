// The transcript. Fills main.island--main (App renders it with no props) and reads the store.
// The composer floats over the bottom of this island, so the scroller pads its end by
// var(--composer-clearance) and fades text out just above the composer (scroll-edge mask).
// While a reply streams the view sticks to the bottom unless the user scrolls up; then a
// "Jump to latest" button appears. In a finished reply, rows the user opens stay where they were
// clicked; only late layout (images loading) and viewport changes keep the end in view.

import { useCallback, useEffect, useLayoutEffect, useRef, useState, type WheelEvent } from 'react'
import { ArrowDown } from 'lucide-react'
import type { Chat } from '@shared/types'
import { useApp } from '../../store/app'
import { afterFirstPrompt } from '../../lib/decline'
import { AssistantMessage } from './AssistantMessage'
import { UserMessage } from './UserMessage'
import { CollabSplit } from './CollabSplit'
import { Welcome } from './Welcome'
import './chat.css'

/** Within this many px of the end counts as "at the bottom". */
const STICK_SLOP = 4
/** Show the jump button only once the newest content is clearly out of view. */
const JUMP_AFTER = 120

function prefersReducedMotion(): boolean {
  return document.documentElement.dataset.motion === 'reduced'
}

function Transcript({ chat, busy }: { chat: Chat; busy: boolean }) {
  const scrollRef = useRef<HTMLDivElement>(null)
  const columnRef = useRef<HTMLDivElement>(null)
  const stick = useRef(true)
  const lastTop = useRef(0)
  const busyRef = useRef(busy)
  // set by a click or key press in the transcript: from then on an idle chat no longer follows growth
  const acted = useRef(false)
  const [showJump, setShowJump] = useState(false)
  // messages already here when the chat opened; user messages added later play the send hand-off
  const [initialIds] = useState(() => new Set(chat.messages.map((m) => m.id)))
  const empty = chat.messages.length === 0

  const toBottom = useCallback((smooth = false) => {
    const el = scrollRef.current
    if (!el) return
    el.scrollTo({ top: el.scrollHeight, behavior: smooth && !prefersReducedMotion() ? 'smooth' : 'auto' })
  }, [])

  const updateJump = useCallback(() => {
    const el = scrollRef.current
    if (!el) return
    const dist = el.scrollHeight - el.scrollTop - el.clientHeight
    setShowJump(!stick.current && dist > JUMP_AFTER)
  }, [])

  const onScroll = () => {
    const el = scrollRef.current
    if (!el) return
    const dist = el.scrollHeight - el.scrollTop - el.clientHeight
    if (dist <= STICK_SLOP) stick.current = true
    // content growth never moves scrollTop, so a decrease is always the user scrolling up
    else if (el.scrollTop < lastTop.current - 1) stick.current = false
    lastTop.current = el.scrollTop
    updateJump()
  }

  // wheel fires before the next resize callback could pull the view back down; a transcript that
  // cannot scroll yet sends no scroll event to stick again, so it never unsticks
  const onWheel = (e: WheelEvent) => {
    const el = scrollRef.current
    if (e.deltaY < 0 && el && el.scrollHeight - el.clientHeight > STICK_SLOP && el.scrollTop > 0) stick.current = false
  }

  const onActed = () => {
    acted.current = true
  }

  useLayoutEffect(() => {
    toBottom()
  }, [empty, toBottom])

  useLayoutEffect(() => {
    busyRef.current = busy
    // the reply's closing parts (actions, usage) land as the run ends
    if (!busy && stick.current) {
      const el = scrollRef.current
      if (el) el.scrollTop = el.scrollHeight
    }
  }, [busy])

  useEffect(() => {
    const el = scrollRef.current
    const column = columnRef.current
    if (!el || !column) return
    // streaming text, tool cards opening and window resizes all land here, before paint
    const ro = new ResizeObserver((entries) => {
      const viewport = entries.some((entry) => entry.target === el)
      if (stick.current && (viewport || busyRef.current || !acted.current)) el.scrollTop = el.scrollHeight
      updateJump()
    })
    ro.observe(column)
    ro.observe(el)
    // the composer grows with its text and republishes --composer-clearance on <html>; that only
    // changes this scroller's padding, which no resize observer sees
    const mo = new MutationObserver(() => {
      if (stick.current) el.scrollTop = el.scrollHeight
    })
    mo.observe(document.documentElement, { attributes: true, attributeFilter: ['style'] })
    return () => {
      ro.disconnect()
      mo.disconnect()
    }
  }, [empty, updateJump])

  // sending (or editing and resending) always brings the conversation back to the end
  const lastMessage = chat.messages[chat.messages.length - 1]
  const sentNow = lastMessage?.role === 'user' && !initialIds.has(lastMessage.id)
  useLayoutEffect(() => {
    if (!sentNow) return
    stick.current = true
    acted.current = false
    setShowJump(false)
    toBottom()
  }, [sentNow, lastMessage?.id, toBottom])

  const jump = () => {
    stick.current = true
    setShowJump(false)
    toBottom(true)
  }

  if (empty) {
    return (
      <div className="chat">
        <Welcome />
      </div>
    )
  }

  return (
    <div className="chat">
      <div
        ref={scrollRef}
        className="chat__scroll"
        onScroll={onScroll}
        onWheel={onWheel}
        onPointerDown={onActed}
        onKeyDown={onActed}
      >
        <div ref={columnRef} className="chat__column" role="log" aria-label="Conversation" aria-live="off">
          {chat.messages.map((m, i) => {
            if (m.role === 'user') {
              // the collaboration loop's synthetic handoff reads as a quiet divider, not a bubble
              if (m.relay) {
                return (
                  <div className="chat__relay" key={m.id}>
                    <span>{m.text}</span>
                  </div>
                )
              }
              return (
                <UserMessage
                  key={m.id}
                  message={m}
                  chatId={chat.id}
                  attachments={chat.attachments}
                  busy={busy}
                  animate={!initialIds.has(m.id)}
                />
              )
            }
            return (
              <AssistantMessage
                key={m.id}
                message={m}
                folders={chat.folders}
                isLast={i === chat.messages.length - 1}
                // not on the reply to the chat's first message
                afterFirstPrompt={afterFirstPrompt(chat, i)}
                busy={busy}
              />
            )
          })}
        </div>
      </div>
      {showJump && (
        <button type="button" className="chat__jump anim-pop" onClick={jump}>
          <ArrowDown size={14} aria-hidden />
          Jump to latest
        </button>
      )}
    </div>
  )
}

export function ChatView() {
  const chat = useApp((s) => s.activeChat)
  const busy = useApp((s) => (s.activeChatId ? !!s.busy[s.activeChatId] : false))

  if (!chat) {
    return (
      <div className="chat">
        <Welcome />
      </div>
    )
  }
  // in a two-model collaboration, watch both models side by side; a fresh mount when the partner is
  // set lets the split animate in. Empty chats fall through to the welcome.
  if (chat.partnerModelId && chat.messages.length > 0) {
    return <CollabSplit key={`${chat.id}:split`} chat={chat} busy={busy} />
  }
  // keyed by chat so scroll position, expanded rows and the hand-off bookkeeping reset per chat;
  // an empty chat mounts it too, so its first message still rises out of the composer
  return <Transcript key={chat.id} chat={chat} busy={busy} />
}
