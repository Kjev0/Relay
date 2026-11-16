import { useEffect, useRef, type CSSProperties } from 'react'
import { useDocumentHidden, type ResolvedAppearance } from '../../lib/theme'
import { useApp } from '../../store/app'
import { ambientNow, onAmbientTick } from './ambient'

// Each blob drifts on its own slow Lissajous path: periods of 70 to 140 s, amplitude at most 6vmax.
const PATHS = [
  { fx: 0.071, fy: 0.053, ax: 6, ay: 4, rot: 14, ph: 0.0 },
  { fx: 0.049, fy: 0.067, ax: 5, ay: 5, rot: -10, ph: 1.7 },
  { fx: 0.062, fy: 0.045, ax: 6, ay: 3, rot: 12, ph: 3.1 },
  { fx: 0.055, fy: 0.073, ax: 4, ay: 5, rot: -16, ph: 4.4 },
  { fx: 0.044, fy: 0.058, ax: 5, ay: 4, rot: 8, ph: 5.6 }
] as const

function pose(blobs: HTMLElement[], t: number): void {
  blobs.forEach((el, i) => {
    const p = PATHS[i % PATHS.length]!
    const x = Math.sin(t * p.fx + p.ph) * p.ax
    const y = Math.cos(t * p.fy + p.ph * 1.3) * p.ay
    const r = Math.sin(t * p.fx * 0.7 + p.ph) * p.rot
    const s = 1 + 0.06 * Math.sin(t * p.fy * 0.8 + p.ph)
    el.style.transform = `translate3d(${x.toFixed(3)}vmax, ${y.toFixed(3)}vmax, 0) rotate(${r.toFixed(2)}deg) scale(${s.toFixed(4)})`
  })
}

/**
 * The window background. Colorful: five soft aurora blobs moved by the shared 30 fps clock plus a grain
 * tile against banding; paused (last frame kept) when the window is unfocused or hidden, under reduced
 * motion, in performance mode, or when the user turned the animated background off.
 * Glass: only a neutral scrim over the OS material. Faux: an opaque neutral frost.
 */
export function Backdrop({ appearance }: { appearance: ResolvedAppearance }) {
  if (appearance.material === 'glass') return <div className="backdrop backdrop--scrim" aria-hidden="true" />
  if (appearance.material === 'faux') {
    return (
      <div className="backdrop backdrop--faux" aria-hidden="true">
        <span className="backdrop__grain" />
      </div>
    )
  }
  return <Aurora appearance={appearance} />
}

function Aurora({ appearance }: { appearance: ResolvedAppearance }) {
  const host = useRef<HTMLDivElement>(null)
  const hidden = useDocumentHidden()
  const running = appearance.animatedBackground && appearance.motion === 'full' && appearance.focused && !hidden
  // Custom colors override the palette's --aurora-* tokens for the five blobs; alpha kept near the token
  // range so the backdrop stays soft. Empty -> undefined, so the palette defaults apply as before.
  const custom = useApp((s) => s.settings?.appearance.backgroundColors)
  const vars =
    custom && custom.length > 0
      ? (Object.fromEntries(
          [1, 2, 3, 4, 5].map((n) => [`--aurora-${n}`, `color-mix(in oklab, ${custom[(n - 1) % custom.length]} 50%, transparent)`])
        ) as CSSProperties)
      : undefined

  useEffect(() => {
    const blobs = Array.from(host.current?.querySelectorAll<HTMLElement>('.aurora__blob') ?? [])
    if (!running) {
      pose(blobs, ambientNow())
      return
    }
    return onAmbientTick((t) => pose(blobs, t))
  }, [running])

  return (
    <div ref={host} className="backdrop aurora" aria-hidden="true" style={vars}>
      {[1, 2, 3, 4, 5].map((i) => (
        <span key={i} className={`aurora__blob aurora__blob--${i}`} />
      ))}
      <span className="aurora__top" />
      <span className="backdrop__grain" />
    </div>
  )
}
