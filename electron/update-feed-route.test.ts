import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { GenericServerOptions } from 'builder-util-runtime'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AccountRealmId } from './realm-account'
import type { RelayEndpointId } from './relay-sites'
import type { RouteStatus } from './route-status-file'
import { parseServiceStatus, type ServiceStatus } from './service-status'
import {
  classifyDirectFeedDownloadFailure,
  classifyDirectFeedFailure,
  classifyHistorySiteDownloadFailure,
  classifyHistorySiteFeedFailure,
  createUpdateFeedRouter,
  locateDirectUpdateFeed,
  locateHistorySiteBridgeFeed,
  packagedUpdateFeed,
  resolveDirectUpdateFeed,
  resolveHistorySiteBridgeFeed,
  resolveUpdateFeedChoice,
  storesOnlyHistoryAccounts,
  updateFeedLineFor,
  type HistorySiteBridgeOptions,
  type UpdateFeedRouteOptions,
} from './update-feed-route'

const primaryUrl = 'https://updatesnew.shenfengwl.fun/xingmang-manager/'
const directUrl = 'https://xm-direct.solov.cc/xingmang-manager/'
const productionConfig = `provider: generic\nurl: ${primaryUrl}\nupdaterCacheDirName: xingmang-ai-manager-updater\n`
const directWindows: UpdateFeedRouteOptions = {
  activeSolovEndpointId: 'direct',
  platform: 'win32',
  isPackaged: true,
}
const historySiteUrl = 'https://updatesnew.shenfengwl.fun/xingmang-manager-api/'
const historySiteConfig = `provider: generic\nurl: ${historySiteUrl}\nupdaterCacheDirName: xingmang-ai-manager-updater\n`
const mainSiteWindows: HistorySiteBridgeOptions = { packageSite: 'xm', platform: 'win32', isPackaged: true }

describe('resolveDirectUpdateFeed', () => {
  it('selects only the fixed HTTPS mirror and carries no credentials or signature options', () => {
    const config = `${productionConfig}publisherName:\n  - XingMang\n`
    expect(resolveDirectUpdateFeed(config, directWindows)).toEqual({
      feed: { provider: 'generic', url: directUrl },
      serviceStatusUrl: `${directUrl}service-status.json`,
    })
  })

  it('leaves the default route, development builds and other platforms on their packaged feed', () => {
    for (const options of [
      { ...directWindows, activeSolovEndpointId: 'primary' as const },
      { ...directWindows, isPackaged: false },
      { ...directWindows, localBuild: true },
      { ...directWindows, platform: 'darwin' },
      { ...directWindows, platform: 'linux' },
    ]) {
      expect(resolveDirectUpdateFeed(productionConfig, options)).toBeNull()
    }
  })

  it('keeps the history-site package on its own update directory: the mirror only carries the main one', () => {
    // 历史站那套包（XINGMANG_PACKAGE_SITE=api）写进 app-update.yml 的是另一个目录，镜像白名单里没有它。
    const historyConfig = 'provider: generic\nurl: https://updatesnew.shenfengwl.fun/xingmang-manager-api/\nupdaterCacheDirName: xingmang-ai-manager-updater\n'
    expect(resolveDirectUpdateFeed(historyConfig, directWindows)).toBeNull()
  })

  it('preserves explicit build-time update URLs and every non-default channel configuration', () => {
    for (const url of [
      'https://updatesnew.shenfengwl.fun/xingmang-manager/beta/',
      'https://updates.shenfengwl.fun/xingmang-manager/',
      'https://updates.example.test/xingmang-manager/',
      'http://127.0.0.1:8123/',
      directUrl,
    ]) {
      expect(resolveDirectUpdateFeed(`provider: generic\nurl: ${url}\n`, directWindows)).toBeNull()
    }
    for (const extra of ['channel: beta', 'requestHeaders:\n  Authorization: Bearer test', 'useMultipleRangeRequest: false']) {
      expect(resolveDirectUpdateFeed(`${productionConfig}${extra}\n`, directWindows)).toBeNull()
    }
  })

  it('requires an exact production URL instead of accepting related hosts, paths or credentials', () => {
    for (const url of [
      `${primaryUrl}?token=test`,
      `${primaryUrl}#fragment`,
      'https://user:pass@updatesnew.shenfengwl.fun/xingmang-manager/',
      'https://updatesnew.shenfengwl.fun.evil.test/xingmang-manager/',
      'https://updatesnew.shenfengwl.fun/xingmang-manager/../other/',
      'http://updatesnew.shenfengwl.fun/xingmang-manager/',
    ]) {
      expect(resolveDirectUpdateFeed(`provider: generic\nurl: ${url}\n`, directWindows)).toBeNull()
    }
  })

  it('accepts quoted YAML but refuses malformed, ambiguous, aliased and oversized configurations', () => {
    expect(resolveDirectUpdateFeed(`provider: generic\nurl: '${primaryUrl}'\n`, directWindows)?.feed.url).toBe(directUrl)
    for (const config of [
      '', '[]', 'null', 'provider: [',
      `provider: github\nurl: ${primaryUrl}\n`,
      `${productionConfig}url: https://other.example.test/\n`,
      `${productionConfig}provider: generic\n`,
      `provider: &kind generic\nurl: ${primaryUrl}\npublisherName: *kind\n`,
      `provider: generic\nurl: !custom ${primaryUrl}\n`,
      `${productionConfig}${'#'.repeat(16 * 1024)}`,
    ]) {
      expect(resolveDirectUpdateFeed(config, directWindows)).toBeNull()
    }
  })
})

describe('locateDirectUpdateFeed', () => {
  const directories: string[] = []
  afterEach(() => {
    for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true })
  })

  it('reads without changing publisher verification or cache configuration on disk', () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-update-feed-'))
    directories.push(directory)
    const filePath = path.join(directory, 'app-update.yml')
    const config = `${productionConfig}publisherName:\n  - XingMang\n`
    fs.writeFileSync(filePath, config)
    expect(locateDirectUpdateFeed(filePath, directWindows)?.feed.url).toBe(directUrl)
    expect(fs.readFileSync(filePath, 'utf8')).toBe(config)
    expect(locateDirectUpdateFeed(path.join(directory, 'missing.yml'), directWindows)).toBeNull()
  })

  it('refuses linked or oversized update configuration files', () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-update-feed-'))
    directories.push(directory)
    const filePath = path.join(directory, 'app-update.yml')
    fs.writeFileSync(filePath, productionConfig)
    const linkedPath = path.join(directory, 'linked.yml')
    fs.linkSync(filePath, linkedPath)
    expect(locateDirectUpdateFeed(linkedPath, directWindows)).toBeNull()
    const oversized = path.join(directory, 'oversized.yml')
    fs.writeFileSync(oversized, `${productionConfig}${'#'.repeat(16 * 1024)}`)
    expect(locateDirectUpdateFeed(oversized, directWindows)).toBeNull()
  })
})

describe('packagedUpdateFeed', () => {
  it('points back at the packaged production feed and its status file', () => {
    expect(packagedUpdateFeed()).toEqual({
      feed: { provider: 'generic', url: primaryUrl },
      serviceStatusUrl: `${primaryUrl}service-status.json`,
    })
  })
})

// 直连那份更新地址没查通时，哪些失败值得换回包里那份再查一次、哪些要报给线路那边。
describe('classifyDirectFeedFailure', () => {
  function httpError(statusCode: number): Error {
    return Object.assign(new Error(`HttpError: ${statusCode}`), { statusCode })
  }

  it('retries a gateway error and an allowlist 404 on the packaged feed, but only reports the gateway errors', () => {
    expect(classifyDirectFeedFailure(httpError(502))).toEqual({ reason: 'http-502', lineFailure: true })
    expect(classifyDirectFeedFailure(httpError(503))).toEqual({ reason: 'http-503', lineFailure: true })
    expect(classifyDirectFeedFailure(new Error('download failed', { cause: httpError(504) }))).toEqual({ reason: 'http-504', lineFailure: true })
    expect(classifyDirectFeedFailure(httpError(404))).toEqual({ reason: 'http-404', lineFailure: false })
  })

  it('leaves other HTTP answers to the normal update error handling', () => {
    for (const status of [401, 403, 429, 500]) expect(classifyDirectFeedFailure(httpError(status))).toBeNull()
  })

  it('reports a connection failure by its code, and retries a slow check without blaming the line', () => {
    expect(classifyDirectFeedFailure(new Error('net::ERR_CONNECTION_REFUSED'))).toEqual({ reason: 'ERR_CONNECTION_REFUSED', lineFailure: true })
    expect(classifyDirectFeedFailure(new Error('net::ERR_NAME_NOT_RESOLVED'))).toEqual({ reason: 'ERR_NAME_NOT_RESOLVED', lineFailure: true })
    expect(classifyDirectFeedFailure(new Error('net::ERR_CONNECTION_TIMED_OUT'))).toEqual({ reason: 'ERR_CONNECTION_TIMED_OUT', lineFailure: true })
    expect(classifyDirectFeedFailure(new DOMException('The operation was aborted due to timeout', 'TimeoutError'))).toEqual({ reason: 'timeout', lineFailure: false })
    // 只放行老地址的公司网关回绝了直连这个地址：包里那份有可能放行。
    expect(classifyDirectFeedFailure(new Error('net::ERR_TUNNEL_CONNECTION_FAILED'))).toEqual({ reason: 'ERR_TUNNEL_CONNECTION_FAILED', lineFailure: true })
  })

  it('does not blame the line for a failure that switching lines cannot fix', () => {
    expect(classifyDirectFeedFailure(new Error('sha512 checksum mismatch'))).toBeNull()
    expect(classifyDirectFeedFailure(new Error('net::ERR_ABORTED'))).toBeNull()
    expect(classifyDirectFeedFailure(new Error('net::ERR_PROXY_CONNECTION_FAILED'))).toBeNull()
    expect(classifyDirectFeedFailure(null)).toBeNull()
  })
})

describe('classifyDirectFeedDownloadFailure', () => {
  function httpError(statusCode: number): Error {
    return Object.assign(new Error(`HttpError: ${statusCode}`), { statusCode })
  }

  it('retries a download that stopped receiving data on the packaged feed without blaming the line', () => {
    expect(classifyDirectFeedDownloadFailure(new Error('update download stalled'), true)).toEqual({ reason: 'stalled', lineFailure: false })
  })

  it('retries a transfer cut short midway on the packaged feed without blaming the line', () => {
    expect(classifyDirectFeedDownloadFailure(new Error('net::ERR_CONTENT_LENGTH_MISMATCH'), false)).toEqual({ reason: 'ERR_CONTENT_LENGTH_MISMATCH', lineFailure: false })
    expect(classifyDirectFeedDownloadFailure(new Error('net::ERR_INCOMPLETE_CHUNKED_ENCODING'), false)).toEqual({ reason: 'ERR_INCOMPLETE_CHUNKED_ENCODING', lineFailure: false })
  })

  it('treats connection failures and gateway answers the same way as an update check', () => {
    expect(classifyDirectFeedDownloadFailure(new Error('net::ERR_CONNECTION_RESET'), false)).toEqual({ reason: 'ERR_CONNECTION_RESET', lineFailure: true })
    expect(classifyDirectFeedDownloadFailure(httpError(502), false)).toEqual({ reason: 'http-502', lineFailure: true })
    expect(classifyDirectFeedDownloadFailure(httpError(404), false)).toEqual({ reason: 'http-404', lineFailure: false })
  })

  it('keeps the feed for failures another feed cannot fix', () => {
    expect(classifyDirectFeedDownloadFailure(Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' }), false)).toBeNull()
    expect(classifyDirectFeedDownloadFailure(Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' }), false)).toBeNull()
    expect(classifyDirectFeedDownloadFailure(new Error('sha512 checksum mismatch'), false)).toBeNull()
    expect(classifyDirectFeedDownloadFailure(new Error('net::ERR_ABORTED'), false)).toBeNull()
    expect(classifyDirectFeedDownloadFailure(new Error('net::ERR_PROXY_CONNECTION_FAILED'), false)).toBeNull()
    expect(classifyDirectFeedDownloadFailure(httpError(403), false)).toBeNull()
  })
})

describe('updateFeedLineFor', () => {
  function status(target: string | null): RouteStatus {
    return {
      updatedAt: null,
      incident: { line: null, state: 'none', since: null },
      lines: { direct: { target, proxied: false, healthy: true, legitIps: [] } },
      hkEnabled: false,
      hkRecommended: false,
    }
  }

  it('keeps the app line while the status file is unread or the Los Angeles name points at Los Angeles', () => {
    expect(updateFeedLineFor('direct', null)).toBe('direct')
    expect(updateFeedLineFor('direct', status('lax'))).toBe('direct')
    expect(updateFeedLineFor('direct', status(null))).toBe('direct')
    expect(updateFeedLineFor('primary', status('hkg'))).toBe('primary')
  })

  it('uses the packaged feed when the Los Angeles name has moved to the Hong Kong entry', () => {
    expect(updateFeedLineFor('direct', status('hkg'))).toBe('primary')
  })
})

// 星芒站那套包的「过桥」：电脑上只存了历史账号时改读历史站目录（yoyo 2026-12-03 选「两包」）。
describe('resolveHistorySiteBridgeFeed', () => {
  it('points the main-site Windows and Mac release at the history-site directory and its own status file', () => {
    for (const platform of ['win32', 'darwin']) {
      for (const config of [productionConfig, `${productionConfig}publisherName:\n  - XingMang\n`]) {
        expect(resolveHistorySiteBridgeFeed(config, { ...mainSiteWindows, platform })).toEqual({
          feed: { provider: 'generic', url: historySiteUrl },
          serviceStatusUrl: `${historySiteUrl}service-status.json`,
        })
      }
    }
  })

  it('has no bridge on the history-site package, Linux, local and development builds', () => {
    for (const options of [
      { ...mainSiteWindows, packageSite: 'api' as const },
      { ...mainSiteWindows, platform: 'linux' },
      { ...mainSiteWindows, isPackaged: false },
      { ...mainSiteWindows, localBuild: true },
    ]) {
      expect(resolveHistorySiteBridgeFeed(productionConfig, options)).toBeNull()
    }
    // 历史站那套写进包里的就是历史站目录，本来就读它，不用过桥。
    expect(resolveHistorySiteBridgeFeed(historySiteConfig, mainSiteWindows)).toBeNull()
  })

  it('leaves explicit build-time update URLs and extra feed settings exactly as packaged', () => {
    for (const url of [
      'https://updatesnew.shenfengwl.fun/xingmang-manager/beta/',
      'https://updates.shenfengwl.fun/xingmang-manager/',
      'http://127.0.0.1:8123/',
      directUrl,
    ]) {
      expect(resolveHistorySiteBridgeFeed(`provider: generic\nurl: ${url}\n`, mainSiteWindows)).toBeNull()
    }
    for (const extra of ['channel: beta', 'requestHeaders:\n  Authorization: Bearer test']) {
      expect(resolveHistorySiteBridgeFeed(`${productionConfig}${extra}\n`, mainSiteWindows)).toBeNull()
    }
    expect(resolveHistorySiteBridgeFeed(`${productionConfig}${'#'.repeat(16 * 1024)}`, mainSiteWindows)).toBeNull()
  })
})

describe('locateHistorySiteBridgeFeed', () => {
  const directories: string[] = []
  afterEach(() => {
    for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true })
  })

  it('reads the packaged configuration without touching it, and has no bridge when it is missing', () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-update-feed-'))
    directories.push(directory)
    const filePath = path.join(directory, 'app-update.yml')
    fs.writeFileSync(filePath, productionConfig)
    expect(locateHistorySiteBridgeFeed(filePath, { ...mainSiteWindows, platform: 'darwin' })?.feed.url).toBe(historySiteUrl)
    expect(fs.readFileSync(filePath, 'utf8')).toBe(productionConfig)
    expect(locateHistorySiteBridgeFeed(path.join(directory, 'missing.yml'), mainSiteWindows)).toBeNull()
  })
})

describe('storesOnlyHistoryAccounts', () => {
  it('is true only when at least one account is stored and every one is a history-site account', () => {
    expect(storesOnlyHistoryAccounts(['api-account'])).toBe(true)
    expect(storesOnlyHistoryAccounts(['api-account', 'api-account'])).toBe(true)
    expect(storesOnlyHistoryAccounts(['api-account', 'xm-account'])).toBe(false)
    expect(storesOnlyHistoryAccounts(['xm-account'])).toBe(false)
    expect(storesOnlyHistoryAccounts([])).toBe(false)
    expect(storesOnlyHistoryAccounts(null)).toBe(false)
  })
})

describe('resolveUpdateFeedChoice', () => {
  function stored(realms: readonly AccountRealmId[] | null) {
    return vi.fn(async () => realms)
  }

  it('keeps the main-site line for anyone who stores a main-site account or none at all', async () => {
    for (const realms of [['xm-account'], ['api-account', 'xm-account'], [], null] as const) {
      for (const line of ['primary', 'direct'] as const) {
        expect(await resolveUpdateFeedChoice({ line, bridge: true, storedAccountRealms: stored(realms) })).toBe(line)
      }
    }
  })

  it('reads the history-site directory when only history-site accounts are stored, whatever the line', async () => {
    for (const line of ['primary', 'direct'] as const) {
      expect(await resolveUpdateFeedChoice({ line, bridge: true, storedAccountRealms: stored(['api-account']) })).toBe('history-site')
    }
  })

  it('does not look at the account store on a package without the bridge', async () => {
    const storedAccountRealms = stored(['api-account'])
    expect(await resolveUpdateFeedChoice({ line: 'direct', bridge: false, storedAccountRealms })).toBe('direct')
    expect(storedAccountRealms).not.toHaveBeenCalled()
  })

  it('keeps the main-site directory when the account store fails or does not answer in time', async () => {
    expect(await resolveUpdateFeedChoice({
      line: 'primary',
      bridge: true,
      storedAccountRealms: async () => { throw new Error('vault locked') },
    })).toBe('primary')
    expect(await resolveUpdateFeedChoice({
      line: 'primary',
      bridge: true,
      storedAccountRealms: () => { throw new Error('vault not built yet') },
    })).toBe('primary')
    expect(await resolveUpdateFeedChoice({
      line: 'direct',
      bridge: true,
      storedAccountRealms: () => new Promise(() => undefined),
      timeoutMs: 5,
    })).toBe('direct')
  })
})

describe('classifyHistorySiteFeedFailure', () => {
  function httpError(statusCode: number): Error {
    return Object.assign(new Error(`HttpError: ${statusCode}`), { statusCode })
  }

  it('falls back when the history-site directory has no manifest yet', () => {
    // electron-updater 6.8.9 GenericProvider：清单 404 改报这个代码，不带状态码。
    const missingManifest = Object.assign(new Error('Cannot find channel "latest.yml" update info: HttpError: 404 Not Found'), {
      code: 'ERR_UPDATER_CHANNEL_FILE_NOT_FOUND',
    })
    expect(classifyHistorySiteFeedFailure(missingManifest)).toBe('manifest-404')
    expect(classifyHistorySiteFeedFailure(httpError(404))).toBe('http-404')
  })

  it('falls back on gateway errors and connection failures, which the main-site direct mirror may not share', () => {
    expect(classifyHistorySiteFeedFailure(httpError(502))).toBe('http-502')
    expect(classifyHistorySiteFeedFailure(new Error('net::ERR_CONNECTION_REFUSED'))).toBe('ERR_CONNECTION_REFUSED')
  })

  it('keeps the history-site directory for failures the other directory cannot fix', () => {
    for (const status of [401, 403, 500]) expect(classifyHistorySiteFeedFailure(httpError(status))).toBeNull()
    expect(classifyHistorySiteFeedFailure(new Error('sha512 checksum mismatch'))).toBeNull()
    expect(classifyHistorySiteFeedFailure(new Error('net::ERR_PROXY_CONNECTION_FAILED'))).toBeNull()
    expect(classifyHistorySiteFeedFailure(null)).toBeNull()
  })
})

describe('classifyHistorySiteDownloadFailure', () => {
  it('falls back for a missing, stalled or cut-short package and keeps the directory for local failures', () => {
    expect(classifyHistorySiteDownloadFailure(Object.assign(new Error('HttpError: 404'), { statusCode: 404 }), false)).toBe('http-404')
    expect(classifyHistorySiteDownloadFailure(new Error('update download stalled'), true)).toBe('stalled')
    expect(classifyHistorySiteDownloadFailure(new Error('net::ERR_CONTENT_LENGTH_MISMATCH'), false)).toBe('ERR_CONTENT_LENGTH_MISMATCH')
    expect(classifyHistorySiteDownloadFailure(Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' }), false)).toBeNull()
    expect(classifyHistorySiteDownloadFailure(new Error('sha512 checksum mismatch'), false)).toBeNull()
  })
})

describe('createUpdateFeedRouter', () => {
  const directFeed = { feed: { provider: 'generic' as const, url: directUrl }, serviceStatusUrl: `${directUrl}service-status.json` }
  const historySiteFeed = { feed: { provider: 'generic' as const, url: historySiteUrl }, serviceStatusUrl: `${historySiteUrl}service-status.json` }
  const packagedStatusUrl = `${primaryUrl}service-status.json`
  const missingManifest = Object.assign(new Error('Cannot find channel "latest-mac.yml" update info'), { code: 'ERR_UPDATER_CHANNEL_FILE_NOT_FOUND' })

  function router(options: { direct?: boolean; historySite?: boolean; line?: RelayEndpointId } = {}) {
    const fed: string[] = []
    const notes: string[] = []
    let line: RelayEndpointId = options.line ?? 'primary'
    const feeds = createUpdateFeedRouter({
      direct: options.direct === false ? null : directFeed,
      historySite: options.historySite === false ? null : historySiteFeed,
      setFeed: (feed: GenericServerOptions) => { fed.push(feed.url) },
      line: () => line,
      noteHistorySite: (event, reason) => { notes.push(reason ? `${event}:${reason}` : event) },
    })
    return { feeds, fed, notes, setLine: (next: RelayEndpointId) => { line = next } }
  }

  function status(): ServiceStatus {
    return parseServiceStatus('{"maintenance":null}', new Date('2026-12-03T00:00:00Z'))
  }

  it('leaves a main-site account holder on the main-site line without touching the feed', async () => {
    const { feeds, fed, notes } = router()
    await feeds.prepare(async () => ['xm-account', 'api-account'])
    expect(feeds.current()).toBe('primary')
    expect(fed).toEqual([])
    expect(notes).toEqual([])
  })

  it('switches a history-only computer to the history-site directory once, and notes it once per run', async () => {
    const { feeds, fed, notes } = router({ line: 'direct' })
    await feeds.prepare(async () => ['api-account'])
    await feeds.prepare(async () => ['api-account'])
    expect(feeds.current()).toBe('history-site')
    expect(fed).toEqual([historySiteUrl])
    expect(notes).toEqual(['entered'])
  })

  it('goes back to the main-site line as soon as a main-site account is stored', async () => {
    const { feeds, fed } = router({ line: 'direct' })
    await feeds.prepare(async () => ['api-account'])
    await feeds.prepare(async () => ['api-account', 'xm-account'])
    expect(feeds.current()).toBe('direct')
    expect(fed).toEqual([historySiteUrl, directUrl])
  })

  it('returns to the packaged feed on a package without the direct mirror even while the app line is direct', async () => {
    // Mac：星芒账号的线路可以是线路2，可 Mac 包没有直连那份。退回去的必须是包里那份，不能停在历史站目录上。
    const { feeds, fed } = router({ direct: false, line: 'direct' })
    await feeds.prepare(async () => ['xm-account'])
    expect(feeds.current()).toBe('primary')
    expect(fed).toEqual([])
    await feeds.prepare(async () => ['api-account'])
    expect(feeds.leaveHistorySiteAfterCheck(missingManifest)).toBe(true)
    expect(feeds.current()).toBe('primary')
    expect(fed).toEqual([historySiteUrl, primaryUrl])
  })

  it('never switches a package that has neither the mirror nor the bridge', async () => {
    const { feeds, fed } = router({ direct: false, historySite: false, line: 'direct' })
    await feeds.prepare(async () => ['api-account'])
    feeds.use('direct')
    feeds.use('history-site')
    feeds.use('primary')
    expect(feeds.current()).toBe('primary')
    expect(fed).toEqual([])
  })

  it('falls back to the main-site line for this check when the history-site manifest is missing', async () => {
    const { feeds, fed, notes } = router({ line: 'direct' })
    await feeds.prepare(async () => ['api-account'])
    expect(feeds.leaveHistorySiteAfterCheck(missingManifest)).toBe(true)
    expect(feeds.current()).toBe('direct')
    expect(notes).toEqual(['entered', 'left:manifest-404'])
    // 下一次检查照样先试历史站目录。
    await feeds.prepare(async () => ['api-account'])
    expect(feeds.current()).toBe('history-site')
    expect(fed).toEqual([historySiteUrl, directUrl, historySiteUrl])
  })

  it('keeps the history-site directory for a failure the main-site directory cannot fix, and ignores failures elsewhere', async () => {
    const { feeds } = router()
    expect(feeds.leaveHistorySiteAfterCheck(missingManifest)).toBe(false)
    expect(feeds.leaveHistorySiteAfterDownload(new Error('stalled'), true)).toBe(false)
    await feeds.prepare(async () => ['api-account'])
    expect(feeds.leaveHistorySiteAfterCheck(new Error('sha512 checksum mismatch'))).toBe(false)
    expect(feeds.leaveHistorySiteAfterDownload(Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' }), false)).toBe(false)
    expect(feeds.current()).toBe('history-site')
    expect(feeds.leaveHistorySiteAfterDownload(new Error('update download stalled'), true)).toBe(true)
    expect(feeds.current()).toBe('primary')
  })

  it('reads the status file of the directory in use', async () => {
    const { feeds, setLine } = router()
    const read = vi.fn(async (_url: string, _notFound?: () => void) => status())
    await feeds.readServiceStatus(read, packagedStatusUrl)
    setLine('direct')
    await feeds.prepare(async () => [])
    await feeds.readServiceStatus(read, packagedStatusUrl)
    await feeds.prepare(async () => ['api-account'])
    await feeds.readServiceStatus(read, packagedStatusUrl)
    expect(read.mock.calls.map(([url]) => url)).toEqual([packagedStatusUrl, directFeed.serviceStatusUrl, historySiteFeed.serviceStatusUrl])
  })

  it('moves the manifest back with the status file when the history-site directory has no status file yet', async () => {
    const { feeds, notes } = router()
    await feeds.prepare(async () => ['api-account'])
    const mainSiteStatus = status()
    const read = vi.fn(async (url: string, notFound?: () => void) => {
      if (url === historySiteFeed.serviceStatusUrl) {
        notFound?.()
        return null
      }
      return mainSiteStatus
    })
    expect(await feeds.readServiceStatus(read, packagedStatusUrl)).toBe(mainSiteStatus)
    expect(read.mock.calls.map(([url]) => url)).toEqual([historySiteFeed.serviceStatusUrl, packagedStatusUrl])
    expect(feeds.current()).toBe('primary')
    expect(notes).toEqual(['entered', 'left:status-404'])
  })

  it('reads again for the directory chosen while a read for the previous one was still on its way', async () => {
    // 开机时监视器按包里那份发出去的那一次还没回来，检查前就选了历史站目录：检查搭的是那次便车，要补读历史站那份。
    const { feeds } = router()
    const mainSiteStatus = status()
    const historySiteStatus = parseServiceStatus('{"maintenance":{"message":"历史站维护"}}', new Date('2026-12-03T00:00:00Z'))
    let answer: (value: ServiceStatus | null) => void = () => undefined
    const read = vi.fn((url: string) => url === packagedStatusUrl
      ? new Promise<ServiceStatus | null>((resolve) => { answer = resolve })
      : Promise.resolve(historySiteStatus))
    const pending = feeds.readServiceStatus(read, packagedStatusUrl)
    await feeds.prepare(async () => ['api-account'])
    answer(mainSiteStatus)
    expect(await pending).toBe(historySiteStatus)
    expect(read.mock.calls.map(([url]) => url)).toEqual([packagedStatusUrl, historySiteFeed.serviceStatusUrl])
  })

  it('stays on the history-site directory when its status file is only unreachable this time', async () => {
    const { feeds } = router()
    await feeds.prepare(async () => ['api-account'])
    const read = vi.fn(async () => null)
    expect(await feeds.readServiceStatus(read, packagedStatusUrl)).toBeNull()
    expect(read).toHaveBeenCalledOnce()
    expect(feeds.current()).toBe('history-site')
  })
})
