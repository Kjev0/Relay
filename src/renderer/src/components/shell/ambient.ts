// Shared ambient clock capped at 30 fps. CSS keyframes tick at the display rate (165 Hz on the dev
// machine) and every tick re-blurs the glass above; a 30 fps JS clock cut GPU-process CPU about 5x for
// the same visual (report 02, section 6.2). The clock only runs while someone is subscribed, and its
// time survives pauses so motion resumes where it stopped.

type Tick = (seconds: number) => void

const FRAME_MS = 1000 / 30
const subscribers = new Set<Tick>()
let raf = 0
let last = 0
// start somewhere random so each launch shows a slightly different arrangement
let elapsed = Math.random() * 600

function loop(now: number): void {
  raf = requestAnimationFrame(loop)
  if (last && now - last < FRAME_MS - 1) return
  const dt = last ? Math.min(now - last, 100) : FRAME_MS
  last = now
  elapsed += dt / 1000
  for (const fn of subscribers) fn(elapsed)
}

function sync(): void {
  if (subscribers.size > 0 && !raf) {
    last = 0
    raf = requestAnimationFrame(loop)
  } else if (subscribers.size === 0 && raf) {
    cancelAnimationFrame(raf)
    raf = 0
  }
}

/** Subscribe to ambient time in seconds. The callback runs once immediately with the current time. */
export function onAmbientTick(fn: Tick): () => void {
  subscribers.add(fn)
  fn(elapsed)
  sync()
  return () => {
    subscribers.delete(fn)
    sync()
  }
}

/** Current ambient time, for painting a pose without subscribing. */
export function ambientNow(): number {
  return elapsed
}
