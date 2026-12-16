/**
 * Event gate: danio sends an event for every shot done, device joined and so
 * on; with tens of render machines that is a reconcile all the time, each one
 * reading the host's task list and paging AutoDL's containers. Events that
 * change what should run (work arriving, the queue turning busy) go through
 * at once; the rest are folded into one reconcile at most every `gapMs`.
 */

export const URGENT_EVENTS = new Set(['queue.busy', 'job.submitted'])

export const EVENT_GAP_MS = 20_000

export interface EventGate {
  /** An event of this type arrived. */
  event: (type: string) => void
  /** Stops a reconcile waiting for its turn. */
  stop: () => void
}

export function createEventGate(
  reconcile: (trigger: string) => Promise<void> | void,
  opts: { gapMs?: number, now?: () => number, setTimer?: (fn: () => void, ms: number) => unknown, clearTimer?: (t: unknown) => void } = {},
): EventGate {
  const gap = opts.gapMs ?? EVENT_GAP_MS
  const now = opts.now ?? (() => Date.now())
  const setTimer = opts.setTimer ?? ((fn, ms) => {
    const t = setTimeout(fn, ms)
    if (typeof (t as { unref?: () => void }).unref === 'function') (t as { unref: () => void }).unref()
    return t
  })
  const clearTimer = opts.clearTimer ?? (t => clearTimeout(t as ReturnType<typeof setTimeout>))
  let last = -Infinity
  let waiting: unknown = null
  let folded: string[] = []

  const run = (trigger: string) => {
    last = now()
    void reconcile(trigger)
  }

  return {
    event(type: string) {
      if (URGENT_EVENTS.has(type)) {
        if (waiting !== null) {
          clearTimer(waiting)
          waiting = null
          folded = []
        }
        run(`event:${type}`)
        return
      }
      if (!folded.includes(type)) folded.push(type)
      if (waiting !== null) return
      const wait = Math.max(0, last + gap - now())
      if (wait === 0) {
        const types = folded
        folded = []
        run(`event:${types.join(',')}`)
        return
      }
      waiting = setTimer(() => {
        waiting = null
        const types = folded
        folded = []
        run(`event:${types.join(',')}`)
      }, wait)
    },
    stop() {
      if (waiting !== null) clearTimer(waiting)
      waiting = null
      folded = []
    },
  }
}
