// Scratchpad > Workflows stack (bottom of the panel).
//
// Lists every workflow attached to the current chat. Each card is collapsed by
// default: header (name + status + progress + delete) is always visible, click
// anywhere on the header to expand the full task list + metadata. The host AI
// creates and updates these through the workflow_write tool; the user can
// delete them from the trash button on each card.

import { useState, type MouseEvent as ReactMouseEvent } from 'react'
import {
  ChevronDown,
  ChevronRight,
  Circle,
  CircleCheck,
  CircleDot,
  Play,
  Trash2,
  TriangleAlert,
  XCircle
} from 'lucide-react'
import type { ID, Workflow, WorkflowTask } from '@shared/types'
import { api } from '../../lib/bridge'
import { formatDateTime } from '../../lib/format'
import { useApp } from '../../store/app'
import { IconButton, Spinner } from '../ui'
import { cx } from '../ui/utils'

const WORKFLOW_STATUS_WORD: Record<Workflow['status'], string> = {
  idle: 'Idle',
  running: 'Running',
  done: 'Done',
  cancelled: 'Cancelled',
  failed: 'Failed'
}

const TASK_STATUS_WORD: Record<WorkflowTask['status'], string> = {
  pending: 'To do',
  in_progress: 'In progress',
  done: 'Done',
  failed: 'Failed',
  cancelled: 'Cancelled'
}

export function WorkflowList({ workflows, busy }: { workflows: Workflow[]; busy: boolean }) {
  if (workflows.length === 0) return null
  const running = workflows.filter((w) => w.status === 'running').length
  return (
    <section className="sp-section sp-section--wfs" aria-label="Workflows">
      <div className="sp-section__head">
        <h3 className="t-label">
          Workflows
          <span className="sp-section__count num">{workflows.length}</span>
        </h3>
        {running > 0 && <span className="sp-section__meta num">{running} running</span>}
      </div>
      <ul className="sp-wfs">
        {workflows.map((wf) => (
          <WorkflowCard key={wf.id} workflow={wf} busy={busy} />
        ))}
      </ul>
    </section>
  )
}

function WorkflowCard({ workflow, busy }: { workflow: Workflow; busy: boolean }) {
  // Running workflows start open; everything else stays collapsed to keep the
  // stack compact. The user can toggle regardless.
  const [open, setOpen] = useState(workflow.status === 'running')

  const done = workflow.tasks.filter((t) => t.status === 'done').length
  const total = workflow.tasks.length
  const pct = total > 0 ? Math.round((done / total) * 100) : 0

  const remove = (e: ReactMouseEvent): void => {
    e.stopPropagation()
    void api.workflows.remove(workflow.id).catch((err) => {
      useApp.getState().pushNotice({ level: 'error', text: err instanceof Error ? err.message : String(err) })
    })
  }

  return (
    <li className={cx('sp-wf', `sp-wf--${workflow.status}`, open && 'is-open')}>
      <div className="sp-wf__head">
        <button
          type="button"
          className="sp-wf__toggle"
          aria-expanded={open}
          onClick={() => setOpen((v) => !v)}
        >
          <span className="sp-wf__chev" aria-hidden>
            {open ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
          </span>
          <WorkflowStatusIcon status={workflow.status} busy={busy} />
          <span className="sp-wf__titles">
            <span className="sp-wf__name truncate" title={workflow.name}>
              {workflow.name}
            </span>
            <span className="sp-wf__status t-meta">{WORKFLOW_STATUS_WORD[workflow.status]}</span>
          </span>
          <span className="sp-wf__count num" title={`${done} of ${total} tasks done`}>
            {done}/{total}
          </span>
        </button>
        <IconButton
          icon={Trash2}
          size="sm"
          label={`Delete ${workflow.name}`}
          tooltip="Delete workflow"
          onClick={remove}
          className="sp-wf__delete"
        />
      </div>
      {total > 0 && (
        <div className="sp-wf__meter" aria-hidden>
          <span className="sp-wf__meter-fill" style={{ width: `${pct}%` }} />
        </div>
      )}
      {open && (
        <div className="sp-wf__detail">
          {workflow.description && <p className="sp-wf__desc">{workflow.description}</p>}
          <dl className="sp-wf__meta">
            <div>
              <dt>Created</dt>
              <dd className="mono-id">{formatDateTime(workflow.createdAt)}</dd>
            </div>
            <div>
              <dt>Updated</dt>
              <dd className="mono-id">{formatDateTime(workflow.updatedAt)}</dd>
            </div>
            <div>
              <dt>ID</dt>
              <dd className="mono-id truncate" title={workflow.id}>
                {workflow.id}
              </dd>
            </div>
          </dl>
          {workflow.tasks.length > 0 && (
            <ul className="sp-wf__tasks">
              {workflow.tasks.map((task) => (
                <TaskRow key={task.id} task={task} busy={busy} />
              ))}
            </ul>
          )}
          {workflow.tasks.length === 0 && (
            <p className="sp-wf__empty t-meta">No tasks have been added to this workflow yet.</p>
          )}
        </div>
      )}
    </li>
  )
}

function WorkflowStatusIcon({ status, busy }: { status: Workflow['status']; busy: boolean }) {
  if (status === 'running' && busy) return <Spinner size={14} />
  if (status === 'running') return <Play size={14} className="sp-wf__ico sp-wf__ico--run" />
  if (status === 'done') return <CircleCheck size={14} className="sp-wf__ico sp-wf__ico--done" />
  if (status === 'failed') return <TriangleAlert size={14} className="sp-wf__ico sp-wf__ico--fail" />
  if (status === 'cancelled') return <XCircle size={14} className="sp-wf__ico sp-wf__ico--cancel" />
  return <Circle size={14} className="sp-wf__ico" />
}

function TaskRow({ task, busy }: { task: WorkflowTask; busy: boolean }) {
  return (
    <li className={cx('sp-task', `sp-task--${task.status}`)}>
      <span className="sp-task__icon" aria-hidden>
        {task.status === 'done' ? (
          <CircleCheck size={14} />
        ) : task.status === 'in_progress' ? (
          busy ? (
            <Spinner size={14} />
          ) : (
            <CircleDot size={14} />
          )
        ) : task.status === 'failed' ? (
          <TriangleAlert size={14} />
        ) : task.status === 'cancelled' ? (
          <XCircle size={14} />
        ) : (
          <Circle size={14} />
        )}
      </span>
      <span className="sp-task__text">
        <span className="sr-only">{TASK_STATUS_WORD[task.status]}: </span>
        <span className="sp-wf__task-title">{task.title}</span>
        {task.agent && (
          <span className="sp-wf__task-agent mono-id" title={task.agent}>
            {task.agent}
          </span>
        )}
        {task.detail && <span className="sp-wf__task-detail t-meta">{task.detail}</span>}
        {task.result && <span className="sp-wf__task-result t-meta">{task.result}</span>}
      </span>
    </li>
  )
}

/** Workflows currently attached to one chat. */
export function workflowsForChat(workflows: Workflow[], chatId: ID | null): Workflow[] {
  if (!chatId) return []
  return workflows.filter((w) => w.chatId === chatId)
}
