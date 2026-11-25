// `/timer <when> <prompt>`: hold a prompt and send it later.
//   <when> is a duration ("3 hours", "90m", "1h30m", "1 hour 30 minutes")
//   or a clock time ("18:00", "18.00", "6pm", "6:30pm"). A clock time that has
//   already passed today means tomorrow.

const UNITS: Record<string, number> = {
  s: 1_000, sec: 1_000, secs: 1_000, second: 1_000, seconds: 1_000,
  m: 60_000, min: 60_000, mins: 60_000, minute: 60_000, minutes: 60_000,
  h: 3_600_000, hr: 3_600_000, hrs: 3_600_000, hour: 3_600_000, hours: 3_600_000,
  d: 86_400_000, day: 86_400_000, days: 86_400_000
}
const DURATION_PART = /^(\d+(?:[.,]\d+)?)\s*([a-z]+)(?![a-z])\s*(?:and\s+)?/i
const CLOCK = /^(\d{1,2})(?:[:.](\d{2}))?\s*(am|pm)?(?=\s|$)\s*/i

export type TimerParse = { sendAt: number; text: string } | { error: string }

/** True when the message is a /timer command (whole-token match, so /timers does not count). */
export function isTimerCommand(text: string): boolean {
  return /^\/timer(?=\s|$)/.test(text.trim())
}

/** Parses a `/timer ...` message. `now` is injectable for tests. */
export function parseTimer(input: string, now = new Date()): TimerParse {
  const rest = input.trim().replace(/^\/timer(?=\s|$)/, '').trim()
  if (!rest) return { error: 'Use /timer 3 hours <prompt> or /timer 18:00 <prompt>.' }

  // duration: one or more "<number> <unit>" parts
  let ms = 0
  let tail = rest
  for (let m = DURATION_PART.exec(tail); m && UNITS[m[2]!.toLowerCase()]; m = DURATION_PART.exec(tail)) {
    ms += parseFloat(m[1]!.replace(',', '.')) * UNITS[m[2]!.toLowerCase()]!
    tail = tail.slice(m[0].length)
  }
  if (ms > 0) return { sendAt: now.getTime() + Math.round(ms), text: tail.trim() }

  // clock time: needs ":"/"." minutes or am/pm, so a bare "3" is not read as 03:00
  const c = CLOCK.exec(rest)
  if (c && (c[2] !== undefined || c[3])) {
    let hour = Number(c[1])
    const minute = Number(c[2] ?? 0)
    const ampm = c[3]?.toLowerCase()
    if (ampm && (hour < 1 || hour > 12)) return { error: `"${c[0].trim()}" is not a valid time.` }
    if (ampm) hour = (hour % 12) + (ampm === 'pm' ? 12 : 0)
    if (hour > 23 || minute > 59) return { error: `"${c[0].trim()}" is not a valid time.` }
    const at = new Date(now)
    at.setHours(hour, minute, 0, 0)
    if (at.getTime() <= now.getTime()) at.setDate(at.getDate() + 1)
    return { sendAt: at.getTime(), text: rest.slice(c[0].length).trim() }
  }
  return { error: `Could not read "${rest.split(/\s+/)[0]}" as a time. Use e.g. 3 hours, 90m or 18:00.` }
}

/** "18:00" today, "Tue 18:00" on another day. */
export function formatSendAt(sendAt: number, now = new Date()): string {
  const at = new Date(sendAt)
  const time = at.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
  return at.toDateString() === now.toDateString() ? time : `${at.toLocaleDateString([], { weekday: 'short' })} ${time}`
}
