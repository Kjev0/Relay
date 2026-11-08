import type { ComponentPropsWithRef, ReactNode } from 'react'
import type { LucideIcon } from 'lucide-react'
import { ariaKeyshortcuts } from '../../lib/useHotkeys'
import { Spinner } from './Spinner'
import { Tooltip } from './Tooltip'
import { cx, type Placement } from './utils'

export type ButtonVariant = 'primary' | 'secondary' | 'ghost' | 'danger'
export type ButtonSize = 'sm' | 'md'

export interface ButtonProps extends ComponentPropsWithRef<'button'> {
  /** primary = accent fill (one per view), secondary = quiet fill, ghost = text only, danger = destructive fill. */
  variant?: ButtonVariant
  /** sm = 24px, md = 28px (default). */
  size?: ButtonSize
  /** Leading icon. */
  icon?: LucideIcon
  /** Trailing icon (e.g. ChevronDown for a menu button). */
  iconEnd?: LucideIcon
  /** Shows a spinner in place of the leading icon and blocks clicks. */
  loading?: boolean
  /** Stretch to the container width. */
  block?: boolean
  children?: ReactNode
}

/** Text button. Defaults to type="button" so it never submits a form by accident. */
export function Button({
  variant = 'secondary',
  size = 'md',
  icon: Icon,
  iconEnd: IconEnd,
  loading = false,
  block = false,
  className,
  children,
  disabled,
  type = 'button',
  ...rest
}: ButtonProps) {
  const iconSize = size === 'sm' ? 14 : 16
  return (
    <button
      type={type}
      className={cx('btn', `btn--${variant}`, `btn--${size}`, block && 'btn--block', className)}
      disabled={disabled || loading}
      aria-busy={loading || undefined}
      {...rest}
    >
      {loading ? <Spinner size={iconSize} /> : Icon && <Icon size={iconSize} aria-hidden />}
      {children != null && <span className="btn__label">{children}</span>}
      {IconEnd && <IconEnd size={iconSize} aria-hidden className="btn__end" />}
    </button>
  )
}

export interface IconButtonProps extends Omit<ComponentPropsWithRef<'button'>, 'children'> {
  icon: LucideIcon
  /** Accessible name (aria-label). Also the tooltip text unless `tooltip` overrides it. */
  label: string
  /** Tooltip text, or false for none. Default: the label. */
  tooltip?: string | false
  tooltipPlacement?: Placement
  /** Shortcut combo shown in the tooltip and exposed as aria-keyshortcuts, e.g. "Mod+B". */
  shortcut?: string
  /** sm = 24px, md = 28px (default). */
  size?: ButtonSize
  variant?: 'ghost' | 'secondary' | 'primary' | 'danger'
  /** Toggle state; sets aria-pressed and the active look. */
  active?: boolean
  /** Small count shown on the corner (e.g. folders attached). */
  badge?: number
}

/** Square icon-only button with a required accessible label and an optional tooltip. */
export function IconButton({
  icon: Icon,
  label,
  tooltip,
  tooltipPlacement = 'top',
  shortcut,
  size = 'md',
  variant = 'ghost',
  active,
  badge,
  className,
  type = 'button',
  ...rest
}: IconButtonProps) {
  const button = (
    <button
      type={type}
      aria-label={label}
      aria-pressed={active}
      aria-keyshortcuts={shortcut ? ariaKeyshortcuts(shortcut) : undefined}
      className={cx('icon-btn', `icon-btn--${variant}`, `icon-btn--${size}`, active && 'is-active', className)}
      {...rest}
    >
      <Icon size={size === 'sm' ? 14 : 16} aria-hidden />
      {badge !== undefined && badge > 0 && (
        <span className="icon-btn__badge num" aria-hidden>
          {badge > 99 ? '99+' : badge}
        </span>
      )}
    </button>
  )
  if (tooltip === false) return button
  return (
    <Tooltip content={tooltip ?? label} shortcut={shortcut} placement={tooltipPlacement} describe={!!tooltip && tooltip !== label}>
      {button}
    </Tooltip>
  )
}
