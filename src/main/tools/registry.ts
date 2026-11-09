// Every tool the AI can call. To add one:
//   1. create src/main/tools/<name>.ts exporting a Tool (contract in types.ts;
//      sandbox.ts resolves paths safely, util.ts has input validators)
//   2. import it below and add it to TOOLS
// The agent loop advertises the enabled tools to the model, runs approvals
// from each tool's `permission` and `checkPermission`, and renders the result.
// TOOLS order is the order the model sees; keep it stable so provider prompt
// caches stay warm.

import { mcp } from '../mcp'
import type { Tool } from './types'
import { branchCreateTool } from './branch-create'
import { listDirTool } from './list-dir'
import { readFileTool } from './read-file'
import { globTool } from './glob'
import { grepTool } from './grep'
import { writeFileTool } from './write-file'
import { editFileTool } from './edit-file'
import { runCommandTool } from './run-command'
import { scratchpadDeleteTool, scratchpadListTool, scratchpadReadTool, scratchpadWriteTool } from './scratchpad-tools'
import { todoWriteTool } from './todo-write'
import { useSkillTool } from './use-skill'
import { webFetchTool } from './web-fetch'
import { workflowWriteTool } from './workflow-write'

export const TOOLS: Tool[] = [
  listDirTool,
  readFileTool,
  globTool,
  grepTool,
  writeFileTool,
  editFileTool,
  runCommandTool,
  scratchpadWriteTool,
  scratchpadReadTool,
  scratchpadListTool,
  scratchpadDeleteTool,
  todoWriteTool,
  workflowWriteTool,
  branchCreateTool,
  useSkillTool,
  webFetchTool
] as Tool[]

// Tool names must be valid for every provider (^[a-zA-Z0-9_-]{1,64}$) and unique.
const byName = new Map<string, Tool>()
for (const tool of TOOLS) {
  const name = tool.spec.name
  if (!/^[a-z][a-z0-9_]{0,63}$/.test(name)) throw new Error(`Invalid tool name "${name}"`)
  if (byName.has(name)) throw new Error(`Duplicate tool name "${name}"`)
  byName.set(name, tool)
}

export function getTool(name: string): Tool | undefined {
  return byName.get(name) ?? mcp.tools().find((t) => t.spec.name === name)
}

/**
 * Tools to offer the model for a chat. Tools stay available without a
 * workspace folder (read_file reads attachments, run_command falls back to
 * the scratchpad) and explain how to add one when they need it, so the tool
 * list, and with it the prompt cache, does not change when a folder is added.
 */
export function availableTools(opts: { enableWebFetch: boolean; hasFolders: boolean }): Tool[] {
  // MCP tools go last so the built-in prefix of the list stays cacheable
  return [...TOOLS.filter((t) => t.enabled?.(opts) ?? true), ...mcp.tools()]
}
