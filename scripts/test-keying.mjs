import { build } from 'esbuild'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { spawnSync } from 'node:child_process'

const root = resolve(import.meta.dirname, '..')
const temp = await mkdtemp(join(tmpdir(), 'relay-keying-tests-'))
try {
  await build({
    entryPoints: ['keying', 'agent-stream', 'keying-progress', 'keying-runner', 'model-keying'].map((name) => join(root, 'tests', `${name}.test.ts`)),
    jsx: 'automatic',
    outdir: temp,
    outExtension: { '.js': '.cjs' },
    bundle: true,
    platform: 'node',
    target: 'node22',
    format: 'cjs',
    tsconfig: join(root, 'tsconfig.node.json'),
    alias: { electron: join(root, 'src', 'cli', 'electron-shim.ts') },
    define: { __RELAY_VERSION__: JSON.stringify('test') }
  })
  const result = spawnSync(process.execPath, ['--test', ...['keying', 'agent-stream', 'keying-progress', 'keying-runner', 'model-keying'].map((name) => join(temp, `${name}.test.cjs`))], { stdio: 'inherit' })
  if (result.error) throw result.error
  process.exitCode = result.status ?? 1
} finally {
  await rm(temp, { recursive: true, force: true })
}
