import { useEffect, useRef, useState, type KeyboardEvent, type ReactNode, type Ref } from 'react'
import { Check, ChevronDown, type LucideIcon } from 'lucide-react'
import { Popover } from './Popover'
import { cx, mergeRefs, nextId, type Align, type Placement } from './utils'

export interface SelectOption<T extends string = string> {
  value: T
  label: string
  /** Second line in text-3 (e.g. "200k context"). */
  description?: string
  icon?: LucideIcon
  disabled?: boolean
  /** Options sharing a group are listed under a small heading, in the order given. */
  group?: string
  /** Render the label in the mono face (model ids, paths). */
  mono?: boolean
}

export interface SelectProps<T extends string = string> {
  value: T | null | undefined
  onChange: (value: T) => void
  options: SelectOption<T>[]
  /** Shown when nothing is selected. */
  placeholder?: string
  'aria-label'?: string
  /** Id for an external <label htmlFor>. */
  id?: string
  /** sm = 24px, md = 28px (default). */
  size?: 'sm' | 'md'
  /** field = bordered input look (settings forms); ghost = borderless trigger (composer pickers). */
  variant?: 'field' | 'ghost'
  placement?: Placement
  align?: Align
  disabled?: boolean
  className?: string
  /** Minimum width of the option list in px (it is never narrower than the trigger). */
  menuWidth?: number
  /** Custom trigger content; defaults to the selected option's icon and label. */
  renderValue?: (option: SelectOption<T> | undefined) => ReactNode
  ref?: Ref<HTMLButtonElement>
}

/**
 * Listbox select with a styled popup: arrow keys, Home/End, type-to-find, Enter/Space to pick,
 * Escape/Tab to close. Uses aria-activedescendant so focus stays on the list while moving.
 */
export function Select<T extends string = string>({
  value,
  onChange,
  options,
  placeholder = 'Select',
  id,
  size = 'md',
  variant = 'field',
  placement = 'bottom',
  align = 'start',
  disabled,
  className,
  menuWidth,
  renderValue,
  ref,
  ...aria
}: SelectProps<T>) {
  const [open, setOpen] = useState(false)
  const anchorRef = useRef<HTMLButtonElement>(null)
  const ids = useRef<string>('')
  if (!ids.current) ids.current = nextId('select')
  const selected = options.find((o) => o.value === value)

  const openList = () => {
    if (!disabled) setOpen(true)
  }

  const onTriggerKey = (e: KeyboardEvent<HTMLButtonElement>) => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault()
      openList()
    }
  }

  return (
    <>
      <button
        ref={mergeRefs(anchorRef, ref)}
        id={id}
        type="button"
        disabled={disabled}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={open ? ids.current : undefined}
        aria-label={aria['aria-label']}
        className={cx('select', `select--${variant}`, `select--${size}`, open && 'is-open', className)}
        onClick={() => (open ? setOpen(false) : openList())}
        onKeyDown={onTriggerKey}
      >
        <span className="select__value">
          {renderValue ? (
            renderValue(selected)
          ) : selected ? (
            <>
              {selected.icon && <selected.icon size={size === 'sm' ? 14 : 16} aria-hidden />}
              <span className={cx('truncate', selected.mono && 'mono-id')}>{selected.label}</span>
            </>
          ) : (
            <span className="select__placeholder truncate">{placeholder}</span>
          )}
        </span>
        <ChevronDown size={14} aria-hidden className="select__chevron" />
      </button>
      <Popover
        open={open}
        onClose={() => setOpen(false)}
        anchorRef={anchorRef}
        placement={placement}
        align={align}
        matchAnchorWidth
        role="presentation"
        minWidth={menuWidth}
        className="select-pop"
      >
        <SelectList
          id={ids.current}
          options={options}
          value={value}
          label={aria['aria-label']}
          onPick={(v) => {
            setOpen(false)
            if (v !== value) onChange(v)
          }}
          onClose={() => setOpen(false)}
        />
      </Popover>
    </>
  )
}

function SelectList<T extends string>({
  id,
  options,
  value,
  label,
  onPick,
  onClose
}: {
  id: string
  options: SelectOption<T>[]
  value: T | null | undefined
  label?: string
  onPick: (v: T) => void
  onClose: () => void
}) {
  const enabled = options.filter((o) => !o.disabled)
  const [active, setActive] = useState<T | undefined>(() => (options.find((o) => o.value === value && !o.disabled) ?? enabled[0])?.value)
  const listRef = useRef<HTMLDivElement>(null)
  const typed = useRef({ text: '', at: 0 })
  const optionId = (v: string) => `${id}-${v.replace(/[^a-zA-Z0-9_-]/g, '_')}`

  useEffect(() => {
    if (active === undefined) return
    document.getElementById(optionId(active))?.scrollIntoView({ block: 'nearest' })
  }, [active])

  const move = (delta: number) => {
    if (enabled.length === 0) return
    const i = enabled.findIndex((o) => o.value === active)
    const next = enabled[Math.min(enabled.length - 1, Math.max(0, i + delta))]
    if (next) setActive(next.value)
  }

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key === 'ArrowDown') move(1)
    else if (e.key === 'ArrowUp') move(-1)
    else if (e.key === 'Home') setActive(enabled[0]?.value)
    else if (e.key === 'End') setActive(enabled[enabled.length - 1]?.value)
    else if (e.key === 'PageDown') move(8)
    else if (e.key === 'PageUp') move(-8)
    else if (e.key === 'Enter' || e.key === ' ') {
      if (active !== undefined) onPick(active)
    } else if (e.key === 'Tab') onClose()
    else if (e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) {
      const now = Date.now()
      typed.current = { text: (now - typed.current.at < 700 ? typed.current.text : '') + e.key.toLowerCase(), at: now }
      const hit = enabled.find((o) => o.label.toLowerCase().startsWith(typed.current.text))
      if (hit) setActive(hit.value)
    } else return
    if (e.key !== 'Tab') e.preventDefault()
  }

  let lastGroup: string | undefined
  return (
    <div
      ref={listRef}
      id={id}
      role="listbox"
      tabIndex={0}
      aria-label={label}
      aria-activedescendant={active !== undefined ? optionId(active) : undefined}
      className="select-list"
      onKeyDown={onKeyDown}
    >
      {options.length === 0 && <div className="select-empty t-meta">Nothing to choose yet</div>}
      {options.map((o) => {
        const heading = o.group && o.group !== lastGroup ? o.group : null
        lastGroup = o.group
        const isSelected = o.value === value
        return (
          <div key={o.value} role="presentation">
            {heading && (
              <div className="menu-label t-label" role="presentation">
                {heading}
              </div>
            )}
            <div
              id={optionId(o.value)}
              role="option"
              aria-selected={isSelected}
              aria-disabled={o.disabled || undefined}
              className={cx('select-option', o.value === active && 'is-active', o.description && 'select-option--two-line')}
              onPointerMove={() => !o.disabled && o.value !== active && setActive(o.value)}
              onClick={() => !o.disabled && onPick(o.value)}
            >
              <span className="select-option__icon" aria-hidden>
                {o.icon && <o.icon size={16} />}
              </span>
              <span className="select-option__text">
                <span className={cx('truncate', o.mono && 'mono-id')}>{o.label}</span>
                {o.description && <span className="select-option__desc truncate">{o.description}</span>}
              </span>
              <span className="select-option__check" aria-hidden>
                {isSelected && <Check size={16} />}
              </span>
            </div>
          </div>
        )
      })}
    </div>
  )
}
