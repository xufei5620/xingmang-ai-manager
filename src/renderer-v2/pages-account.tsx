import { useCallback, useContext, useEffect, useLayoutEffect, useRef, useState } from 'react'
import {
  ChevronDown,
  ChevronLeft,
  Copy,
  Eye,
  EyeOff,
  KeyRound,
  MoreHorizontal,
  Pencil,
  Plus,
  Power,
  RefreshCw,
  Trash2,
  UserRound,
  Zap,
  HelpCircle,
  XCircle,
} from 'lucide-react'
import {
  Button,
  Card,
  Dialog,
  Empty,
  Input,
  ListRow,
  Menu,
  Notice,
  Pill,
  SearchInput,
  Segment,
  Select,
  Skeleton,
  Tabs,
} from './ui'
import './features/account/account.css'
import { useAccountRead } from './features/account/use-account-read'
import {
  displayDate,
  errorMessage,
  failureWithDetail,
  FailureReason,
  ListState,
  Pagination,
  PlaceholderBar,
  overflowedPage,
  quotaMoney,
  ResultNotice,
  AccountOperationContext,
  useOperation,
  useRefreshRequest,
  useResource,
} from './business-common'
import {
  accountProfileAnchor,
  accountTabs,
  keyStates,
  resolveAccountLanding,
  type AccountLanding,
  type AccountTabValue,
} from './registry/business'
import { tools } from './registry/tools'
import type { V2Bridge } from './types'
import { weekSpendFor } from './features/tools/week-spend'
import { accountOrigin, accountScope, accountSiteId, accountSupports, visibleAccountTab, accountKeyQuota, type AccountSiteId } from './account-context'
import type { AccountSessionState } from '../../electron/ipc-contract'
import { isActiveProviderId, type ActiveProviderId } from '../../electron/catalog'
import type { BusinessActions } from './business-actions'
import { findAccountKeyById, inheritedKeyExpiredMessage, isUsedUpKeyLimit, managedKeyQuotaExhaustedMessage } from '../../electron/account-key-quota'
import { useLatestRequest } from './latest-request'
import { resolveRelaySite } from '../../electron/ipc-contract'
import { LocalAvatar } from './LocalAvatar'
import { useSharedAccountBalance } from './features/app/balance-context'
import { useAccountMoney } from './features/app/account-money'
import { AccountUsagePage, type UsageView } from './features/account/AccountUsage'
import { AccountOrders, AccountRecharge } from './features/account/AccountRecharge'
import { ToolKeyLimits } from './features/account/ToolKeyLimits'
import { AccountOverview } from './features/account/AccountOverview'
import { AccountProfileDialog } from './features/account/AccountProfileDialog'
import { AccountSecurity } from './features/account/AccountSecurity'
import { CopyActionButton } from './features/account/CopyActionButton'
import { OtherAppsCard } from './features/account/OtherApps'
import {
  affiliateTransferQuota,
  affiliateTransferTitleQuota,
  currentExpiryText,
  inviteRuleText,
  keyCanEnable,
  keyEditChanges,
  keyEditUpdate,
  keyExpiredTime,
  keyMetaParts,
  keyToolChoice,
  limitKeyNameEdit,
  shortDate,
  type KeyExpiryChoice,
  type KeyToolTarget,
} from './features/account/account-center'
import type { LoginTarget } from './features/auth/api'
import { accountSources } from './features/auth/state'
import type { SubscriptionApplication } from './features/app/useAccountBootstrap'
import { KeyRewriteSkippedError } from './features/tools/account-bootstrap'
import { requestRowFocus, useRowFocus } from './features/app/row-focus'
import {
  getSourceMarkerStorage,
  writeManualSourceMarker,
} from './features/tools/source-marker'
type Profile = Awaited<ReturnType<V2Bridge['getAccountProfile']>>
type Balance = Awaited<ReturnType<V2Bridge['getAccountBalance']>>
type AccountKey = Awaited<
  ReturnType<V2Bridge['getAccountKeys']>
>['keys'][number]
type AccountTab = AccountTabValue
// 已下线的 CLI（Gemini，yoyo 2026-10-14）不在这里：账号页不再替它写 Key、列它的额度。
type Provider = ActiveProviderId
/** 首页那边某个工具的设置已经保存并读回；sequence 每次加一，同一个工具连存两次也认得出。 */
export interface ToolConfigConfirmation {
  provider: Provider
  sequence: number
}
// Codex CLI 与 Codex 桌面端共用一份配置，在用的是同一把 Key，所以只说「Codex」。
function keyToolName(provider: Provider): string {
  if (provider === 'codex') return 'Codex'
  return tools.find((tool) => tool.id === provider)?.name ?? provider
}
// 已下线的工具（Gemini）不在「配置到工具」里出现，也不往它的配置里写 Key；
// 主进程按本机缓存给密钥标的「在用」若是它，也不显示、撤销后不替它换新。
function isProvider(id: unknown): id is ActiveProviderId {
  return isActiveProviderId(id)
}

export { passwordFormDirty, type PasswordFormState } from './features/account/AccountSecurity'

// 充值订阅这一页的纯函数搬到 features/account/recharge（v4 第 07 批），这里转出去给老测试和别处照旧引用。
export {
  buildSubscriptionPaymentInput,
  orderStateFor,
  paymentTerminalBody,
  paymentTerminalPresentation,
  resetTopupQuoteForMethod,
  subscriptionPaymentMethods,
  subscriptionStateFor,
  subscriptionToolsNotice,
  validateTopupAmount,
} from './features/account/recharge'
export { buildTopupBonus, type TopupBonus } from './features/account/topup-bonus'

/** Build the share link from the active relay site's public origin. */
export function buildAccountInviteLink(
  websiteUrl: string,
  affCode: string | null | undefined,
): string {
  const code = affCode?.trim()
  if (!code) return ''
  try {
    const url = new URL('/register', websiteUrl)
    url.searchParams.set('aff', code)
    return url.href
  } catch {
    return ''
  }
}

/** Convert an API ISO timestamp into the local value accepted by datetime-local. */
export function toDateTimeLocalValue(value: string | null | undefined): string {
  if (!value) return ''
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return ''
  const pad = (part: number) => String(part).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`
}

/**
 * 每个页签要先读到什么才画得出来。资料、余额分开读，一样没读到只挡要它的页签：
 * 充值订阅（连同下面的「我的订单」）、账号安全什么都不等，照常能进。
 */
export function accountTabNeeds(tab: AccountTab): { profile: boolean; balance: boolean } {
  if (tab === 'overview' || tab === 'invite') return { profile: true, balance: true }
  if (tab === 'recharge' || tab === 'security') return { profile: false, balance: false }
  return { profile: false, balance: true }
}

/** 外壳已知当前处于未登录态时，个人中心不再发需要登录态的资料与余额请求。 */
export function shouldReloadSignedInAccount(accountSession: AccountSessionState | undefined): boolean {
  return accountSession === undefined || accountSession.authenticated
}

/** 页头名字下面那句：邮箱和哪种账号（v4 字表批06）。资料没读到就直说，不拿别的话顶上。 */
export function accountHeadLead(profile: Pick<Profile, 'username' | 'email'> | null, source: string): string {
  if (!profile) return '当前账号资料获取失败'
  return `${profile.email || profile.username} · ${source}`
}

type ReadFailure = { message: string; detail?: string }

/**
 * 个人中心六个页签，横排（v4）。采用 Apple / Stripe 风格底部星芒金滑行下划线 `<Tabs variant="underline">`，
 * 与页内次级分段筛选清晰拉开层级；左右方向键挪焦点、回车或空格才打开（手动激活），并通过 useLayoutEffect 同步原 id 保持 panel 关联与脚本兼容。
 */
export function AccountTabBar({
  tabs,
  value,
  onChange,
}: {
  tabs: readonly AccountTab[]
  value: AccountTab
  onChange: (tab: AccountTab) => void
}) {
  const hostRef = useRef<HTMLDivElement>(null)
  const tabsKey = tabs.join(',')
  useLayoutEffect(() => {
    const host = hostRef.current
    if (!host) return
    const buttons = host.querySelectorAll<HTMLButtonElement>('[role="tab"]')
    tabs.forEach((tab, index) => {
      const button = buttons[index]
      if (button && button.id !== `v2-account-tab-${tab}`) button.id = `v2-account-tab-${tab}`
    })
  }, [tabsKey, value])
  return (
    <div ref={hostRef} className="v2-acct-tabs-host">
      <Tabs
        label="个人中心分区"
        variant="underline"
        activation="manual"
        testId="account-tabs"
        value={value}
        onChange={(next) => {
          const picked = tabs.find((item) => item === next)
          if (picked) onChange(picked)
        }}
        items={tabs.map((tab) => ({
          value: tab,
          label: accountTabs.find((item) => item.value === tab)?.label ?? tab,
          panelId: value === tab ? `v2-account-panel-${tab}` : undefined,
        }))}
      />
    </div>
  )
}

/** 读取中那一页：和那一页内容差不多的灰色占位块，读到了原地换成内容，页面不往下跳。 */
function AccountPanelSkeleton({ tab }: { tab: AccountTab }) {
  if (tab === 'overview')
    return (
      <div className="v2-acct-overview" data-testid="account-loading">
        {Array.from({ length: 4 }, (_, index) => (
          <Card key={index}><Skeleton rows={index < 2 ? 5 : 3} /></Card>
        ))}
      </div>
    )
  if (tab === 'usage' || tab === 'invite')
    return (
      <div className="v2-business-account-loading" data-testid="account-loading">
        <div className="v2-business-stat-grid">
          {Array.from({ length: 3 }, (_, index) => (
            <Card key={index}><Skeleton rows={2} /></Card>
          ))}
        </div>
        <Card><Skeleton rows={5} /></Card>
      </div>
    )
  return (
    <div className="v2-business-account-loading" data-testid="account-loading">
      <Card><Skeleton rows={6} /></Card>
    </div>
  )
}

/** 资料或余额读不到时，要它们的那一页正中：说没读到，原因照旧，给「重新加载」「联系客服」。 */
function AccountReadFailure({
  failure,
  onRetry,
  onOpenHelp,
}: {
  failure: ReadFailure
  onRetry: () => void
  onOpenHelp?: () => void
}) {
  return (
    <Empty
      testId="account-read-error"
      icon={XCircle}
      title="当前账号资料获取失败"
      description={<FailureReason error={failure.message} detail={failure.detail} />}
      action={
        <>
          <Button size="sm" icon={RefreshCw} onClick={onRetry} testId="account-read-retry">
            重新加载
          </Button>
          {onOpenHelp && (
            <Button size="sm" icon={HelpCircle} onClick={onOpenHelp} testId="account-read-support">
              联系客服
            </Button>
          )}
        </>
      }
    />
  )
}

export function accountBackCopy(backLabel?: string): { label: string; ariaLabel: string } {
  const label = backLabel?.trim() || '回首页'
  return { label, ariaLabel: label === '回首页' ? '返回首页' : label }
}

export function AccountPage({
  api,
  initialTab,
  tabRequest,
  rechargeAmount,
  paymentReturn,
  accountSession,
  keyTools,
  onLogin,
  onAccountChanged,
  onBack,
  backLabel,
  onSwitchAccount,
  onRewriteKey,
  onConfigureTool,
  onToolConfigSaved,
  toolConfigConfirmed,
  subscriptionApplication,
  onSubscriptionActivated,
  onSubscriptionPurchased,
  onOpenHelp,
  onOpenHealth,
  onRequestApp,
  onTabChange,
  onLogout,
  logoutNote,
  active,
}: {
  api: V2Bridge
  /** 要打开的页签，或页签里的某一节（「我的订单」「登录设备」…，见 accountSections）。 */
  initialTab?: AccountLanding
  /** 每次从外面点名要切到某个页签就加一；同一个页签再点一次也得切回去（Q29）。 */
  tabRequest?: number
  /** 从活动卡片点某一档进来时要选好的充值金额，跟着 tabRequest 一起变。缺省 = 默认金额。 */
  rechargeAmount?: number
  paymentReturn?: { sequence: number; order: string | null }
  /** 外壳手上的登录状态：页面自己读回来之前先拿它摆出页签。缺省 = 等页面自己读。 */
  accountSession?: AccountSessionState
  /** 「配置到工具」下拉里的工具，带装没装、是不是官方登录；缺省 = 只列名字，都能点。 */
  keyTools?: readonly KeyToolTarget[]
  onLogin?: (target?: LoginTarget) => void
  onAccountChanged?: () => void
  onBack?: () => void
  /** 返回按钮文案（由外壳按进入个人中心前的来源页传入）；缺省 = '回首页'。 */
  backLabel?: string
  /** 打开「切换账号」框；缺省 = 概览「当前登录」那颗按钮灰着。 */
  onSwitchAccount?: () => void
  /** 撤销了工具正在用的 Key 之后，给那个工具换一把新的；缺省 = 不自动换（旧行为）。 */
  onRewriteKey?: BusinessActions['onRewriteKey']
  /** 打开某个工具的设置；自动换新不适用时（手填等），这是用户的下一步。缺省 = 不给按钮。 */
  onConfigureTool?: (provider: Provider) => void
  /** 「配置到工具」写成功后让首页重读配置；缺省 = 不通知（旧行为）。 */
  onToolConfigSaved?: () => void
  /** 某个工具的设置已保存并读回；每次加一。缺省 = 没有这个信号（旧行为）。 */
  toolConfigConfirmed?: ToolConfigConfirmation | null
  /** 订阅开通和联网补查共用同一份核对结果。 */
  subscriptionApplication?: SubscriptionApplication | null
  onSubscriptionActivated?: (group?: string) => Promise<void>
  /** 订阅开通后让首页、侧栏那行订阅马上重读；缺省 = 等它自己几分钟后再读。 */
  onSubscriptionPurchased?: () => void
  /** 打开「联系客服」；缺省 = 不给这个按钮。 */
  onOpenHelp?: () => void
  /** 去「检查」页；缺省 = 订阅开通后工具没换过去时，不给「前往检查页」。 */
  onOpenHealth?: () => void
  /** 「在其他软件中使用」最底下的「告诉我们」，去反馈表单；缺省 = 不出那一行。 */
  onRequestApp?: () => void
  /** 现在摆出来的是哪个页签，顶栏的「个人中心 / 页签名」跟着它；缺省 = 不报。 */
  onTabChange?: (tab: AccountTab) => void
  /** 概览「退出登录」交给外壳退，外壳才不把自己退出说成「登录已结束」（#1098）；缺省 = 直接让主进程退出。 */
  onLogout?: () => Promise<void>
  /** 概览退出登录确认框里另起一段说的话（有工具正在装、卸时，#1097）；缺省 = 只说「已配置的工具将保留。」。 */
  logoutNote?: string
  /** 外壳说的「现在显示的是不是这一页」；缺省 = 只按页签算（旧行为）。 */
  active?: boolean
}) {
  const pageRef = useRef<HTMLElement>(null)
  const tabChange = useRef(onTabChange)
  const currentLogin = useContext(AccountOperationContext)
  useLayoutEffect(() => { tabChange.current = onTabChange }, [onTabChange])
  const [tab, setTab] = useState<AccountTab>(resolveAccountLanding(initialTab).tab)
  // 「我的订单」按哪个订单号打开：外面付款回跳（paymentReturn）和充值页的「查看我的订单」
  // 共用一个递增编号，同一个订单号再点一次也会重新查。
  const [orderRequest, setOrderRequest] = useState(paymentReturn)
  useEffect(() => {
    if (paymentReturn) setOrderRequest((current) => ({ sequence: (current?.sequence ?? 0) + 1, order: paymentReturn.order }))
  }, [paymentReturn?.sequence])
  // 页签里的某一节（「我的订单」「登录设备」…）：切到它所在的页签，再翻到那一节。
  function openLanding(landing: AccountLanding) {
    const resolved = resolveAccountLanding(landing)
    if (resolved.anchor) requestRowFocus('account', resolved.anchor)
    setTab(resolved.tab)
  }
  function openOrders(order: string | null) {
    setOrderRequest((current) => ({ sequence: (current?.sequence ?? 0) + 1, order }))
    openLanding('orders')
  }
  const { store: balanceStore, snapshot: balanceState } = useSharedAccountBalance()
  // 外壳和首页同源的那几样数（还能用几天、能扣的订阅、近 7 天花费）：外面没套时概览不写这几行。
  // 直接读外壳算好的那份，不经外壳一层层传进来：外壳不再跟着余额刷新重画（R8）。
  const summary = useAccountMoney()?.accountSummary
  const [visited, setVisited] = useState<AccountTab[]>([tab])
  useEffect(() => {
    setVisited((values) => (values.includes(tab) ? values : [...values, tab]))
  }, [tab])
  useEffect(() => {
    if (initialTab) setTab(resolveAccountLanding(initialTab).tab)
  }, [initialTab, tabRequest])
  const loadSession = useCallback(async () => {
    const session = await api.getAccountSession()
    return session.authenticated ? session : null
  }, [api])
  const sessionRead = useAccountRead(loadSession)
  // 外壳手上的登录状态跟着主进程的广播走；页面自己这份只在挂上、点刷新、改了东西时读。页面去过
  // 就只藏不卸。页面读到过一次「没登录」，外壳
  // 后来登上了，页面还停在「登录后查看个人中心」，点「登录账号」再登几次都回不来（0.2.19 的
  // Windows 真机上底栏同时写着「已登录」）。外壳说登着就按外壳的摆。
  const shellSession = accountSession?.authenticated ? accountSession : null
  const session = sessionRead.data ?? shellSession
  const readSignedOut = !sessionRead.loading && !sessionRead.error && !sessionRead.data
  const signedOut = readSignedOut && !shellSession
  const signedIn = Boolean(session)
  // 两边说法对不上，总有一边过时了：请外壳再问一次主进程。真没登录，外壳退回欢迎页，在那里登录
  // 整页重来；其实登着，外壳换上新的一份，下面那段让页面跟着重读。一次分歧只问一次，两边说法
  // 一致了（页面读到了登录，或外壳也说没登录）才算翻篇，免得两边来回问。
  const shellRecheckAsked = useRef(false)
  useEffect(() => {
    if (currentLogin?.() === false) return
    if (sessionRead.data || !shellSession) { shellRecheckAsked.current = false; return }
    if (!readSignedOut || shellRecheckAsked.current) return
    shellRecheckAsked.current = true
    onAccountChanged?.()
  }, [readSignedOut, sessionRead.data, shellSession])
  const shellSessionSeen = useRef(accountSession)
  const latestAccountSession = useRef(accountSession)
  useLayoutEffect(() => { latestAccountSession.current = accountSession }, [accountSession])
  useEffect(() => {
    if (shellSessionSeen.current === accountSession) return
    shellSessionSeen.current = accountSession
    if (accountSession && !accountSession.authenticated) {
      sessionRead.setData(null)
      detailsRequest.invalidate()
      return
    }
    if (readSignedOut && shellSession) void sessionRead.reload()
  }, [accountSession])
  const detailsScope = session && shouldReloadSignedInAccount(accountSession) ? `${accountOrigin(session)}:${session.account?.userId ?? ''}` : ''
  // 已经读到过的资料、余额：刷新或改了东西以后再读没读到，手上这份留着，只在要它的那页顶上
  // 说一声（同改版前）。换了账号不沿用。
  const keptDetails = useRef<{
    scope: string
    profile: Profile | null
    balance: Balance | null
    affiliate: { profile: Profile; readAt: number } | null
  } | null>(null)
  // 和 useResource 一样只认最后发出去的那次：先发后到的旧结果上不了屏，也不能顶掉留着的那份。
  const detailsRequest = useLatestRequest()
  const loadDetails = useCallback(async () => {
    if (currentLogin?.() === false || !detailsScope || !shouldReloadSignedInAccount(latestAccountSession.current)) return null
    const request = detailsRequest.begin()
    const [profile, balance] = await Promise.allSettled([
      api.getAccountProfile(),
      balanceStore ? balanceStore.refresh('foreground').then(() => {
        const state = balanceStore.getSnapshot()
        if (!state.balance) throw new Error(state.error || '余额获取失败，请稍后重试。')
        return state.balance
      }) : api.getAccountBalance(),
    ])
    const kept = keptDetails.current?.scope === detailsScope ? keptDetails.current : null
    // 历史账号的资料和返利分两次读取。资料可用不代表返利为零，旧返利也不能覆盖最新用户名等资料。
    const affiliate = profile.status === 'fulfilled' && !profile.value.affiliateUnavailable
      ? { profile: profile.value, readAt: Date.now() } : kept?.affiliate ?? null
    const next = {
      affiliate,
      profile: profile.status === 'fulfilled' ? profile.value : kept?.profile ?? null,
      profileFailure: profile.status === 'rejected' ? failureWithDetail(profile.reason) : null,
      balance: balance.status === 'fulfilled' ? balance.value : kept?.balance ?? null,
      balanceFailure: balance.status === 'rejected' ? failureWithDetail(balance.reason) : null,
    }
    if (request() && currentLogin?.() !== false) {
      keptDetails.current = { scope: detailsScope, profile: next.profile, balance: next.balance, affiliate }
    }
    return next
  }, [api, balanceStore, detailsScope, currentLogin])
  const details = useAccountRead(loadDetails)
  const profile = details.data?.profile ?? null
  const balance = balanceStore && balanceState.balance ? balanceState.balance : details.data?.balance ?? null
  const detailsSettled = Boolean(details.data) || (!details.loading && Boolean(details.error))
  const site = session ? resolveRelaySite(accountSiteId(session)) : null
  const origin = session ? accountOrigin(session) : ''
  const accountId = session?.account?.userId ?? profile?.userId ?? 0
  const availableTabs = session ? accountTabs.filter((item) => visibleAccountTab(item.value, session)) : []
  const activeTab = availableTabs.some((item) => item.value === tab) ? tab : 'overview'
  useEffect(() => { tabChange.current?.(activeTab) }, [activeTab])
  // 页头「刷新」只重读点的时候停着的那一页；别的页签等切过去再说。
  const [refreshRequest, setRefreshRequest] = useState<{ tab: AccountTab; sequence: number }>({ tab: 'overview', sequence: 0 })
  // 「账号安全」里让设备下线以后，账号概览那张卡上的台数跟着重读。
  const [devicesChanged, setDevicesChanged] = useState(0)
  const refreshOf = (panel: AccountTab) => refreshRequest.tab === panel ? refreshRequest.sequence : 0
  // 「编辑资料」是页头铅笔打开的弹窗，不是页面上的一行：顶部搜索落到它时直接打开。
  const [profileOpen, setProfileOpen] = useState(false)
  // 「调用明细 | 异步任务」切到哪一段：顶部搜索落到「异步任务」时先切过去，那一节才露得出来。
  const [usageView, setUsageView] = useState<UsageView>('calls')
  // 充值页开着的支付窗口对应的订单：「我的订单」里那一行写「支付窗口开着」。
  const [openTradeNo, setOpenTradeNo] = useState<string | null>(null)
  useRowFocus('account', pageRef, true, (anchor) => {
    if (anchor === 'tasks') setUsageView('tasks')
    if (anchor === 'prices') setUsageView('prices')
    if (anchor !== accountProfileAnchor) return anchor
    setProfileOpen(true)
    return null
  })
  const reloadAccount = () => {
    if (currentLogin?.() === false) return
    void balanceStore?.refresh('manual')
    void sessionRead.reload()
    void details.reload()
    onAccountChanged?.()
  }
  const changed = () => {
    if (currentLogin?.() === false || !shouldReloadSignedInAccount(latestAccountSession.current)) return
    weekSpendFor(api).invalidate()
    void balanceStore?.refresh('mutation')
    void sessionRead.refresh()
    void details.refresh()
    onAccountChanged?.()
  }
  function refreshAll() {
    if (activeTab === 'overview' || activeTab === 'usage') weekSpendFor(api).invalidate()
    reloadAccount()
    setRefreshRequest((current) => ({ tab: activeTab, sequence: current.sequence + 1 }))
  }
  function panelContent(panel: AccountTab) {
    if (!session) return null
    const needs = accountTabNeeds(panel)
    if ((needs.profile && !profile) || (needs.balance && !balance)) {
      const failure = (needs.profile && !profile ? details.data?.profileFailure : null)
        ?? (needs.balance && !balance ? details.data?.balanceFailure : null)
        ?? (details.error ? { message: details.error, detail: details.detail || undefined } : null)
      return failure && !details.loading
        ? <AccountReadFailure failure={failure} onRetry={reloadAccount} onOpenHelp={onOpenHelp} />
        : <AccountPanelSkeleton tab={panel} />
    }
    const stale = details.loading ? null : (needs.profile ? details.data?.profileFailure : null)
      ?? (needs.balance ? details.data?.balanceFailure : null)
    return (
      <>
        {stale && (
          <ResultNotice error={stale.message} detail={stale.detail} retry={{ label: '重新加载', onClick: reloadAccount }} />
        )}
        {panelBody(panel)}
      </>
    )
  }
  function panelBody(panel: AccountTab) {
    if (!session) return null
    const refresh = refreshOf(panel)
    switch (panel) {
      case 'overview':
        return profile && balance && (
          <AccountOverview
            api={api}
            profile={profile}
            balance={balance}
            session={session}
            summary={summary}
            refreshRequest={refresh}
            devicesChanged={devicesChanged}
            onNavigate={openLanding}
            onSwitchAccount={onSwitchAccount}
            onLogout={onLogout}
            logoutNote={logoutNote}
            active={(active ?? true) && activeTab === 'overview'}
            changed={changed}
          />
        )
      case 'usage':
        // 用量看板、调用明细、异步任务并成一页（v4 第 07 批）：看板在上，明细和任务两段切换。
        return balance && (
          <AccountUsagePage
            api={api}
            balance={balance}
            siteId={accountSiteId(session)}
            username={session.account?.username}
            accountScope={`${origin}:${accountId}`}
            dashboardScope={session.authenticated && active !== false && activeTab === 'usage' ? accountScope(session) : null}
            dashboard={visibleAccountTab('dashboard', session)}
            trends={accountSupports(session, 'supportsDashboardTrends')}
            calls={accountSupports(session, 'supportsUsage')}
            tasks={visibleAccountTab('tasks', session)}
            prices={accountSupports(session, 'supportsPriceList')}
            view={usageView}
            onViewChange={setUsageView}
            refreshRequest={refresh}
          />
        )
      case 'keys':
        return balance && site && (
          <AccountKeys
            api={api}
            balance={balance}
            providerBaseUrls={site.providerBaseUrls}
            siteId={accountSiteId(session)}
            username={session.account?.username}
            keyTools={keyTools}
            onRewriteKey={onRewriteKey}
            onConfigureTool={onConfigureTool}
            onToolConfigSaved={onToolConfigSaved}
            toolConfigConfirmed={toolConfigConfirmed}
            onRequestApp={onRequestApp}
            refreshRequest={refresh}
          />
        )
      case 'recharge':
        // 「我的订单」在充值订阅最下面（v4）。
        return (
          <>
            <AccountRecharge
              api={api}
              balance={balance}
              session={session}
              summary={summary}
              changed={changed}
              refresh={reloadAccount}
              refreshRequest={refresh}
              subscriptionActivated={onSubscriptionActivated}
              subscriptionApplication={subscriptionApplication ? { ...subscriptionApplication,
                switched: subscriptionApplication.switched.map(keyToolName), current: subscriptionApplication.current.map(keyToolName),
              } : null}
              subscriptionPurchased={onSubscriptionPurchased}
              openOrders={openOrders}
              openHelp={onOpenHelp}
              openHealth={onOpenHealth}
              onPaymentChange={setOpenTradeNo}
              presetAmount={rechargeAmount}
              presetRequest={tabRequest}
              shown={(active ?? true) && activeTab === 'recharge'}
            />
            {visibleAccountTab('orders', session) && (
              <AccountOrders
                api={api}
                paymentReturn={orderRequest}
                refreshRequest={refresh}
                openTradeNo={openTradeNo}
                multiplierAccount={accountSiteId(session) === 'solov-api'}
                invoicePortal={Boolean(site?.invoicePortalUrl)}
              />
            )}
          </>
        )
      case 'security':
        return (
          <AccountSecurity
            api={api}
            session={session}
            refreshRequest={refresh}
            onChanged={changed}
            onLoggedOut={onAccountChanged}
            onDevicesChanged={() => {
              setDevicesChanged((value) => value + 1)
              changed()
            }}
            onOpenKeys={visibleAccountTab('keys', session) ? () => setTab('keys') : undefined}
          />
        )
      case 'invite': {
        const affiliate = details.data?.affiliate
        const unavailable = Boolean(profile?.affiliateUnavailable || details.data?.profileFailure)
        return profile && balance && site && (
          <>
            {unavailable && (
              <Notice
                tone="warn"
                title="邀请返利暂时无法获取"
                body={affiliate ? `以下为上次读取的记录（${displayDate(affiliate.readAt)}），请刷新后再转入余额。` : '请稍后重新读取邀请人数和返利。'}
                actions={<Button size="sm" icon={RefreshCw} loading={details.loading} onClick={() => void details.reload()} testId="account-invite-retry">重试</Button>}
              />
            )}
            {affiliate && <AccountInvite
              api={api}
              profile={affiliate.profile}
              unavailable={unavailable}
              balance={balance}
              changed={changed}
              inviteBaseUrl={site.websiteUrl}
              wholeOnly={accountSiteId(session) === 'solov-api'}
            />}
          </>
        )
      }
    }
  }
  const source = session ? accountSources[accountSiteId(session)].label : ''
  const shownName = profile?.displayName || profile?.username || session?.account?.username || ''
  const backCopy = accountBackCopy(backLabel)
  return (
    <section
      ref={pageRef}
      className="v2-page v2-business-account"
      data-page-id="account"
      data-testid="page-account"
    >
      <button
        type="button"
        className="v2-acct-back"
        aria-label={backCopy.ariaLabel}
        title={backCopy.label}
        onClick={onBack}
        disabled={!onBack}
        data-testid="account-back"
      >
        <ChevronLeft size={14} strokeWidth={2.2} aria-hidden="true" />{backCopy.label}
      </button>
      <header className="v2-acct-hero">
        {signedIn && (
          <LocalAvatar
            identity={accountId ? { origin, userId: accountId } : null}
            name={shownName || '星'}
            size={48}
            testId="account-profile-avatar"
          />
        )}
        <div className="v2-acct-hero-copy">
          <div className="v2-acct-hero-name">
            {!signedIn ? <h1>个人中心</h1> : shownName ? <h1>{shownName}</h1> : <PlaceholderBar width="8em" />}
            {signedIn && (
              <Button
                variant="ghost"
                size="sm"
                icon={Pencil}
                aria-label="编辑资料"
                title="编辑资料"
                disabled={!profile}
                onClick={() => setProfileOpen(true)}
                testId="account-profile-edit"
              />
            )}
          </div>
          {signedIn && (
            <p>{detailsSettled ? accountHeadLead(profile, source) : <PlaceholderBar width="16em" testId="account-lead-loading" />}</p>
          )}
        </div>
        {signedIn && (
          <Button
            variant="ghost"
            icon={RefreshCw}
            aria-label="刷新"
            title="刷新"
            loading={sessionRead.loading || details.loading}
            onClick={refreshAll}
            testId="account-refresh"
          />
        )}
      </header>
      {signedOut ? (
        <Empty
          icon={UserRound}
          title="登录后查看个人中心"
          description="已写入工具的配置将继续保留。"
          action={
            <Button variant="primary" icon={UserRound} onClick={() => onLogin?.()}>
              登录账号
            </Button>
          }
        />
      ) : !session ? (
        sessionRead.error ? (
          <AccountReadFailure
            failure={{ message: sessionRead.error, detail: sessionRead.detail || undefined }}
            onRetry={reloadAccount}
            onOpenHelp={onOpenHelp}
          />
        ) : (
          <AccountPanelSkeleton tab={activeTab} />
        )
      ) : (
        <>
          <AccountTabBar
            tabs={availableTabs.map((item) => item.value)}
            value={activeTab}
            onChange={setTab}
          />
          <div className="v2-business-account-panels">
            {[...new Set([...visited, activeTab])].filter((panel) => visibleAccountTab(panel, session)).map((panel) => (
              <div
                className="v2-business-account-panel"
                role="tabpanel"
                id={`v2-account-panel-${panel}`}
                aria-labelledby={`v2-account-tab-${panel}`}
                key={`${origin}:${accountId}-${panel}`}
                hidden={panel !== activeTab}
              >
                {panelContent(panel)}
              </div>
            ))}
          </div>
        </>
      )}
      {profileOpen && profile && session && (
        <AccountProfileDialog
          key={detailsScope}
          api={api}
          profile={profile}
          identity={{ origin, userId: profile.userId }}
          editable={accountSupports(session, 'supportsProfileUpdate')}
          onClose={() => setProfileOpen(false)}
          onSaved={changed}
        />
      )}
    </section>
  )
}
// 分组不多时摆成分段（v4），多了或选中的那个已不可用时用下拉，免得一排挤不下、也好标「已不可用」。
const keyGroupSegmentLimit = 4
const keyExpiryChoices: ReadonlyArray<{ value: KeyExpiryChoice; label: string }> = [
  { value: 'never', label: '永不过期' },
  { value: '30', label: '30 天' },
  { value: '90', label: '90 天' },
  { value: 'custom', label: '自定日期' },
]
const keyQuotaChoices = [
  { value: 'unlimited', label: '不限额度' },
  { value: 'limited', label: '限额' },
]
// 「配置到工具」下拉里的工具：外壳没给（keyTools）时只列名字，装没装不知道就不拦。
function defaultKeyTools(): KeyToolTarget[] {
  return tools.flatMap((tool) => tool.kind === 'cli' && isProvider(tool.id)
    ? [{ provider: tool.id, name: tool.name, installed: null, official: false }]
    : [])
}
function isKeyExpiryChoice(value: string): value is KeyExpiryChoice {
  return value === 'keep' || keyExpiryChoices.some((choice) => choice.value === value)
}
function AccountKeys({
  api,
  balance,
  providerBaseUrls,
  siteId,
  username,
  keyTools,
  onRewriteKey,
  onConfigureTool,
  onToolConfigSaved,
  toolConfigConfirmed,
  onRequestApp,
  refreshRequest,
}: {
  api: V2Bridge
  balance: Balance
  providerBaseUrls: Record<Provider, string>
  siteId: AccountSiteId
  /** 当前账号的用户名，「每个工具的额度上限」靠它认星芒新签的「用户名-分组」那几把。 */
  username?: string
  keyTools?: readonly KeyToolTarget[]
  onRewriteKey?: BusinessActions['onRewriteKey']
  onConfigureTool?: (provider: Provider) => void
  onToolConfigSaved?: () => void
  toolConfigConfirmed?: ToolConfigConfirmation | null
  onRequestApp?: () => void
  refreshRequest?: number
}) {
  const [page, setPage] = useState(1)
  const [query, setQuery] = useState('')
  // 搜索交给主进程翻完整张列表去筛（#495），以前只筛当前这 20 条，目标在第二页就
  // 显示「没有」。停手 300 毫秒再搜，免得每敲一个字都把整张列表翻一遍；换了搜索词
  // 从第一页看起。
  const [keyword, setKeyword] = useState('')
  useEffect(() => {
    const next = query.trim()
    if (next === keyword) return
    const timer = window.setTimeout(() => {
      setKeyword(next)
      setPage(1)
    }, next ? 300 : 0)
    return () => window.clearTimeout(timer)
  }, [query, keyword])
  const load = useCallback(
    async () => ({
      page: await api.getAccountKeys(keyword ? { page, pageSize: 20, keyword } : { page, pageSize: 20 }),
    }),
    [api, page, keyword],
  )
  const resource = useResource(load)
  useRefreshRequest(refreshRequest, () => void resource.reload())
  // 列表和上面「每个工具的额度上限」读的是同一批密钥，各读各的：一边写过，另一边跟着重读，
  // 免得一处显示刚设的上限、另一处还是旧的（F01）。
  const [keysWritten, setKeysWritten] = useState(0)
  const reloadAfterWrite = () => {
    if (!operation.current()) return
    setKeysWritten((count) => count + 1)
    return resource.reload()
  }
  // 保存前要先读一次这把密钥现在的样子；读的这会儿换了账号（这一页会整个换掉），旧的编辑不再发出去。
  const keyEdit = useLatestRequest()
  const operation = useOperation()
  // 「配置到工具」写的是工具的配置文件，没权限时说「写不进配置文件」（已知29）。
  const configureFailureTarget = operation.failed === 'configure' ? 'config' : undefined
  const keyTotal = resource.data?.page.total
  useEffect(() => {
    if (keyTotal === undefined) return
    const fallback = overflowedPage(page, keyTotal)
    if (fallback !== null) setPage(fallback)
  }, [keyTotal, page])
  const [editing, setEditing] = useState<AccountKey | 'new' | null>(null)
  // 新建成功后弹窗不关，原地说「已创建」，并告诉用户怎么让工具用它（v4）。
  const [created, setCreated] = useState('')
  const [name, setName] = useState('')
  // 拼音输入法正在拼的那几个字母不算数：开拼时记下名称原来是什么，选完字再按字节收一次。
  const nameCompositionBase = useRef<string | null>(null)
  const [group, setGroup] = useState('')
  const [groups, setGroups] = useState<Awaited<ReturnType<V2Bridge['getAccountUsableGroups']>>>([])
  const [groupsLoading, setGroupsLoading] = useState(false)
  const [groupsError, setGroupsError] = useState('')
  const groupsRequest = useLatestRequest()
  const groupsPending = useRef<{ request: () => boolean; promise: Promise<void> } | null>(null)
  const groupsRequestedAt = useRef(0)
  const [quota, setQuota] = useState('10')
  const [unlimited, setUnlimited] = useState(false)
  // 编辑已有密钥时，「额度」那两格动过没有：没动就照这把密钥保存那一刻的额度写回去（F01）。
  const [quotaEdited, setQuotaEdited] = useState(false)
  const [expiry, setExpiry] = useState<KeyExpiryChoice>('never')
  const [customExpiry, setCustomExpiry] = useState('')
  const [removing, setRemoving] = useState<AccountKey | null>(null)
  // 撤销了工具在用的 Key、自动换新却没成：记下是哪个工具，好给一颗「重新更换」。
  // skipped = 这个工具的配置不归自动流程管（手填、来源没确认等），再换一次也还是跳过，
  // 要给的是「前往配置」（#478）。
  const [replaceFailed, setReplaceFailed] = useState<{ provider: Provider; skipped: boolean; limit?: string } | null>(null)
  // 点「前往配置」只是打开了设置窗口，用户可能取消，也可能保存失败，工具手里还是那把撤销掉的
  // Key。所以警告要等那个工具的设置真的保存、并读回之后才收起（#546）。只认点开之后
  // 新来的信号，之前留下的那次不算。
  const confirmedSequence = useRef(toolConfigConfirmed?.sequence ?? 0)
  useEffect(() => {
    if (!toolConfigConfirmed || toolConfigConfirmed.sequence === confirmedSequence.current) return
    confirmedSequence.current = toolConfigConfirmed.sequence
    setReplaceFailed((current) => current?.provider === toolConfigConfirmed.provider ? null : current)
  }, [toolConfigConfirmed])
  // 行内显示的完整密钥：只留一把，翻页、搜索、重读列表就收起，不在页面上多留。
  const [revealed, setRevealed] = useState<{ id: number; key: string } | null>(null)
  const revealing = useRef<number | null>(null)
  useEffect(() => setRevealed(null), [page, keyword, resource.data])
  const [selected, setSelected] = useState<{ key: AccountKey; provider: Provider } | null>(null)
  const [models, setModels] = useState<string[]>([])
  const [model, setModel] = useState('')
  // 这把密钥的模型读完了没有：读完是空的要说一句，读的时候也要说一句，不然只看到一个灰着的空下拉框（#1104 第 2 条）。
  const [modelsLoaded, setModelsLoaded] = useState(false)
  const modelRequest = useLatestRequest()
  const toolTargets = keyTools ?? defaultKeyTools()
  useEffect(() => groupsRequest.invalidate, [api, siteId])
  const refreshGroups = (force = false): Promise<void> => {
    if (operation.busy === 'save-key') return Promise.resolve()
    if (groupsPending.current?.request()) return groupsPending.current.promise
    // Pointer and focus are two events from one opening gesture. Share their
    // request instead of issuing two authenticated requests to the server.
    if (!force && Date.now() - groupsRequestedAt.current < 500) return Promise.resolve()
    groupsRequestedAt.current = Date.now()
    const request = groupsRequest.begin()
    setGroupsLoading(true)
    setGroupsError('')
    const promise = (async () => {
      try {
        const latest = await api.getAccountUsableGroups()
        if (!request()) return
        setGroups(latest)
        // Keep a user's selection during refresh. If it was removed, require
        // another explicit choice instead of silently changing the billed group.
        setGroup((selected) => selected || latest[0]?.name || '')
      } catch (cause) {
        // 这条错误是保存密钥的硬门槛（下方 save 直接拿 groupsError 拦截），压成一句
        // 固定话术会让「登录过期」「请求太频繁」「账号被封禁」三种完全不同的处境看起来
        // 都只是「刷新一下」，用户只能反复点刷新。过 errorMessage 拿到按原因分的文案，
        // 同时沿用它的脱敏（I13：主进程的错误里可能带绝对路径）。
        if (request()) {
          setGroupsError(errorMessage(cause, '分组读取失败，请刷新后重试。'))
        }
      } finally {
        if (request()) setGroupsLoading(false)
        if (groupsPending.current?.request === request) groupsPending.current = null
      }
    })()
    groupsPending.current = { request, promise }
    return promise
  }
  const refreshGroupsRef = useRef(refreshGroups)
  refreshGroupsRef.current = refreshGroups
  useEffect(() => {
    if (!editing || created) return
    const refreshVisible = () => {
      if (document.visibilityState === 'visible') void refreshGroupsRef.current()
    }
    window.addEventListener('focus', refreshVisible)
    document.addEventListener('visibilitychange', refreshVisible)
    const interval = window.setInterval(refreshVisible, 30_000)
    return () => {
      window.removeEventListener('focus', refreshVisible)
      document.removeEventListener('visibilitychange', refreshVisible)
      window.clearInterval(interval)
    }
  }, [editing, created])
  const closeEditor = () => {
    groupsRequest.invalidate()
    setEditing(null)
    setCreated('')
  }
  const edit = (key: AccountKey | 'new') => {
    setEditing(key)
    setCreated('')
    setName(key === 'new' ? '' : key.name)
    nameCompositionBase.current = null
    setGroup(key === 'new' ? '' : key.group)
    setGroups([])
    setUnlimited(key !== 'new' && key.unlimitedQuota)
    setQuota(
      key === 'new' ? '10' : String(key.remainQuota / balance.quotaPerUnit),
    )
    setQuotaEdited(false)
    setExpiry(key === 'new' ? 'never' : 'keep')
    setCustomExpiry(key === 'new' ? '' : toDateTimeLocalValue(key.expiredAt))
    operation.clear()
    void refreshGroups(true)
  }
  // 星芒账号的名称站点按字节数限 50，中文最多 16 个字（ZW-1）：多打的打不进去，跟英文打满 50 个字母一样。
  // 历史账号那边的上限照旧，只靠输入框的 maxLength。
  function changeName(input: HTMLInputElement, previous: string) {
    const limited = siteId === 'solov-api' ? null : limitKeyNameEdit(previous, input.value)
    if (!limited) {
      setName(input.value)
      return
    }
    // 当场把截过的名字写回框里再放光标：React 随后核对时框里已经是这个值，不会再写一遍把光标甩到最后。
    // 以前等下一帧才挪，那一帧可能落在客户紧接着按 Home、→ 之后，把光标又拽回刚才那里。
    input.value = limited.value
    input.setSelectionRange(limited.caret, limited.caret)
    setName(limited.value)
  }
  const selectedGroupAvailable = groups.some((entry) => entry.name === group)
  const groupDescription = groups.find((entry) => entry.name === group)?.description?.trim()
  const save = () =>
    void operation.execute(
      'save-key',
      async () => {
        if (groupsLoading || groupsError || groupsPending.current?.request()) throw new Error('请先获取最新的可用分组。')
        if (!name.trim()) throw new Error('请给密钥起个名字')
        if (!group.trim() || !selectedGroupAvailable)
          throw new Error('当前没有可用分组，暂时无法保存密钥。')
        if (editing && editing !== 'new') {
          const changes = keyEditChanges(
            { name: name.trim(), group, quotaEdited, unlimited, quota, expiry, customExpiry },
            editing,
            { quotaPerUnit: balance.quotaPerUnit, siteId, now: Date.now() },
          )
          // 列表是打开这页时读的，上面「每个工具的额度上限」、别的设备都可能刚改过这把。没改的几项照它
          // 现在的样子写回去，不拿编辑框打开那一刻的旧数整条盖上去（F01）。整张列表翻完都没有这把，
          // 就照框里的发，后台自己会说找不到。
          const live = keyEdit.capture()
          const latest = await findAccountKeyById((query) => {
            if (!operation.current() || !live()) throw new Error('账号或编辑内容已变化，请重新确认。')
            return api.getAccountKeys(query)
          }, editing.id)
          if (!operation.current() || !live()) return null
          const input = keyEditUpdate(editing.id, changes, latest ?? editing)
          await api.updateAccountKey(input)
          if (!operation.current()) return null
          closeEditor()
          await reloadAfterWrite()
          return input.name
        }
        const amount = Number(quota)
        if (!unlimited && !(amount > 0)) throw new Error('请填写大于 0 的可用额度')
        const input = {
          name: name.trim(),
          group,
          remainQuota: accountKeyQuota(amount, balance.quotaPerUnit, siteId, unlimited),
          unlimitedQuota: unlimited,
          expiredTime: keyExpiredTime(expiry, { custom: customExpiry, current: -1, now: Date.now() }),
        }
        await api.createAccountKey(input)
        if (!operation.current()) return null
        groupsRequest.invalidate()
        setCreated(input.name)
        await reloadAfterWrite()
        return input.name
      },
      (saved) => saved && editing && editing !== 'new' ? `已保存「${saved}」` : '',
    )
  // 限制相关的两句要说清楚，再次更换前让客户知道期限会怎样变。
  const replaceKey = async (provider: Provider, confirmExpiredReplacement?: true): Promise<boolean> => {
    if (!operation.current()) return false
    let skipped = false
    let limit: string | undefined
    const replaced = await onRewriteKey?.(provider, confirmExpiredReplacement).catch((error: unknown) => {
      skipped = error instanceof KeyRewriteSkippedError
      if (error instanceof Error) {
        limit = [inheritedKeyExpiredMessage, managedKeyQuotaExhaustedMessage].find(message => error.message.includes(message))
      }
      return false
    }) ?? false
    if (!operation.current()) return false
    setReplaceFailed(replaced ? null : { provider, skipped, limit })
    return replaced
  }
  const retryReplaceKey = (provider: Provider) =>
    operation.execute(
      'replace',
      async () => {
        const confirmed = replaceFailed?.provider === provider && replaceFailed.limit === inheritedKeyExpiredMessage
        if (!(await replaceKey(provider, confirmed ? true : undefined))) {
          throw new Error(replaceFailed?.limit ?? `${keyToolName(provider)} 仍未更换为新密钥，请检查网络后重试。`)
        }
        await reloadAfterWrite()
      },
      `${keyToolName(provider)} 已更换为新密钥`,
    )
  // 一页可能好几把都停着：记下点的是哪一把，转圈只转那一颗。
  const enabling = useRef<number | null>(null)
  function enableKey(key: AccountKey) {
    enabling.current = key.id
    void operation.execute(
      'enable',
      async () => {
        await api.enableAccountKey(key.id)
        await reloadAfterWrite()
      },
      `已启用「${key.name}」`,
    )
  }
  function copyKey(key: AccountKey) {
    return operation.execute('copy', () => api.copyAccountKey(key.id), `已复制「${key.name}」的密钥，1 分钟后从剪贴板清除`)
  }
  function toggleReveal(key: AccountKey) {
    if (revealed?.id === key.id) {
      setRevealed(null)
      return
    }
    revealing.current = key.id
    void operation.execute('reveal', async () => {
      const value = await api.revealAccountKey(key.id)
      if (operation.current()) setRevealed({ id: key.id, key: value })
    }, '')
  }
  function configureTo(key: AccountKey, provider: Provider) {
    setSelected({ key, provider })
    setModels([])
    setModel('')
    setModelsLoaded(false)
    const requestId = modelRequest.begin()
    void operation.execute(
      'models',
      async () => {
        const values = await api.listAccountKeyModels(key.id)
        if (!operation.current() || !requestId()) return
        setModels(values)
        setModel(values[0] ?? '')
        setModelsLoaded(true)
      },
      '',
    )
  }
  function closeConfigure() {
    modelRequest.invalidate()
    setSelected(null)
  }
  const list = resource.data?.page.keys ?? []
  const now = new Date()
  const editingKey = editing && editing !== 'new' ? editing : null
  const groupControl = groups.length > 0 && groups.length <= keyGroupSegmentLimit && (!group || selectedGroupAvailable) ? (
    // 读分组的时机和下拉一样：点到或焦点进来就重读一次（同下面 Select 的 onFocus / onPointerDown）。
    <div className="v2-acct-field" onFocus={() => void refreshGroups()} onPointerDown={() => void refreshGroups()}>
      <span className="v2-acct-field-label">分组</span>
      <Segment
        label="密钥分组"
        options={groups.map((entry) => ({ value: entry.name, label: entry.name, disabled: operation.busy === 'save-key' }))}
        value={group}
        onChange={setGroup}
        testId="account-key-group-choices"
      />
      <small className="v2-acct-field-hint">{groupDescription || '分组决定该密钥可用的模型及计价方式；如不确定，请保留默认选择。'}</small>
    </div>
  ) : (
    <Select
      label="分组"
      testId="account-key-group"
      aria-label="密钥分组"
      disabled={!groups.length || operation.busy === 'save-key'}
      aria-busy={groupsLoading}
      onFocus={() => void refreshGroups()}
      onPointerDown={() => void refreshGroups()}
      onKeyDown={(event) => {
        if (['ArrowDown', 'ArrowUp', 'Enter', ' ', 'F4'].includes(event.key)) void refreshGroups()
      }}
      options={
        [
          ...(!group ? [{ value: '', label: groupsLoading ? '正在读取分组…' : '暂无可用分组', disabled: true }]
            : !selectedGroupAvailable ? [{ value: group, label: `${group}（${groupsLoading ? '确认中' : '已不可用'}）`, disabled: true }] : []),
          ...groups.map((value) => ({
            value: value.name,
            label: value.name,
          })),
        ]
      }
      value={group}
      hint={groupDescription || '分组决定该密钥可用的模型及计价方式；如不确定，请保留默认选择。'}
      onChange={(event) => setGroup(event.target.value)}
    />
  )
  return (
    <>
      {/* 工具用的密钥在首页配置工具时会自动准备好，新手不该从这页手动建一把
          （新手引导梳理 9-25 第 5 条）。v4 收成最上面一行小字。 */}
      <div className="v2-acct-keys-top">
        <p className="v2-acct-muted" data-testid="account-keys-auto-hint">登录后将自动为各工具配置密钥，通常无需手动操作。</p>
        <SearchInput
          value={query}
          onChange={setQuery}
          placeholder="搜索密钥或分组"
          testId="keys-search"
        />
        <Button
          variant="primary"
          size="sm"
          icon={Plus}
          onClick={() => edit('new')}
          testId="account-key-add"
        >
          新建密钥
        </Button>
      </div>
      <ToolKeyLimits
        api={api}
        balance={balance}
        siteId={siteId}
        username={username}
        refreshRequest={refreshRequest}
        keysWritten={keysWritten}
        onSaved={() => void resource.reload()}
      />
      <ResultNotice {...operation} target={configureFailureTarget} />
      {replaceFailed && onRewriteKey && (replaceFailed.skipped ? (
        <Notice
          tone="warn"
          title={`${keyToolName(replaceFailed.provider)} 仍在使用已撤销的密钥`}
          body={`${keyToolName(replaceFailed.provider)} 的配置并非由当前账号自动写入，本次未作修改，当前将无法连接。${onConfigureTool ? '请点击「前往配置」改用当前账号。' : '请在首页打开其设置并改用当前账号。'}`}
          testId="account-key-replace-skipped"
          actions={onConfigureTool && (
            <Button
              size="sm"
              icon={KeyRound}
              testId="account-key-replace-configure"
              onClick={() => onConfigureTool(replaceFailed.provider)}
            >
              前往配置
            </Button>
          )}
        />
      ) : (
        <Notice
          tone="warn"
          title={`${keyToolName(replaceFailed.provider)} 暂时无法使用`}
          body={replaceFailed.limit ?? `已撤销的密钥正被 ${keyToolName(replaceFailed.provider)} 使用，新密钥未能更换。请点击「重新更换」。`}
          testId="account-key-replace-failed"
          actions={
            <Button
              size="sm"
              icon={KeyRound}
              loading={operation.busy === 'replace'}
              disabled={Boolean(operation.busy)}
              testId="account-key-replace-retry"
              onClick={() => void retryReplaceKey(replaceFailed.provider)}
            >
              {replaceFailed.limit === inheritedKeyExpiredMessage ? '确认更换为无期限密钥' : '重新更换'}
            </Button>
          }
        />
      ))}
      <Card padding="none">
        <ListState
          page="keys"
          noun="密钥"
          loading={resource.loading}
          error={resource.error}
          count={list.length}
          query={query}
          filtered={Boolean(query)}
          retry={() => void resource.reload()}
          clear={() => setQuery('')}
          emptyTitle="暂无密钥"
          emptyDescription="请新建密钥，或在工具配置弹窗的「密钥」列表中选择「自动准备」。"
          searchTitle="未找到相关密钥"
          searchDescription="请尝试其他名称或分组。"
          action={
            <Button size="sm" icon={Plus} onClick={() => edit('new')} testId="keys-empty-add">
              新建密钥
            </Button>
          }
        >
          {list.map((key) => {
            const status = keyStates[key.status as keyof typeof keyStates] ?? {
              label: '待确认',
              tone: 'neutral' as const,
            }
            const inUse = isProvider(key.managedProvider) ? key.managedProvider : null
            const shown = revealed?.id === key.id
            const usedShare = !key.unlimitedQuota && key.usedQuota + key.remainQuota > 0
              ? Math.min(100, Math.round(key.usedQuota / (key.usedQuota + key.remainQuota) * 100))
              : null
            return (
              <ListRow
                key={key.id}
                icon={KeyRound}
                title={key.name}
                testId={`account-key-row-${key.id}`}
                badge={
                  <>
                    {/* 分组名是后台给的：字包一层 span，太长时省略、悬停看全名（components.css 的 .xm-row-title）。 */}
                    <Pill><span title={key.group || '默认分组'}>{key.group || '默认分组'}</span></Pill>
                    {inUse && (
                      <Pill tone="ok" dot testId={`account-key-in-use-${key.id}`}>
                        {keyToolName(inUse)} 在用
                      </Pill>
                    )}
                    {/* 「有效」不标，别的状态（停用、过期、额度用完）照旧标出来。 */}
                    {key.status !== 1 && <Pill tone={status.tone}>{status.label}</Pill>}
                  </>
                }
                desc={
                  <>
                    <span className="v2-acct-key-line">
                      <code className={shown ? 'is-shown' : undefined}>{shown ? revealed.key : key.maskedKey}</code>
                      <Button
                        variant="ghost"
                        size="xs"
                        icon={shown ? EyeOff : Eye}
                        aria-label={shown ? '隐藏密钥' : '显示密钥'}
                        title={shown ? '隐藏密钥' : '请勿将完整密钥提供给他人'}
                        loading={operation.busy === 'reveal' && revealing.current === key.id}
                        disabled={Boolean(operation.busy) && operation.busy !== 'reveal'}
                        onClick={() => toggleReveal(key)}
                      />
                      <CopyActionButton
                        variant="ghost"
                        size="xs"
                        ariaLabel="复制密钥"
                        title="复制密钥"
                        disabled={Boolean(operation.busy)}
                        onCopy={() => copyKey(key)}
                      />
                    </span>
                    <span className="v2-acct-key-meta">
                      {keyMetaParts(key, (value) => quotaMoney(value, balance), now).map((part) => <span key={part}>{part}</span>)}
                    </span>
                    {usedShare !== null && <span className="v2-acct-bar is-thin"><i style={{ width: `${usedShare}%` }} /></span>}
                  </>
                }
                actions={
                  <>
                    {keyCanEnable(key, siteId) && (
                      <Button
                        size="sm"
                        icon={Power}
                        // 跟「配置到工具」一样，读屏要念出是哪一把的。
                        aria-label={`启用密钥 ${key.name}`}
                        loading={operation.busy === 'enable' && enabling.current === key.id}
                        disabled={Boolean(operation.busy)}
                        testId={`account-key-enable-${key.id}`}
                        onClick={() => enableKey(key)}
                      >
                        启用
                      </Button>
                    )}
                    <Menu
                      label={`将密钥 ${key.name} 配置到工具`}
                      heading="将此密钥写入"
                      // 一页好几把密钥，每行都有一颗「配置到工具」：读屏要念出是哪一把的。
                      anchor={<Button size="sm" iconRight={ChevronDown} disabled={Boolean(operation.busy)} aria-label={`将密钥 ${key.name} 配置到工具`}>配置到工具</Button>}
                      items={toolTargets.map((target) => {
                        const choice = keyToolChoice(target, inUse === target.provider)
                        return {
                          label: target.name,
                          hint: choice.hint || undefined,
                          disabled: choice.disabled,
                          onSelect: () => configureTo(key, target.provider),
                        }
                      })}
                    />
                    <Menu
                      label={`密钥 ${key.name} 的更多操作`}
                      anchor={<MoreHorizontal size={18} />}
                      items={[
                        {
                          label: '编辑',
                          icon: Pencil,
                          onSelect: () => edit(key),
                        },
                        {
                          label: '复制密钥',
                          icon: Copy,
                          disabled: Boolean(operation.busy),
                          onSelect: () => copyKey(key),
                        },
                        'divider',
                        {
                          label: '撤销密钥',
                          icon: Trash2,
                          danger: true,
                          onSelect: () => setRemoving(key),
                        },
                      ]}
                    />
                  </>
                }
              />
            )
          })}
        </ListState>
      </Card>
      <Pagination
        page={page}
        total={resource.data?.page.total ?? 0}
        failed={Boolean(resource.error)}
        onChange={setPage}
      />
      <OtherAppsCard siteId={siteId} onRequestApp={onRequestApp} />
      <Dialog
        open={Boolean(editing)}
        title={created ? '新建密钥' : editingKey ? `编辑「${editingKey.name}」` : '新建密钥'}
        onClose={closeEditor}
        busy={operation.busy === 'save-key'}
        testId="account-key-editor"
        footer={created ? (
          <Button variant="primary" onClick={closeEditor} testId="account-key-created-done">完成</Button>
        ) : (
          <>
            <Button onClick={closeEditor} disabled={operation.busy === 'save-key'}>取消</Button>
            <Button
              variant="primary"
              icon={KeyRound}
              loading={operation.busy === 'save-key'}
              disabled={groupsLoading || Boolean(groupsError) || !selectedGroupAvailable}
              onClick={save}
            >
              {editingKey ? '保存' : '创建密钥'}
            </Button>
          </>
        )}
      >
        {created ? (
          <div className="v2-acct-created" role="status" data-testid="account-key-created">
            <strong>「{created}」已创建</strong>
            <p>如需在工具中使用，请在列表中点击「配置到工具」。</p>
          </div>
        ) : (
          <>
            <ResultNotice error={operation.error} detail={operation.detail} />
            <ResultNotice error={groupsError} />
            <Input
              label="名称"
              value={name}
              maxLength={50}
              hint="便于识别"
              onCompositionStart={(event) => {
                nameCompositionBase.current = event.currentTarget.value
              }}
              onCompositionEnd={(event) => {
                const previous = nameCompositionBase.current ?? name
                nameCompositionBase.current = null
                changeName(event.currentTarget, previous)
              }}
              onChange={(event) => {
                if (nameCompositionBase.current === null) changeName(event.target, name)
                else setName(event.target.value)
              }}
            />
            {groupControl}
            {groupsError && (
              <Button variant="ghost" size="sm" icon={RefreshCw} testId="account-key-groups-refresh"
                loading={groupsLoading} disabled={groupsLoading || operation.busy === 'save-key'} onClick={() => void refreshGroups(true)}>
                刷新分组
              </Button>
            )}
            {groupsLoading && <p role="status">正在获取最新分组…</p>}
            {!groupsLoading && !groupsError && group && !selectedGroupAvailable && <p role="alert">原分组已不可用，请重新选择；已填写的内容仍保留。</p>}
            <div className="v2-acct-field">
              <span className="v2-acct-field-label">到期时间</span>
              <Segment
                label="到期时间"
                options={[...(editingKey ? [{ value: 'keep', label: '不改' }] : []), ...keyExpiryChoices]}
                value={expiry}
                onChange={(value) => {
                  if (isKeyExpiryChoice(value)) setExpiry(value)
                }}
                testId="account-key-expiry"
              />
              {editingKey && expiry === 'keep' && <small className="v2-acct-field-hint">现在：{currentExpiryText(editingKey.expiredAt, now)}</small>}
            </div>
            {expiry === 'custom' && (
              <Input
                label="到期日期"
                type="datetime-local"
                value={customExpiry}
                onChange={(event) => setCustomExpiry(event.target.value)}
                testId="account-key-expiry-custom"
              />
            )}
            <div className="v2-acct-field">
              <span className="v2-acct-field-label">额度</span>
              <Segment
                label="额度"
                options={keyQuotaChoices}
                value={unlimited ? 'unlimited' : 'limited'}
                onChange={(value) => {
                  setUnlimited(value === 'unlimited')
                  setQuotaEdited(true)
                }}
                testId="account-key-quota-mode"
              />
            </div>
            {!unlimited && (
              <Input
                label="可用额度"
                type="number"
                min="0"
                step="0.01"
                hint="美元，用尽后该密钥将暂停使用，不影响账号余额"
                value={quota}
                onChange={(event) => {
                  setQuota(event.target.value)
                  setQuotaEdited(true)
                }}
              />
            )}
          </>
        )}
      </Dialog>
      <Dialog
        open={Boolean(removing)}
        title={removing ? `撤销「${removing.name}」？` : ''}
        onClose={() => setRemoving(null)}
        // 撤销一发出去就收不回，后面还要签新密钥写进工具：这几秒里关掉弹窗看着像取消了，
        // 过一会儿又弹「已撤销」（#1099 第 2 条）。所以执行中「取消」、×、Esc 都不让关。
        busy={operation.busy === 'revoke'}
        footer={
          <>
            <Button onClick={() => setRemoving(null)} disabled={operation.busy === 'revoke'}>取消</Button>
            <Button
              variant="danger"
              icon={Trash2}
              loading={operation.busy === 'revoke'}
              onClick={() => {
                if (removing)
                  void operation.execute(
                    'revoke',
                    async () => {
                      await api.revokeAccountKey(removing.id)
                      if (!operation.current()) return null
                      // 换新也算在这一下里：确认按钮一直转着，直到新 Key 写进工具。
                      const provider = onRewriteKey && isProvider(removing.managedProvider) ? removing.managedProvider : undefined
                      const replaced = provider ? await replaceKey(provider) : false
                      if (!operation.current()) return null
                      setRemoving(null)
                      await reloadAfterWrite()
                      return { name: removing.name, provider: provider && replaced ? provider : null }
                    },
                    (result) => !result ? null : result.provider
                      ? `已撤销「${result.name}」，${keyToolName(result.provider)} 已更换为新密钥`
                      : `已撤销「${result.name}」`,
                  )
              }}
            >
              撤销
            </Button>
          </>
        }
      >
        <p>撤销后该密钥将立即失效且无法恢复。</p>
        {isProvider(removing?.managedProvider) && (
          <p>
            {onRewriteKey
              ? removing.expiredAt && Date.parse(removing.expiredAt) <= Date.now()
                ? `${keyToolName(removing.managedProvider)} 的密钥已到期，撤销后不会自动解除到期限制。`
                : isUsedUpKeyLimit(removing)
                  ? `${keyToolName(removing.managedProvider)} 的额度已用完，撤销后需调高额度才能继续使用。`
                  : `${keyToolName(removing.managedProvider)} 正在使用该密钥。更换成功后将立即写入新密钥，保留原有额度和期限。`
              : `${keyToolName(removing.managedProvider)} 正在使用该密钥，撤销后将无法连接。`}
          </p>
        )}
        <ResultNotice error={operation.error} detail={operation.detail} />
      </Dialog>
      <Dialog
        open={Boolean(selected)}
        title={selected ? `是否将「${selected.key.name}」写入 ${toolTargets.find((target) => target.provider === selected.provider)?.name ?? keyToolName(selected.provider)}？` : ''}
        onClose={closeConfigure}
        busy={operation.busy === 'configure'}
        footer={
          <>
            <Button onClick={closeConfigure} disabled={operation.busy === 'configure'}>取消</Button>
            <Button
              variant="primary"
              icon={KeyRound}
              disabled={!model}
              loading={operation.busy === 'configure'}
              onClick={() => {
                if (selected)
                  void operation.execute(
                    'configure',
                    async () => {
                      const provider = selected.provider
                      await api.saveConfigWithAccountKey({
                        keyId: selected.key.id,
                        provider,
                        model,
                        mode: 'merge',
                      })
                      if (!operation.current()) return
                      writeManualSourceMarker(
                        getSourceMarkerStorage(),
                        providerBaseUrls[provider],
                        provider,
                        false,
                      )
                      setSelected(null)
                      // 这里写进去的是另一把没撤销的 Key，这个工具的撤销警告可以收起了。
                      setReplaceFailed((current) => current?.provider === provider ? null : current)
                      // 主进程保存这条路不发配置变更事件，首页那份快照得由这里叫它重读，
                      // 否则回到首页还是旧的来源和模型（#479）。
                      onToolConfigSaved?.()
                    },
                    '密钥已写入工具配置',
                  )
              }}
            >
              写入并改用当前账号
            </Button>
          </>
        }
      >
        <ResultNotice error={operation.error} detail={operation.detail} target={configureFailureTarget} />
        <p>写入后将改用当前账号，用量从余额中扣除。原配置将自动备份。{selected?.provider === 'codex' && 'Codex CLI 与桌面端共用同一份配置。'}</p>
        {operation.busy === 'configure' && <p role="status">正在写入工具配置，请稍候。</p>}
        <Select
          disabled={operation.busy === 'configure'}
          aria-label="选择模型"
          options={models.map((value) => ({ value, label: value }))}
          value={model}
          onChange={(event) => setModel(event.target.value)}
          hint={
            operation.busy === 'models'
              ? '正在读取可用模型…'
              : modelsLoaded && models.length === 0
                ? '该密钥无可用模型，请更换密钥，或编辑密钥更换分组。'
                : undefined
          }
          testId="account-key-configure-model"
        />
      </Dialog>
    </>
  )
}
function AccountInvite({
  api,
  profile,
  unavailable,
  balance,
  changed,
  inviteBaseUrl,
  wholeOnly,
}: {
  api: V2Bridge
  profile: Profile
  balance: Balance
  changed: () => void
  inviteBaseUrl: string
  unavailable: boolean
  /** 历史账号：后台只收一次全转，金额框固定为全额、不让改（余额 F4）。 */
  wholeOnly: boolean
}) {
  const operation = useOperation()
  const [transfer, setTransfer] = useState(false)
  const [amount, setAmount] = useState('')
  const transferring = operation.busy === 'transfer'
  useEffect(() => { if (unavailable && !transferring) setTransfer(false) }, [unavailable, transferring])
  // 页面上只摆邀请码：完整链接里有站点地址，界面上不出现站点名；复制出去的还是完整链接。
  const invite = buildAccountInviteLink(inviteBaseUrl, profile.affCode)
  const rawInviteCode = profile.affCode?.trim() || ''
  const transferable = quotaMoney(profile.affQuota, balance)
  const rebatePercent = typeof profile.affRebateRatePercent === 'number' && Number.isFinite(profile.affRebateRatePercent) && profile.affRebateRatePercent > 0
    ? profile.affRebateRatePercent
    : null
  const now = new Date()
  return (
    <>
      <ResultNotice {...operation} />
      <div className="v2-acct-invite">
        <section className="v2-acct-card is-focus" data-testid="account-invite-code-card">
          <h2>我的邀请码</h2>
          <div className="v2-acct-invite-code">
            <code data-testid="account-invite-code">{rawInviteCode || '—'}</code>
            <div className="v2-acct-invite-actions">
              <CopyActionButton
                size="sm"
                variant="secondary"
                label="复制邀请码"
                disabled={!rawInviteCode}
                onCopy={() =>
                  operation.execute(
                    'copy-code',
                    () => navigator.clipboard.writeText(rawInviteCode),
                    '邀请码已复制',
                  )
                }
                testId="account-invite-code-copy"
              />
              <CopyActionButton
                size="sm"
                variant="primary"
                label="复制邀请链接"
                disabled={!invite}
                onCopy={() =>
                  operation.execute(
                    'copy',
                    () => navigator.clipboard.writeText(invite),
                    '邀请链接已复制',
                  )
                }
                testId="account-invite-link"
              />
            </div>
          </div>
          <p className="v2-acct-muted">{inviteRuleText(profile.affRebateRatePercent)}</p>
        </section>
        <section className="v2-acct-card">
          <h2>邀请成绩</h2>
          <div className="v2-acct-kv"><span>已邀请</span><b>{profile.affCount} 人</b></div>
          <div className="v2-acct-kv"><span>可转入余额</span><b className="v2-acct-number">{transferable}</b></div>
          <div className="v2-acct-kv"><span>累计获得返利</span><b>{quotaMoney(profile.affHistoryQuota, balance)}</b></div>
          <div>
            <Button
              size="sm"
              icon={Zap}
              disabled={unavailable || profile.affQuota <= 0}
              onClick={() => {
                // 默认金额按点开这一刻的可转余额算。转出一部分后资料会重读，但这张卡不会重新挂上，
                // 只在挂上时算一次的话，再点开还是上一次的数，可能比现在剩下的还多。
                setAmount(String(profile.affQuota / balance.quotaPerUnit))
                setTransfer(true)
              }}
              testId="account-invite-transfer"
            >
              {/* 没有可转的分两种：赚过、都转完了，和从来没赚过（后者写「已全部转入」像是转过了）。 */}
              {unavailable ? '待刷新' : profile.affQuota > 0 ? '转入余额' : profile.affHistoryQuota > 0 ? '已全部转入' : '暂无返利'}
            </Button>
          </div>
        </section>
      </div>
      <section className="v2-acct-well v2-acct-invite-rules" data-testid="account-invite-rules">
        <h2>返利如何获得与使用</h2>
        <ol className="v2-acct-invite-steps">
          <li className="v2-acct-invite-step">
            <span className="v2-acct-invite-step-no">01</span>
            <strong>分享邀请码或链接</strong>
            <p>好友通过链接注册，或注册时填写您的邀请码，即可绑定。</p>
          </li>
          <li className="v2-acct-invite-step">
            <span className="v2-acct-invite-step-no">02</span>
            <strong>好友充值计入返利</strong>
            <p>{rebatePercent !== null ? `好友每笔充值到账后，按 ${rebatePercent}% 比例计入返利。` : '好友每笔充值到账后，按当前账号的返利比例计入返利。'}</p>
          </li>
          <li className="v2-acct-invite-step">
            <span className="v2-acct-invite-step-no">03</span>
            <strong>转入账户余额</strong>
            <p>返利可在上方点击「转入余额」转入账户余额，用于调用模型和工具。</p>
          </li>
        </ol>
      </section>
      {/* 只有历史账号的后台给邀请名单；星芒账号没有，整节不显示。 */}
      {Boolean(profile.invitees?.length) && (
        <section className="v2-acct-section">
          <div className="v2-acct-section-head"><h2>邀请记录</h2></div>
          <Card padding="none" testId="account-invite-records">
            {profile.invitees?.map((item) => {
              const joined = item.createdAt ? shortDate(item.createdAt, now) : ''
              return (
                <ListRow
                  key={item.userId}
                  icon={UserRound}
                  title={item.email || item.username || '—'}
                  desc={joined ? `${joined}注册` : undefined}
                  actions={<Pill tone="ok">已返利 {quotaMoney(item.totalRebate, balance)}</Pill>}
                />
              )
            })}
          </Card>
        </section>
      )}
      <Dialog
        open={transfer && (!unavailable || transferring)}
        busy={transferring}
        // 标题写这次要转的数：星芒账号可以只转一部分，以前填了 $3 这里还写全部可转的数（余额 F8-1）。
        title={`是否将 ${quotaMoney(affiliateTransferTitleQuota({
          wholeOnly,
          amount,
          available: profile.affQuota,
          quotaPerUnit: balance.quotaPerUnit,
        }), balance)} 返利转入余额？`}
        onClose={() => setTransfer(false)}
        footer={
          <>
            <Button onClick={() => setTransfer(false)} disabled={transferring}>取消</Button>
            <Button
              variant="primary"
              icon={Zap}
              loading={transferring}
              onClick={() =>
                void operation.execute(
                  'transfer',
                  async () => {
                    const quota = affiliateTransferQuota({
                      wholeOnly,
                      amount,
                      available: profile.affQuota,
                      quotaPerUnit: balance.quotaPerUnit,
                    })
                    if (quota === null) throw new Error('转入金额不能超过可用返利。')
                    await api.transferAccountAffiliateQuota({ quota })
                    if (!operation.current()) return quota
                    setTransfer(false)
                    changed()
                    return quota
                  },
                  (quota) => `${quotaMoney(quota, balance)} 已转入余额`,
                )
              }
            >
              转入余额
            </Button>
          </>
        }
      >
        <p>转入后可直接用于调用模型，且不可转回返利。</p>
        {transferring && <p role="status">正在转入余额，请稍候。</p>}
        <Input
          disabled={transferring}
          label="转入金额（美元）"
          type="number"
          min="0.01"
          step="0.01"
          readOnly={wholeOnly}
          // 历史账号显示的就是这次要转的全额，跟着资料重读走，免得框里的数和发出去的对不上。
          value={wholeOnly ? String(profile.affQuota / balance.quotaPerUnit) : amount}
          onChange={(event) => setAmount(event.target.value)}
        />
        <ResultNotice error={operation.error} detail={operation.detail} />
      </Dialog>
    </>
  )
}
