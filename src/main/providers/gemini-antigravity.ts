// Antigravity / Gemini CLI OAuth credential reader + refresher.
//
// Google's Antigravity IDE and the Gemini CLI both store OAuth tokens that
// grant access to Gemini models through the Code Assist backend
// (cloudcode-pa.googleapis.com). This module reads those tokens and refreshes
// them with Google's OAuth 2 token endpoint so the Gemini adapter can send a
// Bearer header instead of an API key.
//
// Lookup order:
//   1. Windows Credential Manager, target "gemini:antigravity" (Antigravity IDE)
//   2. ~/.gemini/oauth_creds.json  (Gemini CLI + Code Assist login)
//   3. ~/.config/gcloud/application_default_credentials.json (ADC fallback)
//
// The stored blob is JSON with access_token / refresh_token / expiry_date.

import { spawn } from 'node:child_process'
import { promises as fs } from 'node:fs'
import { homedir, platform, tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomBytes } from 'node:crypto'

import { ProviderError } from './types'

// Public client id used by the Gemini CLI and Code Assist login flow. Google
// publishes this client; the refresh endpoint rejects anything else.
const GEMINI_CLI_CLIENT_ID =
  '681255809395-oo8ft2oprdrnp9e3aqf6av3hmdib135j.apps.googleusercontent.com'
const GEMINI_CLI_CLIENT_SECRET = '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'
const GOOGLE_OAUTH_TOKEN_URL = 'https://oauth2.googleapis.com/token'
const REFRESH_SKEW_MS = 60_000

export interface AntigravityCreds {
  token: string
}

interface StoredCreds {
  /** Where this came from, for error messages and write-back. */
  source: 'wincred' | 'gemini-cli' | 'adc'
  /** File path (gemini-cli, adc). Undefined for wincred. */
  path?: string
  raw: Record<string, unknown>
  accessToken: string
  refreshToken?: string
  /** ms since epoch. */
  expiresAt?: number
}

let cached: { token: string; readAt: number; expiresAt?: number } | undefined
let refreshInFlight: Promise<string> | null = null

// Windows Credential Manager via PowerShell + P/Invoke. Node has no built-in
// access to wincred, and shelling to PowerShell keeps the dependency surface
// at zero. Non-Windows hosts skip this step.
//
// We write the script to a temp .ps1 and run it with `-File`. Passing a
// multi-line script through `-Command` collapses newlines in ways that break
// here-strings, and the failure mode is silent ("no output" => "no creds").

const PS_EXE = process.env.RELAY_POWERSHELL ?? 'powershell.exe'
const AG_DEBUG = !!process.env.RELAY_ANTIGRAVITY_DEBUG

function psLog(stage: string, ...rest: unknown[]): void {
  if (!AG_DEBUG) return
  // eslint-disable-next-line no-console
  console.log(`[antigravity:${stage}]`, ...rest)
}

async function runPs(script: string): Promise<{ stdout: string; stderr: string; code: number }> {
  const file = join(tmpdir(), `relay-ag-${randomBytes(6).toString('hex')}.ps1`)
  // UTF-8 BOM so powershell.exe (Windows PowerShell 5.1) reads unicode correctly.
  await fs.writeFile(file, '\uFEFF' + script, 'utf8')
  try {
    return await new Promise((resolve) => {
      const ps = spawn(PS_EXE, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', file], {
        windowsHide: true
      })
      let stdout = ''
      let stderr = ''
      ps.stdout.on('data', (b) => {
        stdout += b.toString('utf8')
      })
      ps.stderr.on('data', (b) => {
        stderr += b.toString('utf8')
      })
      ps.on('error', (e) => resolve({ stdout: '', stderr: String(e), code: -1 }))
      ps.on('close', (code) => resolve({ stdout, stderr, code: code ?? -1 }))
    })
  } finally {
    fs.unlink(file).catch(() => undefined)
  }
}

async function readWinCred(target: string): Promise<string | undefined> {
  if (platform() !== 'win32') return undefined
  const script = `
$ErrorActionPreference = 'Stop'
$sig = @'
using System;
using System.Runtime.InteropServices;
public static class Cred {
  [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)]
  public struct CREDENTIAL {
    public uint Flags; public uint Type;
    public IntPtr TargetName; public IntPtr Comment;
    public System.Runtime.InteropServices.ComTypes.FILETIME LastWritten;
    public uint CredentialBlobSize; public IntPtr CredentialBlob;
    public uint Persist; public uint AttributeCount;
    public IntPtr Attributes; public IntPtr TargetAlias; public IntPtr UserName;
  }
  [DllImport("advapi32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
  public static extern bool CredReadW(string target, uint type, int flags, out IntPtr cred);
  [DllImport("advapi32.dll")]
  public static extern void CredFree(IntPtr cred);
}
'@
Add-Type -TypeDefinition $sig -Language CSharp -ErrorAction SilentlyContinue | Out-Null
$ptr = [IntPtr]::Zero
$ok = [Cred]::CredReadW('${target.replace(/'/g, "''")}', 1, 0, [ref]$ptr)
if (-not $ok) {
  $err = [System.Runtime.InteropServices.Marshal]::GetLastWin32Error()
  [Console]::Error.WriteLine("CredReadW failed: $err")
  exit 2
}
try {
  $c = [System.Runtime.InteropServices.Marshal]::PtrToStructure($ptr, [type]'Cred+CREDENTIAL')
  $size = [int]$c.CredentialBlobSize
  if ($size -le 0) { [Console]::Error.WriteLine("empty blob"); exit 3 }
  $bytes = New-Object byte[] $size
  [System.Runtime.InteropServices.Marshal]::Copy([IntPtr]$c.CredentialBlob, $bytes, 0, $size)
  # Try UTF-16LE first (what Electron/Chromium's OSCrypt wincred path writes).
  $text = [System.Text.Encoding]::Unicode.GetString($bytes).TrimEnd([char]0)
  if ([string]::IsNullOrWhiteSpace($text) -or -not $text.StartsWith('{')) {
    # Fall back to UTF-8.
    $text = [System.Text.Encoding]::UTF8.GetString($bytes).TrimEnd([char]0)
  }
  [Console]::Out.Write($text)
} finally {
  [Cred]::CredFree($ptr)
}
`
  const { stdout, stderr, code } = await runPs(script)
  if (code !== 0) {
    psLog('read', 'exit', code, 'stderr', stderr.slice(0, 200))
    return undefined
  }
  const out = stdout.trim()
  if (AG_DEBUG) psLog('read', 'bytes', out.length, 'head', out.slice(0, 60))
  return out || undefined
}

// Retained for completeness and future non-Antigravity wincred targets; unused today
// because writeStoredCreds() refuses to clobber Antigravity's blob.
// @ts-expect-error TS6133: intentionally declared, not referenced
async function writeWinCred(target: string, blob: string): Promise<void> {
  if (platform() !== 'win32') return
  const b64 = Buffer.from(blob, 'utf16le').toString('base64')
  const script = `
$ErrorActionPreference = 'Stop'
$sig = @'
using System;
using System.Runtime.InteropServices;
public static class Cred {
  [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)]
  public struct CREDENTIAL {
    public uint Flags; public uint Type;
    public IntPtr TargetName; public IntPtr Comment;
    public System.Runtime.InteropServices.ComTypes.FILETIME LastWritten;
    public uint CredentialBlobSize; public IntPtr CredentialBlob;
    public uint Persist; public uint AttributeCount;
    public IntPtr Attributes; public IntPtr TargetAlias; public IntPtr UserName;
  }
  [DllImport("advapi32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
  public static extern bool CredWriteW([In] ref CREDENTIAL cred, uint flags);
}
'@
Add-Type -TypeDefinition $sig -Language CSharp -ErrorAction SilentlyContinue | Out-Null
$bytes = [Convert]::FromBase64String('${b64}')
$h = [System.Runtime.InteropServices.GCHandle]::Alloc($bytes, [System.Runtime.InteropServices.GCHandleType]::Pinned)
try {
  $c = New-Object Cred+CREDENTIAL
  $c.Type = 1
  $c.Persist = 2
  $c.TargetName = [System.Runtime.InteropServices.Marshal]::StringToCoTaskMemUni('${target.replace(/'/g, "''")}')
  $c.UserName = [System.Runtime.InteropServices.Marshal]::StringToCoTaskMemUni('antigravity')
  $c.CredentialBlobSize = [uint32]$bytes.Length
  $c.CredentialBlob = $h.AddrOfPinnedObject()
  [void][Cred]::CredWriteW([ref]$c, 0)
  [System.Runtime.InteropServices.Marshal]::FreeCoTaskMem($c.TargetName)
  [System.Runtime.InteropServices.Marshal]::FreeCoTaskMem($c.UserName)
} finally { $h.Free() }
`
  const { code, stderr } = await runPs(script)
  if (code !== 0) psLog('write', 'exit', code, 'stderr', stderr.slice(0, 200))
}

function parseBlob(raw: string): { access?: string; refresh?: string; exp?: number; obj: Record<string, unknown> } {
  let obj: Record<string, unknown> = {}
  try {
    obj = JSON.parse(raw) as Record<string, unknown>
  } catch {
    return { obj: {} }
  }
  // Antigravity nests the OAuth payload under "token"; gemini-cli and ADC are flat.
  const tokenInner =
    obj.token && typeof obj.token === 'object' && !Array.isArray(obj.token) ? (obj.token as Record<string, unknown>) : undefined
  const src = tokenInner ?? obj
  const str = (o: Record<string, unknown>, k: string): string | undefined =>
    typeof o[k] === 'string' && (o[k] as string).length > 0 ? (o[k] as string) : undefined
  const num = (o: Record<string, unknown>, k: string): number | undefined => (typeof o[k] === 'number' ? (o[k] as number) : undefined)

  const access = str(src, 'access_token') ?? str(src, 'accessToken')
  const refresh = str(src, 'refresh_token') ?? str(src, 'refreshToken')
  // Supported: ISO 8601 string (Antigravity: "expiry"), ms number (gemini-cli: "expiry_date"),
  // sec number (ADC: "expires_at"), or ms number (legacy: "expiresAt").
  const expiryStr = str(src, 'expiry') ?? str(src, 'expiry_date')
  const parsedStr = expiryStr ? Date.parse(expiryStr) : NaN
  const exp = Number.isFinite(parsedStr)
    ? parsedStr
    : (num(src, 'expiry_date') ?? (num(src, 'expires_at') !== undefined ? (num(src, 'expires_at') as number) * 1000 : undefined) ?? num(src, 'expiresAt'))
  return { access, refresh, exp: typeof exp === 'number' && Number.isFinite(exp) ? exp : undefined, obj }
}

async function loadStoredCreds(): Promise<StoredCreds | undefined> {
  // 1. Windows Credential Manager.
  const wc = await readWinCred('gemini:antigravity')
  if (wc) {
    const p = parseBlob(wc)
    if (p.access) {
      return {
        source: 'wincred',
        raw: p.obj,
        accessToken: p.access,
        refreshToken: p.refresh,
        expiresAt: p.exp
      }
    }
  }

  // 2. Gemini CLI credentials file.
  const candidates = [
    join(homedir(), '.gemini', 'oauth_creds.json'),
    join(homedir(), '.gemini', 'credentials.json'),
    join(homedir(), '.config', 'gcloud', 'application_default_credentials.json')
  ]
  for (const path of candidates) {
    try {
      const raw = await fs.readFile(path, 'utf8')
      const p = parseBlob(raw)
      if (!p.access && !p.refresh) continue
      return {
        source: path.endsWith('application_default_credentials.json') ? 'adc' : 'gemini-cli',
        path,
        raw: p.obj,
        accessToken: p.access ?? '',
        refreshToken: p.refresh,
        expiresAt: p.exp
      }
    } catch {
      /* next */
    }
  }
  return undefined
}

async function writeStoredCreds(stored: StoredCreds, next: { accessToken: string; refreshToken?: string; expiresAt?: number }): Promise<void> {
  // Antigravity owns its wincred blob; rotating it here would fight the IDE.
  // Keep the refreshed token in memory only — the in-process cache handles
  // reuse, and the next read picks up Antigravity's own rotation.
  if (stored.source === 'wincred') return

  // For file-backed sources (gemini-cli, ADC) write the new values back using
  // the same nested shape we found, so the file we read remains valid for the
  // tool that owns it.
  const tokenInner =
    stored.raw.token && typeof stored.raw.token === 'object' && !Array.isArray(stored.raw.token)
      ? (stored.raw.token as Record<string, unknown>)
      : undefined
  const patch: Record<string, unknown> = {
    access_token: next.accessToken,
    ...(next.refreshToken ? { refresh_token: next.refreshToken } : {}),
    ...(next.expiresAt ? { expiry_date: next.expiresAt, expiry: new Date(next.expiresAt).toISOString() } : {})
  }
  const merged: Record<string, unknown> = tokenInner
    ? { ...stored.raw, token: { ...tokenInner, ...patch } }
    : { ...stored.raw, ...patch }
  if (stored.path) {
    await fs.writeFile(stored.path, JSON.stringify(merged, null, 2), { encoding: 'utf8', mode: 0o600 })
  }
}

async function refreshAccessToken(stored: StoredCreds): Promise<string> {
  if (!stored.refreshToken) {
    throw new ProviderError(
      'Antigravity access token has expired and no refresh token is stored. Sign in again from Google Antigravity.',
      'auth'
    )
  }
  let res: Response
  try {
    res = await fetch(GOOGLE_OAUTH_TOKEN_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
      body: new URLSearchParams({
        grant_type: 'refresh_token',
        refresh_token: stored.refreshToken,
        client_id: GEMINI_CLI_CLIENT_ID,
        client_secret: GEMINI_CLI_CLIENT_SECRET
      })
    })
  } catch (e) {
    throw new ProviderError(`Failed to reach Google OAuth token endpoint: ${(e as Error)?.message ?? String(e)}`, 'network')
  }
  if (!res.ok) {
    const body = await res.text().catch(() => '')
    throw new ProviderError(
      `Antigravity OAuth refresh failed (${res.status}). Sign in again from Google Antigravity.${body ? ` Server: ${body.slice(0, 200)}` : ''}`,
      'auth',
      res.status
    )
  }
  const data = (await res.json().catch(() => ({}))) as {
    access_token?: string
    refresh_token?: string
    expires_in?: number
  }
  if (!data.access_token) throw new ProviderError('Antigravity OAuth refresh returned no access_token.', 'auth')
  const expiresAt = typeof data.expires_in === 'number' ? Date.now() + data.expires_in * 1000 : undefined
  await writeStoredCreds(stored, {
    accessToken: data.access_token,
    refreshToken: data.refresh_token ?? stored.refreshToken,
    expiresAt
  })
  cached = { token: data.access_token, readAt: Date.now(), expiresAt }
  return data.access_token
}

export async function readAntigravityCreds(forceRefresh = false): Promise<AntigravityCreds | undefined> {
  const now = Date.now()
  if (!forceRefresh && cached && now - cached.readAt < 30_000) {
    if (!cached.expiresAt || cached.expiresAt - now > REFRESH_SKEW_MS) {
      return { token: cached.token }
    }
  }
  const stored = await loadStoredCreds()
  if (!stored || (!stored.accessToken && !stored.refreshToken)) return undefined
  const needsRefresh = forceRefresh || !stored.accessToken || (stored.expiresAt !== undefined && stored.expiresAt - now <= REFRESH_SKEW_MS)
  if (needsRefresh && stored.refreshToken) {
    if (!refreshInFlight) {
      refreshInFlight = refreshAccessToken(stored).finally(() => {
        refreshInFlight = null
      })
    }
    const token = await refreshInFlight
    return { token }
  }
  if (needsRefresh && !stored.refreshToken) {
    throw new ProviderError(
      'Antigravity access token has expired and no refresh token is stored. Sign in again from Google Antigravity.',
      'auth'
    )
  }
  cached = { token: stored.accessToken, readAt: now, expiresAt: stored.expiresAt }
  return { token: stored.accessToken }
}
