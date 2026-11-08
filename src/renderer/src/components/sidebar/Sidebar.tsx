// Left island: "New chat", a search field, and every chat grouped by when it was last active
// (Pinned, Today, Yesterday, Previous 7 days, Older). The list is a single Tab stop with a roving
// tabindex: Up/Down/Home/End move between rows, Enter opens. The footer shows the model new chats use.

import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react'
import { Cpu, Search, SquarePen, X } from 'lucide-react'
import type { ChatSummary, ID } from '@shared/types'
import { resolveModel, useApp } from '../../store/app'
import { dateGroup } from '../../lib/format'
import { Button, Dialog, IconButton, Kbd, ScrollArea, TextField } from '../ui'
import { ChatRow } from './ChatRow'
import './sidebar.css'

type Group = 'Pinned' | 'Today' | 'Yesterday' | 'Previous 7 days' | 'Older'
const GROUP_ORDER: Group[] = ['Pinned', 'Today', 'Yesterday', 'Previous 7 days', 'Older']

/** Every word of the query has to appear in the title or the preview. */
function matches(chat: ChatSummary, words: string[]): boolean {
  if (words.length === 0) return true
  const hay = `${chat.title}\n${chat.preview}\n${chat.branchLabel ?? ''}`.toLowerCase()
  return words.every((w) => hay.includes(w))
}

/**
 * Filter + keep tree context: if a branch matches, pull in its parent chain
 * (so the user sees where the branch lives). If a parent matches, its branches
 * are kept too so the tree stays whole.
 */
function filterChats(chats: ChatSummary[], query: string): ChatSummary[] {
  const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean)
  if (words.length === 0) return chats
  const byId = new Map(chats.map((c) => [c.id, c] as const))
  const keep = new Set<string>()
  const direct = chats.filter((c) => matches(c, words))
  for (const c of direct) {
    keep.add(c.id)
    // walk up to the root so branches show their lineage
    let pid = c.parentChatId
    while (pid && !keep.has(pid)) {
      const parent = byId.get(pid)
      if (!parent) break
      keep.add(parent.id)
      pid = parent.parentChatId
    }
  }
  // bring every branch of a kept parent along, recursively
  let grew = true
  while (grew) {
    grew = false
    for (const c of chats) {
      if (keep.has(c.id)) continue
      if (c.parentChatId && keep.has(c.parentChatId)) {
        keep.add(c.id)
        grew = true
      }
    }
  }
  return chats.filter((c) => keep.has(c.id))
}

/** One rendered row with its tree metadata. trunkRows counts how many sidebar
 *  rows (row + gap units) the branch's vertical trunk must reach up through to
 *  meet the previous target. isFirstSibling is true when that target is the
 *  parent chat (first child case) rather than another sibling at the same
 *  depth; the two cases attach to different y-positions. For root chats both
 *  are 0/false and nothing renders. */
interface RowInfo {
  chat: ChatSummary
  depth: number
  trunkRows: number
  isFirstSibling: boolean
}

/**
 * Group only the *root* chats (no parent, or whose parent is not present in
 * the visible set — that keeps orphaned branches from disappearing). Each
 * group's row list is a flat tree: a root followed by its branches in
 * creation order, so the user sees "main chat, then its branches under it."
 */
function groupChats(chats: ChatSummary[], now: number): { group: Group; chats: RowInfo[] }[] {
  const byGroup = new Map<Group, RowInfo[]>()
  const present = new Set(chats.map((c) => c.id))
  const childrenOf = new Map<string, ChatSummary[]>()
  for (const c of chats) {
    if (c.parentChatId && present.has(c.parentChatId)) {
      const list = childrenOf.get(c.parentChatId)
      if (list) list.push(c)
      else childrenOf.set(c.parentChatId, [c])
    }
  }
  for (const list of childrenOf.values()) list.sort((a, b) => a.createdAt - b.createdAt)

  const roots = chats
    .filter((c) => !c.parentChatId || !present.has(c.parentChatId))
    .sort((a, b) => b.updatedAt - a.updatedAt)

  const walk = (c: ChatSummary, depth: number, out: { chat: ChatSummary; depth: number }[]): void => {
    out.push({ chat: c, depth })
    const kids = childrenOf.get(c.id)
    if (kids) for (const k of kids) walk(k, depth + 1, out)
  }

  for (const root of roots) {
    const g = dateGroup(root.updatedAt, now)
    const group: Group = root.pinned ? 'Pinned' : g === 'Previous 30 days' ? 'Older' : g
    // walk this root into a scratch array so we can compute trunkRows based on
    // each row's distance from its previous target within THIS group only.
    const flat: { chat: ChatSummary; depth: number }[] = []
    walk(root, 0, flat)
    const withTrunk: RowInfo[] = flat.map((row, i) => {
      if (row.depth === 0) return { ...row, trunkRows: 0, isFirstSibling: false }
      // scan back for the first row at depth <= own depth (the parent or a
      // previous sibling); the row count between is the trunk span.
      let j = i - 1
      while (j >= 0 && flat[j].depth > row.depth) j--
      const isFirstSibling = j < 0 || flat[j].depth < row.depth
      return { ...row, trunkRows: Math.max(1, i - j), isFirstSibling }
    })
    const existing = byGroup.get(group) ?? []
    byGroup.set(group, existing.concat(withTrunk))
  }
  return GROUP_ORDER.filter((g) => byGroup.has(g)).map((g) => ({ group: g, chats: byGroup.get(g)! }))
}

/**
 * Walk up a chat's parentChatId chain and return the root ancestor's id.
 * Guarded against missing or cyclic parents (returns the first visited node
 * whose parent isn't in the map). Returns the chat's own id when it's a root.
 */
function rootOf(id: ID, byId: Map<ID, ChatSummary>): ID {
  let current = byId.get(id)
  if (!current) return id
  const seen = new Set<ID>([current.id])
  while (current.parentChatId && byId.has(current.parentChatId) && !seen.has(current.parentChatId)) {
    current = byId.get(current.parentChatId)!
    seen.add(current.id)
  }
  return current.id
}

/**
 * Flag each chat with whether it belongs to the active chat's tree. Roots are
 * always "in tree". Branches are in-tree only when their root ancestor matches
 * the active chat's root. Rows are kept rendered either way so CSS can animate
 * the collapse of out-of-tree branches when the user switches chat.
 */
function markInTreeBranches(chats: ChatSummary[], activeChatId: ID | null): Map<ID, boolean> {
  const byId = new Map(chats.map((c) => [c.id, c]))
  const activeRoot = activeChatId ? rootOf(activeChatId, byId) : null
  const out = new Map<ID, boolean>()
  for (const c of chats) {
    if (!c.parentChatId) {
      out.set(c.id, true)
      continue
    }
    out.set(c.id, activeRoot !== null && rootOf(c.id, byId) === activeRoot)
  }
  return out
}

/** Current time, refreshed every `ms` so "Today" and "Yesterday" roll over at midnight. */
function useNow(ms: number): number {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const t = window.setInterval(() => setNow(Date.now()), ms)
    return () => window.clearInterval(t)
  }, [ms])
  return now
}

export function Sidebar() {
  const chats = useApp((s) => s.chats)
  const activeChatId = useApp((s) => s.activeChatId)
  const busy = useApp((s) => s.busy)
  const awaiting = useApp((s) => s.awaiting)
  const search = useApp((s) => s.search)
  const now = useNow(60_000)

  const [focusId, setFocusId] = useState<ID | null>(null)
  const [renamingId, setRenamingId] = useState<ID | null>(null)
  const [pendingDelete, setPendingDelete] = useState<ChatSummary | null>(null)
  const listRef = useRef<HTMLDivElement>(null)
  const searchRef = useRef<HTMLInputElement>(null)
  // pinning moves a row to another group, which remounts it and drops focus to <body>
  const pinFocus = useRef<{ id: ID; pinned: boolean } | null>(null)

  // Keep every chat rendered so out-of-tree branches can animate closed via
  // CSS instead of popping out of the DOM. The map tells each row whether it
  // is in the active chat's tree; the CSS collapse transition handles the rest.
  const inTree = useMemo(() => markInTreeBranches(chats, activeChatId), [chats, activeChatId])
  const visible = useMemo(() => filterChats(chats, search), [chats, search])
  const groups = useMemo(() => groupChats(visible, now), [visible, now])
  // Ordered list for roving tabindex / arrow keys skips collapsed rows so the
  // keyboard never lands on an invisible branch.
  const ordered = useMemo(
    () => groups.flatMap((g) => g.chats.map((r) => r.chat).filter((c) => inTree.get(c.id) !== false)),
    [groups, inTree]
  )

  const isVisible = (id: ID | null) => id !== null && ordered.some((c) => c.id === id)
  const tabStop = isVisible(focusId) ? focusId : isVisible(activeChatId) ? activeChatId : (ordered[0]?.id ?? null)

  const rowButtons = () => Array.from(listRef.current?.querySelectorAll<HTMLElement>('[data-row-id]') ?? [])
  const focusRow = (id: ID | null | undefined) => {
    if (!id) return
    setFocusId(id)
    rowButtons()
      .find((el) => el.dataset.rowId === id)
      ?.focus({ preventScroll: false })
  }

  const open = (id: ID) => void useApp.getState().selectChat(id)

  // once the regrouped list arrives (main throttles it), put focus on the row in its new group
  useEffect(() => {
    const want = pinFocus.current
    if (!want) return
    const chat = chats.find((c) => c.id === want.id)
    if (chat && chat.pinned !== want.pinned) return
    pinFocus.current = null
    const active = document.activeElement
    if (chat && (!active || active === document.body)) focusRow(want.id)
  }, [chats])

  const togglePin = (chat: ChatSummary) => {
    pinFocus.current = { id: chat.id, pinned: !chat.pinned }
    void useApp.getState().updateChat(chat.id, { pinned: !chat.pinned })
  }

  const onListKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.defaultPrevented || !['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(e.key)) return
    const target = e.target as HTMLElement
    // a row's menu is portaled to <body> but its key events still bubble here through React
    if (!listRef.current?.contains(target) || target.closest('.sb-rename')) return
    const rows = rowButtons()
    if (rows.length === 0) return
    const current = target.closest('.sb-row')?.querySelector<HTMLElement>('[data-row-id]') ?? null
    const i = current ? rows.indexOf(current) : -1
    let next: HTMLElement | undefined
    if (e.key === 'Home') next = rows[0]
    else if (e.key === 'End') next = rows[rows.length - 1]
    else if (e.key === 'ArrowDown') next = rows[Math.min(i + 1, rows.length - 1)]
    else if (i === 0) {
      // Up from the first row goes back to the search field
      e.preventDefault()
      searchRef.current?.focus()
      return
    } else next = rows[Math.max(i - 1, 0)]
    if (!next) return
    e.preventDefault()
    next.focus()
  }

  const onSearchKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.nativeEvent.isComposing) return
    if (e.key === 'ArrowDown') {
      e.preventDefault()
      focusRow(ordered[0]?.id)
    } else if (e.key === 'Enter') {
      const first = ordered[0]
      if (first) {
        e.preventDefault()
        open(first.id)
      }
    } else if (e.key === 'Escape' && search) {
      // handled here, so App's Escape handler does not also stop a running chat
      e.preventDefault()
      useApp.getState().setSearch('')
    }
  }

  const onRenameDone = (id: ID, value: string | null) => {
    setRenamingId(null)
    const chat = chats.find((c) => c.id === id)
    const title = value?.trim().replace(/\s+/g, ' ')
    if (chat && title && title !== chat.title) void useApp.getState().updateChat(id, { title })
  }

  const confirmDelete = async () => {
    const chat = pendingDelete
    if (!chat) return
    setPendingDelete(null)
    // move focus to a neighbour so keyboard users stay in the list
    const i = ordered.findIndex((c) => c.id === chat.id)
    const neighbour = ordered[i + 1] ?? ordered[i - 1]
    await useApp.getState().removeChat(chat.id)
    if (neighbour) requestAnimationFrame(() => focusRow(neighbour.id))
  }

  return (
    <div className="sb">
      <div className="sb__head">
        <Button variant="ghost" icon={SquarePen} block className="sb-new" onClick={() => useApp.getState().newChat()}>
          <span>New chat</span>
          <Kbd combo="Mod+N" />
        </Button>
        <TextField
          ref={searchRef}
          icon={Search}
          aria-label="Search chats"
          placeholder="Search chats"
          value={search}
          spellCheck={false}
          onChange={(e) => useApp.getState().setSearch(e.currentTarget.value)}
          onKeyDown={onSearchKeyDown}
          className="sb-search"
          trailing={
            search ? (
              <IconButton
                icon={X}
                size="sm"
                label="Clear search"
                tooltip={false}
                onClick={() => {
                  useApp.getState().setSearch('')
                  searchRef.current?.focus()
                }}
              />
            ) : undefined
          }
        />
      </div>

      <ScrollArea ref={listRef} className="sb-list" onKeyDown={onListKeyDown}>
        {chats.length === 0 ? (
          <p className="sb-empty">No chats yet. Send a message to start your first one.</p>
        ) : ordered.length === 0 ? (
          <div className="sb-empty">
            <p className="truncate">No chats match "{search.trim()}".</p>
            <Button variant="ghost" size="sm" onClick={() => useApp.getState().setSearch('')}>
              Clear search
            </Button>
          </div>
        ) : (
          groups.map(({ group, chats: rows }) => (
            <section key={group} className="sb-group">
              <h3 className="sb-group__label t-label">{group}</h3>
              <ul className="sb-group__rows">
                {rows.map(({ chat, depth, trunkRows, isFirstSibling }) => (
                  <ChatRow
                    key={chat.id}
                    chat={chat}
                    depth={depth}
                    trunkRows={trunkRows}
                    isFirstSibling={isFirstSibling}
                    inTree={inTree.get(chat.id) !== false}
                    active={chat.id === activeChatId}
                    busy={busy[chat.id] ?? chat.busy}
                    // main's flag also covers a run that was waiting before this window loaded
                    awaiting={!!awaiting[chat.id] || !!chat.awaitingApproval}
                    tabbable={chat.id === tabStop}
                    renaming={chat.id === renamingId}
                    onOpen={open}
                    onFocusRow={setFocusId}
                    onStartRename={setRenamingId}
                    onRenameDone={onRenameDone}
                    onTogglePin={togglePin}
                    onRequestDelete={setPendingDelete}
                  />
                ))}
              </ul>
            </section>
          ))
        )}
      </ScrollArea>

      <ModelFooter />

      <Dialog
        open={pendingDelete !== null}
        onClose={() => setPendingDelete(null)}
        width={380}
        title="Delete this chat?"
        description={
          pendingDelete && (
            <>
              <span className="sb-dialog-title">{pendingDelete.title.trim() || 'Untitled chat'}</span> and its scratchpad files
              will be removed. Files in your folders are not touched. This can't be undone.
            </>
          )
        }
        footer={
          <>
            <Button variant="secondary" onClick={() => setPendingDelete(null)}>
              Cancel
            </Button>
            <Button variant="danger" onClick={() => void confirmDelete()}>
              Delete chat
            </Button>
          </>
        }
      />
    </div>
  )
}

/** The model a new chat would start with. Opens the provider settings. */
function ModelFooter() {
  const settings = useApp((s) => s.settings)
  const providers = useApp((s) => s.providers)
  const choice = useMemo(() => resolveModel(null, settings, providers), [settings, providers])
  const provider = choice ? providers.find((p) => p.id === choice.providerId) : undefined

  return (
    <div className="sb__foot">
      <button
        type="button"
        className="sb-model"
        title={choice ? `New chats use ${choice.modelId} from ${provider?.name ?? 'this provider'}` : 'Add a provider to start chatting'}
        aria-label={choice ? `Default model ${choice.modelId}. Open provider settings` : 'No model set up. Open provider settings'}
        onClick={() => useApp.getState().openSettings('providers')}
      >
        <Cpu size={14} aria-hidden />
        {choice ? <span className="sb-model__id truncate">{choice.modelId}</span> : <span className="sb-model__none">Add a provider</span>}
      </button>
    </div>
  )
}
