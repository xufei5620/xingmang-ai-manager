import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import fc from 'fast-check'
import { parseRendererError } from '../../../../electron/ipc/parsers/system'
import { createRuntimeErrorReporter } from './error-report'
import type { RendererErrorPayload } from '../../../../electron/ipc-contract'

function recorder() {
  const reports: RendererErrorPayload[] = []
  return {
    reports,
    native: {
      reportRendererError: async (payload: RendererErrorPayload) => {
        reports.push(payload)
      },
    },
  }
}

describe('renderer-v2 runtime error reporting', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it('reports the first failure at once and closes the window with the repeat count', () => {
    const { native, reports } = recorder()
    const reporter = createRuntimeErrorReporter(native)
    for (let attempt = 0; attempt < 4; attempt += 1) reporter.report(new Error('请求失败'), 'renderer-v2 window.error')
    expect(reports.map((report) => report.message)).toEqual(['请求失败'])
    vi.advanceTimersByTime(30000)
    expect(reports.map((report) => report.message)).toEqual(['请求失败', '请求失败（随后 30 秒内重复 3 次）'])
  })

  it('adds no summary when the failure never repeats', () => {
    const { native, reports } = recorder()
    const reporter = createRuntimeErrorReporter(native)
    reporter.report(new Error('只发生一次'), 'renderer-v2 window.error')
    vi.advanceTimersByTime(30000)
    expect(reports.map((report) => report.message)).toEqual(['只发生一次'])
  })

  it('redacts the live payload and its repeat summary before crossing IPC', () => {
    const { native, reports } = recorder()
    const reporter = createRuntimeErrorReporter(native)
    const error = new Error('读取失败 api_key=fixtureValue')
    error.stack = 'failed C:\\Users\\Sample Person\\a.txt\n    at render (xingmang://app/index.js:1:9)'
    for (let i = 0; i < 2; i++) reporter.report(error, 'window.error sample-person@example.invalid')
    vi.advanceTimersByTime(30000)
    expect(reports).toHaveLength(2)
    for (const payload of reports) {
      const report = parseRendererError(payload)
      expect(/fixtureValue|Sample Person|sample-person/.test(JSON.stringify(report))).toBe(false)
      expect(report.message).toContain('读取失败')
      expect(report.stack).toContain('at render (xingmang://app/index.js:1:9)')
      expect(report.context).toContain('window.error')
    }
    expect(reports[1].message).toContain('重复 1 次')
  })

  it('removes NULs before recognition and always sends a nonempty message', () => {
    const { native, reports } = recorder()
    const reporter = createRuntimeErrorReporter(native)
    reporter.report('to\0ken=fixtureValue', 'window\0.error')
    reporter.report('\0 ', 'window.error')
    expect(reports).toHaveLength(2)
    expect(reports.map((report) => parseRendererError(report).message)).toEqual(['token=[REDACTED]', '界面异步操作发生异常'])
    expect(reports[0].context).toBe('window.error')
  })

  it('does not let an empty stack void the runtime report', () => {
    const { native, reports } = recorder()
    const reporter = createRuntimeErrorReporter(native)
    const error = new Error('失败')
    error.stack = ' \0\n'
    reporter.report(error, 'window.error')
    expect(parseRendererError(reports[0]).stack).toBeUndefined()
  })

  it('redacts before all three limits with random inputs', () => {
    fc.assert(fc.property(fc.integer({ min: 6, max: 14 }), fc.nat(), (room, id) => {
      const { native, reports } = recorder()
      const reporter = createRuntimeErrorReporter(native)
      const field = (limit: number) => 'x'.repeat(limit - room - 1) + ' sample' + id + '@example.invalid'
      const error = new Error(field(2000))
      error.stack = field(6000)
      reporter.report(error, field(256))
      reporter.dispose()
      const report = parseRendererError(reports[0])
      expect(report.message.length).toBeLessThanOrEqual(2000)
      expect(report.stack!.length).toBeLessThanOrEqual(6000)
      expect(report.context!.length).toBeLessThanOrEqual(256)
      for (const value of [report.message, report.stack!, report.context!]) {
        expect(value).toMatch(/^x+/)
        expect(value.includes('sample')).toBe(false)
      }
    }))
  })

  it('reports live again once the previous window has closed', () => {
    const { native, reports } = recorder()
    const reporter = createRuntimeErrorReporter(native)
    reporter.report(new Error('请求失败'), 'renderer-v2 window.error')
    vi.advanceTimersByTime(30000)
    reporter.report(new Error('请求失败'), 'renderer-v2 window.error')
    expect(reports.map((report) => report.message)).toEqual(['请求失败', '请求失败'])
  })

  it('counts the same message separately per context', () => {
    const { native, reports } = recorder()
    const reporter = createRuntimeErrorReporter(native)
    reporter.report(new Error('请求失败'), 'renderer-v2 window.error')
    reporter.report(new Error('请求失败'), 'renderer-v2 unhandledrejection')
    reporter.report(new Error('请求失败'), 'renderer-v2 unhandledrejection')
    vi.advanceTimersByTime(30000)
    expect(reports.map((report) => `${report.context}|${report.message}`)).toEqual([
      'renderer-v2 window.error|请求失败',
      'renderer-v2 unhandledrejection|请求失败',
      'renderer-v2 unhandledrejection|请求失败（随后 30 秒内重复 1 次）',
    ])
  })

  it('keeps a non-Error rejection readable and carries the stack of the first occurrence', () => {
    const { native, reports } = recorder()
    const reporter = createRuntimeErrorReporter(native)
    reporter.report('字符串异常', 'renderer-v2 unhandledrejection')
    reporter.report({ unexpected: true }, 'renderer-v2 unhandledrejection')
    expect(reports.map((report) => report.message)).toEqual(['字符串异常', '界面异步操作发生异常'])
    expect(reports.every((report) => report.stack === undefined)).toBe(true)
  })

  it('drops pending windows on dispose so a teardown reports nothing later', () => {
    const { native, reports } = recorder()
    const reporter = createRuntimeErrorReporter(native)
    reporter.report(new Error('请求失败'), 'renderer-v2 window.error')
    reporter.report(new Error('请求失败'), 'renderer-v2 window.error')
    reporter.dispose()
    vi.advanceTimersByTime(30000)
    expect(reports.map((report) => report.message)).toEqual(['请求失败'])
  })
})
