import { formatBalance } from '../app/balance'
import type { DesktopPlatform } from '../app/types'
import type { HeroPreferences } from '../pages/home/types'
import type {
  AccountBasicProfile,
  AccountCapabilities,
  AccountDomainEvent,
  AccountSessionExpiredNotice,
  AccountSessionSnapshot,
  BillingBalanceSnapshot,
  BillingDomainEvent,
  UiSiteId,
} from '../../core/index'
import type { UiDomainApis, UiRequestedPage, UiScaleShortcut, UiThemeChoice, UiWindowState, XingmangUiBridgeApi } from './bridge'
import { diagnosisRequest } from './page-request'
import { createLatestRequest } from './latest-request'
import { createObservable, type Observable } from './observable'

/**
 * starting：还没问到。restoring：正在恢复上次的登录，先进首页，不让客户对着登录页等。
 * expired：软件开着的时候过期了，原来的内容留着，等重新登录。
 */
export type HostAccountPhase = 'starting' | 'restoring' | 'signed-out' | 'signed-in' | 'expired'

export interface HostUiState {
  readonly platform: DesktopPlatform
  readonly maximized: boolean
  /** Mac 的全屏：系统那三个按钮收起来了，不用再给它们让位置。 */
  readonly fullScreen: boolean
  readonly theme: 'light' | 'dark'
  readonly themeChoice: UiThemeChoice
  readonly phase: HostAccountPhase
  readonly capabilities: AccountCapabilities | null
  readonly accountName: string
  readonly authenticated: boolean
  readonly accountUserId: number | null
  readonly siteId: UiSiteId | null
  /** 界面现在显示的是哪一次登录。各领域的请求都带着它，跟主进程对不上就不做。 */
  readonly sessionRevision: number | null
  readonly balance: string | null
  readonly balanceLoading: boolean
  readonly subscriptionEndsAt?: number
  /** 上次的登录一时连不上时要告诉客户的一句。 */
  readonly restoringMessage: string | null
  /** 过期的那个账号，填在登录页上。 */
  readonly loginHint: string | null
  /** 启动时上次登录已失效，跟登录框里预填的账号分开。 */
  readonly loginMessage: string | null
  /** 密码对了，还差两步验证。界面重新加载以后接着输验证码。 */
  readonly pendingTwoFactor: boolean
}

export const defaultHostHeroPreferences: HeroPreferences = {
  choice: 'auto',
  followTime: true,
  // 还没有真的天气和城市，不能拿一个写死的让客户以为是真的。
  followWeather: false,
  followFestivals: true,
  city: '',
}

export function initialThemeFromLocation(search: string): 'light' | 'dark' {
  const theme = new URLSearchParams(search).get('theme')
  return theme === 'dark' ? 'dark' : 'light'
}

export function initialPlatformFromNavigator(): DesktopPlatform {
  if (typeof navigator === 'undefined') return 'windows'
  const platform = navigator.platform.toLowerCase()
  if (platform.includes('mac')) return 'macos'
  if (platform.includes('linux')) return 'linux'
  return 'windows'
}

export function createInitialHostState(search = ''): HostUiState {
  return {
    platform: initialPlatformFromNavigator(),
    maximized: false,
    fullScreen: false,
    theme: initialThemeFromLocation(search),
    themeChoice: 'auto',
    phase: 'starting',
    capabilities: null,
    accountName: '未登录',
    authenticated: false,
    accountUserId: null,
    siteId: null,
    sessionRevision: null,
    balance: null,
    balanceLoading: false,
    restoringMessage: null,
    loginHint: null,
    loginMessage: null,
    pendingTwoFactor: false,
  }
}

function displayNameOf(account: AccountBasicProfile): string {
  return account.displayName?.trim() || account.username
}

/** 没说是不是全屏的，就是没有全屏。 */
function applyWindowState(current: HostUiState, state: UiWindowState): HostUiState {
  return { ...current, fullScreen: false, ...state }
}

/** 上一个人的东西全部清掉。窗口和外观跟人没关系，留着。 */
export function signOut(current: HostUiState, phase: 'signed-out' | 'restoring' = 'signed-out'): HostUiState {
  return {
    ...current,
    phase,
    accountName: phase === 'restoring' ? '正在登录' : '未登录',
    authenticated: false,
    accountUserId: null,
    siteId: null,
    sessionRevision: null,
    balance: null,
    balanceLoading: false,
    subscriptionEndsAt: undefined,
    restoringMessage: null,
    loginHint: null,
    loginMessage: null,
  }
}

/** 登录过期：名字和页面留着，等客户重新登录；这段时间什么请求都发不出去。 */
export function expireSession(current: HostUiState, notice: AccountSessionExpiredNotice | null): HostUiState {
  return { ...current, phase: 'expired', authenticated: false, sessionRevision: null, balanceLoading: false, subscriptionEndsAt: undefined, loginHint: notice?.identifierHint ?? current.loginHint }
}

function sessionSite(session: AccountSessionSnapshot): UiSiteId {
  return session.lease?.siteId ?? (session.capabilities.accountKind === 'legacy' ? 'api' : 'xm')
}

export function applySessionSnapshot(current: HostUiState, session: AccountSessionSnapshot): HostUiState {
  const known: HostUiState = { ...current, capabilities: session.capabilities, pendingTwoFactor: session.pendingTwoFactor !== null }
  if (session.authenticated && session.account) {
    const siteId = sessionSite(session)
    const samePerson = current.accountUserId === session.account.userId && current.siteId === siteId
    return {
      ...(samePerson ? known : signOut(known)),
      phase: 'signed-in',
      // 续上登录的结果里没有客户取的名字，同一个人就留着读到过的。
      accountName: samePerson && !session.account.displayName?.trim() ? current.accountName : displayNameOf(session.account),
      authenticated: true,
      accountUserId: session.account.userId,
      siteId,
      sessionRevision: session.sessionRevision,
      subscriptionEndsAt: samePerson && current.sessionRevision === session.sessionRevision ? current.subscriptionEndsAt : undefined,
      restoringMessage: null,
      loginHint: null,
      loginMessage: null,
    }
  }
  if (session.restoring) {
    return { ...signOut(known, 'restoring'), restoringMessage: session.restoring.retrying ? session.restoring.customerMessage : null }
  }
  // 软件开着的时候过期，原来的页面留着；一打开就是过期的，没有页面可留，直接到登录页。
  if (session.expiredNotice && current.accountUserId !== null) return expireSession(known, session.expiredNotice)
  return { ...signOut(known), loginHint: session.expiredNotice?.identifierHint ?? null, loginMessage: session.expiredNotice?.customerMessage ?? null }
}

export function applyBalanceSnapshot(current: HostUiState, balance: BillingBalanceSnapshot): HostUiState {
  return { ...current, balance: balance.displayAmount.toFixed(2), balanceLoading: false }
}

/** 读取邀请摘要会记下本次访问。菜单只沿用邀请页自己读到的返利，不提前消耗新好友提醒。 */
export function observeInviteReward(invites: UiDomainApis['invites']) {
  const reward = createObservable<number | null>(null)
  const latest = createLatestRequest()
  function clear() {
    latest.invalidate()
    reward.setState(() => null)
  }
  const api: UiDomainApis['invites'] = {
    ...invites,
    async getSummary() {
      const current = latest.begin()
      reward.setState(() => null)
      const result = await invites.getSummary()
      if (current() && result.ok) {
        const amount = result.data.availableReward
        if (Number.isFinite(amount) && amount >= 0) reward.setState(() => amount)
      }
      return result
    },
    transferReward(input) {
      clear()
      return invites.transferReward(input)
    },
  }
  return { api, reward, clear }
}

export function scheduleNextPaint(callback: () => void): () => void {
  if (typeof requestAnimationFrame !== 'function' || typeof cancelAnimationFrame !== 'function') {
    const timer = setTimeout(callback, 0)
    return () => clearTimeout(timer)
  }
  let inner = 0
  const outer = requestAnimationFrame(() => {
    inner = requestAnimationFrame(callback)
  })
  return () => {
    cancelAnimationFrame(outer)
    if (inner) cancelAnimationFrame(inner)
  }
}

/** 首页的左侧栏和对话要按人分开。换没换人只看这个，不看登录代次。 */
export function ownerOf({ siteId, accountUserId }: Pick<HostUiState, 'siteId' | 'accountUserId'>): string | null {
  return siteId === null || accountUserId === null ? null : `${siteId}:${accountUserId}`
}

interface AccountWork {
  readonly owner: AbortController
  readonly renew: Set<(domains: UiDomainApis) => void>
}

// 宿主交给各页的会话对象在一扇窗口里只有一份。用它认窗口，不另读全局桥或登录信息。
const accountWork = new WeakMap<HostSessionFollower, AccountWork>()

/** 页面关掉后仍在做的事，跟宿主认同一个人。每份工作只登记一次，换人、退出和关窗都作废。 */
export function followHostAccount(session: HostSessionFollower, renew: (domains: UiDomainApis) => void): AbortSignal {
  const work = accountWork.get(session)
  if (!work) return AbortSignal.abort()
  work.renew.add(renew)
  return work.owner.signal
}

/** 会跟着登录走的那几块，例如对话。 */
export interface HostSessionFollower {
  connect(): () => void
  signIn(owner: string | null, keepHomeDraft?: boolean): void
  catalogSettled(): Promise<void>
  noteBalance(amount: number, label: string): void
  subscribe(listener: () => void): () => void
  hasUnsentWords(): boolean
}

export interface MountHostSessionOptions {
  readonly updateState: (updater: (current: HostUiState) => HostUiState) => void
  readonly chat?: HostSessionFollower
  /** 设置窗口隐藏后会撤销草稿登记。只在刚过期时记一次提醒。 */
  readonly onExpired?: () => void
  /** 退出、换人时立即收回上一人的界面回调。两次切换可能在同一帧里完成。 */
  readonly onOwnerChange?: (signedIn: boolean) => void
  readonly pageActivity?: Pick<Observable<boolean>, 'getState' | 'subscribe'>
  /** 从未登录、恢复中或过期转为已登录。会话通知和表单回执可能先后报同一次登录。 */
  readonly onAuthenticated?: () => void
  /** 托盘、系统通知点了要打开某一页。需要确认离开的，等真的打开才调用第二个参数。 */
  readonly onPageRequested?: (page: UiRequestedPage, onOpened?: () => void, source?: 'notification') => void
  readonly onScaleRequested?: (shortcut: UiScaleShortcut) => void
  readonly onNotificationAccountMismatch?: () => void
  readonly scheduleReadyFrame?: (callback: () => void) => () => void
}

export interface HostSession {
  /** 没读到时返回要告诉客户的一句。 */
  reloadBalance(): Promise<string | undefined>
  /** 登录、重新登录的结果里已经带着登录状态，不等事件。 */
  applySession(session: AccountSessionSnapshot): void
  dispose(): void
}

const balanceTimeoutMilliseconds = 15_000
const catalogWaitMilliseconds = 5_000

function delay(milliseconds: number): { readonly done: Promise<void>; cancel(): void } {
  let timer: ReturnType<typeof setTimeout> | undefined
  const done = new Promise<void>((resolve) => { timer = setTimeout(resolve, milliseconds) })
  return { done, cancel: () => clearTimeout(timer) }
}

/**
 * 界面跟主进程的往来：先挂订阅，再读初始状态。登录状态只认账号那一块说的；
 * 充值、对话那两块说“换登录了”，只表示要重新读，不表示换了人。
 * 窗口状态、登录状态、AI 名单都落定并画出来以后，说一次“准备好了”；余额不等，读不到也不影响用。
 */
export function mountHostSession(bridge: XingmangUiBridgeApi, options: MountHostSessionOptions): HostSession {
  let disposed = false
  let cancelFrame: (() => void) | null = null
  let state: Pick<HostUiState, 'phase' | 'siteId' | 'accountUserId' | 'sessionRevision'> = { phase: 'starting', siteId: null, accountUserId: null, sessionRevision: null }
  let windowUpdatedByEvent = false
  let accountUpdatedByEvent = false
  // 只用于核对离线时的首页草稿。恢复中的账号没有登录权限，也不能提前读写草稿。
  let restoringOwner: string | null = null
  let startupRead: { siteId: UiSiteId; revision: number } | null = null
  let balanceRead = 0
  let ready = false
  let reportedBusy: boolean | undefined
  let work: AccountWork | undefined

  function endAccountWork(): void {
    if (!work) return
    if (options.chat && accountWork.get(options.chat) === work) accountWork.delete(options.chat)
    work.owner.abort()
    work = undefined
  }

  function apply(updater: (current: HostUiState) => HostUiState) {
    if (!disposed) options.updateState(updater)
  }

  /** React 晚一步才算出新状态，登录这几样在这里也算一份，好马上决定要不要清、要不要重新读。 */
  function applyAccount(updater: (current: HostUiState) => HostUiState) {
    if (disposed) return
    const before = state
    state = updater({ ...createInitialHostState(), ...before })
    if (before.phase !== 'expired' && state.phase === 'expired') options.onExpired?.()
    apply(updater)
    // 恢复后可能马上再次过期，等界面重画就看不到中间的已登录状态了。
    if (before.phase !== 'signed-in' && state.phase === 'signed-in') options.onAuthenticated?.()
    // 过期时人没变，内容留着；真退出、换了人才清。
    const owner = ownerOf(state)
    if (owner !== ownerOf(before)) {
      options.onOwnerChange?.(owner !== null)
      endAccountWork()
      if (owner !== null && options.chat) {
        work = { owner: new AbortController(), renew: new Set() }
        accountWork.set(options.chat, work)
      }
      if (owner !== null && owner === restoringOwner) options.chat?.signIn(owner, true)
      else options.chat?.signIn(owner)
      if (state.phase === 'signed-in') {
        restoringOwner = null
        void readName()
      }
    } else if (state.phase === 'signed-in' && before.sessionRevision !== state.sessionRevision) {
      if (work?.renew.size && state.sessionRevision !== null) {
        const domains = bridge.domains.forSession(state.sessionRevision)
        for (const renew of work.renew) renew(domains)
      }
      options.chat?.signIn(owner)
    } else return
    if (state.phase === 'signed-in') void readBalance()
    else balanceRead += 1
  }

  function acceptSnapshot(session: AccountSessionSnapshot, fromEvent = false) {
    if (disposed) return
    const siteId = sessionSite(session)
    if (session.restoring) {
      const id = session.restoring.userId
      if (startupRead && (startupRead.siteId !== siteId || startupRead.revision !== session.sessionRevision)) {
        options.chat?.signIn(null)
        startupRead = null
      }
      // 本机账号库还没读完时没有编号。只认读到的身份，不因为重试又缺编号就给草稿换人。
      if (id !== null) {
        startupRead = null
        const next = ownerOf({ siteId, accountUserId: id })
        if (restoringOwner !== null && restoringOwner !== next) options.chat?.signIn(null)
        restoringOwner = next
      } else if (state.phase === 'starting' && !session.restoring.retrying) {
        startupRead = { siteId, revision: session.sessionRevision }
      }
    } else {
      // restoreActive 在读库前就推进代次，直接成功时可能只通知最终身份。
      // 手动登录和切换账号会另起一次，不能把下一次登录当成本次恢复。
      const { lease, account } = session
      if (startupRead && fromEvent && state.phase === 'restoring' && session.authenticated && lease && account
        && startupRead.siteId === lease.siteId && startupRead.revision === session.sessionRevision
        && lease.sessionRevision === session.sessionRevision && lease.userId === account.userId) {
        restoringOwner = ownerOf({ siteId, accountUserId: account.userId })
      }
      startupRead = null
      if (state.phase === 'restoring' && !session.authenticated && !session.expiredNotice) {
        // 主动退出就清掉。启动时发现登录已过期则等手动登录后再核对是不是同一个人。
        options.chat?.signIn(null)
        restoringOwner = null
      }
    }
    applyAccount((current) => applySessionSnapshot(current, session))
  }

  /** 登录的结果里只有登录名，客户自己取的名字要另外读；读不到就照旧显示登录名。 */
  async function readName(): Promise<void> {
    const result = await bridge.account.getProfile().catch(() => undefined)
    if (result?.ok) applyName(result.data)
  }

  function applyName(profile: AccountBasicProfile) {
    apply((current) => current.accountUserId === profile.userId ? { ...current, accountName: displayNameOf(profile) } : current)
  }

  function applyBalance(balance: BillingBalanceSnapshot) {
    apply((current) => applyBalanceSnapshot(current, balance))
    options.chat?.noteBalance(balance.displayAmount, formatBalance(String(balance.displayAmount)))
  }

  async function readBalance(): Promise<string | undefined> {
    const read = balanceRead += 1
    const timeout = delay(balanceTimeoutMilliseconds)
    apply((current) => ({ ...current, balanceLoading: true }))
    const result = await Promise.race([bridge.billing.getBalance().catch(() => undefined), timeout.done])
    timeout.cancel()
    if (disposed || read !== balanceRead) return undefined
    if (result?.ok) {
      applyBalance(result.data)
      return undefined
    }
    // 正在换登录时读不到，换完会再读，先别显示成读失败。
    if (result?.error.code === 'ACCOUNT_SWITCHED') return undefined
    apply((current) => ({ ...current, balanceLoading: false }))
    return result?.error.customerMessage ?? '余额读取失败，请重试'
  }

  const unsubscribes = [
    bridge.window.subscribe((event) => {
      if (event.type === 'page-requested') {
        // 不能预先留下「查看原因」：可能还在登录，也可能客户要继续编辑。
        options.onPageRequested?.(event.page, event.page === 'help' ? () => diagnosisRequest.ask(true) : undefined, event.source)
        return
      }
      if (event.type === 'scale-requested') {
        options.onScaleRequested?.(event.shortcut)
        return
      }
      if (event.type === 'notification-account-mismatch') {
        options.onNotificationAccountMismatch?.()
        return
      }
      windowUpdatedByEvent = true
      apply((current) => applyWindowState(current, event.state))
    }),
    bridge.account.subscribe((event: AccountDomainEvent) => {
      if (event.type === 'session-changed') {
        accountUpdatedByEvent = true
        acceptSnapshot(event.session, true)
      } else if (event.type === 'session-expired') {
        accountUpdatedByEvent = true
        applyAccount((current) => current.accountUserId === null ? current : expireSession(current, event.notice))
      } else if (event.type === 'account-scope-reset') {
        accountUpdatedByEvent = true
        // 恢复中还没接入任何账号，等紧接着的会话说明结果。提前打开登录页会让它
        // 读不到过期原因，之后也不能重建表单补提示，否则会冲掉刚输入的内容。
        if (event.lease === null) applyAccount((current) =>
          current.phase === 'expired' || current.phase === 'restoring' ? current : signOut(current))
      } else if (event.type === 'profile-changed') {
        applyName(event.profile)
      }
    }),
    bridge.billing.subscribe((event: BillingDomainEvent) => {
      if (state.phase !== 'signed-in') return
      if (event.type === 'balance-changed') {
        balanceRead += 1
        applyBalance(event.balance)
      } else if (event.type === 'subscription-changed' && event.sessionRevision === state.sessionRevision) {
        // 这里只标有没有在订阅，不推断套餐还能不能扣费。
        const { state: kind, activeSubscriptions } = event.subscription
        let subscriptionEndsAt: number | undefined
        for (const record of activeSubscriptions) {
          const end = Date.parse(record.endsAt)
          if (kind === 'subscribed' && record.status === 'active' && end > (subscriptionEndsAt ?? 0)) subscriptionEndsAt = end
        }
        apply(current => current.sessionRevision === event.sessionRevision ? { ...current, subscriptionEndsAt } : current)
      } else if (event.type === 'account-scope-reset' && event.lease !== null) {
        void readBalance()
      }
    }),
    ...(options.chat ? [options.chat.connect(), options.chat.subscribe(reportActivity)] : []),
    ...(options.pageActivity ? [options.pageActivity.subscribe(reportActivity)] : []),
  ]

  async function start(): Promise<void> {
    const windowRead = bridge.window.getState()
      .then((result) => {
        if (!windowUpdatedByEvent && result.ok) apply((current) => applyWindowState(current, result.data))
      })
      .catch(() => undefined)
    const sessionRead = bridge.account.getSession()
      .then((result) => {
        if (accountUpdatedByEvent) return
        if (result.ok) acceptSnapshot(result.data)
        else applyAccount((current) => signOut(current))
      })
      .catch(() => {
        if (!accountUpdatedByEvent) applyAccount((current) => signOut(current))
      })
    await Promise.all([windowRead, sessionRead])
    if (disposed) return
    if (options.chat && state.phase === 'signed-in') {
      // 有的工具启动要好几秒，名单来得太晚就不等了：窗口已经能用。
      const timeout = delay(catalogWaitMilliseconds)
      await Promise.race([options.chat.catalogSettled(), timeout.done])
      timeout.cancel()
      if (disposed) return
    }
    cancelFrame = (options.scheduleReadyFrame ?? scheduleNextPaint)(() => {
      if (disposed) return
      ready = true
      reportActivity()
    })
  }

  /** 只报整扇窗口是否可以释放。页面名称、哪道题和输入内容都不出界面。 */
  function reportActivity(): void {
    const busy = Boolean(options.chat?.hasUnsentWords() || options.pageActivity?.getState())
    if (disposed || !ready || busy === reportedBusy) return
    reportedBusy = busy
    void bridge.window.reportReady({ busy, work: [] }).catch(() => undefined)
  }

  void start()

  return {
    reloadBalance: readBalance,
    applySession(session) {
      accountUpdatedByEvent = true
      acceptSnapshot(session)
    },
    dispose() {
      disposed = true
      endAccountWork()
      cancelFrame?.()
      for (const unsubscribe of unsubscribes) unsubscribe()
    },
  }
}
