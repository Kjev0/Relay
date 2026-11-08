// Scratchpad files grouped by folder: top-level files, then each folder, then the command logs that
// run_command spilled into .tool-output/ (collapsed). Each row shows who wrote it last, when, and its size.
// A row the AI just wrote flashes once; a file with unsaved edits says so instead of its author.

import { useEffect, useMemo, useRef, useState, type FormEvent, type KeyboardEvent } from 'react'
import { ChevronRight, Folder, ScrollText } from 'lucide-react'
import type { ID, ScratchFile } from '@shared/types'
import { formatBytes, formatDateTime, plural, relativeTime } from '../../lib/format'
import { Badge, TextField } from '../ui'
import { cx } from '../ui/utils'
import { displayName, fileIcon, groupFiles, hasDraft, type FileGroup } from './model'

export interface FileListProps {
  chatId: ID
  files: ScratchFile[]
  now: number
  /** Shows the inline "new file" field at the top. */
  creating: boolean
  defaultNewName: string
  /** Resolves to an error message, or null once the file exists. */
  onCreate: (name: string) => Promise<string | null>
  onCancelCreate: () => void
  onOpen: (name: string) => void
}

// how long after an AI write its row still counts as new (the flash itself is shorter)
const FRESH_MS = 3000

export function FileList({ chatId, files, now, creating, defaultNewName, onCreate, onCancelCreate, onOpen }: FileListProps) {
  const groups = useMemo(() => groupFiles(files), [files])
  // folders start open, command logs start closed; this records the ones the user flipped
  const [flipped, setFlipped] = useState<Set<string>>(() => new Set())
  const isOpen = (g: FileGroup) => (g.kind === 'logs') === flipped.has(g.key)
  const toggle = (key: string) =>
    setFlipped((s) => {
      const next = new Set(s)
      if (!next.delete(key)) next.add(key)
      return next
    })

  const total = files.reduce((n, f) => n + f.size, 0)

  const onKeyDown = (e: KeyboardEvent<HTMLElement>) => {
    if (e.defaultPrevented || (e.key !== 'ArrowDown' && e.key !== 'ArrowUp')) return
    const items = Array.from(e.currentTarget.querySelectorAll<HTMLElement>('[data-nav]'))
    const i = items.indexOf(e.target as HTMLElement)
    if (i === -1) return
    const next = items[e.key === 'ArrowDown' ? Math.min(i + 1, items.length - 1) : Math.max(i - 1, 0)]
    if (!next) return
    e.preventDefault()
    next.focus()
  }

  const row = (f: ScratchFile, showAuthor: boolean) => (
    <FileRow key={f.name} chatId={chatId} file={f} now={now} showAuthor={showAuthor} onOpen={onOpen} />
  )

  return (
    <section className="sp-section" aria-labelledby="sp-files-label" onKeyDown={onKeyDown}>
      <div className="sp-section__head">
        <h3 id="sp-files-label" className="t-label">
          Files
        </h3>
        {files.length > 0 && (
          <span className="sp-section__meta num">
            {plural(files.length, 'file')}, {formatBytes(total)}
          </span>
        )}
      </div>
      {creating && <NewFileField initial={defaultNewName} onSubmit={onCreate} onCancel={onCancelCreate} />}
      {groups.map((g) =>
        g.kind === 'root' ? (
          <ul key="root" className="sp-files">
            {g.files.map((f) => row(f, true))}
          </ul>
        ) : (
          <div key={g.key} className="sp-folder">
            <button
              type="button"
              data-nav
              className="sp-folder__head"
              aria-expanded={isOpen(g)}
              title={g.kind === 'logs' ? 'Full output of long commands, saved in .tool-output' : g.key}
              onClick={() => toggle(g.key)}
            >
              <ChevronRight size={14} aria-hidden className="sp-folder__chevron" />
              {g.kind === 'logs' ? <ScrollText size={14} aria-hidden /> : <Folder size={14} aria-hidden />}
              <span className={cx('sp-folder__name truncate', g.kind === 'folder' && 'mono-id')}>
                {g.kind === 'logs' ? 'Command logs' : g.key}
              </span>
              <span className="sp-folder__count num">{g.files.length}</span>
            </button>
            {isOpen(g) && (
              // command logs always come from commands the AI ran, so an author badge on each adds nothing
              <ul className="sp-files sp-files--nested">{g.files.map((f) => row(f, g.kind !== 'logs'))}</ul>
            )}
          </div>
        )
      )}
    </section>
  )
}

interface FileRowProps {
  chatId: ID
  file: ScratchFile
  /** The ticking clock; it re-renders the row so the relative time moves on. */
  now: number
  showAuthor: boolean
  onOpen: (name: string) => void
}

function FileRow({ chatId, file, now, showAuthor, onOpen }: FileRowProps) {
  const Icon = fileIcon(file.name)
  const unsaved = hasDraft(chatId, file.name)
  const author = file.by === 'ai' ? 'AI' : file.by === 'user' ? 'You' : null
  // Date.now(), not the ticking `now`: the flash should only play for writes that just happened
  const fresh = file.by === 'ai' && Date.now() - file.updatedAt < FRESH_MS
  const details = [author && `Last written by ${author === 'AI' ? 'the AI' : 'you'}`, formatDateTime(file.updatedAt), formatBytes(file.size)]
    .filter(Boolean)
    .join(', ')

  return (
    <li>
      <button
        type="button"
        data-nav
        data-name={file.name}
        className="sp-file"
        title={`${file.name}\n${details}`}
        onClick={() => onOpen(file.name)}
      >
        {/* keyed by the write time, so every new AI write replays the flash */}
        {fresh && <span key={file.updatedAt} className="sp-file__flash" aria-hidden />}
        <Icon size={14} aria-hidden className="sp-file__icon" />
        <span className="sp-file__name mono-id truncate">{displayName(file.name)}</span>
        {unsaved ? (
          <Badge tone="warning">Unsaved</Badge>
        ) : (
          showAuthor && author && <Badge tone={author === 'AI' ? 'info' : 'neutral'}>{author}</Badge>
        )}
        <span className="sp-file__meta num">
          {relativeTime(file.updatedAt, Math.max(now, Date.now()))} · {formatBytes(file.size)}
        </span>
      </button>
    </li>
  )
}

/** Inline name field for a new file. Enter creates it, Escape cancels. */
function NewFileField({
  initial,
  onSubmit,
  onCancel
}: {
  initial: string
  onSubmit: (name: string) => Promise<string | null>
  onCancel: () => void
}) {
  const [value, setValue] = useState(initial)
  const [error, setError] = useState<string | null>(null)
  const [pending, setPending] = useState(false)
  const ref = useRef<HTMLInputElement>(null)

  useEffect(() => {
    const el = ref.current
    if (!el) return
    el.focus()
    // select the name without the extension, like a file manager does
    const dot = initial.lastIndexOf('.')
    el.setSelectionRange(0, dot > 0 ? dot : initial.length)
  }, [initial])

  const submit = async (e: FormEvent) => {
    e.preventDefault()
    if (pending) return
    if (!value.trim()) {
      setError('Type a file name, like notes.md')
      return
    }
    setPending(true)
    const err = await onSubmit(value)
    setPending(false)
    if (err) setError(err)
  }

  return (
    <form className="sp-new" onSubmit={(e) => void submit(e)}>
      <TextField
        ref={ref}
        size="sm"
        mono
        aria-label="New file name"
        value={value}
        error={error ?? undefined}
        hint={error ? undefined : 'Enter to create, Esc to cancel'}
        readOnly={pending}
        onChange={(e) => {
          setValue(e.currentTarget.value)
          setError(null)
        }}
        onKeyDown={(e) => {
          if (e.key === 'Escape') {
            e.preventDefault()
            onCancel()
          }
        }}
        onBlur={() => {
          if (!pending && value === initial) onCancel()
        }}
      />
    </form>
  )
}
