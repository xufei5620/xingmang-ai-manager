import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { readdirSync, realpathSync, writeFileSync } from 'node:fs'
import { link, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { buildSync } from 'esbuild'
import fc from 'fast-check'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { installTargetCodes } from '../install-failure-codes'
import { problemReasonCodes } from './codes'
import { createProblemStore } from './store'
import type { ProblemReport } from './types'

const disk = vi.hoisted(() => ({ tries: 0, held: undefined as Promise<void> | undefined, writing: false }))

vi.mock('../recovery-lock', async (load) => {
  const real = await load<typeof import('../recovery-lock')>()
  return {
    ...real,
    tryRecoveryLock(...args: Parameters<typeof real.tryRecoveryLock>) {
      disk.tries += 1
      return real.tryRecoveryLock(...args)
    }
  }
})

vi.mock('../safe-local-data', async (load) => {
  const real = await load<typeof import('../safe-local-data')>()
  return {
    ...real,
    async writeAtomicSafeUtf8File(...args: Parameters<typeof real.writeAtomicSafeUtf8File>) {
      if (disk.held) {
        disk.writing = true
        await disk.held
      }
      return real.writeAtomicSafeUtf8File(...args)
    }
  }
})

const report: ProblemReport = {
  schema: 1, count: 1, day: '20261228', version: '1.0.0', os: 'windows', code: 'P01-cx-dl-cut',
  checks: { os: 'ok', runtime: 'na', tool: 'bad', disk: 'na' }, changes: ['version']
}
const second: ProblemReport = { ...report, code: 'P01-cx-dl-net' }
const token = '1~20261228~1.0.0~windows~P01-cx-dl-cut~1'

let directory: string
let file: string
let batch: string | null
let now: Date

function open(readBatch = () => batch) {
  return createProblemStore({ directory, readBatch, now: () => now })
}

beforeEach(async () => {
  directory = await mkdtemp(join(realpathSync.native(tmpdir()), 'problem-store-'))
  file = join(directory, 'problem-reports.json')
  batch = randomUUID()
  now = new Date('2026-12-28T23:59:59Z')
})

afterEach(async () => {
  Object.assign(disk, { held: undefined, writing: false })
  await rm(directory, { force: true, recursive: true })
})

describe('problem report store', () => {
  it('starts its next save only after the one before it, however slow that write is', async () => {
    let finish: () => void = () => { throw new Error('not writing') }
    disk.held = new Promise(resolve => { finish = resolve })
    disk.tries = 0
    const store = open()
    const saved = Promise.all([store.record(report), store.record(second)])
    await vi.waitFor(() => expect(disk.writing).toBe(true))
    // Long enough for a second save to try the lock several times.
    await new Promise(resolve => setTimeout(resolve, 100))
    expect(disk.tries).toBe(1)
    finish()
    expect(await saved).toEqual([true, true])
    expect((await store.reserveDetail())?.report).toEqual(report)
    expect((await store.reserveDetail())?.report).toEqual(second)
  })

  it('still saves the next report after one of its own saves failed', async () => {
    const store = open()
    await writeFile(file, 'not a queue')
    await expect(store.record(report)).rejects.toThrow()
    await rm(file)
    expect(await store.record(report)).toBe(true)
  })

  it('deduplicates an entire UTC day across reopenings and reserves each channel independently', async () => {
    expect(await open().record(report)).toBe(true)
    expect(await open().record({ ...report, version: '1.0.1' })).toBe(false)
    const detail = await open().reserveDetail()
    expect(detail?.report).toEqual(report)
    expect(await open().reserveDetail()).toBeNull()
    await detail!.settle('sent')
    expect(await readFile(file, 'utf8')).not.toContain('checks')
    const counts = await open().reserveCounts('/stats')
    expect(counts?.pathName).toBe('/stats?p=' + token)
    await counts!.settle('sent')
    expect(await readFile(file, 'utf8')).not.toContain(report.version)
    expect(await open().record(report)).toBe(false)
    expect(await open().reserveDetail()).toBeNull()
    expect(await open().reserveCounts('/stats')).toBeNull()
    now = new Date('2026-12-29T00:00:00Z')
    expect(await open().record({ ...report, day: '20261229' })).toBe(true)
    expect(await readFile(file, 'utf8')).not.toContain(report.day)
    now = new Date('2026-12-28T10:00:00Z')
    expect(await open().record(report)).toBe(false)
    expect(await open().reserveDetail()).toBeNull()
    now = new Date('2026-12-29T00:05:00Z')
    expect((await open().reserveDetail())?.report.day).toBe('20261229')
  })

  it('does not resend ambiguous attempts, including after a missing or late receipt', async () => {
    await open().record(report)
    const detail = await open().reserveDetail()
    const counts = await open().reserveCounts('/stats')
    await counts!.settle('unsent')
    expect(await open().reserveDetail()).toBeNull()
    const retry = await open().reserveCounts('/stats')
    expect(retry?.pathName).toBe('/stats?p=' + token)
    await retry!.settle('unknown')
    await retry!.settle('unsent')
    await counts!.settle('unsent')
    expect(await open().reserveCounts('/stats')).toBeNull()
    await detail!.settle('unsent')
    expect((await open().reserveDetail())?.report).toEqual(report)
    expect(await open().reserveDetail()).toBeNull()
  })

  it('accepts receipts but never starts delivery while the clock has moved backwards', async () => {
    await open().record(report)
    const detail = await open().reserveDetail()
    const counts = await open().reserveCounts('/stats')
    now = new Date('2026-12-27T23:59:59Z')
    await detail!.settle('unsent')
    await counts!.settle('sent')
    expect(await open().reserveDetail()).toBeNull()
    now = new Date('2026-12-28T12:00:00Z')
    expect((await open().reserveDetail())?.report).toEqual(report)
    expect(await open().reserveCounts('/stats')).toBeNull()
    expect(await readFile(file, 'utf8')).toContain('"count":null')
  })

  it('keeps the original j and reserves only whole records within 1500 bytes', async () => {
    await open().record(report)
    await open().record(second)
    const prefix = '/stats?j='.padEnd(1500 - token.length - 3, 'a')
    expect(await open().reserveCounts(prefix + 'a')).toBeNull()
    const first = await open().reserveCounts(prefix)
    expect(first?.pathName).toBe(prefix + '&p=' + token)
    const rest = await open().reserveCounts('/stats')
    expect(rest?.pathName).toBe('/stats?p=' + token.replace('cut', 'net'))
    await first!.settle('unsent')
    await rest!.settle('unsent')
    const both = await open().reserveCounts('/stats?j=old')
    expect(both?.pathName).toBe('/stats?j=old&p=' + token + '_' + token.replace('cut', 'net'))
    await both!.settle('sent')
    expect(await open().reserveCounts('/stats')).toBeNull()
    expect((await open().reserveDetail())?.report).toEqual(report)
    expect((await open().reserveDetail())?.report).toEqual(second)
  })

  it('keeps seven UTC days including today and never backfills a new event', async () => {
    expect(await open().record({ ...report, day: '20261227' })).toBe(false)
    expect(await open().record({ ...report, day: '20261229' })).toBe(false)
    await open().record(report)
    now = new Date('2027-01-03T23:59:59Z')
    const counts = await open().reserveCounts('/stats')
    expect(counts?.pathName).toBe('/stats?p=' + token)
    now = new Date('2027-01-04T00:00:00Z')
    expect(await open().reserveDetail()).toBeNull()
    await counts!.settle('unsent')
    expect(await open().reserveCounts('/stats')).toBeNull()
    expect(await readFile(file, 'utf8')).not.toContain(report.day)
  })

  it('drops the 101st distinct code without evicting a pending body', async () => {
    const reports: ProblemReport[] = []
    for (const tool of Object.values(installTargetCodes)) {
      if (tool === 'oc') continue
      for (const reason of Object.values(problemReasonCodes)) {
        reports.push({ ...report, checks: {}, code: `P03-${tool}-${reason}` })
      }
    }
    const store = open()
    for (const item of reports.slice(0, 100)) expect(await store.record(item)).toBe(true)
    expect(await store.record(reports[100])).toBe(false)
    expect((await open().reserveDetail())?.report).toEqual(reports[0])
    now = new Date('2027-01-04T00:00:00Z')
    expect(await store.record({ ...reports[100], day: '20270104' })).toBe(true)
  })

  it.each(['detail', 'count'] as const)('remembers an ambiguous %s across opt-out but drops all pending bodies', async (channel) => {
    const store = open()
    await store.record(report)
    const slot = channel === 'detail' ? await store.reserveDetail() : await store.reserveCounts('/stats')
    await slot!.settle('unknown')
    await store.record(second)
    batch = null
    await store.clear()
    batch = randomUUID()
    const resumed = open()
    expect(await resumed.record(report)).toBe(false)
    expect(JSON.parse(await readFile(file, 'utf8')).rows).toEqual([
      { day: report.day, code: report.code, detail: null, count: null },
    ])
    expect(await resumed.reserveDetail()).toBeNull()
    expect(await resumed.reserveCounts('/stats')).toBeNull()
    expect(await resumed.record(second)).toBe(true)
  })

  it('keeps receipts even when the switch changes before either local acknowledgement', async () => {
    const store = open()
    await store.record(report)
    const detail = await store.reserveDetail()
    const counts = await store.reserveCounts('/stats')
    batch = randomUUID()
    const resumed = open()
    expect(await resumed.record(report)).toBe(false)
    await detail!.settle('sent')
    await counts!.settle('sent')
    expect(await resumed.reserveDetail()).toBeNull()
    expect(await resumed.reserveCounts('/stats')).toBeNull()
    expect(await resumed.record(report)).toBe(false)
  })

  it('clears definitely unsent reports and allows a fresh occurrence after re-enabling', async () => {
    const store = open()
    await store.record(report)
    await (await store.reserveDetail())!.settle('unsent')
    await (await store.reserveCounts('/stats'))!.settle('unsent')
    batch = null
    await store.clear()
    await expect(readFile(file)).rejects.toMatchObject({ code: 'ENOENT' })
    batch = randomUUID()
    expect(await store.record(report)).toBe(true)
    expect((await store.reserveDetail())?.report).toEqual(report)
  })

  it('clears while disabled and fences previous receipts after re-enabling', async () => {
    const store = open()
    await store.record(report)
    const detail = await store.reserveDetail()
    const counts = await store.reserveCounts('/stats')
    batch = null
    await store.clear()
    await counts!.settle('unsent')
    expect(await store.record(report)).toBe(false)
    expect(await store.reserveCounts('/stats')).toBeNull()
    expect(JSON.parse(await readFile(file, 'utf8')).rows).toEqual([
      { day: report.day, code: report.code, detail: null, count: null },
    ])
    batch = randomUUID()
    expect(await store.record(report)).toBe(false)
    expect(await store.record(second)).toBe(true)
    const newDetail = await store.reserveDetail()
    expect(newDetail?.report).toEqual(second)
    await detail!.settle('unsent')
    expect(await store.reserveDetail()).toBeNull()
    await newDetail!.settle('unsent')
    batch = randomUUID()
    expect(await open().reserveDetail()).toBeNull()
    expect(await open().reserveCounts('/stats')).toBeNull()
    expect(await open().record(second)).toBe(true)
    expect((await store.reserveDetail())?.report).toEqual(second)
  })

  it('aborts a staged reservation on opt-out without overwriting the last good file', async () => {
    await open().record(report)
    const before = await readFile(file)
    const store = open(() => {
      if (readdirSync(directory).some(name => name.endsWith('.tmp'))) batch = null
      return batch
    })
    expect(await store.reserveDetail().catch(() => null)).toBeNull()
    expect(batch).toBeNull()
    expect(await readFile(file)).toEqual(before)
    expect(readdirSync(directory).some(name => name.endsWith('.tmp'))).toBe(false)
  })

  it('does not replace a file changed by another writer during staging', async () => {
    await open().record(report)
    const store = open(() => {
      if (readdirSync(directory).some(name => name.endsWith('.tmp'))) writeFileSync(file, 'changed')
      return batch
    })
    await expect(store.reserveDetail()).rejects.toThrow()
    expect(await readFile(file, 'utf8')).toBe('changed')
  })

  it('does not trust corrupt or linked state and never replaces it during reporting', async () => {
    await open().record(report)
    const valid = await readFile(file, 'utf8')
    for (const corrupt of ['{', valid.replace('P01-cx-dl-cut', 'not-a-code'), 'X'.repeat(256 * 1024)]) {
      await writeFile(file, corrupt)
      await expect(open().record(second)).rejects.toThrow()
      await expect(open().reserveCounts('/stats')).rejects.toThrow()
      expect(await readFile(file, 'utf8')).toBe(corrupt)
    }
    await writeFile(file, valid)
    await link(file, join(directory, 'other'))
    await expect(open().reserveDetail()).rejects.toThrow()
    await expect(open().clear()).rejects.toThrow()
    expect(await readFile(file, 'utf8')).toBe(valid)
  })

  it('stores only rebuilt fields even with random additional input', async () => {
    await fc.assert(fc.asyncProperty(fc.jsonValue(), async extra => {
      expect(await open().record({ ...report, ...{ extra } })).toBe(true)
      expect(await readFile(file, 'utf8')).not.toContain('"extra"')
      const detail = await open().reserveDetail()
      expect(detail?.report).toEqual(report)
      // No network request was made. Leave the next sample a fresh occurrence.
      await detail!.settle('unsent')
      await open().clear()
      await expect(readFile(file)).rejects.toMatchObject({ code: 'ENOENT' })
    }), { numRuns: 5 })
  })

  it('grants a single reservation to concurrent processes even if a sender exits', async () => {
    const entry = join(directory, 'peer.cjs')
    buildSync({
      entryPoints: ['electron/problem-reports/store.ts'], bundle: true, platform: 'node', outfile: entry,
      mainFields: ['module', 'main']
    })
    const peer = async () => promisify(execFile)(process.execPath, ['-e', `
      const { createProblemStore } = require(process.argv[1])
      const store = createProblemStore({
        directory: process.argv[2], readBatch: () => process.argv[3], now: () => new Date(process.argv[4])
      })
      ;(async () => {
        const saved = await store.record(JSON.parse(process.argv[5]))
        const held = await store.reserveDetail()
        console.log(JSON.stringify([saved, !!held]))
      })()
    `, entry, directory, String(batch), now.toISOString(), JSON.stringify(report)], { timeout: 15000, windowsHide: true })
    const results = (await Promise.all([peer(), peer()])).map(({ stdout }) => JSON.parse(stdout))
    expect(results.filter(([saved]) => saved)).toHaveLength(1)
    expect(results.filter(([, held]) => held)).toHaveLength(1)
    expect(await open().reserveDetail()).toBeNull()
    expect((await open().reserveCounts('/stats'))?.pathName).toBe('/stats?p=' + token)
  })
})
