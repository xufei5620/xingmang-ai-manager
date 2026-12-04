import { describe, expect, it } from 'vitest'
import { apiSiteAppReleaseDownloadUrl, appReleaseDownloadUrl, appReleaseDownloadUrlFor } from './app-download-page'
import { defaultAccountSiteIdFor, resolvePackageSite } from './package-site'

describe('package site', () => {
  it('reads only an exact history-site marker, so an unmarked or garbled package behaves like before', () => {
    expect(resolvePackageSite('api')).toBe('api')
    for (const value of [undefined, null, '', 'xm', 'API', ' api', 'api ', 'solov-api', 1, true, {}, ['api']]) {
      expect(resolvePackageSite(value)).toBe('xm')
    }
  })

  it('opens the login on the historical account only in the history-site package', () => {
    expect(defaultAccountSiteIdFor('api')).toBe('solov-api')
    expect(defaultAccountSiteIdFor('xm')).toBe('solov')
    expect(defaultAccountSiteIdFor(undefined)).toBe('solov')
  })

  it('sends each package to the download section of its own tutorial site', () => {
    expect(appReleaseDownloadUrl).toBe('https://docs-new.solov.cc/guide/manager#download-installers')
    expect(appReleaseDownloadUrlFor('xm')).toBe(appReleaseDownloadUrl)
    expect(appReleaseDownloadUrlFor(undefined)).toBe(appReleaseDownloadUrl)
    expect(appReleaseDownloadUrlFor('api')).toBe(apiSiteAppReleaseDownloadUrl)
    // 只换主机：同一套教程模板，同一页、同一节。
    const history = new URL(apiSiteAppReleaseDownloadUrl)
    const main = new URL(appReleaseDownloadUrl)
    expect(history.host).toBe('docs-sub.solov.cc')
    expect([history.protocol, history.pathname, history.search, history.hash]).toEqual([main.protocol, main.pathname, main.search, main.hash])
  })
})
