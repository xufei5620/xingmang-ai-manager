import { randomUUID } from 'node:crypto'
import { existsSync, realpathSync } from 'node:fs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { readAppSettings, updateAppSettings } from '../app-settings'
import { createReportBudget, type ReportBudget } from '../crash-reporter'
import { problemReasonCodes } from '../problem-reports/codes'
import * as localData from '../safe-local-data'
import { createInstallFailureObserver, usageEventForOperation } from '../usage-stats'
import { createUsageStatsReporter } from '../usage-stats-reporter'
import { createProblemReports, type ProblemReports } from './problem-reports'

let directory: string
let settings: string
let file: string
let batch: string | null
const reporters: ProblemReports[] = []
const now = () => new Date('2026-12-28T00:05:00Z')
const metadata = { xingmangProblemReports: true, xingmangLocalBuild: false, xingmangTestingBuild: false, version: '0.9.58' }
const shown = { version: 2, workspace: 'test', problemReportingNoticeShown: true }
const hang = { kind: 'hang', hang: 'unexpectedExit' } as const
const install = { kind: 'install', target: 'codex', detail: { step: 'download', reason: 'interrupted' }, category: 'network' } as const

function open(fetchImpl: (url: string, init: RequestInit) => Promise<Response>, crashReportingEnabled?: () => boolean, budget?: ReportBudget) {
  const reports = createProblemReports({
    directory, readBatch: () => batch, fetchImpl, now, platform: 'win32', metadata, crashReportingEnabled, budget,
    env: {}, dsn: 'https://example123@demo.ingest.sentry.io/123',
  })!
  reporters.push(reports)
  return reports
}

beforeEach(async () => {
  directory = await mkdtemp(join(realpathSync.native(tmpdir()), 'problem-test-'))
  settings = join(directory, 'settings.json')
  file = join(directory, 'problem-reports.json')
  batch = randomUUID()
  await writeFile(settings, JSON.stringify(shown))
})

afterEach(async () => {
  for (const reports of reporters.splice(0)) {
    reports.stop()
    await reports.idle()
  }
  await rm(directory, { recursive: true, force: true })
})

describe('problem report bootstrap', () => {
  it('requires the delivery marker, a supported build and both existing reporting policies', () => {
    for (const patch of [
      { metadata: { ...metadata, xingmangProblemReports: false } }, { metadata: { version: '0.9.58' } },
      { metadata: { ...metadata, xingmangLocalBuild: true } }, { metadata: { ...metadata, xingmangTestingBuild: true } },
      { env: { CI: 'true' } }, { env: { XINGMANG_DISABLE_CRASH_REPORTING: '1' } },
      { env: { XINGMANG_DISABLE_USAGE_STATS: '1' } }, { platform: 'unsupported' },
    ]) {
      const reports = createProblemReports({
        directory, readBatch: () => batch, platform: 'linux', env: {}, dsn: '', metadata, now,
        fetchImpl: vi.fn(), ...patch,
      })
      expect(reports).toBeUndefined()
    }
  })

  it('ignores an absent, unreadable or revoked choice, even if a backup says yes', async () => {
    const fetchImpl = vi.fn(async () => new Response(null))
    await writeFile(settings + '.bak', JSON.stringify(shown))
    const reports = open(fetchImpl)
    for (const text of ['{}', '{', JSON.stringify({ ...shown, crashReporting: false }), JSON.stringify({ ...shown, crashReporting: 'yes' })]) {
      await writeFile(settings, text)
      reports.record(hang)
      await reports.idle()
    }
    batch = null
    await writeFile(settings, JSON.stringify(shown))
    reports.record(hang)
    await reports.idle()
    expect(fetchImpl).not.toHaveBeenCalled()
    expect(existsSync(file)).toBe(false)
  })

  it('requires the entire primary settings record even if a notice flag can be read', async () => {
    await writeFile(settings + '.bak', JSON.stringify({ ...shown, crashReporting: false }))
    const send = vi.fn(async () => new Response(null))
    const reports = open(send)
    for (const text of [
      JSON.stringify({ ...shown, workspace: undefined }),
      JSON.stringify({ ...shown, workspace: '  ' }),
      JSON.stringify({ ...shown, workspace: 1 }),
      JSON.stringify(shown).replace('{', '{"crashReporting":false,"crashReporting":true,'),
    ]) {
      await writeFile(settings, text)
      reports.record(install)
      await reports.idle()
      expect(send).not.toHaveBeenCalled()
      expect(await reports.prepareCounts('/stats')).toBeNull()
      expect(existsSync(file)).toBe(false)
    }
  })

  it('honors the live crash switch even when the primary record looks enabled', async () => {
    const send = vi.fn(async () => new Response(null))
    const reports = open(send, () => false)
    reports.start()
    reports.record(hang)
    await reports.idle()
    expect(send).not.toHaveBeenCalled()
    expect(await reports.prepareCounts('/stats')).toBeNull()
    expect(existsSync(file)).toBe(false)
  })

  it('does not retry a queued report if the application has fallen back to a disabled backup', async () => {
    const first = open(async () => { throw new Error('net::ERR_INTERNET_DISCONNECTED') })
    first.record(install)
    await first.idle()
    first.stop()
    await writeFile(settings + '.bak', JSON.stringify({ ...shown, crashReporting: false }))
    await writeFile(settings, JSON.stringify({ ...shown, workspace: null }))
    expect(readAppSettings(settings).crashReporting).toBe(false)
    const send = vi.fn(async () => new Response(null))
    const next = open(send)
    next.start()
    await next.idle()
    expect(send).not.toHaveBeenCalled()
    expect(await next.prepareCounts('/stats')).toBeNull()
    expect(existsSync(file)).toBe(false)
  })

  it('keeps installation and update failures distinct on both problem channels', async () => {
    const sent: string[] = []
    const reports = open(async (_url, init) => {
      sent.push(JSON.parse(String(init.body).split('\n')[2]).message)
      return new Response(null)
    })
    const observe = createInstallFailureObserver(operation => {
      const event = usageEventForOperation(operation)
      if (event) reports.record(event)
    })
    for (const task of ['install', 'update', 'update'] as const) {
      observe('codex', new Error('read ECONNRESET'), 'download', task)
    }
    await reports.idle()
    expect(sent).toEqual(['P01-cx-dl-cut', 'P02-cx-dl-cut'])
    expect((await reports.prepareCounts('/stats'))?.pathName)
      .toBe('/stats?p=1~20261228~0.9.58~windows~P01-cx-dl-cut~1_1~20261228~0.9.58~windows~P02-cx-dl-cut~1')
  })

  it('reports only the actual UTC days of pending exits within the last seven days', async () => {
    const sent: string[] = []
    const reports = open(async (_url, init) => {
      sent.push(JSON.parse(String(init.body).split('\n')[2]).extra.problem.day)
      return new Response(null)
    })
    const exitTimes = ['2026-12-18', '2026-12-21', '2026-12-22', '2026-12-27T23:59:59Z',
      '2026-12-27T23:59:59.500Z', '2026-12-29'].map(Date.parse)
    reports.record({ ...hang, exitTimes })
    await reports.idle()
    expect(sent).toEqual(['20261222', '20261227'])
    reports.record({ ...hang, exitTimes: [Date.parse('2026-12-28T00:01Z')] })
    await reports.idle()
    const counts = await reports.prepareCounts('/stats')
    expect(counts?.pathName.match(/2026\d{4}/g)).toEqual(['20261222', '20261227', '20261228'])
    await counts!.settle('sent')
    reports.record({ ...hang, exitTimes })
    await reports.idle()
    expect(sent).toEqual(['20261222', '20261227', '20261228'])
    expect(await reports.prepareCounts('/stats')).toBeNull()
  })

  it.each([429, 413, 302, 202])('leaves unscheduled details for the next launch after status %i or the delivery limit', async (status) => {
    const send = vi.fn(async () => new Response(null, { status }))
    const reports = open(send)
    const limit = status === 202 ? 20 : 1
    for (const reason of Object.values(problemReasonCodes).slice(0, limit + 1)) {
      reports.record({ code: `P03-cx-${reason}`, checks: {}, changes: [] })
    }
    reports.record(install)
    reports.retry()
    await reports.idle()
    expect(send).toHaveBeenCalledTimes(limit)
    reports.stop()
    const resumed = vi.fn(async () => new Response(null))
    const next = open(resumed)
    next.start()
    await next.idle()
    expect(resumed).toHaveBeenCalledTimes(2)
  })

  it('recovers a detail queued behind a stalled crash exactly once without waiting for the old process', async () => {
    const budget = createReportBudget()
    let release!: () => void
    const pending = new Promise<void>(resolve => { release = resolve })
    const crash = budget.send(() => true, async () => {
      await pending
      return 'sent'
    })
    let enqueued!: () => void
    const queued = new Promise<void>(resolve => { enqueued = resolve })
    const sendReport = budget.send
    budget.send = (...args) => {
      const result = sendReport(...args)
      enqueued()
      return result
    }
    const original = vi.fn(async () => new Response(null))
    const first = open(original, undefined, budget)
    try {
      first.record(install)
      await queued
      expect(await readFile(file, 'utf8')).toContain('P01-cx-dl-cut')
      first.stop()
      // A fresh process sees only the durable state, never a late cleanup by the old sender.
      const send = vi.fn(async () => new Response(null))
      const next = open(send)
      next.start()
      await next.idle()
      expect(send).toHaveBeenCalledTimes(1)
      next.retry()
      await next.idle()
      expect(send).toHaveBeenCalledTimes(1)
      expect((await next.prepareCounts('/stats'))?.pathName).toContain('P01-cx-dl-cut')
    } finally {
      release()
      await crash
      await first.idle()
    }
    expect(original).not.toHaveBeenCalled()
  })

  it('releases a detail overtaken by a fatal send during its durable reservation', async () => {
    const budget = createReportBudget(2)
    const send = vi.fn(async () => new Response(null))
    const reports = open(send, undefined, budget)
    const write = localData.writeAtomicSafeUtf8File
    const urgent = vi.fn(async () => 'sent' as const)
    const slow = vi.spyOn(localData, 'writeAtomicSafeUtf8File').mockImplementation(async (...args) => {
      await write(...args)
      if (args[0] === file && JSON.parse(args[1]).rows[0]?.detail?.attempt) {
        await budget.send(() => true, urgent, 'fatal')
      }
    })
    try {
      reports.record(install)
      await reports.idle()
      expect(urgent).toHaveBeenCalledOnce()
      expect(send).not.toHaveBeenCalled()
      expect(budget.available()).toBe(true)
    } finally {
      slow.mockRestore()
      reports.stop()
    }
    const next = open(send)
    next.start()
    await next.idle()
    expect(send).toHaveBeenCalledOnce()
  })

  it('writes before dispatch, retries offline details on restart and keeps counts on the original daily request', async () => {
    const offline = vi.fn(async () => { throw new Error('net::ERR_INTERNET_DISCONNECTED') })
    const first = open(offline)
    first.record(install)
    await first.idle()
    expect(offline).toHaveBeenCalledTimes(1)
    expect(await readFile(file, 'utf8')).toContain('P01-cx-dl-cut')
    first.stop()

    const sent: string[] = []
    const reports = open(async (_url, init) => {
      const payload = JSON.parse(String(init.body).split('\n')[2])
      const stored = await readFile(file, 'utf8')
      sent.push(stored.includes(payload.message) ? payload.message : 'missing')
      return new Response(null, { status: 202 })
    })
    const get = vi.fn(async (_url: string, _init: RequestInit) => new Response(null, { status: 404 }))
    const usage = createUsageStatsReporter({
      filePath: join(directory, 'usage-stats.json'), readBatch: () => batch, now, fetchImpl: get, problems: reports,
      collect: async () => ({
        appVersion: '0.9.58', os: 'w11', arch: 'x64', account: 'none', route: null, autoUpdate: true,
        update: { state: 'current' }, tools: { clis: {}, gemini: null, desktops: {} },
      }),
    })
    try {
      usage.record(hang)
      usage.start()
      usage.record(install)
      await usage.idle()
      expect(sent.sort()).toEqual(['P01-cx-dl-cut', 'P12-app-crash'])
      expect(await readFile(file, 'utf8')).not.toContain('checks')
      expect(await usage.runOnce()).toBe('sent')
      expect(get).toHaveBeenCalledTimes(1)
      const query = new URL(get.mock.calls[0][0]).search
      expect(query).toBe('?j=cx~dl~cut~1&p=1~20261228~0.9.58~windows~P01-cx-dl-cut~1_1~20261228~0.9.58~windows~P12-app-crash~1')
      expect(await readFile(file, 'utf8')).not.toContain('0.9.58')
    } finally {
      usage.stop()
    }
  })

  it.each(['crashes', 'usage'])('aborts in flight and clears both bodies and the baseline on %s opt-out', async (preference) => {
    await writeFile(settings, JSON.stringify(shown))
    const baseline = join(directory, 'problem-baseline.json')
    await writeFile(baseline, '{}')
    let started!: (signal: AbortSignal) => void
    const dispatched = new Promise<AbortSignal>((resolve) => { started = resolve })
    const reports = open(async (_url, init) => {
      started(init.signal!)
      return new Promise<Response>((_resolve, reject) => {
        init.signal!.addEventListener('abort', () => reject(new Error('cancelled')), { once: true })
      })
    })
    reports.start()
    reports.record(install)
    const signal = await dispatched
    const counts = await reports.prepareCounts('/stats')
    expect(counts).not.toBeNull()
    if (preference === 'crashes') await updateAppSettings(settings, { version: 2, crashReporting: false })
    else {
      batch = null
      await reports.discard()
    }
    expect(signal.aborted).toBe(true)
    expect(counts!.signal.aborted).toBe(true)
    await reports.idle()
    expect(JSON.parse(await readFile(file, 'utf8')).rows).toEqual([
      { day: '20261228', code: 'P01-cx-dl-cut', detail: null, count: null },
    ])
    expect(existsSync(baseline)).toBe(false)
    reports.stop()
  })

  it('does not resume delivery of old data if clearing during an opt-out failed', async () => {
    const offline = vi.fn(async () => { throw new Error('net::ERR_INTERNET_DISCONNECTED') })
    const reports = open(offline)
    reports.record(install)
    await reports.idle()
    const remove = vi.spyOn(localData, 'removeSafeDataFileSync').mockImplementation(() => { throw new Error('busy') })
    try {
      await reports.discard()
      expect(remove).toHaveBeenCalled()
      expect(await reports.prepareCounts('/stats')).toBeNull()
    } finally {
      remove.mockRestore()
    }
    reports.retry()
    await reports.idle()
    expect(offline).toHaveBeenCalledTimes(1)
    expect(existsSync(file)).toBe(false)
  })

  it.each(['marker', 'baseline', 'shutdown'])('revokes both channels and the baseline across an interrupted opt-out (%s)', async (failure) => {
    const baseline = join(directory, 'problem-baseline.json')
    const first = open(async () => { throw new Error('net::ERR_INTERNET_DISCONNECTED') })
    first.start()
    first.record(install)
    await first.idle()
    expect(await readFile(file, 'utf8')).toContain('P01-cx-dl-cut')
    await writeFile(baseline, 'old')
    if (failure === 'shutdown') first.stop()
    const write = localData.writeAtomicSafeUtf8File
    const remove = localData.removeSafeDataFile
    const removeSync = localData.removeSafeDataFileSync
    const blocked = (name: string) => {
      if ((failure === 'marker' && name.endsWith('.discard')) || (failure === 'baseline' && name === baseline)) {
        throw new Error('busy')
      }
    }
    const mockWrite = vi.spyOn(localData, 'writeAtomicSafeUtf8File').mockImplementation(async (...args) => {
      blocked(args[0])
      return write(...args)
    })
    const mockRemove = vi.spyOn(localData, 'removeSafeDataFile').mockImplementation(async (...args) => {
      blocked(args[0])
      return remove(...args)
    })
    const mockRemoveSync = vi.spyOn(localData, 'removeSafeDataFileSync').mockImplementation((...args) => {
      blocked(args[0])
      return removeSync(...args)
    })
    try {
      await updateAppSettings(settings, { version: 2, crashReporting: false })
      await first.idle()
      first.stop()
    } finally {
      mockWrite.mockRestore()
      mockRemove.mockRestore()
      mockRemoveSync.mockRestore()
    }
    await updateAppSettings(settings, { version: 2, crashReporting: true })
    // This base predates the UI that records the notice.
    await writeFile(settings, JSON.stringify({ ...JSON.parse(await readFile(settings, 'utf8')), problemReportingNoticeShown: true }))
    const send = vi.fn(async () => new Response(null))
    const next = open(send)
    next.start()
    await next.idle()
    expect(send).not.toHaveBeenCalled()
    expect(await next.prepareCounts('/stats')).toBeNull()
    expect(existsSync(baseline)).toBe(false)
    next.record(hang)
    await next.idle()
    expect(send).toHaveBeenCalledTimes(1)
  })

  it.each(['usage', 'crashes'])('keeps only deduplication for a delivered code when %s is disabled and re-enabled', async (kind) => {
    const send = vi.fn(async () => new Response(null))
    const reports = open(send)
    reports.start()
    reports.record(install)
    await reports.idle()
    await (await reports.prepareCounts('/stats'))!.settle('sent')
    if (kind === 'crashes') {
      await updateAppSettings(settings, { version: 2, crashReporting: false })
      await reports.idle()
      await updateAppSettings(settings, { version: 2, crashReporting: true })
    } else {
      batch = null
      await reports.discard()
      batch = randomUUID()
    }
    reports.stop()
    const next = open(send)
    next.start()
    next.record(install)
    next.record(hang)
    await next.idle()
    expect(send).toHaveBeenCalledTimes(2)
    expect((await next.prepareCounts('/stats'))?.pathName).toBe('/stats?p=1~20261228~0.9.58~windows~P12-app-crash~1')
  })

  it('forgets a baseline even if the previous consent had no pending reports to clear', async () => {
    const baseline = join(directory, 'problem-baseline.json')
    const first = open(vi.fn())
    first.start()
    await first.idle()
    await writeFile(baseline, 'old')
    first.stop()
    batch = randomUUID()
    const next = open(vi.fn())
    next.start()
    await next.idle()
    expect(existsSync(baseline)).toBe(false)
  })

  it('discards old data even if the marker cannot be created before shutdown', async () => {
    const first = open(async () => { throw new Error('net::ERR_INTERNET_DISCONNECTED') })
    first.record(install)
    await first.idle()
    const write = localData.writeAtomicSafeUtf8File
    const denied = vi.spyOn(localData, 'writeAtomicSafeUtf8File').mockImplementation(async (...args) => {
      if (args[0].endsWith('.discard')) throw new Error('busy')
      return write(...args)
    })
    try {
      await first.discard()
      first.stop()
    } finally {
      denied.mockRestore()
    }
    const send = vi.fn(async () => new Response(null))
    const next = open(send)
    next.start()
    await next.idle()
    expect(send).not.toHaveBeenCalled()
    expect(await next.prepareCounts('/stats')).toBeNull()
  })

  it('keeps a reserved count recoverable when only the details handoff was uncertain', async () => {
    const failed = vi.fn(async () => { throw new Error('connection reset') })
    const reports = open(failed)
    reports.record({ code: 'P07-cx-time', checks: { network: 'time' }, changes: ['endpoint'] })
    await reports.idle()
    reports.retry()
    await reports.idle()
    expect(failed).toHaveBeenCalledTimes(1)
    const counts = await reports.prepareCounts('/stats')
    expect(counts!.pathName).toBe('/stats?p=1~20261228~0.9.58~windows~P07-cx-time~1')
    await counts!.settle('unsent')
    expect((await reports.prepareCounts('/stats'))?.pathName).toBe(counts!.pathName)
  })

  it('does not recover stale problem data after a failed cleanup and a restart with the same usage batch', async () => {
    const reports = open(async () => { throw new Error('net::ERR_INTERNET_DISCONNECTED') })
    reports.record(install)
    await reports.idle()
    const remove = vi.spyOn(localData, 'removeSafeDataFileSync').mockImplementation(() => { throw new Error('busy') })
    try {
      await reports.discard()
      reports.stop()
    } finally {
      remove.mockRestore()
    }
    const fetchImpl = vi.fn(async () => new Response(null))
    const restarted = open(fetchImpl)
    restarted.start()
    await restarted.idle()
    expect(fetchImpl).not.toHaveBeenCalled()
    expect(await restarted.prepareCounts('/stats')).toBeNull()
    restarted.record(hang)
    await restarted.idle()
    expect(fetchImpl).toHaveBeenCalledTimes(1)
  })

  it('cancels a late write before dispatch when the switch changes during persistence', async () => {
    const fetchImpl = vi.fn(async () => new Response(null))
    const reports = open(fetchImpl)
    let started!: () => void
    const writing = new Promise<void>((resolve) => { started = resolve })
    let release!: () => void
    const resume = new Promise<void>((resolve) => { release = resolve })
    const write = localData.writeAtomicSafeUtf8File
    const slow = vi.spyOn(localData, 'writeAtomicSafeUtf8File').mockImplementation(async (...args) => {
      if (args[0] === file) {
        started()
        await resume
      }
      return write(...args)
    })
    try {
      reports.record(hang)
      await writing
      const cleared = reports.discard()
      release()
      await cleared
      await reports.idle()
      expect(fetchImpl).not.toHaveBeenCalled()
      expect(existsSync(file)).toBe(false)
    } finally {
      release()
      slow.mockRestore()
    }
  })
})
