// Shared by the editor and the settings summaries; kept apart so importing it does not load CodeMirror.

export const fmtCount = (n: number) => n.toLocaleString('en-US')

/** Rough token estimate (characters / 4), e.g. "about 14.6k tokens". */
export function tokensLabel(chars: number): string {
  const tokens = Math.round(chars / 4)
  if (tokens < 1000) return `about ${fmtCount(tokens)} tokens`
  return `about ${(tokens / 1000).toFixed(tokens < 100_000 ? 1 : 0)}k tokens`
}

/** "1,243 lines, 58,201 characters, about 14.6k tokens" or "Empty". */
export function textSummary(text: string): string {
  if (!text.trim()) return 'Empty'
  const lines = text.split('\n').length
  return `${fmtCount(lines)} ${lines === 1 ? 'line' : 'lines'}, ${fmtCount(text.length)} characters, ${tokensLabel(text.length)}`
}
