import {
  accountRealms, captureRealmLogin, parseRealmSavedAccount, realmForExplicitSite, realmOwnerKey,
  RealmAccountError, type AccountRealmId, type RealmAccountOwner, type RealmSavedAccount,
} from './realm-account'
import type { RealmAccountVault, RealmLoginHintSummary } from './realm-account-vault'
import type { RelayBackendCapabilities, RelayBackendClient } from './relay-backend'
import {
  NewApiNetworkError, NewApiTwoFactorExpiredError, NewApiTwoFactorRequiredError,
  type NewApiLoginInput, type NewApiLoginResult, type NewApiPersistableSession, type NewApiSessionState,
} from './new-api-client'
import { carryRequestDiagnostics } from './request-diagnostics'
import { savedAccountId, type SavedAccountSummary } from './saved-accounts'

export type RealmAccountSiteId = 'solov' | 'solov-api'
export interface RealmAccountSessionState extends NewApiSessionState {
  siteId: RealmAccountSiteId
  realmId: AccountRealmId
  capabilities: RelayBackendCapabilities
  /** 这台电脑没法安全保存登录（见 resolveCredentialPersistence）：登录只留到软件关掉。 */
  sessionOnly?: true
  /** 只在开机恢复因为联不上而搁着时出现：登录还在本机，等下一次重试。 */
  restoring?: { account: { siteId: RealmAccountSiteId; userId: number }; retrying: true }
}
export interface RealmAccountLoginResult extends NewApiLoginResult {
  siteId: RealmAccountSiteId
  realmId: AccountRealmId
  capabilities: RelayBackendCapabilities
  sessionOnly?: true
}
export interface RealmAccountClientHandle {
  client: RelayBackendClient
  restore(saved: RealmSavedAccount): Promise<boolean>
  getSavedAccount(): RealmSavedAccount | null
  /**
   * Best-effort server revocation of a stored credential this handle does not
   * hold. Never rejects; backends without a logout endpoint omit it.
   */
  endSavedSession?(saved: RealmSavedAccount): Promise<void>
  /**
   * Main process only: lends the credential of the session this handle holds to one request to another
   * Xingmang service (the bucket download ticket, desktop-bucket-ticket.ts). A rejection there is treated
   * as an expired credential: renewed once and asked again; a second rejection comes back as is and never
   * signs the account out. Handles that cannot lend it omit this.
   */
  withServiceAuthorization?<T>(call: (headers: Readonly<Record<string, string>>) => Promise<T>, rejected: (result: T) => boolean): Promise<T>
}
export interface RealmAccountServiceOptions {
  vault: RealmAccountVault
  createClient(siteId: RealmAccountSiteId, onSessionChange: (account: RealmSavedAccount | null) => void): RealmAccountClientHandle
  /** Drain the host's real work before handing off to a different identity. */
  quiesce(): Promise<void>
  /** 1.0：已有登录时先单独验证目标账号。经典界面仍按原约定从尝试登录开始换代。 */
  verifyBeforeSwitch?: boolean
  prepareTimeoutMs?: number
  /** 开机恢复第一次超时后，隔多久悄悄再试一次。缺省 3 秒；0 = 立即再试。 */
  startupRetryDelayMs?: number
  onChanged?(siteId: RealmAccountSiteId, session: RealmAccountSessionState): void
  /**
   * 一次账号交接做完了，成没成都叫（在 onChanged 之后，这时已经不忙了）。quiesce 叫停的东西
   * 账号最后没换成时据此接着做（付款窗口，payment-window.ts 的 resume）。因忙或预先验证没过而没进入交接的不叫。
   */
  onTransitionSettled?(): void
  /**
   * 这套包只认哪一种账号（package-site.ts 的 accountSiteFor）：另一种账号不登录、不恢复、不切换，
   * 保存的账号列表里也不出现。缺省 = 两种都认（旧行为）。
   */
  accountSite?: RealmAccountSiteId
  legacy?: {
    list(): Promise<SavedAccountSummary[]>
    getSession(id: string, origin: string): Promise<NewApiPersistableSession | null>
    readActive(): Promise<NewApiPersistableSession | null>
  }
}
export interface RealmAccountService {
  readonly client: RelayBackendClient
  getSiteId(): RealmAccountSiteId
  assertReady(): void
  /** 仅供身份操作互斥。验证目标期间，当前账号的业务照常走 assertReady。 */
  isTransitioning?(): boolean
  getPublicClient(siteId: RealmAccountSiteId): RelayBackendClient
  /**
   * expectedUserId：「重新登录」要登回的是哪个账号。登上的不是它就在采用之前拒绝（OTHER_ACCOUNT），
   * 原来的登录和本机账号库都不动；两步验证那一步同样按它核对。缺省 = 登上谁算谁（旧行为）。
   */
  login(input: NewApiLoginInput & { siteId?: RealmAccountSiteId; expectedUserId?: number }): Promise<RealmAccountLoginResult>
  /**
   * 登录抛出 NewApiTwoFactorRequiredError 后的第二步。flow token 只存在这里的内存里，
   * 渲染层只交验证码；没有待验证的登录或已过期都抛 NewApiTwoFactorExpiredError。
   */
  completeTwoFactorLogin(code: string): Promise<RealmAccountLoginResult>
  /** 客户在输验证码那一步点了返回：丢掉待验证的那次登录，当前登录着的账号不受影响。 */
  cancelTwoFactorLogin(): void
  logout(): Promise<void>
  listSavedAccounts(): Promise<SavedAccountSummary[]>
  switchSavedAccount(id: string): Promise<RealmAccountSessionState>
  removeSavedAccount(id: string): Promise<void>
  restoreActive(): Promise<boolean>
  /** 本次启动时保存的登录被明确拒绝。只报状态，不把上次登录的身份交给未登录的页面。 */
  hasExpiredRestore(): boolean
  /** 只供主进程的后台任务跳过登录失效期间的计划。开机恢复可能早于任务注册。 */
  onSessionExpired?(listener: (owner: RealmAccountOwner) => void): () => void
  /** 开机恢复进行中时，正在恢复的那个账号；本机账号库读出来之前与恢复结束之后都是 null。 */
  restoringAccount(): { siteId: RealmAccountSiteId; userId: number } | null
  /**
   * 开机恢复登录没成、但不是因为登录失效（联不上、服务维护、超时）时，那个仍留在
   * 本机的账号；再调一次 restoreActive() 就是重试。恢复成功、确认失效、登录、
   * 退出或切换账号之后都是 null。
   */
  stalledAccount(): { siteId: RealmAccountSiteId; userId: number } | null
  migrateLegacy(): Promise<void>
  latestLoginHint(): Promise<RealmLoginHintSummary | null>
  loginHintOwner(identifier: string, realmId?: AccountRealmId): Promise<RealmAccountOwner | null>
  /**
   * 主进程专用：当前登录的那个账号的凭证借给发往星芒自己另一个服务的一次请求（存储桶临时地址）。
   * 没登录、正在换账号、这种账号借不了都抛错；借的途中换了人也抛（STALE），借到的结果不算数。
   */
  withServiceAuthorization<T>(call: (headers: Readonly<Record<string, string>>) => Promise<T>, rejected: (result: T) => boolean): Promise<T>
}
interface RuntimeHandle extends RealmAccountClientHandle {
  siteId: RealmAccountSiteId
  saved: RealmSavedAccount | null
  persistence: Promise<void>
  expiredAtRevision: number | null
}

function restoreMayRecover(error: unknown): boolean {
  return !(error instanceof RealmAccountError && ['INVALID', 'PROTOCOL', 'STORAGE', 'ACCOUNT_LIMIT', 'UNSUPPORTED'].includes(error.code))
}

// 只认「等满了没回话」：联不上、维护这些几秒内不会好，照旧交给 30 秒那一轮。
function restoreTimedOut(error: unknown): boolean {
  if (error instanceof RealmAccountError) return error.code === 'TIMEOUT'
  return error instanceof NewApiNetworkError && error.reason === 'timeout'
}

// 两个账号客户端单个请求最多等 10 秒，再留 2 秒给换来的令牌落库（见 restoreAllowingOneTimeout）。
const startupRetryMinimumBudgetMs = 12000

/** Promote the authenticated client itself: rotating cookies are never restored twice. */
export function createRealmAccountService(options: RealmAccountServiceOptions): RealmAccountService {
  let active: RuntimeHandle
  let revision = 0
  let busy = false
  let verifyingAt: number | null = null
  let quiescing = false
  let notifyPending = false
  let prepareDeadline = 0
  let migration: Promise<void> | undefined
  let restoring: { siteId: RealmAccountSiteId; userId: number } | null = null
  let stalled: { siteId: RealmAccountSiteId; userId: number } | null = null
  let expiredRestore = false
  let expired: RealmAccountOwner | null = null
  const expiryListeners = new Set<(owner: RealmAccountOwner) => void>()
  // At most one password-verified login waits for its second factor. A new
  // login attempt, a sign-out or the flow's own expiry drops it.
  let twoFactor: { siteId: RealmAccountSiteId; identifier: string; flowToken: string; expiresAt: number; expectedUserId: number | undefined } | null = null
  const prepareTimeoutMs = options.prepareTimeoutMs ?? 30000
  if (!Number.isSafeInteger(prepareTimeoutMs) || prepareTimeoutMs < 1 || prepareTimeoutMs > 120000) throw new RealmAccountError('INVALID')
  const startupRetryDelayMs = options.startupRetryDelayMs ?? 3000
  if (!Number.isSafeInteger(startupRetryDelayMs) || startupRetryDelayMs < 0 || startupRetryDelayMs > 10000) throw new RealmAccountError('INVALID')
  const publicClients = new Map<RealmAccountSiteId, RelayBackendClient>()
  const publicMethods = new Set<keyof RelayBackendClient>([
    'getLegalDocument', 'sendEmailVerification', 'register',
  ])

  function site(value: unknown): RealmAccountSiteId {
    if (value !== 'solov' && value !== 'solov-api') throw new RealmAccountError('INVALID')
    return value
  }
  const onlySite = options.accountSite === undefined ? null : site(options.accountSite)
  function accepts(siteId: RealmAccountSiteId): boolean {
    return onlySite === null || siteId === onlySite
  }
  function savedSite(saved: { realmId: AccountRealmId }): RealmAccountSiteId {
    return site(accountRealms[saved.realmId].siteId)
  }
  function assertAccepted(siteId: RealmAccountSiteId): void {
    if (!accepts(siteId)) throw new RealmAccountError('OTHER_PACKAGE')
  }
  function assertReady(): void {
    if (busy) throw new RealmAccountError('BUSY')
  }
  function isTransitioning(): boolean {
    return busy || verifyingAt !== null
  }
  function metadata(handle = active) {
    return { siteId: handle.siteId, realmId: realmForExplicitSite(handle.siteId), capabilities: handle.client.capabilities,
      ...(options.vault.sessionOnly ? { sessionOnly: true as const } : {}) }
  }
  function session(): RealmAccountSessionState {
    const state = { ...active.client.getSessionState(), ...metadata() }
    // 界面据此留在首页、说「暂时连不上，登录还在」，而不是当成没登录退回欢迎页。
    if (stalled && !state.authenticated) return { ...state, restoring: { account: { ...stalled }, retrying: true } }
    return state
  }
  function markStalled(value: typeof stalled): void {
    if (stalled?.siteId === value?.siteId && stalled?.userId === value?.userId) return
    stalled = value
    requestChanged()
  }
  function changed(): void {
    // A renderer/window callback cannot roll back an already committed identity.
    try { void Promise.resolve(options.onChanged?.(active.siteId, session())).catch(() => undefined) } catch { /* identity is committed */ }
  }
  function requestChanged(): void {
    if (busy) notifyPending = true
    else changed()
  }
  function noteExpiry({ realmId, userId }: RealmAccountOwner): void {
    // 恢复被拒时还没有登录中的账号，普通的账号变化通知无法告诉定时任务该跳过谁。
    expired = Object.freeze({ realmId, userId })
    for (const listener of expiryListeners) {
      try { listener(expired) } catch { /* One domain must not prevent sign-out or stop the others. */ }
    }
  }
  function onSessionExpired(listener: (owner: RealmAccountOwner) => void): () => void {
    if (expired) listener(expired)
    expiryListeners.add(listener)
    return () => { expiryListeners.delete(listener) }
  }
  async function prepare<T>(operation: () => Promise<T>): Promise<T> {
    const remaining = prepareDeadline - Date.now()
    if (remaining <= 0) throw new RealmAccountError('TIMEOUT')
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      return await Promise.race([operation(), new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new RealmAccountError('TIMEOUT')), remaining)
      })])
    } finally { clearTimeout(timer) }
  }
  function advance(): void {
    if (!Number.isSafeInteger(revision + 1)) throw new RealmAccountError('STALE')
    revision += 1
  }
  function createHandle(siteId: RealmAccountSiteId): RuntimeHandle {
    let handle: RuntimeHandle | undefined
    const created = options.createClient(siteId, (value) => {
      // Already-running requests may rotate credentials while being drained.
      // Once quiescence completes, detached late work cannot race a durable
      // candidate commit (including a re-login as the same numeric owner).
      if (!handle || active !== handle || (busy && !quiescing)) return
      const captured = handle
      try {
        const previous = captured.saved
        const saved = value === null ? null : validate(captured, value, previous ?? undefined)
        captured.saved = saved
        if (saved) {
          const write = options.vault.updateSession(saved)
          captured.persistence = write
          void write.then(() => { if (active === captured && captured.persistence === write) requestChanged() }, () => undefined)
        } else {
          advance()
          captured.expiredAtRevision = revision
          // 服务端已确认失效。本机删记录可能很慢或失败，不能等它写完才停收信和调度。
          try {
            captured.persistence = previous ? options.vault.signOut(previous) : Promise.resolve()
            void captured.persistence.catch(() => undefined)
          } finally {
            if (previous) noteExpiry(previous)
            requestChanged()
          }
        }
      } catch (error) {
        captured.persistence = Promise.reject(error)
        void captured.persistence.catch(() => undefined)
      }
    })
    handle = { ...created, siteId, saved: null, persistence: Promise.resolve(), expiredAtRevision: null }
    return handle
  }
  active = createHandle(onlySite ?? 'solov')

  function validate(handle: RuntimeHandle, value: RealmSavedAccount, expected?: RealmSavedAccount): RealmSavedAccount {
    const saved = parseRealmSavedAccount(value)
    const state = handle.client.getSessionState()
    if (saved.realmId !== realmForExplicitSite(handle.siteId) || !state.authenticated || !state.account
      || state.account.userId !== Number(saved.userId)
      || (expected && realmOwnerKey(expected) !== realmOwnerKey(saved))) throw new RealmAccountError('PROTOCOL')
    return saved
  }
  function candidateSaved(handle: RuntimeHandle, expected?: RealmSavedAccount): RealmSavedAccount {
    const saved = handle.getSavedAccount()
    if (!saved) throw new RealmAccountError('PROTOCOL')
    return validate(handle, saved, expected)
  }
  function dispose(handle: RuntimeHandle): void {
    try { handle.client.logout() } catch { /* detached credentials cannot affect the active client */ }
  }
  // 只给用户亲手点的「退出登录」用。切换账号、登录/恢复失败丢掉的候选句柄都走上面的
  // dispose：那些凭据还留在本机账号库里，在服务端注销掉就等于把保存的账号也登出了。
  // Fire-and-forget: the client captures its credentials synchronously, then
  // dispose() may clear them at once. The request has its own short timeout and
  // never rejects, so the local sign-out is neither blocked nor failed by it.
  function endServerSession(handle: RuntimeHandle): void {
    try { void Promise.resolve(handle.client.endServerSession?.()).catch(() => undefined) } catch { /* best effort */ }
  }
  function endSavedSession(handle: RealmAccountClientHandle, saved: RealmSavedAccount): void {
    try { void Promise.resolve(handle.endSavedSession?.(saved)).catch(() => undefined) } catch { /* best effort */ }
  }
  function getPublicClient(siteId: RealmAccountSiteId): RelayBackendClient {
    const selected = site(siteId)
    let client = publicClients.get(selected)
    if (!client) {
      client = options.createClient(selected, () => undefined).client
      publicClients.set(selected, client)
    }
    return client
  }

  function migrateLegacy(): Promise<void> {
    if (!migration) {
      migration = (async () => {
        if (await options.vault.hasMigratedLegacy()) return
        const legacy = options.legacy
        if (!legacy) { await options.vault.migrateLegacy([]); return }
        const summaries = await legacy.list()
        const records = []
        for (const entry of summaries) {
          if (entry.origin !== accountRealms['xm-account'].origin) continue
          const persisted = await legacy.getSession(entry.id, entry.origin)
          if (persisted) records.push({ ...persisted, origin: entry.origin, username: entry.username })
        }
        const saved = await legacy.readActive()
        const selected = saved ? { ...saved, origin: accountRealms['xm-account'].origin,
          username: summaries.find((entry) => entry.origin === accountRealms['xm-account'].origin && entry.userId === saved.userId)?.username
            ?? `user-${saved.userId}` } : undefined
        // The current session file may contain a newer rotating cookie than
        // the old account list. It wins only within this one-time import.
        const values = selected ? records.filter((entry) => entry.userId !== selected.userId).concat(selected) : records
        await options.vault.migrateLegacy(values, selected)
      })().catch((error) => { migration = undefined; throw error })
    }
    return migration
  }

  function beginHandoff(): void {
    // 预先验证只阻止另一笔身份变动。期间原账号若已失效，迟到的候选不能再接管。
    if (verifyingAt !== null && verifyingAt !== revision) throw new RealmAccountError('STALE')
    advance()
    verifyingAt = null
    busy = true
    quiescing = true
  }
  async function drain(): Promise<void> {
    prepareDeadline = Date.now() + prepareTimeoutMs
    await prepare(options.quiesce)
    // A previous failed refresh write must not permanently prevent a new
    // login after the OS storage service becomes available again.
    await active.persistence.catch(() => undefined)
    quiescing = false
  }
  async function transition<T>(operation: () => Promise<T>, kind: 'login' | 'switch' | 'other' = 'other'): Promise<T> {
    if (isTransitioning()) throw new RealmAccountError('BUSY')
    if (options.verifyBeforeSwitch && kind !== 'other' && active.saved && active.client.getSessionState().authenticated) {
      verifyingAt = revision
    } else {
      beginHandoff()
    }
    try {
      // Only an explicit login without an active identity may replace an
      // unreadable vault. Startup and account switching must preserve it.
      if (kind === 'login' && active.saved === null && !active.client.getSessionState().authenticated
        && await options.vault.recoverUnreadable()) migration = undefined
      await migrateLegacy()
      if (busy) await drain()
      // 等手头的活收尾和这一次账号请求各算各的期限（0.2.25 总单第 72 项，11-18 复核 D25）：以前
      // 共用一段，收尾等了 27 秒，登录只剩 3 秒，服务器 5 秒后登上了，这边却先报了超时。账号请求
      // 照样可能超出自己那一段：那时不掐断请求（掐断也证明不了服务器没登上，还丢了唯一能找到这次
      // 登录的回话），候选句柄照常丢掉，回话来晚了由账号客户端当场注销（new-api-client.ts 的
      // endAbandonedLogin），不写本机账号库。
      prepareDeadline = Date.now() + prepareTimeoutMs
      return await operation()
    } finally {
      verifyingAt = null
      if (busy) {
        busy = false
        quiescing = false
        if (notifyPending) { notifyPending = false; changed() }
        // Same as changed(): a host callback cannot undo or fail the transition that already ended.
        try { options.onTransitionSettled?.() } catch { /* the transition result stands */ }
      }
    }
  }
  async function promote(handle: RuntimeHandle, expected?: RealmSavedAccount, identifier?: string, fresh = false): Promise<void> {
    const saved = candidateSaved(handle, expected)
    // 重新输密码登录同一个账号（#476）：新登录是服务端的一个新会话，本机账号库里这个
    // 账号原来那份凭据马上被覆盖，旧会话从此没人能用也没人去注销，攒到 50 个就登不进了。
    // 所以提交成功后把它注销掉。切换已保存账号、开机恢复用的就是库里那份，不能动。
    // 读不出库里原来那份就不往下写：写了就把它盖掉，那个旧会话再也没人能注销（#476
    // 复核 F05）。这里报错后 login 的 finally 会把刚登上的新会话注销，本机什么都没变。
    const stored = fresh ? await options.vault.get(saved, verifyingAt !== null ? 'activate' : undefined).catch((error: unknown) => {
      // 本机账号数已满、系统钥匙串没放行还是盘满了，要留着告诉客户。
      if (error instanceof RealmAccountError && (error.code === 'STORAGE' || error.code === 'ACCOUNT_LIMIT')) throw error
      throw new RealmAccountError('STORAGE')
    }) : null
    if (verifyingAt !== null) {
      // 候选已验证、要被覆盖的旧凭据也读到了。现在才停原账号；原子落库仍须等它收尾。
      beginHandoff()
      await drain()
    }
    const schedules = await options.vault.activate(saved, identifier)
    // No await between durable commit and the synchronous pointer swap.
    const previous = active
    handle.saved = saved
    active = handle
    stalled = null
    expiredRestore = false
    // 重开后调度器没有上一次的通知。趁切换仍在进行，只给这个账号补一次，再让两边打开存档。
    if (schedules === 'skip-catch-up' && (!expired || realmOwnerKey(expired) !== realmOwnerKey(saved))) noteExpiry(saved)
    expired = null
    if (fresh) {
      // The running client holds the freshest (possibly rotated) credential of
      // the replaced session; the vault copy only covers a signed-out or
      // stalled client whose record outlived its in-memory session.
      if (previous.saved && realmOwnerKey(previous.saved) === realmOwnerKey(saved)) endServerSession(previous)
      else if (stored && JSON.stringify(stored.credential) !== JSON.stringify(saved.credential)) endSavedSession(handle, stored)
    }
    dispose(previous)
    requestChanged()
  }
  // 在 promote 之前核对，而不是登上以后再退出：退出要写本机账号库，写不成时不该登上的账号会留在那里。
  function assertExpectedOwner(result: NewApiLoginResult, expectedUserId: number | undefined): void {
    if (expectedUserId !== undefined && result.account.userId !== expectedUserId) throw new RealmAccountError('OTHER_ACCOUNT')
  }
  async function login(input: NewApiLoginInput & { siteId?: RealmAccountSiteId; expectedUserId?: number }): Promise<RealmAccountLoginResult> {
    const selected = input?.siteId === undefined ? undefined : site(input.siteId)
    if (selected !== undefined) assertAccepted(selected)
    const expectedUserId = input?.expectedUserId
    const captured = captureRealmLogin({ identifier: input?.username, password: input?.password, turnstileToken: input?.turnstileToken })
    return transition(async () => {
      // Exactly one account backend ever receives the plaintext password. The
      // site is either the caller's explicit choice or the deterministic hint
      // this machine already recorded for the identifier; a rejection ends the
      // attempt. Probing the other backend with the same secret would hand a
      // password the user only ever meant for one site to both of them.
      twoFactor = null
      const siteId = selected ?? await options.vault.preferredLoginSite(captured.identifier) ?? onlySite ?? 'solov'
      // 本机记得这个账号名是另一种账号：密码只该交给那一站，这套包又不认它，那就哪儿都不发。
      assertAccepted(siteId)
      const candidate = createHandle(siteId)
      try {
        let result: NewApiLoginResult
        try {
          result = await prepare(() => candidate.client.login({ username: captured.identifier, password: captured.password,
            ...(captured.turnstileToken === undefined ? {} : { turnstileToken: captured.turnstileToken }) }))
        } catch (error) {
          if (error instanceof NewApiTwoFactorRequiredError) {
            if (verifyingAt !== null && verifyingAt !== revision) throw new RealmAccountError('STALE')
            twoFactor = { siteId, identifier: captured.identifier, flowToken: error.flowToken, expiresAt: error.expiresAt, expectedUserId }
          }
          throw error
        }
        assertExpectedOwner(result, expectedUserId)
        await promote(candidate, undefined, captured.identifier, true)
        // 登录日志要记这一次走的哪条线路（request-diagnostics.ts），换成新对象时跟着带过去。
        return carryRequestDiagnostics(result, { ...result, ...metadata() })
      } finally {
        // 服务端已经登上、本机却没存下来（账号库写失败、校验不过）：这个会话本机再也
        // 找不到，当场注销，别让它占着服务端的登录名额（#476）。没登上时这里什么也不发。
        if (active !== candidate) {
          if (candidate.client.getSessionState().authenticated) endServerSession(candidate)
          dispose(candidate)
        }
      }
    }, 'login')
  }
  async function completeTwoFactorLogin(code: string): Promise<RealmAccountLoginResult> {
    const pending = twoFactor
    if (!pending || pending.expiresAt <= Date.now()) { twoFactor = null; throw new NewApiTwoFactorExpiredError() }
    return transition(async () => {
      if (twoFactor !== pending) throw new NewApiTwoFactorExpiredError()
      const candidate = createHandle(pending.siteId)
      try {
        const complete = candidate.client.completeTwoFactorLogin
        if (!complete) { twoFactor = null; throw new NewApiTwoFactorExpiredError() }
        let result: NewApiLoginResult
        try { result = await prepare(() => complete.call(candidate.client, { flowToken: pending.flowToken, code })) }
        catch (error) {
          // 输错、限流都还能接着输：服务端只在验证通过后才作废 flow token。
          if (error instanceof NewApiTwoFactorExpiredError) twoFactor = null
          throw error
        }
        // 服务端这时已经作废了 flow token；后面存本机失败也只能从输密码重来。
        if (twoFactor !== pending) throw new NewApiTwoFactorExpiredError()
        twoFactor = null
        assertExpectedOwner(result, pending.expectedUserId)
        await promote(candidate, undefined, pending.identifier, true)
        return carryRequestDiagnostics(result, { ...result, ...metadata() })
      } finally {
        // Same as login(): a server session this machine failed to keep is ended at once.
        if (active !== candidate) {
          if (candidate.client.getSessionState().authenticated) endServerSession(candidate)
          dispose(candidate)
        }
      }
    }, 'login')
  }
  async function logout(): Promise<void> {
    return transition(async () => {
      twoFactor = null
      const replacement = createHandle(active.siteId)
      // 先把本机账号库里的这份凭据删掉再注销服务端：本机删不掉（存储出错）时
      // 退出整体失败、登录照旧可用，不能出现本机还「登着」而服务端已经作废的状态。
      await options.vault.signOut()
      const previous = active
      active = replacement
      stalled = null
      expiredRestore = false
      endServerSession(previous)
      dispose(previous)
      requestChanged()
    })
  }
  async function findSaved(id: string): Promise<RealmSavedAccount> {
    if (typeof id !== 'string' || !/^[a-f0-9]{64}$/.test(id)) throw new RealmAccountError('INVALID')
    const summary = (await options.vault.list()).find((entry) => savedAccountId(entry.origin, Number(entry.userId)) === id)
    const saved = summary ? await options.vault.get(summary) : null
    if (!saved) throw new RealmAccountError('SIGNED_OUT')
    return saved
  }
  async function restore(saved: RealmSavedAccount): Promise<boolean> {
    assertAccepted(savedSite(saved))
    const candidate = createHandle(savedSite(saved))
    try {
      if (!await prepare(() => candidate.restore(saved))) return false
      const verifiedSwitch = verifyingAt !== null
      try { await promote(candidate, saved) } catch (error) {
        // 换来的续期凭据已在服务端生效，即使交接没成，下次再切也得用新的那份。
        if (verifiedSwitch) await keepRotatedCredential(candidate, saved)
        throw error
      }
      return true
    } finally { if (active !== candidate) dispose(candidate) }
  }
  async function expireRestore(saved: RealmSavedAccount): Promise<void> {
    noteExpiry(saved)
    // 自动重试的 transition 在外层 finally 之前就通知界面。这时还留着 restoring，
    // 收到的最后一份快照就仍是「正在恢复」，直到客户下一次操作才知道已过期。
    restoring = null
    stalled = null
    expiredRestore = true
    requestChanged()
    await options.vault.expireSession(saved, 'remove')
  }
  async function restoreActive(): Promise<boolean> {
    if (stalled && !busy) return retryStalled()
    return transition(async () => {
      const saved = await options.vault.active()
      if (!saved) { markStalled(null); return false }
      const userId = Number(saved.userId)
      const owner = Number.isSafeInteger(userId) && userId > 0 ? { siteId: savedSite(saved), userId } : null
      // 另一套包的账号：不连服务、不续期、不删记录（续期会换掉库里的令牌，删了客户以后装回那一套也接不上），
      // 当作没登录，界面照平常显示欢迎页（yoyo 2026-12-04「照办」：不加提示屏，两套里都看不到对方的任何信息）。
      if (!accepts(savedSite(saved))) { markStalled(null); return false }
      restoring = owner
      try {
        try { if (await restoreAllowingOneTimeout(saved)) return true } catch (error) {
          // 只有服务明确说登录失效（401）才清掉本机登录。联不上、维护、超时都不是
          // 凭据的问题：登录留着，记下来等重试，界面也不按「没登录」处理。
          if (!(error instanceof RealmAccountError) || error.code !== 'UNAUTHORIZED') {
            // 本机记录本身读不通（格式、存储）再试也不会好：登录照旧留着，但不挂
            // 「稍后重试」，免得界面一直停在「暂时连不上」而用户找不到登录入口。
            markStalled(restoreMayRecover(error) ? owner : null)
            throw error
          }
        }
        await expireRestore(saved)
        return false
      } finally { restoring = null }
    })
  }
  // 线路差的电脑上，账号服务偶尔有一次请求十秒没回、下一次又好了（A014 实测两个半
  // 小时里约四次撞一次）。开机恢复只发一两次请求，撞上就要挂「暂时连不上」等 30 秒。
  // 所以第一次超时先隔几秒再试一次，这段时间界面照旧是「正在恢复登录」；两次都超时
  // 才按联不上处理。仍在同一个 transition 的 prepare 期限里，不会无限拖长。
  //
  // 第一次可能已经续过期：服务端换了新令牌、旧续期令牌当场作废，新的已经存进本机
  // 账号库，超时的是紧接着那个请求。再拿出发前读的那份去试只会被当成登录失效，把
  // 库里刚存好的新令牌连同账号一起删掉。所以重试前从库里取这个账号最新的一份；
  // 取不到就按第一次的超时交给 30 秒那一轮，那一轮会重新读库。
  //
  // 重试本身也会续期（星芒账号每次恢复都先续期），续期请求一到服务端旧令牌就作废，
  // 换来的新令牌要等回话到了才落库。重试要是被剩下的期限从半路掐断，候选句柄当场
  // 作废、回话没人接，库里只剩作废的那份，30 秒后那一轮照样把账号当失效删掉。所以
  // 剩下的期限不够一个请求跑完就不快速重试，直接交给 30 秒那一轮，它有自己的整段期限。
  async function restoreAllowingOneTimeout(saved: RealmSavedAccount): Promise<boolean> {
    try { return await restore(saved) } catch (error) {
      if (!restoreTimedOut(error)) throw error
      await new Promise<void>((resolve) => { setTimeout(resolve, startupRetryDelayMs) })
      if (prepareDeadline - Date.now() < startupRetryMinimumBudgetMs) throw error
      const latest = await options.vault.get(saved).catch(() => null)
      if (!latest) throw error
      return restore(latest)
    }
  }
  // 「暂时连不上，登录还在」之后的自动重试（全面检测 Q9）。以前每次重试都走一遍
  // transition：先推 revision、再占 busy，网络那一段（超时时十几秒）里读工具配置、
  // 打开工具、保存、一键切回官方全报「账号切换正在进行」，正在跑的保存做完了又报
  // 「账号刚刚切换」。可这时当前身份本来就是未登录，没有什么要保护的：续期只动
  // 一个还没接上的候选句柄。所以网络那段不占锁，只在真要换身份的那一下进 transition。
  //
  // The refresh may rotate the saved cookie on the server. When the candidate
  // cannot be promoted (the user logged in meanwhile, or quiescing failed),
  // its rotated credential is written back to the untouched vault record, or
  // the next retry would present a cookie the server has already retired.
  let retrying = false
  async function retryStalled(): Promise<boolean> {
    if (retrying) return false
    // 旧登录还在本机，但客户正在验证另一个账号。保留重试安排，等客户返回或验证码过期再恢复。
    if (twoFactor && twoFactor.expiresAt > Date.now()) return false
    twoFactor = null
    // 读账号库时也可能开始手动登录，不能把旧重试当成这次登录之后发起的。
    const epoch = revision
    retrying = true
    try {
      await migrateLegacy()
      const saved = await options.vault.active()
      if (revision !== epoch || !stalled) return false
      if (!saved) { markStalled(null); return false }
      if (!accepts(savedSite(saved))) { markStalled(null); return false }
      const userId = Number(saved.userId)
      const owner = Number.isSafeInteger(userId) && userId > 0 ? { siteId: savedSite(saved), userId } : null
      const candidate = createHandle(savedSite(saved))
      restoring = owner
      let restored = false
      try {
        try { restored = await withinRestoreBudget(() => candidate.restore(saved)) } catch (error) {
          if (!(error instanceof RealmAccountError) || error.code !== 'UNAUTHORIZED') {
            // 等的这段时间里用户自己登录、切换或退出过，就别把「等重试」的标记再挂回去：
            // 那会让新登录的账号被下一轮重试当成掉线的去恢复。
            if (revision === epoch && stalled !== null) markStalled(restoreMayRecover(error) ? owner : null)
            throw error
          }
        }
        // 迟到的续期只需在 finally 里保存轮换结果，不能进交接流程叫停当前任务。
        if (revision !== epoch || !stalled) return false
        return await transition(async () => {
          // 等网络的这段时间里，用户可能已经自己登录、切换或退出：那一次说了算。
          const current = await options.vault.active()
          if (revision !== epoch + 1 || stalled === null || !current || realmOwnerKey(current) !== realmOwnerKey(saved)) return false
          if (!restored) {
            await expireRestore(saved)
            return false
          }
          await promote(candidate, saved)
          return true
        })
      } finally {
        restoring = null
        if (active !== candidate) {
          if (restored) await keepRotatedCredential(candidate, saved)
          dispose(candidate)
        }
      }
    } finally { retrying = false }
  }
  async function withinRestoreBudget<T>(operation: () => Promise<T>): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      return await Promise.race([operation(), new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new RealmAccountError('TIMEOUT')), prepareTimeoutMs)
      })])
    } finally { clearTimeout(timer) }
  }
  async function keepRotatedCredential(candidate: RuntimeHandle, saved: RealmSavedAccount): Promise<void> {
    try {
      const rotated = candidateSaved(candidate, saved)
      // 只在本机记录还是出发时那一份时写回；这期间重新登录过同一个账号就以那次为准。比较和写在
      // 账号库里是一步（rotateCredential），先读再写的话，那次登录可能正好落在两步中间被盖掉。
      await options.vault.rotateCredential(saved, saved.credential, rotated.credential)
    } catch { /* the next retry reports whatever is still wrong */ }
  }
  async function switchSavedAccount(id: string): Promise<RealmAccountSessionState> {
    return transition(async () => {
      const saved = await findSaved(id)
      if (active.saved && realmOwnerKey(active.saved) === realmOwnerKey(saved)) return session()
      let restored = false
      try { restored = await restore(saved) } catch (error) {
        if (!(error instanceof RealmAccountError) || error.code !== 'UNAUTHORIZED') throw error
      }
      if (restored) return session()
      // 切换没成功，仍用原账号。保留目标在切换列表里的位置，等客户重新登录。
      noteExpiry(saved)
      await options.vault.expireSession(saved, 'keep')
      throw new RealmAccountError('SAVED_EXPIRED')
    }, 'switch')
  }
  async function listSavedAccounts(): Promise<SavedAccountSummary[]> {
    await migrateLegacy()
    return (await options.vault.list()).filter((entry) => accepts(savedSite(entry))).map((entry) => ({ id: savedAccountId(entry.origin, Number(entry.userId)),
      origin: entry.origin, userId: Number(entry.userId), username: entry.username, updatedAt: '' }))
  }
  async function removeSavedAccount(id: string): Promise<void> {
    if (isTransitioning()) throw new RealmAccountError('BUSY')
    await migrateLegacy()
    const saved = await findSaved(id)
    if (isTransitioning() || (active.saved && realmOwnerKey(saved) === realmOwnerKey(active.saved))) throw new RealmAccountError('BUSY')
    await options.vault.forget(saved)
    // 本机删掉以后，这份凭据再也没人能用来恢复或注销，服务端那次登录就一直挂在「登录设备」
    // 里，攒到 50 个就登不进了（全面检测 Q11）。所以删成功后拿它注销一次，和重登同一账号覆盖掉
    // 旧凭据时（#476）是同一个请求。先删本机：本机删不掉就整体失败，账号照旧能切回去。
    // 注销不等、不报错，删没删成只看本机。用一个不接身份的客户端发，当前登录不受影响。
    try { endSavedSession(options.createClient(savedSite(saved), () => undefined), saved) } catch { /* best effort */ }
  }

  // Methods are bound when called, not when a consumer obtains the function.
  // Promise results AND errors are checked after await, including ABA logins.
  const client = new Proxy({} as RelayBackendClient, {
    get(_target, property) {
      if (property === 'capabilities') return active.client.capabilities
      if (property === 'getSessionState') return session
      if (property === 'getSessionRevision') return () => revision
      if (property === 'getActiveSiteId') return () => active.siteId
      if (property === 'login') return login
      if (property === 'logout') return logout
      if (property === 'getPersistableSession') return () => active.siteId === 'solov' ? active.client.getPersistableSession?.() ?? null : null
      if (property === 'restoreSession' || property === 'switchSession') return () => Promise.reject(new RealmAccountError('UNSUPPORTED'))
      // Server-side revocation belongs to logout() alone; no business caller may
      // end the active session behind the vault's back.
      if (property === 'endServerSession' || property === 'endPersistedServerSession') return undefined
      if (typeof property !== 'string') return undefined
      if (publicMethods.has(property as keyof RelayBackendClient)) {
        return (...args: unknown[]) => {
          const selected = getPublicClient('solov')
          const method: unknown = Reflect.get(selected, property)
          if (typeof method !== 'function') throw new RealmAccountError('UNSUPPORTED')
          return Reflect.apply(method, selected, args)
        }
      }
      if (typeof Reflect.get(active.client, property) !== 'function') return undefined
      return async (...args: unknown[]) => {
        if (busy && property !== 'getStatus') throw new RealmAccountError('BUSY')
        const captured = active
        const epoch = revision
        const assertCurrent = () => {
          if (active !== captured || epoch !== revision || (busy && property !== 'getStatus')) throw new RealmAccountError('STALE')
        }
        try {
          const value: unknown = await Reflect.apply(Reflect.get(captured.client, property), captured.client, args)
          await captured.persistence
          // Password changes and revoking this device intentionally end the
          // session. Only their explicit success DTO and this handle's single
          // expiration qualify; another login/switch/logout still wins.
          const endsSession = value !== null && typeof value === 'object'
            && ((property === 'changePassword' && 'changed' in value && value.changed === true)
              || (property === 'revokeLoginSession' && 'current' in value && value.current === true))
          if (endsSession && !busy && active === captured
            && captured.expiredAtRevision === revision && revision === epoch + 1
            && !captured.client.getSessionState().authenticated) return value
          assertCurrent()
          return value
        } catch (error) { assertCurrent(); throw error }
      }
    },
  })
  return Object.freeze({ client, getSiteId: () => active.siteId, assertReady, isTransitioning, getPublicClient, login, completeTwoFactorLogin, cancelTwoFactorLogin: () => { twoFactor = null }, logout, listSavedAccounts,
    switchSavedAccount, removeSavedAccount, restoreActive, onSessionExpired, migrateLegacy,
    hasExpiredRestore: () => expiredRestore,
    restoringAccount: () => restoring ? { ...restoring } : null,
    stalledAccount: () => stalled ? { ...stalled } : null,
    latestLoginHint: async () => { await migrateLegacy(); return options.vault.latestLoginHint() },
    loginHintOwner: async (identifier: string, realmId?: AccountRealmId) => {
      await migrateLegacy()
      return options.vault.loginHintOwner(identifier, realmId)
    },
    withServiceAuthorization })

  async function withServiceAuthorization<T>(call: (headers: Readonly<Record<string, string>>) => Promise<T>, rejected: (result: T) => boolean): Promise<T> {
    if (busy) throw new RealmAccountError('BUSY')
    const captured = active
    const epoch = revision
    if (!captured.withServiceAuthorization || !captured.client.getSessionState().authenticated) throw new RealmAccountError('UNSUPPORTED')
    // Same guard as the client proxy above: a renewal made during the loan is persisted before the
    // answer counts, and a login, switch or sign-out that happened meanwhile wins.
    const assertCurrent = () => {
      if (active !== captured || epoch !== revision || busy) throw new RealmAccountError('STALE')
    }
    try {
      const result = await captured.withServiceAuthorization(call, rejected)
      await captured.persistence
      assertCurrent()
      return result
    } catch (error) { assertCurrent(); throw error }
  }
}
