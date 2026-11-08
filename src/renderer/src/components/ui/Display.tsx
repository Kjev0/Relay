// Small presentational primitives: Kbd, Badge, StatusDot, Chip, EmptyState, ScrollArea, Field, Separator.

import { useRef, type ComponentPropsWithRef, type ReactNode } from 'react'
import { X, type LucideIcon } from 'lucide-react'
import { formatCombo } from '../../lib/useHotkeys'
import { cx, nextId } from './utils'

export interface KbdProps {
  /** A combo such as "Mod+Shift+S" (formatted per platform), or pass children for literal text. */
  combo?: string
  children?: ReactNode
  className?: string
}

/** Keyboard key hint in the mono face, e.g. <Kbd combo="Mod+N" /> renders "Ctrl+N" or "⌘N". */
export function Kbd({ combo, children, className }: KbdProps) {
  return <kbd className={cx('kbd', className)}>{combo ? formatCombo(combo) : children}</kbd>
}

export type Tone = 'neutral' | 'accent' | 'success' | 'warning' | 'danger' | 'info'

export interface BadgeProps {
  tone?: Tone
  icon?: LucideIcon
  /** Mono text for counts and ids. */
  mono?: boolean
  title?: string
  className?: string
  children: ReactNode
}

/**
 * Small rectangular label (radius 6, 18px tall). Status tones must say what they mean in text;
 * color alone never carries the message.
 */
export function Badge({ tone = 'neutral', icon: Icon, mono, title, className, children }: BadgeProps) {
  return (
    <span className={cx('badge', `badge--${tone}`, mono && 'mono', className)} title={title}>
      {Icon && <Icon size={12} aria-hidden />}
      {children}
    </span>
  )
}

export interface StatusDotProps {
  tone?: Tone
  /** Slow pulse for "working" states (static under reduced motion). */
  pulse?: boolean
  /** Accessible text; without it the dot is decorative and the row must say the status elsewhere. */
  label?: string
  className?: string
}

/** 6px circular status indicator (the only circular shape in the system besides avatars). */
export function StatusDot({ tone = 'accent', pulse, label, className }: StatusDotProps) {
  return (
    <span
      className={cx('status-dot', `status-dot--${tone}`, pulse && 'status-dot--pulse', className)}
      role={label ? 'img' : undefined}
      aria-label={label}
      aria-hidden={label ? undefined : true}
    />
  )
}

export interface ChipProps {
  icon?: LucideIcon
  /** Main text (file or folder name). */
  label: ReactNode
  /** Full value on hover (e.g. the absolute path). */
  title?: string
  mono?: boolean
  /** Shows an x button. */
  onRemove?: () => void
  /** Accessible name of the remove button, e.g. "Remove folder AI_IDE". */
  removeLabel?: string
  /** Makes the chip itself clickable. */
  onClick?: () => void
  className?: string
}

/** Compact token for attached folders/files (24px, radius 8). Not a pill. */
export function Chip({ icon: Icon, label, title, mono, onRemove, removeLabel = 'Remove', onClick, className }: ChipProps) {
  const body = (
    <>
      {Icon && <Icon size={14} aria-hidden className="chip__icon" />}
      <span className={cx('chip__label truncate', mono && 'mono-id')}>{label}</span>
    </>
  )
  return (
    <span className={cx('chip', onClick && 'chip--clickable', className)} title={title}>
      {onClick ? (
        <button type="button" className="chip__main" onClick={onClick}>
          {body}
        </button>
      ) : (
        <span className="chip__main">{body}</span>
      )}
      {onRemove && (
        <button type="button" className="chip__remove" aria-label={removeLabel} onClick={onRemove}>
          <X size={12} aria-hidden />
        </button>
      )}
    </span>
  )
}

export interface EmptyStateProps {
  icon?: LucideIcon
  /** Short, specific heading, e.g. the folder name or "No chats yet". */
  title: ReactNode
  /** One or two plain sentences about what to do next. */
  body?: ReactNode
  /** Buttons. */
  actions?: ReactNode
  /** sm for panels (16px title), md for the main area (20px title). */
  size?: 'sm' | 'md'
  className?: string
}

/** Centered placeholder for empty panels and lists. Compact; no illustration. */
export function EmptyState({ icon: Icon, title, body, actions, size = 'md', className }: EmptyStateProps) {
  return (
    <div className={cx('empty', `empty--${size}`, className)}>
      {Icon && <Icon size={size === 'sm' ? 18 : 20} aria-hidden className="empty__icon" />}
      <div className="empty__title">{title}</div>
      {body && <div className="empty__body">{body}</div>}
      {actions && <div className="empty__actions">{actions}</div>}
    </div>
  )
}

export interface ScrollAreaProps extends ComponentPropsWithRef<'div'> {
  /** Fade content out at the top and bottom edges. */
  fade?: boolean
  axis?: 'y' | 'x' | 'both'
}

/** A div that scrolls with the themed thin scrollbar. Give it a bounded height (flex: 1 + min-height: 0). */
export function ScrollArea({ fade, axis = 'y', className, ...rest }: ScrollAreaProps) {
  return <div className={cx('scroll', `scroll--${axis}`, fade && 'scroll--fade', className)} {...rest} />
}

export interface FieldProps {
  label: ReactNode
  /** One sentence explaining the setting. */
  description?: ReactNode
  /** row: label left, control right (switches, selects). stack: control under the label (text inputs). */
  layout?: 'row' | 'stack'
  /** Id of the control, for a real <label htmlFor>. */
  htmlFor?: string
  className?: string
  children: ReactNode
}

/** Settings row: label + description + control, with consistent spacing. */
export function Field({ label, description, layout = 'row', htmlFor, className, children }: FieldProps) {
  const descRef = useRef('')
  if (!descRef.current) descRef.current = nextId('field-desc')
  return (
    <div className={cx('setting', `setting--${layout}`, className)}>
      <div className="setting__text">
        {htmlFor ? (
          <label htmlFor={htmlFor} className="setting__label">
            {label}
          </label>
        ) : (
          <div className="setting__label">{label}</div>
        )}
        {description && (
          <div id={descRef.current} className="setting__desc">
            {description}
          </div>
        )}
      </div>
      <div className="setting__control">{children}</div>
    </div>
  )
}

/** Hairline divider. */
export function Separator({ orientation = 'horizontal', className }: { orientation?: 'horizontal' | 'vertical'; className?: string }) {
  return <div role="separator" aria-orientation={orientation} className={cx('separator', `separator--${orientation}`, className)} />
}
