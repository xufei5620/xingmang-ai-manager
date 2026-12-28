/**
 * 「这次启动是不是刚更新完」与「这一版改了什么」。
 *
 * 为什么要有：更新说明原来只在发现新版本那一刻由更新清单带下来（updater.ts 的
 * releaseNotesText）。用户点了「重启并安装」，软件消失又出现，界面和之前一模一样，
 * 他只能再去点一次「检查更新」确认自己真的在新版上。这里补上最后一步：主进程记住
 * 上次运行的版本号，版本升了就在这次启动的更新快照里带上一次性的标记，改动内容
 * 来自构建时写进包里的 dist-electron/release-notes.json（scripts/bundle-release-notes.cjs），
 * 不走网络，断网也能显示。
 *
 * 两条取舍：
 * - **只在版本升高时算「刚更新」**。装回旧版本不是更新，说「已更新到 0.2.7」是假话。
 * - **没有记录时，看这台机器以前有没有跑过本软件**（有没有运行日志）。第一个带这项
 *   功能的版本发出去时，所有老用户都还没有记录；一律当成新装会让这一版正好是那个
 *   什么都不说的版本。真正的新装没有运行日志，照旧什么都不说。
 *
 * 历史版每次都会重写整份 last-run-version.json。退回来源必须单独存，
 * 否则在两个版本之间切换一次，自动更新就会把刚退掉的版本装回来。
 */
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { isRecord } from './input-guards'
import { resolveRelocatedPath } from './relocated-folders'
import { assertSafeDataFile, ensureSafeDataDirectory, localPathPresentSync, readSafeUtf8FileSync, removeSafeDataFile, removeSafeDataFileSync, renameWithTransientRetrySync, SafeDataReadLimitError, writeAtomicSafeUtf8File } from './safe-local-data'
import type { InstalledRelease } from './updater'
import { compareVersionsBy, parseInstalledReleaseVersion } from './versions'

export type { InstalledRelease }

export const BUNDLED_RELEASE_NOTES_RELATIVE_PATH = ['dist-electron', 'release-notes.json'] as const
const MAX_BUNDLED_BYTES = 128 * 1024
// 与 scripts/bundle-release-notes.cjs 的上限一致（那边的测试钉住）：构建端条数超了直接报错，这里只防坏文件。
const MAX_NOTES = 60
const MAX_NOTE_LENGTH = 1000
const storeLabel = '上次运行版本记录'
const rollbackLabel = '退回前版本记录'
const upgradeLabel = '手动更新记录'
const upgradeFile = 'manual-upgrade.json'
const MAX_STORE_BYTES = 4 * 1024

/** a 比 b 新返回正数；任一边不是 x.y.z 返回 null。 */
export function compareReleaseVersions(a: string, b: string): number | null {
  return compareVersionsBy(parseInstalledReleaseVersion, a, b)
}

/**
 * 包里那份文件的版本必须等于正在运行的版本：一份对不上的说明（上一次构建残留、
 * 被替换过的产物）宁可不显示，也不能把别的版本的改动当成这一版说给用户听。
 */
export function parseBundledReleaseNotes(content: string, currentVersion: string): string[] | null {
  let value: unknown
  try {
    value = JSON.parse(content)
  } catch {
    return null
  }
  if (!isRecord(value) || value.version !== currentVersion || !Array.isArray(value.notes)) return null
  const notes = value.notes
    .slice(0, MAX_NOTES)
    .filter((note): note is string => typeof note === 'string')
    .map((note) => note.trim().slice(0, MAX_NOTE_LENGTH))
    .filter(Boolean)
  return notes.length > 0 ? notes : null
}

export function resolveBundledReleaseNotesPath(appPath: string): string {
  return path.join(path.resolve(appPath), ...BUNDLED_RELEASE_NOTES_RELATIVE_PATH)
}

/**
 * 这份文件在 app.asar 里（打包版）或 dist-electron 里（开发版编译后），是随程序
 * 一起签发的自家资产，不在用户可写区，所以走普通读取加大小上限，而不是
 * safe-local-data 那套针对用户数据目录的 reparse/硬链接检查（asar 虚拟文件也过不了那套）。
 */
export function readBundledReleaseNotes(appPath: string, currentVersion: string): string[] | null {
  try {
    const filePath = resolveBundledReleaseNotesPath(appPath)
    const stat = fs.statSync(filePath)
    if (!stat.isFile() || stat.size > MAX_BUNDLED_BYTES) return null
    return parseBundledReleaseNotes(fs.readFileSync(filePath, 'utf8'), currentVersion)
  } catch {
    return null
  }
}

/**
 * 运行日志每次启动都会写，所以它在不在就是「这台机器以前跑没跑过本软件」；用户在
 * 反馈页清过日志时再看一眼设置文件。必须在这次启动的 RuntimeLogStore 写第一条之前调用。
 */
export function hasPriorRunRecord(managerDataDirectory: string): boolean {
  return [path.join('logs', 'runtime.jsonl'), 'settings.json'].some((relative) => {
    try {
      return fs.statSync(path.join(managerDataDirectory, relative)).isFile()
    } catch {
      return false
    }
  })
}

export function resolveInstalledRelease(input: {
  currentVersion: string
  recordedVersion: string | null
  hadPriorRun: boolean
  notes: string[] | null
}): InstalledRelease {
  const recorded = input.recordedVersion !== null && parseInstalledReleaseVersion(input.recordedVersion) ? input.recordedVersion : null
  if (recorded === null) {
    return { justUpdated: input.hadPriorRun && parseInstalledReleaseVersion(input.currentVersion) !== null, previousVersion: null, notes: input.notes }
  }
  const comparison = compareReleaseVersions(input.currentVersion, recorded)
  return { justUpdated: comparison !== null && comparison > 0, previousVersion: recorded, notes: input.notes }
}

interface LaunchVersions {
  recordedVersion: string | null
  rollbackFromVersion: string | null
  /** 任一份记录读不准时，另一份只提供已知的退回依据，不能据此改写记录。 */
  rollbackRecordUnreadable: boolean
  persist(): Promise<void>
}

export interface LastRunVersionStore {
  /** 读不到、读坏了都返回 null。 */
  read(): string | null
  readForLaunch(currentVersion: string): LaunchVersions
  write(version: string): Promise<void>
}

// 下载完成和请求安装都不能证明装好了。只在确认安装时留下起点和目标，
// 下次启动必须真的跑在这个更高的版本上，才有依据重建损坏的记录。
export async function rememberManualUpgrade(directory: string, fromVersion: string, target: string): Promise<void> {
  const targetVersion = target.replace(/^v/, '')
  if ((compareReleaseVersions(targetVersion, fromVersion) ?? 0) <= 0) return
  ensureSafeDataDirectory(directory, upgradeLabel)
  const record = { version: 1, fromVersion, targetVersion }
  await writeAtomicSafeUtf8File(path.join(directory, upgradeFile), `${JSON.stringify(record)}\n`, upgradeLabel)
}

type VersionField = 'lastRunVersion' | 'rollbackFromVersion'

interface VersionRecord {
  version: string | null
  // 读不到不等于读坏。被占用、有链接或来自新版的记录，即使手动升级也不能动。
  state: 'ok' | 'damaged' | 'unavailable'
}

function readVersion(filePath: string, label: string, field: VersionField): VersionRecord {
  const damaged: VersionRecord = { version: null, state: 'damaged' }
  const unavailable: VersionRecord = { version: null, state: 'unavailable' }
  try {
    const content = readSafeUtf8FileSync(filePath, label, MAX_STORE_BYTES)
    // Windows 在上级是文件时也会报找不到路径，只有确认不存在才能按首次运行处理。
    if (content === null) return localPathPresentSync(filePath) ? unavailable : { version: null, state: 'ok' }
    const value: unknown = JSON.parse(content)
    if (!isRecord(value)) return damaged
    if (typeof value.version === 'number' && value.version > 1) return unavailable
    const version = value[field]
    return value.version === 1 && typeof version === 'string' && parseInstalledReleaseVersion(version)
      ? { version, state: 'ok' } : damaged
  } catch (error) {
    return error instanceof SyntaxError || error instanceof SafeDataReadLimitError ? damaged : unavailable
  }
}

function preserveDamagedVersion(filePath: string, label: string, field: VersionField): void {
  const source = resolveRelocatedPath(filePath)
  const backup = `${source}.corrupt-${randomUUID()}.bak`
  renameWithTransientRetrySync(source, backup, () => {
    if (resolveRelocatedPath(filePath) !== source || !assertSafeDataFile(source, label)
      || assertSafeDataFile(backup, label) || readVersion(source, label, field).state !== 'damaged') {
      throw new Error(`${label}已变化，已停止备份。`)
    }
  })
}

export function createLastRunVersionStore(options: { filePath: string }): LastRunVersionStore {
  if (!path.isAbsolute(options.filePath)) throw new Error('上次运行版本记录必须使用绝对路径。')
  const directory = path.dirname(options.filePath)
  const rollbackPath = path.join(directory, 'rollback-from-version.json')
  const upgradePath = path.join(directory, upgradeFile)
  const readLastRun = () => readVersion(options.filePath, storeLabel, 'lastRunVersion')
  function recoverManualUpgrade(currentVersion: string, lastRun: VersionRecord, source: VersionRecord): boolean {
    if (!localPathPresentSync(upgradePath)) return false
    try {
      const content = readSafeUtf8FileSync(upgradePath, upgradeLabel, MAX_STORE_BYTES)
      if (!content) return false
      const record: unknown = JSON.parse(content)
      if (!isRecord(record) || record.version !== 1 || typeof record.fromVersion !== 'string') return false
      const upgraded = record.targetVersion === currentVersion && (compareReleaseVersions(currentVersion, record.fromVersion) ?? 0) > 0
      if (upgraded) {
        if (lastRun.state === 'unavailable' || source.state === 'unavailable') return false
        if (lastRun.state === 'damaged') preserveDamagedVersion(options.filePath, storeLabel, 'lastRunVersion')
        if (source.state === 'damaged') preserveDamagedVersion(rollbackPath, rollbackLabel, 'rollbackFromVersion')
      }
      // 安装没成功也要作废，免得以后碰巧装到同一版时把旧请求当成新的。
      removeSafeDataFileSync(upgradePath, upgradeLabel)
      return upgraded
    } catch {
      // 文件被占用或备份失败时不覆盖原件，保留这次更新的依据供下次启动重试。
      return false
    }
  }
  function readForLaunch(currentVersion: string): LaunchVersions {
    const lastRun = readLastRun()
    const source = readVersion(rollbackPath, rollbackLabel, 'rollbackFromVersion')
    const recordedVersion = lastRun.version
    const storedSource = source.version
    const recovered = recoverManualUpgrade(currentVersion, lastRun, source)
    const rollbackRecordUnreadable = !recovered && (lastRun.state !== 'ok' || source.state !== 'ok')
    // 连退两次也保留较高的那一版；真正运行到它或更高版本时才恢复普通更新。
    let rollbackFromVersion: string | null = null
    for (const version of [recordedVersion, storedSource]) {
      if (version && (compareReleaseVersions(version, rollbackFromVersion ?? currentVersion) ?? 0) > 0) rollbackFromVersion = version
    }
    async function persist(): Promise<void> {
      if (!parseInstalledReleaseVersion(currentVersion)) throw new Error('版本号格式无效。')
      if (rollbackRecordUnreadable) throw new Error(`${lastRun.state !== 'ok' ? storeLabel : rollbackLabel}无法读取，已保留原记录。`)
      if (recordedVersion === currentVersion && storedSource === rollbackFromVersion) return
      ensureSafeDataDirectory(directory, storeLabel)
      // 两份各自原子替换。退回时，先保存来源，失败就不覆盖唯一证据。
      // 升回去时顺序相反，先记下已经运行的版本。任何一步中断，下次启动都能重试。
      if (rollbackFromVersion && rollbackFromVersion !== storedSource) {
        const source = { version: 1, rollbackFromVersion }
        await writeAtomicSafeUtf8File(rollbackPath, `${JSON.stringify(source)}\n`, rollbackLabel)
      }
      if (recordedVersion !== currentVersion) {
        const record = { version: 1, lastRunVersion: currentVersion }
        await writeAtomicSafeUtf8File(options.filePath, `${JSON.stringify(record)}\n`, storeLabel)
      }
      if (storedSource && !rollbackFromVersion) await removeSafeDataFile(rollbackPath, rollbackLabel)
    }
    return { recordedVersion, rollbackFromVersion, rollbackRecordUnreadable, persist }
  }
  return { read: () => readLastRun().version, readForLaunch, write: (version) => readForLaunch(version).persist() }
}
