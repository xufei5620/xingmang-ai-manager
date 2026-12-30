import * as crypto from 'node:crypto'
import fc from 'fast-check'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  buildCrashReportEnvelope,
  buildCrashReportEvent,
  buildProblemReportEnvelope,
  parseProblemReport,
  problemCountToken,
  crashReportDist,
  crashReportDsn,
  crashReportEnvironmentName,
  crashReportRelease,
  crashReportSignature,
  parseCrashReportDsn,
  parseCrashStackFrames,
  redactCrashText,
  resolveCrashFrameUrl,
  shouldReportCrashes,
  type CrashReportEnvironment,
} from './crash-report'
import { createCrashReporter } from './crash-reporter'
import * as identity from './diagnostic-bundle/identity'
import * as privacy from './diagnostic-bundle/redactor'
import { shouldSendUsageStats } from './usage-stats'

vi.mock('node:crypto', async (importActual) => {
  const actual = await importActual<typeof import('node:crypto')>()
  return { ...actual, randomUUID: vi.fn(actual.randomUUID) }
})
vi.mock('./diagnostic-bundle/identity', () => ({ readReportIdentityNames: () => ['TestMachine'] }))

const runtime: CrashReportEnvironment = {
  release: 'xingmang-ai-manager@9.9.9',
  dist: 'win32-x64',
  environment: 'production',
  homeDirectory: 'C:\\Users\\yoyo',
  appVersion: '9.9.9',
  electronVersion: '43.0.0',
  nodeVersion: '22.0.0',
  osPlatform: 'win32',
  osRelease: '10.0.22631',
  arch: 'x64',
}

const fixedNow = new Date('2026-09-19T04:00:00.000Z')

describe('problem report wire format', () => {
  const report = {
    schema: 1, day: '20260919', version: '0.9.58', os: 'windows', code: 'P01-cx-dl-cut', count: 1,
    checks: { tool: 'bad', os: 'ok', disk: 'na', runtime: 'time' }, changes: ['location', 'version'],
  } as const

  it('rebuilds both payloads from closed values even with arbitrary diagnostics attached', () => {
    fc.assert(fc.property(fc.string({ unit: 'binary' }), (noise) => {
      const raw = { ...report, error: noise, user: noise, path: noise, email: noise, key: noise, toJSON: () => noise }
      const wire = buildProblemReportEnvelope(raw, fixedNow)!
      const [header, item, payload, tail] = wire.split('\n')
      expect(tail).toBe('')
      const event = JSON.parse(payload)
      expect(event).toEqual({
        event_id: expect.stringMatching(/^[a-f0-9]{32}$/), timestamp: Math.floor(fixedNow.getTime() / 1000),
        message: report.code, extra: { problem: report },
      })
      expect(JSON.parse(header)).toEqual({ event_id: event.event_id, sent_at: fixedNow.toISOString() })
      expect(JSON.parse(item)).toEqual({ type: 'event', content_type: 'application/json', length: Buffer.byteLength(payload) })
      expect(Buffer.byteLength(payload)).toBeLessThanOrEqual(2048)
      expect(problemCountToken(raw)).toBe('1~20260919~0.9.58~windows~P01-cx-dl-cut~1')
      for (const key of ['day', 'os', 'version', 'code', 'checks', 'changes']) {
        expect(buildProblemReportEnvelope({ ...report, [key]: '/' + noise }, fixedNow)).toBeNull()
      }
    }))
  })

  it('refuses invalid dates, unregistered combinations, extra checks and duplicate changes', () => {
    for (const patch of [
      { schema: 2 }, { count: 2 }, { day: '20260229' }, { day: '20261301' }, { version: '1.2.3-local' },
      { code: 'P01-oc-dl-cut' }, { code: 'P01-cx-dl-cancel' }, { code: 'P02-cx-xx-cut' },
      { code: 'P02-app-dl-cut' }, { code: 'P01-cx-dl-auth' }, { code: 'P03-cx-dl-cut' },
      { code: 'P03-cx-miss', checks: { network: 'ok' } }, { code: 'P03-oc-miss' },
      { code: 'P03-cx-miss\n' }, { checks: { os: 'yes' } }, { changes: ['version', 'version'] },
      { changes: ['store', 'private'] }, { changes: new Array(2) }, { checks: [] },
    ]) expect(parseProblemReport({ ...report, ...patch })).toBeNull()
    expect(parseProblemReport({ ...report, day: '20240229', code: 'P05-app-auth', checks: { auth: 'bad' } })).toBeTruthy()
    expect(buildProblemReportEnvelope(report, new Date(NaN))).toBeNull()
  })
})

describe('redactCrashText', () => {
  it('replaces the reporting machine home directory in every spelling', () => {
    expect(redactCrashText('C:\\Users\\yoyo\\AppData\\app.asar', 'C:\\Users\\yoyo'))
      .toBe('%USERPROFILE%\\AppData\\app.asar')
    expect(redactCrashText('C:/Users/yoyo/AppData/app.asar', 'C:\\Users\\yoyo'))
      .toBe('%USERPROFILE%/AppData/app.asar')
  })

  it('replaces another account name even when it is not this home directory', () => {
    expect(redactCrashText('D:\\Users\\alice\\proj\\a.js', 'C:\\Users\\yoyo'))
      .toBe('D:\\Users\\%USER%\\proj\\a.js')
    expect(redactCrashText('/Users/alice/proj/a.js', '/Users/bob'))
      .toBe('/Users/%USER%/proj/a.js')
    expect(redactCrashText('/home/alice/proj/a.js', '/home/bob'))
      .toBe('/home/%USER%/proj/a.js')
  })

  it('removes relay keys, bearer tokens and key-shaped assignments', () => {
    expect(redactCrashText('failed with sk-abcdef123456 retry', '')).toBe('failed with [REDACTED] retry')
    expect(redactCrashText('sent Bearer abcdef123456 upstream', '')).toBe('sent Bearer [REDACTED] upstream')
    expect(redactCrashText('Authorization: Bearer abcdef123456', '')).not.toContain('abcdef123456')
    expect(redactCrashText('{"api_key":"abcdef123456"}', '')).toBe('{"api_key":[REDACTED]}')
    expect(redactCrashText('{"api_key":"abc\\"def123456"}', '')).toBe('{"api_key":[REDACTED]}')
    // Over-redaction on purpose: the value rule swallows the rest of the query
    // rather than guess where a secret ends.
    expect(redactCrashText('https://example.com/x?token=abcdef&page=2', ''))
      .toBe('https://example.com/x?token=[REDACTED]')
  })

  it('removes the account email address', () => {
    expect(redactCrashText('登录失败：buyer@example.com', '')).toBe('登录失败：[REDACTED_EMAIL]')
  })

  it('applies the shared command, header and cookie rules before stack-specific fields', () => {
    const text = redactCrashText([
      'launch --token fake-flag-value --key=fake-assignment',
      'Authorization: Basic fake-basic-value',
      'Cookie: sid=fake-first; refresh=fake-second',
    ].join('\n'), '')
    expect(text).not.toContain('fake-')
    expect(text).toContain('launch')
    expect(text).toContain('Authorization:')
  })

  // The next search starts where the last address ended, not only after a
  // character that cannot be part of one.
  it('removes an address that runs straight on from the previous one', () => {
    expect(redactCrashText('buyer@example.com_seller@example.org', ''))
      .toBe('[REDACTED_EMAIL][REDACTED_EMAIL]')
    expect(redactCrashText('buyer@example.cc5seller@example.org', ''))
      .toBe('[REDACTED_EMAIL][REDACTED_EMAIL]')
  })

  // Every position of a long run of address characters could start a match.
  // Before, each one read the rest of the run again looking for `@` or for a
  // domain ending, which took seconds here.
  it('scans a long run of address characters in linear time', () => {
    const runs = ['a'.repeat(100_000), 'AbC123xyz_%'.repeat(10_000), 'a.b-c_d%e+f1'.repeat(8_000)]
    const started = performance.now()
    for (const run of runs) {
      expect(redactCrashText(run, '')).toBe(run)
      expect(redactCrashText(`${run}@`, '')).toBe(`${run}@`)
      expect(redactCrashText(`${run}@example.com`, '')).toBe('[REDACTED_EMAIL]')
      expect(redactCrashText(`登录失败：buyer@${run}`, '')).toBe(`登录失败：buyer@${run}`)
    }
    expect(performance.now() - started).toBeLessThan(2_000)
  })

  it('leaves scoped package paths alone', () => {
    expect(redactCrashText('/app/node_modules/@iarna/toml/index.js', ''))
      .toBe('/app/node_modules/@iarna/toml/index.js')
  })

  it('keeps a prerelease pin alongside an actual address in the same crash message', () => {
    const pin = '@openai/codex@1.0.0-beta.rc'
    expect(redactCrashText(pin + ' customer@1.0.0-beta.rc', '')).toBe(pin + ' [REDACTED_EMAIL]')
  })
})

describe('parseCrashReportDsn', () => {
  it('accepts the shipped DSN and builds the ingest envelope url', () => {
    const endpoint = parseCrashReportDsn(crashReportDsn, 'xingmang-ai-manager/9.9.9')
    expect(endpoint).not.toBeNull()
    expect(endpoint?.projectId).toBe('4512110923350016')
    expect(endpoint?.origin).toBe('https://o4512110916009984.ingest.us.sentry.io')
    expect(endpoint?.envelopeUrl).toContain('/api/4512110923350016/envelope/')
    expect(endpoint?.envelopeUrl).toContain('sentry_key=6c08296eec4f5104b41bf192f9c4ddbe')
    expect(endpoint?.envelopeUrl).toContain('sentry_version=7')
  })

  it.each([
    ['http, not https', 'http://key123456@o1.ingest.us.sentry.io/2'],
    ['a host outside sentry ingest', 'https://key123456@collector.evil.example/2'],
    ['a sentry-looking suffix on another domain', 'https://key123456@ingest.us.sentry.io.evil.test/2'],
    ['an explicit port', 'https://key123456@o1.ingest.us.sentry.io:8443/2'],
    ['a password component', 'https://key123456:secret@o1.ingest.us.sentry.io/2'],
    ['a non-numeric project', 'https://key123456@o1.ingest.us.sentry.io/not-a-project'],
    ['a missing public key', 'https://o1.ingest.us.sentry.io/2'],
    ['nonsense', 'not a url'],
  ])('refuses %s', (_label, dsn) => {
    expect(parseCrashReportDsn(dsn, 'client')).toBeNull()
  })
})

describe('parseCrashStackFrames', () => {
  it('preserves short public labels in diagnostic logs and stack frames but still checks their decoded values', () => {
    const labels = [
      'fileSystems', 'diskSystems', 'SiteSystems', 'SystemItems', 'fileListType', 'InstallCalls',
      'all-file', 'big-file', 'end-file', 'all-disk', 'big-disk', 'allCalls', 'allCells', 'allTells', 'allSells',
      '5050505050', '3132333435', '2031323334', '202630405060',
    ]
    const context = { userHome: runtime.homeDirectory, codexHome: '', identityNames: [], secrets: [] }
    const guard = privacy.createBundleRedactor(context)
    const stack = labels.map((label) => '    at ' + label + ' (xingmang://app/assets/view.js:7:12)').join('\n')
    const frames = parseCrashStackFrames(stack, runtime.homeDirectory)
    expect.soft(frames.map((frame) => frame.function).reverse()).toEqual(labels)
    for (const label of labels) {
      expect.soft(guard.text(label), label).toBe(label)
      expect.soft(guard.isClean(label), label).toBe(true)
      const decoded = Buffer.from(label, /^\d+$/.test(label) ? 'hex' : 'base64url').toString()
      const protectedGuard = privacy.createBundleRedactor({ ...context, secrets: [decoded] })
      expect(protectedGuard.text(label), label).toBe('[REDACTED]')
      expect(protectedGuard.isClean(label), label).toBe(false)
      expect(guard.text('token=' + label)).toBe('token=[REDACTED]')
    }
  })

  it('masks a wrapped multiline value before extracting any apparent frame from it', () => {
    const stack = [
      '{\\"password\\":\\"test',
      '    at hidden (xingmang://app/assets/personal.js:1:1)',
      'end\\"}',
      '    at render (xingmang://app/assets/view.js:7:12)',
    ].join('\n')
    expect(parseCrashStackFrames(stack, runtime.homeDirectory).map((frame) => frame.function)).toEqual(['render'])
  })

  it('orders frames oldest first and marks dependency frames out of app', () => {
    const stack = [
      'Error: boom',
      '    at saveConfig (C:\\Users\\yoyo\\app\\dist-electron\\config-files.js:12:5)',
      '    at C:\\Users\\yoyo\\app\\node_modules\\dep\\index.js:3:1',
      '    at node:internal/process/task_queues:95:5',
    ].join('\n')
    const frames = parseCrashStackFrames(stack, 'C:\\Users\\yoyo')
    expect(frames).toHaveLength(3)
    expect(frames[0].filename).toBe('node:internal/process/task_queues')
    expect(frames[0].in_app).toBe(false)
    expect(frames[1].in_app).toBe(false)
    expect(frames[2]).toMatchObject({
      filename: '%USERPROFILE%\\app\\dist-electron\\config-files.js',
      function: 'saveConfig',
      lineno: 12,
      colno: 5,
      in_app: true,
    })
  })

  it('drops lines that are not frames instead of guessing', () => {
    expect(parseCrashStackFrames('Error: boom\n  caused by something', '')).toEqual([])
  })

  it('never treats a line inside a multi-line secret as an application frame', () => {
    const stack = [
      '-----BEGIN PRIVATE KEY-----',
      '    at fake-hidden (xingmang://app/assets/private-data.js:1:1)',
      '-----END PRIVATE KEY-----',
      '    at render (xingmang://app/assets/view.js:7:12)',
    ].join('\n')
    const frames = parseCrashStackFrames(stack, '')
    expect(frames.map((frame) => frame.function)).toEqual(['render'])
  })

  it('bounds each serialized frame and the aggregate without losing the top application frame', () => {
    const error = new Error('render')
    error.stack = [
      '    at render (xingmang://app/assets/view.js:7:12)',
      '    at read (' + 'x'.repeat(12_000) + ':7:12)',
      ...Array.from({ length: 80 }, () => '    at read (' + '文'.repeat(600) + ':1:2)'),
    ].join('\n')
    const event = buildCrashReportEvent({ mechanism: 'renderer-error', source: 'renderer', error }, runtime, fixedNow)
    const frames = event.exception.values[0].stacktrace?.frames ?? []
    expect(frames.at(-1)).toMatchObject({ filename: 'app:///dist/assets/view.js', lineno: 7, colno: 12 })
    for (const frame of frames) {
      expect(frame.filename.length).toBeLessThanOrEqual(512)
      expect(frame.abs_path).toBe(frame.filename)
      expect(Buffer.byteLength(JSON.stringify(frame))).toBeLessThanOrEqual(4 * 1024)
    }
    expect(Buffer.byteLength(buildCrashReportEnvelope(event, fixedNow))).toBeLessThanOrEqual(64 * 1024)
  })

  it('files packaged frames under the address their source maps were uploaded to', () => {
    const stack = [
      'Error: boom',
      '    at D.generate (D:\\软件\\xingmang-ai-manager\\resources\\app.asar\\dist-electron\\ai-video-service.js:1:4521)',
      '    at WebContents.<anonymous> (/Applications/星芒AI管理工具.app/Contents/Resources/app.asar/dist-electron/main.js:2:88)',
      '    at onClick (xingmang://app/assets/index-B1x2.js:3:77)',
    ].join('\n')
    const frames = parseCrashStackFrames(stack, 'C:\\Users\\yoyo')
    expect(frames.map((frame) => [frame.filename, frame.abs_path, frame.in_app])).toEqual([
      ['app:///dist/assets/index-B1x2.js', 'app:///dist/assets/index-B1x2.js', true],
      ['app:///dist-electron/main.js', 'app:///dist-electron/main.js', true],
      ['app:///dist-electron/ai-video-service.js', 'app:///dist-electron/ai-video-service.js', true],
    ])
    expect(JSON.stringify(frames)).not.toMatch(/软件|Applications|resources/i)
  })
})

describe('resolveCrashFrameUrl', () => {
  it('keeps only the path inside the archive, whatever folder it was installed in', () => {
    expect(resolveCrashFrameUrl('C:\\Program Files\\xingmang-ai-manager\\resources\\app.asar\\dist-electron\\ipc\\handlers\\config.js'))
      .toBe('app:///dist-electron/ipc/handlers/config.js')
    expect(resolveCrashFrameUrl('/home/yoyo/.local/opt/星芒/resources/app.asar/dist-electron/main.js')).toBe('app:///dist-electron/main.js')
    expect(resolveCrashFrameUrl('C:\\Program Files\\x\\resources\\app.asar.unpacked\\dist-electron\\worker.js')).toBe('app:///dist-electron/worker.js')
  })

  it('maps the main window renderer onto the dist directory it is served from', () => {
    expect(resolveCrashFrameUrl('xingmang://app/assets/index-B1x2.js')).toBe('app:///dist/assets/index-B1x2.js')
    expect(resolveCrashFrameUrl('xingmang://app/assets/chat-9.js?v=1#top')).toBe('app:///dist/assets/chat-9.js')
  })

  it('leaves frames that are not the packaged app alone', () => {
    for (const filename of [
      'node:internal/process/task_queues',
      'C:\\Users\\yoyo\\app\\dist-electron\\config-files.js',
      'xingmang-canvas://canvas/assets/index.js',
    ]) {
      expect(resolveCrashFrameUrl(filename), filename).toBeNull()
    }
  })
})

describe('crashReportRelease and crashReportDist', () => {
  it('name the release and the build the way the source map upload does', () => {
    expect(crashReportRelease('0.2.23')).toBe('xingmang-ai-manager@0.2.23')
    expect(crashReportDist('darwin', 'arm64')).toBe('darwin-arm64')
  })
})

describe('buildCrashReportEvent', () => {
  afterEach(() => { vi.mocked(crypto.randomUUID).mockReset() })

  // Real draws the privacy checks refuse: their bytes read like `?q=`, `#PA=` or a path.
  const refusedIds = [
    '43f713d2-440b-4182-a250-4ee3d9f11aed',
    '2350413d-cb87-478d-bf19-a3c38b597c98',
    'e7855476-2024-4647-a245-a8aca162aa32',
  ] as const
  const cleanId = 'abcdef01-2345-4678-9abc-def012345678'

  function refuseFirst(count: number) {
    const draws = vi.mocked(crypto.randomUUID).mockClear().mockReturnValue(cleanId)
    for (let attempt = 0; attempt < count; attempt += 1) draws.mockReturnValueOnce(refusedIds[attempt % refusedIds.length])
    return draws
  }

  it('draws another event id instead of dropping the report when a random one looks private', () => {
    for (const id of refusedIds) vi.mocked(crypto.randomUUID).mockReturnValueOnce(id)
    const event = buildCrashReportEvent({ mechanism: 'renderer-error', source: 'renderer', error: '页面异常' }, runtime, fixedNow)
    expect(event.event_id).toMatch(/^[a-f0-9]{32}$/)
    expect(refusedIds.map((id) => id.replaceAll('-', ''))).not.toContain(event.event_id)
    expect(buildCrashReportEnvelope(event, fixedNow)).toContain('页面异常')
  })

  it('uses the eighth draw when it is the first clean event id', () => {
    const draws = refuseFirst(7)
    const event = buildCrashReportEvent({ mechanism: 'renderer-error', source: 'renderer', error: '页面异常' }, runtime, fixedNow)
    expect(draws).toHaveBeenCalledTimes(8)
    expect(event.event_id).toBe(cleanId.replaceAll('-', ''))
    expect(buildCrashReportEnvelope(event, fixedNow)).toContain('页面异常')
  })

  it('still refuses such an id when the caller passes it, and gives up when every draw is refused', () => {
    const input = { mechanism: 'renderer-error', source: 'renderer', error: '页面异常' } as const
    for (const id of refusedIds) {
      expect(() => buildCrashReportEvent(input, runtime, fixedNow, id.replaceAll('-', ''))).toThrow(/发送前检查/)
    }
    const draws = refuseFirst(8)
    expect(() => buildCrashReportEvent(input, runtime, fixedNow)).toThrow(/发送前检查/)
    expect(draws).toHaveBeenCalledTimes(8)
  })

  it('still caps long numeric build metadata and exact source map identifiers', () => {
    const appVersion = '1.2.' + '0'.repeat(300)
    const event = buildCrashReportEvent({ mechanism: 'main-error', source: 'main', error: '读取失败' },
      { ...runtime, appVersion, release: crashReportRelease(appVersion) }, fixedNow)
    expect(event.tags['app.version'].length).toBeLessThanOrEqual(200)
    expect(event.release.length).toBeLessThanOrEqual(200)
  })

  it('protects local login and machine names in report fields, build metadata and source frames without changing the input', () => {
    const names = vi.spyOn(identity, 'readReportIdentityNames').mockReturnValue(['FixtureHost', 'OtherLogin'])
    try {
      const error = Object.freeze({
        name: 'OtherLogin error',
        message: 'FixtureHost 读取失败',
        stack: [
          '    at render (xingmang://app/assets/view.js:7:12)',
          '    at OtherLogin (xingmang://app/assets/FixtureHost.js:1:2)',
          '    at read (node:internal/OtherLogin/task_queues:3:4)',
          '    at save (C:\\Users\\yoyo\\app\\dist-electron\\FixtureHost.js:5:6)',
        ].join('\n'),
      })
      const event = buildCrashReportEvent({
        mechanism: 'renderer-error FixtureHost', source: 'renderer', error, context: 'OtherLogin',
      }, { ...runtime, environment: 'FixtureHost', electronVersion: 'OtherLogin' }, fixedNow)
      expect(JSON.stringify(event)).not.toMatch(/FixtureHost|OtherLogin|yoyo/i)
      expect(buildCrashReportEnvelope(event, fixedNow)).not.toMatch(/FixtureHost|OtherLogin|yoyo/i)
      expect(event.exception.values[0].value).toContain('读取失败')
      expect(event.exception.values[0].stacktrace?.frames.at(-1)).toMatchObject({
        filename: 'app:///dist/assets/view.js', function: 'render', lineno: 7, colno: 12,
      })
      expect(error.message).toBe('FixtureHost 读取失败')
    } finally {
      names.mockRestore()
    }
  })

  it('rejects an unverified event before returning it or scheduling a send', async () => {
    const create = privacy.createBundleRedactor
    const guard = vi.spyOn(privacy, 'createBundleRedactor').mockImplementation((context) => ({ ...create(context), isClean: () => false }))
    const fetchImpl = vi.fn(async () => new Response(''))
    const onSendFailure = vi.fn()
    const input = { mechanism: 'uncaughtException', source: 'main', error: 'fixture-record' } as const
    try {
      expect(() => buildCrashReportEvent(input, runtime, fixedNow)).toThrow(/^错误报告未通过发送前检查，已取消发送。$/)
      const reporter = createCrashReporter({
        runtime, dsn: 'https://example123@o88.ingest.sentry.io/88', clientName: 'fixture', isEnabled: () => true, fetchImpl, onSendFailure,
      })
      reporter.report(input)
      await reporter.flush()
      expect(fetchImpl).not.toHaveBeenCalled()
      expect(onSendFailure).toHaveBeenCalledOnce()
      expect(String(onSendFailure.mock.calls[0][0])).not.toContain('fixture-record')
    } finally {
      guard.mockRestore()
    }
  })

  it('keeps the source map release and distribution when a profile shares an application word', () => {
    for (const account of ['manager', 'win32', 'x64']) {
      const event = buildCrashReportEvent({
        mechanism: 'renderer-error', source: 'renderer', error: '页面异常',
      }, { ...runtime, homeDirectory: 'C:\\Users\\' + account }, fixedNow)
      expect(event.release).toBe(runtime.release)
      expect(event.dist).toBe(runtime.dist)
    }
  })

  it.each(['1.0.0-beta.rc', '1.0.0-rc.final'])('keeps the exact source map release for prerelease %s', (appVersion) => {
    const release = crashReportRelease(appVersion)
    const event = buildCrashReportEvent({ mechanism: 'main-error', source: 'main', error: '读取失败' },
      { ...runtime, appVersion, release }, fixedNow, 'abcdef')
    expect(event.release).toBe(release)
    expect(buildCrashReportEnvelope(event, fixedNow)).toContain(release)
  })

  it('keeps development frames usable when the machine is named app', () => {
    const names = vi.spyOn(identity, 'readReportIdentityNames').mockReturnValue(['app'])
    try {
      const error = { message: 'app 读取失败', stack: '    at save (C:\\Users\\yoyo\\app\\dist-electron\\config-files.js:5:6)' }
      const event = buildCrashReportEvent({ mechanism: 'main-error', source: 'main', error },
        { ...runtime, environment: 'development' }, fixedNow, 'abcdef')
      expect(event.exception.values[0].value).toBe('[USER] 读取失败')
      expect(event.exception.values[0].stacktrace?.frames[0]).toMatchObject({
        filename: '%USERPROFILE%\\[USER]\\dist-electron\\config-files.js', function: 'save', lineno: 5, colno: 6,
      })
      expect(buildCrashReportEnvelope(event, fixedNow)).not.toContain('yoyo')
    } finally {
      names.mockRestore()
    }
  })

  it('carries only the redacted exception, never identity or request data', () => {
    const error = new Error('保存失败 C:\\Users\\yoyo\\.codex\\auth.json sk-abcdef123456')
    error.stack = `Error: ${error.message}\n    at write (C:\\Users\\yoyo\\app\\a.js:3:9)`
    const event = buildCrashReportEvent(
      { mechanism: 'uncaughtException', source: 'main', error, level: 'fatal', context: '来自 C:\\Users\\yoyo' },
      runtime,
      fixedNow,
      'abc',
    )
    expect(event.exception.values[0].value).toBe('保存失败 %USERPROFILE%\\.codex\\auth.json [REDACTED]')
    expect(event.exception.values[0].stacktrace?.frames[0].filename).toBe('%USERPROFILE%\\app\\a.js')
    expect(event.extra).toEqual({ context: '来自 %USERPROFILE%' })
    expect(event.level).toBe('fatal')
    expect(event.dist).toBe('win32-x64')
    expect(event.timestamp).toBe(Math.floor(fixedNow.getTime() / 1000))
    expect(JSON.stringify(event)).not.toContain('yoyo')
    for (const forbidden of ['user', 'request', 'breadcrumbs', 'server_name']) {
      expect(Object.keys(event)).not.toContain(forbidden)
    }
  })

  it('accepts a thrown non-error without losing the report', () => {
    const event = buildCrashReportEvent(
      { mechanism: 'unhandledRejection', source: 'main', error: { code: 'EPERM' } },
      runtime,
      fixedNow,
      'abc',
    )
    expect(event.exception.values[0].type).toBe('Error')
    expect(event.exception.values[0].value).toBe('{"code":"EPERM"}')
    expect(event.exception.values[0].stacktrace).toBeUndefined()
    expect(event.level).toBe('error')
  })

  it('reads only diagnostic data fields from a rejected object, without running accessors or serializers', () => {
    const read = vi.fn(() => 'private-body')
    const error = {
      name: 'StorageError',
      message: '读取失败',
      stack: '    at open (xingmang://app/assets/view.js:2:4)',
      response: { data: 'private-reply' },
      toJSON: read,
      get code() { return read() },
    }
    const event = buildCrashReportEvent({ mechanism: 'unhandledRejection', source: 'main', error }, runtime, fixedNow)
    expect(read).not.toHaveBeenCalled()
    expect(event.exception.values[0]).toMatchObject({ type: 'StorageError', value: '读取失败' })
    expect(event.exception.values[0].stacktrace?.frames[0].filename).toBe('app:///dist/assets/view.js')
    expect(JSON.stringify(event)).not.toContain('private-')
  })

  it('never serializes object-valued fields, cycles or arbitrary rejection details', () => {
    const error = {
      name: ['private-name'],
      message: { value: 'private-message' },
      code: { value: 'private-code' },
      body: 'private-body',
      toString: () => 'private-string',
    }
    const cycle = { ...error }
    Object.assign(cycle, { self: cycle })
    for (const reason of [error, { ...error, cause: error }, cycle]) {
      const event = buildCrashReportEvent({ mechanism: 'unhandledRejection', source: 'main', error: reason }, runtime, fixedNow)
      expect(event.exception.values[0]).toMatchObject({ type: 'Error', value: '未知错误' })
      expect(JSON.stringify(event)).not.toContain('private-')
    }
  })

  it('protects wrapped values and private locations in all report text while preserving source maps', () => {
    const packed = Buffer.from('password=fake-packed-data').toString('base64')
    const error = new Error('读取失败 ' + packed + ' buyer%40example.test')
    error.name = 'Error --token fake-name'
    error.stack = [
      '    at fetch --token fake-function (xingmang://app/assets/view.js?tab=details:4:5)',
      '    at read (D:\\private-work\\private-file.ts:1:3)',
    ].join('\n')
    const event = buildCrashReportEvent({
      mechanism: 'renderer-error --token fake-mechanism',
      source: 'renderer',
      error,
      context: String.raw`打开 {\"password\":\"fake-escaped\"} \\private-machine\share\private-file.pdf 192.168.7.24 /Users/Other Name/private-file.csv`,
    }, { ...runtime, osRelease: 'OS --token fake-release' }, fixedNow)
    const body = buildCrashReportEnvelope(event, fixedNow)
    for (const part of [packed, 'fake-', 'private-', '192.168.7.24', 'Other Name', 'buyer', 'example.test']) {
      expect(body.includes(part), part).toBe(false)
    }
    expect(body).toContain('读取失败')
    expect(body).toContain('app:///dist/assets/view.js')
    expect(event.release).toBe(runtime.release)
    expect(event.dist).toBe(runtime.dist)
  })
})

describe('buildCrashReportEnvelope', () => {
  it('recognises the original identity even if it appears only in the final serialized event', () => {
    const names = vi.spyOn(identity, 'readReportIdentityNames').mockReturnValue(['FixtureHost'])
    try {
      const event = buildCrashReportEvent({ mechanism: 'renderer-error', source: 'renderer', error: '页面异常' }, runtime, fixedNow)
      expect(buildCrashReportEnvelope(event, fixedNow)).toContain('页面异常')
      for (const context of ['FixtureHost', 'yoyo', 'other \\u0079oyo']) {
        event.extra = { context }
        expect(() => buildCrashReportEnvelope(event, fixedNow)).toThrow(/^错误报告未通过发送前检查，已取消发送。$/)
      }
    } finally {
      names.mockRestore()
    }
  })

  it('emits the three envelope lines with a byte-accurate item length', () => {
    const event = buildCrashReportEvent(
      { mechanism: 'uncaughtException', source: 'main', error: new Error('中文错误') },
      runtime,
      fixedNow,
      'abcdef',
    )
    const lines = buildCrashReportEnvelope(event, fixedNow).split('\n')
    expect(JSON.parse(lines[0])).toEqual({ event_id: 'abcdef', sent_at: fixedNow.toISOString() })
    const itemHeader = JSON.parse(lines[1])
    expect(itemHeader.type).toBe('event')
    expect(itemHeader.length).toBe(Buffer.byteLength(lines[2], 'utf8'))
    expect(JSON.parse(lines[2]).event_id).toBe('abcdef')
  })

  it('refuses residual credentials and oversized UTF-8 envelopes before they can reach the transport', () => {
    const event = buildCrashReportEvent({ mechanism: 'renderer-error', source: 'renderer', error: '页面异常' }, runtime, fixedNow)
    for (const altered of [
      { ...event, extra: { context: 'Authorization: Basic fake-residual' } },
      { ...event, event_id: 'password=fake-id' },
      { ...event, tags: { note: '文'.repeat(24_000) } },
    ]) {
      expect(() => buildCrashReportEnvelope(altered, fixedNow)).toThrow(/错误报告/)
    }
  })

  it.each([
    ['a wrapped value', Buffer.from('password=fake-packed-data').toString('base64')],
    ['a private network address', '192.168.7.24'],
    ['a private local path', '/Users/PrivatePerson/private-file.pdf'],
  ])('rejects %s even when it was introduced after the event was built', (_kind, context) => {
    const event = buildCrashReportEvent({ mechanism: 'renderer-error', source: 'renderer', error: '页面异常' }, runtime, fixedNow)
    event.extra = { context }
    expect(() => buildCrashReportEnvelope(event, fixedNow)).toThrow(/^错误报告未通过发送前检查，已取消发送。$/)
  })
})

describe('crash reporting with random inputs', () => {
  it('never leaks a profile in a frame or a field crossing the display limit', () => {
    fc.assert(fc.property(fc.integer({ min: 1, max: 999_999 }), fc.integer({ min: 2, max: 11 }), (n, offset) => {
      const name = 'FixturePerson' + n
      const error = {
        message: '字'.repeat(2048 - offset) + name,
        stack: '    at render (xingmang://app/assets/' + name + '.js:2:1)',
      }
      const event = buildCrashReportEvent({ mechanism: 'main-error', source: 'main', error },
        { ...runtime, homeDirectory: 'C:\\Users\\' + name }, fixedNow, 'abcdef')
      expect(buildCrashReportEnvelope(event, fixedNow)).not.toContain('Fi')
      expect(event.exception.values[0].value).toContain('字')
      expect(event.exception.values[0].value.length).toBeLessThanOrEqual(2048)
    }))
  })

  it('redacts credentials spanning display limits before shortening any field', () => {
    fc.assert(fc.property(fc.integer({ min: 4, max: 8 }), fc.integer({ min: 1, max: 999_999 }), (offset, suffix) => {
      const crossing = (limit: number) => '字'.repeat(limit - offset) + 'sk-canary' + suffix
      const error = new Error(crossing(2048))
      error.name = crossing(200)
      error.stack = '    at ' + crossing(200) + ' (xingmang://app/assets/view.js:2:1)'
      const event = buildCrashReportEvent({
        mechanism: crossing(200), source: 'renderer', error, context: crossing(1024),
      }, runtime, fixedNow)
      const exception = event.exception.values[0]
      expect(JSON.stringify(event)).not.toContain('sk-c')
      expect(JSON.stringify(event)).not.toMatch(/\[REDA?C?T?E?D?"/)
      expect(exception.stacktrace?.frames[0].filename).toBe('app:///dist/assets/view.js')
      expect(exception.type.length).toBeLessThanOrEqual(200)
      expect(exception.value.length).toBeLessThanOrEqual(2048)
      expect(exception.mechanism.type.length).toBeLessThanOrEqual(200)
      expect(event.extra?.context.length).toBeLessThanOrEqual(1024)
    }))
  })
})

describe('crashReportSignature', () => {
  it('matches two throws of the same bug and separates different ones', () => {
    const make = (message: string) => buildCrashReportEvent(
      { mechanism: 'uncaughtException', source: 'main', error: new Error(message) },
      runtime,
      fixedNow,
      'id',
    )
    expect(crashReportSignature(make('boom'))).toBe(crashReportSignature(make('boom')))
    expect(crashReportSignature(make('boom'))).not.toBe(crashReportSignature(make('other')))
  })
})

describe('shouldReportCrashes', () => {
  it('stays silent in development builds', () => {
    expect(shouldReportCrashes({ packaged: false, localBuild: false, env: {} })).toBe(false)
  })

  it('reports by default once packaged', () => {
    expect(shouldReportCrashes({ packaged: true, localBuild: false, env: {} })).toBe(true)
    expect(shouldReportCrashes({ packaged: true, localBuild: false, crashReporting: true, env: {} })).toBe(true)
  })

  it('honours an explicit opt-out and the environment kill switch', () => {
    expect(shouldReportCrashes({ packaged: true, localBuild: false, crashReporting: false, env: {} })).toBe(false)
    expect(shouldReportCrashes({ packaged: true, localBuild: false, env: { XINGMANG_DISABLE_CRASH_REPORTING: '1' } })).toBe(false)
  })

  it('stays silent in local builds even with the preference on (R4)', () => {
    // A local build carries the version already released around newer code.
    expect(shouldReportCrashes({ packaged: true, localBuild: true, crashReporting: true, env: {} })).toBe(false)
    expect(shouldReportCrashes({ packaged: true, localBuild: true, env: {} })).toBe(false)
  })

  it('stays silent in packaged apps launched by CI (R4)', () => {
    expect(shouldReportCrashes({ packaged: true, localBuild: false, crashReporting: true, env: { CI: 'true' } })).toBe(false)
    // Only GitHub Actions' exact value counts, same as the usage ping.
    expect(shouldReportCrashes({ packaged: true, localBuild: false, env: { CI: 'false' } })).toBe(true)
    expect(shouldReportCrashes({ packaged: true, localBuild: false, env: { CI: '' } })).toBe(true)
  })

  it('follows the same build rules as the daily usage ping', () => {
    for (const packaged of [true, false]) {
      for (const localBuild of [true, false]) {
        for (const env of [{}, { CI: 'true' }]) {
          expect(shouldReportCrashes({ packaged, localBuild, env }))
            .toBe(shouldSendUsageStats({ packaged, localBuild, env, preference: undefined }))
        }
      }
    }
  })
})

describe('crashReportEnvironmentName', () => {
  it('files a release build under production', () => {
    expect(crashReportEnvironmentName({ packaged: true, testingBuild: false })).toBe('production')
  })

  it('files a test package under testing so it stays out of the release (R4)', () => {
    expect(crashReportEnvironmentName({ packaged: true, testingBuild: true })).toBe('testing')
  })

  it('calls anything unpackaged development', () => {
    expect(crashReportEnvironmentName({ packaged: false, testingBuild: false })).toBe('development')
    expect(crashReportEnvironmentName({ packaged: false, testingBuild: true })).toBe('development')
  })
})
