import { describe, expect, test } from 'bun:test'
import { inspectQueueDemand, type QueueSnapshot } from '../src/snapshot.ts'

type Chunk = { state: string, assignee: string, pinned?: boolean, superseded?: boolean, stale: number }

// what the host counts of these chunks for its task list
function workOf(chunks: Chunk[], size: number) {
  const work = { pending: 0, pinned: {} as Record<string, number>, running: {} as Record<string, number>, again: 0, rerendering: 0 }
  for (const c of chunks) {
    if (c.superseded) continue
    if (c.state === 'done') {
      work.rerendering += c.stale
      work.again += c.stale ? size ? Math.ceil(c.stale / size) : 1 : 0
    }
    if (c.state === 'running') work.running[c.assignee] = (work.running[c.assignee] ?? 0) + 1
    if (c.state === 'pending') {
      work.pending++
      if (c.pinned && c.assignee) work.pinned[c.assignee] = (work.pinned[c.assignee] ?? 0) + 1
    }
  }
  return work
}

function queueOf(work: unknown, size: number): QueueSnapshot {
  const summary: any = { job: { id: 'j', settings: { chunkSize: size } }, render: { state: 'running' }, total: 100, frames: 40, work }
  return { totalJobs: 1, queuedJobs: 0, runningJobs: 1, activeJobs: 1, remainingFrames: 60, recentJobIds: ['j'], activeJobEntries: [{ id: 'j', state: 'running', summary }] }
}

async function demand(chunks: Chunk[], size: number, work: unknown) {
  let reads = 0
  const api: any = { get: async () => { reads++; return { chunks, rerendering: workOf(chunks, size).rerendering } } }
  const queue = queueOf(work, size)
  return { demand: await inspectQueueDemand(api, queue, ['ours', 'ours2']), pendingWork: queue.pendingWork, reads }
}

describe('chunk counts in the task list', () => {
  test('say the same as the details, without reading them', async () => {
    const states = ['pending', 'running', 'done', 'failed']
    const devices = ['', 'ours', 'ours2', 'theirs']
    let seed = 7
    const pick = (n: number) => (seed = (seed * 1103515245 + 12345) % 2147483648) % n
    for (let round = 0; round < 500; round++) {
      const size = [0, 10][pick(2)]!
      const chunks = Array.from({ length: pick(6) }, (): Chunk => {
        const state = states[pick(4)]!
        return {
          state,
          assignee: state === 'running' ? devices[1 + pick(3)]! : devices[pick(4)]!,
          pinned: pick(2) === 0,
          superseded: pick(5) === 0,
          stale: state === 'done' ? pick(3) * 7 : 0,
        }
      })
      const listed = await demand(chunks, size, workOf(chunks, size))
      const read = await demand(chunks, size, undefined)
      expect([listed.reads, read.reads]).toEqual([0, 1])
      expect({ chunks, demand: listed.demand, pendingWork: listed.pendingWork }).toEqual({ chunks, demand: read.demand, pendingWork: read.pendingWork })
    }
  })

  test('chunks all taken by other devices want none of ours', async () => {
    const chunks: Chunk[] = [{ state: 'running', assignee: 'theirs', stale: 0 }, { state: 'pending', assignee: 'theirs', pinned: true, stale: 0 }]
    expect(await demand(chunks, 10, workOf(chunks, 10))).toEqual({ demand: 0, pendingWork: 0, reads: 0 })
  })

  test('counts that make no sense are not taken: the details are read', async () => {
    const chunks: Chunk[] = [{ state: 'pending', assignee: '', stale: 0 }]
    for (const work of [{}, { pending: -1, again: 0, rerendering: 0 }, { pending: 1, again: 0, rerendering: 0, running: { ours: 'x' } }]) {
      expect(await demand(chunks, 10, work)).toEqual({ demand: 1, pendingWork: 1, reads: 1 })
    }
  })
})
