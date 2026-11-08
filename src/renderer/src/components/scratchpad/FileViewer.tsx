// Inline viewer and editor for one scratchpad file, shown in place of the file list. Saving writes
// through api.scratchpad.write, which main records as the user's edit (the badge flips to "You").
// If the file changes underneath (usually the AI writing to it), a clean editor reloads quietly and an
// edited one asks first. Unsaved text survives going back to the list or switching chats (see model.ts).

import { useCallback, useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react'
import { ArrowLeft, Check, Copy, Eye, FileWarning, Info, PencilLine, Save, Trash2 } from 'lucide-react'
import Markdown, { type Components } from 'react-markdown'
import remarkGfm from 'remark-gfm'
import rehypeHighlight from 'rehype-highlight'
import type { ID, ScratchFile } from '@shared/types'
import { api } from '../../lib/bridge'
import { dirname, formatBytes, formatDateTime, relativeTime } from '../../lib/format'
import { isTypingTarget, matchesCombo } from '../../lib/useHotkeys'
import { useApp } from '../../store/app'
import { Badge, Button, Dialog, EmptyState, IconButton, ScrollArea, Segmented, Spinner, TextArea, Tooltip, hasOpenLayers } from '../ui'
import { absolutePath, displayName, errorText, getDraft, isLog, isMarkdown, setDraft } from './model'

export interface FileViewerProps {
  chatId: ID
  name: string
  /** The file's live entry from the store; undefined once it is deleted. */
  file: ScratchFile | undefined
  /** False until the chat's file list has loaded (so "missing" is not reported too early). */
  listLoaded: boolean
  now: number
  onClose: () => void
}

type LoadState = { status: 'loading' } | { status: 'ready' } | { status: 'error'; message: string }
type Mode = 'edit' | 'preview'

const MODES = [
  { value: 'edit' as const, label: 'Edit', icon: PencilLine },
  { value: 'preview' as const, label: 'Preview', icon: Eye }
]

// links in notes open in the browser instead of navigating the app window
const markdownComponents: Components = {
  a: (props) => (
    <a
      href={props.href}
      title={props.title}
      onClick={(e) => {
        e.preventDefault()
        if (props.href && /^https?:\/\//i.test(props.href)) void api.shell.openExternal(props.href)
      }}
    >
      {props.children}
    </a>
  )
}

export function FileViewer({ chatId, name, file, listLoaded, now, onClose }: FileViewerProps) {
  const [load, setLoad] = useState<LoadState>({ status: 'loading' })
  const [text, setText] = useState('')
  const [base, setBase] = useState('')
  // updatedAt of the version the editor holds; a newer one in the store means someone else wrote the file
  const [seenAt, setSeenAt] = useState(0)
  const [saving, setSaving] = useState(false)
  const [mode, setMode] = useState<Mode>('edit')
  const [confirmDelete, setConfirmDelete] = useState(false)
  const [copied, setCopied] = useState(false)

  const alive = useRef(true)
  useEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
    }
  }, [])
  const fileRef = useRef(file)
  useLayoutEffect(() => {
    fileRef.current = file
  })
  const editorRef = useRef<HTMLTextAreaElement>(null)

  const read = useCallback(
    async (restoreDraft: boolean) => {
      const stamp = fileRef.current?.updatedAt ?? Date.now()
      try {
        const content = await api.scratchpad.read(chatId, name)
        if (!alive.current) return
        const draft = restoreDraft ? getDraft(chatId, name) : undefined
        const keep = draft !== undefined && draft.text !== content
        setBase(content)
        setText(keep ? draft.text : content)
        setSeenAt(keep ? draft.seenAt : stamp)
        setLoad({ status: 'ready' })
      } catch (err) {
        if (alive.current) setLoad({ status: 'error', message: errorText(err) })
      }
    },
    [chatId, name]
  )

  useEffect(() => {
    void read(true)
  }, [read])

  const ready = load.status === 'ready'
  const dirty = ready && text !== base

  // opening a file is usually followed by reading or typing in it
  useEffect(() => {
    if (ready) editorRef.current?.focus({ preventScroll: true })
  }, [ready])
  const missing = ready && listLoaded && !file
  const changedOutside = ready && !!file && file.updatedAt > seenAt

  // keep unsaved text outside the component so it outlives the viewer
  useEffect(() => {
    if (ready) setDraft(chatId, name, text !== base ? { text, seenAt } : null)
  }, [ready, chatId, name, text, base, seenAt])

  // a clean editor follows changes made elsewhere
  useEffect(() => {
    if (changedOutside && !dirty) void read(false)
  }, [changedOutside, dirty, read, file?.updatedAt])

  const save = async () => {
    if (!ready || saving || (!dirty && !missing)) return
    const content = text
    setSaving(true)
    try {
      await api.scratchpad.write(chatId, name, content)
      if (getDraft(chatId, name)?.text === content) setDraft(chatId, name, null)
      if (!alive.current) return
      setBase(content)
      setSeenAt(Date.now())
    } catch (err) {
      useApp.getState().pushNotice({ chatId, level: 'error', text: `Could not save ${displayName(name)}: ${errorText(err)}` })
    } finally {
      if (alive.current) setSaving(false)
    }
  }

  const remove = async () => {
    setConfirmDelete(false)
    try {
      await api.scratchpad.remove(chatId, name)
      setDraft(chatId, name, null)
      onClose()
    } catch (err) {
      useApp.getState().pushNotice({ chatId, level: 'error', text: `Could not delete ${displayName(name)}: ${errorText(err)}` })
    }
  }

  const copyPath = async () => {
    try {
      const dir = await api.scratchpad.dir(chatId)
      await navigator.clipboard.writeText(absolutePath(dir, name))
      if (!alive.current) return
      setCopied(true)
      window.setTimeout(() => alive.current && setCopied(false), 1500)
    } catch (err) {
      useApp.getState().pushNotice({ level: 'error', text: `Could not copy the path: ${errorText(err)}` })
    }
  }

  // Escape goes back to the list, also from the editor: unsaved text is kept as a draft, so nothing is lost
  const onRootKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key !== 'Escape' || e.nativeEvent.isComposing || hasOpenLayers()) return
    if (isTypingTarget(e.target) && e.target !== editorRef.current) return
    e.preventDefault()
    onClose()
  }

  const onEditorKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (matchesCombo(e.nativeEvent, 'Mod+S')) {
      e.preventDefault()
      void save()
    }
  }

  const folder = dirname(name)
  const author = file?.by === 'ai' ? 'AI' : file?.by === 'user' ? 'You' : null
  const markdown = isMarkdown(name)
  const showPreview = markdown && mode === 'preview'

  return (
    <div className="sp sp-viewer" onKeyDown={onRootKeyDown}>
      <header className="sp-vhead">
        <IconButton icon={ArrowLeft} label="Back to files" tooltipPlacement="bottom" onClick={onClose} />
        <div className="sp-vhead__titles">
          <div className="sp-vhead__name mono-id truncate" title={name}>
            {displayName(name)}
          </div>
          <div className="sp-vhead__meta truncate">
            {folder && <span className="mono-id">{folder}/ </span>}
            {file ? (
              <span title={formatDateTime(file.updatedAt)}>
                {relativeTime(file.updatedAt, now)} · {formatBytes(file.size)}
              </span>
            ) : (
              missing && <span>Deleted</span>
            )}
          </div>
        </div>
        {author && <Badge tone={author === 'AI' ? 'info' : 'neutral'}>{author}</Badge>}
        <IconButton
          icon={copied ? Check : Copy}
          label={copied ? 'Path copied' : 'Copy path'}
          tooltipPlacement="bottom"
          onClick={() => void copyPath()}
        />
        <IconButton
          icon={Trash2}
          label="Delete file"
          variant="danger"
          tooltipPlacement="bottom"
          disabled={!file}
          onClick={() => setConfirmDelete(true)}
        />
      </header>

      {missing ? (
        <div className="sp-banner" role="status">
          <Info size={14} aria-hidden className="sp-banner__icon" />
          <span className="sp-banner__text">
            {dirty ? 'This file was deleted. Save to keep your version.' : 'This file was deleted.'}
          </span>
          {!dirty && (
            <Button size="sm" variant="ghost" onClick={onClose}>
              Close
            </Button>
          )}
        </div>
      ) : (
        changedOutside &&
        dirty && (
          <div className="sp-banner" role="status">
            <Info size={14} aria-hidden className="sp-banner__icon" />
            <span className="sp-banner__text">
              {file?.by === 'ai' ? 'The AI changed this file while you were editing.' : 'This file changed while you were editing.'}
            </span>
            <span className="sp-banner__actions">
              <Button size="sm" variant="secondary" onClick={() => void read(false)}>
                Load theirs
              </Button>
              <Button size="sm" variant="ghost" onClick={() => file && setSeenAt(file.updatedAt)}>
                Keep mine
              </Button>
            </span>
          </div>
        )
      )}

      <div className="sp-vbody">
        {load.status === 'loading' ? (
          <div className="sp-vbody__center">
            <Spinner label={`Opening ${displayName(name)}`} />
          </div>
        ) : load.status === 'error' ? (
          <EmptyState
            size="sm"
            icon={FileWarning}
            title="Can't open this file"
            body={<span className="selectable">{load.message}</span>}
            actions={
              <Button size="sm" variant="secondary" icon={ArrowLeft} onClick={onClose}>
                Back to files
              </Button>
            }
          />
        ) : showPreview ? (
          <ScrollArea className="sp-preview">
            {text.trim() ? (
              <div className="prose">
                <Markdown remarkPlugins={[remarkGfm]} rehypePlugins={[rehypeHighlight]} components={markdownComponents}>
                  {text}
                </Markdown>
              </div>
            ) : (
              <p className="sp-preview__empty">This note is empty.</p>
            )}
          </ScrollArea>
        ) : (
          <TextArea
            ref={editorRef}
            mono
            className="sp-editor"
            textareaClassName="sp-editor__input"
            aria-label={`Contents of ${name}`}
            value={text}
            spellCheck={false}
            wrap={isLog(name) ? 'off' : 'soft'}
            onChange={(e) => setText(e.currentTarget.value)}
            onKeyDown={onEditorKeyDown}
          />
        )}
      </div>

      {ready && (
        <footer className="sp-vfoot">
          {markdown && <Segmented size="sm" value={mode} onChange={setMode} options={MODES} aria-label="Show as" />}
          <span className="sp-vfoot__status" aria-live="polite">
            {dirty ? 'Unsaved' : ''}
          </span>
          <Tooltip content="Save" shortcut="Mod+S">
            <Button variant="primary" size="sm" icon={Save} loading={saving} disabled={!dirty && !missing} onClick={() => void save()}>
              Save
            </Button>
          </Tooltip>
        </footer>
      )}

      <Dialog
        open={confirmDelete}
        onClose={() => setConfirmDelete(false)}
        width={380}
        title={`Delete ${displayName(name)}?`}
        description="It is removed from this chat's scratchpad and the AI can no longer read it. This can't be undone."
        footer={
          <>
            <Button variant="secondary" onClick={() => setConfirmDelete(false)}>
              Cancel
            </Button>
            <Button variant="danger" onClick={() => void remove()}>
              Delete file
            </Button>
          </>
        }
      />
    </div>
  )
}
