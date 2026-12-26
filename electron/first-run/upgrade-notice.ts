import path from 'node:path'
import { isRecord } from '../input-guards'
import type { InstalledRelease } from '../installed-release'
import { ensureSafeDataDirectory, readSafeUtf8FileSync, writeAtomicSafeUtf8File } from '../safe-local-data'
import { parseInstalledReleaseVersion } from '../versions'
import type { FirstRunRelocationLink, FirstRunUpgradeNoticeSnapshot } from '../ui-bridge/core/first-run-contract'

const label = '升级提示记录'
const maxBytes = 4 * 1024
const dayMs = 24 * 60 * 60 * 1000
export const rollbackWindowDays = 7

interface UpgradeRecord {
  readonly previousVersion: string | null
  readonly detectedAt: string
  readonly seenAt: string | null
}

export interface UpgradeNoticeOptions {
  readonly filePath: string
  readonly currentVersion: string
  readonly installedRelease: Pick<InstalledRelease, 'justUpdated' | 'previousVersion'>
  readonly links: readonly FirstRunRelocationLink[]
  /** 真能退回去的那一版。还没有就传 null，界面不提退回。 */
  readonly rollbackTargetVersion: string | null
  readonly now?: () => Date
  readonly onWriteFailure?: (error: unknown) => void
}

export interface UpgradeNoticeController {
  snapshot(): FirstRunUpgradeNoticeSnapshot
  markSeen(): Promise<FirstRunUpgradeNoticeSnapshot>
  /** 记录写完（或写失败）时兑现，退出前等一下。 */
  whenSaved(): Promise<void>
}

function validDate(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 40 && Number.isFinite(Date.parse(value))
}

function readRecord(filePath: string): UpgradeRecord | null {
  try {
    const content = readSafeUtf8FileSync(filePath, label, maxBytes)
    if (content === null) return null
    const value: unknown = JSON.parse(content)
    if (!isRecord(value) || value.version !== 1 || !validDate(value.detectedAt)) return null
    if (value.seenAt !== null && !validDate(value.seenAt)) return null
    const previousVersion = typeof value.previousVersion === 'string' && parseInstalledReleaseVersion(value.previousVersion)
      ? value.previousVersion
      : null
    return { previousVersion, detectedAt: value.detectedAt, seenAt: value.seenAt }
  } catch {
    return null
  }
}

/** 从 0.x 升到 1.0 才算。没有上次版本、但这台电脑以前跑过的，也是 0.x：1.0 每次启动都会记版本。 */
export function crossedIntoFirstMajor(
  currentVersion: string,
  release: Pick<InstalledRelease, 'justUpdated' | 'previousVersion'>,
): boolean {
  const current = parseInstalledReleaseVersion(currentVersion)
  if (!release.justUpdated || !current || current[0] < 1) return false
  if (release.previousVersion === null) return true
  return parseInstalledReleaseVersion(release.previousVersion)?.[0] === 0
}

/**
 * 「刚从旧版升上来」只在升级后的第一次启动能看出来（上次运行版本随后就改成了 1.0）。客户那次没看就关了的，
 * 下次还得能看到，所以第一次看出来时就先记一笔，看过再补上时间。整机一份，换账号不再弹。
 */
export function createUpgradeNotice(options: UpgradeNoticeOptions): UpgradeNoticeController {
  if (!path.isAbsolute(options.filePath)) throw new Error('升级提示记录必须使用绝对路径。')
  const now = options.now ?? (() => new Date())
  let record = readRecord(options.filePath)
  let writing: Promise<void> = Promise.resolve()

  function save(next: UpgradeRecord): Promise<void> {
    record = next
    writing = writing.then(async () => {
      try {
        ensureSafeDataDirectory(path.dirname(options.filePath), label)
        await writeAtomicSafeUtf8File(options.filePath, `${JSON.stringify({ version: 1, ...next })}\n`, label)
      } catch (error) {
        // 记不下来只会让提示下次再出现一回，不能因此打不开首页。
        options.onWriteFailure?.(error)
      }
    })
    return writing
  }

  if (!record && crossedIntoFirstMajor(options.currentVersion, options.installedRelease)) {
    void save({ previousVersion: options.installedRelease.previousVersion, detectedAt: now().toISOString(), seenAt: null })
  }

  function snapshot(): FirstRunUpgradeNoticeSnapshot {
    const withinWindow = record !== null && now().getTime() - Date.parse(record.detectedAt) < rollbackWindowDays * dayMs
    const visible = record !== null && record.seenAt === null && withinWindow
    const rollbackTargetVersion = record && withinWindow ? options.rollbackTargetVersion : null
    return {
      visible,
      previousVersion: record?.previousVersion ?? null,
      upgradedForMajor: '1.0',
      seen: record !== null && record.seenAt !== null,
      seenAt: record?.seenAt ?? null,
      relocationLinks: record
        ? options.links.filter((link) => link.kind !== 'rollback-guide' || rollbackTargetVersion !== null)
        : [],
      rollbackWindowDays,
      rollbackTargetVersion,
      customerMessage: visible ? '原有的工具配置、登录和历史作品均已保留。' : '',
    }
  }

  return {
    snapshot,
    async markSeen() {
      if (record && record.seenAt === null) await save({ ...record, seenAt: now().toISOString() })
      return snapshot()
    },
    whenSaved: () => writing,
  }
}
