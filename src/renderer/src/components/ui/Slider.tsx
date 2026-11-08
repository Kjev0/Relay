import { useRef, type CSSProperties, type ReactNode } from 'react'
import { cx, nextId } from './utils'

export interface SliderProps {
  value: number
  onChange: (value: number) => void
  min?: number
  max?: number
  step?: number
  /** Visible label above the track. Without it, pass aria-label. */
  label?: ReactNode
  'aria-label'?: string
  /** Formats the value label and aria-valuetext, e.g. (v) => `${v}s`. */
  format?: (value: number) => string
  /** Show the formatted value at the right. Default true. */
  showValue?: boolean
  disabled?: boolean
  className?: string
}

/** Native range input styled to the theme, with a live value label. Arrow keys and Page keys work natively. */
export function Slider({
  value,
  onChange,
  min = 0,
  max = 100,
  step = 1,
  label,
  format = (v) => String(v),
  showValue = true,
  disabled,
  className,
  ...aria
}: SliderProps) {
  const idRef = useRef('')
  if (!idRef.current) idRef.current = nextId('slider')
  const pct = max > min ? ((value - min) / (max - min)) * 100 : 0
  const text = format(value)
  return (
    <div className={cx('slider', disabled && 'is-disabled', className)}>
      {(label || showValue) && (
        <div className="slider__head">
          {label && (
            <label htmlFor={idRef.current} className="slider__label">
              {label}
            </label>
          )}
          {showValue && (
            <output htmlFor={idRef.current} className="slider__value num">
              {text}
            </output>
          )}
        </div>
      )}
      <input
        id={idRef.current}
        type="range"
        className="slider__input"
        min={min}
        max={max}
        step={step}
        value={value}
        disabled={disabled}
        aria-label={aria['aria-label']}
        aria-valuetext={text}
        style={{ '--pct': `${Math.min(100, Math.max(0, pct))}%` } as CSSProperties}
        onChange={(e) => onChange(Number(e.currentTarget.value))}
      />
    </div>
  )
}
