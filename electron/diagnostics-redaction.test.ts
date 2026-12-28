import os from 'node:os'
import fc from 'fast-check'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as bundle from './diagnostic-bundle/redactor'
import type { DiagnosticItem, DiagnosticsReport } from './diagnostics'
import { createDiagnosticsExport, redactDiagnosticText } from './diagnostics-redaction'

vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>()
  const fake = {
    ...actual,
    hostname: () => 'MockMachine',
    homedir: () => 'C:\\Users\\MockFolder',
    userInfo: () => ({ username: 'MockLogin' }),
  }
  return { ...fake, default: fake }
})

beforeEach(() => {
  vi.stubEnv('CODEX_HOME', undefined)
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
})

function reportWith(input: Record<string, unknown>): DiagnosticsReport {
  // Probe data may violate the flat DTO at runtime. Exercise the export boundary itself.
  const details: NonNullable<DiagnosticItem['details']> = { retryCount: 3, connected: false }
  Object.assign(details, input)
  return {
    version: 1,
    generatedAt: '2026-12-28T00:00:00.000Z',
    durationMs: 6,
    counts: { pass: 0, warn: 1, fail: 0, error: 0 },
    items: [{ code: 'NETWORK', title: '检测网络', state: 'warn', summary: '连接超时，请重试', details, durationMs: 6 }],
  }
}

describe('classic diagnostics export', () => {
  it('hides a previous package endpoint in the exported diagnostics without editing the inspection', () => {
    const report = reportWith({
      baseUrl: 'https://api-direct.solov.cc/v1', current: 'https://xm.solov.cc/',
      siteId: 'solov-api', reason: 'getaddrinfo ENOTFOUND docs-sub.solov.cc',
    })
    const output = createDiagnosticsExport(report)
    expect(output).not.toContain('api-direct.solov.cc')
    expect(output).not.toMatch(/docs-sub|solov-api/i)
    expect(output).toContain('getaddrinfo ENOTFOUND')
    expect(output).toContain('https://xm.solov.cc/')
    expect(report.items[0].details?.baseUrl).toBe('https://api-direct.solov.cc/v1')
  })

  it('keeps the check schema and hides local names in details even when they match field names', () => {
    vi.spyOn(os, 'hostname').mockReturnValue('diagnostics')
    vi.spyOn(os, 'userInfo').mockReturnValue({ ...os.userInfo(), username: 'items' })
    const output = createDiagnosticsExport(reportWith({ local: '电脑 diagnostics，用户 items' }))
    expect(JSON.parse(output).diagnostics.items[0].details.local).toBe('电脑 [USER]，用户 [USER]')
  })

  it('redacts both field names and values before JSON escaping without touching the report', () => {
    const known = 'Test"Sample\\Value'
    const report = reportWith({
      [known]: 'probe',
      message: '状态 401 ' + known + ' Z3q',
      account: 'sample@example.com',
      password: 87362591,
      apiKey: { nested: ['HiddenValue99'] },
      refreshToken: [false, 'HiddenToken99'],
      bytes: Buffer.from([231, 117, 219]),
      typed: new Uint8Array([193, 135, 235]),
    })
    const before = JSON.stringify(report)
    const output = createDiagnosticsExport(report, { sensitiveValues: [known, 'Z3q'] })
    const item = JSON.parse(output).diagnostics.items[0]
    expect(JSON.stringify(item)).not.toMatch(/Sample|Z3q|87362591|HiddenValue99|HiddenToken99|231|193|sample@example\.com/)
    expect(item).toMatchObject({
      code: 'NETWORK', title: '检测网络', summary: '连接超时，请重试',
      details: { retryCount: 3, connected: false, account: 's***@example.com', message: expect.stringContaining('状态 401') },
    })
    expect(JSON.stringify(report)).toBe(before)
    expect(redactDiagnosticText('sample@example.com')).toBe('sample@example.com')
  })

  it('hides identities, paths from other machines and callback parameters inside free text', () => {
    const report = reportWith({
      owner: 'MockLogin on MockMachine as MockFolder',
      location: '加载 /Users/OtherVisitor/private/Payroll.xlsx 失败',
      remote: '打开 \\\\FakeServer\\Projects\\ClientList.docx 失败',
      local: '安装到 D:\\Work\\ClientDirectory\\Budget.pdf',
      callback: 'xingmang://callback?code=PrivateCode&state=PrivateState',
      url: 'https://MockUser:MockPassword@example.net/v1/models?ticket=MockTicket#MockHash',
      privateAddress: '代理 192.168.25.231:7890 不可达',
      version: '3.2.1',
      'note /home/ForeignUser/Notes.txt': 'ok',
    })
    const output = createDiagnosticsExport(report)
    expect(output).not.toMatch(/MockLogin|MockMachine|MockFolder|OtherVisitor|Payroll|FakeServer|ClientList|ClientDirectory|Budget|ForeignUser|Notes\.txt/)
    expect(output).not.toMatch(/PrivateCode|PrivateState|MockUser|MockPassword|MockTicket|MockHash|192\.168\.25\.231/)
    expect(output).toContain('3.2.1')
    expect(output).toContain('连接超时，请重试')
    expect(JSON.parse(output).diagnostics.items[0].details.retryCount).toBe(3)
  })

  it('bounds cycles and excessive nesting and never calls an injected serializer', () => {
    const cyclic: Record<string, unknown> = {}
    cyclic.self = cyclic
    const toJSON = vi.fn(() => 'InjectedValue')
    let deep: unknown = 'DeepValue'
    for (let depth = 0; depth < 200; depth += 1) deep = [deep]
    const output = createDiagnosticsExport(reportWith({ cyclic, deep, nested: { toJSON } }))
    expect(toJSON).not.toHaveBeenCalled()
    expect(output).not.toMatch(/DeepValue|InjectedValue/)
    expect(JSON.parse(output).diagnostics.items[0].state).toBe('warn')
  })

  it('still hides the machine and home folder when the login lookup is unavailable', () => {
    vi.spyOn(os, 'userInfo').mockImplementation(() => { throw new Error('unavailable') })
    const output = createDiagnosticsExport(reportWith({ context: 'MockFolder on MockMachine' }))
    expect(output).not.toMatch(/MockFolder|MockMachine/)
    expect(JSON.parse(output).diagnostics.items[0].title).toBe('检测网络')
  })

  it('does not expose a fragment of a known multi-word value split by the length limit', () => {
    const known = 'PartialHint PrivateTail'
    const long = 'ok '.repeat(66_662) + known + ' more'.repeat(100)
    const output = createDiagnosticsExport(reportWith({ long }), { sensitiveValues: [known] })
    expect(output).not.toMatch(/PartialHint|PrivateTail/)
    expect(JSON.parse(output).diagnostics.items[0].details.long.length).toBeLessThan(long.length - known.length)
  })

  it('refuses to return a report if the final serialized document fails inspection', () => {
    const isClean = vi.fn((_output: string) => false)
    vi.spyOn(bundle, 'createBundleRedactor').mockReturnValueOnce({ text: (value) => value, value: (value) => value, isClean })
    expect(() => createDiagnosticsExport(reportWith({}))).toThrow(bundle.ReportPrivacyError)
    expect(isClean).toHaveBeenCalledOnce()
    expect(JSON.parse(isClean.mock.calls[0][0])).toMatchObject({ product: '星芒AI管理工具', diagnostics: { version: 1 } })
  })

  it('removes known values containing JSON escapes from dynamic keys and messages with random inputs', () => {
    fc.assert(fc.property(fc.nat(), fc.constantFrom('"', '\\', '\n', '\r', '\t'), (n, separator) => {
      const marker = 'MockHidden' + n
      const known = marker + separator + 'MockEnding'
      const output = createDiagnosticsExport(reportWith({ [known]: 'ok', message: '检查 ' + known }), { sensitiveValues: [known] })
      expect(output).not.toContain(marker)
      expect(output).not.toContain('MockEnding')
      expect(JSON.parse(output).diagnostics.items[0].summary).toBe('连接超时，请重试')
    }), { numRuns: 100 })
  })
})
