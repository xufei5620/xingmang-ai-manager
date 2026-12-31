import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { appReleaseDownloadUrlFor } from '../app-download-page'
import { claudeDesktopOfflinePackagesUrlFor } from '../claude-desktop-install-failure'
import { createRelayEndpointRoutingSnapshot, sub2ApiSupportServiceUrl, supportServiceUrl } from '../relay-sites'
import { createBundleRedactor, redactReportText } from './redactor'

const context = {
  userHome: '/home/ExamplePerson',
  codexHome: '/home/ExamplePerson/.codex',
  identityNames: ['FixtureHost'],
  secrets: ['samplePrefix', 'samplePrefixLonger', 'a1b2'],
}

const packageMarkers = {
  xm: { label: '星芒站', feed: 'xingmang-manager', support: supportServiceUrl, realm: 'xm-account' },
  api: { label: '旧站', feed: 'xingmang-manager-api', support: sub2ApiSupportServiceUrl, realm: 'api-account' },
}

describe('outgoing diagnostic text', () => {
  const redactor = createBundleRedactor(context)

  it('distinguishes typed fields from text and still checks every nested name, string and known value', () => {
    const guard = createBundleRedactor({ ...context, identityNames: ['500', 'false', 'true'] })
    const checked = (field: unknown) => guard.isClean(JSON.stringify({ fixed: field }), [field])
    expect(checked({ status: 500, flags: [false, true], tokens: { input: 500 } })).toBe(true)
    for (const field of [{ owner: '500' }, { nested: ['false'] }, { 'true': 1 }, { nested: { key: 'samplePrefix' } }]) {
      expect(checked(field)).toBe(false)
    }
    expect(createBundleRedactor({ ...context, secrets: ['500'] }).isClean('{"status":500}', [500])).toBe(false)
  })

  it('preserves the useful part of long Chinese log messages after a short prefix', () => {
    const text = 'Error: ' + '找不到安装位置'.repeat(120)
    expect(redactor.text(text, 80)).toContain('找不到安装位置')
  })

  it('recognizes a short public counter or a field name without exempting encoded credentials', () => {
    for (const label of ['fileType', 'fileList', 'Systems', '3141592653', '2026304050']) {
      expect(redactor.text(label)).toBe(label)
      expect(redactor.isClean(label)).toBe(true)
      const known = Buffer.from(label, /^\d+$/.test(label) ? 'hex' : 'base64').toString('utf8')
      const guarded = createBundleRedactor({ ...context, secrets: [known] })
      expect(guarded.isClean(label)).toBe(false)
      expect(guarded.text(label)).toBe('[REDACTED]')
    }
    for (const raw of ['pwd=x', 'abcde', '短语', 'samplePrefix']) {
      const encoded = Buffer.from(raw).toString('base64')
      expect(redactor.isClean(encoded)).toBe(false)
      expect(redactor.text(encoded)).toBe('[REDACTED]')
    }
  })

  it('treats every known value as a whole, including overlapping entries', () => {
    expect(redactor.text('start samplePrefixLonger a1b2 end')).toBe('start [REDACTED] [REDACTED] end')
  })

  it('retains a long ordinary sentence while applying the display limit after privacy checks', () => {
    const shown = redactor.text('内容'.repeat(100_010))
    expect(shown.length).toBeGreaterThan(199_990)
    expect(shown.endsWith(' [TRUNCATED]')).toBe(true)
  })

  it('processes a multiword field across the display limit before clipping', () => {
    const value = 'fixtureRecord one two three'
    const scrub = createBundleRedactor({ ...context, secrets: [value] })
    const result = scrub.text('好'.repeat(199_980) + ' ' + value)
    expect(result.includes('fixtureRecord')).toBe(false)
    expect(result).toContain('[REDACTED]')
  })

  it('preserves long reports and refuses to release unchecked text', () => {
    const report = '正常记录\n'.repeat(40_001) + '最后一行 samplePrefix'
    expect(redactReportText(redactor, report).endsWith('最后一行 [REDACTED]')).toBe(true)
    expect(() => redactReportText({ ...redactor, isClean: () => false }, '正常')).toThrow('检查')
  })

  it('checks identity, known values, path, network and plain text at the final boundary', () => {
    for (const raw of ['FixtureHost', 'samplePrefixLonger', 'a1b2', '/home/Other/Documents/fixture.pdf', 'person@example.org',
      '192.168.8.9', 'access_token=sampleValue', Buffer.from('samplePrefix').toString('base64')]) {
      expect(redactor.isClean(raw)).toBe(false)
      const shown = redactor.text(raw)
      expect(redactor.isClean(JSON.stringify({ shown }))).toBe(true)
    }
  })

  it('keeps service errors readable without machine-specific network information', () => {
    const shown = redactor.text('连接 192.168.10.18:8080 失败，10.0.0.11、[fd00::2]，服务 https://example.org/api/x')
    expect(shown).not.toMatch(/192\.168|10\.0\.0\.11|fd00/i)
    expect(shown).toContain('连接')
    expect(shown).toContain('https://example.org/api/x')
    expect(redactor.text('10.0.26100 10.2.17 v1.2.3 127.0.0.1 502')).toBe('10.0.26100 10.2.17 v1.2.3 127.0.0.1 502')
  })

  it('removes only the other package references, including nested fields and escaped log values', () => {
    const scrub = createBundleRedactor({ ...context, packageSite: 'xm' })
    const own = '星芒账号 https://xm.solov.cc https://xm-direct.solov.cc https://invoice-xm.solov.cc/orders'
    const otherHosts = 'https://my-api.solov.cc https://api.solov.cc.example.org https://third.example/v1'
    expect(scrub.text(own + ' ' + otherHosts)).toBe(own + ' ' + otherHosts)
    for (const raw of ['历史账号', '历史站', '老站', 'https://api.solov.cc/', 'API-DIRECT.solov.cc:443', 'https://invoice-api.solov.cc/orders', encodeURIComponent('历史账号')]) {
      expect(scrub.isClean(raw)).toBe(false)
      const text = JSON.stringify(scrub.value({ [raw]: { endpoint: raw } }))
      expect(text).not.toContain(raw)
      expect(scrub.isClean(text)).toBe(true)
    }
  })

  it.each([
    ['xm', 'api', 'solov', 'solov-api', 'sub2api', '历史账户'],
    ['api', 'xm', 'solov-api', 'solov', 'new-api', '星芒账户'],
  ] as const)('keeps only the %s routes and sites in a copy of the startup record', (site, other, ownId, otherId, backend, label) => {
    const scrub = createBundleRedactor({ ...context, packageSite: site })
    const routes = createRelayEndpointRoutingSnapshot()
    const record = { preferences: routes.preferences, lines: routes.lines(), reason: 'ENOTFOUND' }
    expect(scrub.value(record)).toEqual({
      preferences: { [ownId]: 'auto' }, lines: { [ownId]: record.lines[ownId] }, reason: 'ENOTFOUND',
    })
    expect(redactor.value(record)).toEqual(record)
    expect(record.lines[otherId]).toBeDefined()

    const kept = [ownId, appReleaseDownloadUrlFor(site), claudeDesktopOfflinePackagesUrlFor(site),
      'https://my-docs-sub.solov.cc', 'https://docs-sub.solov.cc.example.org', 'https://third.example/v1'].join(' ')
    // 原有规则会统一遮住网址片段，本站仍应保留完整的主机和路径。
    expect(scrub.text(kept)).toBe(redactor.text(kept))
    expect(scrub.text(kept)).toContain(appReleaseDownloadUrlFor(site).split('#')[0])
    for (const raw of [otherId, label, backend, appReleaseDownloadUrlFor(other), claudeDesktopOfflinePackagesUrlFor(other),
      'https://' + other + '-direct.solov.cc', 'https://' + other + '.solov.cc', 'https://invoice-' + other + '.solov.cc']) {
      expect(scrub.isClean(raw), raw).toBe(false)
      const shown = scrub.text('下载失败 ' + raw + ' ENOTFOUND')
      expect(shown).not.toMatch(/\/guide\/manager/)
      expect(shown).not.toContain(raw)
      expect(shown).toContain('ENOTFOUND')
      expect(scrub.isClean(shown)).toBe(true)
    }
  })

  describe.each(['xm', 'api'] as const)('package references on %s', (site) => {
    const scrub = createBundleRedactor({ ...context, packageSite: site })
    const own = packageMarkers[site]
    const other = packageMarkers[site === 'xm' ? 'api' : 'xm']

    it.each(['label', 'feed', 'support', 'realm'] as const)('removes the other %s in keys and values while keeping this package readable', (field) => {
      const raw = other[field]
      expect(scrub.isClean(raw)).toBe(false)
      const output = scrub.value({ [raw]: { message: '连接失败 ' + raw, code: 'ENOTFOUND' }, own: own[field] })
      expect(output).toEqual({ '[REDACTED]': { message: '连接失败 [REDACTED]', code: 'ENOTFOUND' }, own: own[field] })
      expect(scrub.isClean(JSON.stringify(output))).toBe(true)
      expect(redactor.text(raw)).toBe(raw)
    })

    it('covers update paths, support identifiers and account owners without hiding similar names', () => {
      const otherId = other.support.slice(other.support.lastIndexOf('/') + 1)
      const ownId = own.support.slice(own.support.lastIndexOf('/') + 1)
      for (const raw of [
        'https://updatesnew.shenfengwl.fun/' + other.feed + '/latest.yml',
        otherId, 'kfid/' + otherId.toUpperCase(), encodeURIComponent(other.support),
        other.realm + ':42', other.realm.toUpperCase(), encodeURIComponent(other.label),
      ]) {
        expect(scrub.isClean(raw), raw).toBe(false)
        const shown = scrub.text('失败 ' + raw + ' ENOTFOUND')
        expect(shown.toLowerCase()).not.toContain(otherId)
        expect(shown).not.toContain(raw)
        expect(shown).toContain('ENOTFOUND')
        expect(scrub.isClean(shown)).toBe(true)
      }
      const visible = ['https://updatesnew.shenfengwl.fun/' + own.feed + '/latest.yml', ownId, own.realm + ':42',
        'custom-' + other.realm, other.feed + '-test', 'https://work.weixin.qq.com/kfid/third-party'].join(' ')
      expect(scrub.text(visible)).toBe(visible)
      expect(scrub.isClean(visible)).toBe(true)
    })

    it('preserves third-party paths that happen to contain site names but still masks private values', () => {
      const host = site === 'xm' ? 'docs-sub.solov.cc' : 'docs-new.solov.cc'
      const paths = [host, other.feed, other.realm, site === 'xm' ? 'sub2api' : 'new-api', site === 'xm' ? 'solov-api' : 'solov']
      for (const path of paths) {
        const url = 'https://third.example:9443/tools/' + path + '/status'
        expect(scrub.text(url)).toBe(url)
        expect(scrub.isClean(url)).toBe(true)
        expect(scrub.value({ link: url })).toEqual({ link: url })
        expect(scrub.text(url + '/samplePrefix?mode=private')).toBe(redactor.text(url + '/samplePrefix?mode=private'))
        expect(scrub.isClean(url + '/samplePrefix')).toBe(false)
        expect(scrub.text(url + ' ' + path)).toBe(url + ' [REDACTED]')
      }
      fc.assert(fc.property(fc.integer({ min: 1, max: 65535 }), fc.constantFrom(...paths), (port, path) => {
        const url = 'https://other.example:' + port + '/' + path + '/guide/manager'
        const raw = url + '?id=samplePrefix'
        expect(scrub.text(raw)).toBe(url + '?[REDACTED]')
        expect(scrub.isClean(raw)).toBe(false)
      }))
    })

    it('keeps unrelated URL paths after masking private components without exempting nearby text', () => {
      const alternate = site === 'xm' ? 'api' : 'xm'
      const page = appReleaseDownloadUrlFor(alternate).split('#')[0].slice('https://'.length)
      for (const prefix of ['third.example/FixtureHost', 'third.example/samplePrefix', 'third.example/fixture@example.org',
        'third.example/home/FixtureHost', 'fixture:samplePrefix@third.example/tools', 'third.example/FixtureHost/工具',
        'third.example:9443/版本;v=2/FixtureHost', 'third.example/FixtureHost/scope:details']) {
        const raw = 'https://' + prefix + '/' + other.realm + '/' + page + '?mode=private'
        const safe = redactor.text(raw)
        expect(safe).not.toMatch(/FixtureHost|samplePrefix|fixture|private/i)
        expect(safe).toContain('/' + other.realm + '/' + page)
        expect(scrub.text(raw)).toBe(safe)
        expect(scrub.isClean(raw)).toBe(false)
        expect(scrub.isClean(safe)).toBe(true)
        expect(scrub.value({ link: raw })).toEqual({ link: safe })
        expect(scrub.text(raw + ' ' + other.realm)).toBe(safe + ' [REDACTED]')
        expect(scrub.text(safe.split('?')[0] + '，' + other.label)).toBe(safe.split('?')[0] + '，[REDACTED]')
      }
    })

    it('keeps unrelated paths after masking the host but still checks our update directories', () => {
      for (const host of ['FixtureHost.example', 'samplePrefix.third.example', '192.168.10.18']) {
        const url = 'https://' + host + ':9443/' + other.feed + '/latest.yml'
        const safe = redactor.text(url)
        expect(safe).not.toMatch(/FixtureHost|samplePrefix|192\.168/)
        expect(scrub.text(url)).toBe(safe)
        expect(scrub.isClean(safe)).toBe(true)
        expect(scrub.isClean(url)).toBe(false)
      }
      for (const identityNames of [['updatesnew'], ['shenfengwl']]) {
        const guarded = createBundleRedactor({ ...context, packageSite: site, identityNames })
        const url = 'https://updatesnew.shenfengwl.fun/' + other.feed + '/latest.yml'
        expect(guarded.text(url)).toContain('/[REDACTED]/latest.yml')
      }
    })

    it('conceals the entire other download section when privacy rules mask parts of the fragment', () => {
      const alternate = site === 'xm' ? 'api' : 'xm'
      for (const link of [appReleaseDownloadUrlFor(alternate), claudeDesktopOfflinePackagesUrlFor(alternate)]) {
        expect(scrub.text(link.slice('https://'.length) + '-more')).toBe('[REDACTED]')
        const [first, last] = new URL(link).hash.slice(1).split('-')
        for (const collision of [
          { identityNames: ['guide', first] }, { identityNames: ['docs'], secrets: [last] },
          { identityNames: ['solov'], secrets: ['manager#' + first.slice(0, 3)] },
        ]) {
          const guarded = createBundleRedactor({ ...context, packageSite: site, ...collision })
          for (const address of [link.slice('https://'.length), link, encodeURIComponent(link)]) {
            const error = '下载失败 ' + address + ' ENOTFOUND'
            expect(guarded.text(error)).toBe('下载失败 [REDACTED] ENOTFOUND')
            expect(guarded.value({ error })).toEqual({ error: '下载失败 [REDACTED] ENOTFOUND' })
            expect(guarded.isClean(error)).toBe(false)
          }
        }
      }
    })

    it('conceals the whole alternate download link even when a privacy rule overlaps it', () => {
      const alternate = site === 'xm' ? 'api' : 'xm'
      for (const collision of [{ identityNames: ['docs'] }, { identityNames: ['guide'] }, { secrets: ['manager'] }, { secrets: ['solov'] }]) {
        const guarded = createBundleRedactor({ ...context, packageSite: site, ...collision })
        for (const link of [appReleaseDownloadUrlFor(alternate), claudeDesktopOfflinePackagesUrlFor(alternate)]) {
          const error = '下载失败 ' + link + ' ENOTFOUND'
          expect(guarded.text(error)).toBe('下载失败 [REDACTED] ENOTFOUND')
          expect(guarded.value({ error })).toEqual({ error: '下载失败 [REDACTED] ENOTFOUND' })
          expect(guarded.isClean(error)).toBe(false)
          expect(guarded.text(encodeURIComponent(link))).toBe('[REDACTED]')
          expect(guarded.text(link.slice('https://'.length))).toBe('[REDACTED]')
        }
      }
    })

    it('applies privacy rules to whole fields before masking alternate addresses', () => {
      const download = appReleaseDownloadUrlFor(site === 'xm' ? 'api' : 'xm')
      const whole = 'fixture before ' + download + ' fixture after'
      expect(createBundleRedactor({ ...context, packageSite: site, secrets: [whole] }).text(whole)).toBe('[REDACTED]')
      const url = 'https://' + new URL(download).hostname + ':fixture-pass@third.example/file'
      expect(scrub.text(url)).toBe('https://[REDACTED]@third.example/file')
      expect(scrub.isClean(url)).toBe(false)
    })

    it('removes the other account realm from log records with random account numbers', () => {
      fc.assert(fc.property(fc.integer({ min: 1, max: 999_999 }), (n) => {
        const output = scrub.value({ owner: other.realm + ':' + n, attempts: n })
        expect(JSON.stringify(output)).not.toContain(other.realm)
        expect(output).toMatchObject({ attempts: n })
        expect(scrub.isClean(JSON.stringify(output))).toBe(true)
      }))
    })
  })

  it('masks addresses and paths before replacing a domain or label inside them', () => {
    const scrub = createBundleRedactor({ ...context, packageSite: 'xm' })
    const shown = scrub.text('联系 fixtureName@api.solov.cc 目录 C:\\Users\\历史账号\\Documents\\fixtureFile.txt')
    expect(shown).not.toMatch(/fixtureName|fixtureFile|历史账号|api\.solov\.cc/)
    expect(scrub.isClean(shown)).toBe(true)
  })

  it('keeps adjacent labelled paths and repeated formatting stable', () => {
    expect(redactor.isClean(JSON.stringify({ input: '\n:\\:' }))).toBe(true)
    const first = redactor.text('/home/ExamplePerson/.claude/settings.json /home/ExamplePerson/.codex/config.toml')
    expect(first).toBe('~/.claude/settings.json [CODEX_HOME]/config.toml')
    const note = redactor.text('/home/ExamplePerson/Desktop/Content.pdf')
    expect(redactor.text(note)).toBe(note)
  })

  it('checks escaped lines separately and recognises an identity after encoded text', () => {
    const line = '/\n=/K|m2&qiC8=q8yb'
    expect(redactor.isClean(JSON.stringify({ line }))).toBe(true)
    const shown = redactor.text('记录 %bfExamplePerson 结束')
    expect(shown).not.toContain('ExamplePerson')
    expect(shown).toContain('记录')
    expect(redactor.isClean(JSON.stringify({ shown }))).toBe(true)
  })

  it('checks the presented text when a path was next to punctuation or a JSON line break', () => {
    for (const input of ['#C:\\Users\\Somebody]=', 'step b:\nnext', 'text "B:\\Local\\file"']) {
      const shown = redactor.text(input)
      expect(redactor.isClean(JSON.stringify({ shown }))).toBe(true)
    }
    for (const path of ['C:\\new\\test', 'Z:/folder/doc.txt']) {
      expect(redactor.isClean(JSON.stringify({ path }))).toBe(false)
      expect(redactor.isClean(path)).toBe(false)
    }
  })

  it('refuses unchecked Windows paths and callbacks and accepts their protected forms', () => {
    for (const raw of ['C:\\Data\\Sample\\doc.txt', 'file:///D:/Data/Sample.txt', 'app://callback?code=sample&state=1']) {
      expect(redactor.isClean(raw)).toBe(false)
      expect(redactor.isClean(redactor.text(raw))).toBe(true)
    }
  })

  it('keeps an ordinary unbroken sentence up to the display limit', () => {
    const shown = redactor.text('a'.repeat(280_000))
    expect(shown.length).toBeGreaterThanOrEqual(200_000)
    expect(shown.endsWith('[TRUNCATED]')).toBe(true)
  })

  it('keeps public health counters and stable event names intact', () => {
    for (const label of ['2026-12-25T10:11:12.234Z:12345:2', 'apiKeyConfigured', 'login.completed', 'node --version', '系统检测正常']) {
      expect(redactor.text(label)).toBe(label)
      expect(redactor.isClean(label)).toBe(true)
    }
  })

  it('treats private object entries and bytes atomically, without touching the original', () => {
    const data = { samplePrefixLonger: true, accessToken: { nested: 451 }, cookie: 1337, record: Buffer.from('example'), ok: true }
    const safe = redactor.value(data)
    expect(safe).toMatchObject({ accessToken: '[REDACTED]', cookie: '[REDACTED]', record: '[REDACTED]', ok: true })
    expect(JSON.stringify(safe)).not.toContain('samplePrefix')
    expect(data.cookie).toBe(1337)
    expect(data.record.toString()).toBe('example')
  })

  it('stops cycles at their first repeated node without dropping detached siblings', () => {
    const shared = { value: '原样' }
    const data: Record<string, unknown> = { first: shared, second: shared }
    data.loop = data
    expect(redactor.value(data)).toEqual({ first: shared, second: shared, loop: '[TRUNCATED]' })
  })

  it('retains ordinary arguments and withholds private ones before final verification', () => {
    const body = redactor.value({ argv: ['run', '--token', 'fixtureValue', '--verbose'] })
    expect(body).toEqual({ argv: ['run', '--token', '[REDACTED]', '--verbose'] })
    expect(redactor.isClean(JSON.stringify(body))).toBe(true)
  })

  it('does not treat an arbitrary value as a presence flag', () => {
    const shown = redactor.value({ hasAccessToken: true, hasApiKey: 'syntheticValue', hasToken: 2299 })
    expect(shown).toEqual({ hasAccessToken: true, hasApiKey: '[REDACTED]', hasToken: '[REDACTED]' })
  })

  it('protects diagnostic metadata before shortening identifiers', async () => {
    const { buildDiagnosticBundle } = await import('./bundle')
    const checked: string[] = []
    await buildDiagnosticBundle({
      environment: async () => ({ appVersion: '1.0.0', site: null, platform: 'win32', arch: 'x64', osRelease: '10.0.26100' }),
      diagnostics: async () => null,
      logs: async () => [{ id: '1', timestamp: '2026-01-01T00:00:00Z', level: 'info', source: 'install', event: 'samplePrefixLonger', message: 'ok', detail: null }],
      billing: async () => [{ id: 'samplePrefixLonger', state: 'open' }],
    }, { ...redactor, isClean: (value) => { checked.push(value); return redactor.isClean(value) } })
    expect(checked.join('\n')).not.toContain('ixLonger')
  })

  it('protects structured fields and dynamic names with random inputs', () => {
    fc.assert(fc.property(fc.integer({ min: 1, max: 999_999 }), fc.constantFrom('password', 'refreshToken', 'authorization'), (n, field) => {
      const mark = 'fixture' + n
      const scrub = createBundleRedactor({ ...context, secrets: [mark, mark + ' private'] })
      const body = { [field]: [n], [mark]: new Uint8Array([1, 2]), ordinary: '可读' }
      const output = scrub.value(body)
      expect(output).toMatchObject({ [field]: '[REDACTED]', ordinary: '可读' })
      expect(JSON.stringify(output)).not.toContain(mark)
      expect(scrub.isClean(JSON.stringify(output))).toBe(true)
    }))
  })
})
