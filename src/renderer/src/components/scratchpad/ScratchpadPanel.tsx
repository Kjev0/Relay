// Right island: the active chat's scratchpad. One scrolling surface — the task list the AI maintains
// with todo_write lives at the top; any workflows the host AI runs with workflow_write stack at the
// bottom and can be expanded for detail. Scratchpad files were removed in the simplification pass:
// the scratchpad is for steps and workflows, nothing else.

import { useMemo } from 'react'
import { NotebookPen } from 'lucide-react'
import type { ID } from '@shared/types'
import { useApp } from '../../store/app'
import { EmptyState, ScrollArea } from '../ui'
import { TaskList } from './TaskList'
import { WorkflowList, workflowsForChat } from './WorkflowList'
import { currentTodos } from './model'
import './scratchpad.css'

export function ScratchpadPanel() {
  const chatId = useApp((s) => s.activeChatId)
  if (!chatId) {
    return (
      <div className="sp">
        <header className="sp-head">
          <h2 className="sp-head__title">Scratchpad</h2>
        </header>
        <EmptyState
          size="sm"
          icon={NotebookPen}
          title="No scratchpad yet"
          body="Each chat gets its own scratchpad. Send a message to start this chat, or open one from the sidebar."
        />
      </div>
    )
  }
  return <ChatScratchpad key={chatId} chatId={chatId} />
}

function ChatScratchpad({ chatId }: { chatId: ID }) {
  const chat = useApp((s) => (s.activeChat?.id === chatId ? s.activeChat : null))
  const busy = useApp((s) => !!s.busy[chatId])
  const workflowsAll = useApp((s) => s.workflows)

  const todos = useMemo(() => currentTodos(chat, busy), [chat, busy])
  const workflows = useMemo(() => workflowsForChat(workflowsAll, chatId), [workflowsAll, chatId])

  const empty = todos.length === 0 && workflows.length === 0

  return (
    <div className="sp">
      <header className="sp-head">
        <h2 className="sp-head__title">Scratchpad</h2>
      </header>

      {empty ? (
        <EmptyState
          size="sm"
          icon={NotebookPen}
          title="Steps and workflows"
          body="The AI's task list goes here as it works. Turn on Ultracode in the composer and workflows will stack at the bottom."
        />
      ) : (
        <ScrollArea className="sp-body" fade>
          {/* Top: the AI's active task list (todo_write) */}
          {todos.length > 0 && <TaskList todos={todos} busy={busy} />}
          {/* Push the workflow stack to the bottom when the scroll area is tall. */}
          {workflows.length > 0 && <div className="sp-grow" aria-hidden />}
          {/* Bottom: every workflow for this chat, stacked, click to expand */}
          {workflows.length > 0 && <WorkflowList workflows={workflows} busy={busy} />}
        </ScrollArea>
      )}
    </div>
  )
}
