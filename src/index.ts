/**
 * danio plugin entrypoint for AutoDL GPU bursting (TypeScript + @danio-app/plugin).
 * Loaded directly by danio's Bun plugin host (internal/plugin/host.js) with zero build step.
 */

import type { Plugin, PluginEventType, StatusView } from '@danio-app/plugin'
import { AutoDLClient } from './autodl.ts'
import { parseConfig, type AutoDLSettings } from './config.ts'
import { createReconciler, inspectTokenDiagnostic } from './scaler.ts'
import { loadState } from './state.ts'
import { renderSetupView } from './view.ts'
import { createEventGate } from './gate.ts'

const SUBSCRIBED_EVENTS: PluginEventType[] = [
  'queue.busy',
  'queue.idle',
  'job.submitted',
  'shot.done',
  'job.done',
  'job.attention',
  'device.joined',
  'device.removed',
]

const init: Plugin<AutoDLSettings> = async (ctx) => {
  const cfg = parseConfig(ctx.settings)

  if (!cfg.autodlToken) {
    ctx.log.warn('尚未配置 AutoDL 开发者 Token，请在左侧「设置」页填写并保存')
    const buildSetupView = async (): Promise<StatusView> => {
      const state = await loadState(ctx).catch(() => ({}))
      const tokenDiag = await inspectTokenDiagnostic(ctx.api, cfg, state)
      const view = renderSetupView(tokenDiag, Date.now())
      if (typeof ctx.status === 'function') {
        try { ctx.status(view) }
        catch {}
      }
      return view
    }
    await buildSetupView()
    return {
      events: {
        types: SUBSCRIBED_EVENTS,
        handle: async () => {},
      },
      view: buildSetupView,
    }
  }

  const autodl = new AutoDLClient(cfg.autodlToken)
  const { reconcile, buildView, actions, actionForm } = createReconciler({ ctx, cfg, autodl })

  ctx.log(
    `AutoDL 插件已启动：模式=${cfg.runMode}, GPU=${cfg.gpuPresetName}, 地区=${cfg.dataCenter}, `
    + `台数=${cfg.replicas}, 空闲关机=${cfg.idleShutdownMinutes}分钟, 令牌=${cfg.danioToken || '(自动)'}`,
  )

  void autodl.getBalance().then((b) => {
    if (!b) return
    const yuan = (n?: number) => (Number(n ?? 0) / 1000).toFixed(2)
    ctx.log(`AutoDL 账户余额：￥${yuan(b.assets)}（代金券 ￥${yuan(b.voucher_balance)}，累计消费 ￥${yuan(b.accumulate)}）`)
  }).catch((err) => {
    ctx.log.warn(`读取 AutoDL 账户余额失败：${err instanceof Error ? err.message : String(err)}`)
  })

  void reconcile('startup')
  // shots done, devices joining: folded into one reconcile every 20 s
  const gate = createEventGate(reconcile)

  const timer = setInterval(() => {
    void reconcile('timer')
  }, cfg.pollIntervalSeconds * 1000)
  if (typeof timer.unref === 'function') timer.unref()

  return {
    events: {
      types: SUBSCRIBED_EVENTS,
      handle: async (event) => {
        gate.event(event?.type ?? 'unknown')
      },
    },
    view: async () => buildView({ forceBalance: true }),
    actions,
    actionForm,
  }
}

export default init
