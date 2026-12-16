/**
 * Cloud execution layer for AutoDL Pro instances and elastic deployments.
 * All auto-scaling, manual launch, drainAll, stop, release, and prune actions flow
 * through the same CloudInventory, verifyStopSafe safety gate, and executeWithCreateIntent journal.
 */

import { createHash } from 'node:crypto'
import type { Device, PluginContext } from '@danio-app/plugin'
import type { AutoDLClientLike, AutoDLContainer } from './autodl.ts'
import { AUTODL_WEB_PORT, buildBootstrapCommand, type ParsedInstallCommand } from './bootstrap.ts'
import { formatRegion, resolveGpuPreset, type AutoDLSettings, type ParsedConfig, type ResolvedGpuPreset } from './config.ts'
import { setDevicesRender, verifyStopSafe } from './safety.ts'
import {
  deviceMatchesCloudId,
  fetchCloudInventory,
  isDeviceBackedByRunningCloud,
  type CloudInventory,
  type ManagedDevices,
  type PendingFramePacks,
  type QueueSnapshot,
  type TokenPlan,
} from './snapshot.ts'
import {
  executeWithCreateIntent,
  listPendingOps,
  pendingOpsForBackend,
  pruneTrackedTokensIfEmpty,
  removePendingOpsById,
  saveState,
  type ContainerFailTrack,
  type PluginStateData,
} from './state.ts'

const DRAIN_RETRY_COOLDOWN_MS = 120_000

function recordPluginPaused(state: PluginStateData, deviceId: string): void {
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

export function computeTemplateHash(cfg: ParsedConfig, install: ParsedInstallCommand, webToken: string): string {
  const key = JSON.stringify({
    dcList: cfg.dcList,
    imageUuid: cfg.imageUuid,
    gpuNames: cfg.gpuNames,
    gpuPerContainer: cfg.gpuPerContainer,
    maxPriceYuan: cfg.maxPriceYuan,
    cudaMin: cfg.cudaMin,
    cudaMax: cfg.cudaMax,
    reuseContainer: cfg.reuseContainer,
    exposeWeb6006: cfg.exposeWeb6006,
    service6006PortProtocol: cfg.exposeWeb6006 ? 'template:http' : '',
    bootstrapVersion: 3,
    sharedCacheGb: cfg.sharedCacheGb,
    webTokenHash: webToken ? createHash('sha256').update(webToken).digest('hex').slice(0, 12) : '',
    address: install.address,
    scriptUrl: install.scriptUrl,
    from: install.from,
    version: install.version,
    autoUpdate: install.autoUpdate,
    cacheDir: install.cacheDir,
    workDir: install.workDir,
    sharedCacheDir: install.sharedCacheDir,
    tokenHash: createHash('sha256').update(install.token).digest('hex').slice(0, 12),
  })
  return createHash('sha256').update(key).digest('hex').slice(0, 16)
}

/**
 * The part of the template a container can't run without: the deployment's
 * own settings (GPU, region, image, price, CUDA, 6006) and where and as whom
 * it joins (host address, device token, 6006 login). A change to any of these
 * needs a new deployment; anything else (danio version, folders, the script
 * itself) is fine in a container started from the old command, since danio
 * follows the host's version once joined.
 */
export function computeRebuildHash(cfg: ParsedConfig, install: ParsedInstallCommand, webToken: string): string {
  const key = JSON.stringify({
    dcList: cfg.dcList,
    imageUuid: cfg.imageUuid,
    gpuNames: cfg.gpuNames,
    gpuPerContainer: cfg.gpuPerContainer,
    maxPriceYuan: cfg.maxPriceYuan,
    cudaMin: cfg.cudaMin,
    cudaMax: cfg.cudaMax,
    reuseContainer: cfg.reuseContainer,
    exposeWeb6006: cfg.exposeWeb6006,
    webTokenHash: webToken ? createHash('sha256').update(webToken).digest('hex').slice(0, 12) : '',
    address: install.address,
    tokenHash: createHash('sha256').update(install.token).digest('hex').slice(0, 12),
  })
  return createHash('sha256').update(key).digest('hex').slice(0, 16)
}

export async function executeElastic(opts: {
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
}): Promise<{ changed: boolean, currentReplicas: number, totalRunningReplicas: number, action: string }> {
  const { ctx, cfg, autodl, state, inventory, devices, pendingPacks, queue, desired, decisionReason, ownedTokens, tokenPlan, webToken, now } = opts

  const wsShort = ctx.workspace.id.replace(/[^a-zA-Z0-9]/g, '').slice(-6) || 'ws'
  const depName = `danio-${tokenPlan?.tokenName || state.tokenName || 'autodl'}-${wsShort}`
  let dep = inventory.mainDep
  const mainDeploymentMissing = inventory.mainDepMissing
  const stopExtrasToo = decisionReason === 'manual-drain' || decisionReason === 'idle-shutdown'

  const templateHash = tokenPlan ? computeTemplateHash(cfg, tokenPlan.install, webToken) : (state.templateHash ?? '')
  const isStopped = !dep || dep.status === 'stopped'
  const currentReplicas = inventory.mainReplicas
  const allExtraRunning = inventory.runningExtraDeps
  const extraRunningReplicas = inventory.extraRunningReplicas
  const totalRunningReplicas = inventory.elasticTotalRunning

  if (mainDeploymentMissing) {
    ctx.log.warn(`已登记的弹性主部署 (${state.deploymentUuid}) 暂未出现在云端清单，保留原登记并暂停重建/补开`)
  }

  // A new template must wait for shutdown, but a smaller target can use the existing pool.
  // Never raise a lower cloud target while its containers are still shutting down.
  const cloudTarget = !isStopped && !inventory.mainDepUncertain ? dep?.replica_num : undefined
  const canShrinkInPlace = cloudTarget !== undefined && desired < cloudTarget && desired < currentReplicas
  const templateChanged = Boolean(state.templateHash && state.templateHash !== templateHash)
  const rebuildHash = tokenPlan ? computeRebuildHash(cfg, tokenPlan.install, webToken) : ''
  if (tokenPlan && !templateChanged && state.templateHash) state.templateRebuildHash = rebuildHash
  // only the danio version, folders or script changed: keep scaling the old
  // deployment; it is rebuilt when it is next at 0. Unknown (a deployment
  // made before this was kept): as a full change.
  const mustRebuild = templateChanged && (!state.templateRebuildHash || state.templateRebuildHash !== rebuildHash)
  const rebuildNow = mustRebuild || (templateChanged && currentReplicas === 0 && !inventory.mainDepUncertain)
  if (!mustRebuild || !dep || desired === 0) state.templateWaitSince = undefined
  if (dep && tokenPlan && rebuildNow && desired > 0 && !canShrinkInPlace) {
    if (desired === currentReplicas && desired === cloudTarget) {
      await restorePluginPausedDevices(ctx, state, devices)
    }
    if (currentReplicas > 0 || inventory.mainDepUncertain) {
      if (!state.templateWaitSince) {
        state.templateWaitSince = now()
        ctx.log.warn(`检测到 GPU/地区/镜像/价格/主机地址/令牌变更，旧弹性部署 (${dep.uuid}) 还有 ${currentReplicas} 台在跑，缩到 0 后重建；在此之前不扩容`)
      }
      return { changed: false, currentReplicas, totalRunningReplicas, action: 'template-wait' }
    }
    const check = await verifyStopSafe({
      ctx,
      tokenIds: ownedTokens,
      devices,
      pendingPacks,
      queue,
      targets: devices.online,
      forbidAnyBusy: true,
      onPausedByPlugin: id => recordPluginPaused(state, id),
    })
    if (!check.safe) {
      ctx.log.warn(`模板变更重建前安全复核未通过（${check.reason}），暂缓删除旧部署 (${dep.uuid})`)
      return { changed: false, currentReplicas: 0, totalRunningReplicas, action: check.action }
    }
    ctx.log(`检测到镜像/GPU/地区/令牌安装参数变更，重建弹性部署 (${dep.uuid})`)
    try {
      await autodl.deleteDeployment?.(dep.uuid)
    }
    catch (err) {
      ctx.log.warn(`删除旧弹性部署 (${dep.uuid}) 失败，保留原登记并取消新建以防孤儿实例：${err instanceof Error ? err.message : String(err)}`)
      return { changed: false, currentReplicas: 0, totalRunningReplicas, action: 'noop' }
    }
    dep = undefined
    state.deploymentUuid = undefined
  }

  if (desired === 0) {
    const extraToStop = stopExtrasToo ? allExtraRunning : []
    const mainNeedsStop = Boolean(dep && (currentReplicas > 0 || inventory.mainDepUncertain))
    if (!mainNeedsStop && extraToStop.length === 0) {
      // Main elastic pool is confirmed stopped; if retained manual instances remain running,
      // restore render=true only on devices that the plugin itself paused earlier.
      if (!state.draining && (extraRunningReplicas > 0 || inventory.manualRunningPro.length > 0)) {
        await restorePluginPausedDevices(ctx, state, devices)
      }
      return { changed: false, currentReplicas: 0, totalRunningReplicas, action: 'noop' }
    }
    const isManualDrain = decisionReason === 'manual-drain'
    const nowMs = now()
    const canSendStop = (uuid: string) =>
      !isManualDrain || !state.drainSentAt?.[uuid] || (nowMs - state.drainSentAt[uuid]!) >= DRAIN_RETRY_COOLDOWN_MS
    const shouldStopMain = Boolean(dep && mainNeedsStop && canSendStop(dep.uuid))
    const extrasDue = extraToStop.filter(ex => canSendStop(ex.uuid))
    if (!shouldStopMain && extrasDue.length === 0) {
      return { changed: false, currentReplicas, totalRunningReplicas, action: 'draining' }
    }
    const check = await verifyStopSafe({
      ctx,
      tokenIds: ownedTokens,
      devices,
      pendingPacks,
      queue,
      targets: devices.online,
      forbidAnyBusy: true,
      ...(stopExtrasToo ? {} : { onPausedByPlugin: (id: string) => recordPluginPaused(state, id) }),
    })
    if (!check.safe) {
      ctx.log.warn(`弹性部署缩容前安全复核未通过（${check.reason}），暂缓缩容至 0`)
      return { changed: false, currentReplicas, totalRunningReplicas, action: check.action }
    }
    if (isManualDrain) {
      state.drainSentAt = { ...(state.drainSentAt ?? {}) }
    }
    if (shouldStopMain && dep) {
      await autodl.setDeploymentReplicas(dep.uuid, 0)
      if (isManualDrain) {
        state.drainSentAt![dep.uuid] = nowMs
        await saveState(ctx, state)
      }
      ctx.log(`AutoDL 弹性部署 (${dep.uuid}) 已提交缩容：${currentReplicas} → 0 台`)
    }
    for (const ex of extrasDue) {
      await autodl.setDeploymentReplicas(ex.uuid, 0)
      if (isManualDrain) {
        state.drainSentAt![ex.uuid] = nowMs
        await saveState(ctx, state)
      }
      ctx.log(`AutoDL 临时弹性部署 (${ex.uuid}) 已提交缩容至 0 台`)
    }
    if (isManualDrain) {
      ctx.notify('AutoDL 已提交缩容至 0', '已向 AutoDL 提交弹性部署缩容至 0 请求，等待云端确认容器停止')
    }
    else {
      ctx.notify('AutoDL 已提交缩容至 0', '队列已空闲且帧包已传完，已提交弹性部署缩容至 0 请求，待云端确认停止')
    }
    const remainingExtra = stopExtrasToo ? 0 : extraRunningReplicas
    return {
      changed: true,
      currentReplicas: isManualDrain ? currentReplicas : 0,
      totalRunningReplicas: isManualDrain ? totalRunningReplicas : (remainingExtra + inventory.missingDeps.length + inventory.uncertainDepIds.length),
      action: isManualDrain ? 'draining' : 'scaled-down',
    }
  }

  if (desired < currentReplicas) {
    if (!dep) return { changed: false, currentReplicas: 0, totalRunningReplicas, action: 'noop' }
    // Elastic deployments cannot target a specific container to stop: pause and
    // confirm all online devices are idle before reducing replicas.
    const check = await verifyStopSafe({
      ctx,
      tokenIds: ownedTokens,
      devices,
      pendingPacks,
      queue,
      targets: devices.online,
      forbidAnyBusy: true,
      onPausedByPlugin: id => recordPluginPaused(state, id),
    })
    if (!check.safe) {
      ctx.log.warn(`弹性部署部分缩容前安全复核未通过（${check.reason}），暂缓缩容至 ${desired} 台`)
      return { changed: false, currentReplicas, totalRunningReplicas, action: check.action }
    }
    await autodl.setDeploymentReplicas(dep.uuid, desired)
    ctx.log(`AutoDL 弹性部署 (${dep.uuid}) 已缩容：${currentReplicas} → ${desired} 台`)
    ctx.notify('AutoDL 已调整台数', `弹性部署已从 ${currentReplicas} 台缩容至 ${desired} 台`)
    return { changed: true, currentReplicas: desired, totalRunningReplicas: desired + extraRunningReplicas, action: 'scaled-down' }
  }

  if (mainDeploymentMissing || inventory.mainDepUncertain) {
    return { changed: false, currentReplicas, totalRunningReplicas, action: 'noop' }
  }

  if (devices.online.length > 0) {
    const pausedForTail = (cfg.mode === 'auto' && cfg.autoScaleDown && queue.pendingWork === 0)
      ? new Set(state.pluginPausedDeviceIds ?? [])
      : null
    const toEnable = pausedForTail ? devices.online.filter(d => !pausedForTail.has(d.id)) : devices.online
    if (toEnable.length > 0) await setDevicesRender(ctx, toEnable, true)
    if (!pausedForTail) state.pluginPausedDeviceIds = undefined
  }
  if (desired === currentReplicas && dep && !isStopped) {
    return { changed: false, currentReplicas, totalRunningReplicas, action: 'noop' }
  }
  if (!tokenPlan) {
    throw new Error('缺少设备令牌安装计划，无法创建或扩容弹性部署')
  }

  const cmd = buildBootstrapCommand({
    workspaceId: ctx.workspace.id,
    install: tokenPlan.install,
    foreground: true,
    webPort: cfg.exposeWeb6006 ? AUTODL_WEB_PORT : undefined,
    webToken: webToken || undefined,
    sharedCacheGb: cfg.sharedCacheGb,
  })

  if (!dep || isStopped) {
    const pendingEl = pendingOpsForBackend(state, 'elastic')
    if (pendingEl.length > 0) {
      ctx.log.warn(`上次弹性部署登记未完成（操作 ${pendingEl[0]!.id}），已暂停自动创建，请在控制台核对后清理`)
      return { changed: false, currentReplicas, totalRunningReplicas, action: 'noop' }
    }
    const preset = resolveGpuPreset(cfg.gpuPresetName)
    const uuid = await executeWithCreateIntent({
      ctx,
      state,
      op: { id: `el-${now().toString(36)}`, kind: 'elastic-auto', at: now(), name: depName },
      label: '弹性部署',
      create: () => autodl.createDeployment({
        name: depName,
        replicaNum: desired,
        reuseContainer: cfg.reuseContainer,
        dcList: cfg.dcList.length ? cfg.dcList : [cfg.dataCenter],
        gpuNameSet: cfg.gpuNames,
        gpuNum: cfg.gpuPerContainer,
        cudaFrom: cfg.cudaMin,
        cudaTo: cfg.cudaMax,
        priceTo: Math.round(effectiveMaxPriceYuan(cfg, preset) * 1000),
        imageUuid: cfg.imageUuid,
        cmd,
        service6006PortProtocol: cfg.exposeWeb6006 ? 'http' : undefined,
      }),
      onCreated: (createdUuid) => {
        state.deploymentUuid = createdUuid
        state.templateHash = templateHash
        state.templateRebuildHash = rebuildHash
        state.templateWaitSince = undefined
      },
    })
    ctx.log(`已创建 AutoDL 弹性部署 (${uuid})：${desired} 台 ${cfg.gpuPresetName} @ ${cfg.dcList.join(',') || cfg.dataCenter}`)
    ctx.notify('AutoDL 已开始开机', `弹性部署：${desired} 台 ${cfg.gpuPresetName}（${cfg.dataCenter}），就绪后自动加入队列`)
    return { changed: true, currentReplicas: desired, totalRunningReplicas: desired + extraRunningReplicas, action: 'created' }
  }

  await autodl.setDeploymentReplicas(dep.uuid, desired)
  ctx.log(`AutoDL 弹性部署 (${dep.uuid}) 已扩容：${currentReplicas} → ${desired} 台`)
  ctx.notify('AutoDL 已扩容', `弹性部署：${currentReplicas} → ${desired} 台 ${cfg.gpuPresetName}（${cfg.dataCenter}）`)
  return { changed: true, currentReplicas: desired, totalRunningReplicas: desired + extraRunningReplicas, action: 'scaled-up' }
}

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

export async function executeLaunch(opts: {
  ctx: PluginContext<AutoDLSettings>
  cfg: ParsedConfig
  autodl: AutoDLClientLike
  state: PluginStateData
  params: {
    backend?: string
    gpuPreset?: string
    proDataCenter?: string
    elasticDataCenter?: string
    dataCenter?: string
    count?: number
    [key: string]: unknown
  }
  tokenPlan: TokenPlan
  webToken: string
  now: () => number
}): Promise<{ message: string }> {
  const { ctx, cfg, autodl, state, params, tokenPlan, webToken, now } = opts

  if (state.draining) {
    throw new Error('正在执行全部排空，排空完成前禁止手动开机；请等待排空确认关机后再操作')
  }

  const backend = params.backend === 'elastic' ? 'elastic' : 'pro'
  const pending = pendingOpsForBackend(state, backend)
  if (pending.length > 0) {
    throw new Error(`上次${backend === 'pro' ? ' Pro ' : '弹性'}开机登记未完成（操作 ${pending[0]!.id}），请先在控制台核对并点击「解除开机锁定」后再开机`)
  }

  const count = Math.max(1, Math.min(8, Number.parseInt(String(params.count ?? 1), 10) || 1))
  const rawDc = (backend === 'elastic' ? params.elasticDataCenter : params.proDataCenter)
    || params.dataCenter
    || cfg.dataCenter
  const dc = backend === 'elastic' && rawDc === 'auto' ? 'beijingDC2' : rawDc
  const selectedGpu = (typeof params.gpuPreset === 'string' ? params.gpuPreset.trim() : '') || cfg.gpuPresetName
  const preset = resolveGpuPreset(selectedGpu)

  if (backend === 'pro') {
    const startCommand = buildBootstrapCommand({
      workspaceId: ctx.workspace.id,
      install: tokenPlan.install,
      foreground: false,
      webPort: cfg.exposeWeb6006 ? AUTODL_WEB_PORT : undefined,
      webToken: webToken || undefined,
      sharedCacheGb: cfg.sharedCacheGb,
    })
    const wsShort = ctx.workspace.id.replace(/[^a-zA-Z0-9]/g, '').slice(-6) || 'ws'
    const namePrefix = `${tokenPlan.tokenName || 'autodl'}-${wsShort}-pro-`
    for (let i = 0; i < count; i++) {
      const instanceName = `${namePrefix}${now().toString(36).slice(-4)}-${i + 1}`
      const createOpts = {
        gpuAmount: cfg.gpuPerContainer,
        expandDiskGb: cfg.proExpandDiskGb,
        gpuSpecUuid: preset.proSpec,
        imageUuid: cfg.imageUuid,
        cudaFrom: Math.max(cfg.cudaMin, preset.cudaMin),
        instanceName,
        startCommand,
        ...(dc && dc !== 'auto' ? { dataCenterList: [dc] } : {}),
      }
      const uuid = await executeWithCreateIntent({
        ctx,
        state,
        op: { id: `mpro-${now().toString(36)}-${i + 1}`, kind: 'pro-manual', at: now(), name: instanceName },
        label: '手动 Pro 实例',
        create: () => autodl.createProInstance(createOpts),
        onCreated: (createdUuid) => {
          state.manualProInstances = [...(state.manualProInstances ?? []), createdUuid]
        },
      })
      ctx.log(`手动开启 Pro 实例：${uuid} (${preset.name} / ${preset.proSpec} @ ${dc})`)
    }
  }
  else {
    const cmd = buildBootstrapCommand({
      workspaceId: ctx.workspace.id,
      install: tokenPlan.install,
      foreground: true,
      webPort: cfg.exposeWeb6006 ? AUTODL_WEB_PORT : undefined,
      webToken: webToken || undefined,
      sharedCacheGb: cfg.sharedCacheGb,
    })
    const wsShort = ctx.workspace.id.replace(/[^a-zA-Z0-9]/g, '').slice(-6) || 'ws'
    const tag = preset.proSpec.replace(/[^a-zA-Z0-9-]/g, '').slice(0, 12)
    const depName = `danio-${tokenPlan.tokenName || 'autodl'}-${wsShort}-${tag}-${now().toString(36).slice(-4)}`
    const uuid = await executeWithCreateIntent({
      ctx,
      state,
      op: { id: `mel-${now().toString(36)}`, kind: 'elastic-manual', at: now(), name: depName },
      label: '手动弹性部署',
      create: () => autodl.createDeployment({
        name: depName,
        replicaNum: count,
        reuseContainer: cfg.reuseContainer,
        dcList: [dc],
        gpuNameSet: preset.elasticNames,
        gpuNum: cfg.gpuPerContainer,
        cudaFrom: Math.max(cfg.cudaMin, preset.cudaMin),
        cudaTo: cfg.cudaMax,
        priceTo: Math.round(effectiveMaxPriceYuan(cfg, preset) * 1000),
        imageUuid: cfg.imageUuid,
        cmd,
        service6006PortProtocol: cfg.exposeWeb6006 ? 'http' : undefined,
      }),
      onCreated: (createdUuid) => {
        state.extraDeployments = [...(state.extraDeployments ?? []), createdUuid]
      },
    })
    ctx.log(`手动创建弹性部署：${uuid} (${count} 台 ${preset.name} @ ${dc})`)
  }

  return {
    message: `已提交开机：${count} 台 ${preset.name}（${backend === 'pro' ? 'Pro' : '弹性'} · ${formatRegion(dc)}）`,
  }
}

export async function executeDrainAll(opts: {
  ctx: PluginContext<AutoDLSettings>
  cfg: ParsedConfig
  autodl: AutoDLClientLike
  state: PluginStateData
  queue: QueueSnapshot
  devices: ManagedDevices
  pendingPacks: PendingFramePacks
  ownedTokens: string[]
  now: () => number
}): Promise<{ message: string, forceBalance?: boolean }> {
  const { ctx, cfg, autodl, state, queue, devices, pendingPacks, ownedTokens, now } = opts

  // Pause schedule when draining under a fixed manual target so next tick won't reboot after drain completes.
  const pauseManualTarget = cfg.mode === 'manual' && cfg.replicas > 0
  const nowMs = now()

  const check = await verifyStopSafe({
    ctx,
    tokenIds: ownedTokens,
    devices,
    pendingPacks,
    queue,
    targets: devices.online,
    forbidAnyBusy: true,
  })
  if (!check.safe) {
    state.draining = true
    state.drainStartedAt ??= nowMs
    if (pauseManualTarget) state.paused = true
    await saveState(ctx, state)
    const message = check.reason === 'uploads-incomplete'
      ? '无法确认全部任务的帧包上传状态，已进入排空状态，待核验后自动关机'
      : check.reason === 'uploads-pending' || check.reason === 'busy'
        ? `已暂停接新镜头；待 ${devices.busy.length} 台渲染完成且 ${pendingPacks.count} 个帧包传完后将自动关机`
        : check.reason === 'pause-failed'
          ? '部分设备暂停接单失败，已进入排空状态，待确认安全后自动关机'
          : '设备刚接到新镜头或暂停尚未生效，已进入排空状态，待确认空闲后自动关机'
    return { message }
  }

  let inventory: CloudInventory
  try {
    inventory = await fetchCloudInventory(autodl, state, { pro: true, elastic: true, failSoft: false })
  }
  catch (err) {
    state.draining = true
    state.drainStartedAt ??= nowMs
    if (pauseManualTarget) state.paused = true
    await saveState(ctx, state)
    const msg = err instanceof Error ? err.message : String(err)
    ctx.log.error(`全部排空读取云端实例清单失败：${msg}`)
    return {
      message: `状态未知：无法读取 AutoDL 实例清单（${msg}），已保留排空状态请稍后重试或前往控制台核对`,
    }
  }

  // Persist draining (and pause for fixed manual targets) BEFORE sending the very first
  // cloud stop call so a mid-loop error never leaves stopped instances unprotected from reboot.
  state.draining = true
  state.drainStartedAt ??= nowMs
  state.drainSentAt = { ...(state.drainSentAt ?? {}) }
  if (pauseManualTarget) {
    state.paused = true
  }
  await saveState(ctx, state)

  const { sentCount, skippedCooldown } = await executeDrainTargets({
    ctx,
    autodl,
    state,
    inventory,
    nowMs,
  })

  if (inventory.allMissingIds.length > 0) {
    return {
      message: `状态未知：${inventory.allMissingIds.length} 项已登记资源未出现在云端清单（${inventory.allMissingIds.join('、')}），已保留排空状态请前往控制台核对`,
      forceBalance: true,
    }
  }

  if (inventory.unknownPro.length > 0 || inventory.uncertainDepIds.length > 0) {
    const unknownIds = [...inventory.unknownPro.map(i => i.uuid), ...inventory.uncertainDepIds]
    return {
      message: `状态未知：${unknownIds.length} 项已登记资源状态不明（${unknownIds.join('、')}），已保留排空状态请前往控制台核对`,
      forceBalance: true,
    }
  }

  if (sentCount > 0) {
    // Keep draining=true until a subsequent cloud listing confirms instances are actually stopped.
    return {
      message: `已向 ${sentCount} 台实例提交关机指令，等待云端确认停止${state.paused ? '（已同时暂停自动调度）' : ''}`,
      forceBalance: true,
    }
  }

  if (skippedCooldown > 0) {
    return {
      message: '已发送关机指令，正在冷却等待云端确认停止（无需重复点击）',
      forceBalance: true,
    }
  }

  state.draining = false
  state.drainStartedAt = undefined
  state.drainSentAt = undefined
  state.pluginPausedDeviceIds = undefined
  await saveState(ctx, state)
  return {
    message: '当前没有运行中的实例',
    forceBalance: true,
  }
}

export async function executeStopInstance(opts: {
  ctx: PluginContext<AutoDLSettings>
  autodl: AutoDLClientLike
  state: PluginStateData
  params: { kind?: string, uuid?: string, deploymentUuid?: string }
}): Promise<{ message: string }> {
  const { ctx, autodl, state, params } = opts
  const uuid = String(params.uuid ?? '').trim()
  if (!uuid) throw new Error('缺少实例 UUID')

  if (params.kind === 'elastic') {
    const trackedDeps = new Set([
      ...(state.deploymentUuid ? [state.deploymentUuid] : []),
      ...(Array.isArray(state.extraDeployments) ? state.extraDeployments : []),
    ])
    const depId = String(params.deploymentUuid ?? '').trim()
    if (depId) {
      if (!trackedDeps.has(depId)) {
        throw new Error(`弹性部署 ${depId} 不在本工作区登记清单中，拒绝操作`)
      }
    }
    else if (typeof autodl.listDeploymentContainers === 'function') {
      let owned = false
      for (const d of trackedDeps) {
        const list = await autodl.listDeploymentContainers(d).catch(() => [])
        if (list.some(c => c.uuid === uuid)) {
          owned = true
          break
        }
      }
      if (!owned) {
        throw new Error(`弹性容器 ${uuid} 不在本工作区登记清单中，拒绝操作`)
      }
    }
    else {
      throw new Error(`无法核验弹性容器 ${uuid} 的工作区归属，拒绝操作`)
    }
    await autodl.stopDeploymentContainer(uuid, { decreaseReplica: true })
    ctx.log(`已手动停止弹性容器：${uuid}`)
  }
  else {
    const known = new Set([...(state.proInstances ?? []), ...(state.manualProInstances ?? [])])
    if (!known.has(uuid)) {
      throw new Error(`Pro 实例 ${uuid} 不在本工作区登记清单中，拒绝操作`)
    }
    await autodl.powerOffProInstance(uuid)
    ctx.log(`已手动发送 Pro 实例关机指令：${uuid}`)
  }

  return { message: `已发送关机指令：${uuid.slice(0, 12)}` }
}

export async function executeReleaseInstance(opts: {
  ctx: PluginContext<AutoDLSettings>
  autodl: AutoDLClientLike
  state: PluginStateData
  params: { uuid?: string }
}): Promise<{ message: string }> {
  const { ctx, autodl, state, params } = opts
  const uuid = String(params.uuid ?? '').trim()
  if (!uuid) throw new Error('缺少实例 UUID')
  const known = new Set([...(state.proInstances ?? []), ...(state.manualProInstances ?? [])])
  if (!known.has(uuid)) {
    throw new Error(`Pro 实例 ${uuid} 不在本工作区登记清单中，拒绝释放`)
  }
  await autodl.releaseProInstance(uuid)
  if (Array.isArray(state.proInstances)) {
    state.proInstances = state.proInstances.filter(id => id !== uuid)
  }
  if (Array.isArray(state.manualProInstances)) {
    state.manualProInstances = state.manualProInstances.filter(id => id !== uuid)
  }
  pruneTrackedTokensIfEmpty(state)
  await saveState(ctx, state)
  ctx.log(`已手动释放 Pro 实例：${uuid}`)
  return { message: `已释放实例：${uuid.slice(0, 12)}` }
}

export async function executePruneMissing(opts: {
  ctx: PluginContext<AutoDLSettings>
  autodl: AutoDLClientLike
  state: PluginStateData
  confirmedUuids: string[]
}): Promise<{ message: string, aborted?: boolean }> {
  const { ctx, autodl, state, confirmedUuids } = opts
  const normalizedConfirmed = [...new Set(confirmedUuids.map(id => String(id ?? '').trim()).filter(Boolean))]
  if (normalizedConfirmed.length === 0) {
    return {
      aborted: true,
      message: '缺少已确认的失联 UUID 参数，已中止清理并刷新页面，请重新核对确认',
    }
  }

  const inventory = await fetchCloudInventory(autodl, state, { pro: true, elastic: true, failSoft: false })
  const currentMissing = inventory.allMissingIds
  const confirmedSet = new Set(normalizedConfirmed)
  const sameSet = normalizedConfirmed.length === currentMissing.length && currentMissing.every(id => confirmedSet.has(id))

  if (currentMissing.length > 0 && !sameSet) {
    return {
      aborted: true,
      message: `失联清单已变化（当前：${currentMissing.join('、')}），已中止清理并刷新页面，请重新核对确认`,
    }
  }

  const missingProSet = new Set(inventory.missingPro)
  const missingDepSet = new Set(inventory.missingDeps)

  const beforePro = state.proInstances ?? []
  const beforeManual = state.manualProInstances ?? []
  const removedPro = beforePro.filter(id => confirmedSet.has(id) && missingProSet.has(id))
  const removedManual = beforeManual.filter(id => confirmedSet.has(id) && missingProSet.has(id))
  let removedCount = new Set([...removedPro, ...removedManual]).size

  state.proInstances = beforePro.filter(id => !(confirmedSet.has(id) && missingProSet.has(id)))
  state.manualProInstances = beforeManual.filter(id => !(confirmedSet.has(id) && missingProSet.has(id)))
  if (state.deploymentUuid && confirmedSet.has(state.deploymentUuid) && missingDepSet.has(state.deploymentUuid)) {
    state.deploymentUuid = undefined
    removedCount++
  }
  if (Array.isArray(state.extraDeployments)) {
    const beforeExtras = state.extraDeployments
    state.extraDeployments = beforeExtras.filter(id => !(confirmedSet.has(id) && missingDepSet.has(id)))
    removedCount += beforeExtras.length - state.extraDeployments.length
  }

  if (removedCount > 0) {
    pruneTrackedTokensIfEmpty(state)
    await saveState(ctx, state)
    ctx.log(`已手动清理 ${removedCount} 条确认失联登记`)
  }
  return {
    message: removedCount > 0
      ? `已清理 ${removedCount} 条失联登记`
      : '所有已登记资源均存在于云端清单中',
  }
}

export async function executeUnlockPending(opts: {
  ctx: PluginContext<AutoDLSettings>
  state: PluginStateData
  confirmedOpIds: string[]
}): Promise<{ message: string, aborted?: boolean }> {
  const { ctx, state, confirmedOpIds } = opts
  const normalizedConfirmed = [...new Set(confirmedOpIds.map(id => String(id ?? '').trim()).filter(Boolean))]
  if (normalizedConfirmed.length === 0) {
    return {
      aborted: true,
      message: '缺少已确认的操作 ID 参数，已中止解锁并刷新页面，请重新核对确认',
    }
  }

  const currentOps = listPendingOps(state)
  const currentIds = currentOps.map(op => op.id)
  const confirmedSet = new Set(normalizedConfirmed)
  const sameSet = normalizedConfirmed.length === currentIds.length && currentIds.every(id => confirmedSet.has(id))

  if (currentIds.length > 0 && !sameSet) {
    return {
      aborted: true,
      message: `待核对开机锁定清单已变化（当前：${currentIds.join('、')}），已中止解锁并刷新页面，请重新核对确认`,
    }
  }

  const removed = removePendingOpsById(state, confirmedSet)
  if (removed > 0) {
    pruneTrackedTokensIfEmpty(state)
    await saveState(ctx, state)
    ctx.log(`已手动解除 ${removed} 项确认的开机锁定（${normalizedConfirmed.join('、')}）`)
  }
  return {
    message: removed > 0
      ? `已解除 ${removed} 项开机锁定`
      : '当前没有待核对的开机锁定',
  }
}

export async function executeCleanupOfflineDevices(opts: {
  ctx: PluginContext<AutoDLSettings>
  state: PluginStateData
  devices: ManagedDevices
  pendingPacks: PendingFramePacks
  confirmedDeviceIds: string[]
  inventory?: CloudInventory
}): Promise<{ message: string, removed: number, skipped: number, failed: number }> {
  const { ctx, state, devices, pendingPacks, confirmedDeviceIds, inventory } = opts
  if (state.draining) {
    throw new Error('正在执行全部排空，排空完成前暂不清理离线设备')
  }
  const normalized = [...new Set(confirmedDeviceIds.map(id => String(id ?? '').trim()).filter(Boolean))]
  if (normalized.length === 0) {
    throw new Error('缺少待清理设备的确认清单，请刷新页面后重试')
  }
  if (pendingPacks.incomplete) {
    throw new Error('无法确认全部任务的帧包上传状态，暂缓清理离线设备')
  }
  if (pendingPacks.count > 0) {
    throw new Error(`仍有 ${pendingPacks.count} 个帧包待上传，请等待上传完成后再清理离线设备`)
  }

  const byId = new Map(devices.all.map(d => [d.id, d]))
  let removed = 0
  let skipped = 0
  let failed = 0
  const removedIds = new Set<string>()
  const removedNames: string[] = []

  for (const id of normalized) {
    const dev = byId.get(id)
    if (!dev) {
      skipped++
      continue
    }
    if (dev.online || dev.working) {
      skipped++
      continue
    }
    if (inventory && isDeviceBackedByRunningCloud(dev, inventory)) {
      skipped++
      ctx.log.warn(`跳过清理离线设备 ${dev.name || dev.id}：对应 AutoDL 实例仍在运行中，避免移除后变成 401 僵尸容器`)
      continue
    }
    try {
      await ctx.api.delete(`/api/v1/devices/${encodeURIComponent(dev.id)}`)
      removed++
      removedIds.add(dev.id)
      removedNames.push(dev.name || dev.id)
    }
    catch (err) {
      failed++
      ctx.log.warn(`移除离线 AutoDL 设备 ${dev.name || dev.id} 失败：${err instanceof Error ? err.message : String(err)}`)
    }
  }

  if (removedIds.size > 0 && Array.isArray(state.pluginPausedDeviceIds)) {
    const nextPaused = state.pluginPausedDeviceIds.filter(id => !removedIds.has(id))
    state.pluginPausedDeviceIds = nextPaused.length > 0 ? nextPaused : undefined
    await saveState(ctx, state)
  }

  if (removed > 0) {
    ctx.log(`已清理 ${removed} 台离线 AutoDL 设备（${removedNames.join('、')}）`)
  }

  const parts: string[] = []
  if (removed > 0) parts.push(`已清理 ${removed} 台离线 AutoDL 设备`)
  if (skipped > 0) parts.push(`跳过 ${skipped} 台（已重新上线或已移除）`)
  if (failed > 0) parts.push(`${failed} 台移除失败`)
  return {
    message: parts.length > 0 ? parts.join('，') : '当前没有可清理的离线 AutoDL 设备',
    removed,
    skipped,
    failed,
  }
}

export interface MatchedCloudTarget {
  kind: 'elastic' | 'pro'
  uuid: string
  deploymentUuid?: string
  label: string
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
 * Per-machine tail idle scale-down while other machines finish the last chunks of an active job.
 * Only activates when queue.pendingWork === 0 (zero claimable pending/stale/queued work remains),
 * tracks per-device idle duration against cfg.idleShutdownMinutes, pauses and verifies ONLY the
 * specific idle device (never touching busy workers), and stops its unambiguously matched cloud
 * container (elastic with decreaseReplica=true) or Pro instance.
 */
export async function executeTailIdleShutdown(opts: {
  ctx: PluginContext<AutoDLSettings>
  cfg: ParsedConfig
  autodl: AutoDLClientLike
  state: PluginStateData
  inventory: CloudInventory
  devices: ManagedDevices
  pendingPacks: PendingFramePacks
  queue: QueueSnapshot
  ownedTokens: string[]
  now: () => number
}): Promise<{ stopped: number, pendingConfirm: number }> {
  const { ctx, cfg, autodl, state, inventory, devices, pendingPacks, queue, ownedTokens, now } = opts
  const nowMs = now()

  if (!cfg.autoScaleDown || cfg.mode !== 'auto' || state.draining || state.paused || queue.pendingWork !== 0) {
    if (state.deviceIdleSince && Object.keys(state.deviceIdleSince).length > 0) {
      state.deviceIdleSince = undefined
    }
    return { stopped: 0, pendingConfirm: 0 }
  }

  const prevIdle = state.deviceIdleSince ?? {}
  const nextIdle: Record<string, number> = {}
  const matchedTargets = new Map<string, MatchedCloudTarget>()
  for (const d of devices.onlineIdle) {
    const target = matchDeviceToCloudTarget(d, inventory, devices.busy)
    if (!target) continue
    matchedTargets.set(d.id, target)
    nextIdle[d.id] = prevIdle[d.id] ?? nowMs
  }
  state.deviceIdleSince = Object.keys(nextIdle).length > 0 ? nextIdle : undefined

  const thresholdMs = cfg.idleShutdownMinutes * 60_000
  const stoppedCloudUuids = new Set<string>()
  let stopped = 0
  let pendingConfirm = 0

  for (const d of devices.onlineIdle) {
    const since = nextIdle[d.id]
    const target = matchedTargets.get(d.id)
    if (!target || since === undefined || (nowMs - since) < thresholdMs) continue
    if (stoppedCloudUuids.has(target.uuid)) continue

    const lastSent = state.drainSentAt?.[target.uuid]
    if (lastSent && (nowMs - lastSent) < DRAIN_RETRY_COOLDOWN_MS) continue

    const check = await verifyStopSafe({
      ctx,
      tokenIds: ownedTokens,
      devices,
      pendingPacks,
      queue,
      targets: [d],
      forbidAnyBusy: false,
      onPausedByPlugin: id => recordPluginPaused(state, id),
    })
    if (!check.safe) {
      pendingConfirm++
      continue
    }

    try {
      if (target.kind === 'elastic') {
        await autodl.stopDeploymentContainer(target.uuid, { decreaseReplica: true })
        ctx.log(`单机空闲满 ${cfg.idleShutdownMinutes} 分钟，已精确停止空闲弹性容器 ${target.label}（设备 ${d.name}，副本数 -1）`)
      }
      else {
        await autodl.powerOffProInstance(target.uuid)
        ctx.log(`单机空闲满 ${cfg.idleShutdownMinutes} 分钟，已精确关闭空闲 Pro 实例 ${target.label}（设备 ${d.name}）`)
      }
      stoppedCloudUuids.add(target.uuid)
      const nextSentAt: Record<string, number> = {}
      for (const [k, ts] of Object.entries(state.drainSentAt ?? {})) {
        if ((nowMs - ts) < DRAIN_RETRY_COOLDOWN_MS * 10) nextSentAt[k] = ts
      }
      nextSentAt[target.uuid] = nowMs
      state.drainSentAt = nextSentAt
      delete nextIdle[d.id]
      state.deviceIdleSince = Object.keys(nextIdle).length > 0 ? nextIdle : undefined
      if (Array.isArray(state.pluginPausedDeviceIds)) {
        const remaining = state.pluginPausedDeviceIds.filter(id => id !== d.id)
        state.pluginPausedDeviceIds = remaining.length > 0 ? remaining : undefined
      }
      await saveState(ctx, state)
      stopped++
    }
    catch (err) {
      ctx.log.warn(`单机空闲缩容停止 ${target.label} 失败：${err instanceof Error ? err.message : String(err)}`)
    }
  }

  if (stopped > 0) {
    ctx.notify('AutoDL 已单机缩容', `队列无待领新段，已精确关闭 ${stopped} 台空闲满 ${cfg.idleShutdownMinutes} 分钟的机器，仍在渲染的机器不受影响`)
  }
  return { stopped, pendingConfirm }
}

const BLACKLIST_FAIL_THRESHOLD = 3
const BLACKLIST_STUCK_BOOT_MS = 4 * 60_000
const UNJOINED_STUCK_MS = 8 * 60_000
const RAPID_CRASH_WINDOW_MS = 30 * 60_000
const RAPID_CRASH_MAX_LIFETIME_MS = 3 * 60_000
const BLACKLIST_RATE_WINDOW_MS = 30 * 60_000
const BLACKLIST_RATE_MAX = 3
const BLACKLIST_TTL_MS = 24 * 60 * 60_000
const CRASH_CONTAINER_STATUSES = new Set(['error', 'failed', 'abnormal', 'exited', 'crashloopbackoff'])
const BOOT_CONTAINER_STATUSES = new Set(['starting', 'creating', 'pulling', 'scheduling'])

function parseIsoMs(raw?: string): number | null {
  if (!raw || typeof raw !== 'string') return null
  const ms = Date.parse(raw)
  return Number.isFinite(ms) ? ms : null
}

function extractElasticHostKey(c: AutoDLContainer): string {
  const mid = typeof c.machine_id === 'string' ? c.machine_id.trim().toLowerCase() : ''
  if (mid) return `host:${mid}`
  const m = String(c.uuid ?? '').trim().toLowerCase().match(/^[a-z0-9]+-([a-z0-9]{6,})-[a-z0-9]+/)
  if (m?.[1]) return `host:${m[1]}`
  return String(c.uuid ?? '').trim()
}

function isRapidCrashShutdown(c: AutoDLContainer, nowMs: number): boolean {
  const s = String(c.status ?? '').toLowerCase()
  if (s !== 'shutdown' && s !== 'stopped' && s !== 'exited') return false
  if (c.power_off_by_user === true) return false
  const reason = String(c.stop_reason ?? c.stopped_reason ?? '').toLowerCase()
  if (!reason || !/(?:error|oom|fail)/.test(reason)) return false
  const stoppedMs = parseIsoMs(c.stopped_at) ?? parseIsoMs(c.created_at)
  if (stoppedMs !== null && (nowMs - stoppedMs) > RAPID_CRASH_WINDOW_MS) return false
  const startedMs = parseIsoMs(c.started_at)
  if (startedMs !== null && stoppedMs !== null && (stoppedMs - startedMs) > RAPID_CRASH_MAX_LIFETIME_MS) {
    return false
  }
  return true
}

function pruneBlacklistedMap(raw: Record<string, number> | undefined, nowMs: number): Record<string, number> {
  const out: Record<string, number> = {}
  for (const [k, ts] of Object.entries(raw ?? {})) {
    if (typeof ts === 'number' && Number.isFinite(ts) && (nowMs - ts) < BLACKLIST_TTL_MS) {
      out[k] = ts
    }
  }
  return out
}

/**
 * Manually blacklist the physical host of an elastic container for 24 hours
 * and destroy the container with no_cache=true (keeping replica_num intact so
 * ReplicaSet spins up a replacement on a healthy host).
 */
export async function executeBlacklistContainer(opts: {
  ctx: PluginContext<AutoDLSettings>
  autodl: AutoDLClientLike
  state: PluginStateData
  params: { uuid?: string, deploymentUuid?: string, comment?: string }
  now: () => number
}): Promise<{ message: string }> {
  const { ctx, autodl, state, params, now } = opts
  const uuid = String(params.uuid ?? '').trim()
  if (!uuid) throw new Error('缺少容器 UUID')
  if (typeof autodl.blacklistDeploymentContainer !== 'function') {
    throw new Error('当前 AutoDL 客户端不支持拉黑宿主机接口')
  }
  const nowMs = now()
  const comment = (params.comment || '用户手动拉黑异常容器所在宿主机（24 小时）').trim()
  await autodl.blacklistDeploymentContainer(uuid, comment)
  let stopNote = ''
  try {
    await autodl.stopDeploymentContainer(uuid, { decreaseReplica: false, noCache: true })
  }
  catch (err) {
    stopNote = `（容器已停止或销毁时返回：${err instanceof Error ? err.message : String(err)}）`
  }

  const nextBlacklisted = pruneBlacklistedMap(state.blacklistedContainers, nowMs)
  nextBlacklisted[uuid] = nowMs
  const hostKey = extractElasticHostKey({ uuid })
  if (hostKey && hostKey !== uuid) nextBlacklisted[hostKey] = nowMs
  state.blacklistedContainers = nextBlacklisted
  if (state.containerFailCounts?.[uuid]) {
    const nextCounts = { ...state.containerFailCounts }
    delete nextCounts[uuid]
    state.containerFailCounts = Object.keys(nextCounts).length > 0 ? nextCounts : undefined
  }
  await saveState(ctx, state)
  ctx.log(`已拉黑弹性容器 ${uuid} 所在宿主机 24 小时并销毁重建（no_cache=true）${stopNote}`)
  return {
    message: `已拉黑容器 ${uuid.slice(0, 12)} 所在宿主机 24 小时并销毁换机（不入复用缓存）`,
  }
}

/**
 * Automatically detect unhealthy/crash-looping, stuck-boot, rapid exited_error hosts,
 * and stuck-unjoined elastic containers:
 *   1. Active error/failed/crashloop or stuck-boot (>= 4 min + 3 checks) -> blacklist host 24h + stop(no_cache=true).
 *   2. Rapid shutdown+exited_error (>= 3 distinct crashed containers within 30 min on the same physical host
 *      with 0 healthy running containers on that host) -> blacklist host 24h via latest crashed container UUID.
 *   3. Stuck-unjoined running container (running >= 8 min + 3 checks, never appeared in danio devices.all,
 *      while >= 1 other device is online) -> destroy & replace (decreaseReplica=false, no_cache=true) WITHOUT blacklisting host.
 * Includes two circuit breakers to prevent acting during global network/host/image outages:
 *   - Aborts if >= 50% of active containers (or >= 50% of observed hosts) are unhealthy simultaneously.
 *   - Caps automatic blacklists/replacements to at most 3 per rolling 30 minutes.
 */
export async function executeAutoBlacklistUnhealthy(opts: {
  ctx: PluginContext<AutoDLSettings>
  cfg: ParsedConfig
  autodl: AutoDLClientLike
  state: PluginStateData
  inventory: CloudInventory
  devices?: ManagedDevices
  now: () => number
}): Promise<{ blacklisted: number, replaced?: number, circuitBroken?: boolean }> {
  const { ctx, cfg, autodl, state, inventory, devices, now } = opts
  const nowMs = now()
  const blacklisted = pruneBlacklistedMap(state.blacklistedContainers, nowMs)
  state.blacklistedContainers = Object.keys(blacklisted).length > 0 ? blacklisted : undefined

  if (!cfg.autoBlacklistUnhealthy || state.draining || state.paused || typeof autodl.blacklistDeploymentContainer !== 'function') {
    return { blacklisted: 0, replaced: 0 }
  }

  const activeContainers: Array<{ container: AutoDLContainer, uuid: string, status: string, hostKey: string, depLabel: string }> = []
  const runningHostKeys = new Set<string>()
  const allHostKeys = new Set<string>()
  const rapidCrashByHost = new Map<string, {
    uuids: Set<string>
    latestUuid: string
    latestAt: number
    depLabel: string
    reason: string
    machineLabel: string
  }>()

  for (const dep of inventory.managedDeps) {
    const depLabel = dep.name || dep.uuid.slice(0, 8)
    const list = inventory.elasticContainersByDep[dep.uuid] ?? []
    for (const c of list) {
      if (!c.uuid) continue
      const s = String(c.status ?? '').toLowerCase()
      const hostKey = extractElasticHostKey(c)
      allHostKeys.add(hostKey)
      if (s === 'running') {
        runningHostKeys.add(hostKey)
      }
      if (isRapidCrashShutdown(c, nowMs)) {
        const at = parseIsoMs(c.stopped_at) ?? parseIsoMs(c.created_at) ?? nowMs
        const prev = rapidCrashByHost.get(hostKey)
        const machineLabel = c.info?.machine_alias || c.machine_id || hostKey
        if (!prev) {
          rapidCrashByHost.set(hostKey, {
            uuids: new Set([c.uuid]),
            latestUuid: c.uuid,
            latestAt: at,
            depLabel,
            reason: String(c.stop_reason ?? c.stopped_reason ?? 'exited_error'),
            machineLabel,
          })
        }
        else {
          prev.uuids.add(c.uuid)
          if (at >= prev.latestAt) {
            prev.latestAt = at
            prev.latestUuid = c.uuid
            prev.reason = String(c.stop_reason ?? c.stopped_reason ?? prev.reason)
          }
        }
      }
      if (s === 'stopped' || s === 'released' || s === 'shutdown' || s === 'stopping' || s === 'shutting_down') continue
      activeContainers.push({ container: c, uuid: c.uuid, status: s, hostKey, depLabel })
    }
  }

  const prevCounts = state.containerFailCounts ?? {}
  const nextCounts: Record<string, ContainerFailTrack> = {}
  const seenUuids = new Set<string>()
  const dueBlacklist: Array<{ uuid: string, dedupeKey: string, depLabel: string, shouldStop: boolean, track: ContainerFailTrack }> = []
  const dueUnjoinedReplace: Array<{ uuid: string, depLabel: string, track: ContainerFailTrack }> = []
  let unhealthyActiveCount = 0
  const canCheckUnjoined = Boolean(devices && devices.online.length > 0)

  for (const item of activeContainers) {
    const { container: c, uuid, status, hostKey, depLabel } = item
    seenUuids.add(uuid)
    const prev = prevCounts[uuid]

    if (status === 'running') {
      if (canCheckUnjoined && devices) {
        const matchedAny = devices.all.some(d => deviceMatchesCloudId(d, uuid))
        if (!matchedAny) {
          const startedAtMs = parseIsoMs(c.started_at) ?? parseIsoMs(c.created_at)
          const firstAt = prev?.firstAt ?? startedAtMs ?? nowMs
          const stuckUnjoined = (nowMs - firstAt) >= UNJOINED_STUCK_MS
          const track: ContainerFailTrack = {
            count: stuckUnjoined ? (prev?.count ?? 0) + 1 : (prev?.count ?? 0),
            firstAt,
            lastAt: nowMs,
            reason: stuckUnjoined ? 'unjoined-stuck' : 'joining',
          }
          nextCounts[uuid] = track
          if (track.count > 0) unhealthyActiveCount++
          if (track.count >= BLACKLIST_FAIL_THRESHOLD && !blacklisted[uuid]) {
            dueUnjoinedReplace.push({ uuid, depLabel, track })
          }
        }
      }
      continue
    }

    if (CRASH_CONTAINER_STATUSES.has(status)) {
      const track: ContainerFailTrack = {
        count: (prev?.count ?? 0) + 1,
        firstAt: prev?.firstAt ?? nowMs,
        lastAt: nowMs,
        reason: status,
      }
      nextCounts[uuid] = track
      unhealthyActiveCount++
      if (track.count >= BLACKLIST_FAIL_THRESHOLD && !blacklisted[uuid] && !blacklisted[hostKey]) {
        dueBlacklist.push({ uuid, dedupeKey: uuid, depLabel, shouldStop: true, track })
      }
      continue
    }

    if (BOOT_CONTAINER_STATUSES.has(status)) {
      const firstAt = prev?.firstAt ?? nowMs
      const stuck = (nowMs - firstAt) >= BLACKLIST_STUCK_BOOT_MS
      const track: ContainerFailTrack = {
        count: stuck ? (prev?.count ?? 0) + 1 : (prev?.count ?? 0),
        firstAt,
        lastAt: nowMs,
        reason: stuck ? `stuck:${status}` : (prev?.reason || status),
      }
      nextCounts[uuid] = track
      if (track.count > 0) unhealthyActiveCount++
      if (track.count >= BLACKLIST_FAIL_THRESHOLD && !blacklisted[uuid] && !blacklisted[hostKey]) {
        dueBlacklist.push({ uuid, dedupeKey: uuid, depLabel, shouldStop: true, track })
      }
    }
  }

  // Evaluate rapid exited_error crash-loop hosts (only hosts with 0 currently running containers).
  const dueRapidHosts: Array<{ uuid: string, dedupeKey: string, depLabel: string, machineLabel: string, count: number, reason: string }> = []
  let crashingHostCount = 0
  for (const [hostKey, info] of rapidCrashByHost.entries()) {
    if (runningHostKeys.has(hostKey)) continue
    crashingHostCount++
    if (info.uuids.size >= BLACKLIST_FAIL_THRESHOLD && !blacklisted[hostKey] && !blacklisted[info.latestUuid]) {
      dueRapidHosts.push({
        uuid: info.latestUuid,
        dedupeKey: hostKey,
        depLabel: info.depLabel,
        machineLabel: info.machineLabel,
        count: info.uuids.size,
        reason: info.reason,
      })
    }
  }

  // Keep recently unseen crash-loop counters for 10 min in case of brief API flicker.
  for (const [uuid, prev] of Object.entries(prevCounts)) {
    if (!seenUuids.has(uuid) && (nowMs - prev.lastAt) < 10 * 60_000 && !blacklisted[uuid]) {
      nextCounts[uuid] = prev
    }
  }
  state.containerFailCounts = Object.keys(nextCounts).length > 0 ? nextCounts : undefined

  if (dueBlacklist.length === 0 && dueRapidHosts.length === 0 && dueUnjoinedReplace.length === 0) {
    return { blacklisted: 0, replaced: 0 }
  }

  // Circuit breaker 1: widespread simultaneous failures indicate network/host/image outage, not a single bad node.
  const activeCircuitBroken = activeContainers.length >= 3 && unhealthyActiveCount * 2 >= activeContainers.length
  const hostCircuitBroken = allHostKeys.size >= 3 && crashingHostCount * 2 >= allHostKeys.size
  if (activeCircuitBroken && dueRapidHosts.length === 0) {
    ctx.log.warn(`检测到 ${unhealthyActiveCount}/${activeContainers.length} 台弹性容器同时异常，疑似网络、主机或镜像问题，已触发熔断暂不自动拉黑宿主机`)
    return { blacklisted: 0, replaced: 0, circuitBroken: true }
  }
  if (hostCircuitBroken && dueBlacklist.length === 0 && dueUnjoinedReplace.length === 0) {
    ctx.log.warn(`检测到 ${crashingHostCount}/${allHostKeys.size} 台宿主机同时出现启动异常退出，已触发熔断暂不自动拉黑`)
    return { blacklisted: 0, replaced: 0, circuitBroken: true }
  }

  let recentCount = Object.values(blacklisted).filter(ts => (nowMs - ts) < BLACKLIST_RATE_WINDOW_MS).length
  let blacklistedNow = 0
  let replacedNow = 0

  if (!activeCircuitBroken) {
    for (const item of dueBlacklist) {
      if (recentCount >= BLACKLIST_RATE_MAX) {
        ctx.log.warn(`最近 30 分钟已自动处理 ${recentCount} 台异常实例/宿主机，达到安全上限，暂停继续自动拉黑`)
        break
      }
      try {
        const comment = `danio AutoDL 插件检测到容器 ${item.uuid.slice(0, 12)} 连续异常 ${item.track.count} 次 (${item.track.reason})，拉黑宿主机 24 小时`
        await autodl.blacklistDeploymentContainer(item.uuid, comment)
        if (item.shouldStop) {
          try {
            await autodl.stopDeploymentContainer(item.uuid, { decreaseReplica: false, noCache: true })
          }
          catch (stopErr) {
            ctx.log.warn(`拉黑宿主机后销毁异常容器 ${item.uuid} 失败（可能已停止）：${stopErr instanceof Error ? stopErr.message : String(stopErr)}`)
          }
        }
        blacklisted[item.dedupeKey] = nowMs
        state.blacklistedContainers = { ...blacklisted }
        delete nextCounts[item.uuid]
        state.containerFailCounts = Object.keys(nextCounts).length > 0 ? nextCounts : undefined
        await saveState(ctx, state)
        ctx.log(`容器 ${item.depLabel} / ${item.uuid} 连续异常 ${item.track.count} 次（${item.track.reason}），已自动拉黑其宿主机 24 小时并以 no_cache 换机重建`)
        recentCount++
        blacklistedNow++
      }
      catch (err) {
        ctx.log.warn(`自动拉黑异常容器 ${item.uuid} 所在宿主机失败：${err instanceof Error ? err.message : String(err)}`)
      }
    }
  }

  if (!hostCircuitBroken) {
    for (const item of dueRapidHosts) {
      if (recentCount >= BLACKLIST_RATE_MAX) {
        ctx.log.warn(`最近 30 分钟已自动处理 ${recentCount} 台异常实例/宿主机，达到安全上限，暂停继续自动拉黑`)
        break
      }
      try {
        const comment = `danio AutoDL 插件检测到宿主机 ${item.machineLabel} 在 30 分钟内连续异常退出 ${item.count} 次 (${item.reason})，拉黑 24 小时`
        await autodl.blacklistDeploymentContainer(item.uuid, comment)
        blacklisted[item.dedupeKey] = nowMs
        state.blacklistedContainers = { ...blacklisted }
        await saveState(ctx, state)
        ctx.log(`宿主机 ${item.machineLabel}（${item.depLabel} / ${item.uuid}）30 分钟内连续启动崩溃 ${item.count} 次（${item.reason}），已自动拉黑 24 小时`)
        recentCount++
        blacklistedNow++
      }
      catch (err) {
        ctx.log.warn(`自动拉黑高频崩溃宿主机 ${item.machineLabel} (${item.uuid}) 失败：${err instanceof Error ? err.message : String(err)}`)
      }
    }
  }

  if (!activeCircuitBroken) {
    for (const item of dueUnjoinedReplace) {
      if (recentCount >= BLACKLIST_RATE_MAX) {
        ctx.log.warn(`最近 30 分钟已自动处理 ${recentCount} 台异常实例/宿主机，达到安全上限，暂停继续自动重建`)
        break
      }
      try {
        await autodl.stopDeploymentContainer(item.uuid, { decreaseReplica: false, noCache: true })
        blacklisted[item.uuid] = nowMs
        state.blacklistedContainers = { ...blacklisted }
        delete nextCounts[item.uuid]
        state.containerFailCounts = Object.keys(nextCounts).length > 0 ? nextCounts : undefined
        await saveState(ctx, state)
        ctx.log(`容器 ${item.depLabel} / ${item.uuid} 已运行超过 8 分钟仍未接入 danio（疑似下载卡死或启动挂起），已自动以 no_cache 销毁重建`)
        recentCount++
        replacedNow++
      }
      catch (err) {
        ctx.log.warn(`自动销毁重建未接入容器 ${item.uuid} 失败：${err instanceof Error ? err.message : String(err)}`)
      }
    }
  }

  if (blacklistedNow > 0) {
    ctx.notify('AutoDL 已拉黑异常宿主机', `已自动拉黑 ${blacklistedNow} 台连续异常宿主机（24 小时后自动解除）并换机重建`)
  }
  else if (replacedNow > 0) {
    ctx.notify('AutoDL 已重建卡死容器', `已自动销毁重建 ${replacedNow} 台长时间未接入 danio 的弹性容器`)
  }
  return { blacklisted: blacklistedNow, replaced: replacedNow }
}
