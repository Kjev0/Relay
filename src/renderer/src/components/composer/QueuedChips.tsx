// Composer > QueuedChips.
//
// Shown at the top of the composer bar when the user queued messages while
// the AI was still working. Each queued prompt is a small chip with a hint of
// its text and a cancel button. The store drains them (oldest first) when the
// current run finishes.

import { Clock, X } from 'lucide-react'
import { useApp, type QueuedPrompt } from '../../store/app'
import { IconButton } from '../ui'
import { formatSendAt } from './timer'

function preview(text: string, max = 80): string {
  const t = text.trim().replace(/\s+/g, ' ')
  return t.length > max ? t.slice(0, max - 1) + '…' : t
}

export function QueuedChips({ chatId, items }: { chatId: string; items: QueuedPrompt[] }) {
  if (items.length === 0) return null
  return (
    <div className="composer-queue" aria-label={`${items.length} queued message${items.length === 1 ? '' : 's'}`}>
      <div className="composer-queue__label">
        <Clock size={12} aria-hidden />
        <span>
          {items.every((q) => q.sendAt) ? 'Scheduled' : 'Queued · will send after current turn'} ({items.length})
        </span>
      </div>
      <ul className="composer-queue__list">
        {items.map((q) => (
          <li key={q.id} className="composer-queue__item">
            <span className="composer-queue__text">
              {q.sendAt && <strong>{formatSendAt(q.sendAt)} · </strong>}
              {preview(q.text) || <em className="t-meta">{q.attachments.length} attachment{q.attachments.length === 1 ? '' : 's'}</em>}
            </span>
            <IconButton
              icon={X}
              size="sm"
              label={q.sendAt ? 'Cancel timer' : 'Remove queued message'}
              tooltip={q.sendAt ? 'Cancel timer' : 'Remove from queue'}
              onClick={() => useApp.getState().removeQueued(chatId, q.id)}
              className="composer-queue__cancel"
            />
          </li>
        ))}
      </ul>
    </div>
  )
}
