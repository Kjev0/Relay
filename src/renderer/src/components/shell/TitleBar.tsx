import { NotebookPen, PanelLeft, Settings } from 'lucide-react'
import { useApp } from '../../store/app'
import { IconButton } from '../ui'
import { Logo } from './Logo'
import { WindowControls } from './WindowControls'

/**
 * 36px title bar and window drag region. Left: sidebar toggle and wordmark. Center: the active chat's
 * title. Right: scratchpad toggle, settings, then the caption buttons on Windows/Linux. On macOS the
 * left 78px stay free for the traffic lights. Every control opts out of the drag region in CSS.
 */
export function TitleBar() {
  const platform = useApp((s) => s.windowState.platform)
  const maximized = useApp((s) => s.windowState.maximized)
  const fullscreen = useApp((s) => s.windowState.fullscreen)
  const ready = useApp((s) => s.ready)
  const sidebarOpen = useApp((s) => !(s.settings?.sidebarCollapsed ?? false))
  const scratchOpen = useApp((s) => s.settings?.scratchpadOpen ?? false)
  const title = useApp((s) =>
    s.activeChat ? s.activeChat.title : s.activeChatId ? (s.chats.find((c) => c.id === s.activeChatId)?.title ?? '') : ''
  )
  const showCaptions = platform === 'win32' || platform === 'linux'

  return (
    <header className="titlebar" data-mac-inset={platform === 'darwin' && !fullscreen ? '' : undefined}>
      <div className="titlebar__start">
        <IconButton
          icon={PanelLeft}
          label={sidebarOpen ? 'Hide sidebar' : 'Show sidebar'}
          shortcut="Mod+B"
          tooltipPlacement="bottom"
          active={sidebarOpen}
          disabled={!ready}
          onClick={() => useApp.getState().toggleSidebar()}
        />
        <Logo className="titlebar__logo" size={18} />
        <span className="titlebar__wordmark">Relay</span>
      </div>
      <div className="titlebar__title truncate" title={title || undefined}>
        {title || (ready ? 'New chat' : '')}
      </div>
      <div className="titlebar__end">
        <IconButton
          icon={NotebookPen}
          label={scratchOpen ? 'Hide scratchpad' : 'Show scratchpad'}
          shortcut="Mod+Shift+S"
          tooltipPlacement="bottom"
          active={scratchOpen}
          disabled={!ready}
          onClick={() => useApp.getState().toggleScratchpad()}
        />
        <IconButton
          icon={Settings}
          label="Settings"
          shortcut="Mod+,"
          tooltipPlacement="bottom"
          disabled={!ready}
          onClick={() => useApp.getState().openSettings()}
        />
        {showCaptions && <WindowControls maximized={maximized} />}
      </div>
    </header>
  )
}
