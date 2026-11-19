import { build } from 'esbuild'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { spawnSync } from 'node:child_process'

const root = resolve(import.meta.dirname, '..')
const temp = await mkdtemp(join(tmpdir(), 'relay-provider-tests-'))
try {
  const outfile = join(temp, 'providers.test.cjs')
  await build({
    entryPoints: [join(root, 'tests', 'kimiCode.test.ts')],
    outfile,
    bundle: true,
    platform: 'node',
    target: 'node22',
    format: 'cjs',
    tsconfig: join(root, 'tsconfig.node.json'),
    alias: { electron: join(root, 'src', 'cli', 'electron-shim.ts') },
    define: { __PRISM_VERSION__: JSON.stringify('test') }
  })
  const result = spawnSync(process.execPath, ['--test', outfile], {
    stdio: 'inherit',
    env: {
      ...process.env, RELAY_TEST_ROOT: temp, APPDATA: temp, LOCALAPPDATA: temp, XDG_CONFIG_HOME: temp,
      HOME: temp, USERPROFILE: temp, HOMEDRIVE: '', HOMEPATH: '', PATH: join(temp, 'empty-path'),
      KIMI_CODE_HOME: join(temp, 'current'), KIMI_SHARE_DIR: join(temp, 'legacy'),
      KIMI_CODE_BASE_URL: '', KIMI_CODE_OAUTH_HOST: '', KIMI_OAUTH_HOST: ''
    }
  })
  if (result.error) throw result.error
  process.exitCode = result.status ?? 1
} finally {
  await rm(temp, { recursive: true, force: true })
}
