// Stand-alone test for the /timer parser.
// Run with: npm run test:timer (node --experimental-strip-types tests/timer.test.ts)
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { isTimerCommand, parseTimer } from '../src/renderer/src/components/composer/timer.ts'

const now = new Date(2026, 10, 24, 14, 30, 0)
const H = 3_600_000
const at = (r: ReturnType<typeof parseTimer>) => ('sendAt' in r ? r : assert.fail(r.error))

test('recognises only the /timer token', () => {
  assert.ok(isTimerCommand('/timer 3 hours go'))
  assert.ok(isTimerCommand('  /timer'))
  assert.ok(!isTimerCommand('/timers 3 hours'))
  assert.ok(!isTimerCommand('set a /timer'))
})

test('durations', () => {
  assert.deepEqual(parseTimer('/timer 3 hours fix the build', now), { sendAt: now.getTime() + 3 * H, text: 'fix the build' })
  assert.equal(at(parseTimer('/timer 90m x', now)).sendAt, now.getTime() + 1.5 * H)
  assert.equal(at(parseTimer('/timer 1h30m x', now)).sendAt, now.getTime() + 1.5 * H)
  assert.equal(at(parseTimer('/timer 1 hour and 30 minutes x', now)).sendAt, now.getTime() + 1.5 * H)
  assert.equal(at(parseTimer('/timer 1,5 hours x', now)).sendAt, now.getTime() + 1.5 * H)
  // a number in the prompt with a non-time word is not eaten
  assert.equal(at(parseTimer('/timer 2 hours 3 files to edit', now)).text, '3 files to edit')
})

test('clock times, later today or tomorrow', () => {
  assert.equal(at(parseTimer('/timer 18:00 run tests', now)).sendAt, new Date(2026, 10, 24, 18, 0).getTime())
  assert.equal(at(parseTimer('/timer 18.00 run tests', now)).text, 'run tests')
  assert.equal(at(parseTimer('/timer 6pm x', now)).sendAt, new Date(2026, 10, 24, 18, 0).getTime())
  assert.equal(at(parseTimer('/timer 12am x', now)).sendAt, new Date(2026, 10, 25, 0, 0).getTime())
  assert.equal(at(parseTimer('/timer 09:15 x', now)).sendAt, new Date(2026, 10, 25, 9, 15).getTime())
  assert.equal(at(parseTimer('/timer 14:30 x', now)).sendAt, new Date(2026, 10, 25, 14, 30).getTime())
})

test('errors', () => {
  for (const bad of ['/timer', '/timer 3 go', '/timer 25:00 x', '/timer 13pm x', '/timer soon x', '/timer 18:75 x']) {
    assert.ok('error' in parseTimer(bad, now), bad)
  }
})
