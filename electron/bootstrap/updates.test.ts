import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { emptyPendingUpdateRecord } from '../auto-update-install'
import { createUpdateFeed, type UpdateFeedOptions, type UpdaterWiringOptions } from './updates'

const fixture = vi.hoisted(() => ({
  root: '',
  inspect: vi.fn(), select: vi.fn(), check: vi.fn(),
}))

vi.mock('electron', () => ({
  app: { isPackaged: true, getVersion: () => '0.2.28' },
  autoUpdater: { listenerCount: () => 0 },
}))
vi.mock('../macos-update-channel', () => ({ inspectMacUpdateChannel: fixture.inspect }))
vi.mock('electron-updater', async () => {
  const { EventEmitter } = await import('node:events')
  return { autoUpdater: Object.assign(new EventEmitter(), { netSession: {}, setFeedURL: fixture.select, checkForUpdates: fixture.check }) }
})

afterEach(async () => {
  vi.unstubAllGlobals()
  vi.clearAllMocks()
  // 关掉以后可能还有一次写盘没落完，删到一半又冒出一个文件；重试几次，不当成失败。
  if (fixture.root) await fs.promises.rm(fixture.root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
})

describe('Mac release wiring', () => {
  it.each(['free', 'developer-id', 'unknown'])('uses the running %s signature on 0.2.28 and always reads the root status', async (kind) => {
    const primary = 'https://updatesnew.shenfengwl.fun/xingmang-manager/'
    const signed = primary + 'developer-id/'
    const executable = '/Applications/星芒.app/Contents/MacOS/星芒'
    fixture.root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'xm-updates-host-')))
    fixture.inspect.mockResolvedValue(kind === 'unknown' ? null : kind === 'free' ? { kind } : { kind, certificateSha1: 'AB'.repeat(20) })
    fixture.check.mockResolvedValue(null)
    // A stale app-update.yml must not select the channel, even with the app on the direct route.
    fs.writeFileSync(path.join(fixture.root, 'app-update.yml'), 'provider: generic\nurl: ' + (kind === 'free' ? signed : primary))
    vi.stubGlobal('process', Object.create(process, {
      platform: { value: 'darwin' }, resourcesPath: { value: fixture.root }, execPath: { value: executable },
    }))
    const runtimeLog = { log: vi.fn(), exception: vi.fn() } as unknown as UpdateFeedOptions['runtimeLog']
    const feed = createUpdateFeed({
      applicationPackage: {}, runtimeLog,
      routes: {
        relayRouteController: { route: () => ({ line: 'direct', automatic: true }) }, latestRouteStatus: () => null,
      } as unknown as UpdateFeedOptions['routes'],
    })
    const read = vi.fn(async () => new Response('{}'))
    const host = feed.createUpdater({
      packageSite: 'xm', managerDataDirectory: fixture.root, runtimeLog,
      chromiumSessionFetch: () => read,
      systemService: { readStoredConfig: () => ({ autoUpdate: false }) } as unknown as UpdaterWiringOptions['systemService'],
      installedRelease: { justUpdated: false, previousVersion: null, notes: null },
      rollbackFromVersion: null, rollbackRecordUnreadable: false,
      unsignedChannel: false, pendingUpdateAtLaunch: emptyPendingUpdateRecord,
      releaseGuardStore: { read: () => null, write: async () => {} }, releaseGuardAtLaunch: null,
      updateQuitHandoff: () => null, setToolRouteRewriteMode: vi.fn(),
    })
    try {
      await host.updaterService.check({ manual: true })
      expect(fixture.inspect).toHaveBeenCalledWith(executable)
      expect(read).toHaveBeenCalledWith(primary + 'service-status.json', expect.objectContaining({ redirect: 'error' }))
      if (kind === 'unknown') {
        expect(fixture.select).not.toHaveBeenCalled()
        expect(fixture.check).not.toHaveBeenCalled()
        expect(host.updaterService.getState().error?.code).toBe('UPDATE_MAC_CHANNEL_UNKNOWN')
      } else {
        expect(fixture.select).toHaveBeenCalledExactlyOnceWith({ provider: 'generic', url: kind === 'free' ? primary : signed })
        expect(fixture.select).toHaveBeenCalledBefore(fixture.check)
      }
    } finally {
      host.serviceStatusMonitor?.dispose()
      host.updaterService.dispose()
    }
  })
})
