// Settings > Skills: each skill is its own folder with a SKILL.md (name, when to use it,
// instructions) plus any reference files or scripts. The AI sees each skill's description and
// loads the full instructions only when a task matches. Your own skills are created, imported
// (folders or .zip files, also by dropping them here) and edited here; project and Claude Code
// skills are listed so they can be switched off or read, and are edited in their folders.

import { useCallback, useEffect, useState, type DragEvent, type ReactNode } from 'react'
import { ChevronDown, ChevronRight, FileArchive, FilePlus, FileText, Folder, FolderInput, FolderOpen, Import, Package, Pencil, Plus, Trash2 } from 'lucide-react'
import type { SkillFile, SkillInfo, SkillSource } from '@shared/types'
import { api } from '../../lib/bridge'
import { formatBytes } from '../../lib/format'
import { useApp } from '../../store/app'
import { TextFileEditor } from '../editor'
import {
  Badge,
  Button,
  Dialog,
  Field,
  IconButton,
  Menu,
  MenuItem,
  Switch,
  TextArea,
  TextField,
  cx,
  usePopoverState
} from '../ui'
import { Note, Section, SettingsPage } from './controls'
import { errorText } from './providerDraft'

const MAX_SKILL_FILE_CHARS = 2 * 1024 * 1024
const NAME_RE = /^[a-z0-9][a-z0-9-]{0,63}$/

const GROUPS: { source: SkillSource; title: string; empty: string }[] = [
  {
    source: 'personal',
    title: 'Your skills',
    empty: 'No skills yet. Create one, import a folder or a .zip, or drop one here.'
  },
  {
    source: 'project',
    title: 'This chat\'s project skills',
    empty: 'None in the open chat\'s folders. Relay looks in .relay/skills and .claude/skills inside each folder.'
  },
  {
    source: 'claude',
    title: 'Claude Code skills',
    empty: 'No skills in ~/.claude/skills or in your Claude Code plugins.'
  }
]

const notify = (err: unknown) => useApp.getState().pushNotice({ level: 'error', text: errorText(err) })

/** A file of a skill open in the editor. */
interface OpenFile {
  skill: SkillInfo
  path: string
}

const sep = (dir: string) => (dir.includes('\\') ? '\\' : '/')

export function SkillsPane() {
  const chatId = useApp((s) => s.activeChatId)
  const includeClaude = useApp((s) => s.settings?.skills.includeClaudeCode ?? true)
  const [skills, setSkills] = useState<SkillInfo[] | null>(null)
  const [open, setOpen] = useState<OpenFile | null>(null)
  const [creating, setCreating] = useState(false)
  const [addingFileTo, setAddingFileTo] = useState<SkillInfo | null>(null)
  const [removing, setRemoving] = useState<SkillInfo | null>(null)
  const [dropping, setDropping] = useState(false)
  const importMenu = usePopoverState()

  const refresh = useCallback(() => {
    api.skills.list(chatId ?? undefined).then(setSkills, notify)
  }, [chatId])

  useEffect(() => {
    refresh()
    return api.skills.onChanged(refresh)
  }, [refresh])

  const reportImport = (imported: SkillInfo[]) => {
    if (!imported.length) return
    const names = imported.map((s) => s.name).join(', ')
    useApp.getState().pushNotice({
      level: 'info',
      text: imported.length === 1 ? `Imported the skill ${names}.` : `Imported ${imported.length} skills: ${names}.`
    })
  }

  const pickAndImport = (kind: 'folder' | 'zip') => {
    api.skills.pickAndImport(kind).then(reportImport, notify)
  }

  // Dropped folders and .zip files. The composer's window-wide drop handler skips events claimed here.
  const onDragOver = (e: DragEvent<HTMLDivElement>) => {
    if (!e.dataTransfer.types.includes('Files')) return
    e.preventDefault()
    e.dataTransfer.dropEffect = 'copy'
    setDropping(true)
  }
  const onDrop = (e: DragEvent<HTMLDivElement>) => {
    if (!e.dataTransfer.types.includes('Files')) return
    e.preventDefault()
    setDropping(false)
    const paths = [...e.dataTransfer.files].map((f) => api.pathForFile(f)).filter((p): p is string => !!p)
    if (!paths.length) {
      notify(new Error('Drop a skill folder or a .zip file from your disk.'))
      return
    }
    api.skills.importPaths(paths).then(reportImport, notify)
  }

  const subscribeOpen = useCallback(
    (cb: (text: string) => void) => {
      if (!open) return () => {}
      return api.skills.onChanged(() => {
        api.skills.readFile(open.skill.id, open.path, chatId ?? undefined).then(cb, () => {})
      })
    },
    [open, chatId]
  )

  return (
    <div
      className={cx('set-skills-drop', dropping && 'is-dropping')}
      onDragOver={onDragOver}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDropping(false)
      }}
      onDrop={onDrop}
    >
      <SettingsPage
        title="Skills"
        description="Each skill is a folder with a SKILL.md (a name, when to use it, and instructions) and any reference files or scripts it needs. The AI sees each description and loads the full skill only when a task matches. Type / in the message box to use one directly."
        actions={
          <>
            <Button
              ref={importMenu.anchorRef}
              size="sm"
              icon={Import}
              iconEnd={ChevronDown}
              aria-haspopup="menu"
              aria-expanded={importMenu.open}
              onClick={importMenu.toggle}
            >
              Import
            </Button>
            <Menu open={importMenu.open} onClose={importMenu.close} anchorRef={importMenu.anchorRef} align="end" aria-label="Import skills">
              <MenuItem icon={FolderInput} description="A skill folder, or a folder of skills" onSelect={() => pickAndImport('folder')}>
                From a folder
              </MenuItem>
              <MenuItem icon={FileArchive} description="One or more skills in a .zip" onSelect={() => pickAndImport('zip')}>
                From a .zip file
              </MenuItem>
            </Menu>
            <Button size="sm" variant="primary" icon={Plus} onClick={() => setCreating(true)}>
              New skill
            </Button>
          </>
        }
      >
        <Section>
          <Field label="Use skills from Claude Code" description="Also offer the skills in ~/.claude/skills and those of the Claude Code plugins you have turned on (such as Remotion). Your own skills win when two share a name.">
            <Switch
              aria-label="Use skills from Claude Code"
              checked={includeClaude}
              onChange={(on) => void useApp.getState().updateSettings({ skills: { includeClaudeCode: on } })}
            />
          </Field>
        </Section>

        {GROUPS.filter((g) => g.source !== 'claude' || includeClaude).map((g) => {
          const list = (skills ?? []).filter((s) => s.source === g.source)
          if (g.source === 'project' && !chatId) return null
          return (
            <Section key={g.source} title={g.title}>
              {skills === null ? (
                <p className="t-meta text-3">Loading</p>
              ) : list.length === 0 ? (
                <p className="set-skill-empty">{g.empty}</p>
              ) : (
                <ul className="set-skills">
                  {groupByPlugin(list).map((item) => {
                    const row = (s: SkillInfo) => (
                      <SkillRow
                        key={s.id}
                        skill={s}
                        chatId={chatId}
                        onOpenFile={(path) => setOpen({ skill: s, path })}
                        onAddFile={() => setAddingFileTo(s)}
                        onRemove={() => setRemoving(s)}
                      />
                    )
                    return 'skills' in item ? (
                      <PluginRow key={`plugin:${item.plugin}`} plugin={item.plugin} skills={item.skills}>
                        {item.skills.map(row)}
                      </PluginRow>
                    ) : (
                      row(item)
                    )
                  })}
                </ul>
              )}
            </Section>
          )
        })}
      </SettingsPage>

      {dropping && (
        <div className="set-skills-drop__hint" aria-hidden>
          <FolderInput size={20} />
          Drop skill folders or .zip files to import them
        </div>
      )}

      <NewSkillDialog
        open={creating}
        onClose={() => setCreating(false)}
        onCreated={(s) => {
          setCreating(false)
          setOpen({ skill: s, path: 'SKILL.md' })
        }}
      />

      <NewFileDialog
        skill={addingFileTo}
        onClose={() => setAddingFileTo(null)}
        onCreated={(skill, path) => {
          setAddingFileTo(null)
          setOpen({ skill, path })
        }}
      />

      <Dialog
        open={!!removing}
        onClose={() => setRemoving(null)}
        title={`Delete ${removing?.name ?? 'skill'}?`}
        description="This deletes the skill's folder and every file in it."
        width={420}
        footer={
          <>
            <Button variant="ghost" onClick={() => setRemoving(null)}>
              Cancel
            </Button>
            <Button
              variant="danger"
              onClick={() => {
                const s = removing
                setRemoving(null)
                if (s) api.skills.remove(s.id).catch(notify)
              }}
            >
              Delete skill
            </Button>
          </>
        }
      />

      <TextFileEditor
        open={!!open}
        title={open ? `${open.skill.name} / ${open.path}` : 'Skill'}
        path={open ? `${open.skill.dir}${sep(open.skill.dir)}${open.path.split('/').join(sep(open.skill.dir))}` : undefined}
        load={() => (open ? api.skills.readFile(open.skill.id, open.path, chatId ?? undefined) : Promise.resolve(''))}
        save={(text) => (open ? api.skills.writeFile(open.skill.id, open.path, text) : Promise.resolve())}
        onClose={() => setOpen(null)}
        maxChars={MAX_SKILL_FILE_CHARS}
        subscribe={subscribeOpen}
        readOnly={!!open && !open.skill.editable}
        readOnlyReason={open?.skill.source === 'claude' ? 'Read only: a Claude Code skill' : 'Read only: a project skill'}
      />
    </div>
  )
}

/** Skills without a plugin as they are, then one entry per plugin holding its skills. */
function groupByPlugin(list: SkillInfo[]): (SkillInfo | { plugin: string; skills: SkillInfo[] })[] {
  const plugins = new Map<string, SkillInfo[]>()
  const loose: SkillInfo[] = []
  for (const s of list) {
    if (!s.plugin) loose.push(s)
    else plugins.set(s.plugin, [...(plugins.get(s.plugin) ?? []), s])
  }
  const groups = [...plugins].sort(([a], [b]) => a.localeCompare(b)).map(([plugin, skills]) => ({ plugin, skills }))
  return [...loose, ...groups]
}

/** A Claude Code plugin's skills as one row: one switch for all of them, expandable to each skill. */
function PluginRow({ plugin, skills, children }: { plugin: string; skills: SkillInfo[]; children: ReactNode }) {
  const [expanded, setExpanded] = useState(false)
  const on = skills.filter((s) => s.enabled).length
  const setAll = async (enabled: boolean) => {
    // one at a time: each call rewrites the disabled list in settings
    for (const s of skills) if (s.enabled !== enabled) await api.skills.setEnabled(s.id, enabled)
  }
  return (
    <li className="set-skill">
      <div className="set-skill__row">
        <button
          type="button"
          className="set-skill__toggle"
          aria-expanded={expanded}
          aria-label={expanded ? `Hide the skills of ${plugin}` : `Show the skills of ${plugin}`}
          onClick={() => setExpanded((v) => !v)}
        >
          {expanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
          <Package size={14} className="set-skill__folder" />
        </button>
        <div className="set-skill__main">
          <div className="set-skill__name">
            <span className="mono">{plugin}</span>
            <Badge tone="neutral">{`Plugin · ${skills.length} skill${skills.length === 1 ? '' : 's'}`}</Badge>
            {on > 0 && on < skills.length && <Badge tone="neutral">{`${on} on`}</Badge>}
          </div>
          <p className="set-skill__desc">{skills.map((s) => s.name).join(', ')}</p>
        </div>
        <div className="set-skill__actions">
          <Switch
            aria-label={on ? `Turn off every skill of ${plugin}` : `Turn on every skill of ${plugin}`}
            checked={on > 0}
            onChange={(enabled) => void setAll(enabled).catch(notify)}
          />
        </div>
      </div>
      {expanded && <ul className="set-skills set-plugin__skills">{children}</ul>}
    </li>
  )
}

function SkillRow({
  skill,
  chatId,
  onOpenFile,
  onAddFile,
  onRemove
}: {
  skill: SkillInfo
  chatId: string | null
  onOpenFile: (path: string) => void
  onAddFile: () => void
  onRemove: () => void
}) {
  const [expanded, setExpanded] = useState(false)
  const [files, setFiles] = useState<SkillFile[] | null>(null)

  useEffect(() => {
    if (!expanded) return
    let live = true
    const load = () => api.skills.files(skill.id, chatId ?? undefined).then((f) => live && setFiles(f), notify)
    load()
    const off = api.skills.onChanged(load)
    return () => {
      live = false
      off()
    }
  }, [expanded, skill.id, chatId])

  return (
    <li className="set-skill">
      <div className="set-skill__row">
        <button
          type="button"
          className="set-skill__toggle"
          aria-expanded={expanded}
          aria-label={expanded ? `Hide the files of ${skill.name}` : `Show the files of ${skill.name}`}
          onClick={() => setExpanded((v) => !v)}
        >
          {expanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
          <Folder size={14} className="set-skill__folder" />
        </button>
        <div className="set-skill__main">
          <div className="set-skill__name">
            <span className="mono">{skill.name}</span>
            {skill.shadowed && (
              <Badge tone="neutral" title="Another enabled skill with this name is used instead">
                Not used: same name
              </Badge>
            )}
          </div>
          {skill.description && <p className="set-skill__desc">{skill.description}</p>}
          {skill.problem && <Note tone="warning">{skill.problem}</Note>}
        </div>
        <div className="set-skill__actions">
          <IconButton icon={Pencil} size="sm" label={skill.editable ? 'Edit SKILL.md' : 'Read SKILL.md'} onClick={() => onOpenFile('SKILL.md')} />
          <IconButton
            icon={FolderOpen}
            size="sm"
            label="Show folder"
            onClick={() => void api.skills.reveal(skill.id, chatId ?? undefined).catch(notify)}
          />
          {skill.editable && <IconButton icon={Trash2} size="sm" label="Delete skill" onClick={onRemove} />}
          <Switch
            aria-label={skill.enabled ? `Turn off ${skill.name}` : `Turn on ${skill.name}`}
            checked={skill.enabled}
            onChange={(on) => void api.skills.setEnabled(skill.id, on).catch(notify)}
          />
        </div>
      </div>

      {expanded && (
        <div className="set-skill__files">
          {files === null ? (
            <p className="t-meta text-3">Loading</p>
          ) : (
            <ul className="set-skill-files" aria-label={`Files of ${skill.name}`}>
              {[...files]
                .sort((a, b) => Number(b.path.toLowerCase() === 'skill.md') - Number(a.path.toLowerCase() === 'skill.md') || a.path.localeCompare(b.path))
                .map((f) => (
                <SkillFileRow key={f.path} skill={skill} file={f} onOpen={() => onOpenFile(f.path)} />
              ))}
            </ul>
          )}
          {skill.editable && (
            <Button size="sm" variant="ghost" icon={FilePlus} onClick={onAddFile}>
              Add file
            </Button>
          )}
        </div>
      )}
    </li>
  )
}

function SkillFileRow({ skill, file, onOpen }: { skill: SkillInfo; file: SkillFile; onOpen: () => void }) {
  const name = file.path.split('/').pop() ?? file.path
  const dir = file.path.includes('/') ? file.path.slice(0, file.path.lastIndexOf('/') + 1) : ''
  const isSkillMd = file.path.toLowerCase() === 'skill.md'
  return (
    <li className="set-skill-file">
      <button type="button" className="set-skill-file__open" onClick={onOpen} title={`Open ${file.path}`}>
        <FileText size={13} aria-hidden />
        <span className="mono">
          {dir && <span className="text-3">{dir}</span>}
          {name}
        </span>
      </button>
      <span className="set-skill-file__size t-meta text-3">{formatBytes(file.size)}</span>
      {skill.editable && !isSkillMd && (
        <IconButton
          icon={Trash2}
          size="sm"
          variant="ghost"
          label={`Delete ${file.path}`}
          onClick={() => void api.skills.removeFile(skill.id, file.path).catch(notify)}
        />
      )}
    </li>
  )
}

function NewSkillDialog({ open, onClose, onCreated }: { open: boolean; onClose: () => void; onCreated: (s: SkillInfo) => void }) {
  const [name, setName] = useState('')
  const [description, setDescription] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    if (!open) return
    setName('')
    setDescription('')
    setError(null)
  }, [open])

  const clean = name.trim().toLowerCase().replace(/\s+/g, '-')
  const nameError = clean && !NAME_RE.test(clean) ? 'Use lowercase letters, numbers and hyphens.' : null
  const canCreate = !!clean && !nameError && description.trim().length > 0 && !busy

  const create = async () => {
    if (!canCreate) return
    setBusy(true)
    setError(null)
    try {
      onCreated(await api.skills.create(clean, description.trim()))
    } catch (err) {
      setError(errorText(err))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Dialog
      open={open}
      onClose={onClose}
      title="New skill"
      description="Relay creates a folder for the skill with a SKILL.md, and opens it so you can write the instructions."
      width={480}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" disabled={!canCreate} loading={busy} onClick={() => void create()}>
            Create and edit
          </Button>
        </>
      }
    >
      <form
        className="set-skill-form"
        onSubmit={(e) => {
          e.preventDefault()
          void create()
        }}
      >
        <TextField
          label="Name"
          mono
          value={name}
          placeholder="release-notes"
          hint={clean && !nameError ? `Folder: skills/${clean}` : 'Lowercase letters, numbers and hyphens.'}
          error={nameError ?? undefined}
          onChange={(e) => setName(e.currentTarget.value)}
          autoFocus
        />
        <TextArea
          label="Description"
          value={description}
          rows={3}
          placeholder="Drafts release notes from the merged pull requests. Use it when the user asks for release notes or a changelog."
          hint="Say what it does and when to use it. The AI reads this to decide when to load the skill."
          onChange={(e) => setDescription(e.currentTarget.value)}
        />
        {error && <Note tone="danger">{error}</Note>}
      </form>
    </Dialog>
  )
}

function NewFileDialog({
  skill,
  onClose,
  onCreated
}: {
  skill: SkillInfo | null
  onClose: () => void
  onCreated: (skill: SkillInfo, path: string) => void
}) {
  const [path, setPath] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    if (!skill) return
    setPath('')
    setError(null)
  }, [skill])

  const clean = path.trim().replace(/\\/g, '/').replace(/^\/+/, '')
  const create = async () => {
    if (!skill || !clean || busy) return
    setBusy(true)
    setError(null)
    try {
      const existing = await api.skills.files(skill.id)
      if (existing.some((f) => f.path.toLowerCase() === clean.toLowerCase())) {
        onCreated(skill, existing.find((f) => f.path.toLowerCase() === clean.toLowerCase())!.path)
        return
      }
      await api.skills.writeFile(skill.id, clean, '')
      onCreated(skill, clean)
    } catch (err) {
      setError(errorText(err))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Dialog
      open={!!skill}
      onClose={onClose}
      title={`Add a file to ${skill?.name ?? 'the skill'}`}
      description="Reference material, examples or scripts. Mention them in SKILL.md so the AI knows when to read them."
      width={460}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" disabled={!clean || busy} loading={busy} onClick={() => void create()}>
            Create and edit
          </Button>
        </>
      }
    >
      <form
        className="set-skill-form"
        onSubmit={(e) => {
          e.preventDefault()
          void create()
        }}
      >
        <TextField
          label="File name"
          mono
          value={path}
          placeholder="reference.md"
          hint="Use a slash for subfolders, for example scripts/build.py."
          onChange={(e) => setPath(e.currentTarget.value)}
          autoFocus
        />
        {error && <Note tone="danger">{error}</Note>}
      </form>
    </Dialog>
  )
}

export default SkillsPane
