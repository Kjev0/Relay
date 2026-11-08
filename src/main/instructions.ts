import { shell } from 'electron'
import { promises as fs, watch, type FSWatcher } from 'node:fs'
import path from 'node:path'
import { MAX_INSTRUCTIONS_CHARS, type InstructionsInfo } from '@shared/types'
import { paths } from './paths'
import { settingsStore } from './settings'
import { writeFileAtomic } from './tools/util'
import { Emitter } from './util/emitter'

// Custom instructions live in userData/instructions.md instead of settings.json:
// they can be thousands of lines, and every settings change is broadcast to the
// renderer, so keeping them separate keeps those updates small. A plain file also
// means they can be edited in any editor; the folder is watched so such edits
// show up in Relay right away.

let text = ''
let updatedAt = 0
let watcher: FSWatcher | undefined
let reloadTimer: NodeJS.Timeout | undefined
const events = new Emitter<InstructionsInfo>()

function normalize(raw: string): string {
  return raw.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n')
}

function info(): InstructionsInfo {
  return { text, path: paths.instructions, updatedAt }
}

/** Re-read the file. Returns true when the text changed. */
async function readFromDisk(): Promise<boolean> {
  let next = ''
  let mtime = 0
  try {
    const [raw, st] = await Promise.all([fs.readFile(paths.instructions, 'utf8'), fs.stat(paths.instructions)])
    next = normalize(raw)
    mtime = st.mtimeMs
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      // locked or unreadable right now: keep what we have rather than blanking it
      console.error('[instructions] could not read instructions.md', err)
      return false
    }
  }
  const changed = next !== text
  text = next
  updatedAt = mtime
  return changed
}

async function ensureFile(): Promise<void> {
  try {
    await fs.access(paths.instructions)
  } catch {
    await writeFileAtomic(paths.instructions, '')
    updatedAt = Date.now()
  }
}

function startWatching(): void {
  if (watcher) return
  const file = path.basename(paths.instructions)
  try {
    watcher = watch(paths.root, (_event, name) => {
      // editors save through temp files and renames; any event naming the file (or none) triggers a re-read
      if (name && name.toString() !== file) return
      if (reloadTimer) clearTimeout(reloadTimer)
      reloadTimer = setTimeout(() => {
        void readFromDisk().then((changed) => changed && events.emit(info()))
      }, 150)
    })
    watcher.on('error', () => {
      watcher?.close()
      watcher = undefined
    })
  } catch (err) {
    console.error('[instructions] cannot watch the data folder; outside edits show up after a restart', err)
  }
}

export const instructionStore = {
  async load(): Promise<void> {
    const existed = await fs.access(paths.instructions).then(
      () => true,
      () => false
    )
    await readFromDisk()

    // move instructions from older settings.json into the file once
    const legacy = settingsStore.get().agent.customInstructions ?? ''
    if (legacy.trim()) {
      if (!existed) await this.set(legacy)
      settingsStore.update({ agent: { customInstructions: '' } })
    }
    startWatching()
  },

  get(): InstructionsInfo {
    return info()
  },

  /** The text sent to the model. */
  text(): string {
    return text
  },

  async set(raw: string): Promise<InstructionsInfo> {
    if (typeof raw !== 'string') throw new Error('Instructions must be text.')
    const next = normalize(raw)
    if (next.length > MAX_INSTRUCTIONS_CHARS) {
      throw new Error(
        `Custom instructions are limited to ${MAX_INSTRUCTIONS_CHARS.toLocaleString('en-US')} characters. ` +
          `This text has ${next.length.toLocaleString('en-US')}.`
      )
    }
    await writeFileAtomic(paths.instructions, next)
    text = next
    updatedAt = await fs.stat(paths.instructions).then(
      (st) => st.mtimeMs,
      () => Date.now()
    )
    events.emit(info())
    return info()
  },

  async openInEditor(): Promise<void> {
    await ensureFile()
    const error = await shell.openPath(paths.instructions)
    if (error) throw new Error(`Could not open instructions.md: ${error}`)
  },

  async reveal(): Promise<void> {
    await ensureFile()
    shell.showItemInFolder(paths.instructions)
  },

  onChanged(cb: (info: InstructionsInfo) => void) {
    return events.on(cb)
  },

  close(): void {
    watcher?.close()
    watcher = undefined
  }
}
