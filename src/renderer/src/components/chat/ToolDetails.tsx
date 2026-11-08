// The expanded part of a tool row: a diff, a command with its output, a file preview, a list, or the
// raw output. Approval prompts reuse the same views on the call's input, before anything has run.

import { useLayoutEffect, useRef, type ReactNode } from 'react'
import { Check, Copy, NotebookPen, Square, SquareCheck, SquareDot, X } from 'lucide-react'
import { formatDuration, plural, shortenPath } from '../../lib/format'
import { useApp } from '../../store/app'
import { Button, IconButton, Spinner, cx } from '../ui'
import { DiffView } from './DiffView'
import { Markdown, fence } from './Markdown'
import { languageFromPath, type ToolBlock } from './toolMeta'
import { useCopy } from './useCopy'

const str = (v: unknown): string => (typeof v === 'string' ? v : '')

function OutputBlock({ text, tone, follow }: { text: string; tone?: 'error'; follow?: boolean }) {
  const ref = useRef<HTMLPreElement>(null)
  useLayoutEffect(() => {
    // while a command runs, keep its newest output in view
    if (follow && ref.current) ref.current.scrollTop = ref.current.scrollHeight
  }, [text, follow])
  return (
    <pre ref={ref} className={cx('tool-out selectable', tone === 'error' && 'tool-out--error')}>
      {text}
    </pre>
  )
}

interface CommandViewProps {
  command: string
  cwd?: string
  description?: string
  /** undefined while running or before it ran; null when the process was killed. */
  exitCode?: number | null
  stdout?: string
  stderr?: string
  running?: boolean
  ms?: number
}

function ExitStatus({ exitCode, running }: { exitCode?: number | null; running?: boolean }) {
  if (running) {
    return (
      <span className="tool-cmd__exit">
        <Spinner size={12} />
        Running
      </span>
    )
  }
  if (exitCode === undefined) return null
  if (exitCode === null) {
    return (
      <span className="tool-cmd__exit is-error">
        <X size={12} aria-hidden />
        Killed before exiting
      </span>
    )
  }
  return (
    <span className={cx('tool-cmd__exit', exitCode === 0 ? 'is-ok' : 'is-error')}>
      {exitCode === 0 ? <Check size={12} aria-hidden /> : <X size={12} aria-hidden />}
      Exit code {exitCode}
    </span>
  )
}

function CommandView({ command, cwd, description, exitCode, stdout, stderr, running, ms }: CommandViewProps) {
  const [copied, copy] = useCopy()
  return (
    <div className="tool-cmd">
      {description && <div className="tool-cmd__desc">{description}</div>}
      <div className="tool-cmd__box">
        <div className="tool-cmd__line">
          <span className="tool-cmd__prompt" aria-hidden>
            $
          </span>
          <code className="tool-cmd__code selectable">{command}</code>
          <IconButton size="sm" icon={copied ? Check : Copy} label={copied ? 'Copied' : 'Copy command'} onClick={() => copy(command)} />
        </div>
        {stdout && <OutputBlock text={stdout} follow={running} />}
        {stderr && (
          <>
            <div className="tool-cmd__stream t-meta">stderr</div>
            <OutputBlock text={stderr} follow={running} />
          </>
        )}
      </div>
      <div className="tool-cmd__meta t-meta">
        {cwd && (
          <span className="truncate" title={cwd}>
            in <span className="mono-id">{shortenPath(cwd, 56)}</span>
          </span>
        )}
        <ExitStatus exitCode={exitCode} running={running} />
        {ms !== undefined && ms >= 0 && <span className="num">{formatDuration(ms)}</span>}
      </div>
    </div>
  )
}

function FilePreview({ path, language, preview }: { path: string; language?: string; preview: string }) {
  if (!preview) return <div className="tool-detail__empty t-meta">Empty file</div>
  return <Markdown text={fence(preview, language || languageFromPath(path))} className="tool-file" />
}

const TODO = /^\[( |~|x)\] (.*)$/

function ListView({ items }: { items: string[] }) {
  if (items.length === 0) return <div className="tool-detail__empty t-meta">Nothing found</div>
  if (items.every((item) => TODO.test(item))) {
    return (
      <ul className="tool-todos">
        {items.map((item, i) => {
          const [, mark, text] = TODO.exec(item) ?? []
          const Icon = mark === 'x' ? SquareCheck : mark === '~' ? SquareDot : Square
          return (
            <li key={i} className={cx('tool-todos__item', mark === 'x' && 'is-done', mark === '~' && 'is-active')}>
              <Icon size={14} aria-hidden />
              <span>{text}</span>
              <span className="sr-only">{mark === 'x' ? ', done' : mark === '~' ? ', in progress' : ', to do'}</span>
            </li>
          )
        })}
      </ul>
    )
  }
  const shown = items.slice(0, 300)
  return (
    <div className="tool-list selectable">
      {shown.map((item, i) => (
        <div key={i} className="tool-list__item">
          {item}
        </div>
      ))}
      {items.length > shown.length && <div className="tool-list__more t-meta">{plural(items.length - shown.length, 'more item')}</div>}
    </div>
  )
}

/** What a call is about to do, from its input (approval cards and denied calls have no result). */
function InputPreview({ block }: { block: ToolBlock }) {
  const input = block.input
  switch (block.name) {
    case 'write_file':
    case 'scratchpad_write':
      return <FilePreview path={str(input.path)} preview={str(input.content)} />
    case 'edit_file':
      return (
        <>
          <DiffView before={str(input.old_string)} after={str(input.new_string)} lineNumbers={false} />
          {input.replace_all === true && <p className="tool-note">Replaces every occurrence in the file.</p>}
        </>
      )
    case 'web_fetch':
      return <div className="tool-url mono selectable">{str(input.url)}</div>
    default:
      return Object.keys(input).length ? <OutputBlock text={JSON.stringify(input, null, 2)} /> : null
  }
}

function ScratchpadLink() {
  const open = useApp((s) => s.settings?.scratchpadOpen ?? false)
  if (open) return null
  return (
    <div className="tool-detail__actions">
      <Button size="sm" variant="ghost" icon={NotebookPen} onClick={() => useApp.getState().toggleScratchpad()}>
        Show scratchpad
      </Button>
    </div>
  )
}

export function ToolDetails({ block, folders }: { block: ToolBlock; folders: string[] }) {
  const d = block.display
  const running = block.status === 'running'
  const unrun = block.status === 'awaiting_approval' || block.status === 'denied' || block.status === 'pending'
  const ms = block.startedAt && block.endedAt ? block.endedAt - block.startedAt : undefined
  const output = block.output ?? ''

  let main: ReactNode
  let showOutputNote = false
  if (d?.kind === 'diff') {
    main = <DiffView before={d.before} after={d.after} />
    showOutputNote = !!block.isError
  } else if (d?.kind === 'command') {
    main = (
      <CommandView
        command={d.command}
        cwd={d.cwd}
        description={str(block.input.description)}
        exitCode={d.exitCode}
        stdout={d.stdout}
        stderr={d.stderr}
        ms={ms}
      />
    )
  } else if (d?.kind === 'file') {
    main = <FilePreview path={d.path} language={d.language} preview={d.preview} />
    showOutputNote = !!block.isError
  } else if (d?.kind === 'list') {
    main = <ListView items={d.items} />
    showOutputNote = !!block.isError
  } else if (block.name === 'run_command') {
    main = (
      <CommandView
        command={str(block.input.command)}
        cwd={str(block.input.cwd) || folders[0]}
        description={str(block.input.description)}
        stdout={unrun ? undefined : output}
        running={running}
        ms={running ? undefined : ms}
      />
    )
  } else if (unrun) {
    main = <InputPreview block={block} />
  } else if (output) {
    main = <OutputBlock text={output} tone={block.isError ? 'error' : undefined} follow={running} />
  } else {
    main = <div className="tool-detail__empty t-meta">{running ? 'Running' : 'No output'}</div>
  }

  // a denied call explains itself: the user's note, or why Relay refused it (plan mode, outside folders)
  const deniedNote =
    block.status === 'denied' ? (block.feedback ? `You told the AI: ${block.feedback}` : output || 'You denied this call.') : ''

  return (
    <div className="tool-detail">
      {main}
      {showOutputNote && output && <OutputBlock text={output} tone="error" />}
      {deniedNote && <p className="tool-note">{deniedNote}</p>}
      {block.name.startsWith('scratchpad_') && block.status === 'done' && <ScratchpadLink />}
    </div>
  )
}
