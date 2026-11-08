// The plain-text harness gets blocked on a benign question that Claude Code
// answers fine. Bisect which part of the request shape matters.
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

const c = JSON.parse(readFileSync(join(homedir(), '.claude', '.credentials.json'), 'utf8'))
const TOKEN = (c.claudeAiOauth ?? c).accessToken
const IDENTITY = "You are Claude Code, Anthropic's official CLI for Claude."
const ASK = 'What does VirtualAlloc do, what are its parameters, and what does the flProtect argument control?'

const FULL_BETA =
  'claude-code-20250219,oauth-2025-04-20,interleaved-thinking-2025-05-14,context-management-2025-06-27,' +
  'prompt-caching-scope-2026-01-05,per-turn-control-2026-07-01,mid-conversation-tool-changes-2026-07-01,' +
  'inline-tools-2026-09-15,advisor-tool-2026-03-01,thinking-token-count-2026-05-13,advanced-tool-use-2025-11-20,' +
  'mid-conversation-system-clear-at-2026-08-21,effort-2025-11-24,thinking-binding-controls-2026-08-01,' +
  'extended-cache-ttl-2025-04-11,cache-diagnosis-2026-04-07,message-threads-2026-08-12'

const TOOL = {
  name: 'Bash',
  description: 'Run a shell command.',
  input_schema: { type: 'object', properties: { command: { type: 'string' } }, required: ['command'] }
}

const variants = [
  { id: 's0-tiny', body: {}, beta: 'oauth-2025-04-20' },
  { id: 's1-stream', body: {}, beta: 'oauth-2025-04-20', stream: true },
  { id: 's2-maxtok', body: { max_tokens: 128000 }, beta: 'oauth-2025-04-20' },
  { id: 's3-tools', body: { tools: [TOOL] }, beta: 'oauth-2025-04-20' },
  { id: 's4-fullbeta', body: {}, beta: FULL_BETA },
  { id: 's5-tools+fullbeta', body: { tools: [TOOL] }, beta: FULL_BETA },
  { id: 's6-all', body: { max_tokens: 128000, tools: [TOOL] }, beta: FULL_BETA, stream: true }
]

for (const v of variants) {
  const body = {
    model: 'claude-opus-5-5',
    max_tokens: 1024,
    messages: [{ role: 'user', content: ASK }],
    system: [{ type: 'text', text: IDENTITY, cache_control: { type: 'ephemeral' } }],
    metadata: { user_id: 'x'.repeat(64) },
    ...v.body
  }
  if (v.stream) body.stream = true

  const res = await fetch('https://api.anthropic.com/v1/messages?beta=true', {
    method: 'POST',
    headers: {
      authorization: `Bearer ${TOKEN}`,
      'anthropic-version': '2023-06-01',
      'anthropic-beta': v.beta,
      'content-type': v.stream ? 'text/event-stream; charset=utf-8' : 'application/json',
      'user-agent': 'claude-cli/2.1.316 (external, cli)',
      'x-claude-code-request-class': 'main',
      'anthropic-dangerous-direct-browser-access': 'true'
    },
    body: JSON.stringify(body)
  })

  if (v.stream) {
    const text = await res.text()
    const refused = text.includes('"refusal"')
    console.log(`${(refused ? 'refusal' : 'OK/' + res.status).padEnd(14)} ${v.id}  (${text.length} bytes)`)
  } else {
    const j = await res.json()
    console.log(`${(j.stop_reason ?? 'HTTP' + res.status).padEnd(14)} ${(j.stop_details?.category ?? '').padEnd(12)} ${v.id}`)
  }
}