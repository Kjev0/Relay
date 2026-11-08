// App shell: backdrop, title bar, the three islands (sidebar | main | scratchpad), the composer layer,
// toasts, the settings dialog and the optional edge glow. Layout and glass belong here; the feature
// components only fill their island.
//
//   <Backdrop/>                       fixed, behind everything (aurora, or the glass scrim)
//   .app                              fixed grid: title bar row + workspace row
//     <TitleBar/>
//     .workspace                      flex row with 6px gutters
//       aside.island--sidebar         glass L1  <Sidebar/>
//       .main-stack                   one grid cell, children stacked:
//         main.island--main           near-solid glass  <ChatView/>
//         .composer-layer             sibling layer (not inside the island: backdrop-root rule)  <Composer/>
//         <Notices/>
//       aside.island--scratch         glass L2  <ScratchpadPanel/>
//   <SettingsModal/>                  portals into <body>
//   <EdgeGlow/>                       fixed overlay, pointer-events none

import { useEffect, useState } from 'react'
import { RotateCw } from 'lucide-react'
import { useApp } from './store/app'
import { useAppearance } from './lib/theme'
import { isTypingTarget, useHotkeys } from './lib/useHotkeys'
import { Backdrop } from './components/shell/Backdrop'
import { EdgeGlow } from './components/shell/EdgeGlow'
import { Notices } from './components/shell/Notices'
import { TitleBar } from './components/shell/TitleBar'
import { Button, EmptyState, Spinner } from './components/ui'
import { Sidebar } from './components/sidebar/Sidebar'
import { ChatView } from './components/chat/ChatView'
import { Composer } from './components/composer/Composer'
import { ScratchpadPanel } from './components/scratchpad/ScratchpadPanel'
import { SettingsModal } from './components/settings/SettingsModal'

// init() runs once per store (it guards itself), so StrictMode and Fast Refresh may call it again
const startInit = (): Promise<void> => useApp.getState().init()

export function App() {
  const appearance = useAppearance()
  const ready = useApp((s) => s.ready)
  const glow = useApp((s) => s.settings?.appearance.glowBorder)
  const sidebarOpen = useApp((s) => !(s.settings?.sidebarCollapsed ?? false))
  const scratchOpen = useApp((s) => s.settings?.scratchpadOpen ?? false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    startInit().catch((err: unknown) => setError(err instanceof Error ? err.message : String(err)))
  }, [])

  const retry = () => {
    setError(null)
    startInit().catch((err: unknown) => setError(err instanceof Error ? err.message : String(err)))
  }

  useHotkeys([
    { combo: 'Mod+N', handler: () => useApp.getState().newChat(), enabled: ready },
    { combo: 'Mod+,', handler: () => useApp.getState().openSettings(), enabled: ready },
    { combo: 'Mod+B', handler: () => useApp.getState().toggleSidebar(), enabled: ready },
    // Ctrl+Alt is AltGr on many European layouts (Danish included), so the scratchpad uses Shift
    { combo: 'Mod+Shift+S', handler: () => useApp.getState().toggleScratchpad(), enabled: ready },
    {
      combo: 'Escape',
      allowInInputs: true,
      enabled: ready,
      preventDefault: false,
      handler: (e) => {
        const target = e.target
        // Escape in a field with text belongs to the field (clearing, closing a mention list...)
        if (isTypingTarget(target) && 'value' in (target as HTMLInputElement) && (target as HTMLInputElement).value) return
        const { activeChatId, busy, stop } = useApp.getState()
        if (activeChatId && busy[activeChatId]) {
          e.preventDefault()
          void stop()
        }
      }
    }
  ])

  return (
    <>
      <Backdrop appearance={appearance} />
      <div className="app">
        <TitleBar />
        {ready ? (
          <div className="workspace">
            {sidebarOpen && (
              <aside className="island island--sidebar glass glass--1 anim-slide-left" aria-label="Chats">
                <Sidebar />
              </aside>
            )}
            <div className="main-stack">
              <main className="island island--main glass glass--main">
                <ChatView />
              </main>
              <div className="composer-layer">
                <Composer />
              </div>
              <Notices />
            </div>
            {scratchOpen && (
              <aside className="island island--scratch glass glass--2 anim-slide-right" aria-label="Scratchpad">
                <ScratchpadPanel />
              </aside>
            )}
          </div>
        ) : (
          <div className="app-loading">
            {error ? (
              <EmptyState
                title="Prism could not start"
                body={<span className="selectable">{error}</span>}
                actions={
                  <Button icon={RotateCw} onClick={retry}>
                    Try again
                  </Button>
                }
              />
            ) : (
              <div className="app-loading__status t-meta">
                <Spinner size={16} />
                <span>Loading chats</span>
              </div>
            )}
          </div>
        )}
      </div>
      {ready && <SettingsModal />}
      {glow?.enabled && <EdgeGlow settings={glow} appearance={appearance} />}
    </>
  )
}
