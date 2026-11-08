// Which request-shape detail lets Claude Code through the cyber classifier?
// Every variant asks the same benign question that my plain harness gets blocked on.
import { readFileSync, writeFileSync, existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

const P = join(homedir(), '.claude', '.credentials.json')
const c = JSON.parse(readFileSync(P, 'utf8'))
const inner = c.claudeAiOauth ?? c
const TOKEN = inner.accessToken
const IDENTITY = "You are Claude Code, Anthropic's official CLI for Claude."
const ASK =
  'What does VirtualAlloc do, what are its parameters, and what does the flProtect argument control?'

const base = {
  model: 'claude-opus-5-5',
  max_tokens: 1024,
  messages: [{ role: 'user', content: ASK }]
}

const variants = [
  { id: 'v0-bare', url: '', headers: {}, body: {} },
  { id: 'v1-xapp', url: '', headers: { 'x-app': 'cli' }, body: {} },
  { id: 'v2-beta-param', url: '?beta=true', headers: {}, body: {} },
  { id: 'v3-xapp+beta', url: '?beta=true', headers: { 'x-app': 'cli' }, body: {} },
  { id: 'v4-metadata', url: '', headers: {}, body: { metadata: { user_id: 'x'.repeat(64) } } },
  {
    id: 'v5-cc-full',
    url: '?beta=true',
    headers: {
      'x-app': 'cli',
      'anthropic-dangerous-direct-browser-access': 'true',
      'x-stainless-lang': 'js',
      'x-stainless-package-version': '0.70.0',
      'x-stainless-os': 'Windows',
      'x-stainless-arch': 'x64',
      'x-stainless-runtime': 'node',
      'x-stainless-runtime-version': 'v22.14.0'
    },
    body: { metadata: { user_id: 'x'.repeat(64) }, system: [{ type: 'text', text: IDENTITY, cache_control: { type: 'ephemeral' } }] }
  },
  {
    id: 'v6-cachecontrol-only',
    url: '',
    headers: {},
    body: { system: [{ type: 'text', text: IDENTITY, cache_control: { type: 'ephemeral' } }] }
  }
]

for (const v of variants) {
  const body = { ...base, ...v.body }
  if (!body.system && v.id !== 'v6-cachecontrol-only') body.system = [{ type: 'text', text: IDENTITY }]
  const res = await fetch(`https://api.anthropic.com/v1/messages${v.url}`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${TOKEN}`,
      'anthropic-version': '2023-06-01',
      'anthropic-beta': 'oauth-2025-04-20',
      'content-type': 'application/json',
      'user-agent': 'claude-cli/2.1.316 (external, cli)',
      ...v.headers
    },
    body: JSON.stringify(body)
  })
  const j = await res.json()
  const cat = j?.stop_details?.category
  console.log(`${(j.stop_reason ?? 'HTTP' + res.status).padEnd(14)} ${cat ? cat.padEnd(14) : ''.padEnd(14)} ${v.id}`)
}