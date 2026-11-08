import { Folder, FolderClock, FolderPlus, Plus, X } from 'lucide-react'
import { useApp } from '../../store/app'
import { basename, shortenPath } from '../../lib/format'
import { Badge, Button, IconButton, Popover, usePopoverState } from '../ui'

const EMPTY: string[] = []
const RECENT_LIMIT = 5

// Paths come from different sources (dialogs, drops, settings); compare them loosely
const norm = (p: string) => p.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()

/**
 * Glass button left of the chat bar. The badge counts the chat's folders; the popover lists them,
 * adds new ones and offers recent folders. Before a chat exists it shows the folders new chats start with,
 * and adding one creates the chat (the store does that).
 */
export function FolderButton() {
  const pop = usePopoverState()
  const chatFolders = useApp((s) => s.activeChat?.folders)
  const defaults = useApp((s) => s.settings?.defaultFolders ?? EMPTY)
  const recentAll = useApp((s) => s.settings?.recentFolders ?? EMPTY)
  const hasChat = chatFolders !== undefined
  const folders = chatFolders ?? defaults
  const added = new Set(folders.map(norm))
  const recent = recentAll.filter((p) => !added.has(norm(p))).slice(0, RECENT_LIMIT)
  const s = useApp.getState

  return (
    <>
      <IconButton
        ref={pop.anchorRef}
        icon={Folder}
        label={folders.length ? `Folders, ${folders.length} added` : 'Folders, none added'}
        tooltip="Folders Relay can work in"
        badge={folders.length}
        className="composer-tool glass glass--3"
        aria-haspopup="dialog"
        aria-expanded={pop.open}
        onClick={pop.toggle}
      />
      <Popover
        open={pop.open}
        onClose={pop.close}
        anchorRef={pop.anchorRef}
        placement="top"
        align="start"
        offset={8}
        minWidth={320}
        initialFocus="container"
        aria-label="Workspace folders"
        className="composer-pop composer-folders"
      >
        <div className="composer-folders__head">
          <span className="t-h3">Folders</span>
        </div>
        {folders.length > 0 && (
          <p className="composer-folders__hint t-meta">
            {hasChat
              ? 'Relay reads and changes files only inside these folders. Commands run in the first one.'
              : 'New chats start with these folders.'}
          </p>
        )}

        {folders.length > 0 ? (
          <ul className="composer-folders__list" aria-label="Folders in this chat">
            {folders.map((path, i) => {
              const name = basename(path)
              return (
                <li key={path} className="composer-folders__row" title={path}>
                  <Folder size={16} aria-hidden className="composer-folders__icon" />
                  <span className="composer-folders__text">
                    <span className="composer-folders__name truncate">{name}</span>
                    <span className="composer-folders__path mono-id truncate">{shortenPath(path, 28)}</span>
                  </span>
                  {i === 0 && <Badge title="Commands run here, and relative paths start here">Default</Badge>}
                  {hasChat && (
                    <IconButton
                      size="sm"
                      icon={X}
                      label={`Remove ${name}`}
                      tooltip={false}
                      onClick={() => void s().removeFolder(path)}
                    />
                  )}
                </li>
              )
            })}
          </ul>
        ) : (
          <p className="composer-folders__empty">No folders yet. Add one so Relay can read and change your files.</p>
        )}

        <Button variant="ghost" icon={FolderPlus} block className="composer-folders__add" onClick={() => void s().addFolders()}>
          Add folder
        </Button>

        {recent.length > 0 && (
          <>
            <div className="composer-folders__sep" role="separator" />
            <div className="composer-folders__label t-label">Recent</div>
            <ul className="composer-folders__list" aria-label="Recent folders">
              {recent.map((path) => {
                const name = basename(path)
                return (
                  <li key={path}>
                    <button
                      type="button"
                      className="composer-folders__row composer-folders__row--action"
                      title={path}
                      aria-label={`Add ${name}, ${path}`}
                      onClick={() => void s().addFolderPaths([path])}
                    >
                      <FolderClock size={16} aria-hidden className="composer-folders__icon" />
                      <span className="composer-folders__text">
                        <span className="composer-folders__name truncate">{name}</span>
                        <span className="composer-folders__path mono-id truncate">{shortenPath(path, 28)}</span>
                      </span>
                      <Plus size={14} aria-hidden className="composer-folders__plus" />
                    </button>
                  </li>
                )
              })}
            </ul>
          </>
        )}
      </Popover>
    </>
  )
}
