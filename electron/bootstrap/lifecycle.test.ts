import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { loginLaunchArgument } from '../login-launch'
import type { QuitReason } from '../window-lifecycle'
import { createChatQuit, createQuitCleanup, createQuitReopen } from './lifecycle'

describe('opening the app during exit', () => {
  function fixture(quitReason: QuitReason | null = 'quit', platform: NodeJS.Platform = 'win32') {
    const lifecycle = { quitReason, isSystemShuttingDown: false }
    const crashing = vi.fn(() => false)
    const relaunch = vi.fn()
    const reopen = createQuitReopen({
      lifecycle, crashing, relaunch, platform,
      args: ['.', loginLaunchArgument, 'xingmang://pay', platform === 'win32' ? 'C:\\old.xingcanvas' : '/old.xingcanvas'],
    })
    return { lifecycle, crashing, relaunch, reopen }
  }

  it('coalesces clicks with a pending restart and carries only newly selected project files', () => {
    const { reopen, relaunch } = fixture()
    const selected = 'C:\\new folder\\new.xingcanvas'
    expect(reopen.defer([selected, '--other', 'relative.xingcanvas', 'xingmang://pay'])).toBe(true)
    expect(reopen.defer([selected])).toBe(true)
    expect(reopen.defer()).toBe(true)
    expect(relaunch).not.toHaveBeenCalled()
    reopen.finish(true)
    expect(reopen.defer()).toBe(true)
    expect(relaunch).toHaveBeenCalledExactlyOnceWith(['.', selected])
  })

  it('opens the foreground window once for a Dock click, including a click after quit was dispatched', () => {
    for (const late of [false, true]) {
      const { reopen, relaunch } = fixture('quit', 'darwin')
      if (late) reopen.finish(false)
      expect(relaunch).not.toHaveBeenCalled()
      expect(reopen.defer()).toBe(true)
      if (!late) reopen.finish(false)
      reopen.defer()
      expect(relaunch).toHaveBeenCalledExactlyOnceWith(['.'])
    }
  })

  it('leaves a live window alone and never turns startup at login into a manual launch', () => {
    const { lifecycle, reopen, relaunch } = fixture(null)
    expect(reopen.defer()).toBe(false)
    lifecycle.quitReason = 'quit'
    expect(reopen.defer([loginLaunchArgument])).toBe(true)
    reopen.finish(false)
    expect(relaunch).not.toHaveBeenCalled()
  })

  it('does not start the old version during an install or remember its click after cancellation', () => {
    const { lifecycle, reopen, relaunch } = fixture('install-update')
    expect(reopen.defer()).toBe(true)
    lifecycle.quitReason = null
    expect(reopen.defer()).toBe(false)
    lifecycle.quitReason = 'quit'
    reopen.finish(false)
    expect(relaunch).not.toHaveBeenCalled()
  })

  it.each(['power-off', 'crash', 'install'])('checks %s again after cleanup before scheduling a restart', reason => {
    const { lifecycle, crashing, reopen, relaunch } = fixture()
    reopen.defer()
    if (reason === 'power-off') lifecycle.isSystemShuttingDown = true
    if (reason === 'crash') crashing.mockReturnValue(true)
    if (reason === 'install') lifecycle.quitReason = 'install-update'
    reopen.finish(true)
    expect(reopen.defer()).toBe(true)
    expect(relaunch).not.toHaveBeenCalled()
  })
})

describe('chat shutdown before exiting', () => {
  beforeEach(() => { vi.useFakeTimers() })
  afterEach(() => { vi.useRealTimers() })

  function fixture() {
    let drained!: () => void
    const chat = new Promise<void>(resolve => { drained = resolve })
    const prepare = vi.fn(() => chat)
    const stopProcesses = vi.fn(async () => {})
    const suspendHost = vi.fn(async () => {})
    const onError = vi.fn()
    const stop = createChatQuit({ prepare, stopProcesses, suspendHost, onError })
    return { drained, prepare, stopProcesses, suspendHost, onError, stop }
  }

  it('preserves the worker until the final chat reply and does not sleep through a clean quit', async () => {
    const f = fixture()
    const done = f.stop('install-update')
    await vi.advanceTimersByTimeAsync(1_780)
    expect(f.prepare).toHaveBeenCalledExactlyOnceWith('install-update')
    expect(f.suspendHost).not.toHaveBeenCalled()
    expect(f.stopProcesses).not.toHaveBeenCalled()
    f.drained()
    await done
    expect(f.suspendHost).toHaveBeenCalledOnce()
    expect(f.stopProcesses).toHaveBeenCalledOnce()
    expect(f.onError).not.toHaveBeenCalled()
    expect(vi.getTimerCount()).toBe(0)
  })

  it.each(['quit', 'crash'] as const)('stops live trees on a stalled drain and ignores late completion on %s', async reason => {
    const f = fixture()
    const done = f.stop(reason)
    await vi.advanceTimersByTimeAsync(reason === 'crash' ? 999 : 1_999)
    expect(f.suspendHost).not.toHaveBeenCalled()
    expect(f.stopProcesses).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    await done
    expect(f.onError).toHaveBeenCalledOnce()
    f.drained()
    await vi.advanceTimersByTimeAsync(5_000)
    expect(f.suspendHost).toHaveBeenCalledOnce()
    expect(f.stopProcesses).toHaveBeenCalledOnce()
  })

  it('waits for the worker even when chat preparation and CLI teardown throw', async () => {
    const f = fixture()
    f.prepare.mockImplementationOnce(() => { throw new Error('chat unavailable') })
    f.stopProcesses.mockRejectedValueOnce(new Error('CLI unavailable'))
    let stopped!: () => void
    f.suspendHost.mockImplementationOnce(() => new Promise<void>(resolve => { stopped = resolve }))
    const finished = vi.fn()
    const done = f.stop('crash').then(finished)
    await vi.advanceTimersByTimeAsync(0)
    expect(f.suspendHost).toHaveBeenCalledOnce()
    expect(finished).not.toHaveBeenCalled()
    stopped()
    await done
    expect(finished).toHaveBeenCalledOnce()
    expect(f.onError).toHaveBeenCalledTimes(2)
  })
})

describe('createQuitCleanup', () => {
  it('runs the steps in the order they were registered', () => {
    const calls: string[] = []
    const cleanup = createQuitCleanup({ onStepFailed: vi.fn() })
    cleanup.add('acceleration', () => calls.push('acceleration'))
    cleanup.add('acceleration-host', () => calls.push('acceleration-host'))
    cleanup.add('updater', () => calls.push('updater'))

    cleanup.run()

    expect(calls).toEqual(['acceleration', 'acceleration-host', 'updater'])
  })

  it('runs every step once even when the cleanup is asked to run again', () => {
    // 独立加速进程只该被放掉一次：它断开后自己按次数上限还原系统代理，退出再叫一遍不能让它多试一轮。
    const disposeHost = vi.fn()
    const cleanup = createQuitCleanup({ onStepFailed: vi.fn() })
    cleanup.add('acceleration-host', disposeHost)

    cleanup.run()
    cleanup.run()

    expect(disposeHost).toHaveBeenCalledTimes(1)
  })

  it('reports a throwing step by name and still runs the later ones', () => {
    // 以前一处抛错，后面的清理连同之后挂的 will-quit 全被跳过，独立加速进程就不会被放掉。
    const failure = new Error('dispose failed')
    const onStepFailed = vi.fn()
    const disposeHost = vi.fn()
    const markQuitting = vi.fn()
    const cleanup = createQuitCleanup({ onStepFailed })
    cleanup.add('acceleration', () => { throw failure })
    cleanup.add('acceleration-host', disposeHost)
    cleanup.add('unexpected-exit-flag', markQuitting)

    expect(() => cleanup.run()).not.toThrow()

    expect(onStepFailed).toHaveBeenCalledTimes(1)
    expect(onStepFailed).toHaveBeenCalledWith('acceleration', failure)
    expect(disposeHost).toHaveBeenCalledTimes(1)
    expect(markQuitting).toHaveBeenCalledTimes(1)
  })

  it('keeps going when reporting a failure throws as well', () => {
    const later = vi.fn()
    const cleanup = createQuitCleanup({ onStepFailed: () => { throw new Error('log closed') } })
    cleanup.add('first', () => { throw new Error('first failed') })
    cleanup.add('second', later)

    expect(() => cleanup.run()).not.toThrow()
    expect(later).toHaveBeenCalledTimes(1)
  })

  it('never runs a step registered after the cleanup ran, like a will-quit listener added too late', () => {
    const late = vi.fn()
    const cleanup = createQuitCleanup({ onStepFailed: vi.fn() })
    cleanup.run()
    cleanup.add('display-watch', late)
    cleanup.run()

    expect(late).not.toHaveBeenCalled()
  })

  it('does nothing when no step was registered', () => {
    const onStepFailed = vi.fn()
    const cleanup = createQuitCleanup({ onStepFailed })

    expect(() => cleanup.run()).not.toThrow()
    expect(onStepFailed).not.toHaveBeenCalled()
  })
})
