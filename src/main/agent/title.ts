// AI-generated chat titles. Runs after the first user message is sent and
// quietly rewrites chat.title with whatever the chat's current model answers.
// Falls back silently when the provider is unavailable, slow, or refuses.

import type { Attachment, ID } from '@shared/types'
import { chatStore } from '../chats'
import { providerService } from '../providers/service'
import type { ChatRequest } from '../providers/types'

const INPUT_LIMIT = 2000
const TITLE_MAX = 60
const TIMEOUT_MS = 20_000
const MIN_LEN = 2

const SYSTEM =
	"You name chat threads. Reply with ONLY the title: 3 to 6 words, title case, no surrounding quotes, no trailing punctuation, no 'Chat:' or 'Title:' prefix. Match the language of the user's message. If the message is a greeting or has no clear topic, pick a plain descriptive label."

/** Build the one-line prompt the model titles. Keeps file names when text is short. */
function promptFrom(text: string, attachments: Attachment[]): string {
	const body = text.replace(/\s+/g, ' ').trim().slice(0, INPUT_LIMIT)
	const names = attachments
		.slice(0, 4)
		.map((a) => a.name)
		.filter(Boolean)
		.join(', ')
	if (body && names) return `${body}\n\n(attached: ${names})`
	if (body) return body
	if (names) return `Attached files: ${names}`
	return 'Empty chat'
}

/** Trim quotes, backticks, trailing dots, and 'Title:' prefixes; cap length. */
function clean(raw: string): string {
	let out = raw.replace(/\s+/g, ' ').trim()
	out = out.replace(/^[`"'“”‘’\[(]+|[`"'“”‘’\])]+$/g, '').trim()
	out = out.replace(/^(title|chat|topic)\s*[:\-–—]\s*/i, '').trim()
	out = out.replace(/[.!?,;:]+$/g, '').trim()
	if (!out) return ''
	if (out.length > TITLE_MAX) {
		const cut = out.slice(0, TITLE_MAX - 1)
		const space = cut.lastIndexOf(' ')
		out = `${(space > TITLE_MAX * 0.6 ? cut.slice(0, space) : cut).trimEnd()}…`
	}
	return out
}

/**
 * Ask the chat's current provider/model for a short title and apply it.
 * `interim` is the title the chat currently has: the update is skipped when the
 * user (or a later send) has changed it in the meantime.
 */
export async function generateTitle(
	chatId: ID,
	providerId: ID,
	model: string,
	interim: string,
	text: string,
	attachments: Attachment[]
): Promise<string | undefined> {
	let resolved: ReturnType<typeof providerService.resolve>
	try {
		resolved = providerService.resolve(providerId)
	} catch {
		return undefined
	}
	const { definition, ctx } = resolved
	const controller = new AbortController()
	const timer = setTimeout(() => controller.abort(), TIMEOUT_MS)
	const req: ChatRequest = {
		model,
		system: SYSTEM,
		messages: [{ role: 'user', content: [{ type: 'text', text: promptFrom(text, attachments) }] }],
		tools: [],
		maxTokens: 64,
		// titles do not benefit from long reasoning; keep it cheap where the provider honours it
		effort: 'none',
		signal: controller.signal
	}
	let collected = ''
	try {
		for await (const ev of definition.stream({ ...ctx, streamPolicy: { phase: 'title', runId: chatId } }, req)) {
			if (ev.type === 'text') {
				collected += ev.delta
				if (collected.length > TITLE_MAX * 4) break
			} else if (ev.type === 'done') {
				break
			}
		}
	} catch {
		return undefined
	} finally {
		clearTimeout(timer)
		controller.abort()
	}
	const title = clean(collected)
	if (title.length < MIN_LEN) return undefined
	const chat = chatStore.get(chatId)
	// bail if the chat was deleted or the user renamed it mid-flight
	if (!chat || chat.title !== interim) return undefined
	chatStore.update(chatId, { title })
	return title
}
