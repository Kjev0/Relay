import type { TodoItem } from '@shared/types'
import { ToolError, type Tool } from './types'

type TodoInput = { todos: TodoItem[] }

const STATUSES = ['pending', 'in_progress', 'completed'] as const
const MAX_TODOS = 50
const MAX_TEXT = 300

const MARK: Record<TodoItem['status'], string> = { pending: '[ ]', in_progress: '[~]', completed: '[x]' }

export const todoWriteTool: Tool<TodoInput> = {
  spec: {
    name: 'todo_write',
    description:
      'Create or replace your checklist for multi-step work. The user sees it next to the chat. Send the whole list ' +
      'every time. Use it for tasks with three or more steps; keep exactly one item in_progress while working and mark ' +
      'items completed as soon as they are done.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        todos: {
          type: 'array',
          maxItems: MAX_TODOS,
          items: {
            type: 'object',
            additionalProperties: false,
            properties: {
              content: { type: 'string', description: 'The step, in imperative form, e.g. "Run the tests".' },
              status: { type: 'string', enum: [...STATUSES] },
              activeForm: { type: 'string', description: 'Present-tense label shown while in progress, e.g. "Running the tests".' }
            },
            required: ['content', 'status']
          }
        }
      },
      required: ['todos']
    }
  },
  permission: 'scratchpad',

  describe: (input) => {
    const todos = Array.isArray(input.todos) ? input.todos : []
    const done = todos.filter((t) => t?.status === 'completed').length
    return `Update todo list (${done}/${todos.length} done)`
  },

  validate(input) {
    const raw = input.todos
    if (!Array.isArray(raw)) throw new ToolError('"todos" must be an array of { content, status, activeForm? }.')
    if (raw.length > MAX_TODOS) throw new ToolError(`At most ${MAX_TODOS} todos are allowed.`)
    const todos = raw.map((item, i): TodoItem => {
      if (!item || typeof item !== 'object') throw new ToolError(`todos[${i}] must be an object.`)
      const t = item as Record<string, unknown>
      const content = typeof t.content === 'string' ? t.content.trim() : ''
      if (!content) throw new ToolError(`todos[${i}].content must be a non-empty string.`)
      const status = t.status
      if (typeof status !== 'string' || !STATUSES.includes(status as TodoItem['status'])) {
        throw new ToolError(`todos[${i}].status must be one of: ${STATUSES.join(', ')}.`)
      }
      // accept the snake_case spelling some models use
      const active = t.activeForm ?? t.active_form
      const todo: TodoItem = { content: content.slice(0, MAX_TEXT), status: status as TodoItem['status'] }
      if (typeof active === 'string' && active.trim()) todo.activeForm = active.trim().slice(0, MAX_TEXT)
      return todo
    })
    return { todos }
  },

  async run(input, ctx) {
    ctx.setTodos(input.todos)
    const count = (s: TodoItem['status']): number => input.todos.filter((t) => t.status === s).length
    const inProgress = count('in_progress')
    const summary = input.todos.length
      ? `Todo list updated: ${count('completed')} completed, ${inProgress} in progress, ${count('pending')} pending.`
      : 'Todo list cleared.'
    const warning = inProgress > 1 ? ' Keep only one item in_progress at a time.' : ''
    return {
      output: summary + warning,
      display: { kind: 'list', items: input.todos.map((t) => `${MARK[t.status]} ${t.content}`) }
    }
  }
}
