// Workflow store. One JSON file at userData/workflows.json holding every
// workflow across every chat. A workflow is a named, multi-step plan the host
// AI (or the user) created. It is the user-facing side of ultracode's work
// dispatcher and lives in the Scratchpad's Workflows tab.

import { randomUUID } from 'node:crypto'
import type { ID, Workflow, WorkflowTask } from '@shared/types'
import { MAX_WORKFLOW_DETAIL, MAX_WORKFLOW_NAME, MAX_WORKFLOW_TASKS } from '@shared/types'
import { paths } from './paths'
import { Emitter } from './util/emitter'
import { readJson, writeJson } from './util/json-store'

type Map = Record<string, Workflow>

const STATUSES = ['idle', 'running', 'done', 'cancelled', 'failed'] as const
const TASK_STATUSES = ['pending', 'in_progress', 'done', 'failed', 'cancelled'] as const

let data: Map = {}
const events = new Emitter<Workflow[]>()

function emit(): void {
  events.emit(Object.values(data))
}

function normalizeTask(raw: unknown, now: number): WorkflowTask | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const o = raw as Record<string, unknown>
  const title = typeof o.title === 'string' ? o.title.trim() : ''
  if (!title) return null
  const status = typeof o.status === 'string' && (TASK_STATUSES as readonly string[]).includes(o.status)
    ? (o.status as WorkflowTask['status'])
    : 'pending'
  const task: WorkflowTask = {
    id: typeof o.id === 'string' && o.id ? o.id.slice(0, 64) : randomUUID().slice(0, 8),
    title: title.slice(0, MAX_WORKFLOW_NAME),
    status,
    updatedAt: typeof o.updatedAt === 'number' ? o.updatedAt : now
  }
  if (typeof o.detail === 'string' && o.detail.trim()) task.detail = o.detail.slice(0, MAX_WORKFLOW_DETAIL)
  if (typeof o.agent === 'string' && o.agent.trim()) task.agent = o.agent.slice(0, 200)
  if (typeof o.result === 'string' && o.result.trim()) task.result = o.result.slice(0, 2000)
  return task
}

function deriveStatus(tasks: WorkflowTask[]): Workflow['status'] {
  if (tasks.length === 0) return 'idle'
  if (tasks.some((t) => t.status === 'failed')) return 'failed'
  if (tasks.some((t) => t.status === 'in_progress')) return 'running'
  if (tasks.every((t) => t.status === 'done')) return 'done'
  if (tasks.every((t) => t.status === 'cancelled')) return 'cancelled'
  return 'idle'
}

function normalize(raw: unknown): Map {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
  const out: Map = {}
  for (const [id, val] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof id !== 'string' || !id) continue
    if (!val || typeof val !== 'object' || Array.isArray(val)) continue
    const o = val as Record<string, unknown>
    const chatId = typeof o.chatId === 'string' ? o.chatId : ''
    const name = typeof o.name === 'string' ? o.name.trim() : ''
    if (!chatId || !name) continue
    const now = Date.now()
    const tasks = Array.isArray(o.tasks)
      ? (o.tasks.map((t) => normalizeTask(t, now)).filter((t): t is WorkflowTask => !!t)).slice(0, MAX_WORKFLOW_TASKS)
      : []
    const statusRaw = typeof o.status === 'string' && (STATUSES as readonly string[]).includes(o.status)
      ? (o.status as Workflow['status'])
      : deriveStatus(tasks)
    out[id] = {
      id,
      chatId,
      name: name.slice(0, MAX_WORKFLOW_NAME),
      description: typeof o.description === 'string' ? o.description.slice(0, MAX_WORKFLOW_DETAIL) : '',
      tasks,
      status: statusRaw,
      createdAt: typeof o.createdAt === 'number' ? o.createdAt : now,
      updatedAt: typeof o.updatedAt === 'number' ? o.updatedAt : now
    }
  }
  return out
}

async function persist(): Promise<void> {
  await writeJson(paths.workflows, data).catch((err) => {
    console.error('[workflows] could not save workflows.json', err)
  })
}

export const workflowStore = {
  async load(): Promise<void> {
    try {
      const raw = await readJson<unknown>(paths.workflows, null)
      data = normalize(raw)
    } catch (err) {
      console.error('[workflows] could not read workflows.json; starting empty', err)
      data = {}
    }
  },

  /** Every workflow, newest first. */
  list(): Workflow[] {
    return Object.values(data).sort((a, b) => b.updatedAt - a.updatedAt)
  },

  /** Every workflow attached to one chat, newest first. */
  listForChat(chatId: ID): Workflow[] {
    return this.list().filter((w) => w.chatId === chatId)
  },

  get(id: string): Workflow | undefined {
    return data[id]
  },

  async create(input: { chatId: ID; name: string; description?: string; tasks?: Partial<WorkflowTask>[] }): Promise<Workflow> {
    const now = Date.now()
    const id = randomUUID()
    const tasks = (input.tasks ?? [])
      .map((t) => normalizeTask(t, now))
      .filter((t): t is WorkflowTask => !!t)
      .slice(0, MAX_WORKFLOW_TASKS)
    const wf: Workflow = {
      id,
      chatId: input.chatId,
      name: (input.name ?? '').slice(0, MAX_WORKFLOW_NAME).trim() || 'Workflow',
      description: (input.description ?? '').slice(0, MAX_WORKFLOW_DETAIL),
      tasks,
      status: deriveStatus(tasks),
      createdAt: now,
      updatedAt: now
    }
    data = { ...data, [id]: wf }
    await persist()
    emit()
    return wf
  },

  async update(id: string, patch: {
    name?: string
    description?: string
    tasks?: Partial<WorkflowTask>[]
    status?: Workflow['status']
  }): Promise<Workflow | undefined> {
    const current = data[id]
    if (!current) return undefined
    const now = Date.now()
    const next: Workflow = {
      ...current,
      name: patch.name !== undefined ? patch.name.slice(0, MAX_WORKFLOW_NAME).trim() || current.name : current.name,
      description: patch.description !== undefined ? patch.description.slice(0, MAX_WORKFLOW_DETAIL) : current.description,
      tasks: Array.isArray(patch.tasks)
        ? patch.tasks.map((t) => normalizeTask(t, now)).filter((t): t is WorkflowTask => !!t).slice(0, MAX_WORKFLOW_TASKS)
        : current.tasks,
      status: patch.status ?? current.status,
      updatedAt: now
    }
    next.status = patch.status ?? deriveStatus(next.tasks)
    data = { ...data, [id]: next }
    await persist()
    emit()
    return next
  },

  async remove(id: string): Promise<void> {
    if (!(id in data)) return
    const { [id]: _gone, ...rest } = data
    data = rest
    await persist()
    emit()
  },

  /** Drop every workflow attached to a chat that no longer exists. */
  async pruneForChat(chatId: ID): Promise<void> {
    const kept: Map = {}
    let changed = false
    for (const [id, wf] of Object.entries(data)) {
      if (wf.chatId === chatId) {
        changed = true
        continue
      }
      kept[id] = wf
    }
    if (!changed) return
    data = kept
    await persist()
    emit()
  },

  onChanged(cb: (list: Workflow[]) => void) {
    return events.on(cb)
  }
}
