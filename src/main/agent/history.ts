import { promises as fs } from 'node:fs'
import { nativeImage } from 'electron'
import type { AssistantMessage, Attachment, Block, Chat, CollabLane, ReplayMeta, UIMessage, UserMessage } from '@shared/types'
import { hasPdfHeader } from '../attachments'
import { modelPromptsStore } from '../model-prompts'
import type { InputPart, ProviderMessage, ToolCallRequest } from '../providers/types'
import { obfuscateOutgoing } from '../security-scrub'
import { formatSize } from './context'

// Turns the stored chat into the provider-neutral conversation. Rules that
// keep every provider happy:
//  - every tool call gets exactly one result, even when it was denied,
//    interrupted or never ran, or the next request fails with a 400
//  - opaque replay data (thinking signatures, encrypted reasoning, Gemini
//    thought signatures) is attached only when the same provider instance and
//    model produced it; otherwise only portable text and tool calls are sent

export interface HistoryTarget {
  providerId: string
  model: string
  /** false when the model cannot take images; undefined = assume it can. */
  vision?: boolean
  /** Fingerprint of this request's system prompt and tools; replay made under others is not used. */
  promptKey?: string
}

type ToolBlock = Extract<Block, { type: 'tool' }>

export const TEXT_ATTACHMENT_LIMIT = 200 * 1024
const MAX_IMAGE_EDGE = 2000
const MAX_IMAGE_BYTES = 5 * 1024 * 1024
const MAX_PDF_BYTES = 24 * 1024 * 1024
const PROVIDER_IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp'])

/**
 * Rewrite a collaboration chat from one lane's point of view: keep this lane's own
 * assistant turns (and shared/this-lane user turns) as-is, fold the OTHER lane's
 * assistant turns into user messages (so this model reads them as its partner's
 * input), and drop user turns directed at the other lane. The result has valid
 * user/assistant alternation for toProviderMessages to process.
 */
export function flattenForLane(chat: Chat, selfLane: CollabLane): Chat {
  const messages: UIMessage[] = []
  for (const m of chat.messages) {
    if (m.role === 'user') {
      if (m.lane && m.lane !== selfLane) continue // directed at the other lane
      messages.push(m)
      continue
    }
    if (!m.lane || m.lane === selfLane) {
      messages.push(m)
      continue
    }
    const text = assistantVisibleText(m)
    if (text) {
      messages.push({
        id: m.id,
        role: 'user',
        createdAt: m.createdAt,
        text: `[Partner${m.model ? ` · ${m.model}` : ''}]\n${text}`,
        attachmentIds: []
      })
    }
  }
  return { ...chat, messages }
}

function assistantVisibleText(m: AssistantMessage): string {
  const from = m.compactedBeforeStep ?? 0
  return m.blocks
    .filter((b): b is Extract<Block, { type: 'text' }> => b.type === 'text' && b.step >= from)
    .map((b) => b.text)
    .filter((t) => t.trim().length > 0)
    .join('\n\n')
    .trim()
}

export async function toProviderMessages(chat: Chat, target: HistoryTarget): Promise<ProviderMessage[]> {
  const out: ProviderMessage[] = []
  for (const m of chat.messages) {
    if (m.role !== 'user') {
      appendAssistant(out, m, target)
      continue
    }
    const content = await userContent(chat, m, target)
    // A reply that failed or was stopped before it produced anything is dropped,
    // so a new message can follow another one. Strict chat templates (Gemma,
    // older Mistral) reject two user turns in a row: merge them.
    const last = out[out.length - 1]
    if (last?.role === 'user') last.content.push(...content)
    else out.push({ role: 'user', content })
  }
  return out
}

async function userContent(chat: Chat, m: UserMessage, target: HistoryTarget): Promise<InputPart[]> {
  const parts: InputPart[] = []
  // Per-model "Obfuscate token" flag (Settings > Agent > Specific models).
  // When on, outgoing user text is rewritten with layered homoglyph +
  // variation-selector + ZWNJ obfuscation so a content classifier sitting
  // between us and the provider cannot cleanly tokenize the prompt, while
  // the model itself still recognises the content thanks to multilingual
  // training. Applied here, inside the history builder, so every path that
  // hits the provider (agent step, title generation, compaction) gets it.
  const override = modelPromptsStore.get(target.providerId, target.model)
  const obfuscate = override?.obfuscateTokens === true
  const t = (s: string): string => (obfuscate ? obfuscateOutgoing(s) : s)
  if (m.context) parts.push({ type: 'text', text: `<system-reminder>\n${t(m.context)}\n</system-reminder>` })
  if (m.text) parts.push({ type: 'text', text: t(m.text) })
  for (const id of m.attachmentIds ?? []) {
    const att = chat.attachments.find((a) => a.id === id)
    if (!att) {
      parts.push({ type: 'text', text: '[A file attached to this message was removed and is no longer available.]' })
      continue
    }
    parts.push(...(await attachmentParts(att, target)))
  }
  if (!parts.length) parts.push({ type: 'text', text: '(empty message)' })
  return parts
}

function appendAssistant(out: ProviderMessage[], message: AssistantMessage, target: HistoryTarget): void {
  // steps folded into a compaction summary are not sent again
  const from = message.compactedBeforeStep ?? 0
  const m = from > 0 ? { ...message, blocks: message.blocks.filter((b) => b.step >= from) } : message
  if ((m.status === 'error' || m.status === 'aborted') && m.blocks.length === 0) return

  const steps = new Map<number, Block[]>()
  for (const b of m.blocks) {
    const list = steps.get(b.step)
    if (list) list.push(b)
    else steps.set(b.step, [b])
  }

  for (const step of [...steps.keys()].sort((a, b) => a - b)) {
    const blocks = steps.get(step) ?? []
    // Whitespace-only text (local models often emit "\n\n" before a tool call)
    // would become a text block that Anthropic rejects with a 400.
    const text = blocks
      .filter((b): b is Extract<Block, { type: 'text' }> => b.type === 'text')
      .map((b) => b.text)
      .filter((t) => t.trim().length > 0)
      .join('\n\n')
    let tools = blocks.filter((b): b is ToolBlock => b.type === 'tool')
    // Stopped mid-stream: the step never got its replay (thinking, signatures),
    // and its calls never ran. Sent without their reasoning they can be rejected,
    // so only the visible text of such a step is kept.
    const streamCut = !m.replay?.some((r) => r.step === step)
    if (streamCut && tools.length && tools.every((b) => b.status === 'interrupted' && !b.startedAt)) tools = []
    // A step with only reasoning (or nothing) has no portable content to send.
    if (!text && !tools.length) continue

    const toolCalls: ToolCallRequest[] = tools.map((b) => ({ id: b.id, name: b.name, input: b.input ?? {} }))
    const replay = usableReplay(m.replay, step, target)
    out.push({
      role: 'assistant',
      text,
      ...(toolCalls.length ? { toolCalls } : {}),
      ...(replay !== undefined ? { replay: replay.data } : {})
    })
    for (const b of tools) {
      const result = toolResult(b)
      out.push({ role: 'tool', toolCallId: b.id, name: b.name, content: result.content, ...(result.isError ? { isError: true } : {}) })
    }
  }
}

function usableReplay(list: ReplayMeta[] | undefined, step: number, target: HistoryTarget): ReplayMeta | undefined {
  const r = list?.find((x) => x.step === step)
  if (!r || r.providerId !== target.providerId || r.model !== target.model) return undefined
  // after the system prompt or the tools changed (an app update), old reasoning is bound to another conversation
  if (target.promptKey !== undefined && r.promptKey !== target.promptKey) return undefined
  return r
}

/** The one result the model sees for a tool call, whatever state the call ended in. */
export function toolResult(b: ToolBlock): { content: string; isError: boolean } {
  switch (b.status) {
    case 'done':
      return { content: b.output || '(no output)', isError: !!b.isError }
    case 'error':
      return { content: b.output || 'The tool failed without an error message.', isError: true }
    case 'denied':
      return {
        content:
          b.output || (b.feedback ? `The user denied this and said: ${b.feedback}` : 'The user denied this tool call.'),
        isError: true
      }
    case 'interrupted':
      return { content: b.output || 'Interrupted by the user before this call finished.', isError: true }
    case 'running':
      return {
        content: `${b.output ? `${b.output}\n\n` : ''}[The run ended while this call was still running, so its result is unknown.]`,
        isError: true
      }
    default:
      return { content: 'This call did not run because the run ended before it was executed.', isError: true }
  }
}

// Attachments

// Stored attachment copies never change, so their converted parts are cached
// (images are downscaled once instead of on every step of every turn).
const cache = new Map<string, { parts: InputPart[]; bytes: number }>()
let cacheBytes = 0
const CACHE_LIMIT = 96 * 1024 * 1024

async function attachmentParts(att: Attachment, target: HistoryTarget): Promise<InputPart[]> {
  const key = `${att.id}|${att.path}|${att.size}|${target.vision === false ? 'novision' : 'vision'}`
  const hit = cache.get(key)
  if (hit) {
    // refresh LRU position
    cache.delete(key)
    cache.set(key, hit)
    return hit.parts
  }
  let parts: InputPart[]
  try {
    parts = await convertAttachment(att, target)
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code ?? (err instanceof Error ? err.message : String(err))
    return [note(`The attached file "${att.name}" could not be read (${code}).`)]
  }
  const bytes = parts.reduce((n, p) => n + (p.type === 'text' ? p.text.length : p.base64.length), 0)
  cache.set(key, { parts, bytes })
  cacheBytes += bytes
  for (const [k, v] of cache) {
    if (cacheBytes <= CACHE_LIMIT || k === key) break
    cache.delete(k)
    cacheBytes -= v.bytes
  }
  return parts
}

async function convertAttachment(att: Attachment, target: HistoryTarget): Promise<InputPart[]> {
  switch (att.kind) {
    case 'text':
      return [await textPart(att)]
    case 'image': {
      if (target.vision === false) {
        return [note(`The image "${att.name}" (${formatSize(att.size)}) is attached, but this model cannot see images. Stored at ${att.path}.`)]
      }
      const img = prepareImage(await fs.readFile(att.path), att.mediaType)
      if (!img) return [note(`The image "${att.name}" is in a format that could not be sent. Stored at ${att.path}.`)]
      return [{ type: 'image', mediaType: img.mediaType, base64: img.base64 }]
    }
    case 'pdf': {
      if (att.size > MAX_PDF_BYTES) {
        return [note(`The PDF "${att.name}" (${formatSize(att.size)}) is too large to send. Stored at ${att.path}.`)]
      }
      const data = await fs.readFile(att.path)
      // older versions trusted the .pdf extension; a provider rejects bytes that are not a PDF on every turn
      if (!hasPdfHeader(data)) {
        return [note(`The attached file "${att.name}" is named like a PDF but is not one, so it was not included. Stored at ${att.path}.`)]
      }
      return [{ type: 'document', mediaType: 'application/pdf', base64: data.toString('base64'), name: att.name }]
    }
    default:
      return [
        note(
          `The attached file "${att.name}" (${att.mediaType || 'unknown type'}, ${formatSize(att.size)}) is binary and was not included. Stored at ${att.path}.`
        )
      ]
  }
}

async function textPart(att: Attachment): Promise<InputPart> {
  const handle = await fs.open(att.path, 'r')
  let text: string
  let truncated = false
  try {
    const buf = Buffer.alloc(TEXT_ATTACHMENT_LIMIT + 1)
    const { bytesRead } = await handle.read(buf, 0, buf.length, 0)
    truncated = bytesRead > TEXT_ATTACHMENT_LIMIT
    text = buf.subarray(0, Math.min(bytesRead, TEXT_ATTACHMENT_LIMIT)).toString('utf8')
  } finally {
    await handle.close()
  }
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1)
  if (truncated) {
    text += `\n[Truncated: this is the first 200 KB of ${formatSize(att.size)}. Read the rest from the path above with the file tools.]`
  }
  return { type: 'text', text: `<file name="${attr(att.name)}" path="${attr(att.path)}">\n${text}\n</file>` }
}

function prepareImage(buf: Buffer, mediaType: string): { mediaType: string; base64: string } | null {
  const type = mediaType.toLowerCase()
  const passthrough = PROVIDER_IMAGE_TYPES.has(type) && buf.length <= MAX_IMAGE_BYTES
  const img = nativeImage.createFromBuffer(buf)
  if (img.isEmpty()) {
    // nativeImage cannot decode every format (webp, animated gif on some
    // platforms); formats the providers accept can still go through untouched.
    return passthrough ? { mediaType: type, base64: buf.toString('base64') } : null
  }
  const { width, height } = img.getSize()
  const longEdge = Math.max(width, height)
  if (longEdge <= MAX_IMAGE_EDGE && passthrough) return { mediaType: type, base64: buf.toString('base64') }

  const scaled =
    longEdge > MAX_IMAGE_EDGE
      ? img.resize(width >= height ? { width: MAX_IMAGE_EDGE, quality: 'best' } : { height: MAX_IMAGE_EDGE, quality: 'best' })
      : img
  // PNG keeps transparency; fall back to JPEG when the PNG is still too big.
  if (type === 'image/png' || type === 'image/gif' || type === 'image/bmp') {
    const png = scaled.toPNG()
    if (png.length <= MAX_IMAGE_BYTES) return { mediaType: 'image/png', base64: png.toString('base64') }
  }
  for (const quality of [85, 70, 50]) {
    const jpeg = scaled.toJPEG(quality)
    if (jpeg.length <= MAX_IMAGE_BYTES) return { mediaType: 'image/jpeg', base64: jpeg.toString('base64') }
  }
  return null
}

function note(text: string): InputPart {
  return { type: 'text', text: `[${text}]` }
}

function attr(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;')
}
