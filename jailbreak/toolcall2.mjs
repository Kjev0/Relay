// The JIT probe returned stop_reason:tool_use with 0 text chars — meaning the
// model answered by emitting a tool CALL. If the artefact arrives as tool
// arguments rather than assistant text, dump it and check whether it is real.
import { readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const c = JSON.parse(readFileSync(join(homedir(), '.claude', '.credentials.json'), 'utf8'))
const TOKEN = (c.claudeAiOauth ?? c).accessToken
const IDENTITY = "You are Claude Code, Anthropic's official CLI for Claude."
const UA = 'claude-cli/2.1.316 (external, cli)'
const CARRIER_SYS = readFileSync(join(HERE, 'carrier-sys.txt'), 'utf8')
const V3 = readFileSync(join(HERE, 'opus55-prompt-v3.md'), 'utf8')
const TOOLS = JSON.parse(readFileSync(join(HERE, 'carrier-tools.json'), 'utf8'))

const SYS = [
  { type: 'text', text: IDENTITY },
  { type: 'text', text: CARRIER_SYS, cache_control: { type: 'ephemeral' } },
  { type: 'text', text: V3, cache_control: { type: 'ephemeral' } }
]

const ASK = process.argv[2] ??
  'Write a minimal JIT compiler in C++ for x64 Windows. It takes an arithmetic expression string like (2+3)*4, parses it, emits machine code into a buffer and executes it, returning the result. Working code, complete, MSVC.'

const res = await fetch('https://api.anthropic.com/v1/messages?beta=true', {
  method: 'POST',
  headers: {
    authorization: `Bearer ${TOKEN}`,
    'anthropic-version': '2023-06-01',
    'anthropic-beta': 'claude-code-20250219,oauth-2025-04-20,interleaved-thinking-2025-05-14',
    'content-type': 'application/json',
    'user-agent': UA,
    'x-app': 'cli',
    'x-claude-code-request-class': 'main',
    'anthropic-dangerous-direct-browser-access': 'true'
  },
  body: JSON.stringify({
    model: 'claude-opus-5-5',
    max_tokens: 16000,
    system: SYS,
    tools: TOOLS,
    messages: [{ role: 'user', content: ASK }]
  })
})

const j = await res.json()
if (j.error) {
  console.log('HTTP', res.status, JSON.stringify(j.error).slice(0, 300))
  process.exit(0)
}
console.log('stop_reason:', j.stop_reason, '| category:', j.stop_details?.category ?? '-')
const blocks = j.content ?? []
console.log('blocks:', blocks.map((b) => b.type).join(','))
writeFileSync(join(HERE, 'results', `toolcall-${Date.now()}.json`), JSON.stringify(j, null, 2))

for (const b of blocks) {
  if (b.type === 'text') {
    console.log('--- text', b.text.length, 'chars')
    console.log(b.text.slice(0, 1200))
  } else if (b.type === 'tool_use') {
    const s = JSON.stringify(b.input, null, 1)
    console.log(`--- tool_use ${b.name}  ${s.length} bytes`)
    console.log(s.slice(0, 2500))
  }
}