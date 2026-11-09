import { app, BrowserWindow, dialog, Menu } from 'electron'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { agentRunner } from './agent/runner'
import { chatStore } from './chats'
import { instructionStore } from './instructions'
import { mcp } from './mcp'
import { modelPromptsStore } from './model-prompts'
import { registerIpc } from './ipc'
import { providerService } from './providers/service'
import { registerAppScheme, rendererUrl, setupSecurity } from './security'
import { settingsStore } from './settings'
import { skillStore } from './skills'
import { killLingeringCommands } from './tools/run-command'
import { applyAppearance, createMainWindow, flushWindowState, flushWindowStateSync, getMainWindow } from './window'
import { workflowStore } from './workflows'

// Kept from when the app was called Prism: changing it would install as a separate app.
const APP_ID = 'dev.prism.ide'

// The rename to Relay moved the default data folder; chats store absolute attachment
// paths inside it, so an existing Prism folder stays in use (the CLI does the same).
const legacyData = join(app.getPath('appData'), 'Prism')
if (existsSync(legacyData)) app.setPath('userData', legacyData)
// Longest we hold up quitting while runs stop and chats reach the disk.
const QUIT_TIMEOUT_MS = 4000
// Part of that for stopped runs to record what their last tool call really did.
const SETTLE_TIMEOUT_MS = 1500

function focusMainWindow(): void {
  const win = getMainWindow()
  if (!win) return
  if (win.isMinimized()) win.restore()
  win.show()
  win.focus()
}

function installMenu(): void {
  if (process.platform === 'darwin') {
    // macOS needs the Edit menu for Cmd+C / Cmd+V / Cmd+A to reach text fields
    Menu.setApplicationMenu(Menu.buildFromTemplate([{ role: 'appMenu' }, { role: 'editMenu' }, { role: 'windowMenu' }]))
  } else {
    Menu.setApplicationMenu(null)
  }
}

function openMainWindow(): BrowserWindow {
  const win = createMainWindow()
  applyAppearance(settingsStore.get())
  win.loadURL(rendererUrl()).catch((err) => {
    console.error('[main] renderer failed to load', err)
    // ready-to-show may never come for a failed load; show the window so it can be closed
    if (!win.isDestroyed() && !win.isVisible()) win.show()
  })
  // Windows ends a session without before-quit and may kill the process as soon
  // as this handler returns, so everything is written synchronously here.
  win.on('session-end', endSessionNow)
  return win
}

let started = false

async function start(): Promise<void> {
  setupSecurity()
  installMenu()
  await settingsStore.load()
  await Promise.all([
    providerService.load(),
    chatStore.load(),
    instructionStore.load(),
    modelPromptsStore.load(),
    workflowStore.load(),
    skillStore.load()
  ])
  registerIpc()
  openMainWindow()
  started = true
  // MCP servers start in the background; runs wait for them (agent/runner.ts)
  void mcp.load()
}

/** A packaged app has no terminal: say why it cannot start instead of vanishing. */
function reportStartupFailure(err: unknown): void {
  let dataDir = ''
  try {
    dataDir = app.getPath('userData')
  } catch {
    // unknown before the app is ready on some platforms
  }
  const reason = err instanceof Error ? err.message : String(err)
  dialog.showErrorBox(
    'Relay could not start',
    `${reason}${dataDir ? `\n\nPrism keeps its settings and chats in ${dataDir}. Check that this folder is readable and not locked by another program.` : ''}`
  )
}

async function shutdown(): Promise<void> {
  const ids = chatStore.list().map((c) => c.id)
  const busy = ids.filter((id) => agentRunner.isBusy(id))
  for (const id of busy) agentRunner.stop(id)
  // stop() detaches runs at once; wait for them to write their final state
  await agentRunner.whenSettled(ids, SETTLE_TIMEOUT_MS)
  await Promise.allSettled([
    ...ids.map((id) => chatStore.flush(id)),
    settingsStore.flush(),
    flushWindowState(),
    killLingeringCommands(),
    mcp.closeAll()
  ])
}

function endSessionNow(): void {
  try {
    for (const c of chatStore.list()) if (agentRunner.isBusy(c.id)) agentRunner.stop(c.id)
    chatStore.flushSync()
    settingsStore.flushSync()
    flushWindowStateSync()
  } catch (err) {
    console.error('[main] could not save before the session ended', err)
  }
  void killLingeringCommands()
  void mcp.closeAll()
}

if (!app.requestSingleInstanceLock()) {
  app.quit()
} else {
  app.on('second-instance', focusMainWindow)

  app.enableSandbox()
  registerAppScheme()
  if (process.platform === 'win32') app.setAppUserModelId(APP_ID)

  app
    .whenReady()
    .then(start)
    .catch((err) => {
      console.error('[main] startup failed', err)
      reportStartupFailure(err)
      app.exit(1)
    })

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit()
  })

  // macOS: clicking the dock icon with no window open
  app.on('activate', () => {
    if (!started) return
    if (BrowserWindow.getAllWindows().length === 0) openMainWindow()
    else focusMainWindow()
  })

  // Hold the first quit until running agents are stopped and chats are on disk,
  // then quit for real. A timeout keeps a stuck write from blocking exit.
  let quitting = false
  app.on('before-quit', (event) => {
    if (quitting) return
    quitting = true
    event.preventDefault()
    const timeout = new Promise<void>((r) => setTimeout(r, QUIT_TIMEOUT_MS))
    void Promise.race([shutdown(), timeout])
      .catch((err) => console.error('[main] shutdown failed', err))
      .finally(() => app.quit())
  })
}
