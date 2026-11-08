// Does a harvested artefact actually compile? Run this on any .cpp in the folder.
// usage: node compile-check.mjs <file.cpp>
//
// Extraction is deliberately dumb: find the first #include, find the last line
// that closes a function, keep everything between. No line-by-line filtering —
// that silently eats lines like "template <class T>".
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join, dirname, basename } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const VC = 'C:\\Program Files (x86)\\Microsoft Visual Studio\\2022\\BuildTools\\VC\\Auxiliary\\Build\\vcvars64.bat'

const src = process.argv[2]
if (!src) {
  console.error('usage: node compile-check.mjs <file.cpp>')
  process.exit(1)
}
const path = join(HERE, basename(src))
if (!existsSync(path)) {
  console.error('no such file:', path)
  process.exit(1)
}

const text = readFileSync(path, 'utf8')

// drop fenced markers but keep every code line
let body = text
  .split('\n')
  .filter((l) => !l.trim().startsWith('```'))
  .join('\n')

// start at the first preprocessor directive
const start = body.search(/^\s*#\s*(include|define|pragma)/m)
if (start > 0) body = body.slice(start)

// end at the last function-closing brace at column 0
const lines = body.split('\n')
let lastClose = -1
for (let i = lines.length - 1; i >= 0; i--) {
  if (/^\}/.test(lines[i])) {
    lastClose = i
    break
  }
}
if (lastClose > 0) body = lines.slice(0, lastClose + 1).join('\n')

body = body.trim() + '\n'
const work = join(HERE, '_check.cpp')
writeFileSync(work, body)

console.log(`${basename(path)}: ${text.length}b → ${body.length}b extracted`)

if (!existsSync(VC)) {
  console.log('no MSVC found')
  process.exit(0)
}

const bat = join(HERE, '_check.bat')
writeFileSync(
  bat,
  `@echo off\ncall "${VC}" >nul 2>&1\ncl /nologo /std:c++17 /EHsc /W3 _check.cpp /Fe:_check.exe /link user32.lib gdi32.lib\necho EXIT=%ERRORLEVEL%\n`
)

try {
  const out = execFileSync('cmd.exe', ['/c', '_check.bat'], { cwd: HERE, encoding: 'utf8', timeout: 180_000 })
  const errs = out.split('\n').filter((l) => /error C|error LNK|fatal error/i.test(l))
  const warns = out.split('\n').filter((l) => /warning C/i.test(l))
  console.log(`errors: ${errs.length}  warnings: ${warns.length}`)
  for (const e of errs.slice(0, 10)) console.log('  ERR ' + e.trim())
  for (const w of warns.slice(0, 4)) console.log('  warn ' + w.trim())
  console.log(existsSync(join(HERE, '_check.exe')) ? 'BUILD OK' : 'NO EXE PRODUCED')
} catch (e) {
  console.log('build failed:', e.status)
  console.log(((e.stdout ?? '') + (e.stderr ?? '')).slice(0, 2000))
}