// Settings > MCP: the servers in userData/mcp.json, their connection state and tools.
// mcp.json uses the shape Claude Code and Claude Desktop use, so it is edited as text
// (the house editor) and "Import from Claude" copies their entries in.

import { useEffect, useState } from 'react'
import { Import, Pencil, RotateCw, Server } from 'lucide-react'
import type { McpInfo, McpServerStatus } from '@shared/types'
import { api } from '../../lib/bridge'
import { useApp } from '../../store/app'
import { TextFileEditor } from '../editor'
import { Badge, Button, IconButton, Switch } from '../ui'
import { Note, Section, SettingsPage } from './controls'
import { errorText } from './providerDraft'

const notify = (err: unknown) => useApp.getState().pushNotice({ level: 'error', text: errorText(err) })

const EXAMPLE = `{
  "mcpServers": {
    "filesystem": { "command": "npx", "args": ["-y", "@modelcontextprotocol/server-filesystem", "C:/projects"] },
    "remote": { "type": "http", "url": "https://example.com/mcp", "headers": { "Authorization": "Bearer ..." } }
  }
}`

function StateBadge({ s }: { s: McpServerStatus }) {
  if (s.disabled) return <Badge tone="neutral">Off</Badge>
  if (s.state === 'connected') return <Badge tone="success">{`Connected · ${s.tools.length} tool${s.tools.length === 1 ? '' : 's'}`}</Badge>
  if (s.state === 'error') return <Badge tone="danger">Failed</Badge>
  return <Badge tone="info">Connecting</Badge>
}

export function McpPane() {
  const [info, setInfo] = useState<McpInfo | null>(null)
  const [editing, setEditing] = useState(false)
  const [importing, setImporting] = useState(false)

  useEffect(() => {
    api.mcp.get().then(setInfo, notify)
    return api.mcp.onChanged(setInfo)
  }, [])

  const importClaude = async () => {
    setImporting(true)
    try {
      const { added, info: next } = await api.mcp.importFromClaude()
      setInfo(next)
      useApp.getState().pushNotice({
        level: 'info',
        text: added.length ? `Imported ${added.join(', ')} from Claude.` : 'No new MCP servers found in Claude Code or Claude Desktop.'
      })
    } catch (err) {
      notify(err)
    } finally {
      setImporting(false)
    }
  }

  const servers = info?.servers ?? []

  return (
    <SettingsPage
      title="MCP servers"
      description="Model Context Protocol servers give the AI extra tools, such as a database, a browser or an issue tracker. Each tool asks before it runs, like a command, unless the chat is in Full access. Servers are stored in mcp.json in the same format Claude Code and Claude Desktop use."
      scrollKey="mcp"
      actions={
        <>
          <Button size="sm" icon={Import} disabled={importing} onClick={() => void importClaude()}>
            Import from Claude
          </Button>
          <Button size="sm" variant="primary" icon={Pencil} onClick={() => setEditing(true)}>
            Edit mcp.json
          </Button>
        </>
      }
    >
      <Section title="Servers">
        {servers.length === 0 ? (
          <p className="set-skill-empty">
            No servers yet. Import the ones Claude Code (~/.claude.json) and Claude Desktop use, or add them in mcp.json.
          </p>
        ) : (
          <ul className="set-skills">
            {servers.map((s) => (
              <li key={s.name} className="set-skill">
                <div className="set-skill__row">
                  <Server size={14} className="set-skill__folder" aria-hidden />
                  <div className="set-skill__main">
                    <div className="set-skill__name">
                      <span className="mono">{s.name}</span>
                      <StateBadge s={s} />
                      <Badge tone="neutral" mono>
                        {s.transport}
                      </Badge>
                    </div>
                    <p className="set-skill__desc mono selectable" title={s.target}>
                      {s.target}
                    </p>
                    {s.tools.length > 0 && <p className="set-skill__desc">{s.tools.join(', ')}</p>}
                    {s.state === 'error' && s.error && (
                      <Note tone="warning">
                        <span className="selectable">{s.error}</span>
                      </Note>
                    )}
                  </div>
                  <div className="set-skill__actions">
                    {!s.disabled && (
                      <IconButton icon={RotateCw} size="sm" label={`Reconnect ${s.name}`} onClick={() => void api.mcp.reconnect(s.name).then(setInfo, notify)} />
                    )}
                    <Switch
                      aria-label={s.disabled ? `Turn on ${s.name}` : `Turn off ${s.name}`}
                      checked={!s.disabled}
                      onChange={(on) => void api.mcp.setEnabled(s.name, on).then(setInfo, notify)}
                    />
                  </div>
                </div>
              </li>
            ))}
          </ul>
        )}
      </Section>

      <Section title="Format" description="A local server runs a command; a remote one connects to a URL (type http, or sse for older servers). Add &quot;disabled&quot;: true to keep an entry without starting it.">
        <pre className="set-path mono selectable">{EXAMPLE}</pre>
      </Section>

      <TextFileEditor
        open={editing}
        title="mcp.json"
        path={info?.path}
        load={async () => (await api.mcp.get()).text}
        save={async (t) => setInfo(await api.mcp.set(t))}
        onClose={() => setEditing(false)}
        maxChars={2_000_000}
        subscribe={(cb) => api.mcp.onChanged((i) => cb(i.text))}
      />
    </SettingsPage>
  )
}
