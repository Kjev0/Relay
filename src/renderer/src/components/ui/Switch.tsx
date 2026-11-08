import { useRef, type ReactNode } from 'react'
import { cx, nextId } from './utils'

export interface SwitchProps {
  checked: boolean
  onChange: (checked: boolean) => void
  /** Visible label next to the switch. Without it, pass aria-label. */
  label?: ReactNode
  'aria-label'?: string
  disabled?: boolean
  id?: string
  className?: string
}

/** On/off switch (role="switch"). Rounded-rect track, not a pill, to match the radius scale. */
export function Switch({ checked, onChange, label, disabled, id, className, ...aria }: SwitchProps) {
  const idRef = useRef(id ?? '')
  if (!idRef.current) idRef.current = nextId('sw')
  const control = (
    <button
      type="button"
      role="switch"
      id={idRef.current}
      aria-checked={checked}
      aria-label={aria['aria-label']}
      disabled={disabled}
      className={cx('switch', checked && 'is-on', !label && className)}
      onClick={() => onChange(!checked)}
    >
      <span className="switch__thumb" />
    </button>
  )
  if (!label) return control
  return (
    <span className={cx('switch-field', disabled && 'is-disabled', className)}>
      {control}
      <label htmlFor={idRef.current} className="switch-field__label">
        {label}
      </label>
    </span>
  )
}
