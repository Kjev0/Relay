// Server-Sent Events parser, kept in its own module so a test can import it
// without pulling the whole provider pipeline (ProviderError, retry wrapper,
// adapter imports) into the dependency graph. http.ts re-exports the types
// and functions so the rest of the codebase does not need to care about the
// split.

export interface SSEMessage {
  /** `event:` field, or "message" when absent (OpenAI-style streams never set it). */
  event: string
  /** All `data:` lines of the event joined with "\n". */
  data: string
}

export interface SSEParseOptions {
  /** Called for every received chunk with the byte count, including comment-only keep-alives. Feeds the idle watchdog. */
  onActivity?: (bytes: number) => void
  /** When true, log the byte count and raw text of every chunk. Defaults to the RELAY_SSE_DEBUG=1 env flag. */
  debugChunks?: boolean
}

/**
 * Normalise newly arrived SSE text into the buffer:
 * - CRLF and lone CR become LF.
 * - A CR that lands on the last byte of a chunk is held in `pendingCR` so the
 *   LF that may start the next chunk is recognised as the CRLF partner, not a
 *   second newline. This is the only cross-chunk state the parser needs.
 * Nothing is ever truncated from the input: every byte either lands in the
 * buffer verbatim or is converted exactly 1:1 to its normalised form.
 */
export function normaliseSSEChunk(text: string, pendingCR: boolean): { normalised: string; pendingCR: boolean } {
  if (text.length === 0) return { normalised: '', pendingCR }
  let out = ''
  let i = 0
  // If the previous chunk ended on CR, emit it as a '\n' now; a leading LF on
  // this chunk belongs to that CR and is swallowed.
  if (pendingCR) {
    out = '\n'
    if (text.charCodeAt(0) === 10) i = 1
    pendingCR = false
  }
  for (; i < text.length; i++) {
    const c = text.charCodeAt(i)
    if (c === 13) {
      // CR
      if (i + 1 < text.length) {
        out += '\n'
        if (text.charCodeAt(i + 1) === 10) i++ // CRLF: skip the LF
      } else {
        pendingCR = true // CR sits on the boundary; decide on the next chunk
      }
    } else {
      out += text[i]
    }
  }
  return { normalised: out, pendingCR }
}

/**
 * Parse one complete SSE event (text with lines separated by '\n', no trailing
 * blank line) into an SSEMessage, or undefined for keep-alives / events with
 * no data fields. WHATWG field rules:
 * - A line starting with ':' is a comment, ignored entirely.
 * - A line with no ':' is a field name with an empty value.
 * - Otherwise, field is up to the FIRST colon; value is everything after it,
 *   with exactly ONE leading space stripped if present. Later colons are part
 *   of the value — critical for JSON payloads that contain colons.
 * - Multiple 'data:' lines are joined with '\n' into a single payload.
 */
export function processSSEEvent(text: string): SSEMessage | undefined {
  if (text.length === 0) return undefined
  const dataLines: string[] = []
  let eventName = ''
  for (const line of text.split('\n')) {
    if (line.length === 0) continue
    if (line.charCodeAt(0) === 58) continue // ':' comment
    const colon = line.indexOf(':')
    const field = colon === -1 ? line : line.slice(0, colon)
    let value = colon === -1 ? '' : line.slice(colon + 1)
    // strip exactly one optional leading space, per the spec; never trim more
    if (value.length > 0 && value.charCodeAt(0) === 32) value = value.slice(1)
    if (field === 'data') dataLines.push(value)
    else if (field === 'event') eventName = value
    // id / retry / unknown fields are not used by any provider adapter
  }
  if (dataLines.length === 0) return undefined
  return { event: eventName || 'message', data: dataLines.join('\n') }
}

/** Toggle with RELAY_SSE_DEBUG=1 to log the length and raw text of every network chunk the parser receives. */
const SSE_DEBUG_ENV = (() => {
  try {
    return typeof process !== 'undefined' && process.env?.RELAY_SSE_DEBUG === '1'
  } catch {
    return false
  }
})()

/**
 * Chars kept out of each repair pass so a repair pattern that straddles a chunk
 * boundary cannot be partially matched and stripped prematurely. Must be at
 * least as long as the longest repair pattern we care about:
 *   - ": ping\n\n" is 8 chars.
 *   - "retry:" (longest SSE field prefix we check against) is 6 chars.
 *   - 16 is a safe upper bound for both plus a cushion.
 * Events whose '\n\n' terminator falls inside the held tail are deferred to
 * the next chunk; at EOF the hold-back is dropped and everything is flushed.
 */
const REPAIR_HOLD_BACK = 16

/** SSE field prefixes a legitimate line after a '\n\n' event boundary can start with. */
const SSE_FIELD_PREFIXES = ['data:', 'event:', 'id:', 'retry:'] as const
const SSE_FIELD_MAX_LEN = 6 // 'retry:'

/**
 * Scan `text` for every '\n\n' that is almost certainly a mid-line injection
 * (the chars after it do not begin a legitimate SSE line) and remove it,
 * splicing the two sides back together.
 *
 * A '\n\n' is a legitimate event boundary when the chars after it start one of:
 *   - an SSE field: `data:`, `event:`, `id:`, `retry:`
 *   - a comment: `:`
 *   - another `\n` (empty event)
 *   - end of input
 * Anything else is injected content, because valid JSON never contains a raw
 * newline (newlines inside strings are escaped as `\n`), so a `data:` line
 * cannot legitimately be split across a '\n\n'.
 *
 * Deferral: when the chars after `\n\n` are too short to decide (fewer than
 * SSE_FIELD_MAX_LEN chars and no clear verdict yet), stop scanning and leave
 * the remainder of the input unchanged. The caller re-runs the repair on the
 * next chunk or at EOF, at which point either more context is available or
 * the lenient-final mode decides.
 *
 * This avoids the "regex lookahead cannot match for lack of chars" pitfall:
 * `/\n\n(?!data:)/` on `"\n\nda"` wrongly succeeds because `data:` cannot be
 * matched for lack of chars; the manual scanner recognises `da` as a prefix
 * of `data:` and defers instead.
 */
function stripContinuations(text: string, final: boolean): { out: string; count: number } {
  let count = 0
  let out = ''
  let i = 0
  while (i < text.length) {
    if (text[i] !== '\n' || i + 1 >= text.length || text[i + 1] !== '\n') {
      out += text[i]
      i++
      continue
    }
    // Candidate '\n\n' at position i.
    const after = i + 2
    if (after >= text.length) {
      // '\n\n' at end of input: a legitimate (empty-event) terminator. Keep.
      out += '\n\n'
      i = after
      continue
    }
    const nextChar = text[after]
    if (nextChar === '\n' || nextChar === ':') {
      out += '\n\n' // empty event or comment: legitimate.
      i = after
      continue
    }
    // Look ahead up to SSE_FIELD_MAX_LEN chars for a known field prefix.
    const windowEnd = Math.min(text.length, after + SSE_FIELD_MAX_LEN)
    const window = text.slice(after, windowEnd)
    let decided: 'keep' | 'strip' | 'defer' = 'defer'
    for (const p of SSE_FIELD_PREFIXES) {
      if (window.startsWith(p)) {
        decided = 'keep'
        break
      }
      // Partial prefix match: not enough chars yet to be sure.
      if (p.startsWith(window) && window.length < p.length) {
        decided = 'defer'
      }
    }
    if (decided === 'defer') {
      // If we have at least SSE_FIELD_MAX_LEN chars and still no prefix match,
      // the next line is definitely NOT an SSE field: strip.
      if (window.length >= SSE_FIELD_MAX_LEN) decided = 'strip'
      // At EOF we never get more chars, so decide now: strip.
      else if (final) decided = 'strip'
    }
    if (decided === 'strip') {
      count++
      i = after // drop the two '\n' chars entirely, splicing sides together
      continue
    }
    if (decided === 'keep') {
      out += '\n\n'
      i = after
      continue
    }
    // Still deferring: dump the rest of the text unchanged for the next pass.
    out += text.slice(i)
    break
  }
  return { out, count }
}

/**
 * Repair a buffer against proxy-injected keep-alives. Two repair passes:
 *
 *   1. Mid-line ": ping" + newline(s). Proxies that insert a keep-alive comment
 *      without first emitting a line break turn a legitimate 'data:' line into
 *      "...: ping\n\n..." — the parser then treats the injected '\n\n' as an
 *      event boundary and drops everything after it. The lookbehind `(?<!^|\n)`
 *      pins the match to positions that are NOT at the start of a line, so
 *      legitimate `: ping` keep-alives at line start are preserved.
 *      Mid-stream the pattern requires BOTH newlines (`\n\n`) so a partially
 *      arrived pattern cannot be matched prematurely; at EOF a single `\n`
 *      is also accepted (the second one is never going to come).
 *
 *   2. Generalised continuation repair via stripContinuations() — any `\n\n`
 *      not followed by an SSE field prefix is treated as injected and removed.
 */
export function repairInjectedKeepAlives(
  text: string,
  final: boolean
): { repaired: string; pingStrips: number; continuationFixes: number } {
  let pingStrips = 0
  // Primary: mid-line ": ping" keep-alive comment with its trailing newlines.
  // Mid-stream: strict `\n\n` (both newlines must be present).
  // Final: lenient `\n{1,2}` (strip even if only one `\n` ever arrived).
  const pingRe = final ? /(?<!^|\n): ?ping\n{1,2}/g : /(?<!^|\n): ?ping\n\n/g
  const afterPing = text.replace(pingRe, () => {
    pingStrips++
    return ''
  })
  const cont = stripContinuations(afterPing, final)
  return { repaired: cont.out, pingStrips, continuationFixes: cont.count }
}

/**
 * WHATWG-style Server-Sent Events parser for fetch bodies.
 *
 * Correctness contract:
 * - TextDecoder with `stream: true` keeps a UTF-8 code point whole across a
 *   chunk boundary (so a split in the middle of 'æ' or an emoji never loses
 *   bytes).
 * - A single buffer accumulates all normalised text across chunks. The end of
 *   a network chunk is NEVER treated as the end of a line or an event.
 * - CRLF and lone CR are normalised to LF; a CR on the chunk boundary is
 *   held in `pendingCR` and resolved against the next chunk.
 * - Events are delimited by a blank line, i.e. '\n\n' in the normalised buffer.
 *   Everything before the first '\n\n' is a complete event; everything after
 *   stays in the buffer until the next '\n\n' arrives.
 * - At EOF the decoder is flushed, any remaining bare CR is realised, and if
 *   the buffer still holds a non-empty event it is dispatched (many servers
 *   omit the final blank line before closing the socket).
 */
export async function* parseSSE(body: ReadableStream<Uint8Array>, opts: SSEParseOptions = {}): AsyncGenerator<SSEMessage> {
  const reader = body.getReader()
  // TextDecoder strips a leading BOM and, with stream: true, keeps split code points.
  const decoder = new TextDecoder('utf-8')
  const debug = opts.debugChunks ?? SSE_DEBUG_ENV
  let buffer = ''
  let pendingCR = false

  /** Run repair, log any fixes, and update the buffer. `final` must be true only on EOF. */
  const runRepair = (final: boolean): void => {
    const inputLen = final ? buffer.length : buffer.length - REPAIR_HOLD_BACK
    if (inputLen <= 0) return
    const prefix = final ? buffer : buffer.slice(0, inputLen)
    const r = repairInjectedKeepAlives(prefix, final)
    if (r.pingStrips > 0 || r.continuationFixes > 0) {
      // eslint-disable-next-line no-console -- surface each repair for confirmation
      console.warn(
        `[sse:repair] repaired mid-line keep-alive: pingStrips=${r.pingStrips} continuationFixes=${r.continuationFixes} ` +
          `final=${final} bufferLen=${buffer.length} prefixLen=${inputLen}`
      )
    }
    buffer = final ? r.repaired : r.repaired + buffer.slice(inputLen)
  }

  try {
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      opts.onActivity?.(value.byteLength)
      const text = decoder.decode(value, { stream: true })
      if (debug) {
        // eslint-disable-next-line no-console -- opt-in telemetry
        console.error(`[sse:chunk] bytes=${value.byteLength} chars=${text.length} raw=${JSON.stringify(text)}`)
      }
      const n = normaliseSSEChunk(text, pendingCR)
      buffer += n.normalised
      pendingCR = n.pendingCR
      // Repair proxy-injected keep-alives before splitting; keep the last
      // REPAIR_HOLD_BACK chars out so a straddled pattern doesn't match early.
      runRepair(false)
      // Dispatch every complete event whose terminator sits in the safe prefix.
      // Events whose '\n\n' is inside the held tail are deferred to the next
      // chunk (or EOF), avoiding the chunk-boundary premature-match problem.
      for (;;) {
        const safeLimit = buffer.length - REPAIR_HOLD_BACK
        if (safeLimit <= 0) break
        const sep = buffer.indexOf('\n\n')
        if (sep === -1 || sep >= safeLimit) break
        const eventText = buffer.slice(0, sep)
        buffer = buffer.slice(sep + 2)
        const msg = processSSEEvent(eventText)
        if (msg) yield msg
      }
    }
    // Flush: finish the decoder, realise any held CR, run the lenient repair.
    const tail = decoder.decode()
    const n = normaliseSSEChunk(tail, pendingCR)
    buffer += n.normalised
    if (n.pendingCR) buffer += '\n' // a bare CR at absolute end becomes an LF
    runRepair(true)
    let sep: number
    while ((sep = buffer.indexOf('\n\n')) !== -1) {
      const eventText = buffer.slice(0, sep)
      buffer = buffer.slice(sep + 2)
      const msg = processSSEEvent(eventText)
      if (msg) yield msg
    }
    if (buffer.length > 0) {
      const msg = processSSEEvent(buffer)
      buffer = ''
      if (msg) yield msg
    }
  } finally {
    // Runs on completion, consumer break and errors (abort included); closes the socket.
    reader.cancel().catch(() => {})
  }
}
