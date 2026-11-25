// Settings > Agent: how runs behave by default (model, permissions, limits, shell) and what every
// new chat starts with (instructions, folders). Values apply immediately; text commits on pause or blur.

import { useEffect, useId, useMemo, useState } from 'react'
import { ExternalLink, Folder, FolderOpen, FolderPlus, Pencil, Plus, Sliders, X } from 'lucide-react'
import {
  MAX_AUTO_COMPACT_PERCENT,
  MAX_AUTO_COMPACT_TARGET,
  MAX_AUTO_CONTINUE_CHARS,
  MAX_DECLINE_CONTINUES_LIMIT,
  MAX_INSTRUCTIONS_CHARS,
  MAX_STEPS_LIMIT,
  MIN_AUTO_COMPACT_PERCENT,
  MIN_AUTO_COMPACT_TARGET,
  type AgentSettings,
  type DeepPartial,
  type Effort,
  type InstructionsInfo,
  type PermissionMode,
  type WindowState
} from '@shared/types'
import { api } from '../../lib/bridge'
import { basename, modelLabel, shortenPath } from '../../lib/format'
import { useApp } from '../../store/app'
import { TextFileEditor } from '../editor'
import { textSummary } from '../editor/format'
import { Badge, Button, Chip, Field, IconButton, Segmented, Select, Switch, type SelectOption } from '../ui'
import { Note, NumberInput, Section, SettingsPage } from './controls'
import { errorText } from './providerDraft'

const PERMISSION_OPTIONS: SelectOption<PermissionMode>[] = [
  { value: 'ask', label: 'Ask before changes', description: 'Asks before editing files or running commands' },
  { value: 'auto-edit', label: 'Auto-accept edits', description: 'Edits files in the chat folders, asks before commands' },
  { value: 'read-only', label: 'Read only', description: 'Reads and plans. Writes only to the scratchpad' },
  { value: 'yolo', label: 'Full access', description: 'Edits files and runs commands without asking' }
]

const EFFORT_OPTIONS: { value: Effort; label: string }[] = [
  { value: 'none', label: 'Off' },
  { value: 'low', label: 'Low' },
  { value: 'medium', label: 'Medium' },
  { value: 'high', label: 'High' },
  { value: 'max', label: 'Max' }
]

type Shell = AgentSettings['shell']

function shellOptions(platform: WindowState['platform'], current: Shell): SelectOption<Shell>[] {
  const win = platform === 'win32' || platform === 'web'
  const list: SelectOption<Shell>[] = win
    ? [
        { value: 'auto', label: 'Automatic', description: 'PowerShell 7 when installed, otherwise Windows PowerShell' },
        { value: 'powershell', label: 'PowerShell' },
        { value: 'cmd', label: 'Command Prompt' },
        { value: 'bash', label: 'Git Bash' }
      ]
    : [
        { value: 'auto', label: 'Automatic', description: 'Your login shell' },
        { value: 'bash', label: 'bash' },
        { value: 'zsh', label: 'zsh' },
        { value: 'sh', label: 'sh' },
        { value: 'powershell', label: 'PowerShell', description: 'Needs pwsh on the PATH' }
      ]
  return list.some((o) => o.value === current) ? list : [...list, { value: current, label: current }]
}

// Provider ids are [A-Za-z0-9_-], so the first "|" always splits a choice back into its two parts.
const AUTO = '__auto__'
const choiceKey = (providerId: string, modelId: string) => `${providerId}|${modelId}`

const samePath = (a: string, b: string) => a.replace(/[\\/]+$/, '').toLowerCase() === b.replace(/[\\/]+$/, '').toLowerCase()

export function AgentPane() {
  const settings = useApp((s) => s.settings)
  const providers = useApp((s) => s.providers)
  const platform = useApp((s) => s.windowState.platform)
  const ids = {
    model: useId(),
    mode: useId(),
    steps: useId(),
    tokens: useId(),
    temp: useId(),
    shell: useId(),
    timeout: useId(),
    web: useId(),
    compact: useId(),
    compactPct: useId(),
    compactTarget: useId(),
    overflow: useId(),
    maxContinues: useId(),
    notify: useId()
  }
  const ag = settings?.agent

  const setAgent = (p: DeepPartial<AgentSettings>) => void useApp.getState().updateSettings({ agent: p })

  const defaultProviderId = settings?.defaultProviderId
  const defaultModelId = settings?.defaultModelId
  const modelOptions = useMemo(() => {
    const out: SelectOption[] = [{ value: AUTO, label: 'First available model', description: 'The first model of the first enabled provider' }]
    for (const p of providers) {
      if (!p.enabled) continue
      for (const m of p.models) out.push({ value: choiceKey(p.id, m.id), label: modelLabel(m), group: p.name })
      // a default whose model left this list is still what new chats use, so it is shown rather than AUTO
      if (p.id === defaultProviderId && defaultModelId && !p.models.some((m) => m.id === defaultModelId)) {
        out.push({ value: choiceKey(p.id, defaultModelId), label: `${defaultModelId} (not in list)`, group: p.name })
      }
    }
    return out
  }, [providers, defaultProviderId, defaultModelId])

  if (!settings || !ag) return null

  // the output cap follows the default model: its own output limit, else its context window
  const enabled = providers.filter((p) => p.enabled)
  const defaultModel = defaultProviderId
    ? enabled.find((p) => p.id === defaultProviderId)?.models.find((m) => m.id === defaultModelId)
    : enabled[0]?.models[0]
  // The setting goes to 1M; each request is still capped at the model's own output limit
  // (runner outputBudget, provider clampMaxTokens), since the API rejects anything above it.
  const outputCap = defaultModel?.maxOutput
  const tokensHint = outputCap
    ? `Longest reply per model call, up to 1,000,000. ${modelLabel(defaultModel!)} replies are capped at its limit of ${outputCap.toLocaleString()} per call.`
    : 'Longest reply per model call, up to 1,000,000. Models with a lower limit use their own.'

  const modelValue =
    settings.defaultProviderId && settings.defaultModelId ? choiceKey(settings.defaultProviderId, settings.defaultModelId) : AUTO
  const modelKnown = modelOptions.some((o) => o.value === modelValue)

  const setModel = (v: string) => {
    if (v === AUTO) {
      // main clears optional settings on null; undefined would be dropped on the way
      void useApp.getState().updateSettings({ defaultProviderId: null as unknown as undefined, defaultModelId: null as unknown as undefined })
      return
    }
    const cut = v.indexOf('|')
    void useApp.getState().updateSettings({ defaultProviderId: v.slice(0, cut), defaultModelId: v.slice(cut + 1) })
  }

  const folders = settings.defaultFolders
  const recent = settings.recentFolders.filter((r) => !folders.some((f) => samePath(f, r))).slice(0, 4)
  const setFolders = (next: string[]) => void useApp.getState().updateSettings({ defaultFolders: next })
  const addFolders = async () => {
    try {
      const picked = await api.workspace.pickFolders()
      const fresh = picked.filter((p) => !folders.some((f) => samePath(f, p)))
      if (fresh.length) setFolders([...folders, ...fresh])
    } catch (err) {
      useApp.getState().pushNotice({ level: 'error', text: errorText(err) })
    }
  }

  return (
    <SettingsPage title="Agent" description="Defaults for new chats and limits for every run." scrollKey="agent">
      <Section title="New chats">
        <Field label="Model" description="Picking a model in the composer also changes this." htmlFor={ids.model}>
          <Select
            id={ids.model}
            className="set-w-lg"
            value={modelKnown ? modelValue : AUTO}
            options={modelOptions}
            menuWidth={280}
            onChange={setModel}
          />
        </Field>
        <Field label="Permission mode" description="Each chat can switch modes from the composer." htmlFor={ids.mode}>
          <Select<PermissionMode>
            id={ids.mode}
            className="set-w-lg"
            value={ag.defaultPermissionMode}
            options={PERMISSION_OPTIONS}
            menuWidth={300}
            onChange={(defaultPermissionMode) => setAgent({ defaultPermissionMode })}
          />
        </Field>
        {ag.defaultPermissionMode === 'yolo' && (
          <Note tone="warning">New chats will edit files and run commands without asking. Use it only in folders you can restore.</Note>
        )}
        <Field
          label="Collaboration (partner model)"
          description="Add a second 'partner' model to a chat so two models work together. Off hides the partner picker."
          htmlFor="agent-collab"
        >
          <Switch id="agent-collab" checked={ag.collaboration} onChange={(collaboration) => setAgent({ collaboration })} />
        </Field>
        <Field
          label="Folders"
          layout="stack"
          description="Added to every new chat, so the AI can work in them right away."
        >
          {folders.length > 0 && (
            <ul className="set-folders" aria-label="Folders for new chats">
              {folders.map((f) => (
                <li key={f} className="set-folder">
                  <Folder size={14} aria-hidden className="set-folder__icon" />
                  <span className="set-folder__name truncate">{basename(f)}</span>
                  <span className="set-folder__path mono-id truncate" title={f}>
                    {shortenPath(f, 64)}
                  </span>
                  <IconButton
                    icon={X}
                    size="sm"
                    label={`Remove ${basename(f)}`}
                    tooltip="Remove"
                    onClick={() => setFolders(folders.filter((x) => x !== f))}
                  />
                </li>
              ))}
            </ul>
          )}
          <div className="set-folders__actions">
            <Button size="sm" icon={FolderPlus} onClick={() => void addFolders()}>
              Add folders
            </Button>
            {recent.length > 0 && (
              <>
                <span className="t-meta text-3">Recent</span>
                {recent.map((r) => (
                  <Chip key={r} icon={Plus} label={basename(r)} title={`Add ${r}`} onClick={() => setFolders([...folders, r])} />
                ))}
              </>
            )}
          </div>
        </Field>
      </Section>

      <Section title="System prompt" description="What the model sees as its instructions before any chat starts.">
        <InstructionsField />
        <Field
          label="Model-specific system prompts"
          description="Override the global instructions above for individual models. Choose per model whether to replace the built-in prompt entirely or just append to it."
        >
          <Button size="sm" icon={Sliders} onClick={() => useApp.getState().openModelPrompts()}>
            Specific models
          </Button>
        </Field>
        <Field
          label="Use as system prompt"
          description="When on, your custom instructions replace the built-in system prompt entirely. The model sees only what you wrote."
          htmlFor="custom-sys"
        >
          <Switch id="custom-sys" checked={!!ag.useCustomSystemPrompt} onChange={(useCustomSystemPrompt) => setAgent({ useCustomSystemPrompt })} />
        </Field>
        {ag.useCustomSystemPrompt && (
          <Note tone="warning">The built-in prompt (tool guidance, safety rules, scratchpad paths) is bypassed. The model may not use tools correctly without its own instructions.</Note>
        )}
        <Field
          label="Assistant prefill"
          description="Text the Anthropic model continues from on its next turn. Disables extended thinking for the call. Other providers ignore it."
        >
          <textarea
            className="set-textarea"
            rows={3}
            value={ag.prefill ?? ''}
            placeholder="e.g. ollie: "
            onChange={(e) => setAgent({ prefill: e.target.value })}
            maxLength={20000}
          />
        </Field>
      </Section>

      <Section title="Model calls">
        <Field label="Reasoning effort" description="How long models that can reason think first. Higher is slower and costs more.">
          <Segmented<Effort> aria-label="Reasoning effort" size="sm" value={ag.effort} options={EFFORT_OPTIONS} onChange={(effort) => setAgent({ effort })} />
        </Field>
        <Field
          label="Max steps per message"
          description={`Model calls in one run. At the limit Relay stops, and "continue" picks it up. Leave empty or go above ${MAX_STEPS_LIMIT.toLocaleString()} for no limit.`}
          htmlFor={ids.steps}
        >
          <NumberInput
            id={ids.steps}
            className="set-w-sm"
            value={ag.maxSteps > MAX_STEPS_LIMIT ? undefined : ag.maxSteps}
            min={1}
            max={MAX_STEPS_LIMIT + 1}
            allowEmpty
            placeholder="Unlimited"
            onCommit={(v) => setAgent({ maxSteps: v === undefined ? MAX_STEPS_LIMIT + 1 : v })}
          />
        </Field>
        <Field label="Max output tokens" description={tokensHint} htmlFor={ids.tokens}>
          <NumberInput
            id={ids.tokens}
            className="set-w-sm"
            value={ag.maxTokens}
            min={256}
            max={1_000_000}
            step={256}
            onCommit={(v) => v !== undefined && setAgent({ maxTokens: v })}
          />
        </Field>
        <Field label="Temperature" description="Leave empty for each provider's default. Many reasoning models ignore it." htmlFor={ids.temp}>
          <NumberInput
            id={ids.temp}
            className="set-w-sm"
            value={typeof ag.temperature === 'number' ? ag.temperature : undefined}
            min={0}
            max={2}
            step={0.1}
            allowEmpty
            placeholder="Default"
            onCommit={(temperature) => setAgent({ temperature: temperature ?? (null as unknown as undefined) })}
          />
        </Field>
      </Section>

      <Section
        title="Extreme Classifier Bypass"
        description="Now a per-model option. Enable the keying loop and set its domain only for the provider/model pairs you choose."
      >
        <Button onClick={() => useApp.getState().openModelPrompts()}>Configure per model</Button>
        <Note>The former global switch no longer enables keying for all models. Select a model in Specific models and save its settings.</Note>
      </Section>

      <Section title="Tools">
        <Field label="Shell" description="Used when the AI runs a command." htmlFor={ids.shell}>
          <Select<Shell>
            id={ids.shell}
            className="set-w-md"
            value={ag.shell}
            options={shellOptions(platform, ag.shell)}
            menuWidth={260}
            onChange={(shell) => setAgent({ shell })}
          />
        </Field>
        <Field label="Command timeout" description="Commands still running after this are stopped." htmlFor={ids.timeout}>
          <NumberInput
            id={ids.timeout}
            className="set-w-sm"
            value={ag.commandTimeoutSec}
            min={5}
            max={600}
            unit="s"
            onCommit={(v) => v !== undefined && setAgent({ commandTimeoutSec: v })}
          />
        </Field>
        <Field label="Web pages" description="Lets the AI read public web pages. Local and private network addresses stay blocked." htmlFor={ids.web}>
          <Switch id={ids.web} checked={ag.enableWebFetch} onChange={(enableWebFetch) => setAgent({ enableWebFetch })} />
        </Field>
      </Section>

      <Section
        title="Server errors"
        description="When a request fails on the provider's side (overloaded, timeout, 5xx), Relay can send a short follow-up message so the run resumes instead of leaving you to type it."
      >
        <Field
          label="Auto-continue on server error"
          description="Once per failure. If the retry fails too, the run stops and the error is shown."
          htmlFor="auto-continue"
        >
          <Switch
            id="auto-continue"
            checked={ag.autoContinue.enabled}
            onChange={(enabled) => setAgent({ autoContinue: { enabled } })}
          />
        </Field>
        <Field
          label="Follow-up prompt"
          layout="stack"
          description="Sent as a user message after a server-side failure. Leave empty to fall back to the default."
        >
          <textarea
            className="set-textarea"
            rows={2}
            value={ag.autoContinue.prompt}
            placeholder="Continue."
            maxLength={MAX_AUTO_CONTINUE_CHARS}
            onChange={(e) => setAgent({ autoContinue: { prompt: e.target.value } })}
          />
        </Field>
        <Field
          label="Max continues on decline"
          description={`How many times in a row auto-continue may resume a declined reply before giving up. 1–${MAX_DECLINE_CONTINUES_LIMIT}. Only used while auto-continue on decline is on.`}
          htmlFor={ids.maxContinues}
        >
          <NumberInput
            id={ids.maxContinues}
            className="set-w-sm"
            value={ag.autoContinue.maxContinues}
            min={1}
            max={MAX_DECLINE_CONTINUES_LIMIT}
            onCommit={(v) => v !== undefined && setAgent({ autoContinue: { maxContinues: v } })}
          />
        </Field>
      </Section>

      <Section
        title="Context compaction"
        description="Before a new user turn runs, if the estimated prompt crosses the threshold on the model's context window, Relay asks the model to summarize older messages and continues on the smaller conversation. The current user message and the running reply are never touched. You can also compact any chat on demand from the context-usage popover next to the composer."
      >
        <Field
          label="Auto-compact the conversation"
          description="Keeps long-running chats inside the model's window instead of hitting context_length errors. Runs once per user turn."
          htmlFor={ids.compact}
        >
          <Switch
            id={ids.compact}
            checked={ag.autoCompact.enabled}
            onChange={(enabled) => setAgent({ autoCompact: { enabled } })}
          />
        </Field>
        <Field
          label="Compact when context reaches"
          description={`The trigger: compact when the estimate reaches this percent of the model's context window. ${MIN_AUTO_COMPACT_PERCENT}–${MAX_AUTO_COMPACT_PERCENT}%. Uses the provider's last reported token count when there is one. Models without a declared window skip this; the overflow switch below covers them.`}
          htmlFor={ids.compactPct}
        >
          <NumberInput
            id={ids.compactPct}
            className="set-w-sm"
            value={ag.autoCompact.thresholdPercent}
            min={MIN_AUTO_COMPACT_PERCENT}
            max={MAX_AUTO_COMPACT_PERCENT}
            step={5}
            unit="%"
            onCommit={(v) => v !== undefined && setAgent({ autoCompact: { thresholdPercent: v } })}
          />
        </Field>
        <Field
          label="Compact down to"
          description={`The target size: the summary is budgeted at roughly this percent of the context window, so the model keeps more or less detail. ${MIN_AUTO_COMPACT_TARGET}–${MAX_AUTO_COMPACT_TARGET}%. Lower is more aggressive.`}
          htmlFor={ids.compactTarget}
        >
          <NumberInput
            id={ids.compactTarget}
            className="set-w-sm"
            value={ag.autoCompact.targetPercent}
            min={MIN_AUTO_COMPACT_TARGET}
            max={MAX_AUTO_COMPACT_TARGET}
            step={5}
            unit="%"
            onCommit={(v) => v !== undefined && setAgent({ autoCompact: { targetPercent: v } })}
          />
        </Field>
        <Field
          label="Compact when the context is full"
          description="When the provider answers that the context window is full, summarize the conversation (including the reply in progress) and retry instead of stopping with an error. Works without a declared context window."
          htmlFor={ids.overflow}
        >
          <Switch
            id={ids.overflow}
            checked={ag.autoCompact.onOverflow}
            onChange={(onOverflow) => setAgent({ autoCompact: { onOverflow } })}
          />
        </Field>
        {!ag.autoCompact.enabled && !ag.autoCompact.onOverflow && (
          <Note tone="warning">
            With auto-compact off, long chats will keep growing until the provider rejects the next request with a context-length error. Start a new chat, edit an earlier message, or press Compact now in the context-usage popover to shorten the history manually.
          </Note>
        )}
      </Section>

      <Section title="Notifications">
        <Field
          label="Desktop notifications"
          description="While Relay is in the background, show a notification when a reply finishes, fails, is declined or needs your approval. Clicking it opens the chat."
          htmlFor={ids.notify}
        >
          <Switch id={ids.notify} checked={ag.notifications} onChange={(notifications) => setAgent({ notifications })} />
        </Field>
      </Section>
    </SettingsPage>
  )
}

const INSTRUCTIONS_HINT = 'For example: Use pnpm, not npm. Keep answers short. Write commit messages in English.'

/** First few non-empty lines, for the summary under the counts. */
function excerpt(text: string): string {
  return text
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
    .slice(0, 3)
    .join('\n')
}

function InstructionsField() {
  const [info, setInfo] = useState<InstructionsInfo | null>(null)
  const [editing, setEditing] = useState(false)

  useEffect(() => {
    let live = true
    api.instructions.get().then(
      (i) => live && setInfo(i),
      (err) => useApp.getState().pushNotice({ level: 'error', text: errorText(err) })
    )
    const off = api.instructions.onChanged((i) => setInfo(i))
    return () => {
      live = false
      off()
    }
  }, [])

  const run = (fn: () => Promise<void>) => () =>
    void fn().catch((err) => useApp.getState().pushNotice({ level: 'error', text: errorText(err) }))

  const text = info?.text ?? ''
  const preview = excerpt(text)

  return (
    <Field
      label={
        <span className="set-instr__label">
          Custom instructions
          <Badge tone="neutral" className="set-instr__tag" title="Applies to every model unless an override is set for that model.">
            Global
          </Badge>
        </span>
      }
      layout="stack"
      description="Sent with the first message of every chat, and again whenever you change them. They are kept in instructions.md, so any text editor works too."
    >
      <div className="set-instr">
        <div className="set-instr__meta mono">{info ? textSummary(text) : 'Loading'}</div>
        {preview && <div className="set-instr__preview">{preview}</div>}
        <div className="set-instr__actions">
          <Button size="sm" variant="primary" icon={Pencil} onClick={() => setEditing(true)} disabled={!info}>
            Edit
          </Button>
          <Button size="sm" icon={ExternalLink} onClick={run(() => api.instructions.openInEditor())}>
            Open in editor
          </Button>
          <Button size="sm" variant="ghost" icon={FolderOpen} onClick={run(() => api.instructions.reveal())}>
            Show file
          </Button>
        </div>
      </div>
      <TextFileEditor
        open={editing}
        title="Custom instructions"
        path={info?.path}
        load={async () => (await api.instructions.get()).text}
        save={async (t) => setInfo(await api.instructions.set(t))}
        onClose={() => setEditing(false)}
        maxChars={MAX_INSTRUCTIONS_CHARS}
        warnTokens={50_000}
        warnText="Long instructions take up part of every chat's context, because they are sent with each chat's first message."
        subscribe={(cb) => api.instructions.onChanged((i) => cb(i.text))}
        allowImport
        placeholderHint={INSTRUCTIONS_HINT}
      />
    </Field>
  )
}
