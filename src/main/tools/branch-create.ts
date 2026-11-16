// branch_create: spawn a child chat ("branch") of the current chat.
//
// The returned id can be used in later calls to read or write messages in the
// branch. The branch is a normal chat that inherits the parent's provider and
// model by default so the host and its branch share the same context window
// pricing, but the host may override those.
//
// This tool does NOT run the branch agent itself; it only creates the record
// so the user can switch to the branch from the sidebar tree and so the host
// can tag it with a label. A follow-up branch_message tool (not implemented
// here) would be the right place to actually drive a conversation.

import type { ID } from '@shared/types'
import { chatStore } from '../chats'
import { providerService } from '../providers/service'
import { settingsStore } from '../settings'
import { ToolError, type Tool } from './types'

type BranchInput = {
  label?: string
  title?: string
  providerId?: ID
  modelId?: string
  initialMessage?: string
}

export const branchCreateTool: Tool<BranchInput> = {
  spec: {
    name: 'branch_create',
    description:
      'Create a branch chat as a child of this chat. The branch appears in the sidebar under its parent. ' +
      'You can switch to it from the UI, or drive it later with branch_message. Inherits the parent provider ' +
      'and model unless you pass providerId and modelId.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        label: { type: 'string', description: 'Short label for the branch, e.g. "research: openapi schemas".' },
        title: { type: 'string', description: 'Chat title. Defaults to the label.' },
        providerId: { type: 'string', description: 'Override the parent provider id.' },
        modelId: { type: 'string', description: 'Override the parent model id. Required when providerId is given.' },
        initialMessage: { type: 'string', description: 'Reserved for future use; no message is sent yet.' }
      }
    }
  },
  permission: 'scratchpad',

  enabled: () => {
    const u = settingsStore.get().agent.ultracode
    return u.enabled && (u.mode === 'branches' || u.mode === 'both')
  },

  describe: (input) => `Create branch${input.label ? ` "${input.label}"` : ''}`,

  validate(raw) {
    if (!raw || typeof raw !== 'object') throw new ToolError('branch_create input must be an object.')
    const out: BranchInput = {}
    if (typeof raw.label === 'string') out.label = raw.label.slice(0, 120)
    if (typeof raw.title === 'string') out.title = raw.title.slice(0, 200)
    if (typeof raw.providerId === 'string') out.providerId = raw.providerId
    if (typeof raw.modelId === 'string') out.modelId = raw.modelId
    if (typeof raw.initialMessage === 'string') out.initialMessage = raw.initialMessage
    if (out.providerId && !out.modelId) {
      throw new ToolError('When you override providerId you must also pass modelId.')
    }
    return out
  },

  async run(input, ctx) {
    const parent = chatStore.get(ctx.chatId)
    if (!parent) return { output: 'Parent chat is gone.', isError: true }
    const providerId = input.providerId ?? parent.providerId
    const modelId = input.modelId ?? parent.modelId
    // An explicit target must pass the ultracode scope; inheriting the parent's
    // model is always the current chat's own model, so it needs no check.
    if (input.providerId) {
      const provider = providerService.list().find((p) => p.id === providerId && p.enabled)
      if (!provider || !provider.models.some((m) => m.id === modelId)) {
        throw new ToolError(`No enabled provider+model "${providerId}|${modelId}". Pass a real enabled provider id and one of its model ids.`)
      }
      const u = settingsStore.get().agent.ultracode
      const allowed =
        u.scope === 'everything' ||
        (u.scope === 'models' && u.allowedModels.includes(`${providerId}|${modelId}`)) ||
        (u.scope === 'providers' && u.allowedProviders.includes(input.providerId))
      if (!allowed) {
        const list = u.scope === 'models' ? u.allowedModels : u.allowedProviders
        const allowedText = list.length ? list.join(', ') : '(empty — nothing may be dispatched)'
        throw new ToolError(
          `Ultracode scope ("${u.scope}") does not allow dispatching to ${providerId}|${modelId}. Allowed: ${allowedText}.`
        )
      }
    }
    const label = (input.label ?? '').trim() || `Branch of ${parent.title}`
    const title = (input.title ?? label).slice(0, 200)
    const branch = await chatStore.create({
      parentChatId: ctx.chatId,
      branchLabel: label,
      title,
      providerId,
      modelId,
      folders: parent.folders
    } as Parameters<typeof chatStore.create>[0])
    return {
      output: `Branch created. id=${branch.id}  label="${label}". Use the UI to switch to it, or branch_message later to drive it.`,
      display: { kind: 'list', items: [`id: ${branch.id}`, `label: ${label}`, `parent: ${parent.id}`] }
    }
  }
}
