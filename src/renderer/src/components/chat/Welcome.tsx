// Empty state for a new or empty chat: the workspace name, one line about what the AI may do here,
// and three plain actions. Left-aligned with the transcript column, not a centered hero.

import { FolderPlus, Paperclip, Plug, Cpu } from 'lucide-react'
import type { PermissionMode } from '@shared/types'
import { basename, shortenPath } from '../../lib/format'
import { useApp } from '../../store/app'
import { Button } from '../ui'

function sentence(folderCount: number, mode: PermissionMode, hasProvider: boolean): string {
  if (!hasProvider) return 'Add an AI provider first, then choose a folder and describe the task.'
  if (folderCount === 0) return 'Ask a question, or add a folder so the AI can read and change your project.'
  const where = folderCount === 1 ? 'this folder' : 'these folders'
  switch (mode) {
    case 'ask':
      return `Describe the task. The AI works in ${where} and asks before it edits files or runs commands.`
    case 'auto-edit':
      return `Describe the task. The AI edits files in ${where} directly and asks before it runs commands.`
    case 'read-only':
      return `Read only is on, so the AI can read ${where} but will not change anything.`
    case 'yolo':
      return `The AI will edit files and run commands in ${where} without asking, so describe the task carefully.`
  }
}

/** The composer owns the model menu; it can claim this event and open it, otherwise Settings opens. */
export const OPEN_MODEL_MENU_EVENT = 'relay:open-model-menu'

function chooseModel(): void {
  const claimed = !window.dispatchEvent(new CustomEvent(OPEN_MODEL_MENU_EVENT, { cancelable: true }))
  if (!claimed) useApp.getState().openSettings('providers')
}

export function Welcome() {
  const chat = useApp((s) => s.activeChat)
  const defaultFolders = useApp((s) => s.settings?.defaultFolders)
  const defaultMode = useApp((s) => s.settings?.agent.defaultPermissionMode ?? 'ask')
  const hasProvider = useApp((s) => s.providers.some((p) => p.enabled && p.models.length > 0))

  // a chat that does not exist yet will be created with the default folders
  const folders = chat ? chat.folders : (defaultFolders ?? [])
  const first = folders[0]
  const mode = chat?.permissionMode ?? defaultMode
  const app = useApp.getState()

  return (
    <div className="welcome">
      <div className="welcome__inner">
        <h1 className="welcome__title t-display">{first ? basename(first) : 'Relay'}</h1>
        {first && (
          <div className="welcome__path mono-id truncate" title={folders.join('\n')}>
            {shortenPath(first, 72)}
            {folders.length > 1 && <span className="welcome__more"> and {folders.length - 1} more</span>}
          </div>
        )}
        <p className="welcome__text">{sentence(folders.length, mode, hasProvider)}</p>
        <div className="welcome__actions">
          {!hasProvider && (
            <Button size="sm" variant="primary" icon={Plug} onClick={() => app.openSettings('providers')}>
              Add a provider
            </Button>
          )}
          <Button size="sm" icon={FolderPlus} onClick={() => void app.addFolders()}>
            Add a folder
          </Button>
          <Button size="sm" icon={Paperclip} onClick={() => void app.pickAttachments()}>
            Attach files
          </Button>
          {hasProvider && (
            <Button size="sm" icon={Cpu} onClick={chooseModel}>
              Choose a model
            </Button>
          )}
        </div>
      </div>
    </div>
  )
}
