import type { KeyingProgress as Progress } from '@shared/types'
import { Spinner } from '../ui/Spinner'

export function KeyingProgress({ progress }: { progress: Progress }) {
  if (progress.phase === 'clear') return null
  const text = progress.phase === 'ready' ? `Keyed for ${progress.domain} — sending task`
    : progress.phase === 'probe' ? `Keying complete — checking ${progress.domain} (optional, up to 5s)`
    : `Keying step ${progress.step}/5 — ${progress.stage}`
  return (
    <div className="msg__working" role="status" aria-live="polite" aria-atomic="true">
      <Spinner size={14} />
      <span>{text}</span>
    </div>
  )
}
