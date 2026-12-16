/**
 * Settings parser + GPU preset & data center metadata.
 * Supports both split settings (`backend` + `autoScale` + `proDataCenter`/`elasticDataCenter`
 * + `maxReplicas`/`manualReplicas`) and legacy v0.2–0.4 keys (`runMode`, `dataCenter`, `replicas`).
 */

import type { AutoDLBalance } from './autodl.ts'

export const DEFAULT_BASE_IMAGE = 'base-image-ec1e9vdbd3'
export const MAX_REPLICAS = 1000

export interface GpuPreset {
  proSpec: string
  elasticNames: string[]
  maxPriceYuan: number
  cudaMin: number
}

export interface ResolvedGpuPreset extends GpuPreset {
  name: string
}

export const GPU_PRESETS: Record<string, GpuPreset> = {
  'PRO 6000 (96G)': { proSpec: 'pro6000-p', elasticNames: ['RTX PRO 6000'], maxPriceYuan: 20, cudaMin: 120 },
  'RTX 5090 (32G)': { proSpec: '5090-p', elasticNames: ['RTX 5090'], maxPriceYuan: 10, cudaMin: 120 },
  'RTX 4090 (48G)': { proSpec: 'v-48g', elasticNames: ['vGPU-48GB'], maxPriceYuan: 8, cudaMin: 118 },
  'RTX 4090D': { proSpec: '4090D', elasticNames: ['RTX 4090D'], maxPriceYuan: 6, cudaMin: 118 },
  'RTX 4090': { proSpec: '4090D', elasticNames: ['RTX 4090'], maxPriceYuan: 6, cudaMin: 118 },
  'RTX 4080S (32G)': { proSpec: 'v-32g-p', elasticNames: ['vGPU-32GB'], maxPriceYuan: 6, cudaMin: 118 },
  'RTX 3090 (48G)': { proSpec: 'v-48g-350w', elasticNames: ['vGPU-48GB-350W'], maxPriceYuan: 5, cudaMin: 118 },
  'H800 (80G)': { proSpec: 'h800', elasticNames: ['H800'], maxPriceYuan: 25, cudaMin: 120 },
}

export const DATA_CENTER_LABELS: Record<string, string> = {
  auto: '自动',
  beijingDC1: '北京A区',
  beijingDC2: '北京B区',
  beijingDC4: '北京D区',
  westDC2: '西北A区',
  westDC3: '西北B区',
  neimengDC1: '内蒙A区',
  neimengDC3: '内蒙C区',
  foshanDC1: '佛山A区',
  chongqingDC1: '重庆A区',
  yangzhouDC1: '扬州A区',
}

export type RunMode = 'pro:manual' | 'pro:auto' | 'elastic:manual' | 'elastic:auto'
export type BackendKind = 'pro' | 'elastic'
export type ScaleMode = 'manual' | 'auto'

export interface AutoDLSettings extends Record<string, unknown> {
  autodlToken?: string
  danioToken?: string
  exposeWeb6006?: boolean
  autoTokenAccess?: string
  workerWebToken?: string
  sharedCacheGb?: number
  backend?: string
  autoScale?: boolean
  proDataCenter?: string
  elasticDataCenter?: string
  maxReplicas?: number
  manualReplicas?: number
  // Legacy v0.2-0.4 keys kept for seamless backwards compatibility
  runMode?: string
  dataCenter?: string
  replicas?: number
  gpuPreset?: string
  idleShutdownMinutes?: number
  minBalanceYuan?: number
  imageUuid?: string
  cudaMin?: number
  cudaMax?: number
  fallbackGpus?: string
  fallbackRegions?: string
  maxPriceYuan?: number
  proExpandDiskGb?: number
  proAutoRelease?: boolean
  autoBlacklistUnhealthy?: boolean
}

export interface ParsedConfig {
  autodlToken: string
  danioToken: string
  exposeWeb6006: boolean
  autoTokenAccess: 'none' | 'viewer'
  workerWebToken: string
  workerWebTokenTooShort: boolean
  sharedCacheGb: number
  runMode: RunMode
  backend: BackendKind
  mode: ScaleMode
  autoScale: boolean
  gpuPresetName: string
  proGpuSpecUuid: string
  gpuNames: string[]
  customMaxPriceYuan: number
  maxPriceYuan: number
  cudaMin: number
  cudaMax: number
  gpuPerContainer: number
  dataCenter: string
  dcList: string[]
  replicas: number
  manualReplicas: number
  maxReplicas: number
  autoScaleDown: boolean
  idleShutdownMinutes: number
  /** Below this balance no more machines are started (0: no limit). */
  minBalanceYuan: number
  imageUuid: string
  reuseContainer: boolean
  proExpandDiskGb: number
  proReleaseOnScaleDown: boolean
  autoBlacklistUnhealthy: boolean
  pollIntervalSeconds: number
}

const VALID_RUN_MODES = new Set<RunMode>(['pro:manual', 'pro:auto', 'elastic:manual', 'elastic:auto'])

export function resolveGpuPreset(name?: string): ResolvedGpuPreset {
  const key = typeof name === 'string' ? name.trim() : ''
  if (key && GPU_PRESETS[key]) return { name: key, ...GPU_PRESETS[key] }
  const fallbackName = key || 'PRO 6000 (96G)'
  if (GPU_PRESETS[fallbackName]) return { name: fallbackName, ...GPU_PRESETS[fallbackName] }
  return {
    name: fallbackName,
    proSpec: fallbackName,
    elasticNames: [fallbackName],
    maxPriceYuan: 50,
    cudaMin: 118,
  }
}

export function formatRegion(dc: string): string {
  if (!dc) return '—'
  const label = DATA_CENTER_LABELS[dc]
  return label ? `${label} (${dc})` : dc
}

function parseList(raw: string): string[] {
  if (!raw) return []
  return raw
    .split(/[,，\n]/)
    .map(s => s.trim())
    .filter(Boolean)
}

export function parseConfig(raw: AutoDLSettings = {}): ParsedConfig {
  const str = (k: keyof AutoDLSettings, fallback = ''): string => {
    const v = raw[k]
    return typeof v === 'string' && v.trim() !== '' ? v.trim() : fallback
  }
  const int = (k: keyof AutoDLSettings, fallback: number, min?: number, max?: number): number => {
    const v = raw[k]
    const n = typeof v === 'number' ? Math.trunc(v) : Number.parseInt(String(v ?? ''), 10)
    if (!Number.isFinite(n)) return fallback
    if (min !== undefined && n < min) return min
    if (max !== undefined && n > max) return max
    return n
  }
  const num = (k: keyof AutoDLSettings, fallback: number, min?: number, max?: number): number => {
    const v = raw[k]
    const n = typeof v === 'number' ? v : Number(v)
    if (!Number.isFinite(n)) return fallback
    if (min !== undefined && n < min) return min
    if (max !== undefined && n > max) return max
    return n
  }

  // Strip accidental "Bearer " prefix if pasted from curl examples
  const autodlToken = str('autodlToken').replace(/^Bearer\s+/i, '').trim()

  // Resolve backend & scale mode (new split fields take precedence over legacy runMode)
  const legacyRunMode = str('runMode') as RunMode
  const hasLegacy = VALID_RUN_MODES.has(legacyRunMode)
  const [legacyBackend, legacyMode] = (hasLegacy ? legacyRunMode : 'pro:auto').split(':') as [BackendKind, ScaleMode]

  const rawBackend = str('backend')
  const backend: BackendKind = rawBackend === 'pro' || rawBackend === 'elastic' ? rawBackend : legacyBackend

  const autoScale = typeof raw.autoScale === 'boolean'
    ? raw.autoScale
    : legacyMode === 'auto'
  const mode: ScaleMode = autoScale ? 'auto' : 'manual'
  const runMode: RunMode = `${backend}:${mode}` as RunMode

  const preset = resolveGpuPreset(str('gpuPreset', 'PRO 6000 (96G)'))
  const fallbackGpus = parseList(str('fallbackGpus'))
  const gpuNames = [...new Set([...preset.elasticNames, ...fallbackGpus])]

  // Resolve region by backend (falling back to legacy dataCenter)
  const legacyDc = str('dataCenter')
  const backendDc = backend === 'elastic'
    ? str('elasticDataCenter', legacyDc || 'beijingDC2')
    : str('proDataCenter', legacyDc || 'auto')
  const dataCenter = backend === 'elastic' && backendDc === 'auto' ? 'beijingDC2' : backendDc
  const fallbackRegions = parseList(str('fallbackRegions'))
  const dcList = dataCenter === 'auto'
    ? fallbackRegions.filter(r => r !== 'auto')
    : [...new Set([dataCenter, ...fallbackRegions.filter(r => r !== 'auto')])]

  const customMaxPrice = num('maxPriceYuan', 0, 0, 200)
  const maxPriceYuan = customMaxPrice > 0 ? customMaxPrice : preset.maxPriceYuan

  const customCudaMin = int('cudaMin', 0, 0, 132)
  const cudaMin = customCudaMin >= 110 ? customCudaMin : preset.cudaMin
  const cudaMax = Math.max(cudaMin, int('cudaMax', 132, 118, 132))

  // Resolve replica count (new split fields fall back to legacy replicas)
  // no cap of the plugin's own: the workspace's plan decides how many
  // render at once; 1000 only stops a slip of the keyboard from starting
  // thousands of paid machines
  const legacyReplicas = int('replicas', 0, 0, MAX_REPLICAS)
  const replicas = autoScale
    ? (raw.maxReplicas !== undefined && raw.maxReplicas !== null ? int('maxReplicas', 10, 0, MAX_REPLICAS) : (raw.replicas !== undefined && raw.replicas !== null ? legacyReplicas : 10))
    : (raw.manualReplicas !== undefined && raw.manualReplicas !== null ? int('manualReplicas', 0, 0, MAX_REPLICAS) : legacyReplicas)

  const idleShutdownMinutes = int('idleShutdownMinutes', 5, 0, 1440)
  const minBalanceYuan = int('minBalanceYuan', 20, 0, 100000)
  const proExpandDiskGb = int('proExpandDiskGb', 0, 0, 500)
  const sharedCacheGb = int('sharedCacheGb', 0, 0, 10000)
  const proAutoRelease = raw.proAutoRelease === true
  const autoBlacklistUnhealthy = typeof raw.autoBlacklistUnhealthy === 'boolean' ? raw.autoBlacklistUnhealthy : true

  const exposeWeb6006 = typeof raw.exposeWeb6006 === 'boolean' ? raw.exposeWeb6006 : true
  const autoTokenAccess: 'none' | 'viewer' = str('autoTokenAccess') === 'none' ? 'none' : 'viewer'
  const rawWebToken = str('workerWebToken')
  const workerWebTokenTooShort = rawWebToken.length > 0 && rawWebToken.length < 32
  const workerWebToken = rawWebToken.length >= 32 ? rawWebToken : ''

  return {
    autodlToken,
    danioToken: str('danioToken'),
    exposeWeb6006,
    autoTokenAccess,
    workerWebToken,
    workerWebTokenTooShort,
    sharedCacheGb,
    runMode,
    backend,
    mode,
    autoScale,
    gpuPresetName: preset.name,
    proGpuSpecUuid: preset.proSpec,
    gpuNames,
    customMaxPriceYuan: customMaxPrice,
    maxPriceYuan,
    cudaMin,
    cudaMax,
    gpuPerContainer: 1,
    dataCenter,
    dcList: dcList.length > 0 ? dcList : (backend === 'elastic' ? ['beijingDC2'] : []),
    replicas,
    manualReplicas: replicas,
    maxReplicas: Math.max(1, replicas),
    autoScaleDown: idleShutdownMinutes > 0,
    minBalanceYuan,
    idleShutdownMinutes,
    imageUuid: str('imageUuid', DEFAULT_BASE_IMAGE),
    reuseContainer: true,
    proExpandDiskGb,
    proReleaseOnScaleDown: proAutoRelease,
    autoBlacklistUnhealthy,
    pollIntervalSeconds: 30,
  }
}

export function isFingerprintHost(address: string): boolean {
  try {
    const u = new URL(address)
    const firstLabel = u.hostname.split('.')[0] ?? ''
    return /^[a-z2-7]{26}$/.test(firstLabel)
  }
  catch {
    return false
  }
}

/** Whether the balance is under the configured floor; unknown is not low. */
export function isBalanceLow(cfg: Pick<ParsedConfig, 'minBalanceYuan'>, balance: AutoDLBalance | null): boolean {
  if (!balance || cfg.minBalanceYuan <= 0) return false
  const assets = Number(balance.assets)
  return Number.isFinite(assets) && assets < cfg.minBalanceYuan * 1000
}
