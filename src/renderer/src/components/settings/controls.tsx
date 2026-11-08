// Building blocks shared by the settings pages: the page frame with its close button, titled
// sections, inline notes, the key storage warning, outbound links, and inputs that hold a local value
// while the user drags or types, so the round trip through main never yanks a slider thumb back mid-drag.

import { useCallback, useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react'
import { ArrowLeft, ArrowUpRight, CircleAlert, CircleCheck, Info, TriangleAlert, X, type LucideIcon } from 'lucide-react'
import { api } from '../../lib/bridge'
import { useApp } from '../../store/app'
import { IconButton, ScrollArea, Slider, TextField, cx } from '../ui'

export interface SettingsPageProps {
  title: ReactNode
  description?: ReactNode
  /** Shows a back arrow before the title (sub-pages such as the provider form). */
  onBack?: () => void
  backLabel?: string
  /** Buttons placed left of the close button. */
  actions?: ReactNode
  /** Pinned below the scrolling body (the provider form's Save row). */
  footer?: ReactNode
  /** Changing it resets the scroll position. */
  scrollKey?: string
  children: ReactNode
}

export function SettingsPage({ title, description, onBack, backLabel = 'Back', actions, footer, scrollKey, children }: SettingsPageProps) {
  return (
    <div className="set-page">
      <header className="set-page__head">
        {onBack && <IconButton icon={ArrowLeft} label={backLabel} tooltipPlacement="bottom" onClick={onBack} className="set-page__back" />}
        <div className="set-page__titles">
          <h2 className="set-page__title truncate">{title}</h2>
          {description && <p className="set-page__desc">{description}</p>}
        </div>
        {actions && <div className="set-page__actions">{actions}</div>}
        <IconButton icon={X} label="Close settings" tooltip={false} onClick={() => useApp.getState().closeSettings()} />
      </header>
      <ScrollArea key={scrollKey} className="set-page__body">
        {children}
      </ScrollArea>
      {footer && <footer className="set-page__foot">{footer}</footer>}
    </div>
  )
}

export function Section({
  title,
  description,
  actions,
  children,
  className
}: {
  title?: ReactNode
  description?: ReactNode
  actions?: ReactNode
  children: ReactNode
  className?: string
}) {
  return (
    <section className={cx('set-section', className)}>
      {(title || actions) && (
        <div className="set-section__head">
          {title && <h3 className="set-section__title">{title}</h3>}
          {actions && <div className="set-section__actions">{actions}</div>}
        </div>
      )}
      {description && <p className="set-section__desc">{description}</p>}
      {children}
    </section>
  )
}

const NOTE_ICONS: Record<'info' | 'warning' | 'danger' | 'success', LucideIcon> = {
  info: Info,
  warning: TriangleAlert,
  danger: CircleAlert,
  success: CircleCheck
}

/** One-line status or explanation with an icon; the tone colors only the icon so the text stays legible. */
export function Note({ tone = 'info', children, className, live }: { tone?: keyof typeof NOTE_ICONS; children: ReactNode; className?: string; live?: boolean }) {
  const Icon = NOTE_ICONS[tone]
  return (
    <p className={cx('set-note', `set-note--${tone}`, className)} role={live ? (tone === 'danger' ? 'alert' : 'status') : undefined}>
      <Icon size={14} aria-hidden className="set-note__icon" />
      <span>{children}</span>
    </p>
  )
}

let keysSecure: boolean | null = null

/**
 * Whether main can encrypt API keys (providers.keyStorage); null until it answers or when the bridge
 * cannot tell. Asked again each time a providers page mounts, showing the last answer meanwhile.
 */
export function useKeyStorageSecure(): boolean | null {
  const [secure, setSecure] = useState(keysSecure)
  useEffect(() => {
    let live = true
    api.providers
      .keyStorage?.()
      .then(({ secure: next }) => {
        keysSecure = next !== false
        if (live) setSecure(keysSecure)
      })
      .catch(() => {})
    return () => {
      live = false
    }
  }, [])
  return secure
}

/** Shown in the providers list and under the key field while keys cannot be encrypted. */
export function KeyStorageWarning({ className }: { className?: string }) {
  return (
    <Note tone="warning" className={className}>
      This system cannot encrypt API keys securely, so Prism stores them unprotected in its data folder.
    </Note>
  )
}

/** Text button that opens a web page in the system browser. */
export function ExternalLink({ href, children }: { href: string; children: ReactNode }) {
  return (
    <button
      type="button"
      className="set-link"
      title={href}
      onClick={() => {
        void api.shell.openExternal(href).catch(() => {})
      }}
    >
      <span>{children}</span>
      <ArrowUpRight size={12} aria-hidden />
    </button>
  )
}

const SETTLE_MS = 700

/**
 * Local copy of a setting for sliders and text that should feel instant. Edits show at once and are
 * committed after `delay` ms of quiet (or on flush()). Values pushed back from main are ignored while
 * the user is still editing, then the local copy re-syncs with whatever main settled on.
 */
export function useLiveValue<T>(value: T, commit: (v: T) => void, delay = 60): [T, (v: T) => void, () => void] {
  const [local, setLocal] = useState(value)
  const editedAt = useRef(0)
  const latest = useRef(value)
  const commitRef = useRef(commit)
  const pending = useRef<{ v: T } | null>(null)
  const commitTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const settleTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)

  useEffect(() => {
    commitRef.current = commit
    latest.current = value
  })

  useEffect(() => {
    if (Date.now() - editedAt.current > SETTLE_MS) setLocal(value)
  }, [value])

  const flush = useCallback(() => {
    clearTimeout(commitTimer.current)
    const p = pending.current
    pending.current = null
    if (p) commitRef.current(p.v)
  }, [])

  const change = useCallback(
    (v: T) => {
      editedAt.current = Date.now()
      setLocal(v)
      pending.current = { v }
      clearTimeout(commitTimer.current)
      commitTimer.current = setTimeout(flush, delay)
      clearTimeout(settleTimer.current)
      settleTimer.current = setTimeout(() => {
        if (!pending.current) setLocal(latest.current)
      }, SETTLE_MS + delay)
    },
    [delay, flush]
  )

  // an edit still waiting when the dialog closes is saved, not dropped
  useEffect(
    () => () => {
      flush()
      clearTimeout(settleTimer.current)
    },
    [flush]
  )

  return [local, change, flush]
}

export interface SliderControlProps {
  value: number
  onCommit: (v: number) => void
  min: number
  max: number
  step: number
  format: (v: number) => string
  'aria-label': string
  disabled?: boolean
  /** Apply only when the pointer or key is released (the UI scale, which moves the slider itself). */
  commitOnRelease?: boolean
}

/** Slider with the value on its right, for settings rows. */
export function SliderControl({ value, onCommit, min, max, step, format, disabled, commitOnRelease, ...aria }: SliderControlProps) {
  const [local, change, flush] = useLiveValue(value, onCommit, commitOnRelease ? 1500 : 60)
  return (
    <div
      className="set-slider"
      onPointerUp={commitOnRelease ? flush : undefined}
      onKeyUp={commitOnRelease ? flush : undefined}
      onBlur={commitOnRelease ? flush : undefined}
    >
      <Slider value={local} onChange={change} min={min} max={max} step={step} format={format} disabled={disabled} aria-label={aria['aria-label']} />
    </div>
  )
}

export interface NumberInputProps {
  value: number | undefined
  /** Receives a value already clamped to [min, max]; undefined only when allowEmpty and the field was cleared. */
  onCommit: (v: number | undefined) => void
  min: number
  max: number
  step?: number
  /** Unit shown inside the field, e.g. "s". */
  unit?: string
  allowEmpty?: boolean
  placeholder?: string
  id?: string
  'aria-label'?: string
  className?: string
}

const formatNum = (v: number | undefined): string => (v === undefined || !Number.isFinite(v) ? '' : String(Number(v.toFixed(4))))

/** Numeric text field that commits on blur or Enter, clamps to its range and steps with the arrow keys. */
export function NumberInput({ value, onCommit, min, max, step = 1, unit, allowEmpty, placeholder, id, className, ...aria }: NumberInputProps) {
  const [text, setText] = useState(formatNum(value))
  const focused = useRef(false)

  useEffect(() => {
    if (!focused.current) setText(formatNum(value))
  }, [value])

  const clamp = (n: number) => {
    const c = Math.min(max, Math.max(min, n))
    return step >= 1 ? Math.round(c) : Number((Math.round(c / step) * step).toFixed(4))
  }

  const commit = (raw = text) => {
    const t = raw.trim()
    if (t === '') {
      if (allowEmpty) {
        if (value !== undefined) onCommit(undefined)
      } else setText(formatNum(value))
      return
    }
    const n = Number(t.replace(',', '.'))
    if (!Number.isFinite(n)) {
      setText(formatNum(value))
      return
    }
    const next = clamp(n)
    setText(formatNum(next))
    if (next !== value) onCommit(next)
  }

  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Enter') {
      e.preventDefault()
      commit()
    } else if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
      e.preventDefault()
      const base = Number(text.replace(',', '.'))
      const from = Number.isFinite(base) && text.trim() !== '' ? base : (value ?? min)
      const next = clamp(from + (e.key === 'ArrowUp' ? step : -step) * (e.shiftKey ? 10 : 1))
      setText(formatNum(next))
      if (next !== value) onCommit(next)
    }
  }

  return (
    <TextField
      id={id}
      className={cx('set-number', className)}
      inputMode="decimal"
      autoComplete="off"
      spellCheck={false}
      value={text}
      placeholder={placeholder}
      aria-label={aria['aria-label']}
      onFocus={() => {
        focused.current = true
      }}
      onBlur={() => {
        focused.current = false
        commit()
      }}
      onChange={(e) => setText(e.currentTarget.value)}
      onKeyDown={onKeyDown}
      trailing={unit ? <span className="set-number__unit">{unit}</span> : undefined}
    />
  )
}
