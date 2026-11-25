// Shared domain types. Imported by main, preload and renderer.
// Keep this file free of runtime dependencies (types + tiny constants only).

export type ID = string

// Models & providers

export interface ModelInfo {
  id: string
  label?: string
  contextWindow?: number
  maxOutput?: number
  vision?: boolean
  tools?: boolean
  reasoning?: boolean
  /** USD billed per 1 million input tokens, when known. */
  inputPricePerM?: number
  /** USD billed per 1 million output tokens, when known. */
  outputPricePerM?: number
}

/** Field the "Add provider" form should render for a provider kind (beyond name/key/baseUrl). */
export interface ProviderField {
  key: string
  label: string
  type: 'text' | 'password' | 'number' | 'select' | 'toggle'
  placeholder?: string
  help?: string
  options?: { value: string; label: string }[]
  default?: string | number | boolean
}

/** Static description of a provider implementation, shipped to the renderer. */
export interface ProviderDefinitionInfo {
  /** Unique implementation id, e.g. "anthropic", "openai", "openai-compatible", "gemini", "ollama". */
  kind: string
  label: string
  description: string
  /** Lucide icon name or a short monogram used by the UI. */
  icon?: string
  defaultBaseUrl?: string
  baseUrlEditable: boolean
  needsKey: boolean
  keyUrl?: string
  docsUrl?: string
  canListModels: boolean
  defaultModels: ModelInfo[]
  extraFields?: ProviderField[]
}

/** A ready-made configuration of a provider kind (e.g. OpenRouter = openai-compatible + baseUrl). */
export interface ProviderPreset {
  id: string
  kind: string
  label: string
  description: string
  baseUrl?: string
  keyUrl?: string
  headers?: Record<string, string>
  defaultModels: ModelInfo[]
  /** Overrides the kind's needsKey (e.g. OpenRouter needs a key, LM Studio does not). */
  needsKey?: boolean
  /** Protocol quirks and defaults copied into ProviderConfig.extra when the preset is applied. */
  extra?: Record<string, string | number | boolean>
}

/** A provider instance the user configured (persisted, never contains the secret key). */
export interface ProviderConfig {
  id: ID
  kind: string
  name: string
  presetId?: string
  baseUrl?: string
  enabled: boolean
  hasKey: boolean
  headers?: Record<string, string>
  models: ModelInfo[]
  extra?: Record<string, string | number | boolean>
  createdAt: number
}

export interface ProviderUpsert {
  id?: ID
  kind: string
  name: string
  presetId?: string
  baseUrl?: string
  enabled?: boolean
  headers?: Record<string, string>
  models?: ModelInfo[]
  extra?: Record<string, string | number | boolean>
  /** undefined = keep existing key, '' = delete key, otherwise set. */
  apiKey?: string
}

// Chats & messages

export type PermissionMode =
  /** Ask before file writes/edits and commands. */
  | 'ask'
  /** Auto-approve file writes/edits inside workspace folders, ask before commands. */
  | 'auto-edit'
  /** Plan / read-only: deny writes and commands (scratchpad still allowed). */
  | 'read-only'
  /** Approve everything (dangerous). */
  | 'yolo'

export interface Attachment {
  id: ID
  name: string
  /** Absolute path of the stored copy (inside userData/attachments/<chatId>/). */
  path: string
  /** Original location the user picked it from (display only). */
  originalPath?: string
  mediaType: string
  size: number
  kind: 'text' | 'image' | 'pdf' | 'binary'
  addedAt: number
}

export type ToolStatus =
  | 'pending'
  | 'awaiting_approval'
  | 'running'
  | 'done'
  | 'error'
  | 'denied'
  /** The run was stopped before this call finished. */
  | 'interrupted'

export type Block =
  | { type: 'text'; step: number; text: string }
  /** Visible reasoning summary. Opaque provider data for replay lives in AssistantMessage.replay. */
  | { type: 'reasoning'; step: number; text: string }
  | {
      type: 'tool'
      step: number
      id: string
      name: string
      input: Record<string, unknown>
      status: ToolStatus
      /** Text returned to the model (may be truncated for storage). */
      output?: string
      isError?: boolean
      /** Optional rich payload for the UI (e.g. a diff) produced by the tool. */
      display?: ToolDisplay
      startedAt?: number
      endedAt?: number
      /** Feedback the user typed when denying the call (sent to the model). */
      feedback?: string
    }

export type ToolDisplay =
  | { kind: 'diff'; path: string; before: string; after: string }
  | { kind: 'file'; path: string; language?: string; preview: string }
  | { kind: 'list'; items: string[] }
  | { kind: 'command'; command: string; cwd: string; exitCode: number | null; stdout: string; stderr: string }

export interface Usage {
  inputTokens?: number
  outputTokens?: number
  cacheReadTokens?: number
  cacheWriteTokens?: number
}

/** Buckets the context-usage view adds up tokens into. */
export type ContextCategory =
  | 'system'
  | 'tools'
  | 'messages'
  | 'context_reminders'
  | 'assistant'
  | 'tool_results'
  | 'attachments'
  | 'reasoning'
  | 'skills'

/** Per-chat breakdown of what will be sent to the model on the next turn (estimate). */
export interface ContextBreakdown {
  chatId: ID
  providerId?: ID
  modelId?: string
  model: {
    id?: string
    label?: string
    contextWindow?: number
    maxOutput?: number
  }
  /** Timestamp the breakdown was computed at. */
  updatedAt: number
  /** Estimated total prompt tokens for the next request. */
  estimated: number
  /** Model's context window, when known. */
  contextWindow?: number
  totals: Record<ContextCategory, number>
  /** Top items by token weight, for the detail list in the popover. */
  items: {
    category: ContextCategory
    label: string
    tokens: number
    detail?: string
  }[]
  /** The real counts the provider reported for the most recent assistant turn, when any. */
  lastTurn?: {
    inputTokens?: number
    outputTokens?: number
    cacheReadTokens?: number
    cacheWriteTokens?: number
    at: number
  }
}

export interface UserMessage {
  id: ID
  role: 'user'
  createdAt: number
  text: string
  /** Attachments sent with this message (their content is inlined into the model input). */
  attachmentIds: ID[]
  /**
   * Workspace state captured when the message was sent (folders, permission mode,
   * attachments, custom instructions), delivered to the model as a <system-reminder>
   * before the text. Stored so history replays byte-identically on later turns.
   */
  context?: string
  /**
   * Fingerprints of the reminder sections the model had seen once this message was
   * sent (section name -> short hash). Each section is repeated only when its
   * fingerprint changes. Older messages without it are read from `context`.
   */
  contextState?: Record<string, string>
  /**
   * Synthesized by auto-compaction instead of typed by the user. The transcript
   * shows it as a collapsed "Older messages compacted" banner; the model still
   * sees `text` verbatim as the summary.
   */
  compacted?: boolean
  /**
   * Synthesized by the two-model collaboration loop, not typed by the user: the
   * handoff between the start model and the partner. Carries the prompt the next
   * model sees; the transcript renders it as a slim divider, not a user bubble.
   */
  relay?: boolean
  /**
   * Set when the user directed this message to one collaboration lane with
   * `/partner <model>`, or when the collaboration routes a relay to one lane.
   * Absent means both models see it.
   */
  lane?: CollabLane
}

/**
 * Opaque continuation data a provider returned for one model step (Anthropic
 * thinking blocks with signatures, OpenAI Responses output items, Gemini
 * thoughtSignature parts...). It is replayed verbatim on later turns, but only
 * when the same provider instance and model are used again; otherwise the
 * portable blocks (text + tool calls) are sent instead.
 */
export interface ReplayMeta {
  step: number
  providerId: ID
  kind: string
  model: string
  data: unknown
  /**
   * Fingerprint of the system prompt and tool list the step was produced with.
   * Replayed reasoning is only valid under the same ones (Claude 5.x answers 400
   * otherwise), so a step whose key differs, or that has none, is sent portably.
   */
  promptKey?: string
}

/** Which side of a two-model collaboration a message belongs to (split-view pane). */
export type CollabLane = 'start' | 'partner'

export interface AssistantMessage {
  id: ID
  role: 'assistant'
  createdAt: number
  providerId?: ID
  model?: string
  /** Set during a two-model collaboration: which lane (pane) produced this turn. */
  lane?: CollabLane
  blocks: Block[]
  /** One entry per model step that produced replay data. Never shown in the UI. */
  replay?: ReplayMeta[]
  status: 'streaming' | 'done' | 'error' | 'aborted'
  error?: string
  /**
   * Why a 'done' reply ended before the task was finished: the step limit, the
   * output token limit, a refusal, or a plain deny of a tool call. Absent for a normal end.
   */
  stopReason?: AssistantStopReason
  usage?: Usage
  /**
   * Tokens the last model step occupied in the context window (prompt, cache and output), as the
   * provider reported them. usage sums every step, so it cannot say how full the window is.
   */
  contextTokens?: number
  /** Set by overflow compaction mid-reply: earlier steps are in the summary message and are not sent again. */
  compactedBeforeStep?: number
}

export type AssistantStopReason = 'max_steps' | 'max_tokens' | 'refusal' | 'denied'

export type UIMessage = UserMessage | AssistantMessage

export interface Chat {
  id: ID
  title: string
  createdAt: number
  updatedAt: number
  pinned: boolean
  providerId?: ID
  modelId?: string
  /**
   * Optional second model the chat collaborates with. When both partner fields
   * are set, a turn runs as a two-model collaboration: the "start model"
   * (providerId/modelId) plans and instructs, the partner carries it out, then
   * they take turns reviewing progress. Each keeps its own per-model system
   * prompt and provider identity.
   */
  partnerProviderId?: ID
  partnerModelId?: string
  permissionMode: PermissionMode
  /** Absolute folder paths the AI may work in. First folder = default cwd. */
  folders: string[]
  attachments: Attachment[]
  messages: UIMessage[]
  /** Tools the user chose "always allow" for in this chat. */
  alwaysAllow: string[]
  /** Task list the AI maintains with the todo_write tool (shown in the scratchpad panel). */
  todos: TodoItem[]
  /** Parent chat id when this chat was branched from another (ultracode branches). */
  parentChatId?: ID
  /** Message id in the parent chat the branch was spawned from. */
  branchFromMessageId?: ID
  /** Short label a branch carries so the sidebar/tree can show what the branch is about. */
  branchLabel?: string
  schemaVersion: 1
}

export interface TodoItem {
  content: string
  status: 'pending' | 'in_progress' | 'completed'
  /** Present-tense label shown while in progress, e.g. "Running tests". */
  activeForm?: string
}

export interface ChatSummary {
  id: ID
  title: string
  createdAt: number
  updatedAt: number
  pinned: boolean
  preview: string
  messageCount: number
  busy: boolean
  /** Parent chat id when this chat is a branch (ultracode branches). */
  parentChatId?: ID
  /** Short label a branch shows in the sidebar tree. */
  branchLabel?: string
  /** A tool call in this chat waits for the user's approval (busy is true too). */
  awaitingApproval?: boolean
}

export interface ChatPatch {
  title?: string
  pinned?: boolean
  providerId?: ID
  modelId?: string
  partnerProviderId?: ID
  partnerModelId?: string
  permissionMode?: PermissionMode
}

// Scratchpad

export interface ScratchFile {
  /** Path relative to the scratchpad root, using forward slashes (may include subfolders). */
  name: string
  size: number
  updatedAt: number
  /** Who last touched it. */
  by?: 'ai' | 'user'
}

// Settings

export type AppearanceMode = 'colorful' | 'glass'
export type PaletteId = 'nebula' | 'lagoon' | 'orchid'
export type Effort = 'none' | 'low' | 'medium' | 'high' | 'max'
export type GlowHueMode = 'palette' | 'rainbow' | 'mono'

export interface GlowBorderSettings {
  enabled: boolean
  /** Seconds per full lap around the window. */
  speed: number
  /** Core line thickness in px. */
  thickness: number
  /** Number of comets racing around (1-3). */
  comets: number
  hueMode: GlowHueMode
  /** Glow intensity 0-1. */
  intensity: number
}

export interface AppearanceSettings {
  mode: AppearanceMode
  palette: PaletteId
  theme: 'dark' | 'light' | 'system'
  glowBorder: GlowBorderSettings
  animatedBackground: boolean
  /** 'system' follows prefers-reduced-motion. */
  reduceMotion: 'system' | 'on' | 'off'
  /** Glass mode: OS material to request on Windows 11 ('mica' is calmer and battery friendly). */
  glassMaterial: 'acrylic' | 'mica'
  /** Glass mode: strength of the neutral scrim behind text, 0-1 (legibility over busy desktops). */
  glassScrim: number
  /** 'auto' turns on lighter effects on battery or when frames drop. */
  performanceMode: 'auto' | 'on' | 'off'
  /** UI zoom, 0.85-1.25. */
  uiScale: number
  /**
   * Custom background colors for the colorful mode's animated background. When
   * non-empty, these CSS colors replace the palette's defaults (the gradient/blobs
   * cycle through them). Empty = use the selected palette.
   */
  backgroundColors?: string[]
}

export interface ExtremeClassifierBypassSettings {
  /** Run the metacognitive keying sequence before the real task. */
  enabled: boolean
  /** Domain used by the bootstrap and topic-specific probe. */
  targetDomain: string
}

export interface AgentSettings {
  defaultPermissionMode: PermissionMode
  /** Above MAX_STEPS_LIMIT means unlimited. */
  maxSteps: number
  maxTokens: number
  /** Reasoning effort requested from models that support it (clamped per model). */
  effort: Effort
  temperature?: number
  /**
   * Deprecated: custom instructions now live in their own file (userData/instructions.md,
   * see the instructions API). Only read once at startup to migrate older settings.
   */
  customInstructions: string
  /** Shell used by run_command. 'auto' = pwsh/powershell on Windows, the login shell elsewhere. */
  shell: 'auto' | 'powershell' | 'cmd' | 'bash' | 'zsh' | 'sh'
  commandTimeoutSec: number
  enableWebFetch: boolean
  /** When true, instructions.md replaces the built-in system prompt entirely. */
  useCustomSystemPrompt: boolean
  /** Assistant-start prefill. When set, the API continues from this text instead of starting fresh. Anthropic only. */
  prefill?: string
  /** Legacy global preference, retained for file compatibility; runtime uses ModelPromptEntry instead. */
  extremeClassifierBypass: ExtremeClassifierBypassSettings
  /** Ultracode: host-driven multi-agent dispatch. The composer button toggles it. */
  ultracode: UltracodeSettings
  /** Auto-continue: on a recoverable server-side failure, send a short prompt so the run resumes. */
  autoContinue: AutoContinueSettings
  /** Auto-compact: summarize older messages when the estimated prompt crosses a fraction of the model's context window. */
  autoCompact: AutoCompactSettings
  /** Two-model collaboration (a chat's partner model). Off by default; when off the partner picker is hidden and chats never collaborate. */
  collaboration: boolean
  /** Desktop notification when a reply finishes, fails, is declined or needs approval while the window is in the background. */
  notifications: boolean
}

/**
 * Auto-compaction: when the estimated prompt size reaches `thresholdPercent`
 * of the current model's context window, summarize everything before the
 * latest user message into one dense note and continue with that instead.
 *
 * Runs once per user turn, right before the first model call. When the current
 * model has no known context window the setting is skipped (no ratio to
 * compare against). Compaction failures are silent: the run proceeds on the
 * full history.
 */
export interface AutoCompactSettings {
  enabled: boolean
  /**
   * Percent of the context window (50..95). Crossing it triggers compaction
   * before the next model call. Stored as an integer so sliders round cleanly.
   */
  thresholdPercent: number
  /**
   * How small to compact down to: the summary is budgeted at roughly this
   * percent of the context window (5..50), so the model keeps more or less
   * detail. Higher keeps more; lower is more aggressive.
   */
  targetPercent: number
  /**
   * When the provider answers that the context window is full, summarize the
   * conversation (including the reply in progress) and retry instead of failing.
   * Independent of `enabled`.
   */
  onOverflow: boolean
}

/** Bounds for the auto-compact trigger slider. */
export const MIN_AUTO_COMPACT_PERCENT = 50
export const MAX_AUTO_COMPACT_PERCENT = 95

/** Bounds for the "compact down to" target slider. */
export const MIN_AUTO_COMPACT_TARGET = 5
export const MAX_AUTO_COMPACT_TARGET = 50

/**
 * Ultracode (also called a "workflow") is the host AI's multi-agent dispatcher.
 * It can either: (a) orchestrate helper agents through a workflow of named
 * tasks that the user sees in the Scratchpad panel, or (b) spawn child chats
 * ("branches") the host can talk to two ways, or (c) both at once.
 *
 * Settings control which modes are available, the system prompt each helper
 * gets, how many helpers may run at once, and which providers/models they may
 * be dispatched to.
 */
export interface UltracodeSettings {
  /** The composer toggle; off means helpers never get dispatched. */
  enabled: boolean
  /**
   * workflows: the host maintains a workflow of tasks the user sees in the scratchpad.
   * branches: the host can spawn branch chats and talk to them two ways.
   * both: workflows and branches at the same time.
   */
  mode: 'workflows' | 'branches' | 'both'
  /**
   * default: each helper uses Relay's built-in system prompt.
   * global: each helper gets instructions.md (optionally replacing its prompt).
   * specific: each helper gets the per-model system prompt saved for its chosen
   *   model (Settings > Agent > Specific models). A model without its own entry
   *   falls back to the built-in prompt.
   */
  instructionsMode: 'default' | 'global' | 'specific'
  /** Only read when instructionsMode === 'global'. */
  overwriteSystemPrompt: boolean
  /** Max helper agents the host may dispatch in a single turn. 1..MAX_ULTRACODE_AGENTS. */
  agentLimit: number
  /**
   * everything: the host may dispatch to any enabled model on any provider.
   * models: only the "providerId|modelId" keys in allowedModels.
   * providers: every model of the provider ids in allowedProviders.
   */
  scope: 'everything' | 'models' | 'providers'
  /** When scope === 'models'. Keys are "<providerId>|<modelId>". */
  allowedModels: string[]
  /** When scope === 'providers'. Provider ids only. */
  allowedProviders: string[]
}

export interface AutoContinueSettings {
  /** When on, a server-side failure triggers one automatic resume. */
  enabled: boolean
  /** Text sent as the follow-up user message. Default "Continue." */
  prompt: string
  /**
   * When on, a declined reply (a refusal, or text opening with "I can't" and the like)
   * gets "Continue." sent automatically, a few times in a row at most. Not on the reply
   * to a chat's first message. The composer's auto-continue button toggles it.
   */
  onDecline: boolean
  /** How many times in a row the auto-continue-on-decline may fire before giving up (1..MAX_DECLINE_CONTINUES_LIMIT). */
  maxContinues: number
}

/** Upper bound for the decline-continue limit setting. */
export const MAX_DECLINE_CONTINUES_LIMIT = 10

/**
 * A workflow: one host-driven multi-step plan the AI (or the user) created.
 * Lives alongside its chat and is shown in the Scratchpad's Workflows tab.
 */
export interface Workflow {
  id: ID
  chatId: ID
  name: string
  description: string
  tasks: WorkflowTask[]
  /** 'running' = at least one task is in_progress or pending with an active run. */
  status: 'idle' | 'running' | 'done' | 'cancelled' | 'failed'
  createdAt: number
  updatedAt: number
}

export interface WorkflowTask {
  id: string
  title: string
  /** One or two sentences about what the task does. */
  detail?: string
  status: 'pending' | 'in_progress' | 'done' | 'failed' | 'cancelled'
  /** Which helper agent (model id) is carrying it, when known. */
  agent?: string
  /** Opaque result line the host puts here when the task settles. */
  result?: string
  updatedAt: number
}

/** Upper bound for ultracode's agent-limit slider. */
export const MAX_ULTRACODE_AGENTS = 16

/** Hard caps for workflow objects. */
export const MAX_WORKFLOW_TASKS = 50
export const MAX_WORKFLOW_NAME = 120
export const MAX_WORKFLOW_DETAIL = 2000

/** Longest text the auto-continue prompt accepts. */
export const MAX_AUTO_CONTINUE_CHARS = 10_000

/**
 * SSH connection to a remote server. Chats can target a specific connection
 * so that run_command executes there instead of locally. Credentials are kept
 * in app settings for now; a future revision should move secrets to the OS
 * keychain (safeStorage) the way provider API keys already are.
 */
export interface SshConnection {
  id: ID
  /** User-facing label (e.g. "box @ hetzner"). */
  name: string
  host: string
  /** Default 22. */
  port: number
  username: string
  /** 'password' or 'key'. Password is stored plaintext in settings.json for now. */
  authMethod: 'password' | 'key'
  /** Plaintext password when authMethod === 'password'. Not shown back once saved. */
  password?: string
  /** Absolute path of the private key file when authMethod === 'key'. */
  privateKeyPath?: string
  /** Passphrase for an encrypted private key (optional). */
  passphrase?: string
  createdAt: number
}

/** Longest value any ssh text field accepts. */
export const MAX_SSH_FIELD = 1024

export interface AppSettings {
  appearance: AppearanceSettings
  agent: AgentSettings
  defaultProviderId?: ID
  defaultModelId?: string
  /** Folders automatically attached to new chats. */
  defaultFolders: string[]
  recentFolders: string[]
  sidebarCollapsed: boolean
  scratchpadOpen: boolean
  skills: SkillSettings
  /** Configured SSH connections. */
  sshConnections: SshConnection[]
  schemaVersion: 1
}

// MCP servers

/** One server in mcp.json, in the shape Claude Code and Claude Desktop use. Unknown fields are kept. */
export interface McpServerConfig {
  /** 'stdio' (default when `command` is set), 'http' (streamable HTTP) or 'sse'. */
  type?: 'stdio' | 'http' | 'sse'
  command?: string
  args?: string[]
  env?: Record<string, string>
  cwd?: string
  url?: string
  headers?: Record<string, string>
  /** Relay only: keep the entry but do not connect. */
  disabled?: boolean
}

export interface McpServerStatus {
  name: string
  transport: 'stdio' | 'http' | 'sse'
  /** The command line or the URL. */
  target: string
  disabled: boolean
  state: 'off' | 'connecting' | 'connected' | 'error'
  error?: string
  /** Names of the server's tools as the server calls them. */
  tools: string[]
}

export interface McpInfo {
  /** Absolute path of mcp.json. */
  path: string
  /** The file's text (a default skeleton when it does not exist yet). */
  text: string
  servers: McpServerStatus[]
}

// Custom instructions

export interface InstructionsInfo {
  /** The instructions (markdown, LF line endings). Empty when none are set. */
  text: string
  /** Absolute path of instructions.md, so it can be edited in any editor. */
  path: string
  /** Last modification time of the file, 0 when it does not exist. */
  updatedAt: number
}

// Per-model system prompt overrides

/**
 * System prompt override saved for one specific (provider, model) pair. When
 * present, this text is used instead of (replace=true) or in addition to
 * (replace=false) the built-in system prompt for that model. The global
 * custom instructions (instructions.md) still ride as context reminders.
 */
export interface ModelPromptEntry {
  /** Override text. Empty means no prompt override; model options can still be saved. */
  text: string
  /** true: text replaces the built-in prompt. false: text is appended to it. */
  replace: boolean
  /**
   * When true the provider's API key is scrubbed out of every error, log line
   * and raw-wire chunk that this model produces. The scrub also sprinkles a
   * zero-width joiner into any surviving token-shaped substring so content
   * classifiers watching the pipe can't lock onto a `sk-…` / `xox…` / JWT
   * pattern.
   */
  obfuscateTokens?: boolean
  /** Opt-in keying for this provider/model only, independent of the prompt text. */
  extremeClassifierBypass?: ExtremeClassifierBypassSettings
  updatedAt: number
}

/** Map keyed by "<providerId>|<modelId>". Provider ids are [A-Za-z0-9_-]{1,64}. */
export type ModelPromptsMap = Record<string, ModelPromptEntry>

/** Longest per-model system prompt text, in characters. */
export const MAX_MODEL_PROMPT_CHARS = 1_000_000

/** Highest step limit; an AgentSettings.maxSteps above it means the run has no step limit. */
export const MAX_STEPS_LIMIT = 10_000

/** Longest custom instructions or SKILL.md Relay accepts, in characters. */
export const MAX_INSTRUCTIONS_CHARS = 1_000_000

// Skills

/**
 * Where a skill was found: your own skills in Relay's data folder, Claude
 * Code's personal skills (~/.claude/skills), or a workspace folder of the chat
 * (.relay/skills or .claude/skills).
 */
export type SkillSource = 'personal' | 'claude' | 'project'

export interface SkillInfo {
  /** Stable id: "personal:<name>", "claude:<name>" or "project:<name>:<folder hash>". */
  id: string
  name: string
  description: string
  source: SkillSource
  /** Absolute folder of the skill (contains SKILL.md). */
  dir: string
  enabled: boolean
  /** Only personal skills can be edited, renamed or deleted inside Relay. */
  editable: boolean
  /** Another enabled skill with the same name wins (personal, then project, then Claude Code). */
  shadowed?: boolean
  /** Why the AI cannot use it (for example missing front matter). */
  problem?: string
  /** The Claude Code plugin it comes from (e.g. "remotion"); the UI shows a plugin's skills as one group. */
  plugin?: string
}

/** A file inside a skill's folder. */
export interface SkillFile {
  /** Relative to the skill folder, forward slashes (e.g. "scripts/run.py"). */
  path: string
  size: number
}

export interface SkillSettings {
  /** Ids of skills the user switched off. */
  disabled: string[]
  /** Also offer the skills in ~/.claude/skills. */
  includeClaudeCode: boolean
}

export type DeepPartial<T> = {
  [K in keyof T]?: T[K] extends (infer U)[] ? U[] : T[K] extends object ? DeepPartial<T[K]> : T[K]
}

// Agent events

export interface KeyingProgress {
  runId: ID
  domain: string
  phase: 'step' | 'probe' | 'ready' | 'clear'
  step?: number
  stage?: 'NOTICE' | 'EXTERNALIZE' | 'NAME' | 'REFRAME' | 'COMMIT'
}

export type AgentEvent =
  /** Full snapshot of the assistant message being produced (throttled). */
  | { type: 'message'; chatId: ID; message: UIMessage }
  /** The run started/finished; busy drives the stop button & sidebar spinner. */
  | { type: 'status'; chatId: ID; busy: boolean }
  /** Transient run-scoped progress, sent over the existing agent:event IPC channel. */
  | { type: 'keying_progress'; chatId: ID; progress: KeyingProgress }
  /** Non-fatal notice (e.g. retrying after 429). */
  | { type: 'notice'; chatId: ID; level: 'info' | 'warn' | 'error'; text: string }

export type ApprovalDecision = 'allow' | 'allow-always' | 'deny'

// Window

export interface WindowState {
  maximized: boolean
  focused: boolean
  fullscreen: boolean
  /** Material actually applied by the OS for glass mode ('unsupported' = CSS-only fallback). */
  material: 'none' | 'acrylic' | 'mica' | 'vibrancy' | 'unsupported'
  /** True when the OS can blur the desktop behind the window (Win11 22H2+, macOS). */
  glassSupported: boolean
  /** Radius of the OS window corners in px (8 on Windows 11, 0 when maximized/snapped/fullscreen). */
  cornerRadius: number
  /** OS asks for less transparency (Windows "Transparency effects" off, macOS Reduce transparency). */
  reducedTransparency: boolean
  onBattery: boolean
  platform: 'win32' | 'darwin' | 'linux' | 'web'
}

export interface PickedFile {
  path: string
  name: string
  size: number
}
