// Stand-alone test for the SSE parser in src/main/providers/http.ts.
// Run with: npm run test:parser (node --experimental-strip-types tests/parseSSE.test.ts)
//
// Covers:
//   - Correct parse of a known event stream (sanity).
//   - Random byte-level chunk splits of the SAME stream, 500 iterations.
//   - Splits are allowed to land inside multibyte code points (æøå, emoji)
//     and in the middle of CRLF; TextDecoder stream mode + the parser's
//     pendingCR must preserve content.
//   - CRLF-only, LF-only, bare-CR line endings.
//   - Multi-'data:' events joined with '\n'.
//   - Keep-alive comments ignored.
//   - Final event without trailing blank line still dispatched.

import assert from 'node:assert/strict'
import { parseSSE, type SSEMessage } from '../src/main/providers/sse-parser.ts'

const encoder = new TextEncoder()

/** Build a ReadableStream<Uint8Array> that yields the given byte slices one at a time. */
function streamOf(chunks: Uint8Array[]): ReadableStream<Uint8Array> {
  let i = 0
  return new ReadableStream<Uint8Array>({
    pull(ctrl) {
      if (i >= chunks.length) {
        ctrl.close()
        return
      }
      ctrl.enqueue(chunks[i]!)
      i++
    }
  })
}

/** Split a Uint8Array into N random non-empty slices. The split points can land anywhere, including inside a UTF-8 code point. */
function randomByteSplits(bytes: Uint8Array, pieces: number, rng: () => number): Uint8Array[] {
  if (pieces <= 1 || bytes.length <= 1) return [bytes]
  const cuts = new Set<number>()
  while (cuts.size < Math.min(pieces - 1, bytes.length - 1)) {
    cuts.add(1 + Math.floor(rng() * (bytes.length - 1)))
  }
  const sorted = [...cuts].sort((a, b) => a - b)
  const out: Uint8Array[] = []
  let prev = 0
  for (const c of sorted) {
    out.push(bytes.subarray(prev, c))
    prev = c
  }
  out.push(bytes.subarray(prev))
  return out
}

/** Mulberry32 PRNG so a failing seed is reproducible. */
function seededRng(seed: number): () => number {
  let s = seed >>> 0
  return () => {
    s = (s + 0x6d2b79f5) >>> 0
    let t = s
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

async function collect(body: ReadableStream<Uint8Array>): Promise<SSEMessage[]> {
  const out: SSEMessage[] = []
  for await (const m of parseSSE(body)) out.push(m)
  return out
}

// Fixture: ASCII and multibyte, CRLF line endings, keep-alive comments,
// multi-'data:' event, final event with no trailing blank line.
const FIXTURE =
  [
    ': keep-alive',
    'event: chat.delta',
    'data: {"delta":{"text":"hej æøå"}}',
    '',
    ': ping',
    'data: {"delta":{"text":"🚀 fire"}}',
    '',
    // multi-'data:' event; the two lines must be joined with '\n'
    'event: multi',
    'data: {"line":1}',
    'data: {"line":2}',
    '',
    'data: {"final":true}' // no trailing blank line, EOF dispatches it
  ].join('\r\n') + '\r\n'

const EXPECTED: SSEMessage[] = [
  { event: 'chat.delta', data: '{"delta":{"text":"hej æøå"}}' },
  { event: 'message', data: '{"delta":{"text":"🚀 fire"}}' },
  { event: 'multi', data: '{"line":1}\n{"line":2}' },
  { event: 'message', data: '{"final":true}' }
]

function assertSameEvents(got: SSEMessage[], label: string): void {
  assert.deepEqual(got, EXPECTED, `${label}: expected ${JSON.stringify(EXPECTED)}, got ${JSON.stringify(got)}`)
}

async function testSingleChunk(): Promise<void> {
  const events = await collect(streamOf([encoder.encode(FIXTURE)]))
  assertSameEvents(events, 'single chunk (CRLF)')
}

async function testLFOnly(): Promise<void> {
  const lf = FIXTURE.replace(/\r\n/g, '\n')
  const events = await collect(streamOf([encoder.encode(lf)]))
  assertSameEvents(events, 'LF-only line endings')
}

async function testBareCROnly(): Promise<void> {
  // bare CR terminators: the spec allows them and so does the parser
  const cr = FIXTURE.replace(/\r\n/g, '\r')
  const events = await collect(streamOf([encoder.encode(cr)]))
  assertSameEvents(events, 'bare-CR line endings')
}

async function testCRLFSplitExactlyBetween(): Promise<void> {
  // Hard-force a split at every CRLF boundary: pathological for pendingCR.
  const bytes = encoder.encode(FIXTURE)
  const slices: Uint8Array[] = []
  for (let i = 0; i < bytes.length; i++) {
    if (bytes[i] === 13 /* CR */ && i + 1 < bytes.length && bytes[i + 1] === 10 /* LF */) {
      // emit up to and including CR, then split; next slice starts with LF
      slices.push(bytes.subarray(0, i + 1))
      // adjust: we'll rebuild cleanly below
      break
    }
  }
  // simpler: split between every single byte so every CRLF is split
  const perByte = Array.from(bytes, (_, i) => bytes.subarray(i, i + 1))
  const events = await collect(streamOf(perByte))
  assertSameEvents(events, 'one byte per chunk (every CRLF split)')
  // silence unused
  void slices
}

async function testRandomByteSplits(): Promise<void> {
  const bytes = encoder.encode(FIXTURE)
  const seeds = [1, 2, 3, 7, 11, 13, 31, 42, 99, 131, 257, 523, 1024, 2048, 4096]
  for (const seed of seeds) {
    const rng = seededRng(seed)
    for (let trial = 0; trial < 50; trial++) {
      const pieces = 1 + Math.floor(rng() * bytes.length)
      const slices = randomByteSplits(bytes, pieces, rng)
      let events: SSEMessage[]
      try {
        events = await collect(streamOf(slices))
      } catch (e) {
        throw new Error(`seed=${seed} trial=${trial} pieces=${pieces} threw: ${(e as Error).message}`)
      }
      try {
        assertSameEvents(events, `seed=${seed} trial=${trial} pieces=${pieces}`)
      } catch (e) {
        // Dump the slice sizes so the failing split is reproducible.
        const sizes = slices.map((s) => s.byteLength)
        throw new Error(`${(e as Error).message}\n  slice sizes=${JSON.stringify(sizes)}`)
      }
    }
  }
}

async function testEmptyAndCommentOnly(): Promise<void> {
  const only = ':\n\n: another\n\n'
  const events = await collect(streamOf([encoder.encode(only)]))
  assert.deepEqual(events, [], 'comment-only stream dispatches no events')
}

async function testColonsInData(): Promise<void> {
  // The value contains many colons; the field split must stop at the FIRST one.
  const stream = 'data: {"url":"https://example.com:443/x","time":"12:34:56"}\n\n'
  const events = await collect(streamOf([encoder.encode(stream)]))
  assert.deepEqual(events, [{ event: 'message', data: '{"url":"https://example.com:443/x","time":"12:34:56"}' }], 'inner colons preserved')
}

async function testNoLeadingSpaceStripBeyondOne(): Promise<void> {
  // "data:  X" has TWO leading spaces; the spec strips exactly one.
  const stream = 'data:  X\n\n'
  const events = await collect(streamOf([encoder.encode(stream)]))
  assert.deepEqual(events, [{ event: 'message', data: ' X' }], 'exactly one space stripped')
}

async function testTruncatedPayloadStillDispatched(): Promise<void> {
  // When the server emits an event whose data: value is incomplete JSON (one
  // "}" short), the SSE parser must still deliver it as a complete event. It
  // is the mapStream layer that then runs tryParseWire + skip-and-continue —
  // the parser's job stops at the SSE boundary.
  const stream = ['data: {"model":"kimi-k3"', '', 'data: {"ok":true}', '', ''].join('\n')
  const events = await collect(streamOf([encoder.encode(stream)]))
  assert.deepEqual(
    events,
    [
      { event: 'message', data: '{"model":"kimi-k3"' },
      { event: 'message', data: '{"ok":true}' }
    ],
    'parser dispatches both events verbatim, invalid-JSON check is the adapter\'s job'
  )
}

async function testSingleNewlineDoesNotEndEvent(): Promise<void> {
  // Two 'data:' lines separated by ONLY '\n' belong to the same event. A single
  // newline must never dispatch; only a blank line (two consecutive newlines).
  const stream = 'data: part1\ndata: part2\n\n'
  const events = await collect(streamOf([encoder.encode(stream)]))
  assert.deepEqual(events, [{ event: 'message', data: 'part1\npart2' }], 'single-\\n joins data: lines, not events')
}

// ---------------------------------------------------------------------------
// Proxy-injected ": ping" repair tests.
//
// Context: api.reformboss.com's proxy inserts ': ping\n\n' into the MIDDLE of a
// data line instead of between events, cutting a single JSON chunk in half.
// The parser must splice the two sides back together, and must keep working
// when the injection straddles a chunk boundary.
// ---------------------------------------------------------------------------

/** Build a JSON stream chunk event line for the reformboss example. */
function reformbossChunk(objectValue: string): string {
  return (
    'data: {"id":"chatcmpl_abc","choices":[{"index":0,"delta":{"tool_calls":' +
    `[{"function":{"arguments":")\\\\n"},"index":0}]},"finish_reason":null,"logprobs":null}],"object":"${objectValue}"}`
  )
}

async function testExactReformbossExample(): Promise<void> {
  // The exact byte sequence the user captured: ': ping\n\n' injected mid-line
  // right where "chat.completion.chunk" would have ended with ".chunk".
  const injected =
    'data: {"id":"chatcmpl_abc","choices":[{"index":0,"delta":{"tool_calls":' +
    '[{"function":{"arguments":")\\\\n"},"index":0}]},"finish_reason":null,"logprobs":null}],"object":"chat.completion: ping\n\n.chunk"}\n\n'
  const events = await collect(streamOf([encoder.encode(injected)]))
  assert.equal(events.length, 1, `expected 1 event after repair, got ${events.length}: ${JSON.stringify(events)}`)
  const parsed = JSON.parse(events[0]!.data) as { object: string; choices: Array<{ delta: { tool_calls: Array<{ function: { arguments: string } }> } }> }
  assert.equal(parsed.object, 'chat.completion.chunk', 'repaired "object" field')
  assert.equal(parsed.choices[0]!.delta.tool_calls[0]!.function.arguments, ')\\n', 'tool-call arguments preserved intact')
}

async function testPingInjectedBetweenKeyAndValue(): Promise<void> {
  // Injection lands between a JSON key and its value (inside a string).
  const stream = 'data: {"name":"hello: ping\n\n world","ok":true}\n\n'
  const events = await collect(streamOf([encoder.encode(stream)]))
  assert.deepEqual(events, [{ event: 'message', data: '{"name":"hello world","ok":true}' }], 'repaired mid-string injection')
}

async function testPingInjectedInsideToolCallArgs(): Promise<void> {
  // Three streamed events; the middle one has ": ping\n\n" injected inside the
  // tool_calls `arguments` string. The injection sits between two letters of a
  // string value, so removing it restores the original JSON intact.
  const good1 = reformbossChunk('chat.completion.chunk') + '\n\n'
  // The arguments field reads  {"path":"a<injection>b"}  — after repair,  {"path":"ab"}.
  const broken =
    'data: {"id":"x","choices":[{"delta":{"tool_calls":[{"function":{"arguments":"{\\"path\\":\\"a: ping\n\nb\\"}"},"index":0}]},"finish_reason":null}]}\n\n'
  const good2 = reformbossChunk('chat.completion.chunk') + '\n\n'
  const events = await collect(streamOf([encoder.encode(good1 + broken + good2)]))
  assert.equal(events.length, 3, `expected 3 events, got ${events.length}`)
  const mid = JSON.parse(events[1]!.data) as { choices: Array<{ delta: { tool_calls: Array<{ function: { arguments: string } }> } }> }
  // After repair the injected ': ping\n\n' is gone, so the arguments string is intact.
  assert.equal(mid.choices[0]!.delta.tool_calls[0]!.function.arguments, '{"path":"ab"}', 'tool-call arguments restored to complete JSON')
}

async function testLegitPingCommentAtLineStart(): Promise<void> {
  // A legitimate ': ping' keep-alive at the START of a line between two events
  // must NOT be stripped; processSSEEvent discards it as a comment, so the
  // observable behaviour is "no event emitted for the ping", not corruption.
  const stream = 'data: {"a":1}\n\n: ping\n\ndata: {"b":2}\n\n'
  const events = await collect(streamOf([encoder.encode(stream)]))
  assert.deepEqual(
    events,
    [
      { event: 'message', data: '{"a":1}' },
      { event: 'message', data: '{"b":2}' }
    ],
    'legitimate ": ping" at line start is preserved and ignored'
  )
}

async function testPingSplitAcrossChunks(): Promise<void> {
  // The injection pattern straddles a chunk boundary. Test every single split
  // position within the exact reformboss example to catch off-by-one bugs.
  const full =
    'data: {"id":"chatcmpl_abc","choices":[{"index":0,"delta":{"tool_calls":' +
    '[{"function":{"arguments":")\\\\n"},"index":0}]},"finish_reason":null,"logprobs":null}],"object":"chat.completion: ping\n\n.chunk"}\n\n'
  const bytes = encoder.encode(full)
  // Only test splits inside the risky region (around ": ping\n\n") plus 32 chars
  // on each side, to keep the suite fast but still cover every meaningful boundary.
  const pingIdx = full.indexOf(': ping')
  const from = Math.max(1, pingIdx - 32)
  const to = Math.min(bytes.length - 1, pingIdx + 32)
  for (let split = from; split < to; split++) {
    const chunks = [bytes.subarray(0, split), bytes.subarray(split)]
    let events: SSEMessage[]
    try {
      events = await collect(streamOf(chunks))
    } catch (e) {
      throw new Error(`split=${split} threw: ${(e as Error).message}`)
    }
    assert.equal(events.length, 1, `split=${split}: expected 1 event, got ${events.length}`)
    const parsed = JSON.parse(events[0]!.data) as { object: string }
    assert.equal(parsed.object, 'chat.completion.chunk', `split=${split}: "object" field repaired`)
  }
}

async function testPingSplitByteByByte(): Promise<void> {
  // Degenerate case: feed the entire reformboss example one byte at a time.
  // Covers every chunk boundary simultaneously (including splits inside the
  // ": ping", inside the "\n\n", and between all neighbouring bytes).
  const full =
    'data: {"id":"chatcmpl_abc","choices":[{"index":0,"delta":{"tool_calls":' +
    '[{"function":{"arguments":")\\\\n"},"index":0}]},"finish_reason":null,"logprobs":null}],"object":"chat.completion: ping\n\n.chunk"}\n\n'
  const bytes = encoder.encode(full)
  const chunks: Uint8Array[] = []
  for (let i = 0; i < bytes.length; i++) chunks.push(bytes.subarray(i, i + 1))
  const events = await collect(streamOf(chunks))
  assert.equal(events.length, 1, `one-byte-per-chunk: expected 1 event, got ${events.length}`)
  const parsed = JSON.parse(events[0]!.data) as { object: string; choices: Array<{ delta: { tool_calls: Array<{ function: { arguments: string } }> } }> }
  assert.equal(parsed.object, 'chat.completion.chunk', 'repaired "object" field byte-by-byte')
  assert.equal(parsed.choices[0]!.delta.tool_calls[0]!.function.arguments, ')\\n', 'tool-call arguments intact byte-by-byte')
}

async function testGeneralisedContinuationRepair(): Promise<void> {
  // A different mid-line injection ('.foo\n\n') that is NOT ': ping' but still
  // breaks a data line in half. The generalised continuation repair must splice
  // it, because the orphan line starts with '"' which is not an SSE field prefix.
  const stream = 'data: {"model":"kimi-k3\n\n","ok":true}\n\n'
  const events = await collect(streamOf([encoder.encode(stream)]))
  assert.deepEqual(events, [{ event: 'message', data: '{"model":"kimi-k3","ok":true}' }], 'continuation repair merged the orphan line')
}

async function run(): Promise<void> {
  const tests: Array<[string, () => Promise<void>]> = [
    ['single chunk (CRLF)', testSingleChunk],
    ['LF-only line endings', testLFOnly],
    ['bare-CR line endings', testBareCROnly],
    ['one byte per chunk', testCRLFSplitExactlyBetween],
    ['random byte splits (750 trials)', testRandomByteSplits],
    ['comment-only stream', testEmptyAndCommentOnly],
    ['colons preserved in value', testColonsInData],
    ['leading-space strip is exactly one', testNoLeadingSpaceStripBeyondOne],
    ['truncated JSON still dispatched by SSE layer', testTruncatedPayloadStillDispatched],
    ['single \\n does not end an event', testSingleNewlineDoesNotEndEvent],
    ['exact reformboss ": ping" injection example', testExactReformbossExample],
    ['": ping" injected between key and value', testPingInjectedBetweenKeyAndValue],
    ['": ping" injected inside tool_calls arguments', testPingInjectedInsideToolCallArgs],
    ['legit ": ping" at line start is preserved', testLegitPingCommentAtLineStart],
    ['": ping" split across chunk boundary (every position in region)', testPingSplitAcrossChunks],
    ['": ping" byte-by-byte (every chunk boundary)', testPingSplitByteByByte],
    ['generalised continuation repair (non-ping injection)', testGeneralisedContinuationRepair]
  ]
  let failed = 0
  for (const [name, fn] of tests) {
    try {
      await fn()
      process.stdout.write(`  ok  ${name}\n`)
    } catch (e) {
      failed++
      process.stdout.write(`  FAIL ${name}\n    ${(e as Error).message}\n`)
    }
  }
  if (failed) {
    process.stdout.write(`\n${failed} failed\n`)
    process.exit(1)
  }
  process.stdout.write(`\nall ${tests.length} suites passed\n`)
}

run().catch((e) => {
  process.stderr.write(`runner crashed: ${(e as Error).stack ?? e}\n`)
  process.exit(1)
})
