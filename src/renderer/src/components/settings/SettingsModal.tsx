// Settings dialog: a 760x540 L2 glass dialog with a vertical tab list on the left and one scrolling
// page on the right. App mounts it once with no props; it reads settingsOpen/settingsTab from the store.
//
// Brief for this surface: quiet, dense, exact. One column of label/control rows on hairline
// separators, sentence-case section titles carry the hierarchy, the accent appears only on the
// active tab icon, toggles and the primary button. Color shows up where it is the subject: the
// palette swatches and the provider monograms.

import { useRef, type KeyboardEvent } from 'react'
import { BookMarked, Bot, Info, Palette, Plug, Server, type LucideIcon } from 'lucide-react'
import { useApp, type SettingsTab } from '../../store/app'
import { Dialog, cx } from '../ui'
import { AboutPane, APP_VERSION } from './AboutPane'
import { AgentPane } from './AgentPane'
import { McpPane } from './McpPane'
import { AppearancePane } from './AppearancePane'
import { ModelPromptsView } from './ModelPromptsView'
import { ProvidersPane } from './ProvidersPane'
import { SkillsPane } from './SkillsPane'
import './settings.css'

const TABS: { id: SettingsTab; label: string; icon: LucideIcon }[] = [
  { id: 'providers', label: 'Providers', icon: Plug },
  { id: 'appearance', label: 'Appearance', icon: Palette },
  { id: 'agent', label: 'Agent', icon: Bot },
  { id: 'skills', label: 'Skills', icon: BookMarked },
  { id: 'mcp', label: 'MCP servers', icon: Server },
  { id: 'about', label: 'About', icon: Info }
]

export function SettingsModal() {
  const open = useApp((s) => s.settingsOpen)
  const tab = useApp((s) => s.settingsTab)
  const modelPromptsOpen = useApp((s) => s.modelPromptsOpen)
  const activeRef = useRef<HTMLButtonElement>(null)
  const listRef = useRef<HTMLDivElement>(null)

  const select = (id: SettingsTab) => useApp.getState().openSettings(id)

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const i = TABS.findIndex((t) => t.id === tab)
    let next: number | null = null
    if (e.key === 'ArrowDown') next = (i + 1) % TABS.length
    else if (e.key === 'ArrowUp') next = (i - 1 + TABS.length) % TABS.length
    else if (e.key === 'Home') next = 0
    else if (e.key === 'End') next = TABS.length - 1
    if (next === null) return
    e.preventDefault()
    const t = TABS[next]!
    select(t.id)
    listRef.current?.querySelector<HTMLElement>(`[data-tab="${t.id}"]`)?.focus()
  }

  return (
    <Dialog
      open={open}
      onClose={() => useApp.getState().closeSettings()}
      title="Settings"
      hideHeader
      width={modelPromptsOpen ? 1120 : 760}
      height={540}
      initialFocusRef={activeRef}
      className={cx('set-dialog', modelPromptsOpen && 'set-dialog--mp')}
      bodyClassName="set-body"
    >
      {modelPromptsOpen ? (
        <ModelPromptsView onBack={() => useApp.getState().closeModelPrompts()} />
      ) : (
        <>
          <nav className="set-nav" aria-label="Settings">
            <div className="set-nav__title">Settings</div>
            <div ref={listRef} role="tablist" aria-orientation="vertical" aria-label="Settings sections" className="set-nav__list" onKeyDown={onKeyDown}>
              {TABS.map((t) => {
                const on = t.id === tab
                return (
                  <button
                    key={t.id}
                    ref={on ? activeRef : undefined}
                    type="button"
                    role="tab"
                    id={`set-tab-${t.id}`}
                    data-tab={t.id}
                    aria-selected={on}
                    aria-controls="set-panel"
                    tabIndex={on ? 0 : -1}
                    className={cx('set-tab', on && 'is-on')}
                    onClick={() => select(t.id)}
                  >
                    <t.icon aria-hidden />
                    <span>{t.label}</span>
                  </button>
                )
              })}
            </div>
            <div className="set-nav__foot t-meta">Relay {APP_VERSION}</div>
          </nav>
          <div id="set-panel" role="tabpanel" aria-labelledby={`set-tab-${tab}`} className="set-panel">
            {tab === 'providers' && <ProvidersPane />}
            {tab === 'appearance' && <AppearancePane />}
            {tab === 'agent' && <AgentPane />}
            {tab === 'skills' && <SkillsPane />}
            {tab === 'mcp' && <McpPane />}
            {tab === 'about' && <AboutPane />}
          </div>
        </>
      )}
    </Dialog>
  )
}
