// Composer > Ultracode.
//
// Toggle button + popover in the composer bar, sitting next to the permission-
// mode ("Full access") button and matching its ghost + icon + chevron shape.
// When on, the button glows with the current theme accent so it is obvious
// something out of the ordinary is dispatching work for you.
//
// The host AI (the model the chat uses) is allowed to dispatch up to
// `agentLimit` helper agents. Instructions mode decides where those helpers get
// their system prompt from; scope decides which providers and models they may
// be sent to. Both expand/collapse with the same slow smooth transition the
// specific-models dialog uses.

import { useEffect, useId, useMemo, useRef, useState } from 'react'
import { ChevronDown, Zap } from 'lucide-react'
import {
  MAX_ULTRACODE_AGENTS,
  type DeepPartial,
  type ProviderConfig,
  type UltracodeSettings
} from '@shared/types'
import { modelLabel } from '../../lib/format'
import { useApp } from '../../store/app'
import { Button, Field, Popover, Segmented, Switch, Tooltip, cx, usePopoverState } from '../ui'
import { NumberInput } from '../settings/controls'

type InstrMode = UltracodeSettings['instructionsMode']
type Scope = UltracodeSettings['scope']
type WorkMode = UltracodeSettings['mode']

const INSTR_OPTIONS: { value: InstrMode; label: string }[] = [
  { value: 'default', label: 'Default' },
  { value: 'global', label: 'Global' },
  { value: 'specific', label: 'Specific' }
]

const SCOPE_OPTIONS: { value: Scope; label: string }[] = [
  { value: 'everything', label: 'Everything' },
  { value: 'models', label: 'Models' },
  { value: 'providers', label: 'APIs' }
]

const WORK_OPTIONS: { value: WorkMode; label: string; hint: string }[] = [
  { value: 'workflows', label: 'Workflows', hint: 'Named plans of tasks the user sees in the Scratchpad.' },
  { value: 'branches', label: 'Branches', hint: 'Spawn child chats the host talks to two ways.' },
  { value: 'both', label: 'Both', hint: 'Workflows and branches at the same time.' }
]

const keyOf = (providerId: string, modelId: string) => `${providerId}|${modelId}`

/** How long the shine runs after Ultracode is turned on, in ms. */
const SHINE_MS = 1800

export function UltracodeButton() {
  const pop = usePopoverState<HTMLButtonElement>(false)
  const settings = useApp((s) => s.settings)
  const providers = useApp((s) => s.providers)
  const popoverId = useId()

  const enabled = useMemo<ProviderConfig[]>(() => providers.filter((p) => p.enabled), [providers])

  const ultraEnabled = !!settings?.agent.ultracode.enabled
  // One shine when ultracode goes off -> on. Each enable mints a fresh nonce so
  // the pseudo-element restarts its animation (CSS replays on attribute change).
  const [shineNonce, setShineNonce] = useState(0)
  const prevEnabled = useRef(ultraEnabled)
  const shineTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  useEffect(() => {
    if (!prevEnabled.current && ultraEnabled) {
      setShineNonce((n) => n + 1)
      if (shineTimer.current) clearTimeout(shineTimer.current)
      shineTimer.current = setTimeout(() => setShineNonce(0), SHINE_MS)
    }
    prevEnabled.current = ultraEnabled
    return () => {
      if (shineTimer.current) clearTimeout(shineTimer.current)
    }
  }, [ultraEnabled])

  if (!settings) return null
  const ultra = settings.agent.ultracode

  const update = (patch: DeepPartial<UltracodeSettings>) =>
    void useApp.getState().updateSettings({ agent: { ultracode: patch } })

  const toggleOn = () => update({ enabled: !ultra.enabled })
  const shining = shineNonce > 0

  const toggleProvider = (id: string) => {
    const set = new Set(ultra.allowedProviders)
    set.has(id) ? set.delete(id) : set.add(id)
    update({ allowedProviders: [...set] })
  }

  const toggleModel = (providerId: string, modelId: string) => {
    const k = keyOf(providerId, modelId)
    const set = new Set(ultra.allowedModels)
    set.has(k) ? set.delete(k) : set.add(k)
    update({ allowedModels: [...set] })
  }

  const scopeSummary =
    ultra.scope === 'everything'
      ? 'Every enabled model on every enabled API.'
      : ultra.scope === 'providers'
        ? `${ultra.allowedProviders.length || 'No'} API${ultra.allowedProviders.length === 1 ? '' : 's'} selected.`
        : `${ultra.allowedModels.length || 'No'} model${ultra.allowedModels.length === 1 ? '' : 's'} selected.`

  return (
    <>
      <Tooltip content={ultra.enabled ? 'Ultracode is on. Click to configure.' : 'Ultracode is off. Click to configure.'} describe={false}>
        <Button
          ref={pop.anchorRef}
          variant="ghost"
          icon={Zap}
          iconEnd={ChevronDown}
          className={cx('composer-pick composer-pick--ultra', ultra.enabled && 'is-on', shining && 'is-shining')}
          data-shine={shineNonce || undefined}
          aria-expanded={pop.open}
          aria-haspopup="dialog"
          aria-controls={pop.open ? popoverId : undefined}
          aria-label={`Ultracode${ultra.enabled ? ', on' : ', off'}`}
          onClick={pop.toggle}
        >
          Ultracode
        </Button>
      </Tooltip>
      <Popover
        open={pop.open}
        onClose={pop.close}
        anchorRef={pop.anchorRef}
        placement="top"
        align="start"
        offset={8}
        role="dialog"
        id={popoverId}
        aria-label="Ultracode settings"
        className="ultra-pop"
        minWidth={360}
      >
        <div className="ultra-pop__inner">
          <header className="ultra-pop__head">
            <div className="ultra-pop__titles">
              <div className="ultra-pop__title">
                <Zap size={14} aria-hidden /> Ultracode
                <span className="ultra-pop__alias t-meta">also known as a workflow</span>
              </div>
              <div className="ultra-pop__desc">
                Let the host dispatch helper agents to subtasks across your enabled providers.
              </div>
            </div>
            <Switch
              checked={ultra.enabled}
              onChange={toggleOn}
              aria-label={ultra.enabled ? 'Turn ultracode off' : 'Turn ultracode on'}
            />
          </header>

          <div className={cx('ultra-pop__body', !ultra.enabled && 'is-dimmed')}>
            <Field
              label="Work mode"
              description={WORK_OPTIONS.find((o) => o.value === ultra.mode)?.hint ?? ''}
            >
              <Segmented<WorkMode>
                aria-label="Work mode"
                size="sm"
                value={ultra.mode}
                options={WORK_OPTIONS}
                onChange={(mode) => update({ mode })}
              />
            </Field>

            <Field label="Instructions" description="Where each helper agent gets its system prompt from.">
              <Segmented<InstrMode>
                aria-label="Instructions source"
                size="sm"
                value={ultra.instructionsMode}
                options={INSTR_OPTIONS}
                onChange={(instructionsMode) => update({ instructionsMode })}
              />
            </Field>

            <div
              className={cx('ultra-pop__expand', ultra.instructionsMode === 'global' && 'is-open')}
              aria-hidden={ultra.instructionsMode !== 'global'}
            >
              <div className="ultra-pop__expand-inner">
                <Field
                  label="Overwrite system prompt"
                  description="On: the global instructions replace the built-in prompt for every helper. Off: they are appended."
                  htmlFor="ultra-overwrite"
                >
                  <Switch
                    id="ultra-overwrite"
                    checked={ultra.overwriteSystemPrompt}
                    onChange={(overwriteSystemPrompt) => update({ overwriteSystemPrompt })}
                  />
                </Field>
              </div>
            </div>

            <div
              className={cx('ultra-pop__expand', ultra.instructionsMode === 'specific' && 'is-open')}
              aria-hidden={ultra.instructionsMode !== 'specific'}
            >
              <div className="ultra-pop__expand-inner">
                <p className="ultra-pop__note">
                  Each helper uses the per-model system prompt from Settings &gt; Agent &gt; Specific models.
                  Models without a saved override fall back to the built-in prompt.
                </p>
              </div>
            </div>

            <Field label="Access" description={scopeSummary}>
              <Segmented<Scope>
                aria-label="Access scope"
                size="sm"
                value={ultra.scope}
                options={SCOPE_OPTIONS}
                onChange={(scope) => update({ scope })}
              />
            </Field>

            <div
              className={cx('ultra-pop__expand', ultra.scope === 'providers' && 'is-open')}
              aria-hidden={ultra.scope !== 'providers'}
            >
              <div className="ultra-pop__expand-inner">
                {enabled.length === 0 ? (
                  <p className="ultra-pop__note">No enabled providers yet.</p>
                ) : (
                  <ul className="ultra-pop__checklist" aria-label="Allowed APIs">
                    {enabled.map((p) => {
                      const on = ultra.allowedProviders.includes(p.id)
                      return (
                        <li key={p.id}>
                          <label className={cx('ultra-pop__check', on && 'is-on')}>
                            <input
                              type="checkbox"
                              checked={on}
                              onChange={() => toggleProvider(p.id)}
                              className="ultra-pop__cbox"
                            />
                            <span className="ultra-pop__check-label truncate">{p.name}</span>
                            <span className="ultra-pop__check-meta t-meta">
                              {p.models.length} model{p.models.length === 1 ? '' : 's'}
                            </span>
                          </label>
                        </li>
                      )
                    })}
                  </ul>
                )}
              </div>
            </div>

            <div
              className={cx('ultra-pop__expand', ultra.scope === 'models' && 'is-open')}
              aria-hidden={ultra.scope !== 'models'}
            >
              <div className="ultra-pop__expand-inner">
                {enabled.length === 0 ? (
                  <p className="ultra-pop__note">No enabled providers yet.</p>
                ) : (
                  <div className="ultra-pop__model-groups">
                    {enabled.map((p) => (
                      <div key={p.id} className="ultra-pop__model-group">
                        <div className="ultra-pop__model-head">{p.name}</div>
                        <ul className="ultra-pop__checklist">
                          {p.models.map((m) => {
                            const k = keyOf(p.id, m.id)
                            const on = ultra.allowedModels.includes(k)
                            return (
                              <li key={k}>
                                <label className={cx('ultra-pop__check', on && 'is-on')}>
                                  <input
                                    type="checkbox"
                                    checked={on}
                                    onChange={() => toggleModel(p.id, m.id)}
                                    className="ultra-pop__cbox"
                                  />
                                  <span className="ultra-pop__check-label truncate" title={m.id}>
                                    {modelLabel(m, m.id)}
                                  </span>
                                </label>
                              </li>
                            )
                          })}
                        </ul>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>

            <Field
              label="Agent limit"
              description={`Most helpers the host may dispatch at once. 1 to ${MAX_ULTRACODE_AGENTS}.`}
              htmlFor="ultra-limit"
            >
              <NumberInput
                id="ultra-limit"
                className="set-w-sm"
                value={ultra.agentLimit}
                min={1}
                max={MAX_ULTRACODE_AGENTS}
                step={1}
                onCommit={(v) => v !== undefined && update({ agentLimit: v })}
              />
            </Field>
          </div>
        </div>
      </Popover>
    </>
  )
}
