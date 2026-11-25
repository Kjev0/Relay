import type { SkillInfo } from '@shared/types'

/** A row in the menu: one skill, or a Claude Code plugin standing for its skills. */
export interface SlashItem {
  id: string
  name: string
  description: string
  /** Set on a plugin row: picking it opens the plugin's skills instead of inserting a skill. */
  plugin?: boolean
  /** Set on a built-in command (/timer, /partner): handled by the composer, not sent as a skill. */
  command?: boolean
}

/**
 * A plugin's matching skills fold into one row named after the plugin, unless the
 * query already names the plugin (then they are listed) or only one of them matches.
 */
export function groupPlugins(matched: SkillInfo[], query: string): SlashItem[] {
  const byPlugin = new Map<string, SkillInfo[]>()
  for (const s of matched) if (s.plugin) byPlugin.set(s.plugin, [...(byPlugin.get(s.plugin) ?? []), s])
  const out: SlashItem[] = []
  for (const s of matched) {
    const group = s.plugin ? byPlugin.get(s.plugin)! : []
    if (!s.plugin || group.length === 1 || query.startsWith(s.plugin)) {
      out.push({ id: s.id, name: s.name, description: s.description })
    } else if (group[0] === s) {
      out.push({ id: `plugin:${s.plugin}`, name: s.plugin, description: `${group.length} skills: ${group.map((g) => g.name).join(', ')}`, plugin: true })
    }
  }
  return out
}
