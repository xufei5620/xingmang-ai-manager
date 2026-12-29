import { generateKeyPairSync, sign } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { emptyPendingUpdateRecord } from '../auto-update-install'
import type { PackageSite } from '../package-site'
import * as safeData from '../safe-local-data'
import { buildServiceSwitchesPayload } from '../service-status'
import { createUpdateFeed, type UpdateFeedOptions, type UpdaterWiringOptions } from './updates'

const fixture = vi.hoisted(() => ({
  root: '', pins: [] as string[], packaged: false, version: '1.0.0',
  inspect: vi.fn(), select: vi.fn(), check: vi.fn(),
}))

vi.mock('electron', () => ({
  app: { get isPackaged() { return fixture.packaged }, getAppPath: () => fixture.root, getVersion: () => fixture.version },
  autoUpdater: { listenerCount: () => 0 },
}))
vi.mock('../macos-update-channel', () => ({ inspectMacUpdateChannel: fixture.inspect }))
vi.mock('electron-updater', async () => {
  const { EventEmitter } = await import('node:events')
  return { autoUpdater: Object.assign(new EventEmitter(), { netSession: {}, setFeedURL: fixture.select, checkForUpdates: fixture.check }) }
})
vi.mock('../update-package-signature', async (importOriginal) => {
  const original = await importOriginal<typeof import('../update-package-signature')>()
  return {
    ...original,
    verifyPublisherSignature: (payload: string, signature: unknown) => original.verifyPublisherSignature(payload, signature, fixture.pins),
  }
})

afterEach(async () => {
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
  fixture.packaged = false
  fixture.version = '1.0.0'
  vi.clearAllMocks()
  // 关掉以后可能还有一次写盘没落完，删到一半又冒出一个文件；重试几次，不当成失败。
  if (fixture.root) await fs.promises.rm(fixture.root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
})

describe('Mac release wiring', () => {
  it.each([
    ['free', '1.0.0'], ['developer-id', '1.0.0'], ['unknown', '1.0.0'], ['developer-id', '0.2.28'],
  ])('uses the running %s signature on %s and always reads the root status', async (kind, version) => {
    const primary = 'https://updatesnew.shenfengwl.fun/xingmang-manager/'
    const signed = primary + 'developer-id/'
    const executable = '/Applications/星芒.app/Contents/MacOS/星芒'
    fixture.root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'xm-updates-host-')))
    fixture.packaged = true
    fixture.version = version
    fixture.inspect.mockResolvedValue(kind === 'unknown' ? null : { kind, certificateSha1: 'AB'.repeat(20) })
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

describe('service switch wiring', () => {
  it('restores only the package site and keeps the updater and billing on the same durable revision', async () => {
    const pair = generateKeyPairSync('ed25519')
    fixture.pins = [pair.publicKey.export({ format: 'der', type: 'spki' }).toString('base64')]
    fixture.root = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-switches-host-'))
    vi.stubEnv('XINGMANG_UPDATE_DEV', '1')
    fs.writeFileSync(path.join(fixture.root, 'dev-app-update.yml'), 'url: https://example.test/updates/\n')
    const legacyPath = path.join(fixture.root, 'service-switches.json')
    const legacy = '{"version":1,"featuresOff":[{"feature":"video-studio"}]}'
    fs.writeFileSync(legacyPath, legacy)
    const log = vi.fn()
    const runtimeLog = { log, exception: vi.fn() } as unknown as UpdateFeedOptions['runtimeLog']
    const feed = createUpdateFeed({
      applicationPackage: {}, runtimeLog,
      routes: {
        relayRouteController: { route: () => ({ line: 'primary' }) },
        latestRouteStatus: () => null,
      } as unknown as UpdateFeedOptions['routes'],
    })
    function snapshot(revision: number, disabled: boolean) {
      const data = {
        switchesUpdatedAt: new Date(Date.UTC(2026, 0, 1, 0, 0, 0, revision)).toISOString(),
        featuresOff: disabled ? [{ feature: 'remote-control' as const }] : [],
        knownIssues: [], paymentMethodsOff: disabled ? [{ method: 'alipay' }] : [],
      }
      const payload = buildServiceSwitchesPayload(data, 'api')
      return JSON.stringify({ ...data, serviceSwitchesSignature: sign(null, Buffer.from(payload), pair.privateKey).toString('base64') })
    }
    let response = snapshot(2, true)
    async function open(packageSite: PackageSite, disabled: boolean) {
      const host = feed.createUpdater({
        packageSite, managerDataDirectory: fixture.root, runtimeLog,
        chromiumSessionFetch: () => async () => new Response(response),
        systemService: { readStoredConfig: vi.fn(() => ({ autoUpdate: false })) } as unknown as UpdaterWiringOptions['systemService'],
        installedRelease: { justUpdated: false, previousVersion: null, notes: null },
        rollbackFromVersion: null, rollbackRecordUnreadable: false,
        unsignedChannel: false, pendingUpdateAtLaunch: emptyPendingUpdateRecord,
        releaseGuardStore: { read: () => null, write: async () => {} }, releaseGuardAtLaunch: null,
        updateQuitHandoff: () => null, setToolRouteRewriteMode: vi.fn(),
      })
      try {
        const check = async (off: boolean) => {
          expect(await host.hiddenPaymentMethods()).toEqual(off ? ['alipay'] : [])
          expect(host.updaterService.getState().featuresOff ?? []).toEqual(off ? ['remote-control'] : [])
        }
        await check(disabled)
        if (packageSite === 'api' && response === snapshot(2, true)) {
          response = snapshot(1, false)
          await host.serviceStatusMonitor?.refresh()
          await check(true)
          response = snapshot(2, false)
          await host.serviceStatusMonitor?.refresh()
          await check(true)
          expect(log).toHaveBeenCalledWith('warn', 'updater', 'service-switches.conflict', expect.any(String))
        }
      } finally {
        host.serviceStatusMonitor?.dispose()
        host.updaterService.dispose()
      }
    }
    await open('api', true)
    await open('xm', false)
    response = '{}'
    await open('api', true)
    // The first successful read can be during refresh or while opening billing.
    response = ''
    const read = safeData.readSafeUtf8FileSync
    for (const failures of [1, 2]) {
      let remaining = failures
      const reads = vi.spyOn(safeData, 'readSafeUtf8FileSync').mockImplementation((file, ...args) => {
        if (remaining && file === path.join(fixture.root, 'service-switches-api.json')) {
          remaining--
          throw new Error('busy')
        }
        return read(file, ...args)
      })
      try {
        await open('api', true)
        expect(remaining).toBe(0)
      } finally {
        reads.mockRestore()
      }
    }
    response = snapshot(3, false)
    await open('api', false)
    expect(fs.readFileSync(legacyPath, 'utf8')).toBe(legacy)
  })
})
