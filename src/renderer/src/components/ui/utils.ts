// Helpers shared by the ui primitives: class joining, ref merging, focus queries and anchored
// positioning that is correct under the root CSS zoom (Settings > Text size).

import type { Ref, RefCallback } from 'react'

/** Joins truthy class names. */
export function cx(...parts: (string | false | null | undefined)[]): string {
  return parts.filter(Boolean).join(' ')
}

/** Combines several refs (callback or object) into one callback ref. */
export function mergeRefs<T>(...refs: (Ref<T> | undefined)[]): RefCallback<T> {
  return (node) => {
    for (const r of refs) {
      if (typeof r === 'function') r(node)
      else if (r) (r as { current: T | null }).current = node
    }
  }
}

let idSeq = 0
/** CSS-safe unique id (React's useId output needs escaping inside url(#...)). */
export function nextId(prefix = 'ui'): string {
  return `${prefix}-${++idSeq}`
}

const TABBABLE =
  'a[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"]), [contenteditable="true"]'

/** Visible, enabled, tabbable descendants in DOM order. */
export function tabbables(root: HTMLElement): HTMLElement[] {
  return Array.from(root.querySelectorAll<HTMLElement>(TABBABLE)).filter(
    (el) => !el.closest('[inert]') && el.getClientRects().length > 0
  )
}

/** Moves focus without scrolling the page. */
export function focusEl(el: HTMLElement | null | undefined): void {
  el?.focus({ preventScroll: true })
}

/** Effective CSS zoom of an element (the root carries --ui-scale as zoom). */
export function cssZoom(el: Element): number {
  const z = (el as Element & { currentCSSZoom?: number }).currentCSSZoom
  return typeof z === 'number' && z > 0 ? z : 1
}

export type Placement = 'top' | 'bottom' | 'left' | 'right'
export type Align = 'start' | 'center' | 'end'

export interface PositionResult {
  /** CSS px, ready for style.left/top on a position: fixed element. */
  left: number
  top: number
  placement: Placement
  /** CSS px of room along the main axis, for max-height/max-width. */
  maxMain: number
}

const MARGIN = 8

/**
 * Places a floating element next to an anchor rect, flipping to the opposite side when it doesn't fit
 * and clamping into the viewport. Rects are visual (getBoundingClientRect); the result is divided by
 * the floating element's zoom so it can be written to style directly.
 */
export function computePosition(
  anchor: DOMRect,
  floating: HTMLElement,
  placement: Placement,
  align: Align,
  offset: number
): PositionResult {
  const z = cssZoom(floating)
  const vw = window.innerWidth
  const vh = window.innerHeight
  const w = floating.offsetWidth * z
  const h = floating.offsetHeight * z
  const gap = offset * z

  const room = {
    top: anchor.top - gap - MARGIN,
    bottom: vh - anchor.bottom - gap - MARGIN,
    left: anchor.left - gap - MARGIN,
    right: vw - anchor.right - gap - MARGIN
  }
  const opposite: Record<Placement, Placement> = { top: 'bottom', bottom: 'top', left: 'right', right: 'left' }
  const vertical = placement === 'top' || placement === 'bottom'
  const need = vertical ? h : w
  let side = placement
  if (room[side] < need && room[opposite[side]] > room[side]) side = opposite[side]

  let x: number
  let y: number
  if (side === 'top' || side === 'bottom') {
    y = side === 'bottom' ? anchor.bottom + gap : anchor.top - gap - h
    x = align === 'start' ? anchor.left : align === 'end' ? anchor.right - w : anchor.left + anchor.width / 2 - w / 2
    x = Math.min(Math.max(x, MARGIN), vw - w - MARGIN)
    y = Math.min(Math.max(y, MARGIN), vh - h - MARGIN)
  } else {
    x = side === 'right' ? anchor.right + gap : anchor.left - gap - w
    y = align === 'start' ? anchor.top : align === 'end' ? anchor.bottom - h : anchor.top + anchor.height / 2 - h / 2
    y = Math.min(Math.max(y, MARGIN), vh - h - MARGIN)
    x = Math.min(Math.max(x, MARGIN), vw - w - MARGIN)
  }
  return { left: x / z, top: y / z, placement: side, maxMain: Math.max(80, room[side]) / z }
}
