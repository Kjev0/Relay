// Renderer entry. Fonts and styles load in cascade order, the cached appearance is applied before the
// first render (no palette flash), and lucide icons default to the 16px / 1.75 stroke the design uses.

import '@fontsource-variable/figtree/wght.css'
import '@fontsource-variable/figtree/wght-italic.css'
import '@fontsource-variable/bricolage-grotesque/standard.css'
import '@fontsource-variable/jetbrains-mono/wght.css'
import '@fontsource-variable/jetbrains-mono/wght-italic.css'

import './styles/tokens.css'
import './styles/base.css'
import './styles/glass.css'
import './styles/motion.css'
import './styles/highlight.css'
import './styles/prose.css'
import './styles/ui.css'
import './styles/app.css'

import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { LucideProvider } from 'lucide-react'
import { applyInitialAppearance } from './lib/theme'
import { App } from './App'

applyInitialAppearance()

const container = document.getElementById('root')
if (!container) throw new Error('Missing #root element in index.html')

createRoot(container).render(
  <StrictMode>
    <LucideProvider size={16} strokeWidth={1.75}>
      <App />
    </LucideProvider>
  </StrictMode>
)
