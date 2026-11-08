import { execFile, spawn, type ChildProcess } from 'node:child_process'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { StringDecoder } from 'node:string_decoder'
import { paths } from '../paths'
import { allowedRoots, appDataRoot, isInside, resolvePath, samePath } from './sandbox'
import { ToolError, type Tool, type ToolContext } from './types'
import { clip, fsErrorMessage, headTail, optionalInt, optionalString, requireString } from './util'

type CommandInput = { command: string; cwd?: string; timeout_sec?: number }

const IS_WIN = process.platform === 'win32'
const MAX_COMMAND_CHARS = 10_000
const MAX_TIMEOUT_SEC = 600
const INLINE_CHARS = 30_000
/** Full output kept in memory for the spill file; beyond this only the tail survives. */
const MAX_LOG_CHARS = 8 * 1024 * 1024
const DISPLAY_CHARS = 20_000
const PROGRESS_EVERY_MS = 200
const PROGRESS_CHARS = 4000

// Shell selection

interface ShellPlan {
  file: string
  args: string[]
  verbatim?: boolean
  kind: 'powershell' | 'cmd' | 'posix'
}

const exists = (p: string): Promise<boolean> => fs.access(p).then(() => true, () => false)
const onPathCache = new Map<string, string | null>()

async function findOnPath(exe: string): Promise<string | null> {
  if (onPathCache.has(exe)) return onPathCache.get(exe) ?? null
  let found: string | null = null
  for (const dir of (process.env.PATH ?? '').split(path.delimiter)) {
    const clean = dir.trim().replace(/^"(.*)"$/, '$1')
    if (clean && (await exists(path.join(clean, exe)))) {
      found = path.join(clean, exe)
      break
    }
  }
  onPathCache.set(exe, found)
  return found
}

// $ProgressPreference keeps progress bars out of stderr; the encoding lines make
// output and `>` redirection UTF-8 on Windows PowerShell 5.1.
const PS_PRELUDE =
  "$ProgressPreference='SilentlyContinue';" +
  '[Console]::OutputEncoding=[System.Text.UTF8Encoding]::new($false);' +
  '$OutputEncoding=[Console]::OutputEncoding;' +
  "$PSDefaultParameterValues['Out-File:Encoding']='utf8'"

// PowerShell -Command does not pass a native program's exit code through, so
// the script reports the last statement's status itself.
const PS_EPILOGUE = '\n$__prismOk=$?; if (-not $__prismOk) { if ($LASTEXITCODE) { exit $LASTEXITCODE } else { exit 1 } }'

async function powershellExe(): Promise<string> {
  return (await findOnPath('pwsh.exe')) ?? 'powershell.exe'
}

async function planShell(setting: string, command: string): Promise<ShellPlan> {
  if (IS_WIN) {
    if (setting === 'cmd') {
      return { file: process.env.ComSpec || 'cmd.exe', args: ['/d', '/s', '/c', `"${command}"`], verbatim: true, kind: 'cmd' }
    }
    if (setting === 'bash' || setting === 'sh' || setting === 'zsh') {
      // Git for Windows' bash; WSL's bash.exe in System32 would run in a different file system view
      const gitBash = path.join(process.env.ProgramFiles ?? 'C:\\Program Files', 'Git', 'bin', 'bash.exe')
      const bash = (await exists(gitBash)) ? gitBash : ((await findOnPath(`${setting}.exe`)) ?? 'bash.exe')
      return { file: bash, args: ['-lc', command], kind: 'posix' }
    }
    // -EncodedCommand sidesteps every quoting rule between Node, the Windows command line and PowerShell.
    const script = `${PS_PRELUDE}\n${command}${PS_EPILOGUE}`
    const encoded = Buffer.from(script, 'utf16le').toString('base64')
    return {
      file: await powershellExe(),
      args: ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded],
      kind: 'powershell'
    }
  }
  if (setting === 'powershell') {
    const pwsh = await findOnPath('pwsh')
    if (pwsh) {
      return { file: pwsh, args: ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', `${command}${PS_EPILOGUE}`], kind: 'powershell' }
    }
  }
  const shell = setting === 'bash' || setting === 'zsh' || setting === 'sh' ? `/bin/${setting}` : process.env.SHELL || '/bin/bash'
  return { file: shell, args: ['-lc', command], kind: 'posix' }
}

export function shellLabel(setting: string): string {
  if (IS_WIN) return setting === 'cmd' ? 'cmd.exe' : setting === 'bash' || setting === 'sh' || setting === 'zsh' ? 'bash' : 'PowerShell'
  return setting === 'powershell' ? 'PowerShell' : path.basename(process.env.SHELL || 'bash')
}

// Output cleanup

// Same coverage as the strip-ansi package (CSI, OSC and single-character escapes).
const ANSI =
  // eslint-disable-next-line no-control-regex
  /[\u001B\u009B][[\]()#;?]*(?:(?:(?:(?:;[-a-zA-Z\d/#&.:=?%@~_]+)*|[a-zA-Z\d]+(?:;[-a-zA-Z\d/#&.:=?%@~_]*)*)?\u0007)|(?:(?:\d{1,4}(?:;\d{0,4})*)?[\dA-PR-TZcf-nq-uy=><~]))/g

/** Strip ANSI codes and collapse carriage-return progress lines to their final state. */
export function cleanOutput(raw: string): string {
  return raw
    .replace(ANSI, '')
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((line) => {
      if (!line.includes('\r')) return line
      const parts = line.split('\r').filter((p) => p.length)
      return parts.length ? parts[parts.length - 1] : ''
    })
    .join('\n')
}

// Exit code 1 means "nothing found" or "files differ" for these, not failure.
const BENIGN_EXIT_1 = /^\s*(grep|egrep|fgrep|rg|findstr|diff|fc|cmp|select-string|sls|test|\[)\b|^\s*git\s+diff\b/i

// Process trees

interface Tree {
  /** The shell's pid; on POSIX also its process group id (it is spawned detached). */
  pid: number
  /** When the shell was started and when it exited (Date.now()). */
  started: number
  exited?: number
}

/**
 * Commands whose shell has exited while something it started still holds the
 * output pipes. Their timeout and the stop button stay armed, and quitting ends them.
 */
const lingering = new Set<Tree>()

const isAlive = (child: ChildProcess): boolean => child.exitCode === null && child.signalCode === null

/** Kill the whole process tree: shells start children that outlive a plain kill, and the shell itself may be gone. */
function killTree(tree: Tree, child?: ChildProcess): Promise<void> {
  if (!tree.pid) return Promise.resolve()
  if (IS_WIN) {
    if (child && isAlive(child)) return taskkill([tree.pid], () => child.kill())
    return killOrphans(tree)
  }
  // the group outlives its leader, so it is signalled even after the shell exited
  try {
    process.kill(-tree.pid, 'SIGTERM')
  } catch {
    if (child && isAlive(child)) child.kill('SIGTERM')
  }
  setTimeout(() => {
    try {
      process.kill(-tree.pid, 'SIGKILL')
    } catch {
      // already gone
    }
  }, 3000).unref()
  return Promise.resolve()
}

function taskkill(pids: number[], onError?: () => void): Promise<void> {
  return new Promise((resolve) => {
    const args = ['/T', '/F', ...pids.flatMap((p) => ['/PID', String(p)])]
    const killer = spawn('taskkill', args, { windowsHide: true, stdio: 'ignore' })
    killer.on('error', () => {
      onError?.()
      resolve()
    })
    killer.on('exit', () => resolve())
  })
}

// Windows keeps a dead parent's id on its children, so what an exited shell left
// running can still be found (taskkill /T cannot: it starts from a live process).
const PS_PROCESS_LIST =
  'Get-CimInstance Win32_Process | Where-Object { $_.CreationDate } | ForEach-Object { ' +
  "'{0} {1} {2}' -f $_.ProcessId, $_.ParentProcessId, ([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds() }"

function windowsPowerShell(): string {
  return path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
}

async function killOrphans(tree: Tree): Promise<void> {
  const pids = await orphanedDescendants(tree)
  if (pids.length) await taskkill(pids)
}

function orphanedDescendants(tree: Tree): Promise<number[]> {
  const encoded = Buffer.from(PS_PROCESS_LIST, 'utf16le').toString('base64')
  const args = ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', encoded]
  return new Promise((resolve) => {
    execFile(windowsPowerShell(), args, { windowsHide: true, timeout: 15_000, maxBuffer: 16 * 1024 * 1024 }, (err, stdout) => {
      if (err) return resolve([])
      const children = new Map<number, { pid: number; at: number }[]>()
      for (const line of String(stdout).split(/\r?\n/)) {
        const [pid, ppid, at] = line.trim().split(' ').map(Number)
        if (!pid || !Number.isFinite(ppid) || !Number.isFinite(at)) continue
        const list = children.get(ppid) ?? []
        list.push({ pid, at })
        children.set(ppid, list)
      }
      // A child was created while its parent lived; a newer process under a reused id is unrelated.
      const out: number[] = []
      const queue = [{ pid: tree.pid, from: tree.started - 2000, until: (tree.exited ?? Date.now()) + 1000 }]
      for (let item = queue.shift(); item; item = queue.shift()) {
        for (const c of children.get(item.pid) ?? []) {
          if (c.at < item.from || c.at > item.until || c.pid === process.pid || out.includes(c.pid)) continue
          out.push(c.pid)
          queue.push({ pid: c.pid, from: c.at - 1000, until: Number.POSITIVE_INFINITY })
        }
      }
      resolve(out)
    })
  })
}

/** End what finished commands left running in the background (called when Prism quits). */
export async function killLingeringCommands(): Promise<void> {
  const trees = [...lingering]
  lingering.clear()
  await Promise.all(trees.map((t) => killTree(t)))
}

function childEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env }
  // inherited from Electron in dev; it would turn any `electron` the model runs into plain node
  delete env.ELECTRON_RUN_AS_NODE
  // stdin is closed, so prompts can only hang until the timeout
  env.GIT_TERMINAL_PROMPT = '0'
  env.GCM_INTERACTIVE = 'never'
  return env
}

// Permission analysis

/** Recursive deletes, history rewrites and disk or system level commands always ask, even in yolo mode. */
const ALWAYS_ASK: RegExp[] = [
  /\bgit\s+push\b[^\n;|&]*\s(--force\b|--force-with-lease\b|-f\b|--mirror\b|--delete\b|-d\b|\+\S)/i,
  /\bgit\s+reset\b[^\n;|&]*\s--hard\b/i,
  /\bgit\s+clean\b[^\n;|&]*\s-[a-z]*f/i,
  /\bgit\s+(checkout|restore)\s+(--\s+)?\.(\s|$)/i,
  /\bgit\s+branch\s+[^\n;|&]*-D\b/,
  /\bgit\s+filter-(branch|repo)\b/i,
  /\bgit\s+update-ref\s+-d\b/i,
  /\b(format(\.com)?\s+[a-z]:|mkfs(\.\w+)?\b|diskpart\b|format-volume\b|clear-disk\b|initialize-disk\b|remove-partition\b)/i,
  /\bdd\b[^\n;|&]*\bof=\/dev\//i,
  /\b(shutdown|reboot|halt|poweroff|stop-computer|restart-computer)\b/i,
  /\breg(\.exe)?\s+delete\b/i,
  /\bremove-item\b[^\n;|&]*\bhk(lm|cu|cr|u|cc):/i,
  /\b(bcdedit|vssadmin\s+delete|wmic\s+shadowcopy\s+delete|cipher\s+\/w|sc(\.exe)?\s+delete)\b/i,
  /\bchmod\s+-R\b[^\n;|&]*\s\/(\s|$)/i,
  /\bchown\s+-R\b[^\n;|&]*\s\/(\s|$)/i,
  /\b(drop\s+(database|schema|table)|truncate\s+table)\b/i,
  /\b(npm|pnpm|yarn|cargo)\s+publish\b/i,
  /--no-preserve-root\b/i,
  /:\(\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;\s*:/
]

const DELETE_COMMANDS = new Set(['rm', 'rmdir', 'rd', 'del', 'erase', 'remove-item', 'ri', 'find'])

/** Split on ; && || | and newlines (quotes are ignored; this only has to be conservative). */
function segments(command: string): string[] {
  return command.split(/\r?\n|;|&&|\|\||\|/).map((s) => s.trim()).filter(Boolean)
}

/** Whitespace tokenizer that honours single and double quotes. */
function tokenize(segment: string): string[] {
  const out: string[] = []
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g
  for (const m of segment.matchAll(re)) out.push(m[1] ?? m[2] ?? m[3])
  return out
}

function commandName(token: string | undefined): string {
  return (token ?? '').toLowerCase().replace(/\.(exe|cmd|bat|com)$/, '').replace(/^.*[\\/]/, '')
}

function isRecursiveDelete(name: string, args: string[]): boolean {
  if (name === 'find') return args.some((a) => a.toLowerCase() === '-delete')
  if (name === 'rm') {
    // rm -rf / -Rf / --recursive, or PowerShell's rm alias with -Recurse
    return args.some((a) => a === '--recursive' || /^-rec/i.test(a) || (/^-[a-zA-Z]{1,4}$/.test(a) && /r/i.test(a)))
  }
  // rmdir /s, rd /s, del /s in cmd; Remove-Item -Recurse (and its aliases) in PowerShell
  return args.some((a) => a.toLowerCase() === '/s' || /^-r/i.test(a))
}

/** A delete target that is a drive or filesystem root, the home folder, a workspace root, or an expansion we cannot see. */
function isCriticalTarget(arg: string, cwd: string, ctx: ToolContext): boolean {
  const a = arg.trim()
  if (!a || a.startsWith('-')) return false
  if (IS_WIN && /^\/[a-z]$/i.test(a)) return false // cmd switches such as /s /q /f
  if (/[$%`]/.test(a) || a.startsWith('~')) return true
  if (/^[a-z]:$/i.test(a)) return true
  const target = path.resolve(cwd, a.replace(/\*+$/, '') || '.')
  if (path.dirname(target) === target) return true
  if (isInside(os.homedir(), target)) return true
  if (ctx.folders.some((f) => isInside(f, target))) return true
  return samePath(target, ctx.scratchpadDir)
}

function hasCriticalDelete(command: string, cwd: string, ctx: ToolContext): boolean {
  for (const seg of segments(command)) {
    let tokens = tokenize(seg)
    if (commandName(tokens[0]) === 'sudo') tokens = tokens.slice(1)
    const name = commandName(tokens[0])
    if (!DELETE_COMMANDS.has(name)) continue
    const args = tokens.slice(1)
    if (!isRecursiveDelete(name, args)) continue
    const targets = name === 'find' ? args.slice(0, 1) : args
    if (targets.some((t) => isCriticalTarget(t, cwd, ctx))) return true
  }
  return false
}

export function isDangerousCommand(command: string, cwd: string, ctx: ToolContext): boolean {
  return ALWAYS_ASK.some((re) => re.test(command)) || hasCriticalDelete(command, cwd, ctx)
}

// Commands that only read, auto-approved in every mode when they are simple
// (no chaining, redirection, substitution or variables) and every path they
// mention is inside the chat's folders.

const READ_ONLY = new Set([
  'ls', 'dir', 'pwd', 'cat', 'type', 'head', 'tail', 'wc', 'which', 'where', 'whoami', 'hostname', 'echo', 'tree',
  'stat', 'du', 'df', 'file', 'basename', 'dirname', 'realpath', 'readlink', 'grep', 'egrep', 'fgrep', 'findstr',
  'diff', 'cmp', 'uname', 'id', 'nproc', 'arch',
  'gci', 'get-childitem', 'gc', 'get-content', 'gl', 'get-location', 'gi', 'get-item', 'test-path', 'resolve-path',
  'rvpa', 'select-string', 'sls', 'get-command', 'gcm', 'get-date', 'get-filehash', 'measure-object'
])

const VERSION_TOOLS = new Set([
  'node', 'npm', 'npx', 'pnpm', 'yarn', 'bun', 'deno', 'python', 'python3', 'py', 'pip', 'pip3', 'go', 'rustc',
  'cargo', 'java', 'javac', 'dotnet', 'git', 'tsc', 'ruby', 'gem', 'php', 'composer', 'gcc', 'g++', 'clang',
  'cmake', 'make', 'pwsh', 'powershell', 'code', 'gh', 'docker', 'kubectl', 'uv', 'poetry'
])

const GIT_READ = new Set([
  'status', 'diff', 'log', 'show', 'rev-parse', 'ls-files', 'ls-tree', 'blame', 'describe', 'shortlog', 'cat-file',
  'branch', 'tag', 'remote', 'stash', 'config', 'reflog', 'merge-base', 'name-rev', 'count-objects', 'grep'
])
const GIT_BRANCH_SAFE = new Set(['-a', '--all', '-r', '--remotes', '-v', '-vv', '--verbose', '--list', '-l', '--show-current', '--merged', '--no-merged', '--contains', '--no-color', '--color'])
const GIT_BAD_FLAG = /^(--output|--ext-diff|--exec|--upload-pack|--receive-pack|--config-env|-c$|--open-files-in-pager|-O)/

function gitReadOnly(args: string[]): boolean {
  const [sub, ...rest] = args
  if (!sub || !GIT_READ.has(sub.toLowerCase())) return false
  if (rest.some((a) => GIT_BAD_FLAG.test(a))) return false
  switch (sub.toLowerCase()) {
    case 'branch':
      return rest.every((a) => GIT_BRANCH_SAFE.has(a))
    case 'tag':
      return rest.length === 0 || rest[0] === '-l' || rest[0] === '--list'
    case 'remote':
      return rest.length === 0 || (rest.length === 1 && (rest[0] === '-v' || rest[0] === '--verbose'))
    case 'stash':
      return rest[0] === 'list' || rest[0] === 'show'
    case 'config':
      return rest.some((a) => ['--get', '--get-all', '--get-regexp', '--list', '-l'].includes(a)) &&
        !rest.some((a) => ['--add', '--unset', '--unset-all', '--replace-all', '--edit', '-e', '--rename-section', '--remove-section'].includes(a))
    default:
      return true
  }
}

/** A folder that holds Prism's data folder: a recursive read from there would reach other chats and keys. */
function containsAppData(dir: string): boolean {
  const data = appDataRoot()
  return !!data && isInside(data, dir)
}

async function argsStayInside(args: string[], cwd: string, ctx: ToolContext): Promise<boolean> {
  for (const arg of args) {
    // shells expand ~ to the home folder, which the path check below would miss
    if (arg.startsWith('~') || /[=:]~/.test(arg)) return false
    let value = arg
    if (arg.startsWith('-')) {
      const eq = arg.search(/[=:]/)
      if (eq === -1) continue
      value = arg.slice(eq + 1)
      if (!/[\\/.~]/.test(value)) continue
    }
    // check the literal folder a glob starts from
    const literal = value.split(/[*?[]/)[0]
    const candidate = literal.length < value.length ? path.dirname(`${literal}x`) : literal
    try {
      const resolved = await resolvePath(path.resolve(cwd, candidate || '.'), ctx, 'read')
      if (containsAppData(resolved)) return false
    } catch {
      return false
    }
  }
  return true
}

/**
 * What kind of provably harmless command this is, or null. 'version' probes
 * run in an empty folder and 'git' reads run with hardened config (see run()),
 * because both programs read executable settings from where they run.
 */
type ReadOnlyKind = 'version' | 'git' | 'other'

async function readOnlyKind(command: string, cwd: string, ctx: ToolContext): Promise<ReadOnlyKind | null> {
  if (IS_WIN && ctx.shell === 'cmd') return null // cmd.exe runs programs from the current folder first
  if (/[;&|<>`$(){}\r\n\u2028\u2029]/.test(command)) return null
  if (/(^|\s)(\\\\|\/\/)/.test(command)) return null // UNC paths would send credentials to another machine
  const tokens = tokenize(command.trim())
  if (!tokens.length) return null
  const name = commandName(tokens[0])
  const args = tokens.slice(1)
  if (tokens[0].includes('/') || tokens[0].includes('\\')) return null

  if (VERSION_TOOLS.has(name) && args.length === 1 && ['--version', '-v', '-V', 'version', '-version'].includes(args[0])) {
    return 'version'
  }
  // rg, grep -r, ls -R and git status started above Prism's data folder would read other chats
  if (containsAppData(cwd)) return null
  if (name === 'git') return gitReadOnly(args) && (await argsStayInside(args.slice(1), cwd, ctx)) ? 'git' : null
  if (name === 'npm' && ['ls', 'list'].includes(args[0] ?? '')) return (await argsStayInside(args.slice(1), cwd, ctx)) ? 'other' : null
  if ((name === 'pip' || name === 'pip3') && ['list', 'show', 'freeze'].includes(args[0] ?? '')) return 'other'
  if (name === 'rg') return !args.some((a) => a.startsWith('--pre')) && (await argsStayInside(args, cwd, ctx)) ? 'other' : null
  if (!READ_ONLY.has(name)) return null
  return (await argsStayInside(args, cwd, ctx)) ? 'other' : null
}

/**
 * The kind of a command that runs without approval, or null. Nothing does in
 * the scratchpad: the model writes there freely, so it could plant config
 * (.git/config, .yarnrc, rust-toolchain) that a "read-only" program executes.
 */
async function autoApprovedKind(command: string, where: WorkingFolder, ctx: ToolContext): Promise<ReadOnlyKind | null> {
  if (where.inScratchpad) return null
  return readOnlyKind(command, where.cwd, ctx)
}

/** An empty folder only Prism writes to (stray files are cleared first). */
async function emptyDir(name: string): Promise<string> {
  const dir = paths.emptyDir(name)
  await fs.mkdir(dir, { recursive: true })
  const leftovers = await fs.readdir(dir).catch(() => [] as string[])
  await Promise.all(leftovers.map((e) => fs.rm(path.join(dir, e), { recursive: true, force: true }).catch(() => {})))
  return dir
}

/**
 * Config for git reads that run without approval. A repository's config can
 * name programs git runs on read commands (core.fsmonitor, hooks), and in
 * auto-edit mode the model can write a bare repository layout (HEAD, config,
 * objects, refs) that git would discover in a subfolder. These overrides have
 * the highest precedence. The system config is still read: it belongs to the
 * machine's administrator and sets things like core.autocrlf.
 */
async function gitReadEnv(): Promise<Record<string, string>> {
  const pairs: [string, string][] = [
    ['core.fsmonitor', 'false'],
    ['core.hooksPath', await emptyDir('git-hooks')],
    ['core.pager', 'cat'],
    ['safe.bareRepository', 'explicit']
  ]
  const env: Record<string, string> = { GIT_CONFIG_COUNT: String(pairs.length) }
  pairs.forEach(([k, v], i) => {
    env[`GIT_CONFIG_KEY_${i}`] = k
    env[`GIT_CONFIG_VALUE_${i}`] = v
  })
  return env
}

// The tool

interface WorkingFolder {
  cwd: string
  inScratchpad: boolean
}

async function resolveCwd(raw: string | undefined, ctx: ToolContext): Promise<WorkingFolder> {
  const roots = await allowedRoots(ctx)
  let cwd: string
  if (raw) {
    cwd = await resolvePath(raw, ctx, 'read')
    if (!roots.workspace.some((r) => isInside(cwd, r)) && !isInside(cwd, roots.scratchpad)) {
      throw new ToolError('cwd must be inside a workspace folder or the scratchpad.')
    }
  } else {
    cwd = ctx.folders[0] ?? ctx.scratchpadDir
  }
  try {
    if (!(await fs.stat(cwd)).isDirectory()) throw new ToolError(`cwd ${cwd} is a file, not a folder.`)
  } catch (err) {
    if (err instanceof ToolError) throw err
    throw new ToolError(fsErrorMessage(err, cwd))
  }
  return { cwd, inScratchpad: isInside(cwd, roots.scratchpad) || isInside(cwd, ctx.scratchpadDir) }
}

async function spill(ctx: ToolContext, command: string, cwd: string, log: string): Promise<string | null> {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  const name = `cmd-${stamp}-${Math.random().toString(36).slice(2, 6)}.log`
  const file = path.join(ctx.scratchpadDir, '.tool-output', name)
  try {
    await fs.mkdir(path.dirname(file), { recursive: true })
    await fs.writeFile(file, `$ ${command}\n# cwd: ${cwd}\n\n${log}`, 'utf8')
    ctx.scratchpadChanged()
    return `.tool-output/${name}`
  } catch {
    return null
  }
}

export const runCommandTool: Tool<CommandInput> = {
  spec: {
    name: 'run_command',
    description:
      'Run a shell command and return its exit code and output (stdout and stderr merged). On Windows this is ' +
      'PowerShell unless the user chose another shell; elsewhere the user\'s login shell. The user usually has to ' +
      'approve it. Prefer read_file, grep, glob, list_dir and edit_file over cat, grep, ls, sed or echo. The command ' +
      'must finish on its own: no watch modes, servers or prompts (stdin is closed). cd and environment variables do ' +
      'not persist between calls. Output over 30,000 characters is shortened and the full log is saved to your ' +
      'scratchpad under .tool-output/.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        command: { type: 'string', description: 'The command line to run.' },
        cwd: {
          type: 'string',
          description: 'Working folder inside a workspace folder or the scratchpad. Default: the primary workspace folder.'
        },
        timeout_sec: {
          type: 'integer',
          minimum: 1,
          maximum: MAX_TIMEOUT_SEC,
          description:
            'Kill the command after this many seconds. Default and maximum: the user\'s command time limit (usually 120). ' +
            'Something the command leaves running in the background is stopped at the same limit.'
        }
      },
      required: ['command']
    }
  },
  permission: 'execute',

  describe: (input) => `Run ${clip(String(input.command ?? '').replace(/\s+/g, ' ').trim(), 80)}`,

  validate(input) {
    const command = requireString(input, 'command')
    if (!command.trim()) throw new ToolError('command is empty.')
    if (command.length > MAX_COMMAND_CHARS) {
      throw new ToolError(`command is longer than ${MAX_COMMAND_CHARS} characters. Write a script to your scratchpad and run that.`)
    }
    return {
      command,
      cwd: optionalString(input, 'cwd'),
      timeout_sec: optionalInt(input, 'timeout_sec', 1, MAX_TIMEOUT_SEC)
    }
  },

  async checkPermission(input, ctx) {
    const where = await resolveCwd(input.cwd, ctx)
    if (isDangerousCommand(input.command, where.cwd, ctx)) return 'ask'
    if (await autoApprovedKind(input.command, where, ctx)) return 'allow'
    return null
  },

  async run(input, ctx) {
    const where = await resolveCwd(input.cwd, ctx)
    const { cwd } = where
    // the user's limit is a ceiling the model cannot raise
    const limitSec = Math.min(MAX_TIMEOUT_SEC, Math.max(1, ctx.commandTimeoutSec || 120))
    const timeoutSec = Math.min(input.timeout_sec ?? limitSec, limitSec)
    if (ctx.signal.aborted) return { output: 'Interrupted by user before the command started.', isError: true }

    // Commands that run without approval are kept from project config that names programs to run.
    const kind = await autoApprovedKind(input.command, where, ctx)
    const runIn = kind === 'version' ? await emptyDir('probe') : cwd
    const env = kind === 'git' ? { ...childEnv(), ...(await gitReadEnv()) } : childEnv()

    const plan = await planShell(ctx.shell || 'auto', input.command)
    const started = Date.now()
    let log = ''
    let logDropped = 0
    let stdout = ''
    let stderr = ''
    let lastProgress = 0
    let progressTimer: NodeJS.Timeout | null = null

    const child = spawn(plan.file, plan.args, {
      cwd: runIn,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      windowsVerbatimArguments: plan.verbatim,
      detached: !IS_WIN
    })
    const tree: Tree = { pid: child.pid ?? 0, started }

    const sendProgress = (): void => {
      progressTimer = null
      lastProgress = Date.now()
      ctx.progress(cleanOutput(log.slice(-PROGRESS_CHARS * 2)).slice(-PROGRESS_CHARS))
    }
    const append = (text: string, which: 'out' | 'err'): void => {
      if (!text) return
      log += text
      if (log.length > MAX_LOG_CHARS) {
        logDropped += log.length - MAX_LOG_CHARS
        log = log.slice(-MAX_LOG_CHARS)
      }
      if (which === 'out') stdout = (stdout + text).slice(-DISPLAY_CHARS * 2)
      else stderr = (stderr + text).slice(-DISPLAY_CHARS * 2)
      if (!progressTimer) {
        progressTimer = setTimeout(sendProgress, Math.max(0, PROGRESS_EVERY_MS - (Date.now() - lastProgress)))
      }
    }
    const outDecoder = new StringDecoder('utf8')
    const errDecoder = new StringDecoder('utf8')
    child.stdout?.on('data', (b: Buffer) => append(outDecoder.write(b), 'out'))
    child.stderr?.on('data', (b: Buffer) => append(errDecoder.write(b), 'err'))

    let reason: 'timeout' | 'aborted' | null = null
    type Ended = { code: number | null; error?: string; detached?: boolean }
    let finish: (r: Ended) => void = () => {}
    const ended = new Promise<Ended>((resolve) => {
      let done = false
      finish = (r) => {
        if (done) return
        done = true
        resolve(r)
      }
    })
    const abandonPipes = (code: number | null): void => {
      child.stdout?.destroy()
      child.stderr?.destroy()
      finish({ code, detached: true })
    }

    // true once this call has returned its result
    let settled = false
    const disarm = (): void => {
      clearTimeout(timer)
      ctx.signal.removeEventListener('abort', onAbort)
      lingering.delete(tree)
    }
    const stop = (why: 'timeout' | 'aborted'): void => {
      if (reason) return
      reason = why
      void killTree(tree, child)
      // the call already returned: this only ends what the command left running
      if (settled) return disarm()
      // if the tree refuses to die, stop waiting anyway
      setTimeout(() => abandonPipes(null), 5000).unref()
    }
    const timer = setTimeout(() => stop('timeout'), timeoutSec * 1000)
    const onAbort = (): void => stop('aborted')
    ctx.signal.addEventListener('abort', onAbort)

    child.on('error', (err) => finish({ code: null, error: err.message }))
    child.on('close', (code) => finish({ code }))
    child.on('exit', (code) => {
      tree.exited = Date.now()
      // A background process started by the command can hold the pipes open
      // forever; stop waiting for it shortly after the shell itself exits.
      setTimeout(() => abandonPipes(code), 1500).unref()
    })
    const result = await ended
    const why = reason
    settled = true
    // Something still runs in the background: the timeout and the stop button stay armed for it.
    if (result.detached && !why && !result.error) lingering.add(tree)
    else disarm()

    append(outDecoder.end(), 'out')
    append(errDecoder.end(), 'err')
    if (progressTimer) clearTimeout(progressTimer)

    if (result.error) {
      const shellName = path.basename(plan.file)
      throw new ToolError(`Could not start ${shellName}: ${result.error}`)
    }

    const seconds = ((Date.now() - started) / 1000).toFixed(1)
    const full = cleanOutput(log)
    const display = {
      kind: 'command' as const,
      command: input.command,
      cwd,
      exitCode: why ? null : result.code,
      stdout: cleanOutput(stdout).slice(-DISPLAY_CHARS),
      stderr: cleanOutput(stderr).slice(-DISPLAY_CHARS)
    }

    let body = full.trim() ? full.replace(/\s+$/, '') : '(no output)'
    if (full.length > INLINE_CHARS || logDropped) {
      const saved = await spill(ctx, input.command, cwd, full)
      body = headTail(body, INLINE_CHARS)
      const size = (full.length + logDropped).toLocaleString('en-US')
      const kept = logDropped ? 'the last 8 MB of it' : 'all of it'
      body += saved
        ? `\n\n(Output was ${size} characters; ${kept} is saved at ${path.join(ctx.scratchpadDir, saved)}. ` +
          'Page through it with read_file and offset, or search it with grep.)'
        : `\n\n(Output was ${size} characters and has been shortened.)`
    }

    if (why === 'timeout') {
      return { output: `${body}\n\nCommand timed out after ${timeoutSec} s and was killed.`, isError: true, display }
    }
    if (why === 'aborted') return { output: `${body}\n\nInterrupted by user.`, isError: true, display }

    const code = result.code
    const benign = code === 1 && BENIGN_EXIT_1.test(input.command)
    const head = `Exit code ${code ?? 'unknown'} (${seconds} s)${benign ? ', which for this command means no match or a difference, not an error' : ''}`
    const notes: string[] = []
    if (result.detached) {
      notes.push(
        `(A background process kept running after the command exited. Its later output is not captured, and it is stopped after ${timeoutSec} s.)`
      )
    }
    if (kind === 'version') {
      notes.push('(Ran in an empty folder, so versions pinned by the project, such as .nvmrc or rust-toolchain, were not applied.)')
    }
    const tail = notes.length ? `\n${notes.join('\n')}` : ''
    return { output: `${head}\n${body}${tail}`, isError: code !== 0 && !benign, display }
  }
}
