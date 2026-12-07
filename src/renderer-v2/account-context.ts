import type { AccountSessionState } from '../../electron/ipc-contract'
import type { RelayBackendCapabilities } from '../../electron/relay-backend'

export type AccountSiteId = 'solov' | 'solov-api'
type AccountContext = Pick<AccountSessionState, 'account'> & { siteId?: AccountSiteId; realmId?: string; capabilities?: RelayBackendCapabilities }

/** Old sessions without site metadata belong to the historical NewAPI realm. */
export function accountSiteId(session: Pick<AccountContext, 'siteId' | 'realmId'>): AccountSiteId {
  return session.siteId === 'solov-api' || session.realmId === 'api-account' ? 'solov-api' : 'solov'
}
const siteOrigins: Record<AccountSiteId, string> = {
  solov: 'https://xm.solov.cc',
  'solov-api': 'https://api.solov.cc',
}
export function accountOrigin(session: Pick<AccountContext, 'siteId' | 'realmId'>): string {
  return siteOrigins[accountSiteId(session)]
}
/** Saved-account records carry an origin instead of a site id. An unrecognised one maps to
 *  nothing rather than to the historical realm, so callers reject the record instead of
 *  silently treating it as a NewAPI account. */
export function siteIdForOrigin(origin: string): AccountSiteId | null {
  const match = (Object.keys(siteOrigins) as AccountSiteId[]).find((id) => siteOrigins[id] === origin)
  return match ?? null
}
export function accountScope(session: AccountContext): string {
  return scopeFor(accountSiteId(session), session.account?.userId ?? 'guest')
}
function scopeFor(siteId: AccountSiteId, userId: number | 'guest'): string {
  return `${siteId === 'solov-api' ? 'api-account' : 'xm-account'}:${userId}`
}
/**
 * 界面按哪个账号划分作用域。开机时账号恢复超过启动画面的等待上限，会话先是
 * 「未登录、正在恢复某个账号」：按正在恢复的那个账号算，恢复成功后作用域不变，
 * 首页和刚扫出来的工具状态都不用整页重来；恢复没成就照常落回访客。
 */
export function sessionScope(session: Pick<AccountSessionState, 'authenticated' | 'account' | 'restoring'> & AccountContext): string {
  const restoring = session.authenticated ? null : session.restoring?.account
  return restoring ? scopeFor(restoring.siteId, restoring.userId) : accountScope(session)
}
/**
 * 这台电脑上登着的那个账号在哪个站。开机恢复还没结束、或者联不上而搁着的，登录还在，
 * 按正在恢复的那个账号算：这时会话自己的 siteId 还是默认那个站，不是它。访客没有。
 */
export function signedInSiteId(session: Pick<AccountSessionState, 'authenticated' | 'restoring'> & Pick<AccountContext, 'siteId' | 'realmId'>): AccountSiteId | null {
  if (session.authenticated) return accountSiteId(session)
  return session.restoring?.account?.siteId ?? null
}
/**
 * 只有一种账号有的功能（生成视频）露不露面按哪个站算：登着（或正在恢复）的账号在哪个站就按哪个站，
 * 没登录的按这一套包认的那种账号（package-accounts.ts）。没登录时如果按星芒站算，历史站那套的引导会先给
 * 「生成图片和视频」，客户选了去登录，登上历史账号又说不支持。
 */
export function featureSiteId(session: Parameters<typeof signedInSiteId>[0], packageSite: AccountSiteId): AccountSiteId {
  return signedInSiteId(session) ?? packageSite
}
/** 开机账号恢复还没结束（启动画面已经先放行了）。 */
export function sessionRestoring(session: Pick<AccountSessionState, 'authenticated' | 'restoring'>): boolean {
  return !session.authenticated && session.restoring !== undefined
}
/** 开机恢复联不上而搁着：登录还在，主进程稍后自己重试（仍算在 sessionRestoring 里）。 */
export function sessionRestoreRetrying(session: Pick<AccountSessionState, 'authenticated' | 'restoring'>): boolean {
  return !session.authenticated && session.restoring?.retrying === true
}
export function accountSupports(session: Pick<AccountContext, 'siteId' | 'realmId' | 'capabilities'>, feature: keyof RelayBackendCapabilities): boolean {
  return session.capabilities?.[feature] ?? accountSiteId(session) === 'solov'
}
/**
 * 当前账号能不能用个人中心的这个页签，或页签里的这一处落点（registry 的 accountSections）。
 * 旧分页名（dashboard、orders、tasks、devices）还会从通知、付款回跳、聊天跳过来，照旧按它
 * 原来要的能力判断；账号概览、账号安全哪种账号都有。
 */
export function visibleAccountTab(value: string, session: Pick<AccountContext, 'siteId' | 'realmId' | 'capabilities'>): boolean {
  // 「在其他软件中使用」在密钥管理最下面，跟密钥管理一起有无。
  if (value === 'keys' || value === 'other-apps') return accountSupports(session, 'supportsKeyManagement')
  // 用量账单上面是用量看板，下面是调用明细：有一样就有这个页签。
  if (value === 'usage') return accountSupports(session, 'supportsUsage') || accountSupports(session, 'supportsDashboard')
  if (value === 'dashboard') return accountSupports(session, 'supportsDashboard')
  if (value === 'tasks') return accountSupports(session, 'supportsTasks')
  if (value === 'prices') return accountSupports(session, 'supportsPriceList')
  if (['orders', 'invite', 'recharge'].includes(value)) return accountSupports(session, 'supportsBilling')
  if (value === 'devices') return accountSupports(session, 'supportsSessionManagement')
  return ['overview', 'security', 'switch-account', 'edit-profile', 'change-password', 'remember-password'].includes(value)
}

// 金额与后端额度单位的换算对主进程和渲染层是同一件事,只在主进程定义一次。
export { accountKeyQuota } from '../../electron/account-key-quota'
