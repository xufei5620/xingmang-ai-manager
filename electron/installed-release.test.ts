import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import fc from 'fast-check'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  compareReleaseVersions,
  createLastRunVersionStore,
  hasPriorRunRecord,
  parseBundledReleaseNotes,
  readBundledReleaseNotes,
  resolveInstalledRelease,
} from './installed-release'

const directories: string[] = []

function temporaryDirectory(): string {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-installed-release-'))
  directories.push(directory)
  return directory
}

afterEach(() => {
  vi.restoreAllMocks()
  while (directories.length) fs.rmSync(directories.pop() as string, { recursive: true, force: true })
})

describe('installed release', () => {
  it('compares x.y.z versions numerically and refuses anything else', () => {
    expect(compareReleaseVersions('0.2.10', '0.2.9')).toBeGreaterThan(0)
    expect(compareReleaseVersions('0.2.9', '0.2.9')).toBe(0)
    expect(compareReleaseVersions('0.2.8', '0.3.0')).toBeLessThan(0)
    expect(compareReleaseVersions('0.2.9-beta', '0.2.8')).toBeNull()
    expect(compareReleaseVersions('0.2.9', '')).toBeNull()
  })

  it('reads only bare x.y.z with up to six digits a segment and returns the first difference', () => {
    expect(compareReleaseVersions('0.2.10', '0.2.7')).toBe(3)
    expect(compareReleaseVersions('2.0.0', '0.9.9')).toBe(2)
    expect(compareReleaseVersions('0.2.9', '0.3.0')).toBe(-1)
    expect(compareReleaseVersions('00.02.09', '0.2.9')).toBe(0)
    expect(compareReleaseVersions('123456.0.0', '0.0.0')).toBe(123456)
    expect(compareReleaseVersions('1234567.0.0', '0.0.0')).toBeNull()
    for (const value of ['v0.2.9', ' 0.2.9', '0.2.9\n', '0.2', '0.2.9.1', '0.2.9+build']) {
      expect(compareReleaseVersions(value, '0.2.9')).toBeNull()
      expect(compareReleaseVersions('0.2.9', value)).toBeNull()
    }
    expect(resolveInstalledRelease({ currentVersion: '0.2.9', recordedVersion: 'v0.2.8', hadPriorRun: true, notes: null }))
      .toEqual({ justUpdated: true, previousVersion: null, notes: null })
    expect(resolveInstalledRelease({ currentVersion: 'v0.2.9', recordedVersion: null, hadPriorRun: true, notes: null }))
      .toEqual({ justUpdated: false, previousVersion: null, notes: null })
  })

  it('treats a higher version than last run as just updated and names the previous one', () => {
    expect(resolveInstalledRelease({ currentVersion: '0.2.9', recordedVersion: '0.2.8', hadPriorRun: true, notes: ['改动'] }))
      .toEqual({ justUpdated: true, previousVersion: '0.2.8', notes: ['改动'] })
  })

  it('says nothing on an ordinary restart or after going back to an older version', () => {
    // 装回旧版本不是更新，说「已更新到」是假话。
    expect(resolveInstalledRelease({ currentVersion: '0.2.9', recordedVersion: '0.2.9', hadPriorRun: true, notes: null }).justUpdated).toBe(false)
    expect(resolveInstalledRelease({ currentVersion: '0.2.7', recordedVersion: '0.2.9', hadPriorRun: true, notes: null }).justUpdated).toBe(false)
  })

  it('without a record, only a machine that ran the app before counts as updated', () => {
    // 第一个带这项功能的版本发出去时老用户都没有记录；新装的机器连运行日志都没有。
    expect(resolveInstalledRelease({ currentVersion: '0.2.9', recordedVersion: null, hadPriorRun: true, notes: null }))
      .toEqual({ justUpdated: true, previousVersion: null, notes: null })
    expect(resolveInstalledRelease({ currentVersion: '0.2.9', recordedVersion: null, hadPriorRun: false, notes: null }).justUpdated).toBe(false)
    expect(resolveInstalledRelease({ currentVersion: '0.2.9', recordedVersion: 'garbage', hadPriorRun: false, notes: null }))
      .toEqual({ justUpdated: false, previousVersion: null, notes: null })
  })

  it('only accepts bundled notes written for the running version', () => {
    const content = JSON.stringify({ version: '0.2.9', notes: [' 一条改动。 ', 42, '', '另一条。'] })
    expect(parseBundledReleaseNotes(content, '0.2.9')).toEqual(['一条改动。', '另一条。'])
    // 上一次构建残留、被替换过的产物：宁可不显示也不把别的版本的改动说成这一版。
    expect(parseBundledReleaseNotes(content, '0.3.0')).toBeNull()
    expect(parseBundledReleaseNotes(JSON.stringify({ version: '0.2.9', notes: null }), '0.2.9')).toBeNull()
    expect(parseBundledReleaseNotes(JSON.stringify({ version: '0.2.9', notes: [] }), '0.2.9')).toBeNull()
    expect(parseBundledReleaseNotes('{', '0.2.9')).toBeNull()
  })

  it('bounds how many bundled notes and how much of each are kept', () => {
    const notes = Array.from({ length: 80 }, (_, index) => `${index}${'字'.repeat(1200)}`)
    const parsed = parseBundledReleaseNotes(JSON.stringify({ version: '0.2.9', notes }), '0.2.9')
    expect(parsed).toHaveLength(60)
    expect(parsed?.every((note) => note.length <= 1000)).toBe(true)
  })

  it('reads the bundled notes next to the compiled main process and survives a missing file', () => {
    const appPath = temporaryDirectory()
    expect(readBundledReleaseNotes(appPath, '0.2.9')).toBeNull()
    fs.mkdirSync(path.join(appPath, 'dist-electron'))
    fs.writeFileSync(path.join(appPath, 'dist-electron', 'release-notes.json'), JSON.stringify({ version: '0.2.9', notes: ['改动'] }))
    expect(readBundledReleaseNotes(appPath, '0.2.9')).toEqual(['改动'])
    fs.writeFileSync(path.join(appPath, 'dist-electron', 'release-notes.json'), 'x'.repeat(200 * 1024))
    expect(readBundledReleaseNotes(appPath, '0.2.9')).toBeNull()
  })

  it('recognises a machine that ran the app before by its runtime log or settings file', () => {
    const fresh = temporaryDirectory()
    expect(hasPriorRunRecord(fresh)).toBe(false)
    const withLog = temporaryDirectory()
    fs.mkdirSync(path.join(withLog, 'logs'))
    fs.writeFileSync(path.join(withLog, 'logs', 'runtime.jsonl'), '{}\n')
    expect(hasPriorRunRecord(withLog)).toBe(true)
    const withSettings = temporaryDirectory()
    fs.writeFileSync(path.join(withSettings, 'settings.json'), '{}')
    expect(hasPriorRunRecord(withSettings)).toBe(true)
  })

  it('remembers the last run version and degrades a damaged record to none', async () => {
    const filePath = path.join(temporaryDirectory(), 'last-run-version.json')
    const store = createLastRunVersionStore({ filePath })
    expect(store.read()).toBeNull()
    await store.write('0.2.9')
    expect(createLastRunVersionStore({ filePath }).read()).toBe('0.2.9')
    fs.writeFileSync(filePath, '{"version":1,"lastRunVersion":"../../x"}')
    expect(store.read()).toBeNull()
    fs.writeFileSync(filePath, 'not json')
    expect(store.read()).toBeNull()
    await expect(store.write('latest')).rejects.toThrow('版本号格式无效')
    expect(() => createLastRunVersionStore({ filePath: 'relative.json' })).toThrow('绝对路径')
  })

  it('remembers the highest version left behind independently of the last run until we return to it', async () => {
    const filePath = path.join(temporaryDirectory(), 'last-run-version.json')
    const store = () => createLastRunVersionStore({ filePath })
    // 旧版只写过 lastRunVersion。客户从 0.2.27 直升 1.0，第一次用 0.2.28 就是退回。
    fs.writeFileSync(filePath, JSON.stringify({ version: 1, lastRunVersion: '1.0.10' }))
    expect(store().readForLaunch('0.2.28')).toMatchObject({ recordedVersion: '1.0.10', rollbackFromVersion: '1.0.10' })
    await store().write('0.2.28')
    for (const version of ['0.2.28', '0.2.28', '1.0.9', '0.2.28']) {
      expect(store().readForLaunch(version).rollbackFromVersion).toBe('1.0.10')
      await store().write(version)
      expect(store().read()).toBe(version)
    }
    expect(store().readForLaunch('1.0.10').rollbackFromVersion).toBeNull()
    await store().write('1.0.11')
    expect(store().readForLaunch('1.0.11')).toMatchObject({ recordedVersion: '1.0.11', rollbackFromVersion: null })
    expect(store().readForLaunch('0.2.28').rollbackFromVersion).toBe('1.0.11')
  })

  it('survives older writers that replace the last-run file on restarts and intermediate upgrades', async () => {
    const directory = temporaryDirectory()
    const filePath = path.join(directory, 'last-run-version.json')
    const source = path.join(directory, 'rollback-from-version.json')
    const store = () => createLastRunVersionStore({ filePath })
    await store().write('0.2.27')
    await store().write('1.0.10')
    expect(fs.readdirSync(directory)).toEqual(['last-run-version.json'])
    await store().write('0.2.28')
    for (const version of ['0.2.28', '0.2.28', '1.0.8', '1.0.9', '0.2.28']) {
      fs.writeFileSync(filePath, JSON.stringify({ version: 1, lastRunVersion: version }))
      expect(store().readForLaunch('0.2.28').rollbackFromVersion).toBe('1.0.10')
      await store().write('0.2.28')
      expect(JSON.parse(fs.readFileSync(filePath, 'utf8'))).toEqual({ version: 1, lastRunVersion: '0.2.28' })
      expect(JSON.parse(fs.readFileSync(source, 'utf8'))).toEqual({ version: 1, rollbackFromVersion: '1.0.10' })
    }
    // 历史版已经写了本次的版本号，仍要清理独立的退回记录。
    fs.writeFileSync(filePath, JSON.stringify({ version: 1, lastRunVersion: '1.0.10' }))
    await store().write('1.0.10')
    expect(fs.existsSync(source)).toBe(false)
    fs.writeFileSync(filePath, JSON.stringify({ version: 1, lastRunVersion: '1.0.8' }))
    expect(store().readForLaunch('1.0.9').rollbackFromVersion).toBeNull()
  })

  it('keeps the only evidence of a rollback until its separate record is committed', async () => {
    const directory = temporaryDirectory()
    const filePath = path.join(directory, 'last-run-version.json')
    const source = path.join(directory, 'rollback-from-version.json')
    const original = JSON.stringify({ version: 1, lastRunVersion: '1.0.0' })
    fs.writeFileSync(filePath, original)
    fs.mkdirSync(source)
    const store = createLastRunVersionStore({ filePath })
    await expect(store.write('0.2.28')).rejects.toThrow()
    expect(fs.readFileSync(filePath, 'utf8')).toBe(original)
    fs.rmdirSync(source)
    await store.write('0.2.28')
    expect(store.readForLaunch('0.2.28').rollbackFromVersion).toBe('1.0.0')
  })

  it('does not clear the rollback record before successfully recording the restored version', async () => {
    const directory = temporaryDirectory()
    const filePath = path.join(directory, 'last-run-version.json')
    const source = path.join(directory, 'rollback-from-version.json')
    const original = JSON.stringify({ version: 1, rollbackFromVersion: '1.0.0' })
    fs.writeFileSync(source, original)
    fs.mkdirSync(filePath)
    const store = createLastRunVersionStore({ filePath })
    await expect(store.write('1.0.1')).rejects.toThrow()
    expect(fs.readFileSync(source, 'utf8')).toBe(original)
    fs.rmdirSync(filePath)
    await store.write('1.0.1')
    expect(store.read()).toBe('1.0.1')
    expect(fs.existsSync(source)).toBe(false)
  })

  it('retains a committed rollback source if replacing the last-run file fails halfway through launch', async () => {
    const directory = temporaryDirectory()
    const filePath = path.join(directory, 'last-run-version.json')
    const store = createLastRunVersionStore({ filePath })
    await store.write('1.0.0')
    const launch = store.readForLaunch('0.2.28')
    fs.renameSync(filePath, path.join(directory, 'original.json'))
    fs.mkdirSync(filePath)
    await expect(launch.persist()).rejects.toThrow()
    fs.rmdirSync(filePath)
    await store.write('0.2.28')
    expect(store.readForLaunch('0.2.28')).toMatchObject({ recordedVersion: '0.2.28', rollbackFromVersion: '1.0.0' })
  })

  it.each(['last-run-version.json', 'rollback-from-version.json'])('preserves both records when %s is locked until after launch', async (locked) => {
    const directory = temporaryDirectory()
    const filePath = path.join(directory, 'last-run-version.json')
    const source = path.join(directory, 'rollback-from-version.json')
    const lastRun = JSON.stringify({ version: 1, lastRunVersion: '1.0.8' })
    const rollback = JSON.stringify({ version: 1, rollbackFromVersion: '1.0.10' })
    fs.writeFileSync(filePath, lastRun)
    fs.writeFileSync(source, rollback)
    const store = () => createLastRunVersionStore({ filePath })
    const openSync = fs.openSync
    const lock = vi.spyOn(fs, 'openSync').mockImplementation((target, flags, mode) => {
      if (target === path.join(directory, locked)) throw Object.assign(new Error('busy'), { code: 'EBUSY' })
      return openSync(target, flags, mode)
    })
    const launch = store().readForLaunch('0.2.28')
    lock.mockRestore()
    // 读时占用，写时已解锁。不能把较低的来源盖上去，也不能只更新上次运行版本。
    const failure = await launch.persist().catch((error: unknown) => error)
    expect(fs.readFileSync(filePath, 'utf8')).toBe(lastRun)
    expect(fs.readFileSync(source, 'utf8')).toBe(rollback)
    expect(failure).toBeInstanceOf(Error)
    expect(launch).toMatchObject({
      rollbackRecordUnreadable: true,
      rollbackFromVersion: locked === 'last-run-version.json' ? '1.0.10' : '1.0.8',
    })
    const retry = store().readForLaunch('0.2.28')
    expect(retry).toMatchObject({ rollbackRecordUnreadable: false, rollbackFromVersion: '1.0.10' })
    await retry.persist()
    expect(store().read()).toBe('0.2.28')
    expect(fs.readFileSync(source, 'utf8')).toBe(rollback)
  })

  it.each([
    ['empty', ''],
    ['truncated', '{"version":1,'],
    ['oversized', ' '.repeat(4096) + '{"version":1,"lastRunVersion":"0.2.27"}'],
    ['unknown schema', '{"version":2,"lastRunVersion":"0.2.27"}'],
    ['missing field', '{"version":1}'],
    ['invalid version', '{"version":1,"lastRunVersion":"1.0.0+bad"}'],
  ])('never replaces a damaged last run or clears the rollback source on an apparent upgrade (%s)', async (_, content) => {
    const directory = temporaryDirectory()
    const filePath = path.join(directory, 'last-run-version.json')
    const source = path.join(directory, 'rollback-from-version.json')
    const rollback = JSON.stringify({ version: 1, rollbackFromVersion: '1.0.0' })
    fs.writeFileSync(filePath, content)
    fs.writeFileSync(source, rollback)
    const store = createLastRunVersionStore({ filePath })
    expect(store.read()).toBeNull()
    await expect(store.write('1.0.1')).rejects.toThrow()
    expect(fs.readFileSync(filePath, 'utf8')).toBe(content)
    expect(fs.readFileSync(source, 'utf8')).toBe(rollback)
    expect(store.readForLaunch('1.0.1').rollbackRecordUnreadable).toBe(true)
  })

  it('refuses to overwrite a malformed rollback source even if the last run looks like a rollback', async () => {
    const directory = temporaryDirectory()
    const filePath = path.join(directory, 'last-run-version.json')
    const source = path.join(directory, 'rollback-from-version.json')
    const lastRun = JSON.stringify({ version: 1, lastRunVersion: '1.0.8' })
    const damaged = '{"version":1,"rollbackFromVersion":"1.0.10'
    fs.writeFileSync(filePath, lastRun)
    fs.writeFileSync(source, damaged)
    const launch = createLastRunVersionStore({ filePath }).readForLaunch('0.2.28')
    await expect(launch.persist()).rejects.toThrow()
    expect(fs.readFileSync(filePath, 'utf8')).toBe(lastRun)
    expect(fs.readFileSync(source, 'utf8')).toBe(damaged)
    expect(launch).toMatchObject({ rollbackRecordUnreadable: true, rollbackFromVersion: '1.0.8' })
  })

  it('keeps a lone rollback source truncated at any offset and does not create a last run', async () => {
    const directory = temporaryDirectory()
    const filePath = path.join(directory, 'last-run-version.json')
    const source = path.join(directory, 'rollback-from-version.json')
    const record = JSON.stringify({ version: 1, rollbackFromVersion: '1.0.10' })
    await fc.assert(fc.asyncProperty(fc.nat({ max: record.length - 1 }), async (offset) => {
      const damaged = record.slice(0, offset)
      fs.writeFileSync(source, damaged)
      const launch = createLastRunVersionStore({ filePath }).readForLaunch('0.2.28')
      await expect(launch.persist()).rejects.toThrow()
      expect(launch.rollbackRecordUnreadable).toBe(true)
      expect(fs.existsSync(filePath)).toBe(false)
      expect(fs.readFileSync(source, 'utf8')).toBe(damaged)
    }), { numRuns: 16 })
  })

  it('does not mistake a non-directory ancestor for two absent records', () => {
    const directory = path.join(temporaryDirectory(), 'blocked')
    fs.writeFileSync(directory, 'file')
    const store = createLastRunVersionStore({ filePath: path.join(directory, 'last-run-version.json') })
    expect(store.readForLaunch('0.2.28').rollbackRecordUnreadable).toBe(true)
  })

  it('validates both version records separately and distinguishes missing records from unreadable ones', () => {
    const directory = temporaryDirectory()
    const filePath = path.join(directory, 'last-run-version.json')
    const source = path.join(directory, 'rollback-from-version.json')
    const store = createLastRunVersionStore({ filePath })
    const launch = () => store.readForLaunch('0.2.28')
    expect(launch()).toMatchObject({ recordedVersion: null, rollbackFromVersion: null, rollbackRecordUnreadable: false })
    fs.writeFileSync(filePath, JSON.stringify({ version: 1, lastRunVersion: '0.2.27' }))
    expect(launch()).toMatchObject({ recordedVersion: '0.2.27', rollbackFromVersion: null, rollbackRecordUnreadable: false })
    fs.writeFileSync(source, JSON.stringify({ version: 1, rollbackFromVersion: '99.9.9+bogus' }))
    expect(launch()).toMatchObject({ recordedVersion: '0.2.27', rollbackFromVersion: null, rollbackRecordUnreadable: true })
    fs.writeFileSync(filePath, JSON.stringify({ version: 1, lastRunVersion: {} }))
    fs.writeFileSync(source, JSON.stringify({ version: 1, rollbackFromVersion: '1.0.0' }))
    expect(launch()).toMatchObject({ recordedVersion: null, rollbackFromVersion: '1.0.0', rollbackRecordUnreadable: true })
  })
})
