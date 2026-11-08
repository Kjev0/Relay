import { useRef, type KeyboardEvent } from 'react'
import type { LucideIcon } from 'lucide-react'
import { cx, focusEl } from './utils'

export interface SegmentedOption<T extends string = string> {
  value: T
  label: string
  icon?: LucideIcon
  /** Hide the text and show only the icon (label stays as the accessible name and tooltip). */
  iconOnly?: boolean
  disabled?: boolean
}

export interface SegmentedProps<T extends string = string> {
  value: T
  onChange: (value: T) => void
  options: SegmentedOption<T>[]
  'aria-label': string
  /** sm = 24px, md = 28px (default). */
  size?: 'sm' | 'md'
  /** Stretch segments to fill the width. */
  block?: boolean
  className?: string
}

/** Single-choice segmented control (radiogroup). Arrow keys move and select; one tab stop. */
export function Segmented<T extends string = string>({
  value,
  onChange,
  options,
  size = 'md',
  block,
  className,
  ...aria
}: SegmentedProps<T>) {
  const ref = useRef<HTMLDivElement>(null)

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const dir = e.key === 'ArrowRight' || e.key === 'ArrowDown' ? 1 : e.key === 'ArrowLeft' || e.key === 'ArrowUp' ? -1 : 0
    if (!dir) return
    e.preventDefault()
    const enabled = options.filter((o) => !o.disabled)
    const i = enabled.findIndex((o) => o.value === value)
    const next = enabled[(i + dir + enabled.length) % enabled.length]
    if (!next) return
    onChange(next.value)
    focusEl(ref.current?.querySelector<HTMLElement>(`[data-value="${CSS.escape(next.value)}"]`))
  }

  return (
    <div
      ref={ref}
      role="radiogroup"
      aria-label={aria['aria-label']}
      className={cx('segmented', `segmented--${size}`, block && 'segmented--block', className)}
      onKeyDown={onKeyDown}
    >
      {options.map((o) => {
        const on = o.value === value
        return (
          <button
            key={o.value}
            type="button"
            role="radio"
            aria-checked={on}
            aria-label={o.iconOnly ? o.label : undefined}
            title={o.iconOnly ? o.label : undefined}
            data-value={o.value}
            tabIndex={on ? 0 : -1}
            disabled={o.disabled}
            className={cx('segmented__item', on && 'is-on')}
            onClick={() => onChange(o.value)}
          >
            {o.icon && <o.icon size={size === 'sm' ? 14 : 16} aria-hidden />}
            {!o.iconOnly && <span>{o.label}</span>}
          </button>
        )
      })}
    </div>
  )
}
