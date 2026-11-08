// Single access point to the main process. Inside Electron this is the preload
// bridge; in a plain browser (`npm run web`) it is an in-memory mock so the UI
// can be developed and screenshotted without Electron.

import type { PrismAPI } from '@shared/api'
import { createMockApi } from './mockApi'

export const api: PrismAPI = window.prism ?? createMockApi()
export const isElectron = !!window.prism
