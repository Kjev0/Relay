export interface TextFileEditorProps {
  open: boolean
  /** Dialog title, e.g. "Custom instructions". Also the editor's accessible name. */
  title: string
  /** File location shown under the title. */
  path?: string
  /** Called once each time the editor opens. */
  load(): Promise<string>
  /** Throw to keep the editor open and show the message. */
  save(text: string): Promise<void>
  onClose(): void
  /** Longest text that can be saved, in characters. */
  maxChars: number
  /** Show a calm warning above this many estimated tokens (characters / 4). */
  warnTokens?: number
  warnText?: string
  /** Outside changes to the file: call cb with the new text. Returns an unsubscribe. */
  subscribe?(cb: (text: string) => void): () => void
  /** Offer importing a .md/.txt file (replace or append). */
  allowImport?: boolean
  /** Shown over an empty document. */
  placeholderHint?: string
  /** View only: no edits, no Save (files of skills that live outside Prism). */
  readOnly?: boolean
  /** Why the file is read only, shown in the status bar. */
  readOnlyReason?: string
}
