import { FolderPlus, Paperclip } from 'lucide-react'

/**
 * Shown over the main island while files are dragged over the window. It never takes pointer events;
 * the Composer's window listeners handle the drop.
 */
export function DropOverlay() {
  return (
    <div className="composer-drop anim-fade" aria-hidden>
      <div className="composer-drop__body">
        <div className="composer-drop__icons">
          <FolderPlus size={20} />
          <Paperclip size={20} />
        </div>
        <div className="composer-drop__title t-h2">Drop to add to this chat</div>
        <div className="composer-drop__text">Folders become places Relay can work in. Files are attached to your next message.</div>
      </div>
    </div>
  )
}
