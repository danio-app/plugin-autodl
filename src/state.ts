/**
 * Persisted plugin state, worker web token management, and unified pre-create intent journal.
 */

import { randomBytes } from 'node:crypto'
import type { PluginContext } from '@danio-app/plugin'
import { AutoDLError } from './autodl.ts'
import type { AutoDLSettings, ParsedConfig } from './config.ts'
import { generateSshKey, type SshKey } from './sshkey.ts'

export const STATE_KEY = 'autodl.v2'

export type PendingOpKind = 'pro-auto' | 'pro-manual' | 'elastic-auto' | 'elastic-manual'

export interface PendingOp {
  id: string
  kind: PendingOpKind
  at: number
  name?: string
}

export interface ContainerFailTrack {
  /** Number of unhealthy sightings (error/failed/exited or stuck-boot checks). */
  count: number
  /** Timestamp (ms) when this container was first observed booting or unhealthy. */
  firstAt: number
  /** Timestamp (ms) of the latest sighting. */
  lastAt: number
  reason?: string
}

export interface PluginStateData {
  tokenId?: string
  tokenName?: string
  /** All device token IDs that still have tracked cloud resources (prevents token switches from hiding busy/uploading devices). */
  trackedTokenIds?: string[]
  deploymentUuid?: string
  extraDeployments?: string[]
  /**
   * Main deployments of an older danio version, kept among extraDeployments
   * while their machines render: never scaled up again, stopped with the
   * main pool, deleted once at 0. New machines come from a new main
   * deployment on the host's version.
   */
  retiringDeployments?: string[]
  /**
   * Retiring deployments replaced because the GPU, region, image, price or
   * host changed: the new deployment opens what is wanted at once, they
   * count for nothing of it. Their machines go on until its own are there,
   * one for one, then go once done with the chunk in hand (retireReplaced).
   */
  replacedDeployments?: string[]
  /**
   * The main deployment's stopped containers seen while it was at 0:
   * AutoDL goes on listing them, but they hold none of its slots.
   */
  freedContainers?: string[]
  templateHash?: string
  /** computeRebuildHash of the deployment's template: what needs a new deployment when changed. */
  templateRebuildHash?: string
  /** Since when scaling up waits for the old deployment to reach 0 before a rebuild. */
  templateWaitSince?: number
  proInstances?: string[]
  manualProInstances?: string[]
  idleSince?: number | null
  /** Per-device idle start timestamps (ms) used for individual tail scale-down when no pending work remains. */
  deviceIdleSince?: Record<string, number>
  paused?: boolean
  draining?: boolean
  /** Timestamp when current drain started (for long-drain warning notice). */
  drainStartedAt?: number
  /** Last stop-command timestamp per resource UUID to throttle retries while waiting for cloud shutdown confirmation. */
  drainSentAt?: Record<string, number>
  /** Device IDs that had render=true before the plugin paused them during auto-pool scale-down (safe to restore once stopped). */
  pluginPausedDeviceIds?: string[]
  /**
   * Devices whose machine was told to danio as gone (POST devices/{id}/gone),
   * with the disk said: told once per stop or release, forgotten once the
   * device is online again.
   */
  goneReported?: Record<string, 'kept' | 'lost'>
  /** Unhealthy elastic container sighting counters for automatic 24h host blacklisting. */
  containerFailCounts?: Record<string, ContainerFailTrack>
  /** Container UUIDs whose hosts were blacklisted (timestamp ms, pruned after 24h) for dedupe & rate limiting. */
  blacklistedContainers?: Record<string, number>
  workerWebToken?: string
  /**
   * The SSH key machines started from now on let in (sshkey.ts): made at
   * the first load, made again by resetSshKey.
   */
  sshKey?: SshKey
  pendingOps?: PendingOp[]
  /** Legacy fields kept for seamless reading of pre-0.6.0 persisted state. */
  pendingProCreate?: { opId: string, at: number }
  pendingElasticCreate?: { opId: string, at: number }
  lastDesired?: number
  lastErrorAt?: number
}

export function hasTrackedResources(state: PluginStateData): boolean {
  return (state.proInstances?.length ?? 0) > 0
    || (state.manualProInstances?.length ?? 0) > 0
    || Boolean(state.deploymentUuid)
    || (state.extraDeployments?.length ?? 0) > 0
}

/** Return all device token IDs associated with currently tracked resources (current + preserved previous tokens). */
export function ownedTokenIds(state: PluginStateData): string[] {
  const ids = new Set<string>()
  if (state.tokenId) ids.add(state.tokenId)
  if (Array.isArray(state.trackedTokenIds)) {
    for (const id of state.trackedTokenIds) {
      if (id) ids.add(id)
    }
  }
  return [...ids]
}

export function pruneTrackedTokensIfEmpty(state: PluginStateData): void {
  if (!hasTrackedResources(state) && listPendingOps(state).length === 0) {
    state.trackedTokenIds = undefined
  }
}

/** Record an active device token without losing previously owned tokens while old resources or pending creates still exist. */
export function recordActiveToken(state: PluginStateData, tokenId: string, tokenName?: string): void {
  const prev = state.tokenId
  const keepHistory = hasTrackedResources(state) || listPendingOps(state).length > 0
  const tracked = new Set<string>(
    keepHistory && Array.isArray(state.trackedTokenIds) ? state.trackedTokenIds.filter(Boolean) : [],
  )
  if (keepHistory && prev && prev !== tokenId) {
    tracked.add(prev)
  }
  if (tokenId) tracked.add(tokenId)
  state.tokenId = tokenId
  if (tokenName !== undefined) state.tokenName = tokenName
  state.trackedTokenIds = tracked.size > 0 ? [...tracked] : undefined
}

export function generateWorkerWebToken(): string {
  // 24 random bytes → 32 URL-safe base64url characters (meets danio's 32-char DANIO_TOKEN minimum)
  return randomBytes(24).toString('base64url')
}

export function ensureWorkerWebToken(
  state: PluginStateData,
  cfg: Pick<ParsedConfig, 'exposeWeb6006' | 'workerWebToken'>,
): { token: string, source: 'custom' | 'generated' | 'disabled', dirty: boolean } {
  if (!cfg.exposeWeb6006) {
    return { token: '', source: 'disabled', dirty: false }
  }
  if (cfg.workerWebToken && cfg.workerWebToken.length >= 32) {
    return { token: cfg.workerWebToken, source: 'custom', dirty: false }
  }
  if (typeof state.workerWebToken === 'string' && state.workerWebToken.length >= 32) {
    return { token: state.workerWebToken, source: 'generated', dirty: false }
  }
  const tok = generateWorkerWebToken()
  state.workerWebToken = tok
  return { token: tok, source: 'generated', dirty: true }
}

/** Collect all active pending creation intents (including legacy v0.5.4 fields). */
export function listPendingOps(state: PluginStateData): PendingOp[] {
  const ops: PendingOp[] = Array.isArray(state.pendingOps) ? [...state.pendingOps] : []
  const seen = new Set(ops.map(o => o.id))
  if (state.pendingProCreate?.opId && !seen.has(state.pendingProCreate.opId)) {
    ops.push({ id: state.pendingProCreate.opId, kind: 'pro-auto', at: state.pendingProCreate.at })
    seen.add(state.pendingProCreate.opId)
  }
  if (state.pendingElasticCreate?.opId && !seen.has(state.pendingElasticCreate.opId)) {
    ops.push({ id: state.pendingElasticCreate.opId, kind: 'elastic-auto', at: state.pendingElasticCreate.at })
  }
  return ops
}

export function pendingOpsForBackend(state: PluginStateData, backend: 'pro' | 'elastic'): PendingOp[] {
  return listPendingOps(state).filter(op =>
    backend === 'pro'
      ? (op.kind === 'pro-auto' || op.kind === 'pro-manual')
      : (op.kind === 'elastic-auto' || op.kind === 'elastic-manual'),
  )
}

export function removePendingOpsById(state: PluginStateData, idsToRemove: Set<string>): number {
  const before = listPendingOps(state)
  const kept = before.filter(op => !idsToRemove.has(op.id))
  const removed = before.length - kept.length
  state.pendingOps = kept.length > 0 ? kept : undefined
  if (state.pendingProCreate?.opId && idsToRemove.has(state.pendingProCreate.opId)) {
    state.pendingProCreate = undefined
  }
  if (state.pendingElasticCreate?.opId && idsToRemove.has(state.pendingElasticCreate.opId)) {
    state.pendingElasticCreate = undefined
  }
  return removed
}

export function clearAllPendingOps(state: PluginStateData): number {
  const count = listPendingOps(state).length
  state.pendingOps = undefined
  state.pendingProCreate = undefined
  state.pendingElasticCreate = undefined
  return count
}

export async function loadState(ctx: Pick<PluginContext<AutoDLSettings>, 'state'>): Promise<PluginStateData> {
  const s = await ctx.state.get<PluginStateData>(STATE_KEY)
  const state: PluginStateData = (s && typeof s === 'object') ? { ...s } : {}
  if (!state.sshKey?.public) {
    // made once and kept at once: every load after has this one
    state.sshKey = await (sshKeyInit.get(ctx.state) ?? makeSshKey(ctx))
  }
  return state
}

// one key made at a time per plugin state, whoever loads first
const sshKeyInit = new WeakMap<object, Promise<SshKey>>()

function makeSshKey(ctx: Pick<PluginContext<AutoDLSettings>, 'state'>): Promise<SshKey> {
  const p = (async () => {
    const latest = (await ctx.state.get<PluginStateData>(STATE_KEY)) ?? {}
    if (latest.sshKey?.public) return latest.sshKey
    const key = generateSshKey()
    await ctx.state.set(STATE_KEY, { ...latest, sshKey: key })
    return key
  })().finally(() => sshKeyInit.delete(ctx.state))
  sshKeyInit.set(ctx.state, p)
  return p
}

export async function saveState(
  ctx: Pick<PluginContext<AutoDLSettings>, 'state'>,
  state: PluginStateData,
): Promise<void> {
  await ctx.state.set(STATE_KEY, state)
}

/**
 * Merge reconcile-computed state with the latest stored state so concurrent
 * interactive actions (togglePause, resetWebToken, launch) are never clobbered,
 * while still honoring intentional removals (e.g. released Pro instances).
 */
export async function saveReconcileState(
  ctx: Pick<PluginContext<AutoDLSettings>, 'state'>,
  next: PluginStateData,
  before: PluginStateData,
): Promise<void> {
  const latest = await loadState(ctx)
  const beforeManual = new Set(before.manualProInstances ?? [])
  const beforeExtra = new Set(before.extraDeployments ?? [])
  const addedManual = (latest.manualProInstances ?? []).filter(id => !beforeManual.has(id))
  const addedExtra = (latest.extraDeployments ?? []).filter(id => !beforeExtra.has(id))
  const merged: PluginStateData = {
    ...latest,
    ...next,
    paused: latest.paused,
    workerWebToken: latest.workerWebToken || next.workerWebToken,
  }
  if (addedManual.length > 0) {
    merged.manualProInstances = [...new Set([...(next.manualProInstances ?? []), ...addedManual])]
  }
  if (addedExtra.length > 0) {
    merged.extraDeployments = [...new Set([...(next.extraDeployments ?? []), ...addedExtra])]
  }
  await saveState(ctx, merged)
}

/**
 * Unified pre-create intent journal for all cloud create operations (auto and manual,
 * Pro and Elastic):
 *   1. Persist pending intent BEFORE invoking the cloud create API.
 *   2. If cloud create fails with an explicit AutoDLError (e.g. out-of-stock / HTTP 4xx),
 *      clear the pending intent so transient rejections do not permanently lock scaling.
 *      Ambiguous errors (network timeout, etc.) leave the intent persisted.
 *   3. After cloud create succeeds, register the UUID, clear the pending intent, and
 *      persist. If post-create save fails, the pre-create intent remains on disk and
 *      blocks subsequent auto/manual creates from double-provisioning.
 */
export async function executeWithCreateIntent<T extends string>(opts: {
  ctx: Pick<PluginContext<AutoDLSettings>, 'state'>
  state: PluginStateData
  op: PendingOp
  label: string
  create: () => Promise<T>
  onCreated: (uuid: T) => void
}): Promise<T> {
  const { ctx, state, op, label, create, onCreated } = opts
  const ops = listPendingOps(state)
  ops.push(op)
  state.pendingOps = ops
  await saveState(ctx, state)

  let uuid: T
  try {
    uuid = await create()
    if (typeof uuid !== 'string' || !uuid.trim()) {
      throw new AutoDLError(`创建 ${label} 未返回有效 UUID，已保留待核对锁定`, {
        code: 'EmptyUuid',
        outcome: 'uncertain',
      })
    }
  }
  catch (err) {
    // Only unlock when the provider explicitly rejected the request with a structured
    // non-transient error; timeouts, 5xx/gateway errors, malformed bodies, and empty UUIDs
    // keep the pending intent locked so the next tick never double-creates.
    if (err instanceof AutoDLError && err.outcome === 'rejected') {
      const remaining = listPendingOps(state).filter(item => item.id !== op.id)
      state.pendingOps = remaining.length > 0 ? remaining : undefined
      await saveState(ctx, state).catch(() => {})
    }
    throw err
  }

  onCreated(uuid)
  const remaining = listPendingOps(state).filter(item => item.id !== op.id)
  state.pendingOps = remaining.length > 0 ? remaining : undefined
  try {
    await saveState(ctx, state)
  }
  catch (saveErr) {
    const msg = saveErr instanceof Error ? saveErr.message : String(saveErr)
    throw new Error(`已创建 ${label} ${uuid}，但保存状态失败（已锁定自动补开防止多开）：${msg}`)
  }
  return uuid
}
