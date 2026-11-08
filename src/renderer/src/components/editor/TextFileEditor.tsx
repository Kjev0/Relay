// Full-size editor for long text files (custom instructions, SKILL.md). CodeMirror 6 keeps the
// document, so thousands of lines stay smooth: React only hears about counts, the cursor and
// dirty state, a few times a second. Loaded lazily (see index.tsx) so CodeMirror is not part of
// app start.

import { useCallback, useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react'
import { Compartment, EditorState, type Text } from '@codemirror/state'
import {
  EditorView,
  crosshairCursor,
  drawSelection,
  dropCursor,
  highlightActiveLine,
  highlightActiveLineGutter,
  highlightSpecialChars,
  keymap,
  lineNumbers,
  rectangularSelection
} from '@codemirror/view'
import { defaultKeymap, history, historyKeymap, indentWithTab } from '@codemirror/commands'
import { closeSearchPanel, highlightSelectionMatches, search, searchKeymap, searchPanelOpen } from '@codemirror/search'
import { HighlightStyle, bracketMatching, indentOnInput, syntaxHighlighting } from '@codemirror/language'
import { markdown } from '@codemirror/lang-markdown'
import { tags as t } from '@lezer/highlight'
import { FileUp, Search, WrapText } from 'lucide-react'
import { useApp } from '../../store/app'
import { Button, Dialog, IconButton, Spinner, cx } from '../ui'
import { fmtCount, tokensLabel } from './format'
import type { TextFileEditorProps } from './types'
import './editor.css'

const STATS_DELAY_MS = 250

const highlight = HighlightStyle.define([
  { tag: t.heading1, color: 'var(--syn-keyword)', fontWeight: '700' },
  { tag: t.heading2, color: 'var(--syn-keyword)', fontWeight: '650' },
  { tag: [t.heading3, t.heading4, t.heading5, t.heading6], color: 'var(--syn-property)', fontWeight: '600' },
  { tag: t.strong, fontWeight: '700' },
  { tag: t.emphasis, fontStyle: 'italic' },
  { tag: t.strikethrough, textDecoration: 'line-through' },
  { tag: t.link, color: 'var(--syn-function)' },
  { tag: t.url, color: 'var(--syn-string)' },
  { tag: t.monospace, color: 'var(--syn-string)' },
  { tag: t.quote, color: 'var(--syn-comment)', fontStyle: 'italic' },
  { tag: t.processingInstruction, color: 'var(--syn-number)' },
  { tag: [t.list, t.contentSeparator], color: 'var(--syn-punctuation)' },
  { tag: [t.meta, t.labelName], color: 'var(--syn-meta)' },
  { tag: t.comment, color: 'var(--syn-comment)' },
  { tag: [t.keyword, t.atom], color: 'var(--syn-keyword)' },
  { tag: [t.string, t.special(t.string)], color: 'var(--syn-string)' },
  { tag: t.number, color: 'var(--syn-number)' },
  { tag: t.propertyName, color: 'var(--syn-property)' }
])

const theme = EditorView.theme({
  '&': { height: '100%', color: 'var(--text-1)', backgroundColor: 'transparent' },
  '&.cm-focused': { outline: 'none' },
  '.cm-scroller': { fontFamily: 'var(--font-mono)', fontSize: 'var(--fs-code)', lineHeight: '20px' },
  '.cm-content': { caretColor: 'var(--accent)', padding: '8px 0', fontWeight: 'var(--fw-code)' },
  '.cm-line': { padding: '0 16px 0 12px' },
  '.cm-cursor, .cm-dropCursor': { borderLeftColor: 'var(--accent)', borderLeftWidth: '2px' },
  '&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground, .cm-selectionBackground, .cm-content ::selection':
    { backgroundColor: 'var(--selection)' },
  '.cm-gutters': { backgroundColor: 'transparent', color: 'var(--text-3)', border: 'none', borderRight: '1px solid var(--line-1)' },
  '.cm-lineNumbers .cm-gutterElement': { padding: '0 10px 0 14px', minWidth: '44px' },
  '.cm-activeLine': { backgroundColor: 'var(--fill-1)' },
  '.cm-activeLineGutter': { backgroundColor: 'var(--fill-1)', color: 'var(--text-2)' },
  '.cm-selectionMatch': { backgroundColor: 'var(--find-match)' },
  '.cm-searchMatch': { backgroundColor: 'var(--find-match)', outline: '1px solid transparent' },
  '.cm-searchMatch.cm-searchMatch-selected': { backgroundColor: 'var(--find-current)' },
  '.cm-matchingBracket': { backgroundColor: 'var(--fill-3)', outline: 'none' }
})

// CodeMirror's search panel labels, in the app's sentence case
const PHRASES: Record<string, string> = {
  Find: 'Find',
  Replace: 'Replace with',
  next: 'Next',
  previous: 'Previous',
  all: 'All',
  'match case': 'Match case',
  regexp: 'Regex',
  'by word': 'Whole word',
  replace: 'Replace',
  'replace all': 'Replace all',
  close: 'Close'
}

interface Stats {
  lines: number
  chars: number
}

type Bar =
  | { kind: 'none' }
  | { kind: 'confirm-close' }
  | { kind: 'external'; text: string }
  | { kind: 'import'; text: string; name: string }

const fmt = fmtCount

export default function TextFileEditor({
  open,
  title,
  path,
  load,
  save,
  onClose,
  maxChars,
  warnTokens,
  warnText,
  subscribe,
  allowImport,
  placeholderHint,
  readOnly = false,
  readOnlyReason
}: TextFileEditorProps) {
  const hostRef = useRef<HTMLDivElement>(null)
  const viewRef = useRef<EditorView | null>(null)
  const savedRef = useRef<Text | null>(null)
  const wrapRef = useRef(new Compartment())
  const statsTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const savingRef = useRef(false)
  const fileRef = useRef<HTMLInputElement>(null)

  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [stats, setStats] = useState<Stats>({ lines: 0, chars: 0 })
  const [cursor, setCursor] = useState({ line: 1, col: 1 })
  const [dirty, setDirty] = useState(false)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [wrap, setWrap] = useState(true)
  const [bar, setBar] = useState<Bar>({ kind: 'none' })
  const saveKey = useApp((s) => (s.windowState.platform === 'darwin' ? 'Cmd+S' : 'Ctrl+S'))

  const refreshStats = useCallback(() => {
    const view = viewRef.current
    if (!view) return
    const doc = view.state.doc
    setStats({ lines: doc.lines, chars: doc.length })
    setDirty(!!savedRef.current && !doc.eq(savedRef.current))
  }, [])

  const doSave = useCallback(async (): Promise<boolean> => {
    const view = viewRef.current
    if (!view || savingRef.current) return false
    const doc = view.state.doc
    if (doc.length > maxChars) {
      setError(`This is ${fmt(doc.length - maxChars)} characters over the ${fmt(maxChars)} character limit. Shorten it to save.`)
      return false
    }
    savingRef.current = true
    setSaving(true)
    setError(null)
    try {
      await save(doc.toString())
      savedRef.current = doc
      refreshStats()
      return true
    } catch (err) {
      setError(err instanceof Error ? err.message.replace(/^Error invoking remote method '[^']+': (Error: )?/, '') : String(err))
      return false
    } finally {
      savingRef.current = false
      setSaving(false)
    }
  }, [maxChars, refreshStats, save])

  // the keymap is created once, so it calls the latest save through a ref
  const saveRef = useRef(doSave)
  useLayoutEffect(() => {
    saveRef.current = doSave
  })

  // Create the editor once the text has loaded.
  useEffect(() => {
    if (!open) return
    let cancelled = false
    setLoading(true)
    setLoadError(null)
    load().then(
      (text) => {
        if (cancelled || !hostRef.current) return
        const state = EditorState.create({
          doc: text,
          extensions: [
            lineNumbers(),
            highlightActiveLineGutter(),
            highlightSpecialChars(),
            history(),
            drawSelection(),
            dropCursor(),
            EditorState.allowMultipleSelections.of(true),
            indentOnInput(),
            bracketMatching(),
            rectangularSelection(),
            crosshairCursor(),
            highlightActiveLine(),
            highlightSelectionMatches(),
            search({ top: true }),
            markdown(),
            syntaxHighlighting(highlight),
            EditorState.readOnly.of(readOnly),
            EditorState.phrases.of(PHRASES),
            theme,
            wrapRef.current.of(EditorView.lineWrapping),
            keymap.of([
              { key: 'Mod-s', preventDefault: true, run: () => (readOnly || void saveRef.current(), true) },
              ...searchKeymap,
              ...historyKeymap,
              indentWithTab,
              ...defaultKeymap
            ]),
            EditorView.contentAttributes.of({ 'aria-label': title, spellcheck: 'false' }),
            EditorView.updateListener.of((u) => {
              if (u.docChanged) {
                setDirty(true)
                clearTimeout(statsTimer.current)
                statsTimer.current = setTimeout(refreshStats, STATS_DELAY_MS)
              }
              if (u.selectionSet || u.docChanged) {
                const head = u.state.selection.main.head
                const line = u.state.doc.lineAt(head)
                setCursor({ line: line.number, col: head - line.from + 1 })
              }
            })
          ]
        })
        const view = new EditorView({ state, parent: hostRef.current })
        viewRef.current = view
        savedRef.current = state.doc
        setStats({ lines: state.doc.lines, chars: state.doc.length })
        setDirty(false)
        setLoading(false)
        view.focus()
      },
      (err) => {
        if (cancelled) return
        setLoadError(err instanceof Error ? err.message : String(err))
        setLoading(false)
      }
    )
    return () => {
      cancelled = true
      clearTimeout(statsTimer.current)
      viewRef.current?.destroy()
      viewRef.current = null
    }
    // load is expected to be stable for one open editor
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open])

  // Changes made outside Prism (another editor, or another window of the file).
  useEffect(() => {
    if (!open || !subscribe) return
    return subscribe((text) => {
      const view = viewRef.current
      const saved = savedRef.current
      if (!view || !saved || saved.toString() === text) return
      if (view.state.doc.eq(saved)) replaceAll(text, true)
      else setBar({ kind: 'external', text })
    })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, subscribe])

  const replaceAll = (text: string, asSaved: boolean) => {
    const view = viewRef.current
    if (!view) return
    const head = Math.min(view.state.selection.main.head, text.length)
    view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: text }, selection: { anchor: head } })
    if (asSaved) savedRef.current = view.state.doc
    refreshStats()
  }

  const toggleWrap = () => {
    const next = !wrap
    setWrap(next)
    viewRef.current?.dispatch({ effects: wrapRef.current.reconfigure(next ? EditorView.lineWrapping : []) })
  }

  const openSearch = () => {
    const view = viewRef.current
    if (!view) return
    view.focus()
    // the search keymap owns Mod-f; run it the same way a key press would
    const bind = searchKeymap.find((b) => b.key === 'Mod-f')
    bind?.run?.(view)
  }

  // Ctrl/Cmd+F and +S work wherever focus is in the dialog (a header button, the import bar),
  // not only inside the editor, where CodeMirror's own keymap handles them.
  const onFrameKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (!(e.ctrlKey || e.metaKey) || e.altKey || e.shiftKey) return
    const key = e.key.toLowerCase()
    if (key !== 'f' && key !== 's') return
    if ((e.target as HTMLElement).closest('.cm-editor')) return
    e.preventDefault()
    if (key === 'f') openSearch()
    else if (!readOnly) void doSave()
  }

  const requestClose = () => {
    const view = viewRef.current
    // Escape reaches the dialog first: close the search panel before the editor
    if (view && searchPanelOpen(view.state)) {
      closeSearchPanel(view)
      view.focus()
      return
    }
    if (bar.kind !== 'none' && bar.kind !== 'external') {
      setBar({ kind: 'none' })
      view?.focus()
      return
    }
    if (view && savedRef.current && !view.state.doc.eq(savedRef.current)) {
      setBar({ kind: 'confirm-close' })
      return
    }
    onClose()
  }

  const onImportFile = async (file: File | undefined) => {
    if (!file) return
    try {
      const text = await file.text()
      setBar({ kind: 'import', text: text.replace(/\r\n?/g, '\n'), name: file.name })
    } catch (err) {
      setError(`Could not read ${file.name}: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  const tokens = Math.round(stats.chars / 4)
  const over = stats.chars > maxChars
  const showWarn = !!warnTokens && tokens > warnTokens && !over

  let barNode: ReactNode = null
  if (bar.kind === 'confirm-close') {
    barNode = (
      <div className="tfe-bar" role="alertdialog" aria-label="Unsaved changes">
        <span>You have unsaved changes.</span>
        <div className="tfe-bar__actions">
          <Button size="sm" variant="ghost" onClick={() => (setBar({ kind: 'none' }), viewRef.current?.focus())}>
            Keep editing
          </Button>
          <Button size="sm" variant="secondary" onClick={onClose}>
            Discard
          </Button>
          <Button size="sm" variant="primary" disabled={over} onClick={() => void doSave().then((ok) => ok && onClose())}>
            Save and close
          </Button>
        </div>
      </div>
    )
  } else if (bar.kind === 'external') {
    barNode = (
      <div className="tfe-bar" role="status">
        <span>The file changed outside Prism while you were editing.</span>
        <div className="tfe-bar__actions">
          <Button size="sm" variant="ghost" onClick={() => setBar({ kind: 'none' })}>
            Keep mine
          </Button>
          <Button size="sm" variant="secondary" onClick={() => (replaceAll(bar.text, true), setBar({ kind: 'none' }))}>
            Reload from disk
          </Button>
        </div>
      </div>
    )
  } else if (bar.kind === 'import') {
    barNode = (
      <div className="tfe-bar" role="status">
        <span>
          Import <span className="mono">{bar.name}</span> ({fmt(bar.text.split('\n').length)} lines)?
        </span>
        <div className="tfe-bar__actions">
          <Button size="sm" variant="ghost" onClick={() => setBar({ kind: 'none' })}>
            Cancel
          </Button>
          <Button
            size="sm"
            variant="secondary"
            onClick={() => {
              const view = viewRef.current
              if (view) {
                const doc = view.state.doc
                const sep = doc.length && !doc.sliceString(doc.length - 1).endsWith('\n') ? '\n\n' : doc.length ? '\n' : ''
                view.dispatch({ changes: { from: doc.length, insert: sep + bar.text } })
              }
              setBar({ kind: 'none' })
            }}
          >
            Append
          </Button>
          <Button size="sm" variant="primary" onClick={() => (replaceAll(bar.text, false), setBar({ kind: 'none' }))}>
            Replace
          </Button>
        </div>
      </div>
    )
  }

  return (
    <Dialog
      open={open}
      onClose={requestClose}
      title={title}
      hideHeader
      closeOnBackdrop={false}
      className="tfe"
      bodyClassName="tfe__body"
    >
      <div className="tfe__frame" onKeyDownCapture={onFrameKeyDown}>
      <header className="tfe__head">
        <div className="tfe__titles">
          <h2 className="tfe__title">{title}</h2>
          {path && (
            <div className="tfe__path mono" title={path}>
              {path}
            </div>
          )}
        </div>
        <div className="tfe__tools">
          <IconButton icon={Search} label="Find and replace" shortcut="Mod+F" onClick={openSearch} disabled={loading} />
          <IconButton icon={WrapText} label={wrap ? 'Turn off line wrapping' : 'Wrap long lines'} active={wrap} onClick={toggleWrap} disabled={loading} />
          {allowImport && !readOnly && (
            <>
              <IconButton icon={FileUp} label="Import a .md or .txt file" onClick={() => fileRef.current?.click()} disabled={loading} />
              <input
                ref={fileRef}
                type="file"
                accept=".md,.markdown,.txt,text/plain,text/markdown"
                hidden
                onChange={(e) => {
                  void onImportFile(e.currentTarget.files?.[0])
                  e.currentTarget.value = ''
                }}
              />
            </>
          )}
          <span className="tfe__sep" aria-hidden />
          <Button size="sm" variant="ghost" onClick={requestClose}>
            Close
          </Button>
          {!readOnly && (
            <Button size="sm" variant="primary" disabled={!dirty || saving || over || loading} onClick={() => void doSave()}>
              {saving ? 'Saving' : 'Save'}
            </Button>
          )}
        </div>
      </header>

      <div className={cx('tfe__editor', loading && 'is-loading')}>
        {loading && (
          <div className="tfe__loading">
            <Spinner size={16} /> Loading
          </div>
        )}
        {loadError && <div className="tfe__loading">Could not open the file: {loadError}</div>}
        <div ref={hostRef} className="tfe__cm" />
        {!loading && !loadError && stats.chars === 0 && placeholderHint && <div className="tfe__empty">{placeholderHint}</div>}
      </div>

      {barNode}
      {(error || over || showWarn) && !barNode && (
        <div className={cx('tfe-bar', (error || over) && 'is-danger')} role={error ? 'alert' : 'status'}>
          <span>
            {error ??
              (over
                ? `${fmt(stats.chars - maxChars)} characters over the ${fmt(maxChars)} character limit. Shorten it to save.`
                : warnText ?? `This is long: ${tokensLabel(stats.chars)}.`)}
          </span>
        </div>
      )}

      <footer className="tfe__status mono">
        <span>
          Ln {fmt(cursor.line)}, Col {fmt(cursor.col)}
        </span>
        <span>{fmt(stats.lines)} lines</span>
        <span>{fmt(stats.chars)} characters</span>
        <span>{tokensLabel(stats.chars)}</span>
        <span className="tfe__spacer" />
        {readOnly ? (
          <span className="tfe__state">{readOnlyReason ?? 'Read only'}</span>
        ) : (
          <>
            <span className={cx('tfe__state', dirty && 'is-dirty')}>{saving ? 'Saving' : dirty ? 'Unsaved changes' : 'Saved'}</span>
            <span className="tfe__hint">{saveKey} saves</span>
          </>
        )}
      </footer>
      </div>
    </Dialog>
  )
}
