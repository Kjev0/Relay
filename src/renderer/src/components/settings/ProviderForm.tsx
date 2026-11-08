// Add or edit one provider. Unlike the rest of Settings this form has an explicit Save: a half-typed
// key or URL must never reach main. Fetch models and Test connection save first, because main
// talks to the provider with the stored config and key.

import { useEffect, useId, useMemo, useRef, useState, type FormEvent, type ReactNode } from 'react'
import { ChevronRight, Eye, EyeOff, Plug, Plus, RefreshCw, Search, Trash2, Undo2, Wrench, X } from 'lucide-react'
import type { ModelInfo, ProviderConfig, ProviderDefinitionInfo, ProviderField } from '@shared/types'
import { api } from '../../lib/bridge'
import { formatContextWindow, plural } from '../../lib/format'
import { useApp } from '../../store/app'
import { Button, Field, IconButton, Select, Spinner, Switch, TextField, cx } from '../ui'
import { ExternalLink, KeyStorageWarning, Note, NumberInput, Section, SettingsPage, useKeyStorageSecure } from './controls'
import {
  draftFromConfig,
  errorText,
  headerRow,
  keyRequired,
  toUpsert,
  validateDraft,
  type Extra,
  type ProviderDraft
} from './providerDraft'

type TestResult = { ok: boolean; message: string }

interface Parked {
  /** The draft as last saved (or as opened). */
  clean: ProviderDraft
  draft: ProviderDraft
}

/**
 * Unsaved edits, kept while Settings is closed or shows another tab, so Escape or a stray click on the
 * backdrop never throws a pasted key away. Saving or leaving the form clears it.
 */
let parked: Parked | null = null

const sameDraft = (a: ProviderDraft, b: ProviderDraft) => JSON.stringify(a) === JSON.stringify(b)

/** The form to reopen with its unsaved edits, unless its provider was deleted in the meantime. */
export function parkedProviderForm(providers: ProviderConfig[]): Parked | null {
  const p = parked
  if (p?.clean.id && !providers.some((x) => x.id === p.clean.id)) parked = null
  return parked
}

export function ProviderForm({ initial, clean: cleanProp, onDone }: { initial: ProviderDraft; clean?: ProviderDraft; onDone: () => void }) {
  const definitions = useApp((s) => s.definitions)
  const presets = useApp((s) => s.presets)
  const [draft, setDraft] = useState(initial)
  const [busy, setBusy] = useState<null | 'save' | 'fetch' | 'test' | 'delete'>(null)
  const [error, setError] = useState<string | null>(null)
  const [test, setTest] = useState<TestResult | null>(null)
  const [modelNote, setModelNote] = useState<string | null>(null)
  const [confirmDelete, setConfirmDelete] = useState(false)
  const [showKey, setShowKey] = useState(false)
  const [showHeaders, setShowHeaders] = useState(initial.headers.length > 0)
  const ids = { name: useId(), key: useId(), url: useId() }
  const clean = useRef(cleanProp ?? initial)

  useEffect(() => {
    parked = sameDraft(draft, clean.current) ? null : { clean: clean.current, draft }
  }, [draft])

  const leave = () => {
    parked = null
    onDone()
  }

  const def = definitions.find((d) => d.kind === draft.kind)
  const preset = draft.presetId ? presets.find((p) => p.id === draft.presetId) : undefined
  const needsKey = keyRequired(draft.kind, draft.presetId, definitions, presets, draft.extra)
  const keyUrl = preset?.keyUrl ?? def?.keyUrl
  const canFetch = !!def?.canListModels && draft.extra.listModels !== false
  const isNew = !draft.id
  const savedName = useApp((s) => s.providers.find((p) => p.id === draft.id)?.name)

  const patch = (p: Partial<ProviderDraft>) => setDraft((d) => ({ ...d, ...p }))
  const setExtra = (key: string, value: string | number | boolean) => setDraft((d) => ({ ...d, extra: { ...d.extra, [key]: value } }))

  /** Saves the draft; returns the provider id, or null after showing why it could not be saved. */
  const persist = async (): Promise<string | null> => {
    const problem = validateDraft(draft, def)
    if (problem || !def) {
      setError(problem)
      return null
    }
    setError(null)
    try {
      const cfg = await useApp.getState().upsertProvider(toUpsert(draft, def))
      const saved = draftFromConfig(cfg)
      clean.current = saved
      // saved now, even when Settings was closed while it saved
      parked = null
      setDraft(saved)
      return cfg.id
    } catch (err) {
      setError(errorText(err))
      return null
    }
  }

  const run = async (kind: 'save' | 'fetch' | 'test', fn: (id: string) => Promise<void>) => {
    setBusy(kind)
    try {
      const id = await persist()
      if (id) await fn(id)
    } finally {
      setBusy(null)
    }
  }

  const save = (e?: FormEvent) => {
    e?.preventDefault()
    if (busy) return
    void run('save', async () => leave())
  }

  const fetchModels = () =>
    run('fetch', async (id) => {
      setModelNote(null)
      try {
        const models = await useApp.getState().refreshModels(id)
        patch({ models })
        setModelNote(models.length ? `Found ${plural(models.length, 'model')}.` : 'The server returned no models.')
      } catch (err) {
        setError(errorText(err))
      }
    })

  const testConnection = () =>
    run('test', async (id) => {
      setTest(null)
      try {
        setTest(await api.providers.test(id))
      } catch (err) {
        setTest({ ok: false, message: errorText(err) })
      }
    })

  const remove = async () => {
    if (!draft.id) return
    setBusy('delete')
    await useApp.getState().removeProvider(draft.id)
    setBusy(null)
    leave()
  }

  const title = isNew ? `New ${draft.name.trim() || def?.label || 'provider'}` : savedName ?? draft.name
  const footer = confirmDelete ? (
    <>
      <span className="set-foot__text">Delete {savedName ?? draft.name} and its stored key?</span>
      <Button variant="ghost" onClick={() => setConfirmDelete(false)}>
        Cancel
      </Button>
      <Button variant="danger" icon={Trash2} loading={busy === 'delete'} onClick={() => void remove()}>
        Delete
      </Button>
    </>
  ) : (
    <>
      {!isNew && (
        <Button variant="ghost" icon={Trash2} className="set-foot__delete" disabled={!!busy} onClick={() => setConfirmDelete(true)}>
          Delete provider
        </Button>
      )}
      <span className="set-foot__spacer" />
      <Button variant="ghost" onClick={leave} disabled={busy === 'save'}>
        Cancel
      </Button>
      <Button variant="primary" type="submit" form="set-prov-form" loading={busy === 'save'} disabled={!!busy && busy !== 'save'}>
        {isNew ? 'Add provider' : 'Save'}
      </Button>
    </>
  )

  return (
    <SettingsPage
      title={title}
      description={
        <span className="set-form__links">
          <span>{def?.label ?? draft.kind}</span>
          {def?.docsUrl && <ExternalLink href={def.docsUrl}>API docs</ExternalLink>}
        </span>
      }
      onBack={leave}
      backLabel="Back to providers"
      footer={footer}
      scrollKey={`form-${draft.id ?? 'new'}`}
    >
      <form id="set-prov-form" className="set-form" onSubmit={save} noValidate>
        {/* Enter in any field saves, like a native form */}
        <Section title="Connection">
          <Field label="Name" htmlFor={ids.name}>
            <TextField id={ids.name} className="set-w-lg" value={draft.name} maxLength={80} onChange={(e) => patch({ name: e.currentTarget.value })} />
          </Field>
          <KeyField
            id={ids.key}
            draft={draft}
            needsKey={needsKey}
            keyUrl={keyUrl}
            show={showKey}
            onToggleShow={() => setShowKey((v) => !v)}
            onChange={patch}
          />
          {def?.baseUrlEditable && (
            <Field
              label="Base URL"
              htmlFor={ids.url}
              layout="stack"
              description={
                preset?.baseUrl || def.defaultBaseUrl
                  ? 'Change it only for a proxy, a gateway or a self-hosted server.'
                  : 'The address of your server. For OpenAI-style servers it usually ends in /v1.'
              }
            >
              <TextField
                id={ids.url}
                mono
                value={draft.baseUrl}
                placeholder={preset?.baseUrl ?? def.defaultBaseUrl ?? 'http://127.0.0.1:8000/v1'}
                autoComplete="off"
                onChange={(e) => patch({ baseUrl: e.currentTarget.value })}
              />
            </Field>
          )}
          <div className="set-test">
            <Button icon={Plug} loading={busy === 'test'} disabled={!!busy && busy !== 'test'} onClick={() => void testConnection()}>
              Test connection
            </Button>
            {busy === 'test' ? (
              <span className="set-test__msg t-meta">Saving and contacting {draft.name.trim() || 'the provider'}</span>
            ) : test ? (
              <Note tone={test.ok ? 'success' : 'danger'} live className="set-test__msg">
                {test.message}
              </Note>
            ) : (
              <span className="set-test__msg t-meta">Saves the form, then sends a tiny request.</span>
            )}
          </div>
        </Section>

        <ModelsSection
          models={draft.models}
          onChange={(models) => patch({ models })}
          canFetch={canFetch}
          fetching={busy === 'fetch'}
          disabled={!!busy}
          onFetch={() => void fetchModels()}
          note={modelNote}
          emptyHint={
            canFetch
              ? 'Fetch the list from the provider, or add model ids by hand.'
              : 'This provider cannot list its models. Add the ids you want to use, such as deployment names.'
          }
        />

        {def?.extraFields && def.extraFields.length > 0 && <OptionsSection def={def} extra={draft.extra} onChange={setExtra} />}

        <section className="set-section">
          <button type="button" className="set-disclosure" aria-expanded={showHeaders} onClick={() => setShowHeaders((v) => !v)}>
            <ChevronRight size={14} aria-hidden className="set-disclosure__chev" />
            <span>Extra headers</span>
            {draft.headers.length > 0 && <span className="set-disclosure__count num">{draft.headers.length}</span>}
          </button>
          {showHeaders && <HeadersEditor draft={draft} onChange={patch} />}
        </section>

        {error && (
          <Note tone="danger" live className="set-form__error">
            {error}
          </Note>
        )}
      </form>
    </SettingsPage>
  )
}

function KeyField({
  id,
  draft,
  needsKey,
  keyUrl,
  show,
  onToggleShow,
  onChange
}: {
  id: string
  draft: ProviderDraft
  needsKey: boolean
  keyUrl?: string
  show: boolean
  onToggleShow: () => void
  onChange: (p: Partial<ProviderDraft>) => void
}) {
  const stored = draft.hasKey && !draft.removeKey
  const secure = useKeyStorageSecure()
  let hint: ReactNode
  if (draft.removeKey) {
    hint = (
      <span className="set-key__hint">
        The stored key is deleted when you save.
        <Button variant="ghost" size="sm" icon={Undo2} onClick={() => onChange({ removeKey: false })}>
          Keep it
        </Button>
      </span>
    )
  } else if (stored) {
    hint = (
      <span className="set-key__hint">
        A key is stored. Leave this empty to keep it.
        <Button variant="ghost" size="sm" icon={X} onClick={() => onChange({ removeKey: true, apiKey: '' })}>
          Remove key
        </Button>
      </span>
    )
  } else if (secure) {
    hint = 'Encrypted with your system keychain and kept on this computer. Prism never shows it again.'
  } else {
    // also while main has not answered yet: never claim encryption before it is confirmed
    hint = 'Kept on this computer. Prism never shows it again.'
  }
  if (secure === false) {
    hint = (
      <>
        {hint}
        <KeyStorageWarning className="set-key__warn" />
      </>
    )
  }

  return (
    <Field
      layout="stack"
      htmlFor={id}
      label={
        <span className="set-key__label">
          <span>{needsKey ? 'API key' : 'API key (optional)'}</span>
          {keyUrl && <ExternalLink href={keyUrl}>Get a key</ExternalLink>}
        </span>
      }
    >
      <TextField
        id={id}
        mono
        type={show ? 'text' : 'password'}
        autoComplete="off"
        spellCheck={false}
        value={draft.apiKey}
        disabled={draft.removeKey}
        placeholder={
          draft.removeKey ? 'Removed when you save' : stored ? 'Stored key' : needsKey ? 'Paste your API key' : 'Only if your server asks for one'
        }
        onChange={(e) => onChange({ apiKey: e.currentTarget.value })}
        hint={hint}
        trailing={
          <IconButton
            icon={show ? EyeOff : Eye}
            size="sm"
            label={show ? 'Hide key' : 'Show key'}
            tooltip={false}
            disabled={!draft.apiKey}
            onClick={onToggleShow}
          />
        }
      />
    </Field>
  )
}

function ModelsSection({
  models,
  onChange,
  canFetch,
  fetching,
  disabled,
  onFetch,
  note,
  emptyHint
}: {
  models: ModelInfo[]
  onChange: (models: ModelInfo[]) => void
  canFetch: boolean
  fetching: boolean
  disabled: boolean
  onFetch: () => void
  note: string | null
  emptyHint: string
}) {
  const [filter, setFilter] = useState('')
  const [newId, setNewId] = useState('')
  const [addError, setAddError] = useState<string | null>(null)
  const addId = useId()

  const q = filter.trim().toLowerCase()
  const shown = useMemo(
    () => (q ? models.filter((m) => m.id.toLowerCase().includes(q) || (m.label ?? '').toLowerCase().includes(q)) : models),
    [models, q]
  )

  const update = (id: string, p: Partial<ModelInfo>) => onChange(models.map((m) => (m.id === id ? { ...m, ...p } : m)))

  const add = () => {
    const id = newId.trim()
    if (!id) return
    if (models.some((m) => m.id === id)) {
      setAddError(`${id} is already in the list.`)
      return
    }
    onChange([...models, { id, tools: true }])
    setNewId('')
    setAddError(null)
  }

  return (
    <Section
      title={
        <>
          Models <span className="set-section__count num">{models.length}</span>
        </>
      }
      actions={
        canFetch && (
          <Button size="sm" icon={RefreshCw} loading={fetching} disabled={disabled && !fetching} onClick={onFetch}>
            Fetch models
          </Button>
        )
      }
      description="Turn off Vision or Tools for models that cannot read images or call tools."
    >
      {note && <Note tone="success" live>{note}</Note>}
      {models.length > 8 && (
        <TextField
          size="sm"
          icon={Search}
          className="set-models__filter"
          placeholder="Filter models"
          aria-label="Filter models"
          value={filter}
          onChange={(e) => setFilter(e.currentTarget.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') e.preventDefault()
          }}
        />
      )}
      {models.length === 0 ? (
        <p className="set-models__empty">{fetching ? 'Loading models' : emptyHint}</p>
      ) : (
        <ul className="set-models" aria-label="Models">
          {shown.map((m) => (
            <li key={m.id} className="set-model">
              <span className="set-model__name" title={[m.id, formatContextWindow(m.contextWindow)].filter(Boolean).join(' · ')}>
                {m.label && m.label !== m.id && <span className="set-model__label truncate">{m.label}</span>}
                <span className="set-model__id mono-id truncate">{m.id}</span>
              </span>
              <CapToggle icon={Eye} label="Vision" on={m.vision === true} onChange={(on) => update(m.id, { vision: on })} model={m.id} />
              {/* the agent treats unknown tool support as yes, so only an explicit false is off */}
              <CapToggle icon={Wrench} label="Tools" on={m.tools !== false} onChange={(on) => update(m.id, { tools: on })} model={m.id} />
              <IconButton
                icon={X}
                size="sm"
                label={`Remove ${m.id}`}
                tooltip="Remove"
                onClick={() => onChange(models.filter((x) => x.id !== m.id))}
              />
            </li>
          ))}
          {shown.length === 0 && <li className="set-models__none t-meta">No model matches "{filter.trim()}".</li>}
        </ul>
      )}
      {fetching && models.length > 0 && (
        <p className="set-models__loading t-meta">
          <Spinner size={14} /> Fetching models
        </p>
      )}
      <div className="set-models__add">
        <TextField
          id={addId}
          size="sm"
          mono
          className="set-models__add-field"
          placeholder="Model id, for example llama3.3:70b"
          aria-label="Model id to add"
          value={newId}
          error={addError ?? undefined}
          onChange={(e) => {
            setNewId(e.currentTarget.value)
            setAddError(null)
          }}
          onKeyDown={(e) => {
            // Enter also confirms an IME candidate; keyCode 229 covers browsers that report the composition late
            if (e.nativeEvent.isComposing || e.keyCode === 229) return
            // keep Enter from submitting the provider form
            if (e.key === 'Enter') {
              e.preventDefault()
              add()
            }
          }}
        />
        <Button size="sm" icon={Plus} disabled={!newId.trim()} onClick={add}>
          Add model
        </Button>
      </div>
    </Section>
  )
}

function CapToggle({
  icon: Icon,
  label,
  on,
  onChange,
  model
}: {
  icon: typeof Eye
  label: string
  on: boolean
  onChange: (on: boolean) => void
  model: string
}) {
  return (
    <button
      type="button"
      className={cx('set-cap', on && 'is-on')}
      aria-pressed={on}
      aria-label={`${label} for ${model}`}
      onClick={() => onChange(!on)}
    >
      <Icon size={12} aria-hidden />
      <span>{label}</span>
    </button>
  )
}

function OptionsSection({
  def,
  extra,
  onChange
}: {
  def: ProviderDefinitionInfo
  extra: Extra
  onChange: (key: string, value: string | number | boolean) => void
}) {
  return (
    <Section title="Options" description={`Settings specific to the ${def.label} API.`}>
      {def.extraFields!.map((f) => (
        <ExtraField key={f.key} field={f} value={extra[f.key] ?? f.default} onChange={(v) => onChange(f.key, v)} />
      ))}
    </Section>
  )
}

function ExtraField({ field: f, value, onChange }: { field: ProviderField; value: string | number | boolean | undefined; onChange: (v: string | number | boolean) => void }) {
  const id = useId()
  switch (f.type) {
    case 'toggle':
      return (
        <Field label={f.label} description={f.help} htmlFor={id}>
          <Switch id={id} checked={value === true} onChange={onChange} />
        </Field>
      )
    case 'select':
      return (
        <Field label={f.label} description={f.help} htmlFor={id}>
          <Select<string>
            id={id}
            className="set-w-md"
            value={value === undefined ? undefined : String(value)}
            options={(f.options ?? []).map((o) => ({ value: o.value, label: o.label }))}
            onChange={onChange}
          />
        </Field>
      )
    case 'number': {
      const isInt = typeof f.default !== 'number' || Number.isInteger(f.default)
      return (
        <Field label={f.label} description={f.help} htmlFor={id}>
          <NumberInput
            id={id}
            className="set-w-sm"
            value={typeof value === 'number' ? value : undefined}
            min={0}
            max={1e9}
            step={isInt ? 1 : 0.1}
            placeholder={f.placeholder}
            // an emptied number goes back to the field's default; main merges, so omitting it would keep the old value
            allowEmpty
            onCommit={(v) => onChange(v ?? (typeof f.default === 'number' ? f.default : 0))}
          />
        </Field>
      )
    }
    default: {
      // JSON blobs get the full width; short values such as "10m" sit in the row like the other options
      const wide = /^\s*[[{]/.test(f.placeholder ?? '') || f.type === 'password'
      return (
        <Field label={f.label} description={f.help} htmlFor={id} layout={wide ? 'stack' : 'row'}>
          <TextField
            id={id}
            className={wide ? undefined : 'set-w-md'}
            mono
            type={f.type === 'password' ? 'password' : 'text'}
            autoComplete="off"
            value={typeof value === 'string' ? value : value === undefined ? '' : String(value)}
            placeholder={f.placeholder}
            onChange={(e) => onChange(e.currentTarget.value)}
          />
        </Field>
      )
    }
  }
}

function HeadersEditor({ draft, onChange }: { draft: ProviderDraft; onChange: (p: Partial<ProviderDraft>) => void }) {
  const rows = draft.headers
  const setRow = (key: number, p: { name?: string; value?: string }) => onChange({ headers: rows.map((r) => (r.key === key ? { ...r, ...p } : r)) })
  return (
    <div className="set-headers">
      <p className="set-section__desc">
        Sent with every request to this provider. They are saved as plain text, so put secrets in the API key field.
      </p>
      {rows.map((r) => (
        <div key={r.key} className="set-headers__row">
          <TextField
            size="sm"
            mono
            placeholder="Header-Name"
            aria-label="Header name"
            value={r.name}
            onChange={(e) => setRow(r.key, { name: e.currentTarget.value })}
          />
          <TextField size="sm" mono placeholder="value" aria-label="Header value" value={r.value} onChange={(e) => setRow(r.key, { value: e.currentTarget.value })} />
          <IconButton
            icon={X}
            size="sm"
            label={r.name ? `Remove header ${r.name}` : 'Remove header'}
            tooltip="Remove"
            onClick={() => onChange({ headers: rows.filter((x) => x.key !== r.key) })}
          />
        </div>
      ))}
      <Button size="sm" variant="ghost" icon={Plus} onClick={() => onChange({ headers: [...rows, headerRow()] })}>
        Add header
      </Button>
    </div>
  )
}
