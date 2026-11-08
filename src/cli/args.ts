// Argument parsing for the CLI. Hand-rolled so `prism --flag=value` and
// `prism --flag value` both work and nothing pulls in a dependency.

import type { PermissionMode } from '@shared/types'

export interface CliOptions {
  /** One-shot prompt. Everything after `--` also lands here. */
  prompt?: string
  /** Print the reply and exit instead of opening the prompt. */
  print: boolean
  model?: string
  provider?: string
  folders: string[]
  mode?: PermissionMode
  /** Replaces the built-in system prompt for this session only. */
  systemPromptFile?: string
  /** Appends to the built-in system prompt for this session only. */
  appendPromptFile?: string
  resume?: string
  continueLast: boolean
  showReasoning: boolean
  noColor: boolean
  listProviders: boolean
  listModels: boolean
  listChats: boolean
  maxSteps?: number
  help: boolean
  version: boolean
}

const MODES: PermissionMode[] = ['ask', 'auto-edit', 'read-only', 'yolo']

export const USAGE = `prism — the Prism agent loop in a terminal

Usage
  prism                       start an interactive session
  prism -p "fix the build"    one prompt, print the reply, exit
  prism "fix the build"       same, prompt given as an argument

Options
  -p, --print                 one-shot: send the prompt, print, exit
  -m, --model <id>            model id (default: the provider's Opus, else settings)
      --provider <name|id>    provider by name or id (default: settings default)
  -f, --folder <dir>          workspace folder (repeatable)
      --mode <mode>           ask | auto-edit | read-only | yolo
      --system-prompt <file>  use this file INSTEAD of the built-in prompt
      --append-prompt <file>  append this file to the built-in prompt
  -c, --continue              continue the most recently updated chat
  -r, --resume <chatId>       continue a specific chat
      --max-steps <n>         model steps per turn (default: settings)
      --show-reasoning        print thinking as it streams
      --no-color              plain output
      --list-providers        list configured providers and exit
      --list-models           list the chosen provider's models and exit
      --list-chats            list recent chats and exit
  -h, --help                  this text
  -v, --version               print the version

In the prompt
  /help  /model <id>  /provider <name>  /mode <mode>  /folders  /add <dir>
  /new  /chat <id>  /stop  /exit

Attachments are not supported from the terminal yet; point the agent at a
folder with -f and it reads the files itself.
`

function need(argv: string[], i: number, flag: string): string {
  const value = argv[i + 1]
  if (value === undefined || value.startsWith('-')) throw new Error(`${flag} needs a value.`)
  return value
}

export function parseArgs(argv: string[]): CliOptions {
  const opts: CliOptions = {
    print: false,
    folders: [],
    continueLast: false,
    showReasoning: false,
    noColor: process.env.NO_COLOR !== undefined,
    listProviders: false,
    listModels: false,
    listChats: false,
    help: false,
    version: false
  }
  const positional: string[] = []

  for (let i = 0; i < argv.length; i++) {
    const raw = argv[i]
    if (raw === '--') {
      positional.push(...argv.slice(i + 1))
      break
    }
    // --flag=value
    const eq = raw.startsWith('--') ? raw.indexOf('=') : -1
    const arg = eq === -1 ? raw : raw.slice(0, eq)
    const inline = eq === -1 ? undefined : raw.slice(eq + 1)
    const value = (flag: string): string => inline ?? need(argv, i++, flag)

    switch (arg) {
      case '-p':
      case '--print':
        opts.print = true
        break
      case '-m':
      case '--model':
        opts.model = value(arg)
        break
      case '--provider':
        opts.provider = value(arg)
        break
      case '-f':
      case '--folder':
        opts.folders.push(value(arg))
        break
      case '--mode': {
        const m = value(arg) as PermissionMode
        if (!MODES.includes(m)) throw new Error(`--mode must be one of ${MODES.join(', ')}.`)
        opts.mode = m
        break
      }
      case '--system-prompt':
        opts.systemPromptFile = value(arg)
        break
      case '--append-prompt':
        opts.appendPromptFile = value(arg)
        break
      case '-c':
      case '--continue':
        opts.continueLast = true
        break
      case '-r':
      case '--resume':
        opts.resume = value(arg)
        break
      case '--max-steps':
        opts.maxSteps = Number(value(arg))
        break
      case '--show-reasoning':
        opts.showReasoning = true
        break
      case '--no-color':
        opts.noColor = true
        break
      case '--list-providers':
        opts.listProviders = true
        break
      case '--list-models':
        opts.listModels = true
        break
      case '--list-chats':
        opts.listChats = true
        break
      case '-h':
      case '--help':
        opts.help = true
        break
      case '-v':
      case '--version':
        opts.version = true
        break
      default:
        if (arg.startsWith('-')) throw new Error(`Unknown option ${arg}. Try --help.`)
        positional.push(raw)
    }
  }

  if (positional.length) opts.prompt = positional.join(' ')
  return opts
}