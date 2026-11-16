// Settings > Appearance. Every control writes straight to settings.appearance; lib/theme.ts and the
// shell components (Backdrop, EdgeGlow) react to the store, so changes show behind the dialog at once.

import { useId, useRef, type KeyboardEvent } from 'react'
import { Check, Monitor, Moon, Plus, Sun, X } from 'lucide-react'
import type { AppearanceSettings, DeepPartial, GlowBorderSettings, PaletteId } from '@shared/types'
import { useResolvedAppearance } from '../../lib/theme'
import { useApp } from '../../store/app'
import { Button, Field, IconButton, Segmented, Switch, cx } from '../ui'

const MAX_BG_COLORS = 8
const DEFAULT_BG_COLOR = '#8b5cf6'
import { Note, Section, SettingsPage, SliderControl } from './controls'

const PALETTES: { id: PaletteId; label: string; hues: string }[] = [
  { id: 'nebula', label: 'Nebula', hues: 'Violet, magenta, cyan' },
  { id: 'lagoon', label: 'Lagoon', hues: 'Teal, cyan, violet' },
  { id: 'orchid', label: 'Orchid', hues: 'Magenta, pink, blue' }
]

const pct = (v: number) => `${Math.round(v * 100)}%`
const trim = (v: number) => String(Number(v.toFixed(1)))

export function AppearancePane() {
  const a = useApp((s) => s.settings?.appearance)
  const ws = useApp((s) => s.windowState)
  const resolved = useResolvedAppearance()
  const ids = { glow: useId(), anim: useId() }
  if (!a) return null

  const set = (p: DeepPartial<AppearanceSettings>) => void useApp.getState().updateSettings({ appearance: p })
  const setGlow = (p: Partial<GlowBorderSettings>) => set({ glowBorder: p })
  const g = a.glowBorder
  const glassy = resolved.material !== 'colorful'
  const showMaterial = ws.platform === 'win32' || ws.platform === 'web'

  let glassNote: string | null = null
  if (ws.reducedTransparency) glassNote = 'Transparency effects are off in your system settings, so Glass uses a frosted fallback instead of showing the desktop.'
  else if (!ws.glassSupported) glassNote = 'This system cannot blur what is behind a window, so Glass uses a frosted fallback instead of showing the desktop.'

  return (
    <SettingsPage title="Appearance" description="Changes apply right away." scrollKey="appearance">
      <Section title="Look">
        <Field label="Mode" layout="stack">
          <Segmented
            aria-label="Mode"
            block
            value={a.mode}
            onChange={(mode) => set({ mode })}
            options={[
              { value: 'colorful', label: 'Colorful' },
              { value: 'glass', label: 'Glass' }
            ]}
          />
          <div className="set-mode-notes">
            <p>Slow aurora color behind tinted panels.</p>
            <p>Colorless frosted glass over your desktop.</p>
          </div>
          {glassNote && <Note>{glassNote}</Note>}
        </Field>

        {a.mode === 'glass' && (
          <>
            {showMaterial && (
              <Field
                label="Glass material"
                description={
                  a.glassMaterial === 'mica'
                    ? 'Mica tints with your wallpaper only. Calmer, and lighter on the battery. Windows 11 only.'
                    : 'Acrylic blurs the windows behind Relay. Windows 11 only.'
                }
              >
                <Segmented
                  aria-label="Glass material"
                  value={a.glassMaterial}
                  onChange={(glassMaterial) => set({ glassMaterial })}
                  options={[
                    { value: 'acrylic', label: 'Acrylic' },
                    { value: 'mica', label: 'Mica' }
                  ]}
                />
              </Field>
            )}
            <Field label="Text backing" description="Darkens the glass behind text. Raise it if a busy desktop makes text hard to read.">
              <SliderControl
                aria-label="Text backing"
                value={a.glassScrim}
                min={0.25}
                max={0.75}
                step={0.05}
                format={pct}
                onCommit={(glassScrim) => set({ glassScrim })}
              />
            </Field>
          </>
        )}

        <Field label="Palette" layout="stack" description={glassy ? 'Used in Colorful mode. Glass replaces it with neutral tones.' : undefined}>
          <PalettePicker value={a.palette} onChange={(palette) => set({ palette })} />
        </Field>

        {!glassy && (
          <Field
            label="Background colors"
            layout="stack"
            description="Custom colors for the animated background. Empty uses the palette above."
          >
            <BackgroundColors colors={a.backgroundColors ?? []} onChange={(backgroundColors) => set({ backgroundColors })} />
          </Field>
        )}

        <Field label="Theme">
          <Segmented
            aria-label="Theme"
            value={a.theme}
            onChange={(theme) => set({ theme })}
            options={[
              { value: 'dark', label: 'Dark', icon: Moon },
              { value: 'light', label: 'Light', icon: Sun },
              { value: 'system', label: 'System', icon: Monitor }
            ]}
          />
        </Field>
      </Section>

      <Section title="Glowing edge">
        <Field label="Racing light" description="A line of light runs around the window border." htmlFor={ids.glow}>
          <Switch id={ids.glow} checked={g.enabled} onChange={(enabled) => setGlow({ enabled })} />
        </Field>
        {g.enabled && (
          <div className="set-sub">
            <Field label="Speed">
              {/* stored as seconds per lap; the slider runs the other way so right means faster */}
              <SliderControl
                aria-label="Glow speed"
                value={15 - g.speed}
                min={3}
                max={12}
                step={0.5}
                format={(v) => `${trim(15 - v)} s per lap`}
                onCommit={(v) => setGlow({ speed: Number((15 - v).toFixed(1)) })}
              />
            </Field>
            <Field label="Thickness">
              <SliderControl
                aria-label="Glow thickness"
                value={g.thickness}
                min={1}
                max={4}
                step={0.5}
                format={(v) => `${trim(v)} px`}
                onCommit={(thickness) => setGlow({ thickness })}
              />
            </Field>
            <Field label="Intensity">
              <SliderControl
                aria-label="Glow intensity"
                value={g.intensity}
                min={0.1}
                max={1}
                step={0.05}
                format={pct}
                onCommit={(intensity) => setGlow({ intensity })}
              />
            </Field>
            <Field label="Comets" description="How many lights chase each other around the edge.">
              <Segmented
                aria-label="Comets"
                value={String(g.comets) as '1' | '2' | '3'}
                onChange={(v) => setGlow({ comets: Number(v) })}
                options={[
                  { value: '1', label: '1' },
                  { value: '2', label: '2' },
                  { value: '3', label: '3' }
                ]}
              />
            </Field>
            <Field
              label="Colors"
              description={
                glassy
                  ? 'Glass mode uses a neutral glow.'
                  : g.hueMode === 'rainbow'
                    ? 'Shifts slowly between teal, blue, violet and pink.'
                    : g.hueMode === 'mono'
                      ? "Uses the palette's accent color."
                      : 'Follows the aurora colors of the palette.'
              }
            >
              <Segmented
                aria-label="Glow colors"
                value={g.hueMode}
                onChange={(hueMode) => setGlow({ hueMode })}
                options={[
                  { value: 'palette', label: 'Palette' },
                  { value: 'rainbow', label: 'Rainbow' },
                  { value: 'mono', label: 'Single color' }
                ]}
              />
            </Field>
          </div>
        )}
      </Section>

      <Section title="Motion and performance">
        <Field label="Animated background" description="The aurora drifts slowly. It pauses while Relay is in the background." htmlFor={ids.anim}>
          <Switch id={ids.anim} checked={a.animatedBackground} onChange={(animatedBackground) => set({ animatedBackground })} />
        </Field>
        <Field
          label="Reduce motion"
          description="System follows your OS setting. When on, the background and the glow hold still."
        >
          <Segmented
            aria-label="Reduce motion"
            value={a.reduceMotion}
            onChange={(reduceMotion) => set({ reduceMotion })}
            options={[
              { value: 'system', label: 'System' },
              { value: 'on', label: 'On' },
              { value: 'off', label: 'Off' }
            ]}
          />
        </Field>
        <Field
          label="Performance mode"
          description={
            a.performanceMode === 'auto'
              ? `Turns off blur, background motion and the moving glow while on battery.${ws.onBattery ? ' Active now.' : ''}`
              : a.performanceMode === 'on'
                ? 'Blur, background motion and the moving glow stay off.'
                : 'Full effects, even on battery.'
          }
        >
          <Segmented
            aria-label="Performance mode"
            value={a.performanceMode}
            onChange={(performanceMode) => set({ performanceMode })}
            options={[
              { value: 'auto', label: 'Auto' },
              { value: 'on', label: 'On' },
              { value: 'off', label: 'Off' }
            ]}
          />
        </Field>
      </Section>

      <Section title="Size">
        <Field label="Interface size" description="Scales text, controls and panels together.">
          <SliderControl
            aria-label="Interface size"
            value={a.uiScale}
            min={0.85}
            max={1.25}
            step={0.05}
            format={pct}
            commitOnRelease
            onCommit={(uiScale) => set({ uiScale: Number(uiScale.toFixed(2)) })}
          />
        </Field>
      </Section>
    </SettingsPage>
  )
}

/** Row of custom aurora colors: a native color picker per swatch, add (cap 8), remove, and reset to palette. */
function BackgroundColors({ colors, onChange }: { colors: string[]; onChange: (next: string[]) => void }) {
  return (
    <div className="set-bgcolors">
      <div className="set-bgcolors__row">
        {colors.map((c, i) => (
          <span key={i} className="set-bgcolor">
            <input
              type="color"
              className="set-bgcolor__input"
              aria-label={`Background color ${i + 1}`}
              value={c}
              onChange={(e) => onChange(colors.map((v, j) => (j === i ? e.target.value : v)))}
            />
            <IconButton
              icon={X}
              size="sm"
              label={`Remove color ${i + 1}`}
              onClick={() => onChange(colors.filter((_, j) => j !== i))}
            />
          </span>
        ))}
        {colors.length < MAX_BG_COLORS && (
          <Button size="sm" icon={Plus} onClick={() => onChange([...colors, DEFAULT_BG_COLOR])}>
            Add color
          </Button>
        )}
      </div>
      {colors.length > 0 && (
        <Button variant="ghost" size="sm" className="set-bgcolors__reset" onClick={() => onChange([])}>
          Reset to palette
        </Button>
      )}
    </div>
  )
}

/** Three swatches that preview each palette's aurora; a radiogroup with arrow-key movement. */
function PalettePicker({ value, onChange }: { value: PaletteId; onChange: (p: PaletteId) => void }) {
  const ref = useRef<HTMLDivElement>(null)
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const dir = e.key === 'ArrowRight' || e.key === 'ArrowDown' ? 1 : e.key === 'ArrowLeft' || e.key === 'ArrowUp' ? -1 : 0
    if (!dir) return
    e.preventDefault()
    const i = PALETTES.findIndex((p) => p.id === value)
    const next = PALETTES[(i + dir + PALETTES.length) % PALETTES.length]!
    onChange(next.id)
    ref.current?.querySelector<HTMLElement>(`[data-swatch="${next.id}"]`)?.focus()
  }
  return (
    <div ref={ref} role="radiogroup" aria-label="Palette" className="set-swatches" onKeyDown={onKeyDown}>
      {PALETTES.map((p) => {
        const on = p.id === value
        return (
          <button
            key={p.id}
            type="button"
            role="radio"
            aria-checked={on}
            tabIndex={on ? 0 : -1}
            data-swatch={p.id}
            className={cx('set-swatch', on && 'is-on')}
            onClick={() => onChange(p.id)}
          >
            <span className="set-swatch__preview" aria-hidden>
              {on && (
                <span className="set-swatch__check">
                  <Check size={12} strokeWidth={2.5} />
                </span>
              )}
            </span>
            <span className="set-swatch__text">
              <span className="set-swatch__name">{p.label}</span>
              <span className="set-swatch__hues">{p.hues}</span>
            </span>
          </button>
        )
      })}
    </div>
  )
}
