import os from 'node:os'
import { nativeTheme, powerMonitor, type BrowserWindow } from 'electron'
import type { WindowState } from '@shared/types'
import type { Off } from './contracts'

// What the OS can do for the window chrome. Build numbers come from
// os.release() ("10.0.26200"); Windows 11 still reports major version 10.

/** First Windows 11 build: DWM rounded corners and border color. */
export const WIN11_BUILD = 22000
/** Windows 11 22H2: DWM system backdrops (setBackgroundMaterial). */
export const WIN11_22H2_BUILD = 22621

export function windowsBuild(): number | null {
  if (process.platform !== 'win32') return null
  const build = Number.parseInt(os.release().split('.')[2] ?? '', 10)
  return Number.isFinite(build) ? build : null
}

export function platformId(): WindowState['platform'] {
  const p = process.platform
  return p === 'win32' || p === 'darwin' ? p : 'linux'
}

/** True when the OS compositor can blur the desktop behind the window. */
export function glassSupported(): boolean {
  if (process.platform === 'darwin') return true
  return (windowsBuild() ?? 0) >= WIN11_22H2_BUILD
}

/**
 * Radius of the OS-drawn window corners in px. DWM squares the corners of
 * maximized and snapped windows, and nothing is rounded in fullscreen.
 */
export function cornerRadius(win?: BrowserWindow | null): number {
  const alive = !!win && !win.isDestroyed()
  if (alive && win.isFullScreen()) return 0
  if (process.platform === 'win32') {
    if ((windowsBuild() ?? 0) < WIN11_BUILD) return 0
    if (alive && (win.isMaximized() || isSnapped(win))) return 0
    return 8
  }
  if (process.platform === 'darwin') return 10
  return 0
}

export function isSnapped(win: BrowserWindow): boolean {
  if (process.platform !== 'win32' || typeof win.isSnapped !== 'function') return false
  try {
    return win.isSnapped()
  } catch {
    return false
  }
}

/**
 * The OS asks for opaque surfaces: Windows "Transparency effects" off, macOS
 * "Reduce transparency", or a high contrast theme (which also disables DWM
 * backdrops on Windows).
 */
export function reducedTransparency(): boolean {
  return nativeTheme.prefersReducedTransparency || (process.platform === 'win32' && nativeTheme.inForcedColorsMode)
}

export function onBattery(): boolean {
  try {
    return powerMonitor.isOnBatteryPower()
  } catch {
    return false
  }
}

/** Fires when theme, transparency or power source change. Main process only, after app ready. */
export function onSystemChange(cb: () => void): Off {
  const listener = () => cb()
  nativeTheme.on('updated', listener)
  powerMonitor.on('on-battery', listener)
  powerMonitor.on('on-ac', listener)
  return () => {
    nativeTheme.off('updated', listener)
    powerMonitor.off('on-battery', listener)
    powerMonitor.off('on-ac', listener)
  }
}
