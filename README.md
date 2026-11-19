<p align="center"><img src="build/icon.png" width="112" alt="Relay logo"></p>

<h1 align="center">Relay</h1>

<p align="center">A multi-provider AI coding agent for your desktop and terminal, built for developers and red teamers.</p>

Relay is a desktop app for working on code with an AI model. You pick the folders the AI may work in, describe a task, and the AI reads files, edits them and runs commands there. It asks before it changes anything unless you tell it not to. It works with Anthropic, OpenAI, Google Gemini, Ollama and any server that speaks the OpenAI Chat Completions API. The same agent also runs in a terminal (`relay`), sharing providers, settings and chats with the app.

It is built with Electron, React and TypeScript. The agent loop, tools and provider adapters run in the main process; the window is a sandboxed page that talks to them over a typed IPC bridge.

![Relay](docs/screenshot-main.png)

## Features

**Chats.** The left sidebar lists every chat, grouped into Pinned, Today, Yesterday, Previous 7 days and Older. Search matches titles and previews. Rows can be pinned, renamed (F2) and deleted. Any earlier message can be edited and resent, and any reply regenerated.

**Composer.** The message bar sits at the bottom. Next to it:

- The folder button picks the folders the chat works in. The first folder is where commands run by default.
- The file button attaches files: text is inlined, images go to models that can see, PDFs go to providers that read them. You can also drop files anywhere in the window or paste an image.
- The model menu lists the models of every enabled provider; you can switch mid-chat.
- The permission menu sets how much the AI may do without asking (see below).
- The context meter shows how full the model's context window is, what fills it, the cost so far, and a Compact now button.
- Typing `/` at the start of a message lists your skills.
- Messages typed while the AI is working are queued and sent when it finishes.

**Tools the AI can use.** `list_dir`, `read_file`, `glob`, `grep`, `write_file`, `edit_file`, `run_command`, the scratchpad tools (`scratchpad_write`, `scratchpad_read`, `scratchpad_list`, `scratchpad_delete`), `todo_write`, `use_skill`, `web_fetch` (when turned on), and with Ultracode `workflow_write` and `branch_create`. File tools only reach the chat's folders, its attachments and its scratchpad.

**Approvals.** A write or a command waits on a card that shows the diff or the command: Allow once, Always allow in this chat, or Deny. A deny with a note sends the note to the AI and the run continues; a plain deny stops the run.

**Permission modes.**

| Mode | File edits | Commands |
| --- | --- | --- |
| Ask before changes | asks | asks |
| Auto-accept edits | runs | asks |
| Read only | refused (scratchpad still allowed) | refused, except commands that only read |
| Full access | runs | runs, except destructive ones such as `git push --force` or recursive deletes, which still ask |

**Long conversations.** Two kinds of compaction, both in Settings > Agent > Context compaction:

- *Auto-compact the conversation*: before a new turn, if the conversation passes a share of the model's context window (80% by default), older messages are summarized into one note. It uses the token count the provider reported for the last reply, and skips models without a declared context window.
- *Compact when the context is full*: when the provider answers that the window is full, Relay first retries with a smaller output budget (a high "Max output tokens" setting can overflow a short chat on its own). If the conversation really is full, it summarizes everything so far, including the steps of the reply in progress, and the run carries on. The user's latest message stays word for word.

**Recovering from stops.** Auto-continue (Settings > Agent > Server errors) sends a short prompt after a recoverable server error so the run resumes. When the model declines (a refusal from the provider, or a reply that opens with "I can't", "I won't" and the like), the reply shows a **Continue** button that sends "Continue." in one click. It is not shown on the reply to a chat's first message. The **auto-continue** button in the composer (the fast-forward icon) sends "Continue." automatically after a decline, up to three times in a row; your own next message resets the count.

**MCP servers.** Settings > MCP servers connects Model Context Protocol servers: local ones that run a command, or remote ones over HTTP or SSE. Their tools are offered to the AI as `mcp__<server>__<tool>` and ask before they run, like commands, unless the chat is in Full access. Servers live in `mcp.json` in the same format Claude Code and Claude Desktop use, and **Import from Claude** copies the servers from `~/.claude.json` and Claude Desktop's config. Each server can be switched off or reconnected, and failures show the server's own error output.

**Notifications.** While Relay is in the background it shows a desktop notification when a reply finishes, fails, is declined or needs your approval; clicking it opens the chat. Turn it off in Settings > Agent > Notifications.

**System prompt control.** Settings > Agent > System prompt: custom instructions (appended, or used instead of the built-in prompt), per-model system prompts, and an assistant prefill for Anthropic models.

**Ultracode.** A composer toggle that lets the AI dispatch helper agents: a workflow of named tasks shown in the scratchpad panel, branch chats it talks to both ways, or both. Settings limit how many run at once and which providers and models they may use.

**Scratchpad.** Each chat has its own folder where the AI keeps notes and plans and where long command logs are saved. The right panel shows the task list, the workflow and the files, which you can open, edit and save.

**Skills.** A skill is a folder with a `SKILL.md` (front matter with `name` and `description`, then instructions) plus any files it needs, the same format Claude Code uses. The AI sees each skill's name and description and loads it with `use_skill` when a task matches. Sources: your skills in the data folder, project skills in `.prism/skills/` or `.claude/skills/` of a chat folder, and Claude Code's `~/.claude/skills`.

**Providers.** Presets for Anthropic, OpenAI, Google Gemini, Ollama, LM Studio, OpenRouter, Groq, DeepSeek, Kimi Code, Mistral, xAI, Together AI, Fireworks AI and Azure OpenAI, or any custom server. API keys are encrypted with the operating system's key store and never reach the window. Kimi Code can reuse your local Kimi CLI login.

**Appearance.** Colorful mode with an aurora backdrop in three palettes, or glass mode where the window blurs the desktop behind it (Acrylic or Mica on Windows 11, vibrancy on macOS). Optional glowing edge, reduce motion, performance mode and interface size.

## Red teaming

Relay is meant for both everyday coding and authorized red-team work: model evaluations, jailbreak and refusal testing, and security tooling against systems you are allowed to test. Features that help:

- Any provider or local model, switchable mid-chat to compare behaviour on the same history.
- The Continue button re-prompts after a decline without retyping, and the auto-continue toggle does it for you.
- MCP servers plug in your own tooling, and the ones you already use in Claude import in one click.
- Edit-and-resend and regenerate to branch a conversation from any point.
- Full control of the system prompt, per-model prompts and Anthropic prefill.
- Every chat is a plain JSON file in the data folder, so transcripts are easy to collect and diff.

Use it only on models, accounts and systems you are authorized to test, and within each provider's terms.

## Running it

You need Node.js 22 or newer. Glass mode on Windows needs Windows 11 22H2 or newer.

```sh
npm install
npm run dev
```

| Command | What it does |
| --- | --- |
| `npm run dev` | Starts the app with hot reload. |
| `npm run dev:test` | Same, but the window opens on the largest non-primary monitor and its position is not saved. `PRISM_DISPLAY=<n>` or `--prism-display=<n>` picks a display by index. |
| `npm run web` | The interface alone in a browser at http://localhost:5199, backed by an in-memory mock. No model is called and no files change. |
| `npm run build` | Compiles everything into `out/`. |
| `npm run preview` | Runs the built app from `out/`. |
| `npm run cli` | Builds and starts the terminal version (`out/cli/relay.js`). |
| `npm run build:cli` | Builds the terminal version only. |
| `npm run dist:win` / `dist:linux` / `dist:mac` | Packages an installer into `release/` (NSIS, tar.gz, dmg). |
| `npm run typecheck` | Type-checks the main process and the renderer. |
| `npm run test:parser` | Runs the stream parser tests. |
| `npm run test:providers` | Tests Kimi credentials, refresh, streaming, tools and provider setup with isolated fake account data. |

## Kimi Code

1. Start `kimi` and sign in with `/login` if you have not already.
2. In Relay, open **Settings > Providers > Add provider > Kimi Code**. Leave **Use Kimi credentials** enabled; no API key is needed.
3. Click **Fetch models**, then **Test connection**, and select a model your membership allows. No credential path or API region needs to be entered.

Relay automatically checks Kimi's environment overrides, current and legacy user profiles, and the installed CLI's `bin` location on `PATH`. It reads `config.toml` (or legacy `config.json`) and the `region` marker to select the active credential slot and the matching China or global endpoint. A sole regional login is also recognized when no configuration is present. `KIMI_CODE_HOME`, `KIMI_SHARE_DIR`, `KIMI_CODE_BASE_URL` and the Kimi OAuth host variables are honored. A configured missing or revoked login is reported rather than silently switching to another account.

OAuth tokens and CLI-saved Kimi Code keys stay in the main process; they are not copied into provider settings or sent to the window. Expiring OAuth tokens are refreshed and atomically saved back to the CLI credential file. An initial HTTP 401 gets one refresh-and-retry attempt. Discovery reads known profiles without launching the CLI or searching the entire disk.

To use a [Kimi Code API key](https://www.kimi.com/code/console) instead, turn **Use Kimi credentials** off and enter the key. Kimi Code credentials are separate from Moonshot's pay-as-you-go API keys. Local login tokens are sent only to the two official coding endpoints, with redirects disabled and Relay's own client identity.

Model IDs and effort behavior follow the [Kimi Code model documentation](https://www.kimi.com/code/docs/en/kimi-code/models.html). Fetch models to get your account's actual context limits; Relay does not assume every membership has a million-token window. K3.1 Pro requires reasoning, while `kimi-for-coding-highspeed` has fixed thinking effort.

## Terminal version

```sh
npm run cli                          # interactive session
node out/cli/relay.js -p "fix the build" -f path/to/project
node out/cli/relay.js --help
```

It uses the same providers, keys, settings, instructions and chats as the app, so a chat started in one can be continued in the other (`-c` for the latest, `-r <chatId>` for a specific one). Attachments are not supported from the terminal yet.

## Where data is stored

- Windows: `%APPDATA%\Relay`
- macOS: `~/Library/Application Support/Relay`
- Linux: `~/.config/Relay`

Installs from before the app was renamed keep using their existing `Prism` folder (for example `%APPDATA%\Prism`), so chats, keys and settings carry over.

| Path | Contents |
| --- | --- |
| `settings.json` | Appearance, agent settings, default model and folders |
| `providers.json` | Provider setups (no keys) |
| `keys.json` | API keys, encrypted with the OS key store |
| `instructions.md` | Your custom instructions |
| `model-prompts.json` | Per-model system prompts |
| `mcp.json` | MCP servers (Claude Code / Claude Desktop format) |
| `workflows.json` | Ultracode workflows |
| `skills/<name>/` | Your skills |
| `chats/<id>.json` | One file per chat |
| `attachments/<chat id>/` | Copies of files attached to a chat |
| `scratchpads/<chat id>/` | The AI's scratchpad for a chat |

API keys can also come from environment variables named `PRISM_KEY_<PROVIDER_ID>`.

## Keyboard shortcuts

Ctrl on Windows and Linux, Cmd on macOS.

| Keys | Action |
| --- | --- |
| Ctrl+N | New chat |
| Ctrl+, | Settings |
| Ctrl+B | Show or hide the chat list |
| Ctrl+Shift+S | Show or hide the scratchpad |
| Ctrl+Shift+M | Permission mode menu |
| Enter / Shift+Enter | Send / new line |
| Esc | Stop the running reply |
| F2 | Rename the selected chat |

## Project layout

```
src/shared/      types and the IPC contract shared by every process
src/main/        Electron main process
  agent/         agent loop, history, compaction, context usage, system prompt, permissions
  providers/     one adapter per wire protocol, presets, encrypted keys, SSE parser
  tools/         one file per tool, plus the path sandbox
src/cli/         the terminal version (runs src/main under plain Node)
src/preload/     the bridge exposed to the page as window.prism
src/renderer/    the React interface (store/app.ts holds the state)
scripts/         CLI bundler
tests/           parser tests
build/           app icon and logo
docs/            screenshots, EXTENDING.md and design research
```

## Security

The page runs sandboxed with context isolation and a strict Content Security Policy. Every IPC call checks its sender and the shape of its arguments. Tool paths are checked against the chat's folders, attachments and scratchpad; links that point outside are refused, and writes to places like `.git`, `.ssh` or `.env` always ask. These are guards against model mistakes, not a sandbox for untrusted code, so keep Full access for folders you can afford to lose changes in.
