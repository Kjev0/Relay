// One stdin line queue shared by the prompt and the approval cards.
//
// readline's question() cannot be used for this: the agent holds the turn while
// an approval waits, so both readers pull from the same stream, and piped input
// arrives faster than either reader asks. Reading the async iterator once and
// queueing the lines keeps every answer in order whether stdin is a terminal or
// a pipe.

import { createInterface, type Interface } from 'node:readline'

export class LineReader {
  private readonly rl: Interface
  private readonly queue: string[] = []
  private waiters: ((line: string | null) => void)[] = []
  private closed = false

  constructor(input: NodeJS.ReadableStream = process.stdin) {
    this.rl = createInterface({ input, terminal: false, historySize: 500 })
    this.rl.on('line', (line) => {
      const waiter = this.waiters.shift()
      if (waiter) waiter(line)
      else this.queue.push(line)
    })
    this.rl.on('close', () => {
      this.closed = true
      for (const waiter of this.waiters.splice(0)) waiter(null)
    })
  }

  /** Next line, or null at end of input. */
  next(): Promise<string | null> {
    const queued = this.queue.shift()
    if (queued !== undefined) return Promise.resolve(queued)
    if (this.closed) return Promise.resolve(null)
    return new Promise((resolve) => this.waiters.push(resolve))
  }

  close(): void {
    this.rl.close()
  }
}