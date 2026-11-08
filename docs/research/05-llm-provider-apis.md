# 05 — LLM provider APIs (October 2026) for Prism's multi-provider agent client

> Scope: everything the Electron **main process** (Node 24 / Electron 44, global `fetch`) needs to stream chat with
> tool calling from Anthropic, OpenAI, Google Gemini, Ollama and OpenAI-compatible services, plus a concrete
> architecture that fits the contract already in `src/main/providers/types.ts`.
>
> Research date: **2026-10-11**. Every model ID, endpoint and event name below was re-checked against the official
> docs on that date (sources at the end). Where something could not be verified it is marked **(verify)**.
>
> **Verified code:** §9.3 (SSE/NDJSON parser), §9.4 (stream mappers), §9.5 (request builders) and §10
> (errors, retry, watchdog) were type-checked with the project's own `tsc` (strict, `noUnusedLocals`). They were also
> run against 11 groups of fixture tests on Node 24, including real `fetch` abort and idle-timeout tests against a
> local `node:http` server. Some blocks here are reformatted more compactly than the tested files, and imports are
> trimmed in a few places, but the logic is unchanged.
>
> **Sketches:** §9.6–9.8 (provider file, registry/presets, agent loop) are written against the *proposed* contract in
> §9.1 and have not been compiled.

---

## 0. TL;DR: decisions for the build

1. **Use raw `fetch` with our own SSE/NDJSON parser. Don't use the provider SDKs.** (Rationale in §8.) This adds zero
   runtime dependencies. If you want `undici`, add it only to configure timeouts (§2).
2. **Five wire protocols, five adapters.** Map them onto the existing `kind`s:
   | `kind` (existing) | Wire protocol | Used for |
   |---|---|---|
   | `anthropic` | Anthropic Messages `POST /v1/messages` (SSE) | Claude; also any Anthropic-compatible endpoint (Ollama `/v1/messages`, DeepSeek `/anthropic`) |
   | `openai` | OpenAI **Responses** `POST /v1/responses` (SSE) | OpenAI, Azure OpenAI v1, xAI |
   | `openai-compatible` | OpenAI **Chat Completions** `POST /chat/completions` (SSE) | LM Studio, OpenRouter, Groq, Mistral, DeepSeek, Together, Fireworks, Gemini-compat, Ollama `/v1`, any custom server |
   | `gemini` | Gemini `generateContent` `:streamGenerateContent?alt=sse` | Google AI Studio keys |
   | `ollama` | Ollama native `POST /api/chat` (NDJSON) | Local models (needed for `num_ctx`, `think`, `keep_alive`) |
3. **OpenAI must use the Responses API.** Chat Completions does **not** support function calling with `gpt-6-astra`
   or `gpt-6.1-sol`. From GPT-5.4 on, it supports tools only with `reasoning_effort: "none"`. Chat Completions stays
   the protocol for the generic "OpenAI-compatible" adapter, because that is what every third-party server implements.
4. **Gemini: use `generateContent` now.** Google labels it "legacy" but says it "remains fully supported". The new
   Interactions API is still changing: there is an `Api-Revision` header, and the docs mix `v1beta` and `v1beta2`
   paths. Plan an Interactions adapter for later.
5. **Treat opaque continuation data as first-class.** Each provider returns state that must be sent back
   *verbatim* on the next request:
   - Anthropic `thinking` blocks with signatures, in exact block order
   - OpenAI `reasoning` items with `encrypted_content`
   - Gemini `thoughtSignature` on `functionCall` parts
   - DeepSeek `reasoning_content`
   - OpenRouter `reasoning_details`
   - Gemini-compat `extra_content.google.thought_signature`

   Add one field, `replay?: ReplayMeta`, to the assistant `ProviderMessage` and persist it per step (§9.1). If you get
   this wrong, the API returns 400s or tool-use quality drops.
6. **Keep histories append-only, and keep `system` and `tools` stable within a chat.** On Claude Opus 5.5 / Sonnet 5.5 /
   Haiku 5.5 / Fable 5.1, changing earlier history invalidates replayed thinking blocks. For accounts created on or
   after 2026-08-31 this is a 400. When the user adds a folder or file mid-chat, send that as **new user-turn content**.
   Don't rewrite the system prompt. Declare the full tool set every time and gate execution, not declaration.
7. **Never send sampling params by default.** Several models reject `temperature`/`top_p`/`top_k` (Claude Opus 5.5:
   400). Gemini deprecated them on 2026-07-21. Make temperature a per-model opt-in, and replace the boolean
   `reasoning` flag with an **effort level** (§9.1).
8. **Never send forced tool choice.** `tool_choice` `any`/`tool` returns 400 on Opus 5.5 / Sonnet 5.5 / Fable 5.1.
   An IDE agent only needs `auto`.
9. **Retry only before the first visible token.** Use full-jitter exponential backoff and honor `retry-after` /
   `retry-after-ms` / Google `RetryInfo`. Never retry quota errors (insufficient credits or spend caps also come back
   as 429). Once output has streamed, surface the error instead of retrying.
10. **Cancel with one `AbortController` per run.** Add an idle watchdog that every SSE chunk resets, including
    `ping` events and `: comment` keep-alives. Node's bundled undici has a default `headersTimeout` of 300 s, which can
    kill cold-loading Ollama models. Configure it (§2).

---

## 1. Verified model IDs (2026-10-11)

Use these as `defaultModels`. Always prefer the live model list (§3.9, §4.7, §5.8) once a key is configured.

| Provider | Flagship | Balanced / default | Fast / cheap | Notes |
|---|---|---|---|---|
| **Anthropic** | `claude-fable-5-1` ($10/$50 per MTok, 1M ctx, 128K out) | **`claude-opus-5-5`** ($4/$20; Anthropic's recommended starting model) | `claude-haiku-5-5` (from $0.10/$0.50); `claude-sonnet-5-5` ($2/$10) is the speed/intelligence middle | All: 1M context, 128K max output, text+image input, tools, adaptive thinking. Default effort: Opus 5.5 & Haiku 5.5 = `medium`; Fable 5.1 & Sonnet 5.5 = `high`. Legacy still served: `claude-fable-5`, `claude-opus-5`, `claude-opus-4-8/4-7/4-6`, `claude-sonnet-5`, `claude-sonnet-4-6`, `claude-haiku-4-5`. Dateless IDs are pinned snapshots; never append dates. |
| **OpenAI** | `gpt-6-astra` ($10/$50, 1.05M ctx, 128K out) | `gpt-6.1-sol` ($2/$10; "near-Astra performance") | `gpt-6-luna` ($0.10/$0.50) | Reasoning effort: astra & 6.1-sol `low…max` (**no `none`**; `none` → 400 on astra); luna `none…max`. **Tool calling requires the Responses API** on astra / 6.1-sol. Older but current: `gpt-5.6-sol/terra/luna`, `gpt-5.5`, `gpt-5.4`, `gpt-5.4-mini`, `gpt-5`, `gpt-5-mini`, `gpt-5-nano`; open-weight `gpt-oss-120b/20b`. |
| **Google Gemini** | `gemini-3.1-pro-preview` (preview; thinking can't be disabled; default `high`) | **`gemini-3.8-flash`** (GA 2026-09-02; 1,048,576 in / 65,536 out; tools, thinking, structured output, caching) | `gemini-3.5-flash-lite` (GA 2026-07-21) | `gemini-3.7-flash` is deprecated (routes to 3.8-flash); `gemini-3.5-flash` is deprecated (routes to 3.6-flash) since 2026-10-08. Gemini 2.5 is limited to previously active users. Avoid `*-latest` aliases (they moved twice this year). |
| **xAI** | `grok-4.7` ("most capable", 500k ctx) | `grok-4.6`, `grok-4.5` | `grok-build-0.1` (cheapest listed text model) | Responses API is the primary interface. Chat Completions is labelled deprecated/legacy but still works. |
| **DeepSeek** | `deepseek-v4-pro` | `deepseek-flash` (served by DeepSeek-V4.1-Flash) | — | Legacy names `deepseek-v4-flash` and `deepseek-v4-flash-vision-exp` are still accepted. Thinking is on by default (effort `high`). |
| **Groq** (production) | `openai/gpt-oss-120b` | `llama-3.3-70b-versatile` | `llama-3.1-8b-instant` | All 131,072 ctx. The preview list changes often, so use `/models`. |
| **Mistral** | `mistral-large-latest` (Large 4, open-weight multimodal) | `mistral-medium-latest` (Medium 3.5, "frontier-class") **(verify alias)** | `mistral-small-latest` (Small 4) | The docs examples use `mistral-large-latest` and `mistral-small-latest`. Magistral/Devstral are deprecated. Use `/v1/models`. |
| **Ollama / LM Studio** | — | user-pulled models | — | Always read the list from `/api/tags` or `/v1/models`. |

---

## 2. Transport in the Electron main process

- **Call providers only from main.** That keeps keys out of the renderer, avoids CORS, and gives you
  Node streams. `src/main/providers/http/*` is the only code that touches the network.
- **`fetch` = Node's bundled undici.** Electron 44.7.0 ships **Node 24.21.0** (checked against `releases.electronjs.org`).
  Node 24.14 bundles undici 7.21.0. Undici's defaults are `headersTimeout = 300 s` and `bodyTimeout = 300 s`
  (the maximum gap between chunks). Two consequences:
  - Ollama or LM Studio loading a large model and then pre-filling a long prompt can exceed 5 minutes before the
    first header. That fails as `TypeError: fetch failed` with cause `UND_ERR_HEADERS_TIMEOUT`.
  - Long silent reasoning phases with no keep-alives can trip `UND_ERR_BODY_TIMEOUT`.

  **Decision:** let our own watchdog (§10.4) own timeouts, and relax undici's once at startup:
  ```ts
  // src/main/index.ts, before anything calls fetch.
  // npm i undici@7 — keep the MAJOR equal to process.versions.undici (7.x on Node 24), not latest 8.x.
  import { Agent, setGlobalDispatcher } from 'undici'
  setGlobalDispatcher(new Agent({ headersTimeout: 15 * 60_000, bodyTimeout: 15 * 60_000, connect: { timeout: 30_000 } }))
  ```
  (Node's global `fetch` reads the shared global dispatcher. Verify with a slow local test server.)
- **Corporate proxies:** Node `fetch` ignores system proxy settings. Electron's `net.fetch(input, init)` uses Chromium's
  network stack. It is available in the main and utility processes, *only after `app.whenReady()`*, and it does not
  support `data:`/`blob:` URLs. Inject the fetch implementation (`StreamRequest.fetchImpl`, §10.3) so a setting can
  switch to `net.fetch`.
- **Local servers:** default to `http://127.0.0.1:11434` / `http://127.0.0.1:1234`, not `localhost`. On some
  machines `localhost` resolves to `::1` first while the server listens on IPv4 only.
- **IPC:** the agent runner already emits throttled `AgentEvent` snapshots. Keep provider events inside main and
  coalesce `text`/`reasoning` deltas before snapshotting. Never forward raw SSE to the renderer.

---

## 3. Anthropic Messages API

### 3.1 Endpoint and headers
```
POST https://api.anthropic.com/v1/messages
x-api-key: <key>
anthropic-version: 2023-06-01
content-type: application/json
anthropic-beta: <comma-separated betas>   (only when a beta feature is used)
```
Every response carries a `request-id` header (`req_…`). Log it and show it in error toasts.

### 3.2 Request shape for an agentic coding turn
```jsonc
{
  "model": "claude-opus-5-5",
  "max_tokens": 64000,                 // streaming; up to 128000 on current models
  "stream": true,
  "system": [{ "type": "text", "text": "<STABLE system prompt>" }],
  "cache_control": { "type": "ephemeral" },        // top-level = automatic prefix caching
  "thinking": { "type": "adaptive", "display": "summarized" },
  "output_config": { "effort": "high" },           // low | medium | high | xhigh | max
  "tools": [{
    "name": "write_file",
    "description": "Create or overwrite a file inside a workspace folder",
    "input_schema": { "type": "object", "properties": { "path": {"type":"string"}, "contents": {"type":"string"} }, "required": ["path","contents"] },
    "eager_input_streaming": true                  // stream big tool inputs as they're generated
  }],
  "messages": [
    { "role": "user", "content": [
      { "type": "image", "source": { "type": "base64", "media_type": "image/png", "data": "<b64>" } },
      { "type": "text", "text": "Fix the layout bug shown here" } ] },
    { "role": "assistant", "content": [ /* EXACT blocks from the previous response, incl. thinking+signature */
      { "type": "thinking", "thinking": "…", "signature": "EqQB…" },
      { "type": "tool_use", "id": "toolu_01…", "name": "read_file", "input": { "path": "src/App.tsx" } } ] },
    { "role": "user", "content": [   // ALL results of the step in ONE user message, tool_result blocks first
      { "type": "tool_result", "tool_use_id": "toolu_01…", "content": "…file text…" },
      { "type": "tool_result", "tool_use_id": "toolu_02…", "content": "ENOENT", "is_error": true } ] }
  ]
}
```
- `tool_choice` defaults to `auto`; omit it. `{type:"any"}` and `{type:"tool"}` return **400** on Opus 5.5, Sonnet 5.5 and
  Fable 5.1. `{type:"none"}` and `disable_parallel_tool_use` still work.
- **No assistant prefill.** The last message must be `user` on 4.6+ models, or you get a 400.
- **No sampling params** (`temperature`, `top_p`, `top_k`) on Opus 5.5 / Fable 5.x / Opus 4.7+: 400.
- `tool_result.content` can be a string or an array of `text`/`image` blocks. Use the array form to return
  screenshots.
- `strict: true` on a tool guarantees schema-valid input. It requires `additionalProperties:false` and
  `required` on every object. Leave it off for arbitrary or MCP schemas.
- **Eager input streaming**: without it, the API buffers each tool parameter and validates it before emitting any
  `input_json_delta`, so a large `contents` value is a silent gap of minutes. With it, fragments stream immediately,
  but the input is no longer validated. Parse the accumulated JSON strictly, validate it against the schema, and
  never run a call when `stop_reason` is `max_tokens` or `refusal`. On invalid JSON, return
  `{"type":"tool_result","tool_use_id":…,"is_error":true,"content":"{\"INVALID_JSON\": \"…\"}"}`.

### 3.3 SSE events
Flow: `message_start` → for each block (`content_block_start` → `content_block_delta`… → `content_block_stop`) →
`message_delta` (one or more) → `message_stop`. `ping` events can appear anywhere. **Unknown event types must be
ignored**, per Anthropic's versioning policy.

| Event | Payload | Use |
|---|---|---|
| `message_start` | `{message:{id, model, role, content:[], usage:{input_tokens, output_tokens, cache_read_input_tokens?, cache_creation_input_tokens?}}}` | initial usage, served model |
| `content_block_start` | `{index, content_block}` with type `text`, `thinking` (`thinking:"", signature:""`), `redacted_thinking` (`data`, complete at start), `tool_use` (`id`, `name`, `input:{}`), server-tool blocks, `fallback` (during server-side fallback: start/stop pair with no deltas), and future types | open block `index` |
| `content_block_delta` | `delta.type`: `text_delta{text}`, `input_json_delta{partial_json}`, `thinking_delta{thinking}`, `signature_delta{signature}` (sent just before stop), `citations_delta{citation}` | append |
| `content_block_stop` | `{index}` | parse tool JSON here |
| `message_delta` | `{delta:{stop_reason, stop_sequence}, usage:{output_tokens,…}}`. **Usage is cumulative.** | stop reason, final usage |
| `message_stop` | `{}` | end |
| `error` | `{"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}` | mid-stream failure after HTTP 200 |

With `display:"omitted"` (the **default** on Opus 5.5, Fable 5.x, Sonnet 5.x, Haiku 5.5 and Opus 4.7+), a thinking block
streams one empty `thinking_delta` plus a `signature_delta`. The UI then looks like a long pause. Send
`display:"summarized"` to show reasoning.

### 3.4 Stop reasons
`end_turn`, `max_tokens`, `stop_sequence`, `tool_use`, `pause_turn` (server-tool loop limit; send the content back to
continue), `refusal` (check `stop_details.category`; HTTP is still 200), and `model_context_window_exceeded`.

### 3.5 Thinking and effort (current models)
- Opus 5.5 / Fable 5.1: thinking is **always on**. Omitting it is the same as `{type:"adaptive"}`.
  `{type:"disabled"}` and `{type:"enabled",budget_tokens}` → 400. Control depth with `output_config.effort`.
- Sonnet 5.5: `disabled` → 400. To turn thinking off, send `{type:"between_tools"}` (only at effort ≤ `high`, with no
  other fields). Haiku 5.5 accepts `disabled` only at effort ≤ `high`.
- `budget_tokens` is rejected on everything from Opus 4.7 / Sonnet 5 onward. It still works on Haiku 4.5 and older.
- **Read capability flags from the Models API** (`capabilities.thinking.types.{adaptive,enabled,disabled}.supported`,
  `capabilities.effort.{low…max}.supported`) and build the request from them. Don't hard-code by model name.
- Effort default: **set it explicitly.** Opus 5.5 defaults to `medium`. For agent mode use `high` (or `xhigh` for hard
  coding tasks). For plain chat use `medium`/`low`.
- **Replay rules:** echo every `thinking`/`redacted_thinking` block back **unchanged and in order**. Filtering,
  reordering or rebuilding them → 400 ("cannot be modified"). Blocks from another Claude model are dropped silently.
  On Opus 5.5 / Sonnet 5.5 / Haiku 5.5 / Fable 5.1 ("preserved thinking"), a replayed block is valid only while the
  `system`, `tools` and earlier messages before it are unchanged. Accounts created on or after 2026-08-31 get **400**
  ("block is bound to a different conversation") when they edit history.
  → Keep transcripts append-only. On "edit and resend", truncate and regenerate (the blocks after the edit are gone
  anyway). Don't change `system`/`tools` mid-chat. On those models, workspace changes can also go in a mid-conversation
  `{"role":"system"}` message appended to `messages`.

### 3.6 Images and PDFs
- `image` block sources: `base64` (`media_type` image/jpeg|png|gif|webp), `url`, `file` (Files API).
- Limits: 10 MB per image (base64), 8000×8000 px, 600 images per request (100 on 200k-context models), 32 MB per
  request. With **more than 20 images**, each image must be ≤ 2000 px per side.
- Claude 4.7+ downsizes to a long edge of 2576 px / 4784 visual tokens. Cost is `⌈w/28⌉×⌈h/28⌉` tokens.
  **Resize client-side to ≤ 2000 px** to stay safe on every provider and control cost.
- PDF: `{"type":"document","source":{"type":"base64","media_type":"application/pdf","data":…}}`, placed before the text.

### 3.7 Prompt caching basics
- Top-level `cache_control:{type:"ephemeral"}` auto-places the breakpoint. You can also put `cache_control` on up to 4
  blocks. Render order is `tools` → `system` → `messages`. Any byte change in the prefix invalidates everything after
  it. The minimum cacheable prefix is 512–4096 tokens depending on the model.
- Check `usage.cache_read_input_tokens`. If it stays 0 on repeated turns, something in the prefix is changing.
  Common culprits: a timestamp in `system`, an unsorted tool list, or tools added or removed per turn.
- Cache reads are cheap: 5% of input on Opus 5.5 / Sonnet 5.5, 2.5% on Fable 5.1. For most models they also don't count
  toward ITPM rate limits, so stable prefixes pay off directly in an agent loop.

### 3.8 Refusals and server-side fallback (optional)
Opus 5.5 / Fable 5.1 / Sonnet 5.5 can stop with `stop_reason:"refusal"` (HTTP 200). On the first-party API you can opt in to
automatic rerouting with `anthropic-beta: server-side-fallback-2026-07-01` plus `"fallbacks":"default"` (Sonnet 5.5
supports only this form). Expose it as an Anthropic provider toggle, defaulting on for those models when `baseUrl` is
`api.anthropic.com`. The adapter already ignores the extra `fallback` blocks.

### 3.9 Models API
`GET /v1/models?limit=1000&after_id=…`. Response: `{data:[ModelInfo], has_more, first_id, last_id}`. Each entry has `id`,
`display_name`, `created_at`, `line` (`opus|sonnet|haiku|fable|mythos|null`), `lifecycle`
(`active|deprecated|retired`), `max_input_tokens`, `max_tokens`, and a full `capabilities` tree:
`image_input`, `pdf_input`, `thinking.types.*`, `effort.*`, `structured_outputs`, `context_management`, `server_tools`,
`batch`, `citations`. By default the list contains `active` and `deprecated` models. Group the model picker by `line`.

### 3.10 Errors and rate-limit headers
- Body: `{"type":"error","error":{"type":"…","message":"…"},"request_id":"req_…"}`.
- Status codes:

  | Status | `error.type` | Retry? |
  |---|---|---|
  | 400 | `invalid_request_error` | no — also used when **your own** spend limit is hit (message starts "You have reached your specified …") |
  | 401 | `authentication_error` | no |
  | 402 | `billing_error` | no |
  | 403 | `permission_error` | no |
  | 404 | `not_found_error` | no |
  | 409 | `conflict_error` | yes |
  | 413 | `request_too_large` | no |
  | 429 | `rate_limit_error` | yes — **except** the tier spend cap: no `retry-after`, `error.details.error_code: "enforced_spend_limit_reached"` |
  | 500 | `api_error` | yes |
  | 504 | `timeout_error` | yes |
  | 529 | `overloaded_error` | yes |
- Headers: `retry-after` (seconds), `anthropic-ratelimit-{requests,tokens,input-tokens,output-tokens}-{limit,remaining,reset}`.
- Interrupted stream on Claude 4.6+: don't prefill. Send a new **user** message: "Your previous response was
  interrupted and ended with […]. Continue from where you left off." Tool-use and thinking blocks can't be partially
  recovered.

---

## 4. OpenAI

### 4.1 Which API
| | Responses `/v1/responses` | Chat Completions `/v1/chat/completions` |
|---|---|---|
| OpenAI's stance | "recommended for all new projects"; new features land here | "remains supported" |
| Tool calling on `gpt-6-astra` / `gpt-6.1-sol` | yes | **no** |
| Tool calling on GPT-5.4+ with reasoning | yes | only with `reasoning_effort:"none"` (e.g. `gpt-6-luna`) |
| Reasoning across turns | reasoning items (`encrypted_content` when `store:false`) | lost |
| Third-party servers | some (Azure v1, xAI, Groq, LM Studio, Ollama ≥ 0.13.3 non-stateful) | **all** |

**Decision:** the `openai` kind uses **Responses**. The `openai-compatible` kind uses **Chat Completions**.

### 4.2 Responses request (stateless; we own the transcript)
```jsonc
POST https://api.openai.com/v1/responses
Authorization: Bearer <key>
{
  "model": "gpt-6.1-sol",
  "instructions": "<system prompt>",        // resend every request; NOT carried over by previous_response_id either
  "input": [
    { "role": "user", "content": [
      { "type": "input_text", "text": "…" },
      { "type": "input_image", "image_url": "data:image/png;base64,…", "detail": "auto" },
      { "type": "input_file", "filename": "spec.pdf", "file_data": "data:application/pdf;base64,…" } ] },
    /* previous assistant output items, verbatim: reasoning (with encrypted_content), message, function_call */
    { "type": "function_call_output", "call_id": "call_123", "output": "…tool result string…" }
  ],
  "tools": [{ "type": "function", "name": "read_file", "description": "…", "parameters": {…}, "strict": false }],
  "tool_choice": "auto", "parallel_tool_calls": true,
  "reasoning": { "effort": "medium", "summary": "auto" },
  "max_output_tokens": 64000,
  "store": false,
  "stream": true
}
```
- Tools are **internally tagged** (`{type, name, parameters}`), unlike Chat's `{type, function:{…}}`.
- **`strict` default differs.** If you omit it in Responses, the API *attempts* strict mode and silently falls back.
  Send `strict:false` for arbitrary schemas. Strict mode needs `additionalProperties:false` and every property in
  `required`.
- With `store:false` (stateless, or ZDR), reasoning items include `encrypted_content` by default. `include` is no
  longer required. "Any reasoning items returned in model responses with tool calls must also be passed back with tool
  call outputs." Our replay does exactly that.
- `instructions` is the system prompt. Don't also send a `developer` message.
- Files: Responses accepts many file types as `input_file` (`file_data` base64, `file_url`, `file_id`). Chat Completions
  accepts **PDF only**, as `{type:"file", file:{filename, file_data}}`.
- Images: PNG/JPEG/WEBP/non-animated GIF. `detail` can be `low|high|original|auto`. Max 30,000 patches per image.
  Max payload 512 MB.

### 4.3 Responses streaming events (SSE, each with `sequence_number`)
| Event | Key fields | Map to |
|---|---|---|
| `response.created` / `.in_progress` / `.queued` | `response{id, model, status}` | start |
| `response.output_item.added` | `output_index`, `item` (`message` / `reasoning` / `function_call{id, call_id, name, arguments:""}`) | `tool_call_start` for function_call |
| `response.content_part.added` / `.done` | | ignore |
| `response.output_text.delta` / `.done` | `item_id, output_index, content_index, delta` | text |
| `response.refusal.delta` / `.done` | `delta` | text + refusal stop |
| `response.reasoning_summary_part.added` / `.done`, `response.reasoning_summary_text.delta` / `.done` | `item_id, summary_index, delta` | reasoning |
| `response.reasoning_text.delta` / `.done` | raw reasoning (open-weight models) | reasoning |
| `response.function_call_arguments.delta` / `.done` | `item_id, output_index, delta` / `arguments` | tool args |
| `response.output_item.done` | complete `item` | **store verbatim for replay**; emit `tool_call` |
| `response.completed` | `response{usage:{input_tokens, input_tokens_details.cached_tokens, output_tokens, output_tokens_details.reasoning_tokens}}` | usage, stop |
| `response.incomplete` | `response.incomplete_details.reason` ∈ `max_output_tokens`, `content_filter`, `max_messages`, `steered` | stop |
| `response.failed` | `response.error{code, message}` | error |
| `error` | `{code, message, param}` | error |
| `response.*_call.*` (web/file search, code interpreter, MCP, image gen, shell…), `response.output_text.annotation.added`, `response.compaction.compacting` | | ignore |

### 4.4 Chat Completions streaming (the generic protocol)
```
data: {"id":"chatcmpl-…","object":"chat.completion.chunk","model":"…","choices":[{"index":0,"delta":{"role":"assistant","content":""},"finish_reason":null}]}
data: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"call_a","type":"function","function":{"name":"read_file","arguments":""}}]}}]}
data: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"function":{"arguments":"{\"path\":\"a"}}]}}]}
data: {"choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}
data: {"choices":[],"usage":{"prompt_tokens":10,"completion_tokens":5,"completion_tokens_details":{"reasoning_tokens":2}}}
data: [DONE]
```
- Accumulate `delta.tool_calls[]` **by `index`**. `id`, `type` and `function.name` arrive once. `function.arguments` is
  a string fragment to concatenate. Parallel calls interleave by index.
- `stream_options:{include_usage:true}` sends a final chunk with `choices: []`. Keep reading after `finish_reason`. If
  the stream is cancelled, you won't get usage.
- `finish_reason` ∈ `stop | length | tool_calls | content_filter | function_call` (deprecated). OpenRouter adds `error`.
- Request: `messages` with roles `system`/`developer` (OpenAI only), `user` (string or parts: `text`, `image_url{url}`,
  `file`), `assistant` (`content`, `tool_calls:[{id,type:"function",function:{name,arguments:"<json string>"}}]`), and
  `tool` (`tool_call_id`, `content`). Tools are `{type:"function", function:{name, description, parameters, strict?}}`.
  Use `max_completion_tokens` for OpenAI reasoning models; most third-party servers still expect `max_tokens`.

### 4.5 Models list and capabilities
`GET /v1/models` → `{object:"list", data:[{id, object:"model", created, owned_by, shutdown_date|null}]}`. It returns **no
capability data**, so ship a static capability table keyed by ID prefix (`gpt-6*`, `gpt-5.*`, `o3*`, …). Use
`shutdown_date` to show a deprecation badge.

### 4.6 Errors and rate-limit headers
- Body: `{"error":{"message","type","param","code"}}`.
- **429 is not always retryable.** These codes need user action: `credit_balance_exhausted`,
  `organization_spend_limit_exceeded`, `project_spend_limit_exceeded`, `organization_usage_limit_exceeded`, and the
  classic `insufficient_quota`. `slow_down` (429) and `server_is_overloaded` (503) are retryable. Follow `Retry-After`
  when it is present, otherwise use exponential backoff with jitter.
- Headers: `x-ratelimit-{limit,remaining,reset}-{requests,tokens}` (reset looks like `1s`, `6m0s`) and `Retry-After`.
  Some OpenAI and Azure stacks also send a non-standard `retry-after-ms`; read it first.

---

## 5. Google Gemini (Gemini Developer API)

### 5.1 Which API
The Interactions API (`POST /v1beta/interactions`) is GA (June 2026) and is "where new features launch". It streams
`interaction.*` / `step.start|delta|stop` events and streams function arguments (`delta.type:"arguments"`). However:
- It went through breaking changes in May 2026, with an `Api-Revision` header.
- The docs currently show both `/v1beta/interactions` and `/v1beta2/interactions`.
- It is stateful by default (`store:false` needed).

**Use `generateContent` for v1.** Google says it "remains fully supported" and gemini-3.8-flash works on it. Revisit
Interactions once the paths settle.

### 5.2 Request
```jsonc
POST https://generativelanguage.googleapis.com/v1beta/models/gemini-3.8-flash:streamGenerateContent?alt=sse
x-goog-api-key: <key>
{
  "systemInstruction": { "parts": [{ "text": "<system prompt>" }] },
  "contents": [
    { "role": "user",  "parts": [{ "text": "…" }, { "inlineData": { "mimeType": "image/png", "data": "<b64>" } }] },
    { "role": "model", "parts": [ /* EXACT parts from previous response, incl. thoughtSignature */ ] },
    { "role": "user",  "parts": [ { "functionResponse": { "id": "fc_1", "name": "read_file", "response": { "output": "…" } } } ] }
  ],
  "tools": [{ "functionDeclarations": [{ "name": "read_file", "description": "…", "parametersJsonSchema": { "type": "object", … } }] }],
  "toolConfig": { "functionCallingConfig": { "mode": "AUTO" } },     // AUTO | ANY | NONE | VALIDATED (+ allowedFunctionNames)
  "generationConfig": { "maxOutputTokens": 65536, "thinkingConfig": { "thinkingLevel": "medium", "includeThoughts": true } }
}
```
- Use **`parametersJsonSchema`** (full JSON Schema; mutually exclusive with `parameters`), not the OpenAPI-subset
  `parameters`. Function names: `[a-zA-Z0-9_.:-]`, max 128 characters.
- Roles are only `user` and `model`. Function responses go in a `user` content. `functionResponse.response` must be an
  object: use `{output: …}`, or `{error: …}` on failure. Multimodal tool results use `functionResponse.parts[].inlineData`.
- `thinkingLevel`: `minimal|low|medium|high`.
  - 3.8 Flash: `minimal` is not supported (error); default `medium`.
  - 3.1 Pro: no `minimal`; default `high`; thinking can't be disabled.
  - 3.5 Flash-Lite: default `minimal`.
  - `thinkingBudget` is for 2.5 models (`0` disables). Using it on Gemini 3 is "accepted for backwards compatibility"
    but discouraged.
- Don't send `temperature`/`topP`/`topK` (deprecated 2026-07-21).
- Inline data limits the **whole request to 20 MB**. Larger files go through the Files API (`fileData{mimeType,fileUri}`).
  Inline MIME types include images (png/jpeg/webp/heic/heif/gif/avif), `application/pdf`, text and code types,
  audio and video.

### 5.3 Stream format
Each SSE `data:` line is a full `GenerateContentResponse` chunk (CRLF-delimited):
```
data: {"candidates":[{"content":{"role":"model","parts":[{"text":"…","thought":true}]},"index":0}],"usageMetadata":{…},"modelVersion":"gemini-3.8-flash","responseId":"…"}
```
- Text parts stream as increments. Parts with `thought:true` are thought summaries (needs `includeThoughts`).
- **`functionCall` parts arrive complete in one chunk** (`{id, name, args}`), with no partial args.
- `finishReason` arrives on the last chunk:
  - `STOP`, `MAX_TOKENS`
  - safety family: `SAFETY`, `RECITATION`, `LANGUAGE`, `BLOCKLIST`, `PROHIBITED_CONTENT`, `SPII`, `IMAGE_SAFETY`
  - `MALFORMED_FUNCTION_CALL`, `UNEXPECTED_TOOL_CALL`, `TOO_MANY_TOOL_CALLS`
  - **`MISSING_THOUGHT_SIGNATURE`** (our replay bug)
  - `MALFORMED_RESPONSE`, `OTHER`, …
- `usageMetadata`: `promptTokenCount`, `cachedContentTokenCount`, `candidatesTokenCount`, `thoughtsTokenCount`,
  `toolUsePromptTokenCount`, `totalTokenCount`. Take the last chunk's values. Thought tokens are billed as output.
- `promptFeedback.blockReason` means the prompt was rejected.

### 5.4 Thought signatures (mandatory for Gemini 3 tool use)
- With a function call, Gemini 3 puts a `thoughtSignature` on the **first** `functionCall` part of each step.
  Parallel calls: only the first has one. Without a call, the signature (if any) is on the last part. When streaming,
  it can arrive on an **empty text part**, so read until `finishReason`.
- You **must** send each signature back in the exact part where it arrived. Within the current turn, a missing
  signature on the first call of any step → **400**: "Function call … is missing a `thought_signature`".
  Don't merge a signed part with another part.
- Parallel calls go back as `model: [FC1+sig, FC2]` then `user: [FR1, FR2]`. Interleaving FC1, FR1, FC2, FR2 → 400.
  Match results by `id`. Order doesn't matter.
- **Cross-model history** (calls produced by Claude or GPT, or injected): set `thoughtSignature` to the documented dummy
  `"skip_thought_signature_validator"` (or `"context_engineering_is_the_way_to_go"`).

### 5.5 Models list
`GET /v1beta/models?pageSize=1000&pageToken=…` → `{models:[{name:"models/…", baseModelId, version, displayName,
inputTokenLimit, outputTokenLimit, supportedGenerationMethods[], thinking, …}], nextPageToken}`. Keep models whose
`supportedGenerationMethods` include `generateContent`, and strip the `models/` prefix.

### 5.6 Errors
- Body: `{"error":{"code":429,"message":"…","status":"RESOURCE_EXHAUSTED","details":[…]}}`.
- Status codes:
  - 400 `INVALID_ARGUMENT` / `FAILED_PRECONDITION` (free tier not available in the region)
  - **402 `RESOURCE_EXHAUSTED`**: prepay credits depleted, "don't retry"
  - 403 `PERMISSION_DENIED`, 404 `NOT_FOUND`
  - 429 `RESOURCE_EXHAUSTED` (rate limit, retry)
  - 499 `CANCELLED`, 500 `INTERNAL` (often "input too long")
  - 503 `UNAVAILABLE` (overloaded, retry), 504 `DEADLINE_EXCEEDED`
- `details` may include a `google.rpc.RetryInfo` with `retryDelay:"21s"`.

### 5.7 Gemini's OpenAI-compatible endpoint (beta)
- `baseURL = https://generativelanguage.googleapis.com/v1beta/openai/` with `Authorization: Bearer <GEMINI key>`.
  Supports chat completions with streaming, tools, images, structured output, embeddings, batch,
  `GET /models` and `GET /models/{id}`.
- `reasoning_effort` maps to `thinking_level`. Thinking cannot be turned off on 3.x.
- Gemini-specific fields go in `extra_body: {"google": {"thinking_config": {"thinking_level":"low","include_thoughts":true}}}`.
- Thought signatures ride on each tool call as `extra_content.google.thought_signature` and **must be echoed back**.
  The generic adapter preserves per-call extras (§9.4).
- Use it only as a preset for users who prefer it. The native adapter is more faithful.

---

## 6. Ollama

| Endpoint | Notes |
|---|---|
| `POST /api/chat` (native, **NDJSON**, `stream` defaults to `true`) | Body: `model`, `messages[{role: system\|user\|assistant\|tool, content, images?: [b64], tool_calls?, thinking?, tool_name?}]`, `tools[{type:"function",function:{name,description,parameters}}]`, `think` (bool or a model-defined level string), `format`, `options{num_ctx, num_predict, temperature, …}`, `keep_alive` (`"10m"`; `0` unloads). Chunks: `{model, created_at, message:{role, content, thinking?, tool_calls?}, done}`. The final chunk has `done:true, done_reason, prompt_eval_count, eval_count, total_duration` (ns). |
| Tool calls (native) | Arrive **complete** in one chunk: `{"function":{"index":0,"name":"get_temperature","arguments":{"city":"Tokyo"}}}`. **`arguments` is an object**, and there is **no call id**, so synthesize one. Results go back as `{"role":"tool","tool_name":"get_temperature","content":"22°C"}`. Echo back the assistant's `thinking`, `content` and `tool_calls`. |
| `GET /api/tags` | `{models:[{name, model, modified_at, size, digest, details:{format, family, families, parameter_size, quantization_level}}]}` |
| `POST /api/show` | Per-model `capabilities` array (e.g. `completion`, `vision`, `tools`, `thinking` **(verify full set)**), used to set ModelInfo flags |
| `/v1/chat/completions`, `/v1/models`, `/v1/embeddings`, `/v1/responses` (≥ v0.13.3, non-stateful only) | API key ignored locally (any placeholder). Images are **base64 only**. `stream_options.include_usage` is supported. **Unsupported:** `tool_choice`, `logit_bias`, `user`, `n`. |
| `/v1/messages` (Anthropic-compatible subset) | Streaming, tools, thinking (`budget_tokens` accepted but not enforced), base64 images. **Not supported:** `tool_choice`, prompt caching, PDFs, count_tokens. |
| Cloud | `https://ollama.com/v1` and `https://ollama.com/v1/messages` with `Authorization: Bearer <OLLAMA_API_KEY>` |

**Use native `/api/chat` for the `ollama` kind.** It is the only way to set `num_ctx` (Ollama's default context is small
compared with an agent prompt plus tool schemas), `think` and `keep_alive`. Set `num_ctx` from the model's context
(capped by a user setting, e.g. 32768), and set `firstByteTimeoutMs` high (≥ 10 min) for cold loads.
`ECONNREFUSED` → "Ollama is not running".

---

## 7. OpenAI-compatible services: presets and quirks

| Preset | Base URL | Auth | Quirks the adapter must handle |
|---|---|---|---|
| **LM Studio** | `http://127.0.0.1:1234/v1` | none by default; Bearer token when "require auth" is on (0.4.0+) | Also `/v1/responses` and an Anthropic-compatible endpoint. Model list: `/v1/models`. |
| **OpenRouter** | `https://openrouter.ai/api/v1` | Bearer, plus optional `HTTP-Referer` and `X-OpenRouter-Title` (`X-Title` also accepted) | 1. SSE **comment keep-alives** `: OPENROUTER PROCESSING` (parser must skip `:` lines). 2. **Mid-stream errors arrive inside HTTP 200**: top-level `error:{code,message}` plus `finish_reason:"error"`. A 200 whose only event is an error is a failure. 3. Reasoning in `delta.reasoning` (string; `reasoning_content` is an alias) and `delta.reasoning_details[]` (`reasoning.summary` / `.encrypted` / `.text`). **Pass `reasoning_details` back unmodified and in order** during tool use. 4. Request reasoning with `reasoning:{effort}`, `reasoning:{max_tokens}`, `exclude` or `enabled`. 5. Usage always arrives in the final chunk (with `cost`). 6. Aborting the stream **stops billing** for OpenAI, Anthropic, Azure, Fireworks, Together, DeepSeek; not for Bedrock, Groq, Google, Mistral. 7. `GET /models` returns `{data:[{id, name, context_length, architecture:{input_modalities, output_modalities}, pricing, top_provider:{max_completion_tokens}, supported_parameters[]}]}`. Tools are supported when `supported_parameters` includes `tools`; vision when `input_modalities` includes `image`. |
| **Groq** | `https://api.groq.com/openai/v1` | Bearer | **400** if you send `logprobs`, `logit_bias`, `top_logprobs` or `messages[].name`. `n` must be 1. temperature 0 is coerced to ε. Also supports the Responses API. |
| **Mistral** | `https://api.mistral.ai/v1` | Bearer | `tool_choice` also accepts `any`/`required`. `reasoning_effort` ∈ `none,minimal,low,medium,high,xhigh`. `safe_prompt`. `prompt_mode:"reasoning"`. Delta `content` may be an **array of typed chunks** (text and thinking); handle both string and array forms. Tool-call ids have historically been validated as 9-char alphanumerics **(verify)**: when replaying foreign ids, remap deterministically. |
| **DeepSeek** | `https://api.deepseek.com` (Anthropic-compatible: `https://api.deepseek.com/anthropic`) | Bearer | Thinking on by default (`"thinking":{"type":"enabled"}`, `reasoning_effort` defaults to `high`). Reasoning streams in `delta.reasoning_content`. **With tools, `reasoning_content` must be passed back on every subsequent request, or you get a 400.** Without tools it is ignored. Thinking mode ignores `temperature` and the penalties. |
| **xAI** | `https://api.x.ai/v1` | Bearer | Use **Responses** (the `openai` kind): custom `function` tools plus `function_call_output` are documented. Chat Completions is labelled deprecated. xAI stores responses for 30 days unless `store:false`. **Verify** a two-turn stateless tool loop with replayed reasoning items. |
| **Together** | `https://api.together.ai/v1` (**`.ai`, not the old `.xyz`**) | Bearer | Chat, vision, tools, `response_format`. For reasoning models, "pass the reasoning field back under the same key" in multi-turn tool calling. |
| **Fireworks** | `https://api.fireworks.ai/inference/v1` | Bearer | Model ids look like `accounts/fireworks/models/<name>`. If prompt + `max_tokens` exceeds context, Fireworks **silently lowers `max_tokens`** (`context_length_exceeded_behavior: "truncate"\|"error"`). Usage comes in the last chunk (the one with `finish_reason`). An Anthropic-compatible API is also offered. |
| **Azure OpenAI (v1)** | `https://<resource>.openai.azure.com/openai/v1/` (also `…services.ai.azure.com/openai/v1/`) | `api-key: <key>` header, or `Authorization: Bearer <Entra token>` (scope `https://ai.azure.com/.default`) | **No `api-version` query** on v1. `model` is the **deployment name**. Responses is recommended. Chat Completions also serves non-OpenAI Foundry models (DeepSeek, Grok, MAI). Previews are opt-in via feature headers. |
| **Gemini (OpenAI-compat)** | `https://generativelanguage.googleapis.com/v1beta/openai` | Bearer | See §5.7. Preserve `extra_content` on tool calls. |
| **Ollama (OpenAI-compat)** | `http://127.0.0.1:11434/v1` | placeholder key | See §6. Prefer the native kind. |

Generic adapter rules (all implemented in §9.4):
- Skip SSE comment lines.
- Stop on `[DONE]` *or* EOF.
- Treat `chunk.error` as a failure.
- Read reasoning from `reasoning_content` or `reasoning`, and remember which key was used.
- Accept `content` as a string or an array.
- Index tool calls by `index`, falling back to `id`.
- Never concatenate a repeated `function.name`.
- Treat `finish_reason:"stop"` with tool calls present as `tool_use` (seen on local servers).
- Some servers send `arguments` as an object: stringify it.

---

## 8. Raw `fetch` + own parser vs official SDKs: decision

| | Official SDKs (`openai@7.32.0`, `@anthropic-ai/sdk@0.133.0`, `@google/genai@2.28.0`) | Raw `fetch` + 120-line SSE parser |
|---|---|---|
| Size | 21.1 MB + 13.3 MB + 11.9 MB unpacked (npm, 2026-10-11) ≈ **46 MB**. electron-vite externalizes `dependencies` from the main bundle, so they ship inside the asar. | ~0 |
| Uniform events / error taxonomy | Three different event models and error hierarchies to re-map anyway | One `StreamEvent` and one `ProviderError` by construction |
| Third-party servers | `openai` SDK covers OpenAI-compatible servers, but not Ollama native, Gemini or Anthropic. Still needs a parser for quirks (`reasoning_content`, `extra_content`, error chunks). | Same code path for every compat server; quirks are table-driven |
| Opaque replay data | Reachable, but behind typed objects that sometimes normalize or drop unknown fields | Exact wire objects kept verbatim (signatures, encrypted reasoning, unknown block types) |
| Abort | All support `AbortSignal`, with different cleanup semantics | One `AbortController` + `AbortSignal.any` for watchdogs |
| Retries / timeouts | Built in (default 2 retries, 10-min timeout). Nesting them inside our retry loop multiplies attempts, so you'd have to disable them in each SDK. | One policy (§10.2) that knows "already showed output" |
| What we lose | Typed params, tolerant partial-JSON helpers, automatic Gemini thought-signature handling, `finalMessage()` accumulators, API-drift fixes that ship with SDK releases | We maintain request/response types and fixture tests ourselves |

**Decision:** use raw `fetch` for all five adapters. The adapter boundary is per provider, so any single adapter can
switch to its SDK later (most plausibly Anthropic or Google) without touching the rest. Mitigate API drift with
recorded-SSE fixture tests per adapter (pattern in the verified test suite), and log `request-id` on every error. If you
prefer not to own the SSE parser, `eventsource-parser@4.1.1` (96 KB, recommended by OpenRouter) is a drop-in for §9.3.

---

## 9. Architecture

### 9.1 Contract changes to `src/main/providers/types.ts` (minimal, additive)
The current contract is close. These are the changes the research forces:

```ts
// 1) Opaque per-provider continuation data, replayed verbatim to the SAME provider instance + model.
export interface ReplayMeta {
  providerId: string // ProviderConfig.id (instance), not the kind
  kind: string
  model: string
  data: unknown // anthropic {content: Block[]} | openai {items: OutputItem[]} | gemini {parts: Part[]}
  //               | openai-compatible ChatReplayData | ollama {thinking}
}

export type ProviderMessage =
  | { role: 'user'; content: InputPart[] }
  | { role: 'assistant'; text: string; reasoning?: ReasoningPart[]; toolCalls?: ToolCallRequest[]; replay?: ReplayMeta } // + replay
  | { role: 'tool'; toolCallId: string; name: string; content: string; isError?: boolean }

export type InputPart =
  | { type: 'text'; text: string }
  | { type: 'image'; mediaType: string; base64: string }
  | { type: 'document'; mediaType: 'application/pdf'; base64: string; name: string } // + PDFs (text/code files stay inlined as text)

export interface ToolCallRequest {
  id: string
  name: string
  input: Record<string, unknown>
  parseError?: string // + invalid streamed JSON: runner returns an is_error result instead of executing
}

export type Effort = 'none' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max'
export interface ChatRequest {
  model: string
  system: string
  messages: ProviderMessage[]
  tools: ToolSpec[]
  maxTokens: number
  temperature?: number // send ONLY if the user set it for this model
  effort?: Effort // replaces `reasoning?: boolean`; each adapter clamps to what the model supports
  signal: AbortSignal
}

export type StopReason = 'end' | 'tool_use' | 'max_tokens' | 'refusal' | 'aborted' | 'error' | 'context_window' // + context_window

export type StreamEvent =
  | { type: 'text'; delta: string }
  | { type: 'reasoning'; delta: string }
  | { type: 'reasoning_end'; signature?: string; redacted?: string }
  | { type: 'tool_call_start'; id: string; name: string }
  | { type: 'tool_call_delta'; id: string; delta: string } // + live preview of e.g. write_file contents
  | { type: 'tool_call'; call: ToolCallRequest }
  | { type: 'usage'; usage: Usage } // + Usage.reasoningTokens
  | { type: 'notice'; level: 'info' | 'warn'; text: string } // + "Overloaded, retrying in 4s (2/4)"
  | { type: 'replay'; replay: ReplayMeta } // + emitted once, right before 'done'
  | { type: 'done'; stopReason: StopReason; providerStopReason?: string }
```
- Persist `replay` per **step** on `AssistantMessage` (e.g. `replays?: Record<number, ReplayMeta>` keyed by
  `Block.step`), so continuity survives an app restart. The renderer never needs it; strip it from IPC snapshots.
- Extend `ProviderErrorKind` with `'quota' | 'permission' | 'timeout'`. `retryable` must be **false** for `quota`
  (§10.1).
- Tool results: keep one `tool` message per result. The Anthropic and Gemini builders merge consecutive results into
  the single user turn those APIs require (§9.5).

**Effort mapping** (each adapter clamps using model capabilities):

| `Effort` | Anthropic | OpenAI Responses | Gemini 3.x `thinkingLevel` | Compat `reasoning_effort` | Ollama `think` |
|---|---|---|---|---|---|
| `none` | Opus 5.5 / Fable 5.1: impossible → `low`. Sonnet 5.5: `thinking:{type:"between_tools"}`. Haiku 5.5: `disabled` | `none` where supported (luna, gpt-5.5), else `low` | `minimal` where supported, else `low` | `none` (Mistral) or omit | `false` |
| `low` / `medium` / `high` | `output_config.effort` | `reasoning.effort` | same | same | `true` or the level string |
| `xhigh` / `max` | `xhigh` / `max` | `xhigh` / `max` (6.x) | `high` | provider-specific | `true` |

### 9.2 Module layout (matches the comment in `providers/types.ts`)
```
src/main/providers/
  types.ts                # contract (above)
  registry.ts             # export const PROVIDERS = [anthropic, openai, openaiCompatible, gemini, ollama]
  presets.ts              # data-only catalog of OpenAI-compatible (and other) presets
  anthropic.ts            # ProviderDefinition: build body → streamSSE → mapAnthropicStream
  openai.ts               # Responses
  openai-compatible.ts    # Chat Completions + quirks
  gemini.ts               # generateContent
  ollama.ts               # /api/chat NDJSON
  http/
    sse.ts                # parseSSE, parseNDJSON           (§9.3)
    request.ts            # streamSSE / streamNDJSON / getJSON + watchdog   (§10.3)
    errors.ts             # ProviderError + normalization   (§10.1)
    retry.ts              # streamWithRetry, backoff        (§10.2)
    json.ts               # parseToolArguments
```
**Adding a provider = one file + one line in `registry.ts`.** **Adding an OpenAI-compatible service = one object in
`presets.ts`**, or the user fills in "Custom (OpenAI-compatible)" in Settings: base URL, key, headers, quirk toggles.

### 9.3 SSE and NDJSON parser (verified)
```ts
// src/main/providers/http/sse.ts
// WHATWG-conformant Server-Sent Events parser for fetch() bodies (no dependencies).
// Handles: CRLF / LF / CR line endings (including a CRLF split across two chunks), UTF-8 code
// points split across chunks (TextDecoderStream), a leading BOM, comment lines (": ping",
// ": OPENROUTER PROCESSING"), multi-line `data:` fields, `event:`/`id:`/`retry:` fields,
// and a missing final blank line at EOF (lenient: the pending event is still dispatched).

export interface SSEMessage {
  /** `event:` field, or "message" when absent (OpenAI-style streams never set it). */
  event: string
  /** All `data:` lines of the event joined with "\n". */
  data: string
  id?: string
  retry?: number
}

export interface ParseOptions {
  /** Called for every received chunk, including comment-only keep-alives. Use it to feed an idle watchdog. */
  onActivity?: () => void
}

export async function* parseSSE(
  body: ReadableStream<Uint8Array>,
  opts: ParseOptions = {}
): AsyncGenerator<SSEMessage, void, undefined> {
  const reader = body.pipeThrough(new TextDecoderStream('utf-8')).getReader()
  let buffer = ''
  let firstChunk = true
  let dataLines: string[] = []
  let eventName = ''
  let lastEventId: string | undefined
  let retry: number | undefined

  const dispatch = (): SSEMessage | undefined => {
    if (dataLines.length === 0) {
      eventName = ''
      return undefined
    }
    const msg: SSEMessage = { event: eventName || 'message', data: dataLines.join('\n') }
    if (lastEventId !== undefined) msg.id = lastEventId
    if (retry !== undefined) msg.retry = retry
    dataLines = []
    eventName = ''
    retry = undefined
    return msg
  }

  const processLine = (line: string): SSEMessage | undefined => {
    if (line === '') return dispatch()
    if (line.charCodeAt(0) === 58 /* ':' */) return undefined // comment / keep-alive
    const colon = line.indexOf(':')
    const field = colon === -1 ? line : line.slice(0, colon)
    let value = colon === -1 ? '' : line.slice(colon + 1)
    if (value.charCodeAt(0) === 32 /* ' ' */) value = value.slice(1)
    switch (field) {
      case 'data':
        dataLines.push(value)
        break
      case 'event':
        eventName = value
        break
      case 'id':
        if (!value.includes('\u0000')) lastEventId = value
        break
      case 'retry':
        if (/^\d+$/.test(value)) retry = Number(value)
        break
      default:
        break // unknown field names are ignored per spec
    }
    return undefined
  }

  try {
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      opts.onActivity?.()
      let chunk = value
      if (firstChunk) {
        firstChunk = false
        if (chunk.charCodeAt(0) === 0xfeff) chunk = chunk.slice(1)
      }
      buffer += chunk

      let lineStart = 0
      let i = 0
      while (i < buffer.length) {
        const c = buffer.charCodeAt(i)
        if (c !== 10 && c !== 13) {
          i++
          continue
        }
        // A CR as the very last char may be the first half of a CRLF split across chunks: wait.
        if (c === 13 && i === buffer.length - 1) break
        const line = buffer.slice(lineStart, i)
        i += c === 13 && buffer.charCodeAt(i + 1) === 10 ? 2 : 1
        lineStart = i
        const msg = processLine(line)
        if (msg) yield msg
      }
      buffer = buffer.slice(lineStart)
    }
    // EOF. Flush an unterminated last line, then any pending event (spec says discard; real servers
    // sometimes omit the final blank line, so be lenient).
    if (buffer.length > 0) {
      const msg = processLine(buffer.endsWith('\r') ? buffer.slice(0, -1) : buffer)
      buffer = ''
      if (msg) yield msg
    }
    const tail = dispatch()
    if (tail) yield tail
  } finally {
    // Runs on normal completion, consumer break/return, and on errors (incl. AbortError):
    // cancelling propagates to the fetch body and releases the socket.
    reader.cancel().catch(() => {})
  }
}

/** Newline-delimited JSON (Ollama native /api/chat, /api/generate). */
export async function* parseNDJSON<T = unknown>(
  body: ReadableStream<Uint8Array>,
  opts: ParseOptions = {}
): AsyncGenerator<T, void, undefined> {
  const reader = body.pipeThrough(new TextDecoderStream('utf-8')).getReader()
  let buffer = ''
  try {
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      opts.onActivity?.()
      buffer += value
      let nl: number
      while ((nl = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, nl).trim()
        buffer = buffer.slice(nl + 1)
        if (line) yield JSON.parse(line) as T
      }
    }
    const rest = buffer.trim()
    if (rest) yield JSON.parse(rest) as T
  } finally {
    reader.cancel().catch(() => {})
  }
}
```
Test coverage: one stream fed byte-by-byte and at chunk sizes 1, 2, 3, 5, 7 and 64, containing a BOM, comments, a CRLF
split across chunks, `🌊` split across chunks, a lone-CR terminator, multi-line `data`, `id` persistence, and no
trailing blank line.

### 9.4 Stream mappers (verified against fixtures)

**Anthropic** keeps the exact `content` array (thinking signatures, block order, unknown and server-tool blocks) for
replay:
```ts
// src/main/providers/anthropic.ts (stream half)
import type { StopReason, StreamEvent, Usage } from './types'
import type { SSEMessage } from './http/sse'
import { errorFromAnthropicEvent } from './http/errors'
import { parseToolArguments } from './http/json'

type Block =
  | { type: 'text'; text: string; citations?: unknown[] }
  | { type: 'thinking'; thinking: string; signature: string }
  | { type: 'redacted_thinking'; data: string }
  | { type: 'tool_use'; id: string; name: string; input: unknown; _json: string }
  | ({ type: string } & Record<string, unknown>) // server-tool blocks, `fallback`, future types: kept verbatim

const STOP_MAP: Record<string, StopReason> = {
  end_turn: 'end', stop_sequence: 'end',
  pause_turn: 'end', // only with server tools; caller may re-send to continue
  tool_use: 'tool_use', max_tokens: 'max_tokens',
  model_context_window_exceeded: 'context_window', refusal: 'refusal'
}

export async function* mapAnthropicStream(
  sse: AsyncIterable<SSEMessage>,
  meta: { providerId: string; kind: string; model: string }
): AsyncGenerator<StreamEvent, void, undefined> {
  const blocks: Block[] = []
  const usage: Usage = {}
  let providerStop: string | undefined
  let model = meta.model

  for await (const msg of sse) {
    if (msg.event === 'ping') continue
    const ev = JSON.parse(msg.data)
    switch (ev.type) {
      case 'message_start': {
        model = ev.message?.model ?? model
        const u = ev.message?.usage ?? {}
        usage.inputTokens = u.input_tokens
        usage.outputTokens = u.output_tokens
        usage.cacheReadTokens = u.cache_read_input_tokens
        usage.cacheWriteTokens = u.cache_creation_input_tokens
        break
      }
      case 'content_block_start': {
        const cb = ev.content_block
        if (cb.type === 'tool_use') {
          blocks[ev.index] = { type: 'tool_use', id: cb.id, name: cb.name, input: {}, _json: '' }
          yield { type: 'tool_call_start', id: cb.id, name: cb.name }
        } else if (cb.type === 'thinking') {
          blocks[ev.index] = { type: 'thinking', thinking: cb.thinking ?? '', signature: cb.signature ?? '' }
        } else if (cb.type === 'text') {
          blocks[ev.index] = { type: 'text', text: cb.text ?? '' }
        } else {
          blocks[ev.index] = structuredClone(cb) // redacted_thinking (complete at start), server tools, fallback, unknown
        }
        break
      }
      case 'content_block_delta': {
        const b = blocks[ev.index] as Block | undefined
        const d = ev.delta
        if (!b) break
        if (d.type === 'text_delta' && b.type === 'text') {
          ;(b as { text: string }).text += d.text
          if (d.text) yield { type: 'text', delta: d.text }
        } else if (d.type === 'thinking_delta' && b.type === 'thinking') {
          ;(b as { thinking: string }).thinking += d.thinking
          if (d.thinking) yield { type: 'reasoning', delta: d.thinking } // '' when display is "omitted"
        } else if (d.type === 'signature_delta' && b.type === 'thinking') {
          ;(b as { signature: string }).signature += d.signature
        } else if (d.type === 'input_json_delta' && b.type === 'tool_use') {
          const tb = b as { id: string; _json: string }
          tb._json += d.partial_json
          if (d.partial_json) yield { type: 'tool_call_delta', id: tb.id, delta: d.partial_json }
        } else if (d.type === 'citations_delta' && b.type === 'text') {
          const tb = b as { citations?: unknown[] }
          ;(tb.citations ??= []).push(d.citation)
        } // unknown delta types: ignore (versioning policy allows new ones)
        break
      }
      case 'content_block_stop': {
        const b = blocks[ev.index] as Block | undefined
        if (!b) break
        if (b.type === 'tool_use') {
          const tb = b as { id: string; name: string; input: unknown; _json: string }
          const parsed = parseToolArguments(tb._json)
          tb.input = parsed.value ?? {}
          yield { type: 'tool_call', call: { id: tb.id, name: tb.name, input: parsed.value ?? {}, ...(parsed.error ? { parseError: parsed.error } : {}) } }
        } else if (b.type === 'thinking') {
          yield { type: 'reasoning_end', signature: (b as { signature: string }).signature }
        } else if (b.type === 'redacted_thinking') {
          yield { type: 'reasoning_end', redacted: (b as { data: string }).data }
        }
        break
      }
      case 'message_delta': {
        if (ev.delta?.stop_reason) providerStop = ev.delta.stop_reason
        const u = ev.usage ?? {} // cumulative counts
        if (u.output_tokens != null) usage.outputTokens = u.output_tokens
        if (u.input_tokens != null) usage.inputTokens = u.input_tokens
        if (u.cache_read_input_tokens != null) usage.cacheReadTokens = u.cache_read_input_tokens
        if (u.cache_creation_input_tokens != null) usage.cacheWriteTokens = u.cache_creation_input_tokens
        break
      }
      case 'message_stop':
        break
      case 'error':
        throw errorFromAnthropicEvent(ev, meta.providerId)
      default:
        break // unknown event types must be ignored
    }
  }

  // Exact content array for verbatim replay (thinking signatures, block order, server-tool blocks).
  const content = blocks
    .filter((b): b is Block => b !== undefined)
    .map((b) => {
      if (b.type !== 'tool_use') return b
      const { _json: _ignored, ...rest } = b as { _json: string } & Record<string, unknown>
      return rest
    })
  yield { type: 'usage', usage }
  yield { type: 'replay', replay: { providerId: meta.providerId, kind: meta.kind, model, data: { content } } }
  yield { type: 'done', stopReason: STOP_MAP[providerStop ?? ''] ?? (providerStop ? 'end' : 'error'), providerStopReason: providerStop }
}
```

**Chat Completions (generic, quirk-tolerant):**
```ts
// src/main/providers/openai-compatible.ts (stream half)
import type { StopReason, StreamEvent, Usage } from './types'
import type { SSEMessage } from './http/sse'
import { ProviderError } from './http/errors'
import { parseToolArguments } from './http/json'

interface ToolAcc {
  id: string; name: string; args: string; started: boolean
  /** Unknown per-call fields to replay verbatim, e.g. Gemini-compat `extra_content.google.thought_signature`. */
  extra?: Record<string, unknown>
}

export interface ChatReplayData {
  /** Which key carried reasoning text ('reasoning_content' DeepSeek/Together…, 'reasoning' OpenRouter/Groq/Ollama…). */
  reasoningKey?: 'reasoning_content' | 'reasoning'
  reasoning?: string
  /** OpenRouter structured reasoning; must be passed back unmodified during tool use. */
  reasoningDetails?: unknown[]
  toolCallExtras?: Record<string, Record<string, unknown>>
}

const FINISH_MAP: Record<string, StopReason> = {
  stop: 'end', length: 'max_tokens', tool_calls: 'tool_use', function_call: 'tool_use', content_filter: 'refusal', error: 'error'
}

let synth = 0
const syntheticId = (): string => `call_${Date.now().toString(36)}${(synth++).toString(36)}`

export async function* mapChatCompletionsStream(
  sse: AsyncIterable<SSEMessage>,
  meta: { providerId: string; kind: string; model: string }
): AsyncGenerator<StreamEvent, void, undefined> {
  const tools: ToolAcc[] = []
  const byId = new Map<string, number>()
  const replay: ChatReplayData = {}
  let usage: Usage | undefined
  let finish: string | undefined
  let model = meta.model

  for await (const msg of sse) {
    const data = msg.data.trim()
    if (data === '[DONE]') break
    if (!data) continue
    const chunk = JSON.parse(data)
    // OpenRouter (and some proxies) report failures *inside* a 200 stream.
    if (chunk.error) {
      const e = chunk.error
      throw new ProviderError(
        /overload|capacity|unavailable/i.test(String(e.message)) ? 'overloaded' : 'server',
        String(e.message ?? 'Upstream error'),
        { providerId: meta.providerId, providerCode: e.code != null ? String(e.code) : undefined, raw: chunk }
      )
    }
    if (chunk.model) model = chunk.model
    if (chunk.usage) usage = mapUsage(chunk.usage)

    const choice = chunk.choices?.[0]
    if (!choice) continue // e.g. the trailing usage-only chunk (choices: [])
    const d = choice.delta ?? {}

    // Reasoning: DeepSeek/Together/vLLM use reasoning_content; OpenRouter/Groq/Ollama use reasoning.
    const key = typeof d.reasoning_content === 'string' ? 'reasoning_content' : typeof d.reasoning === 'string' ? 'reasoning' : undefined
    if (key) {
      const r: string = d[key]
      if (r) {
        replay.reasoningKey = key
        replay.reasoning = (replay.reasoning ?? '') + r
        yield { type: 'reasoning', delta: r }
      }
    }
    if (Array.isArray(d.reasoning_details)) (replay.reasoningDetails ??= []).push(...d.reasoning_details)

    if (typeof d.content === 'string') {
      if (d.content) yield { type: 'text', delta: d.content }
    } else if (Array.isArray(d.content)) {
      // Mistral-style typed chunks: [{type:'text',text}, {type:'thinking', thinking:[{type:'text',text}]}]
      for (const c of d.content) {
        if (c?.type === 'text' && c.text) yield { type: 'text', delta: c.text }
        else if (c?.type === 'thinking') {
          const t = Array.isArray(c.thinking) ? c.thinking.map((x: { text?: string }) => x.text ?? '').join('') : String(c.thinking ?? '')
          if (t) yield { type: 'reasoning', delta: t }
        }
      }
    }
    if (typeof d.refusal === 'string' && d.refusal) yield { type: 'text', delta: d.refusal }

    for (const tc of d.tool_calls ?? []) {
      // Prefer `index` (OpenAI spec). Fall back to id, then "new call if it has an id, else last call".
      let slot: number
      if (typeof tc.index === 'number') slot = tc.index
      else if (tc.id && byId.has(tc.id)) slot = byId.get(tc.id)!
      else slot = tc.id || tools.length === 0 ? tools.length : tools.length - 1
      let acc = tools[slot]
      if (!acc) acc = tools[slot] = { id: tc.id ?? '', name: '', args: '', started: false }
      if (tc.id && !acc.id) acc.id = tc.id
      if (acc.id) byId.set(acc.id, slot)
      if (tc.function?.name && !acc.name) acc.name = tc.function.name // some servers repeat the name: don't append
      if (tc.extra_content) acc.extra = { extra_content: tc.extra_content }
      if (!acc.started && acc.name) {
        if (!acc.id) acc.id = syntheticId()
        acc.started = true
        yield { type: 'tool_call_start', id: acc.id, name: acc.name }
      }
      const a = tc.function?.arguments
      if (a != null && a !== '') {
        const piece = typeof a === 'string' ? a : JSON.stringify(a) // a few servers send an object
        acc.args += piece
        if (acc.started) yield { type: 'tool_call_delta', id: acc.id, delta: piece }
      }
    }
    if (choice.finish_reason) finish = choice.finish_reason // keep reading: usage chunk may follow
  }

  const calls = tools.filter((t) => t && t.name)
  for (const t of calls) {
    if (!t.id) t.id = syntheticId()
    const parsed = parseToolArguments(t.args)
    yield { type: 'tool_call', call: { id: t.id, name: t.name, input: parsed.value ?? {}, ...(parsed.error ? { parseError: parsed.error } : {}) } }
    if (t.extra) (replay.toolCallExtras ??= {})[t.id] = t.extra
  }
  if (usage) yield { type: 'usage', usage }
  yield { type: 'replay', replay: { providerId: meta.providerId, kind: meta.kind, model, data: replay } }
  // Several servers return finish_reason "stop" even when they emitted tool calls.
  const stop: StopReason =
    calls.length > 0 && (finish === 'stop' || finish === 'tool_calls' || finish === undefined) ? 'tool_use' : (FINISH_MAP[finish ?? ''] ?? 'end')
  yield { type: 'done', stopReason: stop, providerStopReason: finish }
}

function mapUsage(u: Record<string, any>): Usage {
  return {
    inputTokens: u.prompt_tokens,
    outputTokens: u.completion_tokens,
    reasoningTokens: u.completion_tokens_details?.reasoning_tokens,
    cacheReadTokens: u.prompt_tokens_details?.cached_tokens ?? u.prompt_cache_hit_tokens // DeepSeek naming (verify)
  }
}
```

**OpenAI Responses:**
```ts
// src/main/providers/openai.ts (stream half)
export async function* mapResponsesStream(
  sse: AsyncIterable<SSEMessage>,
  meta: { providerId: string; kind: string; model: string }
): AsyncGenerator<StreamEvent, void, undefined> {
  /** Completed output items, verbatim, in output_index order: the stateless replay payload. */
  const items: unknown[] = []
  const fnByItemId = new Map<string, { callId: string; name: string }>()
  let sawFunctionCall = false
  let model = meta.model
  let usage: Usage | undefined
  let stop: StopReason = 'end'
  let providerStop: string | undefined
  let reasoningOpen = false

  for await (const msg of sse) {
    if (!msg.data || msg.data === '[DONE]') continue
    const ev = JSON.parse(msg.data)
    switch (ev.type) {
      case 'response.created': case 'response.in_progress': case 'response.queued':
        model = ev.response?.model ?? model
        break
      case 'response.output_item.added': {
        const it = ev.item
        if (it?.type === 'function_call') {
          fnByItemId.set(it.id, { callId: it.call_id, name: it.name })
          yield { type: 'tool_call_start', id: it.call_id, name: it.name }
        }
        break
      }
      case 'response.output_text.delta':
        if (ev.delta) yield { type: 'text', delta: ev.delta }
        break
      case 'response.refusal.delta':
        if (ev.delta) yield { type: 'text', delta: ev.delta }
        stop = 'refusal'
        break
      case 'response.reasoning_summary_text.delta':
      case 'response.reasoning_text.delta': // raw reasoning (open-weight models)
        if (ev.delta) { reasoningOpen = true; yield { type: 'reasoning', delta: ev.delta } }
        break
      case 'response.reasoning_summary_part.done':
        if (reasoningOpen) yield { type: 'reasoning', delta: '\n\n' }
        break
      case 'response.function_call_arguments.delta': {
        const f = fnByItemId.get(ev.item_id)
        if (f && ev.delta) yield { type: 'tool_call_delta', id: f.callId, delta: ev.delta }
        break
      }
      case 'response.output_item.done': {
        const it = ev.item
        items[ev.output_index ?? items.length] = it // keep reasoning (with encrypted_content), message, function_call verbatim
        if (it?.type === 'reasoning' && reasoningOpen) { reasoningOpen = false; yield { type: 'reasoning_end' } }
        if (it?.type === 'function_call') {
          sawFunctionCall = true
          const parsed = parseToolArguments(it.arguments)
          yield { type: 'tool_call', call: { id: it.call_id, name: it.name, input: parsed.value ?? {}, ...(parsed.error ? { parseError: parsed.error } : {}) } }
        }
        break
      }
      case 'response.completed':
      case 'response.incomplete': {
        const r = ev.response ?? {}
        model = r.model ?? model
        if (r.usage) {
          usage = {
            inputTokens: r.usage.input_tokens,
            outputTokens: r.usage.output_tokens,
            reasoningTokens: r.usage.output_tokens_details?.reasoning_tokens,
            cacheReadTokens: r.usage.input_tokens_details?.cached_tokens
          }
        }
        if (ev.type === 'response.incomplete') {
          providerStop = r.incomplete_details?.reason
          stop = providerStop === 'max_output_tokens' ? 'max_tokens' : providerStop === 'content_filter' ? 'refusal' : 'end'
        } else {
          providerStop = r.status
          if (sawFunctionCall && stop !== 'refusal') stop = 'tool_use'
        }
        break
      }
      case 'response.failed': {
        const e = ev.response?.error ?? {}
        throw new ProviderError(e.code === 'rate_limit_exceeded' ? 'rate_limit' : 'server', e.message ?? 'Response failed', { providerId: meta.providerId, providerCode: e.code, raw: ev })
      }
      case 'error':
        throw new ProviderError('server', ev.message ?? 'Stream error', { providerId: meta.providerId, providerCode: ev.code ?? undefined, raw: ev })
      default:
        break // built-in tool progress events, annotations, etc.
    }
  }
  if (usage) yield { type: 'usage', usage }
  yield { type: 'replay', replay: { providerId: meta.providerId, kind: meta.kind, model, data: { items: items.filter(Boolean) } } }
  yield { type: 'done', stopReason: stop, providerStopReason: providerStop }
}
```

**Gemini** keeps parts verbatim. It merges only adjacent *unsigned* text parts of the same kind and never alters a
part that may carry a signature:
```ts
// src/main/providers/gemini.ts (stream half)
type GPart = { text?: string; thought?: boolean; thoughtSignature?: string; functionCall?: { id?: string; name: string; args?: Record<string, unknown> }; [k: string]: unknown }

const FINISH_MAP: Record<string, StopReason> = {
  STOP: 'end', MAX_TOKENS: 'max_tokens', SAFETY: 'refusal', RECITATION: 'refusal', LANGUAGE: 'refusal',
  BLOCKLIST: 'refusal', PROHIBITED_CONTENT: 'refusal', SPII: 'refusal', IMAGE_SAFETY: 'refusal'
}
let n = 0
export const GEMINI_SYNTHETIC_PREFIX = 'gemini_call_'

export async function* mapGeminiStream(
  sse: AsyncIterable<SSEMessage>,
  meta: { providerId: string; kind: string; model: string }
): AsyncGenerator<StreamEvent, void, undefined> {
  const parts: GPart[] = [] // model parts in arrival order, for verbatim replay
  let usage: Usage | undefined
  let finish: string | undefined
  let sawCall = false
  let inThought = false

  for await (const msg of sse) {
    if (!msg.data) continue
    const chunk = JSON.parse(msg.data)
    if (chunk.error) {
      throw new ProviderError(chunk.error.status === 'UNAVAILABLE' ? 'overloaded' : 'server', chunk.error.message ?? 'Gemini error', { providerId: meta.providerId, providerCode: chunk.error.status, raw: chunk })
    }
    if (chunk.promptFeedback?.blockReason) {
      throw new ProviderError('bad_request', `Prompt blocked: ${chunk.promptFeedback.blockReason}`, { providerId: meta.providerId, providerCode: chunk.promptFeedback.blockReason })
    }
    const u = chunk.usageMetadata
    if (u) {
      usage = {
        inputTokens: u.promptTokenCount,
        outputTokens: (u.candidatesTokenCount ?? 0) + (u.thoughtsTokenCount ?? 0),
        reasoningTokens: u.thoughtsTokenCount,
        cacheReadTokens: u.cachedContentTokenCount
      }
    }
    const cand = chunk.candidates?.[0]
    if (!cand) continue
    for (const p of (cand.content?.parts ?? []) as GPart[]) {
      if (p.functionCall) {
        sawCall = true
        // Gemini 3 returns ids; older models may not. Synthetic ids are never sent back (see builder).
        const id = p.functionCall.id ?? `${GEMINI_SYNTHETIC_PREFIX}${Date.now().toString(36)}_${n++}`
        parts.push({ ...p }) // verbatim: never alter a part that may carry a thoughtSignature
        yield { type: 'tool_call_start', id, name: p.functionCall.name }
        yield { type: 'tool_call', call: { id, name: p.functionCall.name, input: p.functionCall.args ?? {} } } // never streamed partially
        continue
      }
      if (typeof p.text === 'string') {
        if (p.thought) {
          inThought = true
          if (p.text) yield { type: 'reasoning', delta: p.text }
        } else {
          if (inThought) { inThought = false; yield { type: 'reasoning_end' } }
          if (p.text) yield { type: 'text', delta: p.text }
        }
      }
      // Merge adjacent unsigned text parts of the same kind; never merge a signed part with anything.
      const last = parts[parts.length - 1]
      const mergeable =
        last && typeof last.text === 'string' && typeof p.text === 'string' && !last.thoughtSignature && !p.thoughtSignature &&
        !!last.thought === !!p.thought && Object.keys(p).every((k) => k === 'text' || k === 'thought')
      if (mergeable) last.text += p.text!
      else parts.push({ ...p })
    }
    if (cand.finishReason) finish = cand.finishReason
  }
  if (inThought) yield { type: 'reasoning_end' }
  if (finish === 'MALFORMED_FUNCTION_CALL' || finish === 'MISSING_THOUGHT_SIGNATURE' || finish === 'UNEXPECTED_TOOL_CALL') {
    throw new ProviderError(finish === 'MALFORMED_FUNCTION_CALL' ? 'server' : 'bad_request', `Gemini finished with ${finish}`, { providerId: meta.providerId, providerCode: finish })
  }
  if (usage) yield { type: 'usage', usage }
  yield { type: 'replay', replay: { providerId: meta.providerId, kind: meta.kind, model: meta.model, data: { parts } } }
  const stop: StopReason = sawCall && (finish === 'STOP' || finish === undefined) ? 'tool_use' : (FINISH_MAP[finish ?? ''] ?? 'end')
  yield { type: 'done', stopReason: stop, providerStopReason: finish }
}
```

**Ollama native:**
```ts
// src/main/providers/ollama.ts (stream half) — chunks come from parseNDJSON
let k = 0
export async function* mapOllamaStream(
  chunks: AsyncIterable<OllamaChunk>, // {message?:{content?, thinking?, tool_calls?}, done?, done_reason?, prompt_eval_count?, eval_count?, error?}
  meta: { providerId: string; kind: string; model: string }
): AsyncGenerator<StreamEvent, void, undefined> {
  let thinking = ''
  let sawCall = false
  let doneReason: string | undefined
  let usage: { inputTokens?: number; outputTokens?: number } | undefined
  for await (const c of chunks) {
    if (c.error) throw new ProviderError('server', c.error, { providerId: meta.providerId, raw: c })
    const m = c.message
    if (m?.thinking) { thinking += m.thinking; yield { type: 'reasoning', delta: m.thinking } }
    if (m?.content) yield { type: 'text', delta: m.content }
    for (const tc of m?.tool_calls ?? []) {
      // Calls arrive complete (arguments is an object); the native API has no call id → synthesize.
      sawCall = true
      const id = tc.id ?? `ollama_call_${(k++).toString(36)}`
      const args = typeof tc.function.arguments === 'string' ? safeParse(tc.function.arguments) : tc.function.arguments
      yield { type: 'tool_call_start', id, name: tc.function.name }
      yield { type: 'tool_call', call: { id, name: tc.function.name, input: args ?? {} } }
    }
    if (c.done) { doneReason = c.done_reason; usage = { inputTokens: c.prompt_eval_count, outputTokens: c.eval_count } }
  }
  if (thinking) yield { type: 'reasoning_end' }
  if (usage) yield { type: 'usage', usage }
  yield { type: 'replay', replay: { providerId: meta.providerId, kind: meta.kind, model: meta.model, data: { thinking } } }
  yield { type: 'done', stopReason: sawCall ? 'tool_use' : doneReason === 'length' ? 'max_tokens' : 'end', providerStopReason: doneReason }
}
```

`parseToolArguments`:
```ts
// src/main/providers/http/json.ts
export function parseToolArguments(raw: string | undefined): { value?: Record<string, unknown>; error?: string } {
  const s = (raw ?? '').trim()
  if (s === '') return { value: {} } // zero-arg tools stream nothing (Anthropic) or "" (OpenAI)
  try {
    const v: unknown = JSON.parse(s)
    if (v && typeof v === 'object' && !Array.isArray(v)) return { value: v as Record<string, unknown> }
    return { error: 'Tool arguments must be a JSON object' }
  } catch (e) {
    return { error: `Invalid JSON in tool arguments: ${(e as Error).message}` }
  }
}
```

### 9.5 Request builders (verified)
Every builder uses the same rule: **replay is used only if `replay.providerId === target.providerId && replay.model ===
target.model`**. Otherwise it degrades to portable text plus tool calls.

```ts
export const usable = (r: ReplayMeta | undefined, t: { providerId: string; model: string }): r is ReplayMeta =>
  !!r && r.providerId === t.providerId && r.model === t.model

/** Deterministic id sanitizer, applied to tool calls *and* their results so they always match. */
export const safeId = (id: string): string => id.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 64) || 'call'
```

**Anthropic:**
```ts
type ABlock = Record<string, unknown>
export function buildAnthropicBody(
  t: Target,
  r: { system: string; messages: ProviderMessage[]; tools: ToolSpec[]; maxTokens: number; effort?: Effort; adaptiveThinking: boolean }
) {
  const messages: Array<{ role: 'user' | 'assistant'; content: ABlock[] }> = []
  const push = (role: 'user' | 'assistant', blocks: ABlock[]): void => {
    if (blocks.length === 0) return
    const last = messages[messages.length - 1]
    if (last && last.role === role) last.content.push(...blocks)
    else messages.push({ role, content: blocks })
  }
  for (const m of r.messages) {
    if (m.role === 'user') {
      push('user', m.content.map((p) =>
        p.type === 'text' ? { type: 'text', text: p.text }
        : p.type === 'image' ? { type: 'image', source: { type: 'base64', media_type: p.mediaType, data: p.base64 } }
        : { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: p.base64 }, title: p.name }))
    } else if (m.role === 'assistant') {
      // Same provider+model: replay the exact block array (thinking signatures, order) or the API 400s.
      const exact = usable(m.replay, t) ? ((m.replay.data as { content?: ABlock[] }).content ?? undefined) : undefined
      push('assistant', exact ?? [
        ...(m.text ? [{ type: 'text', text: m.text }] : []),
        ...(m.toolCalls ?? []).map((c) => ({ type: 'tool_use', id: safeId(c.id), name: c.name, input: c.input }))
      ])
    } else {
      // All results of one step end up in ONE user message (consecutive pushes merge), tool_result first.
      push('user', [{ type: 'tool_result', tool_use_id: safeId(m.toolCallId), content: m.content, ...(m.isError ? { is_error: true } : {}) }])
    }
  }
  return {
    model: t.model,
    max_tokens: r.maxTokens,
    stream: true,
    ...(r.system ? { system: [{ type: 'text', text: r.system }] } : {}),
    messages,
    ...(r.tools.length ? { tools: r.tools.map((x) => ({ name: x.name, description: x.description, input_schema: x.parameters, eager_input_streaming: true })) } : {}),
    cache_control: { type: 'ephemeral' }, // automatic prefix caching (tools → system → messages)
    ...(r.adaptiveThinking ? { thinking: { type: 'adaptive', display: 'summarized' } } : {}),
    ...(r.effort && r.effort !== 'none' && r.effort !== 'minimal' ? { output_config: { effort: r.effort } } : {})
  }
}
```

**Chat Completions (generic):**
```ts
export interface CompatQuirks {
  maxTokensField: 'max_tokens' | 'max_completion_tokens'
  streamUsage: boolean
  systemRole: 'system' | 'developer'
  sendReasoningEffort: boolean
  /** Put reasoning text back on assistant messages (DeepSeek thinking+tools requires it, Together recommends it). */
  replayReasoning: boolean
  supportsToolChoice: boolean
  supportsPdf: boolean
}

export function buildChatCompletionsBody(
  t: Target, q: CompatQuirks,
  r: { system: string; messages: ProviderMessage[]; tools: ToolSpec[]; maxTokens: number; effort?: Effort }
) {
  const messages: Record<string, unknown>[] = []
  if (r.system) messages.push({ role: q.systemRole, content: r.system })
  for (const m of r.messages) {
    if (m.role === 'user') {
      const textOnly = m.content.every((p) => p.type === 'text')
      messages.push({
        role: 'user',
        content: textOnly
          ? m.content.map((p) => (p as { text: string }).text).join('\n\n')
          : m.content.map((p) =>
              p.type === 'text' ? { type: 'text', text: p.text }
              : p.type === 'image' ? { type: 'image_url', image_url: { url: `data:${p.mediaType};base64,${p.base64}` } }
              : q.supportsPdf ? { type: 'file', file: { filename: p.name, file_data: `data:application/pdf;base64,${p.base64}` } }
              : { type: 'text', text: `[PDF "${p.name}" omitted: this provider does not accept PDF input]` })
      })
    } else if (m.role === 'assistant') {
      const rep = usable(m.replay, t) ? (m.replay.data as ChatReplayData) : undefined
      const msg: Record<string, unknown> = { role: 'assistant', content: m.text || null }
      if (m.toolCalls?.length) {
        msg.tool_calls = m.toolCalls.map((c) => ({
          id: safeId(c.id), type: 'function', function: { name: c.name, arguments: JSON.stringify(c.input) },
          ...(rep?.toolCallExtras?.[c.id] ?? {}) // e.g. Gemini-compat extra_content.google.thought_signature
        }))
      }
      if (rep && q.replayReasoning && rep.reasoningKey && rep.reasoning) msg[rep.reasoningKey] = rep.reasoning
      if (rep?.reasoningDetails) msg.reasoning_details = rep.reasoningDetails // OpenRouter: unmodified
      messages.push(msg)
    } else {
      messages.push({ role: 'tool', tool_call_id: safeId(m.toolCallId), content: m.content })
    }
  }
  return {
    model: t.model, messages, stream: true,
    ...(q.streamUsage ? { stream_options: { include_usage: true } } : {}),
    [q.maxTokensField]: r.maxTokens,
    ...(r.tools.length ? { tools: r.tools.map((x) => ({ type: 'function', function: { name: x.name, description: x.description, parameters: x.parameters } })) } : {}),
    ...(r.tools.length && q.supportsToolChoice ? { tool_choice: 'auto' } : {}),
    ...(q.sendReasoningEffort && r.effort ? { reasoning_effort: r.effort } : {})
  }
}
```

**Responses:**
```ts
export function buildResponsesBody(
  t: Target,
  r: { system: string; messages: ProviderMessage[]; tools: ToolSpec[]; maxTokens: number; effort?: Effort; summaries: boolean }
) {
  const input: unknown[] = []
  for (const m of r.messages) {
    if (m.role === 'user') {
      input.push({ role: 'user', content: m.content.map((p) =>
        p.type === 'text' ? { type: 'input_text', text: p.text }
        : p.type === 'image' ? { type: 'input_image', image_url: `data:${p.mediaType};base64,${p.base64}`, detail: 'auto' }
        : { type: 'input_file', filename: p.name, file_data: `data:application/pdf;base64,${p.base64}` }) })
    } else if (m.role === 'assistant') {
      if (usable(m.replay, t)) {
        // Stateless continuation: replay reasoning (encrypted_content), message and function_call items verbatim.
        input.push(...((m.replay.data as { items?: unknown[] }).items ?? []))
      } else {
        if (m.text) input.push({ role: 'assistant', content: m.text })
        for (const c of m.toolCalls ?? []) input.push({ type: 'function_call', call_id: safeId(c.id), name: c.name, arguments: JSON.stringify(c.input) })
      }
    } else {
      input.push({ type: 'function_call_output', call_id: safeId(m.toolCallId), output: m.content })
    }
  }
  return {
    model: t.model,
    instructions: r.system || undefined, // resend every request; it is not carried between responses
    input, stream: true,
    store: false, // stateless: we own the transcript; reasoning comes back as encrypted_content
    max_output_tokens: r.maxTokens,
    ...(r.tools.length ? {
      tools: r.tools.map((x) => ({ type: 'function', name: x.name, description: x.description, parameters: x.parameters, strict: false })),
      tool_choice: 'auto', parallel_tool_calls: true
    } : {}),
    ...(r.effort ? { reasoning: { effort: r.effort, ...(r.summaries ? { summary: 'auto' } : {}) } } : {})
  }
}
```

**Gemini:**
```ts
/** Documented escape hatch for function calls that Gemini did not produce (other model / injected). */
export const GEMINI_SKIP_SIGNATURE = 'skip_thought_signature_validator'

export function buildGeminiBody(
  t: Target,
  r: { system: string; messages: ProviderMessage[]; tools: ToolSpec[]; maxTokens: number; thinkingLevel?: 'minimal' | 'low' | 'medium' | 'high' }
) {
  const contents: Array<{ role: 'user' | 'model'; parts: Record<string, unknown>[] }> = []
  const push = (role: 'user' | 'model', parts: Record<string, unknown>[]): void => {
    if (parts.length === 0) return
    const last = contents[contents.length - 1]
    if (last && last.role === role) last.parts.push(...parts)
    else contents.push({ role, parts })
  }
  for (const m of r.messages) {
    if (m.role === 'user') {
      push('user', m.content.map((p) => (p.type === 'text' ? { text: p.text } : { inlineData: { mimeType: p.mediaType, data: p.base64 } })))
    } else if (m.role === 'assistant') {
      if (usable(m.replay, t)) {
        push('model', (m.replay.data as { parts: Record<string, unknown>[] }).parts)
      } else {
        const parts: Record<string, unknown>[] = m.text ? [{ text: m.text }] : []
        ;(m.toolCalls ?? []).forEach((c, i) =>
          parts.push({
            functionCall: { ...(c.id.startsWith(GEMINI_SYNTHETIC_PREFIX) ? {} : { id: c.id }), name: c.name, args: c.input },
            ...(i === 0 ? { thoughtSignature: GEMINI_SKIP_SIGNATURE } : {}) // first call of a step must carry a signature
          }))
        push('model', parts)
      }
    } else {
      // All responses for a step go in one user turn, after the model turn: FC1, FC2, FR1, FR2.
      push('user', [{ functionResponse: {
        ...(m.toolCallId.startsWith(GEMINI_SYNTHETIC_PREFIX) ? {} : { id: m.toolCallId }),
        name: m.name,
        response: m.isError ? { error: m.content } : { output: m.content }
      } }])
    }
  }
  return {
    ...(r.system ? { systemInstruction: { parts: [{ text: r.system }] } } : {}),
    contents,
    ...(r.tools.length ? {
      tools: [{ functionDeclarations: r.tools.map((x) => ({ name: x.name, description: x.description, parametersJsonSchema: x.parameters })) }],
      toolConfig: { functionCallingConfig: { mode: 'AUTO' } }
    } : {}),
    generationConfig: { maxOutputTokens: r.maxTokens, thinkingConfig: { includeThoughts: true, ...(r.thinkingLevel ? { thinkingLevel: r.thinkingLevel } : {}) } }
  }
}
```

**Ollama native:**
```ts
export function buildOllamaBody(
  t: Target,
  r: { system: string; messages: ProviderMessage[]; tools: ToolSpec[]; maxTokens: number; numCtx: number; think?: boolean | 'low' | 'medium' | 'high' }
) {
  const messages: Record<string, unknown>[] = []
  if (r.system) messages.push({ role: 'system', content: r.system })
  for (const m of r.messages) {
    if (m.role === 'user') {
      messages.push({
        role: 'user',
        content: m.content.filter((p) => p.type === 'text').map((p) => (p as { text: string }).text).join('\n\n'),
        images: m.content.filter((p) => p.type === 'image').map((p) => (p as { base64: string }).base64)
      })
    } else if (m.role === 'assistant') {
      const rep = usable(m.replay, t) ? (m.replay.data as { thinking?: string }) : undefined
      messages.push({
        role: 'assistant', content: m.text,
        ...(rep?.thinking ? { thinking: rep.thinking } : {}),
        ...(m.toolCalls?.length ? { tool_calls: m.toolCalls.map((c, i) => ({ type: 'function', function: { index: i, name: c.name, arguments: c.input } })) } : {})
      })
    } else {
      messages.push({ role: 'tool', tool_name: m.name, content: m.content })
    }
  }
  return {
    model: t.model, messages, stream: true,
    ...(r.tools.length ? { tools: r.tools.map((x) => ({ type: 'function', function: { name: x.name, description: x.description, parameters: x.parameters } })) } : {}),
    ...(r.think !== undefined ? { think: r.think } : {}),
    options: { num_ctx: r.numCtx, num_predict: r.maxTokens },
    keep_alive: '10m'
  }
}
```

### 9.6 One provider file, end to end (Anthropic; the others follow the same 40-line shape)
```ts
// src/main/providers/anthropic.ts
import type { ProviderDefinition } from './types'
import { getJSON, streamSSE } from './http/request'
import { streamWithRetry } from './http/retry'

const API_VERSION = '2023-06-01'

export const anthropic: ProviderDefinition = {
  kind: 'anthropic',
  label: 'Anthropic',
  description: 'Claude models via the Messages API',
  icon: 'sparkles',
  defaultBaseUrl: 'https://api.anthropic.com',
  baseUrlEditable: true, // also works for Anthropic-compatible endpoints (Ollama /v1/messages, DeepSeek /anthropic)
  needsKey: true,
  docsUrl: 'https://platform.claude.com/docs/en/api/messages/create',
  canListModels: true,
  defaultModels: [
    { id: 'claude-opus-5-5', label: 'Claude Opus 5.5', contextWindow: 1_000_000, maxOutput: 128_000, vision: true, tools: true, reasoning: true },
    { id: 'claude-fable-5-1', label: 'Claude Fable 5.1', contextWindow: 1_000_000, maxOutput: 128_000, vision: true, tools: true, reasoning: true },
    { id: 'claude-sonnet-5-5', label: 'Claude Sonnet 5.5', contextWindow: 1_000_000, maxOutput: 128_000, vision: true, tools: true, reasoning: true },
    { id: 'claude-haiku-5-5', label: 'Claude Haiku 5.5', contextWindow: 1_000_000, maxOutput: 128_000, vision: true, tools: true, reasoning: true }
  ],
  extraFields: [
    { key: 'effort', label: 'Effort', type: 'select', default: 'high',
      options: ['low', 'medium', 'high', 'xhigh', 'max'].map((v) => ({ value: v, label: v })) },
    { key: 'refusalFallback', label: 'Refusal fallback (first-party API only)', type: 'toggle', default: true }
  ],

  async *stream(ctx, req) {
    const base = (ctx.config.baseUrl || 'https://api.anthropic.com').replace(/\/+$/, '')
    const providerId = ctx.config.id
    const effort = req.effort ?? (ctx.config.extra?.effort as Effort | undefined) ?? 'high'
    const body = buildAnthropicBody({ providerId, model: req.model }, {
      system: req.system, messages: req.messages, tools: req.tools, maxTokens: req.maxTokens,
      effort, adaptiveThinking: true // gate on Models API capabilities.thinking.types.adaptive for older models
    })
    const headers: Record<string, string> = { 'x-api-key': ctx.apiKey ?? '', 'anthropic-version': API_VERSION }
    yield* streamWithRetry(
      () => mapAnthropicStream(streamSSE({ providerId, url: `${base}/v1/messages`, headers, body, signal: req.signal }), { providerId, kind: 'anthropic', model: req.model }),
      { providerId, signal: req.signal }
    )
  },

  async listModels(ctx, signal) {
    const base = (ctx.config.baseUrl || 'https://api.anthropic.com').replace(/\/+$/, '')
    const headers = { 'x-api-key': ctx.apiKey ?? '', 'anthropic-version': API_VERSION }
    const out = []
    let after: string | undefined
    do {
      const page = await getJSON<{ data: any[]; has_more: boolean; last_id: string | null }>({
        providerId: ctx.config.id, headers, signal: signal ?? AbortSignal.timeout(30_000),
        url: `${base}/v1/models?limit=1000${after ? `&after_id=${encodeURIComponent(after)}` : ''}`
      })
      for (const m of page.data) out.push({
        id: m.id, label: m.display_name,
        contextWindow: m.max_input_tokens ?? undefined, maxOutput: m.max_tokens ?? undefined,
        vision: !!m.capabilities?.image_input?.supported, tools: true,
        reasoning: !!m.capabilities?.thinking?.supported
      })
      after = page.has_more ? (page.last_id ?? undefined) : undefined
    } while (after)
    return out
  }
}
```

The other four files differ only in URL, headers, builder and mapper:

| File | URL | Headers |
|---|---|---|
| `openai.ts` | `${base}/responses` | `Authorization: Bearer` (Azure: `api-key`) |
| `openai-compatible.ts` | `${base}/chat/completions` | `Authorization: Bearer` + preset headers; `CompatQuirks` from `ctx.config.extra` |
| `gemini.ts` | `${base}/v1beta/models/${encodeURIComponent(model)}:streamGenerateContent?alt=sse` | `x-goog-api-key` |
| `ollama.ts` | `${base}/api/chat` | none |

`ollama.ts` uses `streamNDJSON` with `firstByteTimeoutMs: 600_000`.

### 9.7 Registry and presets (data only)
```ts
// src/main/providers/registry.ts
import { anthropic } from './anthropic'
import { openai } from './openai'
import { openaiCompatible } from './openai-compatible'
import { gemini } from './gemini'
import { ollama } from './ollama'
export const PROVIDERS = [anthropic, openai, openaiCompatible, gemini, ollama] as const
// add a provider: import it and append it here. Nothing else changes.
```
```ts
// src/main/providers/presets.ts — quirks travel in ProviderConfig.extra (flat keys), so no type changes.
import type { ProviderPreset } from '@shared/types'
const m = (id: string, label?: string, more: Partial<import('@shared/types').ModelInfo> = {}) => ({ id, label, tools: true, ...more })

export const PRESETS: (ProviderPreset & { extra?: Record<string, string | number | boolean> })[] = [
  { id: 'openai', kind: 'openai', label: 'OpenAI', description: 'GPT models (Responses API)', baseUrl: 'https://api.openai.com/v1',
    defaultModels: [m('gpt-6.1-sol', 'GPT-6.1 Sol', { vision: true, reasoning: true }), m('gpt-6-astra', 'GPT-6 Astra', { vision: true, reasoning: true }), m('gpt-6-luna', 'GPT-6 Luna', { vision: true, reasoning: true })] },
  { id: 'azure-openai', kind: 'openai', label: 'Azure OpenAI', description: 'v1 API; model = deployment name',
    baseUrl: 'https://YOUR-RESOURCE.openai.azure.com/openai/v1', defaultModels: [], extra: { authHeader: 'api-key' } },
  { id: 'xai', kind: 'openai', label: 'xAI', description: 'Grok (Responses API)', baseUrl: 'https://api.x.ai/v1',
    defaultModels: [m('grok-4.7', 'Grok 4.7', { reasoning: true })] },
  { id: 'gemini', kind: 'gemini', label: 'Google Gemini', description: 'AI Studio key', baseUrl: 'https://generativelanguage.googleapis.com',
    defaultModels: [m('gemini-3.8-flash', 'Gemini 3.8 Flash', { vision: true, reasoning: true, contextWindow: 1_048_576, maxOutput: 65_536 }), m('gemini-3.1-pro-preview', 'Gemini 3.1 Pro (preview)', { vision: true, reasoning: true }), m('gemini-3.5-flash-lite', 'Gemini 3.5 Flash-Lite', { vision: true, reasoning: true })] },
  { id: 'ollama', kind: 'ollama', label: 'Ollama', description: 'Local models', baseUrl: 'http://127.0.0.1:11434', defaultModels: [], extra: { numCtx: 32768 } },
  { id: 'lmstudio', kind: 'openai-compatible', label: 'LM Studio', description: 'Local server', baseUrl: 'http://127.0.0.1:1234/v1', defaultModels: [],
    extra: { maxTokensField: 'max_tokens', streamUsage: true } },
  { id: 'openrouter', kind: 'openai-compatible', label: 'OpenRouter', description: 'Hundreds of models, one key', baseUrl: 'https://openrouter.ai/api/v1',
    headers: { 'HTTP-Referer': 'https://github.com/prism-ide', 'X-OpenRouter-Title': 'Prism' }, defaultModels: [], extra: { streamUsage: true } },
  { id: 'groq', kind: 'openai-compatible', label: 'Groq', description: 'Very fast inference', baseUrl: 'https://api.groq.com/openai/v1',
    defaultModels: [m('openai/gpt-oss-120b'), m('llama-3.3-70b-versatile'), m('llama-3.1-8b-instant')], extra: { streamUsage: true } },
  { id: 'mistral', kind: 'openai-compatible', label: 'Mistral', description: 'Mistral AI', baseUrl: 'https://api.mistral.ai/v1',
    defaultModels: [m('mistral-large-latest', undefined, { vision: true }), m('mistral-small-latest')], extra: { sendReasoningEffort: false } },
  { id: 'deepseek', kind: 'openai-compatible', label: 'DeepSeek', description: 'V4 models', baseUrl: 'https://api.deepseek.com',
    defaultModels: [m('deepseek-v4-pro', undefined, { reasoning: true }), m('deepseek-flash', undefined, { reasoning: true })],
    extra: { replayReasoning: true, streamUsage: true } },
  { id: 'together', kind: 'openai-compatible', label: 'Together AI', description: 'Open models', baseUrl: 'https://api.together.ai/v1',
    defaultModels: [], extra: { replayReasoning: true, streamUsage: true } },
  { id: 'fireworks', kind: 'openai-compatible', label: 'Fireworks', description: 'Open models', baseUrl: 'https://api.fireworks.ai/inference/v1', defaultModels: [] },
  { id: 'gemini-openai', kind: 'openai-compatible', label: 'Gemini (OpenAI-compatible)', description: 'Beta compatibility layer',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai', defaultModels: [m('gemini-3.8-flash')], extra: { sendReasoningEffort: true } }
]
```

### 9.8 Provider-agnostic agent loop (essentials)
```ts
for (let step = 0; step < settings.agent.maxSteps; step++) {
  const assistant = { role: 'assistant' as const, text: '', toolCalls: [] as ToolCallRequest[], replay: undefined as ReplayMeta | undefined }
  let stop: StopReason = 'error'
  for await (const ev of def.stream(ctx, { ...req, messages: history, signal })) {
    // forward text/reasoning/tool_call_start/tool_call_delta/notice/usage to the UI blocks (throttled)
    if (ev.type === 'text') assistant.text += ev.delta
    else if (ev.type === 'tool_call') assistant.toolCalls.push(ev.call)
    else if (ev.type === 'replay') assistant.replay = ev.replay
    else if (ev.type === 'done') stop = ev.stopReason
  }
  history.push(assistant) // append-only; persist replay with the step
  if (stop !== 'tool_use' || assistant.toolCalls.length === 0) break
  // Never execute calls from a truncated or refused turn.
  const results = await Promise.all(assistant.toolCalls.map((c) =>
    c.parseError
      ? { role: 'tool' as const, toolCallId: c.id, name: c.name, isError: true, content: JSON.stringify({ INVALID_JSON: c.parseError }) }
      : tools.execute(c, signal))) // approval gate lives inside execute()
  history.push(...results) // builders merge them into the single user turn Anthropic/Gemini require
}
```
- On `aborted` (the user pressed Stop): keep the visible text in the transcript. **Drop incomplete tool calls and any
  replay from that step.** Unsigned or partial thinking can't be replayed, so don't send a half-written tool call.
- `max_tokens` with tool calls present means the input may be truncated. Don't execute; tell the user and offer to
  continue with a larger `maxTokens`.
- `refusal`: show the refusal. Don't run that turn's tools.

---

## 10. Errors, retries, abort (verified code)

### 10.1 Error normalization
```ts
// src/main/providers/http/errors.ts — one error type for every provider.
export type ProviderErrorKind =
  | 'auth' | 'permission' | 'quota' | 'rate_limit' | 'overloaded' | 'server' | 'timeout'
  | 'network' | 'context_length' | 'bad_request' | 'not_found' | 'aborted' | 'unknown'

const RETRYABLE: ReadonlySet<ProviderErrorKind> = new Set(['rate_limit', 'overloaded', 'server', 'timeout', 'network'])

export interface ProviderErrorInit {
  providerId?: string; status?: number; providerCode?: string; retryAfterMs?: number; requestId?: string; raw?: unknown; cause?: unknown
}

export class ProviderError extends Error {
  readonly kind: ProviderErrorKind
  readonly status?: number
  readonly providerCode?: string
  readonly retryAfterMs?: number
  readonly requestId?: string
  readonly providerId?: string
  readonly raw?: unknown
  constructor(kind: ProviderErrorKind, message: string, init: ProviderErrorInit = {}) {
    super(message, init.cause === undefined ? undefined : { cause: init.cause })
    this.name = 'ProviderError'
    this.kind = kind
    this.status = init.status
    this.providerCode = init.providerCode
    this.retryAfterMs = init.retryAfterMs
    this.requestId = init.requestId
    this.providerId = init.providerId
    this.raw = init.raw
  }
  get retryable(): boolean { return RETRYABLE.has(this.kind) }
}

/** 429/402 codes that mean "stop and tell the user", never "retry". */
const QUOTA_CODES = new Set([
  'insufficient_quota', 'credit_balance_exhausted', 'organization_spend_limit_exceeded',
  'project_spend_limit_exceeded', 'organization_usage_limit_exceeded', // OpenAI
  'enforced_spend_limit_reached', 'billing_error' // Anthropic
])

const CONTEXT_RE =
  /prompt is too long|context[_ ]length|context window|maximum context|too many (input )?tokens|exceeds the (maximum|context)|input (is )?too long|reduce the length/i

/** retry-after-ms (non-standard, ms) → retry-after (seconds or HTTP date). */
export function parseRetryAfter(headers: Headers): number | undefined {
  const ms = headers.get('retry-after-ms')
  if (ms && /^\d+(\.\d+)?$/.test(ms.trim())) return Math.ceil(Number(ms))
  const ra = headers.get('retry-after')
  if (!ra) return undefined
  const v = ra.trim()
  if (/^\d+(\.\d+)?$/.test(v)) return Math.ceil(Number(v) * 1000)
  const date = Date.parse(v)
  return Number.isNaN(date) ? undefined : Math.max(0, date - Date.now())
}

/** Google RPC RetryInfo inside error.details: { "@type": ".../google.rpc.RetryInfo", "retryDelay": "21s" } */
function googleRetryDelay(details: unknown): number | undefined {
  if (!Array.isArray(details)) return undefined
  for (const d of details) {
    const delay = (d as { retryDelay?: unknown })?.retryDelay
    if (typeof delay === 'string') {
      const m = /^(\d+(?:\.\d+)?)s$/.exec(delay)
      if (m) return Math.ceil(Number(m[1]) * 1000)
    }
  }
  return undefined
}

/** Anthropic {type,error:{type,message,details?},request_id} | OpenAI {error:{message,type,code}} |
 *  Google {error:{code,message,status,details}} (sometimes in [ ]) | Ollama {error:"…"} | proxies: text/HTML */
function extract(body: unknown): { message?: string; code?: string; details?: unknown } {
  const root = Array.isArray(body) ? body[0] : body
  const e = (root as { error?: unknown } | undefined)?.error
  if (typeof e === 'string') return { message: e }
  if (e && typeof e === 'object') {
    const o = e as Record<string, unknown>
    const details = o.details
    const detailCode = details && typeof details === 'object' && !Array.isArray(details) ? (details as { error_code?: unknown }).error_code : undefined
    const code = [detailCode, o.code, o.status, o.type].find((x) => typeof x === 'string') as string | undefined
    return { message: typeof o.message === 'string' ? o.message : undefined, code, details }
  }
  return {}
}

export function classifyStatus(status: number, message: string, code?: string): ProviderErrorKind {
  if (code && QUOTA_CODES.has(code)) return 'quota'
  switch (status) {
    case 401: return 'auth'
    case 402: return 'quota'
    case 403: return 'permission'
    case 404: return 'not_found'
    case 408: return 'timeout'
    case 409: return 'server' // Anthropic conflict_error: retry is the documented fix
    case 413: return CONTEXT_RE.test(message) ? 'context_length' : 'bad_request'
    case 429: return 'rate_limit'
    case 499: return 'aborted' // Google CANCELLED
    case 503: case 529: return 'overloaded'
  }
  if (status === 400 || status === 422) {
    if (CONTEXT_RE.test(message)) return 'context_length'
    if (/specified (workspace )?API usage limits/i.test(message)) return 'quota' // Anthropic self-set spend limit (400)
    return 'bad_request'
  }
  return status >= 500 ? 'server' : 'unknown'
}

export async function errorFromResponse(res: Response, providerId: string): Promise<ProviderError> {
  const text = await res.text().catch(() => '')
  let body: unknown
  try { body = text ? JSON.parse(text) : undefined } catch { body = undefined }
  const ex = extract(body)
  const message = ex.message ?? (text.slice(0, 400).trim() || `${res.status} ${res.statusText}`)
  return new ProviderError(classifyStatus(res.status, message, ex.code), message, {
    providerId, status: res.status, providerCode: ex.code,
    retryAfterMs: parseRetryAfter(res.headers) ?? googleRetryDelay(ex.details),
    requestId: res.headers.get('request-id') ?? res.headers.get('x-request-id') ?? ((body as { request_id?: string } | undefined)?.request_id || undefined),
    raw: body ?? text
  })
}

/** Anthropic mid-stream `event: error` → same taxonomy. */
export function errorFromAnthropicEvent(ev: { error?: { type?: string; message?: string } }, providerId: string): ProviderError {
  const t = ev.error?.type ?? 'api_error'
  const msg = ev.error?.message ?? t
  const kind: ProviderErrorKind =
    t === 'overloaded_error' ? 'overloaded' : t === 'rate_limit_error' ? 'rate_limit'
    : t === 'api_error' || t === 'timeout_error' ? 'server'
    : t === 'invalid_request_error' ? (CONTEXT_RE.test(msg) ? 'context_length' : 'bad_request')
    : t === 'authentication_error' ? 'auth' : t === 'permission_error' ? 'permission'
    : t === 'billing_error' ? 'quota' : 'unknown'
  return new ProviderError(kind, msg, { providerId, providerCode: t, raw: ev })
}

/** Normalize anything thrown by fetch / reader.read() / our code. */
export function toProviderError(err: unknown, providerId: string, signal?: AbortSignal): ProviderError {
  if (err instanceof ProviderError) return err
  const e = err as { name?: string; message?: string; code?: string; cause?: { code?: string; message?: string } }
  if (signal?.aborted && signal.reason instanceof ProviderError) return signal.reason // idle watchdog
  if (e?.name === 'AbortError' || signal?.aborted) return new ProviderError('aborted', 'Request cancelled', { providerId, cause: err })
  const code = e?.cause?.code ?? e?.code
  if (code === 'UND_ERR_HEADERS_TIMEOUT' || code === 'UND_ERR_BODY_TIMEOUT' || code === 'ETIMEDOUT')
    return new ProviderError('timeout', `Timed out (${code})`, { providerId, providerCode: code, cause: err })
  if (code === 'ECONNREFUSED')
    return new ProviderError('network', 'Connection refused: is the server running? (local providers: Ollama / LM Studio)', { providerId, providerCode: code, cause: err })
  if (e?.name === 'TypeError' || (typeof code === 'string' && /^(E[A-Z]+|UND_ERR_)/.test(code)))
    return new ProviderError('network', e?.cause?.message ?? e?.message ?? 'Network error', { providerId, providerCode: code, cause: err })
  if (err instanceof SyntaxError) return new ProviderError('server', `Malformed stream payload: ${err.message}`, { providerId, cause: err })
  return new ProviderError('unknown', e?.message ?? String(err), { providerId, cause: err })
}
```
UI copy per kind:

| Kind | Message to show |
|---|---|
| `auth` | "API key rejected — check Settings → Providers" |
| `quota` | "Out of credits or spend limit reached" (link `keyUrl`) |
| `not_found` | "Model not found — refresh the model list" (Ollama: "run `ollama pull <model>`") |
| `context_length` | "Conversation too long for this model" (offer compaction or a new chat) |
| `network` + `ECONNREFUSED` | "Start Ollama / LM Studio" |

Always show `requestId` when present.

### 10.2 Retry policy
```ts
// src/main/providers/http/retry.ts
export function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason)
    const t = setTimeout(() => { signal.removeEventListener('abort', onAbort); resolve() }, ms)
    const onAbort = (): void => { clearTimeout(t); reject(signal.reason) }
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

/** "Full jitter" exponential backoff, never sooner than the server's retry-after hint. */
export function backoffDelay(attempt: number, err: ProviderError, o: { baseDelayMs: number; maxDelayMs: number }): number {
  const exp = Math.min(o.maxDelayMs, o.baseDelayMs * 2 ** (attempt - 1))
  return Math.max(err.retryAfterMs ?? 0, Math.random() * exp, 250)
}

/** Retries only while nothing user-visible has been emitted; afterwards the error is surfaced. */
export async function* streamWithRetry(
  open: (attempt: number) => AsyncIterable<StreamEvent>,
  o: { providerId: string; signal: AbortSignal; maxAttempts?: number; baseDelayMs?: number; maxDelayMs?: number; maxServerDelayMs?: number }
): AsyncGenerator<StreamEvent, void, undefined> {
  const maxAttempts = o.maxAttempts ?? 4
  const cfg = { baseDelayMs: o.baseDelayMs ?? 1000, maxDelayMs: o.maxDelayMs ?? 30_000 }
  const maxServerDelayMs = o.maxServerDelayMs ?? 60_000
  for (let attempt = 1; ; attempt++) {
    const held: StreamEvent[] = []
    let committed = false
    try {
      for await (const ev of open(attempt)) {
        if (!committed && (ev.type === 'usage' || ev.type === 'notice')) { held.push(ev); continue } // metadata only
        if (!committed) { committed = true; for (const h of held) yield h; held.length = 0 }
        yield ev
      }
      for (const h of held) yield h
      return
    } catch (raw) {
      const err = toProviderError(raw, o.providerId, o.signal)
      const tooLong = (err.retryAfterMs ?? 0) > maxServerDelayMs
      if (committed || !err.retryable || attempt >= maxAttempts || o.signal.aborted || tooLong) throw err
      const delay = backoffDelay(attempt, err, cfg)
      yield { type: 'notice', level: 'warn', text: `${err.kind} — retrying in ${Math.ceil(delay / 1000)}s (attempt ${attempt + 1}/${maxAttempts})` }
      await sleep(delay, o.signal)
    }
  }
}
```
- Retryable: `rate_limit` (transient 429), `overloaded` (529/503/`UNAVAILABLE`/mid-stream `overloaded_error`),
  `server` (500/502/504/409), `timeout`, `network`.
- Not retryable: `quota`, `auth`, `permission`, `bad_request`, `not_found`, `context_length`, `aborted`.
- A Gemini `MALFORMED_FUNCTION_CALL` is worth **one** automatic retry. The mapper throws it as `server` *after*
  output, so the runner decides.
- Defaults: 4 attempts, base 1 s, cap 30 s. A `retry-after` above 60 s is surfaced, not waited out silently.
- Don't stack retries. We use no SDKs, so there is no hidden second retry layer.

### 10.3 The network edge (watchdog + abort)
```ts
// src/main/providers/http/request.ts
export interface StreamRequest {
  providerId: string; url: string; headers: Record<string, string>; body: unknown; signal: AbortSignal
  firstByteTimeoutMs?: number // headers + first byte (local models may need minutes to load)
  idleTimeoutMs?: number // max silence between chunks once streaming
  fetchImpl?: typeof fetch // inject Electron's net.fetch for system-proxy environments
}

function watchdog(parent: AbortSignal, providerId: string) {
  const ctrl = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  const arm = (ms: number): void => {
    if (timer) clearTimeout(timer)
    timer = setTimeout(() => ctrl.abort(new ProviderError('timeout', `No data from provider for ${Math.round(ms / 1000)}s`, { providerId })), ms)
  }
  return { signal: AbortSignal.any([parent, ctrl.signal]), arm, dispose: (): void => { if (timer) clearTimeout(timer) } }
}

async function open(o: StreamRequest, accept: string, wdSignal: AbortSignal): Promise<ReadableStream<Uint8Array>> {
  const res = await (o.fetchImpl ?? fetch)(o.url, {
    method: 'POST', headers: { 'content-type': 'application/json', accept, ...o.headers }, body: JSON.stringify(o.body), signal: wdSignal
  })
  if (!res.ok) throw await errorFromResponse(res, o.providerId)
  const ct = res.headers.get('content-type') ?? ''
  if (ct.includes('application/json') && accept === 'text/event-stream') // some gateways answer 200 + JSON error
    throw await errorFromResponse(new Response(await res.text(), { status: 502, headers: res.headers }), o.providerId)
  if (!res.body) throw new ProviderError('server', 'Response has no body', { providerId: o.providerId, status: res.status })
  return res.body
}

export async function* streamSSE(o: StreamRequest): AsyncGenerator<SSEMessage, void, undefined> {
  const wd = watchdog(o.signal, o.providerId)
  const idle = o.idleTimeoutMs ?? 180_000
  wd.arm(o.firstByteTimeoutMs ?? 300_000)
  try {
    const body = await open(o, 'text/event-stream', wd.signal)
    yield* parseSSE(body, { onActivity: () => wd.arm(idle) }) // pings / ':' comments keep it alive
  } catch (e) {
    throw toProviderError(e, o.providerId, wd.signal)
  } finally {
    wd.dispose()
  }
}
// streamNDJSON: identical with parseNDJSON and longer defaults (firstByte 600 s, idle 300 s); getJSON for model lists.
```
Cancel path in main: `inflight.get(runId)?.abort()`. `fetch` or `reader.read()` rejects with `AbortError`. The
`finally` in `parseSSE` calls `reader.cancel()`, which closes the socket. On OpenRouter, that also stops billing for
supported upstreams. Also abort every run owned by a `webContents` when it is destroyed.

### 10.4 Verified behaviours (test suite in the session scratchpad)
- SSE framing at 6 chunk sizes.
- NDJSON.
- Anthropic documented tool-use stream with thinking, signature, ping and mid-stream `overloaded_error`.
- Chat Completions:
  - interleaved parallel `tool_calls` by index
  - `extra_content` preservation
  - `reasoning_content`
  - usage-only trailing chunk
  - OpenRouter error chunk
  - `finish_reason:"stop"` with tool calls
- Responses: reasoning summary, `encrypted_content` replay, function call.
- Gemini: CRLF SSE, thought parts, signature preservation, merged text, parallel calls.
- Ollama: complete tool calls.
- Error bodies: Anthropic 429 with `retry-after`, spend-cap 429, OpenAI quota 429, Gemini `RetryInfo`, 529, context
  length, Ollama 404, HTML 502, `ECONNREFUSED`.
- Retry before vs after the first output.
- Real `fetch` against a local `node:http` server: idle-timeout fires after silence; user abort → `aborted`.

---

## 11. Gotcha checklist

- [ ] OpenAI tool calling on `gpt-6-astra` / `gpt-6.1-sol` only works on **Responses**. On Chat Completions it silently
      fails or errors.
- [ ] `instructions` (Responses) and `system` (Anthropic) are resent every request. They are never inherited.
- [ ] Responses `strict` default → send `strict:false` unless the schema is strict-compatible.
- [ ] Anthropic: all `tool_result`s for a step go in **one** user message, before any text. Splitting them teaches the
      model to stop making parallel calls.
- [ ] Gemini: `FC1+sig, FC2` then `FR1, FR2`. Never interleave. Echo `thoughtSignature` exactly. For foreign history,
      use the dummy signature `skip_thought_signature_validator`.
- [ ] DeepSeek with tools: replay `reasoning_content`, or 400. OpenRouter: replay `reasoning_details` unmodified.
      Gemini-compat: replay `extra_content`.
- [ ] Don't edit history or change `system`/`tools` mid-chat on Claude 5.x models (preserved thinking). Truncate and
      regenerate instead.
- [ ] Don't send `temperature`, `top_p`, `top_k` or forced `tool_choice` by default.
- [ ] Use effort, not "thinking on/off". Opus 5.5, Fable 5.1, gpt-6-astra and gemini-3.1-pro can't turn reasoning off.
- [ ] Anthropic `display` defaults to `"omitted"` on new models. Send `"summarized"` if the UI shows reasoning.
- [ ] Ignore unknown SSE event types and unknown content-block types, but keep the blocks for replay.
- [ ] Treat a 200 stream that carries `error` (Anthropic `event: error`, OpenRouter `chunk.error`, Responses `error` /
      `response.failed`) as a failure.
- [ ] Spend caps can come back as 429 (Anthropic `enforced_spend_limit_reached`, OpenAI `credit_balance_exhausted`)
      or 400 (Anthropic self-set limit) or 402 (Gemini prepay). Never retry these.
- [ ] Usage: Anthropic `message_delta.usage` is cumulative. OpenAI-compatible usage arrives only with `include_usage`,
      and not at all if you cancel. Gemini counts thought tokens as output.
- [ ] Images: resize to ≤ 2000 px on the long edge before sending (Anthropic many-image rule; token cost everywhere).
      Gemini inline caps the whole request at 20 MB. Ollama and LM Studio accept base64 only (no URLs).
- [ ] Use `127.0.0.1` for local servers. Allow 10-minute first-byte timeouts for Ollama. Relax undici's 300 s defaults.
- [ ] Never log API keys. Redact `x-api-key`, `authorization`, `api-key` and `x-goog-api-key` in debug logs. Keys stay
      in main, encrypted with Electron `safeStorage`.

---

## Sources (all fetched 2026-10-11)

Anthropic
- Models overview: https://platform.claude.com/docs/en/about-claude/models/overview
- Streaming (event types, deltas, error recovery): https://platform.claude.com/docs/en/build-with-claude/streaming
- Stop reasons: https://platform.claude.com/docs/en/build-with-claude/handling-stop-reasons
- Vision: https://platform.claude.com/docs/en/build-with-claude/vision
- Errors: https://platform.claude.com/docs/en/api/errors
- Rate limits and headers: https://platform.claude.com/docs/en/api/rate-limits
- List models API: https://platform.claude.com/docs/en/api/models/list
- Fine-grained tool streaming: https://platform.claude.com/docs/en/agents-and-tools/tool-use/fine-grained-tool-streaming
- Bundled Claude API skill reference (model table cached 2026-10-06; thinking/effort matrix; prompt caching; eager input streaming)

OpenAI
- Models: https://developers.openai.com/api/docs/models, https://developers.openai.com/api/docs/models/all
- Model pages: https://developers.openai.com/api/docs/models/gpt-6-astra, …/gpt-6.1-sol, …/gpt-6-luna
- Responses streaming events: https://developers.openai.com/api/reference/resources/responses/streaming-events.md
- Chat Completions streaming events: https://developers.openai.com/api/reference/resources/chat/subresources/completions/streaming-events.md
- Function calling: https://developers.openai.com/api/docs/guides/function-calling
- Migrate to Responses: https://developers.openai.com/api/docs/guides/migrate-to-responses.md
- Reasoning (effort values, Chat Completions tool restriction, encrypted reasoning): https://developers.openai.com/api/docs/guides/reasoning.md
- Images and vision: https://developers.openai.com/api/docs/guides/images-vision.md
- File inputs: https://developers.openai.com/api/docs/guides/file-inputs.md
- Models list: https://developers.openai.com/api/reference/resources/models/methods/list.md
- Error codes: https://developers.openai.com/api/docs/guides/error-codes.md
- Rate limits: https://developers.openai.com/api/docs/guides/rate-limits.md

Google
- Models: https://ai.google.dev/gemini-api/docs/models
- Gemini 3.8 Flash: https://ai.google.dev/gemini-api/docs/models/gemini-3.8-flash
- Changelog: https://ai.google.dev/gemini-api/docs/changelog
- Function calling (generateContent): https://ai.google.dev/gemini-api/docs/generate-content/function-calling.md.txt
- Thought signatures: https://ai.google.dev/gemini-api/docs/generate-content/thought-signatures.md.txt
- Thinking: https://ai.google.dev/gemini-api/docs/generate-content/thinking.md.txt
- Text generation / streaming: https://ai.google.dev/gemini-api/docs/generate-content/text-generation.md.txt
- Image understanding: https://ai.google.dev/gemini-api/docs/generate-content/image-understanding.md.txt
- API reference (Part, FunctionCall, FunctionResponse, FinishReason, UsageMetadata, ThinkingConfig, FunctionDeclaration.parametersJsonSchema): https://ai.google.dev/api/generate-content
- Models API: https://ai.google.dev/api/models
- Errors: https://ai.google.dev/gemini-api/docs/generate-content/api-errors.md.txt
- Troubleshooting: https://ai.google.dev/gemini-api/docs/troubleshooting
- OpenAI compatibility: https://ai.google.dev/gemini-api/docs/openai
- Interactions API: https://ai.google.dev/gemini-api/docs/interactions-overview
- Migrate to Interactions: https://ai.google.dev/gemini-api/docs/migrate-to-interactions
- Interactions breaking changes (May 2026): https://ai.google.dev/gemini-api/docs/interactions-breaking-changes-may-2026

Ollama
- Chat: https://docs.ollama.com/api/chat
- OpenAI compatibility: https://docs.ollama.com/api/openai-compatibility
- Anthropic compatibility: https://docs.ollama.com/api/anthropic-compatibility
- Tool calling: https://docs.ollama.com/capabilities/tool-calling
- Tags: https://docs.ollama.com/api/tags
- API reference on GitHub: https://raw.githubusercontent.com/ollama/ollama/main/docs/api.md

OpenAI-compatible services
- LM Studio: https://lmstudio.ai/docs/developer/openai-compat, https://lmstudio.ai/docs/developer/core/authentication
- OpenRouter: https://openrouter.ai/docs/api/reference/overview, https://openrouter.ai/docs/api/reference/streaming, https://openrouter.ai/docs/guides/best-practices/reasoning-tokens, https://openrouter.ai/docs/api/api-reference/models/get-models
- Groq: https://console.groq.com/docs/openai, https://console.groq.com/docs/models
- Mistral: https://docs.mistral.ai/api/, https://docs.mistral.ai/getting-started/models
- DeepSeek: https://api-docs.deepseek.com/, https://api-docs.deepseek.com/guides/thinking_mode
- xAI: https://docs.x.ai/docs/api-reference, https://docs.x.ai/docs/models, https://docs.x.ai/docs/guides/function-calling; model comparison (Chat Completions marked deprecated): https://docs.x.ai/developers/model-capabilities/text/comparison
- Together: https://docs.together.ai/docs/openai-api-compatibility
- Fireworks: https://docs.fireworks.ai/tools-sdks/openai-compatibility
- Azure OpenAI v1 API: https://learn.microsoft.com/en-us/azure/ai-foundry/openai/api-version-lifecycle

Runtime
- Electron `net.fetch`: https://www.electronjs.org/docs/latest/api/net
- Electron release metadata (44.7.0 → Node 24.21.0): https://releases.electronjs.org/releases.json
- undici timeouts: https://undici.nodejs.org/ ; Cline issue on Ollama `headersTimeout`: https://github.com/cline/cline/issues/6549
- npm registry (`npm view`, 2026-10-11): openai 7.32.0, @anthropic-ai/sdk 0.133.0, @google/genai 2.28.0, eventsource-parser 4.1.1, undici 8.11.2 (latest) / 7.30.0 (v7 line)
