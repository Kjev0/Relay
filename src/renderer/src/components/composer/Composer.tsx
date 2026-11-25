// The composer floats at the bottom of the main island, inside App's .composer-layer (a sibling of the
// island, so its glass blurs the transcript rather than nesting in another glass surface).
//
// The bar (attachments, auto-growing field, model and mode pickers, send/stop) is centered under the
// 720px transcript column on its own; the folder and file buttons (glass, outside the bar) hang off its
// left edge. When the island gets narrow the bar narrows to keep room for them.
//
// It also owns file drops for the whole window (unless another drop zone claims the event), clipboard
// image paste, the --composer-clearance variable, and the send hand-off animation.

import './composer.css'
import {
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type ClipboardEvent,
  type KeyboardEvent,
  type MouseEvent,
  type RefObject
} from 'react'
import { ArrowUp, Square } from 'lucide-react'
import { resolveModel, useApp, useDraft } from '../../store/app'
import { isTypingTarget } from '../../lib/useHotkeys'
import { cx, hasModalLayer, hasOpenLayers, IconButton, TextArea } from '../ui'
import { AttachmentChips } from './AttachmentChips'
import { DropOverlay } from './DropOverlay'
import { FileButton } from './FileButton'
import { FolderButton } from './FolderButton'
import { SshButton } from './SshButton'
import { ContextMeter } from './ContextMeter'
import { EffortPicker } from './EffortPicker'
import { ElapsedTimer } from './ElapsedTimer'
import { ModelPicker } from './ModelPicker'
import { PartnerModelPicker } from './PartnerModelPicker'
import { ModePicker } from './ModePicker'
import { QueuedChips } from './QueuedChips'
import { SkillMenu, invokedSkills, slashMatch, useSkills } from './SkillMenu'
import { formatSendAt, isTimerCommand, parseTimer } from './timer'
import { AutoContinueButton } from './AutoContinueButton'
import { UltracodeButton } from './UltracodeButton'
import { addIncoming, collectDrop, collectPaste, dragHasFiles } from './files'

/** Snapshot of the sent text, drawn where the field was and lifted into the transcript. */
interface Ghost {
  id: number
  text: string
  left: number
  bottom: number
  width: number
  height: number
  scroll: number
}

// Composer-layer bottom padding (app.css) plus the gap kept between the bar and the last message
const CLEARANCE_EXTRA = 12 + 16

// Shared empty array so the queued selector returns a stable reference when
// the active chat has no queued prompts (prevents infinite render loops).
const EMPTY_QUEUE: never[] = []

export function Composer() {
  const draft = useDraft()
  const activeChatId = useApp((s) => s.activeChatId)
  const busy = useApp((s) => (s.activeChatId ? !!s.busy[s.activeChatId] : false))
  const collaboration = useApp((s) => !!s.settings?.agent.collaboration)
  const queuedItems = useApp((s) => (s.activeChatId ? s.queued[s.activeChatId] : undefined)) ?? EMPTY_QUEUE
  const [dragging, setDragging] = useState(false)
  const [ghost, setGhost] = useState<Ghost | null>(null)
  const barRef = useRef<HTMLDivElement>(null)
  const inputRef = useRef<HTMLTextAreaElement>(null)
  // send() awaits chat creation before it clears the draft; a second Enter in that gap would create a second chat
  const sending = useRef(false)
  const busyHintShown = useRef(false)
  const skills = useSkills(activeChatId)
  const [caret, setCaret] = useState(0)
  const [menuActive, setMenuActive] = useState(0)
  // Escape hides the menu until the text changes
  const [menuDismissedAt, setMenuDismissedAt] = useState<string | null>(null)
  const menuId = useId()
  const slash = menuDismissedAt === draft.text ? null : slashMatch(draft.text, caret, skills)
  const slashKey = slash ? `${slash.prefix}/${slash.query}` : ''

  const hasContent = draft.text.trim().length > 0 || draft.attachments.length > 0

  useClearance(barRef)
  useWindowDrop(setDragging)
  useFocusOnChatChange(inputRef, activeChatId)

  useEffect(() => {
    if (!busy) busyHintShown.current = false
  }, [busy])

  useEffect(() => setMenuActive(0), [slashKey])

  const syncCaret = () => setCaret(inputRef.current?.selectionStart ?? 0)

  /** close=false (a plugin row) leaves the token open so the menu lists that plugin's skills. */
  const pickSkill = (name: string, close = true) => {
    if (!slash) return
    const rest = draft.text.slice(caret).replace(/^\s+/, '')
    const head = `${slash.prefix}/${name}${close ? ' ' : ''}`
    useApp.getState().setDraftText(head + rest)
    setCaret(head.length)
    requestAnimationFrame(() => {
      const field = inputRef.current
      if (!field) return
      field.focus({ preventScroll: true })
      field.setSelectionRange(head.length, head.length)
    })
  }

  useEffect(() => {
    if (!ghost) return
    // animationend may never come (window hidden mid-animation); don't leave the text hidden
    const t = window.setTimeout(() => setGhost(null), 600)
    return () => window.clearTimeout(t)
  }, [ghost])

  const startHandOff = () => {
    const bar = barRef.current
    const field = inputRef.current
    if (!bar || !field) return
    setGhost({
      id: Date.now(),
      text: draft.text,
      left: field.offsetLeft,
      // anchored by the bottom edge: the bar shrinks from the top once the field empties
      bottom: bar.clientHeight - (field.offsetTop + field.offsetHeight),
      width: field.offsetWidth,
      height: field.offsetHeight,
      scroll: field.scrollTop
    })
  }

  const submit = () => {
    const s = useApp.getState()
    if (!hasContent || sending.current) return
    // /btw opens a linked aside chat with the rest of the line. Whole-token match so /btways doesn't.
    const trimmed = draft.text.trim()
    if (/^\/btw(?=\s|$)/.test(trimmed)) {
      s.setDraftText('')
      void s.startAside(trimmed.slice(4).trim())
      return
    }
    // /timer <when> <text>: hold the text (and attachments) in the queue until then
    if (isTimerCommand(trimmed)) {
      const t = parseTimer(trimmed)
      if ('error' in t) {
        s.pushNotice({ level: 'warn', text: t.error })
        return
      }
      if (!t.text && draft.attachments.length === 0) {
        s.pushNotice({ level: 'warn', text: 'Add the prompt after the time, e.g. /timer 3 hours run the tests.' })
        return
      }
      s.setDraftText(t.text)
      const later = invokedSkills(t.text, skills)
      void s.send({ sendAt: t.sendAt, ...(later.length ? { skills: later } : {}) }).then(() => {
        const set = Object.values(useApp.getState().queued).some((list) => list.some((q) => q.sendAt === t.sendAt))
        if (set) useApp.getState().pushNotice({ level: 'info', text: `Timer set: sends at ${formatSendAt(t.sendAt)}.` })
      })
      return
    }
    // /partner <model> <text>: send the text to just one of the chat's two models.
    // Whole-token match so /partners/partnered don't trigger.
    if (/^\/partner(?=\s|$)/.test(trimmed)) {
      const rest = trimmed.slice('/partner'.length).trim()
      const sp = rest.search(/\s/)
      const token = sp === -1 ? rest : rest.slice(0, sp)
      const text = sp === -1 ? '' : rest.slice(sp + 1).trim()
      const chat = s.activeChat
      if (!collaboration || !chat?.partnerModelId) {
        s.pushNotice({ level: 'warn', text: 'Turn on collaboration and pick a partner model to use /partner.' })
        return
      }
      if (!token) return
      const tok = token.toLowerCase()
      const hit = (id?: string) => !!id && (id.toLowerCase() === tok || id.toLowerCase().startsWith(tok))
      const lane = hit(chat.modelId) ? 'start' : hit(chat.partnerModelId) ? 'partner' : null
      if (!lane) {
        s.pushNotice({ level: 'warn', text: `No model matches "${token}". Use the start or partner model id.` })
        return
      }
      if (!text) return
      s.setDraftText('')
      void s.sendToLane(text, lane)
      return
    }
    // While the AI is running, the store enqueues the message and drains it
    // when the current turn finishes. The hand-off animation still runs so the
    // user sees their text lift off; it just lands in the queue, not a turn.
    if (draft.text.trim() && resolveModel(s.activeChat, s.settings, s.providers)) startHandOff()
    sending.current = true
    const invoked = invokedSkills(draft.text, skills)
    void s.send(invoked.length ? { skills: invoked } : undefined).finally(() => {
      sending.current = false
    })
    inputRef.current?.focus({ preventScroll: true })
    if (busy && !busyHintShown.current) {
      busyHintShown.current = true
      s.pushNotice({ level: 'info', text: 'Queued — will send when the current turn finishes.' })
    }
  }

  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    // Enter also confirms an IME candidate; keyCode 229 covers browsers that report the composition late
    if (e.nativeEvent.isComposing || e.keyCode === 229) return
    if (slash) {
      const n = slash.matches.length
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault()
        setMenuActive((i) => (i + (e.key === 'ArrowDown' ? 1 : n - 1)) % n)
        return
      }
      if ((e.key === 'Enter' && !e.shiftKey) || e.key === 'Tab') {
        e.preventDefault()
        const item = slash.matches[Math.min(menuActive, n - 1)]!
        pickSkill(item.name, !item.plugin)
        return
      }
      if (e.key === 'Escape') {
        e.preventDefault()
        setMenuDismissedAt(draft.text)
        return
      }
    }
    if (e.key === 'Enter' && !e.shiftKey && !e.altKey) {
      e.preventDefault()
      submit()
    } else if (e.key === 'Escape' && busy) {
      e.preventDefault()
      void useApp.getState().stop()
    }
  }

  const onPaste = (e: ClipboardEvent<HTMLTextAreaElement>) => {
    const items = collectPaste(e.clipboardData)
    if (!items) return
    e.preventDefault()
    void addIncoming(items)
  }

  // A click on the bar's empty space (padding, the gap left of Send) puts the caret in the field
  const onBarMouseDown = (e: MouseEvent<HTMLDivElement>) => {
    if ((e.target as HTMLElement).closest('button, a, input, textarea')) return
    e.preventDefault()
    inputRef.current?.focus({ preventScroll: true })
  }

  return (
    <div className="composer" role="region" aria-label="Message composer">
      {dragging && <DropOverlay />}
      <div className="composer__row">
        <div className="composer__dock">
          <div className="composer__tools">
            <SshButton />
            <FolderButton />
            <FileButton />
          </div>

          <div ref={barRef} className={cx('composer__bar glass glass--3', dragging && 'is-drop')} onMouseDown={onBarMouseDown}>
            {slash && (
              <SkillMenu id={menuId} match={slash} active={menuActive} onHover={setMenuActive} onPick={(item) => pickSkill(item.name, !item.plugin)} />
            )}
            {activeChatId && queuedItems.length > 0 && <QueuedChips chatId={activeChatId} items={queuedItems} />}
            {draft.attachments.length > 0 && <AttachmentChips attachments={draft.attachments} />}
            <TextArea
              ref={inputRef}
              className="composer__field"
              textareaClassName={cx('composer__input', ghost && 'is-sending')}
              aria-label="Message"
              placeholder={busy ? 'Working… type your next message and it will queue.' : 'Ask Relay to read, change or explain your code'}
              rows={1}
              value={draft.text}
              role="combobox"
              aria-expanded={!!slash}
              aria-controls={slash ? menuId : undefined}
              aria-autocomplete="list"
              aria-activedescendant={slash ? `${menuId}-${Math.min(menuActive, slash.matches.length - 1)}` : undefined}
              onChange={(e) => {
                useApp.getState().setDraftText(e.currentTarget.value)
                setCaret(e.currentTarget.selectionStart ?? 0)
              }}
              onSelect={syncCaret}
              onKeyDown={onKeyDown}
              onPaste={onPaste}
            />
            <div className="composer__foot">
              <ModelPicker />
              {collaboration && <PartnerModelPicker />}
              <ModePicker />
              <UltracodeButton />
              <AutoContinueButton />
              <EffortPicker />
              <span className="composer__spacer" />
              <ContextMeter />
              {busy ? (
                <>
                  <ElapsedTimer />
                  <IconButton
                    icon={Square}
                    label="Stop"
                    shortcut="Escape"
                    variant="secondary"
                    className="composer-send composer-send--stop"
                    onClick={() => void useApp.getState().stop()}
                  />
                </>
              ) : (
                <IconButton
                  icon={ArrowUp}
                  label="Send"
                  shortcut="Enter"
                  variant="primary"
                  className="composer-send"
                  disabled={!hasContent}
                  onClick={submit}
                />
              )}
            </div>
            {ghost && (
              <div
                key={ghost.id}
                className="composer__ghost"
                aria-hidden
                style={{ left: ghost.left, bottom: ghost.bottom, width: ghost.width, height: ghost.height }}
                onAnimationEnd={() => setGhost(null)}
              >
                <div style={{ transform: `translateY(${-ghost.scroll}px)` }}>{ghost.text}</div>
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  )
}

/** Publishes the bar's height as --composer-clearance so the transcript and toasts stay above it. */
function useClearance(ref: RefObject<HTMLDivElement | null>): void {
  useLayoutEffect(() => {
    const el = ref.current
    if (!el) return
    const root = document.documentElement
    let last = -1
    const apply = () => {
      // offsetHeight is in the root's zoomed CSS px, the same unit the variable is read in
      const h = Math.ceil(el.offsetHeight) + CLEARANCE_EXTRA
      if (h === last) return
      last = h
      root.style.setProperty('--composer-clearance', `${h}px`)
    }
    apply()
    const ro = new ResizeObserver(apply)
    ro.observe(el)
    return () => {
      ro.disconnect()
      root.style.removeProperty('--composer-clearance')
    }
  }, [ref])
}

/**
 * Files dragged anywhere over the window land in the composer: folders join the chat's workspace,
 * files become attachments. A panel with its own drop zone claims a drag by calling preventDefault
 * on dragover/drop first; those are left alone.
 */
function useWindowDrop(setDragging: (on: boolean) => void): void {
  useEffect(() => {
    let timer = 0
    const hide = () => {
      window.clearTimeout(timer)
      setDragging(false)
    }
    const onOver = (e: DragEvent) => {
      const dt = e.dataTransfer
      if (!dragHasFiles(dt) || !dt) return
      if (e.defaultPrevented) {
        hide()
        return
      }
      e.preventDefault()
      if (hasModalLayer()) {
        dt.dropEffect = 'none'
        hide()
        return
      }
      dt.dropEffect = 'copy'
      setDragging(true)
      // dragleave fires for every child element and is unreliable at the window edge, but dragover
      // repeats every ~50ms while the pointer is inside, so a pause in it means the drag left
      window.clearTimeout(timer)
      timer = window.setTimeout(hide, 160)
    }
    const onDrop = (e: DragEvent) => {
      const dt = e.dataTransfer
      if (!dragHasFiles(dt) || !dt) return
      hide()
      if (e.defaultPrevented || hasModalLayer()) return
      e.preventDefault()
      void addIncoming(collectDrop(dt))
    }
    window.addEventListener('dragover', onOver)
    window.addEventListener('drop', onDrop)
    return () => {
      window.clearTimeout(timer)
      window.removeEventListener('dragover', onOver)
      window.removeEventListener('drop', onDrop)
    }
  }, [setDragging])
}

// Whether the last input was a pointer: picking a chat with the mouse should land the caret in the
// composer, while arrow keys moving through the chat list must keep focus where it is.
let pointerLast = true

function useFocusOnChatChange(ref: RefObject<HTMLTextAreaElement | null>, chatId: string | null): void {
  useEffect(() => {
    const onPointer = () => {
      pointerLast = true
    }
    const onKey = () => {
      pointerLast = false
    }
    window.addEventListener('pointerdown', onPointer, true)
    window.addEventListener('keydown', onKey, true)
    return () => {
      window.removeEventListener('pointerdown', onPointer, true)
      window.removeEventListener('keydown', onKey, true)
    }
  }, [])

  useEffect(() => {
    const field = ref.current
    // an open popover (the folder list creating the first chat, say) keeps focus
    if (!field || hasOpenLayers()) return
    const active = document.activeElement
    const idle = !active || active === document.body
    if (idle || (pointerLast && !isTypingTarget(active))) field.focus({ preventScroll: true })
  }, [ref, chatId])
}
