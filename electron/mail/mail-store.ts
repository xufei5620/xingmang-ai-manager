import fs from 'node:fs'
import path from 'node:path'
import type { SafeStorageLike } from '../account-session-store'
import { readDirectoryEntries } from '../bounded-directory'
import { isRecord } from '../input-guards'
import { requireAccountRealm, requireRealmUserId, type RealmAccountOwner } from '../realm-account'
import { resolveRelocatedPath } from '../relocated-folders'
import { ensureSafeDataDirectory, findReparseComponent, localPathPresentSync, readSafeUtf8File, removeSafeDataFile, writeAtomicSafeUtf8File } from '../safe-local-data'
import { isSafeStorageUsable } from '../safe-storage-backend'
import { isMailRecordId, parseMailHistory, parseMailProfile, parseMailReminders, parseMailReport, parseReminderInbox, reportForStorage, type DeliveredReminder, type StoredMailHistory, type StoredProfile, type StoredReminder, type StoredReport } from './mail-records'

const label = '邮件汇报数据'
const MAX_PROFILE_BYTES = 4 * 1024 * 1024
const MAX_REMINDERS_BYTES = 4 * 1024 * 1024
export const MAX_REPORT_BYTES = 64 * 1024 * 1024
const MAX_HISTORY_BYTES = 64 * 1024 * 1024

/** 系统和 JSON 的报错里会带路径和内容，不往外带（I13）。 */
export class MailStoreError extends Error {
  constructor(message: string, readonly storageUnavailable = false) {
    super(message)
    this.name = 'MailStoreError'
  }
}

export interface StoredMailData {
  readonly profile: StoredProfile | null
  /** 有这份设置，但解不开、读不懂。跟从来没连过邮箱不是一回事。 */
  readonly isProfileLost: boolean
  readonly history?: StoredMailHistory
  readonly historyIssue?: 'newer' | 'unreadable'
  /** 原件又能读了，合入这段时间另存的交接记录后再清除副本。 */
  readonly recoveredHistory?: readonly StoredMailHistory[]
  readonly reports: readonly StoredReport[]
  readonly reminders: readonly StoredReminder[]
  readonly delivered?: readonly DeliveredReminder[]
}

/** 一个账号一份。整份加密：发件人、标题、正文、授权码、草稿、译文都在里面。 */
export interface MailStore {
  /** 系统不能加密：什么都不写，只留在内存，退出就没了。 */
  readonly sessionOnly: boolean
  /** 开机恢复登录被拒时只读这份，不读邮件、清理汇报或恢复历史。 */
  readProfile(): Promise<StoredProfile | null>
  /** 解不开、读不懂的汇报和提醒当没有，设置读不懂要说出来；硬盘读不出来就报错，不能当成空的又写回去。 */
  load(): Promise<StoredMailData>
  saveProfile(profile: StoredProfile): Promise<void>
  saveHistory(history: StoredMailHistory): Promise<void>
  saveReport(report: StoredReport): Promise<void>
  removeReport(reportId: string): Promise<void>
  /** 空的就把文件删掉。 */
  saveReminders(reminders: readonly StoredReminder[]): Promise<void>
  saveReminderInbox(delivered: readonly DeliveredReminder[]): Promise<void>
}

export interface MailStoreOptions {
  readonly userDataDirectory: string
  readonly storage: SafeStorageLike
  readonly owner: RealmAccountOwner
  /** 换了账号、退出登录以后，还没写完的不许再写进去。 */
  readonly isCurrent: () => boolean
  readonly now?: () => Date
}

const UNREADABLE_REPORT_MS = 8 * 86_400_000

export function createMailStore(options: MailStoreOptions): MailStore {
  const { storage, isCurrent } = options
  const owner = { realmId: requireAccountRealm(options.owner.realmId), userId: requireRealmUserId(options.owner.userId) }
  const directory = path.join(resolveRelocatedPath(options.userDataDirectory), 'mail-digest', 'v1', owner.realmId, `user-${owner.userId}`)
  const reportsDirectory = path.join(directory, 'reports')
  const profileFile = path.join(directory, 'profile.dat')
  // 不放在 reports 里，旧版清理汇报或重写设置时不能碰到它。
  const historyFile = path.join(directory, 'history.dat')
  let historyTarget = historyFile
  const mergedFiles: string[] = []
  const remindersFile = path.join(directory, 'reminders.dat')
  const inboxFile = path.join(directory, 'reminder-inbox.dat')
  const sessionOnly = !isSafeStorageUsable(storage)

  function reportFile(reportId: string): string {
    if (!isMailRecordId(reportId)) throw new MailStoreError('汇报编号无效')
    return path.join(reportsDirectory, `${reportId}.dat`)
  }

  async function guard<T>(message: string, work: () => Promise<T>): Promise<T> {
    try {
      return await work()
    } catch (error) {
      throw error instanceof MailStoreError ? error : new MailStoreError(message)
    }
  }

  /** null 是没有这份文件；`value` 是 null 时有文件但读不懂。 */
  async function read<T>(file: string, maximumBytes: number, parse: (value: unknown) => T | null): Promise<{ readonly value: T | null; readonly newer?: boolean } | null> {
    const content = await readSafeUtf8File(file, label, maximumBytes)
    if (content === null) {
      if (localPathPresentSync(file)) throw new MailStoreError('邮件汇报读取失败')
      return null
    }
    let data: unknown
    try {
      data = JSON.parse(storage.decryptString(Buffer.from(content, 'base64')))
    } catch {
      return { value: null }
    }
    // 里面写着是谁的，对不上不收：整个文件夹被拷到别的账号底下也打不开。
    if (!isRecord(data) || data.realmId !== owner.realmId || data.userId !== owner.userId) return { value: null }
    if (typeof data.version === 'number' && data.version > 1) return { value: null, newer: true }
    if (data.version !== 1) return { value: null }
    const newer = isRecord(data.content) && typeof data.content.version === 'number' && data.content.version > 1
    return { value: parse(data.content), newer }
  }

  async function write(file: string, content: unknown, maximumBytes: number, parse: (value: unknown) => unknown): Promise<void> {
    if (sessionOnly) return
    await guard('邮件汇报保存失败', async () => {
      const written = JSON.stringify({ version: 1, realmId: owner.realmId, userId: owner.userId, content })
      // 写进去、下次却读不懂，等于悄悄弄丢，不如这次就说没存成。
      if (parse((JSON.parse(written) as { content: unknown }).content) === null) throw new MailStoreError('邮件汇报保存失败')
      const encrypted = storage.encryptString(written).toString('base64')
      if (encrypted.length > maximumBytes) throw new MailStoreError('邮件汇报太大，无法保存')
      assertCurrent()
      ensureSafeDataDirectory(path.dirname(file), label)
      await writeAtomicSafeUtf8File(file, encrypted, label, {
        beforeReplace() {
          assertCurrent()
          if (findReparseComponent(file)) throw new MailStoreError('邮件汇报保存失败')
        },
      })
    })
  }

  function assertCurrent(): void {
    if (!isCurrent()) throw new MailStoreError('账号已切换')
  }

  function remove(file: string): Promise<void> {
    return guard('邮件汇报删除失败', async () => {
      if (!sessionOnly) await removeSafeDataFile(file, label)
    })
  }

  async function loadReports(): Promise<readonly StoredReport[]> {
    if (!localPathPresentSync(reportsDirectory)) return []
    if (findReparseComponent(reportsDirectory)) throw new MailStoreError('邮件汇报读取失败')
    const reports: StoredReport[] = []
    for (const entry of await readDirectoryEntries(reportsDirectory, 1_000, label)) {
      const reportId = /^(.+)\.dat$/.exec(entry.name)?.[1]
      if (!entry.isFile() || !isMailRecordId(reportId)) continue
      const file = reportFile(reportId)
      const found = await read(file, MAX_REPORT_BYTES, parseMailReport)
      if (found?.value?.reportId === reportId) reports.push(found.value)
      // 解不开的可能只是这次没拿到钥匙，先留着，过了保留的日子再删。
      else if (found && (options.now?.() ?? new Date()).getTime() - (await fs.promises.lstat(file)).mtimeMs > UNREADABLE_REPORT_MS) await remove(file)
    }
    return reports
  }

  async function loadHistory(): Promise<Pick<StoredMailData, 'history' | 'historyIssue' | 'recoveredHistory'>> {
    // 系统恢复以后原件可能重新读得出来。只向第一份能认的文件写，读不懂的原件和副本都不碰。
    // 文件名全由本机给出，限制连续换机时要试读的份数，不扫描整个目录。
    let history: StoredMailHistory | undefined
    let historyIssue: StoredMailData['historyIssue']
    const recoveredHistory: StoredMailHistory[] = []
    mergedFiles.length = 0
    historyTarget = ''
    for (let index = 0; index < 8; index += 1) {
      const file = index === 0 ? historyFile : path.join(directory, index === 1 ? 'history-recovery.dat' : `history-recovery-${index}.dat`)
      if (index > 0 && historyTarget && !localPathPresentSync(file)) continue
      const found = await read(file, MAX_HISTORY_BYTES, parseMailHistory)
      if (found?.value === null) {
        historyIssue = found.newer ? 'newer' : 'unreadable'
      } else if (!historyTarget) {
        historyTarget = file
        history = found?.value
      } else if (found) {
        recoveredHistory.push(found.value)
        mergedFiles.push(file)
      }
    }
    if (!historyTarget) throw new MailStoreError('无法保存新的邮件分析记录，请恢复原有记录后重试')
    return { ...(history && { history }), ...(historyIssue && { historyIssue }), ...(recoveredHistory.length && { recoveredHistory }) }
  }

  return {
    sessionOnly,
    readProfile() {
      return guard('邮箱设置读取失败', async () => {
        if (sessionOnly) return null
        if (findReparseComponent(directory)) throw new MailStoreError('邮箱设置读取失败')
        const profile = await read(profileFile, MAX_PROFILE_BYTES, parseMailProfile)
        if (profile?.newer || profile?.value === null) throw new MailStoreError('邮箱设置读取失败')
        return profile?.value ?? null
      })
    },
    load() {
      return guard('邮件汇报读取失败', async () => {
        if (findReparseComponent(directory)) throw new MailStoreError('邮件汇报读取失败')
        if (sessionOnly) {
          // 曾经连过的邮箱不能被当作第一次使用，否则重连后可能重复分析已经交过的信。
          if (localPathPresentSync(profileFile)) throw new MailStoreError('系统暂时无法解锁邮箱设置，请恢复系统加密后重启星芒', true)
          return { profile: null, isProfileLost: false, reports: [], reminders: [] }
        }
        const history = await loadHistory()
        const profile = await read(profileFile, MAX_PROFILE_BYTES, parseMailProfile)
        const reminders = await read(remindersFile, MAX_REMINDERS_BYTES, parseMailReminders)
        const inbox = await read(inboxFile, MAX_REMINDERS_BYTES, parseReminderInbox)
        if (inbox?.value === null) throw new MailStoreError('邮件提醒读取失败')
        return {
          profile: profile?.value ?? null, isProfileLost: profile !== null && profile.value === null,
          reports: await loadReports(), reminders: reminders?.value ?? [], ...history,
          ...(inbox && { delivered: inbox.value }),
        }
      })
    },
    saveProfile: (profile) => write(profileFile, profile, MAX_PROFILE_BYTES, parseMailProfile),
    async saveHistory(history) {
      await write(historyTarget, history, MAX_HISTORY_BYTES, parseMailHistory)
      for (const file of mergedFiles) {
        assertCurrent()
        await remove(file)
      }
      mergedFiles.length = 0
    },
    saveReport: (report) => write(reportFile(report.reportId), reportForStorage(report), MAX_REPORT_BYTES, parseMailReport),
    removeReport: (reportId) => remove(reportFile(reportId)),
    saveReminders: (reminders) => reminders.length === 0 ? remove(remindersFile) : write(remindersFile, { reminders }, MAX_REMINDERS_BYTES, parseMailReminders),
    saveReminderInbox: (delivered) => delivered.length === 0 ? remove(inboxFile) : write(inboxFile, { delivered }, MAX_REMINDERS_BYTES, parseReminderInbox),
  }
}
