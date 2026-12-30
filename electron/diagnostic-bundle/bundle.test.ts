import { inflateRawSync } from 'node:zlib'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import type { DiagnosticsReport } from '../diagnostics'
import type { RuntimeLogEntry } from '../runtime-log'
import { apiSiteAppReleaseDownloadUrl, appReleaseDownloadUrl } from '../app-download-page'
import { buildDiagnosticBundle, diagnosticBundleFileName, type BundleHealthItem, type DiagnosticBundleSources } from './bundle'
import { createBundleRedactor, type BundleRedactionContext } from './redactor'
import { buildZip } from './zip'

const relayKey = 'sk-test-0123456789abcdefABCDEF'
const deepSeekKey = 'ds-customer-key-7f3a9c'
const prompt = '帮我写一封给客户的催款信'
const imageBase64 = Buffer.from('fake png pixels '.repeat(20)).toString('base64')
const now = new Date('2026-12-26T11:30:05.123Z')

const windowsContext: BundleRedactionContext = {
  userHome: 'C:\\Users\\Alice Zhang',
  codexHome: 'C:\\Users\\Alice Zhang\\.codex',
  identityNames: ['Alice Zhang', 'ALICE-DESKTOP'],
  secrets: [relayKey, deepSeekKey],
}

function readZip(content: Buffer): Map<string, string> {
  const files = new Map<string, string>()
  let offset = 0
  while (content.readUInt32LE(offset) === 0x04034b50) {
    const size = content.readUInt32LE(offset + 18)
    const nameLength = content.readUInt16LE(offset + 26)
    const start = offset + 30 + nameLength
    files.set(content.toString('ascii', offset + 30, start), inflateRawSync(content.subarray(start, start + size)).toString('utf8'))
    offset = start + size
  }
  return files
}

function entry(overrides: Partial<RuntimeLogEntry>): RuntimeLogEntry {
  return { id: '1', timestamp: '2026-12-26T11:00:00.000Z', level: 'error', source: 'install', event: 'install.failed', message: '安装失败', detail: null, ...overrides }
}

const poison = [
  `Authorization: Bearer ${relayKey}`,
  `key ${deepSeekKey}`,
  'C:\\Users\\Alice Zhang\\Documents\\报价\\a.txt',
  '"C:\\\\Users\\\\Alice Zhang\\\\Documents\\\\b.txt"',
  'file:///C:/Users/Alice%20Zhang/c.png',
  'C:\\Users\\ALICEZ~1\\AppData\\Local\\Temp\\d.log',
  'ALICE-DESKTOP\\Alice Zhang',
  'https://cos.example.com/a.zip?q-sign-algorithm=sha1&q-signature=deadbeefdeadbeef',
  'q-sign-time=1700000000;1700003600&q-signature=deadbeefdeadbeef X-Amz-Signature=cafebabecafebabe',
  'app_secret=feishuSecretValue12345 "tenant_access_token":"t-g1044abcdefghijklmnopqrstuvwxyz"',
  'bot_token=wechatBotToken998877',
  `data:image/png;base64,${imageBase64}`,
  'alice.zhang@example.com',
].join(' | ')

const forbidden = [
  relayKey, deepSeekKey, 'Alice', 'ALICE', 'deadbeef', 'cafebabe', 'feishuSecretValue', 'g1044abcdef', 'wechatBotToken',
  imageBase64.slice(0, 40), prompt, 'alice.zhang',
]

function poisonedReport(): DiagnosticsReport {
  return {
    version: 1,
    generatedAt: now.toISOString(),
    durationMs: 10,
    counts: { pass: 0, warn: 1, fail: 0, error: 0 },
    items: [{ code: 'DISK_SPACE', title: '磁盘空间', state: 'warn', summary: poison, details: { path: poison, apiKey: 'plain-value', free: 3 }, durationMs: 3 }],
  }
}

function poisonedHealth(): Promise<readonly BundleHealthItem[]> {
  return Promise.resolve([{ id: `req-${prompt}`, state: poison, code: poison, version: poison, at: poison, count: 2 }, { id: 'request-12345678-abcdefgh', state: 'timeout', code: 'ETIMEDOUT' }])
}

function sources(overrides: Partial<DiagnosticBundleSources> = {}): DiagnosticBundleSources {
  return {
    environment: async () => ({ appVersion: '1.0.0', site: 'xm', platform: 'win32', arch: 'x64', osRelease: '10.0.26100' }),
    diagnostics: async () => poisonedReport(),
    logs: async () => [
      entry({ message: poison, detail: { path: poison, code: 'EACCES', prompt, reason: prompt } }),
      entry({ source: 'chat', event: 'chat.failed', message: prompt, detail: { prompt, status: 500 } }),
      entry({ source: 'canvas', event: 'canvas.image.failed', message: `${prompt} ${poison}`, detail: { statusCode: 502 } }),
      entry({ source: 'brand-new-source', event: 'x.failed', message: prompt }),
      entry({ level: 'debug', message: 'debug only' }),
    ],
    billing: poisonedHealth, daemon: poisonedHealth, mcpRelay: poisonedHealth,
    eventLoop: poisonedHealth, canvasConfig: poisonedHealth, speechAndUpscale: poisonedHealth,
    ...overrides,
  }
}

describe('diagnostic bundle', () => {
  it.each([8192, 8193])('retains the code and cause following padding in a %i-character installer response inside the zip', async (length) => {
    const response = { padding: '', message: '安装失败', error: { code: 'ENOSPC', message: '磁盘空间不足' } }
    response.padding = '字'.repeat(length - JSON.stringify(response).length)
    const message = JSON.stringify(response)
    const logs = [entry({ message }), entry({ source: 'chat', message })]
    const redactor = createBundleRedactor(windowsContext)
    const bundle = await buildDiagnosticBundle(sources({ logs: async () => logs }), redactor, now)
    expect(bundle.missing).toEqual([])
    const log = readZip(bundle.content).get('01-xingmang-core/main-runtime.log')!
    expect(log.match(/ENOSPC/g)).toHaveLength(1)
    expect(log.match(/磁盘空间不足/g)).toHaveLength(1)
    expect(log).toContain('略去 ' + length + ' 字')
    expect(log.trimEnd().split('\n').every((line) => line.length <= 601)).toBe(true)
    expect(redactor.isClean(log)).toBe(true)
  })

  it('keeps the current download page and reason in the archived log after a package switch', async () => {
    const redactor = createBundleRedactor({ ...windowsContext, packageSite: 'xm' })
    const message = '下载失败 ' + apiSiteAppReleaseDownloadUrl + ' ENOTFOUND ' + appReleaseDownloadUrl
    const result = await buildDiagnosticBundle(sources({ logs: async () => [entry({ message })] }), redactor, now)
    expect(result.missing).toEqual([])
    const files = readZip(result.content)
    const log = files.get('01-xingmang-core/main-runtime.log')
    expect(log).toContain('ENOTFOUND')
    expect(log).toContain(appReleaseDownloadUrl.split('#')[0])
    expect([...files.values()].join('\n')).not.toContain('docs-sub.solov.cc')
  })

  it('keeps adjacent masked rows separate when the original quoted fields were incomplete', async () => {
    const redactor = createBundleRedactor(windowsContext)
    const messages = ['错误一 {\\"password\\":\\"fixtureMarker', '正常日志', '错误二 {\\"token\\":\\"fixtureMarker']
    const result = await buildDiagnosticBundle(sources({ logs: async () => messages.map((message) => entry({ message })) }), redactor, now)
    expect(result.missing).toEqual([])
    const log = readZip(result.content).get('01-xingmang-core/main-runtime.log')!
    expect(log).toContain('正常日志')
    expect(log).not.toContain('fixtureMarker')
    expect(log.match(/\[REDACTED\]/g)).toHaveLength(2)
    expect(redactor.text(log)).toContain('正常日志')
  })

  it('retains three normal messages and replaces only the unverifiable entry in the actual zip', async () => {
    const messages = ['第一条', '{"tokens":1200}', '{"tokens":{"input":900}}', '第二条', '未能核对',
      '{\\"password\\":\\"fixtureMarker', '-----BEGIN PRIVATE KEY----- fixtureMarker -----END PRIVATE KEY-----', '第三条']
    const redactor = createBundleRedactor(windowsContext)
    const result = await buildDiagnosticBundle(sources({ logs: async () => messages.map((message) => entry({ message })) }), {
      ...redactor, isClean: (value, fields) => !value.includes('未能核对') && redactor.isClean(value, fields),
    }, now)
    expect(result.missing).toEqual([])
    const log = readZip(result.content).get('01-xingmang-core/main-runtime.log')!
    expect(log.trimEnd().split('\n')).toHaveLength(messages.length)
    for (const message of ['第一条', '第二条', '第三条', '已隐去', '{"tokens":1200}', '{"tokens":{"input":900}}']) expect(log).toContain(message)
    expect(log).not.toMatch(/fixtureMarker|未能核对/)
  })

  it('preserves permitted log bodies in the archive when a source also names a user', async () => {
    const redactor = createBundleRedactor({ ...windowsContext, identityNames: ['install', 'window', 'main', 'chat'] })
    const logs = ['install', 'main', 'window', 'chat', 'canvas', 'unknown'].map((source, index) =>
      entry({ source, event: 'failed', message: '故障记录' + index + ' ' + source + ' ' + relayKey }))
    const bundle = await buildDiagnosticBundle(sources({ logs: async () => logs }), redactor, now)
    const text = readZip(bundle.content).get('01-xingmang-core/main-runtime.log')!
    expect(bundle.missing).toEqual([])
    expect(text.match(/故障记录\d/g)).toEqual(['故障记录0', '故障记录1', '故障记录2'])
    expect(text).not.toContain(relayKey)
    expect(text).not.toMatch(/故障记录\d (?:install|main|window)/)
    expect(text.match(/略去/g)).toHaveLength(3)
  })

  it('keeps the manifest, check schema and log levels independent of local identities', async () => {
    const identities = ['main', 'status', 'data', 'error', 'version', 'state', 'items', 'generatedAt', 'diagnostics', 'counts']
    const redactor = createBundleRedactor({ ...windowsContext, identityNames: identities })
    const report = poisonedReport()
    report.items[0].summary = '磁盘不足，电脑名 main'
    const bundle = await buildDiagnosticBundle(sources({
      diagnostics: async () => report,
      logs: async () => [entry({ message: '磁盘不足，电脑名 main' })],
    }), redactor, now)
    const files = readZip(bundle.content)
    expect(bundle.missing).toEqual([])
    const result = JSON.parse(files.get('01-xingmang-core/system-diagnostics.json')!)
    expect(result).toMatchObject({ status: 'ready', data: { version: 1, counts: { error: 0 }, items: [{ state: 'warn', summary: '磁盘不足，电脑名 [USER]' }] } })
    expect(files.get('01-xingmang-core/main-runtime.log')).toContain('ERROR install/install.failed 磁盘不足，电脑名 [USER]')
    expect(redactor.isClean('磁盘不足，电脑名 main')).toBe(false)
    expect(redactor.isClean(JSON.stringify({ status: 'main' }))).toBe(false)
  })

  it('leaks no key, prompt, media, signed URL or user name into any file (M06-T08)', async () => {
    const bundle = await buildDiagnosticBundle(sources(), createBundleRedactor(windowsContext), now)
    const files = readZip(bundle.content)
    expect([...files.keys()]).toEqual([
      'manifest.json',
      '01-xingmang-core/system-diagnostics.json', '01-xingmang-core/main-runtime.log', '01-xingmang-core/billing-reconcile-meta.json',
      '02-orca-daemon-mcp/daemon-lifecycle.json', '02-orca-daemon-mcp/mcp-relay-health.json', '02-orca-daemon-mcp/event-loop-stalls.json',
      '03-canvas-runtime/canvas-config-verdicts.json', '03-canvas-runtime/canvas-protocol-errors.log', '03-canvas-runtime/speech-and-upscale-health.json',
    ])
    for (const [name, content] of files) {
      for (const value of forbidden) expect(content.includes(value), `${name} contains ${value}`).toBe(false)
      expect(name.includes('Alice')).toBe(false)
    }
    expect(bundle.missing).toEqual([])
    for (const [name, content] of files) if (name.endsWith('.json')) expect(() => JSON.parse(content), name).not.toThrow()
  })

  it('keeps what support needs to read', async () => {
    const files = readZip((await buildDiagnosticBundle(sources(), createBundleRedactor(windowsContext), now)).content)
    const log = files.get('01-xingmang-core/main-runtime.log')!
    expect(log).toContain('ERROR install/install.failed')
    expect(log).toContain('"code":"EACCES"')
    expect(log).toContain('chat/chat.failed [略去 12 字] {"status":500}')
    expect(log).not.toContain('debug only')
    expect(files.get('03-canvas-runtime/canvas-protocol-errors.log')).toContain('"statusCode":502')
    expect(files.get('01-xingmang-core/billing-reconcile-meta.json')).toContain('"id": "abcdefgh"')
    const manifest = JSON.parse(files.get('manifest.json')!)
    expect(manifest).toMatchObject({ formatVersion: 1, environment: { appVersion: '1.0.0', site: 'xm', platform: 'win32' }, missing: [] })
    expect(manifest.hardExclusions).toContain('chat-content')
  })

  it('keeps the Linux distribution, session and tray summary', async () => {
    const files = readZip((await buildDiagnosticBundle(sources({
      environment: async () => ({ appVersion: '1.0.0', site: null, platform: 'linux', arch: 'x64', osRelease: '6.8.0', linux: { distribution: 'Ubuntu 24.04.1 LTS', session: 'wayland', trayAvailable: false } }),
    }), createBundleRedactor({ userHome: '/home/zhang', codexHome: '/home/zhang/.codex', identityNames: ['zhang'], secrets: [] }), now)).content)
    expect(JSON.parse(files.get('manifest.json')!).environment.linux).toEqual({ distribution: 'Ubuntu 24.04.1 LTS', session: 'wayland', trayAvailable: false })
  })

  it('says which parts are not connected or could not be read instead of failing the whole bundle', async () => {
    const bundle = await buildDiagnosticBundle({
      ...sources(),
      billing: undefined,
      diagnostics: async () => { throw new Error('C:\\Users\\Alice Zhang\\broken') },
    }, createBundleRedactor(windowsContext), now)
    const files = readZip(bundle.content)
    expect(JSON.parse(files.get('01-xingmang-core/billing-reconcile-meta.json')!)).toEqual({ status: 'not-connected' })
    expect(JSON.parse(files.get('01-xingmang-core/system-diagnostics.json')!)).toEqual({ status: 'failed' })
    expect(bundle.missing).toEqual(['01-xingmang-core/system-diagnostics.json'])
  })

  it('withholds a file rather than shipping one that still contains a known secret', async () => {
    const redactor = createBundleRedactor(windowsContext)
    const bundle = await buildDiagnosticBundle(sources(), { ...redactor, value: (value) => value, text: (value) => value }, now)
    const files = readZip(bundle.content)
    expect(files.get('01-xingmang-core/system-diagnostics.json')).toBe('{"status":"withheld"}\n')
    expect(files.get('01-xingmang-core/main-runtime.log')).toBe('withheld\n')
    expect(bundle.missing).toContain('01-xingmang-core/main-runtime.log')
  })

  it('names the file by UTC time only', () => {
    expect(diagnosticBundleFileName(now)).toBe('xingmang-diagnostics-20261226-113005Z.zip')
  })
})

describe('bundle redactor', () => {
  it('checks a cut-off masked field independently of the JSON container and its neighbours', () => {
    const redactor = createBundleRedactor(windowsContext)
    const masked = redactor.text('{\\"password\\":\\"fixtureMarker')
    expect(masked).toContain('[REDACTED]')
    expect(redactor.isClean(JSON.stringify([{ message: masked }, { message: '下一条' }]))).toBe(true)
    for (const other of ['{\\"password\\":\\"fixtureMarker', masked + 'suffix', '{\\"password\\":\\"[REDACTED]suffix',
      Buffer.from('pwd=fixtureMarker').toString('hex')]) {
      expect(redactor.isClean(JSON.stringify([{ message: masked }, { message: other }]))).toBe(false)
    }
  })

  it('hides non-ASCII and spaced user names in every spelling', () => {
    const redactor = createBundleRedactor({ userHome: 'C:\\Users\\张三', codexHome: 'D:\\codex', identityNames: ['张三', 'zhangsan-pc'], secrets: [] })
    const text = redactor.text(`C:\\Users\\张三\\a.txt D:\\张三的资料\\b.txt ${encodeURIComponent('张三')} ZHANGSAN-PC /home/张三/x`)
    expect(text).not.toMatch(/张三|zhangsan|%E5%BC%A0/i)
  })

  it('hides other people\'s folders and keeps API paths and relative paths readable', () => {
    const redactor = createBundleRedactor({ userHome: '/Users/li', codexHome: '/Users/li/.codex', identityNames: ['li'], secrets: [] })
    expect(redactor.text('open /Users/li/Desktop/a.txt')).toBe('open ~/…/[文件].txt')
    expect(redactor.text('open /Users/wang/My Files/a.txt')).toBe('open [ABSOLUTE_PATH]/[文件].txt')
    expect(redactor.text('E:\\work\\secret plan\\a.txt')).toBe('[ABSOLUTE_PATH]/[文件].txt')
    expect(redactor.text('\\\\nas\\share\\a.txt')).toBe('[ABSOLUTE_PATH]/[文件].txt')
    expect(redactor.text('POST /v1/messages 502')).toBe('POST /v1/messages 502')
    expect(redactor.text('dist/main.js, 12:30')).toBe('dist/main.js, 12:30')
  })

  const others = createBundleRedactor({ userHome: 'C:\\Users\\li', codexHome: 'C:\\Users\\li\\.codex', identityNames: ['li'], secrets: [] })

  it('hides someone else\'s name in file URLs, at the personal folder itself, percent-encoded and under other roots', () => {
    for (const input of [
      'file:///Users/wangwu/a.png', 'file:///Users/wangwu', 'file://localhost/home/wangwu/a.png', 'file:///C:/Users/wangwu/a.png', 'file://wangwu/share/a.png',
      'C:\\Users\\wangwu', '/Users/wangwu', '/home/wangwu 不存在', 'D:\\backup\\Users\\wangwu wangwu', '/Volumes/wangwu', '/media/wangwu/disk/a', '"C:\\\\Users\\\\wangwu"',
      'C%3A%5CUsers%5Cwangwu%5Ca.txt', '%2FUsers%2Fwangwu', 'file%3A%2F%2F%2FUsers%2Fwangwu%2Fa', 'C%253A%255CUsers%255Cwangwu',
      '/data/wangwu/a', '/srv/wangwu/a', '打开/data/wangwu/a', 'cwd=/projects/wangwu/a', '/mnt/c/Users/wangwu',
    ]) expect(others.text(input), input).not.toContain('wangwu')
    expect(others.text('C:\\Users\\wangwu D:\\wangwu\\b.txt')).not.toContain('wangwu')
  })

  it('keeps only file names the software chose itself', () => {
    expect(others.text('C:\\Users\\li\\.codex\\config.toml')).toBe('[CODEX_HOME]/config.toml')
    expect(others.text('C:\\Users\\li\\.claude\\projects\\离婚案\\a.jsonl')).toBe('~/.claude/…/[文件].jsonl')
    expect(others.text('%USERPROFILE%\\Desktop\\离婚 协议.docx 打不开')).toBe('%USERPROFILE%/…/[文件].docx 打不开')
    expect(others.text('D:\\合同 2026\\张总 报价.xlsx')).toBe('[ABSOLUTE_PATH]/[文件].xlsx')
    expect(others.text('C:\\Program Files\\nodejs\\node.exe 退出')).toBe('[ABSOLUTE_PATH]/node.exe 退出')
  })

  it('leaves slashes in ordinary sentences and web addresses alone', () => {
    for (const input of ['安装/修复/更新 三项', 'POST /api/token/ 401', 'https://example.com/v1/models', '1/2/3', 'and/or']) expect(others.text(input)).toBe(input)
  })

  it('never keeps a personal folder name wherever it is written, with random inputs', () => {
    const name = 'Qzxwv'
    const lead = fc.constantFrom('C:\\Users\\', 'c:/Users/', '/Users/', '/home/', 'file:///Users/', 'file:///C:/Users/', '/data/home/', 'C%3A%5CUsers%5C', '%2FUsers%2F', '\\\\nas\\Users\\', 'D:\\\\old\\\\Users\\\\')
    const before = fc.constantFrom('', ' ', '打开', '"', '(', '路径：', 'path=', 'a ', '\n')
    const after = fc.oneof(fc.constantFrom('', ' ', '"', '\\a.txt', '/b/c.png', '，失败', ')', '%5Cd', ' D:\\x', ' /tmp/y'), fc.string({ maxLength: 8 }))
    fc.assert(fc.property(before, lead, after, (head, start, tail) => {
      expect(others.text(`${head}${start}${name}${tail}`)).not.toContain(name)
    }), { numRuns: 2_000 })
  })

  it('looks for names again after the last pass has unwrapped the text', () => {
    // 随机输入在 macOS 上找到的一条：开头的控制字符被还原以后，紧跟着的名字才露出来。
    const redactor = createBundleRedactor(windowsContext)
    for (const lead of ['\b', '\n', '\t', '\r', '\f', '\\b', '\\n']) {
      const input = `${lead}Alice Zhang${windowsContext.userHome}`
      expect(redactor.text(input), JSON.stringify(lead)).not.toContain('Alice')
      expect(redactor.isClean(JSON.stringify(redactor.value({ input }))), JSON.stringify(lead)).toBe(true)
    }
  })

  it('never keeps a secret or the home folder, with random inputs', () => {
    const redactor = createBundleRedactor(windowsContext)
    const piece = fc.oneof(
      fc.string({ maxLength: 12 }),
      fc.constantFrom(relayKey, deepSeekKey, windowsContext.userHome, 'Alice Zhang', '\\', '"', "'", ' ', '=', 'token', ':', '\n', '/', 'C:\\', 'sk-', '&'),
    )
    fc.assert(fc.property(fc.array(piece, { maxLength: 10 }), (pieces) => {
      const input = pieces.join('')
      const output = redactor.text(input)
      expect(output.includes(relayKey)).toBe(false)
      expect(output.includes(deepSeekKey)).toBe(false)
      expect(redactor.isClean(JSON.stringify(redactor.value({ input })))).toBe(true)
    }), { numRuns: 500 })
  })

  it('removes the whole name when another folder only starts like the home or Codex folder', () => {
    const cases = [
      'C:\\Users\\lina\\a.txt', 'C:/Users/lina', 'C:\\\\Users\\\\lina\\\\Desktop', '打开C:\\Users\\lina\\a.txt', 'xC:\\Users\\lina\\a.txt',
      'C:\\Users\\li.QZXPC\\Desktop', 'C:\\Users\\li.QZXPC', 'C:\\Users\\li-qzxpc\\a', 'C:\\Users\\li_qzxpc', 'C:\\Users\\li~qzxpc', 'C:\\Users\\li qzxpc\\Desktop\\b.txt',
      'C:\\Users\\li\\.codex2qzxpc\\config.toml', '~lina/a.txt', '~li.QZXPC\\b',
    ]
    for (const text of cases) {
      const output = others.text(text)
      expect(output, text).not.toMatch(/na(?![a-z])|qzxpc/i)
      expect(others.isClean(JSON.stringify(output)), text).toBe(true)
    }
    const elsewhere = createBundleRedactor({ userHome: 'D:\\li', codexHome: 'E:\\tools\\codex', identityNames: ['li'], secrets: [] })
    expect(elsewhere.text('xD:\\lina\\a.txt E:\\tools\\codex2qzxpc')).not.toMatch(/na\\|qzxpc/)
    expect(others.isClean(JSON.stringify('~na\\Desktop'))).toBe(false)
    expect(others.isClean('[CODEX_HOME]2/config.toml')).toBe(false)
  })

  it('still names the customer\'s own folder at the end of a sentence', () => {
    expect(others.text('打不开 C:\\Users\\li.')).toBe('打不开 ~.')
    expect(others.text('C:\\Users\\li\\.codex\\config.toml')).toBe('[CODEX_HOME]/config.toml')
    expect(others.isClean(JSON.stringify('大约~5秒\n下一行'))).toBe(true)
  })

  it('never keeps what follows the home folder name in someone else\'s folder name, with random inputs', () => {
    const joiner = fc.constantFrom('', '.', '-', '_', '~', '..', '9')
    const lead = fc.constantFrom('C:\\Users\\li', 'c:/Users/li', 'C:\\\\Users\\\\li', 'file:///C:/Users/li', 'C%3A%5CUsers%5Cli', 'C:\\Users\\li\\.codex')
    const after = fc.oneof(fc.constantFrom('', ' ', '\\a.txt', '/b', '"', '，失败', '\n'), fc.string({ maxLength: 8 }))
    // 前面凑出 `%5`，跟盘符的 `C` 连成一个编码过的反斜杠，盘符就没了，那已经不是一条路径。
    const before = fc.string({ maxLength: 6 }).filter((head) => !/%(?:25)*5$/.test(head))
    fc.assert(fc.property(before, lead, joiner, after, (head, start, join, tail) => {
      const output = others.text(`${head}${start}${join}Qzxwv${tail}`)
      expect(output).not.toMatch(/qzxwv/i)
      expect(others.isClean(JSON.stringify({ output }))).toBe(true)
    }), { numRuns: 2_000 })
  })

  it('hides parameters outside http addresses and keeps the address and the status readable', () => {
    const value = 'Zq8xW2mN4pR7tY1u'
    expect(others.text(`GET /api/pay?sign=${value}&x=1 500`)).toBe('GET /api/pay?[REDACTED] 500')
    expect(others.text(`xingmang://callback?code=${value}&state=1`)).toBe('xingmang://callback?[REDACTED]')
    expect(others.text(`pages/x#ticket=${value}`)).toBe('pages/x#[REDACTED]')
    expect(others.text(`code=${value}&state=${value}`)).toBe('code=[REDACTED]&state=[REDACTED]')
    for (const input of ['code=EACCES status=500', '是否重试？a=1', 'exit code=1, retry=2']) expect(others.text(input)).toBe(input)
  })

  it('hides packed text that can be read again, whatever it says', () => {
    const packed = Buffer.from('请帮我写一封离婚协议').toString('base64')
    expect(others.text(`body ${packed} 502`)).toBe('body [REDACTED] 502')
    for (const input of ['request 3f2c9a1e-77b0-4d1c-9a55-0c1b2d3e4f5a', 'd41d8cd98f00b204e9800998ecf8427e5a5a5a5a', 'electron-winstaller-abcdefghijklmnop', `sha512-${createHash('sha512').update('a').digest('base64')}`]) {
      expect(others.text(input)).toBe(input)
    }
  })

  it('recognises a known secret or the customer\'s folder spelled with escapes, once and twice, in the text and in the last check', () => {
    const secret = 'customer/key&99-77'
    const escaped = 'customer\\/key\\u002699-77'
    const redactor = createBundleRedactor({ userHome: 'C:\\Users\\李小明', codexHome: 'C:\\Users\\李小明\\.codex', identityNames: ['李小明'], secrets: [secret] })
    for (const spelled of [escaped, 'C:\\\\Users\\\\\\u674e\\u5c0f\\u660e\\\\a.txt', '用户 \\u674e\\u5c0f\\u660e 登录']) {
      for (const text of [spelled, JSON.stringify(spelled)]) {
        const shown = redactor.text(`前面 ${text} 后面`)
        expect(shown, text).not.toMatch(/99-77|u674e|李小明/)
        expect(shown, text).toContain('前面')
        expect(redactor.isClean(JSON.stringify({ shown })), text).toBe(true)
      }
    }
    expect(redactor.isClean(escaped)).toBe(false)
    expect(redactor.isClean(JSON.stringify({ line: escaped }))).toBe(false)
    expect(redactor.isClean(JSON.stringify({ line: JSON.stringify(escaped) }))).toBe(false)
  })

  it('withholds a file that still carries a known secret percent-encoded', () => {
    const secret = 'customer key/99+77'
    const redactor = createBundleRedactor({ ...windowsContext, secrets: [secret] })
    expect(redactor.isClean([...Buffer.from(secret)].map((byte) => `%${byte.toString(16)}`).join(''))).toBe(false)
  })

  it('still finds a signature after a long run of the same prefix', () => {
    const shown = createBundleRedactor(windowsContext).text(`${'x-amz-'.repeat(200)}signature=abcdef0123456789`)
    expect(shown).not.toContain('abcdef0123456789')
  })

  it('reads a long line once', () => {
    const redactor = createBundleRedactor(windowsContext)
    const started = Date.now()
    for (const filler of ['C:\\a ', '/Users/a ', '\\\\', '/home/', 'a\\', 'x-amz-', 'q-sign-', '~/a ', '%25', '%7B%22', 'YWFh', 'token\\":\\"', 'a=&', ' /a/b', '~\\', 'C:\\a b', '~a', `${windowsContext.userHome}x `, `${windowsContext.userHome} `]) redactor.text(filler.repeat(20_000))
    expect(Date.now() - started).toBeLessThan(5_000)
  })
})

describe('zip', () => {
  it('refuses names that could leave the folder or carry a user name', () => {
    for (const name of ['../a.txt', '/a.txt', 'C:/a.txt', 'a\\b.txt', '张三.txt', '']) {
      expect(() => buildZip([{ name, content: Buffer.from('x') }], now)).toThrow('文件名不对')
    }
    expect(() => buildZip([{ name: 'a.txt', content: Buffer.alloc(0) }, { name: 'a.txt', content: Buffer.alloc(0) }], now)).toThrow('重名')
  })

  it.runIf(process.platform === 'linux')('is accepted by a real unzip implementation', () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'xm-bundle-'))
    try {
      const file = path.join(directory, 'a.zip')
      fs.writeFileSync(file, buildZip([{ name: 'manifest.json', content: Buffer.from('{}') }, { name: '01-a/b.log', content: Buffer.from('中文\n'.repeat(1000)) }], now))
      const listed = execFileSync('python3', ['-I', '-c', 'import sys,zipfile; z=zipfile.ZipFile(sys.argv[1]); print(z.testzip(), z.namelist(), len(z.read("01-a/b.log")))', file], { encoding: 'utf8' })
      expect(listed.trim()).toBe("None ['manifest.json', '01-a/b.log'] 7000")
    } finally {
      fs.rmSync(directory, { recursive: true, force: true })
    }
  })
})
