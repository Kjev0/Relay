import { createContext, useContext, useEffect, useRef, type KeyboardEvent, type ReactNode, type RefObject } from 'react'
import { Check, type LucideIcon } from 'lucide-react'
import { formatCombo } from '../../lib/useHotkeys'
import { Popover } from './Popover'
import { cx, focusEl, type Align, type Placement } from './utils'

const MenuContext = createContext<{ close: () => void }>({ close: () => {} })

export interface MenuProps {
  open: boolean
  onClose: () => void
  anchorRef: RefObject<HTMLElement | null>
  placement?: Placement
  align?: Align
  'aria-label': string
  className?: string
  /** MenuItem, MenuSeparator and MenuLabel elements. */
  children: ReactNode
}

const ITEM = '[role^="menuitem"]:not([aria-disabled="true"])'

/**
 * Popover menu with roving focus: ArrowUp/ArrowDown/Home/End move, Enter/Space activate,
 * typing a letter jumps to the next item starting with it, Tab and Escape close.
 *
 *   const m = usePopoverState()
 *   <IconButton ref={m.anchorRef} icon={Ellipsis} label="Chat actions" onClick={m.toggle} aria-haspopup="menu" aria-expanded={m.open} />
 *   <Menu open={m.open} onClose={m.close} anchorRef={m.anchorRef} aria-label="Chat actions">
 *     <MenuItem icon={Pin} onSelect={pin}>Pin</MenuItem>
 *     <MenuSeparator />
 *     <MenuItem icon={Trash2} danger onSelect={remove}>Delete chat</MenuItem>
 *   </Menu>
 */
export function Menu({ open, onClose, anchorRef, placement = 'bottom', align = 'start', className, children, ...aria }: MenuProps) {
  const listRef = useRef<HTMLDivElement>(null)

  // focus the first enabled item when the menu opens
  useEffect(() => {
    if (open) focusEl(listRef.current?.querySelector<HTMLElement>(ITEM))
  }, [open])

  const items = () => Array.from(listRef.current?.querySelectorAll<HTMLElement>(ITEM) ?? [])

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const list = items()
    if (list.length === 0) return
    const i = list.indexOf(document.activeElement as HTMLElement)
    let next: HTMLElement | undefined
    if (e.key === 'ArrowDown') next = list[(i + 1) % list.length]
    else if (e.key === 'ArrowUp') next = list[(i - 1 + list.length) % list.length]
    else if (e.key === 'Home') next = list[0]
    else if (e.key === 'End') next = list[list.length - 1]
    else if (e.key === 'Tab') {
      e.preventDefault()
      onClose()
      return
    } else if (e.key.length === 1 && /\S/.test(e.key) && !e.ctrlKey && !e.metaKey && !e.altKey) {
      const ch = e.key.toLowerCase()
      const ordered = [...list.slice(i + 1), ...list.slice(0, i + 1)]
      next = ordered.find((el) => el.textContent?.trim().toLowerCase().startsWith(ch))
    }
    if (next) {
      e.preventDefault()
      focusEl(next)
    }
  }

  return (
    <Popover
      open={open}
      onClose={onClose}
      anchorRef={anchorRef}
      placement={placement}
      align={align}
      role="menu"
      initialFocus="none"
      aria-label={aria['aria-label']}
      className={cx('menu', className)}
    >
      <MenuContext.Provider value={{ close: onClose }}>
        <div ref={listRef} className="menu__list" onKeyDown={onKeyDown}>
          {children}
        </div>
      </MenuContext.Provider>
    </Popover>
  )
}

export interface MenuItemProps {
  onSelect?: () => void
  icon?: LucideIcon
  /** Right-aligned shortcut combo, e.g. "Mod+Shift+S". */
  shortcut?: string
  /** Right-aligned hint text (e.g. a context size). Ignored when shortcut is set. */
  hint?: ReactNode
  /** Second line in text-3. */
  description?: ReactNode
  /** Makes this a checkable item (role menuitemradio when `radio`, otherwise menuitemcheckbox). */
  checked?: boolean
  radio?: boolean
  danger?: boolean
  disabled?: boolean
  /** Keep the menu open after selecting (for checkable items). */
  keepOpen?: boolean
  children: ReactNode
}

/** One menu row, 28px tall. Selecting closes the menu unless keepOpen. */
export function MenuItem({
  onSelect,
  icon: Icon,
  shortcut,
  hint,
  description,
  checked,
  radio,
  danger,
  disabled,
  keepOpen,
  children
}: MenuItemProps) {
  const { close } = useContext(MenuContext)
  const checkable = checked !== undefined
  const role = checkable ? (radio ? 'menuitemradio' : 'menuitemcheckbox') : 'menuitem'
  return (
    <button
      type="button"
      role={role}
      tabIndex={-1}
      aria-checked={checkable ? checked : undefined}
      aria-disabled={disabled || undefined}
      className={cx('menu-item', danger && 'menu-item--danger', description != null && 'menu-item--two-line')}
      onClick={() => {
        if (disabled) return
        onSelect?.()
        if (!keepOpen) close()
      }}
    >
      <span className="menu-item__icon" aria-hidden>
        {checkable ? checked && <Check size={16} /> : Icon && <Icon size={16} />}
      </span>
      <span className="menu-item__text">
        <span className="menu-item__label truncate">{children}</span>
        {description != null && <span className="menu-item__desc truncate">{description}</span>}
      </span>
      {shortcut ? (
        <kbd className="menu-item__hint">{formatCombo(shortcut)}</kbd>
      ) : (
        hint != null && <span className="menu-item__hint">{hint}</span>
      )}
    </button>
  )
}

/** Thin divider between menu groups. */
export function MenuSeparator() {
  return <div role="separator" className="menu-sep" />
}

/** Non-interactive group heading inside a menu (sentence case, not all caps). */
export function MenuLabel({ children }: { children: ReactNode }) {
  return (
    <div className="menu-label t-label" role="presentation">
      {children}
    </div>
  )
}
