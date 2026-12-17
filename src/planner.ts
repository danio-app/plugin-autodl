/**
 * Pure scaling decision planner.
 * Separates total running capacity (used for idle detection) from main pool target
 * replicas, and explicitly distinguishes 'hold' vs 'scale' vs 'drain' operations.
 */

import type { ParsedConfig } from './config.ts'
import type { ManagedDevices, QueueSnapshot } from './snapshot.ts'
import type { PluginStateData } from './state.ts'

export interface ScaleDecision {
  op: 'hold' | 'scale' | 'drain'
  desired: number
  idleSince: number | null
  reason: string
}

export function computeDesired(
  cfg: ParsedConfig,
  queue: Pick<QueueSnapshot, 'activeJobs' | 'remainingFrames' | 'demandReplicas'> & { truncated?: boolean },
  devices: Pick<ManagedDevices, 'busy' | 'online'>,
  currentReplicas: number,
  state: PluginStateData,
  nowMs: number,
  mainReplicas = currentReplicas,
  // machines of retiring deployments (an older danio version) still
  // running: a manual target counts them, the main pool makes up the rest
  retiring = 0,
): ScaleDecision {
  if (state.draining) {
    return { op: 'drain', desired: 0, idleSince: null, reason: 'manual-drain' }
  }

  const knownDemand = typeof queue.demandReplicas === 'number' && Number.isFinite(queue.demandReplicas)
    ? Math.max(0, Math.trunc(queue.demandReplicas))
    : undefined
  const hasWork = devices.busy.length > 0 || (knownDemand !== undefined ? knownDemand > 0 : queue.activeJobs > 0)
  // The task list wasn't read to its end and showed nothing to render: a
  // task further on may be waiting. Not idle: its time doesn't run.
  const unseen = !hasWork && queue.truncated === true

  if (cfg.mode === 'manual') {
    const manualTarget = Math.max(0, cfg.replicas - Math.max(0, retiring))
    if (cfg.replicas <= 0) return { op: 'scale', desired: 0, idleSince: null, reason: 'manual-zero' }
    if (!cfg.autoScaleDown) return { op: 'scale', desired: manualTarget, idleSince: null, reason: 'manual-target' }
    if (hasWork) return { op: 'scale', desired: manualTarget, idleSince: null, reason: 'manual-active' }
    if (unseen) return { op: 'scale', desired: manualTarget, idleSince: null, reason: 'queue-incomplete' }
    const idleSince = state.idleSince ?? nowMs
    if ((nowMs - idleSince) >= cfg.idleShutdownMinutes * 60_000) {
      return { op: 'drain', desired: 0, idleSince, reason: 'idle-shutdown' }
    }
    return { op: 'scale', desired: manualTarget, idleSince, reason: 'manual-idle-grace' }
  }

  if (cfg.replicas === 0) {
    // Monitor-only auto mode (maxReplicas === 0): never auto-launch or resize main,
    // only drain all running instances after idleShutdownMinutes if autoScaleDown is enabled.
    if (currentReplicas === 0) return { op: 'hold', desired: 0, idleSince: null, reason: 'auto-cap-zero' }
    if (hasWork || !cfg.autoScaleDown) return { op: 'hold', desired: mainReplicas, idleSince: null, reason: 'auto-cap-hold' }
    if (unseen) return { op: 'hold', desired: mainReplicas, idleSince: null, reason: 'queue-incomplete' }
    const idleSince = state.idleSince ?? nowMs
    if ((nowMs - idleSince) >= cfg.idleShutdownMinutes * 60_000) {
      return { op: 'drain', desired: 0, idleSince, reason: 'idle-shutdown' }
    }
    return { op: 'hold', desired: mainReplicas, idleSince, reason: 'auto-idle-grace' }
  }

  if (hasWork) {
    // Cap total AutoDL capacity (main pool + manually launched extra/Pro instances) to
    // min(cfg.replicas, effectiveDemand) so manual instances already handling the job
    // do not cause the auto pool to open redundant machines on top of them, while never
    // shrinking already-running main capacity mid-job.
    const otherRunning = Math.max(0, currentReplicas - mainReplicas)
    const effectiveDemand = knownDemand !== undefined
      ? Math.max(knownDemand, devices.busy.length)
      : cfg.replicas
    const totalWant = Math.min(cfg.replicas, effectiveDemand)
    const neededForMain = Math.max(0, totalWant - otherRunning)
    const desired = Math.min(cfg.replicas, Math.max(mainReplicas, neededForMain))
    if (desired === 0 && mainReplicas === 0) {
      return { op: 'hold', desired: 0, idleSince: null, reason: 'auto-covered-by-running' }
    }
    return { op: 'scale', desired, idleSince: null, reason: 'auto-active-queue' }
  }
  if (!cfg.autoScaleDown) return { op: 'hold', desired: mainReplicas, idleSince: null, reason: 'auto-hold' }
  if (currentReplicas === 0) return { op: 'hold', desired: 0, idleSince: null, reason: 'auto-idle-zero' }
  if (unseen) return { op: 'hold', desired: mainReplicas, idleSince: null, reason: 'queue-incomplete' }
  const idleSince = state.idleSince ?? nowMs
  if ((nowMs - idleSince) >= cfg.idleShutdownMinutes * 60_000) {
    return { op: 'drain', desired: 0, idleSince, reason: 'idle-shutdown' }
  }
  return { op: 'hold', desired: mainReplicas, idleSince, reason: 'auto-idle-grace' }
}
