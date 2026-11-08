// Composer > SSH connections button.
//
// A PC-shaped button left of the folder button that opens a popover for
// managing SSH connections. Each connection has a name, host:port, username
// and auth (password OR private-key path). Connections are stored in app
// settings. Execution integration with run_command is NOT yet wired — this
// ships the UI and persistence, and a later turn can wire the actual ssh2
// session so tools dispatch to the remote host.

import { useRef, useState } from 'react'
import { KeyRound, Lock, MonitorSmartphone, Plus, Server, Trash2, X } from 'lucide-react'
import type { SshConnection } from '@shared/types'
import { MAX_SSH_FIELD } from '@shared/types'
import { useApp } from '../../store/app'
import { Button, IconButton, Popover, Segmented, TextField, cx, usePopoverState } from '../ui'
import { Field } from '../ui/Display'

type AuthMethod = SshConnection['authMethod']

const AUTH_OPTIONS: { value: AuthMethod; label: string }[] = [
  { value: 'password', label: 'Password' },
  { value: 'key', label: 'Private key' }
]

function emptyDraft(): Omit<SshConnection, 'id' | 'createdAt'> {
  return {
    name: '',
    host: '',
    port: 22,
    username: '',
    authMethod: 'password',
    password: '',
    privateKeyPath: '',
    passphrase: ''
  }
}

export function SshButton() {
  const pop = usePopoverState<HTMLButtonElement>()
  const connections = useApp((s) => s.settings?.sshConnections ?? EMPTY_LIST)
  const [adding, setAdding] = useState(false)
  const [draft, setDraft] = useState(emptyDraft())
  const draftRef = useRef(draft)
  draftRef.current = draft

  const save = (): void => {
    const d = draftRef.current
    if (!d.name.trim() || !d.host.trim() || !d.username.trim()) {
      useApp.getState().pushNotice({ level: 'warn', text: 'Give the connection a name, host and username.' })
      return
    }
    const next: SshConnection = {
      id: `ssh_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
      name: d.name.trim(),
      host: d.host.trim(),
      port: Number.isFinite(d.port) && d.port > 0 ? Math.min(65535, Math.floor(d.port)) : 22,
      username: d.username.trim(),
      authMethod: d.authMethod,
      createdAt: Date.now(),
      ...(d.authMethod === 'password' && d.password ? { password: d.password } : {}),
      ...(d.authMethod === 'key' && d.privateKeyPath ? { privateKeyPath: d.privateKeyPath } : {}),
      ...(d.passphrase ? { passphrase: d.passphrase } : {})
    }
    const updated = [...connections, next]
    void useApp.getState().updateSettings({ sshConnections: updated })
    setAdding(false)
    setDraft(emptyDraft())
  }

  const remove = (id: string): void => {
    const updated = connections.filter((c) => c.id !== id)
    void useApp.getState().updateSettings({ sshConnections: updated })
  }

  return (
    <>
      <IconButton
        ref={pop.anchorRef}
        icon={MonitorSmartphone}
        label={connections.length ? `SSH, ${connections.length} connection${connections.length === 1 ? '' : 's'}` : 'SSH connections'}
        tooltip="SSH connections"
        badge={connections.length}
        className="composer-tool glass glass--3"
        aria-haspopup="dialog"
        aria-expanded={pop.open}
        onClick={pop.toggle}
      />
      <Popover
        open={pop.open}
        onClose={() => {
          pop.close()
          setAdding(false)
        }}
        anchorRef={pop.anchorRef}
        placement="top"
        align="start"
        offset={8}
        minWidth={360}
        initialFocus="container"
        aria-label="SSH connections"
        className="composer-pop ssh-pop"
      >
        <header className="ssh-pop__head">
          <div className="ssh-pop__title">
            <Server size={14} aria-hidden />
            <span>SSH connections</span>
          </div>
          <div className="ssh-pop__sub t-meta">Work on a remote server. Local chats are unaffected.</div>
        </header>

        {connections.length === 0 && !adding && (
          <p className="ssh-pop__empty t-meta">
            No connections yet. Add one so a chat can run commands on a remote box.
          </p>
        )}

        {connections.length > 0 && (
          <ul className="ssh-pop__list" aria-label="Saved connections">
            {connections.map((c) => (
              <li key={c.id} className="ssh-pop__row">
                <div className="ssh-pop__row-main">
                  <div className="ssh-pop__row-name">{c.name}</div>
                  <div className="ssh-pop__row-meta mono-id truncate">
                    {c.username}@{c.host}:{c.port}
                    {' · '}
                    {c.authMethod === 'password' ? <Lock size={10} aria-hidden /> : <KeyRound size={10} aria-hidden />}
                    {c.authMethod === 'password' ? ' password' : ' key'}
                  </div>
                </div>
                <IconButton
                  icon={Trash2}
                  size="sm"
                  label={`Delete ${c.name}`}
                  tooltip="Delete connection"
                  onClick={() => remove(c.id)}
                />
              </li>
            ))}
          </ul>
        )}

        {/* Expand animation: the form grows in with the same grid-rows transition
            as the Ultracode popover's expanding bars. Collapsed shows the
            "Add connection" button; expanded shows the form. */}
        <div className={cx('ssh-pop__expand', !adding && 'is-open')} aria-hidden={adding}>
          <div className="ssh-pop__expand-inner">
            <Button variant="ghost" icon={Plus} block className="ssh-pop__add" onClick={() => setAdding(true)}>
              Add connection
            </Button>
          </div>
        </div>
        <div className={cx('ssh-pop__expand', adding && 'is-open')} aria-hidden={!adding}>
          <div className="ssh-pop__expand-inner">
            <div className="ssh-pop__form">
              <Field label="Name" layout="stack" htmlFor="ssh-name">
                <TextField
                  id="ssh-name"
                  value={draft.name}
                  maxLength={MAX_SSH_FIELD}
                  placeholder="prod box"
                  spellCheck={false}
                  onChange={(e) => setDraft({ ...draft, name: e.currentTarget.value })}
                />
              </Field>
              <div className="ssh-pop__form-row">
                <Field label="Host (IP or hostname)" layout="stack" htmlFor="ssh-host" className="ssh-pop__field-host">
                  <TextField
                    id="ssh-host"
                    value={draft.host}
                    maxLength={MAX_SSH_FIELD}
                    placeholder="203.0.113.14"
                    autoComplete="off"
                    spellCheck={false}
                    mono
                    onChange={(e) => setDraft({ ...draft, host: e.currentTarget.value })}
                  />
                </Field>
                <Field label="Port" layout="stack" htmlFor="ssh-port" className="ssh-pop__field-port">
                  <TextField
                    id="ssh-port"
                    value={String(draft.port)}
                    inputMode="numeric"
                    onChange={(e) => {
                      const n = Number(e.currentTarget.value.replace(/[^0-9]/g, ''))
                      setDraft({ ...draft, port: Number.isFinite(n) && n > 0 ? n : 22 })
                    }}
                  />
                </Field>
              </div>
              <Field label="Username" layout="stack" htmlFor="ssh-user">
                <TextField
                  id="ssh-user"
                  value={draft.username}
                  maxLength={MAX_SSH_FIELD}
                  placeholder="root"
                  autoComplete="off"
                  spellCheck={false}
                  mono
                  onChange={(e) => setDraft({ ...draft, username: e.currentTarget.value })}
                />
              </Field>
              <Field label="Authentication" layout="stack">
                <Segmented<AuthMethod>
                  aria-label="Authentication method"
                  size="sm"
                  value={draft.authMethod}
                  options={AUTH_OPTIONS}
                  onChange={(authMethod) => setDraft({ ...draft, authMethod })}
                />
              </Field>
              {draft.authMethod === 'password' ? (
                <Field label="Password" layout="stack" htmlFor="ssh-pass">
                  <TextField
                    id="ssh-pass"
                    type="password"
                    value={draft.password}
                    maxLength={MAX_SSH_FIELD}
                    autoComplete="off"
                    placeholder="••••••••"
                    onChange={(e) => setDraft({ ...draft, password: e.currentTarget.value })}
                  />
                </Field>
              ) : (
                <>
                  <Field label="Private key file path" layout="stack" htmlFor="ssh-key">
                    <TextField
                      id="ssh-key"
                      value={draft.privateKeyPath}
                      maxLength={MAX_SSH_FIELD}
                      placeholder="C:\\Users\\you\\.ssh\\id_ed25519"
                      autoComplete="off"
                      spellCheck={false}
                      mono
                      onChange={(e) => setDraft({ ...draft, privateKeyPath: e.currentTarget.value })}
                    />
                  </Field>
                  <Field label="Passphrase (optional)" layout="stack" htmlFor="ssh-pph">
                    <TextField
                      id="ssh-pph"
                      type="password"
                      value={draft.passphrase}
                      maxLength={MAX_SSH_FIELD}
                      autoComplete="off"
                      onChange={(e) => setDraft({ ...draft, passphrase: e.currentTarget.value })}
                    />
                  </Field>
                </>
              )}
              <div className="ssh-pop__actions">
                <Button variant="ghost" icon={X} onClick={() => setAdding(false)}>
                  Cancel
                </Button>
                <Button variant="primary" onClick={save}>
                  Save connection
                </Button>
              </div>
            </div>
          </div>
        </div>

        <footer className="ssh-pop__foot t-meta">
          Commands still run locally while this is in beta. Target-chat wiring arrives in the next build.
        </footer>
      </Popover>
    </>
  )
}

const EMPTY_LIST: SshConnection[] = []
