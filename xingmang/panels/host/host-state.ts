import type { DesktopPlatform, SidebarEntry } from '../app/types'
import type { ComposerProvider, ComposerSelection, HeroCity, HeroPreferences, VoiceInputState } from '../pages/home/types'
import type { ProviderLogoName } from '../ui/ProviderLogo'
import type {
  AccountDomainEvent,
  AccountSessionSnapshot,
  BillingBalanceSnapshot,
  BillingDomainEvent,
  ChatDomainEvent,
  ChatProviderOption,
  UiAccountLease,
} from '../../core/index'
import type { XingmangUiBridgeApi } from './bridge'

export interface HostUiState {
  readonly platform: DesktopPlatform
  readonly maximized: boolean
  readonly theme: 'light' | 'dark'
  readonly accountName: string
  readonly authenticated: boolean
  readonly accountUserId: number | null
  /** 两个站各有各的用户编号，认人要连站一起看。 */
  readonly accountSiteId: UiAccountLease['siteId'] | null
  /** 界面现在显示的是哪一次登录。各领域的请求都带着它，跟主进程对不上就不做。 */
  readonly sessionRevision: number | null
  readonly balance: string | null
  readonly balanceLoading: boolean
  readonly providers: readonly ComposerProvider[]
  readonly providerId: string
  readonly selection: ComposerSelection
}

export const defaultHostSidebarEntries: ReadonlyArray<SidebarEntry> = [
  { id: 'home', label: '首页', icon: 'house' },
]

export const defaultHostHeroPreferences: HeroPreferences = {
  choice: 'auto',
  followTime: true,
  followWeather: true,
  followFestivals: true,
  city: '杭州',
}

export const defaultHostHeroCities: ReadonlyArray<HeroCity> = [
  { name: '北京', weather: 'clear' },
  { name: '上海', weather: 'rain' },
  { name: '广州', weather: 'clear' },
  { name: '深圳', weather: 'clear' },
  { name: '杭州', weather: 'clear' },
]

export const defaultHostVoiceState: VoiceInputState = {
  status: 'ready',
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
    theme: initialThemeFromLocation(search),
    accountName: '未登录',
    authenticated: false,
    accountUserId: null,
    accountSiteId: null,
    sessionRevision: null,
    balance: null,
    balanceLoading: false,
    providers: [],
    providerId: '',
    selection: { usedPercent: null },
  }
}

export function providerLogoFor(providerId: string): ProviderLogoName {
  switch (providerId) {
    case 'dsh':
    case 'deepseek':
      return 'deepseek'
    case 'claude':
    case 'claude-code':
      return 'claude-code'
    case 'codex':
    case 'openai':
      return 'openai'
    case 'grok':
      return 'grok'
    case 'antigravity':
      return 'antigravity'
    default:
      return 'openai'
  }
}

export function toComposerProvider(option: ChatProviderOption): ComposerProvider {
  return {
    id: option.id,
    name: option.displayName,
    logo: providerLogoFor(option.id),
    models: [],
    effortsByModel: {},
    permissions: [],
    stateLabel: option.availability === 'ready' ? undefined : option.unavailableReason ?? '暂不可用',
    unavailable: option.availability !== 'ready',
  }
}

export function applySessionSnapshot(
  current: HostUiState,
  session: AccountSessionSnapshot,
): HostUiState {
  if (!session.authenticated || !session.account) {
    return {
      ...current,
      accountName: '未登录',
      authenticated: false,
      accountUserId: null,
      accountSiteId: null,
      sessionRevision: null,
      balance: null,
      balanceLoading: false,
    }
  }
  const accountName = session.account.displayName?.trim() || session.account.username
  return {
    ...current,
    accountName,
    authenticated: true,
    accountUserId: session.account.userId,
    accountSiteId: session.lease?.siteId ?? null,
    sessionRevision: session.sessionRevision,
  }
}

export function applyBalanceSnapshot(
  current: HostUiState,
  balance: BillingBalanceSnapshot,
): HostUiState {
  return {
    ...current,
    balance: balance.displayAmount.toFixed(2),
    balanceLoading: false,
  }
}

export function resetAccountScope(current: HostUiState, lease: UiAccountLease | null = null): HostUiState {
  // 密码输错、同一个人续期也会走到这里：还是他，就只换代次，正在填的页面不重来。
  if (lease && lease.userId === current.accountUserId && lease.siteId === current.accountSiteId) return { ...current, sessionRevision: lease.sessionRevision }
  return {
    ...current,
    accountName: '未登录',
    authenticated: false,
    accountUserId: null,
    accountSiteId: null,
    sessionRevision: null,
    balance: null,
    balanceLoading: false,
    providers: [],
    providerId: '',
    selection: { usedPercent: null },
  }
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

export interface MountHostSessionOptions {
  readonly updateState: (updater: (current: HostUiState) => HostUiState) => void
  readonly scheduleReadyFrame?: (callback: () => void) => () => void
}

/**
 * 挂载 1.0 正式壳层与主进程的通信（M1-26a 第 8 条 / 14-renderer-duties §2.1）：
 * 先挂订阅，再读初始状态；等全部首屏请求落定并完成首帧绘制后，才调用一次 window.reportReady。
 */
export function mountHostSession(
  bridge: XingmangUiBridgeApi,
  options: MountHostSessionOptions,
): () => void {
  let disposed = false
  let readyReported = false
  let cancelFrame: (() => void) | null = null
  const scheduleFrame = options.scheduleReadyFrame ?? scheduleNextPaint

  // 按域记录是否在初始读取落定前已收到更晚的推送/重置事件，避免慢速 bootstrap 覆盖较新的订阅状态。
  let windowUpdatedByEvent = false
  let accountUpdatedByEvent = false
  let billingUpdatedByEvent = false
  let chatUpdatedByEvent = false

  const applyIfAlive = (updater: (current: HostUiState) => HostUiState) => {
    if (!disposed) options.updateState(updater)
  }

  const applyAccountScopeReset = (lease: UiAccountLease | null) => {
    accountUpdatedByEvent = true
    billingUpdatedByEvent = true
    chatUpdatedByEvent = true
    applyIfAlive((current) => resetAccountScope(current, lease))
  }

  const unsubscribes = [
    bridge.window.subscribe((event) => {
      if (event.type === 'state-changed') {
        windowUpdatedByEvent = true
        applyIfAlive((current) => ({
          ...current,
          platform: event.state.platform,
          maximized: event.state.maximized,
          theme: event.state.theme,
        }))
      }
    }),
    bridge.account.subscribe((event: AccountDomainEvent) => {
      if (event.type === 'session-changed') {
        accountUpdatedByEvent = true
        if (!event.session.authenticated || !event.session.account) {
          billingUpdatedByEvent = true
          chatUpdatedByEvent = true
        }
        applyIfAlive((current) => applySessionSnapshot(current, event.session))
      } else if (event.type === 'account-scope-reset' || event.type === 'session-expired') {
        applyAccountScopeReset(event.type === 'account-scope-reset' ? event.lease : null)
      }
    }),
    bridge.billing.subscribe((event: BillingDomainEvent) => {
      if (event.type === 'balance-changed') {
        billingUpdatedByEvent = true
        applyIfAlive((current) => applyBalanceSnapshot(current, event.balance))
      } else if (event.type === 'account-scope-reset') {
        applyAccountScopeReset(event.lease)
      }
    }),
    bridge.chat.subscribe((event: ChatDomainEvent) => {
      if (event.type === 'providers-changed') {
        chatUpdatedByEvent = true
        const mapped = event.snapshot.providers.map(toComposerProvider)
        applyIfAlive((current) => ({
          ...current,
          providers: mapped,
          providerId: mapped.some(({ id }) => id === current.providerId)
            ? current.providerId
            : event.snapshot.defaultProviderId ?? '',
        }))
      } else if (event.type === 'account-scope-reset') {
        applyAccountScopeReset(event.lease)
      }
    }),
  ]

  async function bootstrap(): Promise<void> {
    const windowRead = bridge.window.getState()
      .then((result) => {
        if (disposed || windowUpdatedByEvent || !result.ok) return
        const state = result.data
        applyIfAlive((current) => ({
          ...current,
          platform: state.platform,
          maximized: state.maximized,
          theme: state.theme,
        }))
      })
      .catch(() => undefined)

    const sessionRead = bridge.account.getSession()
      .then((result) => {
        if (disposed || accountUpdatedByEvent || !result.ok) return
        const session = result.data
        applyIfAlive((current) => applySessionSnapshot(current, session))
      })
      .catch(() => undefined)

    const balanceRead = bridge.billing.getBalance()
      .then((result) => {
        if (disposed || billingUpdatedByEvent) return
        if (result.ok) {
          const balance = result.data
          applyIfAlive((current) => applyBalanceSnapshot(current, balance))
        } else {
          applyIfAlive((current) => ({ ...current, balanceLoading: false }))
        }
      })
      .catch(() => {
        if (disposed || billingUpdatedByEvent) return
        applyIfAlive((current) => ({ ...current, balanceLoading: false }))
      })

    const providersRead = bridge.chat.listProviders()
      .then((result) => {
        if (disposed || chatUpdatedByEvent || !result.ok) return
        const snapshot = result.data
        const mapped = snapshot.providers.map(toComposerProvider)
        applyIfAlive((current) => ({
          ...current,
          providers: mapped,
          providerId: snapshot.defaultProviderId ?? '',
        }))
      })
      .catch(() => undefined)

    await Promise.allSettled([windowRead, sessionRead, balanceRead, providersRead])
    if (disposed) return

    cancelFrame = scheduleFrame(() => {
      if (disposed || readyReported) return
      readyReported = true
      void bridge.window.reportReady({ busy: false, work: [] }).catch(() => undefined)
    })
  }

  void bootstrap()

  return () => {
    disposed = true
    cancelFrame?.()
    for (const unsubscribe of unsubscribes) {
      try {
        unsubscribe()
      } catch {
        // Unmount cleanup continues even when a mocked subscription throws.
      }
    }
  }
}
