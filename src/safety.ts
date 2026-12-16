/**
 * Unified stop/shrink safety gate shared across auto-shrink, idle-shutdown,
 * partial shrink, and manual drainAll.
 *
 * Explicitly separates "pause request sent" from "device confirmed paused" by
 * re-reading Device.pending.patch.node.render, Device.settings.render, Device.working,
 * and pending frame-pack uploads after PATCH.
 */

import type { Device, PluginContext } from '@danio-app/plugin'
import type { AutoDLSettings } from './config.ts'
import {
  inspectManagedDevices,
  inspectPendingFramePacks,
  type ManagedDevices,
  type PendingFramePacks,
  type QueueSnapshot,
} from './snapshot.ts'

export function deviceRenderState(d: Device): boolean | undefined {
  const s = d.settings as { render?: boolean, node?: { render?: boolean } } | undefined
  if (typeof s?.render === 'boolean') return s.render
  if (typeof s?.node?.render === 'boolean') return s.node.render
  return undefined
}

export function hasPendingRender(d: Device): boolean {
  const patch = d.pending?.patch
  if (!patch || typeof patch !== 'object') return false
  const node = (patch as Record<string, unknown>).node
  if (node && typeof node === 'object' && 'render' in (node as Record<string, unknown>)) {
    return true
  }
  if ('node.render' in (patch as Record<string, unknown>)) {
    return true
  }
  return false
}

export function pendingRenderValue(d: Device): boolean | undefined {
  const patch = d.pending?.patch
  if (!patch || typeof patch !== 'object') return undefined
  const node = (patch as Record<string, unknown>).node
  if (node && typeof node === 'object' && 'render' in (node as Record<string, unknown>)) {
    const val = (node as Record<string, unknown>).render
    return typeof val === 'boolean' ? val : undefined
  }
  if ('node.render' in (patch as Record<string, unknown>)) {
    const val = (patch as Record<string, unknown>)['node.render']
    return typeof val === 'boolean' ? val : undefined
  }
  return undefined
}

export async function setDevicesRender(
  ctx: Pick<PluginContext<AutoDLSettings>, 'api' | 'log'>,
  devices: Device[],
  enabled: boolean,
  onPausedByPlugin?: (deviceId: string) => void,
): Promise<boolean> {
  let ok = true
  for (const d of devices) {
    const current = deviceRenderState(d)
    if (current === enabled && !hasPendingRender(d)) continue
    // If a pending patch for the exact same target value is already in flight,
    // do not re-PATCH: danio assigns a new Pending.ID on every PATCH, which would
    // discard the device's in-flight ACK and cause repeated pause-pending loops.
    if (pendingRenderValue(d) === enabled) {
      if (!enabled && current !== false) {
        onPausedByPlugin?.(d.id)
      }
      continue
    }
    try {
      await ctx.api.patch(`/api/v1/devices/${d.id}/settings`, { node: { render: enabled } })
      if (!enabled && current !== false) {
        onPausedByPlugin?.(d.id)
      }
      ctx.log(`已${enabled ? '开启' : '暂停'}设备 ${d.name} (${d.id}) 的接收渲染`)
    }
    catch (err) {
      ok = false
      ctx.log.warn(`修改设备 ${d.name} 渲染开关失败：${err instanceof Error ? err.message : String(err)}`)
    }
  }
  return ok
}

export type StopSafetyResult =
  | { safe: true }
  | { safe: false, action: 'draining' | 'draining-uploads', reason: string }

/**
 * Single stop/shrink safety gate:
 *   1. Blocks if frame packs are still uploading/waiting/failed or job verification was incomplete.
 *   2. Blocks if busy devices forbid stopping (when forbidAnyBusy is true).
 *   3. Sends render=false PATCH to every target device.
 *   4. Re-reads devices from danio and confirms every target still exists, has no pending
 *      remote render patch, is not working, and does not report render=true.
 *   5. Re-checks busy devices (when forbidAnyBusy) and pending frame-pack uploads.
 */
export async function verifyStopSafe(opts: {
  ctx: Pick<PluginContext<AutoDLSettings>, 'api' | 'log'>
  tokenIds: string | string[]
  devices: ManagedDevices
  pendingPacks: PendingFramePacks
  queue: QueueSnapshot
  targets: Device[]
  forbidAnyBusy: boolean
  onPausedByPlugin?: (deviceId: string) => void
}): Promise<StopSafetyResult> {
  const { ctx, tokenIds, devices, pendingPacks, queue, targets, forbidAnyBusy, onPausedByPlugin } = opts

  const targetIdSet = new Set(targets.map(t => t.id))
  const relevantPackCount = forbidAnyBusy
    ? pendingPacks.count
    : pendingPacks.packs.filter(fp => targetIdSet.has(fp.device)).length

  if (relevantPackCount > 0 || pendingPacks.incomplete) {
    if (targets.length > 0) await setDevicesRender(ctx, targets, false, onPausedByPlugin)
    return {
      safe: false,
      action: 'draining-uploads',
      reason: pendingPacks.incomplete ? 'uploads-incomplete' : 'uploads-pending',
    }
  }

  if (forbidAnyBusy && devices.busy.length > 0) {
    if (targets.length > 0) await setDevicesRender(ctx, targets, false, onPausedByPlugin)
    return { safe: false, action: 'draining', reason: 'busy' }
  }

  if (targets.length === 0) {
    return { safe: true }
  }

  const pausedOk = await setDevicesRender(ctx, targets, false, onPausedByPlugin)
  if (!pausedOk) {
    return { safe: false, action: 'draining', reason: 'pause-failed' }
  }

  const freshDevices = await inspectManagedDevices(ctx.api, tokenIds)
  const freshById = new Map(freshDevices.all.map(d => [d.id, d]))
  for (const target of targets) {
    const fresh = freshById.get(target.id)
    if (!fresh) {
      return { safe: false, action: 'draining', reason: 'target-missing-after-pause' }
    }
    if (hasPendingRender(fresh)) {
      return { safe: false, action: 'draining', reason: 'pause-pending' }
    }
    if (fresh.working) {
      return { safe: false, action: 'draining', reason: 'busy-after-pause' }
    }
    if (deviceRenderState(fresh) === true) {
      return { safe: false, action: 'draining', reason: 'pause-not-applied' }
    }
  }

  if (forbidAnyBusy && freshDevices.busy.length > 0) {
    return { safe: false, action: 'draining', reason: 'busy-after-pause' }
  }

  const packCheckIds = forbidAnyBusy ? freshDevices.all.map(d => d.id) : targets.map(t => t.id)
  const freshPacks = packCheckIds.length > 0
    ? await inspectPendingFramePacks(ctx.api, packCheckIds, queue.recentJobIds, queue.truncated)
    : { count: 0, totalBytes: 0, sentBytes: 0, packs: [], incomplete: Boolean(queue.truncated) }
  if (freshPacks.count > 0 || freshPacks.incomplete) {
    return { safe: false, action: 'draining-uploads', reason: 'uploads-after-pause' }
  }

  return { safe: true }
}
