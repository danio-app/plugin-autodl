/**
 * Shared by both backends: pausing and restoring rendering on the plugin's devices, draining a set of targets, the price cap.
 */

import type { PluginContext } from '@danio-app/plugin'
import type { AutoDLClientLike } from './autodl.ts'
import type { AutoDLSettings, ParsedConfig, ResolvedGpuPreset } from './config.ts'
import { setDevicesRender } from './safety.ts'
import type { CloudInventory, ManagedDevices } from './snapshot.ts'
import { saveState, type PluginStateData } from './state.ts'

export const DRAIN_RETRY_COOLDOWN_MS = 120_000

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
