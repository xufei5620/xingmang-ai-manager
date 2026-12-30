import { execFile } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { buildSync } from 'esbuild'
import fc from 'fast-check'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { addWindowsDesktopAppxPackage, claudeAppxProduct, codexAppxProduct } from './codex-desktop-appx'
import * as localData from './safe-local-data'
import { PlatformSettingsStore } from './platform/settings-store'
import { createProblemStore } from './problem-reports/store'
import { installReasonCodes, installStepCodes } from './install-failure-codes'
import { addUsageEvent, parseUsageCounters, usageEventForOperation, usageMaxAttemptsPerDay, type UsageStatsSnapshot } from './usage-stats'
import { createMainStallMonitor, createUsageStatsReporter, type UsageStatsReporterOptions } from './usage-stats-reporter'

let directory = ''

beforeEach(async () => {
  // Mac 上系统临时目录本身是链接，存问题的那一层见到链接就不写，先换成实际位置。
  directory = await fs.promises.mkdtemp(path.join(fs.realpathSync.native(os.tmpdir()), 'xm-usage-stats-test-'))
})

afterEach(async () => {
  vi.unstubAllGlobals()
  vi.useRealTimers()
  await fs.promises.rm(directory, { recursive: true, force: true })
})

function snapshot(): UsageStatsSnapshot {
  return {
    appVersion: '0.2.22',
    os: 'm15',
    arch: 'arm64',
    account: 'xm',
    route: { preference: 'auto', line: 'direct' },
    autoUpdate: true,
    update: { state: 'current' },
    tools: { clis: { claude: '2.1.310' }, gemini: null, desktops: {} },
  }
}

interface FetchCall {
  url: string
  init: RequestInit
}

// Never a real address: every request lands here and gets the answer the test picks.
function fakeFetch(answer: (url: string, calls: number) => Response | Error = () => new Response('', { status: 404 })) {
  const calls: FetchCall[] = []
  async function fetchImpl(url: string, init: RequestInit): Promise<Response> {
    calls.push({ url, init })
    const result = answer(url, calls.length)
    if (result instanceof Error) throw result
    return result
  }
  return { calls, fetchImpl }
}

const initialBatch = '7b28b724-39c9-4ef9-8c2d-42aeb55ad090'
const newBatch = 'f54cfc24-e6f6-4818-acbb-373b1922a0d1'

function offline() {
  return new TypeError('fetch failed', { cause: { code: 'ENOTFOUND' } })
}

function reporterWith(overrides: Partial<UsageStatsReporterOptions> & Pick<UsageStatsReporterOptions, 'fetchImpl'> & { isEnabled?(): boolean }) {
  let now = new Date('2026-10-27T03:00:00Z')
  // Keep the boolean fixture alongside the batch so the regression cases
  // also exercise the previous reporter when run on its own revision.
  const options = {
    filePath: path.join(directory, 'usage-stats.json'),
    isEnabled: () => true,
    readBatch: () => overrides.isEnabled?.() === false ? null : initialBatch,
    collect: async () => snapshot(),
    now: () => now,
    ...overrides,
  }
  return {
    reporter: createUsageStatsReporter(options),
    filePath: options.filePath,
    setNow(value: string) { now = new Date(value) },
  }
}

function pathOf(call: FetchCall): string {
  return new URL(call.url).pathname
}

function readState(filePath: string): Record<string, unknown> {
  return JSON.parse(fs.readFileSync(filePath, 'utf8'))
}

function reservedCounts() {
  const consent = new AbortController()
  const settle = vi.fn(async () => undefined)
  const problems: NonNullable<UsageStatsReporterOptions['problems']> = {
    record: vi.fn(), start: vi.fn(), retry: vi.fn(), stop: vi.fn(), discard: async () => {}, idle: async () => {},
    async prepareCounts(pathName) {
      if (consent.signal.aborted) return null
      return {
        pathName: pathName + (pathName.includes('?') ? '&' : '?') + 'p=1~20261027~0.9.58~windows~P17-app-hang~1',
        signal: consent.signal, current: () => !consent.signal.aborted, settle,
      }
    },
  }
  return { problems, consent, settle }
}

describe('usage stats reporter', () => {
  it('sends install details, Appx results and reserved counts together without recording a second problem', async () => {
    const fetch = fakeFetch()
    const store = createProblemStore({ directory, readBatch: () => initialBatch, now: () => new Date('2026-10-27T03:00:00Z') })
    expect(await store.record({
      schema: 1, day: '20261027', version: '1.0.0', os: 'windows', code: 'P01-cdx-in-disk', count: 1,
      checks: { os: 'ok', runtime: 'na', tool: 'na', disk: 'bad' }, changes: [],
    })).toBe(true)
    const record = vi.fn()
    const { reporter } = reporterWith({
      fetchImpl: fetch.fetchImpl,
      collect: async () => ({ ...snapshot(), os: 'w11' }),
      problems: {
        record, start: vi.fn(), retry: vi.fn(), stop: vi.fn(), discard: async () => {}, idle: async () => {},
        async prepareCounts(pathName) {
          const reserved = await store.reserveCounts(pathName)
          return reserved && { ...reserved, current: () => true, signal: new AbortController().signal }
        },
      },
    })
    reporter.start()
    try {
      await expect(addWindowsDesktopAppxPackage('C:\\Temp\\example.msix', {
        product: codexAppxProduct, sha256Base64: Buffer.alloc(32, 1).toString('base64'),
      }, {
        resolvePowerShell: () => 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
        run: async () => { throw { code: 0x80073cf4 } },
      })).rejects.toThrow()
      reporter.record({ kind: 'install', target: 'codexDesktop', category: 'machine', detail: { step: 'install', reason: 'disk-full' } })
      await expect(reporter.runOnce()).resolves.toBe('sent')
      expect(fetch.calls).toHaveLength(1)
      expect(new URL(fetch.calls[0].url).search).toBe('?j=cdx~in~disk~1&a=cdx~disk~1&p=1~20261027~1.0.0~windows~P01-cdx-in-disk~1')
      expect(record).toHaveBeenCalledTimes(1)
      expect(await store.reserveCounts('/stats')).toBeNull()
    } finally {
      reporter.stop()
    }
  })

  it('counts one final Appx result per deployment, across UAC, restarts and both products', async () => {
    const fetch = fakeFetch()
    const { reporter, filePath } = reporterWith({ fetchImpl: fetch.fetchImpl })
    const run = vi.fn<(executable: string, argv: string[]) => Promise<void>>()
    const dependencies = {
      resolvePowerShell: () => 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
      run, inspectElevationCapability: async () => 'unknown' as const,
    }
    const options = { product: codexAppxProduct, sha256Base64: Buffer.alloc(32, 1).toString('base64') }
    const file = 'C:\\private-folder\\example.msix'
    const elevation = { stderr: 'HRESULT: 0x80073D28' }
    reporter.start()
    reporter.start()
    try {
      await addWindowsDesktopAppxPackage(file, options, dependencies)
      run.mockRejectedValueOnce(elevation).mockResolvedValueOnce(undefined)
      await addWindowsDesktopAppxPackage(file, options, dependencies)
      run.mockRejectedValueOnce(elevation).mockRejectedValueOnce({ code: 0x80073d02 | 0 })
      await expect(addWindowsDesktopAppxPackage(file, options, dependencies)).rejects.toThrow()
      run.mockRejectedValueOnce({ stderr: 'private-message 0x80073CF4' })
      await expect(addWindowsDesktopAppxPackage(file, { ...options, product: claudeAppxProduct }, dependencies)).rejects.toThrow()
      run.mockRejectedValueOnce(elevation).mockRejectedValueOnce({ code: 1223 })
      await expect(addWindowsDesktopAppxPackage(file, options, dependencies)).rejects.toThrow('取消')
      run.mockRejectedValueOnce(elevation)
      await expect(addWindowsDesktopAppxPackage(file, {
        ...options, beforeElevation: () => { throw new Error('stopped') },
      }, dependencies)).rejects.toThrow('stopped')
      await expect(addWindowsDesktopAppxPackage('bad-path', options, dependencies)).rejects.toThrow()
      await reporter.idle()
      expect(readState(filePath).counters).toEqual({ 'a~cdx~ok': 2, 'a~cdx~busy': 1, 'a~cd~disk': 1 })
      expect(fs.readFileSync(filePath, 'utf8')).not.toMatch(/private-|80073|example/)
      expect(fetch.calls).toHaveLength(0)
    } finally {
      reporter.stop()
    }
    const next = reporterWith({ fetchImpl: fetch.fetchImpl }).reporter
    await expect(next.runOnce()).resolves.toBe('sent')
    expect(fetch.calls).toHaveLength(1)
    expect(new URL(fetch.calls[0].url).search).toBe('?a=cdx~busy~1_cdx~ok~2_cd~disk~1')
    expect(readState(filePath).counters).toEqual({})
  })

  it('ignores Appx completions while disabled and after stop, even when reading consent throws', async () => {
    const fetch = fakeFetch()
    const enabled = vi.fn(() => false)
    const { reporter, filePath } = reporterWith({ fetchImpl: fetch.fetchImpl, isEnabled: enabled })
    const deploy = () => addWindowsDesktopAppxPackage('C:\\Temp\\test.msix', {
      product: claudeAppxProduct, sha256Base64: Buffer.alloc(32, 1).toString('base64'),
    }, { resolvePowerShell: () => 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe', run: async () => {} })
    reporter.start()
    try {
      await deploy()
      enabled.mockImplementationOnce(() => { throw new Error('unreadable') })
      await deploy()
    } finally {
      reporter.stop()
    }
    enabled.mockReturnValue(true)
    await deploy()
    await reporter.idle()
    expect(fs.existsSync(filePath)).toBe(false)
    expect(fetch.calls).toHaveLength(0)
  })

  it('sends reserved problem counts on the same daily request and confirms just that reservation', async () => {
    const fetch = fakeFetch()
    const settle = vi.fn(async () => undefined)
    const suffix = 'p=1~20261027~0.9.58~windows~P01-cx-dl-cut~1'
    const { reporter } = reporterWith({
      fetchImpl: fetch.fetchImpl,
      problems: {
        record: vi.fn(), start: vi.fn(), retry: vi.fn(), stop: vi.fn(), discard: async () => {}, idle: async () => {},
        prepareCounts: async (pathName) => ({
          pathName: pathName + '&' + suffix, current: () => true, signal: new AbortController().signal, settle,
        }),
      },
    })
    reporter.record({ kind: 'install', target: 'codex', category: 'network', detail: { step: 'download', reason: 'interrupted' } })
    await expect(reporter.runOnce()).resolves.toBe('sent')
    expect(fetch.calls).toHaveLength(1)
    expect(new URL(fetch.calls[0].url).search).toBe('?j=cx~dl~cut~1&' + suffix)
    expect(settle).toHaveBeenCalledExactlyOnceWith('sent')
  })

  it('never collects or delivers without a readable active batch', async () => {
    const fetch = fakeFetch()
    const collect = vi.fn(async () => snapshot())
    const { reporter, filePath } = reporterWith({ fetchImpl: fetch.fetchImpl, collect, readBatch: () => null })
    reporter.record({ kind: 'hang', hang: 'stall' })
    await expect(reporter.runOnce()).resolves.toBe('disabled')
    expect(collect).not.toHaveBeenCalled()
    expect(fetch.calls).toHaveLength(0)
    expect(fs.existsSync(filePath)).toBe(false)
  })

  it('retains the original counters if problem data is unavailable or its reservation is revoked', async () => {
    const stop = new AbortController()
    const settle = vi.fn(async () => undefined)
    const fetch = fakeFetch((_url, call) => {
      if (call === 1) {
        stop.abort()
        return offline()
      }
      return new Response(null, { status: 404 })
    })
    const { reporter } = reporterWith({
      fetchImpl: fetch.fetchImpl,
      problems: {
        record: vi.fn(), start: vi.fn(), retry: vi.fn(), stop: vi.fn(), discard: async () => {}, idle: async () => {},
        async prepareCounts(pathName) {
          if (stop.signal.aborted) throw new Error('offline disk')
          return {
            pathName: pathName + '?p=1~20261027~0.9.58~windows~P17-app-hang~1',
            current: () => !stop.signal.aborted, signal: stop.signal, settle,
          }
        },
      },
    })
    reporter.record({ kind: 'hang', hang: 'stall' })
    await expect(reporter.runOnce()).resolves.toBe('failed')
    expect(fetch.calls).toHaveLength(1)
    expect(fetch.calls[0].init.signal?.aborted).toBe(true)
    expect(settle).toHaveBeenCalledExactlyOnceWith('unsent')
    await expect(reporter.runOnce()).resolves.toBe('sent')
    expect(fetch.calls[1].url).toMatch(/\/h-s~1$/)
  })

  it('restores the last daily attempt when revoking just problem counts prevents fallback', async () => {
    const { problems, consent, settle } = reservedCounts()
    const beforeLast = usageMaxAttemptsPerDay - 1
    const offlineFetch = fakeFetch(offline)
    const previous = reporterWith({ fetchImpl: offlineFetch.fetchImpl })
    previous.reporter.record({ kind: 'hang', hang: 'stall' })
    for (let i = 0; i < beforeLast; i++) await expect(previous.reporter.runOnce()).resolves.toBe('failed')
    previous.reporter.stop()

    const fetch = fakeFetch((_url, call) => {
      if (call > 1) return new Response(null, { status: 404 })
      reporter.record({ kind: 'hang', hang: 'stall' })
      consent.abort()
      return offline()
    })
    const { reporter, filePath } = reporterWith({ fetchImpl: fetch.fetchImpl, problems })
    await expect(reporter.runOnce()).resolves.toBe('failed')
    expect(fetch.calls).toHaveLength(1)
    expect(fetch.calls[0].url).toContain('?p=')
    expect(settle).toHaveBeenCalledExactlyOnceWith('unsent')
    expect(readState(filePath)).toMatchObject({
      lastSentDay: null, attemptDay: '20261027', attempts: beforeLast, counters: { 'h~s': 2 },
    })
    reporter.stop()
    const next = reporterWith({ fetchImpl: fetch.fetchImpl, problems })
    next.setNow('2026-10-26T23:59:59Z')
    await expect(next.reporter.runOnce()).resolves.toBe('skipped')
    next.setNow('2026-10-27T12:00:00Z')
    await expect(next.reporter.runOnce()).resolves.toBe('sent')
    expect(fetch.calls).toHaveLength(2)
    expect(fetch.calls[1].url).toMatch(/\/h-s~2$/)
    expect(readState(filePath).attempts).toBe(usageMaxAttemptsPerDay)
    await expect(next.reporter.runOnce()).resolves.toBe('skipped')
  })

  it('does not release a daily reservation for an ambiguous failure during problem opt-out', async () => {
    const { problems, consent, settle } = reservedCounts()
    const fetch = fakeFetch(() => {
      consent.abort()
      return new Error('net::ERR_CONNECTION_RESET')
    })
    const { reporter, filePath } = reporterWith({ fetchImpl: fetch.fetchImpl, problems })
    reporter.record({ kind: 'hang', hang: 'stall' })
    await expect(reporter.runOnce()).resolves.toBe('failed')
    expect(settle).toHaveBeenCalledExactlyOnceWith('unknown')
    expect(readState(filePath)).toMatchObject({ lastSentDay: '20261027', attempts: 1, counters: {} })
    await expect(reporter.runOnce()).resolves.toBe('skipped')
    expect(fetch.calls).toHaveLength(1)
  })

  it.each(['anonymous opt-out', 'day change', 'both routes offline'])('still charges the attempt on %s', async reason => {
    const { problems, consent, settle } = reservedCounts()
    let enabled = true
    const fetch = fakeFetch((_url, call) => {
      if (reason === 'both routes offline' && call === 1) return offline()
      if (reason === 'anonymous opt-out') enabled = false
      if (reason === 'day change') setNow('2026-10-28T00:00:00Z')
      consent.abort()
      return offline()
    })
    const { reporter, setNow, filePath } = reporterWith({ fetchImpl: fetch.fetchImpl, isEnabled: () => enabled, problems })
    reporter.record({ kind: 'hang', hang: 'stall' })
    const result = await reporter.runOnce()
    expect(result).toBe(reason === 'anonymous opt-out' ? 'disabled' : 'failed')
    expect(fetch.calls).toHaveLength(reason === 'both routes offline' ? 2 : 1)
    expect(settle).toHaveBeenCalledExactlyOnceWith('unsent')
    expect(readState(filePath)).toMatchObject({ lastSentDay: null, attemptDay: '20261027', attempts: 1 })
    expect(readState(filePath).counters).toEqual(enabled ? { 'h~s': 1 } : {})
  })

  it.each([
    ['fetch', 'timeout'], ['body', 'timeout'], ['fetch', 'opt-out'], ['body', 'opt-out'],
  ])('bounds a stalled %s even if the transport ignores %s', async (stage, reason) => {
    const { problems, settle, consent } = reservedCounts()
    let cancelled!: () => void
    const closed = new Promise<void>(resolve => { cancelled = resolve })
    const cancel = vi.fn(cancelled)
    let started!: () => void
    const ready = new Promise<void>(resolve => { started = resolve })
    const late = new Response(new ReadableStream({ pull: started, cancel }, { highWaterMark: 0 }), { status: 404 })
    let release!: (response: Response) => void
    const stalled = new Promise<Response>(resolve => { release = resolve })
    const fetchImpl = vi.fn(async () => {
      if (stage === 'body') return late
      started()
      return stalled
    })
    const { reporter } = reporterWith({ fetchImpl, problems, timeoutMs: reason === 'timeout' ? 20 : 10_000 })
    const sending = reporter.runOnce()
    try {
      await ready
      if (reason === 'opt-out') consent.abort()
      await expect(sending).resolves.toBe('failed')
      expect(settle).toHaveBeenCalledExactlyOnceWith('unknown')
      await expect(reporter.runOnce()).resolves.toBe('skipped')
      expect(fetchImpl).toHaveBeenCalledTimes(1)
    } finally {
      release(late)
    }
    await closed
    expect(cancel).toHaveBeenCalledTimes(1)
  })

  it.each(['redirected', 'opaqueredirect', 'other path', 'other query', 'proxy', 'invalid status'])(
    'does not acknowledge or retry a daily response with %s', async (reason) => {
      const { problems, settle } = reservedCounts()
      const cancel = vi.fn()
      const fetch = fakeFetch(url => {
        const response = new Response(new ReadableStream({ pull(controller) { controller.close() }, cancel },
          { highWaterMark: 0 }), { status: 404 })
        Object.defineProperties(response, {
          url: { value: reason === 'other path' ? new URL('/other', url).href : reason === 'other query' ? url.split('?')[0] : url },
          redirected: { value: reason === 'redirected' },
          type: { value: reason === 'opaqueredirect' ? reason : 'basic' },
          status: { value: reason === 'proxy' ? 407 : reason === 'invalid status' ? 0 : 404 },
        })
        return response
      })
      const { reporter } = reporterWith({ fetchImpl: fetch.fetchImpl, problems, timeoutMs: 20 })
      await expect(reporter.runOnce()).resolves.toBe('failed')
      expect(cancel).toHaveBeenCalledTimes(1)
      expect(settle).toHaveBeenCalledExactlyOnceWith('unknown')
      await expect(reporter.runOnce()).resolves.toBe('skipped')
      expect(fetch.calls).toHaveLength(1)
    },
  )

  it('refuses to send if the day cannot be saved and retries once storage recovers', async () => {
    const fetch = fakeFetch()
    const { reporter } = reporterWith({ fetchImpl: fetch.fetchImpl })
    reporter.record({ kind: 'hang', hang: 'stall' })
    await reporter.idle()
    const replace = vi.spyOn(localData, 'writeAtomicSafeUtf8File').mockRejectedValue(new Error('busy'))
    try {
      await expect(reporter.runOnce()).resolves.toBe('failed')
      expect(fetch.calls).toHaveLength(0)
    } finally {
      replace.mockRestore()
    }
    await expect(reporter.runOnce()).resolves.toBe('sent')
    expect(pathOf(fetch.calls[0])).toMatch(/\/h-s~1$/)
  })

  it('rejects a revoked batch in another process even if no discard code ran', async () => {
    const entry = path.join(directory, 'process.cjs')
    buildSync({
      stdin: {
        resolveDir: process.cwd(),
        contents: `
          const { PlatformSettingsStore } = require('./electron/platform/settings-store')
          const { createUsageStatsReporter } = require('./electron/usage-stats-reporter')
          const [filePath, phase, data] = process.argv.slice(2)
          const store = new PlatformSettingsStore(filePath + '.settings')
          const reporter = createUsageStatsReporter({
            filePath,
            isEnabled: () => store.read().privacy?.anonymousUsage === true,
            readBatch: () => store.readUsageBatch(),
            now: () => new Date('2026-12-31T03:00:00Z'),
            collect: async () => JSON.parse(data),
            fetchImpl: async url => { console.log(new URL(url).pathname); return new Response('', { status: 404 }) },
          })
          async function run() {
            if (phase === 'check') return console.log(await reporter.runOnce())
            await store.update({ privacy: { anonymousUsage: true } })
            reporter.record({ kind: 'hang', hang: phase === 'old' ? 'stall' : 'unresponsive' })
            await reporter.idle()
            if (phase === 'old') {
              // Simulate exit after committing the switch, before its listener can run.
              await store.update({ privacy: { anonymousUsage: false } })
              process.exit(0)
            }
            console.log(await reporter.runOnce())
          }
          run().catch(error => { console.error(error); process.exitCode = 1 })
        `,
      },
      // The strict queue reader uses jsonc-parser. Its UMD build resolves
      // sibling modules at runtime, outside the temporary bundle.
      bundle: true, platform: 'node', outfile: entry, mainFields: ['module', 'main'],
    })
    const filePath = path.join(directory, 'usage-stats.json')
    async function run(phase: string) {
      const { stdout } = await promisify(execFile)(process.execPath, [entry, filePath, phase, JSON.stringify(snapshot())], {
        windowsHide: true, timeout: 15_000,
      })
      return stdout.trim().split(/\r?\n/)
    }
    await run('old')
    expect(readState(filePath).counters).toEqual({ 'h~s': 1 })
    expect(await run('new')).toEqual([expect.stringMatching(/\/h-w~1$/), 'sent'])
    expect(await run('check')).toEqual(['skipped'])
  })

  it('keeps the first new event even if the old file cannot be replaced until later', async () => {
    const fetch = fakeFetch()
    const settings = new PlatformSettingsStore(path.join(directory, 'settings.json'))
    await settings.update({ privacy: { anonymousUsage: true } })
    const { reporter, filePath } = reporterWith({
      fetchImpl: fetch.fetchImpl,
      readBatch: () => settings.readUsageBatch(),
    })
    reporter.record({ kind: 'hang', hang: 'stall' })
    await reporter.idle()
    const write = localData.writeAtomicSafeUtf8File
    const replace = vi.spyOn(localData, 'writeAtomicSafeUtf8File').mockImplementation(async (...args) => {
      if (args[0] === filePath) throw new Error('busy')
      return write(...args)
    })
    const remove = vi.spyOn(localData, 'removeSafeDataFile').mockRejectedValue(new Error('busy'))
    try {
      await settings.update({ privacy: { anonymousUsage: false } })
      await reporter.discard()
      await settings.update({ privacy: { anonymousUsage: true } })
      reporter.record({ kind: 'hang', hang: 'unresponsive' })
      await reporter.idle()
      expect(readState(filePath).counters).toEqual({ 'h~s': 1 })
    } finally {
      replace.mockRestore()
      remove.mockRestore()
    }
    reporter.record({ kind: 'hang', hang: 'unresponsive' })
    await expect(reporter.runOnce()).resolves.toBe('sent')
    expect(pathOf(fetch.calls[0])).toMatch(/\/h-w~2$/)
  })

  it('keeps new events when even the first read is locked after restarting', async () => {
    const fetch = fakeFetch()
    const original = reporterWith({ fetchImpl: fetch.fetchImpl })
    await expect(original.reporter.runOnce()).resolves.toBe('sent')
    original.reporter.record({ kind: 'hang', hang: 'stall' })
    await original.reporter.idle()
    original.reporter.stop()
    const { reporter, setNow } = reporterWith({ readBatch: () => newBatch, fetchImpl: fetch.fetchImpl })
    const read = vi.spyOn(localData, 'readSafeUtf8File').mockRejectedValue(new Error('busy'))
    try {
      reporter.record({ kind: 'hang', hang: 'unresponsive' })
      reporter.record({ kind: 'hang', hang: 'unresponsive' })
      await expect(reporter.runOnce()).resolves.toBe('failed')
      expect(fetch.calls).toHaveLength(1)
    } finally {
      read.mockRestore()
    }
    await expect(reporter.runOnce()).resolves.toBe('skipped')
    setNow('2026-10-28T00:00:00Z')
    await expect(reporter.runOnce()).resolves.toBe('sent')
    expect(pathOf(fetch.calls[1])).toMatch(/\/h-w~2$/)
  })

  it('restores unsent counts alongside new events exactly once after a definite connection failure', async () => {
    const fetch = fakeFetch((_url, n) => {
      if (n === 1) reporter.record({ kind: 'hang', hang: 'stall' })
      if (n <= 2) return new Error('net::ERR_CONNECTION_REFUSED')
      return new Response('', { status: 200 })
    })
    const { reporter, filePath } = reporterWith({ fetchImpl: fetch.fetchImpl })
    reporter.record({ kind: 'hang', hang: 'stall' })
    await expect(reporter.runOnce()).resolves.toBe('failed')
    expect(readState(filePath)).toMatchObject({ lastSentDay: null, attempts: 1, counters: { 'h~s': 2 } })
    await expect(reporter.runOnce()).resolves.toBe('sent')
    expect(pathOf(fetch.calls[2])).toMatch(/\/h-s~2$/)
    expect(JSON.stringify(fetch.calls)).not.toContain(initialBatch)
  })

  it('preserves previously accepted install details when the batch is already full', async () => {
    const { reporter, filePath } = reporterWith({ fetchImpl: fakeFetch().fetchImpl })
    const details = Object.values(installStepCodes).flatMap(step =>
      Object.values(installReasonCodes).map(reason => ['j~cc~' + step + '~' + reason, 1]))
    const counters = parseUsageCounters(Object.fromEntries(details))
    fs.writeFileSync(filePath, JSON.stringify({
      version: 1, usageBatch: initialBatch, counters, countersSince: Date.parse('2026-10-27T01:00:00Z'),
    }))
    const event = usageEventForOperation({
      channel: 'cli:install', args: ['codex'], durationMs: 10, failed: true, error: new Error('EACCES'),
    })!
    reporter.record(event)
    await reporter.idle()
    expect(readState(filePath).counters).toEqual(addUsageEvent(counters, event))
  })

  it('reserves each UTC day before sending even across failed later writes, restarts and clock rollback', async () => {
    const fetch = fakeFetch()
    let block = false
    const write = localData.writeAtomicSafeUtf8File
    const replace = vi.spyOn(localData, 'writeAtomicSafeUtf8File').mockImplementation(async (...args) => {
      if (block) throw new Error('busy')
      return write(...args)
    })
    try {
      for (const day of ['2026-12-31', '2026-12-31', '2027-01-01', '2026-12-31', '2027-01-01', '2027-01-02']) {
        const { reporter, setNow } = reporterWith({
          fetchImpl: async (url, init) => {
            block = fetch.calls.length === 0
            return fetch.fetchImpl(url, init)
          },
        })
        setNow(day + 'T05:00:00Z')
        await reporter.runOnce()
        await reporter.idle()
        reporter.stop()
        block = false
      }
      expect(fetch.calls.map(call => pathOf(call).split('/d-')[1].slice(0, 8))).toEqual(['20261231', '20270101', '20270102'])
    } finally {
      replace.mockRestore()
    }
  })

  it.each([200, 404])('does not resend after opt-out during a partial %i response', async (status) => {
    const fetch = fakeFetch()
    let began!: () => void
    const reading = new Promise<void>(resolve => { began = resolve })
    const { reporter, setNow } = reporterWith({
      fetchImpl: async (url, init) => {
        await fetch.fetchImpl(url, init)
        if (fetch.calls.length > 1) return new Response('')
        return new Response(new ReadableStream({
          start(controller) {
            controller.enqueue(new Uint8Array([1]))
            init.signal?.addEventListener('abort', () => controller.error(new Error('aborted')), { once: true })
          },
          pull() { began() },
        }), { status })
      },
    })
    reporter.record({ kind: 'hang', hang: 'stall' })
    const sending = reporter.runOnce()
    await reading
    await reporter.discard()
    await expect(sending).resolves.toBe('disabled')
    reporter.record({ kind: 'hang', hang: 'unresponsive' })
    setNow('2026-10-27T09:00:00Z')
    await expect(reporter.runOnce()).resolves.toBe('skipped')
    expect(fetch.calls).toHaveLength(1)
    setNow('2026-10-28T09:00:00Z')
    await expect(reporter.runOnce()).resolves.toBe('sent')
    expect(pathOf(fetch.calls[1])).toMatch(/\/h-w~1$/)
  })

  it('preserves the offline retry limit through opt-out and restart', async () => {
    const fetch = fakeFetch(() => Object.assign(new Error('offline'), { code: 'ENOTFOUND' }))
    const { reporter } = reporterWith({ fetchImpl: fetch.fetchImpl })
    for (let i = 0; i < usageMaxAttemptsPerDay; i++) await expect(reporter.runOnce()).resolves.toBe('failed')
    await reporter.discard()
    reporter.stop()
    const next = reporterWith({ fetchImpl: fetch.fetchImpl })
    await expect(next.reporter.runOnce()).resolves.toBe('skipped')
    expect(fetch.calls).toHaveLength(usageMaxAttemptsPerDay * 2)
  })

  it('does not try another route or another request after an ambiguous failure', async () => {
    const fetch = fakeFetch(() => new TypeError('fetch failed'))
    const { reporter } = reporterWith({ fetchImpl: fetch.fetchImpl })
    await expect(reporter.runOnce()).resolves.toBe('failed')
    await expect(reporter.runOnce()).resolves.toBe('skipped')
    expect(fetch.calls).toHaveLength(1)
  })

  it('uses the direct session only after an exact Chromium proxy connection failure', async () => {
    const primary = fakeFetch((_url, n) => n === 1
      ? new Error('net::ERR_PROXY_CONNECTION_FAILED')
      : new Error('unexpected net::ERR_PROXY_CONNECTION_FAILED'))
    const direct = fakeFetch()
    const { reporter, setNow } = reporterWith({ fetchImpl: primary.fetchImpl, fetchDirect: direct.fetchImpl })
    await expect(reporter.runOnce()).resolves.toBe('sent')
    expect(primary.calls).toHaveLength(1)
    expect(direct.calls).toHaveLength(1)
    expect(new URL(direct.calls[0].url).origin).toBe('https://xm-direct.solov.cc')
    expect(direct.calls[0].init).toMatchObject({ credentials: 'omit', redirect: 'manual' })
    setNow('2026-10-28T04:00:00Z')
    await expect(reporter.runOnce()).resolves.toBe('failed')
    await expect(reporter.runOnce()).resolves.toBe('skipped')
    expect(primary.calls).toHaveLength(2)
    expect(direct.calls).toHaveLength(1)
  })


  it('only persists and delivers install codes and ignores them entirely when disabled', async () => {
    const fetch = fakeFetch()
    let enabled = false
    const { reporter, filePath } = reporterWith({ fetchImpl: fetch.fetchImpl, isEnabled: () => enabled })
    const event = usageEventForOperation({
      channel: 'cli:install', args: ['codex'], durationMs: 10, failed: true,
      error: new Error('EACCES C:\\Users\\example-person\\tool https://private.invalid/ npm output'),
    })!
    reporter.record(event)
    await expect(reporter.runOnce()).resolves.toBe('disabled')
    expect(fs.existsSync(filePath)).toBe(false)
    expect(fetch.calls).toHaveLength(0)
    enabled = true
    reporter.record(event)
    await reporter.idle()
    expect(readState(filePath).counters).toEqual({ 'i~cx~mac': 1, 'j~cx~in~perm': 1 })
    await expect(reporter.runOnce()).resolves.toBe('sent')
    expect(fetch.calls).toHaveLength(1)
    expect(fetch.calls[0].url).toMatch(/\/i-cx~mac~1\/f-0\/h-0\?j=cx~in~perm~1$/)
    expect(JSON.stringify(fetch.calls)).not.toMatch(/example-person|Users|private\.invalid|EACCES|npm|output/)
  })

  it('sends one plain GET a day to the primary origin, without cookies, cache or redirects', async () => {
    const fetch = fakeFetch()
    const { reporter, setNow } = reporterWith({ fetchImpl: fetch.fetchImpl })
    reporter.record({ kind: 'hang', hang: 'stall' })

    await expect(reporter.runOnce()).resolves.toBe('sent')
    expect(fetch.calls).toHaveLength(1)
    expect(fetch.calls[0].url.startsWith('https://updatesnew.shenfengwl.fun/xingmang-manager/stats/v1/d-20261027/')).toBe(true)
    expect(pathOf(fetch.calls[0]).endsWith('/i-0/f-0/h-s~1')).toBe(true)
    expect(fetch.calls[0].init).toMatchObject({ method: 'GET', redirect: 'manual', credentials: 'omit', cache: 'no-store' })
    expect(fetch.calls[0].init.body).toBeUndefined()
    expect(fetch.calls[0].init.headers).toBeUndefined()
    expect(fetch.calls[0].init.signal).toBeInstanceOf(AbortSignal)

    // The same UTC day again: nothing more goes out, however often the app opens.
    await expect(reporter.runOnce()).resolves.toBe('skipped')
    setNow('2026-10-27T23:59:00Z')
    await expect(reporter.runOnce()).resolves.toBe('skipped')
    expect(fetch.calls).toHaveLength(1)

    // The next day sends again, with the counters already sent taken off.
    setNow('2026-10-28T00:01:00Z')
    await expect(reporter.runOnce()).resolves.toBe('sent')
    expect(fetch.calls).toHaveLength(2)
    expect(pathOf(fetch.calls[1])).toContain('/d-20261028/')
    expect(pathOf(fetch.calls[1]).endsWith('/i-0/f-0/h-0')).toBe(true)
  })

  it('falls back to the direct origin only when the primary cannot be reached', async () => {
    const onSendFailure = vi.fn()
    const fetch = fakeFetch((url) => (url.startsWith('https://updatesnew.shenfengwl.fun/') ? offline() : new Response('', { status: 404 })))
    const { reporter } = reporterWith({ fetchImpl: fetch.fetchImpl, onSendFailure })
    await expect(reporter.runOnce()).resolves.toBe('sent')
    expect(fetch.calls.map((call) => new URL(call.url).origin)).toEqual(['https://updatesnew.shenfengwl.fun', 'https://xm-direct.solov.cc'])
    expect(pathOf(fetch.calls[1])).toBe(pathOf(fetch.calls[0]))
    expect(onSendFailure).toHaveBeenCalledTimes(1)
  })

  it('limits overlapping checks to one delivery per UTC day', async () => {
    const fetch = fakeFetch()
    const { reporter } = reporterWith({ fetchImpl: fetch.fetchImpl })
    const results = await Promise.all([reporter.runOnce(), reporter.runOnce()])
    expect(fetch.calls).toHaveLength(1)
    expect(results.sort()).toEqual(['sent', 'skipped'])
  })

  it('keeps only the successful UTC day through opt-out, restart and another opt-in', async () => {
    const fetch = fakeFetch()
    let enabled = true
    const options = { fetchImpl: fetch.fetchImpl, isEnabled: () => enabled }
    const { reporter, filePath } = reporterWith(options)
    await expect(reporter.runOnce()).resolves.toBe('sent')
    reporter.record({ kind: 'hang', hang: 'stall' })
    await reporter.idle()
    enabled = false
    await reporter.discard()
    expect(readState(filePath)).toEqual({
      version: 1, lastSentDay: '20261027', attemptDay: null, attempts: 0, counters: {}, countersSince: null,
    })
    enabled = true
    await expect(reporter.runOnce()).resolves.toBe('skipped')
    reporter.stop()

    enabled = false
    const restarted = reporterWith(options)
    await restarted.reporter.discard()
    enabled = true
    restarted.reporter.record({ kind: 'hang', hang: 'unresponsive' })
    restarted.setNow('2026-10-27T23:59:59.999Z')
    await expect(restarted.reporter.runOnce()).resolves.toBe('skipped')
    expect(fetch.calls).toHaveLength(1)
    restarted.setNow('2026-10-28T00:00:00.000Z')
    await expect(restarted.reporter.runOnce()).resolves.toBe('sent')
    expect(fetch.calls).toHaveLength(2)
    expect(pathOf(fetch.calls[1])).toMatch(/\/h-w~1$/)
  })

  it('never follows a redirect and does not resend the day another way after one', async () => {
    const fetch = fakeFetch(() => new Response('', { status: 302, headers: { location: 'https://elsewhere.example/' } }))
    const { reporter } = reporterWith({ fetchImpl: fetch.fetchImpl })
    await expect(reporter.runOnce()).resolves.toBe('failed')
    expect(fetch.calls).toHaveLength(1)
  })

  it('does not count a server error from the direct forward as delivered', async () => {
    const fetch = fakeFetch((url) => (url.startsWith('https://updatesnew.shenfengwl.fun/') ? offline() : new Response('', { status: 502 })))
    const { reporter, filePath } = reporterWith({ fetchImpl: fetch.fetchImpl })
    await expect(reporter.runOnce()).resolves.toBe('failed')
    // The forward did not confirm delivery, but it may already have forwarded the request.
    expect(readState(filePath).lastSentDay).toBe('20261027')
    await expect(reporter.runOnce()).resolves.toBe('skipped')
    expect(fetch.calls).toHaveLength(2)
  })

  it('tries at most three times a day when nothing gets through', async () => {
    const fetch = fakeFetch(offline)
    const { reporter, setNow } = reporterWith({ fetchImpl: fetch.fetchImpl })
    for (let attempt = 0; attempt < usageMaxAttemptsPerDay; attempt += 1) await expect(reporter.runOnce()).resolves.toBe('failed')
    await expect(reporter.runOnce()).resolves.toBe('skipped')
    expect(fetch.calls).toHaveLength(usageMaxAttemptsPerDay * 2)
    setNow('2026-10-28T00:01:00Z')
    await expect(reporter.runOnce()).resolves.toBe('failed')
  })

  it('keeps counters that arrive while a send is on the way', async () => {
    let reporterRef: ReturnType<typeof createUsageStatsReporter> | null = null
    const fetch = fakeFetch(() => {
      reporterRef?.record({ kind: 'hang', hang: 'unresponsive' })
      return new Response('', { status: 404 })
    })
    const { reporter, filePath } = reporterWith({ fetchImpl: fetch.fetchImpl })
    reporterRef = reporter
    reporter.record({ kind: 'install', target: 'claude', category: 'network' })
    await expect(reporter.runOnce()).resolves.toBe('sent')
    await reporter.idle()
    expect(pathOf(fetch.calls[0])).toContain('/i-cc~net~1/')
    expect(readState(filePath)).toMatchObject({ lastSentDay: '20261027', counters: { 'h~w': 1 } })
  })

  it('drops counters a week old instead of sending them as today', async () => {
    const fetch = fakeFetch(() => new TypeError('fetch failed'))
    const { reporter, setNow } = reporterWith({ fetchImpl: fetch.fetchImpl })
    reporter.record({ kind: 'hang', hang: 'stall' })
    await reporter.idle()
    setNow('2026-11-04T04:00:00Z')
    await expect(reporter.runOnce()).resolves.toBe('failed')
    expect(pathOf(fetch.calls[0]).endsWith('/h-0')).toBe(true)
  })

  it('starts over from a damaged local file', async () => {
    const fetch = fakeFetch()
    const { reporter, filePath } = reporterWith({ fetchImpl: fetch.fetchImpl })
    fs.writeFileSync(filePath, '{"version":1,"lastSentDay":"20261027"')
    await expect(reporter.runOnce()).resolves.toBe('sent')
  })

  it('records and sends nothing once turned off, and removes what was kept', async () => {
    let enabled = true
    const fetch = fakeFetch()
    const { reporter, filePath } = reporterWith({ fetchImpl: fetch.fetchImpl, isEnabled: () => enabled })
    reporter.record({ kind: 'hang', hang: 'stall' })
    await reporter.idle()
    expect(fs.existsSync(filePath)).toBe(true)

    enabled = false
    reporter.record({ kind: 'hang', hang: 'stall' })
    await expect(reporter.runOnce()).resolves.toBe('disabled')
    expect(fs.existsSync(filePath)).toBe(false)
    expect(fetch.calls).toHaveLength(0)

    // Turned back on: the stall from before is gone, not saved up.
    enabled = true
    await expect(reporter.runOnce()).resolves.toBe('sent')
    expect(pathOf(fetch.calls[0]).endsWith('/h-0')).toBe(true)
  })

  it('removes what was kept as soon as the switch is turned off, without waiting for the timer', async () => {
    let enabled = true
    const fetch = fakeFetch()
    const { reporter, filePath } = reporterWith({ fetchImpl: fetch.fetchImpl, isEnabled: () => enabled })
    reporter.record({ kind: 'hang', hang: 'stall' })
    await reporter.idle()
    expect(fs.existsSync(filePath)).toBe(true)

    enabled = false
    await reporter.discard()
    expect(fs.existsSync(filePath)).toBe(false)
    expect(fetch.calls).toHaveLength(0)

    // Turned back on before the next check: the stall from before is not sent.
    enabled = true
    await expect(reporter.runOnce()).resolves.toBe('sent')
    expect(pathOf(fetch.calls[0]).endsWith('/h-0')).toBe(true)
  })

  it('does not send when the switch is turned off while the snapshot is being read', async () => {
    let enabled = true
    const fetch = fakeFetch()
    const { reporter } = reporterWith({
      fetchImpl: fetch.fetchImpl,
      isEnabled: () => enabled,
      collect: async () => {
        enabled = false
        return snapshot()
      },
    })
    await expect(reporter.runOnce()).resolves.toBe('disabled')
    expect(fetch.calls).toHaveLength(0)
  })

  it('does not try the fallback when reporting is disabled during the primary request', async () => {
    let enabled = true
    const fetch = fakeFetch(() => {
      enabled = false
      return offline()
    })
    const { reporter, filePath } = reporterWith({ fetchImpl: fetch.fetchImpl, isEnabled: () => enabled })
    const result = await reporter.runOnce()
    expect(fetch.calls).toHaveLength(1)
    expect(result).toBe('disabled')
    expect(readState(filePath)).toMatchObject({ lastSentDay: null, attemptDay: '20261027', attempts: 1, counters: {} })
  })

  it.each(['failure', 'success'])('ignores a late %s after reporting is turned off and back on', async (outcome) => {
    let enabled = true
    const onSendFailure = vi.fn()
    const fetch = fakeFetch((_url, calls) => {
      if (calls === 1) {
        enabled = false
        void reporter.discard()
        enabled = true
        reporter.record({ kind: 'hang', hang: 'stall' })
        if (outcome === 'failure') return offline()
      }
      return new Response('', { status: 404 })
    })
    const { reporter, filePath, setNow } = reporterWith({ fetchImpl: fetch.fetchImpl, isEnabled: () => enabled, onSendFailure })
    reporter.record({ kind: 'hang', hang: 'stall' })
    const result = await reporter.runOnce()
    await reporter.idle()
    expect(fetch.calls).toHaveLength(1)
    expect(fetch.calls[0].init.signal?.aborted).toBe(true)
    expect(result).toBe('disabled')
    expect(onSendFailure).not.toHaveBeenCalled()
    expect(readState(filePath)).toMatchObject({ lastSentDay: outcome === 'success' ? '20261027' : null, counters: { 'h~s': 1 } })
    if (outcome === 'success') {
      await expect(reporter.runOnce()).resolves.toBe('skipped')
      expect(fetch.calls).toHaveLength(1)
      setNow('2026-10-28T00:00:01Z')
    }
    await expect(reporter.runOnce()).resolves.toBe('sent')
    expect(pathOf(fetch.calls[1])).toContain('/h-s~1')
  })

  it('drops the old snapshot even if the switch is already back on when it arrives', async () => {
    const fetch = fakeFetch()
    let enabled = true
    const { reporter, filePath } = reporterWith({
      fetchImpl: fetch.fetchImpl,
      isEnabled: () => enabled,
      collect: async () => {
        enabled = false
        await reporter.discard()
        enabled = true
        return snapshot()
      },
    })
    reporter.record({ kind: 'hang', hang: 'stall' })
    const result = await reporter.runOnce()
    expect(fetch.calls).toHaveLength(0)
    expect(result).toBe('disabled')
    expect(fs.existsSync(filePath)).toBe(false)
  })

  it('clears a queued record when reporting is enabled and immediately disabled again', async () => {
    let enabled = false
    const { reporter, filePath } = reporterWith({ fetchImpl: fakeFetch().fetchImpl, isEnabled: () => enabled })
    await reporter.discard()
    enabled = true
    reporter.record({ kind: 'hang', hang: 'stall' })
    enabled = false
    await reporter.discard()
    await reporter.idle()
    expect(fs.existsSync(filePath)).toBe(false)
  })

  it('keeps only records since the last opt-out across arbitrary switch changes', async () => {
    await fc.assert(fc.asyncProperty(fc.array(fc.boolean(), { maxLength: 12 }), async (settings) => {
      let enabled = false
      let expected = 0
      const { reporter, filePath } = reporterWith({ fetchImpl: fakeFetch().fetchImpl, isEnabled: () => enabled })
      await reporter.discard()
      for (const setting of settings) {
        enabled = setting
        if (!enabled) void reporter.discard()
        reporter.record({ kind: 'hang', hang: 'stall' })
        expected = enabled ? expected + 1 : 0
      }
      await reporter.idle()
      if (expected) expect(readState(filePath).counters).toEqual({ 'h~s': expected })
      else expect(fs.existsSync(filePath)).toBe(false)
    }), { numRuns: 20 })
  })

  it('retries a failed deletion on the next disabled check', async () => {
    let enabled = true
    const onLocalFailure = vi.fn()
    const { reporter, filePath } = reporterWith({ fetchImpl: fakeFetch().fetchImpl, isEnabled: () => enabled, onLocalFailure })
    reporter.record({ kind: 'hang', hang: 'stall' })
    await reporter.idle()
    enabled = false
    const locked = new Error('busy')
    const remove = vi.spyOn(fs.promises, 'rm').mockRejectedValueOnce(locked)
    try {
      await reporter.discard()
      expect(onLocalFailure).toHaveBeenCalledWith(locked)
      expect(fs.existsSync(filePath)).toBe(true)
      await expect(reporter.runOnce()).resolves.toBe('disabled')
      expect(fs.existsSync(filePath)).toBe(false)
    } finally {
      remove.mockRestore()
    }
  })

  it('discards revoked counters before the first new record in a different process after a failed reset', async () => {
    const fetch = fakeFetch()
    let enabled = true
    const onLocalFailure = vi.fn()
    const { reporter, filePath } = reporterWith({ fetchImpl: fetch.fetchImpl, isEnabled: () => enabled, onLocalFailure })
    reporter.record({ kind: 'hang', hang: 'stall' })
    await reporter.idle()
    enabled = false
    const busy = new Error('busy')
    const replace = vi.spyOn(localData, 'writeAtomicSafeUtf8File').mockRejectedValue(busy)
    const remove = vi.spyOn(localData, 'removeSafeDataFile').mockRejectedValue(busy)
    try {
      await reporter.discard()
      expect(onLocalFailure).toHaveBeenCalledWith(busy)
      expect(readState(filePath).counters).toEqual({ 'h~s': 1 })
      enabled = true
      reporter.stop()
    } finally {
      replace.mockRestore()
      remove.mockRestore()
    }
    expect(fetch.calls).toHaveLength(0)

    const entry = path.join(directory, 'reporter.cjs')
    buildSync({
      entryPoints: ['electron/usage-stats-reporter.ts'], bundle: true, platform: 'node', outfile: entry,
      mainFields: ['module', 'main'],
    })
    const { stdout } = await promisify(execFile)(process.execPath, ['-e', `
      const { createUsageStatsReporter } = require(process.argv[1])
      const reporter = createUsageStatsReporter({
        filePath: process.argv[2],
        now: () => new Date('2026-10-27T04:00:00Z'),
        readBatch: () => '${newBatch}',
        collect: async () => JSON.parse(process.argv[3]),
        fetchImpl: async url => { console.log(new URL(url).pathname); return new Response('', { status: 404 }) },
      })
      reporter.record({ kind: 'hang', hang: 'unresponsive' })
      reporter.runOnce().then(result => console.log(result))
    `, entry, filePath, JSON.stringify(snapshot())], { windowsHide: true, timeout: 15_000 })
    expect(stdout.trim().split(/\r?\n/)).toEqual([expect.stringMatching(/\/h-w~1$/), 'sent'])
    expect(readState(filePath)).toMatchObject({ lastSentDay: '20261027', counters: {} })
  })

  it('blocks reporting without a durable reservation and keeps the previous delivery day', async () => {
    const fetch = fakeFetch()
    let enabled = true
    const options = { fetchImpl: fetch.fetchImpl, isEnabled: () => enabled }
    const { reporter } = reporterWith(options)
    await expect(reporter.runOnce()).resolves.toBe('sent')
    reporter.record({ kind: 'hang', hang: 'stall' })
    await reporter.idle()
    const replace = vi.spyOn(localData, 'writeAtomicSafeUtf8File').mockRejectedValue(new Error('busy'))
    const remove = vi.spyOn(localData, 'removeSafeDataFile').mockRejectedValue(new Error('busy'))
    const restarted = reporterWith({ ...options, readBatch: () => enabled ? newBatch : null })
    try {
      enabled = false
      await reporter.discard()
      reporter.stop()
      enabled = true
      await expect(restarted.reporter.runOnce()).resolves.toBe('skipped')
      restarted.setNow('2026-10-28T00:00:00Z')
      await expect(restarted.reporter.runOnce()).resolves.toBe('failed')
      expect(fetch.calls).toHaveLength(1)
    } finally {
      replace.mockRestore()
      remove.mockRestore()
    }
    restarted.reporter.stop()
    const recovered = reporterWith({ ...options, readBatch: () => enabled ? newBatch : null })
    recovered.reporter.start()
    try {
      await recovered.reporter.idle()
      expect(readState(recovered.filePath).counters).toEqual({})
      await expect(recovered.reporter.runOnce()).resolves.toBe('skipped')
      recovered.setNow('2026-10-28T00:00:00Z')
      await expect(recovered.reporter.runOnce()).resolves.toBe('sent')
      expect(pathOf(fetch.calls[1])).toMatch(/\/h-0$/)
    } finally {
      recovered.reporter.stop()
    }
  })

  it('cleans up a file left on disk at disabled startup before reporting can be re-enabled', async () => {
    const fetch = fakeFetch()
    const previous = reporterWith({ fetchImpl: fetch.fetchImpl })
    previous.reporter.record({ kind: 'hang', hang: 'stall' })
    await previous.reporter.idle()
    previous.reporter.stop()
    expect(fs.existsSync(previous.filePath)).toBe(true)
    let enabled = false
    const { reporter, filePath } = reporterWith({ fetchImpl: fetch.fetchImpl, isEnabled: () => enabled })
    reporter.start()
    try {
      enabled = true
      await reporter.idle()
      expect(fs.existsSync(filePath)).toBe(false)
      await expect(reporter.runOnce()).resolves.toBe('sent')
      expect(pathOf(fetch.calls[0])).toContain('/h-0')
    } finally {
      reporter.stop()
    }
  })

  it('records nothing once stopped for quitting', async () => {
    const { reporter, filePath } = reporterWith({ fetchImpl: fakeFetch().fetchImpl })
    reporter.stop()
    reporter.record({ kind: 'hang', hang: 'unresponsive' })
    await reporter.idle()
    expect(fs.existsSync(filePath)).toBe(false)
  })

  it('refuses a relative file path', () => {
    expect(() => createUsageStatsReporter({
      filePath: 'usage-stats.json',
      readBatch: () => initialBatch,
      collect: async () => snapshot(),
      fetchImpl: fakeFetch().fetchImpl,
    })).toThrow('绝对路径')
  })

  it('does not lose a reconnect that occurs during the previous check', async () => {
    const { problems } = reservedCounts()
    let release!: () => void
    const pending = new Promise<void>(resolve => { release = resolve })
    let started!: () => void
    const collecting = new Promise<void>(resolve => { started = resolve })
    const { reporter } = reporterWith({
      fetchImpl: vi.fn(), problems,
      collect: async () => {
        started()
        await pending
        throw new Error('unavailable snapshot')
      },
    })
    vi.useFakeTimers()
    reporter.start()
    const first = reporter.runOnce()
    await collecting
    reporter.onOnline()
    await vi.advanceTimersByTimeAsync(2_000)
    expect(problems.retry).toHaveBeenCalledTimes(1)
    release()
    await expect(first).resolves.toBe('failed')
    await vi.advanceTimersByTimeAsync(2_000)
    await reporter.idle()
    expect(problems.retry).toHaveBeenCalledTimes(2)
    reporter.stop()
  })

  it('coalesces reconnect and wake signals, retrying details even after the daily send', async () => {
    const fetch = fakeFetch()
    const { problems } = reservedCounts()
    const retry = vi.mocked(problems.retry)
    const { reporter } = reporterWith({ fetchImpl: fetch.fetchImpl, problems })
    expect(await reporter.runOnce()).toBe('sent')
    retry.mockClear()
    vi.useFakeTimers()
    reporter.start()
    await reporter.idle()
    reporter.onOnline()
    reporter.onOnline()
    await vi.advanceTimersByTimeAsync(2_000)
    await reporter.idle()
    expect(retry).toHaveBeenCalledTimes(1)
    expect(fetch.calls).toHaveLength(1)
    reporter.onOnline()
    reporter.stop()
    reporter.onOnline()
    await vi.advanceTimersByTimeAsync(10_000)
    expect(retry).toHaveBeenCalledTimes(1)
    expect(fetch.calls).toHaveLength(1)
  })

  it('waits before the first send and retries sooner after a failure', async () => {
    const initialDelayMs = 1000
    const retryDelayMs = 5000
    let noteRetry!: () => void
    const retryScheduled = new Promise<void>(resolve => { noteRetry = resolve })
    const realTimeout = globalThis.setTimeout
    const realClearTimeout = globalThis.clearTimeout
    const realTimers = new WeakSet<NodeJS.Timeout>()
    vi.useFakeTimers()
    const clockTimeout = globalThis.setTimeout
    const clockClearTimeout = globalThis.clearTimeout
    // Windows may briefly lock a file. A short rename retry must still run
    // while the test waits for real I/O with the reporter clock stopped.
    vi.stubGlobal('setTimeout', (callback: (...args: unknown[]) => void, ms = 0, ...args: unknown[]) => {
      if (ms === retryDelayMs) noteRetry()
      if (ms >= initialDelayMs) return clockTimeout(callback, ms, ...args)
      const timer = realTimeout(callback, ms, ...args)
      realTimers.add(timer)
      return timer
    })
    vi.stubGlobal('clearTimeout', (timer: NodeJS.Timeout) => {
      const cancel = realTimers.has(timer) ? realClearTimeout : clockClearTimeout
      cancel(timer)
    })
    const fetch = fakeFetch((_url, calls) => (calls <= 2 ? offline() : new Response('', { status: 404 })))
    let finishFailures: () => void
    const bothFailed = new Promise<void>((resolve) => { finishFailures = resolve })
    const { reporter, filePath } = reporterWith({
      fetchImpl: fetch.fetchImpl,
      initialDelayMs,
      retryDelayMs,
      intervalMs: 60_000,
      onSendFailure: () => { if (fetch.calls.length === 2) finishFailures() },
    })
    // idle() waits for queued disk writes, not the fetch. Let ready callbacks
    // run without stepping past the clock boundary under test.
    async function advance(ms: number) {
      await vi.advanceTimersByTimeAsync(ms)
      await reporter.idle()
      await vi.advanceTimersByTimeAsync(0)
    }
    reporter.start()
    await advance(999)
    expect(fetch.calls).toHaveLength(0)
    await advance(1)
    await bothFailed
    expect(fetch.calls).toHaveLength(2)
    // Both routes failed before connecting. Wait for the rollback write and
    // the actual scheduling of the retry before advancing the fake clock.
    await retryScheduled
    expect(readState(filePath)).toMatchObject({ lastSentDay: null, attemptDay: '20261027', attempts: 1 })
    await advance(4999)
    expect(fetch.calls).toHaveLength(2)
    await advance(1)
    expect(fetch.calls).toHaveLength(3)
    await reporter.idle()
    expect(readState(filePath).lastSentDay).toBe('20261027')
    reporter.stop()
    await advance(120_000)
    expect(fetch.calls).toHaveLength(3)
  })
})

describe('main process stall monitor', () => {
  it('counts a tick two to thirty seconds late, only while resumed', () => {
    vi.useFakeTimers()
    let now = 0
    const onStall = vi.fn()
    const monitor = createMainStallMonitor({ onStall, intervalMs: 1000, clock: () => now })
    monitor.resume()
    now = 1000
    vi.advanceTimersByTime(1000)
    expect(onStall).not.toHaveBeenCalled()
    // The timer fired three seconds after the last one: two seconds late.
    now = 4000
    vi.advanceTimersByTime(1000)
    expect(onStall).toHaveBeenCalledTimes(1)
    // A gap this long is the machine waking from sleep.
    now = 40_000
    vi.advanceTimersByTime(1000)
    expect(onStall).toHaveBeenCalledTimes(1)

    monitor.pause()
    now = 100_000
    vi.advanceTimersByTime(5000)
    expect(onStall).toHaveBeenCalledTimes(1)
    // Resuming starts measuring afresh rather than from before the pause.
    monitor.resume()
    now = 101_000
    vi.advanceTimersByTime(1000)
    expect(onStall).toHaveBeenCalledTimes(1)

    monitor.stop()
    monitor.resume()
    now = 110_000
    vi.advanceTimersByTime(5000)
    expect(onStall).toHaveBeenCalledTimes(1)
  })
})
