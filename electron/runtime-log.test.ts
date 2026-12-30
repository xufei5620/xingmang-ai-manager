import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import fc from 'fast-check'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { CommandRunnerError } from './command-runner'
import { describeBundleLogEntry } from './diagnostic-bundle/bundle'
import { buildLogExport, presentLogEntries } from './diagnostic-bundle/log-view'
import * as redaction from './diagnostic-bundle/redactor'
import { createRelayEndpointRoutingSnapshot } from './relay-sites'
import {
  buildFeedbackAccountLine,
  describeRuntimeLogWriteFailure,
  formatFeedbackLocalTime,
  redactHomeDirectory,
  redactRuntimeLogEntriesHome,
  RuntimeLogStore,
  type RuntimeLogEntry,
  summarizeRuntimeLogFile,
} from './runtime-log'
import { recordStartupFailure } from './startup-log'
import { canCreateSymbolicLink } from './symlink-capability.test-support'

const temporaryDirectories: string[] = []

function createStore(options: { maxFileBytes?: number; archiveCount?: number; environmentTimeoutMs?: number; now?: () => Date } = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-runtime-log-'))
  temporaryDirectories.push(directory)
  return new RuntimeLogStore({
    directory,
    appName: '星芒AI管理工具',
    appVersion: '1.0.0',
    packaged: false,
    ...options,
  })
}

afterEach(() => {
  vi.restoreAllMocks()
  for (const directory of temporaryDirectories.splice(0)) {
    fs.rmSync(directory, { recursive: true, force: true })
  }
})

/** 记录接下来每一次以只读方式打开的日志文件，用来断言哪些文件被真的读了盘。 */
function trackLogFileReads(): string[] {
  const opened: string[] = []
  const open = fs.promises.open
  vi.spyOn(fs.promises, 'open').mockImplementation((file, flags, mode) => {
    if (flags === 'r') opened.push(path.basename(String(file)))
    return open(file, flags as never, mode as never)
  })
  return opened
}

async function fillRotatedLog(store: RuntimeLogStore, entries: number): Promise<void> {
  for (let index = 0; index < entries; index += 1) {
    store.log('info', `source-${index % 3}`, 'rotation', `entry-${index}-${'x'.repeat(70)}`)
  }
  await store.snapshot()
}

function writeArchive(store: RuntimeLogStore, index: number, message: string): void {
  fs.writeFileSync(`${store.filePath}.${index}`, `${JSON.stringify({
    id: `archive-${index}`, timestamp: '2026-09-21T00:00:00.000Z', level: 'info',
    source: `archive-${index}`, event: 'rotated', message, detail: null,
  })}\n`, 'utf8')
}

describe('summarizeRuntimeLogFile', () => {
  it('keeps ordinary arguments but removes values following credential flags from old logs', () => {
    const [entry] = summarizeRuntimeLogFile(JSON.stringify({
      id: 'old', timestamp: '2026-12-27T00:00:00Z', level: 'warn', source: 'system', event: 'failed',
      message: '工具失败', detail: { argv: ['run', '--token', 'argumentMarker', '--verbose'] },
    })).entries
    expect(entry.detail?.argv).toEqual(['run', '--token', '[REDACTED]', '--verbose'])
  })

  it('protects dynamic field names and hides structured credentials before retaining old entries', () => {
    const line = JSON.stringify({
      id: 'old', timestamp: '2026-12-27T00:00:00Z', level: 'warn', source: 'system', event: 'failed',
      message: '重试失败',
      detail: {
        'token=fieldMarker': 'ignored',
        'signing_key': { value: 'nestedMarker' },
        list: [{ passwd: [99007654, 'arrayMarker'] }],
        keyboard: 'us',
      },
    })
    const [entry] = summarizeRuntimeLogFile(line).entries
    expect(JSON.stringify(entry)).not.toMatch(/fieldMarker|nestedMarker|99007654|arrayMarker/)
    expect(entry.detail?.keyboard).toBe('us')
  })

  it('does not retain credentials in property names or non-string values with random inputs', () => {
    fc.assert(fc.property(fc.integer({ min: 10000000, max: 99999999 }), fc.constantFrom('passwd', 'api_key', 'client_secret'), (number, field) => {
      const marker = 'fieldMarker' + number
      const line = JSON.stringify({
        id: 'old', timestamp: '2026-12-27T00:00:00Z', level: 'warn', source: 'system', event: 'failed',
        message: '正常', detail: { ['token=' + marker]: 'ignored', [field]: [number, { marker }], attempts: 2 },
      })
      const { detail } = summarizeRuntimeLogFile(line).entries[0]
      expect(JSON.stringify(detail)).not.toContain(String(number))
      expect(detail?.attempts).toBe(2)
    }))
  })

  it('counts every line but only sanitizes the ones a snapshot can show', () => {
    const line = (index: number) => JSON.stringify({
      id: `id-${index}`, timestamp: '2026-09-22T00:00:00.000Z',
      level: index % 2 === 0 ? 'info' : 'warn',
      source: index % 2 === 0 ? 'main' : 'ipc', event: 'entry',
      message: `第 ${index} 条`, detail: { apiKey: 'private-key' },
    })
    const summary = summarizeRuntimeLogFile([
      line(1), 'not json at all', JSON.stringify({ level: 'info' }), line(2), '', line(3),
    ].join('\n'))

    expect(summary.total).toBe(3)
    expect(summary.counts).toEqual({ debug: 0, info: 1, warn: 2, error: 0 })
    expect([...summary.sources].sort()).toEqual(['ipc', 'main'])
    expect(summary.entries.map((entry) => entry.message)).toEqual(['第 1 条', '第 2 条', '第 3 条'])
    expect(summary.entries[0].detail).toEqual({ apiKey: '[REDACTED]' })
  })

  it('redacts a field named exactly key but not names that merely contain it', () => {
    const line = JSON.stringify({
      id: 'id-1', timestamp: '2026-09-22T00:00:00.000Z', level: 'info', source: 'main',
      event: 'entry', message: 'mcp env', detail: { key: 'plain-fake-value', keyboard: 'us', cacheKey: 'abc' },
    })

    expect(summarizeRuntimeLogFile(line).entries[0].detail)
      .toEqual({ key: '[REDACTED]', keyboard: 'us', cacheKey: 'abc' })
  })

  it('keeps only the tail a snapshot could ever return, without losing the counts', () => {
    const content = Array.from({ length: 4_100 }, (_, index) => JSON.stringify({
      id: `id-${index}`, timestamp: '2026-09-22T00:00:00.000Z', level: 'info',
      source: 'main', event: 'entry', message: `第 ${index} 条`, detail: null,
    })).join('\n')
    const summary = summarizeRuntimeLogFile(content)

    expect(summary.total).toBe(4_100)
    expect(summary.counts.info).toBe(4_100)
    // snapshot 最多回 2000 条，更早的留着也没人看。
    expect(summary.entries).toHaveLength(2_000)
    expect(summary.entries[0].message).toBe('第 2100 条')
    expect(summary.entries[1_999].message).toBe('第 4099 条')
  })

  it('keeps a separate tail of non-debug entries so debug noise cannot push them out of the report', () => {
    const line = (index: number, level: string) => JSON.stringify({
      id: `id-${index}`, timestamp: '2026-09-22T00:00:00.000Z', level,
      source: 'ipc', event: 'entry', message: `第 ${index} 条`, detail: { apiKey: 'private-key' },
    })
    const summary = summarizeRuntimeLogFile([
      line(0, 'info'),
      line(1, 'warn'),
      ...Array.from({ length: 2_500 }, (_, index) => line(index + 2, 'debug')),
      line(2_502, 'error'),
    ].join('\n'))

    expect(summary.entries).toHaveLength(2_000)
    expect(summary.entries.some((entry) => entry.message === '第 0 条')).toBe(false)
    expect(summary.nonDebugEntries.map((entry) => entry.message)).toEqual(['第 0 条', '第 1 条', '第 2502 条'])
    expect(summary.nonDebugEntries[0].detail).toEqual({ apiKey: '[REDACTED]' })
    // The newest entry sits in both tails as one sanitized object.
    expect(summary.nonDebugEntries[2]).toBe(summary.entries[1_999])
  })
})

describe('RuntimeLogStore', () => {
  it('writes a synchronous burst only once and keeps separate error details intact', async () => {
    const store = createStore()
    const detail = { reason: 'a'.repeat(6_000), context: 'b'.repeat(6_000), nested: { text: 'c'.repeat(6_000) } }
    for (let index = 0; index < 30; index++) store.log('error', 'install', 'failed', '安装失败', detail)
    await store.idle()
    const lines = fs.readFileSync(store.filePath, 'utf8').trim().split('\n')
    expect(lines).toHaveLength(1)
    expect(JSON.parse(lines[0])).toMatchObject({ occurrences: 30, detail })
  })

  it('counts identical oversized failures but never joins different discarded details', async () => {
    const store = createStore()
    const fields = Object.fromEntries(Array.from({ length: 38 }, (_, i) => [i, 'x'.repeat(7_000)]))
    for (const code of [1, 1, 2]) store.log('error', 'main', 'check', '检查出错', { ...fields, code })
    const snapshot = await store.snapshot()
    expect(snapshot.entries).toHaveLength(2)
    expect(snapshot.entries[1].message).toContain('2 次')
    expect(snapshot.entries.every(entry => entry.detail?.truncated === '[TRUNCATED: detail too large]')).toBe(true)
  })

  it('keeps the latest count after the first append fails and the next succeeds', async () => {
    const store = createStore()
    fs.mkdirSync(store.filePath)
    store.log('error', 'network', 'offline', '无法连接')
    await store.idle()
    fs.rmdirSync(store.filePath)
    store.log('error', 'network', 'offline', '无法连接')
    const snapshot = await store.snapshot()
    expect(snapshot.writeFailure?.lostEntries).toBe(1)
    expect(snapshot.entries).toHaveLength(1)
    expect(snapshot.entries[0].message).toContain('2 次')
  })

  it('appends a count on expiry without a reader and folds it across log rotation', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      const store = createStore({ maxFileBytes: 275, archiveCount: 1 })
      const error = new Error('检查失败')
      store.exception('main', 'check.failed', error)
      await store.idle()
      store.exception('main', 'check.failed', error)
      const append = vi.spyOn(fs.promises, 'open')
      await vi.advanceTimersByTimeAsync(60_000)
      expect(vi.getTimerCount()).toBe(0)
      await store.idle()
      expect(append).toHaveBeenCalled()
      expect(fs.existsSync(store.filePath + '.1')).toBe(true)
      const snapshot = await store.snapshot()
      expect(snapshot.entries).toHaveLength(1)
      expect(snapshot.entries[0].message).toContain('2 次')
    } finally {
      vi.useRealTimers()
    }
  })

  it('keeps the repeat count visible even when exported log messages are omitted', async () => {
    const store = createStore()
    for (let index = 0; index < 25; index++) store.log('warn', 'codex-remote', 'retry', '内容不应该导出')
    const { entries } = await store.snapshot()
    const { redactor } = store.prepareFeedback(true)
    const text = buildLogExport(entries, redactor)
    expect(text).not.toContain('内容不应该导出')
    expect(text).toContain('25 次')
    expect(text).toContain('略去')
  })

  it('does not push a newer failure out of a short report when an older burst is flushed late', async () => {
    let now = Date.parse('2026-12-30T02:00:00Z')
    const store = createStore({ now: () => new Date(now) })
    store.log('error', 'main', 'first', '旧错误')
    now += 100
    store.log('error', 'main', 'first', '旧错误')
    now += 200
    store.log('error', 'main', 'next', '新错误')
    expect((await store.snapshot(1)).entries[0].event).toBe('next')
  })

  it('keeps a burst of failures in one slot before applying the log or feedback limit', async () => {
    let now = Date.parse('2026-12-30T01:10:40Z')
    const store = createStore({ now: () => new Date(now) })
    store.log('info', 'main', 'started', '开始检查')
    for (let index = 0; index < 40; index++) {
      store.log('error', 'main', 'mail.failed', '邮件检查失败', { name: 'ReadError', password: 'hiddenMarker' })
      if (index === 0) await store.idle()
      if (index === 10) store.log('debug', 'main', 'poll', '轮询')
      now += 1_500
    }
    const snapshot = await store.snapshot(2, { excludeDebug: true })
    expect(snapshot.entries.map(entry => entry.event)).toEqual(['mail.failed', 'started'])
    expect(snapshot.entries[0].message).toContain('40 次')
    expect(snapshot.entries[0].detail).toMatchObject({ name: 'ReadError', password: '[REDACTED]' })
    expect(snapshot.counts).toEqual({ debug: 1, info: 1, warn: 0, error: 1 })
    const report = await store.feedbackReport(2)
    expect(report).toContain('开始检查')
    expect(report).toContain('40 次')
    expect(report).not.toContain('hiddenMarker')
    const written = fs.readFileSync(store.filePath, 'utf8')
    expect(written).not.toContain('hiddenMarker')
    expect(written.trim().split('\n').length).toBeLessThanOrEqual(4)
    const cold = new RuntimeLogStore({ directory: store.directory, appName: '星芒', appVersion: '1', packaged: false })
    expect((await cold.snapshot(2, { excludeDebug: true })).entries).toEqual(snapshot.entries)
  })

  it('separates different failures, normal events and new windows without sliding the minute', async () => {
    let now = Date.parse('2026-12-30T02:00:00Z')
    const store = createStore({ now: () => new Date(now) })
    const warn = () => store.log('warn', 'network', 'retry', '连接失败', { code: 1 })
    warn()
    store.log('error', 'network', 'retry', '连接失败', { code: 1 })
    store.log('warn', 'account', 'retry', '连接失败', { code: 1 })
    store.log('warn', 'network', 'read', '连接失败', { code: 1 })
    store.log('warn', 'network', 'retry', '读取失败', { code: 1 })
    store.log('warn', 'network', 'retry', '连接失败', { code: 2 })
    for (let index = 0; index < 2; index++) store.log('info', 'main', 'ready', '就绪')
    now += 59_999
    warn()
    now++
    warn()
    const snapshot = await store.snapshot()
    expect(snapshot.counts).toEqual({ debug: 0, info: 2, warn: 6, error: 1 })
    expect(snapshot.total).toBe(9)
    expect(snapshot.truncated).toBe(false)
    expect(snapshot.entries[0].message).toBe('连接失败')
    expect(snapshot.entries.filter(entry => entry.message.includes('2 次'))).toHaveLength(1)
  })

  it('keeps a stable id through reads, flushes at quit and never revives a cleared burst', async () => {
    const store = createStore()
    const fail = () => store.log('error', 'main', 'background.failed', '后台检查失败')
    fail()
    const first = (await store.snapshot()).entries[0]
    fail()
    const next = (await store.snapshot()).entries
    expect(next).toHaveLength(1)
    expect(next[0]).toMatchObject({ id: first.id, message: expect.stringContaining('2 次') })
    expect(first.message).toBe('后台检查失败')
    fail()
    const clearing = store.clear()
    fail()
    await clearing
    const clean = await store.snapshot()
    expect(clean.entries).toHaveLength(1)
    expect(clean.entries[0].id).not.toBe(first.id)
    expect(clean.entries[0].message).toBe('后台检查失败')
    fail()
    store.writeSynchronouslyFromNowOn()
    expect(fs.readFileSync(store.filePath, 'utf8')).toContain('2 次')
    expect((await store.snapshot()).entries).toHaveLength(1)
  })

  it('keeps only this package in startup and failover reports without changing the local log', async () => {
    const store = createStore()
    const routes = createRelayEndpointRoutingSnapshot()
    store.log('info', 'config', 'relay.route.active', '本次运行用的连接线路', {
      preferences: routes.preferences, lines: routes.lines(),
    })
    store.log('info', 'network', 'relay.route.changed', '线路切换', { siteId: 'solov-api', reason: 'probe-failed' })
    store.log('warn', 'install', 'download.failed', '下载失败', { reason: 'getaddrinfo ENOTFOUND docs-sub.solov.cc' })
    const { snapshot, redactor } = store.prepareFeedback(true)
    const { entries } = await snapshot()
    const before = fs.readFileSync(store.filePath, 'utf8')
    expect(before).toContain('solov-api')
    expect(before).toContain('docs-sub.solov.cc')
    const listed = entries.map((entry) => redaction.redactReportFields(redactor, { ...entry }))
    expect(listed.find((entry) => entry.event === 'relay.route.active')?.detail).toEqual({
      preferences: { solov: 'auto' }, lines: { solov: routes.lines().solov },
    })
    for (const shown of [JSON.stringify(listed), await store.feedbackReport()]) {
      expect(shown).not.toMatch(/solov-api|docs-sub/i)
      expect(shown).toContain('solov')
      expect(shown).toContain('probe-failed')
      expect(shown).toContain('getaddrinfo ENOTFOUND')
    }
    expect(fs.readFileSync(store.filePath, 'utf8')).toBe(before)
  })

  it('keeps the old log file intact while hiding the other package in classic feedback', async () => {
    const store = createStore()
    const old = JSON.stringify({
      id: 'old', timestamp: '2026-12-25T01:23:45.000Z', source: 'account', event: 'retry', level: 'warn',
      message: '旧记录重试失败 历史账号', detail: { endpoint: 'https://api.solov.cc/' },
    }) + '\n'
    fs.writeFileSync(store.filePath, old)
    const report = await store.feedbackReport()
    expect(report).toContain('旧记录重试失败')
    expect(report).not.toMatch(/历史账号|api\.solov\.cc/)
    expect(fs.readFileSync(store.filePath, 'utf8')).toBe(old)
  })

  it('never turns binary content into a list of bytes on disk or in a report', async () => {
    const store = createStore()
    store.log('info', 'service', 'step', '收到附件', {
      buffer: Buffer.from([177, 185, 193]), view: new Uint8Array([177, 185, 193]), attempts: 3,
    })
    const snapshot = await store.snapshot()
    expect(snapshot.entries[0].detail?.attempts).toBe(3)
    for (const output of [fs.readFileSync(store.filePath, 'utf8'), JSON.stringify(snapshot), await store.feedbackReport()]) {
      expect(output).not.toContain('"0":177')
    }
  })

  it('blocks the recovery report when the assembled output cannot be verified', async () => {
    const create = redaction.createBundleRedactor
    vi.spyOn(redaction, 'createBundleRedactor').mockImplementation((context) => ({
      ...create(context), isClean: (value) => !value.includes('反馈与诊断') || !value.includes('运行日志:'),
    }))
    await expect(createStore().feedbackReport()).rejects.toThrow()
  })

  it.each(['newline', 'tab', 'error'])('includes verified multiline details in preview and recovery reports (%s)', async (kind) => {
    const store = createStore()
    const json = '{\n  "attempt": 3,\n  "password": "fixtureMarker"' + (kind === 'tab' ? '\t' : '\n') + '}'
    store.log('info', 'main', 'before', '读取完成')
    store.log('error', 'install', 'failed', '安装失败', kind === 'error' ? { error: new Error(json) } : { stderr: json })
    store.log('info', 'main', 'after', '检查完成')
    const request = store.prepareFeedback()
    for (const text of [(await request.capture(600, 2_000_000)).text, await store.feedbackReport()]) {
      expect(text).toContain('读取完成')
      expect(text).toContain('安装失败')
      expect(text).toContain('attempt')
      expect(text).not.toContain('fixtureMarker')
      expect(text).toContain('检查完成')
      expect(request.redactor.isClean(text)).toBe(true)
    }
  })

  it('isolates unverifiable entries and still checks the complete assembled report', async () => {
    const create = redaction.createBundleRedactor
    const checked: string[] = []
    vi.spyOn(redaction, 'createBundleRedactor').mockImplementation((context) => {
      const guard = create(context)
      return {
        ...guard,
        isClean(value, fields) {
          checked.push(value)
          return !value.includes('无法核对') && guard.isClean(value, fields)
        },
      }
    })
    const store = createStore()
    store.log('info', 'main', 'first', '记录一')
    store.log('warn', 'main', 'bad', '无法核对', { detail: '不应单独留下' })
    store.log('info', 'main', 'second', '记录二')
    store.log('warn', 'main', 'bad', '旧记录', { detail: '无法核对' })
    store.log('info', 'main', 'third', '记录三')
    const report = await store.captureFeedbackReport()
    expect(report.entries).toBe(5)
    expect(report.text).toMatch(/记录一.*已隐去.*记录二.*已隐去.*记录三/s)
    expect(report.text).not.toMatch(/无法核对|不应单独留下/)
    expect(checked).toContain(report.text)
  })

  it('keeps neighboring records in reports with random mixed log details', async () => {
    await fc.assert(fc.asyncProperty(
      fc.array(fc.record({
        note: fc.string({ maxLength: 80 }),
        gap: fc.constantFrom('\r\n', '\n', '\t', ' ', ''),
        kind: fc.constantFrom('stderr', 'error', 'reason'),
      }), { minLength: 1, maxLength: 6 }),
      async (mixed) => {
        const store = createStore()
        store.log('info', 'install', 'start', '开始检查')
        for (const { note, gap, kind } of mixed) {
          const detail = JSON.stringify({ note, password: 'fixtureMarker' }).slice(0, -1) + gap + '}'
          store.log('warn', 'install', 'retry', '等待重试', { [kind]: detail })
        }
        store.log('info', 'install', 'end', '检查结束')
        const report = await store.feedbackReport()
        expect(report).toMatch(/开始检查.*检查结束/s)
        expect(report).not.toContain('fixtureMarker')
        expect(store.prepareFeedback().redactor.isClean(report)).toBe(true)
      },
    ), { numRuns: 24 })
  })

  it('removes personal names and paths from recovery reports and custom descriptions without rewriting the log', async () => {
    vi.spyOn(os, 'hostname').mockReturnValue('deskMarker')
    const store = createStore()
    const line = JSON.stringify({
      id: 'old', timestamp: '2026-12-27T00:00:00Z', level: 'warn', source: 'deskMarker', event: 'failed',
      message: '读取 D:\\workMarker\\notesMarker.txt 失败', detail: { '/Users/dirMarker/docs/fileMarker.json': '打开失败' },
    }) + '\n'
    fs.writeFileSync(store.filePath, line, 'utf8')
    store.attachHostDescriber(async () => ['主机 deskMarker'])
    store.attachEnvironmentDescriber(async () => ['安装于 /home/toolMarker/client/config.toml'])
    store.attachSelfCheckDescriber(async () => ['检查失败 /Users/checkMarker/logs/config.toml'])
    const recovery = await store.feedbackReport()
    const custom = await store.captureFeedbackReport(200, 200_000, () => '打开失败 /Users/customMarker/notes.txt')
    for (const output of [recovery, custom.text]) {
      expect(output).not.toMatch(/(?:desk|work|notes|dir|file|tool|check|custom)Marker/)
      expect(output).toContain('打开失败')
    }
    expect(fs.readFileSync(store.filePath, 'utf8')).toBe(line)
  })

  it('shares known values with the self-check, protects values crossing field limits and leaves local logging independent', async () => {
    const store = createStore()
    const sensitive = 'crossMarkerLongOpaqueValue'
    const describe = vi.fn(() => ({ userHome: '/Users/tester', codexHome: '/Users/tester/.codex', secrets: [sensitive] }))
    store.attachFeedbackRedaction(describe)
    const selfCheck = vi.fn(async () => ['检查完成 ' + sensitive])
    store.attachSelfCheckDescriber(selfCheck)
    store.attachHostDescriber(async () => ['字'.repeat(8_180) + ' ' + sensitive])
    store.log('warn', '字'.repeat(68) + ' ' + sensitive, '字'.repeat(108) + ' ' + sensitive, '正常记录 ' + sensitive, {
      [sensitive]: '普通内容',
      nested: '字'.repeat(8_180) + ' ' + sensitive,
    })
    await store.idle()
    expect(describe).not.toHaveBeenCalled()
    const report = await store.feedbackReport()
    expect(describe).toHaveBeenCalledOnce()
    expect(selfCheck).toHaveBeenCalledWith([sensitive])
    expect(report).not.toContain('crossMarker')
    expect(report).toContain('正常记录')
  })

  it('protects unseparated values before clipping fresh and archived fields in previews and recovery reports', async () => {
    const store = createStore()
    const sensitive = 'edgeMarkerOpaqueValue'
    const context = { userHome: '/Users/tester', codexHome: '/Users/tester/.codex', secrets: [sensitive] }
    const clipped = (limit: number) => '字'.repeat(limit - 10) + sensitive
    const detail = { nested: [{ [clipped(8_192)]: clipped(8_192) }], attempts: 2 }
    store.attachFeedbackRedaction(() => context)
    writeArchive(store, 1, clipped(8_192))
    store.log('warn', clipped(80), clipped(120), clipped(8_192), detail)
    await store.idle()
    const originals = [store.filePath, store.filePath + '.1'].map((file) => fs.readFileSync(file, 'utf8'))
    const request = store.prepareFeedback()
    const preview = await request.capture(600, 2_000_000)
    const recovery = await store.feedbackReport()
    for (const text of [preview.text, recovery]) {
      expect(text.includes('edgeMarker')).toBe(false)
      expect(text).toContain('字'.repeat(8_000))
      expect(text).toContain('"attempts":2')
      expect(request.redactor.isClean(text)).toBe(true)
    }
    expect([store.filePath, store.filePath + '.1'].map((file) => fs.readFileSync(file, 'utf8'))).toEqual(originals)
    expect(detail.nested[0][clipped(8_192)]).toBe(clipped(8_192))
  })

  it('retains readable long installation errors in fresh and archived logs, previews and recovery exports', async () => {
    const store = createStore()
    const message = 'Cannot find the installation directory ' + 'disk space low '.repeat(600)
    writeArchive(store, 1, message.slice(0, 8193))
    const original = fs.readFileSync(store.filePath + '.1', 'utf8')
    store.log('error', 'install', 'failed', message, { reason: message })
    await store.idle()
    const entries = (await store.snapshot()).entries
    expect(entries).toHaveLength(2)
    for (const entry of entries) {
      expect(entry.message.startsWith(message.slice(0, 200))).toBe(true)
      expect(entry.message.length).toBeLessThanOrEqual(8192)
    }
    expect(String(entries.find((row) => row.source === 'install')?.detail?.reason).startsWith(message.slice(0, 200))).toBe(true)
    const preview = await store.prepareFeedback().capture(600, 2_000_000)
    for (const text of [preview.text, await store.feedbackReport()]) {
      expect(text.match(/Cannot find the installation directory/g)).toHaveLength(3)
    }
    expect(fs.readFileSync(store.filePath + '.1', 'utf8')).toBe(original)
  })

  it('preserves diagnostic reasons in long plain, HTML and JSON lines across the 8192-character boundary', async () => {
    const store = createStore()
    const padding = 'disk space low, '.repeat(600)
    const examples = [
      ['19.0.1 missing file log.txt, ' + padding, '19.0.1 missing file log.txt, disk space low, '],
      ['missing: react@19.0.1, vite@8.0.3, ' + padding, 'missing: react@19.0.1, vite@8.0.3, disk space low, '],
      ['<html><body>Gateway unavailable, ' + padding + '</body></html>', 'Gateway unavailable, disk space low, '],
      [JSON.stringify({ padding, message: 'Cannot unpack package, password=privateFixture', other: 'unneeded' }), 'Cannot unpack package'],
    ]
    for (const [message] of examples) store.log('warn', 'install', 'failed', message)
    const archive = examples.map(([message]) => JSON.stringify({
      id: 'archived', timestamp: '2026-12-27T00:00:00Z', level: 'warn', source: 'install', event: 'failed', message, detail: null,
    })).join('\n')
    fs.writeFileSync(store.filePath + '.1', archive)
    const snapshot = await store.snapshot()
    const report = await store.feedbackReport()
    for (const [, reason] of examples) {
      expect(snapshot.entries.filter((entry) => entry.message.includes(reason)), reason).toHaveLength(2)
      expect(report.split(reason).length, reason).toBe(3)
    }
    expect(snapshot.entries.every((entry) => entry.message.length <= 8_192)).toBe(true)
    expect(report.includes('privateFixture')).toBe(false)
    expect(fs.readFileSync(store.filePath + '.1', 'utf8') === archive).toBe(true)
  })

  const dependencies = '依赖清单' + '字'.repeat(8_240)
  function paddedResponse(length: number, first: boolean): string {
    const failure = { message: '安装失败', error: { code: 'ENOSPC', message: '磁盘空间不足' } }
    const response = first ? { padding: '', ...failure } : { ...failure, padding: '' }
    response.padding = '字'.repeat(length - JSON.stringify(response).length)
    return JSON.stringify(response)
  }

  it.each([
    ['trailing padding at 8192', paddedResponse(8192, false)],
    ['trailing padding at 8193', paddedResponse(8193, false)],
    ['leading padding at 8192', paddedResponse(8192, true)],
    ['leading padding at 8193', paddedResponse(8193, true)],
    ['a long inner message', JSON.stringify({ message: '安装失败，磁盘空间不足', error: { code: 'ENOSPC', message: dependencies } })],
    ['a long outer message', JSON.stringify({ message: dependencies, error: { code: 'ENOSPC', message: '磁盘空间不足' } })],
  ])('retains the specific code and cause from an installer response with %s', async (_, message) => {
    const store = createStore()
    const archive = JSON.stringify({
      id: 'old', timestamp: '2026-12-27T00:00:00Z', level: 'error', source: 'install', event: 'failed', message, detail: null,
    })
    fs.writeFileSync(store.filePath + '.1', archive)
    store.log('error', 'install', 'failed', message)
    const request = store.prepareFeedback()
    const { entries } = await request.snapshot()
    expect(entries).toHaveLength(2)
    for (const row of entries) {
      expect(row.message.length).toBeLessThanOrEqual(8192)
      if (message.length === 8192) expect(row.message === message).toBe(true)
      expect(row.message).toContain('ENOSPC')
      expect(row.message).toContain('磁盘空间不足')
    }
    const { redactor } = request
    const listed = presentLogEntries(entries, redactor)
    expect(listed.every((row) => row.message.length <= 301)).toBe(true)
    const exported = buildLogExport(entries, redactor)
    expect(exported.split('\n').every((line) => line.length <= 601)).toBe(true)
    for (const text of [
      (await request.capture(600, 2_000_000)).text,
      await store.feedbackReport(),
      JSON.stringify(listed),
      exported,
      (await store.captureFeedbackReport(600, 200_000, (row) => describeBundleLogEntry(row, redactor))).text,
    ]) {
      expect(text.match(/ENOSPC/g)).toHaveLength(2)
      expect(text.match(/磁盘空间不足/g)).toHaveLength(2)
    }
    expect(fs.readFileSync(store.filePath, 'utf8')).toMatch(/ENOSPC.*磁盘空间不足/)
    expect(fs.readFileSync(store.filePath + '.1', 'utf8')).toBe(archive)
  })

  const long = (length: number) => '字'.repeat(length)
  it.each([
    ['both layers overflowing the file', { message: `安装失败。${long(8200)}`, error: { code: 'ENOSPC', message: `磁盘空间不足。${long(8300)}` } }],
    ['both layers overflowing the file, inner first', { error: { code: 'ENOSPC', message: `磁盘空间不足。${long(8300)}` }, message: `安装失败。${long(8200)}` }],
    ['both layers overflowing only the list', { error: { code: 'ENOSPC', message: `磁盘空间不足。${long(710)}` }, message: `安装失败。${long(610)}` }],
    ['a plain English outer layer', { message: `安装失败 npm warn ${'deprecated package is not supported '.repeat(300)}`, error: { code: 'ENOSPC', message: `磁盘空间不足。${long(8200)}` } }],
    ['the reason only in the summary', { message: '安装失败', error: { code: 'ENOSPC', summary: '磁盘空间不足', detail: long(650) } }],
  ])('keeps the code and the beginning of both layers with %s', async (_, response) => {
    const message = JSON.stringify(response)
    const store = createStore()
    fs.writeFileSync(store.filePath + '.1', JSON.stringify({
      id: 'old', timestamp: '2026-12-27T00:00:00Z', level: 'error', source: 'install', event: 'failed', message, detail: null,
    }))
    store.log('error', 'install', 'failed', message)
    const request = store.prepareFeedback()
    const { entries } = await request.snapshot()
    expect(entries.every((row) => row.message.length <= 8192)).toBe(true)
    const { redactor } = request
    const listed = presentLogEntries(entries, redactor)
    expect(listed.every((row) => row.message.length <= 301)).toBe(true)
    const texts = {
      file: `${fs.readFileSync(store.filePath, 'utf8')}${fs.readFileSync(store.filePath + '.1', 'utf8')}`,
      captured: (await request.capture(600, 2_000_000)).text,
      classic: await store.feedbackReport(),
      list: JSON.stringify(listed),
      exported: buildLogExport(entries, redactor),
      bundle: (await store.captureFeedbackReport(600, 200_000, (row) => describeBundleLogEntry(row, redactor))).text,
    }
    for (const [name, text] of Object.entries(texts)) {
      for (const kept of ['ENOSPC', '安装失败', '磁盘空间不足']) expect(text.split(kept).length, `${name} ${kept}`).toBe(3)
    }
  })

  it('protects a key cut in the middle of a message once it becomes known', async () => {
    const secret = 'markerKey。keep-this-private'
    const store = createStore()
    store.log('error', 'install', 'failed', JSON.stringify({
      message: `安装失败${long(100)}${secret}${long(8300)}`, error: { code: 'ENOSPC', message: `磁盘空间不足${long(8200)}` },
    }))
    await store.prepareFeedback().snapshot()
    const { message } = JSON.parse(fs.readFileSync(store.filePath, 'utf8').trim()) as RuntimeLogEntry
    expect(message).toMatch(/安装失败.*\[TRUNCATED\] 磁盘空间不足/)
    expect(message).not.toContain('keep-this-private')
    const redactor = redaction.createBundleRedactor({ userHome: '/Users/tester', codexHome: '/Users/tester/.codex', identityNames: [], secrets: [secret] })
    expect(redactor.text(message)).toMatch(/安装失败.*\[TRUNCATED\] 磁盘空间不足/)
    expect(redactor.text(message)).not.toContain('markerKey')
  })

  it('rechecks text assembled from separate installer fields before the list or export can clip it', () => {
    const redactor = redaction.createBundleRedactor({
      userHome: '/Users/tester', codexHome: '/Users/tester/.codex', identityNames: [], secrets: ['LMARK assembledFixture'],
    })
    const message = JSON.stringify({ padding: '字'.repeat(780), error: { code: 'LMARK', message: 'assembledFixture 磁盘空间不足' } })
    const entries: RuntimeLogEntry[] = [{
      id: 'old', timestamp: '2026-12-27T00:00:00Z', level: 'error', source: 'install', event: 'failed', message, detail: null,
    }]
    for (const text of [presentLogEntries(entries, redactor)[0].message, buildLogExport(entries, redactor)]) {
      expect(text).toContain('磁盘空间不足')
      expect(text).not.toMatch(/LMARK|assembledFixture/)
      expect(redactor.isClean(text)).toBe(true)
    }
  })

  it('does not replace the rest of a diagnostic with a code when there is no message field', () => {
    const message = JSON.stringify({ code: 'P010', reason: '文件夹不存在', padding: '字'.repeat(8500) })
    const raw = JSON.stringify({ id: 'old', timestamp: '2026-12-27T00:00:00Z', level: 'warn', source: 'install', event: 'failed', message, detail: null })
    expect(summarizeRuntimeLogFile(raw).entries[0].message).toMatch(/P010.*文件夹不存在/)
  })

  it('protects the entire field with a memory-only context before a long log reaches disk', async () => {
    const store = createStore()
    const secret = 'cutMarker. tail words'
    const context = { userHome: '/Users/tester', codexHome: '/Users/tester/.codex', secrets: [secret] }
    const describe = vi.fn(() => context)
    const cached = vi.fn(() => context)
    store.attachFeedbackRedaction(describe, cached)
    store.log('info', 'install', 'start', '正在检查')
    expect(cached).not.toHaveBeenCalled()
    const long = (limit: number) => '字'.repeat(limit - 10) + secret
    const message = long(8_192)
    store.log('warn', long(80), long(120), message, { nested: [{ [message]: message }], error: new Error(message) })
    await store.idle()
    expect(describe).not.toHaveBeenCalled()
    expect(cached).toHaveBeenCalledOnce()
    const written = fs.readFileSync(store.filePath, 'utf8')
    expect(written.includes('cutMarker')).toBe(false)
    expect(written.includes('字'.repeat(8_000))).toBe(true)
  })

  it('rechecks both freshly persisted cuts and uncut archive fields after a cold list has populated the cache', async () => {
    const store = createStore()
    const secrets = ['cutMarker. ', 'cutMarker中', 'cutMarker。', 'cutMarker[文件]'].map((start) => start + 'remaining private fixture')
    const long = (limit: number, secret: string) => '字'.repeat(limit - 24) + secret
    for (const secret of secrets) {
      const message = long(8_192, secret)
      store.log('warn', long(80, secret), long(120, secret), message, { [message]: [message], attempts: 2 })
    }
    const archive = [...secrets.map((secret) => JSON.stringify({
      id: long(8_192, secret), timestamp: long(8_192, secret), level: 'warn', source: long(80, secret), event: long(120, secret),
      message: long(8_192, secret), detail: { nested: { [long(8_192, secret)]: long(8_192, secret) } },
    })), JSON.stringify({
      id: 'old', timestamp: '2026-12-27T00:00:00Z', level: 'warn', source: 'cutMarker.[TRUNCATED]', event: 'old',
      message: 'previous cutMarker.[TRUNCATED]', detail: { 'cutMarker中[TRUNCATED]': 'cutMarker。[TRUNCATED]' },
    })].join('\n')
    fs.writeFileSync(store.filePath + '.1', archive)
    await store.snapshot()
    const disk = fs.readFileSync(store.filePath, 'utf8')
    store.attachFeedbackRedaction(() => ({ userHome: '/Users/tester', codexHome: '/Users/tester/.codex', secrets }))
    const request = store.prepareFeedback(true)
    const listed = await store.snapshot(600, { redactor: request.redactor })
    const preview = await request.capture(600, 2_000_000)
    const recovery = await store.feedbackReport()
    for (const text of [JSON.stringify(listed), preview.text, recovery]) {
      expect(text.includes('cutMarker')).toBe(false)
      expect(text.includes('字'.repeat(8_000))).toBe(true)
      expect(text.includes('"attempts":2')).toBe(true)
    }
    expect(fs.readFileSync(store.filePath, 'utf8') === disk).toBe(true)
    expect(fs.readFileSync(store.filePath + '.1', 'utf8') === archive).toBe(true)
  })

  it('checks cleaned command output before persisting it and never promotes a rewritten source', async () => {
    const store = createStore()
    const context = { userHome: '/Users/tester', codexHome: '/Users/tester/.codex', secrets: ['cleanMarker. tail words'] }
    store.attachFeedbackRedaction(() => context, () => context)
    const source = JSON.stringify({ message: 'main', padding: 'x'.repeat(100) })
    const message = '安装失败 clean\0Marker. tail words ' + '字'.repeat(8_200)
    store.log('warn', source, 'failed', message)
    const [entry] = (await store.snapshot()).entries
    expect(entry.source).not.toBe('main')
    expect(fs.readFileSync(store.filePath, 'utf8').includes('cleanMarker')).toBe(false)
    expect(entry.message.startsWith('安装失败')).toBe(true)
  })

  it('never retains a partial opaque field at a log boundary with random inputs', () => {
    const suffix = fc.string({ unit: fc.constantFrom(...'aB89_-'), minLength: 12, maxLength: 32 })
    fc.assert(fc.property(suffix, fc.integer({ min: 3, max: 12 }), (value, left) => {
      const content = (limit: number) => '字'.repeat(limit - left) + 'ZqX' + value
      const summary = summarizeRuntimeLogFile(JSON.stringify({
        id: 'old', timestamp: '2026-12-27T00:00:00Z', level: 'warn', source: content(80),
        event: content(120), message: content(8_192), detail: { info: content(8_192) },
      }))
      expect(JSON.stringify(summary).includes('ZqX')).toBe(false)
      expect(summary.entries[0].message.length).toBeGreaterThan(8_000)
    }))
  })

  it('gives a formatter a protected copy before it can shorten any field', async () => {
    const store = createStore()
    const value = 'formatterMarkerWithoutShape'
    store.log('warn', 'chat', 'error', value, { raw: value })
    const original = (await store.snapshot()).entries[0]
    const report = await store.captureFeedbackReport(1, 200_000, (entry) => {
      expect(entry.source).toBe('chat')
      expect(JSON.stringify(entry)).not.toContain(value)
      return '错误 ' + entry.message.slice(0, 15)
    }, [value])
    expect(report.text).not.toContain('formatterMarker')
    expect(report.text).toContain('错误')
    expect(original.message).toBe(value)
    expect(original.detail).toEqual({ raw: value })
  })

  it('uses an existing export context and preserves the end of long, safe reports', async () => {
    const store = createStore()
    const describe = vi.fn((cachedOnly?: boolean) => {
      if (!cachedOnly) throw new Error('本轮已有配置，不应再次读取')
      return { userHome: '/Users/tester', codexHome: '/Users/tester/.codex', secrets: [] }
    })
    store.attachFeedbackRedaction(describe)
    for (let index = 0; index < 34; index += 1) store.log('info', 'app', 'step', '正常信息 '.repeat(1_300))
    store.log('info', 'app', 'step', '最后一条  longReportMarker')
    const report = await store.captureFeedbackReport(100, 300_000, (entry) => entry.message, ['longReportMarker'])
    expect(report.text.length).toBeGreaterThan(200_000)
    expect(report.text).toContain('最后一条')
    expect(report.text).not.toContain('longReportMarker')
  })

  it('does not suggest sending unfiltered files when feedback is too large', async () => {
    await expect(createStore().captureFeedbackReport(1, 20)).rejects.not.toThrow('直接发送')
  })

  it('redacts Windows home paths across casing, separators and JSON escaping', () => {
    const home = 'C:\\Users\\Peaker'
    const input = [
      'c:\\users\\peaker\\.codex\\config.toml',
      'C:/Users/Peaker/.claude/settings.json',
      'C:\\\\Users\\\\Peaker\\\\.gemini',
    ].join('\n')
    const redacted = redactHomeDirectory(input, home)

    expect(redacted.toLowerCase()).not.toContain('users')
    expect(redacted.match(/%USERPROFILE%/g)).toHaveLength(3)
  })

  // 设置客服反馈复查第 2 条：反馈页「复制这一条」复制的是列表里那一条，以前带着完整的个人文件夹（Windows 用户名）。
  it('redacts the home folder in each listed entry, in the message and anywhere in the detail', () => {
    const [entry] = redactRuntimeLogEntriesHome([{
      id: '1-1',
      timestamp: '2026-11-26T00:00:00.000Z',
      level: 'error',
      source: 'system',
      event: 'install.failed',
      message: '写入 C:\\Users\\Peaker\\.codex\\config.toml 失败',
      detail: { path: 'c:/users/peaker/.claude', attempts: 2, ok: false, missing: null, nested: { files: ['C:\\Users\\Peaker\\a.txt', 3] } },
    }], 'C:\\Users\\Peaker', 'win32')

    expect(entry).toEqual({
      id: '1-1',
      timestamp: '2026-11-26T00:00:00.000Z',
      level: 'error',
      source: 'system',
      event: 'install.failed',
      message: '写入 %USERPROFILE%\\.codex\\config.toml 失败',
      detail: { path: '%USERPROFILE%/.claude', attempts: 2, ok: false, missing: null, nested: { files: ['%USERPROFILE%\\a.txt', 3] } },
    })
  })

  it('redacts a macOS home folder and keeps an entry without detail as it was', () => {
    const entry: RuntimeLogEntry = { id: '1-2', timestamp: '2026-11-26T00:00:00.000Z', level: 'info', source: 'main', event: 'app.started', message: '启动于 /Users/alex/Applications', detail: null }
    expect(redactRuntimeLogEntriesHome([entry], '/Users/alex', 'darwin')).toEqual([{ ...entry, message: '启动于 %USERPROFILE%/Applications' }])
  })

  it('also removes the home directory from legacy metadata and dynamic detail names', () => {
    const location = '/Users/legacyMarker/.codex/config.toml'
    const original: RuntimeLogEntry = {
      id: location, timestamp: location, level: 'warn', source: location, event: location,
      message: '打开失败', detail: { nested: { [location]: 1 } },
    }
    const [shown] = redactRuntimeLogEntriesHome([original], '/Users/legacyMarker', 'darwin')
    expect(JSON.stringify(shown)).not.toContain('legacyMarker')
    expect(shown.message).toBe('打开失败')
    expect(original.detail?.nested).toEqual({ [location]: 1 })
  })


  it('leaves no home folder in listed entries with random inputs', () => {
    const home = 'C:\\Users\\Peaker'
    const spelling = fc.constantFrom(home, 'c:\\users\\peaker', 'C:/Users/Peaker', 'C:\\\\Users\\\\Peaker')
    const filler = fc.string({ unit: 'binary', maxLength: 20 }).filter((text) => !/peaker/i.test(text))
    const withHome = fc.tuple(filler, spelling, filler).map((parts) => parts.join(''))
    const value = fc.oneof(withHome, fc.integer(), fc.boolean(), fc.constant(null), fc.array(withHome, { maxLength: 3 }), fc.dictionary(filler, withHome, { maxKeys: 3 }))
    fc.assert(fc.property(withHome, fc.dictionary(filler, value, { maxKeys: 4 }), (message, detail) => {
      const [entry] = redactRuntimeLogEntriesHome([{ id: '1-3', timestamp: '2026-11-26T00:00:00.000Z', level: 'warn', source: 'system', event: 'x', message, detail }], home, 'win32')
      expect(JSON.stringify(entry).toLowerCase()).not.toContain('peaker')
      expect(Object.keys(entry.detail ?? {})).toEqual(Object.keys(detail))
      for (const [key, original] of Object.entries(detail)) {
        if (typeof original !== 'string' && !Array.isArray(original) && (original === null || typeof original !== 'object')) expect(entry.detail?.[key]).toBe(original)
      }
    }), { numRuns: 300 })
  })

  it('resolves idle only after every queued entry has reached the file', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-runtime-log-'))
    temporaryDirectories.push(directory)
    const store = new RuntimeLogStore({ directory, appName: '星芒AI管理工具', appVersion: '1.0.0', packaged: false })
    store.log('error', 'main', 'app.unexpected-exit.relaunched', 'last words')
    await store.idle()
    expect(fs.readFileSync(store.filePath, 'utf8')).toContain('app.unexpected-exit.relaunched')
  })

  // #1335 第 3 条：will-quit 返回后进程就退了，排队的异步追加跑不完，退出那一拍写的几条以前常常落不了盘。
  describe('once the process is about to quit', () => {
    it('writes each entry to the file on the spot', async () => {
      const store = createStore()
      store.log('info', 'main', 'app.started', '启动')
      await store.idle()
      store.writeSynchronouslyFromNowOn()
      store.log('info', 'main', 'app.stopping', '应用主进程即将退出')
      store.exception('main', 'app.quit-cleanup.failed', new Error('step failed'), { step: 'routes' })
      // No await: the lines must already be in the file.
      const events = fs.readFileSync(store.filePath, 'utf8').trim().split('\n').map((line) => JSON.parse(line).event)
      expect(events).toEqual(['app.started', 'app.stopping', 'app.quit-cleanup.failed'])
    })

    it('queues behind a write still in flight instead of racing it for the same spot in the file', async () => {
      const store = createStore()
      store.log('info', 'main', 'window.closed', '窗口关了')
      store.writeSynchronouslyFromNowOn()
      store.log('info', 'main', 'app.stopping', '应用主进程即将退出')
      expect(fs.existsSync(store.filePath) ? fs.readFileSync(store.filePath, 'utf8') : '').not.toContain('app.stopping')
      await store.idle()
      store.log('info', 'main', 'after', '队列空了以后')
      const events = fs.readFileSync(store.filePath, 'utf8').trim().split('\n').map((line) => JSON.parse(line).event)
      expect(events).toEqual(['window.closed', 'app.stopping', 'after'])
    })

    it('rotates the file the same way the queued writes do', async () => {
      const store = createStore({ maxFileBytes: 520, archiveCount: 2 })
      store.writeSynchronouslyFromNowOn()
      for (let index = 0; index < 12; index += 1) {
        store.log('info', 'test', 'rotation', `entry-${index}-${'x'.repeat(70)}`)
      }
      expect(fs.statSync(store.filePath).size).toBeLessThanOrEqual(520)
      expect(fs.existsSync(`${store.filePath}.1`)).toBe(true)
      expect(fs.existsSync(`${store.filePath}.2`)).toBe(true)
      expect(fs.existsSync(`${store.filePath}.3`)).toBe(false)
      expect((await store.snapshot()).entries[0].message).toContain('entry-11-')
    })

    it('waits out a locked archive rename before returning from the final write', () => {
      const store = createStore({ maxFileBytes: 1, archiveCount: 1 })
      store.writeSynchronouslyFromNowOn()
      store.log('info', 'test', 'rotation', 'before')
      const rename = vi.spyOn(fs, 'renameSync').mockImplementationOnce(() => {
        throw Object.assign(new Error('busy'), { code: 'EPERM' })
      })
      vi.spyOn(Atomics, 'wait').mockReturnValue('timed-out')
      store.log('info', 'test', 'rotation', 'last')
      expect(rename).toHaveBeenCalledTimes(2)
      expect(fs.readFileSync(`${store.filePath}.1`, 'utf8')).toContain('before')
      expect(fs.readFileSync(store.filePath, 'utf8')).toContain('last')
    })

    it('still refuses a hard-linked log file and keeps the entry for the log page', async () => {
      const store = createStore()
      const victim = path.join(store.directory, 'victim.txt')
      fs.writeFileSync(victim, 'do-not-change', 'utf8')
      fs.linkSync(victim, store.filePath)
      store.writeSynchronouslyFromNowOn()
      store.log('error', 'test', 'unsafe-log', 'must not be appended')
      expect(fs.readFileSync(victim, 'utf8')).toBe('do-not-change')
      const snapshot = await store.snapshot()
      expect(snapshot.writeFailure?.lostEntries).toBe(1)
      expect(snapshot.entries.some((entry) => entry.event === 'unsafe-log')).toBe(true)
    })
  })

  it('adopts a pre-startup failure record so it reaches feedback and diagnostics', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-runtime-log-'))
    temporaryDirectories.push(directory)
    const startupLog = path.join(directory, 'startup-failure.log')
    recordStartupFailure(new Error('protocol registration exploded'), {
      phase: 'whenReady',
    }, { userDataDirectory: directory })
    // recordStartupFailure writes into <userData>/logs; the store reads its own
    // directory, which is that same logs directory in production.
    fs.renameSync(path.join(directory, 'logs', 'startup-failure.log'), startupLog)

    const store = new RuntimeLogStore({
      directory,
      appName: '星芒AI管理工具',
      appVersion: '1.0.0',
      packaged: false,
    })
    const snapshot = await store.snapshot()

    const adopted = snapshot.entries.find((entry) => entry.event === 'startup.failure.recovered')
    expect(adopted).toBeDefined()
    expect(JSON.stringify(adopted?.detail)).toContain('protocol registration exploded')
    // The feedback export is the other consumer support actually reads.
    expect(await store.feedbackReport()).toContain('protocol registration exploded')
    // Draining it prevents the same crash being re-reported on every launch.
    expect(fs.existsSync(startupLog)).toBe(false)
  })

  it('stamps the snapshot with this run so the feedback page can isolate it', async () => {
    const store = createStore()
    store.log('info', 'main', 'boot', '本次启动')
    const snapshot = await store.snapshot()

    expect(snapshot.currentProcessId).toBe(process.pid)
    expect(Date.parse(snapshot.startedAt)).not.toBeNaN()
    // The page pairs the pid carried in each entry id with this stamp; an entry
    // written by this run has to satisfy both halves of that comparison.
    const written = snapshot.entries.find((entry) => entry.message === '本次启动')
    expect(written?.id.endsWith(`:${process.pid}:1`)).toBe(true)
    expect(Date.parse(written?.timestamp ?? '')).toBeGreaterThanOrEqual(Date.parse(snapshot.startedAt))
  })

  it('persists UTF-8 JSONL and redacts secrets recursively', async () => {
    const store = createStore()
    store.log('error', 'ipc', 'config.save', 'Authorization: Bearer private-token sk-private-key', {
      provider: 'codex',
      apiKey: 'plain-private-key',
      nested: { access_token: 'nested-private-token', result: 'failed' },
    })

    const snapshot = await store.snapshot()
    const serialized = JSON.stringify(snapshot)
    expect(snapshot.entries).toHaveLength(1)
    expect(snapshot.entries[0]).toMatchObject({ level: 'error', source: 'ipc', event: 'config.save' })
    expect(serialized).not.toContain('private-token')
    expect(serialized).not.toContain('private-key')
    expect(serialized).toContain('[REDACTED]')
    expect(fs.readFileSync(store.filePath).subarray(0, 3)).not.toEqual(Buffer.from([0xef, 0xbb, 0xbf]))
  })

  it('rotates bounded files and reads the retained entries newest first', async () => {
    const store = createStore({ maxFileBytes: 520, archiveCount: 2 })
    for (let index = 0; index < 12; index += 1) {
      store.log('info', 'test', 'rotation', `entry-${index}-${'x'.repeat(70)}`)
    }

    const snapshot = await store.snapshot()
    expect(snapshot.entries[0].message).toContain('entry-11-')
    expect(snapshot.total).toBeGreaterThan(1)
    expect(fs.existsSync(`${store.filePath}.1`)).toBe(true)
    expect(fs.existsSync(`${store.filePath}.2`)).toBe(true)
  })

  it('retries only the blocked rotation step and appends each entry exactly once', async () => {
    const store = createStore({ maxFileBytes: 1, archiveCount: 2 })
    writeArchive(store, 1, 'oldest')
    store.log('info', 'test', 'rotation', 'before')
    await store.idle()
    const original = fs.promises.rename.bind(fs.promises)
    const rename = vi.spyOn(fs.promises, 'rename')
      .mockImplementationOnce(original)
      .mockRejectedValueOnce(Object.assign(new Error('busy'), { code: 'EBUSY' }))
    store.log('info', 'test', 'rotation', 'after')
    const snapshot = await store.snapshot()
    expect(snapshot.writeFailure).toBeUndefined()
    expect(snapshot.entries.map((entry) => entry.message)).toEqual(['after', 'before', 'oldest'])
    expect(rename.mock.calls.map(([from]) => from)).toEqual([`${store.filePath}.1`, store.filePath, store.filePath])
  })

  it.each(['source', 'destination'])('refuses to overwrite a changed rotation %s during backoff', async (changed) => {
    const store = createStore({ maxFileBytes: 1, archiveCount: 1 })
    store.log('info', 'test', 'rotation', 'before')
    await store.idle()
    const target = changed === 'source' ? store.filePath : `${store.filePath}.1`
    const rename = vi.spyOn(fs.promises, 'rename').mockImplementationOnce(async () => {
      if (changed === 'source') fs.renameSync(target, target + '.old')
      fs.writeFileSync(target, 'keep')
      throw Object.assign(new Error('busy'), { code: 'EPERM' })
    })
    store.log('info', 'test', 'rotation', 'after')
    expect((await store.snapshot()).writeFailure?.lostEntries).toBe(1)
    expect(rename).toHaveBeenCalledTimes(1)
    expect(fs.readFileSync(target, 'utf8')).toBe('keep')
  })

  it('builds a sanitized feedback report and clears all retained logs', async () => {
    const store = createStore()
    store.exception('main', 'failure', new Error('token=private-value'))

    const report = await store.feedbackReport()
    expect(report).toContain('星芒AI管理工具 反馈与诊断')
    expect(report).not.toContain('private-value')
    await store.clear()
    expect((await store.snapshot()).entries).toEqual([])
  })

  it('re-sanitizes legacy on-disk entries before either UI snapshots or feedback exports', async () => {
    const store = createStore()
    fs.writeFileSync(store.filePath, `${JSON.stringify({
      id: 'legacy-entry', timestamp: '2026-09-07T00:00:00.000Z', level: 'error', source: 'legacy', event: 'old-client',
      message: 'Authorization: Bearer legacy-private-value',
      detail: { apiKey: 'legacy-private-key', nested: { refresh_token: 'legacy-cookie' } },
      legacyPassword: 'legacy-extra-field-secret',
    })}\n`, 'utf8')
    const serialized = JSON.stringify(await store.snapshot())
    const report = await store.captureFeedbackReport()
    for (const secret of ['legacy-private-value', 'legacy-private-key', 'legacy-cookie', 'legacy-extra-field-secret']) {
      expect(serialized).not.toContain(secret)
      expect(report.text).not.toContain(secret)
    }
    expect(report.entries).toBe(1)
    expect(report.text).toContain('[REDACTED]')
  })

  it('half-hides email addresses on disk, in the UI snapshot and in the feedback report, old entries included', async () => {
    const store = createStore()
    fs.writeFileSync(store.filePath, `${JSON.stringify({
      id: 'legacy-entry', timestamp: '2026-09-07T00:00:00.000Z', level: 'warn', source: 'legacy', event: 'old-client',
      message: '旧日志里的 carol@legacy.example.com', detail: null,
    })}\n`, 'utf8')
    store.attachEnvironmentDescriber(async () => ['Git: user.email dave@example.org'])
    store.log('warn', 'account', 'login.failed', '登录 alice@qq.com 失败', { email: 'bob@example.com' })
    const snapshot = JSON.stringify(await store.snapshot())
    await store.idle()
    const onDisk = fs.readFileSync(store.filePath, 'utf8')
    const report = (await store.captureFeedbackReport()).text

    for (const text of [snapshot, report]) {
      for (const address of ['alice@qq.com', 'bob@example.com', 'carol@legacy.example.com']) expect(text).not.toContain(address)
      for (const masked of ['a***@qq.com', 'b***@example.com', 'c***@legacy.example.com']) expect(text).toContain(masked)
    }
    expect(onDisk).not.toContain('alice@qq.com')
    expect(onDisk).not.toContain('bob@example.com')
    expect(report).not.toContain('dave@example.org')
    expect(report).toContain('d***@example.org')
  })

  it('bounds nested or self-referential Error metadata instead of overflowing the stack', async () => {
    const store = createStore()
    const error = Object.assign(new Error('retry failed'), { credential: 'private-error-credential' }) as Error & { self?: Error }
    error.self = error
    expect(() => store.exception('main', 'cyclic-error', error)).not.toThrow()
    const report = await store.captureFeedbackReport()
    expect(report.text).toContain('retry failed')
    expect(report.text).toContain('[TRUNCATED]')
    expect(report.text).not.toContain('private-error-credential')
  })

  it('records the cause a translated error wraps, redacted like the rest of the entry', async () => {
    const store = createStore()
    const projectFolder = path.join(os.homedir(), 'project')
    const cause = new CommandRunnerError('命令执行失败（退出码 1）：open', {
      code: 'EXIT_NON_ZERO',
      executable: '/usr/bin/open',
      argv: ['-a', 'Terminal', '/private/var/folders/xm/T/launch.zsh'],
      exitCode: 1,
      signal: null,
      stdout: '',
      stderr: `LSOpenURLsWithRole() failed for ${projectFolder} with sk-private-cause-value`,
      outputBytes: 64,
      maxOutputBytes: 1024,
      durationMs: 4,
    })
    store.exception('ipc', 'cli:launch', new Error('未能打开 Claude Code：命令执行失败（退出码 1）：open', { cause }))

    const entry = (await store.snapshot()).entries[0]
    expect(entry.detail).toMatchObject({
      error: {
        message: '未能打开 Claude Code：命令执行失败（退出码 1）：open',
        cause: {
          name: 'CommandRunnerError',
          code: 'EXIT_NON_ZERO',
          executable: '/usr/bin/open',
          exitCode: 1,
          stderr: expect.stringContaining('LSOpenURLsWithRole() failed'),
        },
      },
    })
    expect(JSON.stringify(entry)).not.toContain('sk-private-cause-value')
    const report = await store.captureFeedbackReport()
    expect(report.text).toContain('LSOpenURLsWithRole() failed')
    expect(report.text).not.toContain(projectFolder)
  })

  it('bounds a cause chain that loops back on itself', async () => {
    const store = createStore()
    const error = new Error('loop')
    // Same shape `new Error(message, { cause })` gives the property: not enumerable.
    Object.defineProperty(error, 'cause', { value: error, writable: true, configurable: true, enumerable: false })
    expect(() => store.exception('main', 'cyclic-cause', error)).not.toThrow()

    const entry = (await store.snapshot()).entries[0]
    expect(entry.detail?.error).toMatchObject({
      message: 'loop',
      cause: { message: 'loop', cause: { message: 'loop', cause: { message: 'loop', cause: '[TRUNCATED]' } } },
    })
  })

  it('adds nothing to an error that wraps no cause', async () => {
    const store = createStore()
    store.exception('main', 'plain', Object.assign(new Error('resource busy'), { code: 'EBUSY' }))

    const entry = (await store.snapshot()).entries[0]
    expect(Object.keys(entry.detail?.error ?? {})).toEqual(['code', 'name', 'message', 'stack'])
  })

  it('puts the tool and configuration summary ahead of the log lines', async () => {
    const store = createStore()
    store.attachEnvironmentDescriber(async () => [
      'Claude Code: 已安装 2.1.277（应用托管）；配置：指向当前账号',
      'Codex CLI: 未安装；配置：未配置',
    ])
    store.log('info', 'fixture', 'entry', 'one log line')
    const report = await store.captureFeedbackReport()

    expect(report.text).toContain('工具与配置:')
    expect(report.text).toContain('Claude Code: 已安装 2.1.277（应用托管）；配置：指向当前账号')
    expect(report.text.indexOf('工具与配置:')).toBeLessThan(report.text.indexOf('运行日志:'))
  })

  it('redacts the home directory inside the tool summary too', async () => {
    const store = createStore()
    store.attachEnvironmentDescriber(async () => [`Grok CLI: 已安装，配置目录 ${os.homedir()}`])
    const report = await store.captureFeedbackReport()

    expect(report.text).not.toContain(os.homedir())
  })

  it('still produces a report when the environment read times out or throws', async () => {
    const stalled = createStore({ environmentTimeoutMs: 20 })
    stalled.attachEnvironmentDescriber(() => new Promise(() => undefined))
    const timedOut = await stalled.captureFeedbackReport()

    expect(timedOut.text).toContain('未能读取（读取超时）')
    expect(timedOut.text).toContain('运行日志:')

    const broken = createStore()
    broken.attachEnvironmentDescriber(async () => { throw new Error('系统服务还没起来') })
    const failed = await broken.captureFeedbackReport()

    expect(failed.text).toContain('工具与配置:')
    expect(failed.text).toContain('未能读取')
    expect(failed.text).not.toContain('系统服务还没起来')
  })

  it('omits the tool summary entirely when nothing is attached', async () => {
    const report = await createStore().captureFeedbackReport()

    expect(report.text).not.toContain('工具与配置:')
  })

  it('puts the self-check summary between the tool summary and the log lines', async () => {
    const store = createStore()
    store.attachEnvironmentDescriber(async () => ['Claude Code: 已安装 2.1.277（应用托管）；配置：指向当前账号'])
    store.attachSelfCheckDescriber(async () => [
      '检查时间: 2026-09-22T11:31:02.000Z',
      '磁盘空间: 正常，软件数据盘剩余空间充足',
    ])
    store.log('info', 'fixture', 'entry', 'one log line')
    const report = await store.captureFeedbackReport()

    expect(report.text).toContain('最近一次自检:')
    expect(report.text).toContain('磁盘空间: 正常，软件数据盘剩余空间充足')
    expect(report.text.indexOf('工具与配置:')).toBeLessThan(report.text.indexOf('最近一次自检:'))
    expect(report.text.indexOf('最近一次自检:')).toBeLessThan(report.text.indexOf('运行日志:'))
  })

  it('keeps the two summaries independent when one of them times out', async () => {
    const store = createStore({ environmentTimeoutMs: 20 })
    store.attachEnvironmentDescriber(() => new Promise(() => undefined))
    store.attachSelfCheckDescriber(async () => ['还没做过自检'])
    const report = await store.captureFeedbackReport()

    expect(report.text).toContain('未能读取（读取超时）')
    expect(report.text).toContain('还没做过自检')
  })

  it('redacts the home directory inside the self-check summary too', async () => {
    const store = createStore()
    store.attachSelfCheckDescriber(async () => [`磁盘空间: 正常，${os.homedir()} 所在盘剩余充足`])
    const report = await store.captureFeedbackReport()

    expect(report.text).toContain('最近一次自检:')
    expect(report.text).not.toContain(os.homedir())
  })

  it('leaves debug entries out of the feedback report but keeps them on disk', async () => {
    const store = createStore()
    store.log('info', 'account', 'login', 'login succeeded')
    for (let index = 0; index < 5; index += 1) store.log('debug', 'ipc', 'acceleration:get-state', `poll ${index}`)
    store.log('warn', 'config', 'write', 'config write retried')
    const report = await store.captureFeedbackReport(10)

    expect(report.text).toContain('login succeeded')
    expect(report.text).toContain('config write retried')
    expect(report.text).not.toContain('poll 0')
    expect(report.text).toContain('日志条数: 7（附最近 2 条，调试级 5 条未附）')
    expect(report.entries).toBe(7)
    const snapshot = await store.snapshot()
    expect(snapshot.entries.filter((entry) => entry.level === 'debug')).toHaveLength(5)
  })

  it('keeps the most recent non-debug entries even when debug noise came after them', async () => {
    const store = createStore()
    store.log('info', 'account', 'login', 'important early entry')
    for (let index = 0; index < 20; index += 1) store.log('debug', 'ipc', 'acceleration:get-state', `poll ${index}`)
    const report = await store.captureFeedbackReport(3)

    expect(report.text).toContain('important early entry')
  })

  it('still fills the report from older files when thousands of debug polls came after them', async () => {
    const store = createStore()
    writeArchive(store, 1, '轮转前的登录记录')
    fs.writeFileSync(store.filePath, Array.from({ length: 2_500 }, (_, index) => JSON.stringify({
      id: `poll-${index}`, timestamp: '2026-09-22T00:00:00.000Z', level: 'debug',
      source: 'ipc', event: 'account:get-notice', message: `poll ${index}`, detail: { durationMs: 12 },
    })).join('\n') + '\n', 'utf8')
    const report = await store.captureFeedbackReport(600)

    expect(report.text).toContain('轮转前的登录记录')
    expect(report.text).not.toContain('poll 0')
    expect(report.text).toContain('日志条数: 2501（附最近 1 条，调试级 2500 条未附）')
  })

  it('puts the runtime environment before tools and self-check, with home paths redacted', async () => {
    const store = createStore()
    store.attachHostDescriber(async () => [`系统 Node.js: 已安装 v22.12.0，位置 ${path.join(os.homedir(), 'node', 'node.exe')}`])
    store.attachEnvironmentDescriber(async () => ['Claude Code: 已安装 2.1.277（应用托管）；配置：指向当前账号'])
    store.attachSelfCheckDescriber(async () => ['还没做过自检'])
    const report = await store.captureFeedbackReport()

    expect(report.text).toContain('运行环境:')
    expect(report.text).not.toContain(os.homedir())
    expect(report.text.indexOf('运行环境:')).toBeLessThan(report.text.indexOf('工具与配置:'))
    expect(report.text.indexOf('工具与配置:')).toBeLessThan(report.text.indexOf('最近一次自检:'))
  })

  it('adds the local generation time right under the UTC one, for the same instant', async () => {
    const generatedAt = new Date('2026-11-09T06:05:03.456Z')
    const store = createStore({ now: () => generatedAt })
    const lines = (await store.captureFeedbackReport()).text.split('\n')
    const utcLine = lines.findIndex((line) => line.startsWith('生成时间: '))

    expect(lines[utcLine]).toBe('生成时间: 2026-11-09T06:05:03.456Z')
    expect(lines[utcLine + 1]).toBe(`生成时间（本机）：${formatFeedbackLocalTime(generatedAt)}`)
    const local = /^生成时间（本机）：(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2}) ([+-]\d{2}:\d{2})$/.exec(lines[utcLine + 1])
    expect(local).not.toBeNull()
    // Read back as ISO, the local wall clock plus its offset has to land on the same second.
    expect(Date.parse(`${local?.[1]}T${local?.[2]}${local?.[3]}`)).toBe(Date.parse('2026-11-09T06:05:03Z'))
  })

  it('puts only the numeric account id right under the app version', async () => {
    const store = createStore()
    store.attachAccountDescriber(() => ({ authenticated: true, userId: 10086 }))
    const report = await store.captureFeedbackReport()
    const lines = report.text.split('\n')

    expect(lines[lines.findIndex((line) => line.startsWith('应用版本:')) + 1]).toBe('账号 ID: 10086')
  })

  it('says not signed in, and leaves the line out when no id or no reader is available', async () => {
    const signedOut = createStore()
    signedOut.attachAccountDescriber(() => ({ authenticated: false, userId: null }))
    expect((await signedOut.captureFeedbackReport()).text).toContain('账号 ID: 未登录')

    const unreadable = createStore()
    unreadable.attachAccountDescriber(() => { throw new Error('not ready') })
    expect((await unreadable.captureFeedbackReport()).text).not.toContain('账号 ID')

    expect((await createStore().captureFeedbackReport()).text).not.toContain('账号 ID')
  })

  it('never invents an account id', () => {
    for (const userId of [0, -1, 1.5, Number.NaN, null, undefined]) {
      expect(buildFeedbackAccountLine({ authenticated: true, userId })).toBeNull()
    }
    expect(buildFeedbackAccountLine({ authenticated: true, userId: 7 })).toBe('账号 ID: 7')
  })

  it('labels the bundled Node so it is not mistaken for the system one', async () => {
    const report = await createStore().captureFeedbackReport()

    expect(report.text).toContain(`软件内置 Node: ${process.versions.node}`)
    expect(report.text).not.toMatch(/^Node\.js:/m)
    expect(report.text).not.toContain('运行环境:')
  })

  it('omits the self-check summary entirely when nothing is attached', async () => {
    const report = await createStore().captureFeedbackReport()

    expect(report.text).not.toContain('最近一次自检:')
  })

  it('drops the oldest log lines to fit the size budget and says how many it kept', async () => {
    const store = createStore()
    for (let index = 0; index < 40; index += 1) store.log('info', 'fixture', 'entry', `entry-${String(index).padStart(2, '0')} ${'x'.repeat(200)}`)
    const full = await store.captureFeedbackReport()
    const budget = full.text.length - 2_000
    const report = await store.captureFeedbackReport(600, budget)

    expect(report.text.length).toBeLessThanOrEqual(budget)
    expect(report.entries).toBe(40)
    const kept = Number(/只保留最近 (\d+) 条/.exec(report.text)?.[1])
    expect(kept).toBeGreaterThan(0)
    expect(kept).toBeLessThan(40)
    expect(report.text).toContain(`日志条数: 40（附最近 ${kept} 条）`)
    // The newest lines survive, the oldest go, and the survivors stay oldest-first.
    expect(report.text).toContain('entry-39')
    expect(report.text).not.toContain('entry-00')
    const survivors = [...report.text.matchAll(/entry-(\d{2})/g)].map((match) => Number(match[1]))
    expect(survivors).toHaveLength(kept)
    expect(survivors).toEqual([...survivors].sort((a, b) => a - b))
    expect(survivors.at(-1)).toBe(39)
  })

  it('leaves a report that already fits untouched', async () => {
    const store = createStore()
    store.log('info', 'fixture', 'entry', 'small entry')
    const unbounded = await store.captureFeedbackReport()
    const bounded = await store.captureFeedbackReport(600, unbounded.text.length)
    expect(bounded.text.replace(/生成时间.*/g, '')).toBe(unbounded.text.replace(/生成时间.*/g, ''))
    expect(bounded.text).not.toContain('日志已截断')
  })

  it('fails only when the part without logs is already over budget, and says what to do instead', async () => {
    const store = createStore()
    store.log('info', 'fixture', 'entry', 'small entry')
    await expect(store.captureFeedbackReport(600, 50)).rejects.toThrow('打开日志文件夹')
  })

  it('captures report text and its count together, independently of later appends or clears', async () => {
    const store = createStore()
    store.log('info', 'fixture', 'first', 'first fixed entry')
    const capture = await store.captureFeedbackReport()
    store.log('info', 'fixture', 'second', 'later appended entry')
    await store.clear()
    expect(capture.entries).toBe(1)
    expect(capture.text).toContain('日志条数: 1')
    expect(capture.text).toContain('first fixed entry')
    expect(capture.text).not.toContain('later appended entry')
    expect((await store.snapshot()).total).toBe(0)
  })

  it('keeps structured command metadata needed to diagnose process failures', async () => {
    const store = createStore()
    const error = Object.assign(new Error('无法启动命令：npm'), {
      code: 'SPAWN_FAILED',
      executable: 'D:\\nodejs\\npm',
      argv: ['install', '--global', '@google/gemini-cli@latest'],
      stderr: 'token=private-value',
      durationMs: 3,
    })
    store.exception('maintenance', 'cli.install.failed', error, { provider: 'gemini' })

    const entry = (await store.snapshot()).entries[0]
    expect(entry.detail).toMatchObject({
      provider: 'gemini',
      error: {
        code: 'SPAWN_FAILED',
        executable: 'D:\\nodejs\\npm',
        argv: ['install', '--global', '@google/gemini-cli@latest'],
        stderr: 'token=[REDACTED]',
        durationMs: 3,
      },
    })
  })

  it('refuses to append to a hard-linked log file and keeps the log page readable', async () => {
    const store = createStore()
    const victim = path.join(store.directory, 'victim.txt')
    fs.writeFileSync(victim, 'do-not-change', 'utf8')
    fs.linkSync(victim, store.filePath)

    store.log('error', 'test', 'unsafe-log', 'must not be appended')
    const snapshot = await store.snapshot()
    expect(snapshot.entries.some((entry) => entry.level === 'warn' && entry.event === 'read-failed')).toBe(true)
    expect(JSON.stringify(snapshot)).not.toContain('do-not-change')
    expect(fs.readFileSync(victim, 'utf8')).toBe('do-not-change')
  })

  it('parses each rotated archive once and only re-reads the file that grew', async () => {
    // 文件上限放大，免得这条用例里的追加又触发一次轮转。
    const store = createStore({ maxFileBytes: 64 * 1024, archiveCount: 2 })
    writeArchive(store, 1, '较新的归档')
    writeArchive(store, 2, '最早的归档')
    store.log('info', 'test', 'active', '当前文件的一条')
    const first = await store.snapshot()
    expect(first.total).toBe(3)

    const opened = trackLogFileReads()
    await store.snapshot()
    // 三个文件都没变，全部命中缓存。
    expect(opened).toEqual([])

    store.log('info', 'test', 'appended', '新的一条')
    const grown = await store.snapshot()
    // 只有正在追加的那个文件变了，归档仍然不读。
    expect(opened).toEqual(['runtime.jsonl'])
    expect(grown.total).toBe(4)
    expect(grown.entries[0].message).toBe('新的一条')
  })

  it('re-reads an archive once its size and mtime change', async () => {
    const store = createStore({ maxFileBytes: 520, archiveCount: 2 })
    await fillRotatedLog(store, 12)

    const archive = `${store.filePath}.1`
    fs.writeFileSync(archive, `${JSON.stringify({
      id: 'replaced-archive', timestamp: '2026-09-22T00:00:00.000Z', level: 'error',
      source: 'replaced', event: 'swapped', message: '换过的归档', detail: null,
    })}\n`, 'utf8')

    const opened = trackLogFileReads()
    const snapshot = await store.snapshot()

    expect(opened).toContain('runtime.jsonl.1')
    expect(snapshot.entries.some((entry) => entry.message === '换过的归档')).toBe(true)
    expect(snapshot.sources).toContain('replaced')
  })

  it('returns exactly what an unwarmed store would return', async () => {
    const store = createStore({ maxFileBytes: 520, archiveCount: 2 })
    await fillRotatedLog(store, 24)
    const warmed = await store.snapshot()

    const cold = new RuntimeLogStore({
      directory: store.directory,
      appName: '星芒AI管理工具',
      appVersion: '1.0.0',
      packaged: false,
      maxFileBytes: 520,
      archiveCount: 2,
    })
    const fresh = await cold.snapshot()

    expect(warmed.entries).toEqual(fresh.entries)
    expect(warmed.total).toBe(fresh.total)
    expect(warmed.counts).toEqual(fresh.counts)
    expect(warmed.sources).toEqual(fresh.sources)
    expect(warmed.sizeBytes).toBe(fresh.sizeBytes)
    expect(warmed.truncated).toBe(fresh.truncated)
  })

  it('drops the cache when the log is cleared so a rebuilt file is read again', async () => {
    const store = createStore({ maxFileBytes: 520, archiveCount: 2 })
    await fillRotatedLog(store, 12)
    await store.clear()
    expect((await store.snapshot()).total).toBe(0)

    store.log('info', 'after-clear', 'entry', '清空之后的一条')
    const snapshot = await store.snapshot()

    expect(snapshot.total).toBe(1)
    expect(snapshot.entries[0].message).toBe('清空之后的一条')
    expect(snapshot.counts.info).toBe(1)
  })

  it('truncates an oversized detail instead of instantly rotating the file', async () => {
    const store = createStore()
    store.log('info', 'test', 'oversized', 'huge detail', Object.fromEntries(
      Array.from({ length: 64 }, (_, index) => [`key${index}`, 'y'.repeat(8_000)]),
    ))

    const snapshot = await store.snapshot()
    expect(snapshot.entries).toHaveLength(1)
    expect(snapshot.entries[0].detail).toEqual({ truncated: '[TRUNCATED: detail too large]' })
    expect(snapshot.sizeBytes).toBeLessThan(256 * 1024)
  })

  it.runIf(canCreateSymbolicLink)('keeps entries it could not write, says why, and puts them in the feedback report', async () => {
    // 软件数据文件夹被「搬家」：日志目录经过一级链接，写入校验（I8）拒绝它。
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-runtime-log-moved-'))
    temporaryDirectories.push(root)
    const moved = path.join(root, 'moved')
    fs.mkdirSync(moved)
    const linked = path.join(root, 'linked')
    fs.symlinkSync(moved, linked)
    const store = new RuntimeLogStore({ directory: path.join(linked, 'logs'), appName: '星芒AI管理工具', appVersion: '1.0.0', packaged: false })

    store.log('info', 'main', 'first', '第一条')
    store.log('error', 'main', 'second', '第二条')
    const snapshot = await store.snapshot()

    expect(snapshot.entries.map((entry) => entry.message)).toEqual(['第二条', '第一条'])
    expect(snapshot.total).toBe(2)
    expect(snapshot.counts).toMatchObject({ info: 1, error: 1 })
    expect(snapshot.writeFailure).toMatchObject({ reason: '日志所在的文件夹已被移动到其他位置', lostEntries: 2 })
    // 链接背后的真实目录里一个字节都没写。
    expect(fs.readdirSync(moved)).toEqual([])

    const report = await store.feedbackReport()
    expect(report).toContain('日志写入失败: 本次启动有 2 条没写进日志文件（日志所在的文件夹已被移动到其他位置')
    expect(report).toContain('第一条')
    expect(report).toContain('第二条')

    await store.clear().catch(() => undefined)
    const cleared = await store.snapshot()
    expect(cleared.writeFailure).toBeUndefined()
    expect(cleared.total).toBe(0)
  })

  it.runIf(canCreateSymbolicLink)('bounds the entries it keeps in memory but still counts every lost one', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-runtime-log-moved-'))
    temporaryDirectories.push(root)
    fs.mkdirSync(path.join(root, 'moved'))
    fs.symlinkSync(path.join(root, 'moved'), path.join(root, 'linked'))
    const store = new RuntimeLogStore({ directory: path.join(root, 'linked', 'logs'), appName: '星芒AI管理工具', appVersion: '1.0.0', packaged: false })

    for (let index = 0; index < 250; index += 1) store.log('info', 'main', 'entry', `entry-${index}`)
    const snapshot = await store.snapshot()

    expect(snapshot.writeFailure?.lostEntries).toBe(250)
    expect(snapshot.total).toBe(200)
    expect(snapshot.entries[0].message).toBe('entry-249')
    expect(snapshot.entries.at(-1)?.message).toBe('entry-50')
  })

  it('leaves the snapshot without a write failure while writes succeed', async () => {
    const store = createStore()
    store.log('info', 'main', 'ok', '正常')
    const snapshot = await store.snapshot()
    expect(snapshot.writeFailure).toBeUndefined()
    expect(await store.feedbackReport()).not.toContain('日志写入失败')
  })

  it('names the common write failures in plain words', () => {
    expect(describeRuntimeLogWriteFailure(new Error('运行日志目录不能经过符号链接或目录联接')))
      .toBe('日志所在的文件夹已被移动到其他位置')
    expect(describeRuntimeLogWriteFailure(Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' })))
      .toBe('磁盘已满')
    expect(describeRuntimeLogWriteFailure(Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' })))
      .toBe('无权写入日志文件夹')
    expect(describeRuntimeLogWriteFailure(Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' })))
      .toBe('日志文件已被其他程序占用')
    expect(describeRuntimeLogWriteFailure(new Error('something else'))).toBe('写入日志文件时出错')
  })
})

describe('formatFeedbackLocalTime', () => {
  it('writes the wall clock and offset of the given zone, rolling the date where needed', () => {
    const at = new Date('2026-11-09T06:05:03.456Z')
    expect(formatFeedbackLocalTime(at, 480)).toBe('2026-11-09 14:05:03 +08:00')
    expect(formatFeedbackLocalTime(at, -300)).toBe('2026-11-09 01:05:03 -05:00')
    expect(formatFeedbackLocalTime(at, 0)).toBe('2026-11-09 06:05:03 +00:00')
    expect(formatFeedbackLocalTime(new Date('2026-11-09T20:30:00Z'), 345)).toBe('2026-11-10 02:15:00 +05:45')
    expect(formatFeedbackLocalTime(new Date('2026-11-09T02:00:00Z'), -210)).toBe('2026-11-08 22:30:00 -03:30')
    expect(formatFeedbackLocalTime(new Date('2026-12-31T16:00:00Z'), 480)).toBe('2027-01-01 00:00:00 +08:00')
  })

  it('follows the machine clock when no offset is given', () => {
    const at = new Date('2026-07-01T12:34:56Z')
    expect(formatFeedbackLocalTime(at)).toBe(formatFeedbackLocalTime(at, -at.getTimezoneOffset()))
  })
})
