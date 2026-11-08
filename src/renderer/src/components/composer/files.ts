// Turning drops and pastes into store actions. Electron gives dropped files a disk path (via the
// preload's webUtils); the browser preview and clipboard images have none, so those are read here
// and sent as base64.

import { api } from '../../lib/bridge'
import { formatBytes } from '../../lib/format'
import { useApp } from '../../store/app'

// Matches MAX_ATTACHMENT_BYTES in src/main/attachments.ts. Checking first avoids pushing a huge
// base64 string over IPC only for main to reject it.
const MAX_BYTES = 25 * 1024 * 1024

export interface Incoming {
  folders: string[]
  /** Files that exist on disk. */
  paths: string[]
  /** Files without a path (browser preview, clipboard data). */
  data: File[]
  /** Folders we could not resolve to a path. */
  skippedFolders: number
}

function emptyIncoming(): Incoming {
  return { folders: [], paths: [], data: [], skippedFolders: 0 }
}

function sort(file: File, isFolder: boolean, out: Incoming): void {
  const path = api.pathForFile(file)
  if (isFolder) {
    if (path) out.folders.push(path)
    else out.skippedFolders++
  } else if (path) out.paths.push(path)
  else out.data.push(file)
}

/** True while a drag carries files from the OS (not text or an element from the page). */
export function dragHasFiles(dt: DataTransfer | null): boolean {
  return !!dt && Array.from(dt.types).includes('Files')
}

/**
 * Sorts a drop into folders, files on disk and in-memory files. Call it synchronously inside the drop
 * handler: the DataTransfer is emptied once the event returns.
 */
export function collectDrop(dt: DataTransfer): Incoming {
  const out = emptyIncoming()
  const items = Array.from(dt.items).filter((i) => i.kind === 'file')
  if (items.length === 0) {
    for (const f of Array.from(dt.files)) sort(f, false, out)
    return out
  }
  for (const item of items) {
    // webkitGetAsEntry is the only way to tell a folder from a file before touching the disk
    const entry = item.webkitGetAsEntry()
    const file = item.getAsFile()
    if (file) sort(file, !!entry?.isDirectory, out)
  }
  return out
}

/** Files from a paste event; empty when the clipboard holds text worth pasting as text. */
export function collectPaste(cd: DataTransfer): Incoming | null {
  const files = Array.from(cd.files)
  if (files.length === 0) return null
  // Office and browsers put a picture of the selection next to the text; the text is what people mean
  if (cd.getData('text/plain').trim()) return null
  const out = emptyIncoming()
  for (const f of files) sort(f, false, out)
  return out
}

/** Adds everything in order. Each store action may create the chat, so they must not run in parallel. */
export async function addIncoming(items: Incoming): Promise<void> {
  const s = useApp.getState()
  if (items.skippedFolders > 0) {
    s.pushNotice({ level: 'warn', text: 'Folders can only be added in the desktop app. Use the folder button instead.' })
  }
  if (items.folders.length) await s.addFolderPaths(items.folders)
  if (items.paths.length) await s.addAttachmentPaths(items.paths)
  for (const file of items.data) await addFileData(file)
}

async function addFileData(file: File): Promise<void> {
  const s = useApp.getState()
  const name = fileName(file)
  if (file.size > MAX_BYTES) {
    s.pushNotice({ level: 'warn', text: `${name} is ${formatBytes(file.size)}. Attachments can be up to 25 MB.` })
    return
  }
  let base64: string
  try {
    base64 = await readBase64(file)
  } catch {
    s.pushNotice({ level: 'error', text: `Could not read ${name}.` })
    return
  }
  await s.addAttachmentData(name, file.type || 'application/octet-stream', base64)
}

const EXT_FOR_TYPE: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/gif': 'gif',
  'image/webp': 'webp'
}

/** Clipboard images arrive as "image.png"; give them a name that tells several apart. */
function fileName(file: File): string {
  if (file.name && !/^image\.\w+$/i.test(file.name)) return file.name
  const d = new Date()
  const pad = (n: number) => String(n).padStart(2, '0')
  const stamp = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`
  return `pasted-${stamp}.${EXT_FOR_TYPE[file.type] ?? 'bin'}`
}

function readBase64(file: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => {
      const url = String(reader.result)
      resolve(url.slice(url.indexOf(',') + 1))
    }
    reader.onerror = () => reject(reader.error ?? new Error('read failed'))
    reader.readAsDataURL(file)
  })
}
