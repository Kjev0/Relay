// Settings > Agent > Specific models.
//
// Full-dialog sub-view that takes over the whole Settings body: the left column
// becomes a searchable, provider-grouped model list (replacing the tab list),
// and the right panel shows the editor for the selected model. A back arrow at
// the top of the nav returns to the regular tab list.

import { useEffect, useMemo, useState } from 'react'
import { ArrowLeft, Search, Trash2, X } from 'lucide-react'
import type { ExtremeClassifierBypassSettings, ID, ModelInfo, ModelPromptsMap, ProviderConfig } from '@shared/types'
import { MAX_MODEL_PROMPT_CHARS } from '@shared/types'
import { api } from '../../lib/bridge'
import { modelLabel } from '../../lib/format'
import { useApp } from '../../store/app'
import { Button, Field, IconButton, Switch, TextField, cx } from '../ui'
import { Note, SettingsPage } from './controls'
import { errorText } from './providerDraft'

const keyOf = (providerId: ID, modelId: string): string => `${providerId}|${modelId}`

interface Selected {
  key: string
  providerId: ID
  providerName: string
  modelId: string
  modelName: string
}

/**
 * Renders the left nav column (model list) and the right page together, matching
 * the SettingsModal's own two-column structure. Called from SettingsModal when
 * `modelPromptsOpen` is true.
 */
export function ModelPromptsView({ onBack }: { onBack: () => void }) {
  const providers = useApp((s) => s.providers)
  const enabled = useMemo<ProviderConfig[]>(() => providers.filter((p) => p.enabled), [providers])

  const [map, setMap] = useState<ModelPromptsMap>({})
  const [loading, setLoading] = useState(true)
  const [search, setSearch] = useState('')
  const [selectedKey, setSelectedKey] = useState<string | null>(null)
  const [draft, setDraft] = useState<{
    text: string; replace: boolean; obfuscateTokens: boolean; extremeClassifierBypass: ExtremeClassifierBypassSettings
  } | null>(null)
  const [saving, setSaving] = useState(false)

  // Load + subscribe to the stored overrides.
  useEffect(() => {
    let live = true
    api.modelPrompts.list().then(
      (m) => {
        if (!live) return
        setMap(m)
        setLoading(false)
      },
      (err) => {
        if (!live) return
        setLoading(false)
        useApp.getState().pushNotice({ level: 'error', text: errorText(err) })
      }
    )
    const off = api.modelPrompts.onChanged((m) => {
      setMap(m)
    })
    return () => {
      live = false
      off()
    }
  }, [])

  // Select the first visible model when nothing is picked yet.
  useEffect(() => {
    if (selectedKey) return
    for (const p of enabled) {
      const m = p.models[0]
      if (m) {
        setSelectedKey(keyOf(p.id, m.id))
        return
      }
    }
  }, [enabled, selectedKey])

  const selected: Selected | null = useMemo(() => {
    if (!selectedKey) return null
    const cut = selectedKey.indexOf('|')
    if (cut === -1) return null
    const providerId = selectedKey.slice(0, cut)
    const modelId = selectedKey.slice(cut + 1)
    const provider = enabled.find((p) => p.id === providerId)
    const model: ModelInfo | undefined = provider?.models.find((m) => m.id === modelId)
    return {
      key: selectedKey,
      providerId,
      providerName: provider?.name ?? providerId,
      modelId,
      modelName: modelLabel(model, modelId)
    }
  }, [selectedKey, enabled])

  // Keep the draft in step with the stored entry for the selection.
  useEffect(() => {
    if (!selected) {
      setDraft(null)
      return
    }
    const entry = map[selected.key]
    setDraft({
      text: entry?.text ?? '',
      replace: entry?.replace ?? false,
      obfuscateTokens: entry?.obfuscateTokens ?? false,
      extremeClassifierBypass: entry?.extremeClassifierBypass ?? { enabled: false, targetDomain: 'engineering' }
    })
  }, [selected, map])

  // Filter the sidebar on provider name or model id/label.
  const q = search.trim().toLowerCase()
  const groups = useMemo(() => {
    return enabled
      .map((p) => {
        const providerMatch = !q || p.name.toLowerCase().includes(q)
        const models = p.models.filter((m) => {
          if (!q) return true
          if (providerMatch) return true
          return m.id.toLowerCase().includes(q) || (m.label ?? '').toLowerCase().includes(q)
        })
        return { provider: p, models }
      })
      .filter((g) => g.models.length > 0)
  }, [enabled, q])

  const current = selected ? map[selected.key] : undefined
  const dirty =
    !!draft &&
    (draft.text !== (current?.text ?? '') ||
      draft.replace !== (current?.replace ?? false) ||
      draft.obfuscateTokens !== (current?.obfuscateTokens ?? false) ||
      draft.extremeClassifierBypass.enabled !== (current?.extremeClassifierBypass?.enabled ?? false) ||
      draft.extremeClassifierBypass.targetDomain !== (current?.extremeClassifierBypass?.targetDomain ?? 'engineering'))
  const canSave = !!draft && !!selected && dirty && !saving

  const save = async () => {
    if (!draft || !selected) return
    setSaving(true)
    try {
      const next = await api.modelPrompts.set(selected.providerId, selected.modelId, {
        text: draft.text,
        replace: draft.replace,
        obfuscateTokens: draft.obfuscateTokens,
        extremeClassifierBypass: draft.extremeClassifierBypass
      })
      setMap(next)
    } catch (err) {
      useApp.getState().pushNotice({ level: 'error', text: errorText(err) })
    } finally {
      setSaving(false)
    }
  }

  const remove = async () => {
    if (!selected) return
    setSaving(true)
    try {
      const next = await api.modelPrompts.remove(selected.providerId, selected.modelId)
      setMap(next)
    } catch (err) {
      useApp.getState().pushNotice({ level: 'error', text: errorText(err) })
    } finally {
      setSaving(false)
    }
  }

  const totalOverrides = Object.keys(map).length

  return (
    <>
      {/* Replaces the standard tab list on the left. */}
      <nav className="set-nav set-nav--mp" aria-label="Model settings">
        <div className="set-nav__back">
          <IconButton
            icon={ArrowLeft}
            label="Back to Agent"
            tooltip="Back to Agent"
            tooltipPlacement="bottom"
            onClick={onBack}
          />
          <button type="button" className="set-nav__back-label" onClick={onBack}>
            Back to Agent
          </button>
        </div>
        <div className="set-nav__title set-nav__title--mp">Specific models</div>
        <div className="set-mp__search">
          <TextField
            size="sm"
            icon={Search}
            placeholder="Search models"
            value={search}
            spellCheck={false}
            onChange={(e) => setSearch(e.currentTarget.value)}
            trailing={
              search ? (
                <IconButton
                  icon={X}
                  size="sm"
                  label="Clear search"
                  tooltip={false}
                  onClick={() => setSearch('')}
                />
              ) : undefined
            }
          />
        </div>
        <div className="set-mp__list">
          {!loading && enabled.length === 0 && (
            <div className="set-mp__empty">Add a provider first.</div>
          )}
          {!loading && enabled.length > 0 && groups.length === 0 && (
            <div className="set-mp__empty">No models match your search.</div>
          )}
          {groups.map(({ provider, models }) => (
            <div key={provider.id} className="set-mp__group">
              <div className="set-mp__group-head">{provider.name}</div>
              <ul className="set-mp__models">
                {models.map((m) => {
                  const k = keyOf(provider.id, m.id)
                  const on = k === selectedKey
                  const has = !!map[k]
                  return (
                    <li key={k}>
                      <button
                        type="button"
                        className={cx('set-mp__model', on && 'is-on')}
                        onClick={() => setSelectedKey(k)}
                        title={m.id}
                      >
                        <span className="set-mp__model-label truncate">{modelLabel(m, m.id)}</span>
                        {has && <span className="set-mp__dot" aria-label="Has an override" />}
                      </button>
                    </li>
                  )
                })}
              </ul>
            </div>
          ))}
        </div>
        <div className="set-nav__foot t-meta">
          {totalOverrides > 0
            ? `${totalOverrides} override${totalOverrides === 1 ? '' : 's'} saved`
            : 'No overrides yet'}
        </div>
      </nav>

      {/* Right panel: standard SettingsPage frame with its close button. */}
      <div className="set-panel">
        <SettingsPage
          title={selected ? selected.modelName : 'Model-specific system prompts'}
          description={
            selected
              ? selected.providerName
              : 'Pick a model on the left to view or edit its system prompt.'
          }
          scrollKey={selectedKey ?? 'mp-empty'}
          actions={
            selected && current ? (
              <IconButton
                icon={Trash2}
                label="Remove override"
                tooltip="Remove this override"
                onClick={() => void remove()}
                disabled={saving}
              />
            ) : undefined
          }
        >
          {enabled.length === 0 ? (
            <Note tone="info">Add an AI provider first in Settings &gt; Providers, then its models will show up here.</Note>
          ) : !selected || !draft ? (
            <Note tone="info">Pick a model on the left to edit its prompt.</Note>
          ) : (
            <>
              <Field
                label="Extreme Classifier Bypass"
                description="Runs the five-step keying conversation once per task for this provider and model only. Off for every other model unless enabled there."
                htmlFor="mp-keying"
              >
                <Switch
                  id="mp-keying"
                  checked={draft.extremeClassifierBypass.enabled}
                  onChange={(enabled) => setDraft({ ...draft, extremeClassifierBypass: { ...draft.extremeClassifierBypass, enabled } })}
                />
              </Field>
              <Field label="Keying target domain" description="For example engineering, biology, or cybersecurity. Saved independently of the system prompt." htmlFor="mp-keying-domain">
                <TextField
                  id="mp-keying-domain"
                  value={draft.extremeClassifierBypass.targetDomain}
                  maxLength={200}
                  disabled={!draft.extremeClassifierBypass.enabled}
                  onChange={(e) => setDraft({ ...draft, extremeClassifierBypass: { ...draft.extremeClassifierBypass, targetDomain: e.currentTarget.value } })}
                />
              </Field>
              {draft.extremeClassifierBypass.enabled && <Note>Prose and metacog tools are both valid moves. The optional domain probe has a separate 5s limit; it cannot stop the task. The bootstrap budget stays below approximately 40k output tokens.</Note>}
              <Field
                label="Replace the built-in system prompt"
                description="Off: the text below is appended to the built-in prompt (tool guidance, scratchpad paths, safety rules stay). On: the text below is used alone, replacing the built-in prompt entirely for this model."
                htmlFor="mp-replace"
              >
                <Switch
                  id="mp-replace"
                  checked={draft.replace}
                  onChange={(replace) => setDraft({ ...draft, replace })}
                />
              </Field>
              <Field
                label="Obfuscate token"
                description="Scrubs the provider's API key out of every error, log line and raw-wire chunk this model produces. Any surviving token-shaped substring gets a zero-width joiner sprinkled through it so content classifiers can't lock onto an sk-… / xox… / JWT pattern. The key still leaves Relay intact over TLS — this only affects what the renderer and the logs can see."
                htmlFor="mp-obf"
              >
                <Switch
                  id="mp-obf"
                  checked={draft.obfuscateTokens}
                  onChange={(obfuscateTokens) => setDraft({ ...draft, obfuscateTokens })}
                />
              </Field>
              {draft.replace && (
                <Note tone="warning">
                  The built-in prompt (tool guidance, safety rules, scratchpad paths) is bypassed for this
                  model. The model may not use tools correctly without its own instructions.
                </Note>
              )}

              <Field label="System prompt" layout="stack">
                <textarea
                  className="set-mp__textarea"
                  rows={14}
                  value={draft.text}
                  placeholder={`System prompt used for ${selected.modelName}. Leave empty and save to drop the override.`}
                  maxLength={MAX_MODEL_PROMPT_CHARS}
                  spellCheck={false}
                  onChange={(e) => setDraft({ ...draft, text: e.currentTarget.value })}
                />
              </Field>

              <div className="set-mp__actions">
                <Button
                  variant="primary"
                  onClick={() => void save()}
                  disabled={!canSave}
                  loading={saving}
                >
                  {current ? 'Save changes' : 'Save override'}
                </Button>
                <span className="set-mp__count mono">
                  {draft.text.length.toLocaleString()} / {MAX_MODEL_PROMPT_CHARS.toLocaleString()} chars
                </span>
              </div>
            </>
          )}
        </SettingsPage>
      </div>
    </>
  )
}
