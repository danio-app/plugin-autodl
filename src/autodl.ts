/**
 * AutoDL Open API client (https://api.autodl.com).
 * Covers Elastic Deployment, Container Instance Pro, and Wallet Balance APIs.
 */

const DEFAULT_BASE_URL = 'https://api.autodl.com'

export type AutoDLErrorOutcome = 'rejected' | 'uncertain'

export interface AutoDLErrorMeta {
  status?: number
  code?: string
  requestId?: string
  path?: string
  /**
   * 'rejected': the provider returned a valid structured business rejection (HTTP 2xx/4xx
   *             excluding 408/499 with a non-transient error code) proving the resource was not created.
   * 'uncertain': network timeout, gateway/5xx error, non-JSON body, or empty UUID — the provider
   *              may have created a billable resource so callers must keep the creation lock.
   */
  outcome?: AutoDLErrorOutcome
}

export class AutoDLError extends Error {
  status?: number
  code?: string
  requestId?: string
  path?: string
  outcome: AutoDLErrorOutcome

  constructor(message: string, meta: AutoDLErrorMeta = {}) {
    super(message)
    this.name = 'AutoDLError'
    this.status = meta.status
    this.code = meta.code
    this.requestId = meta.requestId
    this.path = meta.path
    this.outcome = meta.outcome ?? 'uncertain'
  }
}

const DEFINITE_REJECTION_CODES = new Set([
  'NoStock',
  'InsufficientStock',
  'OutOfStock',
  'ResourceInsufficient',
  'GpuStockInsufficient',
  'InsufficientBalance',
  'BalanceNotEnough',
  'Arrears',
  'QuotaExceeded',
  'LimitExceeded',
  'RequestParameterIsWrong',
  'InvalidParameter',
  'InvalidArgument',
  'ParameterError',
  'Unauthorized',
  'Forbidden',
  'PermissionDenied',
  'AuthFailed',
  'InvalidToken',
  'ImageNotFound',
  'SpecNotFound',
  'RegionNotFound',
])

function classifyResponseError(status: number, code?: string, msg?: string): AutoDLErrorOutcome {
  // Allowlist only known structured business rejections on 2xx or non-timeout 4xx.
  // Any unknown error code or timeout-like message is treated as 'uncertain' so creation locks stay safe.
  const statusDefinite = (status >= 200 && status < 300) || (status >= 400 && status < 500 && status !== 408 && status !== 499)
  if (!statusDefinite) return 'uncertain'
  if (typeof code !== 'string' || !DEFINITE_REJECTION_CODES.has(code.trim())) return 'uncertain'
  if (typeof msg === 'string' && /timeout|timed\s*out|gateway|unavailable|internal/i.test(msg)) return 'uncertain'
  return 'rejected'
}

export interface AutoDLBalance {
  assets?: number
  voucher_balance?: number
  accumulate?: number
}

export interface AutoDLDeployment {
  uuid: string
  name?: string
  status?: string
  replica_num?: number
}

export interface AutoDLInstanceInfo {
  service_6006_port_url?: string
  service_6008_port_url?: string
  service_6006_domain?: string
  service_url?: string
  ssh_command?: string
  machine_alias?: string
  region_name?: string
}

export interface GpuStockEntry {
  idle: number
  total: number
}

export interface AutoDLContainer {
  uuid: string
  status?: string
  machine_id?: string
  stop_reason?: string
  stopped_reason?: string
  power_off_by_user?: boolean
  created_at?: string
  started_at?: string
  stopped_at?: string
  gpu_name?: string
  data_center?: string
  region_sign?: string
  dc?: string
  price?: number
  price_per_hour?: number
  unit_price?: number
  info?: AutoDLInstanceInfo
  service_6006_port_url?: string
  service_6006_domain?: string
  service_url?: string
}

export interface AutoDLProInstance {
  uuid: string
  name?: string
  status?: string
  gpu_name?: string
  gpu_spec_uuid?: string
  region_sign?: string
  data_center?: string
  price?: number
  price_per_hour?: number
  unit_price?: number
  info?: AutoDLInstanceInfo
  service_6006_port_url?: string
  service_6006_domain?: string
  service_url?: string
}

export interface CreateDeploymentOptions {
  name: string
  replicaNum: number
  reuseContainer: boolean
  dcList: string[]
  gpuNameSet: string[]
  gpuNum: number
  cudaFrom: number
  cudaTo?: number
  priceFrom?: number
  priceTo: number
  imageUuid: string
  cmd: string
  cmdBeforeShutdown?: string
  cpuFrom?: number
  cpuTo?: number
  memFrom?: number
  memTo?: number
  service6006PortProtocol?: 'http' | 'tcp'
}

export interface CreateProInstanceOptions {
  dataCenterList?: string[]
  gpuAmount: number
  expandDiskGb: number
  gpuSpecUuid: string
  imageUuid: string
  cudaFrom: number
  instanceName: string
  startCommand: string
}

export interface StopContainerOptions {
  decreaseReplica?: boolean
  noCache?: boolean
  cmdBeforeShutdown?: string
}

export interface AutoDLBlacklistEntry {
  deployment_container_uuid?: string
  machine_uuid?: string
  comment?: string
  expired_at?: string
}

export interface AutoDLClientLike {
  getBalance?: () => Promise<AutoDLBalance | null>
  getRegionGpuStock?: (regionSign: string, opts?: { cudaFrom?: number, cudaTo?: number, gpuName?: string, priceTo?: number }) => Promise<Record<string, GpuStockEntry>>
  createDeployment: (opts: CreateDeploymentOptions) => Promise<string>
  listDeployments: (pageIndex?: number, pageSize?: number) => Promise<AutoDLDeployment[]>
  setDeploymentReplicas: (deploymentUuid: string, replicaNum: number) => Promise<unknown>
  listDeploymentContainers?: (deploymentUuid: string, status?: string[]) => Promise<AutoDLContainer[]>
  stopDeploymentContainer: (containerUuid: string, opts?: StopContainerOptions) => Promise<unknown>
  blacklistDeploymentContainer?: (containerUuid: string, comment?: string) => Promise<unknown>
  listDeploymentBlacklist?: () => Promise<AutoDLBlacklistEntry[]>
  deleteDeployment?: (deploymentUuid: string) => Promise<unknown>
  createProInstance: (opts: CreateProInstanceOptions) => Promise<string>
  listProInstances: (pageIndex?: number, pageSize?: number) => Promise<AutoDLProInstance[]>
  powerOnProInstance: (instanceUuid: string, startCommand?: string) => Promise<unknown>
  powerOffProInstance: (instanceUuid: string) => Promise<unknown>
  releaseProInstance: (instanceUuid: string) => Promise<unknown>
}

export interface AutoDLClientOptions {
  baseUrl?: string
  fetchImpl?: typeof fetch
  timeoutMs?: number
}

export class AutoDLClient implements AutoDLClientLike {
  token: string
  baseUrl: string
  fetchImpl: typeof fetch
  timeoutMs: number

  constructor(token: string, opts: AutoDLClientOptions = {}) {
    this.token = token
    this.baseUrl = (opts.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, '')
    this.fetchImpl = opts.fetchImpl ?? fetch
    this.timeoutMs = opts.timeoutMs ?? 25_000
  }

  async request<T = any>(method: string, path: string, body?: Record<string, unknown>, timeoutMs?: number): Promise<T> {
    const url = `${this.baseUrl}${path}`
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs ?? this.timeoutMs)
    try {
      const headers: Record<string, string> = {
        Authorization: this.token,
      }
      const init: RequestInit = {
        method,
        headers,
        signal: controller.signal,
      }
      if (body !== undefined) {
        headers['Content-Type'] = 'application/json'
        init.body = JSON.stringify(body)
      }
      const res = await this.fetchImpl(url, init)
      const text = await res.text()
      let data: { code?: string, msg?: string, request_id?: string, data?: T }
      try {
        data = text ? JSON.parse(text) : {}
      }
      catch {
        throw new AutoDLError(`AutoDL 返回了非 JSON 响应 (HTTP ${res.status}): ${text.slice(0, 200)}`, {
          status: res.status,
          path,
          outcome: 'uncertain',
        })
      }
      if (!res.ok || data.code !== 'Success') {
        const msg = data.msg || `HTTP ${res.status}`
        throw new AutoDLError(`AutoDL 接口失败 [${method} ${path}]: ${msg} (code=${data.code ?? 'unknown'})`, {
          status: res.status,
          code: data.code,
          requestId: data.request_id,
          path,
          outcome: classifyResponseError(res.status, data.code, data.msg),
        })
      }
      return data.data as T
    }
    catch (err) {
      if (err instanceof AutoDLError) throw err
      const message = err instanceof Error ? err.message : String(err)
      throw new AutoDLError(`AutoDL 网络请求异常 [${method} ${path}]: ${message}`, {
        path,
        outcome: 'uncertain',
      })
    }
    finally {
      clearTimeout(timer)
    }
  }

  async getBalance(): Promise<AutoDLBalance> {
    // Official AutoDL docs call POST /api/v1/dev/wallet/balance with no body and
    // no Content-Type header; fall back to `{}` if a gateway requires a JSON object.
    try {
      return await this.request<AutoDLBalance>('POST', '/api/v1/dev/wallet/balance')
    }
    catch (err) {
      if (err instanceof AutoDLError && err.code === 'RequestParameterIsWrong') {
        return this.request<AutoDLBalance>('POST', '/api/v1/dev/wallet/balance', {})
      }
      throw err
    }
  }

  async createDeployment(opts: CreateDeploymentOptions): Promise<string> {
    const payload = {
      name: opts.name,
      deployment_type: 'ReplicaSet',
      replica_num: opts.replicaNum,
      reuse_container: opts.reuseContainer,
      reuse_container_scope: 'deployment',
      container_template: {
        dc_list: opts.dcList,
        gpu_name_set: opts.gpuNameSet,
        gpu_num: opts.gpuNum,
        cuda_v_from: opts.cudaFrom,
        cuda_v_to: opts.cudaTo ?? 132,
        cpu_num_from: opts.cpuFrom ?? 1,
        cpu_num_to: opts.cpuTo ?? 256,
        memory_size_from: opts.memFrom ?? 1,
        memory_size_to: opts.memTo ?? 2048,
        price_from: opts.priceFrom ?? 100,
        price_to: opts.priceTo,
        image_uuid: opts.imageUuid,
        cmd: opts.cmd,
        ...(opts.cmdBeforeShutdown ? { cmd_before_shutdown: opts.cmdBeforeShutdown } : {}),
        ...(opts.service6006PortProtocol ? { service_6006_port_protocol: opts.service6006PortProtocol } : {}),
      },
    }
    const data = await this.request<{ deployment_uuid?: string } | string>('POST', '/api/v1/dev/deployment', payload)
    const uuid = (typeof data === 'string' ? data : (data?.deployment_uuid ?? '')).trim()
    if (!uuid) {
      throw new AutoDLError('AutoDL 创建弹性部署返回了空 UUID，无法确认是否已创建计费资源', {
        status: 200,
        code: 'EmptyUuid',
        path: '/api/v1/dev/deployment',
        outcome: 'uncertain',
      })
    }
    return uuid
  }

  async listDeployments(pageIndex = 1, pageSize = 50): Promise<AutoDLDeployment[]> {
    const data = await this.request<{ list?: AutoDLDeployment[] }>('POST', '/api/v1/dev/deployment/list', {
      page_index: pageIndex,
      page_size: pageSize,
    })
    return data?.list ?? []
  }

  async setDeploymentReplicas(deploymentUuid: string, replicaNum: number): Promise<unknown> {
    return this.request('PUT', '/api/v1/dev/deployment/replica_num', {
      deployment_uuid: deploymentUuid,
      replica_num: replicaNum,
    })
  }

  async listDeploymentContainers(deploymentUuid: string, status: string[] = []): Promise<AutoDLContainer[]> {
    const pageSize = 100
    const maxPages = 10
    const out: AutoDLContainer[] = []
    const seen = new Set<string>()
    for (let pageIndex = 1; pageIndex <= maxPages; pageIndex++) {
      const payload: Record<string, unknown> = {
        deployment_uuid: deploymentUuid,
        page_index: pageIndex,
        page_size: pageSize,
      }
      if (status.length > 0) payload.status = status
      const data = await this.request<{ list?: AutoDLContainer[] }>('POST', '/api/v1/dev/deployment/container/list', payload)
      const batch = data?.list ?? []
      if (batch.length === 0) break
      let added = 0
      for (const item of batch) {
        if (item?.uuid) {
          if (seen.has(item.uuid)) continue
          seen.add(item.uuid)
        }
        out.push(item)
        added++
      }
      if (batch.length < pageSize || added === 0) break
    }
    return out
  }

  async stopDeploymentContainer(containerUuid: string, opts: StopContainerOptions = {}): Promise<unknown> {
    return this.request('PUT', '/api/v1/dev/deployment/container/stop', {
      deployment_container_uuid: containerUuid,
      decrease_one_replica_num: Boolean(opts.decreaseReplica),
      no_cache: Boolean(opts.noCache),
      ...(opts.cmdBeforeShutdown ? { cmd_before_shutdown: opts.cmdBeforeShutdown } : {}),
    })
  }

  /**
   * Blacklist the physical host of an unhealthy elastic container for 24 hours
   * (AutoDL automatically expires the host ban after 24h).
   */
  async blacklistDeploymentContainer(containerUuid: string, comment = '容器异常，禁止在该宿主机调度 24 小时'): Promise<unknown> {
    return this.request('POST', '/api/v1/dev/deployment/blacklist', {
      deployment_container_uuid: containerUuid,
      comment,
    })
  }

  async listDeploymentBlacklist(): Promise<AutoDLBlacklistEntry[]> {
    const data = await this.request<AutoDLBlacklistEntry[] | { list?: AutoDLBlacklistEntry[] }>('GET', '/api/v1/dev/deployment/blacklist')
    if (Array.isArray(data)) return data
    return Array.isArray(data?.list) ? data.list : []
  }

  async stopDeployment(deploymentUuid: string): Promise<unknown> {
    return this.request('PUT', '/api/v1/dev/deployment/operate', {
      deployment_uuid: deploymentUuid,
      operate: 'stop',
    })
  }

  async deleteDeployment(deploymentUuid: string): Promise<unknown> {
    return this.request('DELETE', '/api/v1/dev/deployment', {
      deployment_uuid: deploymentUuid,
    })
  }

  async getRegionGpuStock(
    regionSign: string,
    opts: { cudaFrom?: number, cudaTo?: number, gpuName?: string, priceTo?: number } = {},
  ): Promise<Record<string, GpuStockEntry>> {
    const raw = await this.request<unknown>('POST', '/api/v1/dev/machine/region/gpu_stock', {
      region_sign: regionSign,
      cuda_v_from: opts.cudaFrom ?? 118,
      cuda_v_to: opts.cudaTo ?? 132,
      ...(opts.gpuName ? { gpu_name: opts.gpuName } : {}),
      ...(opts.priceTo && opts.priceTo > 0 ? { price_to: opts.priceTo } : {}),
    }, Math.min(this.timeoutMs, 8_000))
    return parseGpuStockResponse(raw)
  }

  async createProInstance(opts: CreateProInstanceOptions): Promise<string> {
    const body: Record<string, unknown> = {
      req_gpu_amount: opts.gpuAmount,
      expand_system_disk_by_gb: opts.expandDiskGb,
      gpu_spec_uuid: opts.gpuSpecUuid,
      image_uuid: opts.imageUuid,
      cuda_v_from: opts.cudaFrom,
      instance_name: opts.instanceName,
      start_command: opts.startCommand,
    }
    if (Array.isArray(opts.dataCenterList) && opts.dataCenterList.length > 0) {
      body.data_center_list = opts.dataCenterList
    }
    const raw = await this.request<unknown>('POST', '/api/v1/dev/instance/pro/create', body)
    const uuid = typeof raw === 'string' ? raw.trim() : ''
    if (!uuid) {
      throw new AutoDLError('AutoDL 创建 Pro 实例返回了空 UUID，无法确认是否已创建计费资源', {
        status: 200,
        code: 'EmptyUuid',
        path: '/api/v1/dev/instance/pro/create',
        outcome: 'uncertain',
      })
    }
    return uuid
  }

  async listProInstances(pageIndex = 1, pageSize = 50): Promise<AutoDLProInstance[]> {
    const data = await this.request<{ list?: AutoDLProInstance[] }>('POST', '/api/v1/dev/instance/pro/list', {
      page_index: pageIndex,
      page_size: pageSize,
    })
    return data?.list ?? []
  }

  async powerOnProInstance(instanceUuid: string, startCommand?: string): Promise<unknown> {
    return this.request('POST', '/api/v1/dev/instance/pro/power_on', {
      instance_uuid: instanceUuid,
      payload: 'gpu',
      ...(startCommand ? { start_command: startCommand } : {}),
    })
  }

  async powerOffProInstance(instanceUuid: string): Promise<unknown> {
    return this.request('POST', '/api/v1/dev/instance/pro/power_off', {
      instance_uuid: instanceUuid,
    })
  }

  async releaseProInstance(instanceUuid: string): Promise<unknown> {
    return this.request('POST', '/api/v1/dev/instance/pro/release', {
      instance_uuid: instanceUuid,
    })
  }
}

/**
 * Parse AutoDL /api/v1/dev/machine/region/gpu_stock response data:
 * either an array of single-key objects `[{ "RTX 4090": { idle_gpu_num, total_gpu_num } }]`
 * or a plain map `{ "RTX 4090": { idle_gpu_num, total_gpu_num } }`.
 */
export function parseGpuStockResponse(raw: unknown): Record<string, GpuStockEntry> {
  const out: Record<string, GpuStockEntry> = {}
  const ingest = (entry: unknown) => {
    if (!entry || typeof entry !== 'object') return
    for (const [gpuName, stats] of Object.entries(entry as Record<string, unknown>)) {
      const name = gpuName.trim()
      if (!name || !stats || typeof stats !== 'object') continue
      const obj = stats as { idle_gpu_num?: unknown, total_gpu_num?: unknown }
      const idle = Math.max(0, Number(obj.idle_gpu_num ?? 0) || 0)
      const total = Math.max(0, Number(obj.total_gpu_num ?? 0) || 0)
      const prev = out[name]
      out[name] = prev
        ? { idle: prev.idle + idle, total: prev.total + total }
        : { idle, total }
    }
  }
  if (Array.isArray(raw)) {
    for (const item of raw) ingest(item)
  }
  else {
    ingest(raw)
  }
  return out
}
