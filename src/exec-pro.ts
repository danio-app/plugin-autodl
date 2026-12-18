/**
 * Pro instances: the auto pool's start, stop and release.
 */

import type { Device, PluginContext } from '@danio-app/plugin'
import type { AutoDLClientLike } from './autodl.ts'
import { AUTODL_WEB_PORT, buildBootstrapCommand } from './bootstrap.ts'
import type { AutoDLSettings, ParsedConfig } from './config.ts'
import { setDevicesRender, verifyStopSafe } from './safety.ts'
import type { CloudInventory, ManagedDevices, PendingFramePacks, QueueSnapshot, TokenPlan } from './snapshot.ts'
import { executeWithCreateIntent, pendingOpsForBackend, pruneTrackedTokensIfEmpty, saveState, type PluginStateData } from './state.ts'
import { canStopSomeIdleOnDrain, DRAIN_RETRY_COOLDOWN_MS, recordPluginPaused, restorePluginPausedDevices, stopDrainedIdleTargets } from './exec-common.ts'

export async function releaseStoppedProIfOptedIn(opts: {
  ctx: PluginContext<AutoDLSettings>
  cfg: ParsedConfig
  autodl: AutoDLClientLike
  state: PluginStateData
  inventory: CloudInventory
  devices: ManagedDevices
  pendingPacks: PendingFramePacks
}): Promise<number> {
  const { ctx, cfg, autodl, state, inventory, devices, pendingPacks } = opts
  if (!cfg.proReleaseOnScaleDown || inventory.stoppedPro.length === 0) return 0
  if (pendingPacks.count > 0 || pendingPacks.incomplete || devices.busy.length > 0) {
    ctx.log.warn('存在待传/待重试帧包、忙碌设备或任务状态未核验，暂缓自动释放已关机 Pro 实例')
    return 0
  }
  state.proInstances = [...inventory.knownPro]
  state.manualProInstances = [...inventory.manualPro]
  let released = 0
  for (const inst of inventory.stoppedPro) {
    try {
      await autodl.releaseProInstance(inst.uuid)
      state.proInstances = state.proInstances.filter(id => id !== inst.uuid)
      state.manualProInstances = state.manualProInstances.filter(id => id !== inst.uuid)
      released++
      ctx.log(`已释放关机中的 Pro 实例：${inst.uuid}`)
    }
    catch (err) {
      ctx.log.warn(`释放 Pro 实例 ${inst.uuid} 失败：${err instanceof Error ? err.message : String(err)}`)
    }
  }
  if (released > 0) {
    pruneTrackedTokensIfEmpty(state)
  }
  return released
}

export async function executePro(opts: {
  ctx: PluginContext<AutoDLSettings>
  cfg: ParsedConfig
  autodl: AutoDLClientLike
  state: PluginStateData
  inventory: CloudInventory
  devices: ManagedDevices
  pendingPacks: PendingFramePacks
  queue: QueueSnapshot
  desired: number
  decisionReason: string
  ownedTokens: string[]
  tokenPlan?: TokenPlan | null
  webToken: string
  now: () => number
}): Promise<{ changed: boolean, currentReplicas: number, action: string }> {
  const { ctx, cfg, autodl, state, inventory, devices, pendingPacks, queue, desired, decisionReason, ownedTokens, tokenPlan, webToken, now } = opts

  const wsShort = ctx.workspace.id.replace(/[^a-zA-Z0-9]/g, '').slice(-6) || 'ws'
  const namePrefix = `${tokenPlan?.tokenName || state.tokenName || 'autodl'}-${wsShort}-pro-`
  const knownList = [...inventory.knownPro]
  const manualList = [...inventory.manualPro]
  const allManaged = inventory.managedPro
  const stopManualToo = decisionReason === 'manual-drain' || decisionReason === 'idle-shutdown'

  // Normal auto/manual-target scaling operates strictly on the auto pool so manually launched
  // temporary Pro instances never displace auto capacity and stopped manual GPUs are never hijacked.
  const running = stopManualToo ? inventory.runningPro : inventory.autoRunningPro
  const stopped = stopManualToo ? inventory.stoppedPro : inventory.autoStoppedPro
  const unknownPool = stopManualToo ? inventory.unknownPro : inventory.autoUnknownPro
  const missingTracked = stopManualToo ? inventory.missingPro : inventory.autoMissingPro
  const currentReplicas = stopManualToo ? inventory.proCapacityCount : inventory.autoProCapacityCount
  state.proInstances = knownList
  state.manualProInstances = manualList

  if (missingTracked.length > 0) {
    ctx.log.warn(`有 ${missingTracked.length} 台已登记 Pro 实例暂未出现在云端清单（${missingTracked.join(', ')}），保留登记并计入容量以防多开`)
  }
  if (unknownPool.length > 0) {
    ctx.log.warn(`有 ${unknownPool.length} 台已登记 Pro 实例状态不明（${unknownPool.map(i => `${i.uuid}:${i.status || '空'}`).join(', ')}），保留容量并暂缓扩容`)
  }

  if (desired <= currentReplicas) {
    await releaseStoppedProIfOptedIn({ ctx, cfg, autodl, state, inventory, devices, pendingPacks })
  }

  if (desired === currentReplicas) {
    if (desired > 0 && devices.online.length > 0) {
      const pausedForTail = (cfg.mode === 'auto' && cfg.autoScaleDown && queue.pendingWork === 0)
        ? new Set(state.pluginPausedDeviceIds ?? [])
        : null
      const toEnable = pausedForTail ? devices.online.filter(d => !pausedForTail.has(d.id)) : devices.online
      if (toEnable.length > 0) await setDevicesRender(ctx, toEnable, true)
      if (!pausedForTail) state.pluginPausedDeviceIds = undefined
    }
    else if (desired === 0 && !state.draining && (inventory.manualRunningPro.length > 0 || inventory.extraRunningReplicas > 0 || inventory.mainReplicas > 0)) {
      await restorePluginPausedDevices(ctx, state, devices)
    }
    return { changed: false, currentReplicas, action: 'noop' }
  }

  if (desired < currentReplicas) {
    let stoppable = running
    if (devices.busy.length > 0 && desired > 0) {
      if (devices.busy.length > desired) {
        await setDevicesRender(ctx, devices.onlineIdle, false)
        ctx.log(`等待 ${devices.busy.length} 台 Pro 实例渲完当前段后再关机`)
        return { changed: false, currentReplicas, action: 'draining' }
      }
      const busyNames = new Set(devices.busy.map(d => d.name).filter(Boolean))
      const matchedBusy = running.filter(i => i.name && busyNames.has(i.name))
      if (matchedBusy.length !== devices.busy.length) {
        await setDevicesRender(ctx, devices.onlineIdle, false)
        ctx.log(`存在 ${devices.busy.length} 台忙碌设备且无法与 Pro 实例一一对应，等待其完成后再缩容`)
        return { changed: false, currentReplicas, action: 'draining' }
      }
      stoppable = stoppable.filter(i => !(i.name && busyNames.has(i.name)))
    }
    const isManualDrain = decisionReason === 'manual-drain'
    const nowMs = now()
    const rawToStop = stoppable.slice(0, Math.max(0, running.length - desired))
    if (rawToStop.length === 0) {
      return { changed: false, currentReplicas, action: isManualDrain && currentReplicas > 0 ? 'draining' : 'noop' }
    }
    const toStop = isManualDrain
      ? rawToStop.filter(inst => !state.drainSentAt?.[inst.uuid] || (nowMs - state.drainSentAt[inst.uuid]!) >= DRAIN_RETRY_COOLDOWN_MS)
      : rawToStop
    if (toStop.length === 0) {
      return { changed: false, currentReplicas, action: 'draining' }
    }
    const fullStop = desired === 0 && rawToStop.length === running.length && stopManualToo
    let pauseTargets: Device[]
    if (fullStop) {
      pauseTargets = devices.online
    }
    else {
      const stopNames = new Set(toStop.map(i => i.name).filter(Boolean))
      const matchedTargets = devices.online.filter(d => stopNames.has(d.name))
      pauseTargets = matchedTargets.length > 0 ? matchedTargets : (desired === 0 ? devices.online : devices.onlineIdle)
    }
    const check = await verifyStopSafe({
      ctx,
      tokenIds: ownedTokens,
      devices,
      pendingPacks,
      queue,
      targets: pauseTargets,
      forbidAnyBusy: fullStop || desired === 0,
      ...(stopManualToo ? {} : { onPausedByPlugin: (id: string) => recordPluginPaused(state, id) }),
    })
    if (!check.safe) {
      if (desired === 0 && canStopSomeIdleOnDrain(check.reason, devices, pendingPacks)) {
        const allowedProUuids = new Set(toStop.map(i => i.uuid))
        const partial = await stopDrainedIdleTargets({
          ctx,
          autodl,
          state,
          inventory,
          devices,
          pendingPacks,
          queue,
          ownedTokens,
          nowMs,
          allowElastic: false,
          allowPro: true,
          allowedProUuids,
          ...(stopManualToo ? {} : { onPausedByPlugin: (id: string) => recordPluginPaused(state, id) }),
          reasonLabel: isManualDrain ? 'Pro 排空（先行关闭空闲机）' : 'Pro 空闲缩容（先行关闭空闲机）',
        })
        if (partial.stopped > 0) {
          ctx.log(`Pro 排空中：已先关闭 ${partial.stopped} 台空闲实例，其余忙碌实例完成后继续自动关机`)
          return {
            changed: true,
            currentReplicas: Math.max(0, currentReplicas - partial.stopped),
            action: isManualDrain ? 'draining' : 'scaled-down',
          }
        }
      }
      ctx.log.warn(`Pro 缩容前安全复核未通过（${check.reason}），暂缓关机`)
      return { changed: false, currentReplicas, action: check.action }
    }
    if (isManualDrain) {
      state.drainSentAt = { ...(state.drainSentAt ?? {}) }
    }
    for (const inst of toStop) {
      await autodl.powerOffProInstance(inst.uuid)
      if (isManualDrain) {
        state.drainSentAt![inst.uuid] = nowMs
        await saveState(ctx, state)
      }
      ctx.log(`已发送 Pro 实例关机指令：${inst.uuid}`)
    }
    const releaseNote = cfg.proReleaseOnScaleDown ? '（关机后自动释放）' : '（保留实例，可手动释放）'
    ctx.notify('AutoDL Pro 已缩容', `已发送 ${toStop.length} 台关机指令${releaseNote}`)
    return {
      changed: true,
      currentReplicas: isManualDrain ? currentReplicas : (currentReplicas - toStop.length),
      action: isManualDrain ? 'draining' : 'scaled-down',
    }
  }

  if (missingTracked.length > 0 || unknownPool.length > 0) {
    ctx.log.warn('存在待核实或状态不明的已登记 Pro 实例，暂停扩容以避免多开计费')
    return { changed: false, currentReplicas, action: 'noop' }
  }
  const pendingPro = pendingOpsForBackend(state, 'pro')
  if (pendingPro.length > 0) {
    ctx.log.warn(`上次 Pro 开机登记未完成（操作 ${pendingPro[0]!.id}），已暂停自动扩容，请在控制台核对后点击「解除开机锁定」`)
    return { changed: false, currentReplicas, action: 'noop' }
  }
  if (!tokenPlan) {
    throw new Error('缺少设备令牌安装计划，无法创建或扩容 Pro 实例')
  }

  if (devices.online.length > 0) await setDevicesRender(ctx, devices.online, true)

  const startCommand = buildBootstrapCommand({
    workspaceId: ctx.workspace.id,
    install: tokenPlan.install,
    foreground: false,
    webPort: cfg.exposeWeb6006 ? AUTODL_WEB_PORT : undefined,
    webToken: webToken || undefined,
    sshPublicKey: state.sshKey?.public,
    sharedCacheGb: cfg.sharedCacheGb,
  })

  let need = desired - currentReplicas
  for (const inst of stopped) {
    if (need <= 0) break
    await autodl.powerOnProInstance(inst.uuid, startCommand)
    ctx.log(`已重新开机 Pro 实例：${inst.uuid}`)
    need--
  }
  for (let i = 0; i < need; i++) {
    const idx = Math.max(allManaged.length, knownList.length + manualList.length) + i + 1
    const instanceName = `${namePrefix}${idx}`
    const opId = `pro-${now().toString(36)}-${i + 1}`
    const createOpts = {
      gpuAmount: cfg.gpuPerContainer,
      expandDiskGb: cfg.proExpandDiskGb,
      gpuSpecUuid: cfg.proGpuSpecUuid,
      imageUuid: cfg.imageUuid,
      cudaFrom: cfg.cudaMin,
      instanceName,
      startCommand,
      ...(cfg.dcList.length > 0 ? { dataCenterList: cfg.dcList } : {}),
    }
    const uuid = await executeWithCreateIntent({
      ctx,
      state,
      op: { id: opId, kind: 'pro-auto', at: now(), name: instanceName },
      label: 'Pro 实例',
      create: () => autodl.createProInstance(createOpts),
      onCreated: (createdUuid) => {
        state.proInstances = [...(state.proInstances ?? []), createdUuid]
      },
    })
    ctx.log(`已创建 AutoDL Pro 实例：${uuid} (${cfg.gpuPresetName} / ${cfg.proGpuSpecUuid} @ ${cfg.dataCenter})`)
  }
  ctx.notify('AutoDL Pro 已扩容', `目标 ${desired} 台 ${cfg.gpuPresetName}（地区：${cfg.dataCenter}），就绪后自动加入队列`)
  return { changed: true, currentReplicas: desired, action: 'scaled-up' }
}
