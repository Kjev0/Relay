// Appearance: turns settings + window state + OS media queries into the data-* attributes on
// <html> that every stylesheet reads (see the brief at the top of styles/tokens.css).
//
//   App root:        const a = useAppearance()          // resolves AND applies, call once
//   Any component:   const a = useResolvedAppearance()  // resolves only
//   Before render:   applyInitialAppearance()           // cached values, avoids a palette flash

import { useLayoutEffect, useMemo, useSyncExternalStore } from 'react'
import type { AppearanceSettings, PaletteId, WindowState } from '@shared/types'
import { useApp } from '../store/app'

export type Material = 'colorful' | 'glass' | 'faux'
export type ResolvedTheme = 'dark' | 'light'

export interface ResolvedAppearance {
  palette: PaletteId
  theme: ResolvedTheme
  /** colorful = aurora; glass = OS material shows through; faux = opaque neutral frost (no OS blur). */
  material: Material
  motion: 'full' | 'reduced'
  /** Performance mode in effect (setting 'on', or 'auto' while on battery). */
  perf: boolean
  focused: boolean
  maximized: boolean
  platform: WindowState['platform']
  /** Window corner radius in px (0 when maximized/fullscreen). */
  windowRadius: number
  uiScale: number
  glassScrim: number
  glow: boolean
  /** The aurora may drift (setting on, not perf mode). Focus/visibility/motion are checked separately. */
  animatedBackground: boolean
  dpr: 1 | 2
}

const PALETTES: readonly PaletteId[] = ['nebula', 'lagoon', 'orchid']
const CACHE_KEY = 'relay.appearance'

export const clampScale = (n: number): number => (Number.isFinite(n) ? Math.min(1.25, Math.max(0.85, n)) : 1)
const clamp01 = (n: number, fallback: number): number => (Number.isFinite(n) ? Math.min(1, Math.max(0, n)) : fallback)

export interface MediaEnv {
  prefersDark: boolean
  prefersReducedMotion: boolean
  prefersReducedTransparency: boolean
  dpr: 1 | 2
}

function resolveMaterial(mode: AppearanceSettings['mode'] | undefined, ws: WindowState, reducedTransparency: boolean): Material {
  if (mode !== 'glass') return 'colorful'
  if (ws.reducedTransparency || reducedTransparency || ws.material === 'unsupported') return 'faux'
  if (ws.material === 'acrylic' || ws.material === 'mica' || ws.material === 'vibrancy') return 'glass'
  // main applies the material right after the setting changes; trust the capability meanwhile
  return ws.glassSupported ? 'glass' : 'faux'
}

/** Pure resolution, usable outside React (tests, previews). */
export function resolveAppearance(
  appearance: AppearanceSettings | undefined,
  ws: WindowState,
  env: MediaEnv
): ResolvedAppearance {
  const a = appearance
  const theme: ResolvedTheme =
    a?.theme === 'light' ? 'light' : a?.theme === 'dark' ? 'dark' : env.prefersDark ? 'dark' : 'light'
  const motion =
    a?.reduceMotion === 'on' || (a?.reduceMotion !== 'off' && env.prefersReducedMotion) ? 'reduced' : 'full'
  const perf = a?.performanceMode === 'on' || (a?.performanceMode !== 'off' && ws.onBattery)
  const maximized = ws.maximized || ws.fullscreen
  return {
    palette: a && PALETTES.includes(a.palette) ? a.palette : 'nebula',
    theme,
    material: resolveMaterial(a?.mode, ws, env.prefersReducedTransparency),
    motion,
    perf,
    focused: ws.focused,
    maximized,
    platform: ws.platform,
    windowRadius: maximized ? 0 : Math.max(0, ws.cornerRadius),
    uiScale: clampScale(a?.uiScale ?? 1),
    glassScrim: clamp01(a?.glassScrim ?? 0.45, 0.45),
    glow: !!a?.glowBorder?.enabled,
    animatedBackground: (a?.animatedBackground ?? true) && !perf,
    dpr: env.dpr
  }
}

function setData(root: HTMLElement, key: string, value: string): void {
  if (root.dataset[key] !== value) root.dataset[key] = value
}

function setVar(root: HTMLElement, name: string, value: string): void {
  if (root.style.getPropertyValue(name) !== value) root.style.setProperty(name, value)
}

/** Writes the resolved appearance to <html>. Idempotent and cheap; only changed values are touched. */
export function applyAppearance(r: ResolvedAppearance): void {
  const root = document.documentElement
  setData(root, 'palette', r.palette)
  setData(root, 'theme', r.theme)
  setData(root, 'material', r.material)
  setData(root, 'motion', r.motion)
  setData(root, 'perf', r.perf ? 'on' : 'off')
  setData(root, 'focused', String(r.focused))
  setData(root, 'maximized', String(r.maximized))
  setData(root, 'platform', r.platform)
  setData(root, 'glow', r.glow ? 'on' : 'off')
  setData(root, 'dpr', String(r.dpr))
  setVar(root, '--glass-scrim', String(r.glassScrim))
  setVar(root, '--ui-scale', String(r.uiScale))
  setVar(root, '--r-window', `${r.windowRadius}px`)
  try {
    const cached = { palette: r.palette, theme: r.theme, material: r.material, uiScale: r.uiScale, glassScrim: r.glassScrim }
    localStorage.setItem(CACHE_KEY, JSON.stringify(cached))
  } catch {
    // storage can be unavailable (private mode, quota); the cache is only a flash guard
  }
}

/**
 * Applies the last-used appearance synchronously, before React renders, so a user on Orchid light
 * doesn't see a Nebula dark frame while settings load. Falls back to the markup defaults.
 */
export function applyInitialAppearance(): void {
  const root = document.documentElement
  const platform = window.relay?.platform ?? 'web'
  setData(root, 'platform', platform)
  setData(root, 'dpr', String(currentDpr()))
  setData(root, 'focused', 'true')
  setData(root, 'maximized', 'false')
  setData(root, 'perf', 'off')
  setData(root, 'glow', 'off')
  setData(root, 'motion', matchMedia('(prefers-reduced-motion: reduce)').matches ? 'reduced' : 'full')
  let cached: Partial<Pick<ResolvedAppearance, 'palette' | 'theme' | 'material' | 'uiScale' | 'glassScrim'>> = {}
  try {
    cached = JSON.parse(localStorage.getItem(CACHE_KEY) ?? '{}') ?? {}
  } catch {
    cached = {}
  }
  const prefersDark = matchMedia('(prefers-color-scheme: dark)').matches
  setData(root, 'palette', cached.palette && PALETTES.includes(cached.palette) ? cached.palette : 'nebula')
  setData(root, 'theme', cached.theme === 'light' || cached.theme === 'dark' ? cached.theme : prefersDark ? 'dark' : 'light')
  setData(root, 'material', cached.material === 'glass' || cached.material === 'faux' ? cached.material : 'colorful')
  setVar(root, '--ui-scale', String(clampScale(cached.uiScale ?? 1)))
  setVar(root, '--glass-scrim', String(clamp01(cached.glassScrim ?? 0.45, 0.45)))
}

// Media queries as external stores (one listener set per query, shared by all hooks).

const mediaStores = new Map<string, { subscribe: (cb: () => void) => () => void; get: () => boolean }>()

function mediaStore(query: string) {
  let store = mediaStores.get(query)
  if (!store) {
    const mql = matchMedia(query)
    store = {
      subscribe: (cb) => {
        mql.addEventListener('change', cb)
        return () => mql.removeEventListener('change', cb)
      },
      get: () => mql.matches
    }
    mediaStores.set(query, store)
  }
  return store
}

/** Subscribes to a CSS media query. */
export function useMediaQuery(query: string): boolean {
  const s = mediaStore(query)
  return useSyncExternalStore(s.subscribe, s.get, s.get)
}

const currentDpr = (): 1 | 2 => (window.devicePixelRatio >= 1.5 ? 2 : 1)

function subscribeDpr(cb: () => void): () => void {
  // a DPR change (moving to another monitor, OS scaling) always comes with a resize
  window.addEventListener('resize', cb)
  return () => window.removeEventListener('resize', cb)
}

/** True while the document is hidden (minimized window, other virtual desktop). */
export function useDocumentHidden(): boolean {
  return useSyncExternalStore(
    (cb) => {
      document.addEventListener('visibilitychange', cb)
      return () => document.removeEventListener('visibilitychange', cb)
    },
    () => document.hidden,
    () => false
  )
}

/** Resolves the effective appearance from the store and the OS. Does not touch the DOM. */
export function useResolvedAppearance(): ResolvedAppearance {
  const appearance = useApp((s) => s.settings?.appearance)
  const ws = useApp((s) => s.windowState)
  const prefersDark = useMediaQuery('(prefers-color-scheme: dark)')
  const prefersReducedMotion = useMediaQuery('(prefers-reduced-motion: reduce)')
  const prefersReducedTransparency = useMediaQuery('(prefers-reduced-transparency: reduce)')
  const dpr = useSyncExternalStore(subscribeDpr, currentDpr, currentDpr)
  return useMemo(
    () => resolveAppearance(appearance, ws, { prefersDark, prefersReducedMotion, prefersReducedTransparency, dpr }),
    [appearance, ws, prefersDark, prefersReducedMotion, prefersReducedTransparency, dpr]
  )
}

/** Resolves and applies the appearance to <html>. Call once, at the app root. */
export function useAppearance(): ResolvedAppearance {
  const r = useResolvedAppearance()
  useLayoutEffect(() => applyAppearance(r), [r])
  return r
}
