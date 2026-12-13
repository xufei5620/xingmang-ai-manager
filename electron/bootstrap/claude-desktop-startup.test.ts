import { afterEach, describe, expect, it, vi } from 'vitest'
import { scheduleClaudeDesktopStartup } from './claude-desktop-startup'

function fixture(platform: NodeJS.Platform = 'win32') {
  vi.useFakeTimers()
  let open!: () => void
  let restored!: () => void
  const quiet = new Promise<void>((resolve) => { open = resolve })
  const sessionReady = new Promise<void>((resolve) => { restored = resolve })
  const online = vi.fn(() => true)
  const downloadingUpdate = vi.fn(() => false)
  const queue = { activeKeys: [] as string[], pendingKeys: [] as string[] }
  const system = {
    recentScan: vi.fn<() => Promise<never> | null>(() => null),
    inspectInstallationQueue: () => queue,
    seedClaudeDesktopWorkspace: vi.fn(async () => undefined),
    topUpClaudeDesktopModels: vi.fn(async () => undefined),
  }
  const startup = { platform, quiet, sessionReady, online, downloadingUpdate, system }
  const stop = scheduleClaudeDesktopStartup(startup)
  return { open, restored, online, downloadingUpdate, queue, system, stop }
}

describe('Claude Desktop startup work', () => {
  afterEach(() => { vi.useRealTimers() })

  it('never starts a scan, waits out the quiet period and keeps workspace preparation independent of login', async () => {
    const f = fixture('darwin')
    await vi.advanceTimersByTimeAsync(90_000)
    expect(f.system.recentScan).not.toHaveBeenCalled()
    f.open()
    await vi.advanceTimersByTimeAsync(29_999)
    expect(f.system.seedClaudeDesktopWorkspace).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(f.system.seedClaudeDesktopWorkspace).toHaveBeenCalledOnce()
    expect(f.system.topUpClaudeDesktopModels).not.toHaveBeenCalled()
    f.restored()
    await vi.advanceTimersByTimeAsync(30_000)
    expect(f.system.topUpClaudeDesktopModels).not.toHaveBeenCalled()
    expect(f.system.recentScan).toHaveBeenCalledWith(0)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('yields to an in-flight scan, checks connectivity and queued work again before handing off once', async () => {
    const f = fixture()
    let reject!: () => void
    const scan = new Promise<never>((_, fail) => { reject = () => fail(new Error('scan failed')) })
    f.system.recentScan.mockReturnValue(scan)
    f.open()
    f.restored()
    await vi.advanceTimersByTimeAsync(60_000)
    expect(f.system.seedClaudeDesktopWorkspace).not.toHaveBeenCalled()
    expect(f.system.topUpClaudeDesktopModels).not.toHaveBeenCalled()
    f.online.mockReturnValue(false)
    f.system.recentScan.mockReturnValue(null)
    reject()
    await vi.advanceTimersByTimeAsync(30_000)
    f.online.mockReturnValue(true)
    f.queue.pendingKeys.push('node')
    await vi.advanceTimersByTimeAsync(30_000)
    f.queue.activeKeys.push(f.queue.pendingKeys.pop()!)
    await vi.advanceTimersByTimeAsync(30_000)
    f.queue.activeKeys.pop()
    f.downloadingUpdate.mockReturnValue(true)
    await vi.advanceTimersByTimeAsync(30_000)
    expect(f.system.seedClaudeDesktopWorkspace).not.toHaveBeenCalled()
    expect(f.system.topUpClaudeDesktopModels).not.toHaveBeenCalled()
    f.downloadingUpdate.mockReturnValue(false)
    f.system.seedClaudeDesktopWorkspace.mockRejectedValue(new Error('unavailable'))
    await vi.advanceTimersByTimeAsync(90_000)
    expect(f.system.seedClaudeDesktopWorkspace).toHaveBeenCalledOnce()
    expect(f.system.topUpClaudeDesktopModels).not.toHaveBeenCalled()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('does no work on unsupported platforms or after quit even with a late account answer', async () => {
    for (const platform of ['linux', 'win32'] as const) {
      const f = fixture(platform)
      f.open()
      await vi.advanceTimersByTimeAsync(1)
      if (platform === 'win32') f.stop()
      f.restored()
      await vi.advanceTimersByTimeAsync(90_000)
      expect(f.system.recentScan).not.toHaveBeenCalled()
      expect(f.system.seedClaudeDesktopWorkspace).not.toHaveBeenCalled()
      expect(f.system.topUpClaudeDesktopModels).not.toHaveBeenCalled()
      expect(vi.getTimerCount()).toBe(0)
    }
  })
})
