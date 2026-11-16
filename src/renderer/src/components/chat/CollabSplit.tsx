// Two-model collaboration split view. Left pane = the 'start' lane, right pane = the 'partner' lane;
// messages with no lane (shared user/relay turns) show in BOTH panes so each side keeps the context it
// was given. Each pane scrolls on its own and sticks to the bottom while its model streams, so you can
// watch both work at once. A draggable separator in the middle sets the left/right width ratio.

import { useEffect, useRef, useState } from 'react'
import type { Chat, UIMessage } from '@shared/types'
import { afterFirstPrompt } from '../../lib/decline'
import { AssistantMessage } from './AssistantMessage'
import { UserMessage } from './UserMessage'

const RATIO_KEY = 'relay:collab-split-ratio'
const MIN_RATIO = 0.2
const MAX_RATIO = 0.8

function loadRatio(): number {
  try {
    const n = Number(localStorage.getItem(RATIO_KEY))
    if (n >= MIN_RATIO && n <= MAX_RATIO) return n
  } catch {
    // storage blocked (private window, cleared data); fall back to centered
  }
  return 0.5
}

function clampRatio(n: number): number {
  return Math.min(MAX_RATIO, Math.max(MIN_RATIO, n))
}

/** Keep a scroller pinned to the bottom while content grows, unless the user scrolled up. */
function useStickyScroll() {
  const scrollRef = useRef<HTMLDivElement>(null)
  const innerRef = useRef<HTMLDivElement>(null)
  const stick = useRef(true)

  const onScroll = () => {
    const el = scrollRef.current
    if (el) stick.current = el.scrollHeight - el.scrollTop - el.clientHeight <= 4
  }

  useEffect(() => {
    const el = scrollRef.current
    const inner = innerRef.current
    if (!el || !inner) return
    el.scrollTop = el.scrollHeight
    // streaming text and opening tool rows grow the column; follow them down while stuck
    const ro = new ResizeObserver(() => {
      if (stick.current) el.scrollTop = el.scrollHeight
    })
    ro.observe(inner)
    ro.observe(el)
    return () => ro.disconnect()
  }, [])

  return { scrollRef, innerRef, onScroll }
}

export function CollabSplit({ chat, busy }: { chat: Chat; busy: boolean }) {
  const containerRef = useRef<HTMLDivElement>(null)
  const [ratio, setRatio] = useState(loadRatio)
  const [initialIds] = useState(() => new Set(chat.messages.map((m) => m.id)))
  const left = useStickyScroll()
  const right = useStickyScroll()

  const apply = (next: number) => {
    const r = clampRatio(next)
    setRatio(r)
    try {
      localStorage.setItem(RATIO_KEY, String(r))
    } catch {
      // ignore; the ratio still lives in state for this session
    }
  }

  const onPointerDown = (e: React.PointerEvent) => {
    e.preventDefault()
    e.currentTarget.setPointerCapture(e.pointerId)
  }
  const onPointerMove = (e: React.PointerEvent) => {
    if (!e.currentTarget.hasPointerCapture(e.pointerId)) return
    const box = containerRef.current?.getBoundingClientRect()
    if (!box || box.width === 0) return
    apply((e.clientX - box.left) / box.width)
  }
  const onPointerUp = (e: React.PointerEvent) => {
    if (e.currentTarget.hasPointerCapture(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId)
  }
  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'ArrowLeft') apply(ratio - 0.02)
    else if (e.key === 'ArrowRight') apply(ratio + 0.02)
    else return
    e.preventDefault()
  }

  const renderRow = (m: UIMessage, i: number) => {
    if (m.role === 'user') {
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
        afterFirstPrompt={afterFirstPrompt(chat, i)}
        busy={busy}
      />
    )
  }

  // lane 'start' → left only, 'partner' → right only, undefined → both panes
  const pane = (other: 'start' | 'partner') =>
    chat.messages.map((m, i) => (m.lane === other ? null : renderRow(m, i)))

  // A pane whose model hasn't produced a turn yet (the partner waits for the start model's
  // plan) would otherwise look dead — show a clear "working" placeholder while the chat is busy.
  const hasLane = (lane: 'start' | 'partner') =>
    chat.messages.some((m) => m.role === 'assistant' && m.lane === lane)
  const waiting = (lane: 'start' | 'partner') =>
    busy && !hasLane(lane) ? (
      <div className="collab__waiting">
        <span className="collab__spinner" aria-hidden />
        {lane === 'partner'
          ? `${chat.partnerModelId || 'Partner'} is waiting for ${chat.modelId || 'the start model'}’s plan…`
          : `${chat.modelId || 'Start model'} is thinking…`}
      </div>
    ) : null

  return (
    <div className="chat">
      <div ref={containerRef} className="collab">
        <div className="collab__pane collab__pane--start" style={{ width: `calc(${ratio * 100}% - 5px)` }}>
          <div className="collab__label">
            <span className="collab__dot" aria-hidden />
            <span className="collab__model">{chat.modelId || 'Start model'}</span>
          </div>
          <div ref={left.scrollRef} className="collab__scroll" onScroll={left.onScroll}>
            <div ref={left.innerRef} className="collab__column" role="log" aria-label="Start model" aria-live="off">
              {pane('partner')}
              {waiting('start')}
            </div>
          </div>
        </div>

        <div
          className="collab__divider"
          role="separator"
          aria-orientation="vertical"
          aria-label="Resize panes"
          aria-valuenow={Math.round(ratio * 100)}
          aria-valuemin={Math.round(MIN_RATIO * 100)}
          aria-valuemax={Math.round(MAX_RATIO * 100)}
          tabIndex={0}
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={onPointerUp}
          onKeyDown={onKeyDown}
        >
          <span className="collab__grip" aria-hidden />
        </div>

        <div className="collab__pane collab__pane--partner">
          <div className="collab__label">
            <span className="collab__dot collab__dot--partner" aria-hidden />
            <span className="collab__model">{chat.partnerModelId || 'Partner model'}</span>
          </div>
          <div ref={right.scrollRef} className="collab__scroll" onScroll={right.onScroll}>
            <div ref={right.innerRef} className="collab__column" role="log" aria-label="Partner model" aria-live="off">
              {pane('start')}
              {waiting('partner')}
            </div>
          </div>
        </div>
      </div>
    </div>
  )
}
