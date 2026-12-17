import { beforeEach, describe, expect, test } from 'bun:test'
import { createMockContext } from '@danio-app/plugin'
import { parseConfig } from '../src/config.ts'
import { createReconciler } from '../src/scaler.ts'
import { forgetTokenInstalls } from '../src/snapshot.ts'

// One idle Pro instance whose idle time is up: it is powered off only when
// the queue was read to its end and its device surely has no frame pack
// left to send, before and after it is paused.
type Mode =
  | 'none' // nothing anywhere: powered off
  | 'trash' // a pack of a task in the trash, uploading
  | 'packAfterPause' // a pack only the check after the pause sees
  | 'legacy404' // an older host: a task's details show a pack
  | 'error500'
  | 'timeout'
  | 'badBody' // not a list
  | 'badItem' // a pack without its state
  | 'error500AfterPause' // the check after the pause fails
  | 'truncated' // 5000 tasks done, the 5001st waiting

const offWhen: Record<Mode, number> = {
  none: 1,
  trash: 0,
  packAfterPause: 0,
  legacy404: 0,
  error500: 0,
  timeout: 0,
  badBody: 0,
  badItem: 0,
  error500AfterPause: 0,
  truncated: 0,
}

beforeEach(() => forgetTokenInstalls())

describe('powering off an idle instance', () => {
  for (const mode of Object.keys(offWhen) as Mode[]) {
    test(mode, async () => {
      let listed = 0
      let pages = 0
      let off = 0
      const device = { id: 'd', tokenId: 't', online: true, working: false, name: 'instance', settings: { render: true } }
      const pack = { device: 'd', jobId: 'trashed', state: 'uploading', size: 10, sent: 2 }
      const api: any = {
        patch: async (path: string, body: any) => {
          if (path !== '/api/v1/devices/d/settings') throw new Error(`unexpected ${path}`)
          device.settings.render = body.node.render
          return {}
        },
        get: async (path: string) => {
          if (path === '/api/v1/tokens') return [{ id: 't', name: 'autodl', kind: 'device', access: 'viewer', multi: true, kept: true, revoked: false }]
          if (path === '/api/v1/tokens/t/install') {
            return { token: { id: 't', name: 'autodl' }, secret: 'fake', install: [{ address: 'https://test.invalid', linux: 'curl -fsSL https://test.invalid/install.sh | sh -s -- -e https://test.invalid -t fake' }] }
          }
          if (path === '/api/v1/devices') return [device]
          if (path.startsWith('/api/v1/jobs?')) {
            pages++
            if (mode === 'truncated') {
              if (pages > 50) return { items: [{ job: { id: 'waiting' }, render: { state: 'queued' } }] }
              return { items: Array.from({ length: 100 }, (_, i) => ({ job: { id: `j${pages}-${i}` }, render: { state: 'done' } })), next: `j${pages}-99` }
            }
            if (mode === 'legacy404') return { items: [{ job: { id: 'seen' }, render: { state: 'done' } }] }
            return { items: [] }
          }
          if (path === '/api/v1/jobs/seen') return { framePacks: [{ ...pack, jobId: 'seen' }] }
          if (path === '/api/v1/frame-packs?devices=d') {
            listed++
            switch (mode) {
              case 'trash': return [pack]
              case 'packAfterPause': return listed === 2 ? [pack] : []
              case 'legacy404': throw new Error('404 page not found')
              case 'error500': throw new Error('500 internal error')
              case 'timeout': throw new Error('timeout')
              case 'badBody': return { unexpected: true }
              case 'badItem': return [{ device: 'd' }]
              case 'error500AfterPause': if (listed === 2) throw new Error('500 internal error')
            }
            return []
          }
          throw new Error(`unexpected ${path}`)
        },
      }
      const cfg = parseConfig({ autodlToken: 'fake', backend: 'pro', autoScale: true, autoScaleDown: true, maxReplicas: 2, idleShutdownMinutes: 5, exposeWeb6006: false })
      const ctx = createMockContext({ state: { 'autodl.v2': { tokenId: 't', tokenName: 'autodl', proInstances: ['p'], idleSince: 1000 } }, api })
      const autodl: any = {
        getBalance: async () => ({ assets: 100000 }),
        listDeployments: async () => [],
        listProInstances: async () => [{ uuid: 'p', name: device.name, status: 'running' }],
        powerOffProInstance: async (id: string) => {
          expect(id).toBe('p')
          off++
        },
      }
      const result = await createReconciler({ ctx, cfg, autodl, now: () => 10_000_000 }).runOnce('timer')
      if (mode === 'packAfterPause' || mode === 'error500AfterPause') expect(listed).toBe(2)
      if (mode === 'none') expect(result.decision?.reason).toBe('idle-shutdown')
      if (mode === 'truncated') expect(result.decision?.reason).toBe('queue-incomplete')
      expect(off).toBe(offWhen[mode])
    })
  }
})
