import { promises as fs, realpathSync } from 'node:fs'
import path from 'node:path'
import { paths } from '../paths'
import { isInternal } from '../scratchpad'
import { ToolError, type ToolContext } from './types'

// Every path a tool touches goes through resolvePath. The rules are in report
// 06 section 3.4: reject paths Windows would reinterpret (UNC, device paths,
// alternate data streams, reserved names, trailing dots), canonicalize with
// realpath so symlinks and junctions can't point out of the workspace, then
// require the result to sit inside an allowed root.

const IS_WIN = process.platform === 'win32'

/** Windows and macOS file systems are case-insensitive by default. */
export const CASE_INSENSITIVE = IS_WIN || process.platform === 'darwin'

const WIN_RESERVED = /^(con|prn|aux|nul|conin\$|conout\$|com[1-9¹²³]|lpt[1-9¹²³])(\..*)?$/i
const WIN_BAD_CHARS = /[<>"|?*\u0000-\u001f]/

export const NO_FOLDER_MESSAGE =
  'No workspace folder is open in this chat. Ask the user to add one with the folder button next to the message box. ' +
  'Until then you can use your scratchpad and read attached files.'

function key(p: string): string {
  return CASE_INSENSITIVE ? p.toLowerCase() : p
}

export function samePath(a: string, b: string): boolean {
  return key(path.resolve(a)) === key(path.resolve(b))
}

/** True when `child` is `parent` or below it. A folder named "..foo" is not mistaken for a parent reference. */
export function isInside(child: string, parent: string): boolean {
  const rel = path.relative(key(parent), key(child))
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel))
}

function checkInput(raw: unknown): string {
  if (typeof raw !== 'string' || !raw.trim()) throw new ToolError('path must be a non-empty string.')
  const p = raw.trim()
  if (p.length > 4096) throw new ToolError('path is too long.')
  if (p.includes('\0')) throw new ToolError('path contains a NUL character.')
  if (p.startsWith('~')) {
    throw new ToolError('~ is not expanded. Use an absolute path or a path relative to the primary workspace folder.')
  }
  if (!IS_WIN) return p

  if (/^[\\/]{2}/.test(p)) {
    throw new ToolError('Network (UNC) and device paths are not allowed. Use a path inside a workspace folder.')
  }
  if (/^[a-zA-Z]:(?![\\/])/.test(p)) {
    throw new ToolError(`"${p}" is drive-relative. Use a full path such as C:\\folder\\file.txt.`)
  }
  const rest = /^[a-zA-Z]:/.test(p) ? p.slice(2) : p
  if (rest.includes(':')) throw new ToolError('":" is only allowed after the drive letter (alternate data streams are blocked).')
  for (const seg of rest.split(/[\\/]+/)) {
    if (!seg || seg === '.' || seg === '..') continue
    if (/[. ]$/.test(seg)) {
      throw new ToolError(`Path segment "${seg}" ends with a dot or space, which Windows silently strips. Remove it.`)
    }
    if (WIN_RESERVED.test(seg)) throw new ToolError(`"${seg}" is a reserved Windows device name.`)
    if (WIN_BAD_CHARS.test(seg)) throw new ToolError(`Path segment "${seg}" contains characters Windows does not allow.`)
  }
  return p
}

/** realpath of the longest existing prefix, with the missing tail appended. */
export async function canonicalize(abs: string): Promise<string> {
  const tail: string[] = []
  let cur = abs
  for (;;) {
    try {
      const real = await fs.realpath(cur)
      return tail.length ? path.join(real, ...tail.reverse()) : real
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code
      if (code !== 'ENOENT' && code !== 'ENOTDIR') {
        throw new ToolError(`Cannot resolve ${abs}: ${code ?? (err as Error).message}`)
      }
      const parent = path.dirname(cur)
      if (parent === cur) throw new ToolError(`${abs} is not on an available drive.`)
      tail.push(path.basename(cur))
      cur = parent
    }
  }
}

async function canonicalOrResolved(p: string): Promise<string> {
  try {
    return await fs.realpath(p)
  } catch {
    return path.resolve(p)
  }
}

export interface AllowedRoots {
  workspace: string[]
  scratchpad: string
  attachments: string[]
  /** Folders of the skills this chat may load (read only). */
  skills: string[]
}

/** Canonical workspace folders, scratchpad and attachment files for a chat. */
export async function allowedRoots(ctx: ToolContext): Promise<AllowedRoots> {
  const [workspace, scratchpad, attachments, skills] = await Promise.all([
    Promise.all(ctx.folders.map(canonicalOrResolved)),
    canonicalOrResolved(ctx.scratchpadDir),
    Promise.all(ctx.attachments.map((a) => canonicalOrResolved(a.path))),
    Promise.all((ctx.skills ?? []).map((s) => canonicalOrResolved(s.dir)))
  ])
  return { workspace, scratchpad, attachments, skills }
}

let dataRoot: string | null | undefined

/**
 * Relay's data folder (userData), canonicalized the same way as tool paths, or
 * null outside Electron. Computed once: it does not move while the app runs.
 */
export function appDataRoot(): string | null {
  if (dataRoot !== undefined) return dataRoot
  let root: string
  try {
    root = paths.root
  } catch {
    // app paths are unavailable outside Electron (unit tests)
    dataRoot = null
    return dataRoot
  }
  try {
    // .native matches fs.promises.realpath, which canonicalize() uses (junctions, subst drives)
    dataRoot = realpathSync.native(root)
  } catch {
    dataRoot = path.resolve(root)
  }
  return dataRoot
}

/**
 * Returns a test for walked paths (glob, grep, list_dir, which do not resolve
 * each file): true for Relay's own data (other chats, keys, provider settings),
 * except this chat's scratchpad and attachment copies.
 */
export async function privateDataFilter(ctx: ToolContext): Promise<(abs: string) => boolean> {
  const data = appDataRoot()
  if (!data) return () => false
  const roots = await allowedRoots(ctx)
  const attached = new Set(roots.attachments.map(key))
  return (abs) => isInside(abs, data) && !isInside(abs, roots.scratchpad) && !attached.has(key(abs))
}

/**
 * Resolve a path from the model to a canonical absolute path it may use.
 * Relative paths resolve against the primary workspace folder. Allowed:
 * workspace folders and the scratchpad (read and write), attached files and
 * the folders of this chat's skills (read).
 * Relay's data folder stays off limits even when a workspace folder contains it.
 * Throws ToolError with a message the model can act on.
 */
export async function resolvePath(p: string, ctx: ToolContext, intent: 'read' | 'write'): Promise<string> {
  const input = checkInput(p)
  let abs: string
  if (path.isAbsolute(input)) {
    abs = path.resolve(input)
  } else {
    if (!ctx.folders.length) throw new ToolError(NO_FOLDER_MESSAGE)
    abs = path.resolve(ctx.folders[0], input)
  }

  const real = await canonicalize(abs)
  const roots = await allowedRoots(ctx)
  const attached = roots.attachments.some((a) => key(a) === key(real))

  if (isInside(real, roots.scratchpad)) {
    const rel = path.relative(roots.scratchpad, real).split(path.sep).join('/')
    if (rel && isInternal(rel)) throw new ToolError(`${real} is a file Relay uses to manage the scratchpad. Leave it alone.`)
    return real
  }

  if (attached && intent === 'read') return real
  if (attached) {
    throw new ToolError('Attached files are read-only copies. Write to a workspace folder or the scratchpad instead.')
  }

  // skill folders are readable so their reference files can be opened; writes
  // fall through to the normal rules (a project skill inside a workspace folder
  // is editable like any project file, a personal one in Relay's data is not)
  if (intent === 'read' && roots.skills.some((root) => isInside(real, root))) return real

  const data = appDataRoot()
  if (data && isInside(real, data)) {
    throw new ToolError(
      `${abs} is inside Relay's own data folder (${data}), which holds other chats and settings. Tools cannot use it.`
    )
  }

  if (roots.workspace.some((root) => isInside(real, root))) return real

  const where = ctx.folders.length
    ? `the workspace folders (${ctx.folders.join(', ')})`
    : 'no workspace folders (none are open)'
  const resolvedNote = path.resolve(abs) !== real ? ` (it resolves to ${real})` : ''
  throw new ToolError(
    `${abs}${resolvedNote} is outside the folders this chat may use. You can access ${where} and your scratchpad (${ctx.scratchpadDir}). ` +
      'If you need this location, ask the user to add its folder with the folder button next to the message box.'
  )
}

/**
 * Shared checkPermission for write_file and edit_file. A path outside the
 * allowed roots throws here, so the model gets the reason without the user
 * being asked to approve a write that cannot happen.
 */
export async function writePermission(p: string, ctx: ToolContext): Promise<'allow' | 'ask' | null> {
  const abs = await resolvePath(p, ctx, 'write')
  // the scratchpad is the AI's own space: no approval in any mode
  if (isInside(abs, await canonicalOrResolved(ctx.scratchpadDir))) return 'allow'
  if (ctx.permissionMode === 'yolo') return null
  if (isProtectedPath(abs)) return 'ask'
  try {
    // a hard-linked file changes at another path too
    if ((await fs.stat(abs)).nlink > 1) return 'ask'
  } catch {
    // new file
  }
  return null
}

// Protected paths: writes always ask, even in auto-edit mode.

const PROTECTED_DIRS = new Set([
  '.git',
  '.ssh',
  '.gnupg',
  '.aws',
  '.azure',
  '.kube',
  '.docker',
  '.husky',
  '.idea',
  '.devcontainer',
  // editor and agent configs that start MCP servers, hooks or tasks when the folder is opened
  '.cursor',
  '.zed'
])

/** Consecutive segments that protect everything at or below them. */
const PROTECTED_SEQUENCES: string[][] = [
  ['.vscode', 'settings.json'],
  ['.vscode', 'tasks.json'],
  ['.vscode', 'launch.json'],
  ['.vscode', 'mcp.json'],
  ['.claude', 'settings.json'],
  ['.claude', 'settings.local.json'],
  ['.github', 'workflows'],
  ['.config', 'git'],
  ['.config', 'fish'],
  ['.config', 'gh'],
  ['.config', 'pip'],
  ['.cargo', 'credentials'],
  ['.cargo', 'credentials.toml'],
  ['.cargo', 'config.toml'],
  ['.gem', 'credentials'],
  ['.m2', 'settings.xml'],
  ['nuget', 'nuget.config'],
  ['.composer', 'auth.json']
]

const PROTECTED_FILES = new RegExp(
  '^(' +
    [
      '\\.env(\\..*)?',
      '\\.envrc',
      '\\.npmrc',
      '\\.yarnrc(\\.ya?ml)?',
      '\\.pnpmrc',
      'bunfig\\.toml',
      '\\.pypirc',
      'pip\\.(conf|ini)',
      '_?\\.?netrc',
      '\\.git-credentials',
      '\\.gitconfig',
      '\\.gitmodules',
      '\\.bashrc',
      '\\.bash_profile',
      '\\.bash_login',
      '\\.bash_logout',
      '\\.profile',
      '\\.zshrc',
      '\\.zshenv',
      '\\.zprofile',
      '\\.zlogin',
      '\\.zlogout',
      '\\.cshrc',
      '\\.tcshrc',
      '\\.kshrc',
      '\\.mkshrc',
      '(.*_)?profile\\.ps1',
      '\\.pre-commit-config\\.ya?ml',
      '\\.?lefthook\\.ya?ml',
      '\\.mcp\\.json',
      'id_(rsa|dsa|ecdsa|ed25519)(\\.pub)?',
      'authorized_keys',
      'known_hosts',
      '.*\\.(pem|key|p12|pfx|jks|keystore)',
      '.*\\.code-workspace'
    ].join('|') +
    ')$',
  'i'
)

/**
 * Paths whose modification can leak secrets, run code later (git hooks, shell
 * rc files, editor tasks, CI workflows) or change credentials. Writes to them
 * need the user's approval even when edits are otherwise auto-approved.
 */
export function isProtectedPath(abs: string): boolean {
  const segments = path
    .resolve(abs)
    .split(/[\\/]+/)
    .filter(Boolean)
    .map((s) => s.toLowerCase())
  if (!segments.length) return false
  if (segments.some((s) => PROTECTED_DIRS.has(s))) return true
  if (PROTECTED_FILES.test(segments[segments.length - 1])) return true
  for (const seq of PROTECTED_SEQUENCES) {
    for (let i = 0; i + seq.length <= segments.length; i++) {
      if (seq.every((s, j) => segments[i + j] === s)) return true
    }
  }
  return isInsideAppData(abs)
}

/** Relay's own data (settings, keys, chats) is protected; the scratchpads inside it are not. */
function isInsideAppData(abs: string): boolean {
  // canonical, like the paths it is compared with: a junctioned or redirected profile must not disable this
  const root = appDataRoot()
  return !!root && isInside(abs, root) && !isInside(abs, path.join(root, 'scratchpads'))
}
