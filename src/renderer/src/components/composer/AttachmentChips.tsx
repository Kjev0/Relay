import { useEffect, useState } from 'react'
import { File as FileIcon, FileCode, FileImage, FileText, X, type LucideIcon } from 'lucide-react'
import type { Attachment, ID } from '@shared/types'
import { api } from '../../lib/bridge'
import { extname, formatBytes } from '../../lib/format'
import { useApp } from '../../store/app'

const CODE_EXT = new Set([
  'ts', 'tsx', 'js', 'jsx', 'mjs', 'cjs', 'json', 'py', 'rs', 'go', 'java', 'kt', 'c', 'h', 'cpp', 'hpp', 'cs',
  'rb', 'php', 'swift', 'sh', 'ps1', 'css', 'scss', 'html', 'xml', 'yaml', 'yml', 'toml', 'sql', 'lua', 'vue'
])

function kindIcon(a: Attachment): LucideIcon {
  if (a.kind === 'image') return FileImage
  if (a.kind === 'binary') return FileIcon
  if (a.kind === 'text' && CODE_EXT.has(extname(a.name))) return FileCode
  return FileText
}

// Previews are data URLs of up to a few MB; keep a handful so re-renders and chat switches don't refetch
const thumbs = new Map<ID, string>()
const THUMB_LIMIT = 24

function remember(id: ID, url: string): void {
  thumbs.set(id, url)
  if (thumbs.size > THUMB_LIMIT) {
    const oldest = thumbs.keys().next().value
    if (oldest !== undefined) thumbs.delete(oldest)
  }
}

function useThumbnail(chatId: ID | null, att: Attachment): string | null {
  const [url, setUrl] = useState<string | null>(() => thumbs.get(att.id) ?? null)
  useEffect(() => {
    if (att.kind !== 'image' || !chatId) return
    const cached = thumbs.get(att.id)
    if (cached) {
      setUrl(cached)
      return
    }
    let live = true
    api.workspace
      .attachmentPreview(chatId, att.id)
      .then((u) => {
        if (!u) return
        remember(att.id, u)
        if (live) setUrl(u)
      })
      .catch(() => {})
    return () => {
      live = false
    }
  }, [chatId, att.id, att.kind])
  return url
}

/** Row of draft attachments above the text field: thumbnail or kind icon, name, remove button. */
export function AttachmentChips({ attachments }: { attachments: Attachment[] }) {
  const chatId = useApp((s) => s.activeChatId)
  return (
    <ul className="composer-atts" aria-label="Attached files">
      {attachments.map((a) => (
        <AttachmentChip key={a.id} chatId={chatId} att={a} />
      ))}
    </ul>
  )
}

function AttachmentChip({ chatId, att }: { chatId: ID | null; att: Attachment }) {
  const thumb = useThumbnail(chatId, att)
  const Icon = kindIcon(att)
  return (
    <li className="chip composer-att" title={`${att.originalPath ?? att.name}\n${formatBytes(att.size)}`}>
      <span className="chip__main">
        {thumb ? (
          <img className="composer-att__thumb" src={thumb} alt="" draggable={false} />
        ) : (
          <Icon size={14} aria-hidden className="chip__icon" />
        )}
        <span className="chip__label truncate">{att.name}</span>
      </span>
      <button
        type="button"
        className="chip__remove"
        aria-label={`Remove ${att.name}`}
        onClick={() => void useApp.getState().removeDraftAttachment(att.id)}
      >
        <X size={12} aria-hidden />
      </button>
    </li>
  )
}
