import type { Chat, PermissionMode } from '@shared/types'
import type { Tool, ToolContext, ToolPermission } from '../tools/types'

// The approval rules are enforced here, in code. The system prompt only tells
// the model what to expect; it never decides anything.

export interface PermissionDecision {
  kind: 'allow' | 'ask' | 'deny'
  /** Why the call was denied, sent to the model as the tool result. */
  reason?: string
}

type Verdict = PermissionDecision['kind']

const MODE_RULES: Record<ToolPermission, Record<PermissionMode, Verdict>> = {
  read: { ask: 'allow', 'auto-edit': 'allow', 'read-only': 'allow', yolo: 'allow' },
  scratchpad: { ask: 'allow', 'auto-edit': 'allow', 'read-only': 'allow', yolo: 'allow' },
  write: { ask: 'ask', 'auto-edit': 'allow', 'read-only': 'deny', yolo: 'allow' },
  execute: { ask: 'ask', 'auto-edit': 'ask', 'read-only': 'deny', yolo: 'allow' },
  network: { ask: 'ask', 'auto-edit': 'ask', 'read-only': 'deny', yolo: 'allow' }
}

/** The verdict for a tool category in a mode, before per-call rules. */
export function modeVerdict(permission: ToolPermission, mode: PermissionMode): Verdict {
  return MODE_RULES[permission]?.[mode] ?? 'ask'
}

/**
 * Decide whether a validated tool call may run.
 *
 * Order: the mode table, then the chat's "always allow" list (which only turns
 * an ask into an allow, so read-only mode stays read-only), then the tool's own
 * checkPermission. A 'deny' from the tool always wins, an 'ask' from it beats
 * any allow (protected paths, destructive commands), and an 'allow' from it may
 * relax an ask or a read-only deny for inputs the tool can prove are harmless.
 *
 * checkPermission may throw for invalid input; the caller reports that as a tool error.
 */
export async function decide(
  tool: Tool,
  input: Record<string, unknown>,
  ctx: ToolContext,
  chat: Chat
): Promise<PermissionDecision> {
  const name = tool.spec.name
  const mode = ctx.permissionMode
  let verdict = modeVerdict(tool.permission, mode)
  if (verdict === 'ask' && chat.alwaysAllow?.includes(name)) verdict = 'allow'

  const check = tool.checkPermission ? await tool.checkPermission(input, ctx) : null
  if (check === 'deny') return { kind: 'deny', reason: blockedReason(tool, input) }
  // Full access never prompts: a tool's own 'ask' (destructive command, protected path) can't re-arm a prompt in yolo.
  if (check === 'ask' && verdict === 'allow' && mode !== 'yolo') verdict = 'ask'
  if (check === 'allow') verdict = 'allow'

  if (verdict === 'deny') return { kind: 'deny', reason: modeDenyReason(tool, mode) }
  return { kind: verdict }
}

function label(tool: Tool, input: Record<string, unknown>): string {
  try {
    const text = tool.describe?.(input)
    if (text) return `${tool.spec.name} (${text})`
  } catch {
    // describe is cosmetic; fall back to the bare name
  }
  return tool.spec.name
}

function blockedReason(tool: Tool, input: Record<string, unknown>): string {
  return (
    `Relay blocked ${label(tool, input)} because it is not allowed for this input. ` +
    'Do not retry it; find another way or ask the user to do it themselves.'
  )
}

function modeDenyReason(tool: Tool, mode: PermissionMode): string {
  if (mode === 'read-only') {
    return (
      `Read-only mode is on, so ${tool.spec.name} is not allowed. ` +
      'Describe the change or command instead; the user can switch modes to apply it.'
    )
  }
  return `${tool.spec.name} is not allowed in the current permission mode (${mode}).`
}
