// Browser-only preview of the renderer (no Electron). The renderer detects the
// missing preload bridge and falls back to an in-memory mock, which makes it
// possible to iterate on the UI in any browser: `npm run web`.
import { resolve } from 'node:path'
import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

export default defineConfig({
  root: resolve(__dirname, 'src/renderer'),
  resolve: {
    alias: {
      '@renderer': resolve(__dirname, 'src/renderer/src'),
      '@shared': resolve(__dirname, 'src/shared')
    }
  },
  plugins: [react()],
  server: { port: 5199, strictPort: true }
})
