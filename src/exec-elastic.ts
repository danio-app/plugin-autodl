/**
 * Elastic deployments: the template, scaling the main deployment, and keeping unhealthy hosts out.
 */

import { createHash } from 'node:crypto'
import type { PluginContext } from '@danio-app/plugin'
import type { AutoDLClientLike, AutoDLContainer } from './autodl.ts'
import { AUTODL_WEB_PORT, buildBootstrapCommand, type ParsedInstallCommand } from './bootstrap.ts'
import { resolveGpuPreset, type AutoDLSettings, type ParsedConfig } from './config.ts'
import { setDevicesRender, verifyStopSafe } from './safety.ts'
import { sshKeyTag } from './sshkey.ts'
import { isElasticContainerActive, deviceMatchesCloudId, type CloudInventory, type ManagedDevices, type PendingFramePacks, type QueueSnapshot, type TokenPlan } from './snapshot.ts'
import { executeWithCreateIntent, pendingOpsForBackend, saveState, type ContainerFailTrack, type PluginStateData } from './state.ts'
import { canStopSomeIdleOnDrain, DRAIN_RETRY_COOLDOWN_MS, effectiveMaxPriceYuan, recordPluginPaused, restorePluginPausedDevices, stopDrainedIdleTargets } from './exec-common.ts'

export function computeTemplateHash(cfg: ParsedConfig, install: ParsedInstallCommand, webToken: string, sshPublicKey?: string): string {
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
    // not in the rebuild hash: a new key retires the old deployment for
    // new machines, those running keep the key they started with
    ...(sshPublicKey ? { sshKey: sshKeyTag(sshPublicKey) } : {}),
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
  const { ctx, cfg, autodl, state, inventory, devices, pendingPacks, queue, decisionReason, ownedTokens, tokenPlan, webToken, now } = opts
  let desired = opts.desired

  const wsShort = ctx.workspace.id.replace(/[^a-zA-Z0-9]/g, '').slice(-6) || 'ws'
  // beside a retiring deployment of the same name, the new one is told apart
  const depBase = `danio-${tokenPlan?.tokenName || state.tokenName || 'autodl'}-${wsShort}`
  const depNameFor = () => state.retiringDeployments?.length ? `${depBase}-${now().toString(36).slice(-4)}` : depBase
  let dep = inventory.mainDep
  const mainDeploymentMissing = inventory.mainDepMissing
  const stopExtrasToo = decisionReason === 'manual-drain' || decisionReason === 'idle-shutdown'
  // retiring deployments (an older danio version) go with the main pool:
  // when it is drained, shut down for idleness or set to 0
  const stopRetiringToo = stopExtrasToo || decisionReason === 'manual-zero'

  // no longer among the extras (removed by hand, gone from the cloud)
  if (state.retiringDeployments) {
    const extras = new Set(state.extraDeployments ?? [])
    state.retiringDeployments = state.retiringDeployments.filter(id => extras.has(id))
    if (!state.retiringDeployments.length) state.retiringDeployments = undefined
  }
  if (state.replacedDeployments) {
    const retiring = new Set(state.retiringDeployments ?? [])
    state.replacedDeployments = state.replacedDeployments.filter(id => retiring.has(id))
    if (!state.replacedDeployments.length) state.replacedDeployments = undefined
  }

  // at 0 the stopped containers hold no slot any more; one started again
  // (reuse_container) holds one when it stops next
  const listed = dep && inventory.elasticContainersByDep[dep.uuid]
  if (dep && listed) {
    const stopped = listed.filter(c => c.uuid && !isElasticContainerActive(c.status)).map(c => c.uuid)
    const was = new Set(state.freedContainers ?? [])
    const freed = dep.replica_num === 0 ? stopped : stopped.filter(id => was.has(id))
    state.freedContainers = freed.length ? freed : undefined
  }

  const templateHash = tokenPlan ? computeTemplateHash(cfg, tokenPlan.install, webToken, state.sshKey?.public) : (state.templateHash ?? '')
  let isStopped = !dep || dep.status === 'stopped'
  let currentReplicas = inventory.mainReplicas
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
  // Only the danio version (or folders, script) changed and more machines
  // are wanted: the old deployment would start them on the old version.
  // It retires instead: its machines keep rendering, it never grows again,
  // and goes when at 0; the machines wanted on top of it come from a new
  // main deployment on the host's version.
  if (dep && tokenPlan && templateChanged && !mustRebuild && !isStopped && !inventory.mainDepUncertain
    && currentReplicas > 0 && desired > currentReplicas) {
    const old = dep.uuid
    state.extraDeployments = [...new Set([...(state.extraDeployments ?? []), old])]
    state.retiringDeployments = [...new Set([...(state.retiringDeployments ?? []), old])]
    state.deploymentUuid = undefined
    state.templateHash = undefined
    state.templateRebuildHash = undefined
    state.templateWaitSince = undefined
    await saveState(ctx, state)
    ctx.log(`danio 版本或安装参数变了：旧弹性部署 (${old}) 的 ${currentReplicas} 台继续渲染、不再扩容，停到 0 后删除；新开的 ${desired - currentReplicas} 台用新部署`)
    dep = undefined
    isStopped = true
    desired = desired - currentReplicas
    currentReplicas = 0
  }
  // The GPU, region, image, price, host or token changed with machines
  // running: the deployment can't be changed in place. It is replaced now,
  // not when at 0 (its machines would go on taking chunks, the new kind
  // never starting): those wanted come from a new deployment at once, and
  // its machines go as the new ones come (retireReplaced). Only while chunks wait for a machine: with none
  // waiting the old ones go idle by themselves, and it is rebuilt at 0.
  if (dep && tokenPlan && mustRebuild && !isStopped && !inventory.mainDepUncertain && currentReplicas > 0 && desired > 0 && (queue.pendingWork ?? 0) > 0) {
    const old = dep.uuid
    state.extraDeployments = [...new Set([...(state.extraDeployments ?? []), old])]
    state.retiringDeployments = [...new Set([...(state.retiringDeployments ?? []), old])]
    state.replacedDeployments = [...new Set([...(state.replacedDeployments ?? []), old])]
    state.deploymentUuid = undefined
    state.templateHash = undefined
    state.templateRebuildHash = undefined
    state.templateWaitSince = undefined
    await saveState(ctx, state)
    ctx.log(`GPU/地区/镜像/价格/主机地址/令牌变了：旧弹性部署 (${old}) 的 ${currentReplicas} 台先继续渲染，按新配置马上开 ${desired} 台，新机器连上一台换下一台`)
    dep = undefined
    isStopped = true
    currentReplicas = 0
  }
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
    const extraToStop = stopExtrasToo
      ? allExtraRunning
      : stopRetiringToo ? inventory.runningRetiringDeps : []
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
      const allowedDepUuids = new Set<string>()
      if (shouldStopMain && dep) allowedDepUuids.add(dep.uuid)
      for (const ex of extrasDue) allowedDepUuids.add(ex.uuid)
      const partial = allowedDepUuids.size > 0 && canStopSomeIdleOnDrain(check.reason, devices, pendingPacks)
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
            allowedDepUuids,
            allowElastic: true,
            allowPro: false,
            ...(stopExtrasToo ? {} : { onPausedByPlugin: (id: string) => recordPluginPaused(state, id) }),
            reasonLabel: isManualDrain ? '排空缩容（先行关闭空闲机）' : '空闲缩容（先行关闭空闲机）',
          })
        : { stopped: 0, stoppedElastic: 0, stoppedPro: 0, skippedCooldown: 0, stoppedByDep: {} as Record<string, number> }
      if (partial.stopped > 0) {
        const stoppedMain = dep ? (partial.stoppedByDep[dep.uuid] ?? 0) : 0
        ctx.log(`弹性部署排空中：已先精确关闭 ${partial.stopped} 台空闲容器，其余 ${devices.busy.length} 台完成后继续自动关机`)
        return {
          changed: true,
          currentReplicas: Math.max(0, currentReplicas - stoppedMain),
          totalRunningReplicas: Math.max(0, totalRunningReplicas - partial.stopped),
          action: isManualDrain ? 'draining' : 'scaled-down',
        }
      }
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
    const remainingExtra = stopExtrasToo ? 0 : extraRunningReplicas - (stopRetiringToo ? inventory.retiringRunningReplicas : 0)
    return {
      changed: true,
      currentReplicas: isManualDrain ? currentReplicas : 0,
      totalRunningReplicas: isManualDrain ? totalRunningReplicas : (remainingExtra + inventory.missingDeps.length + inventory.uncertainDepIds.length),
      action: isManualDrain ? 'draining' : 'scaled-down',
    }
  }

  if (desired < currentReplicas) {
    if (!dep) return { changed: false, currentReplicas: 0, totalRunningReplicas, action: 'noop' }
    const nowMs = now()
    const excess = currentReplicas - desired
    const mainDepSet = new Set([dep.uuid])

    // First, stop already-idle containers belonging to this deployment individually
    // (decreaseReplica=true) without pausing or disrupting busy workers.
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
      allowedDepUuids: mainDepSet,
      allowElastic: true,
      allowPro: false,
      maxCount: excess,
      onPausedByPlugin: id => recordPluginPaused(state, id),
      reasonLabel: `弹性部署部分缩容至 ${desired} 台`,
    })
    const remainingExcess = Math.max(0, excess - partial.stopped)
    const nextCurrent = Math.max(desired, currentReplicas - partial.stopped)
    const nextTotal = Math.max(0, totalRunningReplicas - partial.stopped)

    if (remainingExcess === 0) {
      await restorePluginPausedDevices(ctx, state, devices)
      ctx.notify('AutoDL 已调整台数', `已精确停止 ${partial.stopped} 台空闲弹性容器（当前目标 ${desired} 台），正在渲染的机器不受影响`)
      return { changed: true, currentReplicas: nextCurrent, totalRunningReplicas: nextTotal, action: 'scaled-down' }
    }

    // If busy devices remain, never pause the whole fleet (which starves queued jobs).
    // Only pause up to `remainingExcess` devices belonging to this deployment so the
    // remaining `desired` devices keep rendering at full speed while excess ones drain.
    if (devices.busy.length > 0 && typeof autodl.stopDeploymentContainer === 'function') {
      const depContainers = (inventory.elasticContainersByDep[dep.uuid] ?? []).filter(c => c.status === 'running' && c.uuid)
      const depOnline = depContainers.length > 0
        ? devices.online.filter(d => depContainers.some(c => deviceMatchesCloudId(d, c.uuid)))
        : devices.online
      const pausedSet = new Set(state.pluginPausedDeviceIds ?? [])
      const ordered = [
        ...depOnline.filter(d => pausedSet.has(d.id)),
        ...depOnline.filter(d => !pausedSet.has(d.id) && !d.working),
        ...depOnline.filter(d => !pausedSet.has(d.id) && Boolean(d.working)),
      ]
      const toDrain = ordered.slice(0, remainingExcess)
      const drainIds = new Set(toDrain.map(d => d.id))
      if (toDrain.length > 0) {
        await setDevicesRender(ctx, toDrain, false, id => recordPluginPaused(state, id))
      }
      // Re-enable any device previously paused by the plugin that is NOT in the excess drain set
      // so the kept `desired` workers immediately resume claiming jobs.
      const toKeepRunning = devices.online.filter(d => pausedSet.has(d.id) && !drainIds.has(d.id))
      if (toKeepRunning.length > 0) {
        const ok = await setDevicesRender(ctx, toKeepRunning, true)
        if (ok && Array.isArray(state.pluginPausedDeviceIds)) {
          const keptIds = new Set(toKeepRunning.map(d => d.id))
          const rem = state.pluginPausedDeviceIds.filter(id => !keptIds.has(id))
          state.pluginPausedDeviceIds = rem.length > 0 ? rem : undefined
        }
      }
      if (partial.stopped > 0) {
        ctx.log(`弹性部署部分缩容：已先停止 ${partial.stopped} 台空闲容器，另暂停 ${toDrain.length} 台待完成后逐台关机（其余 ${Math.max(0, depOnline.length - toDrain.length)} 台继续渲染）`)
        return { changed: true, currentReplicas: nextCurrent, totalRunningReplicas: nextTotal, action: 'scaled-down' }
      }
      ctx.log(`弹性部署部分缩容至 ${desired} 台：已暂停 ${toDrain.length} 台待渲完当前段后逐台关机，其余机器继续渲染`)
      return { changed: false, currentReplicas: nextCurrent, totalRunningReplicas: nextTotal, action: 'draining' }
    }

    // Fallback when no busy devices remain (e.g. unjoined containers or clients without per-container stop):
    // confirm fleet is idle and reduce replicas directly.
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
      return { changed: partial.stopped > 0, currentReplicas: nextCurrent, totalRunningReplicas: nextTotal, action: partial.stopped > 0 ? 'scaled-down' : check.action }
    }
    // dead containers keep their slots: the target counts them, or the
    // cloud would stop running ones to fit
    await autodl.setDeploymentReplicas(dep.uuid, desired + inventory.mainDeadSlots)
    ctx.log(`AutoDL 弹性部署 (${dep.uuid}) 已缩容：${nextCurrent} → ${desired} 台`)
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
    // those of a replaced deployment stay off: they are going
    const kept = replacedKept({ state, inventory, devices, queue })
    const going = new Set(devicesOfDeps(inventory, devices, inventory.runningReplacedDeps.map(d => d.uuid)).filter(d => !kept.devices.has(d.id)).map(d => d.id))
    const toEnable = (pausedForTail ? devices.online.filter(d => !pausedForTail.has(d.id)) : devices.online).filter(d => !going.has(d.id))
    if (toEnable.length > 0) await setDevicesRender(ctx, toEnable, true)
    if (!pausedForTail) state.pluginPausedDeviceIds = undefined
  }
  // its containers all stopped (by AutoDL, out of credit) while their slots
  // stay: setting the replicas again starts none. To 0 first; the next
  // round opens them again as for a deployment at 0.
  if (dep && !isStopped && currentReplicas === 0 && inventory.mainDeadSlots > 0 && desired > 0) {
    await autodl.setDeploymentReplicas(dep.uuid, 0)
    ctx.log(`弹性部署 (${dep.uuid}) 的 ${inventory.mainDeadSlots} 台容器都已关机、还占着名额，先缩到 0，下一轮按需重开 ${desired} 台`)
    return { changed: true, currentReplicas: 0, totalRunningReplicas, action: 'scaled-down' }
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
    sshPublicKey: state.sshKey?.public,
    sharedCacheGb: cfg.sharedCacheGb,
  })

  if (!dep || isStopped) {
    const pendingEl = pendingOpsForBackend(state, 'elastic')
    if (pendingEl.length > 0) {
      ctx.log.warn(`上次弹性部署登记未完成（操作 ${pendingEl[0]!.id}），已暂停自动创建，请在控制台核对后清理`)
      return { changed: false, currentReplicas, totalRunningReplicas, action: 'noop' }
    }
    const preset = resolveGpuPreset(cfg.gpuPresetName)
    const depName = depNameFor()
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

  // dead containers keep their slots (some machines still running): the
  // target counts them, or the cloud would stop running ones to fit
  await autodl.setDeploymentReplicas(dep.uuid, desired + inventory.mainDeadSlots)
  ctx.log(`AutoDL 弹性部署 (${dep.uuid}) 已扩容：${currentReplicas} → ${desired} 台`)
  ctx.notify('AutoDL 已扩容', `弹性部署：${currentReplicas} → ${desired} 台 ${cfg.gpuPresetName}（${cfg.dataCenter}）`)
  return { changed: true, currentReplicas: desired, totalRunningReplicas: desired + extraRunningReplicas, action: 'scaled-up' }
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

/**
 * A deployment besides the main one at 0 has done its part, a retiring one
 * or one opened by hand (开机…): deleted, or it stays in AutoDL's console
 * as an empty shell for ever. A failure is tried again the next round.
 */
export async function deleteStoppedDeployments(opts: {
  ctx: PluginContext<AutoDLSettings>
  autodl: AutoDLClientLike
  state: PluginStateData
  inventory: CloudInventory
}): Promise<number> {
  const { ctx, autodl, state, inventory } = opts
  if (!autodl.deleteDeployment) return 0
  let deleted = 0
  for (const [label, deps] of [['旧', inventory.stoppedRetiringDeps], ['手动开机的', inventory.stoppedManualDeps]] as const) {
    for (const dep of deps) {
      try {
        await autodl.deleteDeployment(dep.uuid)
      }
      catch (err) {
        ctx.log.warn(`删除${label}弹性部署 (${dep.uuid}) 失败，下次再试：${err instanceof Error ? err.message : String(err)}`)
        continue
      }
      state.extraDeployments = (state.extraDeployments ?? []).filter(id => id !== dep.uuid)
      state.retiringDeployments = state.retiringDeployments?.filter(id => id !== dep.uuid)
      ctx.log(`${label}弹性部署 (${dep.uuid}) 已停到 0 台，已删除`)
      deleted++
    }
  }
  return deleted
}

/**
 * The machines of deployments replaced for a changed GPU, region, image,
 * price or host (state.replacedDeployments): none takes a new chunk (each
 * device's 接收渲染 off, not recorded as the plugin's pause: nothing turns
 * it on again), each idle one with nothing left to upload stops at once,
 * and a deployment with none of its devices at work goes to 0 (machines
 * that never joined danio too). At 0 it is deleted with the retiring ones.
 */
export async function retireReplaced(opts: {
  ctx: PluginContext<AutoDLSettings>
  autodl: AutoDLClientLike
  state: PluginStateData
  inventory: CloudInventory
  devices: ManagedDevices
  pendingPacks: PendingFramePacks
  queue: QueueSnapshot
  ownedTokens: string[]
  now: () => number
}): Promise<{ stopped: number, zeroed: number }> {
  const { ctx, autodl, state, inventory, devices, pendingPacks, queue, ownedTokens, now } = opts
  const deps = inventory.runningReplacedDeps
  if (!deps.length) return { stopped: 0, zeroed: 0 }
  const nowMs = now()
  const ofDep = (uuid: string) => devicesOfDeps(inventory, devices, [uuid])
  const kept = replacedKept({ state, inventory, devices, queue })
  const online = deps.flatMap(dep => ofDep(dep.uuid)).filter(d => d.online)
  const going = online.filter(d => !kept.devices.has(d.id))
  await setDevicesRender(ctx, online.filter(d => kept.devices.has(d.id)), true)
  await setDevicesRender(ctx, going, false)
  const res = await stopDrainedIdleTargets({
    ctx, autodl, state, inventory, pendingPacks, queue, ownedTokens, nowMs,
    devices: { ...devices, onlineIdle: devices.onlineIdle.filter(d => !kept.devices.has(d.id)) },
    allowedDepUuids: new Set(deps.map(d => d.uuid)),
    reasonLabel: '换了配置，旧机器渲完手上这段',
  })
  let zeroed = 0
  const busy = new Set(devices.busy.map(d => d.id))
  const uploading = new Set(pendingPacks.packs.map(p => p.device))
  for (const dep of deps) {
    if (kept.deps.has(dep.uuid)) continue
    const mine = ofDep(dep.uuid)
    if (pendingPacks.incomplete || mine.some(d => busy.has(d.id) || uploading.has(d.id))) continue
    const last = state.drainSentAt?.[dep.uuid]
    if (last && nowMs - last < DRAIN_RETRY_COOLDOWN_MS) continue
    try {
      await autodl.setDeploymentReplicas(dep.uuid, 0)
      state.drainSentAt = { ...(state.drainSentAt ?? {}), [dep.uuid]: nowMs }
      await saveState(ctx, state)
      ctx.log(`换了配置的旧弹性部署 (${dep.uuid}) 已没有在渲的机器，缩到 0`)
      zeroed++
    }
    catch (err) {
      ctx.log.warn(`旧弹性部署 (${dep.uuid}) 缩到 0 失败，下次再试：${err instanceof Error ? err.message : String(err)}`)
    }
  }
  return { stopped: res.stopped, zeroed }
}

/**
 * The replaced machines that go on for now: as many as the new deployment
 * still lacks (none in stock, starting), while chunks wait. Those rendering
 * first, then online, then starting; one AutoDL hasn't found a machine for
 * is not kept, nor one danio knows but doesn't hear from.
 */
function replacedKept(opts: {
  state: PluginStateData
  inventory: CloudInventory
  devices: ManagedDevices
  queue: QueueSnapshot
}): { devices: Set<string>, deps: Set<string> } {
  const { state, inventory, devices, queue } = opts
  const kept = { devices: new Set<string>(), deps: new Set<string>() }
  if (!((queue.pendingWork ?? 0) > 0)) return kept
  const main = inventory.mainDep
  const here = main ? devicesOfDeps(inventory, devices, [main.uuid]).filter(d => d.online).length : 0
  const lacks = Math.max(0, Number(main?.replica_num ?? state.lastDesired ?? 0) - here)
  const busy = new Set(devices.busy.map(d => d.id))
  const machines = inventory.runningReplacedDeps.flatMap(dep => (inventory.elasticContainersByDep[dep.uuid] ?? [])
    .filter(c => c.uuid && isElasticContainerActive(c.status) && String(c.status ?? '').toLowerCase() !== 'scheduling')
    .map((c) => {
      const d = devices.all.find(x => deviceMatchesCloudId(x, c.uuid))
      return { dep: dep.uuid, id: d?.id, rank: !d ? 2 : !d.online ? 3 : busy.has(d.id) ? 0 : 1 }
    }))
    .filter(m => m.rank < 3)
    .sort((a, b) => a.rank - b.rank)
  for (const m of machines.slice(0, lacks)) {
    kept.deps.add(m.dep)
    if (m.id) kept.devices.add(m.id)
  }
  return kept
}

/** The devices on the machines of these deployments. */
function devicesOfDeps(inventory: CloudInventory, devices: ManagedDevices, uuids: string[]) {
  const cs = uuids.flatMap(u => inventory.elasticContainersByDep[u] ?? [])
  return devices.all.filter(d => cs.some(c => c.uuid && deviceMatchesCloudId(d, c.uuid)))
}
