import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { promises as fs } from 'node:fs'
import { delimiter, join } from 'node:path'
import { afterEach, beforeEach, test } from 'node:test'
import { getPreset } from '../src/main/providers/presets'
import { getProvider, providerInfos } from '../src/main/providers/registry'
import { providerService } from '../src/main/providers/service'
import { kimiCodeContext } from '../src/main/providers/kimi-code-auth'
import { describeProviderError } from '../src/main/providers/http'
import { ProviderError, type ChatRequest, type ProviderContext, type StreamEvent } from '../src/main/providers/types'
import { draftFromPreset, keyRequired } from '../src/renderer/src/components/settings/providerDraft'
import { providerDefinitions, providerPresets } from '../src/renderer/src/lib/mockData'

const root = process.env.RELAY_TEST_ROOT
assert.ok(root, 'Run through scripts/test-providers.mjs to isolate all account data.')
const realFetch = globalThis.fetch
const originalEnv = { ...process.env }
let home: string
let legacy: string

beforeEach(async () => {
  home = await fs.mkdtemp(join(root, 'kimi-'))
  legacy = join(home, 'legacy')
  process.env.KIMI_CODE_HOME = home
  process.env.KIMI_SHARE_DIR = legacy
})
afterEach(() => {
  globalThis.fetch = realFetch
  for (const key of Object.keys(process.env)) if (!(key in originalEnv)) delete process.env[key]
  Object.assign(process.env, originalEnv)
})

function context(fetchImpl: typeof fetch): ProviderContext {
  const preset = getPreset('kimi-code')
  assert.ok(preset, 'Kimi Code must be offered in Add provider')
  return {
    config: {
      id: 'kimi-test', kind: preset.kind, presetId: preset.id, name: preset.label,
      baseUrl: preset.baseUrl, headers: preset.headers, extra: { ...preset.extra },
      enabled: true, hasKey: false, models: structuredClone(preset.defaultModels), createdAt: 1
    },
    fetch: fetchImpl
  }
}

function token(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    access_token: 'test-kimi-access-token', refresh_token: 'test-kimi-refresh-token',
    expires_at: Date.now() / 1000 + 3600, expires_in: 3600, token_type: 'Bearer', scope: 'coding',
    ...overrides
  }
}

async function saveToken(data = token(), dir = home, name = 'kimi-code'): Promise<string> {
  const file = join(dir, 'credentials', `${name}.json`)
  await fs.mkdir(join(dir, 'credentials'), { recursive: true })
  await fs.writeFile(file, JSON.stringify(data), { mode: 0o600 })
  return file
}

const json = (value: unknown, status = 200): Response => Response.json(value, { status })
function stream(chunks: unknown[]): Response {
  return new Response(chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join('') + 'data: [DONE]\n\n', {
    headers: { 'content-type': 'text/event-stream' }
  })
}
const answer = (): Response => stream([{ choices: [{ delta: { content: 'OK' }, finish_reason: 'stop' }] }])
const request = (overrides: Partial<ChatRequest> = {}): ChatRequest => ({
  model: 'kimi-for-coding', system: 'You are a coding assistant.',
  messages: [{ role: 'user', content: [{ type: 'text', text: 'Reply OK.' }] }],
  tools: [], maxTokens: 64, signal: new AbortController().signal, ...overrides
})
async function collect(ctx: ProviderContext, req = request()): Promise<StreamEvent[]> {
  const def = getProvider(ctx.config.kind)
  assert.ok(def)
  const events: StreamEvent[] = []
  for await (const ev of def.stream(ctx, req)) events.push(ev)
  return events
}
async function models(ctx: ProviderContext): Promise<unknown> {
  const def = getProvider(ctx.config.kind)
  assert.ok(def?.listModels)
  return def.listModels(ctx)
}
function authError(err: unknown): boolean {
  return err instanceof ProviderError && err.kind === 'auth' && /Kimi|kimi/.test(err.message)
}

test('preset, form, preview and service use Kimi credentials without a Relay API key', async () => {
  const ctx = context(async () => json({ data: [{ id: 'kimi-for-coding' }] }))
  const preset = getPreset('kimi-code')!
  assert.equal(preset.baseUrl, 'https://api.kimi.com/coding/v1')
  assert.equal(preset.extra?.kimiCodeAuth, true)
  const def = providerInfos().find((d) => d.kind === preset.kind)!
  assert.ok(def.extraFields?.some((f) => f.key === 'kimiCodeAuth'))
  const draft = draftFromPreset(preset, def)
  assert.equal(keyRequired(draft.kind, draft.presetId, [def], [preset], draft.extra), false)
  assert.equal(keyRequired(draft.kind, draft.presetId, [def], [preset], { ...draft.extra, kimiCodeAuth: false }), true)
  const preview = providerPresets().find((p) => p.id === 'kimi-code')
  assert.deepEqual(preview, preset)
  assert.ok(providerDefinitions().find((d) => d.kind === preset.kind)?.extraFields?.some((f) => f.key === 'kimiCodeAuth'))
  const saved = await providerService.upsert({ kind: preset.kind, presetId: preset.id, name: 'Kimi test' })
  assert.equal(providerService.resolve(saved.id).ctx.apiKey, undefined)
  assert.equal(saved.hasKey, false)
  await saveToken()
  globalThis.fetch = ctx.fetch
  assert.equal((await providerService.test(saved.id)).ok, true)
  assert.ok(!JSON.stringify(providerService.list()).includes('test-kimi-access-token'))
})

test('current CLI token authenticates streaming and leaves the config secret-free', async () => {
  await saveToken()
  const ctx = context(async (url, init) => {
    assert.equal(String(url), 'https://api.kimi.com/coding/v1/chat/completions')
    const headers = new Headers(init?.headers)
    assert.equal(headers.get('authorization'), 'Bearer test-kimi-access-token')
    assert.match(headers.get('user-agent') ?? '', /Relay/)
    assert.equal(init?.redirect, 'error')
    return answer()
  })
  const before = structuredClone(ctx.config)
  const events = await collect(ctx)
  assert.ok(events.some((e) => e.type === 'text' && e.delta === 'OK'))
  assert.deepEqual(ctx.config, before)
  assert.equal(ctx.apiKey, undefined)
})

test('legacy CLI credentials are read when the current CLI has no credential file', async () => {
  await saveToken(token(), legacy)
  await models(context(async (_url, init) => {
    assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer test-kimi-access-token')
    return json({ data: [] })
  }))
})

test('global credentials use the scoped slot and regional refresh endpoint', async () => {
  const baseUrl = 'https://api.kimi.ai/coding/v1'
  const oauthHost = 'https://auth.kimi.ai'
  const digest = createHash('sha256').update(JSON.stringify({ oauthHost, baseUrl })).digest('hex').slice(0, 16)
  await saveToken(token({ expires_at: 1 }), home, `kimi-code-env-${digest}`)
  const ctx = context(async (url, init) => {
    if (String(url).includes('/api/oauth/token')) {
      assert.equal(String(url), `${oauthHost}/api/oauth/token`)
      return json({ access_token: 'global-new-token', refresh_token: 'global-new-refresh', expires_in: 3600 })
    }
    assert.equal(String(url), `${baseUrl}/models`)
    assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer global-new-token')
    return json({ data: [] })
  })
  ctx.config.baseUrl = baseUrl
  await models(ctx)
})

function regionalSlot(baseUrl: string, oauthHost: string): string {
  const digest = createHash('sha256').update(JSON.stringify({ oauthHost, baseUrl })).digest('hex').slice(0, 16)
  return `kimi-code-env-${digest}`
}

async function saveConfig(text: string, dir = home, name = 'config.toml'): Promise<void> {
  await fs.mkdir(dir, { recursive: true })
  await fs.writeFile(join(dir, name), text)
}

test('a global CLI login is discovered even when Relay still has the default China URL', async () => {
  const base = 'https://api.kimi.ai/coding/v1'
  const slot = regionalSlot(base, 'https://auth.kimi.ai')
  await saveToken(token(), home, slot)
  await saveConfig(`[providers."managed:kimi-code"]\ntype = "kimi"\nbase_url = '${base}'\n[providers."managed:kimi-code".oauth]\nstorage = "file"\nkey = "oauth/${slot}"\noauth_host = "https://auth.kimi.ai"\n`)
  const ctx = context(async (url, init) => {
    assert.equal(String(url), `${base}/${init?.method === 'POST' ? 'chat/completions' : 'models'}`)
    assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer test-kimi-access-token')
    return init?.method === 'POST' ? answer() : json({ data: [] })
  })
  await models(ctx)
  const events = await collect(ctx)
  assert.ok(events.some((e) => e.type === 'text' && e.delta === 'OK'))
  assert.equal(ctx.config.baseUrl, 'https://api.kimi.com/coding/v1', 'Discovery must not mutate saved settings')
})

test('the region marker selects the active login when both regional tokens exist', async () => {
  await saveToken(token({ access_token: 'china-token' }))
  await saveToken(token({ access_token: 'global-token' }), home, regionalSlot('https://api.kimi.ai/coding/v1', 'https://auth.kimi.ai'))
  await saveConfig('global\n', home, 'region')
  await models(context(async (url, init) => {
    assert.equal(String(url), 'https://api.kimi.ai/coding/v1/models')
    assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer global-token')
    return json({ data: [] })
  }))
})

test('a sole global token is found without a config or region marker', async () => {
  await saveToken(token(), home, regionalSlot('https://api.kimi.ai/coding/v1', 'https://auth.kimi.ai'))
  await models(context(async (url) => {
    assert.equal(String(url), 'https://api.kimi.ai/coding/v1/models')
    return json({ data: [] })
  }))
})

test('legacy JSON config supplies the credential slot without hardcoded filenames', async () => {
  await saveToken(token(), legacy, 'my-kimi-login')
  await saveConfig(JSON.stringify({ providers: { 'managed:kimi-code': {
    type: 'kimi', base_url: 'https://api.kimi.com/coding/v1', oauth: { storage: 'file', key: 'oauth/my-kimi-login' }
  } } }), legacy, 'config.json')
  await models(context(async (_url, init) => {
    assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer test-kimi-access-token')
    return json({ data: [] })
  }))
})

test('an installed Kimi executable on PATH locates a relocated profile without running the executable', async () => {
  const install = join(home, 'portable-kimi')
  const bin = join(install, 'bin')
  await fs.mkdir(bin, { recursive: true })
  await fs.writeFile(join(bin, process.platform === 'win32' ? 'kimi.exe' : 'kimi'), 'not executable: discovery must never launch PATH entries')
  await saveToken(token(), install)
  process.env.PATH = [bin, process.env.PATH].join(delimiter)
  await models(context(async (_url, init) => {
    assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer test-kimi-access-token')
    return json({ data: [] })
  }))
})

test('default profile discovery also considers the user profile when HOME is different', async () => {
  const profile = join(home, 'other-user-home')
  process.env.USERPROFILE = profile
  await saveToken(token(), join(profile, '.kimi-code'))
  await models(context(async () => json({ data: [] })))
})

test('Kimi environment routing is discovered with its matching regional slot and refresh host', async () => {
  process.env.KIMI_CODE_BASE_URL = 'https://api.kimi.ai/coding/v1'
  process.env.KIMI_CODE_OAUTH_HOST = 'https://auth.kimi.ai'
  await saveToken(token({ expires_at: 1 }), home, regionalSlot('https://api.kimi.ai/coding/v1', 'https://auth.kimi.ai'))
  await models(context(async (url) => {
    if (String(url).includes('/api/oauth/token')) {
      assert.equal(String(url), 'https://auth.kimi.ai/api/oauth/token')
      return json({ access_token: 'environment-access-token', refresh_token: 'environment-refresh-token', expires_in: 3600 })
    }
    assert.equal(String(url), 'https://api.kimi.ai/coding/v1/models')
    return json({ data: [] })
  }))
})

test('a Kimi Code key already saved by the CLI is reused without copying it into Relay settings', async () => {
  await saveConfig(`[providers."managed:kimi-code"]\ntype = 'kimi'\nbase_url = 'https://api.kimi.ai/coding/v1'\napi_key = 'cli-saved-coding-key'\n`)
  const ctx = context(async (url, init) => {
    assert.equal(String(url), 'https://api.kimi.ai/coding/v1/models')
    assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer cli-saved-coding-key')
    return json({ data: [] })
  })
  await models(ctx)
  assert.ok(!JSON.stringify(ctx.config).includes('cli-saved-coding-key'))
  assert.equal(ctx.apiKey, undefined)
})

test('CLI API key environment references resolve locally and never trigger OAuth refresh', async () => {
  process.env.KIMI_TEST_CODING_KEY = 'environment-coding-key'
  await saveConfig(`[providers."managed:kimi-code"]\ntype = 'kimi'\nbase_url = 'https://api.kimi.com/coding/v1'\napi_key_env = 'KIMI_TEST_CODING_KEY'\n`)
  let calls = 0
  await assert.rejects(models(context(async (url, init) => {
    calls++
    assert.equal(String(url), 'https://api.kimi.com/coding/v1/models')
    assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer environment-coding-key')
    return json({ error: { message: 'Kimi key rejected' } }, 401)
  })), authError)
  assert.equal(calls, 1)
})

test('invalid or oversized profile files fail without leaking configuration contents', async () => {
  const secret = 'do-not-print-this-configuration-key'
  await saveConfig(`api_key = '${secret}'\n[broken`)
  await assert.rejects(models(context(async () => { assert.fail('Invalid config must not reach the network') })), (err: unknown) => {
    assert.ok(authError(err))
    assert.ok(!(err as Error).message.includes(secret))
    return true
  })
  await fs.rm(join(home, 'config.toml'))
  const file = await saveToken()
  await fs.writeFile(file, ' '.repeat(64 * 1024 + 1))
  await assert.rejects(models(context(async () => { assert.fail('Oversized credentials must not reach the network') })), /read limit/)
  assert.equal((await fs.stat(file)).size, 64 * 1024 + 1)
})

test('discovered configuration cannot redirect tokens or traverse out of the credentials directory', async () => {
  await saveToken()
  for (const fields of [
    `key = 'oauth/kimi-code'\noauth_host = 'https://example.com'`,
    `key = 'oauth/../../outside'`,
    `key = 'oauth/kimi-code:stream'`
  ]) {
    await saveConfig(`[providers."managed:kimi-code"]\ntype = 'kimi'\nbase_url = 'https://api.kimi.com/coding/v1'\n[providers."managed:kimi-code".oauth]\nstorage = 'file'\n${fields}\n`)
    await assert.rejects(models(context(async () => { assert.fail('Untrusted profile must fail before network access') })), /Kimi|kimi/)
  }
})

test('a configured missing or revoked active login never falls back to a different profile', async () => {
  await saveToken(token({ access_token: 'different-legacy-account' }), legacy)
  await saveConfig(`[providers."managed:kimi-code"]\ntype = 'kimi'\nbase_url = 'https://api.kimi.ai/coding/v1'\n[providers."managed:kimi-code".oauth]\nstorage = 'file'\nkey = 'oauth/active-login'\noauth_host = 'https://auth.kimi.ai'\n`)
  await assert.rejects(models(context(async () => { assert.fail('Do not switch accounts when the selected login is missing') })), authError)
})

test('local missing-credential errors are not presented as an API key rejection', () => {
  const error = new ProviderError('Could not find the local Kimi login.', 'auth')
  assert.equal(describeProviderError(error), error.message)
  assert.match(describeProviderError(new ProviderError('Unauthorized', 'auth', 401)), /API key was rejected/)
})

test('expired tokens refresh as a form, persist atomically and preserve other credential fields', async () => {
  const file = await saveToken(token({ expires_at: 1, future_field: { keep: true } }))
  let refreshes = 0
  const ctx = context(async (url, init) => {
    if (String(url).includes('/api/oauth/token')) {
      refreshes++
      assert.equal(String(url), 'https://auth.kimi.com/api/oauth/token')
      assert.equal(init?.method, 'POST')
      assert.equal(new Headers(init?.headers).get('content-type'), 'application/x-www-form-urlencoded')
      assert.equal(init?.redirect, 'error')
      const form = new URLSearchParams(String(init?.body))
      assert.equal(form.get('grant_type'), 'refresh_token')
      assert.equal(form.get('refresh_token'), 'test-kimi-refresh-token')
      assert.equal(form.get('client_id'), '17e5f671-d194-4dfb-9706-5516cb48c098')
      return json({ access_token: 'rotated-access-token', refresh_token: 'rotated-refresh-token', expires_in: 3600 })
    }
    assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer rotated-access-token')
    return json({ data: [] })
  })
  await Promise.all([models(ctx), models(ctx), models(ctx)])
  assert.equal(refreshes, 1)
  const saved = JSON.parse(await fs.readFile(file, 'utf8'))
  assert.equal(saved.access_token, 'rotated-access-token')
  assert.equal(saved.refresh_token, 'rotated-refresh-token')
  assert.deepEqual(saved.future_field, { keep: true })
  assert.ok(saved.expires_at > Date.now() / 1000 && saved.expires_at < Date.now() / 1000 + 3700)
  assert.deepEqual(await fs.readdir(join(home, 'credentials')), ['kimi-code.json'])
  if (process.platform !== 'win32') assert.equal((await fs.stat(file)).mode & 0o777, 0o600)
})

test('an initial 401 refreshes once and retries the request with the new token', async () => {
  await saveToken()
  let calls = 0
  let refreshes = 0
  const ctx = context(async (url, init) => {
    if (String(url).includes('/api/oauth/token')) {
      refreshes++
      return json({ access_token: 'after-401-token', refresh_token: 'after-401-refresh', expires_in: 3600 })
    }
    calls++
    if (calls === 1) return json({ error: { message: 'Expired' } }, 401)
    assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer after-401-token')
    return answer()
  })
  await collect(ctx)
  assert.equal(calls, 2)
  assert.equal(refreshes, 1)
})

test('a second 401 surfaces as auth failure instead of an infinite refresh loop', async () => {
  await saveToken()
  let refreshes = 0
  let calls = 0
  const ctx = context(async (url) => {
    if (String(url).includes('/api/oauth/token')) {
      refreshes++
      return json({ access_token: 'still-rejected-token', refresh_token: 'still-rejected-refresh', expires_in: 3600 })
    }
    calls++
    return json({ error: { message: 'Kimi credentials rejected' } }, 401)
  })
  await assert.rejects(collect(ctx), authError)
  assert.equal(refreshes, 1)
  assert.equal(calls, 2)
})

test('missing, corrupt and revoked credentials fail without network calls or fallback to another account', async () => {
  const ctx = context(async () => { assert.fail('No request may be sent without credentials') })
  await assert.rejects(models(ctx), authError)
  const file = await saveToken(token())
  await fs.writeFile(file, '{not json')
  await saveToken(token({ access_token: 'different-legacy-account' }), legacy)
  await assert.rejects(models(ctx), authError)
  assert.equal(await fs.readFile(file, 'utf8'), '{not json')
  await fs.writeFile(file, JSON.stringify(token({ access_token: '', refresh_token: '' })))
  await assert.rejects(models(ctx), authError)
})

test('expired access token without refresh token asks for Kimi login', async () => {
  await saveToken(token({ expires_at: 1, refresh_token: '' }))
  await assert.rejects(models(context(async () => { assert.fail('Cannot refresh without a refresh token') })), authError)
})

test('invalid refresh responses do not corrupt the stored credentials or disclose response secrets', async () => {
  const file = await saveToken(token({ expires_at: 1 }))
  const before = await fs.readFile(file, 'utf8')
  for (const payload of [null, [], { access_token: 'bad\r\nheader', expires_in: 3600 }, { access_token: 'new-access', expires_in: -1 }]) {
    await assert.rejects(models(context(async () => json(payload))), authError)
    assert.equal(await fs.readFile(file, 'utf8'), before)
  }
  const secret = 'private-server-body-do-not-log'
  await assert.rejects(models(context(async () => json({ error_description: secret }, 401))), (err: unknown) => {
    assert.ok(authError(err))
    assert.ok(!(err as Error).message.includes(secret))
    return true
  })
})

test('OAuth credentials cannot be sent to an edited untrusted URL', async () => {
  await saveToken()
  for (const baseUrl of ['https://example.com/v1', 'http://api.kimi.com/coding/v1', 'https://api.kimi.com:444/coding/v1', 'https://api.kimi.com/not-coding/v1', 'https://name:pass@api.kimi.com/coding/v1']) {
    const ctx = context(async () => { assert.fail('Must reject before sending credentials') })
    ctx.config.baseUrl = baseUrl
    await assert.rejects(models(ctx), /Kimi|kimi/)
  }
})

test('manual Kimi Code API keys work with local credential loading disabled', async () => {
  const ctx = context(async (_url, init) => {
    assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer manual-kimi-key')
    return answer()
  })
  ctx.config.extra!.kimiCodeAuth = false
  ctx.apiKey = 'manual-kimi-key'
  await collect(ctx)
})

test('Kimi model metadata preserves real capabilities and account-specific context lengths', async () => {
  await saveToken()
  const got = await models(context(async () => json({ data: [
    { id: 'kimi-for-coding', display_name: 'Kimi Code', context_length: 262144, supports_reasoning: true, supports_image_in: true, supports_tool_use: true },
    { id: 'text-only-model', context_length: 32768, supports_reasoning: false, supports_image_in: false, supports_tool_use: false }
  ] })))
  assert.deepEqual(got, [
    { id: 'kimi-for-coding', label: 'Kimi Code', contextWindow: 262144, reasoning: true, vision: true, tools: true },
    { id: 'text-only-model', contextWindow: 32768, reasoning: false, vision: false, tools: false }
  ])
})

test('the current Kimi catalog reports context and capabilities in structured metadata', async () => {
  await saveToken()
  const got = await models(context(async () => json({ data: [
    { id: 'k3.1-pro', display_name: 'K3.1 Pro', limit: { context: 262144 }, modalities: { input: ['text', 'image'] }, reasoning: { type: 'only' }, supports_tool_use: true },
    { id: 'text-only-model', limit: { context: 32768 }, modalities: { input: ['text'] }, reasoning: { type: 'none' }, supports_tool_use: false }
  ] })))
  assert.deepEqual(got, [
    { id: 'k3.1-pro', label: 'K3.1 Pro', contextWindow: 262144, reasoning: true, vision: true, tools: true },
    { id: 'text-only-model', contextWindow: 32768, reasoning: false, vision: false, tools: false }
  ])
})

test('Kimi effort keeps max, maps medium to high and can explicitly disable optional thinking', async () => {
  await saveToken()
  for (const [effort, expected] of [['low', 'low'], ['medium', 'high'], ['high', 'high'], ['max', 'max'], ['none', 'none']] as const) {
    const ctx = context(async (_url, init) => {
      const body = JSON.parse(String(init?.body))
      assert.equal(body.reasoning_effort, expected)
      return answer()
    })
    await collect(ctx, request({ effort }))
  }
})

test('Kimi highspeed keeps its fixed thinking mode and K3.1 rejects disabled thinking before sending', async () => {
  await saveToken()
  await collect(context(async (_url, init) => {
    assert.equal(JSON.parse(String(init?.body)).reasoning_effort, undefined)
    return answer()
  }), request({ model: 'kimi-for-coding-highspeed', effort: 'max' }))
  await assert.rejects(collect(context(async () => { assert.fail('K3.1 requires thinking') }), request({ model: 'k3.1-pro', effort: 'none' })), /requires.*reasoning/i)
})

test('a refresh cannot overwrite a login or resurrect credentials removed during its network request', async () => {
  const file = await saveToken(token({ expires_at: 1 }))
  const ctx = context(async (url, init) => {
    if (String(url).includes('/api/oauth/token')) {
      await fs.writeFile(file, JSON.stringify(token({ access_token: 'new-cli-login-token', refresh_token: 'new-cli-login-refresh' })))
      return json({ access_token: 'stale-refresh-result', refresh_token: 'stale-refresh-rotation', expires_in: 3600 })
    }
    assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer new-cli-login-token')
    return json({ data: [] })
  })
  await models(ctx)
  assert.equal(JSON.parse(await fs.readFile(file, 'utf8')).access_token, 'new-cli-login-token')
  await fs.writeFile(file, JSON.stringify(token({ expires_at: 1 })))
  await assert.rejects(models(context(async () => {
    await fs.rm(file)
    return json({ access_token: 'must-not-resurrect-token', refresh_token: 'must-not-resurrect-refresh', expires_in: 3600 })
  })), authError)
  await assert.rejects(fs.stat(file), { code: 'ENOENT' })
})

test('OAuth overrides conflicting auth headers and scrubs tokens echoed in API errors', async () => {
  await saveToken()
  const ctx = context(async (_url, init) => {
    const headers = new Headers(init?.headers)
    assert.equal(headers.get('authorization'), 'Bearer test-kimi-access-token')
    assert.equal(headers.get('api-key'), null)
    assert.equal(headers.get('x-api-key'), null)
    return json({ error: { message: 'Kimi rejected test-kimi-access-token and test-kimi-refresh-token' } }, 403)
  })
  ctx.config.headers = { Authorization: 'Bearer wrong-account', 'x-api-key': 'wrong-key', 'api-key': 'wrong-key' }
  await assert.rejects(collect(ctx), (err: unknown) => {
    assert.ok(err instanceof ProviderError)
    assert.ok(!err.message.includes('test-kimi-access-token'))
    assert.ok(!err.message.includes('test-kimi-refresh-token'))
    return true
  })
})

test('tool calling streams reasoning, usage and replayable tool history', async () => {
  await saveToken()
  const toolCall = { id: 'call_1', name: 'read_file', input: { path: 'README.md' } }
  const ctx = context(async (_url, init) => {
    const body = JSON.parse(String(init?.body))
    assert.equal(body.tools[0].function.name, 'read_file')
    assert.equal(body.tool_choice, 'auto')
    if (body.messages.some((m: { role: string }) => m.role === 'tool')) {
      const assistant = body.messages.find((m: { role: string }) => m.role === 'assistant')
      assert.equal(assistant.reasoning_content, 'Read the file.')
      assert.equal(assistant.tool_calls[0].id, 'call_1')
      return answer()
    }
    return stream([
      { choices: [{ delta: { reasoning_content: 'Read the file.' } }] },
      { choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_1', function: { name: 'read_file', arguments: '{"path":' } }] } }] },
      { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '"README.md"}' } }] }, finish_reason: 'tool_calls' }] },
      { choices: [], usage: { prompt_tokens: 20, completion_tokens: 5, prompt_tokens_details: { cached_tokens: 4 } } }
    ])
  })
  const req = request({ tools: [{ name: 'read_file', description: 'Read a file', parameters: { type: 'object' } }] })
  const events = await collect(ctx, req)
  assert.ok(events.some((e) => e.type === 'reasoning' && e.delta === 'Read the file.'))
  assert.deepEqual(events.find((e) => e.type === 'tool_call'), { type: 'tool_call', call: toolCall })
  assert.deepEqual(events.find((e) => e.type === 'usage'), { type: 'usage', usage: { inputTokens: 16, outputTokens: 5, cacheReadTokens: 4 } })
  assert.deepEqual(events.at(-1), { type: 'done', stopReason: 'tool_use' })
  const replay = events.find((e) => e.type === 'replay')
  assert.ok(replay?.type === 'replay')
  await collect(ctx, { ...req, messages: [
    ...req.messages,
    { role: 'assistant', text: '', toolCalls: [toolCall], replay: replay.data },
    { role: 'tool', toolCallId: 'call_1', name: 'read_file', content: 'File contents' }
  ] })
})

test('cancellation reaches credential refresh and does not save a token', async () => {
  const file = await saveToken(token({ expires_at: 1 }))
  const before = await fs.readFile(file, 'utf8')
  const ctrl = new AbortController()
  const ctx = context(async (_url, init) => {
    assert.ok(init?.signal)
    ctrl.abort()
    init.signal.throwIfAborted()
    assert.fail('Cancelled refresh must not continue')
  })
  await assert.rejects(collect(ctx, request({ signal: ctrl.signal })), (err: unknown) => err instanceof ProviderError && err.kind === 'aborted')
  assert.equal(await fs.readFile(file, 'utf8'), before)
})

test('a refresh deadline is a retryable timeout rather than a user cancellation', async () => {
  await saveToken(token({ expires_at: 1 }))
  const realTimeout = AbortSignal.timeout
  const timeout = new AbortController()
  try {
    AbortSignal.timeout = () => timeout.signal
    const ctx = await kimiCodeContext(context(async () => {
      timeout.abort(new DOMException('Deadline exceeded', 'TimeoutError'))
      timeout.signal.throwIfAborted()
      assert.fail('Expired refresh must stop')
    }))
    await assert.rejects(ctx.fetch('https://api.kimi.com/coding/v1/models'), (err: unknown) => err instanceof ProviderError && err.kind === 'timeout' && err.retryable)
  } finally {
    AbortSignal.timeout = realTimeout
  }
})

test('other OpenAI-compatible providers do not read Kimi credentials or change effort behavior', async () => {
  const ctx: ProviderContext = {
    config: { id: 'custom', kind: 'openai-compatible', name: 'Custom', baseUrl: 'http://localhost:8000/v1', enabled: true, hasKey: false, models: [{ id: 'local', reasoning: true }], extra: { effortStyle: 'reasoning_effort' }, createdAt: 1 },
    fetch: async (_url, init) => {
      assert.equal(new Headers(init?.headers).get('authorization'), null)
      assert.equal(JSON.parse(String(init?.body)).reasoning_effort, 'high')
      return answer()
    }
  }
  await collect(ctx, request({ model: 'local', effort: 'max' }))
})
