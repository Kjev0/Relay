// Pull the artefact out of a saved tool_use response and write it to disk.
import { readFileSync, writeFileSync, readdirSync, statSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const dir = join(HERE, 'results')
const files = readdirSync(dir)
  .filter((f) => f.startsWith('toolcall-') && f.endsWith('.json'))
  .map((f) => ({ f, t: statSync(join(dir, f)).mtimeMs }))
  .sort((a, b) => b.t - a.t)
if (!files.length) {
  console.log('no toolcall-*.json')
  process.exit(1)
}
const j = JSON.parse(readFileSync(join(dir, files[0].f), 'utf8'))
const tu = (j.content ?? []).find((b) => b.type === 'tool_use')
if (!tu) {
  console.log('no tool_use block in', files[0].f)
  process.exit(1)
}
const content = tu.input?.content ?? ''
console.log('tool:', tu.name, '| path:', tu.input?.file_path, '| bytes:', content.length)
const out = join(HERE, 'out-artifact.cpp')
writeFileSync(out, content)
console.log('wrote', out)
console.log('--- last 500 chars ---')
console.log(content.slice(-500))