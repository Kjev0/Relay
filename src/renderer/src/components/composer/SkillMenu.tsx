// Slash menu: typing "/" at the start of a message lists the enabled skills. A message that starts
// with /skill-name tokens sends those skills' instructions along with it (agent.send `skills`).

import { useEffect, useState } from 'react'
import type { SkillInfo } from '@shared/types'
import { api } from '../../lib/bridge'
import { cx } from '../ui'

/** Leading skill tokens, then the token being typed right before the caret. */
const TYPING_RE = /^\s*((?:\/[a-z0-9-]+\s+)*)\/([a-z0-9-]*)$/
const MAX_ITEMS = 8

/** Skills the AI can use in this chat (enabled, valid, one per name), kept fresh. */
export function useSkills(chatId: string | null): SkillInfo[] {
  const [skills, setSkills] = useState<SkillInfo[]>([])
  useEffect(() => {
    let live = true
    const load = () => {
      api.skills.list(chatId ?? undefined).then(
        (list) => live && setSkills(list.filter((s) => s.enabled && !s.problem && !s.shadowed)),
        () => {}
      )
    }
    load()
    const off = api.skills.onChanged(load)
    return () => {
      live = false
      off()
    }
  }, [chatId])
  return skills
}

/** Names of the skills invoked by /name tokens at the start of the text. */
export function invokedSkills(text: string, skills: SkillInfo[]): string[] {
  const names = new Set(skills.map((s) => s.name))
  const out: string[] = []
  let rest = text.trimStart()
  for (;;) {
    const m = /^\/([a-z0-9-]+)(?:\s+|$)/.exec(rest)
    if (!m || !names.has(m[1]!)) break
    if (!out.includes(m[1]!)) out.push(m[1]!)
    rest = rest.slice(m[0].length)
  }
  return out
}

export interface SlashMatch {
  /** Text before the token being typed (earlier /skill tokens). */
  prefix: string
  query: string
  matches: SkillInfo[]
}

/** The menu's contents for the caret position, or null when it should not show. */
export function slashMatch(text: string, caret: number, skills: SkillInfo[]): SlashMatch | null {
  if (!skills.length) return null
  const after = text.slice(caret)
  if (after && !/^\s/.test(after)) return null
  const m = TYPING_RE.exec(text.slice(0, caret))
  if (!m) return null
  const query = m[2]!
  const matches = skills
    .filter((s) => s.name.includes(query))
    .sort((a, b) => Number(!a.name.startsWith(query)) - Number(!b.name.startsWith(query)) || a.name.localeCompare(b.name))
    .slice(0, MAX_ITEMS)
  return matches.length ? { prefix: m[1]!, query, matches } : null
}

export function SkillMenu({
  id,
  match,
  active,
  onPick,
  onHover
}: {
  id: string
  match: SlashMatch
  active: number
  onPick: (skill: SkillInfo) => void
  onHover: (index: number) => void
}) {
  return (
    <div className="skill-menu" role="listbox" id={id} aria-label="Skills">
      <div className="skill-menu__head">Skills</div>
      {match.matches.map((s, i) => (
        <div
          key={s.id}
          id={`${id}-${i}`}
          role="option"
          aria-selected={i === active}
          className={cx('skill-menu__item', i === active && 'is-active')}
          // keep focus in the message field
          onMouseDown={(e) => {
            e.preventDefault()
            onPick(s)
          }}
          onMouseEnter={() => onHover(i)}
        >
          <span className="skill-menu__name mono">/{s.name}</span>
          <span className="skill-menu__desc">{s.description}</span>
        </div>
      ))}
    </div>
  )
}
