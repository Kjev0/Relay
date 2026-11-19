# Extending Relay

Providers, presets and tools are plain lists in the main process. Adding one means writing one file and adding one line to a list; the settings form, the model menu, the agent loop and the tool cards pick it up from there. Run `npm run typecheck` after any change.

- [Add a provider kind](#add-a-provider-kind) (a new wire protocol)
- [Add an OpenAI-compatible preset](#add-an-openai-compatible-preset) (a new service on an existing protocol, data only)
- [Add a tool](#add-a-tool)
- [Add a palette](#add-a-palette)
- [Permission levels](#permission-levels)

## Add a provider kind

A provider kind is one implementation of a wire protocol. Relay ships five: `anthropic`, `openai` (Responses API), `gemini`, `ollama` and `openai-compatible` (Chat Completions). Write a new kind only when a service speaks none of these. If it speaks Chat Completions, add a preset instead.

**1. Create `src/main/providers/<name>.ts`** exporting a `ProviderDefinition` (contract in `src/main/providers/types.ts`). It has two parts:

- Static data the settings form renders: `kind`, `label`, `description`, `icon` (two or three letters become a monogram tile; one of the lucide names `bot`, `boxes`, `brain`, `cloud`, `cpu`, `globe`, `hard-drive`, `network`, `plug`, `server`, `sparkles` or `zap` draws that icon instead, and more can be added to `MARK_ICONS` in `src/renderer/src/components/settings/ProvidersPane.tsx`), `defaultBaseUrl`, `baseUrlEditable`, `needsKey`, `keyUrl`, `docsUrl`, `canListModels`, `defaultModels` and optional `extraFields` (extra inputs saved into `config.extra`).
- `stream(ctx, req)`: an async generator that sends one model turn and yields normalized `StreamEvent`s. Optionally `listModels(ctx, signal)` when `canListModels` is true.

A minimal adapter for a made-up text-only API that streams Server-Sent Events:

```ts
// src/main/providers/acme.ts
import { baseUrl, configHeaders, streamSSE } from './http'
import type { ProviderDefinition } from './types'

const DEFAULT_BASE = 'https://api.acme.example'

export const acme: ProviderDefinition = {
  kind: 'acme',
  label: 'Acme AI',
  description: 'Text models from Acme.',
  icon: 'Ac',
  defaultBaseUrl: DEFAULT_BASE,
  baseUrlEditable: false,
  needsKey: true,
  keyUrl: 'https://acme.example/keys',
  canListModels: false,
  // tools: false makes the agent send no tool schemas to this model
  defaultModels: [{ id: 'acme-large', label: 'Acme Large', contextWindow: 128_000, tools: false }],

  async *stream(ctx, req) {
    const messages = req.messages.map((m) => {
      if (m.role === 'user') {
        return { role: 'user', content: m.content.map((p) => (p.type === 'text' ? p.text : '[attachment not supported]')).join('\n') }
      }
      if (m.role === 'assistant') return { role: 'assistant', content: m.text }
      return { role: 'user', content: `Result of ${m.name}: ${m.content}` }
    })
    const events = streamSSE(ctx, {
      url: `${baseUrl(ctx, DEFAULT_BASE)}/v1/generate`,
      headers: { ...configHeaders(ctx), authorization: `Bearer ${ctx.apiKey ?? ''}` },
      body: { model: req.model, system: req.system, messages, max_tokens: req.maxTokens, stream: true },
      signal: req.signal
    })
    for await (const ev of events) {
      const data = JSON.parse(ev.data)
      if (data.type === 'text') yield { type: 'text', delta: data.text }
      if (data.type === 'end') {
        yield { type: 'usage', usage: { inputTokens: data.usage?.input, outputTokens: data.usage?.output } }
        yield { type: 'done', stopReason: data.stop === 'max_tokens' ? 'max_tokens' : 'end' }
      }
    }
  }
}
```

**2. Register it** in `src/main/providers/registry.ts`:

```ts
import { acme } from './acme'

export const PROVIDERS: ProviderDefinition[] = [anthropic, openai, gemini, ollama, openaiCompatible, acme]
```

That is all. "Add provider" in Settings now offers Acme AI, the key is stored encrypted, and its models appear in the model menu.

### What `stream()` receives and must yield

`req` holds `model`, `system`, `messages`, `tools` (JSON Schema specs), `maxTokens`, optional `temperature` and `effort`, and the abort `signal`. `messages` is already provider-neutral:

| Role | Fields |
| --- | --- |
| `user` | `content`: parts of type `text`, `image` (base64) or `document` (PDF, base64) |
| `assistant` | `text`, optional `toolCalls`, optional `replay` (data this same provider returned earlier; see below) |
| `tool` | `toolCallId`, `name`, `content`, optional `isError` |

Yield these events, in order of arrival:

| Event | When |
| --- | --- |
| `text`, `reasoning` | Each streamed piece of answer or visible reasoning text |
| `tool_call_start` | Optional, as soon as a call's name is known (the card appears early) |
| `tool_call` | Once per call, with fully parsed `input`. Use `parseToolArguments()` from `http.ts`; set `parseError` when the JSON is broken and the runner will ask the model to retry |
| `replay` | At most once per step: opaque data (signed thinking blocks, encrypted reasoning) that must be sent back verbatim next turn. It is only passed back to the same provider instance and model |
| `usage` | Token counts. `inputTokens` should exclude cached input; report cache reads in `cacheReadTokens` |
| `notice` | A non-fatal message for the user |
| `done` | Last event, with `stopReason`: `end`, `tool_use`, `max_tokens`, `context_window`, `refusal`, `aborted` or `error` |

Helpers in `src/main/providers/http.ts`: `streamSSE` and `streamNDJSON` (POST plus a parsed stream, with first-byte and idle timeouts), `requestJSON` (model lists), `baseUrl`, `configHeaders` (custom headers from the form), `extraString` / `extraBool` / `extraNumber` (read `config.extra`), `findModel`, `parseToolArguments` and `syntheticId`. These helpers turn HTTP failures into a `ProviderError` with a `kind` (`auth`, `rate_limit`, `context_length`, ...). Throw a `ProviderError` yourself for protocol errors. Retries with backoff for rate limits, overload and network errors happen in `streamWithRetry`, so adapters never retry. `ctx.fetch` is Electron's `net.fetch`, which honors the system proxy.

The five shipped adapters are the best reference: `ollama.ts` is the smallest complete one with tool calls, and `anthropic.ts` shows replay, caching and reasoning.

## Add an OpenAI-compatible preset

A service that speaks OpenAI Chat Completions (`POST {base}/chat/completions`) needs no code. Add one object to `PRESETS` in `src/main/providers/presets.ts`:

```ts
{
  id: 'example-labs',
  kind: 'openai-compatible',
  label: 'Example Labs',
  description: 'Open models hosted by Example Labs.',
  baseUrl: 'https://api.example.com/v1',
  keyUrl: 'https://example.com/account/keys',
  needsKey: true,
  defaultModels: [
    model('example-coder-32b', 'Example Coder 32B', { contextWindow: 131_072 }),
    model('example-reasoner', 'Example Reasoner', { contextWindow: 65_536, reasoning: true })
  ],
  extra: { streamUsage: true, supportsToolChoice: true, effortStyle: 'reasoning_effort' }
}
```

`model(id, label, more)` marks the model as tool-capable. Leave `defaultModels` empty when the service lists its models; the user presses Fetch models. `headers` adds fixed request headers. `extra` is copied into the provider's settings when the preset is applied and tunes the adapter for the service's quirks:

| Key | Meaning |
| --- | --- |
| `maxTokensField` | `max_tokens` (default) or `max_completion_tokens` |
| `streamUsage` | Ask for token counts in the stream (`stream_options.include_usage`) |
| `systemRole` | `system` (default) or `developer` |
| `supportsToolChoice` | Send `tool_choice: "auto"`; some servers reject the field |
| `supportsPdf` | Send PDFs as file parts instead of a short note |
| `effortStyle` | How reasoning effort is sent: `off`, `reasoning_effort`, `deepseek`, `openrouter` or `kimi` (preserves `max`, maps `medium` to `high`, respects Kimi's fixed/mandatory thinking models) |
| `effortNone` | `reasoning_effort` accepts `"none"` |
| `replayReasoning` | Send reasoning text back on assistant messages (DeepSeek needs this with tools) |
| `toolIdStyle` | `mistral` remaps tool call ids to the 9-character form Mistral requires |
| `thinkTags` | Read a leading `<think>...</think>` as reasoning (local reasoning models) |
| `authHeader` | `bearer` (default) or `api-key` |
| `extraBody` | A JSON object merged into every request body |
| `listModels` | `false` when the model list endpoint does not return callable ids (Azure deployments) |
| `kimiCodeAuth` | Reuse local Kimi CLI credentials, refresh them and attach a Bearer token only to official Kimi Code endpoints |

The Kimi Code preset and credential toggle live in `src/shared/kimi-code.ts` so the real provider form and browser preview use the same metadata. `src/main/providers/kimi-code-auth.ts` automatically discovers profile roots, reads the CLI's credential reference and region, and handles OAuth refresh or CLI-saved Coding keys. It uses pinned `smol-toml` 1.6.1, the same parser used by Kimi, rather than a partial TOML parser. The existing Chat Completions adapter handles messages, tools, reasoning replay and stream parsing. Credential formats, token slots and OAuth constants are pinned to upstream source commits in that module. Run `npm run test:providers` to verify these paths without accessing a real login.

Presets work the same for the other kinds. Azure OpenAI, for example, is an `openai` preset with `authHeader: 'api-key'`.

## Add a tool

**1. Create `src/main/tools/<name>.ts`** exporting a `Tool` (contract in `src/main/tools/types.ts`):

```ts
// src/main/tools/file-info.ts
import { promises as fs } from 'node:fs'
import { resolvePath } from './sandbox'
import { ToolError, type Tool } from './types'
import { displayPath, fsErrorMessage, requireString, shortPath } from './util'

type FileInfoInput = { path: string }

export const fileInfoTool: Tool<FileInfoInput> = {
  spec: {
    name: 'file_info',
    description: 'Size and last-modified time of one file in a workspace folder.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        path: { type: 'string', description: 'Absolute path, or relative to the primary workspace folder.' }
      },
      required: ['path']
    }
  },
  permission: 'read',

  describe: (input) => `Inspect ${shortPath(input.path)}`,

  validate: (input) => ({ path: requireString(input, 'path') }),

  async run(input, ctx) {
    // resolvePath refuses anything outside the chat's folders, attachments and scratchpad
    const file = await resolvePath(input.path, ctx, 'read')
    try {
      const st = await fs.stat(file)
      return { output: `${displayPath(file, ctx)}: ${st.size} bytes, modified ${st.mtime.toISOString()}` }
    } catch (err) {
      throw new ToolError(fsErrorMessage(err, file))
    }
  }
}
```

**2. Register it** in `src/main/tools/registry.ts` by importing it and adding it to `TOOLS`. Append new tools at the end: the order is what the model sees, and a stable order keeps provider prompt caches warm. Names must match `^[a-z][a-z0-9_]{0,63}$` and be unique; the registry checks this at startup.

The parts of a tool:

| Field | Purpose |
| --- | --- |
| `spec` | Name, description and JSON Schema parameters sent to the model. Write the description for the model: what it does, when to prefer it, limits |
| `permission` | The tool's category for the approval rules: `read`, `scratchpad`, `write`, `execute` or `network` (see below) |
| `validate(input)` | Checks and normalizes the model's input. Throw `ToolError`; the message goes back to the model. `util.ts` has `requireString`, `optionalString`, `optionalInt`, `optionalBool` |
| `checkPermission(input, ctx)` | Optional per-call rule: `'ask'` to force a prompt (a protected path, a destructive command), `'allow'` for provably harmless input, `'deny'` to refuse, `null` for the default. Throwing a `ToolError` here fails the call before the user is asked |
| `enabled(opts)` | Optional switch, checked when a call runs, for example `web_fetch` follows Settings > Agent. The tool stays declared to the model either way: changing the tool list mid-chat would invalidate the prompt cache and replayed reasoning |
| `describe(input)` | Optional one-line summary for the approval prompt |
| `run(input, ctx)` | Does the work. Returns `{ output, isError?, display? }` |

`ctx` gives the chat's `folders`, `scratchpadDir`, `attachments`, `permissionMode`, the abort `signal` (honor it in anything slow), `progress(partial)` for live output, `scratchpadChanged()`, `setTodos()` and `readState` (which files the model has read, used by the edit tools). Use `resolvePath` from `sandbox.ts` for every path the model gives you.

`display` adds a rich view to the tool card: `{ kind: 'diff', path, before, after }`, `{ kind: 'file', path, language, preview }`, `{ kind: 'list', items }` or `{ kind: 'command', command, cwd, exitCode, stdout, stderr }`.

The renderer needs no change: an unknown tool gets a generic icon and a label built from its name and first string argument. For a custom icon, label or approval question, add a case to `toolIcon`, `toolLabel` and `approvalQuestion` in `src/renderer/src/components/chat/toolMeta.ts`.

## Write a skill (no code)

A skill teaches the AI a way of doing one kind of task without changing Relay. It is a folder with a `SKILL.md`, in the format Claude Code uses:

```md
---
name: release-notes
description: Drafts release notes from merged pull requests. Use it when the user asks for release notes or a changelog.
---

# Release notes

1. Find the last tag with `git describe --tags --abbrev=0`.
2. List the commits since then and group them into Added, Changed, Fixed.
3. Follow the wording rules in reference/style.md.
```

- `name`: lowercase letters, numbers and hyphens, at most 64 characters. Use the folder name.
- `description`: what it does and when to use it. The AI sees only this until it decides to load the skill, so be specific.
- Other files (reference notes, templates, scripts) can sit next to `SKILL.md`, in subfolders too. Mention them in `SKILL.md`; the AI opens them with `read_file` when it needs them.

Where Relay looks:

| Location | Notes |
| --- | --- |
| `<data folder>/skills/<name>/` | Your skills. Settings > Skills creates, imports (folders or `.zip`) and edits them. |
| `<chat folder>/.prism/skills/<name>/` or `.claude/skills/<name>/` | Project skills, for chats that have that folder. Commit them with the project. |
| `~/.claude/skills/<name>/` | Claude Code's personal skills (can be turned off in Settings > Skills). |

`src/main/skills.ts` finds and parses skills, `src/main/tools/use-skill.ts` is the tool that loads one, and `src/main/agent/context.ts` lists the available skills for the model.

## Add a palette

A palette is a set of color tokens plus a few native colors. Nebula, Lagoon and Orchid are defined in these places; copy one of them:

1. `src/shared/types.ts`: add the id to `PaletteId`.
2. `src/renderer/src/styles/tokens.css`: add a `:root[data-palette="<id>"]` block (dark) and a `:root[data-palette="<id>"][data-theme="light"]` block with every token the other palettes set (inks, text, accent, status colors, glass tints, aurora stops, hues, syntax colors), the `@media (color-gamut: p3)` aurora overrides, and the `--glow-1..4` stops in the "Palette extensions" section at the end. Keep body text at 4.5:1 contrast or better against `--ink-0`, keep `--accent` for interactive elements only, and keep every hue inside the violet, magenta, pink, blue, cyan and teal range.
3. `src/main/window.ts`: add the dark and light `--ink-0` as hex to `INK_BY_PALETTE` (the native window background, so resizing never flashes another color) and the accent fill to `BORDER_BY_PALETTE` (the Windows 11 window border). TypeScript flags both maps until you do.
4. `src/main/settings.ts`: add the id to the `palette` list in `mergeAppearance`, or saved settings will reject it.
5. `src/renderer/src/lib/theme.ts`: add the id to `PALETTES`.
6. `src/renderer/src/components/settings/AppearancePane.tsx`: add `{ id, label, hues }` to `PALETTES`, and add the swatch colors for dark and light to `settings.css` (`.set-swatch[data-swatch='<id>']`).

Report 02 in `docs/research/02-color-typography-motion.md` (Appendix A) explains how the existing palettes were derived.

## Permission levels

Every tool has a category, and each chat has a permission mode. The mode decides what a category may do without asking:

| Category | Ask before changes | Auto-accept edits | Read only | Full access |
| --- | --- | --- | --- | --- |
| `read` (list, read, glob, grep) | runs | runs | runs | runs |
| `scratchpad` (scratchpad tools, todo list) | runs | runs | runs | runs |
| `write` (write_file, edit_file) | asks | runs | refused | runs |
| `execute` (run_command) | asks | asks | refused | runs |
| `network` (web_fetch) | asks | asks | refused | runs |

The internal mode ids are `ask`, `auto-edit`, `read-only` and `yolo`. The table lives in `src/main/agent/permissions.ts`, and that code is the only thing that decides; the system prompt just tells the model what to expect.

On top of the table, in this order:

1. **Always allow in this chat** turns an "asks" into "runs" for that tool in that chat. It never overrides Read only.
2. **The tool's `checkPermission`** has the last word for a particular input:
   - `deny` always refuses.
   - `ask` always prompts, even in Full access or with Always allow. Writes to protected paths (`.git`, `.ssh`, `.env` files, shell profiles, CI workflows, editor and agent configs that start programs such as `.vscode/tasks.json`, `.vscode/mcp.json`, `.mcp.json`, `.cursor`, `.zed` and `.claude/settings.json`, and similar) and to hard-linked files ask in Auto-accept edits. Destructive commands (recursive deletes of a root, home or workspace folder, `git push --force`, `git reset --hard`, `DROP TABLE`, disk formatting, shutdown and similar) ask in every mode that runs commands, Full access included.
   - `allow` lets provably harmless input through even in Read only: writes inside the chat's own scratchpad, and simple commands that only read and only name paths inside the chat's folders (`git status`, `git log`, `dir`, `Get-Content`, `--version` checks). Commands never run unasked in the scratchpad, because the model writes there freely and programs such as git and package managers run what their config names. Unasked git reads run with config overrides (no fsmonitor or hooks, no implicit bare repositories), and `--version` checks run in an empty folder.
3. A path outside the chat's folders, attachments and scratchpad is an error, not a question: the user is never asked to approve a write that cannot happen. Relay's own data folder (other chats, keys, provider settings) is off limits even when a workspace folder contains it.

When a call waits for approval the user can allow it once, allow the tool for the rest of the chat, deny it with a note (the note goes to the model and the run continues) or deny it plainly (the run stops after that step). Approvals never time out: while one waits, the chat is flagged in the sidebar list (`ChatSummary.awaitingApproval`), and when the window is in the background its taskbar button flashes and a notification appears (clicking it opens that chat, over the `app:focus-chat` event). Stopping the run marks every unfinished call as interrupted, so each call the model made always gets exactly one result.
