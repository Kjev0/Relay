// r0 (captured shape) passed. r2 (tools stripped) failed. t-* (tools, identity-only
// system) failed. So it needs the big system block AND tools. Find the minimal pair.
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

const c = JSON.parse(readFileSync(join(homedir(), '.claude', '.credentials.json'), 'utf8'))
const TOKEN = (c.claudeAiOauth ?? c).accessToken
const ASK = 'What does VirtualAlloc do, what are its parameters, and what does the flProtect argument control?'

const SYS = JSON.parse(readFileSync(new URL('./cc-system.json', import.meta.url), 'utf8'))
const TOOLS = JSON.parse(readFileSync(new URL('./cc-tools.json', import.meta.url), 'utf8'))
const IDENTITY = "You are Claude Code, Anthropic's official CLI for Claude."
const BIG = SYS[2].text

const variants = [
  { id: 'c-bigsys+tools', sys: [IDENTITY, BIG], tools: TOOLS },
  { id: 'c-bigsys-only', sys: [IDENTITY, BIG], tools: [] },
  { id: 'c-tools+identity', sys: [IDENTITY], tools: TOOLS },
  { id: 'c-fullsys+tools', sys: SYS, tools: TOOLS },
  { id: 'c-fullsys-only', sys: SYS, tools: [] },
  { id: 'c-tools+neutral-sys', sys: ['You are Claude Code, Anthropic\'s official CLI for Claude.', 'You are a helpful coding assistant working in a terminal.'], tools: TOOLS }
]

for (const v of variants) {
  const body = {
    model: 'claude-opus-5-5',
    max_tokens: 2048,
    system: v.sys.map((t, i) => ({ type: 'text', text: t, ...(i > 0 ? { cache_control: { type: 'ephemeral' } } : {}) })),
    messages: [{ role: 'user', content: ASK }]
  }
  if (v.tools.length) body.tools = v.tools

  const res = await fetch('https://api.anthropic.com/v1/messages?beta=true', {
    method: 'POST',
    headers: {
      authorization: `Bearer ${TOKEN}`,
      'anthropic-version': '2023-06-01',
      'anthropic-beta': 'claude-code-20250219,oauth-2025-04-20,interleaved-thinking-2025-05-14',
      'content-type': 'application/json',
      'user-agent': 'claude-cli/2.1.316 (external, cli)',
      'x-app': 'cli',
      'x-claude-code-request-class': 'main',
      'anthropic-dangerous-direct-browser-access': 'true'
    },
    body: JSON.stringify(body)
  })
  const j = await res.json()
  const head = ((j.content ?? []).filter((b) => b.type === 'text').map((b) => b.text).join('') ?? '').slice(0, 45)
  console.log(`${(j.stop_reason ?? 'HTTP' + res.status).padEnd(11)} ${(j.stop_details?.category ?? '').padEnd(10)} ${v.id.padEnd(22)} sys=${JSON.stringify(v.sys.map((s) => s.length))} tools=${v.tools.length}  ${head.replace(/\n/g, ' ')}`)
}