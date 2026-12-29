import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createUiRecovery, type UiRecoveryOptions } from './ui-recovery'

function createFixture(overrides: Partial<UiRecoveryOptions> = {}) {
  let clock = 0
  const options = {
    runtimeLog: { log: vi.fn(), exception: vi.fn() },
    loadInterface: vi.fn(async () => {}),
    loadCrashPage: vi.fn(async () => {}),
    isInterfaceEmpty: vi.fn(async () => false),
    canReturnToClassic: true,
    returnToClassic: vi.fn(async () => true),
    countRunningTasks: vi.fn((): number | undefined => 2),
    createSupportQr: vi.fn(async () => 'data:image/png;base64,AA'),
    exportReport: vi.fn(async (): Promise<{ filePath: string; folderName: string } | null> => ({ filePath: '/home/someone/Desktop/report.txt', folderName: 'Desktop' })),
    revealReport: vi.fn(),
    promptUnavailable: vi.fn(async (): Promise<'restart' | 'quit'> => 'restart'),
    restart: vi.fn(async () => true),
    quit: vi.fn(async () => true),
    whenWindowVisible: vi.fn((run: () => void) => { run(); return () => {} }),
    now: () => clock,
  }
  return { options, recovery: createUiRecovery({ ...options, ...overrides }), advance: (milliseconds: number) => { clock += milliseconds } }
}

describe('ui recovery', () => {
  beforeEach(() => { vi.useFakeTimers() })
  afterEach(() => { vi.useRealTimers() })

  it('switches to the recovery page once however many errors the interface reports on its way out', async () => {
    const { options, recovery } = createFixture()
    await recovery.service.reportFailure({ page: 'interface', message: 'first' })
    await recovery.service.reportFailure({ page: 'interface', message: 'second' })
    expect(options.loadCrashPage).toHaveBeenCalledExactlyOnceWith({ failedAgain: false, canReturnToClassic: true })
    expect(options.promptUnavailable).not.toHaveBeenCalled()
    expect(recovery.showingCrashPage).toBe(true)
  })

  it('says it failed again only when the reload did not hold', async () => {
    const { options, recovery, advance } = createFixture()
    recovery.fail('code-error')
    await recovery.service.reload()
    await vi.runAllTimersAsync()
    expect(options.loadInterface).toHaveBeenCalledOnce()
    advance(30_000)
    recovery.fail('process-gone')
    expect(options.loadCrashPage).toHaveBeenLastCalledWith({ failedAgain: true, canReturnToClassic: true })
    await recovery.service.reload()
    await vi.runAllTimersAsync()
    advance(11 * 60_000)
    recovery.fail('code-error')
    expect(options.loadCrashPage).toHaveBeenLastCalledWith({ failedAgain: false, canReturnToClassic: true })
  })

  it('falls back to a system dialog when the recovery page cannot open either', async () => {
    const { options, recovery } = createFixture()
    recovery.fail('load-failed')
    recovery.fail('load-failed', { failedPage: 'crash' })
    recovery.fail('load-failed', { failedPage: 'crash' })
    await vi.runAllTimersAsync()
    expect(options.promptUnavailable).toHaveBeenCalledOnce()
    expect(options.restart).toHaveBeenCalledOnce()
    expect(options.quit).not.toHaveBeenCalled()
  })

  it('asks again when the customer chose to wait for a running answer instead of leaving', async () => {
    const promptUnavailable = vi.fn(async () => 'quit' as const)
    const quit = vi.fn(async () => true).mockResolvedValueOnce(false)
    const { recovery } = createFixture({ promptUnavailable, quit })
    recovery.fail('load-failed')
    recovery.fail('load-failed', { failedPage: 'crash' })
    await vi.runAllTimersAsync()
    expect(promptUnavailable).toHaveBeenCalledTimes(2)
    expect(quit).toHaveBeenCalledTimes(2)
  })

  it('keeps the dialog back while the window sits in the tray', async () => {
    let reveal: (() => void) | undefined
    const { options, recovery } = createFixture({ whenWindowVisible: vi.fn((run) => { reveal = run; return () => {} }) })
    recovery.fail('load-failed')
    recovery.fail('process-gone', { failedPage: 'crash' })
    await vi.runAllTimersAsync()
    expect(options.promptUnavailable).not.toHaveBeenCalled()
    reveal?.()
    await vi.runAllTimersAsync()
    expect(options.promptUnavailable).toHaveBeenCalledOnce()
  })

  it('notices an interface that loaded but never drew anything', async () => {
    const { options, recovery } = createFixture({ isInterfaceEmpty: vi.fn(async () => true) })
    recovery.pageLoaded('interface')
    await vi.advanceTimersByTimeAsync(5_000)
    expect(options.loadCrashPage).toHaveBeenCalledOnce()
    recovery.pageLoaded('crash')
    await vi.advanceTimersByTimeAsync(5_000)
    expect(options.promptUnavailable).toHaveBeenCalledOnce()
  })

  it('follows the page that really loaded, for example after coming back from the tray', () => {
    const { options, recovery } = createFixture()
    recovery.fail('code-error')
    recovery.pageLoaded('interface')
    expect(recovery.showingCrashPage).toBe(false)
    recovery.fail('code-error')
    expect(options.loadCrashPage).toHaveBeenCalledTimes(2)
  })

  it('leaves out what it could not find out instead of guessing', async () => {
    const { recovery } = createFixture({ countRunningTasks: () => undefined, createSupportQr: async () => { throw new Error('no code') } })
    expect(await recovery.service.getInfo()).toEqual({ ok: true, data: {} })
  })

  it('only names the folder a report went to and only opens that one', async () => {
    const { options, recovery } = createFixture()
    await expect(recovery.service.openReportFolder()).rejects.toThrow('还没有导出过诊断报告')
    expect(await recovery.service.exportReport()).toEqual({ ok: true, data: { folderName: 'Desktop' } })
    await recovery.service.openReportFolder()
    expect(options.revealReport).toHaveBeenCalledExactlyOnceWith('/home/someone/Desktop/report.txt')
    options.exportReport.mockResolvedValueOnce(null)
    expect(await recovery.service.exportReport()).toEqual({ ok: true, data: { folderName: null } })
  })

  it('refuses to restart into the classic interface unless the recovery page of a trial build asks', async () => {
    const trial = createFixture()
    await expect(trial.recovery.service.returnToClassic()).rejects.toThrow()
    trial.recovery.fail('code-error')
    expect(await trial.recovery.service.returnToClassic()).toEqual({ ok: true, data: { restarting: true } })
    const customer = createFixture({ canReturnToClassic: false })
    customer.recovery.fail('code-error')
    await expect(customer.recovery.service.returnToClassic()).rejects.toThrow()
    expect(customer.options.returnToClassic).not.toHaveBeenCalled()
  })

  it('allows a trial switch from sign-in only while the main process still sees a signed-out account', async () => {
    let signedOut = true
    const { options, recovery } = createFixture({ isSignedOut: () => signedOut })
    expect(await recovery.service.returnToClassic()).toEqual({ ok: true, data: { restarting: true } })
    expect(options.returnToClassic).toHaveBeenCalledExactlyOnceWith('interface')
    signedOut = false
    await expect(recovery.service.returnToClassic()).rejects.toThrow('现在不能切回经典界面')
    expect(options.returnToClassic).toHaveBeenCalledOnce()
    recovery.fail('code-error')
    await recovery.service.returnToClassic()
    expect(options.returnToClassic).toHaveBeenLastCalledWith('crash')
  })

  it('keeps the build and lifecycle gates on sign-in and treats cancellation as a normal reply', async () => {
    const customer = createFixture({ canReturnToClassic: false, isSignedOut: () => true })
    await expect(customer.recovery.service.returnToClassic()).rejects.toThrow('现在不能切回经典界面')
    expect(customer.options.returnToClassic).not.toHaveBeenCalled()
    const { recovery, options } = createFixture({ isSignedOut: () => true })
    options.returnToClassic.mockResolvedValueOnce(false)
    await expect(recovery.service.returnToClassic()).resolves.toEqual({ ok: true, data: { restarting: false } })
    expect(options.runtimeLog.exception).not.toHaveBeenCalled()
    expect(options.runtimeLog.log).not.toHaveBeenCalled()
    recovery.dispose()
    await expect(recovery.service.returnToClassic()).rejects.toThrow('现在不能切回经典界面')
    expect(options.returnToClassic).toHaveBeenCalledOnce()
  })

  it('still reports a failed relaunch and never leaves the crash page waiting for a cancelled restart', async () => {
    const { recovery, options } = createFixture({ isSignedOut: () => true })
    options.returnToClassic.mockRejectedValueOnce(new Error('relaunch failed'))
    await expect(recovery.service.returnToClassic()).rejects.toThrow('relaunch failed')
    recovery.fail('code-error')
    options.returnToClassic.mockResolvedValueOnce(false)
    await expect(recovery.service.returnToClassic()).rejects.toThrow('没有切回经典界面')
    expect(options.returnToClassic).toHaveBeenLastCalledWith('crash')
  })

  it('keeps secrets out of the log', async () => {
    const { options, recovery } = createFixture()
    await recovery.service.reportFailure({ page: 'interface', message: 'failed with sk-abcdefghijklmnopqrstuvwxyz0123456789' })
    expect(JSON.stringify(options.runtimeLog.log.mock.calls)).not.toContain('abcdefghijklmnopqrstuvwxyz')
  })
})
