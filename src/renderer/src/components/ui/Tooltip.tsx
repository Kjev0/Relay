import {
  cloneElement,
  isValidElement,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type FocusEvent,
  type MouseEvent,
  type ReactElement,
  type ReactNode
} from 'react'
import { createPortal } from 'react-dom'
import { formatCombo } from '../../lib/useHotkeys'
import { computePosition, nextId, type Align, type Placement } from './utils'

export interface TooltipProps {
  /** Tooltip text. Keep it to a few words; it is not read as the accessible name. */
  content: ReactNode
  /** Optional shortcut shown after the text, e.g. "Mod+Shift+S". */
  shortcut?: string
  placement?: Placement
  align?: Align
  /** Hover delay in ms. Default 500 (0 once another tooltip was just visible). */
  delay?: number
  /** Link the tooltip with aria-describedby. Off when it repeats the trigger's aria-label. Default true. */
  describe?: boolean
  disabled?: boolean
  /** A single element that accepts mouse/focus handlers (a DOM element or a component that spreads props). */
  children: ReactElement
}

// once one tooltip has been shown, neighbours open instantly for a short while
let warmUntil = 0

/**
 * Small text label shown on hover (after a delay) or keyboard focus; hides on Escape, pointerdown or
 * leave. Portaled to <body>, positioned against the trigger, never interactive.
 */
export function Tooltip({
  content,
  shortcut,
  placement = 'top',
  align = 'center',
  delay = 500,
  describe = true,
  disabled = false,
  children
}: TooltipProps) {
  const [anchor, setAnchor] = useState<HTMLElement | null>(null)
  const timer = useRef(0)
  const idRef = useRef('')
  if (!idRef.current) idRef.current = nextId('tip')

  useEffect(() => () => window.clearTimeout(timer.current), [])

  useEffect(() => {
    if (!anchor) return
    const hide = () => setAnchor(null)
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') hide()
    }
    document.addEventListener('keydown', onKey, true)
    document.addEventListener('pointerdown', hide, true)
    window.addEventListener('blur', hide)
    return () => {
      warmUntil = Date.now() + 400
      document.removeEventListener('keydown', onKey, true)
      document.removeEventListener('pointerdown', hide, true)
      window.removeEventListener('blur', hide)
    }
  }, [anchor])

  if (!isValidElement(children)) return children
  if (disabled || content == null || content === '') return children

  type Handlers = {
    onMouseEnter?: (e: MouseEvent<HTMLElement>) => void
    onMouseLeave?: (e: MouseEvent<HTMLElement>) => void
    onFocus?: (e: FocusEvent<HTMLElement>) => void
    onBlur?: (e: FocusEvent<HTMLElement>) => void
    'aria-describedby'?: string
  }
  const child = children as ReactElement<Handlers>
  const own = child.props

  const show = (el: HTMLElement, wait: number) => {
    window.clearTimeout(timer.current)
    if (wait <= 0 || Date.now() < warmUntil) setAnchor(el)
    else timer.current = window.setTimeout(() => setAnchor(el), wait)
  }
  const hide = () => {
    window.clearTimeout(timer.current)
    setAnchor(null)
  }

  const describedBy = describe && anchor ? [own['aria-describedby'], idRef.current].filter(Boolean).join(' ') : own['aria-describedby']

  return (
    <>
      {cloneElement(child, {
        onMouseEnter: (e: MouseEvent<HTMLElement>) => {
          own.onMouseEnter?.(e)
          show(e.currentTarget, delay)
        },
        onMouseLeave: (e: MouseEvent<HTMLElement>) => {
          own.onMouseLeave?.(e)
          hide()
        },
        onFocus: (e: FocusEvent<HTMLElement>) => {
          own.onFocus?.(e)
          // keyboard focus only; a click focuses the button too and should not pop a tooltip
          if (e.currentTarget.matches(':focus-visible')) show(e.currentTarget, 0)
        },
        onBlur: (e: FocusEvent<HTMLElement>) => {
          own.onBlur?.(e)
          hide()
        },
        'aria-describedby': describedBy
      })}
      {anchor &&
        createPortal(
          <TooltipBubble id={idRef.current} anchor={anchor} placement={placement} align={align}>
            <span>{content}</span>
            {shortcut && <kbd className="tooltip__kbd">{formatCombo(shortcut)}</kbd>}
          </TooltipBubble>,
          document.body
        )}
    </>
  )
}

function TooltipBubble({
  id,
  anchor,
  placement,
  align,
  children
}: {
  id: string
  anchor: HTMLElement
  placement: Placement
  align: Align
  children: ReactNode
}) {
  const ref = useRef<HTMLDivElement>(null)
  const [side, setSide] = useState(placement)
  useLayoutEffect(() => {
    const el = ref.current
    if (!el || !anchor.isConnected) return
    const pos = computePosition(anchor.getBoundingClientRect(), el, placement, align, 6)
    el.style.left = `${Math.round(pos.left)}px`
    el.style.top = `${Math.round(pos.top)}px`
    setSide(pos.placement)
  }, [anchor, placement, align])
  return (
    <div ref={ref} id={id} role="tooltip" className="tooltip anim-pop" data-placement={side}>
      {children}
    </div>
  )
}
