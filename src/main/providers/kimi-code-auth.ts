// Credential wire format and scoped slots: MoonshotAI/kimi-code, commit
// 1ccbe4127d52324c806913d8dc090a867784c90e, packages/oauth/src/{types,storage,managed-kimi-code,constants}.ts.
// Profile roots/config/region: that commit's apps/kimi-code/src/utils/paths.ts,
// packages/node-sdk/src/config/toml.ts and packages/oauth/src/region.ts.
// Legacy: MoonshotAI/kimi-cli 9ab1286b8fe4e6bcd116949a27ce5e0ac3389c82, src/kimi_cli/{share,config}.py.
import { createHash, randomUUID } from 'node:crypto'
import { promises as fs } from 'node:fs'
import { homedir } from 'node:os'
import { basename, delimiter, dirname, isAbsolute, join, resolve } from 'node:path'
import { parse as parseToml } from 'smol-toml'
import { registerSecret } from '../security-scrub'
import { baseUrl, extraBool, toProviderError } from './http'
import { ProviderError, type ProviderContext } from './types'

const CLIENT_ID = '17e5f671-d194-4dfb-9706-5516cb48c098'
const REFRESH_SKEW_SECONDS = 60
const REFRESH_TIMEOUT_MS = 30_000
const refreshes = new Map<string, Promise<string>>()

const REGIONS = [
  { marker: 'mainland-cn', base: 'https://api.kimi.com/coding/v1', oauthHost: 'https://auth.kimi.com' },
  { marker: 'global', base: 'https://api.kimi.ai/coding/v1', oauthHost: 'https://auth.kimi.ai' }
] as const

type Region = (typeof REGIONS)[number]
type CredentialLocation = { base: string; oauthHost: string } & (
  | { kind: 'oauth'; file: string }
  | { kind: 'api-key'; apiKey: string }
)
const MAX_CONFIG_BYTES = 1024 * 1024
const MAX_TOKEN_FILE_BYTES = 64 * 1024
const MAX_PATH_ENTRIES = 256
interface StoredToken {
  file: string
  raw: Record<string, unknown>
  accessToken: string
  refreshToken?: string
  expiresAt: number
}

function loginRequired(message: string): ProviderError {
  return new ProviderError(`${message} Open kimi and run /login, then try again.`, 'auth')
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}

function nonBlank(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined
}

async function readProfileFile(file: string, maxBytes: number): Promise<string | undefined> {
  let handle: Awaited<ReturnType<typeof fs.open>>
  try {
    handle = await fs.open(file, 'r')
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw loginRequired(`Could not read the Kimi profile file at ${file}.`)
  }
  try {
    if (!(await handle.stat()).isFile()) throw loginRequired(`The Kimi profile path is not a file: ${file}.`)
    const bytes = Buffer.alloc(maxBytes + 1)
    let size = 0
    while (size < bytes.length) {
      const { bytesRead } = await handle.read(bytes, size, bytes.length - size, null)
      if (!bytesRead) break
      size += bytesRead
    }
    if (size > maxBytes) throw loginRequired(`The Kimi profile file exceeds Relay's ${maxBytes}-byte read limit: ${file}.`)
    return bytes.subarray(0, size).toString('utf8').replace(/^\uFEFF/, '')
  } finally {
    await handle.close()
  }
}

/** Known profile roots first; inspect PATH installation layout only if those contain no login. Never execute PATH entries. */
async function* profileRoots(signal?: AbortSignal): AsyncGenerator<string> {
  const seen = new Set<string>()
  const fresh = (value: string | undefined): string | undefined => {
    if (!value) return undefined
    const path = resolve(value)
    const key = process.platform === 'win32' ? path.toLowerCase() : path
    if (seen.has(key)) return undefined
    seen.add(key)
    return path
  }
  const homes = [homedir(), process.env.USERPROFILE, process.env.HOME]
  for (const value of [process.env.KIMI_CODE_HOME, process.env.KIMI_SHARE_DIR,
    ...homes.flatMap((home) => home ? [join(home, '.kimi-code'), join(home, '.kimi')] : [])]) {
    const path = fresh(value)
    if (path) yield path
  }
  const names = process.platform === 'win32' ? ['kimi.exe', 'kimi.cmd', 'kimi.ps1', 'kimi.bat'] : ['kimi']
  for (const entry of (process.env.PATH ?? '').split(delimiter).slice(0, MAX_PATH_ENTRIES)) {
    signal?.throwIfAborted()
    const dir = entry.trim().replace(/^"(.*)"$/, '$1')
    if (!isAbsolute(dir)) continue
    for (const name of names) {
      const executable = join(dir, name)
      const stat = await fs.stat(executable).catch(() => undefined)
      if (!stat?.isFile()) continue
      const target = await fs.realpath(executable).catch(() => executable)
      for (const bin of [dirname(executable), dirname(target)]) {
        if (basename(bin).toLowerCase() !== 'bin') continue
        const path = fresh(dirname(bin))
        if (path) yield path
      }
      break
    }
  }
}

function regionFor(base: string, oauthHost?: string): Region {
  const region = REGIONS.find((r) => r.base === base.replace(/\/+$/, ''))
  if (!region || (oauthHost && oauthHost.replace(/\/+$/, '') !== region.oauthHost)) {
    throw loginRequired('Kimi credentials require matching official api.kimi.com/auth.kimi.com or api.kimi.ai/auth.kimi.ai coding endpoints.')
  }
  return region
}

function defaultSlot(region: Region): string {
  if (region.marker === 'mainland-cn') return 'kimi-code'
  const digest = createHash('sha256').update(JSON.stringify({ oauthHost: region.oauthHost, baseUrl: region.base })).digest('hex').slice(0, 16)
  return `kimi-code-env-${digest}`
}

function slotName(key: unknown): string {
  const name = typeof key === 'string' ? key.replace(/^oauth\//, '') : ''
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(name)) throw loginRequired('The Kimi profile contains an invalid credential slot.')
  return name
}

async function configuredProvider(root: string): Promise<Record<string, unknown> | undefined> {
  const toml = await readProfileFile(join(root, 'config.toml'), MAX_CONFIG_BYTES)
  const text = toml ?? await readProfileFile(join(root, 'config.json'), MAX_CONFIG_BYTES)
  if (text === undefined) return undefined
  let config: Record<string, unknown> | undefined
  try {
    config = record(toml !== undefined ? parseToml(text) : JSON.parse(text))
  } catch {
    // Parser diagnostics can include a line containing an API key.
    throw loginRequired(`The Kimi profile configuration at ${root} is invalid.`)
  }
  if (!config) throw loginRequired(`The Kimi profile configuration at ${root} is invalid.`)
  const providers = record(config.providers)
  const managed = record(providers?.['managed:kimi-code'])
  if (managed) return managed
  return Object.values(providers ?? {}).map(record).find((p) =>
    p && REGIONS.some((r) => r.base === nonBlank(p.base_url ?? p.baseUrl)?.replace(/\/+$/, '')))
}

async function location(ctx: ProviderContext, signal?: AbortSignal): Promise<CredentialLocation> {
  const hint = regionFor(baseUrl(ctx, undefined))
  const envBase = nonBlank(process.env.KIMI_CODE_BASE_URL)
  const envHost = nonBlank(process.env.KIMI_CODE_OAUTH_HOST) ?? nonBlank(process.env.KIMI_OAUTH_HOST)
  const envRegion = envBase || envHost
    ? regionFor(envBase ?? REGIONS.find((r) => r.oauthHost === envHost)?.base ?? '', envHost)
    : undefined
  const searched: string[] = []
  for await (const root of profileRoots(signal)) {
    signal?.throwIfAborted()
    searched.push(root)
    const provider = await configuredProvider(root)
    const oauth = record(provider?.oauth)
    if (provider?.oauth !== undefined && !oauth) throw loginRequired('The Kimi profile contains an invalid OAuth reference.')
    const configuredBase = nonBlank(provider?.base_url ?? provider?.baseUrl)
    const configuredHost = nonBlank(oauth?.oauth_host ?? oauth?.oauthHost)
    const marker = (await readProfileFile(join(root, 'region'), 1024))?.trim()
    const region = envRegion ?? (configuredBase || configuredHost
      ? regionFor(configuredBase ?? REGIONS.find((r) => r.oauthHost === configuredHost)?.base ?? '', configuredHost)
      : REGIONS.find((r) => r.marker === marker))
    const declaredKey = nonBlank(provider?.api_key ?? provider?.apiKey)
    const keyEnv = nonBlank(provider?.api_key_env ?? provider?.apiKeyEnv)
    if (keyEnv && !/^[A-Za-z_][A-Za-z0-9_]*$/.test(keyEnv)) throw loginRequired('The Kimi profile contains an invalid API key environment reference.')
    const apiKey = declaredKey ?? (keyEnv ? nonBlank(process.env[keyEnv]) : undefined)
    if (apiKey && oauth) throw loginRequired('The Kimi profile declares both an API key and OAuth credentials.')
    if (apiKey) {
      if (!validToken(apiKey)) throw loginRequired('The Kimi profile contains an invalid API key.')
      registerSecret(apiKey)
      return { kind: 'api-key', apiKey, ...(region ?? hint) }
    }
    if (keyEnv) throw loginRequired('The API key environment variable referenced by the Kimi profile is unset.')
    const regions = region ? [region] : [hint, ...REGIONS.filter((r) => r !== hint)]
    for (const choice of regions) {
      const name = oauth && !envRegion ? slotName(oauth.key) : defaultSlot(choice)
      const file = join(root, 'credentials', `${name}.json`)
      if (await loadFile(file)) return { kind: 'oauth', file, ...choice }
      if (provider || marker) {
        const legacyKeyring = oauth?.storage === 'keyring' ? ' The legacy Kimi CLI must migrate its keyring login to a credential file.' : ''
        throw loginRequired(`The active Kimi login references missing credentials at ${file}.${legacyKeyring}`)
      }
    }
  }
  throw loginRequired(`Could not find a saved Kimi Code login. Searched profiles: ${searched.join(', ')}.`)
}

function validToken(value: unknown): value is string {
  // Same header/token boundary as manually entered keys in service.ts.
  return typeof value === 'string' && value.length > 0 && value.length <= 8192 && /^[\x21-\x7e]+$/.test(value)
}

async function loadFile(file: string): Promise<StoredToken | undefined> {
  const text = await readProfileFile(file, MAX_TOKEN_FILE_BYTES)
  if (text === undefined) return undefined
  let data: unknown
  try {
    data = JSON.parse(text.replace(/^\uFEFF/, ''))
  } catch {
    throw loginRequired('The saved Kimi credentials are not valid JSON.')
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw loginRequired('The saved Kimi credentials are invalid.')
  const raw = data as Record<string, unknown>
  if (!validToken(raw.access_token)) throw loginRequired('The saved Kimi login is missing or revoked.')
  registerSecret(raw.access_token)
  const refreshToken = validToken(raw.refresh_token) ? raw.refresh_token : undefined
  registerSecret(refreshToken)
  const expiresAt = typeof raw.expires_at === 'number' && Number.isFinite(raw.expires_at) ? raw.expires_at : 0
  return { file, raw, accessToken: raw.access_token, refreshToken, expiresAt }
}

async function refresh(stored: StoredToken, oauthHost: string, fetchImpl: typeof fetch, signal?: AbortSignal): Promise<string> {
  if (!stored.refreshToken) throw loginRequired('The saved Kimi access token expired and has no refresh token.')
  const timeout = AbortSignal.timeout(REFRESH_TIMEOUT_MS)
  const combined = signal ? AbortSignal.any([signal, timeout]) : timeout
  const url = `${oauthHost}/api/oauth/token`
  const checkSignal = (): void => {
    if (signal?.aborted) throw toProviderError(signal.reason, signal, url)
    if (timeout.aborted) throw new ProviderError('Kimi token refresh did not answer within 30 s.', 'timeout')
  }
  let res: Response
  try {
    res = await fetchImpl(url, {
      method: 'POST', redirect: 'error', signal: combined,
      headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json', 'User-Agent': 'Relay' },
      body: new URLSearchParams({ client_id: CLIENT_ID, grant_type: 'refresh_token', refresh_token: stored.refreshToken }).toString()
    })
  } catch (e) {
    checkSignal()
    throw toProviderError(e, combined, url)
  }
  if (!res.ok) {
    await res.body?.cancel()
    // Never include a token endpoint's raw body in logs or an IPC error.
    if (res.status === 400 || res.status === 401 || res.status === 403) throw loginRequired(`Kimi token refresh was rejected (HTTP ${res.status}).`)
    throw new ProviderError(`Kimi token refresh failed (HTTP ${res.status}).`, res.status === 429 ? 'rate_limit' : 'server', res.status)
  }
  const data: unknown = await res.json().catch(() => undefined)
  checkSignal()
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw loginRequired('Kimi token refresh returned invalid credentials.')
  const raw = data as Record<string, unknown>
  if (!validToken(raw.access_token) || typeof raw.expires_in !== 'number' || !Number.isFinite(raw.expires_in) || raw.expires_in <= 0) {
    throw loginRequired('Kimi token refresh returned invalid credentials.')
  }
  if (raw.refresh_token !== undefined && !validToken(raw.refresh_token)) throw loginRequired('Kimi token refresh returned an invalid refresh token.')
  registerSecret(raw.access_token)
  registerSecret(typeof raw.refresh_token === 'string' ? raw.refresh_token : undefined)

  // Do not resurrect a logout or overwrite a login/rotation observed during the request.
  const current = await loadFile(stored.file)
  if (!current) throw loginRequired('The Kimi login was removed during token refresh.')
  if (current.accessToken !== stored.accessToken || current.refreshToken !== stored.refreshToken) {
    if (current.expiresAt <= Date.now() / 1000) throw loginRequired('The Kimi login changed during token refresh.')
    return current.accessToken
  }
  const next = {
    ...current.raw,
    access_token: raw.access_token,
    refresh_token: raw.refresh_token ?? stored.refreshToken,
    expires_at: Date.now() / 1000 + raw.expires_in,
    expires_in: raw.expires_in,
    scope: typeof raw.scope === 'string' ? raw.scope : current.raw.scope,
    token_type: typeof raw.token_type === 'string' ? raw.token_type : current.raw.token_type
  }
  const tmp = `${stored.file}.relay-${randomUUID()}.tmp`
  try {
    await fs.writeFile(tmp, JSON.stringify(next, null, 2), { encoding: 'utf8', mode: 0o600, flag: 'wx' })
    await fs.rename(tmp, stored.file)
  } catch {
    throw loginRequired('Kimi refreshed the token, but Relay could not save the rotated credentials.')
  } finally {
    await fs.rm(tmp, { force: true }).catch(() => {})
  }
  return raw.access_token
}

async function accessToken(where: CredentialLocation, fetchImpl: typeof fetch, signal?: AbortSignal, rejectedToken?: string): Promise<string> {
  signal?.throwIfAborted()
  if (where.kind === 'api-key') return where.apiKey
  const stored = await loadFile(where.file)
  if (!stored) throw loginRequired(`The Kimi login was removed from ${where.file}.`)
  if (stored.expiresAt - Date.now() / 1000 > REFRESH_SKEW_SECONDS && stored.accessToken !== rejectedToken) return stored.accessToken
  let pending = refreshes.get(stored.file)
  if (!pending) {
    pending = refresh(stored, where.oauthHost, fetchImpl, signal).finally(() => { refreshes.delete(stored.file) })
    refreshes.set(stored.file, pending)
  }
  const token = await pending
  signal?.throwIfAborted()
  return token
}

/** Keep CLI tokens out of ProviderConfig/IPC, and retry only an initial HTTP 401, never a partially consumed stream. */
export async function kimiCodeContext(ctx: ProviderContext, signal?: AbortSignal): Promise<ProviderContext> {
  if (!extraBool(ctx, 'kimiCodeAuth', false)) return ctx
  const where = await location(ctx, signal)
  return {
    ...ctx,
    config: { ...ctx.config, baseUrl: where.base },
    apiKey: undefined,
    fetch: async (input, init) => {
      const url = String(input)
      if (url !== `${where.base}/models` && url !== `${where.base}/chat/completions`) {
        throw loginRequired('Refusing to send Kimi credentials outside the configured coding endpoint.')
      }
      const send = (token: string): Promise<Response> => {
        const headers = new Headers(init?.headers)
        headers.delete('api-key')
        headers.delete('x-api-key')
        headers.set('authorization', `Bearer ${token}`)
        headers.set('user-agent', 'Relay')
        return ctx.fetch(input, { ...init, headers, redirect: 'error' })
      }
      const token = await accessToken(where, ctx.fetch, init?.signal ?? undefined)
      const res = await send(token)
      if (res.status !== 401 || where.kind === 'api-key') return res
      await res.body?.cancel()
      return send(await accessToken(where, ctx.fetch, init?.signal ?? undefined, token))
    }
  }
}
