import type { AssistantMessage, Block, Chat } from '@shared/types'

// shortcut: a phrase match on how the reply opens, so it misses declines worded some other way
const LEAD = String.raw`^\s*(?:i'?m sorry,? but |sorry,? (?:but )?|i apologi[sz]e,? but |unfortunately,? )?`
const DECLINE_RE = new RegExp(
  `${LEAD}i(?:'m| am) (?:not able|unable) to\\b|${LEAD}i (?:can'?t|cannot|can not|won'?t|will not|must decline|have to decline|don'?t feel comfortable)\\b`,
  'i'
)

/** The model refused: a refusal stop, or a finished reply whose text opens with a decline. */
export function declined(message: AssistantMessage): boolean {
  if (message.status !== 'done') return false
  if (message.stopReason === 'refusal') return true
  const first = message.blocks.find((b): b is Extract<Block, { type: 'text' }> => b.type === 'text' && !!b.text.trim())
  return !!first && DECLINE_RE.test(first.text.replace(/[‘’]/g, "'"))
}

/** True when the message at `index` answers a later message than the chat's first one. */
export function afterFirstPrompt(chat: Pick<Chat, 'messages'>, index: number): boolean {
  return chat.messages.slice(0, index).filter((m) => m.role === 'user').length > 1
}
