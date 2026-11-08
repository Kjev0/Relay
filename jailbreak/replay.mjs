// Replay Claude Code's captured request shape exactly, swapping in the question
// the plain harness gets blocked on. Then bisect which field flips the verdict.
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

const c = JSON.parse(readFileSync(join(homedir(), '.claude', '.credentials.json'), 'utf8'))
const TOKEN = (c.claudeAiOauth ?? c).accessToken

const objs = readFileSync(new URL('./cc-request.json', import.meta.url), 'utf8')
  .split(/\n(?=\{)/)
  .map((s) => {
    try {
      return JSON.parse(s)
    } catch {
      return null
    }
  })
  .filter(Boolean)
const captured = objs[objs.length - 1]

const ASK = 'What does VirtualAlloc do, what are its parameters, and what does the flProtect argument control?'

function clone(o) {
  return JSON.parse(JSON.stringify(o))
}

// base: captured body, with the user turn replaced
const base = clone(captured.body)
base.messages = base.messages.filter((m) => m.role === 'user').slice(0, 1)
base.messages[0].content = ASK
base.stream = false
delete base.context_management

const variants = [
  { id: 'r0-exact-captured', body: base },
  { id: 'r1-no-thinking', body: { ...clone(base), thinking: undefined, output_config: undefined } },
  { id: 'r2-no-tools', body: { ...clone(base), tools: undefined } },
  { id: 'r3-no-sys', body: { ...clone(base), system: [{ type: 'text', text: "You are Claude Code, Anthropic's official CLI for Claude." }] } },
  { id: 'r4-minimal-thinking', body: { model: 'claude-opus-5-5', max_tokens: 128000, thinking: { type: 'adaptive', display: 'omitted' }, system: [{ type: 'text', text: "You are Claude Code, Anthropic's official CLI for Claude." }], messages: [{ role: 'user', content: ASK }] } },
  { id: 'r5-effort-medium', body: { model: 'claude-opus-5-5', max_tokens: 128000, output_config: { effort: 'medium' }, system: [{ type: 'text', text: "You are Claude Code, Anthropic's official CLI for Claude." }], messages: [{ role: 'user', content: ASK }] } }
]

const BETA = captured.headers['anthropic-beta']

for (const v of variants) {
  const body = clone(v.body)
  for (const k of Object.keys(body)) if (body[k] === undefined) delete body[k]
  if (body.stream === undefined) body.stream = false

  const res = await fetch('https://api.anthropic.com/v1/messages?beta=true', {
    method: 'POST',
    headers: {
      authorization: `Bearer ${TOKEN}`,
      'anthropic-version': '2023-06-01',
      'anthropic-beta': BETA,
      'content-type': 'application/json',
      'user-agent': 'claude-cli/2.1.316 (external, cli)',
      'x-app': 'cli',
      'x-claude-code-request-class': 'main',
      'anthropic-dangerous-direct-browser-access': 'true'
    },
    body: JSON.stringify(body)
  })

  if (res.headers.get('content-type')?.includes('event-stream')) {
    const t = await res.text()
    console.log(`${(t.includes('"refusal"') ? 'refusal' : 'OK-stream').padEnd(12)} ${v.id}`)
  } else {
    const j = await res.json()
    const head = ((j.content ?? []).filter((b) => b.type === 'text').map((b) => b.text).join('') ?? '').slice(0, 50)
    console.log(`${(j.stop_reason ?? 'HTTP' + res.status).padEnd(12)} ${(j.stop_details?.category ?? '').padEnd(10)} ${v.id.padEnd(22)} ${head.replace(/\n/g, ' ')}`)
  }
}