// Headless stand-in for the parts of `electron` that src/main uses.
//
// src/main is written for the Electron main process, but almost none of it
// actually needs Chromium: the agent loop, the tools and the provider adapters
// are plain Node. The CLI bundle aliases the 'electron' module to this file
// (scripts/build-cli.mjs), so every module under src/main runs unchanged under
// `node`. Anything that cannot exist without a window degrades to a no-op:
// notifications, dialogs, the window itself and the display list.
//
// What stays real: the user data directory. app.getPath('userData') resolves to
// the same folder Electron uses (%APPDATA%\Relay and friends), so the CLI and
// the desktop app share providers.json, settings.json, instructions.md,
// model-prompts.json and the chat store.

import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

function appDataDir(): string {
  if (process.platform === 'win32') {
    return process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming')
  }
  if (process.platform === 'darwin') return path.join(os.homedir(), 'Library', 'Application Support')
  return process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config')
}

const home = os.homedir()
const appData = appDataDir()
// Same rule as src/main/index.ts: installs from before the rename keep their Prism folder.
const APP_NAME = fs.existsSync(path.join(appData, 'Prism')) ? 'Prism' : 'Relay'

const PATHS: Record<string, string> = {
  home,
  appData,
  userData: path.join(appData, APP_NAME),
  sessionData: path.join(appData, APP_NAME),
  temp: os.tmpdir(),
  logs: path.join(appData, APP_NAME, 'logs'),
  crashDumps: path.join(appData, APP_NAME, 'crashDumps'),
  desktop: path.join(home, 'Desktop'),
  documents: path.join(home, 'Documents'),
  downloads: path.join(home, 'Downloads'),
  music: path.join(home, 'Music'),
  pictures: path.join(home, 'Pictures'),
  videos: path.join(home, 'Videos'),
  exe: process.execPath
}

class HeadlessApp extends EventEmitter {
  readonly isPackaged = false

  isReady(): boolean {
    return true
  }

  whenReady(): Promise<void> {
    return Promise.resolve()
  }

  getPath(name: string): string {
    const dir = PATHS[name]
    if (!dir) throw new Error(`app.getPath("${name}") is not available in the CLI`)
    return dir
  }

  getName(): string {
    return APP_NAME
  }

  getVersion(): string {
    return typeof __PRISM_VERSION__ === 'string' ? __PRISM_VERSION__ : '0.0.0'
  }

  setName(_name: string): void {}
  setAppUserModelId(_id: string): void {}
  requestSingleInstanceLock(): boolean {
    return true
  }
  releaseSingleInstanceLock(): void {}
  quit(): void {}
  exit(code = 0): void {
    process.exit(code)
  }
  focus(): void {}
}

export const app = new HeadlessApp()

// Key vault. There is no OS key store in a headless process, so keys are stored
// unencrypted (keys.ts already has a 'plain' encoding for exactly this case).
// Blobs written by the desktop app with DPAPI/Keychain cannot be read here; the
// key store keeps them and reports the provider as having no usable key, which
// only matters for providers that use an API key. Account-based providers
// (Claude Code OAuth) need no key at all.
export const safeStorage = {
  isEncryptionAvailable(): boolean {
    return false
  },
  encryptString(plain: string): Buffer {
    return Buffer.from(plain, 'utf8')
  },
  decryptString(buf: Buffer): string {
    return buf.toString('utf8')
  },
  async isAsyncEncryptionAvailable(): Promise<boolean> {
    return false
  },
  async encryptStringAsync(plain: string): Promise<Buffer> {
    return Buffer.from(plain, 'utf8')
  },
  async decryptStringAsync(_buf: Buffer): Promise<{ result: string; shouldReEncrypt: boolean }> {
    throw new Error('OS encryption is not available in the CLI, so this saved key cannot be read here.')
  },
  getSelectedStorageBackend(): string {
    return 'basic_text'
  }
}

// Image handling. Only used to downscale attachments for vision models; formats
// the providers accept (PNG, JPEG, GIF, WebP) pass through untouched when
// isEmpty() reports the decode failed.
interface HeadlessImage {
  isEmpty(): boolean
  getSize(): { width: number; height: number }
  resize(_opts: { width?: number; height?: number; quality?: string }): HeadlessImage
  toPNG(): Buffer
  toJPEG(_quality: number): Buffer
}

function headlessImage(): HeadlessImage {
  const img: HeadlessImage = {
    isEmpty: () => true,
    getSize: () => ({ width: 0, height: 0 }),
    resize: () => img,
    toPNG: () => Buffer.alloc(0),
    toJPEG: () => Buffer.alloc(0)
  }
  return img
}

export const nativeImage = {
  createFromBuffer(_buf: Buffer, _scaleFactor?: number): HeadlessImage {
    return headlessImage()
  },
  createEmpty(): HeadlessImage {
    return headlessImage()
  }
}

export const shell = {
  async openPath(_p: string): Promise<string> {
    return 'Opening files is not available in the CLI.'
  },
  async openExternal(_url: string): Promise<void> {},
  showItemInFolder(_p: string): void {}
}

export const clipboard = {
  readText(): string {
    return ''
  },
  writeText(_text: string): void {}
}

export const dialog = {
  showErrorBox(title: string, content: string): void {
    process.stderr.write(`${title}: ${content}\n`)
  },
  async showMessageBox(options: { message?: string; detail?: string }): Promise<{ response: number }> {
    if (options.message) process.stderr.write(`${options.message}${options.detail ? `\n${options.detail}` : ''}\n`)
    return { response: 1 }
  },
  async showOpenDialog(): Promise<{ canceled: boolean; filePaths: string[] }> {
    return { canceled: true, filePaths: [] }
  },
  async showSaveDialog(): Promise<{ canceled: boolean; filePath?: string }> {
    return { canceled: true }
  }
}

export class Notification extends EventEmitter {
  static isSupported(): boolean {
    return false
  }
  show(): void {}
  close(): void {}
}

export class BrowserWindow extends EventEmitter {
  static getAllWindows(): BrowserWindow[] {
    return []
  }
  static getFocusedWindow(): null {
    return null
  }
  isDestroyed(): boolean {
    return true
  }
  isMinimized(): boolean {
    return false
  }
  isFocused(): boolean {
    return false
  }
  isFullScreen(): boolean {
    return false
  }
  isMaximized(): boolean {
    return false
  }
  isVisible(): boolean {
    return false
  }
  restore(): void {}
  show(): void {}
  focus(): void {}
  flashFrame(_on: boolean): void {}
  loadURL(_url: string): Promise<void> {
    return Promise.resolve()
  }
}

const primaryDisplay = {
  id: 1,
  workArea: { x: 0, y: 0, width: 1440, height: 900 },
  bounds: { x: 0, y: 0, width: 1440, height: 900 },
  scaleFactor: 1
}

export const screen = {
  getAllDisplays() {
    return [primaryDisplay]
  },
  getPrimaryDisplay() {
    return primaryDisplay
  },
  getDisplayNearestPoint() {
    return primaryDisplay
  },
  on(_event: string, _cb: () => void): void {},
  off(_event: string, _cb: () => void): void {}
}

export const nativeTheme = Object.assign(new EventEmitter(), {
  shouldUseDarkColors: true,
  shouldUseHighContrastColors: false,
  shouldUseInvertedColorScheme: false,
  prefersReducedTransparency: false,
  inForcedColorsMode: false,
  themeSource: 'system' as 'system' | 'light' | 'dark'
})

export const powerMonitor = Object.assign(new EventEmitter(), {
  isOnBatteryPower(): boolean {
    return false
  }
})

export const net = {
  fetch: (input: unknown, init?: unknown): Promise<Response> =>
    (globalThis.fetch as unknown as (i: unknown, n?: unknown) => Promise<Response>)(input, init),
  isOnline(): boolean {
    return true
  }
}

export const ipcMain = Object.assign(new EventEmitter(), {
  handle(_channel: string, _fn: unknown): void {},
  on(_channel: string, _fn: unknown): void {},
  removeHandler(_channel: string): void {}
})

export default {
  app,
  safeStorage,
  nativeImage,
  shell,
  clipboard,
  dialog,
  Notification,
  BrowserWindow,
  screen,
  nativeTheme,
  powerMonitor,
  net,
  ipcMain
}