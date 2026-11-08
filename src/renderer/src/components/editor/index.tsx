// The editor pulls in CodeMirror, so it loads on first use instead of at app start.

import { Suspense, lazy } from 'react'
import { Dialog, Spinner } from '../ui'
import type { TextFileEditorProps } from './types'

const Impl = lazy(() => import('./TextFileEditor'))

export type { TextFileEditorProps }

export function TextFileEditor(props: TextFileEditorProps) {
  if (!props.open) return null
  return (
    <Suspense
      fallback={
        <Dialog open onClose={props.onClose} title={props.title} width={360}>
          <p className="t-meta" style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
            <Spinner size={14} /> Opening the editor
          </p>
        </Dialog>
      }
    >
      <Impl {...props} />
    </Suspense>
  )
}
