// The AI's checklist for the current task (todo_write). In-progress items show their present-tense
// label; the spinner only turns while the chat is actually running.

import { Circle, CircleCheck, CircleDot } from 'lucide-react'
import type { TodoItem } from '@shared/types'
import { Spinner } from '../ui'
import { cx } from '../ui/utils'

const STATUS_WORD: Record<TodoItem['status'], string> = {
  pending: 'To do',
  in_progress: 'In progress',
  completed: 'Done'
}

export function TaskList({ todos, busy }: { todos: TodoItem[]; busy: boolean }) {
  const done = todos.filter((t) => t.status === 'completed').length
  return (
    <section className="sp-section" aria-labelledby="sp-tasks-label">
      <div className="sp-section__head">
        <h3 id="sp-tasks-label" className="t-label">
          Tasks
        </h3>
        <span className="sp-section__meta num">
          {done} of {todos.length} done
        </span>
      </div>
      <ul className="sp-tasks">
        {todos.map((t, i) => (
          <li key={`${i}:${t.content}`} className={cx('sp-task', `sp-task--${t.status}`)}>
            <span className="sp-task__icon" aria-hidden>
              {t.status === 'completed' ? (
                <CircleCheck size={14} />
              ) : t.status === 'in_progress' ? (
                busy ? (
                  <Spinner size={14} />
                ) : (
                  <CircleDot size={14} />
                )
              ) : (
                <Circle size={14} />
              )}
            </span>
            <span className="sp-task__text">
              <span className="sr-only">{STATUS_WORD[t.status]}: </span>
              {t.status === 'in_progress' && t.activeForm ? t.activeForm : t.content}
            </span>
          </li>
        ))}
      </ul>
    </section>
  )
}
