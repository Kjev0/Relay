// Settings > About: version, where Relay keeps its files, how to extend it, and the keyboard shortcuts.

import type { WindowState } from '@shared/types'
import { useApp } from '../../store/app'
import { Logo } from '../shell/Logo'
import { Kbd } from '../ui'
import { Section, SettingsPage } from './controls'

// package.json is outside the renderer's source tree, so the version is repeated here
export const APP_VERSION = '0.1.0'

function dataFolder(platform: WindowState['platform']): string {
  if (platform === 'darwin') return '~/Library/Application Support/Relay'
  if (platform === 'linux') return '~/.config/Relay'
  // installs from before the rename keep using the old folder (main/index.ts)
  return '%APPDATA%\\Relay (or %APPDATA%\\Prism if you used it before the rename)'
}

const FILES: { name: string; what: string }[] = [
  { name: 'settings.json', what: 'These settings' },
  { name: 'providers.json', what: 'Providers and their models, without keys' },
  { name: 'keys.json', what: 'API keys, encrypted with your system keychain' },
  { name: 'chats', what: 'One file per chat' },
  { name: 'attachments', what: 'Copies of the files you attached' },
  { name: 'scratchpads', what: "The AI's notes, one folder per chat" }
]

const SHORTCUTS: { combo: string; what: string }[] = [
  { combo: 'Mod+N', what: 'New chat' },
  { combo: 'Mod+B', what: 'Show or hide the chat list' },
  { combo: 'Mod+Shift+S', what: 'Show or hide the scratchpad' },
  { combo: 'Mod+Shift+M', what: 'Choose the permission mode' },
  { combo: 'Mod+,', what: 'Settings' },
  { combo: 'Escape', what: 'Stop the running reply' }
]

export function AboutPane() {
  const platform = useApp((s) => s.windowState.platform)
  return (
    <SettingsPage title="About" scrollKey="about">
      <div className="set-about">
        <Logo size={48} />
        <div className="set-about__name">Relay</div>
        <div className="set-about__version t-meta">Version {APP_VERSION}</div>
        <p className="set-about__blurb">
          A desktop workspace for AI models that can read and change the files in folders you choose. Bring your own providers,
          from hosted APIs to models running on this computer.
        </p>
      </div>

      <Section
        title="Your data"
        description="Relay stores chats, settings and keys in this folder on your computer. Messages, attachments and the files the AI reads are sent to the provider you choose."
      >
        <p className="set-path mono selectable">{dataFolder(platform)}</p>
        <dl className="set-table">
          {FILES.map((f) => (
            <div key={f.name} className="set-table__row">
              <dt className="mono-id">{f.name}</dt>
              <dd>{f.what}</dd>
            </div>
          ))}
        </dl>
      </Section>

      <Section title="Adding providers and tools">
        <p className="set-about__text">
          A service that speaks an API Relay already knows needs one preset entry in{' '}
          <code className="set-code">src/main/providers/presets.ts</code>. New API types and new agent tools are described in{' '}
          <code className="set-code">docs/EXTENDING.md</code>.
        </p>
      </Section>

      <Section title="Keyboard shortcuts">
        <dl className="set-table">
          {SHORTCUTS.map((s) => (
            <div key={s.combo} className="set-table__row">
              <dt>
                <Kbd combo={s.combo} />
              </dt>
              <dd>{s.what}</dd>
            </div>
          ))}
        </dl>
      </Section>
    </SettingsPage>
  )
}
