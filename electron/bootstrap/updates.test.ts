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

const fixture = vi.hoisted(() => ({ root: '', pins: [] as string[] }))

vi.mock('electron', () => ({
  app: { isPackaged: false, getAppPath: () => fixture.root, getVersion: () => '1.0.0' },
  autoUpdater: { listenerCount: () => 0 },
}))
vi.mock('electron-updater', async () => {
  const { EventEmitter } = await import('node:events')
  return { autoUpdater: Object.assign(new EventEmitter(), { netSession: {} }) }
})
vi.mock('../update-package-signature', async (importOriginal) => {
  const original = await importOriginal<typeof import('../update-package-signature')>()
  return {
    ...original,
    verifyPublisherSignature: (payload: string, signature: unknown) => original.verifyPublisherSignature(payload, signature, fixture.pins),
  }
})

afterEach(() => {
  vi.unstubAllEnvs()
  // 关掉以后可能还有一次写盘没落完，删到一半又冒出一个文件；重试几次，不当成失败。
  if (fixture.root) fs.rmSync(fixture.root, { recursive: true, force: true, maxRetries: 5 })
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
