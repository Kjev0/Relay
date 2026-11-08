import type { Listener, Off } from '../contracts'

/** Minimal typed event emitter used by all main-process services. */
export class Emitter<T> {
  private listeners = new Set<Listener<T>>()

  on(cb: Listener<T>): Off {
    this.listeners.add(cb)
    return () => {
      this.listeners.delete(cb)
    }
  }

  emit(value: T): void {
    for (const cb of this.listeners) {
      try {
        cb(value)
      } catch (err) {
        console.error('[emitter] listener failed', err)
      }
    }
  }
}
