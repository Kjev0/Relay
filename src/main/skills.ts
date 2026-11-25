import { shell } from 'electron'
import { promises as fs, watch, type Dirent, type FSWatcher } from 'node:fs'
import { createHash } from 'node:crypto'
import os from 'node:os'
import path from 'node:path'
import { strFromU8, unzipSync, type Unzipped } from 'fflate'
import type { Chat, SkillFile, SkillInfo, SkillSource } from '@shared/types'
import { paths } from './paths'
import { settingsStore } from './settings'
import { Emitter } from './util/emitter'

// Skills are folders with a SKILL.md: YAML front matter (name, description)
// followed by instructions. It is the format Claude Code and the Agent Skills
// spec use, so existing skills work unchanged. Where they come from:
//   personal  <userData>/skills/<name>/          created and edited in Relay
//   claude    ~/.claude/skills/<name>/            Claude Code's personal skills (a setting)
//             <plugin>/skills/<name>/             skills of Claude Code plugins that are installed and on (same setting)
//   project   <folder>/.relay/skills/<name>/ and <folder>/.claude/skills/<name>/
//             for each workspace folder of a chat
// The model only sees each enabled skill's name and description, and loads the
// full instructions with the use_skill tool when a task matches. That keeps
// many skills cheap: an unused skill costs one line of context.

const NAME_RE = /^[a-z0-9][a-z0-9-]{0,63}$/
const MAX_SKILL_MD = 256 * 1024
const MAX_DESCRIPTION = 1024
const MAX_IMPORT_FILES = 2000
const MAX_IMPORT_BYTES = 100 * 1024 * 1024
const MAX_ZIP_BYTES = 50 * 1024 * 1024
const MAX_ZIP_FILES = 5000
const MAX_UNZIPPED_BYTES = 200 * 1024 * 1024
const MAX_LISTED_FILES = 1000
/** Largest text file inside a skill that can be opened in Relay's editor. */
const MAX_EDIT_FILE = 2 * 1024 * 1024
const SOURCE_RANK: Record<SkillSource, number> = { personal: 0, project: 1, claude: 2 }

export interface ParsedSkill {
  name?: string
  description?: string
  body: string
  problem?: string
}

/** Parse SKILL.md. Only the small YAML subset skills use: `key: value`, quoted values and | / > blocks. */
export function parseSkillMd(raw: string): ParsedSkill {
  const text = raw.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n')
  const m = /^---\n([\s\S]*?)\n---[ \t]*(?:\n|$)/.exec(text)
  if (!m) return { body: text, problem: 'SKILL.md has no front matter (a block between --- lines with name and description).' }

  const fields: Record<string, string> = {}
  const lines = m[1].split('\n')
  for (let i = 0; i < lines.length; i++) {
    const kv = /^([A-Za-z0-9_-]+):[ \t]*(.*)$/.exec(lines[i])
    if (!kv) continue
    const [, key, rest] = kv
    let value = rest.trim()
    if (value === '|' || value === '>' || /^[|>][+-]?$/.test(value)) {
      const block: string[] = []
      while (i + 1 < lines.length && (/^\s+\S/.test(lines[i + 1]) || lines[i + 1].trim() === '')) block.push(lines[++i].trim())
      value = value.startsWith('|') ? block.join('\n').trim() : block.join(' ').replace(/\s+/g, ' ').trim()
    } else if (/^(['"]).*\1$/.test(value)) {
      value = value.slice(1, -1).replace(/''/g, "'")
    }
    fields[key.toLowerCase()] = value
  }

  const body = text.slice(m[0].length).replace(/^\n+/, '')
  const name = fields.name?.trim()
  const description = fields.description?.trim()
  let problem: string | undefined
  if (!name) problem = 'The front matter has no name.'
  else if (!NAME_RE.test(name)) problem = `The name "${name}" must use lowercase letters, numbers and hyphens (at most 64).`
  else if (!description) problem = 'The front matter has no description, so the AI cannot tell when to use it.'
  return { name, description: description?.slice(0, MAX_DESCRIPTION), body, problem }
}

export function skillTemplate(name: string, description: string): string {
  return [
    '---',
    `name: ${name}`,
    `description: ${description.replace(/\n+/g, ' ').trim()}`,
    '---',
    '',
    `# ${name}`,
    '',
    'Write the instructions the AI should follow when this skill applies.',
    '',
    '## When to use',
    '',
    '- Describe the tasks or requests this skill is for.',
    '',
    '## Steps',
    '',
    '1. First step.',
    '2. Second step.',
    '',
    'Put longer reference material in separate files in this folder (for example',
    'reference.md) and mention them here. The AI reads them only when needed.',
    ''
  ].join('\n')
}

function claudeRoot(): string {
  return path.join(os.homedir(), '.claude', 'skills')
}

/**
 * Skill folders of Claude Code plugins installed for the user and turned on, from
 * ~/.claude/plugins/installed_plugins.json (version 2) and enabledPlugins in ~/.claude/settings.json.
 */
export function pluginSkillRoots(installed: unknown, settings: unknown): { dir: string; plugin: string }[] {
  const plugins = (installed as { plugins?: unknown } | null)?.plugins
  const enabled = (settings as { enabledPlugins?: Record<string, unknown> } | null)?.enabledPlugins ?? {}
  if (typeof plugins !== 'object' || plugins === null) return []
  const out: { dir: string; plugin: string }[] = []
  for (const [key, entries] of Object.entries(plugins)) {
    if (enabled[key] !== true || !Array.isArray(entries)) continue
    for (const e of entries as { scope?: unknown; installPath?: unknown }[]) {
      // project-scoped installs belong to one folder, not to every chat
      // "remotion@remotion" is <plugin>@<marketplace>
      if (e?.scope === 'user' && typeof e.installPath === 'string') out.push({ dir: path.join(e.installPath, 'skills'), plugin: key.split('@')[0]! })
    }
  }
  return out
}

async function claudePluginRoots(): Promise<{ dir: string; plugin: string }[]> {
  const home = path.join(os.homedir(), '.claude')
  const read = (file: string) => fs.readFile(file, 'utf8').then((t) => JSON.parse(t) as unknown, () => null)
  const [installed, settings] = await Promise.all([read(path.join(home, 'plugins', 'installed_plugins.json')), read(path.join(home, 'settings.json'))])
  return pluginSkillRoots(installed, settings)
}

function projectRoots(folder: string): string[] {
  return [path.join(folder, '.relay', 'skills'), path.join(folder, '.claude', 'skills')]
}

function idFor(source: SkillSource, name: string, dir: string): string {
  if (source !== 'project') return `${source}:${name}`
  // the same project skill name can exist in two workspace folders
  return `project:${name}:${createHash('sha1').update(dir.toLowerCase()).digest('hex').slice(0, 8)}`
}

async function isDir(p: string, entry?: Dirent): Promise<boolean> {
  if (entry && entry.isDirectory()) return true
  if (entry && !entry.isSymbolicLink()) return false
  return fs.stat(p).then((s) => s.isDirectory(), () => false)
}

async function readSkillFile(dir: string): Promise<string | null> {
  for (const file of ['SKILL.md', 'skill.md', 'Skill.md']) {
    const p = path.join(dir, file)
    try {
      const st = await fs.stat(p)
      if (!st.isFile()) continue
      if (st.size > MAX_SKILL_MD) return `---\n---\nSKILL.md is larger than ${MAX_SKILL_MD / 1024} KB.`
      return await fs.readFile(p, 'utf8')
    } catch {
      // try the next spelling
    }
  }
  return null
}

async function scanRoot(root: string, source: SkillSource, plugin?: string): Promise<SkillInfo[]> {
  let entries: Dirent[]
  try {
    entries = await fs.readdir(root, { withFileTypes: true })
  } catch {
    return []
  }
  const found = await Promise.all(
    entries.map(async (entry): Promise<SkillInfo | null> => {
      if (entry.name.startsWith('.')) return null
      const dir = path.join(root, entry.name)
      if (!(await isDir(dir, entry))) return null
      const raw = await readSkillFile(dir)
      if (raw === null) return null
      const parsed = parseSkillMd(raw)
      const fallback = entry.name.toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 64) || 'skill'
      const name = parsed.name && NAME_RE.test(parsed.name) ? parsed.name : fallback
      return {
        id: idFor(source, name, dir),
        name,
        description: parsed.description ?? '',
        source,
        dir,
        enabled: true,
        editable: source === 'personal',
        ...(parsed.problem ? { problem: parsed.problem } : {}),
        ...(plugin ? { plugin } : {})
      }
    })
  )
  return found.filter((s): s is SkillInfo => !!s).sort((a, b) => a.name.localeCompare(b.name))
}

const events = new Emitter<void>()
const watchers = new Map<string, FSWatcher>()
let changeTimer: NodeJS.Timeout | undefined

function changed(): void {
  if (changeTimer) clearTimeout(changeTimer)
  changeTimer = setTimeout(() => events.emit(), 200)
}

function watchRoot(root: string): void {
  if (watchers.has(root)) return
  try {
    const w = watch(root, { recursive: process.platform !== 'linux' }, changed)
    w.on('error', () => {
      w.close()
      watchers.delete(root)
    })
    watchers.set(root, w)
  } catch {
    // the folder does not exist (yet); list() still works
  }
}

function syncWatchers(): void {
  const wanted = new Set([paths.skillsDir])
  if (settingsStore.get().skills.includeClaudeCode) wanted.add(claudeRoot())
  for (const [root, w] of watchers) {
    if (!wanted.has(root)) {
      w.close()
      watchers.delete(root)
    }
  }
  for (const root of wanted) watchRoot(root)
}

/** Mark enabled state and which skill wins when several share a name. */
function finalize(all: SkillInfo[]): SkillInfo[] {
  const disabled = new Set(settingsStore.get().skills.disabled)
  const winner = new Map<string, SkillInfo>()
  for (const s of all) {
    s.enabled = !disabled.has(s.id)
    if (!s.enabled || s.problem) continue
    const prev = winner.get(s.name)
    if (!prev || SOURCE_RANK[s.source] < SOURCE_RANK[prev.source]) winner.set(s.name, s)
  }
  for (const s of all) {
    const w = winner.get(s.name)
    if (s.enabled && !s.problem && w && w !== s) s.shadowed = true
  }
  return all
}

function requirePersonal(list: SkillInfo[], id: string): SkillInfo {
  const skill = list.find((s) => s.id === id)
  if (!skill) throw new Error('That skill no longer exists.')
  if (!skill.editable) throw new Error('Only your own skills can be changed in Relay. Edit this one in its folder.')
  return skill
}

/** One skill about to be imported: its name and how to write its folder. */
interface ImportPlan {
  name: string
  write(dest: string): Promise<void>
}

async function isZip(file: string): Promise<boolean> {
  const fh = await fs.open(file, 'r').catch(() => null)
  if (!fh) return false
  try {
    const buf = Buffer.alloc(4)
    await fh.read(buf, 0, 4, 0)
    return buf[0] === 0x50 && buf[1] === 0x4b && buf[2] === 0x03 && buf[3] === 0x04
  } finally {
    await fh.close()
  }
}

function skillNameFrom(raw: string, where: string): string {
  const parsed = parseSkillMd(raw)
  if (parsed.problem || !parsed.name) throw new Error(`The SKILL.md in ${where} has a problem: ${parsed.problem}`)
  return parsed.name
}

/** A folder that is a skill, or that contains skill folders (up to three levels down). */
async function planFolder(src: string): Promise<ImportPlan[]> {
  const raw = await readSkillFile(src)
  if (raw !== null) return [{ name: skillNameFrom(raw, path.basename(src)), write: (dest) => copyTree(src, dest) }]

  const plans: ImportPlan[] = []
  const walk = async (dir: string, depth: number): Promise<void> => {
    if (depth > 3) return
    let entries: Dirent[]
    try {
      entries = await fs.readdir(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const e of entries) {
      if (!e.isDirectory() || e.name.startsWith('.') || e.name === 'node_modules' || e.name === '__MACOSX') continue
      const child = path.join(dir, e.name)
      const md = await readSkillFile(child)
      if (md !== null) plans.push({ name: skillNameFrom(md, e.name), write: (dest) => copyTree(child, dest) })
      else await walk(child, depth + 1)
    }
  }
  await walk(src, 1)
  if (!plans.length) throw new Error(`${path.basename(src)} has no SKILL.md, in it or in its subfolders.`)
  return plans
}

/** Every SKILL.md in a zip starts a skill; the files under its folder in the zip go with it. */
async function planZip(file: string, size: number): Promise<ImportPlan[]> {
  if (size > MAX_ZIP_BYTES) throw new Error(`The zip is larger than ${MAX_ZIP_BYTES / 1024 / 1024} MB.`)
  let files = 0
  let bytes = 0
  let entries: Unzipped
  try {
    entries = unzipSync(new Uint8Array(await fs.readFile(file)), {
      filter: (f) => {
        const name = f.name.replace(/\\/g, '/')
        if (name.endsWith('/') || name.startsWith('__MACOSX/') || name.split('/').includes('.DS_Store')) return false
        files += 1
        bytes += f.originalSize
        // checked before anything is inflated, so a zip bomb never gets decompressed
        if (files > MAX_ZIP_FILES || bytes > MAX_UNZIPPED_BYTES) {
          throw new Error(`The zip holds too much (limit ${MAX_ZIP_FILES} files, ${MAX_UNZIPPED_BYTES / 1024 / 1024} MB unpacked).`)
        }
        return true
      }
    })
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    throw new Error(message.startsWith('The zip') ? message : `Could not read ${path.basename(file)} as a zip: ${message}`)
  }

  const names = Object.keys(entries).map((n) => n.replace(/\\/g, '/'))
  const byName = new Map(Object.entries(entries).map(([n, data]) => [n.replace(/\\/g, '/'), data]))
  // the outermost SKILL.md folders are the skills; a SKILL.md deeper inside one belongs to it
  const roots = names
    .filter((n) => /(^|\/)skill\.md$/i.test(n))
    .map((n) => (n.includes('/') ? n.slice(0, n.lastIndexOf('/')) : ''))
    .sort((a, b) => a.length - b.length)
    .filter((root, i, all) => !all.slice(0, i).some((outer) => outer === '' || root.startsWith(`${outer}/`)))
  if (!roots.length) throw new Error(`${path.basename(file)} has no SKILL.md, so it holds no skill.`)

  return roots.map((root) => {
    const prefix = root ? `${root}/` : ''
    const skillMd = names.find((n) => n.slice(prefix.length).toLowerCase() === 'skill.md' && n.startsWith(prefix))!
    const where = root ? `${path.basename(file)}/${root}` : path.basename(file)
    const name = skillNameFrom(strFromU8(byName.get(skillMd)!), where)
    return {
      name,
      write: async (dest: string) => {
        for (const entry of names) {
          if (!entry.startsWith(prefix)) continue
          const rel = cleanRel(entry.slice(prefix.length))
          const target = path.join(dest, rel)
          if (!isInsideDir(target, dest)) throw new Error(`The zip contains an unsafe path: ${entry}`)
          await fs.mkdir(path.dirname(target), { recursive: true })
          await fs.writeFile(target, byName.get(entry)!)
        }
      }
    }
  })
}

function isInsideDir(child: string, parent: string): boolean {
  const rel = path.relative(parent, child)
  return !!rel && !rel.startsWith('..') && !path.isAbsolute(rel)
}

const RESERVED = /^(con|prn|aux|nul|com\d|lpt\d)(\..*)?$/i

/** A relative path inside a skill folder, with forward slashes. Throws for anything that could escape. */
function cleanRel(raw: unknown): string {
  if (typeof raw !== 'string' || !raw.trim()) throw new Error('Choose a file name.')
  const rel = raw.trim().replace(/\\/g, '/').replace(/^(\.\/)+/, '')
  const parts = rel.split('/')
  if (
    rel.includes('\0') ||
    rel.startsWith('/') ||
    /^[a-zA-Z]:/.test(rel) ||
    rel.includes(':') ||
    parts.length > 8 ||
    parts.some((p) => !p || p === '.' || p === '..' || /[. ]$/.test(p) || RESERVED.test(p))
  ) {
    throw new Error(`"${raw}" is not a valid file name inside a skill. Use something like reference.md or scripts/run.py.`)
  }
  return rel
}

async function findSkill(id: string, chat?: Chat | null): Promise<SkillInfo> {
  const skill = (await skillStore.list(chat)).find((s) => s.id === id)
  if (!skill) throw new Error('That skill no longer exists.')
  return skill
}

/** Resolve a file inside a skill folder; symlinks may not lead out of it. */
async function resolveInsideSkill(dir: string, rel: string, forWrite = false): Promise<string> {
  const target = path.join(dir, cleanRel(rel))
  if (!isInsideDir(target, dir)) throw new Error('That path is outside the skill folder.')
  const realDir = await fs.realpath(dir)
  // the file may not exist yet when writing; check its closest existing parent instead
  let probe = target
  for (;;) {
    const real = await fs.realpath(probe).catch(() => null)
    if (real) {
      if (real !== realDir && !isInsideDir(real, realDir)) throw new Error('That path leads outside the skill folder.')
      break
    }
    if (!forWrite && probe === target) throw new Error(`${rel} does not exist in this skill.`)
    probe = path.dirname(probe)
  }
  return target
}

async function copyTree(src: string, dest: string): Promise<void> {
  let files = 0
  let bytes = 0
  const walk = async (from: string, to: string): Promise<void> => {
    await fs.mkdir(to, { recursive: true })
    for (const entry of await fs.readdir(from, { withFileTypes: true })) {
      if (entry.name === '.git' || entry.name === 'node_modules') continue
      const a = path.join(from, entry.name)
      const b = path.join(to, entry.name)
      if (entry.isDirectory()) await walk(a, b)
      else if (entry.isFile()) {
        const st = await fs.stat(a)
        files += 1
        bytes += st.size
        if (files > MAX_IMPORT_FILES || bytes > MAX_IMPORT_BYTES) {
          throw new Error(`The skill folder is too big to import (limit ${MAX_IMPORT_FILES} files, ${MAX_IMPORT_BYTES / 1024 / 1024} MB).`)
        }
        await fs.copyFile(a, b)
      }
      // symlinks are skipped: an imported skill must not point outside its folder
    }
  }
  await walk(src, dest)
}

export const skillStore = {
  async load(): Promise<void> {
    await fs.mkdir(paths.skillsDir, { recursive: true })
    syncWatchers()
    settingsStore.onChanged(() => {
      syncWatchers()
      changed()
    })
  },

  /** Every skill Relay can see; project skills only for the given chat's folders. */
  async list(chat?: Chat | null): Promise<SkillInfo[]> {
    const roots: [string, SkillSource, string?][] = [[paths.skillsDir, 'personal']]
    if (settingsStore.get().skills.includeClaudeCode) {
      roots.push([claudeRoot(), 'claude'])
      // shortcut: plugin folders are not watched; a plugin installed while Relay runs shows on the next list
      for (const r of await claudePluginRoots()) roots.push([r.dir, 'claude', r.plugin])
    }
    for (const folder of chat?.folders ?? []) for (const r of projectRoots(folder)) roots.push([r, 'project'])
    const lists = await Promise.all(roots.map(([root, source, plugin]) => scanRoot(root, source, plugin)))
    return finalize(lists.flat())
  },

  /** Skills the AI may use in a chat: enabled, valid, one per name. */
  async forChat(chat: Chat): Promise<SkillInfo[]> {
    return (await this.list(chat)).filter((s) => s.enabled && !s.problem && !s.shadowed)
  },

  async read(id: string, chat?: Chat | null): Promise<string> {
    const skill = (await this.list(chat)).find((s) => s.id === id)
    if (!skill) throw new Error('That skill no longer exists.')
    return (await readSkillFile(skill.dir)) ?? ''
  },

  /** The instructions part of SKILL.md (front matter removed). */
  async body(skill: SkillInfo): Promise<string> {
    return parseSkillMd((await readSkillFile(skill.dir)) ?? '').body
  },

  async write(id: string, text: string): Promise<void> {
    if (typeof text !== 'string') throw new Error('Invalid skill text.')
    if (text.length > MAX_SKILL_MD) throw new Error(`SKILL.md is limited to ${MAX_SKILL_MD / 1024} KB. Move reference material into separate files in the skill folder.`)
    const skill = requirePersonal(await this.list(), id)
    const parsed = parseSkillMd(text)
    if (parsed.problem) throw new Error(parsed.problem)
    if (parsed.name !== skill.name) {
      throw new Error(`The name in the front matter must stay "${skill.name}". Create a new skill to use another name.`)
    }
    await fs.writeFile(path.join(skill.dir, 'SKILL.md'), text.replace(/\r\n?/g, '\n'), 'utf8')
    changed()
  },

  async create(name: string, description: string): Promise<SkillInfo> {
    const clean = String(name ?? '').trim().toLowerCase()
    if (!NAME_RE.test(clean)) throw new Error('Use lowercase letters, numbers and hyphens for the name, for example "release-notes".')
    const desc = String(description ?? '').trim()
    if (!desc) throw new Error('Add a description: it is how the AI decides when to use the skill.')
    const dir = path.join(paths.skillsDir, clean)
    if (await isDir(dir)) throw new Error(`You already have a skill named ${clean}.`)
    await fs.mkdir(dir, { recursive: true })
    await fs.writeFile(path.join(dir, 'SKILL.md'), skillTemplate(clean, desc.slice(0, MAX_DESCRIPTION)), 'utf8')
    changed()
    const created = (await this.list()).find((s) => s.id === idFor('personal', clean, dir))
    if (!created) throw new Error('The skill was created but could not be read back.')
    return created
  },

  /**
   * Import skill folders or .zip files into your personal skills. A folder may be one skill (it
   * has a SKILL.md) or contain several; a zip may hold one or many, at any depth. Every skill
   * gets its own folder named after it, with its subfolders kept.
   */
  async importPaths(sources: string[]): Promise<SkillInfo[]> {
    const plans: ImportPlan[] = []
    for (const src of sources) {
      if (typeof src !== 'string' || !path.isAbsolute(src)) throw new Error('Choose a folder or a .zip file to import.')
      const st = await fs.stat(src).catch(() => null)
      if (!st) throw new Error(`${src} does not exist.`)
      if (st.isDirectory()) plans.push(...(await planFolder(src)))
      else if (st.isFile() && (src.toLowerCase().endsWith('.zip') || (await isZip(src)))) plans.push(...(await planZip(src, st.size)))
      else throw new Error(`${path.basename(src)} is not a skill. Choose a folder with a SKILL.md, or a .zip file.`)
    }
    if (!plans.length) throw new Error('No SKILL.md was found, so there is nothing to import.')

    // check every name before writing anything, so an import is all or nothing
    const seen = new Set<string>()
    for (const plan of plans) {
      if (seen.has(plan.name)) throw new Error(`Two of the skills being imported are named ${plan.name}.`)
      seen.add(plan.name)
      if (await isDir(path.join(paths.skillsDir, plan.name))) {
        throw new Error(`You already have a skill named ${plan.name}. Delete it first, then import again.`)
      }
    }

    const written: string[] = []
    try {
      for (const plan of plans) {
        const dest = path.join(paths.skillsDir, plan.name)
        written.push(dest)
        await plan.write(dest)
      }
    } catch (err) {
      await Promise.all(written.map((d) => fs.rm(d, { recursive: true, force: true }).catch(() => {})))
      throw err
    }
    changed()
    const list = await this.list()
    return plans
      .map((p) => list.find((s) => s.id === idFor('personal', p.name, path.join(paths.skillsDir, p.name))))
      .filter((s): s is SkillInfo => !!s)
  },

  /** Files in a skill's folder, paths relative to it with forward slashes. */
  async files(id: string, chat?: Chat | null): Promise<SkillFile[]> {
    const skill = await findSkill(id, chat)
    const out: SkillFile[] = []
    const walk = async (rel: string, depth: number): Promise<void> => {
      if (depth > 8 || out.length >= MAX_LISTED_FILES) return
      let entries: Dirent[]
      try {
        entries = await fs.readdir(path.join(skill.dir, rel), { withFileTypes: true })
      } catch {
        return
      }
      entries.sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name))
      for (const e of entries) {
        if (out.length >= MAX_LISTED_FILES) return
        if (e.name === '.git' || e.name === 'node_modules' || e.name === '.DS_Store') continue
        const child = rel ? `${rel}/${e.name}` : e.name
        if (e.isDirectory()) await walk(child, depth + 1)
        else if (e.isFile()) {
          const st = await fs.stat(path.join(skill.dir, child)).catch(() => null)
          out.push({ path: child, size: st?.size ?? 0 })
        }
      }
    }
    await walk('', 0)
    return out
  },

  async readFile(id: string, rel: string, chat?: Chat | null): Promise<string> {
    const skill = await findSkill(id, chat)
    const file = await resolveInsideSkill(skill.dir, rel)
    const st = await fs.stat(file)
    if (st.size > MAX_EDIT_FILE) throw new Error(`${rel} is larger than ${MAX_EDIT_FILE / 1024 / 1024} MB and cannot be opened here.`)
    const buf = await fs.readFile(file)
    if (buf.subarray(0, 8192).includes(0)) throw new Error(`${rel} is a binary file. Open its folder to work with it.`)
    return buf.toString('utf8')
  },

  async writeFile(id: string, rel: string, text: string): Promise<void> {
    if (typeof text !== 'string') throw new Error('Invalid file text.')
    if (text.length > MAX_EDIT_FILE) throw new Error(`Files in a skill are limited to ${MAX_EDIT_FILE / 1024 / 1024} MB here.`)
    const clean = cleanRel(rel)
    if (/^skill\.md$/i.test(clean)) return this.write(id, text)
    const skill = requirePersonal(await this.list(), id)
    const file = await resolveInsideSkill(skill.dir, clean, true)
    await fs.mkdir(path.dirname(file), { recursive: true })
    await fs.writeFile(file, text, 'utf8')
    changed()
  },

  async removeFile(id: string, rel: string): Promise<void> {
    const clean = cleanRel(rel)
    if (/^skill\.md$/i.test(clean)) throw new Error('SKILL.md is what makes the folder a skill. Delete the whole skill instead.')
    const skill = requirePersonal(await this.list(), id)
    await fs.rm(await resolveInsideSkill(skill.dir, clean), { force: true })
    changed()
  },

  async remove(id: string): Promise<void> {
    const skill = requirePersonal(await this.list(), id)
    await fs.rm(skill.dir, { recursive: true, force: true })
    const disabled = settingsStore.get().skills.disabled.filter((d) => d !== id)
    settingsStore.update({ skills: { disabled } })
    changed()
  },

  async reveal(id: string, chat?: Chat | null): Promise<void> {
    const skill = (await this.list(chat)).find((s) => s.id === id)
    if (!skill) throw new Error('That skill no longer exists.')
    shell.showItemInFolder(path.join(skill.dir, 'SKILL.md'))
  },

  setEnabled(id: string, enabled: boolean): void {
    if (typeof id !== 'string' || id.length > 200) throw new Error('Invalid skill id.')
    const current = settingsStore.get().skills.disabled
    const disabled = enabled ? current.filter((d) => d !== id) : [...new Set([...current, id])]
    settingsStore.update({ skills: { disabled } })
  },

  onChanged(cb: () => void) {
    return events.on(cb)
  }
}
