import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { KeyingProgress } from '../src/renderer/src/components/chat/KeyingProgress'

test('IPC-shaped progress renders a live step spinner, ready handoff, and clears', () => {
  const base = { runId: 'run-ui', domain: 'engineering' }
  const step = renderToStaticMarkup(createElement(KeyingProgress, { progress: { ...base, phase: 'step', step: 3, stage: 'NAME' } }))
  assert.match(step, /Keying step 3\/5 — NAME/)
  assert.match(step, /role="status"/)
  assert.match(step, /aria-live="polite"/)
  assert.match(step, /class="spinner"/)
  const ready = renderToStaticMarkup(createElement(KeyingProgress, { progress: { ...base, phase: 'ready' } }))
  assert.match(ready, /Keyed for engineering — sending task/)
  assert.equal(renderToStaticMarkup(createElement(KeyingProgress, { progress: { ...base, phase: 'clear' } })), '')
})
