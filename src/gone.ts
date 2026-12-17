import type { Device, PluginContext } from '@danio-app/plugin'
import type { AutoDLSettings } from './config.ts'
import { deviceMatchesCloudId, isProActiveStatus, isProStoppedStatus, type CloudInventory, type ManagedDevices } from './snapshot.ts'
import type { PluginStateData } from './state.ts'

// A machine stopped (out of credit, or by the plugin) or released: danio
// is told, so its shots are let go now, not two minutes later when their
// leases run out, and the queue read after it counts them as waiting
// (04-RENDER §2 插件报告设备没了).

/** Only devices seen this recently are told of: older ones hold nothing. */
const RECENT_MS = 6 * 60 * 60_000

const DEAD_CONTAINER = new Set(['stopped', 'shutdown', 'released'])

/**
 * What became of the machine of device d, as the cloud lists it now: kept
 * (a Pro instance stopped: power on brings it back with its disk), lost
 * (released, an elastic container stopped: it never comes back, a new one
 * is a new device) or undefined (running, or not known).
 */
export function goneDisk(d: Device, inventory: CloudInventory): 'kept' | 'lost' | undefined {
  for (const dep of inventory.managedDeps) {
    for (const c of inventory.elasticContainersByDep[dep.uuid] ?? []) {
      if (!c.uuid || !deviceMatchesCloudId(d, c.uuid)) continue
      return DEAD_CONTAINER.has(String(c.status ?? '').toLowerCase()) ? 'lost' : undefined
    }
  }
  for (const inst of [...inventory.runningPro, ...inventory.stoppedPro, ...inventory.unknownPro]) {
    if (!inst.uuid || !deviceMatchesCloudId(d, inst.uuid, inst.name)) continue
    const s = String(inst.status ?? '').toLowerCase()
    if (s === 'released') return 'lost'
    if (isProStoppedStatus(s)) return 'kept'
    if (isProActiveStatus(s)) return undefined
    return undefined // transitional or unknown: said once it settles
  }
  return undefined
}

export interface GoneReport {
  /** Devices told of now. */
  told: number
  /** Shots danio let go for them. */
  letGo: number
}

/** The host answered it has no such call (an older danio): not asked again until restarted. */
let unsupported = false

/**
 * Tells danio of each device whose machine is gone and wasn't told of yet;
 * a device online again is forgotten, to be told of when it next goes.
 * Failures are left for the next round.
 */
export async function reportGoneDevices(opts: {
  ctx: PluginContext<AutoDLSettings>
  state: PluginStateData
  inventory: CloudInventory
  devices: ManagedDevices
  now: number
}): Promise<GoneReport> {
  const { ctx, state, inventory, devices, now } = opts
  const api = ctx.api
  const log = ctx.log
  const out: GoneReport = { told: 0, letGo: 0 }
  const reported = { ...(state.goneReported ?? {}) }
  for (const d of devices.online) delete reported[d.id]
  if (!unsupported) {
    for (const d of devices.all) {
      if (d.online && !d.blocked) continue
      const seen = d.lastSeen ? Date.parse(d.lastSeen) : NaN
      if (!d.working && !(Number.isFinite(seen) && now - seen < RECENT_MS)) continue
      const disk = goneDisk(d, inventory)
      if (!disk || reported[d.id] === disk) continue
      try {
        const res = await api.post<{ letGo?: number }>(`/api/v1/devices/${encodeURIComponent(d.id)}/gone`, { disk })
        reported[d.id] = disk
        out.told++
        out.letGo += Number(res?.letGo ?? 0)
        if (res?.letGo) log(`设备 ${d.name} 所在的机器已${disk === 'kept' ? '停机' : '释放'}，已告诉 danio，放回 ${res.letGo} 段`)
      }
      catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        if (/^(404|405)\b/.test(msg)) {
          unsupported = true
          log.warn('主机的 danio 版本较旧，不能报告停机、释放的设备；停机设备的段要等租约到期（约 2 分钟）才放回')
          break
        }
        log.warn(`报告设备 ${d.name} 已${disk === 'kept' ? '停机' : '释放'}失败，下一轮再报：${msg}`)
      }
    }
  }
  state.goneReported = Object.keys(reported).length ? reported : undefined
  return out
}

/** For tests: as after a restart. */
export function resetGoneSupport(): void {
  unsupported = false
}
