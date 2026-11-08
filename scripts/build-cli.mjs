// Bundles src/cli/index.ts into out/cli/prism.js — one CommonJS file that runs
// on plain node, no Electron, no install step.
//
// The only trick is the 'electron' alias: every module under src/main imports
// Electron, so it is redirected to src/cli/electron-shim.ts (a no-window stand-in
// that keeps app.getPath('userData') pointing at the same data folder the desktop
// app uses). Everything else is ordinary bundling.

import { build } from 'esbuild'
import { readFileSync, chmodSync, existsSync, mkdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
const outfile = join(root, 'out', 'cli', 'prism.js')

mkdirSync(dirname(outfile), { recursive: true })

await build({
  entryPoints: [join(root, 'src', 'cli', 'index.ts')],
  outfile,
  bundle: true,
  platform: 'node',
  target: 'node22',
  format: 'cjs',
  sourcemap: false,
  // Electron is replaced wholesale; node builtins stay external.
  external: ['electron'],
  alias: { electron: join(root, 'src', 'cli', 'electron-shim.ts') },
  define: { __PRISM_VERSION__: JSON.stringify(pkg.version) },
  resolveExtensions: ['.ts', '.js', '.json'],
  // the bundler resolves the @shared alias from tsconfig by hand
  plugins: [
    {
      name: 'shared-alias',
      setup(b) {
        b.onResolve({ filter: /^@shared\// }, (args) => {
          const base = join(root, 'src', 'shared', args.path.slice('@shared/'.length))
          // esbuild does not apply resolveExtensions to plugin results
          for (const ext of ['.ts', '.tsx', '.js', '.json']) {
            if (existsSync(base + ext)) return { path: base + ext }
          }
          return { path: base }
        })
      }
    }
  ],
  logLevel: 'info',
  // a single dependency-free file; no minify so stack traces stay readable
  minify: false,
  banner: {
    js: `#!/usr/bin/env node\n/* prism ${pkg.version} — the Prism agent loop in a terminal. Built ${new Date().toISOString().slice(0, 10)}. */`
  }
})

if (process.platform !== 'win32') chmodSync(outfile, 0o755)
console.log(`built ${outfile}`)