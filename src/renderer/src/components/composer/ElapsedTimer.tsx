// Composer > ElapsedTimer.
//
// Shows how long the current run has been going. Finds the latest streaming
// assistant message in the active chat and ticks mm:ss / h:mm:ss since its
// createdAt. The timer only mounts while the chat is busy, so it stops cleanly
// when the run ends.

import { useEffect, useState } from 'react'
import { Timer } from 'lucide-react'
import { useApp } from '../../store/app'

function format(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return '0:00'
  const s = Math.floor(ms / 1000)
  const h = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  const sec = s % 60
  if (h > 0) return `${h}:${String(m).padStart(2, '0')}:${String(sec).padStart(2, '0')}`
  return `${m}:${String(sec).padStart(2, '0')}`
}

export function ElapsedTimer() {
  // startedAt comes from the latest streaming assistant message in the active
  // chat (= when this turn began). Falls back to "now" if nothing is streaming
  // yet (first tick after a send), so the timer always has a sensible value.
  const startedAt = useApp((s) => {
    const chat = s.activeChat
    if (!chat) return null
    for (let i = chat.messages.length - 1; i >= 0; i--) {
      const m = chat.messages[i]
      if (m?.role === 'assistant' && m.status === 'streaming') return m.createdAt
      if (m?.role === 'assistant' && (m.status === 'done' || m.status === 'error' || m.status === 'aborted')) break
    }
    return null
  })
  const [now, setNow] = useState(() => Date.now())

  useEffect(() => {
    const t = window.setInterval(() => setNow(Date.now()), 500)
    return () => window.clearInterval(t)
  }, [])

  const start = startedAt ?? now
  return (
    <span className="composer-timer mono-id" aria-label={`Elapsed ${format(now - start)}`} title="Elapsed time on this turn">
      <Timer size={12} aria-hidden />
      {format(now - start)}
    </span>
  )
}
