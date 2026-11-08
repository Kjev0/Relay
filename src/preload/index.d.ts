import type { PrismAPI } from '../shared/api'

declare global {
  interface Window {
    /** Present inside Electron; undefined in the browser preview (`npm run web`). */
    prism?: PrismAPI
  }
}

export {}
