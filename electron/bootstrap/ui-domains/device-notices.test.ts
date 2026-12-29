import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AppSettingsStore } from '../../app-settings'
import { createRuntimeRestartState } from '../../runtime-restart-state'
import { createDeviceNoticesRuntime } from './device-notices'
import type { UiDomainEnvironment } from './types'

vi.mock('electron', () => ({ ipcMain: { handle: vi.fn(), removeHandler: vi.fn() } }))

const directories: string[] = []
afterEach(() => {
  vi.useRealTimers()
  for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true })
})

function createFixture() {
  const directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'xm-device-notices-')))
  directories.push(directory)
  const settings = new AppSettingsStore(path.join(directory, 'settings.json'))
  const codex = { installed: true, updateAvailable: true, latestVersion: '2.0.0', installSource: 'npm', uninstall: { available: true } }
  const missing = { installed: false }
  const scanSystem = vi.fn(async () => ({ clis: { claude: missing, codex, gemini: missing, grok: missing }, desktopApps: { codex: missing } }))
  const restartWindows = vi.fn(async () => undefined)
  const queue = { activeKeys: [] as string[], pendingKeys: [] as string[] }
  const confirmWindowsRestart = vi.fn(async () => true)
  const notify = vi.fn()
  const store = { read: vi.fn(async () => ({})), write: vi.fn(async () => undefined) }
  const restartState = createRuntimeRestartState()
  const hostOptions: { confirmWindowsRestart?: () => Promise<boolean> } = { confirmWindowsRestart }
  const runtime = createDeviceNoticesRuntime({
    userDataDirectory: directory,
    accountSessionReady: Promise.resolve(),
    runtimeLog: { log: vi.fn(), exception: vi.fn() },
    notify,
    hostOptions,
    systemService: {
      readStoredConfig: () => settings.read(), scanSystem, recentScan: () => null,
      getLastExternalClients: () => [], restartWindows, inspectInstallationQueue: () => queue,
    },
  } as unknown as UiDomainEnvironment, { restartState, store })
  return { runtime, settings, scanSystem, restartWindows, confirmWindowsRestart, hostOptions, queue, notify, restartState }
}

describe('device notices domain', () => {
  it('publishes the restart hint and a remembered close behavior, and nothing else', async () => {
    const { runtime, settings, restartState } = createFixture()
    const listener = vi.fn()
    runtime.service.subscribe(listener)
    expect(await runtime.service.getNotices()).toEqual({ ok: true, data: { restartRequired: false, closeBehavior: 'ask' } })
    await settings.update({ version: 2, theme: 'dark' })
    expect(listener).not.toHaveBeenCalled()
    await settings.update({ version: 2, closeBehavior: 'tray' })
    restartState.mark()
    expect(listener.mock.calls.map(([event]) => event.notices)).toEqual([
      { restartRequired: false, closeBehavior: 'tray' }, { restartRequired: true, closeBehavior: 'tray' },
    ])
    runtime.dispose?.()
    await settings.update({ version: 2, closeBehavior: 'quit' })
    expect(listener).toHaveBeenCalledTimes(2)
  })

  it('checks tool updates a minute after start and leaves no timer behind', async () => {
    vi.useFakeTimers()
    const { runtime, scanSystem, notify } = createFixture()
    await vi.advanceTimersByTimeAsync(59_000)
    expect(scanSystem).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1_000)
    expect(notify).toHaveBeenCalledExactlyOnceWith({ activity: 'cliUpdate', eventKey: 'cli-update:codex.2.0.0' })
    runtime.dispose?.()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('restarts only after the customer agreed', async () => {
    const { runtime, restartWindows, confirmWindowsRestart } = createFixture()
    confirmWindowsRestart.mockResolvedValueOnce(false)
    expect(await runtime.service.restartComputer()).toEqual({ ok: true, data: { restarting: false } })
    expect(restartWindows).not.toHaveBeenCalled()
    expect(await runtime.service.restartComputer()).toEqual({ ok: true, data: { restarting: true } })
    restartWindows.mockRejectedValueOnce(new Error('denied'))
    expect(await runtime.service.restartComputer()).toMatchObject({ ok: false, error: { code: 'RESTART_FAILED' } })
    runtime.dispose?.()
  })

  it('does not restart without a confirmation handler', async () => {
    const { runtime, hostOptions, restartWindows } = createFixture()
    delete hostOptions.confirmWindowsRestart
    await runtime.service.restartComputer()
    expect(restartWindows).not.toHaveBeenCalled()
    runtime.dispose?.()
  })

  it('explains a busy queue without asking for a restart that cannot run', async () => {
    const { runtime, queue, restartWindows, confirmWindowsRestart } = createFixture()
    queue.pendingKeys.push('runtime:node')
    expect(await runtime.service.restartComputer()).toMatchObject({
      ok: false, error: { code: 'RESTART_FAILED', customerMessage: expect.stringContaining('安装') },
    })
    expect(confirmWindowsRestart).not.toHaveBeenCalled()
    expect(restartWindows).not.toHaveBeenCalled()
    runtime.dispose?.()
  })

  it('ignores a second click and an answer that arrived after disposal', async () => {
    const { runtime, restartWindows, confirmWindowsRestart } = createFixture()
    let answer!: (yes: boolean) => void
    confirmWindowsRestart.mockReturnValueOnce(new Promise<boolean>((resolve) => { answer = resolve }))
    const first = runtime.service.restartComputer()
    const second = runtime.service.restartComputer()
    runtime.dispose?.()
    answer(true)
    await Promise.all([first, second])
    expect(confirmWindowsRestart).toHaveBeenCalledTimes(1)
    expect(restartWindows).not.toHaveBeenCalled()
  })
})
