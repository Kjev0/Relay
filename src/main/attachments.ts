import { randomUUID } from 'node:crypto'
import { constants as fsConstants, promises as fs } from 'node:fs'
import { extname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import type { Attachment, ID } from '@shared/types'
import { paths } from './paths'

// Files the user attached to a chat are copied into paths.attachmentsDir(chatId)
// so the conversation keeps working when the original moves or changes. Chat
// JSON only stores references to these copies, never the bytes.

export const MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024
const MAX_PREVIEW_BYTES = 8 * 1024 * 1024
const SNIFF_BYTES = 8192
const MAX_NAME_LENGTH = 120

const CASE_INSENSITIVE = process.platform === 'win32' || process.platform === 'darwin'
const WIN_RESERVED = /^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(\..*)?$/i
const MEDIA_TYPE_RE = /^[a-z0-9][a-z0-9!#$&^_.+-]{0,126}\/[a-z0-9][a-z0-9!#$&^_.+-]{0,126}$/i

type Kind = Attachment['kind']

const IMAGE_TYPES: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp'
}

// Text formats where text/plain would throw away useful information.
const TEXT_TYPES: Record<string, string> = {
  '.md': 'text/markdown',
  '.markdown': 'text/markdown',
  '.html': 'text/html',
  '.htm': 'text/html',
  '.css': 'text/css',
  '.csv': 'text/csv',
  '.tsv': 'text/tab-separated-values',
  '.js': 'text/javascript',
  '.mjs': 'text/javascript',
  '.cjs': 'text/javascript',
  '.json': 'application/json',
  '.xml': 'application/xml',
  '.svg': 'image/svg+xml',
  '.yaml': 'application/yaml',
  '.yml': 'application/yaml',
  '.toml': 'application/toml'
}

const EXTENSION_FOR_TYPE: Record<string, string> = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/gif': '.gif',
  'image/webp': '.webp',
  'application/pdf': '.pdf',
  'text/plain': '.txt',
  'text/markdown': '.md',
  'text/html': '.html',
  'text/csv': '.csv',
  'application/json': '.json'
}

/** Media type from magic bytes, for the formats models accept as images or documents. */
function sniffMediaType(b: Uint8Array): string | null {
  const at = (offset: number, sig: number[]) =>
    b.length >= offset + sig.length && sig.every((v, i) => b[offset + i] === v)
  if (at(0, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return 'image/png'
  if (at(0, [0xff, 0xd8, 0xff])) return 'image/jpeg'
  if (at(0, [0x47, 0x49, 0x46, 0x38])) return 'image/gif'
  if (at(0, [0x52, 0x49, 0x46, 0x46]) && at(8, [0x57, 0x45, 0x42, 0x50])) return 'image/webp'
  if (at(0, [0x25, 0x50, 0x44, 0x46, 0x2d])) return 'application/pdf'
  return null
}

const PDF_MAGIC = [0x25, 0x50, 0x44, 0x46, 0x2d] // %PDF-

/** PDF readers accept the header anywhere in the first 1024 bytes, so a strict offset-0 check would reject valid files. */
export function hasPdfHeader(b: Uint8Array): boolean {
  const last = Math.min(b.length, 1024) - PDF_MAGIC.length
  for (let i = 0; i <= last; i++) {
    if (PDF_MAGIC.every((v, j) => b[i + j] === v)) return true
  }
  return false
}

/**
 * Classify a file from its name and first bytes. An extension only counts when
 * the bytes agree, so a renamed HEIC or a failed download saved as report.pdf
 * (an HTML error page) is not sent to a model as a PNG or a PDF, which the
 * provider would reject on every later turn of the chat.
 */
export function detectKind(name: string, firstBytes: Uint8Array): Kind {
  const ext = extname(name).toLowerCase()
  const head = firstBytes.subarray(0, SNIFF_BYTES)
  const sniffed = sniffMediaType(head)
  if (ext in IMAGE_TYPES) return sniffed?.startsWith('image/') ? 'image' : 'binary'
  if (sniffed === 'application/pdf' || (ext === '.pdf' && hasPdfHeader(head))) return 'pdf'
  if (sniffed) return 'image'
  // Text attachments are inlined as UTF-8, so anything with NUL bytes is binary,
  // whatever its extension says (.ts is also MPEG video, UTF-16 logs decode to noise).
  return head.includes(0) ? 'binary' : 'text'
}

export function mediaTypeFor(name: string, kind: Kind, firstBytes?: Uint8Array): string {
  const ext = extname(name).toLowerCase()
  const sniffed = firstBytes ? sniffMediaType(firstBytes) : null
  switch (kind) {
    case 'image':
      return (sniffed?.startsWith('image/') ? sniffed : IMAGE_TYPES[ext]) ?? 'application/octet-stream'
    case 'pdf':
      return 'application/pdf'
    case 'text':
      return TEXT_TYPES[ext] ?? 'text/plain'
    default:
      return 'application/octet-stream'
  }
}

/** A file name that is valid on every platform and cannot point anywhere else. */
export function safeFileName(name: string, fallback = 'file'): string {
  let base = (String(name ?? '').split(/[\\/]/).pop() ?? '')
    .replace(/[\x00-\x1f\x7f<>:"|?*]/g, '_')
    .trim()
    .replace(/[. ]+$/, '')
  if (!base || base === '.' || base === '..') base = fallback
  if (WIN_RESERVED.test(base)) base = `_${base}`
  if (base.length > MAX_NAME_LENGTH) {
    // shorten the stem, keep the extension so the type stays recognizable
    const ext = extname(base).slice(0, 20)
    base = base.slice(0, MAX_NAME_LENGTH - ext.length).replace(/[. ]+$/, '') + ext
  }
  return base
}

export function pathKey(p: string): string {
  return CASE_INSENSITIVE ? p.toLowerCase() : p
}

/** True when `child` is `parent` or inside it. Does not misread a folder named "..foo". */
export function isInside(child: string, parent: string): boolean {
  const rel = relative(pathKey(resolve(parent)), pathKey(resolve(child)))
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
}

function attachmentsRoot(): string {
  return join(paths.root, 'attachments')
}

function formatMB(bytes: number): string {
  return `${(bytes / 1024 / 1024).toFixed(2)} MB`
}

async function readHead(file: string): Promise<Buffer> {
  const fh = await fs.open(file, 'r')
  try {
    const buf = Buffer.alloc(SNIFF_BYTES)
    const { bytesRead } = await fh.read(buf, 0, SNIFF_BYTES, 0)
    return buf.subarray(0, bytesRead)
  } finally {
    await fh.close()
  }
}

/**
 * Create a new file in `dir` named `name`, or "name (2).ext" and so on when
 * that is taken. `create` must fail with EEXIST instead of overwriting.
 */
async function createUnique(dir: string, name: string, create: (dest: string) => Promise<void>): Promise<string> {
  await fs.mkdir(dir, { recursive: true })
  const ext = extname(name)
  const stem = name.slice(0, name.length - ext.length) || 'file'
  for (let n = 1; n <= 200; n++) {
    const dest = join(dir, n === 1 ? name : `${stem} (${n})${ext}`)
    try {
      await create(dest)
      return dest
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'EEXIST') continue
      // don't leave a half-written copy behind
      await fs.rm(dest, { force: true }).catch(() => {})
      throw err
    }
  }
  const dest = join(dir, `${randomUUID()}${ext}`)
  await create(dest)
  return dest
}

/** Copy a file from disk into the chat's attachment store. */
export async function copyIntoStore(chatId: ID, srcPath: string): Promise<Attachment> {
  if (typeof srcPath !== 'string' || !srcPath || srcPath.includes('\0') || !isAbsolute(srcPath)) {
    throw new Error('Invalid file path')
  }
  const src = resolve(srcPath)
  const name = src.split(/[\\/]/).pop() || 'file'
  let size: number
  try {
    const st = await fs.stat(src)
    if (st.isDirectory()) throw new Error(`${name} is a folder. Use the folder button to let the AI work in it.`)
    if (!st.isFile()) throw new Error(`${name} is not a regular file`)
    size = st.size
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') throw new Error(`File not found: ${src}`)
    throw err
  }
  if (size > MAX_ATTACHMENT_BYTES) {
    throw new Error(`${name} is ${formatMB(size)}. Attachments can be at most 25 MB.`)
  }

  const head = await readHead(src)
  const kind = detectKind(name, head)
  const dest = await createUnique(paths.attachmentsDir(chatId), safeFileName(name), (d) =>
    fs.copyFile(src, d, fsConstants.COPYFILE_EXCL)
  )
  return {
    id: randomUUID(),
    name,
    path: dest,
    originalPath: src,
    mediaType: mediaTypeFor(name, kind, head),
    size,
    kind,
    addedAt: Date.now()
  }
}

/** Store pasted or dropped bytes (base64, optionally a full data: URL) as an attachment. */
export async function writeDataIntoStore(chatId: ID, name: string, mediaType: string, base64: string): Promise<Attachment> {
  if (typeof base64 !== 'string') throw new Error('Invalid attachment data')
  const comma = base64.startsWith('data:') ? base64.indexOf(',') : -1
  const payload = comma >= 0 ? base64.slice(comma + 1) : base64
  // reject before decoding so a huge paste never allocates its full size
  if (Math.floor((payload.length * 3) / 4) > MAX_ATTACHMENT_BYTES + 3) {
    throw new Error('Pasted data is larger than 25 MB')
  }
  const data = Buffer.from(payload, 'base64')
  if (data.length === 0) throw new Error('The pasted data is empty')
  if (data.length > MAX_ATTACHMENT_BYTES) throw new Error('Pasted data is larger than 25 MB')

  const head = data.subarray(0, SNIFF_BYTES)
  const given = typeof mediaType === 'string' && MEDIA_TYPE_RE.test(mediaType) ? mediaType.toLowerCase() : ''
  // image and PDF types are only believed when the bytes agree
  const provable = given.startsWith('image/') || given === 'application/pdf'
  let fileName = safeFileName(typeof name === 'string' ? name : '', 'pasted')
  // clipboard images often arrive without a usable name; give the stored copy a real extension
  if (!extname(fileName)) {
    const proven = sniffMediaType(head) ?? (given === 'application/pdf' && hasPdfHeader(head) ? given : provable ? '' : given)
    const ext = EXTENSION_FOR_TYPE[proven]
    if (ext) fileName += ext
  }
  const kind = detectKind(fileName, head)
  const type =
    kind === 'image' || kind === 'pdf' ? mediaTypeFor(fileName, kind, head) : (provable ? '' : given) || mediaTypeFor(fileName, kind)

  const dest = await createUnique(paths.attachmentsDir(chatId), fileName, (d) => fs.writeFile(d, data, { flag: 'wx' }))
  return {
    id: randomUUID(),
    name: fileName,
    path: dest,
    mediaType: type,
    size: data.length,
    kind,
    addedAt: Date.now()
  }
}

/** data: URL for an image thumbnail, or null for other kinds, big files and missing copies. */
export async function previewDataUrl(att: Attachment): Promise<string | null> {
  if (att.kind !== 'image' || typeof att.path !== 'string') return null
  // chat files are plain JSON on disk; only ever read from our own store
  if (!isInside(att.path, attachmentsRoot())) return null
  try {
    const st = await fs.stat(att.path)
    if (!st.isFile() || st.size > MAX_PREVIEW_BYTES) return null
    const data = await fs.readFile(att.path)
    const type = sniffMediaType(data)
    if (!type?.startsWith('image/')) return null
    return `data:${type};base64,${data.toString('base64')}`
  } catch {
    return null
  }
}

/** Delete one stored copy. Paths outside the chat's own store are left alone. */
export async function removeStoredCopy(chatId: ID, att: Attachment): Promise<void> {
  if (typeof att.path !== 'string' || !isInside(att.path, paths.attachmentsDir(chatId))) return
  await fs.rm(att.path, { force: true, maxRetries: 3, retryDelay: 50 })
}

/** Delete every stored copy of a chat. */
export async function removeStore(chatId: ID): Promise<void> {
  await fs.rm(paths.attachmentsDir(chatId), { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
}
