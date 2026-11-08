import { useEffect, useLayoutEffect, useRef, type KeyboardEvent, type ReactNode, type RefObject } from 'react'
import { createPortal } from 'react-dom'
import { X } from 'lucide-react'
import { IconButton } from './Button'
import { useLayer } from './layers'
import { cx, focusEl, nextId, tabbables } from './utils'

export interface DialogProps {
  open: boolean
  onClose: () => void
  /** Heading in the display face (16px). Also the accessible name. */
  title: ReactNode
  /** One plain sentence under the title. */
  description?: ReactNode
  /** Footer content, usually right-aligned Buttons (the primary one last). */
  footer?: ReactNode
  /** Width in px. Default 560. Height follows content up to the window height minus 64px. */
  width?: number
  /** Fixed height (px or CSS length) for tabbed layouts such as Settings. */
  height?: number | string
  /** Element to focus on open. Default: the first tabbable control in the body. */
  initialFocusRef?: RefObject<HTMLElement | null>
  /** Close when the dim area around the dialog is pressed. Default true. */
  closeOnBackdrop?: boolean
  /** Hide the built-in header (title stays as aria-label). */
  hideHeader?: boolean
  className?: string
  bodyClassName?: string
  children?: ReactNode
}

let openModals = 0

/**
 * Modal dialog (L2 glass) portaled to <body>. While open, the app root is inert, Tab cycles inside the
 * dialog, Escape closes it (unless a popover above it is open), and focus returns to where it was.
 * Popovers, menus and selects opened from inside it stack above it.
 */
export function Dialog(props: DialogProps) {
  if (!props.open) return null
  return <DialogSurface {...props} />
}

function DialogSurface({
  onClose,
  title,
  description,
  footer,
  width = 560,
  height,
  initialFocusRef,
  closeOnBackdrop = true,
  hideHeader = false,
  className,
  bodyClassName,
  children
}: DialogProps) {
  const ref = useRef<HTMLDivElement>(null)
  const ids = useRef<{ title: string; desc: string } | null>(null)
  if (!ids.current) ids.current = { title: nextId('dlg-title'), desc: nextId('dlg-desc') }
  const onCloseRef = useRef(onClose)
  useLayoutEffect(() => {
    onCloseRef.current = onClose
  })
  useLayer(true, () => ref.current, () => onCloseRef.current(), true)

  // Make the app behind inert while any dialog is open, and restore focus afterwards.
  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null
    const root = document.getElementById('root')
    openModals++
    root?.setAttribute('inert', '')
    const el = ref.current
    if (el) focusEl(initialFocusRef?.current ?? tabbables(el).find((t) => !t.closest('.dialog__head')) ?? el)
    return () => {
      openModals--
      if (openModals === 0) root?.removeAttribute('inert')
      if (previous?.isConnected) focusEl(previous)
    }
  }, [initialFocusRef])

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key !== 'Tab' || !ref.current) return
    const list = tabbables(ref.current)
    if (list.length === 0) {
      e.preventDefault()
      return
    }
    const first = list[0]!
    const last = list[list.length - 1]!
    if (e.shiftKey && document.activeElement === first) {
      e.preventDefault()
      focusEl(last)
    } else if (!e.shiftKey && document.activeElement === last) {
      e.preventDefault()
      focusEl(first)
    }
  }

  const { title: titleId, desc: descId } = ids.current
  return createPortal(
    <div
      className="dialog-overlay"
      onPointerDown={(e) => {
        if (closeOnBackdrop && e.target === e.currentTarget) onCloseRef.current()
      }}
    >
      <div
        ref={ref}
        role="dialog"
        aria-modal="true"
        aria-labelledby={hideHeader ? undefined : titleId}
        aria-label={hideHeader && typeof title === 'string' ? title : undefined}
        aria-describedby={description ? descId : undefined}
        tabIndex={-1}
        className={cx('dialog glass glass--2 anim-pop', className)}
        style={{ width, height }}
        onKeyDown={onKeyDown}
      >
        {!hideHeader && (
          <header className="dialog__head">
            <div className="dialog__titles">
              <h2 id={titleId} className="dialog__title">
                {title}
              </h2>
              {description && (
                <p id={descId} className="dialog__desc">
                  {description}
                </p>
              )}
            </div>
            <IconButton icon={X} label="Close" tooltip={false} onClick={() => onCloseRef.current()} />
          </header>
        )}
        <div className={cx('dialog__body', bodyClassName)}>{children}</div>
        {footer && <footer className="dialog__foot">{footer}</footer>}
      </div>
    </div>,
    document.body
  )
}
