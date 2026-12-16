import { describe, expect, test } from 'bun:test'
import { createEventGate } from '../src/gate.ts'

function harness() {
  let t = 0
  const runs: string[] = []
  const timers: { at: number, fn: () => void }[] = []
  const gate = createEventGate(trigger => { runs.push(trigger) }, {
    gapMs: 20_000,
    now: () => t,
    setTimer: (fn, ms) => { const x = { at: t + ms, fn }; timers.push(x); return x },
    clearTimer: x => { const i = timers.indexOf(x as never); if (i >= 0) timers.splice(i, 1) },
  })
  const advance = (ms: number) => {
    t += ms
    for (const x of [...timers].sort((a, b) => a.at - b.at)) {
      if (x.at <= t) { timers.splice(timers.indexOf(x), 1); x.fn() }
    }
  }
  return { gate, runs, advance }
}

describe('event gate', () => {
  test('a burst of shot.done runs once now and once after the gap', () => {
    const h = harness()
    h.gate.event('shot.done')
    for (let i = 0; i < 50; i++) { h.advance(100); h.gate.event('shot.done') }
    h.gate.event('device.joined')
    expect(h.runs).toEqual(['event:shot.done'])
    h.advance(20_000)
    expect(h.runs).toEqual(['event:shot.done', 'event:shot.done,device.joined'])
  })
  test('urgent events go through at once and take the waiting run with them', () => {
    const h = harness()
    h.gate.event('shot.done')
    h.gate.event('shot.done')
    h.gate.event('job.submitted')
    expect(h.runs).toEqual(['event:shot.done', 'event:job.submitted'])
    h.advance(30_000)
    expect(h.runs.length).toBe(2)
  })
  test('quiet for longer than the gap: an event runs at once', () => {
    const h = harness()
    h.gate.event('job.done')
    h.advance(25_000)
    h.gate.event('job.done')
    expect(h.runs).toEqual(['event:job.done', 'event:job.done'])
  })
})
