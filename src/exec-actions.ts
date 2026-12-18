/**
 * The overview's actions on both backends (launch, drain all, stop, release, prune, unlock, clean up) and the per-machine tail scale-down.
 */

import type { Device, PluginContext } from '@danio-app/plugin'
import type { AutoDLClientLike } from './autodl.ts'
import { AUTODL_WEB_PORT, buildBootstrapCommand } from './bootstrap.ts'
import { formatRegion, resolveGpuPreset, type AutoDLSettings, type ParsedConfig } from './config.ts'
import { setDevicesRender, verifyStopSafe } from './safety.ts'
import { deviceMatchesCloudId, fetchCloudInventory, isDeviceBackedByRunningCloud, type CloudInventory, type ManagedDevices, type PendingFramePacks, type QueueSnapshot, type TokenPlan } from './snapshot.ts'
import { executeWithCreateIntent, listPendingOps, pendingOpsForBackend, pruneTrackedTokensIfEmpty, removePendingOpsById, saveState, type PluginStateData } from './state.ts'
import {
  canStopSomeIdleOnDrain,
  DRAIN_RETRY_COOLDOWN_MS,
  effectiveMaxPriceYuan,
  executeDrainTargets,
  isAllStoppedOnCloud,
  matchDeviceToCloudTarget,
  recordPluginPaused,
  stopDrainedIdleTargets,
  type MatchedCloudTarget,
} from './exec-common.ts'

export { matchDeviceToCloudTarget, type MatchedCloudTarget }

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
      sshPublicKey: state.sshKey?.public,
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
      sshPublicKey: state.sshKey?.public,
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

  // Inspect cloud inventory first: if cloud already has 0 running/missing/uncertain
  // instances, clear draining immediately instead of getting stuck on 2-minute ghost
  // busy leases in danio after manual shutdown in AutoDL console.
  let inventory: CloudInventory
  try {
    inventory = await fetchCloudInventory(autodl, state, { pro: true, elastic: true, failSoft: false })
  }
  catch (err) {
    await setDevicesRender(ctx, devices.online, false).catch(() => {})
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

  if (isAllStoppedOnCloud(inventory)) {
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
    // Stop already-idle containers/instances immediately instead of keeping them
    // billing while remaining busy devices finish their chunks.
    const partial = canStopSomeIdleOnDrain(check.reason, devices, pendingPacks)
      ? await stopDrainedIdleTargets({
          ctx,
          autodl,
          state,
          inventory,
          devices,
          pendingPacks,
          queue,
          ownedTokens,
          nowMs,
          allowElastic: true,
          allowPro: true,
          reasonLabel: '全部排空（先行关闭空闲机）',
        })
      : { stopped: 0, stoppedElastic: 0, stoppedPro: 0, skippedCooldown: 0, stoppedByDep: {} as Record<string, number> }
    if (partial.stopped > 0) {
      return {
        message: `已暂停接新镜头，并先行关闭 ${partial.stopped} 台已空闲实例；其余 ${devices.busy.length} 台渲染完成后将逐台自动关机`,
        forceBalance: true,
      }
    }
    const message = check.reason === 'uploads-incomplete'
      ? '无法确认全部任务的帧包上传状态，已进入排空状态，待核验后自动关机'
      : check.reason === 'uploads-pending' || check.reason === 'busy'
        ? `已暂停接新镜头；已空闲实例将逐台先行关机，待 ${devices.busy.length} 台渲染完成且 ${pendingPacks.count} 个帧包传完后全部关机`
        : check.reason === 'pause-failed'
          ? '部分设备暂停接单失败，已进入排空状态，待确认安全后自动关机'
          : '设备刚接到新镜头或暂停尚未生效，已进入排空状态，待确认空闲后自动关机'
    return { message }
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
