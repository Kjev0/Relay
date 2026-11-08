// Small, dependency-free formatters shared by the sidebar, transcript, composer and settings.
// Everything here is pure and locale-aware through Intl where it matters.

const MINUTE = 60_000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR

const timeFmt = new Intl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit' })
const weekdayFmt = new Intl.DateTimeFormat(undefined, { weekday: 'short' })
const dayMonthFmt = new Intl.DateTimeFormat(undefined, { day: 'numeric', month: 'short' })
const fullDateFmt = new Intl.DateTimeFormat(undefined, { day: 'numeric', month: 'short', year: 'numeric' })
const dateTimeFmt = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' })

function startOfDay(ts: number): number {
  const d = new Date(ts)
  d.setHours(0, 0, 0, 0)
  return d.getTime()
}

/** Clock time, e.g. "14:05" (or "2:05 PM" depending on locale). */
export function formatTime(ts: number): string {
  return timeFmt.format(ts)
}

/** Full date and time for tooltips, e.g. "11 Oct 2026, 14:05". */
export function formatDateTime(ts: number): string {
  return dateTimeFmt.format(ts)
}

/**
 * Compact relative time for lists: "now", "4m", "3h", "Yesterday", "Mon", "12 Mar", "12 Mar 2024".
 */
export function relativeTime(ts: number, now = Date.now()): string {
  const diff = now - ts
  if (diff < MINUTE) return 'now'
  if (diff < HOUR) return `${Math.floor(diff / MINUTE)}m`
  const today = startOfDay(now)
  if (ts >= today) return `${Math.floor(diff / HOUR)}h`
  if (ts >= today - DAY) return 'Yesterday'
  if (ts >= today - 6 * DAY) return weekdayFmt.format(ts)
  if (new Date(ts).getFullYear() === new Date(now).getFullYear()) return dayMonthFmt.format(ts)
  return fullDateFmt.format(ts)
}

export type DateGroup = 'Today' | 'Yesterday' | 'Previous 7 days' | 'Previous 30 days' | 'Older'

/** Sidebar section a timestamp belongs to. */
export function dateGroup(ts: number, now = Date.now()): DateGroup {
  const today = startOfDay(now)
  if (ts >= today) return 'Today'
  if (ts >= today - DAY) return 'Yesterday'
  if (ts >= today - 7 * DAY) return 'Previous 7 days'
  if (ts >= today - 30 * DAY) return 'Previous 30 days'
  return 'Older'
}

/** Groups items by dateGroup, keeping input order inside each group and the group order above. */
export function groupByDate<T>(items: T[], getTs: (item: T) => number, now = Date.now()): { group: DateGroup; items: T[] }[] {
  const order: DateGroup[] = ['Today', 'Yesterday', 'Previous 7 days', 'Previous 30 days', 'Older']
  const map = new Map<DateGroup, T[]>()
  for (const item of items) {
    const g = dateGroup(getTs(item), now)
    const list = map.get(g)
    if (list) list.push(item)
    else map.set(g, [item])
  }
  return order.filter((g) => map.has(g)).map((g) => ({ group: g, items: map.get(g)! }))
}

/** "512 B", "14.2 KB", "3.1 MB". */
export function formatBytes(n: number): string {
  if (!Number.isFinite(n) || n < 0) return '0 B'
  if (n < 1024) return `${n} B`
  const units = ['KB', 'MB', 'GB', 'TB']
  let v = n / 1024
  let i = 0
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024
    i++
  }
  return `${v < 10 ? v.toFixed(1) : Math.round(v)} ${units[i]}`
}

/** Token counts: "840", "12.3k", "200k", "1.05M". */
export function formatTokens(n: number | undefined): string {
  if (n === undefined || !Number.isFinite(n)) return '0'
  if (n < 1000) return String(Math.round(n))
  if (n < 1_000_000) {
    const k = n / 1000
    return `${k < 100 ? trimZeros(k.toFixed(1)) : Math.round(k)}k`
  }
  return `${trimZeros((n / 1_000_000).toFixed(2))}M`
}

function trimZeros(s: string): string {
  return s.includes('.') ? s.replace(/\.?0+$/, '') : s
}

/** "420ms", "2.4s", "1m 05s", "1h 02m". */
export function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return '0ms'
  if (ms < 1000) return `${Math.round(ms)}ms`
  const s = ms / 1000
  if (s < 60) return `${s < 10 ? s.toFixed(1) : Math.round(s)}s`
  const m = Math.floor(s / 60)
  if (m < 60) return `${m}m ${String(Math.floor(s % 60)).padStart(2, '0')}s`
  return `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, '0')}m`
}

/** "1 file", "3 files", "2 matches" (pass the plural when it isn't singular + "s"). */
export function plural(count: number, singular: string, pluralForm = `${singular}s`): string {
  return `${count} ${count === 1 ? singular : pluralForm}`
}

/** Last path segment; works with / and \ separators and trailing slashes. */
export function basename(path: string): string {
  const trimmed = path.replace(/[\\/]+$/, '')
  const i = Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\'))
  return i === -1 ? trimmed : trimmed.slice(i + 1) || trimmed
}

/** Everything before the last path segment ('' when there is none). */
export function dirname(path: string): string {
  const trimmed = path.replace(/[\\/]+$/, '')
  const i = Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\'))
  return i <= 0 ? '' : trimmed.slice(0, i)
}

/** File extension without the dot, lower-cased ('' when none). */
export function extname(path: string): string {
  const base = basename(path)
  const i = base.lastIndexOf('.')
  return i <= 0 ? '' : base.slice(i + 1).toLowerCase()
}

/**
 * Shortens a path for display by keeping the head and the last segments:
 * "E:\Claude Homework\projects\AI_IDE\src\main" -> "E:\...\AI_IDE\src\main".
 */
export function shortenPath(path: string, max = 48): string {
  if (path.length <= max) return path
  const sep = path.includes('\\') && !path.includes('/') ? '\\' : '/'
  const parts = path.split(/[\\/]/)
  const head = parts[0] === '' ? sep : parts[0] + sep
  let tail = parts[parts.length - 1] ?? ''
  for (let i = parts.length - 2; i > 0; i--) {
    const next = parts[i] + sep + tail
    if (head.length + 3 + sep.length + next.length > max) break
    tail = next
  }
  const out = `${head}...${sep}${tail}`
  return out.length <= max ? out : truncate(tail, max)
}

/** Cuts a string to max characters with a trailing ellipsis character. */
export function truncate(s: string, max: number): string {
  if (s.length <= max) return s
  return s.slice(0, Math.max(0, max - 1)).trimEnd() + '\u2026'
}

/** First line of a text, collapsed whitespace, truncated; for previews and titles. */
export function firstLine(s: string, max = 80): string {
  const line = s.trim().split('\n', 1)[0] ?? ''
  return truncate(line.replace(/\s+/g, ' '), max)
}

/** One or two letter monogram for a provider or folder name: "OpenRouter" -> "OR", "ollama" -> "O". */
export function initials(name: string): string {
  const words = name.trim().split(/[\s_\-.]+/).filter(Boolean)
  if (words.length === 0) return '?'
  if (words.length === 1) {
    const w = words[0]!
    const caps = w.match(/[A-Z]/g)
    return caps && caps.length >= 2 ? caps.slice(0, 2).join('') : w[0]!.toUpperCase()
  }
  return (words[0]![0]! + words[1]![0]!).toUpperCase()
}

/** Human label for a model: its label when the provider gave one, else the id. */
export function modelLabel(model: { id: string; label?: string } | undefined | null, fallback = 'No model'): string {
  if (!model) return fallback
  return model.label?.trim() || model.id
}

/** Context window as "200k context" / "1M context"; '' when unknown. */
export function formatContextWindow(tokens: number | undefined): string {
  return tokens ? `${formatTokens(tokens)} context` : ''
}

/** Integer with locale grouping, e.g. "12,480". */
export function formatNumber(n: number): string {
  return new Intl.NumberFormat().format(n)
}
