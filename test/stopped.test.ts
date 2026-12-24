import { expect, test } from 'bun:test'
import { createMockContext } from '@danio-app/plugin'
import type { AutoDLClientLike, AutoDLContainer, AutoDLDeployment, GpuStockEntry } from '../src/autodl.ts'
import { parseConfig, type AutoDLSettings } from '../src/config.ts'
import { createReconciler } from '../src/scaler.ts'

function harness(opts: {
  state: Record<string, unknown>
  deps: AutoDLDeployment[]
  containers?: Record<string, AutoDLContainer[]>
  stock?: Record<string, Record<string, GpuStockEntry>>
  cfg?: Record<string, unknown>
}) {
  const calls: string[] = []
  const ctx = createMockContext<AutoDLSettings>({
    state: { 'autodl.v2': { tokenId: 'tok-1', tokenName: 'autodl', proInstances: [], ...opts.state } },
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
        if (p.startsWith('/api/v1/jobs?')) return { items: [] }
        if (p === '/api/v1/devices') return []
        throw new Error(`unexpected GET ${p}`)
      },
      patch: async () => ({}),
    },
  })
  const autodl: AutoDLClientLike = {
    getBalance: async () => ({ assets: 100_000 }),
    listProInstances: async () => [],
    createProInstance: async () => 'p',
    powerOnProInstance: async () => {},
    powerOffProInstance: async () => {},
    releaseProInstance: async () => {},
    listDeployments: async () => opts.deps,
    createDeployment: async () => 'new',
    deleteDeployment: async (uuid) => {
      calls.push(`delete ${uuid}`)
      opts.deps.splice(opts.deps.findIndex(d => d.uuid === uuid), 1)
    },
    setDeploymentReplicas: async (uuid, n) => { calls.push(`scale ${uuid} ${n}`) },
    listDeploymentContainers: async uuid => opts.containers?.[uuid] ?? [],
    stopDeploymentContainer: async (uuid) => { calls.push(`stop ${uuid}`) },
    getRegionGpuStock: async (region) => {
      calls.push(`stock ${region}`)
      const s = opts.stock?.[region]
      if (!s) throw new Error('unavailable')
      return s
    },
  }
  const cfg = parseConfig({ autodlToken: 't', backend: 'elastic', gpuPreset: 'RTX 5090 (32G)', autoScale: true, maxReplicas: 25, idleShutdownMinutes: 0, exposeWeb6006: false, ...opts.cfg })
  return { calls, ctx, rec: createReconciler({ ctx, autodl, cfg }) }
}

// A machine opened by hand has a deployment of its own; stopped, the empty
// deployment stayed in AutoDL's console for ever.
test('a deployment opened by hand is deleted once all its machines are stopped', async () => {
  const deps: AutoDLDeployment[] = [
    { uuid: 'main', status: 'running', replica_num: 0 },
    { uuid: 'done', status: 'running', replica_num: 0 },
    { uuid: 'stopped', status: 'stopped', replica_num: 0 },
    { uuid: 'live', status: 'running', replica_num: 1 },
    { uuid: 'leaving', status: 'running', replica_num: 0 },
    { uuid: 'someone-elses', status: 'stopped', replica_num: 0 },
  ]
  const { calls, ctx, rec } = harness({
    state: { deploymentUuid: 'main', extraDeployments: ['done', 'stopped', 'live', 'leaving'] },
    deps,
    containers: {
      done: [{ uuid: 'done-c1', status: 'stopped' }],
      live: [{ uuid: 'live-c1', status: 'running' }],
      leaving: [{ uuid: 'leaving-c1', status: 'running' }],
    },
  })
  await rec.runOnce('timer')
  expect(calls.filter(c => c.startsWith('delete'))).toEqual(['delete done', 'delete stopped'])
  expect((await ctx.state.get<{ extraDeployments?: string[] }>('autodl.v2'))?.extraDeployments).toEqual(['live', 'leaving'])
})

test('with autoscaling paused too', async () => {
  const { calls, ctx, rec } = harness({
    state: { paused: true, extraDeployments: ['done', 'live'] },
    deps: [{ uuid: 'done', status: 'running', replica_num: 0 }, { uuid: 'live', status: 'running', replica_num: 1 }],
  })
  await rec.runOnce('timer')
  expect(calls).toEqual(['delete done'])
  expect(await ctx.state.get('autodl.v2')).toMatchObject({ paused: true, extraDeployments: ['live'] })
})

const waiting = {
  state: { deploymentUuid: 'main' },
  deps: [{ uuid: 'main', status: 'running', replica_num: 25 }],
  containers: { main: [{ uuid: 'c1', status: 'running' }, { uuid: 'c2', status: 'scheduling' }] },
}
const notice = async (h: ReturnType<typeof harness>) => (await h.rec.buildView()).notices?.find(n => n.title.includes('缺货')) as { title: string, body?: string, pin?: string } | undefined

test('machines AutoDL has none of are said to be out of stock, with what is left', async () => {
  const h = harness({ ...waiting, cfg: { fallbackRegions: 'westDC3' }, stock: { beijingDC2: { 'RTX 5090': { idle: 0, total: 120 } }, westDC3: { 'RTX 4090': { idle: 9, total: 9 } } } })
  const n = await notice(h)
  expect(n?.title).toBe('AutoDL RTX 5090 缺货，还差 24 台')
  expect(n?.body).toContain('北京B区余 0/120 张，西北B区余 0/0 张')
  expect(n?.pin).toBe('stock')
})

test('no shortage is claimed with cards idle, the stock unknown, or nothing waited for', async () => {
  expect(await notice(harness({ ...waiting, stock: { beijingDC2: { 'RTX 5090': { idle: 30, total: 120 } } } }))).toBeUndefined()
  expect(await notice(harness({ ...waiting }))).toBeUndefined()
  expect(await notice(harness({ ...waiting, stock: { beijingDC2: {} } }))).toBeUndefined()
  const none = harness({ ...waiting, deps: [{ uuid: 'main', status: 'running', replica_num: 1 }] })
  expect(await notice(none)).toBeUndefined()
  expect(none.calls).toEqual([])
})
