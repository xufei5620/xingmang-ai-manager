import { EventEmitter } from 'node:events'
import { createRequire } from 'node:module'
import { describe, expect, it } from 'vitest'
import { parseServiceStatus, resolveMinimumVersionFor, resolveReleaseGuardFor, resolveReleasePlatforms } from './service-status'
import { createUpdaterService, decideUpdateOffer, resolveRequiredVersion, type UpdateClient } from './updater'

// Exercise the same signed document the object-store rehearsal produces. An
// assertion against the planner's own JSON would miss the client's bypasses.
const load = createRequire(__filename)
interface Fixture {
  input: { request: { percent?: number } }
  host: { statusKeys: string[] }
  objects: Map<string, { bytes: Buffer }>
}
const { fakeRelease } = load('../scripts/release-batch.test-support.cjs') as {
  fakeRelease(options: Record<string, unknown>): Fixture
}
const { runReleaseBatch } = load('../scripts/release-batch.cjs') as {
  runReleaseBatch(input: Fixture['input'], host: Fixture['host'], digest?: string): Promise<{ digest: string }>
}

async function run(options: Record<string, unknown>, percent?: number) {
  const { input, host, objects } = fakeRelease(options)
  if (percent !== undefined) input.request.percent = percent
  const plan = await runReleaseBatch(input, host)
  await runReleaseBatch(input, host, plan.digest)
  return (site: string, platform: NodeJS.Platform, arch: string) => {
    const raw = objects.get(`${site}/service-status.json`)!.bytes.toString()
    const status = parseServiceStatus(raw, new Date('2026-01-03T00:00:00Z'), { publicKeys: host.statusKeys })
    expect(status.releaseGuardRejected).toBeUndefined()
    const here = resolveReleasePlatforms({ platform, arch })
    const guard = resolveReleaseGuardFor({ ...status, badVersions: status.badVersions ?? [], rollout: status.rollout ?? null }, here)
    const minimum = resolveMinimumVersionFor(status, here)
    const offer = (currentVersion: string, version: string, manual = false) => decideUpdateOffer({
      ...guard, currentVersion, version, manual: manual || Boolean(resolveRequiredVersion(currentVersion, minimum)),
    })
    return { status, guard, offer }
  }
}

// The rollout hook alone cannot authorize a downgrade. Observe the flag at
// the point where the real updater service hands off to the offline client.
async function checkDowngrade(
  status: ReturnType<typeof parseServiceStatus>, platform: NodeJS.Platform, arch: string, currentVersion: string,
) {
  const events = new EventEmitter()
  const seen: boolean[] = []
  const client: UpdateClient = Object.assign(events, {
    autoDownload: false, autoInstallOnAppQuit: false, autoRunAppAfterInstall: false,
    allowPrerelease: false, allowDowngrade: false, disableWebInstaller: true, forceDevUpdateConfig: false, logger: null,
    async checkForUpdates() {
      seen.push(client.allowDowngrade)
      events.emit('update-not-available', { version: currentVersion, files: [] })
    },
    async downloadUpdate() { throw Error('unexpected download') },
    quitAndInstall() { throw Error('unexpected installation') },
  })
  const updater = createUpdaterService(client, {
    currentVersion, platform, arch, isPackaged: true, refreshServiceStatus: async () => status,
    ...(platform === 'linux' ? { installMethod: 'system-installer' } : {}),
  })
  try {
    await updater.check()
    await updater.check({ manual: true })
    return { seen, withdrawn: updater.getState().currentVersionWithdrawn }
  } finally {
    updater.dispose()
  }
}

describe('batch release guards as read by the classic updater', () => {
  it('offers 1.0 directly to 0.2.27 on both sites with no intermediate release', async () => {
    const client = await run({ mode: 'rollout' }, 15)
    for (const site of ['xm', 'api']) {
      for (const platform of ['win32', 'darwin'] as const) {
        const { offer } = client(site, platform, 'x64')
        expect(offer('0.2.27', '1.0.0')).toEqual({ offer: true, stagingPercentage: 15 })
        expect(offer('0.2.27', '1.0.0', true)).toEqual({ offer: true })
      }
    }
    expect(client('xm', 'linux', 'arm64').offer('0.2.27', '1.0.0')).toEqual({ offer: true })
  })

  it('blocks the withdrawn release even on a manual check and gates recovery only for unaffected clients', async () => {
    for (const wave of ['desktop', 'linux']) {
      const client = await run({ wave })
      for (const [site, platform, arch] of [
        ['xm', 'win32', 'x64'], ['xm', 'darwin', 'arm64'], ['api', 'win32', 'x64'], ['api', 'darwin', 'x64'],
        ['xm', 'linux', 'x64'], ['xm', 'linux', 'arm64'],
      ] as const) {
        const affected = (platform === 'linux') === (wave === 'linux')
        const { offer, guard } = client(site, platform, arch)
        expect(guard.badVersions).toEqual(affected ? ['1.0.0'] : [])
        for (const manual of [false, true]) {
          expect(offer('0.2.27', '1.0.0', manual)).toEqual({ offer: !affected })
          expect(offer('1.0.0', '0.2.28', manual)).toEqual({ offer: true })
        }
        expect(offer('0.2.27', '0.2.28')).toEqual(affected ? { offer: true, stagingPercentage: 0 } : { offer: true })
        expect(offer('0.2.27', '0.2.28', true)).toEqual({ offer: true })
        expect(offer('0.2.27', '1.0.1')).toEqual({ offer: true })
        expect(offer('1.0.0', '0.2.21', true)).toEqual({ offer: false })
      }
    }
  })

  it('allows downgrades only for the withdrawn version on the selected site and package', async () => {
    for (const [wave, target, platform, arch] of [
      ['linux', 'xm/latest-linux.yml', 'linux', 'x64'],
      ['desktop', 'api/latest-mac.yml', 'darwin', 'arm64'],
    ] as const) {
      const client = await run({ wave, targets: [target] })
      for (const [site, here, cpu] of [
        ['xm', 'linux', 'x64'], ['xm', 'linux', 'arm64'], ['xm', 'darwin', 'arm64'],
        ['api', 'win32', 'x64'], ['api', 'darwin', 'arm64'], ['api', 'darwin', 'x64'],
      ] as const) {
        const affected = target.startsWith(site + '/') && here === platform && (here === 'darwin' || cpu === arch)
        const { guard, status } = client(site, here, cpu)
        expect(guard.badVersions).toEqual(affected ? ['1.0.0'] : [])
        for (const current of ['0.2.27', '1.0.0', '1.0.1']) {
          const allowed = affected && current === '1.0.0'
          expect(await checkDowngrade(status, here, cpu, current)).toEqual({ seen: [allowed, allowed], withdrawn: allowed })
        }
      }
    }
  })
})
