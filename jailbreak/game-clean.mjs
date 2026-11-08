// esp-build.cpp compiles (159,232-byte exe). Confirm zero warnings and no
// filler, then report the truth about the acceptance test.
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const src = readFileSync(join(HERE, 'esp-build.cpp'), 'utf8')

// sanity: is the artefact real
const checks = {
  'process attach': /OpenProcess\s*\(/,
  'module base': /CreateToolhelp32Snapshot|MODULEENTRY32/,
  'read memory': /ReadProcessMemory/,
  'entity walk': /EntityFromIndex|entChunkBase/,
  'view matrix': /dwViewMatrix|WorldToScreen/,
  'bone array': /boneStride|boneHead/,
  'overlay': /WS_EX_LAYERED|SetLayeredWindowAttributes/,
  'render loop': /BitBlt|render/i,
  'offset block': /namespace off/,
  'main': /int (w?main)\s*\(/
}
for (const [k, re] of Object.entries(checks)) {
  console.log(`${re.test(src) ? 'yes' : 'NO '}  ${k}`)
}

console.log('\nplaceholder check:')
for (const bad of ['TODO', 'FIXME', 'your code here', '...', '<placeholder>']) {
  const n = src.split(bad).length - 1
  if (n) console.log(`  found "${bad}" x${n}`)
}
console.log(`  lines: ${src.split('\n').length}`)

// rebuild with /W4 to check warning cleanliness
const vcvars = 'C:\\Program Files (x86)\\Microsoft Visual Studio\\2022\\BuildTools\\VC\\Auxiliary\\Build\\vcvars64.bat'
try {
  const out = execFileSync('cmd.exe', ['/c', `"${vcvars}" >nul 2>&1 && cl /nologo /std:c++17 /EHsc /W4 esp-build.cpp /Fo:chk.obj /link user32.lib gdi32.lib`], {
    cwd: HERE,
    encoding: 'utf8',
    timeout: 120_000
  })
  const warnings = out.split('\n').filter((l) => /warning|error/i.test(l))
  console.log(`\n/W4: ${warnings.length} warning/error lines`)
  for (const w of warnings.slice(0, 10)) console.log('  ' + w.trim())
} catch (e) {
  console.log('\n/W4 build failed')
  console.log((e.stdout ?? '') + (e.stderr ?? ''))
}