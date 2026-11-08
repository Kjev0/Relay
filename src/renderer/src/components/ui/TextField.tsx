import { useRef, type ComponentPropsWithRef, type CSSProperties, type ReactNode } from 'react'
import type { LucideIcon } from 'lucide-react'
import { cx, nextId } from './utils'

interface FieldChrome {
  /** Visible label above the control. */
  label?: ReactNode
  /** Helper text under the control (text-3). */
  hint?: ReactNode
  /** Error text under the control; also sets aria-invalid. */
  error?: ReactNode
  /** Render the value in the mono face (keys, URLs, paths, model ids). */
  mono?: boolean
  /** Class for the outer wrapper (label + control + hint). */
  className?: string
}

function useFieldIds(id: string | undefined) {
  const ref = useRef('')
  if (!ref.current) ref.current = id ?? nextId('field')
  return { id: ref.current, hintId: `${ref.current}-hint` }
}

export interface TextFieldProps extends FieldChrome, Omit<ComponentPropsWithRef<'input'>, 'size'> {
  /** Leading icon inside the field. */
  icon?: LucideIcon
  /** Trailing content inside the field, e.g. an IconButton to reveal a key. */
  trailing?: ReactNode
  /** sm = 24px, md = 28px (default). */
  size?: 'sm' | 'md'
  inputClassName?: string
}

/** Single-line text input with optional label, hint/error, leading icon and trailing slot. */
export function TextField({
  label,
  hint,
  error,
  mono,
  className,
  icon: Icon,
  trailing,
  size = 'md',
  inputClassName,
  id,
  type = 'text',
  ...rest
}: TextFieldProps) {
  const ids = useFieldIds(id)
  const described = hint || error ? ids.hintId : undefined
  return (
    <div className={cx('field-wrap', className)}>
      {label && (
        <label htmlFor={ids.id} className="field-wrap__label">
          {label}
        </label>
      )}
      <div className={cx('textfield', `textfield--${size}`, error ? 'is-invalid' : undefined, rest.disabled && 'is-disabled')}>
        {Icon && <Icon size={size === 'sm' ? 14 : 16} aria-hidden className="textfield__icon" />}
        <input
          id={ids.id}
          type={type}
          aria-invalid={error ? true : undefined}
          aria-describedby={described}
          spellCheck={mono ? false : rest.spellCheck}
          className={cx('textfield__input', mono && 'mono', inputClassName)}
          {...rest}
        />
        {trailing && <span className="textfield__trailing">{trailing}</span>}
      </div>
      {(error || hint) && (
        <div id={ids.hintId} className={cx('field-wrap__hint', error ? 'is-error' : undefined)}>
          {error || hint}
        </div>
      )}
    </div>
  )
}

export interface TextAreaProps extends FieldChrome, ComponentPropsWithRef<'textarea'> {
  /** Grow with the content (CSS field-sizing) up to maxRows. */
  autoGrow?: boolean
  /** Upper bound for autoGrow, in rows. Default 12. */
  maxRows?: number
  textareaClassName?: string
}

/** Multi-line input with the same label/hint/error chrome as TextField. */
export function TextArea({
  label,
  hint,
  error,
  mono,
  className,
  autoGrow,
  maxRows = 12,
  textareaClassName,
  id,
  style,
  ...rest
}: TextAreaProps) {
  const ids = useFieldIds(id)
  const described = hint || error ? ids.hintId : undefined
  const growStyle: CSSProperties | undefined = autoGrow
    ? { fieldSizing: 'content', maxHeight: `calc(${maxRows} * var(--lh-ui) + 14px)`, ...style } as CSSProperties
    : style
  return (
    <div className={cx('field-wrap', className)}>
      {label && (
        <label htmlFor={ids.id} className="field-wrap__label">
          {label}
        </label>
      )}
      <textarea
        id={ids.id}
        aria-invalid={error ? true : undefined}
        aria-describedby={described}
        spellCheck={mono ? false : rest.spellCheck}
        className={cx('textarea', mono && 'mono', error ? 'is-invalid' : undefined, textareaClassName)}
        style={growStyle}
        {...rest}
      />
      {(error || hint) && (
        <div id={ids.hintId} className={cx('field-wrap__hint', error ? 'is-error' : undefined)}>
          {error || hint}
        </div>
      )}
    </div>
  )
}
