/**
 * Unified read-only snapshot collection for danio queue/devices/frame-packs/tokens
 * and AutoDL cloud inventory (Pro instances + elastic deployments).
 */

import type {
  DanioAPI,
  Device,
  FramePack,
  JobDetail,
  JobSummary,
  NewToken,
  Page,
  PluginContext,
  Token,
} from '@danio-app/plugin'
import type { AutoDLClientLike, AutoDLContainer, AutoDLDeployment, AutoDLProInstance } from './autodl.ts'
import {
  DEFAULT_FS_SHARED_DIR,
  DEFAULT_TMP_CACHE_DIR,
  DEFAULT_TMP_WORK_DIR,
  parseDanioInstallCommand,
  pickHttpsInstall,
  type ParsedInstallCommand,
} from './bootstrap.ts'
import type { AutoDLSettings, ParsedConfig } from './config.ts'
import { recordActiveToken, type PluginStateData } from './state.ts'

// A token's install command changes only when the token or the host's
// addresses do; each read shows its secret and danio logs that, so it is
// read again at most every INSTALL_TTL_MS (or when the token changed).
export const INSTALL_TTL_MS = 10 * 60_000
const installCache = new Map<string, { key: string, at: number, payload: NewToken }>()

export async function readTokenInstall(api: DanioAPI, token: Token, now = Date.now()): Promise<NewToken> {
  const key = [token.access, token.multi, token.render, token.name].join('|')
  const hit = installCache.get(token.id)
  if (hit && hit.key === key && now - hit.at < INSTALL_TTL_MS) return hit.payload
  const payload = await api.get<NewToken>(`/api/v1/tokens/${token.id}/install`)
  installCache.set(token.id, { key, at: now, payload })
  return payload
}

export function forgetTokenInstalls(): void {
  installCache.clear()
}

export interface ActiveJobEntry {
  id: string
  state: 'queued' | 'running'
  summary: JobSummary
}

export interface QueueSnapshot {
  totalJobs: number
  queuedJobs: number
  runningJobs: number
  activeJobs: number
  remainingFrames: number
  recentJobIds: string[]
  truncated?: boolean
  activeJobEntries?: ActiveJobEntry[]
  demandReplicas?: number
  /** Claimable unassigned work (pending/stale chunks or unsplit queued jobs); undefined when unknown. */
  pendingWork?: number
}

export interface PendingFramePacks {
  count: number
  totalBytes: number
  sentBytes: number
  packs: FramePack[]
  incomplete?: boolean
}

export interface ManagedDevices {
  all: Device[]
  online: Device[]
  busy: Device[]
  onlineIdle: Device[]
  offline: Device[]
}

export interface TokenPlan {
  tokenId: string
  tokenName: string
  install: ParsedInstallCommand
}

export interface TokenDiagnostic {
  status: 'ready' | 'auto-create' | 'warning' | 'error'
  tokenId?: string
  tokenLabel: string
  detail: string
  address: string
  cacheDir: string
  workDir: string
  sharedCacheDir: string
  source: string
  warning?: string
  error?: string
}

export interface CloudInventory {
  proListOk: boolean
  depListOk: boolean
  knownPro: string[]
  manualPro: string[]
  managedPro: AutoDLProInstance[]
  runningPro: AutoDLProInstance[]
  stoppedPro: AutoDLProInstance[]
  /** Listed Pro instances whose status is missing, transitional, or unrecognized (counted as occupied capacity). */
  unknownPro: AutoDLProInstance[]
  missingPro: string[]
  /** Running + unknown-status Pro instances plus missing tracked Pro UUIDs across both auto and manual pools. */
  proCapacityCount: number
  /** Auto-managed Pro pool (strictly excludes manualProInstances). */
  autoRunningPro: AutoDLProInstance[]
  autoStoppedPro: AutoDLProInstance[]
  autoUnknownPro: AutoDLProInstance[]
  autoMissingPro: string[]
  autoProCapacityCount: number
  /** Manual temporary Pro pool. */
  manualRunningPro: AutoDLProInstance[]
  manualStoppedPro: AutoDLProInstance[]
  mainDep?: AutoDLDeployment
  mainDepMissing: boolean
  /** Main deployment effective replicas: live containers plus slots not yet made (dead containers' slots not counted); max(declared, live) when its containers are not known. */
  mainReplicas: number
  /** Main deployment's containers stopped by AutoDL (out of credit) still holding replica slots. */
  mainDeadSlots: number
  /** True when mainDep is listed as non-stopped but replica_num is missing or container inspection failed. */
  mainDepUncertain: boolean
  extraDeps: AutoDLDeployment[]
  runningExtraDeps: AutoDLDeployment[]
  extraRunningReplicas: number
  /** Retiring (older version) deployments still running, and their replicas: part of the extras above. */
  runningRetiringDeps: AutoDLDeployment[]
  retiringRunningReplicas: number
  /** Of those, the replaced ones (state.replacedDeployments) still running, and their replicas. */
  runningReplacedDeps: AutoDLDeployment[]
  replacedRunningReplicas: number
  /** Retiring deployments confirmed at 0: to delete. */
  stoppedRetiringDeps: AutoDLDeployment[]
  /** Opened by hand (开机…) and stopped for good: at 0, every container known to be stopped. */
  stoppedManualDeps: AutoDLDeployment[]
  missingDeps: string[]
  /** Owned deployments whose non-stopped status/missing replica_num/container read failure could not confirm stopped. */
  uncertainDepIds: string[]
  /** Live containers keyed by deployment UUID (when listDeploymentContainers is available). */
  elasticContainersByDep: Record<string, AutoDLContainer[]>
  /** Main + extra running elastic replicas, plus missing and uncertain deployments. */
  elasticTotalRunning: number
  /** Deterministic combined list of missing tracked Pro and elastic UUIDs. */
  allMissingIds: string[]
  /** Owned deployments visible in cloud listing (main + extras). */
  managedDeps: AutoDLDeployment[]
}

export function accessLabel(access?: string): string {
  if (access === 'none') return '仅渲染'
  if (access === 'viewer') return '可查看'
  if (access === 'station') return '可提交'
  if (access === 'admin') return '可管理'
  return access || '未知'
}

export function isProActiveStatus(status?: string): boolean {
  const s = String(status ?? '').toLowerCase()
  return s === 'running' || s === 'starting' || s === 'creating' || s === 'pulling' || s === 'scheduling'
}

export function isProStoppedStatus(status?: string): boolean {
  const s = String(status ?? '').toLowerCase()
  return s === 'shutdown' || s === 'stopped'
}

export async function inspectQueue(api: DanioAPI): Promise<QueueSnapshot> {
  const all: JobSummary[] = []
  let cursor = ''
  let truncated = false
  for (let page = 0; page < 50; page++) {
    const qs = cursor ? `?limit=100&cursor=${encodeURIComponent(cursor)}` : '?limit=100'
    const res = await api.get<Page<JobSummary>>(`/api/v1/jobs${qs}`)
    const items = Array.isArray(res?.items) ? res.items : []
    all.push(...items)
    if (!res?.next) {
      cursor = ''
      break
    }
    cursor = res.next
    if (page === 49) truncated = true
  }

  let queuedJobs = 0
  let runningJobs = 0
  let remainingFrames = 0
  const activeJobEntries: ActiveJobEntry[] = []

  const visit = (job: JobSummary) => {
    const st = job?.render?.state
    if (st === 'queued') queuedJobs++
    else if (st === 'running') runningJobs++
    if (st === 'queued' || st === 'running') {
      remainingFrames += Math.max(0, (job.total ?? 0) - (job.frames ?? 0))
      const id = job?.job?.id ?? (job as unknown as { id?: string }).id ?? ''
      activeJobEntries.push({ id, state: st, summary: job })
    }
    if (Array.isArray(job?.cameras)) {
      for (const cam of job.cameras) visit(cam)
    }
  }
  for (const j of all) visit(j)

  const recentJobIds: string[] = []
  for (const j of all) {
    const mainId = j?.job?.id ?? (j as unknown as { id?: string }).id ?? ''
    if (mainId) recentJobIds.push(mainId)
    if (Array.isArray(j?.cameras)) {
      for (const cam of j.cameras) {
        const camId = cam?.job?.id ?? (cam as unknown as { id?: string }).id ?? ''
        if (camId) recentJobIds.push(camId)
      }
    }
  }

  return {
    totalJobs: all.length,
    queuedJobs,
    runningJobs,
    activeJobs: queuedJobs + runningJobs,
    remainingFrames,
    recentJobIds,
    truncated,
    activeJobEntries,
  }
}

/**
 * Estimate how many parallel chunks a job will split into from its JobSummary settings
 * before the scheduler creates live chunks. Returns null when settings are unavailable
 * so callers fail safe to uncapped scaling.
 */
export function estimateJobChunks(summary?: JobSummary | null): number | null {
  const settings = summary?.job?.settings
  if (!settings || typeof settings !== 'object') return null
  const chunkSize = Number(settings.chunkSize ?? 0)
  const totalFrames = Math.max(0, Number(summary?.total ?? 0))
  const doneFrames = Math.max(0, Number(summary?.frames ?? 0))
  const oldFrames = Math.max(0, Number((summary as { oldFrames?: number } | null | undefined)?.oldFrames ?? 0))
  const remaining = Math.max(0, totalFrames - doneFrames)

  if (totalFrames > 0 && remaining === 0 && oldFrames === 0) {
    // All frames of the current render version are already rendered (stitching phase,
    // whether render.state is 'running' or 'queued' after retry/resume): at most 1 worker is needed.
    return 1
  }

  if (!settings.fixedCamera && Array.isArray(settings.shots) && settings.shots.length > 0) {
    let chunks = 0
    for (const sh of settings.shots) {
      const start = Number(sh?.start ?? 0)
      const end = Number(sh?.end ?? start)
      const len = Math.max(1, end - start + 1)
      chunks += chunkSize > 0 ? Math.ceil(len / chunkSize) : 1
    }
    return Math.max(1, chunks)
  }
  if (chunkSize > 0) {
    const base = remaining > 0 ? remaining : totalFrames
    return Math.max(1, base > 0 ? Math.ceil(base / chunkSize) : 1)
  }
  // chunkSize === 0 means one chunk per shot; without multi-shot markers, the job is 1 chunk.
  return 1
}

/** What a host from 0.1.2-rc.16 on says in its task list of a queued or rendering task's chunks. */
interface JobWork {
  pending: number
  pinned?: Record<string, number>
  running?: Record<string, number>
  again: number
  rerendering: number
}

interface ChunkDemand {
  /** Some chunks wait, render or render again, ours or not: the task is split into chunks. */
  split: boolean
  /** Waiting chunks our machines can take. */
  pending: number
  /** Chunks our machines render now. */
  running: number
  /** Chunks the frames chosen to render again will make. */
  again: number
  /** Frames chosen to render again. */
  rerendering: number
}

function isCount(n: unknown): n is number {
  return typeof n === 'number' && Number.isFinite(n) && n >= 0
}

/** The list's own counts; undefined when the host doesn't give them (older) or they aren't what they should be. */
function demandFromWork(summary: JobSummary | undefined, managed: Set<string>): ChunkDemand | undefined {
  const work = (summary as { work?: JobWork } | undefined)?.work
  if (!work || !isCount(work.pending) || !isCount(work.again) || !isCount(work.rerendering)) return undefined
  const pinned = Object.entries(work.pinned ?? {})
  const running = Object.entries(work.running ?? {})
  if (![...pinned, ...running].every(([, n]) => isCount(n))) return undefined
  const sum = (of: [string, number][], ours: boolean) =>
    of.reduce((total, [device, n]) => managed.has(device) === ours ? total + n : total, 0)
  return {
    split: work.pending > 0 || work.again > 0 || running.some(([, n]) => n > 0),
    pending: Math.max(0, work.pending - sum(pinned, false)),
    running: sum(running, true),
    again: work.again,
    rerendering: work.rerendering,
  }
}

function demandFromDetail(detail: JobDetail | undefined, chunkSize: number, managed: Set<string>): ChunkDemand {
  const out: ChunkDemand = {
    split: false,
    pending: 0,
    running: 0,
    again: 0,
    rerendering: Math.max(0, Number((detail as { rerendering?: number } | undefined)?.rerendering ?? 0)),
  }
  for (const ch of Array.isArray(detail?.chunks) ? detail.chunks : []) {
    if (!ch || ch.superseded) continue
    const stale = Number(ch.stale ?? 0)
    if (ch.state === 'pending') {
      out.split = true
      if (!(ch.pinned && ch.assignee && !managed.has(ch.assignee))) out.pending++
    }
    else if (ch.state === 'running') {
      out.split = true
      if (ch.assignee && managed.has(ch.assignee)) out.running++
    }
    else if (ch.state === 'done' && stale > 0) {
      out.split = true
      out.again += chunkSize > 0 ? Math.ceil(stale / chunkSize) : 1
    }
  }
  return out
}

/**
 * Compute how many AutoDL workers can usefully work on the active queue right now.
 * Counts claimable pending chunks plus chunks already running on AutoDL devices, from the task
 * list when the host says them there, else from each active task's details (older hosts);
 * falls back to estimateJobChunks() for queued jobs not yet split into chunks.
 * Returns undefined when demand cannot be determined (fail safe to maxReplicas).
 */
export async function inspectQueueDemand(
  api: DanioAPI,
  queue: QueueSnapshot,
  managedDeviceIds: string[],
  detailCache?: Map<string, JobDetail>,
  maxCap?: number,
): Promise<number | undefined> {
  if (queue.activeJobs <= 0) {
    queue.pendingWork = 0
    return 0
  }
  if (queue.truncated) {
    queue.pendingWork = undefined
    return undefined
  }
  const entries = queue.activeJobEntries
  if (!Array.isArray(entries) || entries.length === 0) {
    queue.pendingWork = undefined
    return undefined
  }

  const managedSet = new Set(managedDeviceIds)
  const cache = detailCache ?? new Map<string, JobDetail>()
  const stopAt = maxCap && maxCap > 0 ? maxCap : Number.POSITIVE_INFINITY
  let totalDemand = 0
  let pendingWork = 0
  let pendingUnknown = false

  for (const entry of entries) {
    if (totalDemand >= stopAt) {
      queue.pendingWork = pendingWork > 0 ? pendingWork : undefined
      return totalDemand
    }

    const chunkSize = Number(entry.summary?.job?.settings?.chunkSize ?? 0)
    let work = demandFromWork(entry.summary, managedSet)
    if (!work) {
      let detail: JobDetail | undefined
      if (entry.id) {
        detail = cache.get(entry.id)
        if (!detail) {
          try {
            detail = await api.get<JobDetail>(`/api/v1/jobs/${encodeURIComponent(entry.id)}`)
            if (detail) cache.set(entry.id, detail)
          }
          catch {
            detail = undefined
            pendingUnknown = true
          }
        }
      }
      work = demandFromDetail(detail, chunkSize, managedSet)
    }

    if (work.split) {
      totalDemand += work.pending + work.running + work.again
      pendingWork += work.pending + work.again
      continue
    }

    // No pending/running/stale chunks yet: either a newly queued job, a Version 2+ job whose
    // prior version's 'done' chunks are still present until the first device claims work,
    // or a job waiting to stitch (including a stitch-failed job resumed back to 'queued').
    const est = work.rerendering > 0
      ? Math.max(1, chunkSize > 0 ? Math.ceil(work.rerendering / chunkSize) : 1)
      : estimateJobChunks(entry.summary)
    if (est === null) {
      queue.pendingWork = undefined
      return undefined
    }
    totalDemand += est
    pendingWork += est
  }

  queue.pendingWork = pendingUnknown ? undefined : pendingWork
  return totalDemand
}

function isUnsent(state?: string): boolean {
  return state === 'waiting' || state === 'uploading' || state === 'failed'
}

export async function inspectPendingFramePacks(
  api: DanioAPI,
  deviceIds: string[],
  recentJobIds: string[],
  queueTruncated = false,
  detailCache?: Map<string, JobDetail>,
): Promise<PendingFramePacks> {
  if (!deviceIds.length) {
    return { count: 0, totalBytes: 0, sentBytes: 0, packs: [], incomplete: Boolean(queueTruncated) }
  }
  const idSet = new Set(deviceIds)
  // Not known whether a device still has packs to send: it isn't shut down
  // this round.
  const unknown: PendingFramePacks = { count: 0, totalBytes: 0, sentBytes: 0, packs: [], incomplete: true }
  // A host that lists them answers for every task at once, done, shots and
  // the trash included: no task list needed.
  try {
    const unsent = await api.get<FramePack[]>(`/api/v1/frame-packs?devices=${deviceIds.map(encodeURIComponent).join(',')}`)
    // only packs not sent, each of a device: anything else isn't this list
    if (!Array.isArray(unsent) || unsent.some(fp => !fp || typeof fp.device !== 'string' || !fp.device || !isUnsent(fp.state))) {
      return unknown
    }
    const packs = unsent.filter(fp => idSet.has(fp.device))
    return {
      count: packs.length,
      totalBytes: packs.reduce((n, fp) => n + Number(fp.size ?? 0), 0),
      sentBytes: packs.reduce((n, fp) => n + Number(fp.sent ?? 0), 0),
      packs,
      incomplete: false,
    }
  }
  catch (err) {
    // Only a host without the list (its answer: 404, the status first in
    // the message) is read the old way; any other failure, a timeout, a
    // 500, isn't knowing. The old way can't see the trash's packs.
    if (!(err instanceof Error && /^404(\s|$)/.test(err.message))) return unknown
  }
  if (!recentJobIds.length) {
    return { count: 0, totalBytes: 0, sentBytes: 0, packs: [], incomplete: Boolean(queueTruncated) }
  }
  const packs: FramePack[] = []
  let totalBytes = 0
  let sentBytes = 0
  let incomplete = Boolean(queueTruncated)

  for (const jobId of recentJobIds) {
    let detail = detailCache?.get(jobId)
    if (!detail) {
      try {
        detail = await api.get<JobDetail>(`/api/v1/jobs/${encodeURIComponent(jobId)}`)
        if (detail && detailCache) detailCache.set(jobId, detail)
      }
      catch {
        // Fail closed: if any job detail cannot be verified, refuse shutdown.
        incomplete = true
        continue
      }
    }
    const list = Array.isArray(detail?.framePacks) ? detail.framePacks : []
    for (const fp of list) {
      if (!fp || !idSet.has(fp.device)) continue
      if (isUnsent(fp.state)) {
        packs.push(fp)
        totalBytes += Number(fp.size ?? 0)
        sentBytes += Number(fp.sent ?? 0)
      }
    }
  }

  return { count: packs.length, totalBytes, sentBytes, packs, incomplete }
}

export async function inspectManagedDevices(api: DanioAPI, tokenIds: string | string[]): Promise<ManagedDevices> {
  const list = (await api.get('/api/v1/devices')) ?? []
  const allowed = new Set(
    (Array.isArray(tokenIds) ? tokenIds : [tokenIds])
      .map(id => String(id ?? '').trim())
      .filter(Boolean),
  )
  const managed = allowed.size > 0 ? list.filter(d => Boolean(d.tokenId) && allowed.has(d.tokenId!)) : []
  const online = managed.filter(d => d.online && !d.blocked)
  const busy = managed.filter(d => Boolean(d.working))
  const onlineIdle = online.filter(d => !d.working)
  const offline = managed.filter(d => !d.online)
  return { all: managed, online, busy, onlineIdle, offline }
}

export async function listAllProInstances(autodl: AutoDLClientLike): Promise<AutoDLProInstance[]> {
  if (typeof autodl.listProInstances !== 'function') return []
  const seen = new Map<string, AutoDLProInstance>()
  const pageSize = 50
  for (let page = 1; page <= 20; page++) {
    const batch = await autodl.listProInstances(page, pageSize)
    if (!Array.isArray(batch) || batch.length === 0) break
    let added = 0
    for (const inst of batch) {
      if (inst?.uuid && !seen.has(inst.uuid)) {
        seen.set(inst.uuid, inst)
        added++
      }
    }
    if (batch.length < pageSize || added === 0) break
  }
  return [...seen.values()]
}

export async function listAllDeployments(autodl: AutoDLClientLike): Promise<AutoDLDeployment[]> {
  if (typeof autodl.listDeployments !== 'function') return []
  const seen = new Map<string, AutoDLDeployment>()
  const pageSize = 50
  for (let page = 1; page <= 20; page++) {
    const batch = await autodl.listDeployments(page, pageSize)
    if (!Array.isArray(batch) || batch.length === 0) break
    let added = 0
    for (const dep of batch) {
      if (dep?.uuid && !seen.has(dep.uuid)) {
        seen.set(dep.uuid, dep)
        added++
      }
    }
    if (batch.length < pageSize || added === 0) break
  }
  return [...seen.values()]
}

export function isElasticContainerActive(status?: string): boolean {
  const s = String(status ?? '').toLowerCase()
  return s !== 'stopped' && s !== 'released' && s !== 'shutdown'
}

/**
 * How many machines of the main deployment AutoDL has yet to find: asked
 * for, with no container on a machine (one still scheduling has none).
 * 0 when the deployment or its containers aren't known.
 */
export function waitingForMachines(inventory: CloudInventory): number {
  const dep = inventory.mainDep
  const containers = dep && inventory.elasticContainersByDep[dep.uuid]
  if (!dep || !containers || String(dep.status ?? '').toLowerCase() === 'stopped') return 0
  const placed = containers.filter(c => !['scheduling', 'released'].includes(String(c.status ?? '').toLowerCase())).length
  return Math.max(0, Number(dep.replica_num ?? 0) - placed)
}

/**
 * Pure single-source-of-truth inventory summarizer used by reconcile, drainAll,
 * pruneMissing, and status view rendering.
 */
export function summarizeCloudInventory(
  state: PluginStateData,
  raw: {
    proList: AutoDLProInstance[]
    depList: AutoDLDeployment[]
    proListOk?: boolean
    depListOk?: boolean
    elasticContainersByDep?: Record<string, AutoDLContainer[]>
    containerCheckFailedDeps?: Iterable<string>
  },
): CloudInventory {
  const proListOk = raw.proListOk ?? true
  const depListOk = raw.depListOk ?? true
  const containersByDep = raw.elasticContainersByDep ?? {}
  const failedContainerSet = new Set(raw.containerCheckFailedDeps ?? [])

  const knownPro = [...new Set(state.proInstances ?? [])]
  const manualPro = [...new Set(state.manualProInstances ?? [])]
  const knownProSet = new Set(knownPro)
  const manualOnlySet = new Set(manualPro.filter(id => !knownProSet.has(id)))
  const allTrackedPro = [...new Set([...knownPro, ...manualPro])]
  const trackedProSet = new Set(allTrackedPro)

  // Strict ownership: only manage UUIDs explicitly registered by this workspace.
  const managedPro = raw.proList.filter(i => trackedProSet.has(i.uuid))
  const seenPro = new Set(managedPro.map(i => i.uuid))
  const missingPro = proListOk ? allTrackedPro.filter(id => !seenPro.has(id)) : []
  const runningPro = managedPro.filter(i => isProActiveStatus(i.status))
  const stoppedPro = managedPro.filter(i => isProStoppedStatus(i.status))
  const unknownPro = managedPro.filter(i => !isProActiveStatus(i.status) && !isProStoppedStatus(i.status))
  const proCapacityCount = runningPro.length + unknownPro.length + missingPro.length

  // Auto pool strictly excludes manual-only Pro instances so manual launches never displace or hijack auto capacity.
  const autoRunningPro = runningPro.filter(i => knownProSet.has(i.uuid))
  const autoStoppedPro = stoppedPro.filter(i => knownProSet.has(i.uuid))
  const autoUnknownPro = unknownPro.filter(i => knownProSet.has(i.uuid))
  const autoMissingPro = proListOk ? knownPro.filter(id => !seenPro.has(id)) : []
  const autoProCapacityCount = autoRunningPro.length + autoUnknownPro.length + autoMissingPro.length

  const manualRunningPro = runningPro.filter(i => manualOnlySet.has(i.uuid))
  const manualStoppedPro = stoppedPro.filter(i => manualOnlySet.has(i.uuid))

  const extraIds = [...new Set(Array.isArray(state.extraDeployments) ? state.extraDeployments : [])]
  const trackedDepIds = [...new Set([...(state.deploymentUuid ? [state.deploymentUuid] : []), ...extraIds])]
  const trackedDepSet = new Set(trackedDepIds)

  const managedDeps = raw.depList.filter(d => trackedDepSet.has(d.uuid))
  const seenDep = new Set(managedDeps.map(d => d.uuid))
  const missingDeps = depListOk ? trackedDepIds.filter(id => !seenDep.has(id)) : []

  const freed = new Set(state.freedContainers ?? [])
  const evalDep = (d?: AutoDLDeployment) => {
    if (!d) return { effective: 0, uncertain: false, dead: 0 }
    const containers = containersByDep[d.uuid] ?? []
    const activeContainers = containers.filter(c => isElasticContainerActive(c.status)).length
    const isStoppedStatus = String(d.status ?? '').toLowerCase() === 'stopped'
    const declaredNum = (typeof d.replica_num === 'number' && Number.isFinite(d.replica_num))
      ? Math.max(0, d.replica_num)
      : undefined
    const declaredReplicas = isStoppedStatus ? 0 : (declaredNum ?? 0)
    // stopped by AutoDL (out of credit) and not released: they keep their
    // replica slots, rendering nothing. Not those of before it was last at
    // 0, listed on: none of the slots asked for since are theirs.
    const dead = declaredReplicas === 0
      ? 0
      : containers.filter(c => ['stopped', 'shutdown'].includes(String(c.status ?? '').toLowerCase()) && !freed.has(c.uuid)).length
    // If container check failed, or deployment claims non-stopped with omitted replica_num and no verified 0 containers, treat as uncertain.
    const containerFailed = failedContainerSet.has(d.uuid)
    const hasContainerList = Object.prototype.hasOwnProperty.call(containersByDep, d.uuid)
    const uncertain = containerFailed || (!isStoppedStatus && declaredNum === undefined && activeContainers === 0 && !hasContainerList)
    // the slots held by dead containers are no machines: with the
    // containers known, those running or starting plus the slots AutoDL
    // hasn't made containers for yet
    const known = hasContainerList && !containerFailed
    const effective = known
      ? activeContainers + Math.max(0, declaredReplicas - activeContainers - dead)
      : Math.max(declaredReplicas, activeContainers)
    return { effective, uncertain, dead: known ? dead : 0 }
  }

  const mainDep = state.deploymentUuid ? managedDeps.find(d => d.uuid === state.deploymentUuid) : undefined
  const mainDepMissing = Boolean(depListOk && state.deploymentUuid && !mainDep)
  const mainEval = evalDep(mainDep)
  const mainReplicas = mainEval.effective
  const mainDepUncertain = mainEval.uncertain
  const mainDeadSlots = mainEval.dead

  const extraIdSet = new Set(extraIds)
  const extraDeps = managedDeps.filter(d => extraIdSet.has(d.uuid) && d.uuid !== state.deploymentUuid)
  const runningExtraDeps: AutoDLDeployment[] = []
  let extraRunningReplicas = 0
  const retiringSet = new Set(Array.isArray(state.retiringDeployments) ? state.retiringDeployments : [])
  const runningRetiringDeps: AutoDLDeployment[] = []
  const stoppedRetiringDeps: AutoDLDeployment[] = []
  const stoppedManualDeps: AutoDLDeployment[] = []
  let retiringRunningReplicas = 0
  const replacedSet = new Set(Array.isArray(state.replacedDeployments) ? state.replacedDeployments : [])
  const runningReplacedDeps: AutoDLDeployment[] = []
  let replacedRunningReplicas = 0
  const uncertainDepIds: string[] = []
  if (mainDep && mainDepUncertain) uncertainDepIds.push(mainDep.uuid)

  for (const ex of extraDeps) {
    const ev = evalDep(ex)
    if (ev.uncertain) uncertainDepIds.push(ex.uuid)
    if (ev.effective > 0 || ev.uncertain) {
      runningExtraDeps.push(ex)
      extraRunningReplicas += ev.effective
      if (retiringSet.has(ex.uuid)) {
        runningRetiringDeps.push(ex)
        retiringRunningReplicas += ev.effective
        if (replacedSet.has(ex.uuid)) {
          runningReplacedDeps.push(ex)
          replacedRunningReplicas += ev.effective
        }
      }
    }
    else if (retiringSet.has(ex.uuid)) {
      stoppedRetiringDeps.push(ex)
    }
    else if ((String(ex.status ?? '').toLowerCase() === 'stopped' || ex.replica_num === 0)
      && containersByDep[ex.uuid]?.every(c => ['stopped', 'shutdown', 'released'].includes(String(c.status ?? '').toLowerCase()))) {
      stoppedManualDeps.push(ex)
    }
  }

  // Every missing or uncertain tracked deployment counts as active/unverified capacity
  // so draining never clears prematurely while containers or omitted deployments remain active.
  const elasticTotalRunning = mainReplicas + extraRunningReplicas + missingDeps.length + uncertainDepIds.length

  return {
    proListOk,
    depListOk,
    knownPro,
    manualPro,
    managedPro,
    runningPro,
    stoppedPro,
    unknownPro,
    missingPro,
    proCapacityCount,
    autoRunningPro,
    autoStoppedPro,
    autoUnknownPro,
    autoMissingPro,
    autoProCapacityCount,
    manualRunningPro,
    manualStoppedPro,
    mainDep,
    mainDepMissing,
    mainReplicas,
    mainDeadSlots,
    mainDepUncertain,
    extraDeps,
    runningExtraDeps,
    extraRunningReplicas,
    runningRetiringDeps,
    retiringRunningReplicas,
    runningReplacedDeps,
    replacedRunningReplicas,
    stoppedRetiringDeps,
    stoppedManualDeps,
    missingDeps,
    uncertainDepIds,
    elasticContainersByDep: containersByDep,
    elasticTotalRunning,
    allMissingIds: [...missingPro, ...missingDeps],
    managedDeps,
  }
}

export async function fetchCloudInventory(
  autodl: AutoDLClientLike,
  state: PluginStateData,
  opts: { pro?: boolean, elastic?: boolean, failSoft?: boolean } = {},
): Promise<CloudInventory> {
  const fetchPro = opts.pro ?? true
  const fetchElastic = opts.elastic ?? true
  let proListOk = fetchPro
  let depListOk = fetchElastic

  const [proList, depList] = await Promise.all([
    fetchPro
      ? (opts.failSoft
          ? listAllProInstances(autodl).catch(() => { proListOk = false; return [] as AutoDLProInstance[] })
          : listAllProInstances(autodl))
      : Promise.resolve([] as AutoDLProInstance[]),
    fetchElastic
      ? (opts.failSoft
          ? listAllDeployments(autodl).catch(() => { depListOk = false; return [] as AutoDLDeployment[] })
          : listAllDeployments(autodl))
      : Promise.resolve([] as AutoDLDeployment[]),
  ])

  const elasticContainersByDep: Record<string, AutoDLContainer[]> = {}
  const containerCheckFailedDeps: string[] = []
  if (fetchElastic && depListOk && typeof autodl.listDeploymentContainers === 'function') {
    const trackedDeps = new Set([
      ...(state.deploymentUuid ? [state.deploymentUuid] : []),
      ...(Array.isArray(state.extraDeployments) ? state.extraDeployments : []),
    ])
    for (const d of depList) {
      if (!trackedDeps.has(d.uuid)) continue
      if (String(d.status ?? '').toLowerCase() === 'stopped' && d.replica_num === 0) {
        elasticContainersByDep[d.uuid] = []
        continue
      }
      try {
        const list = await autodl.listDeploymentContainers(d.uuid)
        elasticContainersByDep[d.uuid] = Array.isArray(list) ? list : []
      }
      catch {
        containerCheckFailedDeps.push(d.uuid)
      }
    }
  }

  return summarizeCloudInventory(state, {
    proList,
    depList,
    proListOk,
    depListOk,
    elasticContainersByDep,
    containerCheckFailedDeps,
  })
}

/**
 * Read-only inspection of the configured (or auto-matched) danio device token
 * so the overview page can display its paths, address, and potential issues.
 */
export async function inspectTokenDiagnostic(
  api: DanioAPI,
  cfg: ParsedConfig,
  state: PluginStateData,
): Promise<TokenDiagnostic> {
  let tokens: Token[]
  try {
    tokens = (await api.get('/api/v1/tokens')) ?? []
  }
  catch (err) {
    return {
      status: 'error',
      tokenLabel: cfg.danioToken || '(自动)',
      detail: '无法读取令牌列表',
      address: '—',
      cacheDir: '—',
      workDir: '—',
      sharedCacheDir: '—',
      source: '—',
      error: err instanceof Error ? err.message : String(err),
    }
  }

  const activeDeviceTokens = tokens.filter(t => t.kind === 'device' && !t.revoked)
  let chosen: Token | null = null

  if (cfg.danioToken) {
    chosen = activeDeviceTokens.find(t => t.id === cfg.danioToken || t.name === cfg.danioToken) ?? null
    if (!chosen) {
      return {
        status: 'error',
        tokenLabel: cfg.danioToken,
        detail: '未找到',
        address: '—',
        cacheDir: '—',
        workDir: '—',
        sharedCacheDir: '—',
        source: '—',
        error: `找不到名为或 ID 为「${cfg.danioToken}」的有效设备令牌；可在设置中留空让插件自动创建`,
      }
    }
  }
  else {
    if (state.tokenId) {
      chosen = activeDeviceTokens.find(t => t.id === state.tokenId && t.kept) ?? null
    }
    if (!chosen) {
      const multiRender = activeDeviceTokens.filter(t => t.multi && t.kept && (t.access === 'none' || t.access === 'viewer'))
      chosen = multiRender.find(t => t.name === 'autodl') ?? (multiRender.length === 1 ? multiRender[0]! : null)
    }
    if (!chosen) {
      const accessText = accessLabel(cfg.autoTokenAccess)
      return {
        status: 'auto-create',
        tokenLabel: '留空（自动创建 autodl）',
        detail: `首次开机时自动创建多台·${accessText}令牌`,
        address: '随主机外部地址 / 中转',
        cacheDir: `${DEFAULT_TMP_CACHE_DIR}（自动）`,
        workDir: `${DEFAULT_TMP_WORK_DIR}（自动）`,
        sharedCacheDir: `${DEFAULT_FS_SHARED_DIR}（有 FS 自动启用）`,
        source: '随主机默认',
      }
    }
  }

  if (!chosen.kept) {
    return {
      status: 'error',
      tokenLabel: chosen.name,
      detail: '未保存密钥',
      address: '—',
      cacheDir: '—',
      workDir: '—',
      sharedCacheDir: '—',
      source: '—',
      error: `令牌「${chosen.name}」未保存完整密钥，无法读取安装命令；请在「添加设备」重新生成或留空自动创建`,
    }
  }

  let installPayload: NewToken
  try {
    installPayload = await readTokenInstall(api, chosen)
  }
  catch (err) {
    return {
      status: 'error',
      tokenLabel: chosen.name,
      detail: '读取安装命令失败',
      address: '—',
      cacheDir: '—',
      workDir: '—',
      sharedCacheDir: '—',
      source: '—',
      error: err instanceof Error ? err.message : String(err),
    }
  }

  const httpsEntry = pickHttpsInstall(installPayload.install)
  if (!httpsEntry) {
    return {
      status: 'error',
      tokenLabel: chosen.name,
      detail: chosen.multi ? '多台' : '单台',
      address: '缺少 https:// 地址',
      cacheDir: '—',
      workDir: '—',
      sharedCacheDir: '—',
      source: '—',
      error: `令牌「${chosen.name}」没有可用的 https:// 安装地址；请先在「工作区 → 连接」配置公网地址或中转`,
    }
  }

  const parsed = parseDanioInstallCommand(httpsEntry.linux, httpsEntry.address, installPayload.secret)
  const warnings: string[] = []
  if (!chosen.multi) {
    warnings.push(`令牌「${chosen.name}」是单台令牌，开 2 台以上会冲突`)
  }
  if (parsed.cacheDir && !parsed.cacheDir.startsWith('/root/autodl-tmp') && !parsed.cacheDir.startsWith('/root/autodl-fs')) {
    warnings.push(`缓存目录「${parsed.cacheDir}」不在 /root/autodl-tmp 下，可能占满系统盘`)
  }

  const sourceParts = [
    parsed.from === 'official' ? '官方源' : '随主机',
    parsed.version ? `v${parsed.version}` : null,
    parsed.autoUpdate ? '自动更新' : null,
  ].filter(Boolean)

  return {
    status: warnings.length ? 'warning' : 'ready',
    tokenId: chosen.id,
    tokenLabel: `${chosen.name} · ${chosen.multi ? '多台' : '单台'} · ${accessLabel(chosen.access)}`,
    detail: chosen.id,
    address: parsed.address,
    cacheDir: parsed.cacheDir || `${DEFAULT_TMP_CACHE_DIR}（自动兜底）`,
    workDir: parsed.workDir || `${DEFAULT_TMP_WORK_DIR}（自动兜底）`,
    sharedCacheDir: parsed.sharedCacheDir || `${DEFAULT_FS_SHARED_DIR}（有 FS 自动启用）`,
    source: sourceParts.join(' · '),
    ...(warnings.length ? { warning: warnings.join('；') } : {}),
  }
}

export async function resolveTokenInstall(
  ctx: Pick<PluginContext<AutoDLSettings>, 'api' | 'log'>,
  cfg: ParsedConfig,
  state: PluginStateData,
): Promise<TokenPlan> {
  const tokens: Token[] = (await ctx.api.get('/api/v1/tokens')) ?? []
  const activeDeviceTokens = tokens.filter(t => t.kind === 'device' && !t.revoked)

  let chosen: Token | null = null
  if (cfg.danioToken) {
    chosen = activeDeviceTokens.find(t => t.id === cfg.danioToken || t.name === cfg.danioToken) ?? null
    if (!chosen) {
      throw new Error(`找不到名为或 ID 为「${cfg.danioToken}」的有效设备令牌，请检查「设备 → 令牌」或留空自动创建`)
    }
    if (!chosen.multi) {
      ctx.log.warn(`令牌「${chosen.name}」是单台令牌，开 2 台以上会冲突，建议在「添加设备」里选「多台」`)
    }
    if (!chosen.kept) {
      throw new Error(`令牌「${chosen.name}」未保存完整密钥（无法查看安装命令），请在「设备 → 添加设备」重新生成一个多台令牌`)
    }
  }
  else {
    if (state.tokenId) {
      chosen = activeDeviceTokens.find(t => t.id === state.tokenId && t.kept) ?? null
    }
    if (!chosen) {
      const multiRender = activeDeviceTokens.filter(t => t.multi && t.kept && (t.access === 'none' || t.access === 'viewer'))
      chosen = multiRender.find(t => t.name === 'autodl') ?? (multiRender.length === 1 ? multiRender[0]! : null)
    }
  }

  let installPayload: NewToken
  if (chosen) {
    installPayload = await readTokenInstall(ctx.api, chosen)
  }
  else {
    const baseBody = {
      kind: 'device',
      name: 'autodl',
      render: true,
      multi: true,
      setup: {
        cacheDir: DEFAULT_TMP_CACHE_DIR,
        workDir: DEFAULT_TMP_WORK_DIR,
        sharedCacheDir: DEFAULT_FS_SHARED_DIR,
      },
    }
    let createdAccess = cfg.autoTokenAccess
    try {
      installPayload = await ctx.api.post<NewToken>('/api/v1/tokens', {
        ...baseBody,
        access: createdAccess,
      })
    }
    catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      if (createdAccess !== 'none' && /403|超出|permission|forbidden/i.test(msg)) {
        createdAccess = 'none'
        ctx.log.warn(`自动创建「${accessLabel(cfg.autoTokenAccess)}」令牌被拒（${msg}），已自动降级为「仅渲染」令牌；如需 6006 网页查看权限，请重新确认插件权限或手动创建「可查看」多台令牌`)
        installPayload = await ctx.api.post<NewToken>('/api/v1/tokens', {
          ...baseBody,
          access: 'none',
        })
      }
      else {
        throw err
      }
    }
    ctx.log(`未指定设备令牌，已自动创建多台·${accessLabel(createdAccess)}令牌「autodl」(${installPayload.token.id})`)
  }

  const token = installPayload.token
  const httpsEntry = pickHttpsInstall(installPayload.install)
  if (!httpsEntry) {
    throw new Error(
      `令牌「${token.name}」没有可用的 https:// 安装地址；请先在「工作区 → 连接」配置公网网址或开启中转（Relay）`,
    )
  }

  const parsedInstall = parseDanioInstallCommand(httpsEntry.linux, httpsEntry.address, installPayload.secret)
  recordActiveToken(state, token.id, token.name)

  return {
    tokenId: token.id,
    tokenName: token.name,
    install: parsedInstall,
  }
}

/**
 * Check whether a danio Device corresponds to an AutoDL cloud container or Pro instance
 * via its container hostname (autodl-container-<uuid> or 3-segment reused prefix) or Pro name.
 */
export function deviceMatchesCloudId(d: Device, uuid: string, instName?: string): boolean {
  const u = uuid.trim().toLowerCase()
  const host = (d.hostname || '').trim().toLowerCase()
  const hostCore = host.replace(/^autodl-container-/, '')
  if (u.length >= 8 && hostCore) {
    if (hostCore === u || host === u || host.endsWith(`-${u}`)) return true
    if (u.length >= 10 && hostCore.length >= 10 && (hostCore.startsWith(u) || u.startsWith(hostCore))) return true
  }
  const pn = (instName || '').trim().toLowerCase()
  const dn = (d.name || '').trim().toLowerCase()
  if (pn && dn && dn === pn) return true
  return false
}

const ACTIVE_CLOUD_STATUSES = new Set(['running', 'starting', 'creating', 'scheduling', 'pulling'])

/**
 * Return true if this danio Device still corresponds to an active (running/starting)
 * AutoDL container or Pro instance. Used to prevent cleanupOfflineDevices from removing
 * a temporarily disconnected running container and turning it into an unrecoverable 401 zombie.
 */
export function isDeviceBackedByRunningCloud(d: Device, inventory: CloudInventory): boolean {
  for (const dep of inventory.managedDeps) {
    const containers = inventory.elasticContainersByDep[dep.uuid] ?? []
    for (const c of containers) {
      if (!c.uuid || !ACTIVE_CLOUD_STATUSES.has(String(c.status ?? '').toLowerCase())) continue
      if (deviceMatchesCloudId(d, c.uuid)) return true
    }
  }
  for (const inst of inventory.runningPro) {
    if (!inst.uuid) continue
    if (deviceMatchesCloudId(d, inst.uuid, inst.name)) return true
  }
  return false
}
