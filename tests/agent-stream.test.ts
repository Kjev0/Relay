import assert from 'node:assert/strict'
import { test } from 'node:test'
import { streamSSE } from '../src/main/providers/http'
import { ProviderError, type ProviderContext } from '../src/main/providers/types'

const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))
const encoder = new TextEncoder()
const config = { id: 'test', kind: 'test', name: 'Test', enabled: true, hasKey: false, models: [], createdAt: 0 }

function context(fetchImpl: typeof fetch, lines: string[], phase: 'bootstrap' | 'task' = 'task'): ProviderContext {
  return { config, fetch: fetchImpl, streamPolicy: { phase, runId: 'run-test', log: (line) => lines.push(line) } }
}

test('task streams survive beyond five seconds with raw-byte FIRST_BYTE/DONE logs', async () => {
  const lines: string[] = []
  const parent = new AbortController()
  const fetchImpl: typeof fetch = async (_input, init) => {
    const signal = init!.signal!
    return new Response(new ReadableStream<Uint8Array>({
      async start(controller) {
        for (let i = 0; i < 7; i++) {
          await delay(800)
          if (signal.aborted) { controller.error(signal.reason); return }
          controller.enqueue(encoder.encode(': ping\n\n'))
        }
        controller.enqueue(encoder.encode('data: done\n\n'))
        controller.close()
      }
    }), { headers: { 'content-type': 'text/event-stream' } })
  }
  const chunks = []
  for await (const event of streamSSE(context(fetchImpl, lines), { url: 'https://example.com', headers: {}, body: {}, signal: parent.signal })) chunks.push(event)
  assert.equal(chunks.at(-1)?.data, 'done')
  assert.equal(parent.signal.aborted, false)
  assert.ok(lines.includes('[task] START run=run-test timeout_policy=stream-idle'))
  assert.equal(lines.filter((line) => line.startsWith('[task] FIRST_BYTE run=run-test ')).length, 1)
  assert.match(lines.at(-1)!, /^\[task\] DONE run=run-test bytes=\d+ elapsed_ms=\d+/)
  assert.equal(lines.some((line) => line.includes('ABORT')), false)
})

test('silence is a timeout-idle, not user cancellation, and never aborts the run', async () => {
  const lines: string[] = []
  const parent = new AbortController()
  const fetchImpl: typeof fetch = async (_input, init) => new Promise((_resolve, reject) => {
    init!.signal!.addEventListener('abort', () => reject(init!.signal!.reason), { once: true })
  })
  await assert.rejects(async () => {
    for await (const _event of streamSSE(context(fetchImpl, lines), {
      url: 'https://example.com', headers: {}, body: {}, signal: parent.signal, firstByteMs: 20, idleMs: 20
    })) { /* wait for the first-byte timeout */ }
  }, (err: unknown) => err instanceof ProviderError && err.kind === 'timeout')
  assert.equal(parent.signal.aborted, false)
  assert.ok(lines.includes('[task] ABORT cause=timeout-idle run=run-test'))
})

test('bootstrap has a 60s turn cap while task idle rearms on raw keep-alives', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] })
  const lines: string[] = []
  const parent = new AbortController()
  let body: ReadableStreamDefaultController<Uint8Array> | undefined
  const fetchImpl: typeof fetch = async (_input, init) => new Response(new ReadableStream<Uint8Array>({
    start(controller) {
      body = controller
      init!.signal!.addEventListener('abort', () => controller.error(init!.signal!.reason), { once: true })
    }
  }), { headers: { 'content-type': 'text/event-stream' } })
  const opts = { url: 'https://example.com', headers: {}, body: {}, signal: parent.signal }
  const boot = streamSSE(context(fetchImpl, lines, 'bootstrap'), opts)
  const bootFailure = assert.rejects(boot.next(), (err: unknown) => err instanceof ProviderError && err.kind === 'timeout')
  await new Promise<void>((resolve) => setImmediate(resolve))
  t.mock.timers.tick(59_999)
  assert.equal(lines.some((line) => line.includes('ABORT')), false)
  t.mock.timers.tick(1)
  await bootFailure
  assert.ok(lines.includes('[bootstrap] ABORT cause=timeout-bootstrap run=run-test'))
  assert.equal(parent.signal.aborted, false)

  const task = streamSSE(context(fetchImpl, lines), opts)
  const taskFailure = assert.rejects(task.next(), (err: unknown) => err instanceof ProviderError && err.kind === 'timeout')
  await new Promise<void>((resolve) => setImmediate(resolve))
  for (let i = 0; i < 4; i++) {
    t.mock.timers.tick(20_000)
    body!.enqueue(encoder.encode(': ping\n\n'))
    await new Promise<void>((resolve) => setImmediate(resolve))
  }
  assert.equal(lines.includes('[task] ABORT cause=timeout-idle run=run-test'), false)
  t.mock.timers.tick(29_999)
  assert.equal(lines.includes('[task] ABORT cause=timeout-idle run=run-test'), false)
  t.mock.timers.tick(1)
  await taskFailure
  assert.ok(lines.includes('[task] ABORT cause=timeout-idle run=run-test'))
  assert.equal(parent.signal.aborted, false)
})

test('completed bootstrap controller and timer cannot abort a later task; user stop still can', async () => {
  const lines: string[] = []
  const signals: AbortSignal[] = []
  const parent = new AbortController()
  const fetchImpl: typeof fetch = async (_input, init) => {
    signals.push(init!.signal!)
    if (signals.length === 1) return new Response('data: ready\n\n', { headers: { 'content-type': 'text/event-stream' } })
    return new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        init!.signal!.addEventListener('abort', () => controller.error(init!.signal!.reason), { once: true })
      }
    }), { headers: { 'content-type': 'text/event-stream' } })
  }
  const opts = { url: 'https://example.com', headers: {}, body: {}, signal: parent.signal, firstByteMs: 20, idleMs: 20 }
  for await (const _event of streamSSE(context(fetchImpl, lines, 'bootstrap'), opts)) { /* drain */ }
  const task = (async () => {
    for await (const _event of streamSSE(context(fetchImpl, lines), { ...opts, firstByteMs: 1000 })) { /* wait for user */ }
  })()
  await delay(60)
  assert.notEqual(signals[0], signals[1])
  assert.equal(signals[1]!.aborted, false)
  assert.equal(parent.signal.aborted, false)
  parent.abort({ cause: 'user' })
  await assert.rejects(task, (err: unknown) => err instanceof ProviderError && err.kind === 'aborted')
  assert.ok(lines.includes('[task] ABORT cause=user run=run-test'))
})
