import { promises as fs } from 'node:fs'
import { dirname } from 'node:path'
import { paths } from '../paths'
import type { KeyingTaskLog } from './keying'

let queue: Promise<void> = Promise.resolve()

/** Append one JSON object per task; concurrent collaboration lanes cannot interleave lines. */
export function writeKeyingLog(entry: KeyingTaskLog, file = paths.keyingLog): Promise<void> {
  const next = queue.catch(() => {}).then(async () => {
    await fs.mkdir(dirname(file), { recursive: true })
    await fs.appendFile(file, `${JSON.stringify(entry)}\n`, 'utf8')
  })
  queue = next
  return next
}
