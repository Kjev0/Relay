// Keyboard shortcuts.
//
//   useHotkeys([
//     { combo: 'Mod+N', handler: () => newChat() },
//     { combo: 'Escape', handler: stop, allowInInputs: true },
//   ])
//
// Combos are "+"-separated: modifiers (Mod, Ctrl, Meta/Cmd, Alt/Option, Shift) then one key.
// "Mod" is Cmd on macOS and Ctrl elsewhere. Keys are KeyboardEvent.key values compared case-insensitively
// ("N", ",", "Escape", "Enter", "ArrowUp", "/"); letters and digits also match by physical key so
// layouts that remap characters under Alt still work.

import { useEffect, useLayoutEffect, useRef } from 'react'
import { hasOpenLayers } from '../components/ui/layers'

export interface Hotkey {
  combo: string
  handler: (e: KeyboardEvent) => void
  /** Fire even while typing in an input, textarea or contenteditable. Default: only if the combo has Mod/Ctrl/Meta/Alt. */
  allowInInputs?: boolean
  /** Fire while a dialog, popover or menu is open. Default false (layers own the keyboard). */
  allowInLayers?: boolean
  /** Default true. */
  preventDefault?: boolean
  enabled?: boolean
}

export const isMac = (): boolean =>
  (window.prism?.platform ?? (navigator.platform.toLowerCase().includes('mac') ? 'darwin' : 'other')) === 'darwin'

interface ParsedCombo {
  key: string
  ctrl: boolean
  meta: boolean
  alt: boolean
  shift: boolean
}

const cache = new Map<string, ParsedCombo>()

export function parseCombo(combo: string): ParsedCombo {
  const hit = cache.get(combo)
  if (hit) return hit
  // "Mod++" means Mod and the plus key
  const parts = combo.endsWith('++') ? [...combo.slice(0, -2).split('+'), '+'] : combo.split('+')
  const out: ParsedCombo = { key: '', ctrl: false, meta: false, alt: false, shift: false }
  const mac = isMac()
  for (const raw of parts) {
    const p = raw.trim().toLowerCase()
    if (p === 'mod') {
      if (mac) out.meta = true
      else out.ctrl = true
    } else if (p === 'ctrl' || p === 'control') out.ctrl = true
    else if (p === 'meta' || p === 'cmd' || p === 'command') out.meta = true
    else if (p === 'alt' || p === 'option') out.alt = true
    else if (p === 'shift') out.shift = true
    else out.key = p === 'esc' ? 'escape' : p === 'space' ? ' ' : p
  }
  cache.set(combo, out)
  return out
}

function codeFor(key: string): string | null {
  if (/^[a-z]$/.test(key)) return `Key${key.toUpperCase()}`
  if (/^[0-9]$/.test(key)) return `Digit${key}`
  if (key === ',') return 'Comma'
  if (key === '.') return 'Period'
  if (key === '/') return 'Slash'
  return null
}

/** True when the event matches the combo exactly (no extra modifiers). */
export function matchesCombo(e: KeyboardEvent, combo: string): boolean {
  const c = parseCombo(combo)
  if (e.ctrlKey !== c.ctrl || e.metaKey !== c.meta || e.altKey !== c.alt) return false
  const key = e.key.toLowerCase()
  // Shift is implied by shifted characters such as "?" so only enforce it for letters and named keys
  const shiftMatters = c.shift || /^[a-z0-9]$/.test(c.key) || c.key.length > 1
  if (shiftMatters && e.shiftKey !== c.shift) return false
  return key === c.key || e.code === codeFor(c.key)
}

/** True for inputs, textareas, selects and contenteditable elements. */
export function isTypingTarget(el: EventTarget | null): boolean {
  if (!(el instanceof HTMLElement)) return false
  if (el.isContentEditable) return true
  if (el instanceof HTMLTextAreaElement || el instanceof HTMLSelectElement) return true
  if (el instanceof HTMLInputElement) {
    return !['button', 'checkbox', 'radio', 'range', 'submit', 'reset', 'color', 'file'].includes(el.type)
  }
  return false
}

/** Display form of a combo: "Ctrl+Shift+S" on Windows/Linux, "⌘⇧S" on macOS. */
export function formatCombo(combo: string): string {
  const c = parseCombo(combo)
  const mac = isMac()
  const names: Record<string, string> = {
    escape: 'Esc',
    enter: mac ? '↩' : 'Enter',
    ' ': 'Space',
    arrowup: '↑',
    arrowdown: '↓',
    arrowleft: '←',
    arrowright: '→',
    backspace: mac ? '⌫' : 'Backspace',
    delete: 'Del',
    tab: 'Tab'
  }
  const key = names[c.key] ?? (c.key.length === 1 ? c.key.toUpperCase() : c.key[0]!.toUpperCase() + c.key.slice(1))
  if (mac) {
    return `${c.ctrl ? '⌃' : ''}${c.alt ? '⌥' : ''}${c.shift ? '⇧' : ''}${c.meta ? '⌘' : ''}${key}`
  }
  return [c.ctrl && 'Ctrl', c.meta && 'Win', c.alt && 'Alt', c.shift && 'Shift', key].filter(Boolean).join('+')
}

/** aria-keyshortcuts value for a combo, e.g. "Control+Shift+S". */
export function ariaKeyshortcuts(combo: string): string {
  const c = parseCombo(combo)
  const key = c.key === ' ' ? 'Space' : c.key.length === 1 ? c.key.toUpperCase() : c.key[0]!.toUpperCase() + c.key.slice(1)
  return [c.ctrl && 'Control', c.meta && 'Meta', c.alt && 'Alt', c.shift && 'Shift', key].filter(Boolean).join('+')
}

/**
 * Registers window-level shortcuts for the lifetime of the component. The list may change every render;
 * the listener reads the latest one. Events already handled (defaultPrevented) or mid-IME are ignored.
 */
export function useHotkeys(hotkeys: Hotkey[]): void {
  const ref = useRef(hotkeys)
  useLayoutEffect(() => {
    ref.current = hotkeys
  })

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing || e.repeat) return
      const typing = isTypingTarget(e.target)
      const layered = hasOpenLayers()
      for (const h of ref.current) {
        if (h.enabled === false || !matchesCombo(e, h.combo)) continue
        const c = parseCombo(h.combo)
        const hasCommandModifier = c.ctrl || c.meta || c.alt
        if (typing && !(h.allowInInputs ?? hasCommandModifier)) continue
        if (layered && !h.allowInLayers) continue
        if (h.preventDefault !== false) e.preventDefault()
        h.handler(e)
        return
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [])
}
