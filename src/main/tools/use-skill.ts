import { promises as fs } from 'node:fs'
import path from 'node:path'
import { skillStore } from '../skills'
import { ToolError, type Tool } from './types'
import { HEAVY_DIRS, clip, requireString } from './util'

// Loads a skill's instructions on demand. The model only sees skill names and
// descriptions up front (in the <skills> reminder); this returns the SKILL.md
// body and the other files in the skill folder, which read_file may then open
// (sandbox.ts allows reading inside the folders of this chat's skills).

const MAX_LISTED = 80
const PREVIEW_CHARS = 4000

async function otherFiles(dir: string): Promise<string[]> {
  const out: string[] = []
  const walk = async (rel: string, depth: number): Promise<void> => {
    if (depth > 3 || out.length >= MAX_LISTED) return
    let entries
    try {
      entries = await fs.readdir(path.join(dir, rel), { withFileTypes: true })
    } catch {
      return
    }
    entries.sort((a, b) => a.name.localeCompare(b.name))
    for (const e of entries) {
      if (out.length >= MAX_LISTED) return
      if (e.name.startsWith('.') || HEAVY_DIRS.includes(e.name)) continue
      const child = rel ? `${rel}/${e.name}` : e.name
      if (e.isDirectory()) await walk(child, depth + 1)
      else if (e.isFile() && !/^skill\.md$/i.test(child)) out.push(child)
    }
  }
  await walk('', 0)
  return out
}

type Input = { name: string }

export const useSkillTool: Tool<Input> = {
  spec: {
    name: 'use_skill',
    description:
      'Load one of the skills listed in the <skills> reminder: returns its full instructions and the files in its folder. ' +
      'Call it before starting a task that matches a skill\'s description, then follow the instructions. ' +
      'Files it lists can be opened with read_file using the absolute paths shown.',
    parameters: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'The skill name exactly as listed, e.g. "release-notes".' }
      },
      required: ['name']
    }
  },
  permission: 'read',

  describe: (input) => `Use skill ${String(input?.name ?? '')}`,

  validate(input) {
    return { name: requireString(input, 'name').trim().replace(/^\//, '') }
  },

  async run(input, ctx) {
    const wanted = input.name.toLowerCase()
    const skill = ctx.skills.find((s) => s.name === wanted)
    if (!skill) {
      const names = ctx.skills.map((s) => s.name)
      throw new ToolError(
        names.length
          ? `There is no skill named "${input.name}". Available skills: ${names.join(', ')}.`
          : 'No skills are available in this chat.'
      )
    }

    const body = (await skillStore.body(skill)).trim()
    const files = await otherFiles(skill.dir)
    const lines = [
      `Skill "${skill.name}" loaded from ${skill.dir}`,
      '',
      body || '(SKILL.md has no instructions after the front matter.)'
    ]
    if (files.length) {
      lines.push(
        '',
        'Other files in this skill (open them with read_file when the instructions point to them):',
        ...files.map((f) => `- ${path.join(skill.dir, f)}`)
      )
      if (files.length >= MAX_LISTED) lines.push(`(only the first ${MAX_LISTED} files are listed)`)
    }

    return {
      output: lines.join('\n'),
      display: {
        kind: 'file',
        path: path.join(skill.dir, 'SKILL.md'),
        language: 'markdown',
        preview: clip(body, PREVIEW_CHARS)
      }
    }
  }
}
