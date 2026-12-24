/**
 * Thin reconciler orchestrator wiring state, snapshot, planner, safety, the exec-* layers, and view.
 * Re-exports public helpers and types for backwards compatibility with existing callers and tests.
 */

import type { ActionResult, JobDetail, PluginContext, StatusView } from '@danio-app/plugin'
import type { AutoDLBalance, AutoDLClientLike, GpuStockEntry } from './autodl.ts'
import { isBalanceLow, type AutoDLSettings, type ParsedConfig } from './config.ts'
import {
  executeCleanupOfflineDevices,
  executeDrainAll,
  executeLaunch,
  executePruneMissing,
  executeReleaseInstance,
  executeStopInstance,
  executeTailIdleShutdown,
  executeUnlockPending,
} from './exec-actions.ts'
import { isAllStoppedOnCloud, restorePluginPausedDevices } from './exec-common.ts'
import { deleteStoppedDeployments, executeAutoBlacklistUnhealthy, executeBlacklistContainer, executeElastic, retireReplaced } from './exec-elastic.ts'
import { executePro, releaseStoppedProIfOptedIn } from './exec-pro.ts'
import { computeDesired } from './planner.ts'
import { generateSshKey } from './sshkey.ts'
import {
  fetchCloudInventory,
  inspectManagedDevices,
  inspectPendingFramePacks,
  inspectQueue,
  inspectQueueDemand,
  inspectTokenDiagnostic,
  resolveTokenInstall,
  waitingForMachines,
  type CloudInventory,
  type ManagedDevices,
  type PendingFramePacks,
  type QueueSnapshot,
  type TokenPlan,
} from './snapshot.ts'
import { reportGoneDevices } from './gone.ts'
import {
  ensureWorkerWebToken,
  generateWorkerWebToken,
  loadState,
  ownedTokenIds,
  pruneTrackedTokensIfEmpty,
  saveReconcileState,
  saveState,
  type PluginStateData,
} from './state.ts'
import { buildDynamicLaunchForm, ELASTIC_REGIONS, lookupStock, mergeRegionStocks, renderStatusView, type ActionFormResult, type ElasticContainerView, type StockWait } from './view.ts'

export { computeDesired, type ScaleDecision } from './planner.ts'
export { deviceRenderState, hasPendingRender, setDevicesRender, verifyStopSafe, type StopSafetyResult } from './safety.ts'
export {
  estimateJobChunks,
  fetchCloudInventory,
  inspectManagedDevices,
  inspectPendingFramePacks,
  inspectQueue,
  inspectQueueDemand,
  inspectTokenDiagnostic,
  resolveTokenInstall,
  summarizeCloudInventory,
  type CloudInventory,
  type ManagedDevices,
  type PendingFramePacks,
  type QueueSnapshot,
  type TokenDiagnostic,
  type TokenPlan,
} from './snapshot.ts'
export {
  clearAllPendingOps,
  ensureWorkerWebToken,
  executeWithCreateIntent,
  generateWorkerWebToken,
  listPendingOps,
  pendingOpsForBackend,
  removePendingOpsById,
  STATE_KEY,
  type PendingOp,
  type PendingOpKind,
  type PluginStateData,
} from './state.ts'
export { LAUNCH_ACTION, renderStatusView } from './view.ts'

export interface ReconcilerOptions {
  ctx: PluginContext<AutoDLSettings>
  cfg: ParsedConfig
  autodl: AutoDLClientLike
  now?: () => number
}

export function createReconciler({ ctx, cfg, autodl, now = () => Date.now() }: ReconcilerOptions) {
  let inFlight: Promise<void> | null = null
  let rerunRequested = false
  let opChain: Promise<unknown> = Promise.resolve()
  let cachedBalance: AutoDLBalance | null = null
  let balanceFetchedAt = 0
  let lastBalanceError = ''
  let lowBalanceNotified = false
  const regionStockCache = new Map<string, { fetchedAt: number, data: Record<string, GpuStockEntry> }>()
  let lastErrorMsg = ''
  let lastErrorNotifiedAt = 0
  let webTokenInit: Promise<{ token: string, source: 'custom' | 'generated' | 'disabled' }> | null = null

  // Serialize all state-mutating operations (reconcile + interactive actions)
  // per workspace so concurrent launches or actions can never clobber each other.
  function runExclusive<T>(fn: () => Promise<T>): Promise<T> {
    const next = opChain.then(fn, fn)
    opChain = next.then(() => undefined, () => undefined)
    return next
  }

  // Serialize initial 32-char token generation so concurrent buildView() and
  // runOnce() always converge on the exact same persisted token.
  async function resolveWebToken(state?: PluginStateData): Promise<{ token: string, source: 'custom' | 'generated' | 'disabled' }> {
    if (!cfg.exposeWeb6006) return { token: '', source: 'disabled' }
    if (cfg.workerWebToken && cfg.workerWebToken.length >= 32) {
      return { token: cfg.workerWebToken, source: 'custom' }
    }
    if (state && typeof state.workerWebToken === 'string' && state.workerWebToken.length >= 32) {
      return { token: state.workerWebToken, source: 'generated' }
    }
    if (!webTokenInit) {
      webTokenInit = (async () => {
        const latest = await loadState(ctx)
        const info = ensureWorkerWebToken(latest, cfg)
        if (info.dirty) {
          await saveState(ctx, latest).catch(() => {})
        }
        return { token: info.token, source: info.source }
      })().finally(() => {
        webTokenInit = null
      })
    }
    const res = await webTokenInit
    if (state && res.source === 'generated' && res.token) {
      state.workerWebToken = res.token
    }
    return res
  }

  async function fetchBalance(force = false): Promise<AutoDLBalance | null> {
    const t = now()
    if (!force && cachedBalance && (t - balanceFetchedAt) < 60_000) return cachedBalance
    if (typeof autodl.getBalance !== 'function') return cachedBalance
    try {
      cachedBalance = await autodl.getBalance()
      balanceFetchedAt = t
      lastBalanceError = ''
    }
    catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      lastBalanceError = msg
      ctx.log.warn(`读取 AutoDL 账户余额失败：${msg}`)
    }
    return cachedBalance
  }

  async function fetchRegionStock(region: string, force = false): Promise<Record<string, GpuStockEntry> | null> {
    const t = now()
    const cached = regionStockCache.get(region)
    if (!force && cached && (t - cached.fetchedAt) < 30_000) return cached.data
    if (typeof autodl.getRegionGpuStock !== 'function') return cached?.data ?? null
    try {
      const data = await autodl.getRegionGpuStock(region, {
        cudaFrom: cfg.cudaMin,
        cudaTo: cfg.cudaMax,
        ...(cfg.customMaxPriceYuan > 0 ? { priceTo: Math.round(cfg.customMaxPriceYuan * 1000) } : {}),
      })
      regionStockCache.set(region, { fetchedAt: t, data })
      return data
    }
    catch (err) {
      ctx.log.warn(`查询 ${region} 实时库存失败：${err instanceof Error ? err.message : String(err)}`)
      return cached?.data ?? null
    }
  }

  async function fetchAllRegionsMergedStock(): Promise<Record<string, GpuStockEntry> | null> {
    if (typeof autodl.getRegionGpuStock !== 'function') return null
    const map: Record<string, Record<string, GpuStockEntry>> = {}
    const batchSize = 4
    for (let i = 0; i < ELASTIC_REGIONS.length; i += batchSize) {
      const batch = ELASTIC_REGIONS.slice(i, i + batchSize)
      await Promise.all(batch.map(async (reg) => {
        const data = await fetchRegionStock(reg)
        if (data) map[reg] = data
      }))
    }
    return mergeRegionStocks(map)
  }

  // The stock where the main deployment looks for machines, asked only when
  // it waits for some; null when any region's isn't known.
  async function stockForWaiting(state: PluginStateData, inventory: CloudInventory): Promise<StockWait | null> {
    const waiting = state.draining ? 0 : waitingForMachines(inventory)
    if (waiting === 0) return null
    const regions: StockWait['regions'] = []
    for (const [i, stock] of (await Promise.all(cfg.dcList.map(r => fetchRegionStock(r)))).entries()) {
      if (!stock || Object.keys(stock).length === 0) return null
      regions.push({ region: cfg.dcList[i]!, ...(lookupStock(stock, cfg.gpuNames) ?? { idle: 0, total: 0 }) })
    }
    return { waiting, regions }
  }

  function pushStatus(view: StatusView): void {
    if (typeof ctx.status === 'function') {
      try { ctx.status(view) }
      catch {}
    }
  }

  async function buildView(opts: {
    forceBalance?: boolean
    prefetched?: { queue: QueueSnapshot, devices: ManagedDevices, pendingPacks: PendingFramePacks }
  } = {}): Promise<StatusView> {
    const state = await loadState(ctx)
    const webInfo = await resolveWebToken(state)
    const [balance, queue, inventory, tokenDiag] = await Promise.all([
      fetchBalance(Boolean(opts.forceBalance)),
      opts.prefetched?.queue
        ? Promise.resolve(opts.prefetched.queue)
        : inspectQueue(ctx.api).catch((): QueueSnapshot => ({ totalJobs: 0, queuedJobs: 0, runningJobs: 0, activeJobs: 0, remainingFrames: 0, recentJobIds: [], truncated: false })),
      fetchCloudInventory(autodl, state, { pro: true, elastic: true, failSoft: true }),
      inspectTokenDiagnostic(ctx.api, cfg, state),
    ])

    const viewTokenIds = [...new Set([...ownedTokenIds(state), ...(tokenDiag.tokenId ? [tokenDiag.tokenId] : [])])]
    const devices = opts.prefetched?.devices
      ?? await inspectManagedDevices(ctx.api, viewTokenIds).catch((): ManagedDevices => ({ all: [], online: [], busy: [], onlineIdle: [], offline: [] }))
    const viewDetailCache = new Map<string, JobDetail>()
    if (queue.activeJobs > 0 && queue.demandReplicas === undefined && !opts.prefetched?.queue) {
      queue.demandReplicas = await inspectQueueDemand(ctx.api, queue, devices.all.map(d => d.id), viewDetailCache, Math.max(cfg.replicas, 20))
        .catch(() => undefined)
    }
    const pendingPacks = opts.prefetched?.pendingPacks
      ?? (devices.all.length > 0
        ? await inspectPendingFramePacks(ctx.api, devices.all.map(d => d.id), queue.recentJobIds, queue.truncated, viewDetailCache)
        : { count: 0, totalBytes: 0, sentBytes: 0, packs: [], incomplete: Boolean(queue.truncated) })

    const elasticContainers: ElasticContainerView[] = []
    for (const d of inventory.managedDeps) {
      const list = inventory.elasticContainersByDep[d.uuid] ?? []
      for (const c of list) {
        if (c.status === 'stopped' || c.status === 'released' || c.status === 'shutdown') continue
        elasticContainers.push({ ...c, _deploymentUuid: d.uuid, _deploymentName: d.name })
      }
    }

    const view = renderStatusView({
      cfg,
      state,
      inventory,
      balance,
      lastBalanceError,
      lastErrorMsg,
      queue,
      devices,
      pendingPacks,
      tokenDiag,
      webInfo,
      elasticContainers,
      stockWait: await stockForWaiting(state, inventory),
      nowMs: now(),
    })
    pushStatus(view)
    return view
  }

  async function runOnce(trigger: string) {
    return runExclusive(async () => {
      const state = await loadState(ctx)
      const beforeState: PluginStateData = {
        manualProInstances: [...(state.manualProInstances ?? [])],
        extraDeployments: [...(state.extraDeployments ?? [])],
      }
      let queue = await inspectQueue(ctx.api)

      if (state.paused && !state.draining) {
        // machines are still opened and stopped by hand meanwhile
        if (state.extraDeployments?.length) {
          const inventory = await fetchCloudInventory(autodl, state, { pro: false, elastic: true, failSoft: true })
          if (await deleteStoppedDeployments({ ctx, autodl, state, inventory }) > 0) await saveReconcileState(ctx, state, beforeState)
        }
        await buildView()
        return { action: 'paused', trigger, queue }
      }

      const hasPro = (state.proInstances?.length ?? 0) > 0 || (state.manualProInstances?.length ?? 0) > 0
      const hasElastic = Boolean(state.deploymentUuid) || (state.extraDeployments?.length ?? 0) > 0

      // During drain, NEVER resolve or overwrite state.tokenId with a newly configured
      // token — inspect devices across all previously recorded ownedTokenIds instead.
      if (state.draining) {
        const drainTokens = ownedTokenIds(state)
        const devices = await inspectManagedDevices(ctx.api, drainTokens)
        const pendingPacks = devices.all.length > 0
          ? await inspectPendingFramePacks(ctx.api, devices.all.map(d => d.id), queue.recentJobIds, queue.truncated)
          : { count: 0, totalBytes: 0, sentBytes: 0, packs: [], incomplete: Boolean(queue.truncated) }
        const prefetched = { queue, devices, pendingPacks }

        if ((hasPro || hasElastic) && drainTokens.length === 0) {
          ctx.log.warn('排空期间缺少已登记资源的设备令牌信息，无法核验渲染与帧包上传状态，已暂停关机请前往控制台核对')
          await buildView({ prefetched })
          return { changed: false, currentReplicas: 0, action: 'draining', trigger, queue }
        }

        const webInfo = await resolveWebToken(state)
        const inventory = await fetchCloudInventory(autodl, state, { pro: hasPro, elastic: hasElastic, failSoft: false })
        await reportGoneDevices({ ctx, state, inventory, devices, now: now() })
        const allStoppedOnCloud = isAllStoppedOnCloud(inventory)
        await deleteStoppedDeployments({ ctx, autodl, state, inventory })

        if (allStoppedOnCloud) {
          // Run opt-in release for shutdown Pro instances (guarded by busy & frame-pack checks)
          // before finishing drain and entering paused state.
          await releaseStoppedProIfOptedIn({ ctx, cfg, autodl, state, inventory, devices, pendingPacks })
          state.draining = false
          state.drainStartedAt = undefined
          state.drainSentAt = undefined
          state.pluginPausedDeviceIds = undefined
          pruneTrackedTokensIfEmpty(state)
          await saveReconcileState(ctx, state, beforeState)
          lastErrorMsg = ''
          await buildView({ prefetched })
          return { changed: false, currentReplicas: 0, action: 'noop', trigger, queue }
        }

        const proRes = hasPro
          ? await executePro({ ctx, cfg, autodl, state, inventory, devices, pendingPacks, queue, desired: 0, decisionReason: 'manual-drain', ownedTokens: drainTokens, tokenPlan: null, webToken: webInfo.token, now })
          : { changed: false, currentReplicas: 0, action: 'noop' }
        const elasticRes = hasElastic
          ? await executeElastic({ ctx, cfg, autodl, state, inventory, devices, pendingPacks, queue, desired: 0, decisionReason: 'manual-drain', ownedTokens: drainTokens, tokenPlan: null, webToken: webInfo.token, now })
          : { changed: false, currentReplicas: 0, totalRunningReplicas: 0, action: 'noop' }
        await saveReconcileState(ctx, state, beforeState)
        lastErrorMsg = ''
        await buildView({ prefetched })
        return {
          changed: proRes.changed || elasticRes.changed,
          currentReplicas: proRes.currentReplicas + elasticRes.totalRunningReplicas,
          action: proRes.action === 'draining-uploads' || elasticRes.action === 'draining-uploads' ? 'draining-uploads' : 'draining',
          trigger,
          queue,
        }
      }

      let tokenPlan: TokenPlan | null = null
      if (cfg.danioToken || state.tokenId || queue.activeJobs > 0 || cfg.replicas > 0) {
        tokenPlan = await resolveTokenInstall(ctx, cfg, state)
      }

      const activeTokens = ownedTokenIds(state)
      let devices = await inspectManagedDevices(ctx.api, activeTokens)
      const detailCache = new Map<string, JobDetail>()
      const readDemand = async () => {
        if (queue.activeJobs > 0) {
          queue.demandReplicas = await inspectQueueDemand(ctx.api, queue, devices.all.map(d => d.id), detailCache, Math.max(cfg.replicas, 20))
            .catch(() => undefined)
        }
        else {
          queue.demandReplicas = 0
        }
        return devices.all.length > 0
          ? await inspectPendingFramePacks(ctx.api, devices.all.map(d => d.id), queue.recentJobIds, queue.truncated, detailCache)
          : { count: 0, totalBytes: 0, sentBytes: 0, packs: [], incomplete: Boolean(queue.truncated) }
      }
      let pendingPacks = await readDemand()
      let prefetched = { queue, devices, pendingPacks }

      // Inspect both backends whenever either holds tracked resources so cross-backend
      // idle shutdown and opt-in Pro auto-release see the complete fleet.
      const needElastic = hasElastic || (cfg.backend === 'elastic' && (queue.activeJobs > 0 || cfg.replicas > 0))
      const needPro = hasPro || (cfg.backend === 'pro' && (queue.activeJobs > 0 || cfg.replicas > 0))
      const inventory = await fetchCloudInventory(autodl, state, { pro: needPro, elastic: needElastic, failSoft: false })

      // machines stopped or released: danio lets their shots go now, and
      // what it let go is read back as waiting before deciding how many
      const gone = await reportGoneDevices({ ctx, state, inventory, devices, now: now() })
      if (gone.letGo > 0) {
        queue = await inspectQueue(ctx.api)
        devices = await inspectManagedDevices(ctx.api, activeTokens)
        detailCache.clear()
        pendingPacks = await readDemand()
        prefetched = { queue, devices, pendingPacks }
      }

      await deleteStoppedDeployments({ ctx, autodl, state, inventory })

      if (hasElastic && cfg.autoBlacklistUnhealthy) {
        await executeAutoBlacklistUnhealthy({ ctx, cfg, autodl, state, inventory, devices, now })
      }

      // replaced for a changed configuration: going, taking no new chunks
      if (hasElastic && inventory.runningReplacedDeps.length) {
        await retireReplaced({ ctx, autodl, state, inventory, devices, pendingPacks, queue, ownedTokens: activeTokens, now })
      }

      const mainReplicas = cfg.backend === 'elastic' ? inventory.mainReplicas : inventory.autoProCapacityCount
      // machines being replaced count for nothing wanted: the new kind is
      // opened beside them
      const effectiveRunning = inventory.proCapacityCount + inventory.mainReplicas + inventory.extraRunningReplicas - inventory.replacedRunningReplicas

      const decision = computeDesired(cfg, queue, devices, effectiveRunning, state, now(), mainReplicas,
        cfg.backend === 'elastic' ? inventory.retiringRunningReplicas - inventory.replacedRunningReplicas : 0)
      state.idleSince = decision.idleSince
      state.lastDesired = decision.desired

      // Explicit hold: never create or resize main deployment, but still run
      // per-machine tail idle scale-down when no pending work remains, restore
      // plugin-paused devices when new work arrives, and run opt-in release for
      // already-shutdown Pro instances once the fleet is idle.
      if (decision.op === 'hold') {
        let tailStopped = 0
        if (queue.activeJobs > 0 && queue.pendingWork === 0 && cfg.mode === 'auto' && cfg.autoScaleDown) {
          const tail = await executeTailIdleShutdown({
            ctx, cfg, autodl, state, inventory, devices, pendingPacks, queue, ownedTokens: activeTokens, now,
          })
          tailStopped = tail.stopped
        }
        else {
          state.deviceIdleSince = undefined
          if (decision.reason === 'auto-covered-by-running' || decision.reason === 'auto-cap-hold') {
            await restorePluginPausedDevices(ctx, state, devices)
          }
          else if (decision.desired === 0) {
            await releaseStoppedProIfOptedIn({ ctx, cfg, autodl, state, inventory, devices, pendingPacks })
          }
        }
        pruneTrackedTokensIfEmpty(state)
        await saveReconcileState(ctx, state, beforeState)
        lastErrorMsg = ''
        await buildView({ prefetched })
        return { action: tailStopped > 0 ? 'scaled-down' : 'noop', trigger, queue, decision }
      }

      if (!tokenPlan) {
        tokenPlan = await resolveTokenInstall(ctx, cfg, state)
      }
      const webInfo = await resolveWebToken(state)
      const ownedTokensAfterPlan = ownedTokenIds(state)

      if (decision.op === 'drain') {
        state.deviceIdleSince = undefined
        const proRes = hasPro
          ? await executePro({ ctx, cfg, autodl, state, inventory, devices, pendingPacks, queue, desired: 0, decisionReason: decision.reason, ownedTokens: ownedTokensAfterPlan, tokenPlan, webToken: webInfo.token, now })
          : { changed: false, currentReplicas: 0, action: 'noop' }
        const elasticRes = hasElastic
          ? await executeElastic({ ctx, cfg, autodl, state, inventory, devices, pendingPacks, queue, desired: 0, decisionReason: decision.reason, ownedTokens: ownedTokensAfterPlan, tokenPlan, webToken: webInfo.token, now })
          : { changed: false, currentReplicas: 0, totalRunningReplicas: 0, action: 'noop' }
        await saveReconcileState(ctx, state, beforeState)
        lastErrorMsg = ''
        await buildView({ prefetched })
        const action = proRes.action === 'draining-uploads' || elasticRes.action === 'draining-uploads'
          ? 'draining-uploads'
          : proRes.action === 'draining' || elasticRes.action === 'draining'
            ? 'draining'
            : (proRes.changed || elasticRes.changed ? 'scaled-down' : 'noop')
        return {
          changed: proRes.changed || elasticRes.changed,
          currentReplicas: proRes.currentReplicas + elasticRes.totalRunningReplicas,
          action,
          trigger,
          queue,
          decision,
        }
      }

      let targetMain = Math.max(0, Math.min(decision.desired, cfg.replicas))
      // low balance: no more machines; those running go on and stop as usual
      const balanceNow = await fetchBalance()
      const low = isBalanceLow(cfg, balanceNow)
      if (low && targetMain > mainReplicas) {
        targetMain = mainReplicas
        if (!lowBalanceNotified) {
          lowBalanceNotified = true
          ctx.log.warn(`AutoDL 余额 ￥${(Number(balanceNow?.assets ?? 0) / 1000).toFixed(2)} 低于下限 ￥${cfg.minBalanceYuan}，暂停开新机器`)
          ctx.notify('AutoDL 余额不足，已暂停扩容', `余额低于 ￥${cfg.minBalanceYuan}，充值后自动恢复`)
        }
      }
      else if (!low) {
        lowBalanceNotified = false
      }
      const result = cfg.backend === 'elastic'
        ? await executeElastic({ ctx, cfg, autodl, state, inventory, devices, pendingPacks, queue, desired: targetMain, decisionReason: decision.reason, ownedTokens: ownedTokensAfterPlan, tokenPlan, webToken: webInfo.token, now })
        : await executePro({ ctx, cfg, autodl, state, inventory, devices, pendingPacks, queue, desired: targetMain, decisionReason: decision.reason, ownedTokens: ownedTokensAfterPlan, tokenPlan, webToken: webInfo.token, now })

      let tailStopped = 0
      if (cfg.mode === 'auto' && cfg.autoScaleDown && queue.activeJobs > 0 && queue.pendingWork === 0) {
        const tail = await executeTailIdleShutdown({
          ctx, cfg, autodl, state, inventory, devices, pendingPacks, queue, ownedTokens: ownedTokensAfterPlan, now,
        })
        tailStopped = tail.stopped
      }
      else {
        state.deviceIdleSince = undefined
      }

      await saveReconcileState(ctx, state, beforeState)
      lastErrorMsg = ''
      await buildView({ prefetched })
      return {
        ...result,
        changed: result.changed || tailStopped > 0,
        action: tailStopped > 0 && result.action === 'noop' ? 'scaled-down' : result.action,
        trigger,
        queue,
        decision,
      }
    })
  }

  async function reconcile(trigger = 'timer'): Promise<void> {
    if (inFlight) {
      rerunRequested = true
      return inFlight
    }
    inFlight = (async () => {
      try {
        await runOnce(trigger)
      }
      catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        lastErrorMsg = msg
        ctx.log.error(`巡检/调度失败 (${trigger})：${msg}`)
        // Keep notification throttle in memory only — never read-fallback or overwrite
        // persisted business state (`autodl.v2`) from an error handler.
        const t = now()
        if (!lastErrorNotifiedAt || (t - lastErrorNotifiedAt) > 10 * 60_000) {
          lastErrorNotifiedAt = t
          ctx.notify('AutoDL 算力调度出错', msg)
        }
        await buildView().catch(() => {})
      }
      finally {
        inFlight = null
        if (rerunRequested) {
          rerunRequested = false
          void reconcile('coalesced')
        }
      }
    })()
    return inFlight
  }

  const actions = {
    async launch(params: {
      backend?: string
      gpuPreset?: string
      proDataCenter?: string
      elasticDataCenter?: string
      dataCenter?: string
      count?: number
    } = {}): Promise<ActionResult> {
      return runExclusive(async () => {
        const state = await loadState(ctx)
        if (state.draining) {
          throw new Error('正在执行全部排空，排空完成前禁止手动开机；请等待排空确认关机后再操作')
        }
        const webInfo = await resolveWebToken(state)
        const tokenPlan = await resolveTokenInstall(ctx, cfg, state)
        const res = await executeLaunch({ ctx, cfg, autodl, state, params, tokenPlan, webToken: webInfo.token, now })
        const view = await buildView({ forceBalance: true })
        return { message: res.message, view }
      })
    },

    async stopInstance(params: { kind?: string, uuid?: string, deploymentUuid?: string } = {}): Promise<ActionResult> {
      return runExclusive(async () => {
        const state = await loadState(ctx)
        const res = await executeStopInstance({ ctx, autodl, state, params })
        const view = await buildView()
        return { message: res.message, view }
      })
    },

    async blacklistContainer(params: { uuid?: string, deploymentUuid?: string, comment?: string } = {}): Promise<ActionResult> {
      return runExclusive(async () => {
        const state = await loadState(ctx)
        const res = await executeBlacklistContainer({ ctx, autodl, state, params, now })
        const view = await buildView()
        return { message: res.message, view }
      })
    },

    async releaseInstance(params: { uuid?: string } = {}): Promise<ActionResult> {
      return runExclusive(async () => {
        const state = await loadState(ctx)
        const res = await executeReleaseInstance({ ctx, autodl, state, params })
        const view = await buildView()
        return { message: res.message, view }
      })
    },

    async drainAll(): Promise<ActionResult> {
      return runExclusive(async () => {
        const state = await loadState(ctx)
        const queue = await inspectQueue(ctx.api)
        const tokens = ownedTokenIds(state)
        const devices = await inspectManagedDevices(ctx.api, tokens)
        const pendingPacks = devices.all.length > 0
          ? await inspectPendingFramePacks(ctx.api, devices.all.map(d => d.id), queue.recentJobIds, queue.truncated)
          : { count: 0, totalBytes: 0, sentBytes: 0, packs: [], incomplete: Boolean(queue.truncated) }
        const res = await executeDrainAll({ ctx, cfg, autodl, state, queue, devices, pendingPacks, ownedTokens: tokens, now })
        const view = await buildView({ forceBalance: Boolean(res.forceBalance), prefetched: { queue, devices, pendingPacks } })
        return { message: res.message, view }
      })
    },

    async togglePause(): Promise<ActionResult> {
      const pausedNow = await runExclusive(async () => {
        const state = await loadState(ctx)
        state.paused = !state.paused
        if (state.paused) state.idleSince = null
        await saveState(ctx, state)
        ctx.log(state.paused ? '已暂停自动调度（余额与实例监控继续运行）' : '已恢复自动调度')
        return state.paused
      })
      if (!pausedNow) {
        await reconcile('action:resume')
      }
      const view = await buildView()
      return {
        message: pausedNow ? '已暂停自动调度（继续监控余额与实例）' : '已恢复自动调度',
        view,
      }
    },

    async refresh(): Promise<ActionResult> {
      const view = await buildView({ forceBalance: true })
      return { message: '已刷新 AutoDL 状态与余额', view }
    },

    async resetWebToken(): Promise<ActionResult> {
      return runExclusive(async () => {
        const state = await loadState(ctx)
        state.workerWebToken = generateWorkerWebToken()
        await saveState(ctx, state)
        ctx.log('已重置 6006 统一登录密钥（新开或重启的 AutoDL 容器生效）')
        const view = await buildView()
        return { message: '已重置 6006 登录密钥（新开或重启容器生效）', view }
      })
    },

    async resetSshKey(): Promise<ActionResult> {
      return runExclusive(async () => {
        const state = await loadState(ctx)
        state.sshKey = generateSshKey()
        await saveState(ctx, state)
        ctx.log('已重新生成 SSH 密钥（之后新开的机器生效）')
        const view = await buildView()
        return { message: '已重新生成 SSH 密钥（之后新开的机器生效）', view }
      })
    },

    async pruneMissing(params: { uuids?: string[] } = {}): Promise<ActionResult> {
      return runExclusive(async () => {
        const state = await loadState(ctx)
        const confirmedUuids = Array.isArray(params.uuids) ? params.uuids : []
        const res = await executePruneMissing({ ctx, autodl, state, confirmedUuids })
        const view = await buildView()
        return { message: res.message, view }
      })
    },

    async unlockPending(params: { opIds?: string[] } = {}): Promise<ActionResult> {
      return runExclusive(async () => {
        const state = await loadState(ctx)
        const confirmedOpIds = Array.isArray(params.opIds) ? params.opIds : []
        const res = await executeUnlockPending({ ctx, state, confirmedOpIds })
        const view = await buildView()
        return { message: res.message, view }
      })
    },

    async cleanupOfflineDevices(params: { deviceIds?: string[] } = {}): Promise<ActionResult> {
      return runExclusive(async () => {
        const state = await loadState(ctx)
        const confirmedDeviceIds = Array.isArray(params.deviceIds) ? params.deviceIds : []
        const [queue, tokenDiag] = await Promise.all([
          inspectQueue(ctx.api),
          inspectTokenDiagnostic(ctx.api, cfg, state),
        ])
        const tokenIds = [...new Set([...ownedTokenIds(state), ...(tokenDiag.tokenId ? [tokenDiag.tokenId] : [])])]
        const devices = await inspectManagedDevices(ctx.api, tokenIds)
        const pendingPacks = devices.all.length > 0
          ? await inspectPendingFramePacks(ctx.api, devices.all.map(d => d.id), queue.recentJobIds, queue.truncated)
          : { count: 0, totalBytes: 0, sentBytes: 0, packs: [], incomplete: Boolean(queue.truncated) }
        const hasPro = (state.proInstances?.length ?? 0) > 0 || (state.manualProInstances?.length ?? 0) > 0
        const hasElastic = Boolean(state.deploymentUuid) || (state.extraDeployments?.length ?? 0) > 0
        const inventory = (hasPro || hasElastic)
          ? await fetchCloudInventory(autodl, state, { pro: hasPro, elastic: hasElastic, failSoft: false })
          : undefined
        const res = await executeCleanupOfflineDevices({ ctx, state, devices, pendingPacks, confirmedDeviceIds, inventory })
        const view = await buildView()
        return { message: res.message, view }
      })
    },
  }

  const actionForm = {
    async launch(values: Record<string, unknown> = {}): Promise<ActionFormResult> {
      const backend = values.backend === 'elastic' || values.backend === 'pro' ? values.backend : cfg.backend
      const defaultProDc = cfg.dataCenter || 'beijingDC2'
      const defaultElasticDc = cfg.dataCenter && cfg.dataCenter !== 'auto' ? cfg.dataCenter : 'beijingDC2'
      const region = backend === 'elastic'
        ? (typeof values.elasticDataCenter === 'string' && values.elasticDataCenter ? values.elasticDataCenter : defaultElasticDc)
        : (typeof values.proDataCenter === 'string' && values.proDataCenter ? values.proDataCenter : defaultProDc)
      const stock = (backend === 'pro' && region === 'auto')
        ? await fetchAllRegionsMergedStock()
        : await fetchRegionStock(region)
      return buildDynamicLaunchForm({ cfg, values, stock, region })
    },
  }

  return { reconcile, runOnce, buildView, actions, actionForm }
}
