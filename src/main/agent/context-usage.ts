// Estimate what fills a chat's context window on the next turn, and expose it
// to the renderer. Approximate: tokens ≈ chars / 4 for text, bytes * 1.33 / 4
// for binary payloads. The last assistant message's provider-reported usage is
// returned alongside so the UI can show real counts next to the estimate.

import type { AssistantMessage, Attachment, Chat, ContextBreakdown, ContextCategory, ModelInfo, ProviderDefinitionInfo, Usage, UserMessage } from '@shared/types'
import { chatStore } from '../chats'
import { instructionStore } from '../instructions'
import { paths } from '../paths'
import { providerService } from '../providers/service'
import { settingsStore } from '../settings'
import { skillStore } from '../skills'
import { availableTools } from '../tools/registry'
import { buildSystemPrompt } from './prompt'

const CHARS_PER_TOKEN = 4
const MAX_ITEMS = 10
const MAX_IMAGE_EDGE = 2000
/** About what one ~1.5 megapixel image costs on Claude, GPT and Gemini. */
const IMAGE_TOKENS = 1600

/** Approximate tokens for a string, rounded up. */
function tokens(text: string | undefined | null): number {
	if (!text) return 0
	return Math.ceil(text.length / CHARS_PER_TOKEN)
}

function attachmentTokens(a: Attachment): number {
	const size = Math.max(0, a.size)
	if (a.kind === 'text') return tokens('<file name="…" path="…">\n') + Math.ceil(Math.min(size, 200 * 1024) / CHARS_PER_TOKEN) + 32
	// Providers bill images and PDF pages by what they show, not by their base64 size: counting
	// base64 made one photo look like ~700k tokens and tripped auto-compaction on the spot.
	// shortcut: flat image cost and ~20 tokens per PDF KB; upgrade to per-pixel / per-page counts if the meter needs to be exact.
	if (a.kind === 'image') return IMAGE_TOKENS
	if (a.kind === 'pdf') return 200 + Math.ceil(Math.min(size, 24 * 1024 * 1024) / 1024) * 20
	// binary: becomes a short note instead of being sent
	return 60
}

function resolveModelInfo(providerId: string | undefined, modelId: string | undefined): ModelInfo | undefined {
	if (!providerId || !modelId) return undefined
	const config = providerService.get(providerId)
	if (!config) return undefined
	const inList = config.models.find((m) => m.id === modelId)
	if (inList) return inList
	return providerService
		.definitions()
		.find((d: ProviderDefinitionInfo) => d.kind === config.kind)
		?.defaultModels.find((m) => m.id === modelId)
}

function lastAssistantUsage(chat: Chat): { message: AssistantMessage; usage: Usage } | undefined {
	for (let i = chat.messages.length - 1; i >= 0; i--) {
		const m = chat.messages[i]
		if (m.role === 'assistant' && m.usage) return { message: m, usage: m.usage }
	}
	return undefined
}

function pushItem(items: ContextBreakdown['items'], item: { category: ContextCategory; label: string; tokens: number; detail?: string }): void {
	if (item.tokens <= 0) return
	items.push(item)
}

function limit<T extends { tokens: number }>(items: T[], max: number): T[] {
	return [...items].sort((a, b) => b.tokens - a.tokens).slice(0, max)
}

/** Build the per-turn estimate for a chat. */
export async function contextBreakdown(chatId: string): Promise<ContextBreakdown> {
	const chat = chatStore.get(chatId)
	if (!chat) throw new Error('This chat no longer exists.')

	const settings = settingsStore.get()
	const providerId = chat.providerId ?? settings.defaultProviderId
	const modelId = chat.modelId ?? settings.defaultModelId
	const info = resolveModelInfo(providerId, modelId)

	// Keep forChat around so skill files land in the skills bucket when we expand this later.
	await skillStore.forChat(chat).catch(() => [])
	const tools = (info?.tools === false ? [] : availableTools({ enableWebFetch: true, hasFolders: true })).map((t) => t.spec)

	const customInstructions = instructionStore.text()
	const useCustom = settings.agent.useCustomSystemPrompt && customInstructions.trim().length > 0
	const systemText = useCustom
		? customInstructions.trim()
		: buildSystemPrompt({
				chat,
				scratchpadDir: paths.scratchpadDir(chat.id),
				toolNames: tools.map((t) => t.name),
				vision: info?.vision
			})

	const toolSchemaText = tools.map((t) => `${t.name}:${t.description ?? ''}:${JSON.stringify(t.parameters ?? {})}`).join('|')

	const totals: Record<ContextCategory, number> = {
		system: tokens(systemText),
		tools: tokens(toolSchemaText),
		messages: 0,
		context_reminders: 0,
		assistant: 0,
		tool_results: 0,
		attachments: 0,
		reasoning: 0,
		skills: 0
	}

	// Skills exposed to use_skill are declared inline inside the context section (skillsBody);
	// their token weight is already inside `context_reminders` where applicable. Keep the
	// bucket for later use (e.g. attached skill files) but start it at zero.

	const items: ContextBreakdown['items'] = []

	pushItem(items, { category: 'system', label: useCustom ? 'Custom system prompt' : 'Built-in system prompt', tokens: totals.system })
	pushItem(items, { category: 'tools', label: `${tools.length} tool definition${tools.length === 1 ? '' : 's'}`, tokens: totals.tools })

	// Messages
	for (const m of chat.messages) {
		if (m.role === 'user') {
			const u = m as UserMessage
			if (u.context) {
				const t = tokens(u.context)
				totals.context_reminders += t
				pushItem(items, {
					category: 'context_reminders',
					label: 'User turn: workspace & instructions reminder',
					tokens: t,
					detail: new Date(u.createdAt).toLocaleString()
				})
			}
			if (u.text) {
				const t = tokens(u.text)
				totals.messages += t
				pushItem(items, {
					category: 'messages',
					label: 'User message',
					tokens: t,
					detail: u.text.replace(/\s+/g, ' ').trim().slice(0, 80)
				})
			}
			for (const id of u.attachmentIds ?? []) {
				const a = chat.attachments.find((x) => x.id === id)
				if (!a) continue
				const t = attachmentTokens(a)
				totals.attachments += t
				pushItem(items, { category: 'attachments', label: a.name, tokens: t, detail: `${a.kind}, ${formatBytes(a.size)}` })
			}
			continue
		}
		// assistant
		for (const b of m.blocks) {
			if (b.type === 'text') {
				const t = tokens(b.text)
				totals.assistant += t
				pushItem(items, {
					category: 'assistant',
					label: 'Assistant reply',
					tokens: t,
					detail: b.text.replace(/\s+/g, ' ').trim().slice(0, 80)
				})
			} else if (b.type === 'reasoning') {
				// Reasoning in blocks is replayed only when the provider supports it; keep an estimate anyway.
				const t = tokens(b.text)
				totals.reasoning += t
				pushItem(items, { category: 'reasoning', label: 'Reasoning summary', tokens: t })
			} else if (b.type === 'tool') {
				// Tool call input + name
				const callText = `${b.name} ${JSON.stringify(b.input ?? {})}`
				const inT = tokens(callText)
				totals.assistant += inT
				pushItem(items, { category: 'assistant', label: `${b.name} call`, tokens: inT, detail: callText.slice(0, 80) })
				// Tool output returned to the model
				const outText = b.output ?? ''
				const outT = tokens(outText)
				if (outT) {
					totals.tool_results += outT
					pushItem(items, {
						category: 'tool_results',
						label: `${b.name} result`,
						tokens: outT,
						detail: outText.replace(/\s+/g, ' ').trim().slice(0, 80)
					})
				}
			}
		}
		for (const r of m.replay ?? []) {
			// Opaque replay data (thinking signatures etc.) is sent back verbatim. Estimate from stringified size.
			const t = tokens(JSON.stringify(r.data ?? ''))
			if (t > 0) {
				totals.reasoning += t
				pushItem(items, { category: 'reasoning', label: 'Replayed thinking', tokens: t })
			}
		}
	}

	const estimated =
		totals.system +
		totals.tools +
		totals.messages +
		totals.context_reminders +
		totals.assistant +
		totals.tool_results +
		totals.attachments +
		totals.reasoning +
		totals.skills

	const last = lastAssistantUsage(chat)
	const contextWindow = info?.contextWindow

	return {
		chatId: chat.id,
		providerId,
		modelId,
		model: {
			id: modelId,
			label: info?.label,
			contextWindow,
			maxOutput: info?.maxOutput
		},
		updatedAt: Date.now(),
		estimated,
		contextWindow,
		totals,
		items: limit(items, MAX_ITEMS),
		lastTurn: last
			? {
					inputTokens: last.usage.inputTokens,
					outputTokens: last.usage.outputTokens,
					cacheReadTokens: last.usage.cacheReadTokens,
					cacheWriteTokens: last.usage.cacheWriteTokens,
					at: last.message.createdAt
				}
			: undefined
	}
}

function formatBytes(bytes: number): string {
	if (!Number.isFinite(bytes) || bytes <= 0) return '0 B'
	if (bytes < 1024) return `${bytes} B`
	if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
	return `${(bytes / 1024 / 1024).toFixed(1)} MB`
}

// explicit re-export so `MAX_IMAGE_EDGE` is tree-shaken out of warnings; keep it for callers that want to mirror the image downscale
export const _MAX_IMAGE_EDGE_HINT = MAX_IMAGE_EDGE
