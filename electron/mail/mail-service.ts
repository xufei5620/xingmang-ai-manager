import { createHash, randomUUID } from 'node:crypto'
import { localSlot, nextRunAt, type AutomationSchedule } from '../automations/schedule'
import { createTaskScheduler, type DueTask, type DueTaskOutcome } from '../automations/scheduler'
import type { UnattendedRateLimiter } from '../automations/unattended-rate-limiter'
import { realmOwnerKey, type RealmAccountOwner } from '../realm-account'
import { uiErr, uiOk, type UiAccountLease, type UiActionHint, type UiResult } from '../ui-bridge/core/common'
import {
  MAIL_LIMITS, type MailAiFamily, type MailAiOption, type MailAppState, type MailboxSummary, type MailChange, type MailDomainService, type MailErrorCode, type MailEvent, type MailFrequentSender, type MailPrivacyCategory,
  type MailProviderId, type MailRef, type MailReminder, type MailReplyDraft, type MailReport, type MailRunPhase, type MailSettings, type MailSettingsChange, type MailTranslation,
} from '../ui-bridge/core/mail-contract'
import { MailConnectionError, type OpenMailSocket } from './imap-session'
import { buildDigestMessages, buildDraftMessages, buildTranslationMessages, readDigestAnswer, readDraftAnswer, readModelFailure, readTranslationAnswer, type MailModelClient, type MailModelFailure } from './mail-ai'
import { collectFrequentSenders, collectMailbox, countSenders, createMailboxId, createRunBudget, openMailbox, readSenderCount, resolveMissedSince, resolveWindowStart, screenMail } from './mail-collect'
import { formatDay, localDay, parseDayText } from './mail-dates'
import { defaultMailProfile, isDailyTime, mailAiFamilies, MAX_DRAFTS, type StoredFilteredMail, type StoredMail, type StoredMailbox, type StoredProfile, type StoredReminder, type StoredReport } from './mail-records'
import { buildMailBody, buildReportSummary, buildReportView, canRemind, isSuspicious, resolveRerun, sortReports } from './mail-report'
import { describeCustomRules, normalizeKeyword, type MailRuleSettings } from './mail-rules'
import {
  adoptOutcomes, applyConclusions, applyModelFailure, canReuseFiltered, canReuseMail, finishReport, isEmptyReport, isUncheckable, listMailboxIds, listRerunMails, markSent, mergeReceived, prepareRerun, recoverReport, removeMailbox, reviewMail, selectBatch, type MailboxOutcome,
} from './mail-run'
import { buildNotices, type MailNotices } from './mail-notices'
import { MailStoreError, type MailStore, type StoredMailData } from './mail-store'
import { normalizeSpace, splitMailParagraphs } from './mail-text'
import { describeAddressProblem, describeRefusal, mailProviders, maskMailAddress, normalizeMailAddress, normalizeMailCredential } from './providers'

export interface MailServiceOptions {
  readonly createStore: (owner: RealmAccountOwner, isCurrent: () => boolean) => MailStore
  readonly model: MailModelClient
  /** 没人看着的那几次才排队，客户点的不排。 */
  readonly limiter: UnattendedRateLimiter
  readonly now: () => Date
  readonly setTimer: (callback: () => void, delayMs: number) => () => void
  /** 服务端把这个功能关了时给一句客户看得懂的话，没关是 null。刚打开软件时要等开关读回来。 */
  readonly readFeatureOff: () => string | null | Promise<string | null>
  readonly openUrl: (url: string) => Promise<boolean>
  /** 只说有一封信快到期了，不给内容：系统通知会在锁屏上显示，系统自己也会存一份没加密的。 */
  readonly notifyReminder: (reminder: Pick<MailReminder, 'reminderId' | 'dueDate'>) => void
  readonly onError: (error: unknown) => void
  /** 只给封数和状态。发件人、标题、地址都不许传进来（I13）。 */
  readonly onRunFinished?: (counts: Readonly<Record<string, number | string>>) => void
  readonly openSocket?: OpenMailSocket
  readonly startDelay?: (taskId: string) => number
}

export interface MailService extends MailDomainService {
  /** null 是退出。同一人续期只换登录代次，登录过期后回来才跳过错过的定时汇报。 */
  switchAccount(lease: UiAccountLease | null, skipMissed?: boolean): Promise<void>
  /**
   * 要换账号了，还不知道换不换得成：在做的立即中止。接着一定会再叫一次 `switchAccount`。
   * 不能加密的电脑上数据只在内存里，先留着；回来的还是同一个人就接着用，换了人、退出了就丢掉。
   */
  pause(reason?: 'expired', owner?: RealmAccountOwner): Promise<void>
  /** 网络恢复、电脑唤醒：马上核对一遍时间，没收成的再收一次。 */
  wake(): void
  /** 给消息中心：只有件数和状态，没有发件人、标题和正文。不联网。读不出来就抛错。 */
  readNotices(): Promise<MailNotices>
  countRunning(): number
  /** 现在停下来，钱可能已经扣了。 */
  mayHaveCharged(): boolean
  dispose(): Promise<void>
}

interface Run {
  readonly reportId: string
  readonly controller: AbortController
  readonly isScheduled: boolean
  phase: MailRunPhase
}

interface Session {
  lease: UiAccountLease
  readonly ownerKey: string
  readonly taskId: string
  readonly controller: AbortController
  readonly store: MailStore
  /** 没换成账号、又回来的同一个人：接着用留下的这份，不去硬盘读。 */
  readonly kept: StoredMailData | null
  readonly resumeAfter: string | null
  /** 设置读不懂：重新连接、重新同意以前，不删任何东西。 */
  isProfileLost: boolean
  profile: StoredProfile
  readonly reports: Map<string, StoredReport>
  reminders: readonly StoredReminder[]
  reminded: readonly MailReminder[]
  loading: Promise<void> | null
  isLoaded: boolean
  isClosing: boolean
  /** 写盘排成一队：先写成功，再换内存里的。 */
  queue: Promise<void>
  /** 过滤规则改一次加一，发出去之前拿它看有没有变过。 */
  rulesVersion: number
  run: Run | null
  /** 一个邮箱一个：断开时，它的收信、正在发的草稿和翻译一起停。 */
  readonly mailboxControllers: Map<string, AbortController>
  readonly connecting: Set<MailProviderId>
  readonly requests: Map<string, Promise<unknown>>
  /** 同一次点击只开始一次，桥重发也一样。 */
  readonly started: Map<string, string>
  aiOptions: readonly MailAiOption[]
  aiOptionsReadAt: number | null
  readingOptions: Promise<void> | null
  lastAttemptAt: number
  /** 上次问的时候，邮件汇报是不是被远程停用了。 */
  isSwitchedOff: boolean
}

class MailFailure extends Error {
  constructor(readonly code: MailErrorCode, message: string, readonly options: { readonly retryable?: boolean; readonly actionHint?: UiActionHint } = {}) {
    super(message)
    this.name = 'MailFailure'
  }
}

/** 选好要发的以后、真正发出去之前，客户又改了过滤规则。这一次不发，按新的规则重新挑。 */
class RulesChanged extends Error {}

const HEARTBEAT_MS = 5 * 60_000
const RETRY_AFTER_MS = 30 * 60_000
const CONNECT_TIMEOUT_MS = 60_000
const OPTIONS_WAIT_MS = 4_000
const OPTIONS_FRESH_MS = 60_000
const REPORT_DAYS = 7
const REMINDER_HOUR = 9
const SHOWN_SENDERS = 20
const DAY_MS = 86_400_000
const LATE_AFTER_MS = 5 * 60_000

const categories: readonly MailPrivacyCategory[] = ['bank', 'medical', 'payroll']

function ownerOfLease({ siteId, userId }: UiAccountLease): RealmAccountOwner {
  return { realmId: siteId === 'xm' ? 'xm-account' : 'api-account', userId: String(userId) }
}

function createSenderId(address: string): string {
  return createHash('sha256').update(`sender\n${address}`).digest('hex').slice(0, 24)
}

function ignore(): undefined {
  return undefined
}

function isSameOwner(session: Session, lease: UiAccountLease): boolean {
  return realmOwnerKey(ownerOfLease(lease)) === session.ownerKey
}

function toFailure({ kind, reason }: MailModelFailure): MailFailure {
  if (kind === 'unknown') return new MailFailure('RESULT_UNKNOWN', '未收到结果，可能已扣费。再次点击将重新发送并扣费。')
  switch (reason) {
    case 'insufficient-balance': return new MailFailure('INSUFFICIENT_BALANCE', '余额不足，请充值后重试', { actionHint: 'topup' })
    case 'unavailable': return new MailFailure('MODEL_UNAVAILABLE', '所选模型暂时无法使用，请在设置中更换')
    case 'signed-out': return new MailFailure('UNAUTHENTICATED', '登录已失效，请重新登录', { actionHint: 'sign-in' })
    default: return new MailFailure('MODEL_BUSY', '服务繁忙，请稍后重试', { retryable: true })
  }
}

export function createMailService(options: MailServiceOptions): MailService {
  const { model, now, onError } = options
  const listeners = new Set<(event: MailEvent) => void>()
  const expiredOwners = new Set<string>()
  let current: Session | null = null
  let switching: Promise<void> = Promise.resolve()
  let pauseRevision = 0
  let kept: { readonly ownerKey: string; readonly data: StoredMailData } | null = null
  let isDisposed = false
  let cancelHeartbeat: (() => void) | null = null

  const scheduler = createTaskScheduler({
    now, setTimer: options.setTimer, onDue: runOnSchedule, onError,
    ...(options.startDelay ? { startDelay: options.startDelay } : {}),
    async onClockCorrected(taskId, { after, before }) {
      const session = current
      if (session?.taskId !== taskId) return
      await changeProfile(session, ({ before: _previous, ...profile }) => ({ ...profile, after, ...(before === undefined ? {} : { before }) }))
    },
  })

  async function waitAtMost(work: Promise<unknown>, limitMs: number): Promise<void> {
    let cancel = ignore as () => void
    await Promise.race([work, new Promise<void>((resolve) => { cancel = options.setTimer(resolve, limitMs) })])
    cancel()
  }

  // —— 发给画面 ——

  function emit(session: Session, event: MailEvent): void {
    if (current !== session || session.isClosing) return
    for (const listener of [...listeners]) {
      try {
        listener(event)
      } catch (error) {
        onError(error)
      }
    }
  }

  function listSenders({ profile }: Session): readonly MailFrequentSender[] {
    const counted = new Map<string, { readonly address: string; readonly name: string; readonly count: number }>()
    for (const sender of profile.mailboxes.flatMap(({ senders }) => senders)) {
      const { address, name } = sender
      const count = readSenderCount(sender, now())
      if (count > 0) counted.set(address, { address, name, count: count + (counted.get(address)?.count ?? 0) })
    }
    const blocked = new Set(profile.blockedSenders.map(({ address }) => address))
    const frequent = [...counted.values()].sort((left, right) => right.count - left.count)
    const shown = frequent.filter(({ address }, index) => index < SHOWN_SENDERS || blocked.has(address))
    // 挡下的人很久没来信也要列着，不然客户没法放开。
    const quiet = profile.blockedSenders.filter(({ address }) => !counted.has(address)).map((sender) => ({ ...sender, count: 0 }))
    return [...shown, ...quiet].map(({ address, name, count }) => ({ senderId: createSenderId(address), name, mailCount: count, blocked: blocked.has(address) }))
  }

  function resolveFamily({ profile, aiOptions }: Session): MailAiFamily | null {
    return profile.aiFamily ?? aiOptions.find(({ available }) => available)?.family ?? null
  }

  function buildSettings(session: Session): MailSettings {
    const { revision, dailyTime, filtered, blockedKeywords } = session.profile
    return { revision, dailyTime, aiFamily: resolveFamily(session), filtered, blockedKeywords }
  }

  function toSummary({ mailboxId, providerId, address, health }: StoredMailbox): MailboxSummary {
    return { mailboxId, providerId, maskedAddress: maskMailAddress(address), health }
  }

  function readSchedule({ dailyTime }: StoredProfile): AutomationSchedule {
    return { frequency: 'daily', time: dailyTime }
  }

  function buildState(session: Session): MailAppState {
    const { profile } = session
    return {
      mailboxes: profile.mailboxes.map(toSummary),
      settings: buildSettings(session),
      aiOptions: session.aiOptions,
      frequentSenders: listSenders(session),
      reports: sortReports(session.reports.values()).map(buildReportSummary),
      runningReportId: session.run?.reportId ?? null,
      enabled: profile.enabled,
      nextRunAt: profile.enabled && profile.after !== null ? nextRunAt(readSchedule(profile), profile.after, now()) : null,
      sessionOnly: session.store.sessionOnly,
      settingsLost: session.isProfileLost || (!profile.enabled && profile.former !== undefined),
      reminders: session.reminded,
      switchedOff: session.isSwitchedOff,
    }
  }

  function viewReport(session: Session, report: StoredReport): MailReport {
    return buildReportView(report, session.run?.reportId === report.reportId ? session.run.phase : null, session.reminders, now())
  }

  function emitState(session: Session): void {
    emit(session, { type: 'state', sessionRevision: session.lease.sessionRevision, state: buildState(session) })
  }

  function emitReport(session: Session, reportId: string): void {
    const report = session.reports.get(reportId)
    if (report) emit(session, { type: 'report', sessionRevision: session.lease.sessionRevision, report: viewReport(session, report) })
  }

  // —— 写盘 ——

  function requireCurrent(session: Session): void {
    if (current !== session) throw new MailFailure('ACCOUNT_SWITCHED', '账号已切换，请重试')
  }

  // 暂停要等已排队的写盘做完，这段时间 current 仍在，但不能再收信、问模型或把数据交给页面。
  function requireActive(session: Session): void {
    if (current !== session || session.isClosing) throw new MailFailure('ACCOUNT_SWITCHED', '账号已切换，请重试')
  }

  /** 排队做，一次一件。`work` 里直接用 session.store，不能再调 change，会等自己。 */
  function change<T>(session: Session, work: () => Promise<T>): Promise<T> {
    const next = session.queue.then(() => {
      requireCurrent(session)
      return work()
    })
    session.queue = next.then(ignore, ignore)
    return next
  }

  async function writeProfile(session: Session, profile: StoredProfile): Promise<void> {
    if (profile === session.profile) return
    // 读不懂的那份从这里起被盖掉。以前的汇报是哪几个邮箱的要记下来，不然下次打开会当成断开了的删掉。
    const next = session.isProfileLost && !profile.former ? { ...profile, former: [...listMailboxIds([...session.reports.values()], session.reminders)].slice(0, 100) } : profile
    await session.store.saveProfile(next)
    requireCurrent(session)
    session.profile = next
  }

  async function changeProfile(session: Session, update: (profile: StoredProfile) => StoredProfile): Promise<void> {
    await change(session, () => writeProfile(session, update(session.profile)))
    emitState(session)
  }

  async function writeReport(session: Session, report: StoredReport): Promise<void> {
    if (session.reports.get(report.reportId) === report) return
    await session.store.saveReport(report)
    requireCurrent(session)
    session.reports.set(report.reportId, report)
  }

  /**
   * 结果已经拿到、钱已经花了的，写盘失败也先留在内存里给客户看，下一次写的时候会一起存上。
   * 花钱之前的、客户改的走 writeReport，没存成就当没做。
   */
  async function keepReport(session: Session, report: StoredReport): Promise<void> {
    try {
      await writeReport(session, report)
    } catch (error) {
      requireCurrent(session)
      onError(error)
      session.reports.set(report.reportId, report)
    }
  }

  /** 同一封信在别的几份里也有，这份知道的（有结论了、可能扣过费了）它们也要知道。返回有变化的那几份。 */
  function adoptFrom(session: Session, reportId: string): readonly StoredReport[] {
    const source = session.reports.get(reportId)
    return source ? [...session.reports.values()].flatMap((other) => {
      const next = other === source ? other : adoptOutcomes(other, source)
      return next === other ? [] : [next]
    }) : []
  }

  /** 钱已经花了，或者说不准花没花：写盘失败也留在内存里，几份一起改。 */
  async function keepOutcome(session: Session, report: StoredReport): Promise<void> {
    await keepReport(session, report)
    for (const other of adoptFrom(session, report.reportId)) await keepReport(session, other)
  }

  async function writeReminders(session: Session, reminders: readonly StoredReminder[]): Promise<void> {
    await session.store.saveReminders(reminders)
    requireCurrent(session)
    session.reminders = reminders
  }

  /** 同一封信在几份汇报里都有，一起改，免得两天的说法不一样。 */
  async function writeMail(session: Session, mailId: string, update: (mail: StoredMail) => StoredMail, write: typeof writeReport = writeReport): Promise<void> {
    for (const report of [...session.reports.values()]) {
      if (!report.mails.some((mail) => mail.mailId === mailId)) continue
      await write(session, { ...report, mails: report.mails.map((mail) => mail.mailId === mailId ? update(mail) : mail) })
    }
  }

  function emitMail(session: Session, mailId: string): void {
    for (const report of session.reports.values()) if (report.mails.some((mail) => mail.mailId === mailId)) emitReport(session, report.reportId)
    emitState(session)
  }

  // —— 账号 ——

  function load(session: Session): Promise<void> {
    session.loading ??= readStored(session).catch((error: unknown) => {
      if (current !== session || session.isClosing) return
      // 这次没读出来，下一次调用再读，不能当成空的。
      session.loading = null
      throw error
    })
    return session.loading
  }

  async function readStored(session: Session): Promise<void> {
    const { profile, isProfileLost, reports, reminders } = session.kept ?? await session.store.load()
    if (current !== session || session.isClosing) return
    session.profile = profile ?? defaultMailProfile
    session.isProfileLost = isProfileLost
    if ((session.resumeAfter || profile?.skipCatchUp) && profile?.enabled && profile.after !== null) {
      // 过期期间错过的时间、上次领过但没收完的那一次都不追发。不能把已领过的时间点拨回去。
      const resumeAt = session.resumeAfter ?? localSlot(now())
      const after = profile.after > resumeAt ? profile.after : resumeAt
      if (profile.skipCatchUp || profile.owed || after !== profile.after) {
        const { skipCatchUp: _expired, ...saved } = profile
        const resumed = { ...saved, after, owed: null }
        if (session.store.sessionOnly) session.profile = resumed
        else await writeProfile(session, resumed)
      }
    }
    if (isProfileLost) onError(new MailStoreError('邮箱设置读取失败'))
    const connected = new Set([...session.profile.mailboxes.map(({ mailboxId }) => mailboxId), ...session.profile.former ?? [], ...(isProfileLost ? listMailboxIds(reports, reminders) : [])])
    for (const stored of reports) {
      // 已经断开的邮箱不该还有信，有就删干净。
      const gone = [...listMailboxIds([stored], [])].filter((mailboxId) => !connected.has(mailboxId))
      const report = gone.reduce(removeMailbox, recoverReport(stored))
      if (gone.length > 0 && isEmptyReport(report)) await session.store.removeReport(stored.reportId)
      else session.reports.set(report.reportId, report)
    }
    // 上次发到一半就退出了的，别的几份里还写着没发过。
    for (const reportId of [...session.reports.keys()]) for (const other of adoptFrom(session, reportId)) await keepReport(session, other)
    if (current !== session || session.isClosing) return
    session.reminders = reminders.filter(({ mailboxId }) => connected.has(mailboxId))
    for (const mailboxId of connected) session.mailboxControllers.set(mailboxId, new AbortController())
    session.isLoaded = true
    expiredOwners.delete(session.ownerKey)
    armSchedule(session)
    if (needsOptions(session)) void refreshOptions(session)
    tick(session)
    // 页面可能比这里先打开，那时回的是“请先登录”。
    emitState(session)
  }

  function armSchedule(session: Session): void {
    if (current !== session || session.isClosing) return
    const { enabled, after, before } = session.profile
    if (enabled && after !== null) scheduler.arm(session.taskId, { schedule: readSchedule(session.profile), after, ...(before === undefined ? {} : { before }) })
    else scheduler.cancel(session.taskId)
  }

  function openSession(lease: UiAccountLease, skipMissed: boolean): void {
    const owner = ownerOfLease(lease)
    const ownerKey = realmOwnerKey(owner)
    const restored = kept?.ownerKey === ownerKey ? kept.data : null
    const session: Session = {
      lease, ownerKey, taskId: `mail:${ownerKey}`, controller: new AbortController(), store: options.createStore(owner, () => current === session), kept: restored, isProfileLost: false,
      resumeAfter: skipMissed || expiredOwners.has(ownerKey) ? localSlot(now()) : null,
      profile: defaultMailProfile, reports: new Map(), reminders: [], reminded: [], loading: null, isLoaded: false, isClosing: false, queue: Promise.resolve(), rulesVersion: 0, run: null,
      mailboxControllers: new Map(), connecting: new Set(), requests: new Map(), started: new Map(), aiOptions: [], aiOptionsReadAt: null, readingOptions: null, lastAttemptAt: Number.NEGATIVE_INFINITY, isSwitchedOff: false,
    }
    current = session
    load(session).catch(onError)
    startHeartbeat()
  }

  async function closeSession(session: Session, isPause: boolean): Promise<void> {
    session.isClosing = true
    scheduler.cancel(session.taskId)
    cancelHeartbeat?.()
    cancelHeartbeat = null
    session.controller.abort()
    // 客户刚点的“处理好了”写完再走；在等模型的已经断了，结果不明会在下次打开时认出来。
    await waitAtMost(session.queue, 1_500)
    if (isPause && session.store.sessionOnly && session.isLoaded) {
      // 还没收到信的那份是空的，留着会变成一份“分析未完成”。
      const reports = [...session.reports.values()].filter(({ status, mails, filtered }) => status !== 'running' || mails.length + filtered.length > 0)
      kept = { ownerKey: session.ownerKey, data: { profile: session.profile, isProfileLost: session.isProfileLost, reports, reminders: session.reminders } }
    }
    if (current === session) current = null
  }

  function changeAccount(lease: UiAccountLease | null, isPause: boolean, skipMissed = false): Promise<void> {
    // 刚登录又过期时，打开还排在队里，下面同步 abort 的时候甚至还没有 session。
    if (!lease) pauseRevision += 1
    const revision = pauseRevision
    const session = current
    if (session && lease && !session.isClosing && isSameOwner(session, lease)) {
      session.lease = lease
      return switching
    }
    switching = switching.then(async () => {
      if (current) {
        // 前面排着的几次已经换到同一个人了。
        if (lease && !current.isClosing && isSameOwner(current, lease)) {
          current.lease = lease
          return
        }
        await closeSession(current, isPause)
      }
      if (isPause) return
      if (lease && revision !== pauseRevision) {
        if (kept && kept.ownerKey !== realmOwnerKey(ownerOfLease(lease))) kept = null
        return
      }
      if (lease && !isDisposed) openSession(lease, skipMissed)
      kept = null
    }).catch(onError)
    // 不等排队，马上停：正在发的、正在收的都不该再往下走。
    if (session) {
      session.isClosing = true
      session.controller.abort()
    }
    return switching
  }

  async function answer<T>(work: (session: Session) => T | Promise<T>): Promise<UiResult<T, MailErrorCode>> {
    const session = current
    if (!session) return uiErr('UNAUTHENTICATED', '请先登录账号', { actionHint: 'sign-in' })
    try {
      requireActive(session)
      await load(session)
      requireActive(session)
      const data = await work(session)
      requireActive(session)
      return uiOk(data)
    } catch (error) {
      if (current !== session || session.isClosing) return uiErr('ACCOUNT_SWITCHED', '账号已切换，请重试')
      if (error instanceof MailFailure) return uiErr(error.code, error.message, error.options)
      onError(error)
      return uiErr('SERVER_ERROR', error instanceof MailStoreError ? error.message : '操作未完成，请重试', { retryable: true })
    }
  }

  /** 没连过邮箱的没有可催的，不用去问开关。 */
  function needsNotices(session: Session): boolean {
    return session.profile.mailboxes.length > 0 || buildState(session).settingsLost
  }

  /** 停用、恢复都要告诉画面和消息中心，不然还请客户去连一个连不上的邮箱。 */
  async function checkFeature(session: Session): Promise<string | null> {
    const off = await options.readFeatureOff()
    if (session.isSwitchedOff !== (off !== null)) {
      session.isSwitchedOff = off !== null
      if (session.isLoaded) emitState(session)
    }
    return off
  }

  async function readNotices(): Promise<MailNotices> {
    const session = current
    if (!session || session.isClosing) throw new MailStoreError('账号还没有准备好')
    await load(session)
    requireActive(session)
    if (needsNotices(session)) await checkFeature(session)
    requireActive(session)
    return buildNotices(session.profile, buildState(session).settingsLost, [...session.reports.values()], session.isSwitchedOff)
  }

  async function requireFeature(session: Session): Promise<void> {
    const off = await checkFeature(session)
    requireActive(session)
    if (off !== null) throw new MailFailure('FEATURE_OFF', off)
  }

  function requireReport(session: Session, reportId: string): StoredReport {
    const report = session.reports.get(reportId)
    if (!report) throw new MailFailure('REPORT_NOT_FOUND', '这份汇报已被清理')
    return report
  }

  function requireMail(session: Session, { reportId, mailId }: MailRef): StoredMail {
    const mail = requireReport(session, reportId).mails.find((candidate) => candidate.mailId === mailId)
    if (!mail) throw new MailFailure('MAIL_NOT_FOUND', '这封邮件已被清理，请到邮箱中查看')
    return mail
  }

  // —— 型号 ——

  /**
   * 问一遍要挨个读账号能用的分组，历史账号还会因此签出密钥。没连邮箱的客户用不上，
   * 不能因为软件里有这个功能，每个人一登录就问一次。
   */
  function needsOptions({ profile }: Session): boolean {
    return profile.mailboxes.length > 0
  }

  function refreshOptions(session: Session): Promise<void> {
    if (current !== session || session.isClosing) return Promise.resolve()
    session.readingOptions ??= (async () => {
      try {
        const listed = await model.listOptions()
        if (current !== session || session.isClosing) return
        const previous = JSON.stringify(session.aiOptions)
        session.aiOptions = listed.filter(({ family }) => mailAiFamilies.includes(family)).map(({ family, displayName, available, unavailableReason }) => ({ family, displayName, available, unavailableReason: available ? null : unavailableReason }))
        session.aiOptionsReadAt = now().getTime()
        if (JSON.stringify(session.aiOptions) !== previous) emitState(session)
      } catch (error) {
        if (current === session && !session.isClosing) onError(error)
      } finally {
        session.readingOptions = null
      }
    })()
    return session.readingOptions
  }

  // —— 收信和整理 ——

  function buildRules({ profile }: Session): MailRuleSettings {
    const blocked = new Set(profile.blockedSenders.map(({ address }) => address))
    return { filtered: profile.filtered, blockedKeywords: profile.blockedKeywords, isSenderBlocked: (address) => blocked.has(address), customRules: describeCustomRules(profile.blockedKeywords, [...blocked]) }
  }

  function combineSignals(session: Session, mailboxIds: Iterable<string>, others: readonly AbortSignal[] = []): AbortSignal {
    const signals = [session.controller.signal, ...others]
    for (const mailboxId of new Set(mailboxIds)) {
      const controller = session.mailboxControllers.get(mailboxId)
      signals.push(controller ? controller.signal : AbortSignal.abort())
    }
    return AbortSignal.any(signals)
  }

  function setPhase(session: Session, run: Run, phase: MailRunPhase): void {
    run.phase = phase
    emitReport(session, run.reportId)
  }

  /** 占住。一次只整理一份，占住到做完之间再点都是“正在整理”。 */
  function claimRun(session: Session, reportId: string, phase: MailRunPhase, isScheduled: boolean): Run {
    const run: Run = { reportId, controller: new AbortController(), isScheduled, phase }
    session.run = run
    session.lastAttemptAt = now().getTime()
    return run
  }

  function launchRun(session: Session, run: Run, work: () => Promise<void>): void {
    const { reportId } = run
    void (async () => {
      try {
        await work()
      } catch (error) {
        if (current === session && !session.isClosing && !(error instanceof MailFailure && error.code === 'ACCOUNT_SWITCHED')) {
          onError(error)
          await abandonRun(session, run)
        }
      } finally {
        session.run = null
        const report = session.reports.get(reportId)
        if (report && current === session && !session.isClosing) {
          options.onRunFinished?.({ status: report.status, received: report.mails.length + report.filtered.length, filtered: report.filtered.length, failedMailboxes: report.failedMailboxIds.length })
          emitReport(session, reportId)
        }
        emitState(session)
      }
    })()
    emitReport(session, reportId)
    emitState(session)
  }

  /** 中途存不进盘之类的意外：不留一份永远在转圈的。 */
  async function abandonRun(session: Session, run: Run): Promise<void> {
    const report = session.reports.get(run.reportId)
    if (!report || report.status !== 'running') return
    if (report.mails.length + report.filtered.length === 0) session.reports.delete(run.reportId)
    else await change(session, () => keepOutcome(session, recoverReport(report))).catch(ignore)
  }

  function startRun(session: Session, isScheduled: boolean, isLate: boolean): StoredReport {
    const started = now()
    const report: StoredReport = {
      reportId: randomUUID(), date: formatDay(localDay(started)), createdAt: started.toISOString(), status: 'running', mails: [], filtered: [], skipped: {}, failedMailboxIds: [],
      lateGeneratedAt: isLate ? started.toISOString() : null, aiFamily: resolveFamily(session),
    }
    // 收到信以前只在内存里：这时候退出，什么都没花，也没有可丢的。
    session.reports.set(report.reportId, report)
    const run = claimRun(session, report.reportId, 'receiving', isScheduled)
    launchRun(session, run, () => receiveAndAnalyze(session, run, started))
    return report
  }

  function findSameDay(session: Session, report: StoredReport): readonly StoredReport[] {
    return sortReports(session.reports.values()).filter(({ reportId, date }) => date === report.date && reportId !== report.reportId)
  }

  async function receiveMailbox(session: Session, run: Run, mailbox: StoredMailbox, started: Date, budget: { remainingBytes: number }, isKnown: (mailId: string) => boolean, hasMail: (mailId: string) => boolean): Promise<MailboxOutcome> {
    const { mailboxId } = mailbox
    // 授权码失效的不再连：反复拿错的去试，客户的邮箱会被锁。
    if (mailbox.health === 'credential-invalid') return { mailboxId, failure: 'credential', received: [], knownIds: [], skipped: 0 }
    const received: (StoredMail | StoredFilteredMail)[] = []
    const rules = buildRules(session)
    const important = new Set(session.profile.importantSenders)
    const limit = new AbortController()
    const usualStart = resolveWindowStart(started, { receivedUntil: mailbox.receivedUntil })
    const cancelLimit = options.setTimer(() => { limit.abort() }, CONNECT_TIMEOUT_MS)
    try {
      const { knownIds, skipped } = await collectMailbox({
        mailbox, since: resolveWindowStart(started, mailbox), isKnown, isPast: (mailId, receivedAt) => receivedAt.getTime() <= usualStart.getTime() && hasMail(mailId), budget,
        signal: combineSignals(session, [mailboxId], [run.controller.signal]), timeUp: limit.signal,
        onMail: (mail) => { received.push(screenMail(mailbox, mail, rules, (address) => important.has(address))) },
        ...(options.openSocket ? { openSocket: options.openSocket } : {}),
      })
      return { mailboxId, failure: null, received, knownIds, skipped }
    } catch (error) {
      if (!(error instanceof MailConnectionError)) onError(error)
      return { mailboxId, failure: error instanceof MailConnectionError ? error.failure : 'unreachable', received: [], knownIds: [], skipped: 0 }
    } finally {
      cancelLimit()
    }
  }

  /** 以前收过的每一封，几份里都有的以新的那份为准。 */
  function listKnown(session: Session): ReadonlyMap<string, StoredMail | StoredFilteredMail> {
    const known = new Map<string, StoredMail | StoredFilteredMail>()
    for (const report of [...sortReports(session.reports.values())].reverse()) for (const mail of [...report.filtered, ...report.mails]) known.set(mail.mailId, mail)
    return known
  }

  async function receiveAndAnalyze(session: Session, run: Run, started: Date): Promise<void> {
    const known = listKnown(session)
    const rules = buildRules(session)
    function isKnown(mailId: string): boolean {
      const mail = known.get(mailId)
      return mail !== undefined && ('state' in mail ? canReuseMail(mail, rules) : canReuseFiltered(mail, rules))
    }
    const budget = createRunBudget()
    const connections = new Map(session.mailboxControllers)
    const all = await Promise.all(session.profile.mailboxes.map((mailbox) => receiveMailbox(session, run, mailbox, started, budget, isKnown, (mailId) => known.has(mailId))))
    requireActive(session)
    setPhase(session, run, 'filtering')
    const hasMail = await change(session, () => {
      // 收信途中断开的邮箱，它的信不要了。断开又连上、换了授权码的也一样：那是另一次连接，不能拿旧的结果说它连不上。
      const outcomes = all.filter(({ mailboxId }) => connections.get(mailboxId) === session.mailboxControllers.get(mailboxId))
      return storeReceived(session, run, outcomes, started)
    })
    if (hasMail) await analyze(session, run)
  }

  /** 返回还要不要接着整理。 */
  async function storeReceived(session: Session, run: Run, outcomes: readonly MailboxOutcome[], started: Date): Promise<boolean> {
    requireActive(session)
    const report = session.reports.get(run.reportId)
    if (!report) return false
    const sameDay = findSameDay(session, report)
    const previous = sameDay[0] ?? null
    const isReceived = outcomes.some(({ failure }) => failure === null)
    if (outcomes.length === 0) {
      session.reports.delete(run.reportId)
      return false
    }
    if (isReceived) {
      // 收信这段时间客户可能改过旧的那几封，按现在的拿，不能用开始收信时的。
      const known = listKnown(session)
      await writeReport(session, mergeReceived(report, previous, outcomes, (mailId) => known.get(mailId), buildRules(session)))
      for (const { reportId } of sameDay) await dropReport(session, reportId)
    } else if (previous) {
      // 一封都没收到，今天早些时候那份还在，不能拿一份空的盖掉它。
      session.reports.delete(run.reportId)
      await writeReport(session, { ...previous, failedMailboxIds: outcomes.map(({ mailboxId }) => mailboxId) })
      emitReport(session, previous.reportId)
    } else {
      await writeReport(session, { ...report, status: 'mailbox-failed', failedMailboxIds: outcomes.map(({ mailboxId }) => mailboxId) })
    }
    const isWorthRetrying = outcomes.some(({ failure }) => failure === 'unreachable')
    await writeProfile(session, {
      ...session.profile,
      owed: isReceived || !isWorthRetrying ? null : session.profile.owed,
      mailboxes: session.profile.mailboxes.map((mailbox) => {
        const outcome = outcomes.find(({ mailboxId }) => mailboxId === mailbox.mailboxId)
        if (!outcome) return mailbox
        if (outcome.failure !== null) return { ...mailbox, health: outcome.failure === 'unreachable' ? 'unreachable' as const : 'credential-invalid' as const, missedSince: resolveMissedSince(started, mailbox), failingSince: mailbox.failingSince ?? started.toISOString() }
        // 连接时数过最近 30 天的，第一次收到的这些已经在里面了。
        const isCounted = mailbox.receivedUntil === null && mailbox.senders.length > 0
        const { missedSince: _missedSince, failingSince: _failingSince, ...rest } = mailbox
        return {
          ...rest, health: 'ok' as const, receivedUntil: started.toISOString(),
          // 还有没收的，下次从同一个地方接着看，不然过了一天就再也翻不到。
          ...(outcome.skipped > 0 ? { missedSince: resolveMissedSince(started, mailbox) } : {}),
          senders: countSenders(mailbox.senders, isCounted ? [] : outcome.received.flatMap((mail) => 'state' in mail ? [{ address: mail.senderAddress, name: mail.senderName, receivedAt: new Date(mail.receivedAt) }] : []), started),
        }
      }),
    })
    return isReceived
  }

  async function dropReport(session: Session, reportId: string): Promise<void> {
    try {
      await session.store.removeReport(reportId)
    } catch (error) {
      // 新的已经存好，旧的没删掉不碍事：同一天只看最新的，过几天会清掉。
      onError(error)
    }
    requireCurrent(session)
    session.reports.delete(reportId)
  }

  async function analyze(session: Session, run: Run, isRerun = false): Promise<void> {
    requireActive(session)
    setPhase(session, run, 'analyzing')
    if (run.isScheduled) await options.limiter.acquire({ signal: AbortSignal.any([session.controller.signal, run.controller.signal]) }).catch(ignore)
    for (let attempt = 0; ; attempt += 1) {
      const selected = await change(session, async () => {
        requireActive(session)
        const report = session.reports.get(run.reportId)
        if (!report) return null
        const batch = selectBatch(report, buildRules(session), isRerun)
        await writeReport(session, batch.mails.length === 0 ? finishReport(batch.report) : batch.report)
        return { mails: batch.mails, version: session.rulesVersion, family: report.aiFamily }
      })
      if (!selected || selected.mails.length === 0) return
      requireActive(session)
      const { mails, version, family } = selected
      const mailboxIds = mails.map(({ mailboxId }) => mailboxId)
      let isHandedOver = false
      let isStale = false
      try {
        if (family === null) throw Object.assign(new Error(), { kind: 'not-sent', reason: 'unavailable' })
        const reply = await model.complete({
          family, messages: buildDigestMessages(mails, randomUUID().replaceAll('-', '')), signal: combineSignals(session, mailboxIds, [run.controller.signal]),
          onHandedOver: () => change(session, async () => {
            requireActive(session)
            if (session.rulesVersion !== version) {
              isStale = true
              throw new RulesChanged()
            }
            // 写不进盘就不发：不然软件一退出，就没人知道这一批已经发过了。
            await writeReport(session, markSent(requireReport(session, run.reportId), mails))
            isHandedOver = true
          }),
        })
        const conclusions = readDigestAnswer(reply, mails)
        await change(session, async () => {
          const report = session.reports.get(run.reportId)
          if (!report) return
          await keepOutcome(session, applyConclusions(report, mails, conclusions))
        })
        return
      } catch (error) {
        requireActive(session)
        if (isStale && attempt < 3) continue
        const failure = readModelFailure(error, isHandedOver)
        await change(session, async () => {
          const report = session.reports.get(run.reportId)
          if (report) await keepOutcome(session, applyModelFailure(report, mails, failure))
        })
        return
      }
    }
  }

  // —— 定时 ——

  async function runOnSchedule({ taskId, slot, schedule, scheduledFor }: DueTask): Promise<DueTaskOutcome> {
    const session = current
    if (session?.taskId !== taskId || session.isClosing) return 'retry'
    // 关着的时候不领号：恢复以后当天的还能补上。
    if (await options.readFeatureOff() !== null || current !== session || session.isClosing) return 'retry'
    const isClaimed = await change(session, async () => {
      if (session.isClosing) return false
      const { before: _before, ...profile } = session.profile
      // 客户刚好改了时间或关掉了，以新的为准。
      if (!profile.enabled || schedule.frequency !== 'daily' || schedule.time !== profile.dailyTime) return false
      await writeProfile(session, { ...profile, after: slot, owed: scheduledFor.toISOString() })
      return true
    })
    if (isClaimed) await retryOwed(session)
    return 'claimed'
  }

  /** 领了号还没收到信的那一次。只有收信会重来，跟模型没关系，不会重复扣费。 */
  async function retryOwed(session: Session): Promise<void> {
    if (current !== session || session.isClosing || session.profile.owed === null || await options.readFeatureOff() !== null) return
    const { owed, enabled, mailboxes } = session.profile
    if (owed === null || !enabled || mailboxes.length === 0 || session.run || session.isClosing || current !== session) return
    const waited = now().getTime() - Date.parse(owed)
    if (waited > DAY_MS || waited < -DAY_MS) {
      await changeProfile(session, (profile) => ({ ...profile, owed: null }))
      return
    }
    startRun(session, true, waited > LATE_AFTER_MS)
  }

  function startHeartbeat(): void {
    cancelHeartbeat?.()
    cancelHeartbeat = options.setTimer(() => {
      if (!current) return
      startHeartbeat()
      if (current.isLoaded) tick(current)
      // 硬盘刚才没读出来的，过一会儿再读。
      else load(current).catch(onError)
    }, HEARTBEAT_MS)
  }

  function tick(session: Session): void {
    if (session.isClosing) return
    stopWhenOff(session).catch(onError)
    if (now().getTime() - session.lastAttemptAt >= RETRY_AFTER_MS) retryOwed(session).catch(onError)
    remind(session).catch(onError)
    pruneReports(session).catch(onError)
  }

  async function stopWhenOff(session: Session): Promise<void> {
    // 没连过邮箱的客户什么都不动。打开页面时会再问一次。
    if (!session.run && !needsNotices(session)) return
    if (await checkFeature(session) !== null) session.run?.controller.abort()
  }

  async function pruneReports(session: Session): Promise<void> {
    const today = localDay(now())
    const isOld = (report: StoredReport) => report.reportId !== session.run?.reportId && today - (parseDayText(report.date) ?? today) >= REPORT_DAYS
    if (![...session.reports.values()].some(isOld)) return
    await change(session, async () => {
      for (const report of [...session.reports.values()].filter(isOld)) await dropReport(session, report.reportId)
    })
    emitState(session)
  }

  /** 期限前一天上午提醒一次。那天没开机，期限当天补；过了期限不补。先删再弹，宁可少弹一次也不重复弹。 */
  async function remind(session: Session): Promise<void> {
    const moment = now()
    const today = localDay(moment)
    function isDue({ dueDate }: StoredReminder): boolean {
      const days = (parseDayText(dueDate) ?? 0) - today
      return days <= 0 || (days === 1 && moment.getHours() >= REMINDER_HOUR)
    }
    if (!session.reminders.some(isDue)) return
    const due = await change(session, async () => {
      const found = session.reminders.filter(isDue)
      await writeReminders(session, session.reminders.filter((reminder) => !isDue(reminder)))
      return found
    })
    for (const { mailId, dueDate, summary } of due) {
      if ((parseDayText(dueDate) ?? 0) < today || session.isClosing) continue
      const report = sortReports(session.reports.values()).find(({ mails }) => mails.some((mail) => mail.mailId === mailId))
      const reminder: MailReminder = { reminderId: mailId, summary, dueDate, mail: report ? { reportId: report.reportId, mailId } : null }
      session.reminded = [...session.reminded, reminder].slice(-20)
      emit(session, { type: 'reminder', sessionRevision: session.lease.sessionRevision, reminder })
      options.notifyReminder({ reminderId: mailId, dueDate })
      if (report) emitReport(session, report.reportId)
    }
  }

  // —— 客户点了才请求的那两样 ——

  interface MailRequest<T> {
    readonly mail: StoredMail
    readonly key: string
    readonly messages: (nonce: string) => Parameters<MailModelClient['complete']>[0]['messages']
    readonly read: (answer: string) => T | null
    readonly store: (mail: StoredMail, value: T) => StoredMail
  }

  function requireAllowed(session: Session, mail: StoredMail): void {
    const rules = buildRules(session)
    if (isUncheckable(mail, rules)) throw new MailFailure('NOT_AVAILABLE_FOR_MAIL', '邮件过长，无法核对关键词，未发送')
    if (reviewMail(mail, rules) !== 'allowed') throw new MailFailure('PRIVACY_RULES_CHANGED', '过滤规则已更改，请点击“立即更新”重新整理')
  }

  function forgetRequest(session: Session, mailId: string, key: string): Promise<void> {
    return change(session, () => writeMail(session, mailId, (mail) => ({ ...mail, pendingRequests: mail.pendingRequests.filter((pending) => pending !== key) }), keepReport))
  }

  /** 连点几下只发一次；失败、结果不明都不自动再发。 */
  function request<T>(session: Session, input: MailRequest<T>): Promise<T> {
    const id = `${input.mail.mailId}\n${input.key}`
    const running = session.requests.get(id) as Promise<T> | undefined
    if (running) return running
    const work = sendRequest(session, input).finally(() => { session.requests.delete(id) })
    session.requests.set(id, work)
    return work
  }

  async function sendRequest<T>(session: Session, { mail, key, messages, read, store }: MailRequest<T>): Promise<T> {
    const { mailId, mailboxId } = mail
    await requireFeature(session)
    requireActive(session)
    if (mail.pendingRequests.includes(key)) {
      // 上次发出去以后软件就退出了，客户还不知道可能扣过费。先说清楚，再点才发。
      await forgetRequest(session, mailId, key)
      throw toFailure({ kind: 'unknown', reason: 'other' })
    }
    requireAllowed(session, mail)
    const family = resolveFamily(session)
    if (family === null) throw toFailure({ kind: 'not-sent', reason: 'unavailable' })
    let isHandedOver = false
    let refused: MailFailure | null = null
    let answered: string
    try {
      answered = await model.complete({
        family, messages: messages(randomUUID().replaceAll('-', '')), signal: combineSignals(session, [mailboxId]),
        onHandedOver: () => change(session, async () => {
          requireActive(session)
          try {
            requireAllowed(session, mail)
          } catch (error) {
            refused = error as MailFailure
            throw error
          }
          await writeMail(session, mailId, (latest) => ({ ...latest, pendingRequests: [...latest.pendingRequests.filter((pending) => pending !== key), key].slice(-50) }))
          isHandedOver = true
        }),
      })
    } catch (error) {
      requireActive(session)
      if (isHandedOver) await forgetRequest(session, mailId, key)
      throw refused ?? toFailure(readModelFailure(error, isHandedOver))
    }
    const value = read(answered)
    if (value === null) {
      await forgetRequest(session, mailId, key)
      throw new MailFailure('INVALID_AI_RESULT', '结果不完整，未能使用，本次可能已扣费')
    }
    await change(session, () => writeMail(session, mailId, (latest) => store({ ...latest, pendingRequests: latest.pendingRequests.filter((pending) => pending !== key) }, value), keepReport))
    return value
  }

  // —— 改设置 ——

  function readKeywords(keywords: readonly string[]): readonly string[] {
    const cleaned = new Map<string, string>()
    for (const keyword of keywords) {
      const text = normalizeSpace(keyword)
      const key = normalizeKeyword(text)
      // 全是标点的词去掉以后是空的，存着也挡不住什么，客户还以为挡住了。
      if (!key || text.length > MAIL_LIMITS.maxKeywordLength) throw new MailFailure('INVALID_INPUT', `关键词需为 1 到 ${MAIL_LIMITS.maxKeywordLength} 个字`)
      if (!cleaned.has(key)) cleaned.set(key, text)
    }
    if (cleaned.size > MAIL_LIMITS.maxBlockedKeywords) throw new MailFailure('INVALID_INPUT', `最多添加 ${MAIL_LIMITS.maxBlockedKeywords} 个关键词`)
    return [...cleaned.values()]
  }

  async function applySettings(session: Session, input: MailSettingsChange): Promise<MailSettings> {
    const { expectedRevision, dailyTime, aiFamily, filtered = {}, allowConfirmed = [], blockedKeywords } = input
    if (dailyTime !== undefined && !isDailyTime(dailyTime)) throw new MailFailure('INVALID_INPUT', '请选择整点或半点')
    const keywords = blockedKeywords && readKeywords(blockedKeywords)
    await change(session, async () => {
      const { profile } = session
      if (profile.revision !== expectedRevision) throw new MailFailure('SETTINGS_CHANGED', '设置刚刚有变化，请重试')
      for (const category of categories) {
        if (filtered[category] === false && profile.filtered[category] && !allowConfirmed.includes(category)) throw new MailFailure('CONFIRMATION_REQUIRED', '请先确认允许发送这类邮件')
      }
      const isRetimed = dailyTime !== undefined && dailyTime !== profile.dailyTime
      const { before: _before, ...rest } = profile
      await writeProfile(session, {
        ...(isRetimed ? { ...rest, after: profile.enabled ? localSlot(now()) : null } : profile),
        revision: profile.revision + 1,
        dailyTime: dailyTime ?? profile.dailyTime,
        aiFamily: aiFamily ?? profile.aiFamily,
        filtered: { bank: filtered.bank ?? profile.filtered.bank, medical: filtered.medical ?? profile.filtered.medical, payroll: filtered.payroll ?? profile.filtered.payroll },
        blockedKeywords: keywords ?? profile.blockedKeywords,
      })
      session.rulesVersion += 1
      if (isRetimed) armSchedule(session)
    })
    emitState(session)
    return buildSettings(session)
  }

  async function connect(session: Session, providerId: MailProviderId, typedAddress: string, typedCredential: string, mailboxId: string | undefined): Promise<MailboxSummary> {
    await requireFeature(session)
    const address = normalizeMailAddress(typedAddress)
    const credential = normalizeMailCredential(typedCredential)
    const { name, credentialName } = mailProviders[providerId]
    if (address === null) throw new MailFailure('INVALID_INPUT', '请输入完整的邮箱地址')
    const problem = describeAddressProblem(providerId, address)
    if (problem !== null) throw new MailFailure('INVALID_INPUT', problem)
    // 页面按哪一类错决定红哪一格：INVALID_INPUT 是地址，CREDENTIAL_REJECTED 是授权码。
    if (credential === null) throw new MailFailure('CREDENTIAL_REJECTED', `${credentialName}格式不正确，请重新复制`)
    function findExisting(): StoredMailbox | undefined {
      const existing = session.profile.mailboxes.find((mailbox) => mailbox.providerId === providerId)
      if (mailboxId === undefined && existing) throw new MailFailure('MAILBOX_ALREADY_CONNECTED', `已连接 ${name}，请先断开再更换`)
      if (mailboxId !== undefined && existing?.mailboxId !== mailboxId) throw new MailFailure('MAILBOX_NOT_FOUND', '这个邮箱已断开，请重新添加')
      // 换了地址就是另一个邮箱，以前的汇报、提醒都对不上。
      if (existing && existing.address !== address) throw new MailFailure('INVALID_INPUT', `请使用原来的地址 ${maskMailAddress(existing.address)}`)
      return existing
    }
    findExisting()
    if (session.connecting.has(providerId)) throw new MailFailure('RUN_IN_PROGRESS', '正在连接，请稍候')
    session.connecting.add(providerId)
    try {
      const access = { mailboxId: mailboxId ?? createMailboxId(session.ownerKey, address), providerId, address, credential }
      const controller = new AbortController()
      const opened = await openMailbox(access, {
        signal: AbortSignal.any([session.controller.signal, controller.signal, AbortSignal.timeout(CONNECT_TIMEOUT_MS)]), ...(options.openSocket ? { openSocket: options.openSocket } : {}),
      }).catch((error: unknown) => {
        requireCurrent(session)
        if (error instanceof MailConnectionError && error.failure !== 'unreachable') throw new MailFailure('CREDENTIAL_REJECTED', describeRefusal(providerId, error.failure))
        const message = error instanceof MailConnectionError && error.detail === 'inbox-denied'
          ? '已登录邮箱，但邮箱拒绝了访问收件箱的请求。请登录网页版邮箱，检查安全设置后重试。'
          : '暂时无法连接邮箱，请检查网络后重试'
        throw new MailFailure('MAILBOX_UNREACHABLE', message, { retryable: true })
      })
      let mailbox: StoredMailbox
      try {
        mailbox = await change(session, async () => {
          const existing = findExisting()
          const { failingSince: _failingSince, ...previous } = existing ?? {}
          const next: StoredMailbox = { ...previous, ...access, health: 'ok', receivedUntil: existing?.receivedUntil ?? null, senders: existing?.senders ?? [] }
          const { mailboxes } = session.profile
          await writeProfile(session, { ...session.profile, mailboxes: existing ? mailboxes.map((candidate) => candidate === existing ? next : candidate) : [...mailboxes, next] })
          session.mailboxControllers.get(next.mailboxId)?.abort()
          session.mailboxControllers.set(next.mailboxId, controller)
          return next
        })
      } catch (error) {
        opened.close()
        throw error
      }
      emitState(session)
      if (session.aiOptionsReadAt === null) void refreshOptions(session)
      // 数一数最近谁常来信。做不成也不影响连接，不让客户等。
      void collectFrequentSenders(opened, now())
        .then((senders) => changeProfile(session, (profile) => ({ ...profile, mailboxes: profile.mailboxes.map((candidate) => candidate.mailboxId === mailbox.mailboxId ? { ...candidate, senders } : candidate) })))
        .catch(ignore)
        .finally(() => { opened.close() })
      return toSummary(mailbox)
    } finally {
      session.connecting.delete(providerId)
    }
  }

  async function disconnect(session: Session, mailboxId: string): Promise<MailAppState> {
    const leaving = session.profile.mailboxes.find((mailbox) => mailbox.mailboxId === mailboxId)
    if (!leaving) throw new MailFailure('MAILBOX_NOT_FOUND', '这个邮箱已断开')
    // 先停再删：正在收的、正在发给 AI 的，都不等。
    session.mailboxControllers.get(mailboxId)?.abort()
    if (session.profile.mailboxes.length === 1) session.run?.controller.abort()
    await change(session, async () => {
      const others = session.profile.mailboxes.filter((mailbox) => mailbox.mailboxId !== mailboxId)
      const isLast = others.length === 0
      const { before: _before, former = [], ...rest } = session.profile
      // 设置读不懂以前连着的同一家邮箱，它的信也一起删；还有哪家的认不出来，也按这一家算。
      const providers = new Map([...session.reports.values()].flatMap(({ mails }) => mails.map((mail) => [mail.mailboxId, mail.providerId] as const)))
      const gone = [mailboxId, ...former.filter((id) => !others.some((mailbox) => mailbox.mailboxId === id) && (providers.get(id) ?? leaving.providerId) === leaving.providerId)]
      for (const report of [...session.reports.values()]) {
        const next = isLast ? null : gone.reduce(removeMailbox, report)
        if (next && !isEmptyReport(next)) {
          await writeReport(session, next)
          continue
        }
        await session.store.removeReport(report.reportId)
        // 正在整理的那份，别的邮箱还要往里放：硬盘上的删掉，内存里留一份空的，做完了再写。
        if (next && report.reportId === session.run?.reportId) session.reports.set(report.reportId, next)
        else session.reports.delete(report.reportId)
      }
      await writeReminders(session, isLast ? [] : session.reminders.filter((reminder) => !gone.includes(reminder.mailboxId)))
      session.reminded = []
      // 授权码放在最后删：前面哪一步没删成，邮箱还列着，客户可以再点一次。
      if (isLast) session.isProfileLost = false
      await writeProfile(session, isLast ? { ...rest, mailboxes: [], enabled: false, after: null, owed: null } : { ...session.profile, mailboxes: others })
      session.mailboxControllers.delete(mailboxId)
      armSchedule(session)
    })
    emitState(session)
    return buildState(session)
  }

  function startForCustomer(session: Session, clientRequestId: string): MailReport {
    requireActive(session)
    const startedId = session.started.get(clientRequestId)
    const started = startedId === undefined ? undefined : session.reports.get(startedId)
    if (started) return viewReport(session, started)
    if (session.run) throw new MailFailure('RUN_IN_PROGRESS', '正在整理，请稍候')
    if (session.profile.mailboxes.length === 0) throw new MailFailure('MAILBOX_NOT_FOUND', '请先连接邮箱')
    const report = startRun(session, false, false)
    rememberRequest(session, clientRequestId, report.reportId)
    return viewReport(session, report)
  }

  function rememberRequest(session: Session, clientRequestId: string, reportId: string): void {
    session.started.set(clientRequestId, reportId)
    for (const key of session.started.keys()) {
      if (session.started.size <= 50) break
      session.started.delete(key)
    }
  }

  async function applyMailChange(session: Session, mail: StoredMail, input: MailChange): Promise<void> {
    const { mailId, mailboxId, senderAddress } = mail
    switch (input.kind) {
      case 'done':
        await writeMail(session, mailId, (latest) => ({ ...latest, done: input.done }))
        if (input.done && session.reminders.some((reminder) => reminder.mailId === mailId)) await writeReminders(session, session.reminders.filter((reminder) => reminder.mailId !== mailId))
        return
      case 'bucket':
        await writeMail(session, mailId, (latest) => ({ ...latest, bucketOverride: input.bucket }))
        return
      case 'important-sender': {
        if (!senderAddress.includes('@')) throw new MailFailure('NOT_AVAILABLE_FOR_MAIL', '这封邮件没有发件地址，无法标记')
        const others = session.profile.importantSenders.filter((address) => address !== senderAddress)
        await writeProfile(session, { ...session.profile, importantSenders: input.important ? [...others, senderAddress].slice(-1_000) : others })
        await writeMail(session, mailId, (latest) => ({ ...latest, important: input.important }))
        return
      }
      case 'reminder': {
        const others = session.reminders.filter((reminder) => reminder.mailId !== mailId)
        const dueDate = mail.conclusion?.deadline?.date
        if (input.on && (!dueDate || !canRemind(mail, now()))) throw new MailFailure('NOT_AVAILABLE_FOR_MAIL', '期限不足两天或日期不明确，无法提醒')
        await writeReminders(session, input.on && dueDate ? [...others, { mailId, mailboxId, dueDate, summary: mail.conclusion?.summary ?? mail.subject }] : others)
      }
    }
  }

  return {
    getState: () => answer(async (session) => {
      await checkFeature(session)
      const { aiOptionsReadAt } = session
      if (!needsOptions(session)) return buildState(session)
      if (aiOptionsReadAt === null) await waitAtMost(refreshOptions(session), OPTIONS_WAIT_MS)
      else if (now().getTime() - aiOptionsReadAt > OPTIONS_FRESH_MS) void refreshOptions(session)
      return buildState(session)
    }),
    connectMailbox: ({ providerId, address, credential, mailboxId }) => answer((session) => connect(session, providerId, address, credential, mailboxId)),
    disconnectMailbox: ({ mailboxId }) => answer((session) => disconnect(session, mailboxId)),
    updateSettings: (input) => answer((session) => applySettings(session, input)),
    setSenderBlocked: ({ senderId, blocked }) => answer(async (session) => {
      await change(session, async () => {
        const { profile } = session
        const sender = [...profile.blockedSenders, ...profile.mailboxes.flatMap(({ senders }) => senders)].find(({ address }) => createSenderId(address) === senderId)
        if (!sender) throw new MailFailure('INVALID_INPUT', '没有找到这个发件人')
        const others = profile.blockedSenders.filter(({ address }) => address !== sender.address)
        if (blocked && others.length >= MAIL_LIMITS.maxBlockedSenders) throw new MailFailure('INVALID_INPUT', `最多屏蔽 ${MAIL_LIMITS.maxBlockedSenders} 个发件人`)
        await writeProfile(session, { ...profile, blockedSenders: blocked ? [...others, { address: sender.address, name: sender.name }] : others })
        session.rulesVersion += 1
      })
      emitState(session)
      return listSenders(session)
    }),
    acceptAndStart: ({ clientRequestId, aiFamily }) => answer(async (session) => {
      await requireFeature(session)
      if (session.started.has(clientRequestId)) return startForCustomer(session, clientRequestId)
      const family = resolveFamily(session)
      if (session.profile.mailboxes.length === 0) throw new MailFailure('MAILBOX_NOT_FOUND', '请先连接邮箱')
      if (family === null) throw new MailFailure('MODEL_UNAVAILABLE', '当前没有可用的模型，请稍后重试', { retryable: true })
      if (family !== aiFamily) {
        // 客户同意的是说明里写着的那一家。名单刚好变了，信不能发给他没看过的另一家。
        emitState(session)
        throw new MailFailure('CONFIRMATION_REQUIRED', '分析模型已变更，请重新查看说明')
      }
      if (!session.profile.enabled) {
        await change(session, async () => {
          const { before: _before, ...profile } = session.profile
          await writeProfile(session, { ...profile, enabled: true, aiFamily: family, consent: { acceptedAt: now().toISOString(), aiFamily: family }, after: localSlot(now()) })
          session.isProfileLost = false
          armSchedule(session)
        })
      }
      return startForCustomer(session, clientRequestId)
    }),
    runNow: ({ clientRequestId }) => answer(async (session) => {
      await requireFeature(session)
      if (!session.profile.enabled || session.profile.consent === null) throw new MailFailure('CONSENT_REQUIRED', '请先同意并开始使用')
      return startForCustomer(session, clientRequestId)
    }),
    rerun: ({ reportId, aiFamily, clientRequestId, switchConfirmed }) => answer(async (session) => {
      await requireFeature(session)
      if (session.started.has(clientRequestId)) return viewReport(session, requireReport(session, reportId))
      if (session.run) throw new MailFailure('RUN_IN_PROGRESS', '正在整理，请稍候')
      const report = requireReport(session, reportId)
      const allowed = resolveRerun(report)
      if (allowed.kind === 'none' || (allowed.kind === 'same-model' && aiFamily !== report.aiFamily)) throw new MailFailure('RERUN_NOT_ALLOWED', '这份汇报不能重新分析，请点击“立即更新”')
      if (aiFamily !== report.aiFamily && switchConfirmed !== true) throw new MailFailure('CONFIRMATION_REQUIRED', '请先确认更换模型')
      const mails = listRerunMails(report)
      if (mails.length === 0) throw new MailFailure('RERUN_NOT_ALLOWED', '这批邮件已被清理，请点击“立即更新”')
      // 有的信查不了关键词，剩下的照样能做。
      const checkable = mails.filter((mail) => !isUncheckable(mail, buildRules(session)))
      for (const mail of checkable.length > 0 ? checkable : mails) requireAllowed(session, mail)
      // 占住：下面要等写盘，连点几下不能都走到开始那一步。
      const run = claimRun(session, reportId, 'analyzing', false)
      try {
        await change(session, () => writeReport(session, { ...prepareRerun(requireReport(session, reportId), aiFamily), rerunAt: now().toISOString() }))
      } catch (error) {
        session.run = null
        throw error
      }
      rememberRequest(session, clientRequestId, reportId)
      launchRun(session, run, () => analyze(session, run, true))
      return viewReport(session, requireReport(session, reportId))
    }),
    getReport: ({ reportId }) => answer((session) => viewReport(session, requireReport(session, reportId))),
    readMail: (input) => answer((session) => buildMailBody(requireMail(session, input))),
    changeMail: ({ reportId, mailId, change: input }) => answer(async (session) => {
      await change(session, () => applyMailChange(session, requireMail(session, { reportId, mailId }), input))
      emitMail(session, mailId)
      return viewReport(session, requireReport(session, reportId))
    }),
    draftReply: ({ reportId, mailId, source }) => answer(async (session): Promise<MailReplyDraft> => {
      const mail = requireMail(session, { reportId, mailId })
      if (isSuspicious(mail)) throw new MailFailure('NOT_AVAILABLE_FOR_MAIL', '这封邮件疑似诈骗，无法起草回信')
      let intent: string
      let key: string
      let kept: MailReplyDraft['source']
      if ('optionId' in source) {
        const option = mail.conclusion?.replies.find(({ optionId }) => optionId === source.optionId)
        if (!option) throw new MailFailure('INVALID_INPUT', '没有找到这个回法')
        intent = option.label
        key = `option:${option.optionId}`
        kept = { optionId: option.optionId }
      } else {
        intent = normalizeSpace(source.instruction)
        if (!intent || intent.length > MAIL_LIMITS.maxInstructionLength) throw new MailFailure('INVALID_INPUT', `请用 1 到 ${MAIL_LIMITS.maxInstructionLength} 个字说明想怎么回`)
        key = `custom:${intent}`
        kept = { instruction: intent }
      }
      const cached = mail.drafts.find((draft) => draft.key === key)
      if (cached) return { mailId, source: cached.source, parts: cached.parts, chineseMeaning: cached.chineseMeaning }
      const { parts, chineseMeaning } = await request(session, {
        mail, key, messages: (nonce) => buildDraftMessages(mail, intent, mail.foreignLanguage, nonce), read: (answered) => readDraftAnswer(answered, mail, 'optionId' in source ? '' : intent, mail.foreignLanguage),
        store: (latest, value) => ({ ...latest, drafts: [...latest.drafts.filter((draft) => draft.key !== key), { key, source: kept, ...value }].slice(-MAX_DRAFTS) }),
      })
      return { mailId, source: kept, parts, chineseMeaning }
    }),
    translateMail: (input) => answer(async (session): Promise<MailTranslation> => {
      const mail = requireMail(session, input)
      if (mail.translation) return mail.translation
      const paragraphs = splitMailParagraphs(mail.text)
      if (mail.foreignLanguage === null || paragraphs.length === 0) throw new MailFailure('NOT_AVAILABLE_FOR_MAIL', '这封邮件无需翻译')
      return request(session, {
        mail, key: 'translate', messages: (nonce) => buildTranslationMessages(mail, paragraphs, nonce), read: (answered) => readTranslationAnswer(answered, mail.subject, paragraphs),
        store: (latest, translation) => ({ ...latest, translation }),
      })
    }),
    openWebmail: ({ providerId, page }) => answer(async () => {
      const { inboxUrl, credentialUrl } = mailProviders[providerId]
      if (!await options.openUrl(page === 'inbox' ? inboxUrl : credentialUrl)) throw new MailFailure('SERVER_ERROR', '无法打开浏览器，请手动打开邮箱网页')
      return null
    }),
    subscribe(listener) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    switchAccount: (lease, skipMissed) => changeAccount(lease, false, skipMissed),
    pause(reason, owner) {
      const session = current
      if (reason === 'expired') {
        // 开机恢复失败时邮箱还没打开。只记这个账号，不停别人的收信。
        const key = owner ? realmOwnerKey(owner) : session?.ownerKey
        if (key) expiredOwners.add(key)
        if (owner && session?.ownerKey !== key) return switching
      }
      if (reason === 'expired' && session && !session.isClosing && !session.store.sessionOnly) {
        // 排在已有的设置写入之后，收尾仍受原来的时限约束。没有读到设置不能拿默认值盖掉它。
        void change(session, async () => {
          if (session.isLoaded && session.profile.enabled && session.profile.after !== null) {
            await writeProfile(session, { ...session.profile, skipCatchUp: true, owed: null })
          }
        }).catch(onError)
      }
      return changeAccount(null, true)
    },
    wake() {
      if (!current || current.isClosing) return
      scheduler.wake()
      if (current?.isLoaded) {
        retryOwed(current).catch(onError)
        tick(current)
      }
    },
    readNotices,
    countRunning: () => current ? (current.run ? 1 : 0) + current.requests.size : 0,
    mayHaveCharged: () => current !== null && (current.run?.phase === 'analyzing' || current.requests.size > 0),
    async dispose() {
      isDisposed = true
      await changeAccount(null, false)
      scheduler.dispose()
      listeners.clear()
    },
  }
}
