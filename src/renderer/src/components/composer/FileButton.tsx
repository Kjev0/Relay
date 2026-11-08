import { Paperclip } from 'lucide-react'
import { useApp } from '../../store/app'
import { IconButton } from '../ui'

/** Glass button next to the folder button; opens the native file picker. */
export function FileButton() {
  return (
    <IconButton
      icon={Paperclip}
      label="Attach files"
      className="composer-tool glass glass--3"
      onClick={() => void useApp.getState().pickAttachments()}
    />
  )
}
