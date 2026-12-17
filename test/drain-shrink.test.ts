import { beforeEach, describe, expect, test } from 'bun:test'
import { createMockContext } from '@danio-app/plugin'
import { parseConfig } from '../src/config.ts'
import { createReconciler } from '../src/scaler.ts'
import { forgetTokenInstalls } from '../src/snapshot.ts'

beforeEach(() => forgetTokenInstalls())

function makeElasticHarness(opts: {
  cfg?: Record<string, unknown>
  devices: Array<{ id: string, name: string, hostname: string, working: any, render?: boolean }>
  containers: Array<{ uuid: string, status: string }>
  replicaNum: number
  depStatus?: string
  packs?: Array<{ device: string, jobId: string, state: string, size?: number, sent?: number }>
  activeJobs?: number
  now?: () => number
  initialState?: Record<string, unknown>
}) {
  let depReplica = opts.replicaNum
  let depStatus = opts.depStatus ?? (depReplica > 0 ? 'running' : 'stopped')
  const containers = opts.containers.map(c => ({ ...c }))
  const devices = opts.devices.map(d => ({
    id: d.id,
    tokenId: 't1',
    online: true,
    name: d.name,
    hostname: d.hostname,
    working: d.working,
    settings: { render: d.render ?? true },
  }))
  const stoppedContainers: Array<{ uuid: string, decreaseReplica?: boolean }> = []
  const setReplicasCalls: Array<{ uuid: string, replicas: number }> = []
  const packs = opts.packs ?? []

  const api: any = {
    get: async (path: string) => {
      if (path === '/api/v1/tokens') {
        return [{ id: 't1', name: 'autodl', kind: 'device', access: 'viewer', multi: true, kept: true, revoked: false }]
      }
      if (path === '/api/v1/tokens/t1/install') {
        return {
          token: { id: 't1', name: 'autodl' },
          secret: 'tok-secret',
          install: [{ address: 'https://host.invalid', linux: 'curl -fsSL https://host.invalid/install.sh | sh -s -- -e https://host.invalid -t tok-secret' }],
        }
      }
      if (path === '/api/v1/devices') return devices
      if (path.startsWith('/api/v1/jobs?')) {
        const items = Array.from({ length: opts.activeJobs ?? 1 }, (_, i) => ({
          job: { id: `job-${i + 1}`, name: `Job ${i + 1}`, settings: { frames: '1-100' } },
          render: { state: 'running', version: 1 },
          frames: 10,
          total: 100,
        }))
        return { items }
      }
      if (path.startsWith('/api/v1/jobs/job-')) {
        return {
          job: { id: 'job-1', name: 'Job 1', settings: { frames: '1-100' } },
          render: { state: 'running', version: 1 },
          chunks: Array.from({ length: 10 }, (_, idx) => ({ index: idx, state: idx < 3 ? 'running' : 'pending', assignee: idx < 3 ? devices[idx]?.id : undefined })),
          framePacks: [],
        }
      }
      if (path.startsWith('/api/v1/frame-packs')) {
        const q = new URL(`http://x${path}`).searchParams.get('devices') ?? ''
        const ids = new Set(q.split(',').filter(Boolean))
        return packs.filter(p => ids.has(p.device))
      }
      throw new Error(`unexpected GET ${path}`)
    },
    patch: async (path: string, body: any) => {
      const m = path.match(/^\/api\/v1\/devices\/([^/]+)\/settings$/)
      if (!m) throw new Error(`unexpected PATCH ${path}`)
      const dev = devices.find(d => d.id === m[1])
      if (dev && typeof body?.node?.render === 'boolean') dev.settings.render = body.node.render
      return {}
    },
  }

  const autodl: any = {
    getBalance: async () => ({ assets: 100_000 }),
    listProInstances: async () => [],
    listDeployments: async () => [{ uuid: 'dep-1', name: 'danio-autodl-ws', status: depStatus, replica_num: depReplica }],
    listDeploymentContainers: async () => containers,
    setDeploymentReplicas: async (uuid: string, replicas: number) => {
      setReplicasCalls.push({ uuid, replicas })
      depReplica = replicas
      if (replicas === 0) {
        depStatus = 'stopped'
        for (const c of containers) c.status = 'shutdown'
      }
    },
    stopDeploymentContainer: async (uuid: string, stopOpts?: { decreaseReplica?: boolean }) => {
      stoppedContainers.push({ uuid, decreaseReplica: stopOpts?.decreaseReplica })
      const c = containers.find(x => x.uuid === uuid)
      if (c) c.status = 'shutdown'
      if (stopOpts?.decreaseReplica && depReplica > 0) depReplica--
      if (depReplica === 0) depStatus = 'stopped'
    },
    deleteDeployment: async () => ({}),
  }

  const cfg = parseConfig({
    autodlToken: 'dev-token',
    backend: 'elastic',
    autoScale: false,
    manualReplicas: 5,
    idleShutdownMinutes: 5,
    exposeWeb6006: false,
    ...opts.cfg,
  })
  const ctx = createMockContext({
    state: {
      'autodl.v2': {
        tokenId: 't1',
        tokenName: 'autodl',
        trackedTokenIds: ['t1'],
        deploymentUuid: 'dep-1',
        ...opts.initialState,
      },
    },
    api,
  })
  const rec = createReconciler({ ctx, cfg, autodl, now: opts.now ?? (() => 1_000_000) })
  return { rec, ctx, devices, containers, stoppedContainers, setReplicasCalls, getReplica: () => depReplica }
}

describe('incremental per-container drain, non-blocking partial shrink, and zero-cloud drain exit', () => {
  test('drainAll immediately stops already-idle elastic containers while busy ones finish, then stops remaining on next tick', async () => {
    let clock = 1_000_000
    const h = makeElasticHarness({
      now: () => clock,
      replicaNum: 3,
      containers: [
        { uuid: 'c-busy-0001', status: 'running' },
        { uuid: 'c-idle-0002', status: 'running' },
        { uuid: 'c-idle-0003', status: 'running' },
      ],
      devices: [
        { id: 'd1', name: 'autodl-01', hostname: 'autodl-container-c-busy-0001', working: { job: 'job-1' } },
        { id: 'd2', name: 'autodl-02', hostname: 'autodl-container-c-idle-0002', working: null },
        { id: 'd3', name: 'autodl-03', hostname: 'autodl-container-c-idle-0003', working: null },
      ],
    })

    // Click drainAll while d1 is busy and d2, d3 are already idle
    const res = await h.rec.actions.drainAll()
    expect(res.message).toContain('先行关闭 2 台已空闲实例')
    expect(h.stoppedContainers).toEqual([
      { uuid: 'c-idle-0002', decreaseReplica: true },
      { uuid: 'c-idle-0003', decreaseReplica: true },
    ])
    expect(h.setReplicasCalls).toEqual([])
    expect(h.getReplica()).toBe(1)
    // All devices paused so d1 won't claim new work after finishing
    expect(h.devices.every(d => d.settings.render === false)).toBe(true)
    expect((await h.ctx.state.get<any>('autodl.v2'))?.draining).toBe(true)

    // Once d1 finishes, next tick scales remaining deployment to 0
    h.devices[0]!.working = null
    clock += 30_000
    await h.rec.runOnce('timer')
    expect(h.setReplicasCalls).toEqual([{ uuid: 'dep-1', replicas: 0 }])
    expect(h.getReplica()).toBe(0)

    // Subsequent tick sees cloud at 0 and exits draining
    clock += 30_000
    await h.rec.runOnce('timer')
    expect((await h.ctx.state.get<any>('autodl.v2'))?.draining).toBe(false)
  })

  test('drainAll skips idle containers that still have pending frame packs', async () => {
    const h = makeElasticHarness({
      replicaNum: 3,
      containers: [
        { uuid: 'c-busy-0001', status: 'running' },
        { uuid: 'c-pack-0002', status: 'running' },
        { uuid: 'c-idle-0003', status: 'running' },
      ],
      devices: [
        { id: 'd1', name: 'autodl-01', hostname: 'autodl-container-c-busy-0001', working: { job: 'job-1' } },
        { id: 'd2', name: 'autodl-02', hostname: 'autodl-container-c-pack-0002', working: null },
        { id: 'd3', name: 'autodl-03', hostname: 'autodl-container-c-idle-0003', working: null },
      ],
      packs: [{ device: 'd2', jobId: 'job-1', state: 'uploading', size: 1000, sent: 400 }],
    })

    await h.rec.actions.drainAll()
    // Only d3 (idle + no pending packs) is stopped; d2 (uploading pack) and d1 (busy) are protected
    expect(h.stoppedContainers).toEqual([{ uuid: 'c-idle-0003', decreaseReplica: true }])
    expect(h.getReplica()).toBe(2)
  })

  test('partial elastic shrink (5 -> 2) stops idle containers immediately and only pauses excess busy ones without starving kept workers', async () => {
    const h = makeElasticHarness({
      cfg: { manualReplicas: 2 },
      replicaNum: 5,
      containers: [
        { uuid: 'c-busy-0001', status: 'running' },
        { uuid: 'c-busy-0002', status: 'running' },
        { uuid: 'c-busy-0003', status: 'running' },
        { uuid: 'c-idle-0004', status: 'running' },
        { uuid: 'c-idle-0005', status: 'running' },
      ],
      devices: [
        { id: 'd1', name: 'autodl-01', hostname: 'autodl-container-c-busy-0001', working: { job: 'job-1' }, render: true },
        { id: 'd2', name: 'autodl-02', hostname: 'autodl-container-c-busy-0002', working: { job: 'job-1' }, render: true },
        { id: 'd3', name: 'autodl-03', hostname: 'autodl-container-c-busy-0003', working: { job: 'job-1' }, render: true },
        { id: 'd4', name: 'autodl-04', hostname: 'autodl-container-c-idle-0004', working: null, render: true },
        { id: 'd5', name: 'autodl-05', hostname: 'autodl-container-c-idle-0005', working: null, render: true },
      ],
    })

    const res = await h.rec.runOnce('timer')
    expect(res.action).toBe('scaled-down')
    // Both idle containers stopped immediately (5 -> 3)
    expect(h.stoppedContainers).toEqual([
      { uuid: 'c-idle-0004', decreaseReplica: true },
      { uuid: 'c-idle-0005', decreaseReplica: true },
    ])
    expect(h.getReplica()).toBe(3)
    expect(h.setReplicasCalls).toEqual([])
    // Only 1 remaining excess busy device (d1) is paused; kept workers (d2, d3) stay render=true!
    expect(h.devices[0]!.settings.render).toBe(false)
    expect(h.devices[1]!.settings.render).toBe(true)
    expect(h.devices[2]!.settings.render).toBe(true)

    // Once d1 finishes its chunk, next tick stops d1 and reaches target 2 while d2 & d3 keep rendering
    h.devices[0]!.working = null
    const res2 = await h.rec.runOnce('timer')
    expect(res2.action).toBe('scaled-down')
    expect(h.stoppedContainers).toHaveLength(3)
    expect(h.stoppedContainers[2]).toEqual({ uuid: 'c-busy-0001', decreaseReplica: true })
    expect(h.getReplica()).toBe(2)
    expect(h.devices[1]!.settings.render).toBe(true)
    expect(h.devices[2]!.settings.render).toBe(true)
  })

  test('drainAll exits draining immediately when cloud already has 0 running instances despite ghost busy devices in danio', async () => {
    const h = makeElasticHarness({
      replicaNum: 0,
      depStatus: 'stopped',
      containers: [],
      devices: [
        { id: 'd1', name: 'autodl-01', hostname: 'autodl-container-ghost-1', working: { job: 'job-1' } },
        { id: 'd2', name: 'autodl-02', hostname: 'autodl-container-ghost-2', working: { job: 'job-1' } },
      ],
      initialState: { draining: true, drainStartedAt: 990_000 },
    })

    const res = await h.rec.actions.drainAll()
    expect(res.message).toBe('当前没有运行中的实例')
    expect((await h.ctx.state.get<any>('autodl.v2'))?.draining).toBe(false)
    expect(res.view?.notices?.some(n => n.title.includes('正在排空'))).toBe(false)
  })
})
