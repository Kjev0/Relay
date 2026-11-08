// Settings > Providers: the configured providers, the "Add provider" chooser and the provider form.
// Everything here is driven by the definitions and presets main sends, so a new provider kind or
// preset shows up without touching this file.

import { useState } from 'react'
import {
  Bot,
  Boxes,
  Brain,
  Cloud,
  Cpu,
  Globe,
  HardDrive,
  KeyRound,
  Network,
  Pencil,
  Plug,
  Plus,
  Server,
  Sparkles,
  Zap,
  type LucideIcon
} from 'lucide-react'
import type { ProviderConfig, ProviderDefinitionInfo, ProviderPreset } from '@shared/types'
import { initials, plural } from '../../lib/format'
import { useApp } from '../../store/app'
import { Badge, Button, IconButton, Switch } from '../ui'
import { KeyStorageWarning, Section, SettingsPage, useKeyStorageSecure } from './controls'
import { ProviderForm, parkedProviderForm } from './ProviderForm'
import {
  draftFromConfig,
  draftFromDefinition,
  draftFromPreset,
  errorText,
  hostOf,
  keyRequired,
  type ProviderDraft
} from './providerDraft'

type View = { name: 'list' } | { name: 'choose' } | { name: 'form'; draft: ProviderDraft; clean?: ProviderDraft }

export function ProvidersPane() {
  const providers = useApp((s) => s.providers)
  const keysSecure = useKeyStorageSecure()
  // a form left with unsaved edits (Settings closed, another tab) opens again as it was
  const [view, setView] = useState<View>(() => {
    const parked = parkedProviderForm(useApp.getState().providers)
    return parked ? { name: 'form', draft: parked.draft, clean: parked.clean } : { name: 'list' }
  })

  const toList = () => setView({ name: 'list' })
  const openForm = (draft: ProviderDraft) => setView({ name: 'form', draft })

  if (view.name === 'form') {
    return (
      <ProviderForm key={view.draft.id ?? view.draft.presetId ?? view.draft.kind} initial={view.draft} clean={view.clean} onDone={toList} />
    )
  }

  if (view.name === 'choose' || providers.length === 0) {
    const first = providers.length === 0
    return (
      <SettingsPage
        title={first ? 'Providers' : 'Add a provider'}
        description={
          first
            ? 'Relay needs at least one AI provider. Pick a service, or an API type for your own server.'
            : 'Pick a service, or an API type for a proxy or a server you run yourself.'
        }
        onBack={first ? undefined : toList}
        backLabel="Back to providers"
        scrollKey="choose"
      >
        <ProviderChooser onPick={openForm} />
      </SettingsPage>
    )
  }

  return (
    <SettingsPage
      title="Providers"
      description="The services and local servers Relay can send chats to."
      actions={
        <Button variant="primary" size="sm" icon={Plus} onClick={() => setView({ name: 'choose' })}>
          Add provider
        </Button>
      }
      scrollKey="list"
    >
      {keysSecure === false && <KeyStorageWarning className="set-prov-warn" />}
      <ul className="set-prov-list" aria-label="Configured providers">
        {providers.map((p) => (
          <ProviderRow key={p.id} provider={p} onEdit={() => openForm(draftFromConfig(p))} />
        ))}
      </ul>
    </SettingsPage>
  )
}

function ProviderRow({ provider: p, onEdit }: { provider: ProviderConfig; onEdit: () => void }) {
  const definitions = useApp((s) => s.definitions)
  const presets = useApp((s) => s.presets)
  const isDefault = useApp((s) => s.settings?.defaultProviderId === p.id)
  const [toggling, setToggling] = useState(false)
  const def = definitions.find((d) => d.kind === p.kind)
  const needsKey = keyRequired(p.kind, p.presetId, definitions, presets, p.extra)
  const host = hostOf(p.baseUrl)
  const kindLabel = def?.label ?? p.kind

  const setEnabled = async (enabled: boolean) => {
    setToggling(true)
    try {
      await useApp.getState().upsertProvider({ id: p.id, kind: p.kind, name: p.name, enabled })
    } catch (err) {
      useApp.getState().pushNotice({ level: 'error', text: errorText(err) })
    } finally {
      setToggling(false)
    }
  }

  return (
    <li className={p.enabled ? 'set-prov-row' : 'set-prov-row is-off'}>
      {/* the row is a mouse shortcut for the Edit button, which is the accessible control */}
      <div className="set-prov-row__main" onClick={onEdit}>
        <ProviderMark name={p.name} def={def} />
        <div className="set-prov-row__text">
          <span className="set-prov-row__name truncate">{p.name}</span>
          <span className="set-prov-row__meta truncate" title={p.baseUrl}>
            {host ? `${kindLabel} · ${host}` : kindLabel}
          </span>
        </div>
      </div>
      <div className="set-prov-row__status">
        {isDefault && <Badge tone="accent">Default</Badge>}
        {p.hasKey ? (
          <Badge tone="success" icon={KeyRound}>
            Key stored
          </Badge>
        ) : (
          <Badge tone={needsKey ? 'warning' : 'neutral'} icon={KeyRound} title={needsKey ? 'This provider needs an API key.' : 'This provider works without a key.'}>
            No key
          </Badge>
        )}
        <Badge mono>{plural(p.models.length, 'model')}</Badge>
      </div>
      <Switch aria-label={`Use ${p.name}`} checked={p.enabled} disabled={toggling} onChange={(on) => void setEnabled(on)} />
      <IconButton icon={Pencil} size="sm" label={`Edit ${p.name}`} tooltip="Edit" onClick={onEdit} />
    </li>
  )
}

const MARK_HUES = ['violet', 'magenta', 'blue', 'cyan', 'teal', 'pink'] as const

function hueFor(seed: string): (typeof MARK_HUES)[number] {
  let h = 0
  for (let i = 0; i < seed.length; i++) h = (h * 31 + seed.charCodeAt(i)) >>> 0
  return MARK_HUES[h % MARK_HUES.length]!
}

/** Lucide icons a provider definition may name as its `icon` (docs/EXTENDING.md lists them). */
const MARK_ICONS: Record<string, LucideIcon> = {
  bot: Bot,
  boxes: Boxes,
  brain: Brain,
  cloud: Cloud,
  cpu: Cpu,
  globe: Globe,
  'hard-drive': HardDrive,
  network: Network,
  plug: Plug,
  server: Server,
  sparkles: Sparkles,
  zap: Zap
}

/**
 * Small monogram tile. The definition's own mark (a monogram such as "An", or a lucide icon name from
 * MARK_ICONS) is used for the provider it names; presets and renamed providers get their initials, so
 * OpenRouter and Groq don't share one mark.
 */
export function ProviderMark({ name, def }: { name: string; def?: ProviderDefinitionInfo }) {
  const ownIcon = def?.icon && name === def.label ? def.icon : null
  const Icon = ownIcon ? MARK_ICONS[ownIcon] : undefined
  const monogram = ownIcon && !Icon && ownIcon.length <= 3 ? ownIcon : null
  // "Ollama (local)" should read "O", not "O(": drop asides and punctuation first
  const plain = name.replace(/\([^)]*\)/g, ' ').replace(/[^\p{L}\p{N}\s._-]/gu, ' ').trim()
  return (
    <span className="set-mark" data-hue={hueFor(name.toLowerCase())} aria-hidden>
      {Icon ? <Icon size={14} /> : (monogram ?? initials(plain || name))}
    </span>
  )
}

const isLocalUrl = (url: string | undefined) => /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:|\/|$)/i.test(url ?? '')

/** Two plain columns of name + one-line description rows: services first, then raw API types. */
function ProviderChooser({ onPick }: { onPick: (draft: ProviderDraft) => void }) {
  const definitions = useApp((s) => s.definitions)
  const presets = useApp((s) => s.presets)
  const defOf = (kind: string) => definitions.find((d) => d.kind === kind)

  const pickPreset = (preset: ProviderPreset) => {
    const def = defOf(preset.kind)
    if (def) onPick(draftFromPreset(preset, def))
  }

  const usable = presets.filter((p) => defOf(p.kind))
  return (
    <>
      <Section title="Services" description="Ready-made setups with the right address and models filled in.">
        <ul className="set-choose" aria-label="Services">
          {usable.map((p) => (
            <li key={p.id}>
              <button type="button" className="set-choose__item" onClick={() => pickPreset(p)}>
                <span className="set-choose__name">
                  <span className="truncate">{p.label}</span>
                  {isLocalUrl(p.baseUrl) && <Badge>Local</Badge>}
                </span>
                <span className="set-choose__desc truncate" title={p.description}>
                  {p.description}
                </span>
              </button>
            </li>
          ))}
        </ul>
      </Section>
      <Section title="API types" description="Start from a protocol when your server or proxy is not listed above.">
        <ul className="set-choose" aria-label="API types">
          {definitions.map((d) => (
            <li key={d.kind}>
              <button type="button" className="set-choose__item" onClick={() => onPick(draftFromDefinition(d))}>
                <span className="set-choose__name">
                  <span className="truncate">{d.label}</span>
                  {!d.needsKey && <Badge>No key</Badge>}
                </span>
                <span className="set-choose__desc truncate" title={d.description}>
                  {d.description}
                </span>
              </button>
            </li>
          ))}
        </ul>
      </Section>
    </>
  )
}
