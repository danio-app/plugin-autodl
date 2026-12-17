import { describe, expect, test } from 'bun:test'
import { machineWork } from '../src/view.ts'

const dev = (over: Record<string, unknown>) => ({ id: 'd1', name: 'autodl-521', hostname: 'autodl-container-abc', online: true, ...over }) as any

describe('which danio device each machine is, doing what', () => {
  test('not joined, offline, idle', () => {
    const devices: any = { all: [] }
    expect(machineWork(devices, undefined)).toBe('未接入 danio')
    expect(machineWork(devices, dev({ online: false }))).toBe('离线')
    expect(machineWork(devices, dev({}))).toBe('空闲')
  })
  test('preparing: downloading with speed, waiting on another by its name, rendering', () => {
    const other = dev({ id: 'd2', name: 'autodl-522', hostname: 'autodl-container-xyz' })
    const devices: any = { all: [other] }
    const w = { job: 'j', name: 'Shot', chunk: 0, frames: '1..24', preparing: true }
    expect(machineWork(devices, dev({ working: { ...w, prep: { stage: 'files', done: 50, total: 100, from: 'store', rate: 2 << 20 } } })))
      .toBe('下载文件 50% · 2.0 MB/s · Shot · 帧 1..24')
    expect(machineWork(devices, dev({ working: { ...w, prep: { stage: 'files', done: 0, total: 100, from: 'wait', holder: 'autodl-container-xyz', waited: 12 } } })))
      .toBe('等 autodl-522 下载文件 · 已等 12 秒 · Shot · 帧 1..24')
    expect(machineWork(devices, dev({ working: w }))).toBe('准备中 · Shot · 帧 1..24')
    expect(machineWork(devices, dev({ working: { ...w, preparing: false } }))).toBe('渲染 · Shot · 帧 1..24')
  })
})
