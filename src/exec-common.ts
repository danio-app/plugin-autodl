/**
 * Shared by both backends: pausing and restoring rendering on the plugin's devices, draining a set of targets, the price cap.
 */

import type { Device, PluginContext } from '@danio-app/plugin'
import type { AutoDLClientLike } from './autodl.ts'
import type { AutoDLSettings, ParsedConfig, ResolvedGpuPreset } from './config.ts'
import { setDevicesRender, verifyStopSafe } from './safety.ts'
import { deviceMatchesCloudId, type CloudInventory, type ManagedDevices, type PendingFramePacks, type QueueSnapshot } from './snapshot.ts'
import { saveState, type PluginStateData } from './state.ts'

export const DRAIN_RETRY_COOLDOWN_MS = 120_000

export interface MatchedCloudTarget {
  kind: 'elastic' | 'pro'
  uuid: string
  deploymentUuid?: string
  label: string
}

/**
 * Reports whether the cloud inventory confirms zero running, unknown, missing,
 * or uncertain tracked resources (nothing left to power off on AutoDL).
 */
export function isAllStoppedOnCloud(inventory: CloudInventory): boolean {
  return inventory.runningPro.length === 0
    && inventory.unknownPro.length === 0
    && inventory.mainReplicas === 0
    && inventory.extraRunningReplicas === 0
    && inventory.allMissingIds.length === 0
    && inventory.uncertainDepIds.length === 0
}

/**
 * Unambiguously match a danio Device to a single running AutoDL elastic container
 * or Pro instance via its container hostname (autodl-container-<uuid>) or Pro name.
 * Returns null if 0 matches, >=2 ambiguous matches, or matched by any busy device.
 */
export function matchDeviceToCloudTarget(
  d: Device,
  inventory: CloudInventory,
  busyDevices: Device[],
): MatchedCloudTarget | null {
  const candidates: MatchedCloudTarget[] = []
  for (const dep of inventory.managedDeps) {
    const containers = inventory.elasticContainersByDep[dep.uuid] ?? []
    for (const c of containers) {
      if (c.status !== 'running' || !c.uuid) continue
      candidates.push({
        kind: 'elastic',
        uuid: c.uuid,
        deploymentUuid: dep.uuid,
        label: `${dep.name || dep.uuid.slice(0, 8)} / ${c.uuid.slice(0, 10)}`,
      })
    }
  }
  for (const inst of inventory.runningPro) {
    if (inst.status !== 'running' || !inst.uuid) continue
    candidates.push({
      kind: 'pro',
      uuid: inst.uuid,
      label: inst.name || inst.uuid.slice(0, 12),
    })
  }

  const busyCloudUuids = new Set<string>()
  for (const busy of busyDevices) {
    for (const c of candidates) {
      if (deviceMatchesCloudId(busy, c.uuid, c.kind === 'pro' ? c.label : undefined)) {
        busyCloudUuids.add(c.uuid)
      }
    }
  }

  const matched = candidates.filter(c => deviceMatchesCloudId(d, c.uuid, c.kind === 'pro' ? c.label : undefined))
  if (matched.length !== 1) return null
  if (busyCloudUuids.has(matched[0]!.uuid)) return null
  return matched[0]!
}

/**
 * Stop already-idle, unambiguously matched cloud containers/instances one by one
 * (elastic via stopDeploymentContainer with decreaseReplica=true; Pro via powerOffProInstance)
 * while other devices are still finishing their chunks. Never stops any device with
 * active work or unsent frame packs.
 */
export function canStopSomeIdleOnDrain(
  reason: string,
  devices: ManagedDevices,
  pendingPacks: PendingFramePacks,
): boolean {
  if (pendingPacks.incomplete || devices.onlineIdle.length === 0) return false
  if (reason === 'busy' || reason === 'busy-after-pause') return true
  if (reason === 'uploads-pending') {
    const packIds = new Set(pendingPacks.packs.map(p => p.device))
    return devices.onlineIdle.some(d => !packIds.has(d.id))
  }
  return false
}

export async function stopDrainedIdleTargets(opts: {
  ctx: PluginContext<AutoDLSettings>
  autodl: AutoDLClientLike
  state: PluginStateData
  inventory: CloudInventory
  devices: ManagedDevices
  pendingPacks: PendingFramePacks
  queue: QueueSnapshot
  ownedTokens: string[]
  nowMs: number
  allowedDepUuids?: Set<string>
  allowElastic?: boolean
  allowPro?: boolean
  allowedProUuids?: Set<string>
  maxCount?: number
  onPausedByPlugin?: (deviceId: string) => void
  reasonLabel: string
}): Promise<{ stopped: number, stoppedElastic: number, stoppedPro: number, skippedCooldown: number, stoppedByDep: Record<string, number> }> {
  const {
    ctx,
    autodl,
    state,
    inventory,
    devices,
    pendingPacks,
    queue,
    ownedTokens,
    nowMs,
    allowedDepUuids,
    allowElastic = true,
    allowPro = false,
    allowedProUuids,
    maxCount,
    onPausedByPlugin,
    reasonLabel,
  } = opts

  const stoppedByDep: Record<string, number> = {}
  if (pendingPacks.incomplete) {
    return { stopped: 0, stoppedElastic: 0, stoppedPro: 0, skippedCooldown: 0, stoppedByDep }
  }
  const limit = maxCount === undefined ? Number.POSITIVE_INFINITY : Math.max(0, Math.trunc(maxCount))
  if (limit === 0 || devices.onlineIdle.length === 0) {
    return { stopped: 0, stoppedElastic: 0, stoppedPro: 0, skippedCooldown: 0, stoppedByDep }
  }

  const packDeviceIds = new Set(pendingPacks.packs.map(p => p.device))
  const stoppedUuids = new Set<string>()
  let stopped = 0
  let stoppedElastic = 0
  let stoppedPro = 0
  let skippedCooldown = 0

  for (const d of devices.onlineIdle) {
    if (stopped >= limit) break
    if (packDeviceIds.has(d.id)) continue
    const target = matchDeviceToCloudTarget(d, inventory, devices.busy)
    if (!target || stoppedUuids.has(target.uuid)) continue

    if (target.kind === 'elastic') {
      if (!allowElastic) continue
      if (allowedDepUuids && (!target.deploymentUuid || !allowedDepUuids.has(target.deploymentUuid))) continue
      if (typeof autodl.stopDeploymentContainer !== 'function') continue
    }
    else {
      if (!allowPro) continue
      if (allowedProUuids && !allowedProUuids.has(target.uuid)) continue
    }

    const lastSent = state.drainSentAt?.[target.uuid]
    if (lastSent && (nowMs - lastSent) < DRAIN_RETRY_COOLDOWN_MS) {
      skippedCooldown++
      continue
    }

    const check = await verifyStopSafe({
      ctx,
      tokenIds: ownedTokens,
      devices,
      pendingPacks,
      queue,
      targets: [d],
      forbidAnyBusy: false,
      onPausedByPlugin,
    })
    if (!check.safe) continue

    try {
      if (target.kind === 'elastic') {
        await autodl.stopDeploymentContainer(target.uuid, { decreaseReplica: true })
        ctx.log(`${reasonLabel}：已精确停止已空闲弹性容器 ${target.label}（设备 ${d.name}，副本数 -1）`)
        stoppedElastic++
        if (target.deploymentUuid) {
          stoppedByDep[target.deploymentUuid] = (stoppedByDep[target.deploymentUuid] ?? 0) + 1
        }
      }
      else {
        await autodl.powerOffProInstance(target.uuid)
        ctx.log(`${reasonLabel}：已精确关闭已空闲 Pro 实例 ${target.label}（设备 ${d.name}）`)
        stoppedPro++
      }
      stoppedUuids.add(target.uuid)
      const nextSentAt: Record<string, number> = {}
      for (const [k, ts] of Object.entries(state.drainSentAt ?? {})) {
        if ((nowMs - ts) < DRAIN_RETRY_COOLDOWN_MS * 10) nextSentAt[k] = ts
      }
      nextSentAt[target.uuid] = nowMs
      state.drainSentAt = nextSentAt
      if (Array.isArray(state.pluginPausedDeviceIds)) {
        const remaining = state.pluginPausedDeviceIds.filter(id => id !== d.id)
        state.pluginPausedDeviceIds = remaining.length > 0 ? remaining : undefined
      }
      await saveState(ctx, state)
      stopped++
    }
    catch (err) {
      ctx.log.warn(`${reasonLabel}停止 ${target.label} 失败：${err instanceof Error ? err.message : String(err)}`)
    }
  }

  return { stopped, stoppedElastic, stoppedPro, skippedCooldown, stoppedByDep }
}

export function recordPluginPaused(state: PluginStateData, deviceId: string): void {
  const set = new Set<string>(Array.isArray(state.pluginPausedDeviceIds) ? state.pluginPausedDeviceIds : [])
  set.add(deviceId)
  state.pluginPausedDeviceIds = [...set]
}

export async function restorePluginPausedDevices(
  ctx: PluginContext<AutoDLSettings>,
  state: PluginStateData,
  devices: ManagedDevices,
): Promise<void> {
  if (!Array.isArray(state.pluginPausedDeviceIds) || state.pluginPausedDeviceIds.length === 0) return
  const pausedSet = new Set(state.pluginPausedDeviceIds)
  const toRestore = devices.online.filter(d => pausedSet.has(d.id))
  if (toRestore.length === 0) return
  const ok = await setDevicesRender(ctx, toRestore, true)
  if (ok) {
    const restoredIds = new Set(toRestore.map(d => d.id))
    const remaining = state.pluginPausedDeviceIds.filter(id => !restoredIds.has(id))
    state.pluginPausedDeviceIds = remaining.length > 0 ? remaining : undefined
  }
}

export async function executeDrainTargets(opts: {
  ctx: PluginContext<AutoDLSettings>
  autodl: AutoDLClientLike
  state: PluginStateData
  inventory: CloudInventory
  nowMs: number
}): Promise<{ sentCount: number, skippedCooldown: number }> {
  const { ctx, autodl, state, inventory, nowMs } = opts
  state.drainSentAt = { ...(state.drainSentAt ?? {}) }
  const canSend = (uuid: string) =>
    !state.drainSentAt?.[uuid] || (nowMs - state.drainSentAt[uuid]!) >= DRAIN_RETRY_COOLDOWN_MS

  let sentCount = 0
  let skippedCooldown = 0

  for (const inst of inventory.runningPro) {
    if (!canSend(inst.uuid)) {
      skippedCooldown++
      continue
    }
    await autodl.powerOffProInstance(inst.uuid)
    state.drainSentAt[inst.uuid] = nowMs
    // Persist progress immediately after each accepted stop so partial failure never loses cooldown timestamps.
    await saveState(ctx, state)
    ctx.log(`已发送 Pro 实例关机指令：${inst.uuid}`)
    sentCount++
  }

  if (inventory.mainDep && (inventory.mainReplicas > 0 || inventory.mainDepUncertain)) {
    const uuid = inventory.mainDep.uuid
    if (!canSend(uuid)) {
      skippedCooldown++
    }
    else {
      await autodl.setDeploymentReplicas(uuid, 0)
      state.drainSentAt[uuid] = nowMs
      await saveState(ctx, state)
      ctx.log(`已提交 AutoDL 弹性主部署 (${uuid}) 缩容至 0 请求`)
      sentCount += Math.max(1, inventory.mainReplicas)
    }
  }

  for (const ex of inventory.runningExtraDeps) {
    if (!canSend(ex.uuid)) {
      skippedCooldown++
      continue
    }
    await autodl.setDeploymentReplicas(ex.uuid, 0)
    state.drainSentAt[ex.uuid] = nowMs
    await saveState(ctx, state)
    ctx.log(`已提交 AutoDL 临时弹性部署 (${ex.uuid}) 缩容至 0 请求`)
    sentCount += Math.max(1, Number(ex.replica_num ?? 0))
  }

  return { sentCount, skippedCooldown }
}

export function effectiveMaxPriceYuan(
  cfg: Pick<ParsedConfig, 'customMaxPriceYuan'>,
  preset: Pick<ResolvedGpuPreset, 'maxPriceYuan'>,
): number {
  return cfg.customMaxPriceYuan > 0 ? cfg.customMaxPriceYuan : preset.maxPriceYuan
}
