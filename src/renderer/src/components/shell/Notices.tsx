import { Info, OctagonAlert, TriangleAlert, X } from 'lucide-react'
import { useApp, type Notice } from '../../store/app'

const ICONS = { info: Info, warn: TriangleAlert, error: OctagonAlert } as const

/**
 * Toasts from store.notices, stacked at the bottom right of the main area just above the composer
 * (--composer-clearance). Errors are announced assertively, the rest politely. Each closes itself
 * after a few seconds (the store's timer) or with its x button. A notice from a chat in the background
 * names that chat, and the name opens it.
 */
export function Notices() {
  const notices = useApp((s) => s.notices)
  return (
    <div className="notices" role="region" aria-label="Notifications">
      <div aria-live="polite" className="notices__stack">
        {notices.map((n) => (
          <NoticeItem key={n.id} notice={n} />
        ))}
      </div>
    </div>
  )
}

function NoticeItem({ notice }: { notice: Notice }) {
  const Icon = ICONS[notice.level]
  const other = useApp((s) =>
    notice.chatId && notice.chatId !== s.activeChatId ? s.chats.find((c) => c.id === notice.chatId) : undefined
  )
  const open = (id: string) => {
    const s = useApp.getState()
    void s.selectChat(id)
    s.dismissNotice(notice.id)
  }

  return (
    <div className={`notice notice--${notice.level} glass glass--3 anim-toast`} role={notice.level === 'error' ? 'alert' : 'status'}>
      <Icon size={16} aria-hidden className="notice__icon" />
      <div className="notice__body">
        {other && (
          <button type="button" className="notice__chat truncate" title="Open this chat" onClick={() => open(other.id)}>
            {other.title.trim() || 'Untitled chat'}
          </button>
        )}
        <p className="notice__text selectable">{notice.text}</p>
      </div>
      <button
        type="button"
        className="notice__close"
        aria-label="Dismiss notification"
        onClick={() => useApp.getState().dismissNotice(notice.id)}
      >
        <X size={14} aria-hidden />
      </button>
    </div>
  )
}
