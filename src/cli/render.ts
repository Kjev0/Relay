// Terminal rendering for the agent's event stream.
//
// The runner emits a full snapshot of the assistant message up to 20 times a
// second. Blocks are mutated in place (text grows, tool status advances), so
// the renderer keeps one record per block object and prints only what is new.
// When a retry rolls a step back the blocks disappear from the snapshot; that
// is the signal to print a notice and forget the step.

import type { AssistantMessage, Block, Usage } from '@shared/types'

type Tone = 'dim' | 'bold' | 'cyan' | 'green' | 'red' | 'yellow' | 'magenta' | 'grey'

const CODES: Record<Tone, string> = {
  dim: '2',
  bold: '1',
  cyan: '36',
  green: '32',
  red: '31',
  yellow: '33',
  magenta: '35',
  grey: '90'
}

export function paint(text: string, tone: Tone, color: boolean): string {
  return color ? `\u001b[${CODES[tone]}m${text}\u001b[0m` : text
}

type ToolBlock = Extract<Block, { type: 'tool' }>

interface BlockState {
  /** Characters of text already written. */
  written: number
  /** Last tool status this renderer reported. */
  status?: string
}

const PREVIEW_KEYS = ['command', 'path', 'pattern', 'name', 'prompt', 'goal', 'task']

function preview(block: ToolBlock): string {
  for (const key of PREVIEW_KEYS) {
    const v = block.input?.[key]
    if (typeof v === 'string' && v.trim()) return v.replace(/\s+/g, ' ').trim().slice(0, 120)
  }
  const json = JSON.stringify(block.input ?? {})
  return json.length > 2 ? json.slice(0, 120) : ''
}

function firstLine(text: string, max = 160): string {
  const line = (text ?? '').split(/\r?\n/).find((l) => l.trim()) ?? ''
  const trimmed = line.trim()
  return trimmed.length > max ? `${trimmed.slice(0, max - 1)}…` : trimmed
}

function countLines(text: string): number {
  return (text ?? '').split(/\r?\n/).filter((l) => l.length).length
}

export function formatUsage(usage: Usage | undefined): string {
  if (!usage) return ''
  const parts: string[] = []
  if (usage.inputTokens) parts.push(`${usage.inputTokens.toLocaleString('en-US')} in`)
  if (usage.outputTokens) parts.push(`${usage.outputTokens.toLocaleString('en-US')} out`)
  if (usage.cacheReadTokens) parts.push(`${usage.cacheReadTokens.toLocaleString('en-US')} cached`)
  return parts.join(' · ')
}

export class Renderer {
  private state = new Map<Block, BlockState>()
  /** True once anything has been written for the current turn. */
  private wrote = false

  constructor(
    private readonly color: boolean,
    private readonly showReasoning: boolean
  ) {}

  /** Print everything in this snapshot that has not been printed yet. */
  render(message: AssistantMessage): void {
    this.detectRollback(message)

    for (const block of message.blocks) {
      const known = this.state.get(block)
      if (block.type === 'text') this.renderText(block, known)
      else if (block.type === 'reasoning') this.renderReasoning(block, known)
      else this.renderTool(block, known)
    }
  }

  private detectRollback(message: AssistantMessage): void {
    if (!this.state.size) return
    const live = new Set(message.blocks)
    for (const block of this.state.keys()) {
      if (live.has(block)) continue
      // the step was retried after a cut-off stream: start the record over
      this.state.clear()
      process.stdout.write(`\n${paint('· retrying the step', 'grey', this.color)}\n`)
      return
    }
  }

  private renderText(block: Extract<Block, { type: 'text' }>, known: BlockState | undefined): void {
    const next = known ?? { written: 0 }
    if (!known) this.state.set(block, next)
    if (block.text.length <= next.written) return
    process.stdout.write(block.text.slice(next.written))
    next.written = block.text.length
    this.wrote = true
  }

  private renderReasoning(block: Extract<Block, { type: 'reasoning' }>, known: BlockState | undefined): void {
    const next = known ?? { written: 0 }
    if (!known) this.state.set(block, next)
    if (block.text.length <= next.written) return
    const delta = block.text.slice(next.written)
    next.written = block.text.length
    if (!this.showReasoning) return
    process.stdout.write(paint(delta, 'grey', this.color))
  }

  private renderTool(block: ToolBlock, known: BlockState | undefined): void {
    const next = known ?? { written: 0 }
    if (!known) this.state.set(block, next)
    if (next.status === block.status) return
    // 'pending' and 'awaiting_approval' are the same visible beat: the card is up
    if (next.status === 'pending' && block.status === 'awaiting_approval') {
      next.status = block.status
      return
    }
    next.status = block.status

    if (block.status === 'pending' || block.status === 'awaiting_approval') {
      const args = preview(block)
      process.stdout.write(
        `\n${paint('⏺', 'cyan', this.color)} ${paint(block.name, 'bold', this.color)}${args ? ` ${paint(args, 'dim', this.color)}` : ''}\n`
      )
      this.wrote = true
      return
    }
    if (block.status === 'running') return

    const output = block.output ?? ''
    const glyph = block.status === 'done' ? '⎿' : block.isError ? '✗' : '·'
    const summary = firstLine(output) || block.status
    process.stdout.write(`  ${paint(`${glyph} ${summary}`, block.isError ? 'red' : 'grey', this.color)}`)
    const lines = countLines(output)
    if (lines > 1) process.stdout.write(paint(` (+${lines - 1} lines)`, 'grey', this.color))
    process.stdout.write('\n')
  }

  /** A blank line between the reply and whatever comes next. */
  finish(): void {
    if (this.wrote) process.stdout.write('\n')
    this.wrote = false
  }

  /** Forget everything between turns. */
  reset(): void {
    this.state.clear()
    this.wrote = false
  }
}