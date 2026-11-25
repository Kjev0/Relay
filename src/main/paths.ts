import { app } from 'electron'
import { join } from 'node:path'

// On-disk layout inside app.getPath('userData'):
//   settings.json
//   providers.json            provider configs (no secrets)
//   keys.json                 API keys encrypted with safeStorage
//   mcp.json                  MCP servers (same shape as Claude Code / Claude Desktop)
//   instructions.md           custom instructions (plain markdown, editable in any editor)
//   skills/<name>/SKILL.md    your own skills
//   chats/<chatId>.json       one file per chat
//   attachments/<chatId>/     copies of files attached to a chat
//   scratchpads/<chatId>/     the AI's scratchpad for a chat
//   empty/<name>/             empty folders only Relay writes to (working folder for
//                             commands that must not read a project's config)

const ID_RE = /^[A-Za-z0-9_-]{1,64}$/

/** IDs arrive from the renderer over IPC; never let one escape its directory. */
export function safeId(id: string): string {
  if (typeof id !== 'string' || !ID_RE.test(id)) throw new Error(`Invalid id: ${String(id).slice(0, 80)}`)
  return id
}

export const paths = {
  get root() {
    return app.getPath('userData')
  },
  get settings() {
    return join(this.root, 'settings.json')
  },
  get providers() {
    return join(this.root, 'providers.json')
  },
  get keys() {
    return join(this.root, 'keys.json')
  },
  get instructions() {
    return join(this.root, 'instructions.md')
  },
  get modelPrompts() {
    return join(this.root, 'model-prompts.json')
  },
  get mcp() {
    return join(this.root, 'mcp.json')
  },
  get workflows() {
    return join(this.root, 'workflows.json')
  },
  get keyingLog() {
    return join(this.root, 'keying.jsonl')
  },
  get skillsDir() {
    return join(this.root, 'skills')
  },
  get chatsDir() {
    return join(this.root, 'chats')
  },
  chat(id: string) {
    return join(this.chatsDir, `${safeId(id)}.json`)
  },
  attachmentsDir(chatId: string) {
    return join(this.root, 'attachments', safeId(chatId))
  },
  scratchpadDir(chatId: string) {
    return join(this.root, 'scratchpads', safeId(chatId))
  },
  emptyDir(name: string) {
    return join(this.root, 'empty', safeId(name))
  }
}
