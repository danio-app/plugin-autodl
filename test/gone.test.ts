import { beforeEach, describe, expect, test } from 'bun:test'
import { createMockContext } from '@danio-app/plugin'
import { parseConfig } from '../src/config.ts'
import { goneDisk, resetGoneSupport } from '../src/gone.ts'
import { createReconciler } from '../src/scaler.ts'
import { forgetTokenInstalls, summarizeCloudInventory } from '../src/snapshot.ts'

beforeEach(() => {
  forgetTokenInstalls()
  resetGoneSupport()
})

const NOW = 10_000_000_000

// Three elastic containers rendering, all stopped by AutoDL (out of credit):
// the deployment still says 3 replicas.
function arrears(opts: { balanceYuan: number, goneStatus?: number }) {
  let balance = opts.balanceYuan * 1000
  let depReplica = 3
  let depStatus = 'running'
  let deps = ['dep-1']
  const containers = [1, 2, 3].map(i => ({ uuid: `c-dead-000${i}`, status: 'shutdown' }))
  const devices = [1, 2, 3].map(i => ({
    id: `d${i}`,
    tokenId: 't1',
    online: false,
    lastSeen: new Date(NOW - 60_000).toISOString(),
    name: `autodl-0${i}`,
    hostname: `autodl-container-c-dead-000${i}`,
    working: { job: 'job-1', name: 'Job 1', chunk: i - 1, frames: '1-10' } as any,
    settings: { render: true },
  }))
  const gone: Array<{ id: string, disk: string }> = []
  const setReplicas: Array<{ uuid: string, replicas: number }> = []
  const created: number[] = []
  let pending = 0 // chunks waiting, as danio counts them
  const api: any = {
    get: async (path: string) => {
      if (path === '/api/v1/tokens') return [{ id: 't1', name: 'autodl', kind: 'device', access: 'viewer', multi: true, kept: true, revoked: false }]
      if (path === '/api/v1/tokens/t1/install') {
        return {
          token: { id: 't1', name: 'autodl' },
          secret: 'tok-secret',
          install: [{ address: 'https://host.invalid', linux: 'curl -fsSL https://host.invalid/install.sh | sh -s -- -e https://host.invalid -t tok-secret' }],
        }
      }
      if (path === '/api/v1/devices') return devices
      if (path.startsWith('/api/v1/jobs?')) {
        return { items: [{ job: { id: 'job-1', name: 'Job 1', settings: { frames: '1-30' } }, render: { state: 'running', version: 1 }, frames: 6, total: 30 }] }
      }
      if (path.startsWith('/api/v1/jobs/job-')) {
        return {
          job: { id: 'job-1', name: 'Job 1', settings: { frames: '1-30' } },
          render: { state: 'running', version: 1 },
          chunks: [0, 1, 2].map(idx => pending > idx
            ? { index: idx, state: 'pending' }
            : { index: idx, state: 'running', assignee: devices[idx]!.id }),
          framePacks: [],
        }
      }
      if (path.startsWith('/api/v1/frame-packs')) return []
      throw new Error(`unexpected GET ${path}`)
    },
    post: async (path: string, body: any) => {
      const m = path.match(/^\/api\/v1\/devices\/([^/]+)\/gone$/)
      if (!m) throw new Error(`unexpected POST ${path}`)
      if (opts.goneStatus) throw new Error(`${opts.goneStatus} Not Found`)
      gone.push({ id: m[1]!, disk: body.disk })
      const dev = devices.find(d => d.id === m[1])!
      const had = dev.working ? 1 : 0
      dev.working = null
      pending += had
      return { letGo: had }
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
    getBalance: async () => ({ assets: balance }),
    listProInstances: async () => [],
    listDeployments: async () => deps.map(uuid => uuid === 'dep-1'
      ? { uuid, name: 'danio-autodl-ws', status: depStatus, replica_num: depReplica }
      : { uuid, name: 'danio-autodl-ws-2', status: 'running', replica_num: created.at(-1) ?? 0 }),
    listDeploymentContainers: async (uuid: string) => uuid === 'dep-1' ? containers : [],
    setDeploymentReplicas: async (uuid: string, replicas: number) => {
      setReplicas.push({ uuid, replicas })
      if (uuid !== 'dep-1') return
      depReplica = replicas
      if (replicas === 0) {
        depStatus = 'stopped'
        containers.length = 0
      }
    },
    createDeployment: async (o: any) => {
      created.push(o.replicaNum)
      deps = [...deps, 'dep-2']
      return 'dep-2'
    },
    stopDeploymentContainer: async () => ({}),
    deleteDeployment: async () => ({}),
  }
  const cfg = parseConfig({
    autodlToken: 'dev-token',
    backend: 'elastic',
    autoScale: true,
    replicas: 3,
    minBalanceYuan: 20,
    idleShutdownMinutes: 5,
    exposeWeb6006: false,
  })
  const ctx = createMockContext({
    state: { 'autodl.v2': { tokenId: 't1', tokenName: 'autodl', trackedTokenIds: ['t1'], deploymentUuid: 'dep-1' } },
    api,
  })
  let clock = NOW
  const rec = createReconciler({ ctx, cfg, autodl, now: () => clock })
  return {
    rec, ctx, gone, setReplicas, created, devices,
    recharge: (yuan: number) => { balance = yuan * 1000 },
    // past the balance's 60 s cache
    tick: () => { clock += 61_000 },
  }
}

describe('machines stopped or released are told to danio', () => {
  test('all stopped mid-render, out of credit: each device told once as lost, no machines opened', async () => {
    const h = arrears({ balanceYuan: 1 })
    await h.rec.runOnce('timer')
    expect(h.gone).toEqual([{ id: 'd1', disk: 'lost' }, { id: 'd2', disk: 'lost' }, { id: 'd3', disk: 'lost' }])
    expect(h.setReplicas).toEqual([])
    expect(h.created).toEqual([])
    // told once, not every round
    h.tick()
    await h.rec.runOnce('timer')
    expect(h.gone.length).toBe(3)
    expect(h.created).toEqual([])
  })

  test('recharged: the dead deployment goes to 0, then the shots waiting get machines again', async () => {
    const h = arrears({ balanceYuan: 1 })
    await h.rec.runOnce('timer')
    h.recharge(500)
    h.tick()
    await h.rec.runOnce('timer')
    // its 3 slots held by stopped containers: setting 3 again would start none
    expect(h.setReplicas).toEqual([{ uuid: 'dep-1', replicas: 0 }])
    h.tick()
    await h.rec.runOnce('timer')
    expect(h.created.length).toBe(1)
    expect(h.created[0]).toBeGreaterThan(0)
  })

  test('an older host without the call: warned once, the plugin goes on', async () => {
    const h = arrears({ balanceYuan: 500, goneStatus: 404 })
    await h.rec.runOnce('timer')
    h.tick()
    await h.rec.runOnce('timer')
    expect(h.gone).toEqual([])
    const warns = (h.ctx as any).logs.filter((l: any) => l.args.join(' ').includes('不能报告停机'))
    expect(warns.length).toBe(1)
  })

  test('a Pro instance stopped keeps its disk; released, or an elastic container stopped, loses it', () => {
    const state: any = { proInstances: ['p-stop-0001', 'p-gone-0002', 'p-run-00003'], deploymentUuid: 'dep-1' }
    const inv = summarizeCloudInventory(state, {
      proList: [
        { uuid: 'p-stop-0001', name: 'autodl-p1', status: 'shutdown' } as any,
        { uuid: 'p-gone-0002', name: 'autodl-p2', status: 'released' } as any,
        { uuid: 'p-run-00003', name: 'autodl-p3', status: 'running' } as any,
      ],
      depList: [{ uuid: 'dep-1', name: 'd', status: 'running', replica_num: 2 } as any],
      elasticContainersByDep: { 'dep-1': [{ uuid: 'c-dead-0001', status: 'shutdown' }, { uuid: 'c-live-0002', status: 'running' }] },
    })
    const dev = (name: string, hostname = '') => ({ id: name, name, hostname }) as any
    expect(goneDisk(dev('autodl-p1'), inv)).toBe('kept')
    expect(goneDisk(dev('autodl-p2'), inv)).toBe('lost')
    expect(goneDisk(dev('autodl-p3'), inv)).toBeUndefined()
    expect(goneDisk(dev('e1', 'autodl-container-c-dead-0001'), inv)).toBe('lost')
    expect(goneDisk(dev('e2', 'autodl-container-c-live-0002'), inv)).toBeUndefined()
    // the dead container's slot is no machine
    expect(inv.mainReplicas).toBe(1)
    expect(inv.mainDeadSlots).toBe(1)
    // at 0 it holds none, nor of those asked for since, though still listed
    const at = (replica_num: number, more: any = {}) => summarizeCloudInventory({ ...state, ...more }, {
      proList: [], depList: [{ uuid: 'dep-1', status: 'running', replica_num } as any],
      elasticContainersByDep: { 'dep-1': [{ uuid: 'c-dead-0001', status: 'shutdown' }] },
    })
    expect(at(0).mainDeadSlots).toBe(0)
    expect(at(2, { freedContainers: ['c-dead-0001'] })).toMatchObject({ mainDeadSlots: 0, mainReplicas: 2 })
  })
})
