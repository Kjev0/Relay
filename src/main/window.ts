import {
  app,
  BrowserWindow,
  dialog,
  nativeTheme,
  Notification,
  screen,
  type BrowserWindowConstructorOptions,
  type Rectangle
} from 'electron'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { AppearanceSettings, AppSettings, PaletteId, WindowState } from '@shared/types'
import type { Listener, Off } from './contracts'
import { centerIn, targetWorkArea } from './display'
import { paths } from './paths'
import { settingsStore } from './settings'
import { cornerRadius, glassSupported, onBattery, onSystemChange, platformId, reducedTransparency } from './system'
import { Emitter } from './util/emitter'
import { writeJson, writeJsonSync } from './util/json-store'

const WIDTH = 1180
const HEIGHT = 760
const MIN_WIDTH = 880
const MIN_HEIGHT = 560

/** --ink-0 of Nebula dark (report 02, appendix A). The OS paints it before the first frame. */
export const INK = '#060514'

// --ink-0 per palette and theme, so the native background under the page always
// matches the aurora base and a resize never flashes a foreign color.
const INK_BY_PALETTE: Record<PaletteId, { dark: string; light: string }> = {
  nebula: { dark: INK, light: '#eee9ff' },
  lagoon: { dark: '#000b13', light: '#dbf2f7' },
  orchid: { dark: '#110410', light: '#fce5f3' }
}

// Windows 11 draws a 1px DWM border; tint it with the palette's accent fill.
const BORDER_BY_PALETTE: Record<PaletteId, string> = {
  nebula: '#7f3cf2',
  lagoon: '#00b8c9',
  orchid: '#ca0093'
}
// Glass mode is meant to be colorless, so the border goes neutral.
const BORDER_GLASS = '#8c8c8c'

// The neutral ink of the CSS-only glass fallback (glass.css, --ink-0 of
// [data-material='faux']: oklch(0.165 0 0) and oklch(0.93 0 0)).
const FAUX_INK = { dark: '#0e0e0e', light: '#e8e8e8' }

/** How long the renderer's aurora takes to fade in (app.css, 420 ms) plus a frame. */
const GLASS_EXIT_MS = 450

type Material = WindowState['material']

let mainWindow: BrowserWindow | null = null
let lastSettings: AppSettings | null = null
let lastStateJson = ''
let stateTimer: ReturnType<typeof setTimeout> | null = null
const stateEmitter = new Emitter<WindowState>()

// What has actually been pushed to the native window, so repeated settings
// updates do not re-run DWM calls (each 'none' briefly resets the window to white).
const applied = { material: 'none' as Material, background: '', accent: '' }

export function getMainWindow(): BrowserWindow | null {
  return mainWindow && !mainWindow.isDestroyed() ? mainWindow : null
}

export function getWindowState(): WindowState {
  const win = getMainWindow()
  return {
    maximized: win ? win.isMaximized() : false,
    focused: win ? win.isFocused() : false,
    fullscreen: win ? win.isFullScreen() : false,
    material: applied.material,
    glassSupported: glassSupported(),
    cornerRadius: cornerRadius(win),
    reducedTransparency: reducedTransparency(),
    onBattery: onBattery(),
    platform: platformId()
  }
}

export function onWindowState(cb: Listener<WindowState>): Off {
  return stateEmitter.on(cb)
}

function emitState(): void {
  const state = getWindowState()
  const json = JSON.stringify(state)
  if (json === lastStateJson) return
  lastStateJson = json
  stateEmitter.emit(state)
}

/** Snap and drag-maximize arrive as bursts of resize/move events; report once they settle. */
function emitStateSoon(): void {
  if (stateTimer) clearTimeout(stateTimer)
  stateTimer = setTimeout(() => {
    stateTimer = null
    emitState()
  }, 120)
}

function isDark(a: AppearanceSettings): boolean {
  return a.theme === 'system' ? nativeTheme.shouldUseDarkColors : a.theme === 'dark'
}

function baseColor(a: AppearanceSettings): string {
  const inks = INK_BY_PALETTE[a.palette] ?? INK_BY_PALETTE.nebula
  return isDark(a) ? inks.dark : inks.light
}

/** The native background under the page: the palette ink, or the neutral one of faux glass. */
function nativeBackground(a: AppearanceSettings, fauxGlass: boolean): string {
  if (fauxGlass) return isDark(a) ? FAUX_INK.dark : FAUX_INK.light
  return baseColor(a)
}

let glassExitTimer: ReturnType<typeof setTimeout> | null = null

function cancelGlassExit(): void {
  if (glassExitTimer) clearTimeout(glassExitTimer)
  glassExitTimer = null
}

function setBackground(win: BrowserWindow, color: string): void {
  if (applied.background === color) return
  win.setBackgroundColor(color)
  applied.background = color
}

function setAccent(win: BrowserWindow, color: string): void {
  if (process.platform !== 'win32' || applied.accent === color) return
  win.setAccentColor(color)
  applied.accent = color
}

/**
 * Point native widgets (scrollbars, dialogs, the acrylic tint) at the app theme.
 * Changing it fires nativeTheme 'updated', which re-enters applyAppearance once
 * and stops here because the value no longer changes.
 */
function syncThemeSource(theme: AppearanceSettings['theme']): void {
  if (nativeTheme.themeSource !== theme) nativeTheme.themeSource = theme
}

/**
 * Switch the native layer between the opaque colorful base and OS glass.
 *
 * Leaving glass follows report 04, section 4: the renderer switches to the
 * aurora as soon as it gets the new setting and fades it in, and the OS
 * backdrop is removed GLASS_EXIT_MS later, under opaque pixels, so Electron's
 * white reset on setBackgroundMaterial('none') never shows. When the OS takes
 * glass away (transparency turned off) there is nothing to cross-fade and the
 * change applies at once.
 */
export function applyAppearance(settings: AppSettings): void {
  lastSettings = settings
  const win = getMainWindow()
  if (!win) return
  const a = settings.appearance
  syncThemeSource(a.theme)

  const wantGlass = a.mode === 'glass'
  const canGlass = glassSupported() && !reducedTransparency()
  // the CSS-only fallback is neutral; the palette ink would show as a tinted strip on resize
  const background = nativeBackground(a, wantGlass)

  if (process.platform === 'win32') {
    if (wantGlass && canGlass) {
      cancelGlassExit()
      if (applied.material !== a.glassMaterial) {
        win.setBackgroundMaterial(a.glassMaterial)
        // Electron sets a transparent background along with the material
        applied.background = '#00000000'
      }
      applied.material = a.glassMaterial
      setAccent(win, BORDER_GLASS)
    } else if ((applied.material === 'acrylic' || applied.material === 'mica') && !wantGlass) {
      // the user picked colorful: wait for the aurora to cover the window
      glassExitTimer ??= setTimeout(() => {
        glassExitTimer = null
        const w = getMainWindow()
        if (!w || !lastSettings || lastSettings.appearance.mode === 'glass') return
        leaveGlass(w, lastSettings.appearance)
        emitState()
      }, GLASS_EXIT_MS)
    } else {
      cancelGlassExit()
      leaveGlass(win, a)
    }
  } else if (process.platform === 'darwin') {
    // Works only because the window was created with vibrancy (see createMainWindow).
    if (wantGlass && canGlass) {
      if (applied.material !== 'vibrancy') win.setVibrancy('under-window', { animationDuration: 180 })
      applied.material = 'vibrancy'
    } else {
      if (applied.material === 'vibrancy') win.setVibrancy(null, { animationDuration: 180 })
      // without the vibrancy view, resize gaps and the first frame show the window color
      setBackground(win, background)
      applied.material = wantGlass ? 'unsupported' : 'none'
    }
  } else {
    setBackground(win, background)
    applied.material = wantGlass ? 'unsupported' : 'none'
  }

  emitState()
}

/** Windows: remove the OS backdrop and paint the opaque base. */
function leaveGlass(win: BrowserWindow, a: AppearanceSettings): void {
  const wantGlass = a.mode === 'glass'
  if (applied.material === 'acrylic' || applied.material === 'mica') {
    win.setBackgroundMaterial('none')
    // Electron resets the background to white on 'none'; repaint the ink right away
    applied.background = '#ffffff'
  }
  setBackground(win, nativeBackground(a, wantGlass))
  applied.material = wantGlass ? 'unsupported' : 'none'
  setAccent(win, wantGlass ? BORDER_GLASS : (BORDER_BY_PALETTE[a.palette] ?? BORDER_BY_PALETTE.nebula))
}

// Bounds persistence. The file lives next to settings.json; display targeting
// for test runs (--relay-display=secondary) neither reads nor writes it.

interface SavedWindowState {
  bounds: Rectangle
  maximized: boolean
}

const stateFile = () => join(paths.root, 'window-state.json')
let saved: SavedWindowState | null = null
let saveTimer: ReturnType<typeof setTimeout> | null = null
let persistBounds = true

function validSaved(raw: unknown): SavedWindowState | null {
  if (typeof raw !== 'object' || raw === null) return null
  const r = raw as { bounds?: Partial<Rectangle>; maximized?: unknown }
  const b = r.bounds
  if (!b || ![b.x, b.y, b.width, b.height].every((n) => typeof n === 'number' && Number.isFinite(n))) return null
  return {
    bounds: {
      x: Math.round(b.x!),
      y: Math.round(b.y!),
      width: Math.max(MIN_WIDTH, Math.round(b.width!)),
      height: Math.max(MIN_HEIGHT, Math.round(b.height!))
    },
    maximized: r.maximized === true
  }
}

/** The title bar strip must land on a connected display, or the window could not be dragged back. */
function visibleOnSomeDisplay(b: Rectangle): boolean {
  return screen.getAllDisplays().some(({ workArea: a }) => {
    const w = Math.min(b.x + b.width, a.x + a.width) - Math.max(b.x, a.x)
    const top = Math.max(b.y, a.y)
    return w >= 120 && top < Math.min(b.y + 36, a.y + a.height)
  })
}

/**
 * Shrink and move saved bounds into the work area of the display they land on:
 * after a scaling or resolution change they can be larger than it, with the
 * resize edges out of reach.
 */
function fitToDisplay(b: Rectangle): Rectangle {
  const area = screen.getDisplayMatching(b).workArea
  const width = Math.min(b.width, area.width)
  const height = Math.min(b.height, area.height)
  return {
    x: Math.min(Math.max(b.x, area.x), area.x + area.width - width),
    y: Math.min(Math.max(b.y, area.y), area.y + area.height - height),
    width,
    height
  }
}

// Read synchronously: the file is tiny and the window needs its bounds at construction.
function loadSavedState(): SavedWindowState | null {
  let raw: unknown
  try {
    raw = JSON.parse(readFileSync(stateFile(), 'utf8'))
  } catch {
    return null
  }
  const s = validSaved(raw)
  return s && visibleOnSomeDisplay(s.bounds) ? { ...s, bounds: fitToDisplay(s.bounds) } : null
}

function captureState(win: BrowserWindow): void {
  if (win.isDestroyed() || win.isFullScreen() || win.isMinimized()) return
  saved = { bounds: win.getNormalBounds(), maximized: win.isMaximized() }
}

function scheduleSave(win: BrowserWindow): void {
  if (!persistBounds) return
  captureState(win)
  if (saveTimer) clearTimeout(saveTimer)
  saveTimer = setTimeout(() => {
    saveTimer = null
    void writeSaved()
  }, 500)
}

function writeSaved(): Promise<void> {
  if (!persistBounds || !saved) return Promise.resolve()
  return writeJson(stateFile(), saved).catch((err) => console.error('[window] could not save window state', err))
}

/** Persist the latest bounds now (used on quit). */
export function flushWindowState(): Promise<void> {
  if (saveTimer) clearTimeout(saveTimer)
  saveTimer = null
  const win = getMainWindow()
  if (win && persistBounds) captureState(win)
  return writeSaved()
}

/** Synchronous flushWindowState, for the moment the OS ends the session. */
export function flushWindowStateSync(): void {
  if (saveTimer) clearTimeout(saveTimer)
  saveTimer = null
  const win = getMainWindow()
  if (win && persistBounds) captureState(win)
  if (!persistBounds || !saved) return
  try {
    writeJsonSync(stateFile(), saved)
  } catch (err) {
    console.error('[window] could not save window state', err)
  }
}

let flashing = false
/** The latest notification per chat, kept referenced: a collected notification loses its click handler. */
const notifications = new Map<string, Notification>()
const focusChatEmitter = new Emitter<string>()

/** Fires with a chat id when the user clicks the notification requestAttention showed for it. */
export function onFocusChat(cb: Listener<string>): Off {
  return focusChatEmitter.on(cb)
}

/**
 * Draw the user's attention to the window when it is not focused: the taskbar
 * button flashes and a notification appears (clicking it brings the window up
 * and opens the chat it is about). Used while a tool call waits for approval,
 * which never times out.
 */
export function requestAttention(title: string, body: string, chatId?: string): void {
  const win = getMainWindow()
  if (!win || win.isFocused()) return
  if (!flashing) {
    flashing = true
    win.flashFrame(true)
    win.once('focus', () => {
      flashing = false
      if (!win.isDestroyed()) win.flashFrame(false)
    })
  }
  if (!Notification.isSupported()) return
  // a chat waits on one call at a time, so its earlier notification is about a call already answered
  const key = chatId ?? ''
  notifications.get(key)?.close()
  const note = new Notification({ title, body: body.length > 180 ? `${body.slice(0, 177)}...` : body })
  note.on('click', () => {
    if (notifications.get(key) === note) notifications.delete(key)
    // the window may have been replaced since (macOS reopens it from the dock)
    const target = getMainWindow()
    if (!target) return
    if (target.isMinimized()) target.restore()
    target.show()
    target.focus()
    if (chatId) focusChatEmitter.emit(chatId)
  })
  notifications.set(key, note)
  note.show()
}

function initialBounds(): { bounds: Rectangle; maximized: boolean } {
  const area = targetWorkArea()
  if (area) {
    persistBounds = false
    return { bounds: centerIn(area, WIDTH, HEIGHT), maximized: false }
  }
  persistBounds = true
  const restored = loadSavedState()
  if (restored) return restored
  return { bounds: centerIn(screen.getPrimaryDisplay().workArea, WIDTH, HEIGHT), maximized: false }
}

function platformOptions(base: string, accent: string): BrowserWindowConstructorOptions {
  if (process.platform === 'darwin') {
    return {
      titleBarStyle: 'hidden',
      trafficLightPosition: { x: 14, y: 12 },
      // vibrancy must exist from creation for setVibrancy to work later; colorful mode removes it right away
      vibrancy: 'under-window',
      visualEffectState: 'active'
    }
  }
  if (process.platform === 'win32') {
    // Opaque frameless window: keeps thickFrame, so DWM supplies rounded corners,
    // the shadow, Snap and resize borders. Never transparent:true (report 04, section 2).
    return { frame: false, roundedCorners: true, backgroundColor: base, accentColor: accent }
  }
  return { frame: false, backgroundColor: base }
}

/**
 * Creates the main window hidden with the current appearance applied; it shows
 * itself on ready-to-show. The caller loads the renderer URL.
 */
export function createMainWindow(): BrowserWindow {
  const settings = lastSettings ?? settingsStore.get()
  const base = baseColor(settings.appearance)
  const accent = BORDER_BY_PALETTE[settings.appearance.palette] ?? BORDER_BY_PALETTE.nebula
  const { bounds, maximized } = initialBounds()

  const win = new BrowserWindow({
    ...bounds,
    minWidth: MIN_WIDTH,
    minHeight: MIN_HEIGHT,
    show: false,
    title: 'Relay',
    ...platformOptions(base, accent),
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      webSecurity: true,
      allowRunningInsecureContent: false,
      webviewTag: false,
      spellcheck: false,
      devTools: !app.isPackaged
    }
  })
  mainWindow = win
  // the vibrancy view from the constructor stays until applyAppearance removes it for colorful mode
  applied.material = process.platform === 'darwin' ? 'vibrancy' : 'none'
  applied.background = process.platform === 'darwin' ? '' : base
  applied.accent = process.platform === 'win32' ? accent : ''
  lastStateJson = ''
  saved = persistBounds ? { bounds, maximized } : null

  win.once('ready-to-show', () => {
    if (maximized) win.maximize()
    win.show()
  })

  const immediate = ['maximize', 'unmaximize', 'enter-full-screen', 'leave-full-screen', 'focus', 'blur', 'restore']
  for (const ev of immediate) win.on(ev as 'maximize', emitState)
  win.on('resize', () => {
    emitStateSoon()
    scheduleSave(win)
  })
  win.on('move', () => {
    emitStateSoon()
    scheduleSave(win)
  })
  win.on('maximize', () => scheduleSave(win))
  win.on('unmaximize', () => scheduleSave(win))
  win.on('close', () => void flushWindowState())

  // nativeTheme also fires when our own themeSource changes; applyAppearance is idempotent
  const offSystem = onSystemChange(() => {
    if (lastSettings) applyAppearance(lastSettings)
    else emitState()
  })

  win.on('closed', () => {
    offSystem()
    if (stateTimer) clearTimeout(stateTimer)
    stateTimer = null
    cancelGlassExit()
    flashing = false
    if (mainWindow === win) mainWindow = null
  })

  installDiagnostics(win)
  if (!app.isPackaged) installDevShortcuts(win)
  applyAppearance(settings)
  return win
}

const CRASH_WINDOW_MS = 60_000
const MAX_RELOADS = 3

/**
 * The window is frameless with a page-drawn title bar, so a crashed renderer
 * leaves a blank window without controls. Chats live in the main process, so
 * a reload recovers fully; a crash loop asks the user instead of reloading forever.
 */
function recoverFromCrash(win: BrowserWindow, crashes: number[]): void {
  const now = Date.now()
  while (crashes.length && now - crashes[0] > CRASH_WINDOW_MS) crashes.shift()
  crashes.push(now)
  if (crashes.length <= MAX_RELOADS) {
    win.webContents.reload()
    return
  }
  void dialog
    .showMessageBox(win, {
      type: 'error',
      title: 'Relay',
      message: 'The Relay window keeps crashing.',
      detail: 'Your chats are saved. Reload the window to try again, or quit Relay.',
      buttons: ['Reload', 'Quit'],
      defaultId: 0,
      cancelId: 1,
      noLink: true
    })
    .then(({ response }) => {
      if (win.isDestroyed()) return
      if (response === 0) {
        crashes.length = 0
        win.webContents.reload()
      } else {
        app.quit()
      }
    })
}

/**
 * Renderer failures are otherwise invisible from the terminal. Crashes and a
 * broken preload are always logged; in development the page's console warnings
 * and errors (including CSP violations) are echoed too.
 */
function installDiagnostics(win: BrowserWindow): void {
  const wc = win.webContents
  const crashes: number[] = []
  wc.on('preload-error', (_e, preloadPath, error) => console.error(`[renderer] preload failed: ${preloadPath}`, error))
  let quitting = false
  app.once('before-quit', () => {
    quitting = true
  })
  wc.on('render-process-gone', (_e, details) => {
    console.error(`[renderer] process gone: ${details.reason} (${details.exitCode})`)
    if (details.reason !== 'clean-exit' && !quitting && !win.isDestroyed()) recoverFromCrash(win, crashes)
  })
  wc.on('did-fail-load', (_e, code, desc, url, isMainFrame) => {
    if (isMainFrame) console.error(`[renderer] failed to load ${url}: ${desc} (${code})`)
  })
  if (app.isPackaged) return
  wc.on('console-message', (e) => {
    if (e.level !== 'warning' && e.level !== 'error') return
    const where = e.sourceId ? ` (${e.sourceId}:${e.lineNumber})` : ''
    console.log(`[renderer:${e.level}] ${e.message}${where}`)
  })
}

/**
 * Without an application menu there are no reload/devtools accelerators.
 * In development only: F12 or Ctrl+Shift+I opens detached DevTools (docked
 * DevTools break the glass material), Ctrl+R reloads.
 */
function installDevShortcuts(win: BrowserWindow): void {
  win.webContents.on('before-input-event', (event, input) => {
    if (input.type !== 'keyDown') return
    const mod = process.platform === 'darwin' ? input.meta : input.control
    const key = input.key.toLowerCase()
    if (input.key === 'F12' || (mod && input.shift && key === 'i')) {
      event.preventDefault()
      if (win.webContents.isDevToolsOpened()) win.webContents.closeDevTools()
      else win.webContents.openDevTools({ mode: 'detach' })
    } else if (mod && !input.shift && key === 'r') {
      event.preventDefault()
      win.webContents.reload()
    }
  })
}
