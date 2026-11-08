import { app, protocol, session, shell, type IpcMainEvent, type IpcMainInvokeEvent, type WebContents } from 'electron'
import { promises as fs } from 'node:fs'
import { extname, isAbsolute, join, relative, resolve } from 'node:path'
import { getMainWindow } from './window'

// The renderer is served from app://bundle in production (never file://) and
// from the electron-vite dev server in development. A packaged build ignores
// ELECTRON_RENDERER_URL so an environment variable cannot point the privileged
// bridge at another site.

const DEV_URL = !app.isPackaged ? process.env.ELECTRON_RENDERER_URL || undefined : undefined
const APP_SCHEME = 'app'
const APP_HOST = 'bundle'

export const PROD_URL = `${APP_SCHEME}://${APP_HOST}/index.html`

export function rendererUrl(): string {
  return DEV_URL ?? PROD_URL
}

const PROD_CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "font-src 'self' data:",
  "connect-src 'self'",
  "object-src 'none'",
  "base-uri 'none'",
  "frame-src 'none'",
  "form-action 'none'"
].join('; ')

// The React Refresh preamble is an inline module script and HMR talks over a
// websocket to the dev server, so development relaxes script-src and connect-src.
function devCsp(devUrl: string): string {
  const dev = new URL(devUrl)
  const ws = `${dev.protocol === 'https:' ? 'wss' : 'ws'}://${dev.host}`
  return [
    "default-src 'self'",
    "script-src 'self' 'unsafe-inline'",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "font-src 'self' data:",
    `connect-src 'self' ${dev.origin} ${ws}`,
    "object-src 'none'",
    "base-uri 'none'",
    "frame-src 'none'",
    "form-action 'none'"
  ].join('; ')
}

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.wasm': 'application/wasm'
}

/** Must run before app 'ready', exactly once. */
export function registerAppScheme(): void {
  protocol.registerSchemesAsPrivileged([
    {
      scheme: APP_SCHEME,
      privileges: { standard: true, secure: true, supportFetchAPI: true, codeCache: true }
    }
  ])
}

function plain(status: number, body: string): Response {
  return new Response(body, { status, headers: { 'content-type': 'text/plain; charset=utf-8' } })
}

function serveBundle(): void {
  const root = join(__dirname, '../renderer')
  protocol.handle(APP_SCHEME, async (request) => {
    let pathname: string
    try {
      const url = new URL(request.url)
      if (url.host !== APP_HOST) return plain(404, 'Not found')
      pathname = decodeURIComponent(url.pathname)
    } catch {
      return plain(400, 'Bad request')
    }
    if (pathname === '/' || pathname === '') pathname = '/index.html'
    if (pathname.includes('\0')) return plain(400, 'Bad request')

    // resolve() collapses ../ segments; anything that lands outside the bundle is refused
    const file = resolve(root, `.${pathname}`)
    const rel = relative(root, file)
    if (!rel || rel.startsWith('..') || isAbsolute(rel)) return plain(403, 'Forbidden')

    let body: Buffer
    try {
      body = await fs.readFile(file)
    } catch {
      return plain(404, 'Not found')
    }
    return new Response(new Uint8Array(body), {
      status: 200,
      headers: {
        'content-type': MIME[extname(file).toLowerCase()] ?? 'application/octet-stream',
        'content-security-policy': PROD_CSP,
        'x-content-type-options': 'nosniff',
        'cache-control': 'no-cache'
      }
    })
  })
}

function installDevCsp(devUrl: string): void {
  const csp = devCsp(devUrl)
  const origin = new URL(devUrl).origin
  session.defaultSession.webRequest.onHeadersReceived((details, callback) => {
    const isDocument = details.resourceType === 'mainFrame' || details.resourceType === 'subFrame'
    if (!isDocument || !sameOrigin(details.url, origin)) {
      callback({})
      return
    }
    const headers = { ...details.responseHeaders }
    for (const key of Object.keys(headers)) {
      if (key.toLowerCase() === 'content-security-policy') delete headers[key]
    }
    headers['Content-Security-Policy'] = [csp]
    callback({ responseHeaders: headers })
  })
}

function sameOrigin(raw: string, origin: string): boolean {
  try {
    return new URL(raw).origin === origin
  } catch {
    return false
  }
}

/** True for URLs that belong to the app itself (bundle or dev server). */
export function isAppUrl(raw: string): boolean {
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    return false
  }
  if (DEV_URL) return url.origin === new URL(DEV_URL).origin
  // Node reports origin "null" for custom schemes, so compare protocol and host
  return url.protocol === `${APP_SCHEME}:` && url.host === APP_HOST
}

/** Opens http(s) and mailto links in the system browser or mail client; refuses every other scheme. */
export async function openExternalSafe(raw: string): Promise<boolean> {
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    return false
  }
  if (!['http:', 'https:', 'mailto:'].includes(url.protocol)) return false
  await shell.openExternal(url.toString())
  return true
}

const ALLOWED_PERMISSIONS = new Set<string>(['clipboard-sanitized-write', 'notifications', 'fullscreen'])

function hardenContents(contents: WebContents): void {
  contents.on('will-navigate', (event) => {
    if (isAppUrl(event.url)) return
    event.preventDefault()
    // a plain link click in rendered markdown ends up here; hand it to the browser
    void openExternalSafe(event.url).catch(() => {})
  })
  contents.on('will-redirect', (event) => {
    if (!isAppUrl(event.url)) event.preventDefault()
  })
  contents.setWindowOpenHandler(({ url }) => {
    void openExternalSafe(url).catch(() => {})
    return { action: 'deny' }
  })
  contents.on('will-attach-webview', (event) => event.preventDefault())
}

/** Call once inside app 'ready', before the first window is created. */
export function setupSecurity(): void {
  if (DEV_URL) installDevCsp(DEV_URL)
  else serveBundle()

  const ses = session.defaultSession
  ses.setPermissionRequestHandler((_wc, permission, callback) => callback(ALLOWED_PERMISSIONS.has(permission)))
  ses.setPermissionCheckHandler((_wc, permission) => ALLOWED_PERMISSIONS.has(permission))

  app.on('web-contents-created', (_event, contents) => hardenContents(contents))
}

/** Only the top frame of the main window, showing our own page, may call privileged IPC. */
export function isTrustedSender(event: IpcMainInvokeEvent | IpcMainEvent): boolean {
  const win = getMainWindow()
  if (!win || event.sender !== win.webContents) return false
  const frame = event.senderFrame
  if (!frame || frame.parent) return false
  return isAppUrl(frame.url)
}
