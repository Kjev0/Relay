// Provider contract. To add a new AI provider:
//   1. create src/main/providers/<name>.ts exporting a ProviderDefinition
//   2. add it to the list in src/main/providers/registry.ts
// That is all. The settings UI, model picker and agent loop pick it up automatically.
// If the service speaks the OpenAI Chat Completions protocol you usually don't
// need a new provider at all: add a preset in src/main/providers/presets.ts.

import { scrub } from '../security-scrub'

import type { Effort, ModelInfo, ProviderConfig, ProviderDefinitionInfo, Usage } from '@shared/types'

// Normalized conversation sent to providers

export type InputPart =
  | { type: 'text'; text: string }
  | { type: 'image'; mediaType: string; base64: string }
  /** PDF sent natively where supported; adapters without support emit a text placeholder. */
  | { type: 'document'; mediaType: 'application/pdf'; base64: string; name: string }

export interface ToolCallRequest {
  id: string
  name: string
  input: Record<string, unknown>
  /** Set when the model produced arguments that are not valid JSON. The runner reports it back as a tool error. */
  parseError?: string
}

export type ProviderMessage =
  | { role: 'user'; content: InputPart[] }
  | {
      role: 'assistant'
      text: string
      toolCalls?: ToolCallRequest[]
      /**
       * Opaque data this same provider returned for the step (see ReplayMeta in
       * @shared/types). Only present when provider instance and model match, so
       * adapters may replay it verbatim instead of rebuilding from text/toolCalls.
       */
      replay?: unknown
    }
  | { role: 'tool'; toolCallId: string; name: string; content: string; isError?: boolean }

/** JSON-schema tool definition handed to the model. */
export interface ToolSpec {
  name: string
  description: string
  /** JSON Schema object: { type: 'object', properties, required } */
  parameters: Record<string, unknown>
}

export interface ChatRequest {
  model: string
  system: string
  messages: ProviderMessage[]
  tools: ToolSpec[]
  maxTokens: number
  temperature?: number
  /** Requested reasoning effort; adapters clamp or drop it per model. */
  effort?: Effort
  /** Assistant-start prefill. Anthropic appends it as the trailing assistant message so the model continues from it. Other adapters ignore it. */
  prefill?: string
  signal: AbortSignal
}

// Normalized stream events emitted by providers

export type StopReason = 'end' | 'tool_use' | 'max_tokens' | 'context_window' | 'refusal' | 'aborted' | 'error'

export type StreamEvent =
  | { type: 'text'; delta: string }
  | { type: 'reasoning'; delta: string }
  /** A tool call has started streaming (lets the UI show the card early). */
  | { type: 'tool_call_start'; id: string; name: string }
  /** Partial JSON arguments for a started call (optional, UI only). */
  | { type: 'tool_call_delta'; id: string; delta: string }
  /** A complete, parsed tool call. Always emitted for every call, after any start event. */
  | { type: 'tool_call'; call: ToolCallRequest }
  /** Opaque continuation data for this step. Emitted at most once per step, before 'done'. */
  | { type: 'replay'; data: unknown }
  | { type: 'usage'; usage: Usage }
  /** Non-fatal information for the user (e.g. "effort clamped to high"). */
  | { type: 'notice'; level: 'info' | 'warn'; text: string }
  /**
   * Emitted by streamWithRetry when a retryable failure happens AFTER visible
   * content was already streamed. The runner must discard every block for the
   * current step (and reset its local step accumulators) before consuming the
   * next event, so the retried attempt does not stack on top of partial output.
   * attempt is the number of the attempt about to start (2..maxAttempts).
   */
  | { type: 'retry_rollback'; attempt: number; maxAttempts: number; delayMs: number; reason: string }
  | { type: 'done'; stopReason: StopReason }

// Provider implementation

export interface ProviderContext {
  config: ProviderConfig
  /** Decrypted API key, if any. */
  apiKey?: string
  /** fetch implementation to use (Electron net.fetch in the app, global fetch in tests). */
  fetch: typeof fetch
  /** Per-call transport policy; never persisted or shared with another run/request. */
  streamPolicy?: {
    phase: 'bootstrap' | 'task' | 'title'
    runId: string
    onFirstByte?: () => void
    log?: (line: string) => void
  }
}

export interface ProviderDefinition extends ProviderDefinitionInfo {
  /** Stream one model turn. Must honour req.signal and throw ProviderError on HTTP failures. */
  stream(ctx: ProviderContext, req: ChatRequest): AsyncIterable<StreamEvent>
  /** Fetch available models from the API (required when canListModels is true). */
  listModels?(ctx: ProviderContext, signal?: AbortSignal): Promise<ModelInfo[]>
}

export type ProviderErrorKind =
  | 'auth'
  | 'permission'
  /** Out of credits / spend limit reached. Never retried. */
  | 'quota'
  | 'rate_limit'
  | 'overloaded'
  | 'bad_request'
  | 'not_found'
  | 'context_length'
  | 'timeout'
  | 'network'
  | 'server'
  /** The provider's wire payload (an SSE/NDJSON chunk, a tool-call JSON blob) was not valid JSON. Never retried: retrying the same bytes gets the same error. */
  | 'parse'
  /** The stream arrived with at least one event cut off and the damage reached the final output (missing finish_reason or dirty tool-call args). Retried a small number of times. */
  | 'truncated'
  | 'aborted'
  | 'unknown'

export class ProviderError extends Error {
  constructor(
    message: string,
    readonly kind: ProviderErrorKind,
    readonly status?: number,
    readonly retryAfterMs?: number,
    /** Provider request id, useful in bug reports. */
    readonly requestId?: string
  ) {
    // Scrub any registered API key or token-shaped substring out of the
    // error message. ProviderError bubbles up through IPC into the renderer
    // and the chat log — if an adapter accidentally included the Authorization
    // header text or a raw response body in its message, this is the last line
    // of defence before it ends up on-screen.
    super(scrub(message))
    this.name = 'ProviderError'
  }

  get retryable(): boolean {
    return (
      this.kind === 'rate_limit' ||
      this.kind === 'overloaded' ||
      this.kind === 'server' ||
      this.kind === 'network' ||
      this.kind === 'timeout' ||
      this.kind === 'truncated' ||
      // 'parse' is retryable too: a single malformed chunk is usually a one-off
      // (provider glitch, network bit flip); if it happens again on retry we
      // surface it. streamWithRetry caps parse retries at 3 attempts.
      this.kind === 'parse'
    )
  }
}
