import { createHash } from 'node:crypto'
import { activeProviderIds, buildAccountKeyName, resolveManagedCliKeyProfiles, providerIds, type ProviderId } from './catalog'
import { resolveDefaultCliModel, type CliModelHints } from './cli-model-defaults'
import {
  accountKeyExpiredTime,
  findAccountKeyById,
  inheritedKeySettings,
  isKeyQuotaExhaustedMessage,
  isUsedUpKeyLimit,
  managedKeyQuotaExhaustedMessage,
  managedKeyStoppedMessage,
  sub2ApiManagedKeyStoppedMessage,
  type InheritedKeySettings,
} from './account-key-quota'
import {
  loadAccountGroupHints,
  loadManagedCliGroupListing,
  subscriptionsBindKeyGroups,
  type AccountGroupHints,
  type ManagedCliGroupAccountService,
  type ManagedCliGroupListing,
  type ResolvedManagedCliGroup,
  type SubscriptionIssue,
} from './managed-cli-groups'
import type { ManagedCliGroupCheck, ManagedSkillKeys, StoredManagedCliKey } from './managed-cli-key-store'
import { networkFailureMessages } from './network-failure'
import { NewApiNetworkError } from './new-api-client'
import { RealmAccountError } from './realm-account'
import type { RelayBackendClient } from './relay-backend'
import { carryRequestDiagnostics } from './request-diagnostics'
import type { ConfigSavePayload, SystemService } from './system-service'

export interface ManagedCliKeyStatus {
  provider: ProviderId
  group: string
  name: string
}

export interface ManagedCliKeyFailure {
  provider: ProviderId
  group: string
  message: string
  /** 服务在维护或被防护层拦住（统一分类），不是 Key、分组或配置的问题；缺省 = 不是。 */
  serviceUnavailable?: boolean
}

export interface ManagedSubscriptionCheck {
  userId: number
  kind: 'activate' | 'restore'
  /** 付款单对应的分组名只能缩小范围，不能替代服务端的生效订阅。 */
  group?: string
}

export interface ManagedCliKeySyncSummary {
  subscriptionIssue?: SubscriptionIssue
  ready: ManagedCliKeyStatus[]
  failed: ManagedCliKeyFailure[]
  /**
   * 这一轮 Key 换了分组的工具（买了订阅换进订阅分组、订阅到期换回来、分组改名）。
   * 已连好的工具开机时本不重写，这几家例外：配置里那把旧 Key 已经不扣该扣的额度了。
   * 缺省 = 没有。
   */
  regrouped?: ProviderId[]
  storageWarning?: string
  imageSkillWarning?: string
  /** 技能已写好、但星芒画图没登记进某些工具时给首页的一句话（已是客户能看懂的文案）；缺省 = 没问题。 */
  imageMcpWarning?: string
  /**
   * imageMcpWarning 只是因为这台电脑没有 Node.js（画图工具靠它跑）。首页凭这个跟着运行环境卡的说法走：
   * 一个命令行工具都没装时那一行写 Node.js「可选」，这句就不上首页（yoyo 10-8）。缺省 = 不是这个原因。
   */
  imageMcpNeedsNode?: boolean
  /**
   * 画图技能里有客户改过、没自动换成新版的文件（「星芒画图 skill 优化需求」A3）时的一串字，首页凭它出带「更新」的那句提示。
   * 客户点过「不再显示」的那一串不再出；下一版技能文件有更新、或者又改了别的文件，这串字就变。缺省 = 没有。
   */
  imageSkillStale?: string
  /**
   * 这一次同步才登记上画图工具的那几家（原来没有这一条）。首页据此说一句「画图工具已安装至…」，客户才知道要
   * 重新打开那个工具（「星芒画图 skill 优化需求」A4）。缺省 = 这次没有新登记的。
   */
  imageToolInstalled?: ProviderId[]
}

export interface ManagedCliConfigurationOutcome {
  subscriptionIssue?: SubscriptionIssue
  subscriptionCurrent?: ProviderId[]
  configured: ProviderId[]
  failed: Array<{ provider: ProviderId; message: string; serviceUnavailable?: boolean }>
}

/** new-api 与 Sub2API 两条后端各自的「服务暂时不可用」错误（network-failure.ts 的统一分类）。 */
export function isServiceUnavailableError(error: unknown): boolean {
  return (error instanceof NewApiNetworkError && error.reason === 'serviceUnavailable')
    || (error instanceof RealmAccountError && error.code === 'UNAVAILABLE')
}

export interface ManagedCliKeyStoreLike {
  read(userId: number): Promise<StoredManagedCliKey[]>
  save(userId: number, keys: readonly StoredManagedCliKey[], expectedRevision?: number): Promise<void | boolean>
  remove(userId: number, keyId: number): Promise<void>
  captureRevision?: () => number
  getSiteId?: () => string
  /** 三把都缓存时上一次问服务端分组的记录（#1157 第 8 条）。缺省 = 只记在内存里，软件重开就忘。 */
  readGroupCheck?: (userId: number) => Promise<ManagedCliGroupCheck | undefined>
  saveGroupCheck?: (userId: number, check: ManagedCliGroupCheck) => Promise<void>
  /** 画图技能上次记下的两把（xingmang-ai-skill.ts 用，0.2.24 深查 R1）。缺省 = 不记，技能每次开机照旧取明文。 */
  readSkillKeys?: (userId: number) => Promise<ManagedSkillKeys | undefined>
  saveSkillKeys?: (userId: number, keys: ManagedSkillKeys) => Promise<void>
}

interface ResolvedManagedCliKeys {
  subscriptionIssue?: SubscriptionIssue
  subscriptionEnds?: ReadonlyMap<string, number>
  keys: StoredManagedCliKey[]
  failed: ManagedCliKeyFailure[]
  regrouped: ProviderId[]
  storageWarning?: string
}

type ManagedKeyAccountService = Pick<RelayBackendClient,
  'getSessionState' | 'provisionCliKey' | 'getSessionRevision' | 'getActiveSiteId' | 'listUsableGroups'>
  & Partial<Pick<RelayBackendClient, 'getSubscriptionSelf' | 'listKeys' | 'revokeKey'>>
  & Pick<ManagedCliGroupAccountService, 'getAccountGroupHints'>
  & {
    /**
     * 服务状态文件里的型号表（service-status.ts 的 cliModels），挑默认型号时先看它。从不拒绝，读不到给 null；
     * 缺省 = 只用程序自带的那份。挂在这里是因为分组对照也挂在这里：两样都只搭启动时那次读取的便车。
     */
    getCliModelHints?: () => Promise<CliModelHints | null>
    /** 校验本次操作取得的记录在异步读写期间没有被当前账号撤销。 */
    assertKeyCurrent?: (userId: number, keyId: number) => void
    /**
     * 不等、手上现有的分组对照：状态文件这次启动还没读成过给 undefined（说不准对照改没改），读成过给那份里的
     * 对照（没写对照是 null）。三把都缓存、还没到该查的时候只拿它比一下对照改没改，不为它等状态文件（#1157
     * 第 8 条）。缺省 = 照旧等 getAccountGroupHints。
     */
    peekAccountGroupHints?: () => AccountGroupHints | null | undefined
  }

class AccountSessionChangedError extends Error {
  constructor() {
    super('星芒账号已切换，已停止本次密钥初始化')
    this.name = 'AccountSessionChangedError'
  }
}

const inFlightResolutions = new WeakMap<object, Map<string, Promise<ResolvedManagedCliKeys>>>()

// 本机密钥缓存的版本号是整份文件一个（managed-cli-key-store.ts 的 revision）：登录那一轮从读缓存到存回去要联网签好几把，
// 这中间别处存过一次，它带着旧版本号存就被拒，签好的密钥没存下，首页还冒一句「本地密钥缓存已被其他操作更新」。换账号时
// Antigravity 在后台取密钥正好跟它同时（复查 A 第 2 轮第 1 条）。所以同一个账号「读缓存、签、存回去」这一整段按缓存排队，
// 一次只走一段；同一段的重复调用照旧由 inFlightResolutions 合并。只按账号排：换走了的那个账号还没跑完的那段不挡新账号
// （它下一次核账号就停下，不会存）。前面没人时当场开始，不多等一拍。
const keyCacheTurns = new WeakMap<object, Map<number, Promise<void>>>()

function withKeyCacheTurn<T>(keyStore: ManagedCliKeyStoreLike | undefined, userId: number, work: () => Promise<T>): Promise<T> {
  if (!keyStore) return work()
  let turns = keyCacheTurns.get(keyStore)
  if (!turns) {
    turns = new Map()
    keyCacheTurns.set(keyStore, turns)
  }
  const accountTurns = turns
  const previous = accountTurns.get(userId)
  const turn = previous ? previous.then(work) : work()
  const settled = turn.then(() => undefined, () => undefined)
  accountTurns.set(userId, settled)
  void settled.then(() => {
    if (accountTurns.get(userId) === settled) accountTurns.delete(userId)
  })
  return turn
}

interface AccountSessionCapture {
  readonly userId: number
  readonly revision: number | null
  readonly siteId: string | undefined
}

function authenticatedSession(accountService: ManagedKeyAccountService): AccountSessionCapture {
  const session = accountService.getSessionState()
  const userId = session.account?.userId
  if (!session.authenticated || !userId) throw new Error('请先登录星芒账号')
  const revision = accountService.getSessionRevision?.()
  if (revision !== undefined && (!Number.isSafeInteger(revision) || revision < 0)) throw new AccountSessionChangedError()
  return { userId, revision: revision ?? null, siteId: accountService.getActiveSiteId?.() }
}

function assertSameAuthenticatedUser(
  accountService: ManagedKeyAccountService,
  expected: AccountSessionCapture,
): void {
  const session = accountService.getSessionState()
  const revision = accountService.getSessionRevision?.()
  if (!session.authenticated || session.account?.userId !== expected.userId
    || expected.siteId !== accountService.getActiveSiteId?.()
    || (expected.revision !== null && revision !== expected.revision)) {
    throw new AccountSessionChangedError()
  }
}

function rethrowAccountSessionChange(error: unknown): void {
  if (error instanceof AccountSessionChangedError) throw error
}

function isCredentialFailure(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error)
  if (/(?:服务返回|返回)\s*401\b/i.test(message)) return true
  const credential = '(?:API\\s*Key|key|token|密钥|令牌)'
  const invalid = '(?:无效|失效|过期|不存在|已撤销|invalid|expired|revoked)'
  return new RegExp(`${credential}.{0,24}${invalid}|${invalid}.{0,24}${credential}`, 'i').test(message)
}

// new-api 对放在已删、已停分组里的 Key 回 403「无权访问 X 分组」或「分组 X 已被弃用」（rc.40 的
// middleware/auth.go TokenAuth，/v1/models 也过这一道）。Key 本身没坏，换进现在的分组重签就好（#1074）。
function isGroupRejection(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error)
  return /(?:服务返回|返回)\s*403\b/.test(message) && /无权访问\s.+\s分组|分组\s.+\s已被弃用/.test(message)
}

// 三把 Key 都在缓存里的老客户以前从不问服务端分组：站上删组、停组，或发布者改了分组对照，工具一直
// 403，首页照样「已连接」（#1074）。现在隔一阵问一次；不每次同步都问，是因为这一轮本来不用联网，
// 断网开机时不该次次白等一次超时。
const cachedGroupCheckIntervalMs = 24 * 60 * 60 * 1000
const cachedGroupRetryIntervalMs = 10 * 60 * 1000

export type CachedGroupCheck = ManagedCliGroupCheck

// 记进加密缓存里，所以存摘要不存原文：几家各列几个候选名，16 个账号攒起来会撑破缓存的大小上限。
export function accountGroupHintsFingerprint(hints: AccountGroupHints | null): string {
  if (!hints) return ''
  return createHash('sha256').update(JSON.stringify(activeProviderIds.map((provider) => hints[provider] ?? []))).digest('hex')
}

/** hints 给 undefined = 手上还没有对照、说不准改没改：只按时间算，不为它把还没到点的那一查提前。 */
export function isCachedGroupCheckDue(previous: CachedGroupCheck | undefined, hints: string | undefined, now: number): boolean {
  if (!previous || (hints !== undefined && previous.hints !== hints)) return true
  const elapsed = now - previous.at
  // 系统时间往回拨过：记下的那次说明不了什么，当作该查了。
  if (elapsed < 0) return true
  return elapsed >= (previous.succeeded ? cachedGroupCheckIntervalMs : cachedGroupRetryIntervalMs)
}

/**
 * 三把都在缓存里时，服务端认出来的分组能不能把缓存那把 Key 挪过去。这些客户以前从不换组，现在开始换，
 * 就只听明说的：订阅、分组对照、出厂名照着换；另一套名单、按工具专属词认出来的只是猜，缓存那把的分组
 * 服务端还列着时不为一个猜测换掉一把好好的 Key，分组没了才换。没认出来（fallback）从来不挪。
 */
export function movesFullyCachedKey(
  resolved: ResolvedManagedCliGroup,
  cachedGroup: string,
  listedGroups: readonly string[],
): boolean {
  if (resolved.source === 'fallback') return false
  if (resolved.source === 'subscription' || resolved.source === 'mapped' || resolved.source === 'preferred') return true
  return !listedGroups.includes(cachedGroup)
}

/** 星芒替工具签的 Key：以前的固定名 xingmang-desktop-*，或 xm 站新签的「用户名-分组」。别的名字是客户自己建的。 */
export function isManagedToolKeyName(name: string, group: string, username: string | undefined): boolean {
  if (name.startsWith('xingmang-desktop-')) return true
  return username !== undefined && name === buildAccountKeyName(username, group)
}

/**
 * 换组签了新 Key 以后，旧那把要不要在新 Key 写进工具后删掉（yoyo 10-17）：只删星芒签的，客户自建的不碰；
 * 只删分组已经没了的（服务端不再列它），那把放在哪儿都用不了了。分组还在、只是对照改了的不删：
 * 同一账号的另一台电脑可能还在用它。历史账号不删。
 */
export function retiresReplacedKey(
  previous: Pick<StoredManagedCliKey, 'id' | 'name' | 'group'>,
  replacement: { id: number; group: string },
  listedGroups: readonly string[],
  siteId: string | undefined,
  username: string | undefined,
): boolean {
  if (siteId === 'solov-api') return false
  if (previous.id === replacement.id || previous.group === replacement.group) return false
  if (listedGroups.includes(previous.group)) return false
  return isManagedToolKeyName(previous.name, previous.group, username)
}

interface PendingKeyRetirement {
  keyId: number
  replacementId: number
}

// 按缓存那个对象记：同步和写配置是两次调用、各自的账号包装也不一定是同一个，缓存是同一个。缓存会落盘的
// （readGroupCheck / saveGroupCheck）也记一份在这里：同一次启动里不用每轮都去解一遍缓存文件。
const cachedGroupChecks = new WeakMap<ManagedCliKeyStoreLike, Map<string, CachedGroupCheck>>()
// 等新 Key 写进工具再删的旧 Key，只记在内存里：软件关了就忘，旧那把留在账号里，宁可不删（失败不删）。
const pendingKeyRetirements = new WeakMap<ManagedCliKeyStoreLike, Map<string, PendingKeyRetirement>>()

function storeScopedMap<T>(registry: WeakMap<ManagedCliKeyStoreLike, Map<string, T>>, keyStore: ManagedCliKeyStoreLike): Map<string, T> {
  let entries = registry.get(keyStore)
  if (!entries) {
    entries = new Map()
    registry.set(keyStore, entries)
  }
  return entries
}

async function previousGroupCheck(
  keyStore: ManagedCliKeyStoreLike,
  checks: Map<string, CachedGroupCheck>,
  scope: string,
  userId: number,
): Promise<CachedGroupCheck | undefined> {
  const known = checks.get(scope)
  if (known || typeof keyStore.readGroupCheck !== 'function') return known
  const stored = await keyStore.readGroupCheck(userId).catch(() => undefined)
  if (stored && !checks.has(scope)) checks.set(scope, stored)
  return checks.get(scope)
}

// 记不下来只是下次开机再问一次，不让这一轮同步失败。
async function rememberGroupCheck(
  keyStore: ManagedCliKeyStoreLike,
  checks: Map<string, CachedGroupCheck>,
  scope: string,
  userId: number,
  record: CachedGroupCheck,
): Promise<void> {
  checks.set(scope, record)
  if (typeof keyStore.saveGroupCheck === 'function') await keyStore.saveGroupCheck(userId, record).catch(() => undefined)
}

// 没到点时只拿手上现有的对照比，不等状态文件；没有不等的那条路时照旧等。
async function knownGroupHintsFingerprint(accountService: ManagedKeyAccountService): Promise<string | undefined> {
  if (typeof accountService.peekAccountGroupHints !== 'function') {
    return accountGroupHintsFingerprint(await loadAccountGroupHints(accountService))
  }
  if (accountService.getActiveSiteId?.() === 'solov-api') return accountGroupHintsFingerprint(null)
  try {
    const hints = accountService.peekAccountGroupHints()
    return hints === undefined ? undefined : accountGroupHintsFingerprint(hints)
  } catch {
    return undefined
  }
}

function retirementSlot(siteId: string | undefined, userId: number, provider: ProviderId): string {
  return `${siteId ?? ''}:${userId}:${provider}`
}

function noteKeyRetirement(
  keyStore: ManagedCliKeyStoreLike,
  slot: string,
  previous: StoredManagedCliKey,
  replacement: { id: number; group: string },
  listing: ManagedCliGroupListing,
  siteId: string | undefined,
  username: string | undefined,
): void {
  const retirements = storeScopedMap(pendingKeyRetirements, keyStore)
  if (retiresReplacedKey(previous, replacement, listing.names, siteId, username)) {
    retirements.set(slot, { keyId: previous.id, replacementId: replacement.id })
  } else {
    retirements.delete(slot)
  }
}

// 新 Key 已经写进这家工具了才删旧那把。删不掉、核不清都只是账号里多留一把 Key，不算这家工具配置失败。
async function retireReplacedKey(
  accountService: ManagedKeyAccountService,
  keyStore: ManagedCliKeyStoreLike,
  slot: string,
  written: StoredManagedCliKey,
  capture: AccountSessionCapture,
): Promise<void> {
  const retirements = pendingKeyRetirements.get(keyStore)
  const pending = retirements?.get(slot)
  if (!retirements || !pending || pending.replacementId !== written.id) return
  retirements.delete(slot)
  const { listKeys, revokeKey } = accountService
  if (typeof listKeys !== 'function' || typeof revokeKey !== 'function') return
  try {
    assertSameAuthenticatedUser(accountService, capture)
    // 本机记的分组可能已经过时：站上删组时常先把 Key 挪到新分组下接着用（catalog.ts 的 retiredAccountGroups），
    // Claude Desktop 那份拷贝之类可能还拿着它。动手前照服务端现在的样子再核一遍：这把还在、名字仍是星芒签的、
    // 所在的分组确实已经不能用，才删。
    const [current, listing] = await Promise.all([
      findAccountKeyById((query) => listKeys.call(accountService, query), pending.keyId),
      loadManagedCliGroupListing(accountService),
    ])
    assertSameAuthenticatedUser(accountService, capture)
    if (!current || !listing) return
    if (!retiresReplacedKey(current, written, listing.names, accountService.getActiveSiteId?.(),
      accountService.getSessionState().account?.username)) return
    await revokeKey.call(accountService, pending.keyId)
  } catch {
    // 见上。账号中途换了也落到这里：不拿旧账号的 Key 编号去动新账号。
  }
}

// 换了分组签的新 Key 照抄旧那把此刻的限制（11-18 复核 O03）：设了上限只给剩下的，设了到期日照旧到期。
// 历史账号买订阅、订阅到期，分组改名、被删，都会让工具换一个分组签 Key；以前新的一律不限额、永不过期，
// 客户给这个工具设的上限就悄悄没了。上限用完了、已经到期了的不换（换过去就等于放开，同 D3 那两道）；
// 读不到旧那把也不换，照实报错、下一轮再试，不退成不限额。网页上已经删掉的没有限制可抄，照旧签。
async function regroupedKeyLimits(
  accountService: ManagedKeyAccountService,
  previous: Pick<StoredManagedCliKey, 'id'>,
  siteId: string | undefined,
): Promise<InheritedKeySettings | null> {
  const { listKeys } = accountService
  // 正式的两套包装（ipc/handlers/context.ts）都带着密钥列表，缺它的只有只测分组的替身。
  if (typeof listKeys !== 'function') return null
  const current = await findAccountKeyById((query) => listKeys.call(accountService, query), previous.id)
  if (!current) return null
  const expiredTime = accountKeyExpiredTime(current.expiredAt)
  if (expiredTime !== -1 && expiredTime * 1000 <= Date.now()) {
    throw new Error(siteId === 'solov-api' ? sub2ApiManagedKeyStoppedMessage : managedKeyStoppedMessage)
  }
  if (current.status === 4 || isUsedUpKeyLimit(current)) throw new Error(managedKeyQuotaExhaustedMessage)
  if (current.status !== 1) throw new Error(siteId === 'solov-api' ? sub2ApiManagedKeyStoppedMessage : managedKeyStoppedMessage)
  // Sub2API 的额度是金额、new-api 的是整数额度单位，各取后端允许的最小正数（同撤销后换新那条）。
  return inheritedKeySettings(current, siteId === 'solov-api' ? 0.01 : 1)
}

// 照抄了限制就一定新签：同组里一把不限额的同名 Key 会被直接拿来用，限制又丢了。
function regroupedKeyInput(limits: InheritedKeySettings | null): Partial<InheritedKeySettings> & { fresh?: true } {
  return limits ? { ...limits, fresh: true } : {}
}

/**
 * The cached keys this account may use without going online. A cache bound
 * to another site proves nothing here. Old/unscoped stores only prove their
 * shipped names. The realm-bound encrypted store may also prove a renamed
 * group without going online.
 */
function usableCachedKeys(
  cached: readonly StoredManagedCliKey[],
  profiles: Record<ProviderId, { group: string }>,
  activeSiteId: string | undefined,
  cacheSiteId: string | undefined,
): StoredManagedCliKey[] {
  const foreignCache = cacheSiteId !== undefined && activeSiteId !== undefined && cacheSiteId !== activeSiteId
  if (foreignCache) return []
  const scopedCache = activeSiteId !== undefined && cacheSiteId === activeSiteId
  return scopedCache ? [...cached] : cached.filter((entry) => entry.group === profiles[entry.provider].group)
}

function checkSubscriptionEnd(ends: ReadonlyMap<string, number> | undefined, group: string): void {
  if ((ends?.get(group) ?? Infinity) <= Date.now()) throw new Error('订阅已到期，请刷新订阅信息')
}

type SubscriptionScope = {
  check: ManagedSubscriptionCheck
  ownership: (keys: readonly StoredManagedCliKey[], provider: ProviderId) => 'current' | 'replaced' | null
}

async function resolveManagedCliKeys(
  accountService: ManagedKeyAccountService,
  capture: AccountSessionCapture,
  keyStore?: ManagedCliKeyStoreLike,
  requested: readonly ProviderId[] = activeProviderIds,
  scope?: SubscriptionScope,
): Promise<ResolvedManagedCliKeys> {
  const candidates = activeProviderIds.filter(provider => requested.includes(provider))
  const full = !scope && candidates.length === activeProviderIds.length
  const serviceKey = accountService as object
  const userId = capture.userId
  const resolutionKey = `${capture.siteId ?? ''}:${userId}:${capture.revision ?? 'legacy'}:${candidates.join(',')}:${scope ? JSON.stringify(scope.check) : 'sync'}`
  let serviceResolutions = inFlightResolutions.get(serviceKey)
  const existing = serviceResolutions?.get(resolutionKey)
  if (existing) return existing
  if (!serviceResolutions) {
    serviceResolutions = new Map()
    inFlightResolutions.set(serviceKey, serviceResolutions)
  }

  const operation = withKeyCacheTurn(keyStore, userId, async (): Promise<ResolvedManagedCliKeys> => {
    assertSameAuthenticatedUser(accountService, capture)
    let cached: StoredManagedCliKey[] = []
    if (keyStore) {
      try {
        cached = await keyStore.read(userId)
      } catch (error) {
        // 点名写入读不到整份缓存时不能拿部分结果覆盖，也无法核对原来的限额。
        if (!full) throw error
        // A damaged ciphertext or unavailable OS keychain must not trap a new
        // machine in onboarding. Keep the read API explicit for callers that
        // need to distinguish corruption, but let provisioning rebuild the
        // cache through save() (which quarantines a damaged record and
        // surfaces a transient read failure as a storage warning instead).
        // The save path below rebuilds the record after provisioning. A
        // recoverable read failure is therefore not itself a user-facing
        // storage failure.
      }
    }
    const cacheRevision = keyStore?.captureRevision?.()
    assertSameAuthenticatedUser(accountService, capture)
    const profiles = resolveManagedCliKeyProfiles(accountService.getActiveSiteId?.())
    const activeSiteId = accountService.getActiveSiteId?.()
    const cacheSite = keyStore?.getSiteId?.()
    const foreign = cacheSite !== undefined && activeSiteId !== undefined && cacheSite !== activeSiteId
    const usableCache = usableCachedKeys(cached, profiles, activeSiteId, cacheSite)
    // 历史账号例外：订阅是在服务端买、在服务端到期的，本机缓存看不出来，
    // 每次都得问一次，否则买了订阅工具也还在扣余额。
    const everyKeyCached = !subscriptionsBindKeyGroups(accountService) && activeProviderIds.every((provider) => (
      usableCache.some((entry) => entry.provider === provider)
    ))
    let listing: ManagedCliGroupListing | null = null
    let groupCheck: { checks: Map<string, CachedGroupCheck>; scope: string; record: CachedGroupCheck } | null = null
    let subscriptionIssue: SubscriptionIssue | undefined
    if (!everyKeyCached) {
      listing = await loadManagedCliGroupListing(accountService, issue => { subscriptionIssue = issue })
      if (!subscriptionsBindKeyGroups(accountService) || listing) subscriptionIssue = undefined
      else subscriptionIssue ??= 'unknown'
    } else if (keyStore) {
      const checks = storeScopedMap(cachedGroupChecks, keyStore)
      const scope = `${activeSiteId ?? ''}:${userId}`
      const previous = await previousGroupCheck(keyStore, checks, scope, userId)
      const knownHints = await knownGroupHintsFingerprint(accountService)
      assertSameAuthenticatedUser(accountService, capture)
      if (isCachedGroupCheckDue(previous, knownHints, Date.now())) {
        listing = await loadManagedCliGroupListing(accountService)
        // 记的是这次查分组真用上的那份对照：查的时候已经等过状态文件，这里不再多等。
        const hints = accountGroupHintsFingerprint(await loadAccountGroupHints(accountService))
        groupCheck = { checks, scope, record: { at: Date.now(), succeeded: listing !== null, hints } }
        // 点名检查不延后其他工具的下次分组检查。
        if (full) await rememberGroupCheck(keyStore, checks, scope, userId, groupCheck.record)
      }
    }
    const resolvedGroups = listing?.resolved ?? null
    assertSameAuthenticatedUser(accountService, capture)
    // 订阅补写不能顺手初始化另一把密钥，只有在用、归属仍匹配且服务端确认过的组才进入签发循环。
    const targets = scope ? candidates.filter(provider => {
      const resolved = resolvedGroups?.[provider]
      if (!resolved || resolved.source === 'fallback' || !usableCache.some(entry => entry.provider === provider)) return false
      if (scope.check.kind === 'activate' && (resolved.source !== 'subscription'
        || (scope.check.group && scope.check.group !== resolved.group))) return false
      return Boolean(scope.ownership(usableCache, provider))
    }) : candidates
    if (scope && !targets.length) {
      return { keys: [], failed: [], regrouped: [], subscriptionIssue: subscriptionIssue ?? 'inactive' }
    }
    const groupFor = (provider: ProviderId): string => {
      const resolved = resolvedGroups?.[provider]
      const cachedGroup = usableCache.find((entry) => entry.provider === provider)?.group
      if (everyKeyCached && listing && resolved && cachedGroup !== undefined) {
        return movesFullyCachedKey(resolved, cachedGroup, listing.names) ? resolved.group : cachedGroup
      }
      // A fallback means the listing did not identify a new owner. It does
      // not invalidate a group already confirmed when this key was issued.
      // 历史账号订阅到期也走这条：服务端还给得出这家工具的普通分组时会认出来、
      // 换回去；认不出时换去写死的名字只会签 Key 失败，配置里仍是这把旧 Key。
      return (resolved?.source !== 'fallback' ? resolved?.group : undefined)
        ?? cachedGroup
        ?? profiles[provider].group
    }
    // A group rename on the account backend must invalidate the old local
    // entry. Otherwise a cached secret from the previous production config
    // would bypass provisioning and keep writing requests to a stale group.
    const keys = new Map(usableCache.flatMap((entry) => {
      const profile = profiles[entry.provider]
      return profile && groupFor(entry.provider) === entry.group ? [[entry.provider, entry] as const] : []
    }))
    const failed: ManagedCliKeyFailure[] = []
    const regrouped: ProviderId[] = []
    // 换组没换成、旧那把又带着限制（或者还没读清带没带）的几家：旧那把这一轮不交出去，但缓存里得留着它，
    // 拿掉了下一轮就认不出这是换组，会照常签一把不限额的。
    const retained = new Map<ProviderId, StoredManagedCliKey>()
    let fetchedFromServer = false
    let droppedDeadKey = false

    // 下线的工具（Gemini CLI）不再签 Key：历史账号多半已经没有它的分组，签不出来会让每次登录都报一条失败。
    const username = accountService.getSessionState().account?.username
    for (const provider of targets) {
      if (keys.has(provider)) continue
      const group = groupFor(provider)
      const previous = usableCache.find((entry) => entry.provider === provider)
      const previousGroup = previous?.group
      let guardsLimits = false
      try {
        assertSameAuthenticatedUser(accountService, capture)
        let limits: InheritedKeySettings | null = null
        if (previous && previousGroup !== group) {
          guardsLimits = true
          limits = await regroupedKeyLimits(accountService, previous, activeSiteId)
          guardsLimits = limits !== null
          assertSameAuthenticatedUser(accountService, capture)
        }
        checkSubscriptionEnd(listing?.subscriptionEnds, group)
        if (scope && !scope.ownership(usableCache, provider)) throw new Error('工具连接来源已变化，请重新核对')
        const result = await accountService.provisionCliKey({
          name: profiles[provider].keyName,
          group,
          ...regroupedKeyInput(limits),
        })
        assertSameAuthenticatedUser(accountService, capture)
        accountService.assertKeyCurrent?.(userId, result.id)
        keys.set(provider, {
          id: result.id,
          provider,
          group,
          name: result.name,
          key: result.key,
        })
        if (previousGroup !== undefined && previousGroup !== group) regrouped.push(provider)
        if (previous && keyStore && listing) {
          noteKeyRetirement(keyStore, retirementSlot(activeSiteId, userId, provider), previous, { id: result.id, group }, listing, activeSiteId, username)
        }
        fetchedFromServer = true
      } catch (error) {
        rethrowAccountSessionChange(error)
        if ((guardsLimits || scope) && previous) retained.set(provider, previous)
        if (groupCheck && listing && previous) {
          if (listing.names.includes(previous.group)) {
            // 三把都缓存、对照改了却没换过去：旧那把的分组还在、照样能用，接着用它，过一会儿再试。
            keys.set(provider, previous)
            if (full && keyStore) await rememberGroupCheck(keyStore, groupCheck.checks, groupCheck.scope, userId, { ...groupCheck.record, succeeded: false })
            continue
          }
          if (retained.has(provider)) {
            // 分组没了，旧那把却得留着（见 retained）：缓存还是全的，过一会儿就再查一次、照实报，不等到明天。
            if (full && keyStore) await rememberGroupCheck(keyStore, groupCheck.checks, groupCheck.scope, userId, { ...groupCheck.record, succeeded: false })
          } else {
            // 分组没了，旧那把已经用不了：从缓存里拿掉，下一轮照常重签、照实报失败，不再拿它当「已连好」。
            droppedDeadKey = true
          }
        }
        // 签 Key 那次请求走的线路、状态码、请求编号跟着这条失败走，写 Key 失败的日志要用（request-diagnostics.ts）。
        failed.push(carryRequestDiagnostics(error, {
          provider,
          group,
          message: error instanceof Error ? error.message : 'CLI 密钥初始化失败',
          ...(isServiceUnavailableError(error) ? { serviceUnavailable: true } : {}),
        }))
      }
    }

    let storageWarning: string | undefined
    if (keyStore && !foreign && (fetchedFromServer || droppedDeadKey)) {
      try {
        assertSameAuthenticatedUser(accountService, capture)
        // 下线工具以前签的那把还留在缓存里，不因为这次保存丢掉；只是不再交出去写配置。
        const cachedKeys = providerIds.flatMap((provider) => {
          const entry = targets.some(target => target === provider)
            ? keys.get(provider) ?? retained.get(provider)
            : cached.find(item => item.provider === provider)
          return entry ? [entry] : []
        })
        for (const key of cachedKeys) accountService.assertKeyCurrent?.(userId, key.id)
        const saved = cacheRevision === undefined
          ? await keyStore.save(userId, cachedKeys)
          : await keyStore.save(userId, cachedKeys, cacheRevision)
        assertSameAuthenticatedUser(accountService, capture)
        if (saved === false) storageWarning = '本地密钥缓存已被其他操作更新，本次保留新缓存'
      } catch (error) {
        rethrowAccountSessionChange(error)
        storageWarning = error instanceof Error ? error.message : '本地密钥保存失败'
      }
    }

    assertSameAuthenticatedUser(accountService, capture)
    return {
      keys: targets.flatMap((provider) => {
        const entry = keys.get(provider)
        return entry ? [entry] : []
      }),
      failed,
      regrouped,
      ...(subscriptionIssue ? { subscriptionIssue } : {}),
      ...(listing?.subscriptionEnds ? { subscriptionEnds: listing.subscriptionEnds } : {}),
      ...(storageWarning ? { storageWarning } : {}),
    }
  })
  const trackedOperation = operation.finally(() => {
    const current = inFlightResolutions.get(serviceKey)
    if (current?.get(resolutionKey) !== trackedOperation) return
    current.delete(resolutionKey)
    if (current.size === 0) inFlightResolutions.delete(serviceKey)
  })
  serviceResolutions.set(resolutionKey, trackedOperation)
  return trackedOperation
}

export async function syncManagedCliKeySummary(
  accountService: ManagedKeyAccountService,
  keyStore?: ManagedCliKeyStoreLike,
): Promise<ManagedCliKeySyncSummary> {
  const capture = authenticatedSession(accountService)
  const result = await resolveManagedCliKeys(accountService, capture, keyStore)
  assertSameAuthenticatedUser(accountService, capture)
  return {
    ready: result.keys.map(({ provider, group, name }) => ({ provider, group, name })),
    failed: result.failed,
    ...(result.subscriptionIssue ? { subscriptionIssue: result.subscriptionIssue } : {}),
    ...(result.regrouped.length ? { regrouped: result.regrouped } : {}),
    ...(result.storageWarning ? { storageWarning: result.storageWarning } : {}),
  }
}

async function loadCliModelHints(accountService: ManagedKeyAccountService): Promise<CliModelHints | null> {
  if (typeof accountService.getCliModelHints !== 'function') return null
  try {
    return await accountService.getCliModelHints()
  } catch {
    return null
  }
}

// 失效重签只换缓存里这一家的那条。手上的 keys 只有在用的工具，拿它整份存回去会丢掉下线工具（Gemini）
// 以前签的那把和别处刚换好的条目，所以照缓存现在的样子改一条，跟同步那一轮保存的口径一致（#1093 第 6 条）。
// 新 Key 已经签好了：缓存没存上只是下次同步再签一把，不该让这把写不进配置。
async function cacheReplacementKey(
  keyStore: ManagedCliKeyStoreLike,
  userId: number,
  replacement: StoredManagedCliKey,
  assertSession: () => void,
): Promise<void> {
  try {
    // 只换自己这一格、别的格照读到的留，所以被拒（别处刚存过）时按最新那份再来一次是安全的；再被拒就算了，
    // 下次用到时重签一把，不为缓存卡住客户。
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const stored = await keyStore.read(userId)
      const revision = keyStore.captureRevision?.()
      assertSession()
      const cachedKeys = providerIds.flatMap((provider) => {
        if (provider === replacement.provider) return [replacement]
        const entry = stored.find((item) => item.provider === provider)
        return entry ? [entry] : []
      })
      const saved = revision === undefined
        ? await keyStore.save(userId, cachedKeys)
        : await keyStore.save(userId, cachedKeys, revision)
      if (saved !== false) return
    }
  } catch (error) {
    rethrowAccountSessionChange(error)
  }
}

export async function configureManagedClis(
  accountService: ManagedKeyAccountService,
  systemService: Pick<SystemService, 'fetchAvailableModels' | 'saveConfig' | 'noteRouteFollowRestart'> & Partial<Pick<SystemService, 'getConfig'>>,
  providers: readonly ProviderId[],
  preferredModels: Partial<Record<ProviderId, string>>,
  previewOnboarding: boolean,
  keyStore?: ManagedCliKeyStoreLike,
  mode: ConfigSavePayload['mode'] = 'merge',
  intent: 'automatic' | 'explicit' = 'automatic',
  keepKeys: readonly ProviderId[] = [],
  subscriptionCheck?: ManagedSubscriptionCheck,
): Promise<ManagedCliConfigurationOutcome> {
  if (providers.length === 0) return { configured: [], failed: [] }
  const capture = authenticatedSession(accountService)
  const userId = capture.userId
  if (subscriptionCheck && (capture.siteId !== 'solov-api' || !subscriptionsBindKeyGroups(accountService)
    || subscriptionCheck.userId !== userId || !keyStore || keyStore.getSiteId?.() !== capture.siteId
    || previewOnboarding || mode !== 'merge' || intent !== 'automatic' || keepKeys.length)) throw new AccountSessionChangedError()
  const scope: SubscriptionScope | undefined = subscriptionCheck ? {
    check: subscriptionCheck,
    ownership(keys, provider) {
      assertSameAuthenticatedUser(accountService, capture)
      const config = systemService.getConfig?.(previewOnboarding, keys)
      const current = config?.providers[provider]
      if (config?.ownershipPending || !current || current.configurationOwnership !== 'account'
        || !current.hasApiKey || !current.matchesRelay || current.configurationConflict) return null
      return current.configurationAccountMatched ? 'current' : current.configurationKeyReplaced ? 'replaced' : null
    },
  } : undefined
  // 换线路这一轮沿用配置里那把的几家（#1159）用不上托管 Key。点名重写不在此列：那是客户要换成自动那把。
  const kept = new Set(intent === 'explicit' ? [] : keepKeys.filter((provider) => providers.includes(provider)))
  const needsManagedKeys = providers.some((provider) => !kept.has(provider))
  // 和签 Key 一起等；真到挑型号那一步才用得上。全是沿用的就不去问服务端：换线路多半正赶上网络不好。
  let pendingModelHints = needsManagedKeys && !scope ? loadCliModelHints(accountService) : null
  const synchronized: ResolvedManagedCliKeys = needsManagedKeys
    ? await resolveManagedCliKeys(accountService, capture, keyStore, providers.filter(provider => !kept.has(provider)), scope)
    : { keys: [], failed: [], regrouped: [] }
  assertSameAuthenticatedUser(accountService, capture)
  const keys = new Map(synchronized.keys.map((entry) => [entry.provider, entry]))
  const syncFailures = new Map(synchronized.failed.map((entry) => [entry.provider, entry]))
  const outcome: ManagedCliConfigurationOutcome = { configured: [], failed: [] }
  if (synchronized.subscriptionIssue) outcome.subscriptionIssue = synchronized.subscriptionIssue
  if (scope && (synchronized.subscriptionIssue || synchronized.storageWarning)) {
    return { ...outcome, subscriptionIssue: synchronized.subscriptionIssue ?? 'unknown' }
  }
  const checkedCache = scope && keyStore ? await keyStore.read(userId) : []
  const cacheRevision = scope && keyStore?.captureRevision?.()
  assertSameAuthenticatedUser(accountService, capture)
  for (const provider of providers) {
    if (scope && !keys.has(provider) && !syncFailures.has(provider)) continue
    if (kept.has(provider)) {
      // 客户在密钥页「写进工具」、配置窗口自己选的那把：Key 和型号原样，只跟着线路换地址。空 Key 交给 saveConfig
      // 沿用配置里那把，它照旧只认来源是当前账号、之后没人动过的配置，也照旧拿这把查一遍型号还在不在。
      try {
        const model = preferredModels[provider]
        if (!model) throw new Error('默认模型尚未写入配置')
        assertSameAuthenticatedUser(accountService, capture)
        await systemService.saveConfig(
          { provider, apiKey: '', model, mode },
          previewOnboarding,
          () => assertSameAuthenticatedUser(accountService, capture),
          { source: 'account', automatic: true },
        )
        assertSameAuthenticatedUser(accountService, capture)
        outcome.configured.push(provider)
      } catch (error) {
        outcome.failed.push(failedConfiguration(provider, error))
      }
      continue
    }
    let managedKey = keys.get(provider)
    if (!managedKey) {
      const syncFailure = syncFailures.get(provider)
      outcome.failed.push(carryRequestDiagnostics(syncFailure, {
        provider,
        message: syncFailure?.message ?? '对应分组密钥未就绪',
        ...(syncFailure?.serviceUnavailable ? { serviceUnavailable: true } : {}),
      }))
      continue
    }
    const checkedKey = scope ? checkedCache.find(entry => entry.provider === provider) : undefined
    const checkBeforeWrite = () => {
      assertSameAuthenticatedUser(accountService, capture)
      accountService.assertKeyCurrent?.(userId, managedKey!.id)
      checkSubscriptionEnd(synchronized.subscriptionEnds, managedKey!.group)
      // saveConfig 会在写入中途暂记手动来源，这道跨阶段守卫只核对会话、有效期和缓存。
      if (scope && (cacheRevision !== keyStore?.captureRevision?.() || checkedKey?.key !== managedKey!.key)) {
        throw new Error('工具连接来源已变化，请重新核对')
      }
    }
    try {
      checkBeforeWrite()
      const source = scope?.ownership(checkedCache, provider)
      if (scope && !source) throw new Error('工具连接来源已变化，请重新核对')
      if (source === 'current') {
        (outcome.subscriptionCurrent ??= []).push(provider)
        continue
      }
      pendingModelHints ??= loadCliModelHints(accountService)
      let models: string[]
      try {
        models = await systemService.fetchAvailableModels(managedKey.key, { bypassCache: true })
      } catch (error) {
        checkBeforeWrite()
        // 订阅核对只使用刚确认的那把，不能因限流、认证或型号查询失败再换一次。
        if (scope) throw error
        // 额度上限用完的 401 不是凭据失效：重签只会换来一把不限额的新 Key。
        if (isKeyQuotaExhaustedMessage(error instanceof Error ? error.message : String(error))) {
          throw new Error(managedKeyQuotaExhaustedMessage)
        }
        const groupRejected = isGroupRejection(error)
        if (!groupRejected && !isCredentialFailure(error)) throw error
        const siteId = accountService.getActiveSiteId?.()
        const profile = resolveManagedCliKeyProfiles(siteId)[provider]
        // 失效也可能是分组改名；重签前先问服务端。组列表暂不可用时沿用
        // 原 Key 已确认过的组名，不把动态组误换成出厂组名。
        const listing = await loadManagedCliGroupListing(accountService)
        assertSameAuthenticatedUser(accountService, capture)
        const resolved = listing?.resolved[provider]
        const group = (resolved?.source !== 'fallback' ? resolved?.group : undefined) ?? managedKey.group
        // 换到别的分组重签同样照抄旧那把的限制（O03）；上限用完、已经到期、读不到就停在这里。
        const limits = group === managedKey.group ? null : await regroupedKeyLimits(accountService, managedKey, siteId)
        assertSameAuthenticatedUser(accountService, capture)
        checkBeforeWrite()
        // 先从缓存拿掉失效的那把，下面重签没成也不会下次再拿它去试；拿不掉只是多试一次，不挡重签。
        // 照抄了限制的、上面停下的都不拿：下一轮还要靠它认出这是换组，签成了下面会整条换掉。
        if (keyStore && !limits) await keyStore.remove(userId, managedKey.id).catch(() => undefined)
        assertSameAuthenticatedUser(accountService, capture)
        // 分组被拒、又认不出别的分组可换：同一个分组里重签只会拿回同一把，照服务端原话报。
        if (groupRejected && group === managedKey.group) throw error
        checkBeforeWrite()
        const replacement = await accountService.provisionCliKey({ name: profile.keyName, group, ...regroupedKeyInput(limits) })
        checkBeforeWrite()
        accountService.assertKeyCurrent?.(userId, replacement.id)
        assertSameAuthenticatedUser(accountService, capture)
        if (keyStore && listing) {
          noteKeyRetirement(keyStore, retirementSlot(siteId, userId, provider), managedKey, { id: replacement.id, group }, listing, siteId,
            accountService.getSessionState().account?.username)
        }
        managedKey = {
          id: replacement.id,
          provider,
          group,
          name: replacement.name,
          key: replacement.key,
        }
        keys.set(provider, managedKey)
        if (keyStore) await cacheReplacementKey(keyStore, userId, managedKey, checkBeforeWrite)
        checkBeforeWrite()
        models = await systemService.fetchAvailableModels(managedKey.key, { bypassCache: true })
      }
      assertSameAuthenticatedUser(accountService, capture)
      if (models.length === 0) throw new Error('当前分组未返回可用模型')
      const model = resolveDefaultCliModel(provider, models, preferredModels[provider], await pendingModelHints)
      if (!model) throw new Error('当前分组未返回可用于交互的默认模型，请选择其他分组或手动配置模型')
      const payload: ConfigSavePayload = { provider, apiKey: managedKey.key, model, mode }
      checkBeforeWrite()
      if (scope && scope.ownership(checkedCache, provider) !== 'replaced') throw new Error('工具连接来源已变化，请重新核对')
      await systemService.saveConfig(
        payload,
        previewOnboarding,
        checkBeforeWrite,
        { source: 'account', automatic: intent !== 'explicit',
          ...(scope ? { replacedKeyDigests: checkedKey?.replacedKeyDigests ?? [] } : {}) },
      )
      assertSameAuthenticatedUser(accountService, capture)
      outcome.configured.push(provider)
      if (keyStore) {
        await retireReplacedKey(accountService, keyStore, retirementSlot(accountService.getActiveSiteId?.(), userId, provider), managedKey, capture)
      }
    } catch (error) {
      outcome.failed.push(failedConfiguration(provider, error))
    }
  }
  // 换线路以后跟过去的这一轮写完了：开着的工具要重开才走新线路，这一轮一次说完（历史账号，#1061 第 2 条）。
  await systemService.noteRouteFollowRestart?.(outcome.configured)
  return outcome
}

// 账号中途换了照旧整轮作废；其余的照原话交回界面，查型号那次请求的诊断跟着走（request-diagnostics.ts）。
function failedConfiguration(provider: ProviderId, error: unknown): ManagedCliConfigurationOutcome['failed'][number] {
  rethrowAccountSessionChange(error)
  return carryRequestDiagnostics(error, {
    provider,
    message: error instanceof Error ? error.message : 'CLI 配置失败',
    ...(isServiceUnavailableError(error) ? { serviceUnavailable: true } : {}),
  })
}

/** Antigravity 拿到的那把密钥和它此刻能用的型号。key 是明文，只在主进程里交给写设置那一步，不过 IPC（I3）。 */
export interface AntigravityManagedKey {
  key: string
  group: string
  models: string[]
}

/**
 * 账号里认不出 Gemini 分组、分组被拒又没有别的可换、分组列不出型号时给客户的那句。yoyo 11-23 定：历史账号
 * 也照同一套做，不可用就说服务暂时不可用（历史账号的 Gemini 分组上游 11-19 起基本不可用）。
 */
export class AntigravityServiceUnavailableError extends Error {
  constructor() {
    super(networkFailureMessages.serviceUnavailable)
    this.name = 'AntigravityServiceUnavailableError'
  }
}

// 列不出型号就没有菜单可写，换成那句；列得出来就整份交出去，菜单怎么排、怎么收窄归 antigravity-gateway.ts。
function antigravityKey(entry: StoredManagedCliKey, models: readonly string[]): AntigravityManagedKey {
  if (models.length === 0) throw new AntigravityServiceUnavailableError()
  return { key: entry.key, group: entry.group, models: [...models] }
}

/**
 * Antigravity 用的密钥：Gemini 分组那一把，和下线的 Gemini CLI 是同一把（同名、同组、缓存里同一格），老客户
 * 以前签过的直接接着用。只在客户点 Antigravity 的安装、保存、打开时才签：登录时的那一轮只签 activeProviderIds，
 * 不为一个客户可能不用的工具每次登录多签一把。
 *
 * 缓存里那把先拿去问一次型号，凭据失效、分组被拒才重签，规矩和 configureManagedClis 失效重签那段一致：额度上限
 * 用完的不重签（重签只会换来一把不限额的），换分组照抄旧那把的限制，先问服务端分组再签。不删旧那把：那是给
 * 换组签 Key 用的（retireReplacedKey），这里宁可在账号里多留一把。
 */
export async function resolveAntigravityManagedKey(
  accountService: ManagedKeyAccountService,
  modelService: Pick<SystemService, 'fetchAvailableModels'>,
  keyStore?: ManagedCliKeyStoreLike,
): Promise<AntigravityManagedKey> {
  const capture = authenticatedSession(accountService)
  // 跟登录那一轮、另一次取 Antigravity 密钥排同一队（withKeyCacheTurn）：换账号时后台跟的那一步和登录那一轮同时开始，
  // 排在后面的读到的是前面存好的缓存，不会两边都签、互相把对方签好的冲掉；跟的那一步和客户点「打开」撞上也只签一把。
  return withKeyCacheTurn(keyStore, capture.userId, () => resolveAntigravityManagedKeyInTurn(accountService, modelService, capture, keyStore))
}

async function resolveAntigravityManagedKeyInTurn(
  accountService: ManagedKeyAccountService,
  modelService: Pick<SystemService, 'fetchAvailableModels'>,
  capture: AccountSessionCapture,
  keyStore: ManagedCliKeyStoreLike | undefined,
): Promise<AntigravityManagedKey> {
  const userId = capture.userId
  const assertSession = () => assertSameAuthenticatedUser(accountService, capture)
  // 排队时可能换了账号：轮到这里先核一次，不替上一个账号读缓存、签密钥。
  assertSession()
  const siteId = accountService.getActiveSiteId?.()
  const profiles = resolveManagedCliKeyProfiles(siteId)
  const profile = profiles.gemini
  // 缓存读不出来跟 resolveManagedCliKeys 一样当作没有，照常去签；签好以后的那次保存会把坏掉的那份换掉。
  const cached = keyStore ? await keyStore.read(userId).catch((): StoredManagedCliKey[] => []) : []
  assertSession()
  const previous = usableCachedKeys(cached, profiles, siteId, keyStore?.getSiteId?.())
    .find((entry) => entry.provider === 'gemini')

  // 历史账号即使能列型号，也可能仍在普通组。与签发复用同一份结果，核对失败保留旧设置。
  const bound = subscriptionsBindKeyGroups(accountService)
  const checked = bound ? await loadManagedCliGroupListing(accountService) : null
  assertSession()
  if (bound && (!checked || checked.resolved.gemini.source === 'fallback')) throw new Error('暂时无法核对 Antigravity 的订阅分组，请稍后重试')
  const changing = previous && checked && checked.resolved.gemini.group !== previous.group
  let rejection: { error: unknown; groupRejected: boolean } | null = null
  if (previous && !changing) {
    let models: string[] | null = null
    try {
      models = await modelService.fetchAvailableModels(previous.key, { bypassCache: true })
    } catch (error) {
      if (isKeyQuotaExhaustedMessage(error instanceof Error ? error.message : String(error))) {
        throw new Error(managedKeyQuotaExhaustedMessage)
      }
      const groupRejected = isGroupRejection(error)
      if (!groupRejected && !isCredentialFailure(error)) throw error
      rejection = { error, groupRejected }
    }
    assertSession()
    checkSubscriptionEnd(checked?.subscriptionEnds, previous.group)
    if (models) return antigravityKey(previous, models)
  }

  // 失效也可能是分组改名，签之前先问服务端。组列表暂不可用时沿用旧那把已确认过的组名，再没有才用出厂名。
  const listing = checked ?? await loadManagedCliGroupListing(accountService)
  assertSession()
  const resolved = listing?.resolved.gemini
  const identified = resolved?.source !== 'fallback' ? resolved?.group : undefined
  const group = identified ?? previous?.group ?? profile.group
  // 服务端列了分组、却认不出哪个是 Gemini 的，出厂名也不在里面：签只会换来一句「分组不存在」。
  if (!previous && listing && identified === undefined && !listing.names.includes(group)) {
    throw new AntigravityServiceUnavailableError()
  }
  // 分组被拒、又认不出别的分组可换：同一个分组里重签只会拿回同一把。
  if (previous && rejection?.groupRejected && group === previous.group) throw new AntigravityServiceUnavailableError()

  let limits: InheritedKeySettings | null = null
  if (previous && group !== previous.group) {
    limits = await regroupedKeyLimits(accountService, previous, siteId)
    assertSession()
  }
  // 失效的那把先从缓存里拿掉，下面重签没成也不会下次再拿它去试。照抄了限制的不拿：下一次还要靠它认出这是换组。
  if (previous && keyStore && !limits && !changing) {
    await keyStore.remove(userId, previous.id).catch(() => undefined)
    assertSession()
  }
  checkSubscriptionEnd(listing?.subscriptionEnds, group)
  const result = await accountService.provisionCliKey({ name: profile.keyName, group, ...regroupedKeyInput(limits) })
  assertSession()
  const entry: StoredManagedCliKey = { id: result.id, provider: 'gemini', group, name: result.name, key: result.key }
  if (keyStore) await cacheReplacementKey(keyStore, userId, entry, assertSession)
  const models = await modelService.fetchAvailableModels(entry.key, { bypassCache: true })
  assertSession()
  checkSubscriptionEnd(listing?.subscriptionEnds, group)
  return antigravityKey(entry, models)
}
