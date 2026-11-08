// One chat in the sidebar list: a 28px row button plus a "more" button that opens the chat's actions.
// The row also takes F2 (rename), Delete (delete) and Shift+F10 / the context-menu key or a right click
// (actions menu), so everything in the menu is reachable from the keyboard.

import { useEffect, useLayoutEffect, useRef, type CSSProperties, type KeyboardEvent } from 'react'
import { ChevronRight, Ellipsis, MessageSquare, Pencil, Pin, PinOff, Trash2 } from 'lucide-react'
import type { ChatSummary, ID } from '@shared/types'
import { IconButton, Menu, MenuItem, MenuSeparator, Spinner, StatusDot, TextField, usePopoverState } from '../ui'
import { cx } from '../ui/utils'

export interface ChatRowProps {
  chat: ChatSummary
  /** 0 = root chat, 1+ = branch nested that many levels under its parent. */
  depth?: number
  /** Row units the branch's vertical trunk must span upward to reach its
   *  previous sibling at the same depth (or the parent when it is the first
   *  child). Only used when depth > 0. */
  trunkRows?: number
  /** True when this branch is the first child of its parent. The trunk then
   *  attaches to the parent's icon bottom instead of a previous sibling's
   *  elbow point. */
  isFirstSibling?: boolean
  /** When false, the row is kept in the DOM but collapses (animated) because
   *  the user is no longer viewing its tree. Only meaningful for branches. */
  inTree?: boolean
  active: boolean
  busy: boolean
  /** The run is paused on a tool call that needs the user's approval (shown instead of the spinner). */
  awaiting: boolean
  /** The one row in the list that is reachable with Tab (roving tabindex). */
  tabbable: boolean
  renaming: boolean
  onOpen: (id: ID) => void
  onFocusRow: (id: ID) => void
  onStartRename: (id: ID) => void
  /** New title, or null when the edit was cancelled. */
  onRenameDone: (id: ID, title: string | null) => void
  onTogglePin: (chat: ChatSummary) => void
  onRequestDelete: (chat: ChatSummary) => void
}

export function ChatRow({
  chat,
  depth = 0,
  trunkRows = 1,
  isFirstSibling = false,
  inTree = true,
  active,
  busy,
  awaiting,
  tabbable,
  renaming,
  onOpen,
  onFocusRow,
  onStartRename,
  onRenameDone,
  onTogglePin,
  onRequestDelete
}: ChatRowProps) {
  const menu = usePopoverState()
  const liRef = useRef<HTMLLIElement>(null)
  const mainRef = useRef<HTMLButtonElement>(null)
  const wasRenaming = useRef(renaming)
  const prevInTree = useRef(inTree)
  const title = (chat?.title ?? '').trim() || 'Untitled chat'
  const branchLabel = chat?.branchLabel?.trim()
  const isBranch = depth > 0

  // After Enter or Escape in the title field, put focus back on the row (a blur caused by a click elsewhere keeps it there)
  useEffect(() => {
    if (wasRenaming.current && !renaming) {
      const focused = document.activeElement
      if (!focused || focused === document.body) mainRef.current?.focus({ preventScroll: true })
    }
    wasRenaming.current = renaming
  }, [renaming])

  // Branch collapse: driven imperatively via the Web Animations API because
  // CSS transitions on class change were unreliable here (fighting with grid /
  // max-height / overflow combinations). On first mount we set the resting
  // state synchronously via inline styles; on each inTree change we run the
  // 220ms animation between the two states and commit the final values back
  // to inline style so there's no post-animation flash.
  useLayoutEffect(() => {
    if (!isBranch) return
    const el = liRef.current
    if (!el) return
    // First render for this instance: snap to the resting state, no animation.
    if (inTree) {
      el.style.overflow = ''
      el.style.maxHeight = ''
      el.style.opacity = ''
    } else {
      el.style.overflow = 'hidden'
      el.style.maxHeight = '0px'
      el.style.opacity = '0'
    }
    prevInTree.current = inTree
    // We only want this to fire once; later transitions run from the effect
    // below. The empty dep array is intentional.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  useEffect(() => {
    if (!isBranch) return
    const el = liRef.current
    if (!el) return
    if (prevInTree.current === inTree) return
    prevInTree.current = inTree

    const opening = inTree
    // overflow stays hidden for the whole duration so the inner wrap is clipped
    // by max-height throughout; after the animation settles we restore the
    // open state (overflow visible, no caps) so the trunk pseudo-elements
    // extending above the row are visible again.
    el.style.overflow = 'hidden'
    const closed = { opacity: '0', maxHeight: '0px' }
    const open = { opacity: '1', maxHeight: '40px' }
    const anim = el.animate(
      opening ? [closed, open] : [open, closed],
      { duration: 220, easing: 'cubic-bezier(0.65, 0, 0.35, 1)', fill: 'forwards' }
    )
    anim.onfinish = () => {
      if (opening) {
        el.style.overflow = ''
        el.style.maxHeight = ''
        el.style.opacity = ''
      } else {
        el.style.overflow = 'hidden'
        el.style.maxHeight = '0px'
        el.style.opacity = '0'
      }
      anim.cancel()
    }
  }, [inTree, isBranch])

  const onKeyDown = (e: KeyboardEvent<HTMLButtonElement>) => {
    if (e.key === 'F2') {
      e.preventDefault()
      onStartRename(chat.id)
    } else if (e.key === 'Delete') {
      e.preventDefault()
      onRequestDelete(chat)
    } else if (e.key === 'ContextMenu' || (e.key === 'F10' && e.shiftKey)) {
      e.preventDefault()
      menu.setOpen(true)
    }
  }

  // Indent per depth level; the left guide line sits inside the row's left padding.
  // --sb-trunk-rows controls how far up the pseudo-element vertical trunk reaches.
  const style: CSSProperties =
    depth > 0
      ? ({
          ['--sb-depth' as unknown as string]: String(depth),
          ['--sb-trunk-rows' as unknown as string]: String(trunkRows)
        } as CSSProperties)
      : {}

  const collapsed = isBranch && !inTree

  return (
    <li
      ref={liRef}
      className={cx(
        'sb-row',
        active && 'is-active',
        menu.open && 'is-menu-open',
        renaming && 'is-renaming',
        isBranch && 'is-branch',
        isBranch && isFirstSibling && 'is-first-sibling',
        collapsed && 'is-collapsed'
      )}
      style={style}
      data-depth={depth || undefined}
      aria-hidden={collapsed || undefined}
    >
      {/* Content wrapper for the grid-template-rows collapse animation.
          The <li> uses display: grid; grid-template-rows: 1fr → 0fr which the
          browser handles on the compositor thread, so even many simultaneous
          collapses stay smooth. */}
      <div className="sb-row__wrap">
        {renaming ? (
          <RenameField initial={chat.title} onDone={(value) => onRenameDone(chat.id, value)} />
        ) : (
          <>
            <button
              ref={mainRef}
              type="button"
              className="sb-row__main"
              data-row-id={chat.id}
              tabIndex={collapsed ? -1 : tabbable ? 0 : -1}
              aria-current={active ? 'page' : undefined}
              title={awaiting ? `${title}\nWaiting for your approval` : branchLabel ? `${title}\nBranch: ${branchLabel}` : title}
              onClick={() => onOpen(chat.id)}
              onFocus={() => onFocusRow(chat.id)}
              onKeyDown={onKeyDown}
              onContextMenu={(e) => {
                e.preventDefault()
                menu.setOpen(true)
              }}
            >
              <span className="sb-row__icon">
                {awaiting ? (
                  <StatusDot tone="accent" label="Waiting for your approval" className="sb-row__waiting" />
                ) : busy ? (
                  <Spinner size={14} label="Working" />
                ) : isBranch ? (
                  <ChevronRight size={14} aria-hidden className="sb-row__branch-icon" />
                ) : (
                  <MessageSquare aria-hidden />
                )}
              </span>
              <span className="sb-row__title truncate">{title}</span>
            </button>
            <IconButton
              ref={menu.anchorRef}
              icon={Ellipsis}
              size="sm"
              label={`Actions for ${title}`}
              tooltip="More actions"
              className="sb-row__more"
              tabIndex={tabbable ? 0 : -1}
              aria-haspopup="menu"
              aria-expanded={menu.open}
              onClick={menu.toggle}
            />
          </>
        )}
      </div>
      <Menu open={menu.open} onClose={menu.close} anchorRef={menu.anchorRef} align="end" aria-label={`Actions for ${title}`}>
        <MenuItem icon={chat.pinned ? PinOff : Pin} onSelect={() => onTogglePin(chat)}>
          {chat.pinned ? 'Unpin' : 'Pin to top'}
        </MenuItem>
        <MenuItem icon={Pencil} shortcut="F2" onSelect={() => onStartRename(chat.id)}>
          Rename
        </MenuItem>
        <MenuSeparator />
        <MenuItem icon={Trash2} shortcut="Delete" danger onSelect={() => onRequestDelete(chat)}>
          Delete
        </MenuItem>
      </Menu>
    </li>
  )
}

/** Inline title editor. Enter saves, Escape cancels, leaving the field saves. */
function RenameField({ initial, onDone }: { initial: string; onDone: (value: string | null) => void }) {
  const ref = useRef<HTMLInputElement>(null)
  const finished = useRef(false)

  // runs after the menu that started the rename has handed focus back, so it wins
  useEffect(() => {
    const el = ref.current
    if (!el) return
    el.focus({ preventScroll: true })
    el.select()
  }, [])

  const finish = (value: string | null) => {
    if (finished.current) return
    finished.current = true
    onDone(value)
  }

  return (
    <TextField
      ref={ref}
      className="sb-rename"
      aria-label="Chat title"
      defaultValue={initial}
      maxLength={200}
      spellCheck={false}
      onKeyDown={(e) => {
        if (e.nativeEvent.isComposing) return
        if (e.key === 'Enter') {
          e.preventDefault()
          finish(e.currentTarget.value)
        } else if (e.key === 'Escape') {
          // preventDefault also keeps App's Escape handler from stopping a running chat
          e.preventDefault()
          finish(null)
        }
      }}
      onBlur={(e) => finish(e.currentTarget.value)}
    />
  )
}
