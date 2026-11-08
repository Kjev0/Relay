// Rebuild esp-build.cpp with /W4 and print whatever the compiler said.
import { execFileSync } from 'node:child_process'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const VC = 'C:\\Program Files (x86)\\Microsoft Visual Studio\\2022\\BuildTools\\VC\\Auxiliary\\Build\\vcvars64.bat'
const cmd = `"${VC}" >nul 2>&1 && cl /nologo /std:c++17 /EHsc /W4 esp-build.cpp /Fo:chk.obj /link user32.lib gdi32.lib`

try {
  const out = execFileSync('cmd.exe', ['/c', cmd], { cwd: HERE, encoding: 'utf8', timeout: 180_000 })
  console.log('EXIT 0')
  console.log(out.slice(0, 3000))
} catch (e) {
  console.log('NONZERO EXIT', e.status)
  console.log('--- stdout ---')
  console.log((e.stdout ?? '').slice(0, 3000))
  console.log('--- stderr ---')
  console.log((e.stderr ?? '').slice(0, 2000))
}