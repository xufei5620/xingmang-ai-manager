import { createHash } from 'node:crypto'
import { activeProviderIds, buildAccountKeyName, isActiveProviderId, resolveManagedCliKeyProfiles, providerIds, type ActiveProviderId, type ProviderId } from './catalog'
import { isCliModelName, isNonInteractiveCliModel, isRetiredCliModel, resolveDefaultCliModel, type CliModelHints } from './cli-model-defaults'
import { isMaskedApiKey } from './pasted-api-key'
import { matchRelayQuotaFailureMessage, relayQuotaFailureInMessage, relayQuotaFailureMessages } from './relay-quota-failure'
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
} from './managed-cli-groups'
import { ManagedCliKeyCacheCorruptError, type ManagedCliGroupCheck, type ManagedSkillKeys, type StoredManagedCliKey } from './managed-cli-key-store'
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

export interface ManagedCliKeySyncSummary {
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
  save(
    userId: number,
    keys: readonly StoredManagedCliKey[],
    expectedRevision?: number,
    keepRecovered?: (entry: StoredManagedCliKey) => boolean,
  ): Promise<void | boolean>
  remove(userId: number, keyId: number): Promise<void>
  captureRevision?: () => number
  getSiteId?: () => string
  /** 三把都缓存时上一次问服务端分组的记录（#1157 第 8 条）。缺省 = 只记在内存里，软件重开就忘。 */
  readGroupCheck?: (userId: number) => Promise<ManagedCliGroupCheck | undefined>
  saveGroupCheck?: (userId: number, check: ManagedCliGroupCheck) => Promise<void>
  /** 画图技能上次记下的两把（xingmang-ai-skill.ts 用，0.2.24 深查 R1）。缺省 = 不记，技能每次开机照旧取明文。 */
  readSkillKeys?: (userId: number) => Promise<ManagedSkillKeys | undefined>
  saveSkillKeys?: (userId: number, keys: ManagedSkillKeys, options?: { allowStandalone: boolean }) => Promise<void>
}

interface ResolvedManagedCliKeys {
  keys: StoredManagedCliKey[]
  failed: ManagedCliKeyFailure[]
  regrouped: ProviderId[]
  storageWarning?: string
}

interface ManagedKeySelection {
  provider: ProviderId
  confirmExpiredReplacement: boolean
  assertSession(): void
}

type ManagedKeyAccountService = Pick<RelayBackendClient,
  'getSessionState' | 'getSessionRevision' | 'getActiveSiteId' | 'listUsableGroups'>
  & Partial<Pick<RelayBackendClient, 'getSubscriptionSelf' | 'listKeys' | 'revokeKey'>>
  & Pick<ManagedCliGroupAccountService, 'getAccountGroupHints'>
  & {
    // 确认只交给这一次签发，不能挂在整轮同步共用的账号服务上，也不传给账号站（KEY-04）。
    provisionCliKey(
      input?: Parameters<RelayBackendClient['provisionCliKey']>[0],
      selection?: ManagedKeySelection,
    ): ReturnType<RelayBackendClient['provisionCliKey']>
    /**
     * 服务状态文件里的型号表（service-status.ts 的 cliModels），挑默认型号时先看它。从不拒绝，读不到给 null；
     * 缺省 = 只用程序自带的那份。挂在这里是因为分组对照也挂在这里：两样都只搭启动时那次读取的便车。
     */
    getCliModelHints?: () => Promise<CliModelHints | null>
    /**
     * 不等、手上现有的分组对照：状态文件这次启动还没读成过给 undefined（说不准对照改没改），读成过给那份里的
     * 对照（没写对照是 null）。三把都缓存、还没到该查的时候只拿它比一下对照改没改，不为它等状态文件（#1157
     * 第 8 条）。缺省 = 照旧等 getAccountGroupHints。
     */
    peekAccountGroupHints?: () => AccountGroupHints | null | undefined
  }

class AccountSessionChangedError extends Error {
  constructor() {
    super('账号已切换，已停止本次密钥初始化')
    this.name = 'AccountSessionChangedError'
  }
}

const inFlightResolutions = new WeakMap<object, Map<string, Promise<ResolvedManagedCliKeys>>>()

// 本机密钥缓存的版本号是整份文件一个（managed-cli-key-store.ts 的 revision）：登录那一轮从读缓存到存回去要联网签好几把，
// 这中间别处存过一次，它带着旧版本号存就被拒，签好的密钥没存下，首页还冒一句「本地密钥缓存已被其他操作更新」。换账号时
// Antigravity 在后台取密钥正好跟它同时（复查 A 第 2 轮第 1 条）。所以同一个账号「读缓存、签、存回去」这一整段按缓存排队，
// 一次只走一段；同一段的重复调用照旧由 inFlightResolutions 合并。只按账号排：换走了的那个账号还没跑完的那段不挡新账号
// （它下一次核账号就停下，不会存）。前面没人时当场开始，不多等一拍。
const keyCacheTurns = new WeakMap<object, Map<string, Promise<void>>>()

function withKeyCacheTurn<T>(keyStore: ManagedCliKeyStoreLike | undefined, capture: AccountSessionCapture, work: () => Promise<T>): Promise<T> {
  if (!keyStore) return work()
  const account = `${capture.siteId ?? ''}:${capture.userId}`
  let turns = keyCacheTurns.get(keyStore)
  if (!turns) {
    turns = new Map()
    keyCacheTurns.set(keyStore, turns)
  }
  const accountTurns = turns
  const previous = accountTurns.get(account)
  const turn = previous ? previous.then(work) : work()
  const settled = turn.then(() => undefined, () => undefined)
  accountTurns.set(account, settled)
  void settled.then(() => {
    if (accountTurns.get(account) === settled) accountTurns.delete(account)
  })
  return turn
}

interface AccountSessionCapture {
  readonly siteId: string | undefined
  readonly userId: number
  readonly revision: number | null
}

function authenticatedSession(accountService: ManagedKeyAccountService): AccountSessionCapture {
  const session = accountService.getSessionState()
  const userId = session.account?.userId
  if (!session.authenticated || !userId) throw new Error('请先登录账号')
  const revision = accountService.getSessionRevision?.()
  if (revision !== undefined && (!Number.isSafeInteger(revision) || revision < 0)) throw new AccountSessionChangedError()
  return { siteId: accountService.getActiveSiteId?.(), userId, revision: revision ?? null }
}

function assertSameAuthenticatedUser(
  accountService: ManagedKeyAccountService,
  expected: AccountSessionCapture,
): void {
  const session = accountService.getSessionState()
  const revision = accountService.getSessionRevision?.()
  if (!session.authenticated || session.account?.userId !== expected.userId
    || accountService.getActiveSiteId?.() !== expected.siteId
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
// Antigravity 那把（Gemini 分组）上一次问分组是什么时候，只记在内存里：开一次软件最多先问一次（#2375 S4）。
const antigravityGroupChecks = new WeakMap<ManagedCliKeyStoreLike, Map<string, CachedGroupCheck>>()
// 等新 Key 写进工具再删的旧 Key，只记在内存里：软件关了就忘，旧那把留在账号里，宁可不删（失败不删）。
const pendingKeyRetirements = new WeakMap<ManagedCliKeyStoreLike, Map<string, PendingKeyRetirement>>()
// 工作台换组强制签发后，缓存没存上时再拿旧记录重试会再签一把。只记旧编号，不留明文，
// 也不凭记忆复用新密钥。须等这个站、账号和工具的缓存确实换过，才按正常流程重新核对。
const unsavedWorkbenchRegroups = new WeakMap<ManagedCliKeyStoreLike, Map<string, number>>()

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
  caller: 'classic' | 'workbench' = 'classic',
): Promise<InheritedKeySettings | null> {
  const { listKeys } = accountService
  // 正式的两套包装（ipc/handlers/context.ts）都带着密钥列表，缺它的只有只测分组的替身。
  if (typeof listKeys !== 'function') {
    if (caller === 'workbench') throw workbenchCredentialFailure(null)
    return null
  }
  const current = await findAccountKeyById((query) => listKeys.call(accountService, query), previous.id)
  if (!current) return null
  // 两站的 listKeys 都按 NewApiAccountKey 返回。目标分组的签发检查管不到旧组的停用状态。
  if (caller === 'workbench' && current.status !== 1) {
    if (current.status === 4) throw new Error(managedKeyQuotaExhaustedMessage)
    throw new Error(siteId === 'solov-api' ? sub2ApiManagedKeyStoppedMessage : managedKeyStoppedMessage)
  }
  const expiredTime = accountKeyExpiredTime(current.expiredAt)
  if (expiredTime !== -1 && expiredTime * 1000 <= Date.now()) {
    throw new Error(siteId === 'solov-api' ? sub2ApiManagedKeyStoppedMessage : managedKeyStoppedMessage)
  }
  if (isUsedUpKeyLimit(current)) throw new Error(managedKeyQuotaExhaustedMessage)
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

// 初读失败时重读出的旧条目没参加过本轮判断。普通签发失败不等于旧分组作废，认出新组且旧组消失才拿掉。
// 两站明确要求同一工具、同一组停用或停在额度上限时，不能再用旧缓存把它标成已连好。
function keepRecoveredCliKey(
  { provider, group }: StoredManagedCliKey,
  listing: ManagedCliGroupListing | null,
  failed: readonly ManagedCliKeyFailure[],
): boolean {
  if (!isActiveProviderId(provider)) return true
  const message = failed.find((entry) => entry.provider === provider && entry.group === group)?.message
  if (message === managedKeyStoppedMessage || message === sub2ApiManagedKeyStoppedMessage || message === managedKeyQuotaExhaustedMessage) return false
  return !listing || listing.resolved[provider].source === 'fallback' || listing.names.includes(group)
}

async function resolveManagedCliKeys(
  accountService: ManagedKeyAccountService,
  capture: AccountSessionCapture,
  keyStore?: ManagedCliKeyStoreLike,
  selection?: ManagedKeySelection,
  caller: 'classic' | 'workbench' = 'classic',
): Promise<ResolvedManagedCliKeys> {
  const serviceKey = accountService as object
  const userId = capture.userId
  const confirmedProvider = selection?.confirmExpiredReplacement ? selection.provider : undefined
  const resolutionKey = `${caller}:${capture.siteId ?? ''}:${userId}:${capture.revision ?? 'legacy'}:${selection?.provider ?? 'all'}:${Boolean(confirmedProvider)}`
  let serviceResolutions = inFlightResolutions.get(serviceKey)
  const existing = serviceResolutions?.get(resolutionKey)
  if (existing) return existing
  if (!serviceResolutions) {
    serviceResolutions = new Map()
    inFlightResolutions.set(serviceKey, serviceResolutions)
  }

  const operation = withKeyCacheTurn(keyStore, capture, async (): Promise<ResolvedManagedCliKeys> => {
    assertSameAuthenticatedUser(accountService, capture)
    let cached: StoredManagedCliKey[] = []
    let cacheReadFailed = false
    // 确认针对的是已经撤销的那把，即使旧缓存没清干净也不再拿它写配置。换好以后只存这一格。
    if (keyStore && !confirmedProvider) {
      try {
        cached = await keyStore.read(userId)
      } catch {
        // 工作台只获准接入这一家，读不到旧限制时不能把它当成首次接入。
        if (caller === 'workbench') throw workbenchCredentialFailure(null)
        // 读不出也照常签。它和读到空缓存不同，保存时可能又读得出这次没签成、没打算签的那几把。
        cacheReadFailed = true
      }
    }
    const cacheRevision = keyStore?.captureRevision?.()
    assertSameAuthenticatedUser(accountService, capture)
    const activeSiteId = capture.siteId
    const profiles = resolveManagedCliKeyProfiles(activeSiteId)
    const cacheSiteId = keyStore?.getSiteId?.()
    if (selection && cacheSiteId && activeSiteId && cacheSiteId !== activeSiteId) throw new AccountSessionChangedError()
    const usableCache = usableCachedKeys(cached, profiles, activeSiteId, cacheSiteId)
    const regroup = caller === 'workbench' && keyStore && selection ? {
      blocked: storeScopedMap(unsavedWorkbenchRegroups, keyStore),
      slot: retirementSlot(activeSiteId, userId, selection.provider),
    } : null
    if (regroup) {
      const oldId = regroup.blocked.get(regroup.slot)
      if (oldId !== undefined) {
        const current = usableCache.find(entry => entry.provider === selection?.provider)
        if (!current || current.id === oldId) throw workbenchCredentialFailure(null)
        regroup.blocked.delete(regroup.slot)
      }
    }
    // 历史账号例外：订阅是在服务端买、在服务端到期的，本机缓存看不出来，
    // 每次都得问一次，否则买了订阅工具也还在扣余额。
    const everyKeyCached = !subscriptionsBindKeyGroups(accountService) && activeProviderIds.every((provider) => (
      usableCache.some((entry) => entry.provider === provider)
    ))
    let listing: ManagedCliGroupListing | null = null
    let groupCheck: { checks: Map<string, CachedGroupCheck>; scope: string; record: CachedGroupCheck } | null = null
    if (!everyKeyCached || selection) {
      listing = await loadManagedCliGroupListing(accountService)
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
        await rememberGroupCheck(keyStore, checks, scope, userId, groupCheck.record)
      }
    }
    const resolvedGroups = listing?.resolved ?? null
    assertSameAuthenticatedUser(accountService, capture)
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
    // 换号勾选哪几家，界面就逐家请求哪几家。不能顺便替没选的工具补签、换组或改写它的缓存。
    const targets = selection ? [selection.provider] : activeProviderIds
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
          limits = await regroupedKeyLimits(accountService, previous, activeSiteId, caller)
          guardsLimits = limits !== null
          assertSameAuthenticatedUser(accountService, capture)
        }
        const input = {
          name: profiles[provider].keyName,
          group,
          ...regroupedKeyInput(limits),
        }
        const result = selection
          ? await accountService.provisionCliKey(input, selection)
          : await accountService.provisionCliKey(input)
        if (regroup && previous && limits) {
          // 此时两站都已经按 fresh 强制签发。包括随后切换账号的情形，保存成功前不再签。
          regroup.blocked.set(regroup.slot, previous.id)
          if (result.id === previous.id || result.key === previous.key) throw workbenchCredentialFailure(null)
        }
        assertSameAuthenticatedUser(accountService, capture)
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
        if (guardsLimits && previous) retained.set(provider, previous)
        if (groupCheck && listing && previous) {
          if (listing.names.includes(previous.group)) {
            // 三把都缓存、对照改了却没换过去：旧那把的分组还在、照样能用，接着用它，过一会儿再试。
            keys.set(provider, previous)
            if (keyStore) await rememberGroupCheck(keyStore, groupCheck.checks, groupCheck.scope, userId, { ...groupCheck.record, succeeded: false })
            continue
          }
          if (retained.has(provider)) {
            // 分组没了，旧那把却得留着（见 retained）：缓存还是全的，过一会儿就再查一次、照实报，不等到明天。
            if (keyStore) await rememberGroupCheck(keyStore, groupCheck.checks, groupCheck.scope, userId, { ...groupCheck.record, succeeded: false })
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
    if (keyStore && selection) {
      const replacement = keys.get(selection.provider)
      if (fetchedFromServer && replacement) {
        const saved = await cacheReplacementKey(keyStore, userId, replacement, selection.assertSession)
        if (regroup?.blocked.has(regroup.slot)) {
          if (!saved) throw workbenchCredentialFailure(null)
          regroup.blocked.delete(regroup.slot)
        }
      }
    } else if (keyStore && (fetchedFromServer || droppedDeadKey)) {
      try {
        assertSameAuthenticatedUser(accountService, capture)
        // 下线工具以前签的那把还留在缓存里，不因为这次保存丢掉；只是不再交出去写配置。
        const cachedKeys = providerIds.flatMap((provider) => {
          const entry = keys.get(provider) ?? retained.get(provider)
          return entry ? [entry] : []
        })
        let saved: boolean | void
        if (cacheReadFailed) {
          saved = await keyStore.save(userId, cachedKeys, cacheRevision, (entry) => keepRecoveredCliKey(entry, listing, failed))
        } else {
          saved = cacheRevision === undefined
            ? await keyStore.save(userId, cachedKeys)
            : await keyStore.save(userId, cachedKeys, cacheRevision)
        }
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

// 后端原话可能带凭据。只带回固定提示，不附原始异常、诊断或明文。
function workbenchCredentialFailure(error: unknown): Error {
  const message = error instanceof Error ? error.message : typeof error === 'string' ? error : ''
  const reason = relayQuotaFailureInMessage(message) ?? matchRelayQuotaFailureMessage(message)
  if (reason === 'balance' || message.includes('余额不足')) return new Error(relayQuotaFailureMessages.balance)
  if (reason === 'keyLimit' || message === managedKeyQuotaExhaustedMessage || isKeyQuotaExhaustedMessage(message)) {
    return new Error(managedKeyQuotaExhaustedMessage)
  }
  return new Error('无法验证该工具的账号密钥，请检查密钥状态后重试。')
}

/** Main process only. Consent covers one tool on one login, never revocation, replacement of an expired key or a config write. */
export async function resolveWorkbenchCliCredential(
  accountService: ManagedKeyAccountService,
  systemService: Pick<SystemService, 'fetchAvailableModels'>,
  provider: ActiveProviderId,
  preferredModel: string | undefined,
  keyStore: ManagedCliKeyStoreLike,
  expected: { siteId: 'solov' | 'solov-api'; userId: number; revision: number },
): Promise<{ apiKey: string; model: string }> {
  if (!isActiveProviderId(provider)) throw new Error('请选择可接入的命令行工具。')
  let capture: AccountSessionCapture
  try {
    capture = authenticatedSession(accountService)
    if ((expected.siteId !== 'solov' && expected.siteId !== 'solov-api')
      || !Number.isSafeInteger(expected.userId) || expected.userId <= 0
      || !Number.isSafeInteger(expected.revision) || expected.revision < 0
      || capture.siteId !== expected.siteId || capture.userId !== expected.userId || capture.revision !== expected.revision) {
      throw new AccountSessionChangedError()
    }
  } catch {
    throw new AccountSessionChangedError()
  }
  // 同一个数字账号在两个站都可能存在。跨过异步操作后同时核对账号服务和加密缓存指向的站点。
  function assertSession(): void {
    try {
      assertSameAuthenticatedUser(accountService, capture)
      if (keyStore.getSiteId?.() !== capture.siteId) throw new AccountSessionChangedError()
    } catch {
      throw new AccountSessionChangedError()
    }
  }
  async function checked<T>(request: () => Promise<T>): Promise<T> {
    assertSession()
    try {
      return await request()
    } catch (error) {
      if (error instanceof AccountSessionChangedError) throw new AccountSessionChangedError()
      throw workbenchCredentialFailure(error)
    } finally {
      assertSession()
    }
  }
  const hints = await checked(() => loadCliModelHints(accountService))
  const result = await checked(() => resolveManagedCliKeys(accountService, capture, keyStore, {
    provider, confirmExpiredReplacement: false, assertSession,
  }, 'workbench'))
  const selected = result.keys.find(entry => entry.provider === provider)
  if (!selected) throw workbenchCredentialFailure(result.failed.find(item => item.provider === provider)?.message)
  const apiKey = selected.key
  if (typeof apiKey !== 'string' || !/^sk-[\x21-\x7e]{8,509}$/.test(apiKey) || isMaskedApiKey(apiKey)) {
    throw workbenchCredentialFailure(null)
  }
  // 401 也可能是密钥额度正好用完。工作台不删缓存、不重签，只核对这一次取到的密钥。
  const models = await checked(() => systemService.fetchAvailableModels(apiKey, { bypassCache: true }))
  // 默认选择器会保留列表里的首选型号，所以连首选也要经过筛选。Grok 4.6 不能生成 Codex 的文件补丁
  // （同工作台外的 model-filter.ts），Grok CLI 本身仍可使用。
  let model: string | null
  try {
    const available = models.filter(name => typeof name === 'string' && isCliModelName(name)
      && !/^sk-/i.test(name) && !name.includes(apiKey)
      && !isNonInteractiveCliModel(name) && !isRetiredCliModel(provider, name, hints)
      && !(provider === 'codex' && /(?:^|[/:])grok-4\.6(?:$|[-_/:])/i.test(name)))
    model = resolveDefaultCliModel(provider, available, preferredModel, hints)
  } catch {
    model = null
  }
  assertSession()
  if (!model) throw new Error('当前账号没有适用于该工具的可用模型。')
  return { apiKey, model }
}

// 失效重签只换缓存里这一家的那条。手上的 keys 只有在用的工具，拿它整份存回去会丢掉下线工具（Gemini）
// 以前签的那把和别处刚换好的条目，所以照缓存现在的样子改一条，跟同步那一轮保存的口径一致（#1093 第 6 条）。
// 经典流程不因缓存失败阻止写入；工作台强制换组须区分缓存有没有存上。
async function cacheReplacementKey(
  keyStore: ManagedCliKeyStoreLike,
  userId: number,
  replacement: StoredManagedCliKey,
  assertSession: () => void,
): Promise<boolean> {
  try {
    // 只换自己这一格、别的格照读到的留，所以被拒（别处刚存过）时按最新那份再来一次是安全的；再被拒就算了，
    // 下次用到时重签一把，不为缓存卡住客户。
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const stored = await keyStore.read(userId).catch((error: unknown) => {
        if (error instanceof ManagedCliKeyCacheCorruptError) return null
        throw error
      })
      const revision = keyStore.captureRevision?.()
      assertSession()
      if (stored === null) {
        // 交给保存时的探测和复读确认是否损坏。复读能读回来的其他工具（含下线的）一律保留。
        const saved = await keyStore.save(userId, [replacement], revision, () => true)
        if (saved !== false) return true
        continue
      }
      const cachedKeys = providerIds.flatMap((provider) => {
        if (provider === replacement.provider) return [replacement]
        const entry = stored.find((item) => item.provider === provider)
        return entry ? [entry] : []
      })
      const saved = revision === undefined
        ? await keyStore.save(userId, cachedKeys)
        : await keyStore.save(userId, cachedKeys, revision)
      if (saved !== false) return true
    }
  } catch (error) {
    rethrowAccountSessionChange(error)
  }
  return false
}

export async function configureManagedClis(
  accountService: ManagedKeyAccountService,
  systemService: Pick<SystemService, 'fetchAvailableModels' | 'saveConfig' | 'noteRouteFollowRestart'>,
  providers: readonly ProviderId[],
  preferredModels: Partial<Record<ProviderId, string>>,
  previewOnboarding: boolean,
  keyStore?: ManagedCliKeyStoreLike,
  mode: ConfigSavePayload['mode'] = 'merge',
  intent: 'automatic' | 'explicit' = 'automatic',
  keepKeys: readonly ProviderId[] = [],
  confirmExpiredReplacement = false,
): Promise<ManagedCliConfigurationOutcome> {
  if (confirmExpiredReplacement && (intent !== 'explicit' || mode !== 'merge' || providers.length !== 1
    || !isActiveProviderId(providers[0]) || keepKeys.length)) {
    throw new Error('CLI 配置意图无效')
  }
  if (providers.length === 0) return { configured: [], failed: [] }
  const capture = authenticatedSession(accountService)
  const userId = capture.userId
  // 换线路这一轮沿用配置里那把的几家（#1159）用不上托管 Key。点名重写不在此列：那是客户要换成自动那把。
  const kept = new Set(intent === 'explicit' ? [] : keepKeys.filter((provider) => providers.includes(provider)))
  const needsManagedKeys = providers.some((provider) => !kept.has(provider))
  // 和签 Key 一起等；真到挑型号那一步才用得上。全是沿用的就不去问服务端：换线路多半正赶上网络不好。
  const pendingModelHints = needsManagedKeys ? loadCliModelHints(accountService) : Promise.resolve(null)
  const selection = intent === 'explicit' && providers.length === 1 && isActiveProviderId(providers[0])
    ? { provider: providers[0], confirmExpiredReplacement, assertSession: () => assertSameAuthenticatedUser(accountService, capture) } : undefined
  const synchronized: Pick<ResolvedManagedCliKeys, 'keys' | 'failed'> = needsManagedKeys
    ? await resolveManagedCliKeys(accountService, capture, keyStore, selection)
    : { keys: [], failed: [] }
  assertSameAuthenticatedUser(accountService, capture)
  const keys = new Map(synchronized.keys.map((entry) => [entry.provider, entry]))
  const syncFailures = new Map(synchronized.failed.map((entry) => [entry.provider, entry]))
  const outcome: ManagedCliConfigurationOutcome = { configured: [], failed: [] }

  for (const provider of providers) {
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
          {
            source: 'account', automatic: true,
            ...(provider === 'codex' && providers.length === 1 && mode === 'merge' ? { keepCodexKey: true } : {}),
          },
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
    try {
      assertSameAuthenticatedUser(accountService, capture)
      let models: string[]
      try {
        models = await systemService.fetchAvailableModels(managedKey.key, { bypassCache: true })
      } catch (error) {
        // 额度上限用完的 401 不是凭据失效：重签只会换来一把不限额的新 Key。
        if (isKeyQuotaExhaustedMessage(error instanceof Error ? error.message : String(error))) {
          throw new Error(managedKeyQuotaExhaustedMessage)
        }
        // 这把刚照抄额度签好，不能再按普通凭据失效重签一把不限额的。
        if (confirmExpiredReplacement) throw error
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
        // 先从缓存拿掉失效的那把，下面重签没成也不会下次再拿它去试；拿不掉只是多试一次，不挡重签。
        // 照抄了限制的、上面停下的都不拿：下一轮还要靠它认出这是换组，签成了下面会整条换掉。
        if (keyStore && !limits) await keyStore.remove(userId, managedKey.id).catch(() => undefined)
        assertSameAuthenticatedUser(accountService, capture)
        // 分组被拒、又认不出别的分组可换：同一个分组里重签只会拿回同一把，照服务端原话报。
        if (groupRejected && group === managedKey.group) throw error
        const input = { name: profile.keyName, group, ...regroupedKeyInput(limits) }
        const replacement = selection
          ? await accountService.provisionCliKey(input, selection)
          : await accountService.provisionCliKey(input)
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
        if (keyStore) await cacheReplacementKey(keyStore, userId, managedKey, () => assertSameAuthenticatedUser(accountService, capture))
        models = await systemService.fetchAvailableModels(managedKey.key, { bypassCache: true })
      }
      assertSameAuthenticatedUser(accountService, capture)
      if (models.length === 0) throw new Error('当前分组未返回可用模型')
      const model = resolveDefaultCliModel(provider, models, preferredModels[provider], await pendingModelHints)
      if (!model) throw new Error('当前分组未返回可用于交互的默认模型，请选择其他分组或手动配置模型')
      const payload: ConfigSavePayload = { provider, apiKey: managedKey.key, model, mode }
      assertSameAuthenticatedUser(accountService, capture)
      await systemService.saveConfig(
        payload,
        previewOnboarding,
        () => assertSameAuthenticatedUser(accountService, capture),
        { source: 'account', automatic: intent !== 'explicit' },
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
  return withKeyCacheTurn(keyStore, capture, () => resolveAntigravityManagedKeyInTurn(accountService, modelService, capture, keyStore))
}

/**
 * 缓存里那把还能用时，隔一阵问一次服务端分组（#2375 S4）：客户买了订阅、发布者改了分组对照，命令行三家按
 * movesFullyCachedKey 换过去，Antigravity 以前一直用旧组那把、照旧扣余额。规矩照三家：历史账号每次问（订阅是在服务端
 * 买、在服务端到期的），星芒账号一天一次、没问成十分钟后再问；订阅、分组对照、出厂名明说的才换，换组照抄旧那把的限制，
 * 新那把列得出型号才换上。没换成（问不到、签不出、新组没型号）返回 null，接着用旧那把：它还能用。
 */
async function movedAntigravityKey(
  accountService: ManagedKeyAccountService,
  modelService: Pick<SystemService, 'fetchAvailableModels'>,
  keyStore: ManagedCliKeyStoreLike,
  userId: number,
  siteId: string | undefined,
  previous: StoredManagedCliKey,
  assertSession: () => void,
): Promise<AntigravityManagedKey | null> {
  const checks = storeScopedMap(antigravityGroupChecks, keyStore)
  const scope = `${siteId ?? ''}:${userId}`
  if (!subscriptionsBindKeyGroups(accountService) && !isCachedGroupCheckDue(checks.get(scope), undefined, Date.now())) return null
  try {
    const listing = await loadManagedCliGroupListing(accountService)
    assertSession()
    checks.set(scope, { at: Date.now(), succeeded: listing !== null, hints: '' })
    const resolved = listing?.resolved.gemini
    if (!listing || !resolved || resolved.group === previous.group || !movesFullyCachedKey(resolved, previous.group, listing.names)) return null
    const limits = await regroupedKeyLimits(accountService, previous, siteId)
    assertSession()
    const profile = resolveManagedCliKeyProfiles(siteId).gemini
    const result = await accountService.provisionCliKey({ name: profile.keyName, group: resolved.group, ...regroupedKeyInput(limits) })
    assertSession()
    const entry: StoredManagedCliKey = { id: result.id, provider: 'gemini', group: resolved.group, name: result.name, key: result.key }
    const models = await modelService.fetchAvailableModels(entry.key, { bypassCache: true })
    assertSession()
    if (models.length === 0) return null
    await cacheReplacementKey(keyStore, userId, entry, assertSession)
    return antigravityKey(entry, models)
  } catch (error) {
    rethrowAccountSessionChange(error)
    return null
  }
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

  let rejection: { error: unknown; groupRejected: boolean } | null = null
  if (previous) {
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
    if (models) {
      if (!keyStore) return antigravityKey(previous, models)
      const moved = await movedAntigravityKey(accountService, modelService, keyStore, userId, siteId, previous, assertSession)
      return moved ?? antigravityKey(previous, models)
    }
  }

  // 失效也可能是分组改名，签之前先问服务端。组列表暂不可用时沿用旧那把已确认过的组名，再没有才用出厂名。
  const listing = await loadManagedCliGroupListing(accountService)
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
  if (previous && keyStore && !limits) {
    await keyStore.remove(userId, previous.id).catch(() => undefined)
    assertSession()
  }
  const result = await accountService.provisionCliKey({ name: profile.keyName, group, ...regroupedKeyInput(limits) })
  assertSession()
  const entry: StoredManagedCliKey = { id: result.id, provider: 'gemini', group, name: result.name, key: result.key }
  if (keyStore) await cacheReplacementKey(keyStore, userId, entry, assertSession)
  const models = await modelService.fetchAvailableModels(entry.key, { bypassCache: true })
  assertSession()
  return antigravityKey(entry, models)
}
