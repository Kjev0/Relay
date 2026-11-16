// workflow_write: create, replace or delete a workflow for the current chat.
//
// A workflow is a named multi-step plan the host AI maintains and that the user
// sees in the Scratchpad's Workflows tab. The tool mirrors todo_write in shape
// (always send the full list of tasks) but the object persists across chats
// and can be queried through the workflows IPC surface.

import type { ID, Workflow, WorkflowTask } from '@shared/types'
import { MAX_WORKFLOW_TASKS } from '@shared/types'
import { settingsStore } from '../settings'
import { workflowStore } from '../workflows'
import { ToolError, type Tool } from './types'

type TaskInput = { id?: string; title?: string; detail?: string; status?: WorkflowTask['status']; agent?: string; result?: string }

type WorkflowInput = {
  action?: 'create' | 'update' | 'delete'
  id?: string
  name?: string
  description?: string
  status?: Workflow['status']
  tasks?: TaskInput[]
}

const ACTIONS = ['create', 'update', 'delete'] as const
const WORKFLOW_STATUSES = ['idle', 'running', 'done', 'cancelled', 'failed'] as const
const TASK_STATUSES = ['pending', 'in_progress', 'done', 'failed', 'cancelled'] as const

const MARK: Record<WorkflowTask['status'], string> = {
  pending: '[ ]',
  in_progress: '[~]',
  done: '[x]',
  failed: '[!]',
  cancelled: '[-]'
}

export const workflowWriteTool: Tool<WorkflowInput> = {
  spec: {
    name: 'workflow_write',
    description:
      'Create, replace or delete a workflow for this chat. A workflow is a named plan with tasks the user sees ' +
      "in the Scratchpad's Workflows tab. Use it for multi-stage work you want to track across steps. On action='update' " +
      'send the full task list every time (same contract as todo_write). On delete, send the id only.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        action: { type: 'string', enum: [...ACTIONS], description: "'create' | 'update' | 'delete'." },
        id: { type: 'string', description: "Workflow id (required for update and delete)." },
        name: { type: 'string' },
        description: { type: 'string' },
        status: { type: 'string', enum: [...WORKFLOW_STATUSES] },
        tasks: {
          type: 'array',
          maxItems: MAX_WORKFLOW_TASKS,
          items: {
            type: 'object',
            additionalProperties: false,
            properties: {
              id: { type: 'string' },
              title: { type: 'string' },
              detail: { type: 'string' },
              status: { type: 'string', enum: [...TASK_STATUSES] },
              agent: { type: 'string', description: 'Model id of the helper the task is dispatched to.' },
              result: { type: 'string', description: 'Short line the host puts here when the task settles.' }
            },
            required: ['title']
          }
        }
      },
      required: ['action']
    }
  },
  permission: 'scratchpad',

  enabled: () => {
    const u = settingsStore.get().agent.ultracode
    return u.enabled && (u.mode === 'workflows' || u.mode === 'both')
  },

  describe: (input) => {
    const a = input.action ?? '?'
    if (a === 'delete') return `Delete workflow ${input.id ?? ''}`.trim()
    const count = Array.isArray(input.tasks) ? input.tasks.length : 0
    return `${a === 'create' ? 'Create' : 'Update'} workflow${input.name ? ` "${input.name}"` : ''} (${count} task${count === 1 ? '' : 's'})`
  },

  validate(raw) {
    if (!raw || typeof raw !== 'object') throw new ToolError('workflow_write input must be an object.')
    const action = (raw.action ?? 'create') as string
    if (!(ACTIONS as readonly string[]).includes(action)) {
      throw new ToolError(`action must be one of: ${ACTIONS.join(', ')}`)
    }
    const out: WorkflowInput = { action: action as WorkflowInput['action'] }
    if (typeof raw.id === 'string') out.id = raw.id
    if (typeof raw.name === 'string') out.name = raw.name
    if (typeof raw.description === 'string') out.description = raw.description
    if (typeof raw.status === 'string' && (WORKFLOW_STATUSES as readonly string[]).includes(raw.status)) {
      out.status = raw.status as Workflow['status']
    }
    if (Array.isArray(raw.tasks)) {
      out.tasks = raw.tasks.slice(0, MAX_WORKFLOW_TASKS).map((t, i) => {
        if (!t || typeof t !== 'object') throw new ToolError(`tasks[${i}] must be an object.`)
        const o = t as Record<string, unknown>
        if (typeof o.title !== 'string' || !o.title.trim()) throw new ToolError(`tasks[${i}].title is required.`)
        const task: TaskInput = { title: o.title.trim() }
        if (typeof o.id === 'string') task.id = o.id
        if (typeof o.detail === 'string') task.detail = o.detail
        if (typeof o.status === 'string' && (TASK_STATUSES as readonly string[]).includes(o.status)) {
          task.status = o.status as WorkflowTask['status']
        }
        if (typeof o.agent === 'string') task.agent = o.agent
        if (typeof o.result === 'string') task.result = o.result
        return task
      })
    }
    if ((out.action === 'update' || out.action === 'delete') && !out.id) {
      throw new ToolError(`workflow_write action='${out.action}' needs an id.`)
    }
    if (out.action === 'create' && !out.name) {
      throw new ToolError("workflow_write action='create' needs a name.")
    }
    return out
  },

  async run(input, ctx) {
    const chatId = ctx.chatId as ID
    if (input.action === 'delete') {
      const wf = workflowStore.get(input.id!)
      if (!wf) return { output: `No workflow with id ${input.id}.`, isError: true }
      if (wf.chatId !== chatId) return { output: 'That workflow belongs to another chat.', isError: true }
      await workflowStore.remove(input.id!)
      return { output: `Deleted workflow "${wf.name}".` }
    }

    if (input.action === 'create') {
      const wf = await workflowStore.create({
        chatId,
        name: input.name ?? 'Workflow',
        description: input.description,
        tasks: input.tasks as Partial<WorkflowTask>[] | undefined
      })
      return {
        output: summary(wf),
        display: { kind: 'list', items: wf.tasks.map((t) => `${MARK[t.status]} ${t.title}`) }
      }
    }

    // action === 'update'
    const current = workflowStore.get(input.id!)
    if (!current) return { output: `No workflow with id ${input.id}.`, isError: true }
    if (current.chatId !== chatId) return { output: 'That workflow belongs to another chat.', isError: true }
    const updated = await workflowStore.update(input.id!, {
      name: input.name,
      description: input.description,
      tasks: input.tasks as Partial<WorkflowTask>[] | undefined,
      status: input.status
    })
    if (!updated) return { output: 'Workflow disappeared before it could be updated.', isError: true }
    return {
      output: summary(updated),
      display: { kind: 'list', items: updated.tasks.map((t) => `${MARK[t.status]} ${t.title}`) }
    }
  }
}

function summary(wf: Workflow): string {
  const done = wf.tasks.filter((t) => t.status === 'done').length
  return `Workflow "${wf.name}" [${wf.status}] — ${done}/${wf.tasks.length} task${wf.tasks.length === 1 ? '' : 's'} done. id=${wf.id}`
}
