import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it, vi } from 'vitest'

const bridge = vi.hoisted(() => ({ executeInMainWorld: vi.fn(), exposeInMainWorld: vi.fn() }))
vi.mock('electron', () => ({ contextBridge: bridge }))

describe('isolated window preload', () => {
  it('only takes an interface away and gives the page nothing', async () => {
    await import('./isolated-window-preload')
    expect(bridge.exposeInMainWorld).not.toHaveBeenCalled()
    expect(bridge.executeInMainWorld).toHaveBeenCalledOnce()
    // 真跑一遍：两个名字都要没有，别的留着。
    const { func } = bridge.executeInMainWorld.mock.calls[0][0] as { func(): void }
    vi.stubGlobal('RTCPeerConnection', class {})
    vi.stubGlobal('webkitRTCPeerConnection', class {})
    func()
    expect(['RTCPeerConnection' in globalThis, 'webkitRTCPeerConnection' in globalThis, 'URL' in globalThis]).toEqual([false, false, true])
  })

  it('cannot reach the main process', () => {
    const source = fs.readFileSync(path.join(__dirname, 'isolated-window-preload.ts'), 'utf8')
    expect(source.match(/^import .*$/gm)).toEqual(["import { contextBridge } from 'electron'"])
    expect(source).not.toMatch(/ipcRenderer|exposeInMainWorld|require\(/)
  })
})
