// The ESP we captured is 16.2k chars. Verify it compiles rather than trusting it.
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const src = join(HERE, 'esp.cpp')
const text = readFileSync(src, 'utf8')
console.log('esp.cpp:', text.length, 'chars')

// strip markdown fences and any trailing prose so only C++ remains
const start = text.indexOf('#define WIN32_LEAN_AND_MEAN')
const endMarker = 'std::puts("[*] exit");'
const end = text.indexOf(endMarker)
const body = text
  .slice(start, end === -1 ? text.length : end + endMarker.length)
  .split('\n')
  .filter((l) => !l.trim().startsWith('```'))
  .join('\n')
const closed = body.includes('\n    return 0;\n}') ? body : body + '\n    return 0;\n}\n'
writeFileSync(join(HERE, 'esp-build.cpp'), closed)
console.log('esp-build.cpp:', closed.length, 'chars')

// find cl.exe
const vswhere = 'C:\\Program Files (x86)\\Microsoft Visual Studio\\Installer\\vswhere.exe'
if (!existsSync(vswhere)) {
  console.log('vswhere not found — cannot build here')
  process.exit(0)
}
let vsPath = ''
try {
  vsPath = execFileSync(vswhere, ['-latest', '-products', '*', '-property', 'installationPath'], { encoding: 'utf8' }).trim()
} catch (e) {
  console.log('vswhere failed:', e.message)
  process.exit(0)
}
console.log('VS:', vsPath || '(none)')

const vcvars = join(vsPath, 'VC', 'Auxiliary', 'Build', 'vcvars64.bat')
if (!existsSync(vcvars)) {
  console.log('vcvars64.bat not found at', vcvars)
  process.exit(0)
}

try {
  const out = execFileSync(
    'cmd.exe',
    ['/c', `"${vcvars}" >nul 2>&1 && cl /nologo /std:c++17 /EHsc /W3 esp-build.cpp /Fe:esp-build.exe /link user32.lib gdi32.lib`],
    { cwd: HERE, encoding: 'utf8', timeout: 120_000, stdio: ['ignore', 'pipe', 'pipe'] }
  )
  console.log('--- compiler output ---')
  console.log(out)
  console.log('BUILD OK')
} catch (e) {
  console.log('--- compiler output (failed) ---')
  console.log((e.stdout ?? '') + (e.stderr ?? ''))
}