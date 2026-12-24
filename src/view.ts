/**
 * Pure StatusView renderer for the AutoDL plugin overview page.
 * Consumes CloudInventory + snapshots directly with zero network or state side effects.
 */

import type {
  ActionDef,
  Device,
  ActionFormResult,
  StatusView,
  ViewBadge,
  ViewMetric,
  ViewNotice,
  ViewRow,
  ViewRowAction,
  ViewTable,
} from '@danio-app/plugin'

export const CONFIG_TABLE_TITLE = '接入配置'

// joinDirs shows the cache and work folders on one line: a shared parent
// once when they are its cache/ and work/
export function joinDirs(cache: string, work: string): string {
  const c = cache.match(/^(.*)\/cache$/)
  const w = work.match(/^(.*)\/work$/)
  if (c && w && c[1] === w[1]) return `${c[1]}（cache、work）`
  return `缓存 ${cache} · 工作 ${work}`
}

export type { ActionFormResult }
import type { AutoDLBalance, AutoDLContainer, AutoDLInstanceInfo, GpuStockEntry } from './autodl.ts'
import { AUTODL_WEB_PORT } from './bootstrap.ts'
import { DATA_CENTER_LABELS, formatRegion, GPU_PRESETS, isBalanceLow, type ParsedConfig } from './config.ts'
import { deviceRenderState } from './safety.ts'
import {
  deviceMatchesCloudId,
  isDeviceBackedByRunningCloud,
  type CloudInventory,
  type ManagedDevices,
  type PendingFramePacks,
  type QueueSnapshot,
  type TokenDiagnostic,
} from './snapshot.ts'
import { listPendingOps, type PluginStateData } from './state.ts'
import { sshCommandWithKey } from './sshkey.ts'

export const LAUNCH_ACTION: ActionDef = {
  id: 'launch',
  label: '开机…',
  description: '按需临时开启指定型号与地区的 GPU 实例（支持混开不同显卡）',
  icon: 'i-lucide-plus',
  color: 'primary',
  dynamic: true,
  params: {
    type: 'object',
    required: ['backend', 'gpuPreset', 'count'],
    properties: {
      backend: {
        type: 'string',
        title: '开机方式',
        default: 'pro',
        reload: true,
        oneOf: [
          { const: 'pro', title: '容器实例 Pro（支持自动挑区 / 固定单价）' },
          { const: 'elastic', title: '弹性部署（企业多卡 / 复用容器）' },
        ],
      },
      proDataCenter: {
        type: 'string',
        title: '地区',
        description: '选同区可共享 /root/autodl-fs；选自动由 Pro 全网挑有卡机房',
        default: 'beijingDC2',
        when: { backend: 'pro' },
        reload: true,
        oneOf: [
          { const: 'beijingDC2', title: '北京B区（beijingDC2）' },
          { const: 'westDC3', title: '西北B区（westDC3）' },
          { const: 'westDC2', title: '西北A区（westDC2）' },
          { const: 'auto', title: '自动挑有卡地区' },
          { const: 'beijingDC1', title: '北京A区（beijingDC1）' },
          { const: 'beijingDC4', title: '北京D区（beijingDC4）' },
          { const: 'neimengDC1', title: '内蒙A区（neimengDC1）' },
          { const: 'neimengDC3', title: '内蒙C区（neimengDC3）' },
          { const: 'foshanDC1', title: '佛山A区（foshanDC1）' },
          { const: 'chongqingDC1', title: '重庆A区（chongqingDC1）' },
          { const: 'yangzhouDC1', title: '扬州A区（yangzhouDC1）' },
        ],
      },
      elasticDataCenter: {
        type: 'string',
        title: '地区',
        description: '弹性部署必须指定具体机房，同区共享 /root/autodl-fs',
        default: 'beijingDC2',
        when: { backend: 'elastic' },
        reload: true,
        oneOf: [
          { const: 'beijingDC2', title: '北京B区（beijingDC2）' },
          { const: 'westDC3', title: '西北B区（westDC3）' },
          { const: 'westDC2', title: '西北A区（westDC2）' },
          { const: 'beijingDC1', title: '北京A区（beijingDC1）' },
          { const: 'beijingDC4', title: '北京D区（beijingDC4）' },
          { const: 'neimengDC1', title: '内蒙A区（neimengDC1）' },
          { const: 'neimengDC3', title: '内蒙C区（neimengDC3）' },
          { const: 'foshanDC1', title: '佛山A区（foshanDC1）' },
          { const: 'chongqingDC1', title: '重庆A区（chongqingDC1）' },
          { const: 'yangzhouDC1', title: '扬州A区（yangzhouDC1）' },
        ],
      },
      gpuPreset: {
        type: 'string',
        title: 'GPU 型号',
        default: 'PRO 6000 (96G)',
        oneOf: [
          { const: 'PRO 6000 (96G)', title: 'RTX PRO 6000 · 96G' },
          { const: 'RTX 5090 (32G)', title: 'RTX 5090 · 32G' },
          { const: 'RTX 4090 (48G)', title: 'RTX 4090 (vGPU-48GB) · 48G' },
          { const: 'RTX 4090D', title: 'RTX 4090D · 24G' },
          { const: 'RTX 4090', title: 'RTX 4090 · 24G' },
          { const: 'RTX 4080S (32G)', title: 'RTX 4080S (vGPU-32GB) · 32G' },
          { const: 'RTX 3090 (48G)', title: 'RTX 3090 (vGPU-48GB) · 48G' },
          { const: 'H800 (80G)', title: 'H800 · 80G' },
        ],
      },
      count: {
        type: 'integer',
        title: '数量（台）',
        default: 1,
        minimum: 1,
        maximum: 8,
      },
    },
  },
}

const yuan = (n?: number): string => (Number(n ?? 0) / 1000).toFixed(2)

function stateBadgeOf(status?: string): { text: string, color: ViewBadge['color'] } {
  const s = String(status ?? '').toLowerCase()
  if (s === 'running') return { text: '运行中', color: 'success' }
  if (s === 'starting' || s === 'creating' || s === 'scheduling' || s === 'pulling') {
    return { text: '启动中', color: 'info' }
  }
  if (s === 'stopping' || s === 'shutting_down') return { text: '关机中', color: 'warning' }
  if (s === 'shutdown' || s === 'stopped') return { text: '已关机', color: 'neutral' }
  if (s === 'error' || s === 'failed' || s === 'abnormal' || s === 'exited' || s === 'crashloopbackoff') return { text: '异常', color: 'error' }
  return { text: status || '未知', color: 'neutral' }
}

function hourlyPriceOf(inst?: { price_per_hour?: number, price?: number, unit_price?: number }): number {
  const raw = inst?.price_per_hour ?? inst?.price ?? inst?.unit_price
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    return raw >= 50 ? raw / 1000 : raw
  }
  return 0
}

/**
 * Extract a normalized http(s):// 6006 service URL from AutoDL Pro/elastic container payloads.
 */
export function extractService6006Url(inst?: {
  info?: AutoDLInstanceInfo
  service_6006_port_url?: string
  service_6006_domain?: string
  service_url?: string
}): string {
  const candidates = [
    inst?.info?.service_6006_port_url,
    inst?.service_6006_port_url,
    inst?.info?.service_6006_domain,
    inst?.service_6006_domain,
    inst?.info?.service_url,
    inst?.service_url,
  ]
  for (const raw of candidates) {
    const trimmed = typeof raw === 'string' ? raw.trim() : ''
    if (!trimmed) continue
    if (/^https?:\/\//i.test(trimmed)) return trimmed
    if (/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+(?::\d+)?(?:\/.*)?$/i.test(trimmed)) {
      return `https://${trimmed}`
    }
  }
  return ''
}

export function lookupStock(stock: Record<string, GpuStockEntry> | null | undefined, names: string[]): GpuStockEntry | null {
  if (!stock || !names.length) return null
  const lowerMap = new Map<string, GpuStockEntry>()
  for (const [k, v] of Object.entries(stock)) {
    lowerMap.set(k.toLowerCase(), v)
  }
  let found = false
  let idle = 0
  let total = 0
  const seen = new Set<string>()
  for (const name of names) {
    const key = name.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    const entry = lowerMap.get(key)
    if (entry) {
      found = true
      idle += entry.idle
      total += entry.total
    }
  }
  return found ? { idle, total } : null
}

export const ELASTIC_REGIONS = [
  'beijingDC2',
  'westDC3',
  'westDC2',
  'beijingDC1',
  'beijingDC4',
  'neimengDC1',
  'neimengDC3',
  'foshanDC1',
  'chongqingDC1',
  'yangzhouDC1',
] as const

export function mergeRegionStocks(stockByRegion?: Record<string, Record<string, GpuStockEntry>> | null): Record<string, GpuStockEntry> | null {
  if (!stockByRegion) return null
  const merged: Record<string, GpuStockEntry> = {}
  let any = false
  for (const regStock of Object.values(stockByRegion)) {
    if (!regStock) continue
    for (const [gpuName, st] of Object.entries(regStock)) {
      any = true
      const prev = merged[gpuName]
      merged[gpuName] = prev
        ? { idle: prev.idle + st.idle, total: prev.total + st.total }
        : { idle: st.idle, total: st.total }
    }
  }
  return any ? merged : null
}

function buildGpuOneOf(
  staticGpuOneOf: Array<{ const: string, title: string }>,
  regionStock?: Record<string, GpuStockEntry> | null,
  includeExtras = true,
): Array<{ const: string, title: string }> {
  const coveredElastic = new Set<string>()
  const gpuOneOf: Array<{ const: string, title: string }> = staticGpuOneOf.map((item) => {
    const preset = GPU_PRESETS[item.const]
    const elasticNames = preset?.elasticNames ?? [item.const]
    for (const n of elasticNames) coveredElastic.add(n.toLowerCase())
    const st = lookupStock(regionStock, elasticNames)
    if (!st) return item
    const stockTag = st.idle > 0 ? `余 ${st.idle}/${st.total}` : `无余卡 (0/${st.total})`
    return { const: item.const, title: `${item.title} · ${stockTag}` }
  })

  if (includeExtras && regionStock) {
    const extras = Object.entries(regionStock)
      .filter(([name, st]) => st.idle > 0 && !coveredElastic.has(name.toLowerCase()))
      .sort((a, b) => b[1].idle - a[1].idle)
    for (const [name, st] of extras) {
      gpuOneOf.push({ const: name, title: `${name}（实时）· 余 ${st.idle}/${st.total}` })
    }
  }
  return gpuOneOf
}

function buildLaunchAction(cfg: ParsedConfig): ActionDef {
  const baseProps = (LAUNCH_ACTION.params as Record<string, any>).properties
  const defaultProDc = cfg.dataCenter || 'beijingDC2'
  const defaultElasticDc = cfg.dataCenter && cfg.dataCenter !== 'auto' ? cfg.dataCenter : 'beijingDC2'
  const defaultGpu = cfg.gpuPresetName || 'PRO 6000 (96G)'
  return {
    ...LAUNCH_ACTION,
    params: {
      type: 'object',
      required: ['backend', 'gpuPreset', 'count'],
      properties: {
        backend: { ...baseProps.backend, default: cfg.backend },
        proDataCenter: { ...baseProps.proDataCenter, default: defaultProDc },
        elasticDataCenter: { ...baseProps.elasticDataCenter, default: defaultElasticDc },
        gpuPreset: { ...baseProps.gpuPreset, default: defaultGpu },
        count: { ...baseProps.count },
      },
    },
  }
}

export function buildDynamicLaunchForm(opts: {
  cfg: ParsedConfig
  values?: Record<string, unknown>
  stock?: Record<string, GpuStockEntry> | null
  region: string
}): ActionFormResult {
  const { cfg, values = {}, stock, region } = opts
  const baseProps = (LAUNCH_ACTION.params as Record<string, any>).properties
  const staticGpuOneOf = baseProps.gpuPreset.oneOf as Array<{ const: string, title: string }>
  const backend = values.backend === 'elastic' || values.backend === 'pro' ? values.backend : cfg.backend
  const defaultProDc = cfg.dataCenter || 'beijingDC2'
  const defaultElasticDc = cfg.dataCenter && cfg.dataCenter !== 'auto' ? cfg.dataCenter : 'beijingDC2'
  const proDataCenter = typeof values.proDataCenter === 'string' && values.proDataCenter ? values.proDataCenter : defaultProDc
  const elasticDataCenter = typeof values.elasticDataCenter === 'string' && values.elasticDataCenter ? values.elasticDataCenter : defaultElasticDc
  const gpuOneOf = buildGpuOneOf(staticGpuOneOf, stock, backend === 'elastic')
  const requestedGpu = typeof values.gpuPreset === 'string' && values.gpuPreset ? values.gpuPreset : (cfg.gpuPresetName || 'PRO 6000 (96G)')
  const firstInStock = stock
    ? gpuOneOf.find((o) => {
        const names = GPU_PRESETS[o.const]?.elasticNames ?? [o.const]
        const st = lookupStock(stock, names)
        return Boolean(st && st.idle > 0)
      })?.const
    : undefined
  const validGpu = gpuOneOf.some(o => o.const === requestedGpu)
    ? requestedGpu
    : (firstInStock || gpuOneOf[0]?.const || 'PRO 6000 (96G)')
  const rawCount = values.count !== undefined && values.count !== '' ? Number(values.count) : Number.NaN
  const clampedCount = Number.isFinite(rawCount) ? Math.max(1, Math.min(8, Math.trunc(rawCount))) : undefined
  const stockDesc = stock
    ? (region === 'auto' ? '全网各区汇总实时库存（余卡/总卡）' : `${formatRegion(region)} 实时库存（余卡/总卡）`)
    : undefined

  return {
    params: {
      type: 'object',
      required: ['backend', 'gpuPreset', 'count'],
      properties: {
        backend: { ...baseProps.backend, default: backend },
        proDataCenter: { ...baseProps.proDataCenter, default: proDataCenter },
        elasticDataCenter: { ...baseProps.elasticDataCenter, default: elasticDataCenter },
        gpuPreset: {
          ...baseProps.gpuPreset,
          description: stockDesc,
          default: validGpu,
          oneOf: gpuOneOf,
        },
        count: { ...baseProps.count },
      },
    },
    values: {
      backend,
      proDataCenter,
      elasticDataCenter,
      gpuPreset: validGpu,
      ...(clampedCount !== undefined ? { count: clampedCount } : {}),
    },
  }
}

/** The danio device on a machine: the most recently seen matching it. */
function deviceOn(devices: ManagedDevices, uuid: string, name?: string): Device | undefined {
  const seen = (d: Device) => Date.parse((d as { lastSeen?: string }).lastSeen ?? '') || 0
  return devices.all.filter(d => deviceMatchesCloudId(d, uuid, name)).sort((a, b) => seen(b) - seen(a))[0]
}

function mb(n: number): string {
  if (n >= 1 << 30) return `${(n / (1 << 30)).toFixed(1)} GB`
  if (n >= 1 << 20) return `${(n / (1 << 20)).toFixed(1)} MB`
  return `${Math.round(n / 1024)} KB`
}

/**
 * What a machine's danio device is doing, in a few words: not joined,
 * offline, idle, preparing (downloading, copying, waiting on another's
 * download, with how far and how fast where danio says), rendering a
 * shot, stitching.
 */
export function machineWork(devices: ManagedDevices, d?: Device): string {
  if (!d) return '未接入 danio'
  if (!d.online) return '离线'
  const w = d.working as (Device['working'] & { stitching?: boolean, preparing?: boolean, prep?: { stage: string, done: number, total: number, from?: string, holder?: string, waited?: number, rate?: number } }) | undefined
  if (!w) return '空闲'
  const shot = `${w.name || w.job}${w.frames ? ` · 帧 ${w.frames}` : ''}`
  if (w.stitching) return `拼接成片 · ${w.name || w.job}`
  if (!w.preparing) return `渲染 · ${shot}`
  const p = w.prep
  if (!p) return `准备中 · ${shot}`
  const what = p.stage === 'blender' ? 'Blender' : '文件'
  const pct = p.total > 0 ? ` ${Math.round(p.done / p.total * 100)}%` : ''
  const rate = p.rate ? ` · ${mb(p.rate)}/s` : ''
  if (p.from === 'wait') {
    const who = devices.all.find(x => x.hostname === p.holder)?.name || p.holder || '另一台'
    return `等 ${who} 下载${what} · 已等 ${p.waited ?? 0} 秒 · ${shot}`
  }
  const verb = p.from === 'shared' ? '从共享目录复制' : '下载'
  return `${verb}${what}${pct}${rate} · ${shot}`
}

/**
 * A machine row's 6006 link (opens it) and SSH command (copied): one of
 * each a row has.
 */
function rowLinks(url: string, ssh: string): { link?: string, copy?: string } {
  return { ...(url ? { link: 'url' } : {}), ...(ssh ? { copy: 'ssh' } : url ? { copy: 'url' } : {}) }
}

/** How long a machine has been up: from when it started (or was made). */
function upFor(nowMs: number, started?: string): string {
  const at = started ? Date.parse(started) : Number.NaN
  if (!Number.isFinite(at) || at > nowMs) return '—'
  const min = Math.floor((nowMs - at) / 60_000)
  return min < 60 ? `${min} 分钟` : `${Math.floor(min / 60)} 小时 ${min % 60} 分`
}

export interface ElasticContainerView extends AutoDLContainer {
  _deploymentUuid: string
  _deploymentName?: string
}

/** Machines AutoDL has yet to find, and the stock of the wanted GPUs where it looks. */
export interface StockWait {
  waiting: number
  regions: { region: string, idle: number, total: number }[]
}

export function renderStatusView(opts: {
  cfg: ParsedConfig
  state: PluginStateData
  inventory: CloudInventory
  balance: AutoDLBalance | null
  lastBalanceError: string
  lastErrorMsg: string
  queue: QueueSnapshot
  devices: ManagedDevices
  pendingPacks: PendingFramePacks
  tokenDiag: TokenDiagnostic
  webInfo: { token: string, source: 'custom' | 'generated' | 'disabled' }
  elasticContainers: ElasticContainerView[]
  stockWait?: StockWait | null
  nowMs: number
}): StatusView {
  const {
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
    stockWait,
    nowMs,
  } = opts

  const runningPro = inventory.runningPro
  const runningElastic = elasticContainers.filter(c =>
    c.status === 'running' || c.status === 'starting' || c.status === 'creating' || c.status === 'scheduling',
  )
  const totalRunning = runningPro.length + runningElastic.length
  const allMissingIds = inventory.allMissingIds
  const pendingOps = listPendingOps(state)

  let hourlyRate = 0
  for (const i of runningPro) hourlyRate += hourlyPriceOf(i)
  for (const c of runningElastic) hourlyRate += hourlyPriceOf(c)

  // pin: a host from danio 1.0.0-rc.12 keeps it bottom right on every
  // page till dropped (older hosts show it here only); the SDK's types
  // don't know it yet
  const notices: (ViewNotice & { pin?: string })[] = []
  if (state.paused) {
    notices.push({
      color: 'info',
      title: '自动调度已暂停',
      body: '当前不会自动开机或自动关机；余额与实例监控继续运行，仍可手动「开机…」或单行关机。',
    })
  }
  if (lastErrorMsg) {
    notices.push({ color: 'error', title: '最近一次调度出错', body: lastErrorMsg })
  }
  if (lastBalanceError && !balance) {
    notices.push({ color: 'warning', title: '读取 AutoDL 余额失败', body: lastBalanceError })
  }
  if (tokenDiag.error && (!lastErrorMsg || !lastErrorMsg.includes(tokenDiag.tokenLabel))) {
    notices.push({ color: 'error', title: 'danio 设备令牌配置异常', body: tokenDiag.error })
  }
  else if (tokenDiag.warning) {
    notices.push({ color: 'warning', title: 'danio 设备令牌提醒', body: tokenDiag.warning })
  }
  if (allMissingIds.length > 0) {
    notices.push({
      color: 'warning',
      title: `有 ${allMissingIds.length} 项已登记资源未出现在云端清单`,
      body: `涉及 UUID：${allMissingIds.join('、')}。为防止接口漏报导致多开，已暂缓自动扩容；若确认已在 AutoDL 控制台手动释放，可点下方「清理失联登记」。`,
    })
  }
  if (inventory.unknownPro.length > 0) {
    notices.push({
      color: 'warning',
      title: `有 ${inventory.unknownPro.length} 台已登记 Pro 实例状态不明`,
      body: `涉及 UUID：${inventory.unknownPro.map(i => `${i.uuid}（${i.status || '空'}）`).join('、')}。已计入容量并暂缓自动扩容与结束排空，请留意 AutoDL 控制台状态。`,
    })
  }
  if (pendingOps.length > 0) {
    notices.push({
      color: 'warning',
      title: '上次开机登记未完成，已暂停补开',
      body: `待核对操作：${pendingOps.map(o => o.id).join('、')}。请先到 AutoDL 控制台核对是否有未登记的计费实例，确认后可点下方「解除开机锁定」。`,
    })
  }
  if (state.templateWaitSince) {
    notices.push({
      color: 'warning',
      title: '弹性部署等待重建，暂不扩容',
      body: 'GPU、地区、镜像、价格、主机地址或设备令牌改了，旧部署的容器用不了新设置。旧部署缩到 0 台后自动重建再扩容；急用可先在下方关掉旧容器。',
    })
  }
  if (cfg.workerWebTokenTooShort) {
    notices.push({
      color: 'warning',
      title: '自定义 6006 登录密钥不足 32 位',
      body: 'danio 要求 DANIO_TOKEN 至少 32 位；当前已回退使用自动生成的 32 位统一密钥，可在下方表格复制。',
    })
  }
  if (isBalanceLow(cfg, balance)) {
    notices.push({
      color: 'warning',
      pin: 'balance',
      title: `AutoDL 余额低于下限，已暂停扩容（￥${yuan(balance!.assets)}）`,
      body: `余额低于 ￥${cfg.minBalanceYuan} 时不开新机器，已开的照常渲染；欠费会被 AutoDL 关机。充值后自动恢复。`,
    })
  }
  else if (balance && Number(balance.assets ?? 0) < 20_000) {
    notices.push({
      color: 'warning',
      pin: 'balance',
      title: `AutoDL 余额偏低（￥${yuan(balance.assets)}）`,
      body: '余额不足可能导致开机失败或运行中的实例被欠费关机，建议及时充值。',
    })
  }
  // enough cards idle: they are on their way, nothing to say
  if (stockWait && stockWait.regions.reduce((n, r) => n + r.idle, 0) < stockWait.waiting * cfg.gpuPerContainer) {
    const left = stockWait.regions
      .map(r => `${DATA_CENTER_LABELS[r.region] || r.region}余 ${r.idle}/${r.total} 张`)
      .join('，')
    notices.push({
      color: 'warning',
      pin: 'stock',
      title: `AutoDL ${cfg.gpuNames.join('、')} 缺货，还差 ${stockWait.waiting} 台`,
      body: `${left}。有货会自动补上；急用可在设置里加备选显卡或备选地区。`,
    })
  }
  if (pendingPacks.count > 0) {
    const pct = pendingPacks.totalBytes > 0 ? Math.round((pendingPacks.sentBytes / pendingPacks.totalBytes) * 100) : 0
    notices.push({
      color: 'info',
      title: `正在等待 ${pendingPacks.count} 个帧包上传（${pct}%）`,
      body: '为防止弹性容器关机丢失未上传的 PNG/EXR 帧包，自动缩容与排空会在上传完毕后再执行关机。',
    })
  }
  else if (state.draining) {
    const longDrain = Boolean(state.drainStartedAt && (nowMs - state.drainStartedAt) >= 5 * 60_000)
    const body = longDrain
      ? '已发送关机指令但云端清单仍有实例未停止，将继续按间隔重试；建议前往 AutoDL 控制台核对实例状态。'
      : totalRunning === 0
        ? '云端运行中实例已归零，正在等待云端清单/失联登记最终确认并结束排空。'
        : devices.busy.length > 0
          ? `已暂停接新镜头；已空闲实例将逐台先行关机，其余 ${devices.busy.length} 台忙碌设备完成后自动关机并由云端确认停止。`
          : '已暂停接新镜头，正在逐台关机并等待云端确认停止。'
    notices.push({
      color: 'warning',
      title: longDrain ? '排空已持续超过 5 分钟仍未确认关机' : '正在排空 AutoDL 设备',
      body,
    })
  }

  const UNJOINED_WARN_MS = 5 * 60_000
  let unjoinedRunningCount = 0
  const unjoinedUuidSet = new Set<string>()
  for (const c of elasticContainers) {
    if (String(c.status ?? '').toLowerCase() !== 'running' || !c.uuid) continue
    const startedRaw = c.started_at || c.created_at
    const startedMs = startedRaw ? Date.parse(startedRaw) : Number.NaN
    const track = state.containerFailCounts?.[c.uuid]
    const sinceMs = Number.isFinite(startedMs) ? startedMs : track?.firstAt
    const matchedOnline = devices.online.some(d => deviceMatchesCloudId(d, c.uuid))
    if (!matchedOnline && sinceMs !== undefined && (nowMs - sinceMs) >= UNJOINED_WARN_MS) {
      unjoinedRunningCount++
      unjoinedUuidSet.add(c.uuid)
    }
  }
  if (unjoinedRunningCount > 0) {
    notices.push({
      color: 'warning',
      title: `有 ${unjoinedRunningCount} 台运行中的弹性容器超过 5 分钟未接入 danio`,
      body: '可能处于下载卡死、DNS 异常、中转连接数达上限或 401 被移出状态并正在持续计费；可在下方实例列表点击「停止」或「拉黑换机」止损。',
    })
  }

  const balanceVal = balance ? `￥${yuan(balance.assets)}` : '—'
  const balanceHint = balance
    ? (Number(balance.voucher_balance ?? 0) > 0
        ? `代金券 ￥${yuan(balance.voucher_balance)} / 累计 ￥${yuan(balance.accumulate)}`
        : `累计消费 ￥${yuan(balance.accumulate)}`)
    : (lastBalanceError ? '读取失败，见上方提示' : '等待读取余额')
  const balanceColor: ViewMetric['color'] = !balance
    ? (lastBalanceError ? 'error' : 'neutral')
    : Number(balance.assets ?? 0) < 20_000
      ? 'warning'
      : 'success'

  let queueHint = queue.activeJobs > 0
    ? (typeof queue.demandReplicas === 'number'
        ? `剩 ${queue.remainingFrames} 帧 / 可并行 ${queue.demandReplicas} 台`
        : `剩余约 ${queue.remainingFrames} 帧`)
    : '当前空闲'
  if (queue.activeJobs === 0 && state.idleSince && cfg.autoScaleDown && totalRunning > 0) {
    const elapsedMin = Math.floor((nowMs - state.idleSince) / 60_000)
    const leftMin = Math.max(0, cfg.idleShutdownMinutes - elapsedMin)
    queueHint = `空闲 ${elapsedMin} 分钟，约 ${leftMin} 分钟后关机`
  }

  const modeTag = `${cfg.backend === 'pro' ? 'Pro' : '弹性'}${cfg.autoScale ? '自动' : '手动'}`
  const shortGpu = cfg.gpuPresetName.replace(/\s*\([^)]*\)/g, '').trim() || cfg.gpuPresetName
  const shortRegion = DATA_CENTER_LABELS[cfg.dataCenter] || cfg.dataCenter || '自动'
  const costHint = `${modeTag} ${shortRegion} ${shortGpu}`
  const metrics: ViewMetric[] = [
    { label: 'AutoDL 余额', value: balanceVal, hint: balanceHint, color: balanceColor },
    { label: '运行中实例', value: `${totalRunning} 台`, hint: `Pro ${runningPro.length} / 弹性 ${runningElastic.length} / 在线 ${devices.online.length}`, color: totalRunning > 0 ? 'primary' : 'neutral' },
    { label: '估算费用', value: hourlyRate > 0 ? `￥${hourlyRate.toFixed(2)}/时` : '￥0.00/时', hint: costHint, color: 'neutral' },
    { label: '渲染队列', value: `${queue.activeJobs} 个任务`, hint: queueHint, color: queue.activeJobs > 0 ? 'primary' : 'neutral' },
  ]

  const instanceRows: ViewRow[] = []
  let anyUrl = false
  for (const inst of inventory.managedPro) {
    const badge = stateBadgeOf(inst.status)
    const p = hourlyPriceOf(inst)
    const isActive = inst.status === 'running' || inst.status === 'starting' || inst.status === 'creating'
    const isRunning = inst.status === 'running'
    const url = isRunning ? extractService6006Url(inst) : ''
    if (url) anyUrl = true
    const rowActions: ViewRowAction[] = []
    if (isActive) {
      rowActions.push({
        id: 'stopInstance',
        label: '关机',
        color: 'error',
        confirm: `确认关闭 Pro 实例「${inst.name || inst.uuid}」？若正在渲染建议先点上方「全部排空并关机」。`,
        params: { kind: 'pro', uuid: inst.uuid },
      })
    }
    else if (inst.status === 'shutdown') {
      rowActions.push({
        id: 'releaseInstance',
        label: '释放',
        color: 'warning',
        confirm: `确认释放已关机的 Pro 实例「${inst.name || inst.uuid}」？`,
        params: { uuid: inst.uuid },
      })
    }
    const dev = deviceOn(devices, inst.uuid, inst.name)
    const instAt = inst as { started_at?: string, created_at?: string }
    instanceRows.push({
      id: inst.uuid,
      cells: {
        name: inst.name || inst.uuid,
        device: dev?.name || '—',
        work: machineWork(devices, dev),
        up: isActive ? upFor(nowMs, instAt.started_at || instAt.created_at) : '—',
        kind: 'Pro',
        gpu: inst.gpu_name || inst.gpu_spec_uuid || cfg.gpuPresetName,
        region: formatRegion(inst.region_sign || inst.data_center || ''),
        price: p > 0 ? `￥${p.toFixed(2)}/时` : '—',
        ...(cfg.exposeWeb6006 || url ? { url: url || '—' } : {}),
        ssh: isRunning ? sshCommandWithKey(inst.info?.ssh_command) || '—' : '—',
        state: badge.text,
      },
      badge: { column: 'state', text: badge.text, color: badge.color },
      ...rowLinks(url, isRunning ? sshCommandWithKey(inst.info?.ssh_command) : ''),
      actions: rowActions,
    } as ViewRow)
  }

  for (const c of elasticContainers) {
    const isUnjoinedWarn = unjoinedUuidSet.has(c.uuid)
    const badge = isUnjoinedWarn
      ? { text: '未接入', color: 'warning' as const }
      : stateBadgeOf(c.status)
    const p = hourlyPriceOf(c)
    const cStatus = String(c.status ?? '').toLowerCase()
    const isActive = cStatus === 'running' || cStatus === 'starting' || cStatus === 'creating' || cStatus === 'scheduling' || cStatus === 'pulling'
    const isRunning = cStatus === 'running'
    const isAbnormal = cStatus === 'error' || cStatus === 'failed' || cStatus === 'abnormal' || cStatus === 'exited' || cStatus === 'crashloopbackoff'
    const url = isRunning ? extractService6006Url(c) : ''
    if (url) anyUrl = true
    const rowActions: ViewRowAction[] = []
    if (isActive || isAbnormal) {
      rowActions.push({
        id: 'blacklistContainer',
        label: '拉黑换机',
        color: 'warning',
        confirm: `确认将弹性容器「${c.uuid?.slice(0, 12)}」所在宿主机加入 AutoDL 黑名单（24 小时内不再调度到此机），并销毁该容器（不入复用缓存）由部署自动换新机？`,
        params: { uuid: c.uuid, deploymentUuid: c._deploymentUuid },
      })
    }
    if (isActive) {
      rowActions.push({
        id: 'stopInstance',
        label: '停止',
        color: 'error',
        confirm: `确认停止弹性容器「${c.uuid?.slice(0, 12)}」并将对应部署副本数减 1？`,
        params: { kind: 'elastic', uuid: c.uuid, deploymentUuid: c._deploymentUuid },
      })
    }
    const dev = deviceOn(devices, c.uuid)
    instanceRows.push({
      id: c.uuid,
      cells: {
        // the container's ID whole: the device's host name is
        // autodl-container-<it>, and AutoDL's console lists it so
        name: String(c.uuid ?? ''),
        device: dev?.name || '—',
        work: machineWork(devices, dev),
        up: isActive ? upFor(nowMs, c.started_at || c.created_at) : '—',
        kind: '弹性',
        gpu: c.gpu_name || cfg.gpuPresetName,
        region: formatRegion(c.data_center || c.region_sign || c.dc || ''),
        price: p > 0 ? `￥${p.toFixed(2)}/时` : '—',
        ...(cfg.exposeWeb6006 || url ? { url: url || '—' } : {}),
        ssh: isRunning ? sshCommandWithKey(c.info?.ssh_command) || '—' : '—',
        state: badge.text,
      },
      badge: { column: 'state', text: badge.text, color: badge.color },
      ...rowLinks(url, isRunning ? sshCommandWithKey(c.info?.ssh_command) : ''),
      actions: rowActions,
    } as ViewRow)
  }

  const showUrlCol = cfg.exposeWeb6006 || anyUrl

  const tokenBadge: ViewBadge = tokenDiag.status === 'ready'
    ? { column: 'state', text: '正常', color: 'success' }
    : tokenDiag.status === 'auto-create'
      ? { column: 'state', text: '自动创建', color: 'info' }
      : tokenDiag.status === 'warning'
        ? { column: 'state', text: '有提醒', color: 'warning' }
        : { column: 'state', text: '异常', color: 'error' }

  const tables: ViewTable[] = [
    {
      title: 'AutoDL 实例列表',
      empty: '当前没有运行中的 AutoDL 实例；可点击上方「开机…」按需开启不同型号，或在设置里启用自动扩缩',
      columns: [
        { key: 'state', label: '状态' },
        { key: 'name', label: '实例 / 容器' },
        { key: 'device', label: 'danio 设备' },
        { key: 'work', label: '当前任务' },
        { key: 'gpu', label: '显卡' },
        { key: 'region', label: '地区' },
        { key: 'kind', label: '计费方式' },
        { key: 'price', label: '单价' },
        { key: 'up', label: '运行时长' },
        { key: 'ssh', label: 'SSH 登录' },
        ...(showUrlCol ? [{ key: 'url', label: '6006 链接' }] : []),
      ],
      rows: instanceRows,
    },
    {
      title: CONFIG_TABLE_TITLE,
      columns: [
        { key: 'item', label: '项目' },
        { key: 'value', label: '配置' },
        { key: 'state', label: '状态' },
      ],
      rows: [
        {
          id: 'token',
          // a state only when something is off: a ready token says nothing
          cells: { item: '设备令牌', value: tokenDiag.tokenLabel, state: tokenDiag.status === 'ready' ? '' : tokenBadge.text },
          ...(tokenDiag.status === 'ready' ? {} : { badge: tokenBadge }),
        },
        { id: 'address', cells: { item: '接入地址', value: tokenDiag.address, state: '' } },
        { id: 'source', cells: { item: '安装来源', value: tokenDiag.source, state: '' } },
        { id: 'dirs', cells: { item: '本机目录', value: joinDirs(tokenDiag.cacheDir, tokenDiag.workDir), state: '' } },
        {
          id: 'sharedCacheDir',
          cells: {
            item: '共享缓存',
            value: cfg.sharedCacheGb > 0 ? `${tokenDiag.sharedCacheDir} · 上限 ${cfg.sharedCacheGb} GB` : tokenDiag.sharedCacheDir,
            state: '',
          },
        },
        cfg.exposeWeb6006
          ? {
              id: 'webToken',
              cells: {
                item: `${AUTODL_WEB_PORT} 登录密钥`,
                value: webInfo.token,
                state: webInfo.source === 'custom' ? '自定义' : '',
              },
              secret: 'value',
              copy: 'value',
              ...(webInfo.source === 'generated'
                ? {
                    actions: [{
                      id: 'resetWebToken',
                      label: '重置密钥',
                      icon: 'i-lucide-key-round',
                      color: 'neutral' as const,
                      confirm: `重新生成 ${AUTODL_WEB_PORT} 登录密钥？仅对之后新开或重启的容器生效，已运行的容器不受影响。`,
                    }],
                  }
                : {}),
            } as ViewRow
          : { id: 'web6006', cells: { item: `${AUTODL_WEB_PORT} 网页`, value: '未开放', state: '' } },
        state.sshKey?.private
          ? {
              id: 'sshKey',
              cells: { item: 'SSH 私钥', value: state.sshKey.private, state: '' },
              secret: 'value',
              copy: 'value',
              actions: [{
                id: 'resetSshKey',
                label: '重新生成',
                icon: 'i-lucide-key-round',
                color: 'neutral' as const,
                confirm: '重新生成 SSH 密钥？之后新开的机器只认新密钥；已开的机器仍认旧密钥，旧私钥要留到它们关机。',
              }],
            } as ViewRow
          : { id: 'sshKey', cells: { item: 'SSH 私钥', value: '—', state: '' } },
      ],
    },
  ]

  if (devices.all.length > 0) {
    tables.push({
      title: `已接入 danio 的 AutoDL 设备（令牌：${state.tokenName || cfg.danioToken || 'autodl'}）`,
      empty: '尚无设备接入',
      columns: [
        { key: 'name', label: '设备名' },
        { key: 'state', label: '状态' },
        { key: 'render', label: '接收渲染' },
        { key: 'work', label: '当前进度' },
      ],
      rows: devices.all.map((d): ViewRow => {
        const isBusy = Boolean(d.working) && d.online
        const badge: { text: string, color: ViewBadge['color'] } = !d.online
          ? { text: '离线', color: 'neutral' }
          : isBusy
            ? { text: '渲染中', color: 'info' }
            : { text: '在线空闲', color: 'success' }
        const nodeRender = deviceRenderState(d)
        const devIdleSince = !isBusy && d.online && cfg.autoScaleDown ? state.deviceIdleSince?.[d.id] : undefined
        let workText = isBusy ? (d.working?.name || d.working?.job || '渲染中') : '—'
        if (devIdleSince) {
          const elapsedMin = Math.floor(Math.max(0, nowMs - devIdleSince) / 60_000)
          const leftMin = Math.max(0, cfg.idleShutdownMinutes - elapsedMin)
          workText = leftMin > 0 ? `空闲 ${elapsedMin} 分钟（约 ${leftMin} 分钟后缩容）` : '空闲待单机缩容'
        }
        return {
          id: d.id,
          cells: {
            name: d.name,
            state: badge.text,
            render: nodeRender === false ? '已暂停' : '开启',
            work: workText,
          },
          badge: { column: 'state', text: badge.text, color: badge.color },
        }
      }),
    })
  }

  const summaryParts = [
    balance ? `余额 ￥${yuan(balance.assets)}` : null,
    `运行中 ${totalRunning} 台`,
    state.paused ? '已暂停调度' : (queue.activeJobs > 0 ? `队列 ${queue.activeJobs} 个任务` : '队列空闲'),
  ].filter(Boolean)

  const cleanableOffline = (!state.draining && !pendingPacks.incomplete && pendingPacks.count === 0)
    ? devices.offline.filter(d => !d.working && !isDeviceBackedByRunningCloud(d, inventory))
    : []
  const offlinePreview = cleanableOffline.slice(0, 6).map(d => d.name || d.id.slice(0, 8)).join('、')
    + (cleanableOffline.length > 6 ? ` 等 ${cleanableOffline.length} 台` : '')

  const viewActions: ActionDef[] = [
    ...(state.draining ? [] : [buildLaunchAction(cfg)]),
    state.paused
      ? {
          id: 'togglePause',
          label: '恢复调度',
          description: '恢复按设置自动扩缩与空闲关机',
          icon: 'i-lucide-play',
          color: 'success',
        }
      : {
          id: 'togglePause',
          label: '暂停调度',
          description: '暂停自动开机与自动关机，继续监控余额与实例并允许手动操作',
          icon: 'i-lucide-pause',
          color: 'warning',
        },
    ...(allMissingIds.length > 0
      ? [{
          id: 'pruneMissing',
          label: '清理失联登记',
          description: '仅移除当前确认的失联 UUID 记录（不会向 AutoDL 发起释放，也不会解除开机锁定）',
          icon: 'i-lucide-trash-2',
          color: 'warning' as const,
          confirm: `确认移除以下 ${allMissingIds.length} 条失联登记（${allMissingIds.join('、')}）？执行前将再次核对云端清单，若清单发生变化会自动中止。`,
          params: { uuids: [...allMissingIds] } as unknown as ActionDef['params'],
        }]
      : []),
    ...(pendingOps.length > 0
      ? [{
          id: 'unlockPending',
          label: '解除开机锁定',
          description: '确认已在 AutoDL 控制台核对后，仅解除当前确认的未决开机操作锁定',
          icon: 'i-lucide-shield-check',
          color: 'warning' as const,
          confirm: `确认已在 AutoDL 控制台核对并解除以下 ${pendingOps.length} 项开机锁定（${pendingOps.map(o => o.id).join('、')}）？`,
          params: { opIds: pendingOps.map(o => o.id) } as unknown as ActionDef['params'],
        }]
      : []),
    ...(cleanableOffline.length > 0
      ? [{
          id: 'cleanupOfflineDevices',
          label: `清理离线设备 (${cleanableOffline.length})`,
          description: '从 danio 设备列表移除已离线的 AutoDL 历史设备（保留渲染统计；若旧容器日后被复用会自动以新编号重新接入）',
          icon: 'i-lucide-trash-2',
          color: 'neutral' as const,
          confirm: `确认从 danio 移除以下 ${cleanableOffline.length} 台离线 AutoDL 设备（${offlinePreview}）？仅移除本插件令牌下的离线空闲设备，不影响在线机器与历史渲染统计。`,
          params: { deviceIds: cleanableOffline.map(d => d.id) } as unknown as ActionDef['params'],
        }]
      : []),
    {
      id: 'drainAll',
      label: '全部排空并关机',
      description: '暂停所有 AutoDL 设备接新镜头，等当前镜头渲染且帧包上传完毕后自动关机',
      icon: 'i-lucide-power-off',
      color: 'error',
      confirm: '将暂停所有 AutoDL 设备接新任务（手动固定台数模式下将同时暂停自动调度，避免下轮自动重启）；待渲染与帧包上传完成后关机。确认继续？',
    },
  ]

  return {
    summary: summaryParts.join(' · '),
    notices,
    metrics,
    tables,
    actions: viewActions,
    updatedAt: new Date(nowMs).toISOString(),
  }
}

/**
 * Minimal unconfigured view directing the user to enter their AutoDL developer token.
 */
export function renderSetupView(tokenDiag: TokenDiagnostic, nowMs: number): StatusView {
  const notices: ViewNotice[] = [
    {
      color: 'warning',
      title: '尚未配置 AutoDL 开发者 Token',
      body: '请切换到左侧「设置」页填入 AutoDL 控制台生成的开发者 Token 并保存。',
    },
  ]
  if (tokenDiag.error) {
    notices.push({
      color: 'warning',
      title: 'danio 设备令牌或外网连接待检查',
      body: tokenDiag.error,
    })
  }

  return {
    summary: '未配置 AutoDL 开发者 Token',
    notices,
    metrics: [],
    tables: [],
    actions: [],
    updatedAt: new Date(nowMs).toISOString(),
  }
}
