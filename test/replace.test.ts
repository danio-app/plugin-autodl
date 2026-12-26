import { expect, test } from 'bun:test'
import { createMockContext } from '@danio-app/plugin'
import type { AutoDLClientLike, AutoDLDeployment } from '../src/autodl.ts'
import { parseConfig, type AutoDLSettings } from '../src/config.ts'
import { createReconciler } from '../src/scaler.ts'

// The GPU (here the price) changed while chunks wait: the old deployment
// doesn't keep the new kind waiting until it is at 0: the machines wanted
// come from a new deployment right away. The old ones go on while it has
// none (out of stock, starting), then go one for one: the idle one at
// once, the busy one when done with its chunk.
test('a changed GPU or price replaces the deployment at once while chunks wait', async () => {
  const calls: string[] = []
  const deps: AutoDLDeployment[] = []
  const live: Record<string, string[]> = {}
  type Dev = { id: string, name: string, hostname: string, online: boolean, tokenId: string, working: unknown, settings: { render: boolean } }
  const devices: Dev[] = []
  let pending = true
  const ctx = createMockContext<AutoDLSettings>({
    state: { 'autodl.v2': { tokenId: 'tok-1', tokenName: 'autodl', proInstances: [] } },
    api: {
      get: async (p) => {
        if (p.startsWith('/api/v1/frame-packs?')) throw new Error('404 page not found')
        if (p === '/api/v1/tokens') return [{ id: 'tok-1', name: 'autodl', kind: 'device', access: 'viewer', multi: true, kept: true, revoked: false }]
        if (p === '/api/v1/tokens/tok-1/install') {
          return {
            token: { id: 'tok-1', name: 'autodl' },
            secret: 'dnt1.ws.tok',
            install: [{ address: 'https://studio.example', linux: 'curl -fsSL https://studio.example/install.sh | sh -s -- -e https://studio.example -t dnt1.ws.tok' }],
          }
        }
        if (p.startsWith('/api/v1/jobs?')) return { items: [{ job: { id: 'j1', settings: { chunkSize: 10 } }, render: { state: 'running' }, total: 40, frames: 0 }] }
        if (p === '/api/v1/jobs/j1') {
          return {
            chunks: [
              { index: 0, state: 'running', assignee: 'd1', count: 10, done: 3 },
              ...(pending ? [{ index: 1, state: 'pending', count: 10, done: 0 }, { index: 2, state: 'pending', count: 10, done: 0 }] : []),
            ],
            framePacks: [],
          }
        }
        if (p === '/api/v1/devices') return devices
        throw new Error(`unexpected GET ${p}`)
      },
      patch: async (p, body: any) => {
        const d = devices.find(x => p === `/api/v1/devices/${x.id}/settings`)
        if (d && typeof body?.node?.render === 'boolean') d.settings = { render: body.node.render }
        return {}
      },
    },
  })
  let seq = 0
  const autodl: AutoDLClientLike = {
    getBalance: async () => ({ assets: 100_000 }),
    listProInstances: async () => [],
    createProInstance: async () => 'p',
    powerOnProInstance: async () => {},
    powerOffProInstance: async () => {},
    releaseProInstance: async () => {},
    listDeployments: async () => deps,
    createDeployment: async (d) => {
      const uuid = `new${++seq}`
      calls.push(`create-dep ${uuid} ${d.replicaNum}`)
      deps.push({ uuid, status: 'running', replica_num: d.replicaNum })
      return uuid
    },
    deleteDeployment: async (uuid) => {
      calls.push(`delete-dep ${uuid}`)
      deps.splice(deps.findIndex(d => d.uuid === uuid), 1)
    },
    setDeploymentReplicas: async (uuid, n) => {
      calls.push(`scale ${uuid} ${n}`)
      const d = deps.find(x => x.uuid === uuid)
      if (d) d.replica_num = n
      if (n === 0) live[uuid] = []
    },
    listDeploymentContainers: async uuid => (live[uuid] ?? []).map(c => ({ uuid: c, status: 'running' })),
    stopDeploymentContainer: async (uuid) => {
      calls.push(`stop-container ${uuid}`)
      for (const [dep, cs] of Object.entries(live)) {
        if (cs.includes(uuid)) {
          live[dep] = cs.filter(c => c !== uuid)
          const d = deps.find(x => x.uuid === dep)
          if (d) d.replica_num = Math.max(0, Number(d.replica_num ?? 0) - 1)
        }
      }
      const i = devices.findIndex(d => d.hostname === uuid)
      if (i >= 0) devices.splice(i, 1)
    },
  }
  const base = { autodlToken: 't', backend: 'elastic', autoScale: false, manualReplicas: 2, idleShutdownMinutes: 0, exposeWeb6006: false, maxPriceYuan: 10 }
  const run = (more: Record<string, unknown> = {}) => createReconciler({ ctx, autodl, cfg: parseConfig({ ...base, ...more }) }).runOnce('timer')

  await run()
  expect(calls).toEqual(['create-dep new1 2'])
  live.new1 = ['new1-container-a1', 'new1-container-b2']
  devices.push(
    { id: 'd1', name: 'autodl-1', hostname: 'new1-container-a1', online: true, tokenId: 'tok-1', working: { job: 'j1', chunk: 0 }, settings: { render: true } },
    { id: 'd2', name: 'autodl-2', hostname: 'new1-container-b2', online: true, tokenId: 'tok-1', working: null, settings: { render: true } },
  )

  // the price changes with chunks waiting: a new deployment of 2 now
  await run({ maxPriceYuan: 12 })
  expect(calls).toEqual(['create-dep new1 2', 'create-dep new2 2'])
  expect(await ctx.state.get('autodl.v2')).toMatchObject({ deploymentUuid: 'new2', replacedDeployments: ['new1'] })

  // none of the new kind yet: the old machines go on
  await run({ maxPriceYuan: 12 })
  expect(devices.map(d => d.settings.render)).toEqual([true, true])
  expect(calls.length).toBe(2)

  // one of them there: the idle old one goes, the busy one goes on
  live.new2 = ['new2-container-c3']
  devices.push({ id: 'd3', name: 'autodl-3', hostname: 'new2-container-c3', online: true, tokenId: 'tok-1', working: null, settings: { render: true } })
  await run({ maxPriceYuan: 12 })
  expect(calls).toContain('stop-container new1-container-b2')
  expect(devices.find(d => d.id === 'd1')?.settings.render).toBe(true)
  expect(devices.find(d => d.id === 'd3')?.settings.render).toBe(true)

  // both there: the last old one takes no new chunks
  live.new2.push('new2-container-d4')
  devices.push({ id: 'd4', name: 'autodl-4', hostname: 'new2-container-d4', online: true, tokenId: 'tok-1', working: null, settings: { render: true } })
  await run({ maxPriceYuan: 12 })
  expect(devices.find(d => d.id === 'd1')?.settings.render).toBe(false)
  expect(calls).toContain('stop-container new1-container-b2')
  expect(calls.filter(c => c.startsWith('create-dep')).length).toBe(2)

  // the busy one done with its chunk: the old deployment goes to 0, then away
  devices.find(d => d.id === 'd1')!.working = null
  pending = false
  await run({ maxPriceYuan: 12 })
  expect(calls.some(c => c === 'stop-container new1-container-a1' || c === 'scale new1 0')).toBe(true)
  await run({ maxPriceYuan: 12 })
  expect(calls).toContain('delete-dep new1')
  const st = await ctx.state.get<{ replacedDeployments?: string[], retiringDeployments?: string[] }>('autodl.v2')
  expect(st?.replacedDeployments).toBeUndefined()
  expect(st?.retiringDeployments).toBeUndefined()
})

// Scaled to 0 for want of work, its stopped containers stay listed: when
// work comes back it opens again, not "to 0 first" round after round.
test('a deployment at 0 opens again though its stopped containers are still listed', async () => {
  const calls: string[] = []
  const dep: AutoDLDeployment = { uuid: 'dep1', status: 'running', replica_num: 0 }
  const ctx = createMockContext<AutoDLSettings>({
    state: { 'autodl.v2': { tokenId: 'tok-1', tokenName: 'autodl', proInstances: [], deploymentUuid: 'dep1' } },
    api: {
      get: async (p) => {
        if (p === '/api/v1/tokens') return [{ id: 'tok-1', name: 'autodl', kind: 'device', access: 'viewer', multi: true, kept: true, revoked: false }]
        if (p === '/api/v1/tokens/tok-1/install') {
          return { token: { id: 'tok-1', name: 'autodl' }, secret: 'dnt1.ws.tok', install: [{ address: 'https://studio.example', linux: 'curl -fsSL https://studio.example/install.sh | sh -s -- -e https://studio.example -t dnt1.ws.tok' }] }
        }
        if (p.startsWith('/api/v1/jobs?')) return { items: [] }
        if (p === '/api/v1/devices') return []
        throw new Error(`404 ${p}`)
      },
    },
  })
  const autodl = {
    getBalance: async () => ({ assets: 100_000 }),
    listProInstances: async () => [],
    listDeployments: async () => [dep],
    createDeployment: async () => { calls.push('create'); return 'dep2' },
    deleteDeployment: async () => { calls.push('delete') },
    setDeploymentReplicas: async (_: string, n: number) => { calls.push(`scale ${n}`); dep.replica_num = n },
    listDeploymentContainers: async () => ['dep1-c1', 'dep1-c2'].map(uuid => ({ uuid, status: 'shutdown' })),
  } as unknown as AutoDLClientLike
  const run = () => createReconciler({ ctx, autodl, cfg: parseConfig({ autodlToken: 't', backend: 'elastic', autoScale: false, manualReplicas: 2, idleShutdownMinutes: 0, exposeWeb6006: false }) }).runOnce('timer')
  await run()
  expect(calls).toEqual(['scale 2'])
  // before the new containers are listed: left as it is
  await run()
  expect(calls).toEqual(['scale 2'])
})
