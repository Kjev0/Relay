import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { GlowBorderSettings } from '@shared/types'
import { useDocumentHidden, type ResolvedAppearance } from '../../lib/theme'
import { nextId } from '../ui/utils'
import { onAmbientTick } from './ambient'

// Comet layers along a path normalized to pathLength 1000: a long faint tail, a body and a bright head,
// all ending at the same point so the light tapers behind the head.
const LAYERS = [
  { len: 240, opacity: 0.24 },
  { len: 110, opacity: 0.6 },
  { len: 36, opacity: 1 }
] as const

const clamp = (n: number, lo: number, hi: number) => (Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : lo)

// Rainbow mode stays inside the brand band (teal 185 to pink 355) and never crosses red/orange/yellow.
function rainbowHue(t: number, phase: number): number {
  return 185 + 170 * (0.5 - 0.5 * Math.cos((t / 24 + phase) * Math.PI * 2))
}

export interface EdgeGlowProps {
  settings: GlowBorderSettings
  appearance: ResolvedAppearance
}

/**
 * Optional racing light around the window edge. An SVG rect sized in px to the window (inset by half
 * the stroke, rx = the OS corner radius) with pathLength 1000, so comets move at a constant speed along
 * the perimeter and follow the corners exactly. Dash offsets are animated with the Web Animations API;
 * a blurred copy forms the halo. Paused while the window is unfocused or hidden and in Performance mode
 * (on battery with 'auto'), like the aurora; a still, faint outline under reduced motion. Neutral in glass
 * mode. Never receives pointer events.
 */
export function EdgeGlow({ settings, appearance }: EdgeGlowProps) {
  const svgRef = useRef<SVGSVGElement>(null)
  const [size, setSize] = useState({ w: 0, h: 0 })
  const ids = useRef<{ grad: string } | null>(null)
  if (!ids.current) ids.current = { grad: nextId('glow-grad') }
  const hidden = useDocumentHidden()

  const thickness = clamp(settings.thickness, 0.5, 6)
  const comets = Math.round(clamp(settings.comets, 1, 3))
  const lapMs = clamp(settings.speed, 1, 60) * 1000
  const intensity = clamp(settings.intensity, 0, 1)
  const neutral = appearance.material !== 'colorful'
  const hueMode = neutral ? 'palette' : settings.hueMode
  const reduced = appearance.motion === 'reduced'
  const running = !reduced && !appearance.perf && appearance.focused && !hidden
  const halo = !appearance.perf

  useLayoutEffect(() => {
    const svg = svgRef.current
    if (!svg) return
    const measure = () => setSize({ w: svg.clientWidth, h: svg.clientHeight })
    measure()
    const ro = new ResizeObserver(measure)
    ro.observe(svg)
    return () => ro.disconnect()
  }, [])

  // One animation per comet layer (core and halo), all started in the same frame so they stay aligned.
  const animsRef = useRef<Animation[]>([])
  const measured = size.w > 0
  useEffect(() => {
    const svg = svgRef.current
    if (!svg || reduced || !measured) return
    const period = 1000 / comets
    const rects = Array.from(svg.querySelectorAll<SVGRectElement>('[data-layer]'))
    const anims = rects.map((el) => {
      const len = Math.min(Number(el.dataset.layer), period * 0.8)
      el.style.strokeDasharray = `${len} ${period - len}`
      // head position h runs 0 -> 1000; the dash covers [h - len, h], so offset = len - h
      return el.animate([{ strokeDashoffset: len }, { strokeDashoffset: len - 1000 }], {
        duration: lapMs,
        iterations: Infinity,
        easing: 'linear'
      })
    })
    animsRef.current = anims
    return () => {
      anims.forEach((a) => a.cancel())
      animsRef.current = []
    }
  }, [comets, lapMs, reduced, measured, halo])

  useEffect(() => {
    for (const a of animsRef.current) {
      if (running) a.play()
      else a.pause()
    }
  }, [running, comets, lapMs, reduced, measured, halo])

  // Rainbow: slide the gradient stops through the brand hues on the shared 30 fps clock.
  useEffect(() => {
    if (hueMode !== 'rainbow' || !running) return
    const stops = Array.from(svgRef.current?.querySelectorAll<SVGStopElement>('stop') ?? [])
    return onAmbientTick((t) => {
      stops.forEach((s, i) => {
        s.style.stopColor = `oklch(0.74 0.17 ${rainbowHue(t, i * 0.18).toFixed(1)})`
      })
    })
  }, [hueMode, running])

  // Leaving rainbow: hand the stops back to the palette tokens (React won't rewrite an unchanged style prop).
  useEffect(() => {
    if (hueMode === 'rainbow') return
    svgRef.current?.querySelectorAll<SVGStopElement>('stop').forEach((s, i) => {
      s.style.stopColor = `var(--glow-${i + 1})`
    })
  }, [hueMode])

  const inset = thickness / 2
  const w = Math.max(0, size.w - thickness)
  const h = Math.max(0, size.h - thickness)
  const rx = Math.max(0, Math.min(appearance.windowRadius - inset, w / 2, h / 2))
  const geom = { x: inset, y: inset, width: w, height: h, rx, ry: rx, fill: 'none', pathLength: 1000 }
  const stroke = hueMode === 'mono' ? 'var(--accent)' : `url(#${ids.current.grad})`

  return (
    <svg
      ref={svgRef}
      className="edge-glow"
      aria-hidden="true"
      focusable="false"
      data-running={running}
      // cancel the root zoom so stroke widths and the corner radius stay in real window pixels
      style={{ zoom: 1 / appearance.uiScale }}
    >
      <defs>
        <linearGradient id={ids.current.grad} x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" style={{ stopColor: 'var(--glow-1)' }} />
          <stop offset="0.35" style={{ stopColor: 'var(--glow-2)' }} />
          <stop offset="0.7" style={{ stopColor: 'var(--glow-3)' }} />
          <stop offset="1" style={{ stopColor: 'var(--glow-4)' }} />
        </linearGradient>
      </defs>
      {size.w > 0 && (
        <>
          <rect
            {...geom}
            className="edge-glow__track"
            strokeWidth={Math.max(1, thickness)}
            // a soft blur matched to the comet halo so the always-on border shares its falloff and the
            // comets add onto a continuous base rather than crossing a faint hairline; crisp when still
            style={{
              stroke,
              opacity: (reduced ? 0.45 : 0.14) * intensity,
              filter: reduced ? undefined : `blur(${(thickness * 0.8).toFixed(1)}px)`
            }}
          />
          {!reduced && (
            <>
              {halo && (
                <g className="edge-glow__halo" style={{ opacity: 0.85 * intensity, filter: `blur(${(thickness * 2.5).toFixed(1)}px)` }}>
                  {LAYERS.slice(0, 2).map((l) => (
                    <rect
                      key={l.len}
                      {...geom}
                      data-layer={l.len}
                      strokeWidth={thickness * 4}
                      strokeLinecap="round"
                      style={{ stroke, opacity: l.opacity }}
                    />
                  ))}
                </g>
              )}
              <g className="edge-glow__core" style={{ opacity: 0.55 + 0.45 * intensity }}>
                {LAYERS.map((l) => (
                  <rect
                    key={l.len}
                    {...geom}
                    data-layer={l.len}
                    strokeWidth={thickness}
                    strokeLinecap="round"
                    style={{ stroke, opacity: l.opacity }}
                  />
                ))}
              </g>
            </>
          )}
        </>
      )}
    </svg>
  )
}
