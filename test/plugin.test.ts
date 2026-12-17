import { beforeEach, describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createMockContext } from '@danio-app/plugin'
import { AutoDLClient, AutoDLError, parseGpuStockResponse, type AutoDLClientLike, type AutoDLDeployment, type AutoDLProInstance } from '../src/autodl.ts'
import { buildBootstrapCommand, DEFAULT_FS_SHARED_DIR, DEFAULT_TMP_CACHE_DIR, parseDanioInstallCommand, pickHttpsInstall } from '../src/bootstrap.ts'
import { DEFAULT_BASE_IMAGE, isFingerprintHost, parseConfig, type AutoDLSettings } from '../src/config.ts'
import initPlugin from '../src/index.ts'
import { extractService6006Url } from '../src/view.ts'
import { estimateJobChunks, forgetTokenInstalls, INSTALL_TTL_MS, readTokenInstall } from '../src/snapshot.ts'
import { joinDirs } from '../src/view.ts'
import { computeDesired, createReconciler, inspectPendingFramePacks, inspectQueue, inspectQueueDemand, inspectTokenDiagnostic, listPendingOps, resolveTokenInstall, setDevicesRender, summarizeCloudInventory } from '../src/scaler.ts'

// each test's danio is its own: no install command carried over
beforeEach(() => forgetTokenInstalls())

test('token install commands: read once per token, again when it changed or after the TTL', async () => {
  let reads = 0
  const api = { get: async () => { reads++; return { token: {}, secret: 's', install: [] } } } as any
  const token = { id: 't1', access: 'viewer', multi: true, render: true, name: 'autodl' } as any
  await readTokenInstall(api, token, 0)
  await readTokenInstall(api, token, INSTALL_TTL_MS - 1)
  expect(reads).toBe(1)
  await readTokenInstall(api, { ...token, access: 'none' }, INSTALL_TTL_MS - 1)
  expect(reads).toBe(2)
  await readTokenInstall(api, { ...token, access: 'none' }, 2 * INSTALL_TTL_MS)
  expect(reads).toBe(3)
})

test('config table: cache and work under one folder show it once', () => {
  expect(joinDirs('/root/autodl-tmp/danio/cache', '/root/autodl-tmp/danio/work')).toBe('/root/autodl-tmp/danio（cache、work）')
  expect(joinDirs('/a/cache', '/b/work')).toBe('缓存 /a/cache · 工作 /b/work')
})

describe('config & GPU presets (v0.5.0 split + legacy compat)', () => {
  test('replica counts: auto max defaults to 10, no cap of the plugin own below 1000', () => {
    expect(parseConfig({ autodlToken: 't', autoScale: true }).replicas).toBe(10)
    expect(parseConfig({ autodlToken: 't', autoScale: true, maxReplicas: 0 }).replicas).toBe(0)
    expect(parseConfig({ autodlToken: 't', autoScale: true, maxReplicas: 250 }).replicas).toBe(250)
    expect(parseConfig({ autodlToken: 't', autoScale: true, maxReplicas: 99999 }).replicas).toBe(1000)
    expect(parseConfig({ autodlToken: 't', autoScale: false }).replicas).toBe(0)
  })

  test('parses split backend + autoScale + backend-specific DC/replicas + strips Bearer prefix', () => {
    const cfg = parseConfig({
      autodlToken: 'Bearer my-secret-tok',
      backend: 'elastic',
      autoScale: true,
      elasticDataCenter: 'beijingDC2',
      proDataCenter: 'auto',
      maxReplicas: 6,
      manualReplicas: 1,
      gpuPreset: 'PRO 6000 (96G)',
      cudaMin: 128,
      cudaMax: 132,
      fallbackGpus: 'RTX 5090, vGPU-48GB',
      fallbackRegions: 'westDC3',
      maxPriceYuan: 12.5,
    })
    expect(cfg.autodlToken).toBe('my-secret-tok')
    expect(cfg.backend).toBe('elastic')
    expect(cfg.autoScale).toBe(true)
    expect(cfg.mode).toBe('auto')
    expect(cfg.runMode).toBe('elastic:auto')
    expect(cfg.dataCenter).toBe('beijingDC2')
    expect(cfg.dcList).toEqual(['beijingDC2', 'westDC3'])
    expect(cfg.replicas).toBe(6)
    expect(cfg.cudaMin).toBe(128)
    expect(cfg.cudaMax).toBe(132)
    expect(cfg.gpuNames).toEqual(['RTX PRO 6000', 'RTX 5090', 'vGPU-48GB'])
    expect(cfg.maxPriceYuan).toBe(12.5)
    expect(cfg.imageUuid).toBe(DEFAULT_BASE_IMAGE)
  })

  test('remains backwards compatible with legacy runMode / dataCenter / replicas', () => {
    const cfg = parseConfig({ autodlToken: 'tok', runMode: 'elastic:auto', dataCenter: 'auto', idleShutdownMinutes: 0, replicas: 2 })
    expect(cfg.backend).toBe('elastic')
    expect(cfg.autoScale).toBe(true)
    expect(cfg.dataCenter).toBe('beijingDC2')
    expect(cfg.replicas).toBe(2)
    expect(cfg.autoScaleDown).toBe(false)
  })
})

describe('parseDanioInstallCommand & bootstrap auto tmp/fs fallback', () => {
  test('inherits every flag from danio host-generated relay install command', () => {
    const linux = "curl -fsSL https://danio.app/install.sh | sh -s -- -e https://lqk4gwrgk4ktzzizzgqzl5da4b.relay.danio.app:7422 -t dnt1.ws.sec --from official --auto-update --cache-dir '/root/autodl-tmp/danio/cache' --work-dir '/root/autodl-tmp/danio/work' --shared-cache-dir '/root/autodl-fs/danio-shared' -v 0.1.2-rc.7"
    const parsed = parseDanioInstallCommand(linux)
    expect(parsed.scriptUrl).toBe('https://danio.app/install.sh')
    expect(parsed.address).toBe('https://lqk4gwrgk4ktzzizzgqzl5da4b.relay.danio.app:7422')
    expect(parsed.token).toBe('dnt1.ws.sec')
    expect(parsed.from).toBe('official')
    expect(parsed.version).toBe('0.1.2-rc.7')
    expect(parsed.autoUpdate).toBe(true)
    expect(isFingerprintHost(parsed.address)).toBe(true)

    const cmd = buildBootstrapCommand({
      workspaceId: '01950000-0000-7000-8000-000000000001',
      install: parsed,
      foreground: true,
    })
    expect(cmd.startsWith('sh -c ')).toBe(true)
    expect(cmd).toContain('/root/autodl-fs/danio-shared')
    expect(cmd).toContain('wait "$SERVE_PID"')
  })

  test('danio kept on autodl-fs by version: copied when there, cached after install, old versions pruned', () => {
    const withVersion = parseDanioInstallCommand('curl -fsSL https://danio.app/install.sh | sh -s -- -e https://lqk4gwrgk4ktzzizzgqzl5da4b.relay.danio.app:7422 -t dnt1.ws.sec -v 0.1.2-rc.10')
    const cmd = buildBootstrapCommand({ workspaceId: 'ws-1', install: withVersion, foreground: false })
    expect(cmd).toContain('--binary')
    expect(cmd).toContain('/root/autodl-fs/danio-bin/0.1.2-rc.10/danio')
    expect(cmd).toContain('tail -n +4')
    expect(cmd).toContain('_fresh=1')
    expect(cmd).toContain('$(hostname')
    const noVersion = parseDanioInstallCommand('curl -fsSL https://host.example/install.sh | sh -s -- -e https://host.example -t dnt1.a.b')
    const plain = buildBootstrapCommand({ workspaceId: 'ws-1', install: noVersion, foreground: false })
    expect(plain).not.toContain('--binary')
    expect(plain).not.toContain('danio-bin')
    const bad = buildBootstrapCommand({ workspaceId: 'ws-1', install: { ...withVersion, version: '1.0/../../x' }, foreground: false })
    expect(bad).not.toContain('danio-bin')
    // the script parses as sh, where there is one: the foreground form is
    // `sh -c '<script>'`, checked with -n only, never run
    const sh = Bun.which('sh')
    if (sh) {
      for (const install of [withVersion, noVersion]) {
        const c = buildBootstrapCommand({ workspaceId: 'ws-1', install, foreground: true })
        expect(c.startsWith('sh -c ')).toBe(true)
        const r = Bun.spawnSync([sh, '-c', `sh -n -c ${c.slice('sh -c '.length)}`], { stdin: 'ignore', timeout: 15_000 })
        expect(r.exitCode).toBe(0)
      }
    }
  }, 30_000)

  test('auto-falls back to /root/autodl-tmp and /root/autodl-fs when token omits dirs', () => {
    const parsed = parseDanioInstallCommand('curl -fsSL https://host.example/install.sh | sh -s -- -e https://host.example -t dnt1.a.b')
    expect(parsed.cacheDir).toBe('')
    expect(parsed.sharedCacheDir).toBe('')
    const cmd = buildBootstrapCommand({ workspaceId: 'ws-1', install: parsed, foreground: false })
    expect(cmd).toContain('if [ -d /root/autodl-tmp ]')
    expect(cmd).toContain(DEFAULT_TMP_CACHE_DIR)
    expect(cmd).toContain(DEFAULT_FS_SHARED_DIR)
  })

  test('pickHttpsInstall ignores LAN http addresses and picks https', () => {
    const picked = pickHttpsInstall([
      { address: 'http://192.168.1.114:7430', linux: 'curl ...', macos: '', windows: '' },
      { address: 'https://abc.relay.danio.app:7422', linux: 'curl ...', macos: '', windows: '' },
    ])
    expect(picked?.address).toBe('https://abc.relay.danio.app:7422')
  })
})

describe('AutoDLClient balance header handling & error unwrapping', () => {
  test('getBalance omits Content-Type on empty POST and falls back to {} on RequestParameterIsWrong', async () => {
    const seen: Array<{ ct: string | null, body: unknown }> = []
    const client = new AutoDLClient('raw-tok', {
      fetchImpl: (async (_url: any, init: any) => {
        seen.push({ ct: init.headers['Content-Type'] ?? null, body: init.body ?? null })
        if (seen.length === 1) {
          return new Response(JSON.stringify({ code: 'RequestParameterIsWrong', msg: 'bad' }), { status: 200 })
        }
        return new Response(JSON.stringify({ code: 'Success', data: { assets: 88_000, voucher_balance: 5_000, accumulate: 100_000 } }), { status: 200 })
      }) as unknown as typeof fetch,
    })
    const bal = await client.getBalance()
    expect(bal.assets).toBe(88_000)
    expect(seen[0]).toEqual({ ct: null, body: null })
    expect(seen[1]).toEqual({ ct: 'application/json', body: '{}' })
  })

  test('AutoDLClient throws AutoDLError on error', async () => {
    const client = new AutoDLClient('tok', {
      fetchImpl: (async () => new Response(JSON.stringify({ code: 'Error', msg: 'no stock' }), { status: 400 })) as unknown as typeof fetch,
    })
    await expect(client.listDeployments()).rejects.toBeInstanceOf(AutoDLError)
  })
})

describe('token diagnostics, scaler lifecycle, view, actions & frame-pack guard', () => {
  test('inspectTokenDiagnostic reports auto-create when blank and parses matched token paths', async () => {
    const ctxEmpty = createMockContext<AutoDLSettings>({ api: { get: async () => [] } })
    const d1 = await inspectTokenDiagnostic(ctxEmpty.api, parseConfig({ autodlToken: 't' }), {})
    expect(d1.status).toBe('auto-create')
    expect(d1.cacheDir).toContain('/root/autodl-tmp')

    const ctxNamed = createMockContext<AutoDLSettings>({
      api: {
        get: async (p) => {
          if (p === '/api/v1/tokens') return [{ id: 'tok-9', name: 'my-autodl', kind: 'device', access: 'none', multi: true, kept: true, revoked: false }]
          if (p === '/api/v1/tokens/tok-9/install') {
            return {
              token: { id: 'tok-9', name: 'my-autodl', multi: true, kept: true },
              secret: 'dnt1.ws.real',
              install: [{
                address: 'https://studio.danio.example',
                linux: "curl -fsSL https://studio.danio.example/install.sh | sh -s -- -e https://studio.danio.example -t dnt1.ws.real --from official --cache-dir '/root/autodl-tmp/danio/cache' --shared-cache-dir '/root/autodl-fs/cache'",
              }],
            }
          }
          throw new Error(`unexpected ${p}`)
        },
      },
    })
    const d2 = await inspectTokenDiagnostic(ctxNamed.api, parseConfig({ autodlToken: 't', danioToken: 'my-autodl' }), {})
    expect(d2.status).toBe('ready')
    expect(d2.address).toBe('https://studio.danio.example')
    expect(d2.sharedCacheDir).toBe('/root/autodl-fs/cache')
  })

  test('pro backend opens PRO 6000, holds shutdown while frame packs upload, shows token table in view, then powers off and releases', async () => {
    const instances = new Map<string, AutoDLProInstance>()
    const createPayloads: any[] = []
    const patchedSettings: Array<{ path: string, body: any }> = []
    const released: string[] = []
    let devices: any[] = []
    let framePackState = 'uploading'

    const ctx = createMockContext<AutoDLSettings>({
      workspace: { id: '01950000-0000-7000-8000-000000000001', name: 'SIKCloud', addresses: ['https://abc.relay.danio.app:7422'] },
      api: {
        get: async (p) => {
          if (p.startsWith('/api/v1/frame-packs?')) throw new Error('404 page not found')
          if (p.startsWith('/api/v1/jobs?')) return { items: [{ job: { id: 'j1' }, total: 10, frames: 10, render: { state: 'done' } }] }
          if (p === '/api/v1/jobs/j1') {
            return {
              framePacks: [{ jobId: 'j1', chunk: 0, device: 'dev-1', state: framePackState, size: 1000, sent: framePackState === 'done' ? 1000 : 400 }],
            }
          }
          if (p === '/api/v1/devices') return devices
          if (p === '/api/v1/tokens') return [{ id: 'tok-p', name: 'autodl', kind: 'device', access: 'none', multi: true, kept: true, revoked: false }]
          if (p === '/api/v1/tokens/tok-p/install') {
            return {
              token: { id: 'tok-p', name: 'autodl' },
              secret: 'dnt1.ws.pro',
              install: [{
                address: 'https://lqk4gwrgk4ktzzizzgqzl5da4b.relay.danio.app:7422',
                linux: "curl -fsSL https://danio.app/install.sh | sh -s -- -e https://lqk4gwrgk4ktzzizzgqzl5da4b.relay.danio.app:7422 -t dnt1.ws.pro --cache-dir '/root/autodl-tmp/danio/cache' --shared-cache-dir '/root/autodl-fs/danio-shared' -v 0.1.2-rc.7",
              }],
            }
          }
          throw new Error(`unexpected GET ${p}`)
        },
        patch: async (path, body: any) => {
          patchedSettings.push({ path, body })
          const id = path.split('/')[4]
          const d = devices.find(x => x.id === id)
          if (d) d.settings = { node: { render: body.node.render } }
          return {}
        },
      },
    })

    const autodl: AutoDLClientLike = {
      getBalance: async () => ({ assets: 150_500, voucher_balance: 10_000, accumulate: 500_000 }),
      listDeployments: async () => [],
      createDeployment: async () => 'dep-0',
      setDeploymentReplicas: async () => ({}),
      stopDeploymentContainer: async () => ({}),
      listProInstances: async () => [...instances.values()],
      createProInstance: async (opts) => {
        createPayloads.push(opts)
        const uuid = `pro-${instances.size + 1}`
        instances.set(uuid, { uuid, name: opts.instanceName, status: 'running', gpu_name: 'RTX PRO 6000', region_sign: 'beijingDC2', price_per_hour: 9800 })
        return uuid
      },
      powerOnProInstance: async (uuid) => { instances.get(uuid)!.status = 'running' },
      powerOffProInstance: async (uuid) => { instances.get(uuid)!.status = 'shutdown' },
      releaseProInstance: async (uuid) => { instances.delete(uuid); released.push(uuid) },
    }

    const cfgUp = parseConfig({ autodlToken: 't', backend: 'pro', autoScale: false, gpuPreset: 'PRO 6000 (96G)', proDataCenter: 'auto', manualReplicas: 1, idleShutdownMinutes: 0 })
    const recUp = createReconciler({ ctx, cfg: cfgUp, autodl })
    const r1 = await recUp.runOnce('startup')
    expect(r1.action).toBe('scaled-up')
    expect(createPayloads[0].gpuSpecUuid).toBe('pro6000-p')
    expect(createPayloads[0].dataCenterList).toBeUndefined()
    expect(ctx.views.at(-1)?.summary).toContain('￥150.50')
    expect(ctx.views.at(-1)?.tables?.some(t => t.title === '接入配置')).toBe(true)

    devices = [{ id: 'dev-1', name: 'autodl-01', tokenId: 'tok-p', online: true, blocked: false, working: null, settings: { node: { render: true } } }]
    const cfgDown = parseConfig({ autodlToken: 't', backend: 'pro', autoScale: false, gpuPreset: 'PRO 6000 (96G)', proDataCenter: 'auto', manualReplicas: 0, idleShutdownMinutes: 0 })
    const recDown = createReconciler({ ctx, cfg: cfgDown, autodl })
    const rHold = await recDown.runOnce('event:queue.idle')
    expect(rHold.action).toBe('draining-uploads')
    expect(instances.get('pro-1')?.status).toBe('running')
    expect(patchedSettings[0]?.body.node.render).toBe(false)

    framePackState = 'done'
    const rOff = await recDown.runOnce('timer')
    expect(rOff.action).toBe('scaled-down')
    expect(instances.get('pro-1')?.status).toBe('shutdown')

    // Default proAutoRelease is false: shutdown instance is preserved, not released automatically
    await recDown.runOnce('timer')
    expect(released).toEqual([])

    // Explicit opt-in proAutoRelease: true releases tracked shutdown Pro instances
    const cfgDownRelease = parseConfig({ autodlToken: 't', backend: 'pro', autoScale: false, gpuPreset: 'PRO 6000 (96G)', proDataCenter: 'auto', manualReplicas: 0, idleShutdownMinutes: 0, proAutoRelease: true })
    const recDownRelease = createReconciler({ ctx, cfg: cfgDownRelease, autodl })
    await recDownRelease.runOnce('timer')
    expect(released).toEqual(['pro-1'])
  })

  test('interactive actions: launch mixed GPU with split proDataCenter/elasticDataCenter, stopInstance, drainAll, and surfaces balance error', async () => {
    const proInstances = new Map<string, AutoDLProInstance>()
    const deployments = new Map<string, AutoDLDeployment>()
    const stoppedContainers: string[] = []

    const ctx = createMockContext<AutoDLSettings>({
      workspace: { id: 'ws-1', name: 'SIKCloud', addresses: ['https://abc.relay.danio.app:7422'] },
      api: {
        get: async (p) => {
          if (p.startsWith('/api/v1/frame-packs?')) throw new Error('404 page not found')
          if (p.startsWith('/api/v1/jobs')) return { items: [] }
          if (p === '/api/v1/devices') return []
          if (p === '/api/v1/tokens') return [{ id: 'tok-1', name: 'autodl', kind: 'device', access: 'none', multi: true, kept: true, revoked: false }]
          if (p === '/api/v1/tokens/tok-1/install') {
            return {
              token: { id: 'tok-1', name: 'autodl' },
              secret: 'dnt1.ws.sec',
              install: [{ address: 'https://studio.example', linux: 'curl -fsSL https://studio.example/install.sh | sh -s -- -e https://studio.example -t dnt1.ws.sec' }],
            }
          }
          return {}
        },
        patch: async () => ({}),
      },
    })

    const autodl: AutoDLClientLike = {
      getBalance: async () => { throw new Error('balance boom') },
      listProInstances: async () => [...proInstances.values()],
      createProInstance: async (opts) => {
        const uuid = `pro-${proInstances.size + 1}`
        proInstances.set(uuid, { uuid, name: opts.instanceName, status: 'running', gpu_spec_uuid: opts.gpuSpecUuid, region_sign: opts.dataCenterList?.[0] || 'beijingDC2' })
        return uuid
      },
      powerOnProInstance: async () => ({}),
      powerOffProInstance: async (uuid) => { proInstances.get(uuid)!.status = 'shutdown' },
      releaseProInstance: async (uuid) => { proInstances.delete(uuid) },
      listDeployments: async () => [...deployments.values()],
      createDeployment: async (opts) => {
        const uuid = `dep-${deployments.size + 1}`
        deployments.set(uuid, { uuid, name: opts.name, status: 'running', replica_num: opts.replicaNum })
        return uuid
      },
      setDeploymentReplicas: async (uuid, n) => { deployments.get(uuid)!.replica_num = n },
      listDeploymentContainers: async (uuid) => {
        const d = deployments.get(uuid)
        return d && (d.replica_num ?? 0) > 0 ? [{ uuid: `c-${uuid}`, status: 'running', gpu_name: 'RTX 5090', region_sign: 'beijingDC2', price: 4200 }] : []
      },
      stopDeploymentContainer: async (uuid) => { stoppedContainers.push(uuid) },
    }

    const cfg = parseConfig({ autodlToken: 't', backend: 'pro', autoScale: true, maxReplicas: 0, idleShutdownMinutes: 5 })
    const { actions, runOnce } = createReconciler({ ctx, cfg, autodl })

    const resPro = await actions.launch({ backend: 'pro', gpuPreset: 'RTX 5090 (32G)', proDataCenter: 'beijingDC2', count: 1 })
    expect(resPro.message).toContain('RTX 5090 (32G)')
    expect(resPro.view?.notices?.some(n => n.title.includes('余额失败') && n.body?.includes('balance boom'))).toBe(true)

    // Regression check: periodic timer with maxReplicas=0 MUST NOT kill manually launched Pro instances!
    const tick = await runOnce('timer')
    expect(tick.action).toBe('noop')
    expect(proInstances.get('pro-1')?.status).toBe('running')

    const resEl = await actions.launch({ backend: 'elastic', gpuPreset: 'RTX 5090 (32G)', elasticDataCenter: 'beijingDC2', count: 2 })
    expect(resEl.message).toContain('弹性')
    expect(deployments.get('dep-1')?.replica_num).toBe(2)

    await actions.stopInstance({ kind: 'elastic', uuid: 'c-dep-1' })
    expect(stoppedContainers).toEqual(['c-dep-1'])

    // Toggle pause: suspends auto-scaling while keeping monitoring and manual actions alive
    const pausedRes = await actions.togglePause()
    expect(pausedRes.message).toContain('暂停')
    expect(pausedRes.view?.actions?.some(a => a.id === 'togglePause' && a.label === '恢复调度')).toBe(true)
    expect(pausedRes.view?.notices?.some(n => n.title === '自动调度已暂停')).toBe(true)
    const pausedTick = await runOnce('event:queue.busy')
    expect(pausedTick.action).toBe('paused')
    const resumedRes = await actions.togglePause()
    expect(resumedRes.message).toContain('恢复')
    expect(resumedRes.view?.actions?.some(a => a.id === 'togglePause' && a.label === '暂停调度')).toBe(true)

    const resDrain = await actions.drainAll()
    expect(resDrain.message).toContain('关机指令')
    expect(proInstances.get('pro-1')?.status).toBe('shutdown')
    expect(deployments.get('dep-1')?.replica_num).toBe(0)
  })

  test('resolveTokenInstall reads existing named token without creating duplicate, and inspectQueue/inspectPendingFramePacks/computeDesired work', async () => {
    const state = {}
    let postCalled = false
    const ctx = createMockContext<AutoDLSettings>({
      api: {
        get: async (path) => {
          if (path === '/api/v1/tokens') return [{ id: 'tok-9', name: 'my-autodl', kind: 'device', access: 'none', multi: true, kept: true, revoked: false }]
          if (path === '/api/v1/tokens/tok-9/install') {
            return {
              token: { id: 'tok-9', name: 'my-autodl' },
              secret: 'dnt1.ws.real',
              install: [{ address: 'https://studio.danio.example', linux: "curl -fsSL https://studio.danio.example/install.sh | sh -s -- -e https://studio.danio.example -t dnt1.ws.real --shared-cache-dir '/root/autodl-fs/cache'" }],
            }
          }
          throw new Error(`unexpected ${path}`)
        },
        post: async () => { postCalled = true; throw new Error('should not create') },
      },
    })
    const plan = await resolveTokenInstall(ctx, parseConfig({ autodlToken: 'x', danioToken: 'my-autodl' }), state)
    expect(postCalled).toBe(false)
    expect(plan.tokenId).toBe('tok-9')

    const q = await inspectQueue({
      get: async () => ({
        items: [{ job: { id: 'j1' }, total: 50, frames: 50, render: { state: 'done' }, cameras: [{ job: { id: 'c1' }, total: 40, frames: 10, render: { state: 'queued' } }] }],
      }),
    } as any)
    expect(q.activeJobs).toBe(1)
    expect(q.remainingFrames).toBe(30)
    expect(q.recentJobIds).toEqual(['j1', 'c1'])

    const fp = await inspectPendingFramePacks({
      get: async (path: string) => {
        if (path.startsWith('/api/v1/frame-packs?')) throw new Error('404 page not found')
        return {
        framePacks: [
          { device: 'dev-1', state: 'uploading', size: 2000, sent: 500 },
          { device: 'dev-other', state: 'uploading', size: 3000, sent: 100 },
        ],
        }
      },
    } as any, ['dev-1'], ['j1'])
    expect(fp.count).toBe(1)

    // a host that lists them: one read for all tasks, no details read
    const asked: string[] = []
    const listed = await inspectPendingFramePacks({
      get: async (path: string) => {
        asked.push(path)
        if (path.startsWith('/api/v1/frame-packs?')) {
          return [
            { device: 'dev-1', state: 'failed', size: 100, sent: 10 },
            { device: 'dev-2', state: 'waiting', size: 50, sent: 0 },
            { device: 'dev-other', state: 'uploading', size: 3000, sent: 100 },
          ]
        }
        throw new Error(`unexpected ${path}`)
      },
    } as any, ['dev-1', 'dev-2'], ['j1', 'j2'], true)
    expect(asked).toEqual(['/api/v1/frame-packs?devices=dev-1,dev-2'])
    expect(listed).toMatchObject({ count: 2, totalBytes: 150, sentBytes: 10, incomplete: false })

    // an older host: by each task's details, a task unread refuses shutdown
    const older = await inspectPendingFramePacks({
      get: async (path: string) => {
        if (path === '/api/v1/jobs/j1') return { framePacks: [{ device: 'dev-1', state: 'waiting', size: 1, sent: 0 }] }
        throw new Error('404 page not found')
      },
    } as any, ['dev-1'], ['j1', 'j2'])
    expect(older).toMatchObject({ count: 1, incomplete: true })

    const cfg = parseConfig({ backend: 'elastic', autoScale: true, maxReplicas: 2, idleShutdownMinutes: 5 })
    const d1 = computeDesired(cfg, { activeJobs: 0, remainingFrames: 0 }, { busy: [], online: [] }, 2, {}, 1000)
    expect(d1.desired).toBe(2)
    const d2 = computeDesired(cfg, { activeJobs: 0, remainingFrames: 0 }, { busy: [], online: [] }, 2, { idleSince: d1.idleSince }, 1000 + 6 * 60_000)
    expect(d2.desired).toBe(0)
  })

  test('exposes 6006 web UI with unified 32-char token, auto-matches viewer tokens, and rotates token via resetWebToken', async () => {
    let createdStartCommand = ''
    const ctx = createMockContext<AutoDLSettings>({
      api: {
        get: async (path) => {
          if (path.startsWith('/api/v1/frame-packs?')) throw new Error('404 page not found')
          if (path === '/api/v1/tokens') {
            return [{ id: 'tok-v', name: 'autodl', kind: 'device', access: 'viewer', render: true, multi: true, kept: true, revoked: false }]
          }
          if (path === '/api/v1/tokens/tok-v/install') {
            return {
              token: { id: 'tok-v', name: 'autodl', access: 'viewer', render: true, multi: true, kept: true },
              secret: 'dnt1.ws.viewer',
              install: [{ address: 'https://studio.danio.example', linux: 'curl -fsSL https://studio.danio.example/install.sh | sh -s -- -e https://studio.danio.example -t dnt1.ws.viewer' }],
            }
          }
          if (path === '/api/v1/devices') return []
          if (path.startsWith('/api/v1/jobs')) return { items: [] }
          throw new Error(`unexpected ${path}`)
        },
        post: async () => { throw new Error('should auto-match existing viewer autodl token') },
      },
    })
    const autodl: AutoDLClientLike = {
      getBalance: async () => ({ assets: 50_000, voucher_balance: 0, accumulate: 0 }),
      listProInstances: async () => [],
      createProInstance: async (opts) => {
        createdStartCommand = opts.startCommand
        return 'pro-web-1'
      },
      powerOnProInstance: async () => ({}),
      powerOffProInstance: async () => ({}),
      releaseProInstance: async () => ({}),
      listDeployments: async () => [],
      createDeployment: async () => 'dep-1',
      setDeploymentReplicas: async () => ({}),
      stopDeploymentContainer: async () => ({}),
    }

    const cfg = parseConfig({ autodlToken: 't', backend: 'pro', autoScale: true, maxReplicas: 0 })
    expect(cfg.exposeWeb6006).toBe(true)
    expect(cfg.autoTokenAccess).toBe('viewer')

    const { buildView, actions } = createReconciler({ ctx, cfg, autodl })
    const view1 = await buildView()
    const diagTable = view1.tables?.find(t => t.title === '接入配置')
    const tokRow = diagTable?.rows.find(r => r.id === 'token')
    const webRow = diagTable?.rows.find(r => r.id === 'webToken')
    expect(tokRow?.cells.value).toContain('可查看')
    const token1 = String(webRow?.cells.value ?? '')
    expect(token1.length).toBe(32)
    expect((webRow as any)?.secret).toBe('value')
    expect((webRow as any)?.copy).toBe('value')
    expect(webRow?.actions?.some(a => a.id === 'resetWebToken')).toBe(true)
    expect(view1.actions?.some(a => a.id === 'resetWebToken')).toBe(false)
    expect(view1.actions?.some(a => a.id === 'refresh')).toBe(false)

    await actions.launch({ backend: 'pro', gpuPreset: 'PRO 6000 (96G)', proDataCenter: 'beijingDC2', count: 1 })
    expect(createdStartCommand).toContain('DANIO_PORT=')
    expect(createdStartCommand).toContain('6006')
    expect(createdStartCommand).toContain('DANIO_TOKEN=')
    expect(createdStartCommand).toContain(token1)
    expect(createdStartCommand).toContain('*.seetacloud.com:8443')
    expect(createdStartCommand).toContain('status --json')
    expect(createdStartCommand).toContain('"running"')

    const rotated = await actions.resetWebToken()
    const token2 = String(rotated.view?.tables?.find(t => t.title === '接入配置')?.rows.find(r => r.id === 'webToken')?.cells.value ?? '')
    expect(token2.length).toBe(32)
    expect(token2).not.toBe(token1)

    // Short custom token warns and falls back safely
    const shortCfg = parseConfig({ autodlToken: 't', workerWebToken: '12345678' })
    expect(shortCfg.workerWebTokenTooShort).toBe(true)
    expect(shortCfg.workerWebToken).toBe('')
  })

  test('rc78 safety & FS cache cap: sharedCacheGb, outer mkdir + -e, strict ownership, fail-closed drain, pagination, price cap, and busy-safe shrink', async () => {
    const install = parseDanioInstallCommand(
      'curl -fsSL https://studio.danio.example/install.sh | sh -s -- -e https://studio.danio.example -t dnt1.ws.tok',
      'https://studio.danio.example',
      'dnt1.ws.tok',
    )
    const cmd = buildBootstrapCommand({ workspaceId: 'ws-1', install, foreground: false, sharedCacheGb: 120 })
    expect(cmd).toContain('mkdir -p "$LOG_DIR" && nohup sh -c ')
    expect(cmd).toContain('-e')
    expect(cmd).toContain('https://studio.danio.example')
    expect(cmd).toContain('shared_cache_gb')
    expect(cmd).toContain('120')

    // Strict ownership + pagination (>50) + hard price cap
    const pro64 = Array.from({ length: 64 }, (_, i) => ({ uuid: `p-${i + 1}`, name: `autodl-ws-pro-${i + 1}`, status: 'running' }))
    pro64.push({ uuid: 'foreign-1', name: 'autodl-pro-99', status: 'shutdown' })
    const created: string[] = []
    const released: string[] = []
    const elasticPrices: number[] = []
    const ctx = createMockContext<AutoDLSettings>({
      state: { 'autodl.v2': { tokenId: 'tok-1', tokenName: 'autodl', proInstances: pro64.slice(0, 64).map(p => p.uuid) } },
      api: {
        get: async (p) => {
          if (p.startsWith('/api/v1/frame-packs?')) throw new Error('404 page not found')
          if (p === '/api/v1/tokens') return [{ id: 'tok-1', name: 'autodl', kind: 'device', access: 'viewer', multi: true, kept: true, revoked: false }]
          if (p === '/api/v1/tokens/tok-1/install') return { token: { id: 'tok-1', name: 'autodl' }, secret: 'dnt1.ws.tok', install: [{ address: 'https://studio.danio.example', linux: 'curl -fsSL https://studio.danio.example/install.sh | sh -s -- -e https://studio.danio.example -t dnt1.ws.tok' }] }
          if (p.startsWith('/api/v1/jobs?')) return { items: [] }
          if (p === '/api/v1/devices') return []
          throw new Error(p)
        },
        patch: async () => ({}),
      },
    })
    const autodl: AutoDLClientLike = {
      getBalance: async () => ({ assets: 100_000 }),
      listProInstances: async (page = 1, size = 50) => pro64.slice((page - 1) * size, page * size),
      createProInstance: async () => { created.push('pro'); return 'new-pro' },
      powerOnProInstance: async () => ({}),
      powerOffProInstance: async () => ({}),
      releaseProInstance: async (uuid) => { released.push(uuid) },
      listDeployments: async () => [],
      createDeployment: async (opts) => { elasticPrices.push(opts.priceTo); return 'dep-1' },
      setDeploymentReplicas: async () => ({}),
      stopDeploymentContainer: async () => ({}),
    }

    const cfg = parseConfig({ autodlToken: 't', backend: 'pro', autoScale: false, manualReplicas: 64, idleShutdownMinutes: 0, maxPriceYuan: 2, proAutoRelease: true, sharedCacheGb: 120 })
    const rec = createReconciler({ ctx, cfg, autodl })
    await rec.runOnce('timer')
    expect(created).toEqual([]) // full 64 counted across 2 pages -> 0 extra creates
    expect(released).toEqual([]) // foreign untracked shutdown instance NEVER released

    await rec.actions.launch({ backend: 'elastic', gpuPreset: 'PRO 6000 (96G)', elasticDataCenter: 'beijingDC2', count: 1 })
    expect(elasticPrices).toEqual([2000]) // explicit 2 yuan/hr hard cap honored on manual elastic launch
  })

  test('recheck-rc78 hardening: missing listing, concurrent launch, extra deploy drain/idle, post-patch busy check, settings.render, ownership guard, and >5000 job truncation', async () => {
    // 1. Transient missing Pro listing must NOT lose ownership or overprovision
    const proList: AutoDLProInstance[] = []
    let hideUuid: string | null = null
    let createdCount = 0
    const poweredOff: string[] = []
    let deviceState: any = { id: 'dev-1', name: 'autodl-ws-pro-1', online: true, tokenId: 'tok-1', working: null, settings: { render: true } }
    let patchCount = 0
    let mutateAfterPatch = false

    const ctx1 = createMockContext<AutoDLSettings>({
      state: { 'autodl.v2': { tokenId: 'tok-1', tokenName: 'autodl', proInstances: [] } },
      api: {
        get: async (p) => {
          if (p.startsWith('/api/v1/frame-packs?')) throw new Error('404 page not found')
          if (p === '/api/v1/tokens') return [{ id: 'tok-1', name: 'autodl', kind: 'device', access: 'viewer', multi: true, kept: true, revoked: false }]
          if (p === '/api/v1/tokens/tok-1/install') return { token: { id: 'tok-1', name: 'autodl' }, secret: 'dnt1.ws.tok', install: [{ address: 'https://studio.danio.example', linux: 'curl -fsSL https://studio.danio.example/install.sh | sh -s -- -e https://studio.danio.example -t dnt1.ws.tok' }] }
          if (p.startsWith('/api/v1/jobs?')) return { items: [] }
          if (p === '/api/v1/devices') return [deviceState]
          throw new Error(p)
        },
        patch: async () => {
          patchCount++
          if (mutateAfterPatch) deviceState.working = { id: 'new-seg' }
          return {}
        },
      },
    })
    const autodl1: AutoDLClientLike = {
      getBalance: async () => ({ assets: 100_000 }),
      listProInstances: async () => proList.filter(i => i.uuid !== hideUuid),
      createProInstance: async (o) => {
        createdCount++
        const uuid = `p-${createdCount}`
        proList.push({ uuid, name: o.instanceName, status: 'running' })
        return uuid
      },
      powerOnProInstance: async () => ({}),
      powerOffProInstance: async (uuid) => { poweredOff.push(uuid) },
      releaseProInstance: async () => ({}),
      listDeployments: async () => [],
      createDeployment: async () => 'dep-1',
      setDeploymentReplicas: async () => ({}),
      stopDeploymentContainer: async () => ({}),
    }

    const rec1 = createReconciler({ ctx: ctx1, cfg: parseConfig({ autodlToken: 't', backend: 'pro', autoScale: false, manualReplicas: 1, idleShutdownMinutes: 0, exposeWeb6006: false }), autodl: autodl1 })
    await rec1.runOnce('timer')
    expect(createdCount).toBe(1)
    expect(patchCount).toBe(0) // settings.render is already true -> zero redundant PATCHes!

    // Hide p-1 for one tick: MUST NOT create p-2 or drop p-1 from state
    hideUuid = 'p-1'
    await rec1.runOnce('timer')
    expect(createdCount).toBe(1)
    expect(((await ctx1.state.get<any>('autodl.v2'))?.proInstances)).toEqual(['p-1'])
    hideUuid = null

    // Untracked UUID rejected on manual stopInstance and releaseInstance
    await expect(rec1.actions.stopInstance({ kind: 'pro', uuid: 'foreign-uuid' })).rejects.toThrow('登记清单')
    await expect(rec1.actions.releaseInstance({ uuid: 'foreign-uuid' })).rejects.toThrow('登记清单')

    // New work arriving right during pause PATCH blocks drainAll powerOff
    mutateAfterPatch = true
    await rec1.actions.drainAll()
    expect(poweredOff).toEqual([])
    expect((await ctx1.state.get<any>('autodl.v2'))?.draining).toBe(true)

    // 2. Concurrent manual launches are serialized and persist BOTH UUIDs
    const pro2: AutoDLProInstance[] = []
    let c2 = 0
    const ctx2 = createMockContext<AutoDLSettings>({
      state: { 'autodl.v2': { tokenId: 'tok-1', tokenName: 'autodl', proInstances: [] } },
      api: {
        get: async (p) => {
          if (p.startsWith('/api/v1/frame-packs?')) throw new Error('404 page not found')
          if (p === '/api/v1/tokens') return [{ id: 'tok-1', name: 'autodl', kind: 'device', access: 'viewer', multi: true, kept: true, revoked: false }]
          if (p === '/api/v1/tokens/tok-1/install') return { token: { id: 'tok-1', name: 'autodl' }, secret: 'dnt1.ws.tok', install: [{ address: 'https://studio.danio.example', linux: 'curl -fsSL https://studio.danio.example/install.sh | sh -s -- -e https://studio.danio.example -t dnt1.ws.tok' }] }
          if (p.startsWith('/api/v1/jobs?')) return { items: [] }
          if (p === '/api/v1/devices') return []
          throw new Error(p)
        },
        patch: async () => ({}),
      },
    })
    const autodl2: AutoDLClientLike = {
      getBalance: async () => ({ assets: 100_000 }),
      listProInstances: async () => pro2,
      createProInstance: async (o) => { const uuid = `m-${++c2}`; pro2.push({ uuid, name: o.instanceName, status: 'creating' }); return uuid },
      powerOnProInstance: async () => ({}),
      powerOffProInstance: async () => ({}),
      releaseProInstance: async () => ({}),
      listDeployments: async () => [],
      createDeployment: async () => 'd',
      setDeploymentReplicas: async () => ({}),
      stopDeploymentContainer: async () => ({}),
    }
    const rec2 = createReconciler({ ctx: ctx2, cfg: parseConfig({ autodlToken: 't', backend: 'pro', exposeWeb6006: false }), autodl: autodl2 })
    await Promise.all([rec2.actions.launch({ backend: 'pro', count: 1 }), rec2.actions.launch({ backend: 'pro', count: 1 })])
    expect(((await ctx2.state.get<any>('autodl.v2'))?.manualProInstances)).toEqual(['m-1', 'm-2'])

    // 3. Extra elastic deployment: stays draining while busy, respects idle timeout when idleShutdownMinutes > 0
    let nowMs = 1000
    const scaled: string[] = []
    let dev3: any = { id: 'd3', name: 'el-1', online: true, tokenId: 'tok-1', working: { id: 'seg' }, settings: { render: true } }
    const ctx3 = createMockContext<AutoDLSettings>({
      state: { 'autodl.v2': { tokenId: 'tok-1', tokenName: 'autodl', proInstances: [], extraDeployments: ['dep-x'] } },
      api: {
        get: async (p) => {
          if (p.startsWith('/api/v1/frame-packs?')) throw new Error('404 page not found')
          if (p === '/api/v1/tokens') return [{ id: 'tok-1', name: 'autodl', kind: 'device', access: 'viewer', multi: true, kept: true, revoked: false }]
          if (p === '/api/v1/tokens/tok-1/install') return { token: { id: 'tok-1', name: 'autodl' }, secret: 'dnt1.ws.tok', install: [{ address: 'https://studio.danio.example', linux: 'curl -fsSL https://studio.danio.example/install.sh | sh -s -- -e https://studio.danio.example -t dnt1.ws.tok' }] }
          if (p.startsWith('/api/v1/jobs?')) return { items: [] }
          if (p === '/api/v1/devices') return [dev3]
          throw new Error(p)
        },
        patch: async (_path, body: any) => {
          if (typeof body?.node?.render === 'boolean') {
            dev3.settings = { render: body.node.render }
          }
          return {}
        },
      },
    })
    let depXReplica = 1
    const autodl3: AutoDLClientLike = {
      getBalance: async () => ({ assets: 100_000 }),
      listProInstances: async () => [],
      createProInstance: async () => 'p',
      powerOnProInstance: async () => ({}),
      powerOffProInstance: async () => ({}),
      releaseProInstance: async () => ({}),
      listDeployments: async () => [{ uuid: 'dep-x', replica_num: depXReplica, status: depXReplica > 0 ? 'running' : 'stopped' }],
      createDeployment: async () => 'dep-x',
      setDeploymentReplicas: async (id, n) => { scaled.push(`${id}:${n}`); if (id === 'dep-x') depXReplica = n },
      stopDeploymentContainer: async () => ({}),
    }
    const rec3 = createReconciler({ ctx: ctx3, cfg: parseConfig({ autodlToken: 't', backend: 'elastic', autoScale: true, maxReplicas: 0, idleShutdownMinutes: 1, exposeWeb6006: false }), autodl: autodl3, now: () => nowMs })
    await rec3.actions.drainAll()
    await rec3.runOnce('timer') // still busy -> MUST keep draining = true!
    expect((await ctx3.state.get<any>('autodl.v2'))?.draining).toBe(true)
    dev3.working = null
    await rec3.runOnce('timer') // now idle -> scales dep-x to 0, keeps draining until cloud confirms
    expect(scaled).toEqual(['dep-x:0'])
    await rec3.runOnce('timer') // cloud listing confirms dep-x replica_num=0 -> clears draining!
    expect((await ctx3.state.get<any>('autodl.v2'))?.draining).toBe(false)

    // 3b. Extra elastic deployment idle for 1h triggers 1-min idle shutdown timeout
    depXReplica = 1
    scaled.length = 0
    await rec3.runOnce('timer') // starts idle timer at t=1000
    expect(scaled).toEqual([])
    nowMs += 3_600_000
    await rec3.runOnce('timer') // past 1-min timeout -> scales dep-x to 0
    expect(scaled).toEqual(['dep-x:0'])

    // 3c. Inventory read error in drainAll preserves draining=true and reports 状态未知
    const recErr = createReconciler({
      ctx: createMockContext<AutoDLSettings>({
        state: { 'autodl.v2': { tokenId: 'tok-1', tokenName: 'autodl', proInstances: ['p-1'], draining: true } },
        api: {
          get: async (p) => {
            if (p.startsWith('/api/v1/frame-packs?')) throw new Error('404 page not found')
            if (p.startsWith('/api/v1/jobs?')) return { items: [] }
            if (p === '/api/v1/devices') return []
            return []
          },
          patch: async () => ({}),
        },
      }),
      cfg: parseConfig({ autodlToken: 't', backend: 'pro', exposeWeb6006: false }),
      autodl: {
        ...autodl3,
        listProInstances: async () => { throw new Error('cloud timeout') },
      },
    })
    const errDrain = await recErr.actions.drainAll()
    expect(errDrain.message).toContain('状态未知')

    // 3d. Opt-in proAutoRelease blocked when offline device has failed frame pack
    const relBlocked: string[] = []
    const recRel = createReconciler({
      ctx: createMockContext<AutoDLSettings>({
        state: { 'autodl.v2': { tokenId: 'tok-1', tokenName: 'autodl', proInstances: ['p-stop'] } },
        api: {
          get: async (p) => {
            if (p.startsWith('/api/v1/frame-packs?')) throw new Error('404 page not found')
            if (p === '/api/v1/tokens') return [{ id: 'tok-1', name: 'autodl', kind: 'device', access: 'viewer', multi: true, kept: true, revoked: false }]
            if (p === '/api/v1/tokens/tok-1/install') return { token: { id: 'tok-1', name: 'autodl' }, secret: 'dnt1.ws.tok', install: [{ address: 'https://studio.danio.example', linux: 'curl -fsSL https://studio.danio.example/install.sh | sh -s -- -e https://studio.danio.example -t dnt1.ws.tok' }] }
            if (p.startsWith('/api/v1/jobs?')) return { items: [{ job: { id: 'j1' }, render: { state: 'done' } }] }
            if (p === '/api/v1/jobs/j1') return { framePacks: [{ device: 'dev-off', state: 'failed', size: 100, sent: 0 }] }
            if (p === '/api/v1/devices') return [{ id: 'dev-off', name: 'p-stop', online: false, tokenId: 'tok-1', working: null }]
            throw new Error(p)
          },
          patch: async () => ({}),
        },
      }),
      cfg: parseConfig({ autodlToken: 't', backend: 'pro', autoScale: false, manualReplicas: 0, proAutoRelease: true, exposeWeb6006: false }),
      autodl: {
        ...autodl3,
        listProInstances: async () => [{ uuid: 'p-stop', name: 'p-stop', status: 'shutdown' }],
        releaseProInstance: async (id) => { relBlocked.push(id) },
      },
    })
    await recRel.runOnce('timer')
    expect(relBlocked).toEqual([])

    // 3e. Partial Pro 2->1 and Elastic 2->1 shrink both send pause PATCH before stopping
    let proPartialPatches = 0
    const devProShrink: any = { id: 'd1', name: 'p', online: true, tokenId: 'tok-1', working: null, settings: { render: true } }
    const recProShrink = createReconciler({
      ctx: createMockContext<AutoDLSettings>({
        state: { 'autodl.v2': { tokenId: 'tok-1', tokenName: 'autodl', proInstances: ['p', 'q'] } },
        api: {
          get: async (p) => {
            if (p.startsWith('/api/v1/frame-packs?')) throw new Error('404 page not found')
            if (p === '/api/v1/tokens') return [{ id: 'tok-1', name: 'autodl', kind: 'device', access: 'viewer', multi: true, kept: true, revoked: false }]
            if (p === '/api/v1/tokens/tok-1/install') return { token: { id: 'tok-1', name: 'autodl' }, secret: 'dnt1.ws.tok', install: [{ address: 'https://studio.danio.example', linux: 'curl -fsSL https://studio.danio.example/install.sh | sh -s -- -e https://studio.danio.example -t dnt1.ws.tok' }] }
            if (p.startsWith('/api/v1/jobs?')) return { items: [] }
            if (p === '/api/v1/devices') return [devProShrink]
            throw new Error(p)
          },
          patch: async (_p, body: any) => {
            proPartialPatches++
            if (typeof body?.node?.render === 'boolean') devProShrink.settings = { render: body.node.render }
            return {}
          },
        },
      }),
      cfg: parseConfig({ autodlToken: 't', backend: 'pro', autoScale: false, manualReplicas: 1, exposeWeb6006: false }),
      autodl: {
        ...autodl3,
        listProInstances: async () => [{ uuid: 'p', name: 'p', status: 'running' }, { uuid: 'q', name: 'q', status: 'running' }],
      },
    })
    await recProShrink.runOnce('timer')
    expect(proPartialPatches).toBe(1)

    let elPartialPatches = 0
    const devElShrink: any = { id: 'd1', name: 'x', online: true, tokenId: 'tok-1', working: null, settings: { render: true } }
    const recElShrink = createReconciler({
      ctx: createMockContext<AutoDLSettings>({
        state: { 'autodl.v2': { tokenId: 'tok-1', tokenName: 'autodl', deploymentUuid: 'x' } },
        api: {
          get: async (p) => {
            if (p.startsWith('/api/v1/frame-packs?')) throw new Error('404 page not found')
            if (p === '/api/v1/tokens') return [{ id: 'tok-1', name: 'autodl', kind: 'device', access: 'viewer', multi: true, kept: true, revoked: false }]
            if (p === '/api/v1/tokens/tok-1/install') return { token: { id: 'tok-1', name: 'autodl' }, secret: 'dnt1.ws.tok', install: [{ address: 'https://studio.danio.example', linux: 'curl -fsSL https://studio.danio.example/install.sh | sh -s -- -e https://studio.danio.example -t dnt1.ws.tok' }] }
            if (p.startsWith('/api/v1/jobs?')) return { items: [] }
            if (p === '/api/v1/devices') return [devElShrink]
            throw new Error(p)
          },
          patch: async (_p, body: any) => {
            elPartialPatches++
            if (typeof body?.node?.render === 'boolean') devElShrink.settings = { render: body.node.render }
            return {}
          },
        },
      }),
      cfg: parseConfig({ autodlToken: 't', backend: 'elastic', autoScale: false, manualReplicas: 1, exposeWeb6006: false }),
      autodl: {
        ...autodl3,
        listDeployments: async () => [{ uuid: 'x', replica_num: 2, status: 'running' }],
      },
    })
    await recElShrink.runOnce('timer')
    expect(elPartialPatches).toBe(1)

    // 4. Truncated job list (>5000 jobs) marks queue.truncated and blocks shutdown
    let pageCalls = 0
    const qTrunc = await inspectQueue({
      get: async () => {
        pageCalls++
        return { items: [{ job: { id: `j-${pageCalls}` }, render: { state: 'done' } }], next: `cur-${pageCalls}` }
      },
    } as any)
    expect(qTrunc.truncated).toBe(true)
    const fpTrunc = await inspectPendingFramePacks({ get: async (path: string) => { if (path.startsWith('/api/v1/frame-packs?')) throw new Error('404 page not found'); return { framePacks: [] } } } as any, ['dev-1'], ['j-1'], qTrunc.truncated)
    expect(fpTrunc.incomplete).toBe(true)
  })
})

describe('recheck-053 regressions: pending remote pause, mixed elastic idle, missing elastic, pre-create lock & confirmed pruneMissing', () => {
  function makeHarness(opts: {
    cfg?: Partial<AutoDLSettings>
    state?: Record<string, unknown>
    pro?: AutoDLProInstance[]
    deps?: AutoDLDeployment[]
    device?: any
    afterPatch?: (d: any) => void
    now?: () => number
    hidePro?: () => string | null
    hideDep?: () => string | null
    applyScale?: boolean
  } = {}) {
    const calls: string[] = []
    const pro: AutoDLProInstance[] = opts.pro ? opts.pro.map(x => ({ ...x })) : [{ uuid: 'p', name: 'p', status: 'running' }]
    const deps: AutoDLDeployment[] = opts.deps ? opts.deps.map(x => ({ ...x })) : []
    const device = opts.device
      ? { id: 'd1', name: 'p', online: true, tokenId: 'tok-1', working: null, ...opts.device }
      : null
    let newDepSeq = 0
    let newProSeq = 0

    const ctx = createMockContext<AutoDLSettings>({
      state: { 'autodl.v2': { tokenId: 'tok-1', tokenName: 'autodl', proInstances: pro.map(i => i.uuid), ...(opts.state ?? {}) } },
      api: {
        get: async (p) => {
          if (p.startsWith('/api/v1/frame-packs?')) throw new Error('404 page not found')
          if (p === '/api/v1/tokens') return [{ id: 'tok-1', name: 'autodl', kind: 'device', access: 'viewer', multi: true, kept: true, revoked: false }]
          if (p === '/api/v1/tokens/tok-1/install') {
            return {
              token: { id: 'tok-1', name: 'autodl' },
              secret: 'dnt1.ws.tok',
              install: [{ address: 'https://studio.danio.example', linux: 'curl -fsSL https://studio.danio.example/install.sh | sh -s -- -e https://studio.danio.example -t dnt1.ws.tok' }],
            }
          }
          if (p.startsWith('/api/v1/jobs?')) return { items: [] }
          if (p === '/api/v1/devices') return device ? [device] : []
          throw new Error(`unexpected GET ${p}`)
        },
        patch: async (_p, body: any) => {
          if (device) {
            if (opts.afterPatch) opts.afterPatch(device)
            else if (typeof body?.node?.render === 'boolean') device.settings = { render: body.node.render }
          }
          return {}
        },
      },
    })

    const autodl: AutoDLClientLike = {
      getBalance: async () => ({ assets: 100_000 }),
      listProInstances: async () => {
        const hide = opts.hidePro?.() ?? null
        return pro.filter(x => x.uuid !== hide)
      },
      createProInstance: async () => {
        newProSeq++
        calls.push('create')
        const uuid = `p${newProSeq}`
        pro.push({ uuid, name: uuid, status: 'running' })
        return uuid
      },
      powerOnProInstance: async (uuid) => { calls.push(`on ${uuid}`) },
      powerOffProInstance: async (uuid) => { calls.push(`off ${uuid}`) },
      releaseProInstance: async (uuid) => { calls.push(`release ${uuid}`) },
      listDeployments: async () => {
        const hide = opts.hideDep?.() ?? null
        return deps.filter(x => x.uuid !== hide)
      },
      createDeployment: async (d) => {
        newDepSeq++
        const uuid = `new${newDepSeq}`
        calls.push(`create-dep ${uuid}`)
        deps.push({ uuid, status: 'running', replica_num: d.replicaNum })
        return uuid
      },
      setDeploymentReplicas: async (uuid, n) => {
        calls.push(`scale ${uuid} ${n}`)
        if (opts.applyScale) {
          const found = deps.find(d => d.uuid === uuid)
          if (found) found.replica_num = n
        }
      },
      stopDeploymentContainer: async (uuid) => { calls.push(`stop-container ${uuid}`) },
    }

    const cfg = parseConfig({ autodlToken: 't', backend: 'pro', autoScale: false, exposeWeb6006: false, ...(opts.cfg ?? {}) })
    const rec = createReconciler({ ctx, cfg, autodl, now: opts.now })
    return { ctx, rec, calls, pro, deps, device, autodl }
  }

  for (const render of [true, false]) {
    test(`a pending template change allows safe shrink and preserves prior render=${render}`, async () => {
      const { rec, calls, ctx, device } = makeHarness({
        cfg: { backend: 'elastic', manualReplicas: 1, maxPriceYuan: 8, idleShutdownMinutes: 0 },
        state: { deploymentUuid: 'x', templateHash: 'old' },
        pro: [], deps: [{ uuid: 'x', status: 'running', replica_num: 4 }],
        device: { settings: { render } }, applyScale: true,
      })
      await rec.runOnce('timer')
      expect(device.settings.render).toBe(false)
      await rec.runOnce('timer')
      expect(calls).toEqual(['scale x 1'])
      expect(device.settings.render).toBe(render)
      expect(await ctx.state.get('autodl.v2')).toMatchObject({ deploymentUuid: 'x', templateHash: 'old' })
    })
  }

  test('under the balance floor no machines are started; topped up, scaling resumes', async () => {
    const cfg = { backend: 'elastic', manualReplicas: 2, maxPriceYuan: 10, idleShutdownMinutes: 0 } as const
    const { ctx, calls, autodl } = makeHarness({ cfg, pro: [], device: { settings: { render: true } }, applyScale: true })
    let assets = 15_000
    autodl.getBalance = async () => ({ assets })
    const notes: string[] = []
    const notify = ctx.notify
    ctx.notify = (title: string, body?: string) => { notes.push(title); return notify(title, body) }
    const rec = createReconciler({ ctx, autodl, cfg: parseConfig({ ...cfg, autodlToken: 't', autoScale: false, exposeWeb6006: false }) })
    await rec.runOnce('timer')
    await rec.runOnce('timer')
    expect(calls).toEqual([])
    expect(notes.filter(n => n.includes('余额不足')).length).toBe(1)
    expect(JSON.stringify(await rec.buildView())).toContain('已暂停扩容')
    // floor off: starts
    const off = createReconciler({ ctx, autodl, cfg: parseConfig({ ...cfg, autodlToken: 't', autoScale: false, exposeWeb6006: false, minBalanceYuan: 0 }) })
    await off.runOnce('timer')
    expect(calls).toEqual(['create-dep new1'])
  })

  test('a danio-side template change retires the old deployment for new machines; a deployment-side one waits with a notice', async () => {
    const cfg = { backend: 'elastic', manualReplicas: 1, maxPriceYuan: 10, idleShutdownMinutes: 0 } as const
    const { rec, calls, ctx, device, autodl, deps } = makeHarness({
      cfg, pro: [], device: { settings: { render: true } }, applyScale: true,
    })
    await rec.runOnce('timer')
    expect(calls).toEqual(['create-dep new1'])
    let live: Record<string, number> = { new1: 1 }
    autodl.listDeploymentContainers = async (uuid: string) => Array.from({ length: live[uuid] ?? 0 }, (_, i) => ({ uuid: `${uuid}-c${i}`, status: 'running' }))
    autodl.deleteDeployment = async (uuid: string) => {
      calls.push(`delete-dep ${uuid}`)
      deps.splice(deps.findIndex(d => d.uuid === uuid), 1)
    }
    const restart = (more: Record<string, unknown>) => createReconciler({
      ctx, autodl,
      cfg: parseConfig({ ...cfg, autodlToken: 't', autoScale: false, exposeWeb6006: false, ...more }),
    })
    // shared cache size (as a new danio version): the old machine keeps
    // rendering, the two more come from a new deployment, not the old one
    await restart({ sharedCacheGb: 50, manualReplicas: 3 }).runOnce('timer')
    expect(calls).toEqual(['create-dep new1', 'create-dep new2'])
    expect(deps.find(d => d.uuid === 'new2')?.replica_num).toBe(2)
    expect(await ctx.state.get('autodl.v2')).toMatchObject({ deploymentUuid: 'new2', retiringDeployments: ['new1'] })
    expect((await ctx.state.get<{ extraDeployments?: string[] }>('autodl.v2'))?.extraDeployments).toContain('new1')
    // the target counts the old machine: nothing more is started
    live = { new1: 1, new2: 2 }
    await restart({ sharedCacheGb: 50, manualReplicas: 3 }).runOnce('timer')
    expect(calls).toEqual(['create-dep new1', 'create-dep new2'])
    // the old deployment at 0: deleted, and the new one makes up the target
    deps.find(d => d.uuid === 'new1')!.replica_num = 0
    live = { new2: 2 }
    await restart({ sharedCacheGb: 50, manualReplicas: 3 }).runOnce('timer')
    expect(calls).toEqual(['create-dep new1', 'create-dep new2', 'delete-dep new1', 'scale new2 3'])
    const st = await ctx.state.get<{ retiringDeployments?: string[], extraDeployments?: string[] }>('autodl.v2')
    expect(st?.retiringDeployments).toBeUndefined()
    expect(st?.extraDeployments ?? []).not.toContain('new1')
    // the price: a new deployment is needed, scaling waits and says so
    live = { new2: 3 }
    const priced = restart({ sharedCacheGb: 50, manualReplicas: 5, maxPriceYuan: 12 })
    await priced.runOnce('timer')
    expect(calls).toEqual(['create-dep new1', 'create-dep new2', 'delete-dep new1', 'scale new2 3'])
    expect((await ctx.state.get<{ templateWaitSince?: number }>('autodl.v2'))?.templateWaitSince).toBeGreaterThan(0)
    const view = JSON.stringify(await priced.buildView())
    expect(view).toContain('弹性部署等待重建')
    expect(device.settings.render).toBe(true)
  })

  test('a danio-side change with no more machines wanted keeps the old deployment; set to 0, a retiring one stops too', async () => {
    const cfg = { backend: 'elastic', manualReplicas: 2, maxPriceYuan: 10, idleShutdownMinutes: 0 } as const
    const { rec, calls, ctx, autodl } = makeHarness({
      cfg, pro: [], device: { settings: { render: true } }, applyScale: true,
    })
    await rec.runOnce('timer')
    let live: Record<string, number> = { new1: 2 }
    autodl.listDeploymentContainers = async (uuid: string) => Array.from({ length: live[uuid] ?? 0 }, (_, i) => ({ uuid: `${uuid}-c${i}`, status: 'running' }))
    const restart = (more: Record<string, unknown>) => createReconciler({
      ctx, autodl,
      cfg: parseConfig({ ...cfg, autodlToken: 't', autoScale: false, exposeWeb6006: false, ...more }),
    })
    // same target: nothing to start, nothing retires
    await restart({ sharedCacheGb: 50 }).runOnce('timer')
    expect(calls).toEqual(['create-dep new1'])
    expect((await ctx.state.get<{ retiringDeployments?: string[] }>('autodl.v2'))?.retiringDeployments).toBeUndefined()
    // one more: the old two retire, one new
    await restart({ sharedCacheGb: 50, manualReplicas: 3 }).runOnce('timer')
    expect(calls).toEqual(['create-dep new1', 'create-dep new2'])
    live = { new1: 2, new2: 1 }
    // set to 0: the new pool and the retiring one both stop
    await restart({ sharedCacheGb: 50, manualReplicas: 0 }).runOnce('timer')
    expect(calls).toEqual(['create-dep new1', 'create-dep new2', 'scale new2 0', 'scale new1 0'])
  })

  test('lowering the price and target together waits for live containers before resuming after restart', async () => {
    const cfg = { backend: 'elastic', manualReplicas: 4, maxPriceYuan: 10, idleShutdownMinutes: 0 } as const
    const { rec, calls, ctx, device, autodl } = makeHarness({
      cfg, pro: [], device: { settings: { render: true } }, applyScale: true,
    })
    await rec.runOnce('timer')
    const original = await ctx.state.get<{ templateHash: string }>('autodl.v2')
    expect(original?.templateHash).toBeTruthy()
    let live = 4
    autodl.listDeploymentContainers = async () => Array.from({ length: live }, (_, i) => ({ uuid: `c${i}`, status: 'running' }))
    const restart = () => createReconciler({
      ctx, autodl,
      cfg: parseConfig({ ...cfg, autodlToken: 't', autoScale: false, exposeWeb6006: false, manualReplicas: 1, maxPriceYuan: 8 }),
    })
    const resized = restart()
    await resized.runOnce('startup')
    await resized.runOnce('timer')
    expect(device.settings.render).toBe(false)
    live = 1
    await restart().runOnce('startup')
    expect(device.settings.render).toBe(true)
    expect(calls).toEqual(['create-dep new1', 'scale new1 1'])
    expect(await ctx.state.get('autodl.v2')).toMatchObject({ deploymentUuid: 'new1', templateHash: original?.templateHash })
  })

  for (const mode of ['drain', 'timer', 'partial'] as const) {
    test(`blocks stop when Device.pending.patch.node.render=false is still unapplied (${mode})`, async () => {
      const pending = { id: 'change', patch: { node: { render: false } }, at: '2026-12-15T00:00:00Z', by: { text: 'test' } }
      let patchApplied = 0
      const h = makeHarness({
        device: { settings: { render: true }, name: 'p' },
        afterPatch: (d) => { patchApplied++; d.settings = { render: true }; d.pending = pending },
        ...(mode === 'timer' ? { cfg: { autoScale: true, maxReplicas: 1, idleShutdownMinutes: 10 }, state: { idleSince: 1000 }, now: () => 601_000 } : {}),
        ...(mode === 'partial' ? { cfg: { manualReplicas: 1 }, pro: [{ uuid: 'p', name: 'p', status: 'running' }, { uuid: 'q', name: 'q', status: 'running' }], state: { proInstances: ['p', 'q'] } } : {}),
      })
      if (mode === 'drain') await h.rec.actions.drainAll()
      else await h.rec.runOnce('timer')
      expect(patchApplied).toBeGreaterThanOrEqual(1)
      expect(h.calls).toEqual([])
      if (mode === 'drain') {
        expect((await h.ctx.state.get<any>('autodl.v2'))?.draining).toBe(true)
      }
    })
  }

  for (const idle of ['disabled', 'default'] as const) {
    test(`idle mixed elastic (${idle}) holds without runaway scale-up across repeated ticks`, async () => {
      let t = Date.parse('2026-12-15T00:00:00Z')
      const h = makeHarness({
        cfg: { backend: 'elastic', autoScale: true, maxReplicas: 1, ...(idle === 'disabled' ? { idleShutdownMinutes: 0 } : { idleShutdownMinutes: 10 }) },
        now: () => t,
        applyScale: true,
        pro: [],
        state: { proInstances: [], deploymentUuid: 'main', extraDeployments: ['extra'] },
        deps: [{ uuid: 'main', status: 'running', replica_num: 1 }, { uuid: 'extra', status: 'running', replica_num: 1 }],
      })
      for (let i = 0; i < 3; i++) {
        await h.rec.runOnce('timer')
        t += 30_000
      }
      expect(h.calls).toEqual([])
      expect(h.deps.find(d => d.uuid === 'main')?.replica_num).toBe(1)
    })
  }

  test('idle extra-only elastic does not create a new main deployment; max=0 idle-disabled does not scale main to 0', async () => {
    const hExtra = makeHarness({
      cfg: { backend: 'elastic', autoScale: true, maxReplicas: 1, idleShutdownMinutes: 0 },
      pro: [],
      state: { proInstances: [], extraDeployments: ['extra'] },
      deps: [{ uuid: 'extra', status: 'running', replica_num: 1 }],
    })
    await hExtra.rec.runOnce('timer')
    expect(hExtra.calls).toEqual([])
    expect(hExtra.deps.length).toBe(1)

    const hZero = makeHarness({
      cfg: { backend: 'elastic', autoScale: true, maxReplicas: 0, idleShutdownMinutes: 0 },
      pro: [],
      state: { proInstances: [], deploymentUuid: 'main', extraDeployments: ['extra'] },
      deps: [{ uuid: 'main', status: 'running', replica_num: 1 }, { uuid: 'extra', status: 'running', replica_num: 1 }],
    })
    await hZero.rec.runOnce('timer')
    expect(hZero.calls).toEqual([])
  })

  test('missing main elastic deployment is preserved and drained once listing recovers', async () => {
    let hidden: string | null = 'main'
    const h = makeHarness({
      cfg: { backend: 'elastic', manualReplicas: 1, idleShutdownMinutes: 0 },
      pro: [],
      state: { proInstances: [], deploymentUuid: 'main' },
      deps: [{ uuid: 'main', status: 'running', replica_num: 1 }],
      hideDep: () => hidden,
    })
    await h.rec.runOnce('timer')
    expect((await h.ctx.state.get<any>('autodl.v2'))?.deploymentUuid).toBe('main')
    expect(h.calls).toEqual([])

    hidden = null
    await h.rec.actions.drainAll()
    expect(h.calls).toEqual(['scale main 0'])
    expect((await h.ctx.state.get<any>('autodl.v2'))?.paused).toBe(true)
  })

  test('drainAll preserves draining=true on omitted Pro UUID and pauses fixed manual target', async () => {
    const hOmit = makeHarness({
      hidePro: () => 'p',
      state: { draining: true },
    })
    const res = await hOmit.rec.actions.drainAll()
    expect(res.message).toContain('状态未知')
    expect((await hOmit.ctx.state.get<any>('autodl.v2'))?.draining).toBe(true)
    expect(hOmit.calls).toEqual([])

    const hManual = makeHarness({
      cfg: { manualReplicas: 1, idleShutdownMinutes: 0 },
    })
    await hManual.rec.actions.drainAll()
    hManual.pro[0]!.status = 'shutdown'
    await hManual.rec.runOnce('timer')
    expect(hManual.calls).toEqual(['off p'])
    expect((await hManual.ctx.state.get<any>('autodl.v2'))?.paused).toBe(true)
  })

  test('post-create state persistence failure locks auto-create so next tick never double-creates', async () => {
    const h = makeHarness({
      pro: [],
      state: { proInstances: [] },
      cfg: { manualReplicas: 1, idleShutdownMinutes: 0 },
    })
    const origSet = h.ctx.state.set.bind(h.ctx.state)
    let failed = false
    h.ctx.state.set = async (k, s: any) => {
      if (!failed && s?.proInstances?.length) {
        failed = true
        throw new Error('simulated write error')
      }
      return origSet(k, s)
    }
    await h.rec.reconcile('timer')
    await h.rec.reconcile('timer')
    expect(failed).toBe(true)
    expect(h.calls).toEqual(['create'])
    const savedState = await h.ctx.state.get<any>('autodl.v2')
    expect(listPendingOps(savedState).length).toBe(1)
    expect(listPendingOps(savedState)[0]?.kind).toBe('pro-auto')
  })

  test('unified pendingOps covers manual launch write failures and auto-clears explicit AutoDLError rejections', async () => {
    // 1. Manual Pro launch post-create write failure locks subsequent launch until pruneMissing clears it
    const hManPro = makeHarness({ pro: [], state: { proInstances: [], manualProInstances: [] }, cfg: { backend: 'pro' } })
    const origSet = hManPro.ctx.state.set.bind(hManPro.ctx.state)
    let failOnce = false
    hManPro.ctx.state.set = async (k, s: any) => {
      if (!failOnce && s?.manualProInstances?.length) {
        failOnce = true
        throw new Error('disk full')
      }
      return origSet(k, s)
    }
    await expect(hManPro.rec.actions.launch({ backend: 'pro', count: 1 })).rejects.toThrow('保存状态失败')
    await expect(hManPro.rec.actions.launch({ backend: 'pro', count: 1 })).rejects.toThrow('开机登记未完成')
    expect(hManPro.calls).toEqual(['create'])
    const viewLocked = await hManPro.rec.buildView()
    expect(viewLocked.notices?.some(n => n.title.includes('开机登记未完成'))).toBe(true)
    const unlockAction = viewLocked.actions?.find(a => a.id === 'unlockPending')
    expect(unlockAction).toBeTruthy()
    expect((unlockAction?.params as any)?.opIds?.length).toBe(1)
    await hManPro.rec.actions.unlockPending(unlockAction?.params as any)
    expect(listPendingOps((await hManPro.ctx.state.get<any>('autodl.v2')) ?? {})).toEqual([])

    // 2. Manual Elastic launch post-create write failure also locks via pendingOps
    const hManEl = makeHarness({ pro: [], deps: [], state: { proInstances: [], extraDeployments: [] }, cfg: { backend: 'elastic' } })
    const origElSet = hManEl.ctx.state.set.bind(hManEl.ctx.state)
    let failElOnce = false
    hManEl.ctx.state.set = async (k, s: any) => {
      if (!failElOnce && s?.extraDeployments?.length) {
        failElOnce = true
        throw new Error('sqlite busy')
      }
      return origElSet(k, s)
    }
    await expect(hManEl.rec.actions.launch({ backend: 'elastic', elasticDataCenter: 'beijingDC2', count: 1 })).rejects.toThrow('保存状态失败')
    await expect(hManEl.rec.actions.launch({ backend: 'elastic', elasticDataCenter: 'beijingDC2', count: 1 })).rejects.toThrow('开机登记未完成')
    expect(hManEl.calls).toEqual(['create-dep new1'])

    // 3. Real AutoDLClient explicit rejection (HTTP 400 NoStock) clears pendingOps automatically so next tick can retry
    let attempts = 0
    const ctxOos = createMockContext<AutoDLSettings>({
      state: { 'autodl.v2': { tokenId: 'tok-1', tokenName: 'autodl', proInstances: [] } },
      api: {
        get: async (p) => {
          if (p.startsWith('/api/v1/frame-packs?')) throw new Error('404 page not found')
          if (p === '/api/v1/tokens') return [{ id: 'tok-1', name: 'autodl', kind: 'device', access: 'viewer', multi: true, kept: true, revoked: false }]
          if (p === '/api/v1/tokens/tok-1/install') return { token: { id: 'tok-1', name: 'autodl' }, secret: 'dnt1.ws.tok', install: [{ address: 'https://studio.danio.example', linux: 'curl -fsSL https://studio.danio.example/install.sh | sh -s -- -e https://studio.danio.example -t dnt1.ws.tok' }] }
          if (p.startsWith('/api/v1/jobs?')) return { items: [] }
          if (p === '/api/v1/devices') return []
          throw new Error(p)
        },
        patch: async () => ({}),
      },
    })
    const oosClient = new AutoDLClient('fake', {
      baseUrl: 'https://test.invalid',
      fetchImpl: (async () => {
        attempts++
        if (attempts === 1) return Response.json({ code: 'NoStock', msg: 'no capacity' }, { status: 400 })
        return Response.json({ code: 'Success', data: 'p-retry' })
      }) as unknown as typeof fetch,
    })
    const recOos = createReconciler({
      ctx: ctxOos,
      cfg: parseConfig({ autodlToken: 't', backend: 'pro', autoScale: false, manualReplicas: 1, idleShutdownMinutes: 0, exposeWeb6006: false }),
      autodl: {
        getBalance: async () => ({ assets: 100_000 }),
        listProInstances: async () => [],
        createProInstance: oosClient.createProInstance.bind(oosClient),
        powerOnProInstance: async () => ({}),
        powerOffProInstance: async () => ({}),
        releaseProInstance: async () => ({}),
        listDeployments: async () => [],
        createDeployment: oosClient.createDeployment.bind(oosClient),
        setDeploymentReplicas: async () => ({}),
        stopDeploymentContainer: async () => ({}),
      },
    })
    await recOos.reconcile('timer') // 1st attempt: explicit NoStock -> unlocked
    expect(listPendingOps((await ctxOos.state.get<any>('autodl.v2')) ?? {})).toEqual([])
    await recOos.reconcile('timer') // 2nd attempt succeeds!
    expect(attempts).toBe(2)
    expect((await ctxOos.state.get<any>('autodl.v2'))?.proInstances).toEqual(['p-retry'])

    // 4. Pure summarizeCloudInventory enforces strict ownership and computes deterministic missing set
    const inv = summarizeCloudInventory(
      { proInstances: ['p1', 'p-miss'], manualProInstances: ['m1'], deploymentUuid: 'd-main', extraDeployments: ['d-ex', 'd-miss'] },
      {
        proList: [
          { uuid: 'p1', status: 'running' },
          { uuid: 'm1', status: 'shutdown' },
          { uuid: 'foreign-pro', status: 'running' },
        ],
        depList: [
          { uuid: 'd-ex', status: 'running', replica_num: 2 },
          { uuid: 'foreign-dep', status: 'running', replica_num: 5 },
        ],
      },
    )
    expect(inv.managedPro.map(i => i.uuid)).toEqual(['p1', 'm1'])
    expect(inv.proCapacityCount).toBe(2) // p1 running + p-miss missing
    expect(inv.mainDepMissing).toBe(true)
    expect(inv.extraRunningReplicas).toBe(2)
    expect(inv.allMissingIds).toEqual(['p-miss', 'd-main', 'd-miss'])
  })

  test('pruneMissing requires frozen confirmed uuids, aborts on refresh drift, and never clears unrelated pendingOps', async () => {
    let hidden: string | null = 'p'
    const h = makeHarness({
      pro: [{ uuid: 'p', name: 'p', status: 'running' }, { uuid: 'q', name: 'q', status: 'running' }],
      state: { proInstances: ['p', 'q'], pendingOps: [{ id: 'e-lock', kind: 'elastic-auto', at: 1 }] },
      hidePro: () => hidden,
    })
    const view1 = await h.rec.buildView()
    const warning = view1.notices?.find(n => n.body?.includes('UUID'))?.body ?? ''
    expect(warning).toContain('UUID：p。')
    const pruneAction1 = view1.actions?.find(a => a.id === 'pruneMissing')
    expect((pruneAction1?.params as any)?.uuids).toEqual(['p'])

    // Background view refresh changes missing set to q; submitting the old dialog's frozen params ({ uuids: ['p'] }) MUST abort!
    hidden = 'q'
    await h.rec.buildView()
    const resDrift = await h.rec.actions.pruneMissing(pruneAction1?.params as any)
    expect(resDrift.message).toContain('已变化')
    expect((await h.ctx.state.get<any>('autodl.v2'))?.proInstances).toEqual(['p', 'q'])

    // Missing params also aborts!
    const resEmpty = await h.rec.actions.pruneMissing({})
    expect(resEmpty.message).toContain('缺少已确认')
    expect((await h.ctx.state.get<any>('autodl.v2'))?.proInstances).toEqual(['p', 'q'])

    // Confirming with the refreshed view's params removes ONLY q and leaves unrelated elastic pendingOps intact!
    const view2 = await h.rec.buildView()
    const pruneAction2 = view2.actions?.find(a => a.id === 'pruneMissing')
    expect((pruneAction2?.params as any)?.uuids).toEqual(['q'])
    const res2 = await h.rec.actions.pruneMissing(pruneAction2?.params as any)
    expect(res2.message).toContain('已清理 1 条')
    expect((await h.ctx.state.get<any>('autodl.v2'))?.proInstances).toEqual(['p'])
    expect(listPendingOps((await h.ctx.state.get<any>('autodl.v2')) ?? {}).map(o => o.id)).toEqual(['e-lock'])

    // Unlocking requires explicit unlockPending with confirmed opIds
    const unlockAction = view2.actions?.find(a => a.id === 'unlockPending')
    expect((unlockAction?.params as any)?.opIds).toEqual(['e-lock'])
    const resUnlock = await h.rec.actions.unlockPending(unlockAction?.params as any)
    expect(resUnlock.message).toContain('已解除 1 项')
    expect(listPendingOps((await h.ctx.state.get<any>('autodl.v2')) ?? {})).toEqual([])
  })

  for (const backend of ['elastic', 'pro'] as const) {
    for (const fault of ['timeout', 'gateway', 'no-id'] as const) {
      test(`recheck-060 P1-1: real AutoDLClient ${backend} create (${fault}) keeps pendingOps lock and never retries or registers empty UUID`, async () => {
        const requests: string[] = []
        const client = new AutoDLClient('fake', {
          baseUrl: 'https://test.invalid',
          fetchImpl: (async (url: any) => {
            requests.push(String(url))
            if (fault === 'timeout') throw new DOMException('deadline', 'AbortError')
            if (fault === 'gateway') return new Response('bad gateway', { status: 502 })
            return Response.json({ code: 'Success', data: backend === 'pro' ? '' : {} })
          }) as unknown as typeof fetch,
        })
        const h = makeHarness({
          cfg: { backend, manualReplicas: 1, idleShutdownMinutes: 0 },
          pro: [],
          deps: [],
          state: { proInstances: [] },
        })
        // Re-bind create methods onto a reconciler backed by the real AutoDLClient transport
        const recReal = createReconciler({
          ctx: h.ctx,
          cfg: parseConfig({ autodlToken: 't', backend, autoScale: false, manualReplicas: 1, idleShutdownMinutes: 0, exposeWeb6006: false }),
          autodl: {
            getBalance: async () => ({ assets: 100_000 }),
            listProInstances: async () => [],
            createProInstance: client.createProInstance.bind(client),
            powerOnProInstance: async () => ({}),
            powerOffProInstance: async () => ({}),
            releaseProInstance: async () => ({}),
            listDeployments: async () => [],
            createDeployment: client.createDeployment.bind(client),
            setDeploymentReplicas: async () => ({}),
            stopDeploymentContainer: async () => ({}),
          },
        })
        await recReal.reconcile('timer')
        const s1 = await h.ctx.state.get<any>('autodl.v2')
        await recReal.reconcile('timer')
        expect(requests.length).toBe(1)
        expect(listPendingOps(s1).length).toBe(1)
        expect(s1.proInstances ?? []).toEqual([])
        expect(s1.deploymentUuid).toBeUndefined()
      })
    }
  }

  test('recheck-060 P1-2: consecutive state read failures never overwrite persisted inventory, paused flag, or pendingOps', async () => {
    const h = makeHarness({
      cfg: { manualReplicas: 1, idleShutdownMinutes: 0 },
      state: { paused: true, proInstances: ['p'], pendingOps: [{ id: 'xx', kind: 'pro-auto', at: 10 }] },
    })
    const origGet = h.ctx.state.get.bind(h.ctx.state)
    let readCount = 0
    h.ctx.state.get = async (k) => {
      if (++readCount <= 2) throw new Error('state temporarily unavailable')
      return origGet(k)
    }
    await h.rec.reconcile('timer')
    const afterFailure = await origGet<any>('autodl.v2')
    expect(afterFailure.proInstances).toEqual(['p'])
    expect(afterFailure.paused).toBe(true)
    expect(afterFailure.pendingOps).toEqual([{ id: 'xx', kind: 'pro-auto', at: 10 }])

    // Once state reads recover, paused flag is still honored and zero creates are issued
    await h.rec.reconcile('timer')
    expect(h.calls).toEqual([])
  })

  test('recheck-060 P1-3: mid-drain failure keeps draining/paused persisted; missing extra deployment keeps draining until visible', async () => {
    // 3A. Partial failure during drainAll preserves draining=true and paused=true so p is never rebooted
    const hFail = makeHarness({
      cfg: { manualReplicas: 2, idleShutdownMinutes: 0 },
      state: { proInstances: ['p', 'q'] },
      pro: [{ uuid: 'p', name: 'p', status: 'running' }, { uuid: 'q', name: 'q', status: 'running' }],
    })
    const recFail = createReconciler({
      ctx: hFail.ctx,
      cfg: parseConfig({ autodlToken: 't', backend: 'pro', autoScale: false, manualReplicas: 2, idleShutdownMinutes: 0, exposeWeb6006: false }),
      autodl: {
        getBalance: async () => ({ assets: 100_000 }),
        listProInstances: async () => hFail.pro,
        createProInstance: async () => 'p-new',
        powerOnProInstance: async (id) => { hFail.calls.push(`on ${id}`) },
        powerOffProInstance: async (id) => {
          if (id === 'q') throw new Error('unavailable')
          hFail.calls.push(`off ${id}`)
          hFail.pro[0]!.status = 'shutdown'
        },
        releaseProInstance: async () => ({}),
        listDeployments: async () => [],
        createDeployment: async () => 'd',
        setDeploymentReplicas: async () => ({}),
        stopDeploymentContainer: async () => ({}),
      },
    })
    await expect(recFail.actions.drainAll()).rejects.toThrow('unavailable')
    const sMid = await hFail.ctx.state.get<any>('autodl.v2')
    expect(sMid.draining).toBe(true)
    expect(sMid.paused).toBe(true)
    // Next tick retries draining q and NEVER powers p back on
    await recFail.runOnce('timer').catch(() => {})
    expect(hFail.calls).toEqual(['off p'])

    // 3B. Missing extra deployment keeps draining=true across omitted ticks and stops extra once visible again
    let hideExtra: string | null = 'extra'
    const hExtra = makeHarness({
      cfg: { backend: 'elastic', manualReplicas: 1, idleShutdownMinutes: 0 },
      pro: [],
      deps: [{ uuid: 'extra', status: 'running', replica_num: 1 }],
      state: { proInstances: [], extraDeployments: ['extra'] },
      hideDep: () => hideExtra,
      applyScale: true,
    })
    await hExtra.rec.actions.drainAll()
    expect((await hExtra.ctx.state.get<any>('autodl.v2'))?.draining).toBe(true)
    await hExtra.rec.runOnce('timer') // extra still hidden -> MUST stay draining=true!
    expect((await hExtra.ctx.state.get<any>('autodl.v2'))?.draining).toBe(true)
    hideExtra = null
    await hExtra.rec.runOnce('timer') // extra visible -> scales extra to 0
    expect(hExtra.calls).toEqual(['scale extra 0'])
    await hExtra.rec.runOnce('timer') // cloud confirms replica_num=0 -> clears draining!
    expect((await hExtra.ctx.state.get<any>('autodl.v2'))?.draining).toBe(false)
  })

  for (const primary of ['pro', 'elastic'] as const) {
    test(`recheck-060 P2-5a: idle shutdown stops manual resources on the other backend too (primary=${primary})`, async () => {
      let t = 1000
      const hasOtherPro = primary === 'elastic'
      const h = makeHarness({
        cfg: { backend: primary, autoScale: true, maxReplicas: 1, idleShutdownMinutes: 1 },
        now: () => t,
        pro: hasOtherPro ? [{ uuid: 'p', name: 'p', status: 'running' }] : [],
        deps: hasOtherPro ? [] : [{ uuid: 'extra', status: 'running', replica_num: 1 }],
        state: {
          proInstances: [],
          manualProInstances: hasOtherPro ? ['p'] : [],
          extraDeployments: hasOtherPro ? [] : ['extra'],
        },
      })
      await h.rec.runOnce('timer')
      expect(h.calls).toEqual([])
      t += 3_600_000
      await h.rec.runOnce('timer')
      expect(h.calls).toEqual(hasOtherPro ? ['off p'] : ['scale extra 0'])
    })
  }

  test('recheck-060 P2-5b: opt-in proAutoRelease runs in auto idle mode after shutdown', async () => {
    let t = 1000
    const h = makeHarness({
      cfg: { autoScale: true, maxReplicas: 1, idleShutdownMinutes: 1, proAutoRelease: true },
      now: () => t,
    })
    await h.rec.runOnce('timer') // start idle timer
    t += 61_000
    await h.rec.runOnce('timer') // idle shutdown -> power off p
    expect(h.calls).toEqual(['off p'])
    h.pro[0]!.status = 'shutdown'
    t += 30_000
    await h.rec.runOnce('timer') // auto-idle-zero hold -> still runs opt-in release!
    expect(h.calls).toEqual(['off p', 'release p'])
    expect((await h.ctx.state.get<any>('autodl.v2'))?.proInstances).toEqual([])
  })

  for (const auto of [false, true] as const) {
    for (const scenario of ['rendering', 'uploading'] as const) {
      test(`recheck-061 P1: ${auto ? 'automatic' : 'configured'} token change during drain keeps checking old device (${scenario})`, async () => {
        let packState: 'uploading' | 'done' = scenario === 'uploading' ? 'uploading' : 'done'
        let detailReads = 0
        const calls: string[] = []
        const dev: any = {
          id: 'dev-old',
          name: 'p',
          online: true,
          tokenId: 't-old',
          working: scenario === 'rendering' ? { id: 'seg-1' } : null,
          settings: { render: true },
        }
        const pro: AutoDLProInstance[] = [{ uuid: 'p', name: 'p', status: 'running' }]
        const oldTok = { id: 't-old', name: 'old-autodl', kind: 'device', access: 'none', multi: true, kept: true, revoked: false }
        const newTok = { id: 't-new', name: 'new-autodl', kind: 'device', access: 'none', multi: true, kept: true, revoked: false }
        let switched = false

        const ctx = createMockContext<AutoDLSettings>({
          state: { 'autodl.v2': { tokenId: 't-old', tokenName: 'old-autodl', proInstances: ['p'] } },
          api: {
            get: async (p) => {
              if (p.startsWith('/api/v1/frame-packs?')) throw new Error('404 page not found')
              if (p === '/api/v1/tokens') return switched ? (auto ? [newTok] : [oldTok, newTok]) : [oldTok]
              if (p === '/api/v1/tokens/t-old/install') {
                return { token: oldTok, secret: 'dnt1.ws.old', install: [{ address: 'https://studio.example', linux: 'curl -fsSL https://studio.example/install.sh | sh -s -- -e https://studio.example -t dnt1.ws.old' }] }
              }
              if (p === '/api/v1/tokens/t-new/install') {
                return { token: newTok, secret: 'dnt1.ws.new', install: [{ address: 'https://studio.example', linux: 'curl -fsSL https://studio.example/install.sh | sh -s -- -e https://studio.example -t dnt1.ws.new' }] }
              }
              if (p.startsWith('/api/v1/jobs?')) return { items: [{ job: { id: 'j1' }, render: { state: 'done' } }] }
              if (p === '/api/v1/jobs/j1') {
                detailReads++
                return { framePacks: [{ jobId: 'j1', device: 'dev-old', state: packState, size: 100, sent: packState === 'done' ? 100 : 20 }] }
              }
              if (p === '/api/v1/devices') return [dev]
              throw new Error(`unexpected GET ${p}`)
            },
            patch: async (_p, body: any) => {
              if (typeof body?.node?.render === 'boolean') dev.settings = { render: body.node.render }
              return {}
            },
          },
        })
        const autodl: AutoDLClientLike = {
          getBalance: async () => ({ assets: 100_000 }),
          listProInstances: async () => pro,
          createProInstance: async () => 'p2',
          powerOnProInstance: async (id) => { calls.push(`on ${id}`) },
          powerOffProInstance: async (id) => { calls.push(`off ${id}`); pro[0]!.status = 'shutdown' },
          releaseProInstance: async (id) => { calls.push(`release ${id}`) },
          listDeployments: async () => [],
          createDeployment: async () => 'd',
          setDeploymentReplicas: async () => ({}),
          stopDeploymentContainer: async () => ({}),
        }

        const rec1 = createReconciler({ ctx, cfg: parseConfig({ autodlToken: 't', backend: 'pro', autoScale: false, manualReplicas: 1, idleShutdownMinutes: 0, exposeWeb6006: false }), autodl })
        await rec1.actions.drainAll()
        expect(calls).toEqual([])
        expect((await ctx.state.get<any>('autodl.v2'))?.draining).toBe(true)

        // Simulate user changing device token setting (which restarts the plugin with persisted state)
        switched = true
        const rec2 = createReconciler({ ctx, cfg: parseConfig({ autodlToken: 't', backend: 'pro', autoScale: false, manualReplicas: 1, idleShutdownMinutes: 0, exposeWeb6006: false, danioToken: auto ? '' : 't-new' }), autodl })
        const readsBefore = detailReads
        await rec2.runOnce('startup')
        expect(detailReads).toBeGreaterThan(readsBefore)
        expect(calls).toEqual([])
        expect((await ctx.state.get<any>('autodl.v2'))?.draining).toBe(true)
        expect((await ctx.state.get<any>('autodl.v2'))?.tokenId).toBe('t-old')

        // Once rendering and upload finish, next tick safely stops p and confirms shutdown
        dev.working = null
        packState = 'done'
        await rec2.runOnce('timer')
        expect(calls).toEqual(['off p'])
        await rec2.runOnce('timer')
        expect((await ctx.state.get<any>('autodl.v2'))?.draining).toBe(false)
      })
    }
  }

  test('recheck-061 boundary: accepted stop keeps draining until cloud confirms shutdown, throttles retries, and warns after 5 min', async () => {
    let t = 10_000
    const h = makeHarness({
      cfg: { manualReplicas: 1, idleShutdownMinutes: 0 },
      now: () => t,
    })
    await h.rec.actions.drainAll()
    expect(h.calls).toEqual(['off p'])
    expect((await h.ctx.state.get<any>('autodl.v2'))?.draining).toBe(true)

    // Still running within 2-min cooldown: stays draining (not paused) and does not spam off p
    for (let i = 0; i < 3; i++) {
      t += 30_000
      const r = await h.rec.runOnce('timer')
      expect(r.action).toBe('draining')
    }
    expect(h.calls).toEqual(['off p'])

    // Past 2-min cooldown and still running: retries off p once; past 5 min shows warning notice
    t += 300_000
    await h.rec.runOnce('timer')
    expect(h.calls).toEqual(['off p', 'off p'])
    const view = await h.rec.buildView()
    expect(view.notices?.some(n => n.title.includes('超过 5 分钟'))).toBe(true)

    // Once cloud confirms shutdown, draining clears cleanly
    h.pro[0]!.status = 'shutdown'
    await h.rec.runOnce('timer')
    expect((await h.ctx.state.get<any>('autodl.v2'))?.draining).toBe(false)
  })

  for (const status of [undefined, 'pulling', 'stopping'] as const) {
    test(`recheck-061 boundary: listed Pro instance with status=${String(status)} counts as occupied capacity and never triggers extra create`, async () => {
      const h = makeHarness({
        cfg: { manualReplicas: 1, idleShutdownMinutes: 0 },
        pro: [{ uuid: 'p', name: 'p', status }],
        state: { proInstances: ['p'] },
      })
      await h.rec.runOnce('timer')
      expect(h.calls).toEqual([])
      expect((await h.ctx.state.get<any>('autodl.v2'))?.proInstances).toEqual(['p'])
    })
  }

  test('recheck-061 boundary: nonstandard UnknownError JSON response is treated as uncertain and keeps creation locked', async () => {
    let count = 0
    const client = new AutoDLClient('fake', {
      baseUrl: 'https://test.invalid',
      fetchImpl: (async () => {
        count++
        return Response.json({ code: 'UnknownError', msg: 'upstream request timed out' })
      }) as unknown as typeof fetch,
    })
    const h = makeHarness({
      cfg: { backend: 'pro', manualReplicas: 1, idleShutdownMinutes: 0 },
      pro: [],
      state: { proInstances: [] },
    })
    const rec = createReconciler({
      ctx: h.ctx,
      cfg: parseConfig({ autodlToken: 't', backend: 'pro', autoScale: false, manualReplicas: 1, idleShutdownMinutes: 0, exposeWeb6006: false }),
      autodl: {
        getBalance: async () => ({ assets: 100_000 }),
        listProInstances: async () => [],
        createProInstance: client.createProInstance.bind(client),
        powerOnProInstance: async () => ({}),
        powerOffProInstance: async () => ({}),
        releaseProInstance: async () => ({}),
        listDeployments: async () => [],
        createDeployment: client.createDeployment.bind(client),
        setDeploymentReplicas: async () => ({}),
        stopDeploymentContainer: async () => ({}),
      },
    })
    await rec.reconcile('timer')
    await rec.reconcile('timer')
    expect(count).toBe(1)
    expect(listPendingOps((await h.ctx.state.get<any>('autodl.v2')) ?? {}).length).toBe(1)
  })

  for (const backend of ['pro', 'elastic'] as const) {
    test(`recheck-062 P1-1: launch (${backend}) is hidden and rejected during drain without cancelling drain`, async () => {
      const h = makeHarness({
        cfg: { manualReplicas: 1, idleShutdownMinutes: 0 },
        device: { working: { id: 'segment' }, settings: { render: true } },
      })
      const drainRes = await h.rec.actions.drainAll()
      expect((await h.ctx.state.get<any>('autodl.v2'))?.draining).toBe(true)
      expect(drainRes.view?.actions?.some(a => a.id === 'launch')).toBe(false)

      await expect(h.rec.actions.launch({ backend })).rejects.toThrow('禁止手动开机')
      expect((await h.ctx.state.get<any>('autodl.v2'))?.draining).toBe(true)

      h.device.working = null
      await h.rec.runOnce('timer')
      expect(h.calls).toEqual(['off p'])
      h.pro[0]!.status = 'shutdown'
      await h.rec.runOnce('timer')
      expect((await h.ctx.state.get<any>('autodl.v2'))?.draining).toBe(false)
      expect((await h.ctx.state.get<any>('autodl.v2'))?.paused).toBe(true)
    })
  }

  for (const extra of [true, false] as const) {
    for (const count of [undefined, 0] as const) {
      test(`recheck-062 P1-2a: elastic extra=${extra} replica_num=${String(count)} with live container still drains and keeps draining=true`, async () => {
        const calls: string[] = []
        const deps: AutoDLDeployment[] = [{ uuid: 'x', name: 'x', status: 'running', replica_num: count }]
        const ctx = createMockContext<AutoDLSettings>({
          state: { 'autodl.v2': { tokenId: 'tok-1', tokenName: 'autodl', proInstances: [], ...(extra ? { extraDeployments: ['x'] } : { deploymentUuid: 'x' }) } },
          api: {
            get: async (p) => {
              if (p.startsWith('/api/v1/frame-packs?')) throw new Error('404 page not found')
              if (p.startsWith('/api/v1/jobs?')) return { items: [] }
              if (p === '/api/v1/devices') return []
              if (p === '/api/v1/tokens') return [{ id: 'tok-1', name: 'autodl', kind: 'device', access: 'viewer', multi: true, kept: true, revoked: false }]
              if (p === '/api/v1/tokens/tok-1/install') return { token: { id: 'tok-1', name: 'autodl' }, secret: 'dnt1.ws.tok', install: [{ address: 'https://studio.example', linux: 'curl -fsSL https://studio.example/install.sh | sh -s -- -e https://studio.example -t dnt1.ws.tok' }] }
              throw new Error(p)
            },
            patch: async () => ({}),
          },
        })
        const rec = createReconciler({
          ctx,
          cfg: parseConfig({ autodlToken: 't', backend: 'elastic', autoScale: false, manualReplicas: 1, idleShutdownMinutes: 0, exposeWeb6006: false }),
          autodl: {
            getBalance: async () => ({ assets: 100_000 }),
            listProInstances: async () => [],
            createProInstance: async () => 'p',
            powerOnProInstance: async () => ({}),
            powerOffProInstance: async () => ({}),
            releaseProInstance: async () => ({}),
            listDeployments: async () => deps,
            createDeployment: async () => 'new1',
            setDeploymentReplicas: async (id, n) => { calls.push(`scale ${id} ${n}`); deps[0]!.replica_num = n },
            listDeploymentContainers: async () => [{ uuid: 'c1', status: 'running' }],
            stopDeploymentContainer: async () => ({}),
          },
        })
        const res = await rec.actions.drainAll()
        expect(res.view?.summary).toContain('1 台')
        expect(calls).toEqual(['scale x 0'])
        expect((await ctx.state.get<any>('autodl.v2'))?.draining).toBe(true)

        // Next tick with replica_num=0 but container STILL running must keep draining=true!
        await rec.runOnce('timer')
        expect((await ctx.state.get<any>('autodl.v2'))?.draining).toBe(true)
      })
    }
  }

  for (const count of [undefined, 0] as const) {
    test(`recheck-062 P1-2b: template change with replica_num=${String(count)} refuses delete/create while container live or delete fails`, async () => {
      const calls: string[] = []
      const deps: AutoDLDeployment[] = [{ uuid: 'x', name: 'x', status: 'running', replica_num: count }]
      let containerLive = true
      let packState = 'uploading'
      const ctx = createMockContext<AutoDLSettings>({
        state: { 'autodl.v2': { tokenId: 'tok-1', tokenName: 'autodl', proInstances: [], deploymentUuid: 'x', templateHash: 'old-hash' } },
        api: {
          get: async (p) => {
            if (p.startsWith('/api/v1/frame-packs?')) throw new Error('404 page not found')
            if (p.startsWith('/api/v1/jobs?')) return { items: [{ job: { id: 'j1' }, render: { state: 'done' } }] }
            if (p === '/api/v1/jobs/j1') return { framePacks: [{ jobId: 'j1', device: 'd1', state: packState, size: 100, sent: 10 }] }
            if (p === '/api/v1/devices') return [{ id: 'd1', name: 'x', online: true, tokenId: 'tok-1', working: null, settings: { render: true } }]
            if (p === '/api/v1/tokens') return [{ id: 'tok-1', name: 'autodl', kind: 'device', access: 'viewer', multi: true, kept: true, revoked: false }]
            if (p === '/api/v1/tokens/tok-1/install') return { token: { id: 'tok-1', name: 'autodl' }, secret: 'dnt1.ws.tok', install: [{ address: 'https://studio.example', linux: 'curl -fsSL https://studio.example/install.sh | sh -s -- -e https://studio.example -t dnt1.ws.tok' }] }
            throw new Error(p)
          },
          patch: async () => ({}),
        },
      })
      const rec = createReconciler({
        ctx,
        cfg: parseConfig({ autodlToken: 't', backend: 'elastic', autoScale: false, manualReplicas: 1, idleShutdownMinutes: 0, exposeWeb6006: false }),
        autodl: {
          getBalance: async () => ({ assets: 100_000 }),
          listProInstances: async () => [],
          createProInstance: async () => 'p',
          powerOnProInstance: async () => ({}),
          powerOffProInstance: async () => ({}),
          releaseProInstance: async () => ({}),
          listDeployments: async () => deps,
          createDeployment: async () => { calls.push('create new1'); return 'new1' },
          deleteDeployment: async (id) => { calls.push(`delete ${id}`); throw new Error('still active') },
          setDeploymentReplicas: async (id, n) => { calls.push(`scale ${id} ${n}`) },
          listDeploymentContainers: async () => (containerLive ? [{ uuid: 'c1', status: 'running' }] : []),
          stopDeploymentContainer: async () => ({}),
        },
      })
      // 1. Live container + upload -> NO delete, NO create!
      await rec.runOnce('timer')
      expect(calls).toEqual([])
      expect((await ctx.state.get<any>('autodl.v2'))?.deploymentUuid).toBe('x')

      // 2. Container stopped & upload done, but deleteDeployment fails -> keeps deploymentUuid='x' and NEVER creates new1!
      containerLive = false
      packState = 'done'
      deps[0]!.replica_num = 0
      // Update device patch mock to confirm render=false
      const origGet = ctx.api.get.bind(ctx.api)
      let renderVal = true
      ctx.api.get = (async (p: string) => {
        if (p === '/api/v1/devices') return [{ id: 'd1', name: 'x', online: true, tokenId: 'tok-1', working: null, settings: { render: renderVal } }]
        return origGet(p as any)
      }) as any
      ctx.api.patch = (async (_p: string, body: any) => {
        if (typeof body?.node?.render === 'boolean') renderVal = body.node.render
        return {}
      }) as any
      await rec.runOnce('timer')
      expect(calls).toEqual(['delete x'])
      expect((await ctx.state.get<any>('autodl.v2'))?.deploymentUuid).toBe('x')
    })
  }

  test('recheck-062 P1-2c: deferred elastic drain notification never promises billing stopped before confirmation', async () => {
    const deps: AutoDLDeployment[] = [{ uuid: 'x', name: 'x', status: 'running', replica_num: 1 }]
    const h = makeHarness({
      cfg: { backend: 'elastic', manualReplicas: 1, idleShutdownMinutes: 0 },
      pro: [],
      deps,
      state: { proInstances: [], deploymentUuid: 'x' },
      device: { working: { id: 'seg' }, settings: { render: true } },
    })
    await h.rec.actions.drainAll()
    h.device.working = null
    await h.rec.runOnce('timer')
    expect((await h.ctx.state.get<any>('autodl.v2'))?.draining).toBe(true)
    expect(h.ctx.notifications.at(-1)?.body ?? '').not.toContain('停止计费')
  })

  test('recheck-062 P1-3: auto pool stays isolated from manual Pro and restores plugin-paused retained devices', async () => {
    // 3A. Manual Pro launch does not displace auto Pro under fixed manualReplicas=1
    const hDisplace = makeHarness({
      cfg: { backend: 'pro', manualReplicas: 1, idleShutdownMinutes: 0 },
      pro: [{ uuid: 'p', name: 'p', status: 'running' }],
      device: { name: 'p', settings: { render: true } },
    })
    await hDisplace.rec.runOnce('timer')
    expect(hDisplace.calls).toEqual([])
    await hDisplace.rec.actions.launch({ backend: 'pro' })
    await hDisplace.rec.runOnce('timer')
    expect(hDisplace.calls).toEqual(['create'])

    // 3B. Empty auto pool does not hijack/restart a stopped manual RTX 4090
    const hHijack = makeHarness({
      cfg: { backend: 'pro', manualReplicas: 1, idleShutdownMinutes: 0 },
      pro: [],
      state: { proInstances: [] },
    })
    await hHijack.rec.actions.launch({ backend: 'pro', gpuPreset: 'RTX 4090' })
    hHijack.pro[0]!.status = 'shutdown'
    await hHijack.rec.runOnce('timer')
    expect(hHijack.calls).toEqual(['create', 'create'])
    expect(hHijack.calls).not.toContain('on p1')

    // 3C. Scaling elastic main to 0 restores render=true on plugin-paused retained device, never touches user-paused device
    const userPaused: any = { id: 'd-user', name: 'user-paused', online: true, tokenId: 'tok-1', working: null, settings: { render: false } }
    const retainedDev: any = { id: 'd-ret', name: 'extra', online: true, tokenId: 'tok-1', working: null, settings: { render: true } }
    const deps: AutoDLDeployment[] = [
      { uuid: 'x', name: 'x', status: 'running', replica_num: 1 },
      { uuid: 'extra', name: 'extra', status: 'running', replica_num: 1 },
    ]
    const scaledCalls: string[] = []
    const ctxRet = createMockContext<AutoDLSettings>({
      state: { 'autodl.v2': { tokenId: 'tok-1', tokenName: 'autodl', proInstances: [], deploymentUuid: 'x', extraDeployments: ['extra'] } },
      api: {
        get: async (p) => {
          if (p.startsWith('/api/v1/frame-packs?')) throw new Error('404 page not found')
          if (p.startsWith('/api/v1/jobs?')) return { items: [] }
          if (p === '/api/v1/devices') return [retainedDev, userPaused]
          if (p === '/api/v1/tokens') return [{ id: 'tok-1', name: 'autodl', kind: 'device', access: 'viewer', multi: true, kept: true, revoked: false }]
          if (p === '/api/v1/tokens/tok-1/install') return { token: { id: 'tok-1', name: 'autodl' }, secret: 'dnt1.ws.tok', install: [{ address: 'https://studio.example', linux: 'curl -fsSL https://studio.example/install.sh | sh -s -- -e https://studio.example -t dnt1.ws.tok' }] }
          throw new Error(p)
        },
        patch: async (path, body: any) => {
          const id = path.split('/')[4]
          const target = [retainedDev, userPaused].find(d => d.id === id)
          if (target && typeof body?.node?.render === 'boolean') target.settings = { render: body.node.render }
          return {}
        },
      },
    })
    const recRet = createReconciler({
      ctx: ctxRet,
      cfg: parseConfig({ autodlToken: 't', backend: 'elastic', autoScale: false, manualReplicas: 0, idleShutdownMinutes: 0, exposeWeb6006: false }),
      autodl: {
        getBalance: async () => ({ assets: 100_000 }),
        listProInstances: async () => [],
        createProInstance: async () => 'p',
        powerOnProInstance: async () => ({}),
        powerOffProInstance: async () => ({}),
        releaseProInstance: async () => ({}),
        listDeployments: async () => deps,
        createDeployment: async () => 'new',
        setDeploymentReplicas: async (id, n) => { scaledCalls.push(`scale ${id} ${n}`); const d = deps.find(x => x.uuid === id); if (d) d.replica_num = n },
        listDeploymentContainers: async id => (deps.find(x => x.uuid === id)?.replica_num ? [{ uuid: `c-${id}`, status: 'running' }] : []),
        stopDeploymentContainer: async () => ({}),
      },
    })
    for (let i = 0; i < 3; i++) await recRet.runOnce('timer')
    expect(scaledCalls).toEqual(['scale x 0'])
    expect(retainedDev.settings.render).toBe(true)
    expect(userPaused.settings.render).toBe(false)
  })

  test('recheck-062 P2-1/2/3: release prunes old token, partial/repeat drain honors cooldown, opt-in release runs after manual drain', async () => {
    // P2-1. Releasing last Pro prunes old token so new fleet under t2 never pauses t1 device
    const devT1: any = { id: 'd-t1', name: 'old', online: true, tokenId: 't1', working: null, settings: { render: true } }
    const proList: AutoDLProInstance[] = [{ uuid: 'p1', name: 'p1', status: 'running' }]
    const tok1 = { id: 't1', name: 't1', kind: 'device', access: 'none', multi: true, kept: true, revoked: false }
    const tok2 = { id: 't2', name: 't2', kind: 'device', access: 'none', multi: true, kept: true, revoked: false }
    const ctxTok = createMockContext<AutoDLSettings>({
      state: { 'autodl.v2': { tokenId: 't1', tokenName: 't1', proInstances: ['p1'] } },
      api: {
        get: async (p) => {
          if (p.startsWith('/api/v1/frame-packs?')) throw new Error('404 page not found')
          if (p === '/api/v1/tokens') return [tok1, tok2]
          if (p === '/api/v1/tokens/t1/install') return { token: tok1, secret: 'dnt1.ws.1', install: [{ address: 'https://studio.example', linux: 'curl -fsSL https://studio.example/install.sh | sh -s -- -e https://studio.example -t dnt1.ws.1' }] }
          if (p === '/api/v1/tokens/t2/install') return { token: tok2, secret: 'dnt1.ws.2', install: [{ address: 'https://studio.example', linux: 'curl -fsSL https://studio.example/install.sh | sh -s -- -e https://studio.example -t dnt1.ws.2' }] }
          if (p.startsWith('/api/v1/jobs?')) return { items: [] }
          if (p === '/api/v1/devices') return [devT1]
          throw new Error(p)
        },
        patch: async (_p, body: any) => { if (typeof body?.node?.render === 'boolean') devT1.settings = { render: body.node.render }; return {} },
      },
    })
    const autodlTok: AutoDLClientLike = {
      getBalance: async () => ({ assets: 100_000 }),
      listProInstances: async () => proList,
      createProInstance: async () => { proList.push({ uuid: 'p2', name: 'p2', status: 'running' }); return 'p2' },
      powerOnProInstance: async () => ({}),
      powerOffProInstance: async () => ({}),
      releaseProInstance: async (id) => { const idx = proList.findIndex(i => i.uuid === id); if (idx >= 0) proList.splice(idx, 1) },
      listDeployments: async () => [],
      createDeployment: async () => 'd',
      setDeploymentReplicas: async () => ({}),
      stopDeploymentContainer: async () => ({}),
    }
    const recOld = createReconciler({ ctx: ctxTok, cfg: parseConfig({ autodlToken: 't', backend: 'pro', autoScale: false, manualReplicas: 1, idleShutdownMinutes: 0, exposeWeb6006: false, danioToken: 't1' }), autodl: autodlTok })
    await recOld.runOnce('timer')
    proList[0]!.status = 'shutdown'
    await recOld.actions.releaseInstance({ uuid: 'p1' })
    expect((await ctxTok.state.get<any>('autodl.v2'))?.trackedTokenIds).toBeUndefined()

    const recNew = createReconciler({ ctx: ctxTok, cfg: parseConfig({ autodlToken: 't', backend: 'pro', autoScale: false, manualReplicas: 1, idleShutdownMinutes: 0, exposeWeb6006: false, danioToken: 't2' }), autodl: autodlTok })
    await recNew.runOnce('startup')
    await recNew.actions.drainAll()
    expect((await ctxTok.state.get<any>('autodl.v2'))?.trackedTokenIds).toEqual(['t2'])
    expect(devT1.settings.render).toBe(true)

    // P2-2a. Partial drain failure persists drainSentAt.p immediately so next tick skips p
    const callsCD: string[] = []
    const hCD = makeHarness({
      cfg: { manualReplicas: 2, idleShutdownMinutes: 0 },
      pro: [{ uuid: 'p', name: 'p', status: 'running' }, { uuid: 'q', name: 'q', status: 'running' }],
      state: { proInstances: ['p', 'q'] },
      now: () => 200_000,
    })
    const recCD = createReconciler({
      ctx: hCD.ctx,
      cfg: parseConfig({ autodlToken: 't', backend: 'pro', autoScale: false, manualReplicas: 2, idleShutdownMinutes: 0, exposeWeb6006: false }),
      now: () => 200_000,
      autodl: {
        getBalance: async () => ({ assets: 100_000 }),
        listProInstances: async () => hCD.pro,
        createProInstance: async () => 'x',
        powerOnProInstance: async () => ({}),
        powerOffProInstance: async (id) => { callsCD.push(`off ${id}`); if (id === 'q') throw new Error('unavailable') },
        releaseProInstance: async () => ({}),
        listDeployments: async () => [],
        createDeployment: async () => 'd',
        setDeploymentReplicas: async () => ({}),
        stopDeploymentContainer: async () => ({}),
      },
    })
    await expect(recCD.actions.drainAll()).rejects.toThrow('unavailable')
    expect((await hCD.ctx.state.get<any>('autodl.v2'))?.drainSentAt?.p).toBe(200_000)
    await recCD.reconcile('timer')
    expect(callsCD).toEqual(['off p', 'off q', 'off q'])

    // P2-2b. Repeat drainAll button click within cooldown does not duplicate off p
    const hBtn = makeHarness({ cfg: { manualReplicas: 1, idleShutdownMinutes: 0 }, now: () => 200_000 })
    await hBtn.rec.actions.drainAll()
    await hBtn.rec.actions.drainAll()
    expect(hBtn.calls).toEqual(['off p'])

    // P2-3. Opt-in proAutoRelease runs when cloud confirms shutdown after manual drain
    const hRel = makeHarness({ cfg: { manualReplicas: 1, idleShutdownMinutes: 0, proAutoRelease: true } })
    await hRel.rec.actions.drainAll()
    hRel.pro[0]!.status = 'shutdown'
    await hRel.rec.runOnce('timer')
    expect(hRel.calls).toEqual(['off p', 'release p'])
    expect((await hRel.ctx.state.get<any>('autodl.v2'))?.proInstances).toEqual([])
    expect((await hRel.ctx.state.get<any>('autodl.v2'))?.draining).toBe(false)
    expect((await hRel.ctx.state.get<any>('autodl.v2'))?.paused).toBe(true)
  })
})

describe('unconfigured onboarding view & icon contract (v0.6.4)', () => {
  test('renders minimal setup notice without checklist or buttons when autodlToken is blank', async () => {
    const ctx = createMockContext<AutoDLSettings>({
      settings: {},
      api: { get: async () => [] },
    })
    const hooks = await initPlugin(ctx)
    const view = await hooks.view?.()
    expect(view?.summary).toContain('未配置 AutoDL 开发者 Token')
    expect(view?.notices?.[0]?.body).toContain('设置')
    expect(view?.tables).toEqual([])
    expect(view?.actions).toEqual([])
  })

  test('unlockPending uses bundled i-lucide-shield-check icon, declares output.download, and falls back on 403 viewer token create', async () => {
    const pkg = JSON.parse(readFileSync(join(import.meta.dir, '..', 'package.json'), 'utf8'))
    const props = pkg.danio.settings.properties
    expect(pkg.version).toMatch(/^\d+\.\d+\.\d+/)
    expect(pkg.danio.name).toBe('AutoDL')
    expect(pkg.danio.permissions).toEqual(['workspace.view', 'output.download', 'device.manage'])
    expect(pkg.danio.actions).toBeUndefined()

    // Fallback check: if POST /api/v1/tokens with access=viewer returns 403, retries cleanly with access=none
    const postedAccess: string[] = []
    const ctx403 = createMockContext<AutoDLSettings>({
      api: {
        get: async (p) => {
          if (p === '/api/v1/tokens') return []
          throw new Error(p)
        },
        post: async (p, body: any) => {
          if (p === '/api/v1/tokens') {
            postedAccess.push(body.access)
            if (body.access === 'viewer') throw new Error('403 不能授予超出自己的权限')
            return {
              token: { id: 'tok-fallback', name: 'autodl', access: 'none', multi: true, kept: true },
              secret: 'dnt1.ws.fb',
              install: [{ address: 'https://studio.example', linux: 'curl -fsSL https://studio.example/install.sh | sh -s -- -e https://studio.example -t dnt1.ws.fb' }],
            }
          }
          throw new Error(p)
        },
      },
    })
    const plan = await resolveTokenInstall(ctx403, parseConfig({ autodlToken: 't', autoTokenAccess: 'viewer' }), {})
    expect(postedAccess).toEqual(['viewer', 'none'])
    expect(plan.tokenId).toBe('tok-fallback')

    expect(props.exposeWeb6006.type).toBe('boolean')
    expect(props.exposeWeb6006.default).toBe(true)
    expect(props.autoTokenAccess.default).toBe('viewer')
    expect(props.workerWebToken.secret).toBe(true)
    expect(props.sharedCacheGb.default).toBe(0)
    expect(props.proAutoRelease.default).toBe(false)
    expect(props.backend.oneOf.map((o: any) => o.const)).toEqual(['pro', 'elastic'])
    expect(props.autoScale.type).toBe('boolean')
    expect(props.proDataCenter.when).toEqual({ backend: 'pro' })
    expect(props.elasticDataCenter.when).toEqual({ backend: 'elastic' })
    expect(props.maxReplicas.when).toEqual({ autoScale: true })
    expect(props.manualReplicas.when).toEqual({ autoScale: false })
    expect(props.fallbackGpus.when).toEqual({ backend: 'elastic' })
    expect(props.proExpandDiskGb.when).toEqual({ backend: 'pro' })
  })
})

describe('chunk-aware autoscaling & elastic 6006 protocol (v0.6.6)', () => {
  test('scales up only to claimable/active chunks instead of opening idle extra machines', async () => {
    const cfg = parseConfig({ autodlToken: 'tok', danioToken: 'autodl', backend: 'elastic', autoScale: true, maxReplicas: 3, idleShutdownMinutes: 5 })
    const createdPayloads: any[] = []
    let jobChunks: any[] = [
      { index: 0, state: 'pending', assignee: '', count: 50, done: 0 },
      { index: 1, state: 'pending', assignee: '', count: 50, done: 0 },
    ]
    const devices: any[] = []

    const ctx = createMockContext<AutoDLSettings>({
      api: {
        get: async (p) => {
          if (p.startsWith('/api/v1/frame-packs?')) throw new Error('404 page not found')
          if (p.startsWith('/api/v1/jobs?')) {
            return {
              items: [{
                job: { id: 'job-2chunks', settings: { frames: '1-100', chunkSize: 50 } },
                render: { state: 'running' },
                total: 100,
                frames: 0,
              }],
            }
          }
          if (p === '/api/v1/jobs/job-2chunks') {
            return { chunks: jobChunks, framePacks: [] }
          }
          if (p === '/api/v1/tokens') {
            return [{ id: 'tok-1', name: 'autodl', kind: 'device', access: 'viewer', multi: true, kept: true }]
          }
          if (p === '/api/v1/tokens/tok-1/install') {
            return {
              token: { id: 'tok-1', name: 'autodl', kind: 'device', access: 'viewer', multi: true, kept: true },
              secret: 'dnt1.ws.x',
              install: [{ address: 'https://studio.example', linux: 'curl -fsSL https://studio.example/install.sh | sh -s -- -e https://studio.example -t dnt1.ws.x' }],
            }
          }
          if (p === '/api/v1/devices') return devices
          throw new Error(`unexpected GET ${p}`)
        },
      },
    })

    const autodl = {
      getBalance: async () => ({ assets: 100_000, voucher_balance: 0, accumulate: 0 }),
      createDeployment: async (opts: any) => {
        createdPayloads.push(opts)
        return 'dep-2chunks'
      },
      listDeployments: async () => createdPayloads.length
        ? [{ uuid: 'dep-2chunks', name: 'danio', status: 'running', replica_num: createdPayloads[0].replicaNum }]
        : [],
      setDeploymentReplicas: async () => ({}),
      listDeploymentContainers: async () => createdPayloads.length
        ? Array.from({ length: createdPayloads[0].replicaNum }, (_, i) => ({ uuid: `c-${i}`, status: 'running' }))
        : [],
      stopDeploymentContainer: async () => ({}),
      deleteDeployment: async () => ({}),
      createProInstance: async () => 'pro-x',
      listProInstances: async () => [],
      powerOnProInstance: async () => ({}),
      powerOffProInstance: async () => ({}),
      releaseProInstance: async () => ({}),
    }

    const scaler = createReconciler({ ctx, cfg, autodl: autodl as any, now: () => 1_000_000 })
    const r1 = await scaler.runOnce('job.submitted')
    expect(r1.action).toBe('created')
    // Job only has 2 chunks -> must open 2 machines instead of maxReplicas=3!
    expect(createdPayloads.length).toBe(1)
    expect(createdPayloads[0].replicaNum).toBe(2)
    // Elastic deployment explicitly enables HTTP protocol on port 6006 when exposeWeb6006=true
    expect(createdPayloads[0].service6006PortProtocol).toBe('http')

    // Verify AutoDLClient wire payload includes service_6006_port_protocol
    const sentBodies: any[] = []
    const realClient = new AutoDLClient('tok', {
      fetchImpl: (async (_url: string, init?: RequestInit) => {
        sentBodies.push(JSON.parse(String(init?.body ?? '{}')))
        return new Response(JSON.stringify({ code: 'Success', data: { deployment_uuid: 'dep-wire' } }), { status: 200 })
      }) as typeof fetch,
    })
    await realClient.createDeployment({
      name: 'demo',
      replicaNum: 2,
      reuseContainer: true,
      dcList: ['beijingDC2'],
      gpuNameSet: ['RTX PRO 6000'],
      gpuNum: 1,
      cudaFrom: 120,
      priceTo: 5000,
      imageUuid: 'img-1',
      cmd: 'echo hi',
      service6006PortProtocol: 'http',
    })
    expect(sentBodies[0].container_template.service_6006_port_protocol).toBe('http')

    // Case 2: Local PC is already rendering chunk 0, only chunk 1 is pending -> needs 1 AutoDL machine
    const dLocal = computeDesired(
      cfg,
      { activeJobs: 1, remainingFrames: 100, demandReplicas: 1 },
      { busy: [], online: [] },
      0,
      {},
      2_000_000,
      0,
    )
    expect(dLocal.op).toBe('scale')
    expect(dLocal.desired).toBe(1)

    // Case 3: Local PC is rendering the only chunk (demandReplicas === 0, AutoDL busy === 0) -> do not boot idle GPU
    const dNone = computeDesired(
      cfg,
      { activeJobs: 1, remainingFrames: 50, demandReplicas: 0 },
      { busy: [], online: [] },
      0,
      {},
      2_000_000,
      0,
    )
    expect(dNone.op).toBe('hold')
    expect(dNone.desired).toBe(0)

    // Case 4: 3 AutoDL machines are already running and 2 are busy while demand drops to 2 -> hold 3 (no mid-job thrash)
    const dHold = computeDesired(
      cfg,
      { activeJobs: 1, remainingFrames: 80, demandReplicas: 2 },
      { busy: [{ id: 'd1' } as any, { id: 'd2' } as any], online: [{ id: 'd1' } as any, { id: 'd2' } as any, { id: 'd3' } as any] },
      3,
      {},
      2_000_000,
      3,
    )
    expect(dHold.op).toBe('scale')
    expect(dHold.desired).toBe(3)
  })

  test('v0.6.7 regression: Version 2 queued job with v1 done chunks still boots workers before first claim', async () => {
    const cfg = parseConfig({ autodlToken: 'tok', danioToken: 'autodl', backend: 'elastic', autoScale: true, maxReplicas: 3, idleShutdownMinutes: 5 })
    const created: any[] = []
    let v2Chunks: any[] = [
      // Version 1 finished chunks still present in danio until the first worker claims v2
      { index: 0, state: 'done', assignee: 'old-dev-1', count: 50, done: 50, stale: 50, superseded: false },
      { index: 1, state: 'done', assignee: 'old-dev-2', count: 50, done: 50, stale: 50, superseded: false },
    ]
    const ctx = createMockContext<AutoDLSettings>({
      api: {
        get: async (p) => {
          if (p.startsWith('/api/v1/frame-packs?')) throw new Error('404 page not found')
          if (p.startsWith('/api/v1/jobs?')) {
            return {
              items: [{
                job: { id: 'job-v2', settings: { frames: '1-100', chunkSize: 50 } },
                render: { state: 'queued', version: 2 },
                total: 100,
                frames: 0,
              }],
            }
          }
          if (p === '/api/v1/jobs/job-v2') {
            return { chunks: v2Chunks, framePacks: [] }
          }
          if (p === '/api/v1/tokens') {
            return [{ id: 'tok-1', name: 'autodl', kind: 'device', access: 'viewer', multi: true, kept: true }]
          }
          if (p === '/api/v1/tokens/tok-1/install') {
            return {
              token: { id: 'tok-1', name: 'autodl', kind: 'device', access: 'viewer', multi: true, kept: true },
              secret: 'dnt1.ws.x',
              install: [{ address: 'https://studio.example', linux: 'curl -fsSL https://studio.example/install.sh | sh -s -- -e https://studio.example -t dnt1.ws.x' }],
            }
          }
          if (p === '/api/v1/devices') return []
          throw new Error(`unexpected GET ${p}`)
        },
      },
    })
    const autodl = {
      getBalance: async () => ({ assets: 100_000, voucher_balance: 0, accumulate: 0 }),
      createDeployment: async (opts: any) => {
        created.push(opts)
        return 'dep-v2'
      },
      listDeployments: async () => [],
      setDeploymentReplicas: async () => ({}),
      listDeploymentContainers: async () => [],
      stopDeploymentContainer: async () => ({}),
      deleteDeployment: async () => ({}),
      createProInstance: async () => 'pro-x',
      listProInstances: async () => [],
      powerOnProInstance: async () => ({}),
      powerOffProInstance: async () => ({}),
      releaseProInstance: async () => ({}),
    }

    const scaler = createReconciler({ ctx, cfg, autodl: autodl as any, now: () => 1_000_000 })
    const res = await scaler.runOnce('job.submitted')
    expect(res.action).toBe('created')
    expect(created.length).toBe(1)
    expect(created[0].replicaNum).toBe(2)

    // Also verify when v1 done chunks have stale=0/omitted (still queued v2 with 0 active chunks)
    v2Chunks = [
      { index: 0, state: 'done', assignee: 'old-dev-1', count: 50, done: 50, stale: 0, superseded: false },
      { index: 1, state: 'done', assignee: 'old-dev-2', count: 50, done: 50, stale: 0, superseded: false },
    ]
    const q = await inspectQueue(ctx.api)
    const demand = await inspectQueueDemand(ctx.api, q, [])
    expect(demand).toBe(2)

    // Multi-shot stale chunks: 3 separate shots of 10 stale frames with chunkSize=50 must count as 3 (shots never merge)
    v2Chunks = [
      { index: 0, state: 'done', assignee: 'old-dev-1', count: 10, done: 10, stale: 10, superseded: false },
      { index: 1, state: 'done', assignee: 'old-dev-1', count: 10, done: 10, stale: 10, superseded: false },
      { index: 2, state: 'done', assignee: 'old-dev-1', count: 10, done: 10, stale: 10, superseded: false },
    ]
    const demandShots = await inspectQueueDemand(ctx.api, q, [])
    expect(demandShots).toBe(3)

    // Stitch-only retry: job resumed back to state='queued' with all frames already done (frames===total, oldFrames===0)
    // must demand at most 1 worker (never spin up 50 machines just to stitch!).
    const stitchSummary: any = {
      job: { id: 'j-stitch', settings: { chunkSize: 10, fixedCamera: false, shots: Array.from({ length: 50 }, (_, i) => ({ start: i * 10 + 1, end: (i + 1) * 10 })) } },
      render: { state: 'queued', version: 3 },
      frames: 500,
      oldFrames: 0,
      total: 500,
    }
    expect(estimateJobChunks(stitchSummary)).toBe(1)
    const stitchQueue = {
      totalJobs: 1,
      queuedJobs: 1,
      runningJobs: 0,
      activeJobs: 1,
      remainingFrames: 0,
      recentJobIds: ['j-stitch'],
      truncated: false,
      activeJobEntries: [{ id: 'j-stitch', summary: stitchSummary }],
    }
    const stitchApi: any = {
      get: async () => ({
        rerendering: 0,
        chunks: Array.from({ length: 50 }, (_, i) => ({ index: i, state: 'done', version: 3, stale: 0, superseded: false })),
      }),
    }
    expect(await inspectQueueDemand(stitchApi, stitchQueue, [])).toBe(1)
  })

  test('v0.6.7 regression: running manual instances count toward auto maxReplicas and demand', () => {
    const cfg = parseConfig({ autodlToken: 'tok', backend: 'elastic', autoScale: true, maxReplicas: 3, idleShutdownMinutes: 5 })

    // 2 manual elastic instances already running & busy on a 2-chunk job -> auto main must hold at 0 (not boot 3 more!)
    const covered = computeDesired(
      cfg,
      { activeJobs: 1, remainingFrames: 100, demandReplicas: 2 },
      { busy: [{ id: 'm1' } as any, { id: 'm2' } as any], online: [{ id: 'm1' } as any, { id: 'm2' } as any] },
      2, // currentReplicas (2 manual extra)
      {},
      1_000_000,
      0, // mainReplicas
    )
    expect(covered.op).toBe('hold')
    expect(covered.desired).toBe(0)
    expect(covered.idleSince).toBeNull()

    // 2 manual elastic instances running, job has 5 chunks, maxReplicas=3 -> auto main opens only 1 (total 3, never 5)
    const toppedUp = computeDesired(
      cfg,
      { activeJobs: 1, remainingFrames: 250, demandReplicas: 5 },
      { busy: [{ id: 'm1' } as any, { id: 'm2' } as any], online: [{ id: 'm1' } as any, { id: 'm2' } as any] },
      2,
      {},
      1_000_000,
      0,
    )
    expect(toppedUp.op).toBe('scale')
    expect(toppedUp.desired).toBe(1)

    // Even when demandReplicas is unknown (undefined), 2 manual + maxReplicas=3 -> auto main opens only 1
    const unknownDemand = computeDesired(
      cfg,
      { activeJobs: 1, remainingFrames: 100 },
      { busy: [], online: [] },
      2,
      {},
      1_000_000,
      0,
    )
    expect(unknownDemand.op).toBe('scale')
    expect(unknownDemand.desired).toBe(1)
  })

  test('v0.6.8: exposes 6006 service links, elastic data_center region, and live gpu_stock in view & launch dropdown', async () => {
    // 1. parseGpuStockResponse handles official array-of-objects payload
    const parsed = parseGpuStockResponse([
      { 'RTX PRO 6000': { idle_gpu_num: 12, total_gpu_num: 48 } },
      { 'RTX 5090D': { idle_gpu_num: 34, total_gpu_num: 120 } },
      { 'RTX 4090': { idle_gpu_num: 0, total_gpu_num: 200 } },
    ])
    expect(parsed['RTX PRO 6000']).toEqual({ idle: 12, total: 48 })
    expect(parsed['RTX 5090D']).toEqual({ idle: 34, total: 120 })
    expect(parsed['RTX 4090']).toEqual({ idle: 0, total: 200 })

    // 2. extractService6006Url normalizes domain-only Pro fields and rejects non-http schemes or dotless junk
    expect(extractService6006Url({ info: { service_6006_port_url: 'https://u1-abc.bjb1.seetacloud.com:8443' } })).toBe('https://u1-abc.bjb1.seetacloud.com:8443')
    expect(extractService6006Url({ info: { service_6006_domain: 'u1-pro.bjb1.seetacloud.com:8443' } })).toBe('https://u1-pro.bjb1.seetacloud.com:8443')
    expect(extractService6006Url({ service_url: 'javascript:alert(1)' })).toBe('')
    expect(extractService6006Url({ service_url: 'none' })).toBe('')
    expect(extractService6006Url({ service_url: '-' })).toBe('')

    // 2b. createDeployment sends service_6006_port_protocol inside container_template (per AutoDL API spec)
    let capturedDeployBody: any = null
    const rawClient = new AutoDLClient('tok', {
      fetchImpl: (async (_url: string, init?: RequestInit) => {
        capturedDeployBody = JSON.parse(String(init?.body ?? '{}'))
        return new Response(JSON.stringify({ code: 'Success', data: { deployment_uuid: 'dep-proto' } }), { status: 200 })
      }) as unknown as typeof fetch,
    })
    await rawClient.createDeployment({
      name: 'danio-test',
      replicaNum: 1,
      reuseContainer: true,
      dcList: ['beijingDC2'],
      gpuNameSet: ['RTX PRO 6000'],
      gpuNum: 1,
      cudaFrom: 120,
      priceTo: 20000,
      imageUuid: 'base-image',
      cmd: 'echo ok',
      service6006PortProtocol: 'http',
    })
    expect(capturedDeployBody?.service_6006_port_protocol).toBeUndefined()
    expect(capturedDeployBody?.container_template?.service_6006_port_protocol).toBe('http')

    // 3. buildView shows elastic data_center, 6006 link+copy, live stock hint, and extra live GPU in launch dropdown
    const cfg = parseConfig({ autodlToken: 'tok', danioToken: 'autodl', backend: 'elastic', elasticDataCenter: 'beijingDC2', gpuPreset: 'PRO 6000 (96G)', autoScale: true, maxReplicas: 3 })
    const ctx = createMockContext<AutoDLSettings>({
      state: { 'autodl.v2': { tokenId: 'tok-1', tokenName: 'autodl', deploymentUuid: 'dep-live', workerWebToken: 'A'.repeat(32) } },
      api: {
        get: async (p) => {
          if (p.startsWith('/api/v1/frame-packs?')) throw new Error('404 page not found')
          if (p.startsWith('/api/v1/jobs?')) return { items: [] }
          if (p === '/api/v1/tokens') return [{ id: 'tok-1', name: 'autodl', kind: 'device', access: 'viewer', multi: true, kept: true }]
          if (p === '/api/v1/tokens/tok-1/install') {
            return {
              token: { id: 'tok-1', name: 'autodl', kind: 'device', access: 'viewer', multi: true, kept: true },
              secret: 'dnt1.ws.x',
              install: [{ address: 'https://studio.example', linux: 'curl -fsSL https://studio.example/install.sh | sh -s -- -e https://studio.example -t dnt1.ws.x' }],
            }
          }
          if (p === '/api/v1/devices') return []
          throw new Error(`unexpected GET ${p}`)
        },
      },
    })
    const launchedDeploys: any[] = []
    const stockQueries: string[] = []
    const autodl = {
      getBalance: async () => ({ assets: 100_000, voucher_balance: 0, accumulate: 0 }),
      getRegionGpuStock: async (region: string) => {
        stockQueries.push(region)
        if (region === 'beijingDC2') return parsed
        if (region === 'westDC3') {
          return {
            'RTX PRO 6000': { idle: 0, total: 10 },
            'H20': { idle: 8, total: 16 },
          }
        }
        return {}
      },
      createDeployment: async (opts: any) => {
        launchedDeploys.push(opts)
        return 'dep-x'
      },
      listDeployments: async () => [{ uuid: 'dep-live', name: 'danio-autodl', status: 'running', replica_num: 1 }],
      setDeploymentReplicas: async () => ({}),
      listDeploymentContainers: async () => [{
        uuid: 'c-live-01',
        status: 'running',
        gpu_name: 'RTX PRO 6000',
        data_center: 'beijingDC2',
        price: 8360,
        info: { service_6006_port_url: 'https://u182531-live.bjb1.seetacloud.com:8443' },
      }],
      stopDeploymentContainer: async () => ({}),
      deleteDeployment: async () => ({}),
      createProInstance: async () => 'pro-x',
      listProInstances: async () => [],
      powerOnProInstance: async () => ({}),
      powerOffProInstance: async () => ({}),
      releaseProInstance: async () => ({}),
    }

    const rec = createReconciler({ ctx, cfg, autodl: autodl as any, now: () => 1_000_000 })
    // Opening / refreshing the plugin view makes ZERO gpu_stock requests!
    const view = await rec.buildView({ forceBalance: true })
    expect(stockQueries).toEqual([])

    const instTable = view.tables?.find(t => t.title === 'AutoDL 实例列表')
    expect(instTable?.columns.some(c => c.key === 'url')).toBe(true)
    const row = instTable?.rows?.[0] as any
    expect(row?.cells?.region).toBe('北京B区 (beijingDC2)')
    expect(row?.cells?.url).toBe('https://u182531-live.bjb1.seetacloud.com:8443')
    expect(row?.link).toBe('url')
    expect(row?.copy).toBe('url')

    const costMetric = view.metrics?.find(m => m.label === '估算费用')
    expect(costMetric?.hint).toBe('弹性自动 北京B区 PRO 6000')
    expect(costMetric?.hint).not.toContain('·')

    const launchAct = view.actions?.find(a => a.id === 'launch')
    expect(launchAct?.dynamic).toBe(true)
    const staticProps = (launchAct?.params as any)?.properties as Record<string, any>
    expect(staticProps.elasticDataCenter.reload).toBe(true)
    expect(Object.keys(staticProps).indexOf('elasticDataCenter')).toBeLessThan(Object.keys(staticProps).indexOf('gpuPreset'))

    // 4. Opening the launch dialog triggers actionForm.launch() -> queries ONLY default beijingDC2 (1 request)
    const bjForm = await rec.actionForm.launch({})
    expect(stockQueries).toEqual(['beijingDC2'])
    const bjOneOf = (bjForm.params?.properties?.gpuPreset?.oneOf ?? []) as Array<{ const: string, title: string }>
    expect(bjOneOf.find(x => x.const === 'PRO 6000 (96G)')?.title).toContain('余 12/48')
    expect(bjOneOf.find(x => x.const === 'RTX 5090D')?.title).toContain('余 34/120')

    // 5. Switching region to westDC3 queries ONLY westDC3, drops unavailable RTX 5090D,
    //    prefers an in-stock GPU (H20) over out-of-stock PRO 6000, and clamps string count
    const westForm = await rec.actionForm.launch({ backend: 'elastic', elasticDataCenter: 'westDC3', gpuPreset: 'RTX 5090D', count: '2' })
    expect(stockQueries).toEqual(['beijingDC2', 'westDC3'])
    const westOneOf = (westForm.params?.properties?.gpuPreset?.oneOf ?? []) as Array<{ const: string, title: string }>
    expect(westOneOf.find(x => x.const === 'PRO 6000 (96G)')?.title).toContain('无余卡 (0/10)')
    expect(westOneOf.find(x => x.const === 'H20')?.title).toContain('余 8/16')
    expect(westOneOf.find(x => x.const === 'RTX 5090D')).toBeUndefined()
    expect(westForm.values?.gpuPreset).toBe('H20')
    expect(westForm.values?.count).toBe(2)

    // 6. Launching with selected H20 in westDC3 uses high-enough default price cap (not stuck at 15 yuan)
    await rec.actions.launch({ backend: 'elastic', elasticDataCenter: 'westDC3', gpuPreset: 'H20', count: 1 })
    expect(launchedDeploys.length).toBe(1)
    expect(launchedDeploys[0].dcList).toEqual(['westDC3'])
    expect(launchedDeploys[0].gpuNameSet).toEqual(['H20'])
    expect(launchedDeploys[0].priceTo).toBeGreaterThanOrEqual(50_000)

    // 7. Short custom workerWebToken falls back to generated AND still exposes resetWebToken row action
    const shortCfg = parseConfig({ autodlToken: 'tok', danioToken: 'autodl', workerWebToken: 'short123' })
    const shortRec = createReconciler({ ctx, cfg: shortCfg, autodl: autodl as any, now: () => 1_000_000 })
    const shortView = await shortRec.buildView()
    const cfgTable = shortView.tables?.find(t => t.title === '接入配置')
    const tokenRow = cfgTable?.rows?.find(r => r.id === 'webToken')
    expect(tokenRow?.cells?.state).toBe('')
    expect(tokenRow?.actions?.some(a => a.id === 'resetWebToken')).toBe(true)
  })

  test('v0.6.9: cleanupOfflineDevices removes only confirmed offline AutoDL devices and bootstrap rejoins reused containers', async () => {
    const cmd = buildBootstrapCommand({
      workspaceId: 'ws-1',
      install: parseDanioInstallCommand('curl -fsSL https://studio.example/install.sh | sh -s -- -e https://studio.example -t dnt1.ws.x'),
      foreground: true,
    })
    // Reused container with existing $WS_FILE checks join; if previously removed (401), resets install-id and rejoins cleanly
    expect(cmd).toContain('JOIN_OUT="$(DANIO_JOIN_TOKEN=')
    expect(cmd).toContain('rm -f "$DATA_HOME/data/install-id" "$WS_FILE"')

    const cfg = parseConfig({ autodlToken: 'tok', danioToken: 'autodl' })
    const deleted: string[] = []
    let devList: any[] = [
      { id: 'dev-online', name: 'autodl-01', tokenId: 'tok-1', online: true },
      { id: 'dev-off-1', name: 'autodl-02', tokenId: 'tok-1', online: false },
      { id: 'dev-off-2', name: 'autodl-03', tokenId: 'tok-1', online: false },
      { id: 'dev-other', name: 'studio-mac', tokenId: 'tok-other', online: false },
    ]
    let pendingPacksList: any[] = []
    const ctx = createMockContext<AutoDLSettings>({
      state: { 'autodl.v2': { tokenId: 'tok-1', tokenName: 'autodl', pluginPausedDeviceIds: ['dev-off-1'] } },
      api: {
        get: async (p) => {
          if (p.startsWith('/api/v1/frame-packs?')) throw new Error('404 page not found')
          if (p.startsWith('/api/v1/jobs?')) return { items: pendingPacksList.length > 0 ? [{ job: { id: 'j1' }, render: { state: 'done' } }] : [] }
          if (p === '/api/v1/jobs/j1') return { chunks: [], framePacks: pendingPacksList }
          if (p === '/api/v1/tokens') return [{ id: 'tok-1', name: 'autodl', kind: 'device', access: 'viewer', multi: true, kept: true }]
          if (p === '/api/v1/tokens/tok-1/install') {
            return {
              token: { id: 'tok-1', name: 'autodl', kind: 'device', access: 'viewer', multi: true, kept: true },
              secret: 'dnt1.ws.x',
              install: [{ address: 'https://studio.example', linux: 'curl -fsSL https://studio.example/install.sh | sh -s -- -e https://studio.example -t dnt1.ws.x' }],
            }
          }
          if (p === '/api/v1/devices') return devList
          throw new Error(`unexpected GET ${p}`)
        },
        delete: async (p) => {
          deleted.push(p)
          const id = p.split('/').pop()
          devList = devList.filter(d => d.id !== id)
          return { ok: true }
        },
      },
    })
    const autodl = {
      getBalance: async () => ({ assets: 100_000, voucher_balance: 0, accumulate: 0 }),
      createDeployment: async () => 'dep-x',
      listDeployments: async () => [],
      setDeploymentReplicas: async () => ({}),
      listDeploymentContainers: async () => [],
      stopDeploymentContainer: async () => ({}),
      deleteDeployment: async () => ({}),
      createProInstance: async () => 'pro-x',
      listProInstances: async () => [],
      powerOnProInstance: async () => ({}),
      powerOffProInstance: async () => ({}),
      releaseProInstance: async () => ({}),
    }

    const rec = createReconciler({ ctx, cfg, autodl: autodl as any, now: () => 1_000_000 })

    // 1. View exposes cleanup button with exact frozen offline IDs under tok-1 (never studio-mac)
    const view1 = await rec.buildView()
    const cleanAct = view1.actions?.find(a => a.id === 'cleanupOfflineDevices')
    expect(cleanAct?.label).toBe('清理离线设备 (2)')
    expect((cleanAct?.params as any)?.deviceIds).toEqual(['dev-off-1', 'dev-off-2'])

    // 2. Pending frame packs hide button and reject execution
    pendingPacksList = [{ device: 'dev-off-1', state: 'uploading', size: 100, sent: 10 }]
    const viewWithPacks = await rec.buildView()
    expect(viewWithPacks.actions?.find(a => a.id === 'cleanupOfflineDevices')).toBeUndefined()
    await expect(rec.actions.cleanupOfflineDevices({ deviceIds: ['dev-off-1'] })).rejects.toThrow('待上传')
    pendingPacksList = []

    // 3. If dev-off-2 came back online right before confirm, skip it; never delete non-owned dev-other
    devList[2].online = true
    const res = await rec.actions.cleanupOfflineDevices({ deviceIds: ['dev-off-1', 'dev-off-2', 'dev-other'] })
    expect(deleted).toEqual(['/api/v1/devices/dev-off-1'])
    expect(res.message).toContain('已清理 1 台')
    expect(res.message).toContain('跳过 2 台')
  })

  test('v0.6.10: setDevicesRender skips duplicate same-value pending PATCH, and tail scale-down stops only confirmed idle containers', async () => {
    // 1. Pending.ID loop guard: already pending render=false must NOT re-PATCH; conflicting pending render=true MUST re-PATCH
    const patchCalls: Array<{ path: string, body: any }> = []
    const mockCtx = createMockContext<AutoDLSettings>({
      api: {
        patch: async (p, b) => {
          patchCalls.push({ path: p, body: b })
          return {}
        },
      },
    })
    await setDevicesRender(mockCtx, [
      { id: 'd-same', name: 'autodl-01', online: true, settings: { render: true }, pending: { patch: { node: { render: false } } } } as any,
      { id: 'd-conflict', name: 'autodl-02', online: true, settings: { render: true }, pending: { patch: { node: { render: true } } } } as any,
    ], false)
    expect(patchCalls.map(c => c.path)).toEqual(['/api/v1/devices/d-conflict/settings'])

    // 2. End-to-end elastic tail scale-down: 4 machines (2 busy, 2 idle), pendingWork=0, idleShutdownMinutes=3
    let nowMs = 1_000_000
    const cfg = parseConfig({
      autodlToken: 'tok',
      danioToken: 'autodl',
      backend: 'elastic',
      autoScale: true,
      maxReplicas: 4,
      idleShutdownMinutes: 3,
      elasticDataCenter: 'beijingDC2',
    })
    const stoppedContainers: Array<{ uuid: string, opts: any }> = []
    const devicePatches: Array<{ id: string, render: boolean }> = []
    let d3PackUploading = true
    let pendingChunkAdded = false
    const devicesState: any[] = [
      { id: 'd1', name: 'autodl-01', hostname: 'autodl-container-busy111111-aaaa1111', tokenId: 'tok-1', online: true, working: { job: 'j1', chunk: 0 }, settings: { render: true } },
      { id: 'd2', name: 'autodl-02', hostname: 'autodl-container-busy222222-bbbb2222', tokenId: 'tok-1', online: true, working: { job: 'j1', chunk: 1 }, settings: { render: true } },
      { id: 'd3', name: 'autodl-03', hostname: 'autodl-container-idle333333-cccc3333', tokenId: 'tok-1', online: true, settings: { render: true } },
      { id: 'd4', name: 'autodl-04', hostname: 'autodl-container-idle444444-dddd4444', tokenId: 'tok-1', online: true, settings: { render: true } },
      // Unmatched hostname must NEVER stop any container
      { id: 'd5', name: 'autodl-05', hostname: 'unknown-host-xyz', tokenId: 'tok-1', online: true, settings: { render: true } },
    ]
    const liveContainers = [
      { uuid: 'busy111111-aaaa1111', status: 'running', gpu_name: 'RTX PRO 6000', data_center: 'beijingDC2' },
      { uuid: 'busy222222-bbbb2222', status: 'running', gpu_name: 'RTX PRO 6000', data_center: 'beijingDC2' },
      { uuid: 'idle333333-cccc3333', status: 'running', gpu_name: 'RTX PRO 6000', data_center: 'beijingDC2' },
      { uuid: 'idle444444-dddd4444', status: 'running', gpu_name: 'RTX PRO 6000', data_center: 'beijingDC2' },
    ]

    const ctx = createMockContext<AutoDLSettings>({
      state: { 'autodl.v2': { tokenId: 'tok-1', tokenName: 'autodl', deploymentUuid: 'dep-main' } },
      api: {
        get: async (p) => {
          if (p.startsWith('/api/v1/frame-packs?')) throw new Error('404 page not found')
          if (p.startsWith('/api/v1/jobs?')) {
            return { items: [{ job: { id: 'j1', name: 'shot1', settings: { chunkSize: 10 } }, render: { state: 'running' }, total: 40, frames: 20 }] }
          }
          if (p === '/api/v1/jobs/j1') {
            return {
              chunks: [
                { index: 0, state: 'running', assignee: 'd1', count: 10, done: 5 },
                { index: 1, state: 'running', assignee: 'd2', count: 10, done: 5 },
                ...(pendingChunkAdded ? [{ index: 2, state: 'pending', count: 10, done: 0 }] : []),
              ],
              framePacks: d3PackUploading ? [{ device: 'd3', state: 'uploading', size: 1000, sent: 500 }] : [],
            }
          }
          if (p === '/api/v1/tokens') return [{ id: 'tok-1', name: 'autodl', kind: 'device', access: 'viewer', multi: true, kept: true }]
          if (p === '/api/v1/tokens/tok-1/install') {
            return {
              token: { id: 'tok-1', name: 'autodl', kind: 'device', access: 'viewer', multi: true, kept: true },
              secret: 'dnt1.ws.x',
              install: [{ address: 'https://studio.example', linux: 'curl -fsSL https://studio.example/install.sh | sh -s -- -e https://studio.example -t dnt1.ws.x' }],
            }
          }
          if (p === '/api/v1/devices') return devicesState.map(d => ({ ...d }))
          throw new Error(`unexpected GET ${p}`)
        },
        patch: async (p, b: any) => {
          const id = p.split('/')[4]
          const render = Boolean(b?.node?.render)
          devicePatches.push({ id, render })
          const target = devicesState.find(d => d.id === id)
          if (target) {
            target.pending = { patch: { node: { render } } }
          }
          return {}
        },
      },
    })
    const autodl = {
      getBalance: async () => ({ assets: 100_000, voucher_balance: 0, accumulate: 0 }),
      createDeployment: async () => 'dep-x',
      listDeployments: async () => [{ uuid: 'dep-main', name: 'danio-autodl', status: 'running', replica_num: liveContainers.length }],
      setDeploymentReplicas: async () => ({}),
      listDeploymentContainers: async () => liveContainers.map(c => ({ ...c })),
      stopDeploymentContainer: async (uuid: string, opts: any) => {
        stoppedContainers.push({ uuid, opts })
        return {}
      },
      deleteDeployment: async () => ({}),
      createProInstance: async () => 'pro-x',
      listProInstances: async () => [],
      powerOnProInstance: async () => ({}),
      powerOffProInstance: async () => ({}),
      releaseProInstance: async () => ({}),
    }

    const rec = createReconciler({ ctx, cfg, autodl: autodl as any, now: () => nowMs })

    // Tick 1 (T=0): records deviceIdleSince ONLY for matched idle devices d3, d4 (NOT busy d1/d2, NOT unmatched d5)
    await rec.runOnce('timer')
    const st1 = (await ctx.state.get('autodl.v2')) as any
    expect(st1.deviceIdleSince?.d1).toBeUndefined()
    expect(st1.deviceIdleSince?.d2).toBeUndefined()
    expect(st1.deviceIdleSince?.d3).toBe(1_000_000)
    expect(st1.deviceIdleSince?.d4).toBe(1_000_000)
    expect(st1.deviceIdleSince?.d5).toBeUndefined()
    expect(stoppedContainers).toEqual([])

    // Tick 2 (T=3min): pauses d3 and d4 (d1/d2 NEVER paused!); both are pause-pending -> 0 stopped yet
    nowMs += 3 * 60_000
    await rec.runOnce('timer')
    expect(devicePatches.filter(p => p.id === 'd1' || p.id === 'd2')).toEqual([])
    expect(devicePatches.some(p => p.id === 'd4' && p.render === false)).toBe(true)
    expect(stoppedContainers).toEqual([])

    // Tick 3 (T=3min30s): while d4 is still pause-pending, MUST NOT re-send PATCH (no Pending.ID overwrite!)
    const patchesBefore = devicePatches.length
    nowMs += 30_000
    await rec.runOnce('timer')
    expect(devicePatches.length).toBe(patchesBefore)
    expect(stoppedContainers).toEqual([])

    // Simulate d3 and d4 ACKing render=false
    devicesState[2].settings = { render: false }
    devicesState[2].pending = undefined
    devicesState[3].settings = { render: false }
    devicesState[3].pending = undefined

    // Tick 4 (T=4min): d4 has 0 packs -> stopped with decreaseReplica=true; d3 STILL uploading pack -> held back!
    nowMs += 30_000
    await rec.runOnce('timer')
    expect(stoppedContainers).toEqual([{ uuid: 'idle444444-dddd4444', opts: { decreaseReplica: true } }])

    // Tick 5 (T=4min30s): new pending chunk arrives before d3 finishes -> clears deviceIdleSince & restores d3 render=true!
    pendingChunkAdded = true
    d3PackUploading = false
    nowMs += 30_000
    await rec.runOnce('timer')
    const st5 = (await ctx.state.get('autodl.v2')) as any
    expect(st5.deviceIdleSince).toBeUndefined()
    expect(devicePatches.some(p => p.id === 'd3' && p.render === true)).toBe(true)
    // d3 was NOT stopped because new work arrived!
    expect(stoppedContainers.length).toBe(1)
  })

  test('v0.6.11: auto-blacklists bad elastic host after 3 failures with no_cache replace, circuit breaker, rate limit, and manual row action', async () => {
    // 1. AutoDLClient.blacklistDeploymentContainer calls POST /api/v1/dev/deployment/blacklist
    let capturedPath = ''
    let capturedBody: any = null
    const rawClient = new AutoDLClient('tok', {
      fetchImpl: (async (url: string, init?: RequestInit) => {
        capturedPath = new URL(url).pathname
        capturedBody = JSON.parse(String(init?.body ?? '{}'))
        return new Response(JSON.stringify({ code: 'Success', data: null }), { status: 200 })
      }) as unknown as typeof fetch,
    })
    await rawClient.blacklistDeploymentContainer('ac92c6199a-lezfbu0bdx-16344e099e-adb8aab2c', 'bad node')
    expect(capturedPath).toBe('/api/v1/dev/deployment/blacklist')
    expect(capturedBody).toEqual({
      deployment_container_uuid: 'ac92c6199a-lezfbu0bdx-16344e099e-adb8aab2c',
      comment: 'bad node',
    })

    // 2. Crash-loop auto-blacklist on 3rd failure (error -> starting -> error -> error)
    let nowMs = 10_000_000
    const cfg = parseConfig({ autodlToken: 'tok', danioToken: 'autodl', backend: 'elastic', autoScale: true, maxReplicas: 4 })
    const callOrder: string[] = []
    const blacklistedUuids: string[] = []
    const stoppedCalls: Array<{ uuid: string, opts: any }> = []
    let containers: any[] = [
      { uuid: 'good-1', status: 'running', gpu_name: 'RTX PRO 6000', data_center: 'beijingDC2' },
      { uuid: 'good-2', status: 'running', gpu_name: 'RTX PRO 6000', data_center: 'beijingDC2' },
      { uuid: 'good-3', status: 'running', gpu_name: 'RTX PRO 6000', data_center: 'beijingDC2' },
      { uuid: 'ac92c6199a-bad-host', status: 'error', gpu_name: 'RTX PRO 6000', data_center: 'beijingDC2' },
    ]
    const ctx = createMockContext<AutoDLSettings>({
      state: { 'autodl.v2': { tokenId: 'tok-1', tokenName: 'autodl', deploymentUuid: 'dep-main' } },
      api: {
        get: async (p) => {
          if (p.startsWith('/api/v1/frame-packs?')) throw new Error('404 page not found')
          if (p.startsWith('/api/v1/jobs?')) return { items: [{ job: { id: 'j1', settings: { chunkSize: 10 } }, render: { state: 'running' }, total: 40, frames: 0 }] }
          if (p === '/api/v1/jobs/j1') return { chunks: [{ index: 0, state: 'pending', count: 10, done: 0 }], framePacks: [] }
          if (p === '/api/v1/tokens') return [{ id: 'tok-1', name: 'autodl', kind: 'device', access: 'viewer', multi: true, kept: true }]
          if (p === '/api/v1/tokens/tok-1/install') {
            return {
              token: { id: 'tok-1', name: 'autodl', kind: 'device', access: 'viewer', multi: true, kept: true },
              secret: 'dnt1.ws.x',
              install: [{ address: 'https://studio.example', linux: 'curl -fsSL https://studio.example/install.sh | sh -s -- -e https://studio.example -t dnt1.ws.x' }],
            }
          }
          if (p === '/api/v1/devices') return []
          throw new Error(`unexpected GET ${p}`)
        },
      },
    })
    const autodl = {
      getBalance: async () => ({ assets: 100_000, voucher_balance: 0, accumulate: 0 }),
      createDeployment: async () => 'dep-x',
      listDeployments: async () => [{ uuid: 'dep-main', name: 'danio-autodl', status: 'running', replica_num: 4 }],
      setDeploymentReplicas: async () => ({}),
      listDeploymentContainers: async () => containers.map(c => ({ ...c })),
      stopDeploymentContainer: async (uuid: string, opts: any) => {
        callOrder.push(`stop:${uuid}`)
        stoppedCalls.push({ uuid, opts })
        return {}
      },
      blacklistDeploymentContainer: async (uuid: string) => {
        callOrder.push(`blacklist:${uuid}`)
        blacklistedUuids.push(uuid)
        return null
      },
      deleteDeployment: async () => ({}),
      createProInstance: async () => 'pro-x',
      listProInstances: async () => [],
      powerOnProInstance: async () => ({}),
      powerOffProInstance: async () => ({}),
      releaseProInstance: async () => ({}),
    }

    const rec = createReconciler({ ctx, cfg, autodl: autodl as any, now: () => nowMs })

    // Sighting 1 (error): count = 1, NOT blacklisted yet
    await rec.runOnce('timer')
    expect(blacklistedUuids).toEqual([])

    // Brief restart to 'starting' must NOT reset count
    containers[3].status = 'starting'
    nowMs += 30_000
    await rec.runOnce('timer')
    expect(blacklistedUuids).toEqual([])

    // Sighting 2 (error): count = 2, NOT blacklisted yet
    containers[3].status = 'error'
    nowMs += 30_000
    await rec.runOnce('timer')
    expect(blacklistedUuids).toEqual([])

    // Sighting 3 (error): count = 3 -> blacklists host FIRST, then stops with noCache=true & decreaseReplica=false!
    nowMs += 30_000
    await rec.runOnce('timer')
    expect(callOrder).toEqual(['blacklist:ac92c6199a-bad-host', 'stop:ac92c6199a-bad-host'])
    expect(stoppedCalls).toEqual([{ uuid: 'ac92c6199a-bad-host', opts: { decreaseReplica: false, noCache: true } }])

    // Sighting 4 (same UUID still listed): deduped, must NOT blacklist again
    nowMs += 30_000
    await rec.runOnce('timer')
    expect(blacklistedUuids.length).toBe(1)

    // 3. Global outage circuit breaker: 3/4 containers failing simultaneously must NOT auto-blacklist
    containers = [
      { uuid: 'good-1', status: 'running', gpu_name: 'RTX PRO 6000', data_center: 'beijingDC2' },
      { uuid: 'outage-1', status: 'error', gpu_name: 'RTX PRO 6000', data_center: 'beijingDC2' },
      { uuid: 'outage-2', status: 'error', gpu_name: 'RTX PRO 6000', data_center: 'beijingDC2' },
      { uuid: 'outage-3', status: 'error', gpu_name: 'RTX PRO 6000', data_center: 'beijingDC2' },
    ]
    for (let i = 0; i < 4; i++) {
      nowMs += 30_000
      await rec.runOnce('timer')
    }
    expect(blacklistedUuids).toEqual(['ac92c6199a-bad-host'])

    // 4. View exposes '拉黑换机' on both running and error elastic rows, and manual action works
    const view = await rec.buildView()
    const instTable = view.tables?.find(t => t.title === 'AutoDL 实例列表')
    const errRow = instTable?.rows?.find(r => r.id === 'outage-1')
    expect(errRow?.actions?.some(a => a.id === 'blacklistContainer')).toBe(true)
    const manualRes = await rec.actions.blacklistContainer({ uuid: 'outage-1', deploymentUuid: 'dep-main' })
    expect(manualRes.message).toContain('24 小时')
    expect(blacklistedUuids).toContain('outage-1')
  })

  test('v0.6.11 live-audit hardening: rapid exited_error host blacklist, stuck-unjoined replace, cleanupOffline running-container guard, and bootstrap timeout+401 watchdog', async () => {
    // 1. Bootstrap includes bounded download timeout + runtime 401 watchdog
    const cmd = buildBootstrapCommand({
      workspaceId: 'ws-live',
      install: parseDanioInstallCommand('curl -fsSL https://danio.app/install.sh | sh -s -- -e https://relay.example:7422 -t dnt1.ws.sec'),
      foreground: true,
    })
    expect(cmd).toContain('timeout -k 10 120')
    expect(cmd).toContain('--max-time 45')
    expect(cmd).toContain('link\\.refused|HTTP 401')
    expect(cmd).toContain('device.token')

    let nowMs = Date.parse('2026-12-16T08:30:00+08:00')
    const persisted = new Map<string, unknown>([
      ['autodl.v2', { deploymentUuid: 'ac92c6199a', tokenId: 'tok-1', trackedTokenIds: ['tok-1'] }],
    ])
    const blacklisted: Array<{ uuid: string, comment: string }> = []
    const stopped: Array<{ uuid: string, opts: any }> = []
    const deletedDevices: string[] = []

    const cloudContainers: any[] = [
      // Healthy running container matching online device
      {
        uuid: 'ac92c6199a-healthy001-1111111111',
        machine_id: 'healthy001',
        status: 'running',
        started_at: '2026-12-16T08:00:00+08:00',
        gpu_name: 'RTX PRO 6000',
        data_center: 'beijingDC2',
      },
      // Running container whose device is temporarily offline (DNS blip) — MUST NOT be deleted or replaced
      {
        uuid: 'ac92c6199a-bliphost01-2222222222-abcd12345',
        machine_id: 'bliphost01',
        status: 'running',
        started_at: '2026-12-16T08:05:00+08:00',
        gpu_name: 'RTX PRO 6000',
        data_center: 'beijingDC2',
      },
      // Running container stuck in curl for >8 min (never appeared in danio devices.all)
      {
        uuid: 'ac92c6199a-curlhang01-3333333333',
        machine_id: 'curlhang01',
        status: 'running',
        started_at: '2026-12-16T08:15:00+08:00',
        gpu_name: 'RTX PRO 6000',
        data_center: 'beijingDC2',
      },
      // Broken host u2xgldhyxk: 3 rapid exited_error shutdowns, 0 running -> MUST blacklist host 24h
      {
        uuid: 'ac92c6199a-u2xgldhyxk-d61ad4e9ed-111111111',
        machine_id: 'u2xgldhyxk',
        status: 'shutdown',
        stop_reason: 'exited_error',
        power_off_by_user: false,
        started_at: '2026-12-16T08:26:37+08:00',
        stopped_at: '2026-12-16T08:26:41+08:00',
        info: { machine_alias: '897机' },
      },
      {
        uuid: 'ac92c6199a-u2xgldhyxk-d61ad4e9ed-222222222',
        machine_id: 'u2xgldhyxk',
        status: 'shutdown',
        stop_reason: 'exited_error',
        power_off_by_user: false,
        started_at: '2026-12-16T08:28:57+08:00',
        stopped_at: '2026-12-16T08:28:59+08:00',
        info: { machine_alias: '897机' },
      },
      {
        uuid: 'ac92c6199a-u2xgldhyxk-d61ad4e9ed-333333333',
        machine_id: 'u2xgldhyxk',
        status: 'shutdown',
        stop_reason: 'exited_error',
        power_off_by_user: false,
        started_at: '2026-12-16T08:29:57+08:00',
        stopped_at: '2026-12-16T08:29:59+08:00',
        info: { machine_alias: '897机' },
      },
      // Multi-GPU host azfd082n2h: 3 exited_error shutdowns BUT 1 healthy running container -> MUST NOT blacklist host
      {
        uuid: 'ac92c6199a-azfd082n2h-aaaa111111',
        machine_id: 'azfd082n2h',
        status: 'running',
        started_at: '2026-12-16T08:00:00+08:00',
        gpu_name: 'RTX PRO 6000',
        data_center: 'beijingDC2',
      },
      {
        uuid: 'ac92c6199a-azfd082n2h-bbbb111111',
        machine_id: 'azfd082n2h',
        status: 'shutdown',
        stop_reason: 'exited_error',
        started_at: '2026-12-16T08:25:00+08:00',
        stopped_at: '2026-12-16T08:25:05+08:00',
      },
      {
        uuid: 'ac92c6199a-azfd082n2h-bbbb222222',
        machine_id: 'azfd082n2h',
        status: 'shutdown',
        stop_reason: 'exited_error',
        started_at: '2026-12-16T08:26:00+08:00',
        stopped_at: '2026-12-16T08:26:05+08:00',
      },
      {
        uuid: 'ac92c6199a-azfd082n2h-bbbb333333',
        machine_id: 'azfd082n2h',
        status: 'shutdown',
        stop_reason: 'exited_error',
        started_at: '2026-12-16T08:27:00+08:00',
        stopped_at: '2026-12-16T08:27:05+08:00',
      },
    ]

    const devicesList = [
      { id: 'dev-ok-1', name: 'autodl-01', hostname: 'autodl-container-ac92c6199a-healthy001-1111111111', tokenId: 'tok-1', online: true, working: true, settings: { render: true } },
      { id: 'dev-ok-2', name: 'autodl-02', hostname: 'autodl-container-ac92c6199a-azfd082n2h-aaaa111111', tokenId: 'tok-1', online: true, working: true, settings: { render: true } },
      // Temporarily offline device STILL backed by a running 4-segment container!
      { id: 'dev-blip', name: 'autodl-03', hostname: 'autodl-container-ac92c6199a-bliphost01-2222222222', tokenId: 'tok-1', online: false, working: false, settings: { render: true } },
      // Truly dead historical offline device (no running container)
      { id: 'dev-old', name: 'autodl-00', hostname: 'autodl-container-ac92c6199a-gonehost00-9999999999', tokenId: 'tok-1', online: false, working: false, settings: { render: true } },
    ]

    const autodlMock: any = {
      getBalance: async () => ({ assets: 500_000, voucher_balance: 0, accumulate: 100_000 }),
      listDeployments: async () => [{ uuid: 'ac92c6199a', name: 'danio-autodl-c6c0f0', replica_num: 4, status: 'running' }],
      listDeploymentContainers: async () => cloudContainers,
      listProInstances: async () => [],
      setDeploymentReplicas: async () => {},
      stopDeploymentContainer: async (uuid: string, opts: any) => { stopped.push({ uuid, opts }) },
      blacklistDeploymentContainer: async (uuid: string, comment: string) => { blacklisted.push({ uuid, comment }) },
    }
    const ctx: any = {
      workspaceId: 'ws-live',
      settings: parseConfig({
        autodlToken: 't',
        backend: 'elastic',
        autoScale: true,
        elasticMaxReplicas: 4,
        maxReplicas: 0,
        autoBlacklistUnhealthy: true,
      }),
      api: {
        get: async (p: string) => {
          if (p.startsWith('/api/v1/frame-packs?')) throw new Error('404 page not found')
          if (p.startsWith('/api/v1/jobs?')) return { items: [{ job: { id: 'j1', settings: { chunkSize: 1 } }, render: { state: 'rendering', done: 2, total: 20 } }] }
          if (p === '/api/v1/jobs/j1') return { chunks: [{ state: 'running', assignee: 'dev-ok-1' }, { state: 'running', assignee: 'dev-ok-2' }, { state: 'pending' }, { state: 'pending' }], framePacks: [] }
          if (p === '/api/v1/devices') return devicesList
          if (p === '/api/v1/tokens') return [{ id: 'tok-1', name: 'autodl', kind: 'device', multi: true, kept: true, access: 'none' }]
          if (p === '/api/v1/tokens/tok-1/install') {
            return { token: { id: 'tok-1', name: 'autodl' }, secret: 'dnt1.ws.x', install: [{ address: 'https://studio.example', linux: 'curl -fsSL https://studio.example/install.sh | sh -s -- -e https://studio.example -t dnt1.ws.x' }] }
          }
          return {}
        },
        post: async () => ({}),
        patch: async () => ({}),
        delete: async (p: string) => { deletedDevices.push(p); return {} },
      },
      state: {
        get: async (k: string) => persisted.get(k),
        set: async (k: string, v: unknown) => { persisted.set(k, structuredClone(v)) },
      },
      log: Object.assign(() => {}, { info: () => {}, warn: () => {}, error: () => {} }),
      notify: () => {},
      status: () => {},
    }

    const rec = createReconciler({ ctx, cfg: ctx.settings, autodl: autodlMock, now: () => nowMs })

    // 2. View warns about unjoined >5min containers and excludes running-backed offline device from cleanupOfflineDevices
    const view = await rec.buildView()
    expect(view.notices?.some(n => n.title.includes('未接入 danio'))).toBe(true)
    const instTable = view.tables?.find(t => t.title === 'AutoDL 实例列表')
    expect(instTable?.rows?.find(r => r.id === 'ac92c6199a-curlhang01-3333333333')?.badge?.text).toBe('未接入')
    expect(instTable?.rows?.find(r => r.id === 'ac92c6199a-healthy001-1111111111')?.badge?.text).toBe('运行中')
    const cleanAct = view.actions?.find(a => a.id === 'cleanupOfflineDevices')
    expect((cleanAct?.params as any)?.deviceIds).toEqual(['dev-old'])

    // Even if someone manually passes dev-blip (backed by running container), executor skips it!
    const cleanRes = await rec.actions.cleanupOfflineDevices({ deviceIds: ['dev-blip', 'dev-old'] })
    expect(deletedDevices).toEqual(['/api/v1/devices/dev-old'])
    expect(cleanRes.message).toContain('已清理 1 台')
    expect(cleanRes.message).toContain('跳过 1 台')

    // 3. Poll 1: rapid exited_error host u2xgldhyxk (3 distinct crashes, 0 running) is blacklisted immediately via latest UUID;
    // healthy multi-GPU host azfd082n2h is NOT blacklisted.
    await rec.runOnce('timer')
    expect(blacklisted.map(b => b.uuid)).toEqual(['ac92c6199a-u2xgldhyxk-d61ad4e9ed-333333333'])
    expect(stopped.length).toBe(0) // curlhang01 needs 3 sightings before replace

    // 4. Polls 2 & 3: curlhang01 (running >8min, never in devices.all) gets replaced with no_cache=true WITHOUT blacklisting host;
    // bliphost01 (offline device exists in devices.all) is NEVER touched; u2xgldhyxk is not double-blacklisted.
    nowMs += 30_000
    await rec.runOnce('timer')
    nowMs += 30_000
    await rec.runOnce('timer')
    expect(blacklisted.map(b => b.uuid)).toEqual(['ac92c6199a-u2xgldhyxk-d61ad4e9ed-333333333'])
    expect(stopped).toEqual([
      { uuid: 'ac92c6199a-curlhang01-3333333333', opts: { decreaseReplica: false, noCache: true } },
    ])

    // 5. AutoDLClient.listDeploymentContainers paginates past 100 containers and deduplicates by UUID
    const pageCalls: number[] = []
    const origFetch = globalThis.fetch
    try {
      globalThis.fetch = (async (_url: any, init: any) => {
        const body = JSON.parse(String(init?.body ?? '{}'))
        pageCalls.push(body.page_index)
        const list = body.page_index === 1
          ? Array.from({ length: 100 }, (_, i) => ({ uuid: `c-${i}`, status: 'running' }))
          : [{ uuid: 'c-99', status: 'running' }, { uuid: 'c-100', status: 'running' }]
        return new Response(JSON.stringify({ code: 'Success', data: { list } }), { status: 200 })
      }) as any
      const pagedClient = new AutoDLClient('tok')
      const all = await pagedClient.listDeploymentContainers('dep-big')
      expect(pageCalls).toEqual([1, 2])
      expect(all.length).toBe(101)
      expect(all[100]?.uuid).toBe('c-100')
    }
    finally {
      globalThis.fetch = origFetch
    }
  })
})
