// Line diff for write_file / edit_file results and approval previews. Long unchanged runs collapse to
// a "Show N unchanged lines" row that expands in place.

import { useMemo, useState } from 'react'
import { diffLines, type ChangeObject } from 'diff'
import { ChevronsUpDown } from 'lucide-react'
import { plural } from '../../lib/format'
import { cx } from '../ui'

type Kind = 'ctx' | 'add' | 'del'

interface Row {
  kind: Kind
  text: string
  /** 1-based line number in the old text. */
  a?: number
  /** 1-based line number in the new text. */
  b?: number
}

type Item = { type: 'row'; row: Row } | { type: 'gap'; id: number; rows: Row[] }

const CONTEXT = 3

function changesOf(before: string, after: string): ChangeObject<string>[] {
  const changes = diffLines(before, after, { ignoreNewlineAtEof: true, stripTrailingCr: true, timeout: 400 })
  if (changes) return changes
  // gave up on a huge rewrite: show it as a full replacement instead of freezing the window
  const lines = (s: string) => (s ? s.split('\n').length - (s.endsWith('\n') ? 1 : 0) : 0)
  const out: ChangeObject<string>[] = []
  if (before) out.push({ value: before, added: false, removed: true, count: lines(before) })
  if (after) out.push({ value: after, added: true, removed: false, count: lines(after) })
  return out
}

function splitLines(value: string): string[] {
  const lines = value.split('\n')
  if (lines[lines.length - 1] === '') lines.pop()
  return lines
}

function buildRows(before: string, after: string): Row[] {
  const rows: Row[] = []
  let a = 1
  let b = 1
  for (const c of changesOf(before, after)) {
    for (const text of splitLines(c.value)) {
      if (c.added) rows.push({ kind: 'add', text, b: b++ })
      else if (c.removed) rows.push({ kind: 'del', text, a: a++ })
      else rows.push({ kind: 'ctx', text, a: a++, b: b++ })
    }
  }
  return rows
}

/** Keeps CONTEXT lines around each change and folds the rest of every unchanged run into a gap. */
function collapse(rows: Row[]): Item[] {
  const items: Item[] = []
  let gapId = 0
  let i = 0
  while (i < rows.length) {
    if (rows[i]!.kind !== 'ctx') {
      items.push({ type: 'row', row: rows[i]! })
      i++
      continue
    }
    let j = i
    while (j < rows.length && rows[j]!.kind === 'ctx') j++
    const run = rows.slice(i, j)
    const head = i === 0 ? 0 : CONTEXT
    const tail = j === rows.length ? 0 : CONTEXT
    if (run.length > head + tail + 2) {
      for (const row of run.slice(0, head)) items.push({ type: 'row', row })
      items.push({ type: 'gap', id: gapId++, rows: run.slice(head, run.length - tail) })
      for (const row of run.slice(run.length - tail)) items.push({ type: 'row', row })
    } else {
      for (const row of run) items.push({ type: 'row', row })
    }
    i = j
  }
  return items
}

export interface DiffStats {
  added: number
  removed: number
}

export function diffStats(before: string, after: string): DiffStats {
  let added = 0
  let removed = 0
  for (const c of changesOf(before, after)) {
    if (c.added) added += c.count
    else if (c.removed) removed += c.count
  }
  return { added, removed }
}

/** "+12 -3" in the mono face; the signs carry the meaning, color only reinforces it. */
export function DiffStatsLabel({ stats }: { stats: DiffStats }) {
  return (
    <span className="diff-stats">
      <span className="diff-stats__add" aria-hidden>
        +{stats.added}
      </span>
      <span className="diff-stats__del" aria-hidden>
        -{stats.removed}
      </span>
      <span className="sr-only">
        {plural(stats.added, 'line')} added, {stats.removed} removed
      </span>
    </span>
  )
}

export interface DiffViewProps {
  before: string
  after: string
  /** Hide line numbers when the texts are excerpts (edit_file approval previews). */
  lineNumbers?: boolean
  className?: string
}

export function DiffView({ before, after, lineNumbers = true, className }: DiffViewProps) {
  const rows = useMemo(() => buildRows(before, after), [before, after])
  const items = useMemo(() => collapse(rows), [rows])
  const [open, setOpen] = useState<ReadonlySet<number>>(() => new Set())
  const showOld = lineNumbers && before !== ''
  const showNew = lineNumbers && after !== ''
  // every line number is at most the row count, so its width bounds the gutter
  const digits = String(Math.max(rows.length, 1)).length

  if (rows.length === 0) return <div className={cx('diff diff--empty t-meta', className)}>Empty file</div>
  if (rows.every((r) => r.kind === 'ctx')) return <div className={cx('diff diff--empty t-meta', className)}>No changes</div>

  const line = (row: Row, key: string) => (
    <div key={key} className={cx('diff__line', row.kind !== 'ctx' && `is-${row.kind}`)}>
      {showOld && <span className="diff__no">{row.a ?? ''}</span>}
      {showNew && <span className="diff__no">{row.b ?? ''}</span>}
      <span className="diff__sign" aria-hidden>
        {row.kind === 'add' ? '+' : row.kind === 'del' ? '-' : ' '}
      </span>
      <span className="diff__text">{row.text}</span>
    </div>
  )

  return (
    <div className={cx('diff selectable', className)} style={{ ['--diff-no-w' as string]: `${digits + 1}ch` }}>
      <div className="diff__body">
        {items.map((item, i) => {
          if (item.type === 'row') return line(item.row, `r${i}`)
          if (open.has(item.id)) return item.rows.map((row, k) => line(row, `g${item.id}-${k}`))
          return (
            <button
              key={`gap${item.id}`}
              type="button"
              className="diff__gap"
              onClick={() => setOpen((s) => new Set(s).add(item.id))}
            >
              <ChevronsUpDown size={14} aria-hidden />
              Show {plural(item.rows.length, 'unchanged line')}
            </button>
          )
        })}
      </div>
    </div>
  )
}
