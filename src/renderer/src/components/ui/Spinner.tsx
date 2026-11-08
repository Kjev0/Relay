import { cx } from './utils'

export interface SpinnerProps {
  /** Diameter in px. Default 16. */
  size?: number
  /** When set, announced to screen readers; otherwise the spinner is decorative. */
  label?: string
  className?: string
}

/** Rotating arc in the current text color. Under reduced motion it pulses instead of spinning. */
export function Spinner({ size = 16, label, className }: SpinnerProps) {
  return (
    <svg
      className={cx('spinner', className)}
      width={size}
      height={size}
      viewBox="0 0 16 16"
      role={label ? 'status' : undefined}
      aria-label={label}
      aria-hidden={label ? undefined : true}
    >
      <circle cx="8" cy="8" r="6" fill="none" stroke="currentColor" strokeOpacity="0.22" strokeWidth="1.75" />
      <path d="M8 2a6 6 0 0 1 6 6" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" />
    </svg>
  )
}
