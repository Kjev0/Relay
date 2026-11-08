import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type FocusEvent,
  type ReactNode,
  type RefObject
} from 'react'
import { createPortal } from 'react-dom'
import { isInsideUpperLayer, useLayer } from './layers'
import { computePosition, cx, focusEl, tabbables, type Align, type Placement } from './utils'

export interface PopoverProps {
  open: boolean
  /** Called on Escape, outside pointerdown, or focus leaving the popover. */
  onClose: () => void
  /** Element the popover is placed against. Clicks on it don't count as "outside" (so it can toggle). */
  anchorRef: RefObject<HTMLElement | null>
  placement?: Placement
  align?: Align
  /** Gap between anchor and popover in px. Default 6. */
  offset?: number
  /** Make the popover at least as wide as the anchor (selects). */
  matchAnchorWidth?: boolean
  /** Minimum width in px (combined with matchAnchorWidth, the larger wins). */
  minWidth?: number
  /** ARIA role of the surface. Default 'dialog'; 'presentation' when a child carries the role (Select). */
  role?: 'dialog' | 'menu' | 'listbox' | 'region' | 'presentation'
  'aria-label'?: string
  'aria-labelledby'?: string
  id?: string
  /** Where focus goes on open: the first tabbable child (default), the surface itself, or nowhere. */
  initialFocus?: 'first' | 'container' | 'none'
  /** Return focus to the anchor when closing. Default true. */
  restoreFocus?: boolean
  className?: string
  style?: CSSProperties
  children: ReactNode
}

/**
 * Anchored floating surface (L3 glass), portaled to <body> so its blur sees the real page.
 * Closes on outside pointerdown and Escape (only the topmost layer reacts), flips when it doesn't fit,
 * follows the anchor on resize/scroll, and exposes the available height as --popover-max-h.
 *
 *   const pop = usePopoverState()
 *   <Button ref={pop.anchorRef} onClick={pop.toggle} aria-expanded={pop.open}>Folders</Button>
 *   <Popover open={pop.open} onClose={pop.close} anchorRef={pop.anchorRef} placement="top">...</Popover>
 */
export function Popover(props: PopoverProps) {
  if (!props.open) return null
  return <PopoverSurface {...props} />
}

function PopoverSurface({
  onClose,
  anchorRef,
  placement = 'bottom',
  align = 'start',
  offset = 6,
  matchAnchorWidth = false,
  minWidth,
  role = 'dialog',
  initialFocus = 'first',
  restoreFocus = true,
  className,
  style,
  children,
  id,
  'aria-label': ariaLabel,
  'aria-labelledby': ariaLabelledby
}: PopoverProps) {
  const ref = useRef<HTMLDivElement>(null)
  const [side, setSide] = useState<Placement>(placement)
  const onCloseRef = useRef(onClose)
  useLayoutEffect(() => {
    onCloseRef.current = onClose
  })
  const close = useCallback(() => onCloseRef.current(), [])
  const layerId = useLayer(true, () => ref.current, close)

  const place = useCallback(() => {
    const el = ref.current
    const anchor = anchorRef.current
    if (!el || !anchor) return
    const rect = anchor.getBoundingClientRect()
    const minW = Math.max(minWidth ?? 0, matchAnchorWidth ? anchor.offsetWidth : 0)
    if (minW > 0) el.style.minWidth = `${minW}px`
    el.style.removeProperty('--popover-max-h')
    let pos = computePosition(rect, el, placement, align, offset)
    if (pos.placement === 'top' || pos.placement === 'bottom') {
      el.style.setProperty('--popover-max-h', `${Math.floor(pos.maxMain)}px`)
      pos = computePosition(rect, el, pos.placement, align, offset)
    }
    el.style.left = `${Math.round(pos.left)}px`
    el.style.top = `${Math.round(pos.top)}px`
    setSide(pos.placement)
  }, [anchorRef, placement, align, offset, matchAnchorWidth, minWidth])

  useLayoutEffect(() => {
    place()
  }, [place])

  // Follow the anchor and our own size changes.
  useEffect(() => {
    let raf = 0
    const schedule = () => {
      cancelAnimationFrame(raf)
      raf = requestAnimationFrame(place)
    }
    const ro = new ResizeObserver(schedule)
    if (ref.current) ro.observe(ref.current)
    if (anchorRef.current) ro.observe(anchorRef.current)
    window.addEventListener('resize', schedule)
    document.addEventListener('scroll', schedule, true)
    return () => {
      cancelAnimationFrame(raf)
      ro.disconnect()
      window.removeEventListener('resize', schedule)
      document.removeEventListener('scroll', schedule, true)
    }
  }, [anchorRef, place])

  // Outside pointerdown closes, unless it lands on the anchor or on a layer stacked above this one.
  useEffect(() => {
    const onPointerDown = (e: PointerEvent) => {
      const t = e.target as Node
      if (ref.current?.contains(t) || anchorRef.current?.contains(t)) return
      if (isInsideUpperLayer(layerId.current, t)) return
      close()
    }
    document.addEventListener('pointerdown', onPointerDown, true)
    return () => document.removeEventListener('pointerdown', onPointerDown, true)
  }, [anchorRef, close, layerId])

  // Initial focus, and focus restore on close.
  useEffect(() => {
    const el = ref.current
    const anchor = anchorRef.current
    if (el) {
      if (initialFocus === 'container') focusEl(el)
      else if (initialFocus === 'first') focusEl(tabbables(el)[0] ?? el)
    }
    return () => {
      if (!restoreFocus || !anchor) return
      // Still in the DOM means this is not a real close (StrictMode's simulated unmount, or a
      // dependency change); moving focus here would pull it out of a menu that just focused an item.
      if (el?.isConnected) return
      const active = document.activeElement
      if (!active || active === document.body || el?.contains(active)) focusEl(anchor)
    }
  }, [anchorRef, initialFocus, restoreFocus])

  const onBlur = (e: FocusEvent<HTMLDivElement>) => {
    const next = e.relatedTarget as Node | null
    if (!next) return
    if (ref.current?.contains(next) || anchorRef.current?.contains(next)) return
    if (isInsideUpperLayer(layerId.current, next)) return
    close()
  }

  return createPortal(
    <div
      ref={ref}
      id={id}
      role={role}
      aria-label={ariaLabel}
      aria-labelledby={ariaLabelledby}
      tabIndex={-1}
      data-placement={side}
      className={cx('popover glass glass--3 anim-pop', className)}
      style={style}
      onBlur={onBlur}
    >
      {children}
    </div>,
    document.body
  )
}

/** Open state + anchor ref for a popover, menu or select trigger. */
export function usePopoverState<T extends HTMLElement = HTMLButtonElement>(initial = false) {
  const [open, setOpen] = useState(initial)
  const anchorRef = useRef<T>(null)
  const toggle = useCallback(() => setOpen((o) => !o), [])
  const close = useCallback(() => setOpen(false), [])
  return { open, setOpen, toggle, close, anchorRef }
}
