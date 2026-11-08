// Stack of open overlay layers (dialogs, popovers, menus, selects). The topmost layer owns Escape,
// and a pointerdown inside any layer above another one is not "outside" for the lower layer, so a
// Select inside a popover inside a dialog closes one level at a time.

import { useEffect, useLayoutEffect, useRef, type RefObject } from 'react'

interface Layer {
  id: number
  getElement: () => HTMLElement | null
  onEscape?: () => void
  modal: boolean
}

const stack: Layer[] = []
let seq = 0
let listening = false

function onKeyDown(e: KeyboardEvent): void {
  if (e.key !== 'Escape' || e.isComposing || stack.length === 0) return
  const top = stack[stack.length - 1]!
  if (!top.onEscape) return
  e.preventDefault()
  e.stopPropagation()
  top.onEscape()
}

function ensureListener(): void {
  if (listening) return
  listening = true
  // capture phase, so Escape reaches the top layer before inputs or global hotkeys
  document.addEventListener('keydown', onKeyDown, true)
}

export function pushLayer(layer: Omit<Layer, 'id'>): { id: number; remove: () => void } {
  ensureListener()
  const id = ++seq
  stack.push({ ...layer, id })
  return {
    id,
    remove: () => {
      const i = stack.findIndex((l) => l.id === id)
      if (i !== -1) stack.splice(i, 1)
    }
  }
}

/** True while any dialog, popover, menu or select is open. */
export function hasOpenLayers(): boolean {
  return stack.length > 0
}

/** True while a modal dialog is open. */
export function hasModalLayer(): boolean {
  return stack.some((l) => l.modal)
}

/** True when target is inside a layer stacked above the given one. */
export function isInsideUpperLayer(id: number, target: Node): boolean {
  const i = stack.findIndex((l) => l.id === id)
  if (i === -1) return false
  for (let j = i + 1; j < stack.length; j++) {
    if (stack[j]!.getElement()?.contains(target)) return true
  }
  return false
}

/**
 * Registers an overlay while `active`. `onEscape` and the element getter may change between renders;
 * the latest ones are used. Returns the layer id (0 while inactive).
 */
export function useLayer(
  active: boolean,
  getElement: () => HTMLElement | null,
  onEscape?: () => void,
  modal = false
): RefObject<number> {
  const idRef = useRef(0)
  const latest = useRef({ getElement, onEscape })
  useLayoutEffect(() => {
    latest.current = { getElement, onEscape }
  })

  useEffect(() => {
    if (!active) return
    const layer = pushLayer({
      getElement: () => latest.current.getElement(),
      onEscape: () => latest.current.onEscape?.(),
      modal
    })
    idRef.current = layer.id
    return () => {
      layer.remove()
      idRef.current = 0
    }
  }, [active, modal])

  return idRef
}
