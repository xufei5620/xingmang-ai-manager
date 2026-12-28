import { flushSync } from 'react-dom'
import { createRoot } from 'react-dom/client'
import { BusinessPage } from '../src/renderer-v2/pages-business'
import { Shell } from '../src/renderer-v2/features/shell/Shell'
import { BalanceTierProvider, Dialog, ToastProvider } from '../src/renderer-v2/ui'
import { AccountBalanceContext } from '../src/renderer-v2/features/app/balance-context'
import type { AccountBalanceStore } from '../src/renderer-v2/features/app/balance-store'
import { SavedAccounts } from '../src/renderer-v2/SavedAccounts'
import type { V2Bridge, V2Page } from '../src/renderer-v2/types'
import type {
  PlatformSystemState,
  XingmangPlatformApi,
} from '../electron/platform/contract'
import type { AccountPaymentWindowTerminalEvent, AccountSubscriptionPlan, FeedbackMessageCopyRequest, ProviderId, SupportTextCheckRequest } from '../electron/ipc-contract'
import { usageBillingFixtures, usageDetailFixture } from '../src/renderer-v2/testing/usage-fixture'
import { platformCapabilitiesFor } from '../electron/platform-capabilities'
import { accountKeyEnableExpiredMessage, inheritedKeyExpiredMessage } from '../electron/account-key-quota'
import type { KeyRewriteOptions } from '../src/renderer-v2/business-actions'
import { KeyRewriteSkippedError } from '../src/renderer-v2/features/tools/account-bootstrap'
import { settingsPageAlias } from '../src/renderer-v2/registry/pages'
import { settingsItems } from '../src/renderer-v2/registry/business'
import { requestSettingsGroup } from '../src/renderer-v2/features/app/settings-group-intent'

declare global {
  interface Window {
    emitPaymentWindowTerminal: (event: AccountPaymentWindowTerminalEvent) => void
    // 支付回调只发一次：订阅次数是 R-B6 的直接观测点，重订一次就是一次丢单窗口。
    paymentTerminalSubscriptions: () => { added: number; live: number }
    rerenderFixture: () => void
    // 后台把充值活动撤了：之后读到的充值信息不带折扣，试算按原价。
    endTopupPromotion: () => void
    // 后台把最低充值额调到 20：之后读到的充值信息按 20 算（M4）。
    raiseTopupMinimum: () => void
    // 外壳切走 / 切回个人中心（App.tsx 的 active）；不调就不传，同旧夹具。
    setPageActive: (active: boolean) => void
    // 停在充值页时从首页活动卡片又点了一档（App.tsx 的 accountRechargeAmount + accountTabRequest）。
    pickRechargeTier: (amount: number) => void
    // 下一次试算挂着，等 release() 才回、fail() 就报错：看「正在确认价格…」那段时间页面怎么样。
    topupQuoteHarness: {
      holdNext(): void
      release(): void
      fail(message: string): void
      // 下一次下单（充值开支付窗口、买套餐）也挂着，等 releasePayment() 才回：看「正在打开支付窗口…」那段（C4-40），
      // 和订单创建中报价框、买套餐的框锁着那段（B31）。
      holdNextPayment(): void
      releasePayment(): void
    }
    // 后台改了 subscriptionExternal 那个套餐（patch）、下架了它（remove）或者又上架了（restore）：
    // 只改夹具里存着的，页面下一次读套餐列表才看得到（N3）。
    subscriptionPlanHarness: {
      set(patch: Partial<AccountSubscriptionPlan>): void
      remove(): void
      restore(): void
    }
    // 读到过以后、下一次再读没读到（刷新、付完款再读时网断了一下）。
    // toolKeyLimits：下一次按 100 一页读密钥（「每个工具的额度上限」那张卡）没读到。
    failNextRead: (read: 'profile' | 'subscriptions' | 'toolKeyLimits') => void
    // extensionHold：除卸载以外的扩展改动（开关、更新）挂着，等这里放开才回。
    releaseExtension: () => void
    mcpLoginHarness: {
      acknowledge(stopped: boolean | 'error'): void
      finish(status: 'not_logged_in' | 'o_auth'): void
    }
    // revokeHold：撤销密钥挂着，等这里放开才回。
    releaseRevoke: () => void
    // 先发后到：下一次读资料按发出去那一刻的资料回，等 release() 才回。
    profileReadHarness: {
      deferNext(): void
      release(): void
    }
    // 别处（另一台电脑、网页）改了 managedKeys 里的一把：只改夹具里存着的，页面不知道、不重读（F01）。
    changeKeyElsewhere: (id: number, patch: { name?: string; remainQuota?: number; unlimitedQuota?: boolean; expiredAt?: string | null }) => void
    keyGroupsHarness: {
      requests: number
      setGroups(names: string[]): void
      deferNext(): void
      failNext(message?: string): void
      release(): void
    }
    // 手机遥控 Codex：手机那头发对了配对码（主进程这时推一份新快照）。
    remoteHarness: {
      pair(displayName: string): void
      // 手机微信扫了二维码：挂着的那次查询这时才回「要输数字」。
      weixinScanned(): void
      // 飞书渠道停在一种毛病上（D23）：主进程推一份带那句话的快照；null = 回到正常的连上 / 没打开。
      feishuProblem(problem: 'credential' | 'connection-limit' | 'other' | null): void
      // 手机上来了一条，电脑上的 Codex 没起来（YK-5）；false = 后来又起来了。
      codexStartFailed(failed: boolean): void
      // 手机上最近一条（YF-13）：几点发来的、做到哪儿了、等你同意几条；null = 还没发来过。
      phoneRequest(request: { minutesAgo: number; state: 'running' | 'done' | 'failed' | 'stopped'; reason?: string; pendingApprovals?: number } | null): void
      // 带 remoteHoldReads 打开时，读状态的调用拿到当时那份就停着，到这时才回（M16）。
      releaseReads(): void
    }
  }
}

const query = new URLSearchParams(location.search)
const requestedPage = (query.get('page') as V2Page) ?? 'account'
// 备份、更新、游戏加速并进了设置（v4 批09），老页面名只是别名。夹具照 App 的 navigate 那样
// 换成设置页、先把那张卡所在的一组放好，page=backups / page=updates 打开的就是客户点托盘、
// 通知、错误框按钮时落到的同一个地方。
const settingsCard = settingsPageAlias(requestedPage)
const page: V2Page = settingsCard ? 'settings' : requestedPage
const settingsCardGroup = settingsItems.find((item) => item.id === settingsCard)?.group
if (settingsCardGroup) requestSettingsGroup(settingsCardGroup)
const requestedSkin = query.get('skin')
const initialSkin = requestedSkin === 'dawn' || requestedSkin === 'obsidian' || requestedSkin === 'mist' || requestedSkin === 'aurora'
  ? requestedSkin
  : 'mist'
const fail = query.get('fail')
const empty = query.has('empty')
// 「清除日志」确认以后，再读日志就是空的。
let logsCleared = false
// 「清理旧备份」确认以后，再算就只剩最近 10 份。
let storageBackupsCleaned = false

// 只有带 topupBonus 的用例给「20」这一档配 8 折，其余用例的充值页保持原样。
let topupPromotionEnded = false
window.endTopupPromotion = () => { topupPromotionEnded = true }
let topupMinimumRaised = false
window.raiseTopupMinimum = () => { topupMinimumRaised = true }
function topupPromotionRunning(): boolean {
  return query.has('topupBonus') && !topupPromotionEnded
}
function fixtureTopupDiscounts(): Record<string, number> {
  return topupPromotionRunning() ? { 20: 0.8 } : {}
}
let holdNextTopupQuote = false
let heldTopupQuote: { release: () => void; fail: (message: string) => void } | null = null
let holdNextTopupPayment = false
let heldTopupPayment: (() => void) | null = null
async function holdPaymentIfAsked() {
  if (!holdNextTopupPayment) return
  holdNextTopupPayment = false
  await new Promise<void>((resolve) => { heldTopupPayment = resolve })
}
window.topupQuoteHarness = {
  holdNext() { holdNextTopupQuote = true },
  release() { heldTopupQuote?.release(); heldTopupQuote = null },
  fail(message) { heldTopupQuote?.fail(message); heldTopupQuote = null },
  holdNextPayment() { holdNextTopupPayment = true },
  releasePayment() { heldTopupPayment?.(); heldTopupPayment = null },
}
const calls: Array<{ name: string; args: unknown }> = []
const record = (name: string, args?: unknown) => {
  calls.push({ name, args })
  document.documentElement.dataset.calls = JSON.stringify(calls)
}
const failOnce = new Set<string>()
window.failNextRead = (read) => { failOnce.add(read) }
// planBalancePay：那个套餐按美元标价、能用余额买（$5，余额 $10 够付）。
// planShortfall：那个套餐按美元标价 $20，比余额 $10 贵；能不能用余额买照旧看 planBalancePay（历史账号的套餐都不能）。
let externalPlanPatch: Partial<AccountSubscriptionPlan> = {
  ...(query.has('planBalancePay') ? { currency: 'USD', priceAmount: 5, allowBalancePay: true } : {}),
  ...(query.has('planShortfall') ? { currency: 'USD', priceAmount: 20 } : {}),
}
let externalPlanRemoved = false
// billingPreference=wallet_only 这类：账号的扣费顺序（S3）；缺省「优先用订阅」。
function fixtureBillingPreference() {
  const value = query.get('billingPreference')
  return value === 'wallet_first' || value === 'subscription_only' || value === 'wallet_only' ? value : 'subscription_first' as const
}
window.subscriptionPlanHarness = {
  set(patch) { externalPlanPatch = { ...externalPlanPatch, ...patch } },
  remove() { externalPlanRemoved = true },
  restore() { externalPlanRemoved = false },
}
let releaseHeldExtension: (() => void) | undefined
window.releaseExtension = () => { releaseHeldExtension?.(); releaseHeldExtension = undefined }
function failingOnce(read: string) {
  return failOnce.delete(read)
}
let deferNextProfileRead = false
let releaseProfileRead: (() => void) | null = null
window.profileReadHarness = {
  deferNext() { deferNextProfileRead = true },
  release() { releaseProfileRead?.(); releaseProfileRead = null },
}
// Chromium rejects clipboard writes unless the context was granted the
// permission, so record them instead: the copy actions are what the tests
// assert on, not the host clipboard.
Object.defineProperty(navigator, 'clipboard', {
  configurable: true,
  value: {
    writeText: async (text: string) => {
      record('copy-clipboard', text)
    },
  },
})
let keyGroups = [{ name: 'default', description: '默认分组', ratio: 1 }]
// Codex 官方插件目录：一开始不在本机，下载成功后市场页才有可装的插件。
// codexCatalogOffline 让第一次下载按国内常见的样子失败。
let codexCatalogReady = false
let codexCatalogAttempts = 0
// mcpHealthFail 让第一次连接检测没跑完，验证「这次没检测成」和「重新检测」。
let mcpHealthAttempts = 0
// 取消回执和登录后的列表分开交回。安装可能一直占着队列，重试时上一份列表也可能还没回来。
const mcpLogins: ((status: string) => void)[] = []
let acknowledgeMcpCancel: ((stopped: boolean | 'error') => void) | undefined
let mcpAuthStatus = 'not_logged_in'
window.mcpLoginHarness = {
  acknowledge(stopped) {
    acknowledgeMcpCancel?.(stopped)
    acknowledgeMcpCancel = undefined
  },
  finish(status) {
    mcpAuthStatus = status
    mcpLogins.shift()?.(status)
  },
}
function codexMcpServers(authStatus: string) {
  return [
    {
      name: 'test-extension',
      enabled: true,
      disabledReason: null,
      transportType: 'http' as const,
      command: null,
      args: [],
      cwd: null,
      url: 'https://example.test/mcp',
      envNames: [],
      inheritedEnvNames: [],
      httpHeaderNames: [],
      inheritedHttpHeaderNames: [],
      bearerTokenEnvVar: null,
      startupTimeoutSec: null,
      toolTimeoutSec: null,
      authStatus,
      origin: 'user' as const,
      editable: true,
    },
  ]
}
// 手机遥控 Codex：一份可变的状态，操作改它、回整份快照（revision 每次加一），和主进程一个样子。
// remoteReady：已经选好文件夹、填好飞书应用；remoteElevated：星芒以管理员身份在跑；
// remoteFolders：电脑上已经加了三个工作文件夹（YF-19）；remoteNoFolder：飞书应用填好了、还没选文件夹（0.2.25 M1）。
type RemoteSnapshot = Awaited<ReturnType<V2Bridge['getCodexRemoteState']>>
const remoteReady = query.has('remoteReady')
const remoteState: {
  workspaceDirectory: string | null
  workspaces: string[]
  accountLabel: string | null
  enabled: boolean
  pairing: RemoteSnapshot['channels']['feishu']['pairing']
  boundPeer: RemoteSnapshot['channels']['feishu']['boundPeer']
  problem: RemoteSnapshot['channels']['feishu']['status'] | null
  codexStartFailed: boolean
  autoStart: boolean
  idleCloseHours: 4 | 12 | null
  lastRequest: RemoteSnapshot['lastRequest'] | null
  pendingApprovals: number
  model: string | null
  permission: 'default' | 'readOnly'
  conversation: RemoteConversation | null
} = {
  workspaceDirectory: remoteReady && !query.has('remoteNoFolder') ? '~/projects/demo' : null,
  workspaces: query.has('remoteFolders') ? ['~/projects/demo', '~/projects/blog', '~/projects/shop'] : remoteReady && !query.has('remoteNoFolder') ? ['~/projects/demo'] : [],
  accountLabel: remoteReady ? 'cli_a1b2c3d4e5' : null,
  enabled: query.has('remotePaired'),
  pairing: null,
  boundPeer: query.has('remotePaired') ? { displayName: '小王', userIdTail: '9f3c', boundAt: Date.parse('2026-10-25T06:05:00Z') } : null,
  problem: null,
  codexStartFailed: false,
  autoStart: false,
  idleCloseHours: null,
  lastRequest: null,
  pendingApprovals: 0,
  model: query.get('remoteModel'),
  permission: query.has('remoteReadOnly') ? 'readOnly' : 'default',
  conversation: null,
}
// 「选择对话」列出来的本机 Codex 对话（接对话）：remoteConversations=none 一段都没有，=old 是没核过的 Codex 版本，=broken 读不出来。
type RemoteConversation = { id: string; title: string; folder: string; updatedAt: number }
const remoteConversations: RemoteConversation[] = [
  { id: '01a20102-19e8-7b23-968d-694964b4899f', title: '修复登录页报错', folder: '~/projects/demo', updatedAt: new Date(2026, 10, 21, 18, 30).getTime() },
  { id: '01a20101-8c39-7c23-a0e8-2036f142d454', title: '整理接口文档', folder: '~/projects/api', updatedAt: new Date(2026, 10, 20, 9, 12).getTime() },
]
// 和主进程 codex-remote-feishu.ts 的 feishuProblemMessages 同三句。
const feishuProblemStatuses = {
  credential: { state: 'needs-login', message: '飞书应用的 App ID 或 App Secret 不正确，请在飞书开放平台核对后重新填写。', problem: 'credential' },
  'connection-limit': { state: 'error', message: '该飞书应用已在其他位置连接，请先断开其他连接后重试。', problem: 'connection-limit' },
  other: { state: 'error', message: '未能建立连接，请点击「重新连接」重试；如问题仍存在，请点击「联系客服」。', problem: 'other' },
} as const
// 微信那一块只测扫码登录：手机上要输数字，输 2580 才对，对了以后再查一次就登录好了。过了数字，主进程直接把扫码人
// 记成绑定的人（YF-5），这里也跟着绑上。
const weixinRemote: {
  accountLabel: string | null
  enabled: boolean
  stage: 'idle' | 'code' | 'scanned'
  boundPeer: RemoteSnapshot['channels']['weixin']['boundPeer']
} = { accountLabel: null, enabled: false, stage: 'idle', boundPeer: null }
const weixinLoginId = '0f8fad5b-d9cb-469f-a165-70867728950e'
const weixinQrImage = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII='
let releaseWeixinScan: (() => void) | null = null
// remoteHoldReads：读状态的调用先拿到当时那份，等 releaseReads 才交回去，像主进程读盘慢、事件先到（M16）。
let remoteReadsHeld = query.has('remoteHoldReads')
const heldRemoteReads: (() => void)[] = []
let remoteRevision = 0
const remoteListeners = new Set<(snapshot: RemoteSnapshot) => void>()
function remoteSnapshot(): RemoteSnapshot {
  remoteRevision += 1
  const elevated = query.has('remoteElevated')
  return {
    revision: remoteRevision,
    available: !elevated,
    ...(elevated ? { unavailableReason: '星芒正以管理员身份运行，为保障安全，此时无法开启遥控。请以普通方式重新打开星芒。' } : {}),
    // 登录的 Windows 账号本身就带管理员权限（自带 Administrator、关了授权弹窗）：能开，卡上多一句提醒。
    ...(!elevated && query.has('remoteAdminAccount') ? { alwaysElevated: true } : {}),
    credentialPersistence: query.has('remoteSessionOnly') ? 'session-only' : 'durable',
    workspaceDirectory: remoteState.workspaceDirectory,
    ...(remoteState.workspaces.length > 1 ? { workspaces: [...remoteState.workspaces] } : {}),
    task: remoteState.pendingApprovals > 0 ? 'waiting-approval' : remoteState.lastRequest?.state === 'running' ? 'running' : 'idle',
    pendingApprovals: remoteState.pendingApprovals,
    ...(remoteState.lastRequest ? { lastRequest: remoteState.lastRequest } : {}),
    ...(remoteState.autoStart ? { autoStart: true } : {}),
    ...(remoteState.idleCloseHours ? { idleCloseHours: remoteState.idleCloseHours } : {}),
    ...(remoteState.codexStartFailed ? { codexStartFailed: true } : {}),
    ...(remoteState.model ? { model: remoteState.model } : {}),
    ...(remoteState.permission === 'readOnly' ? { permission: 'readOnly' as const } : {}),
    ...(remoteState.conversation ? { conversation: remoteState.conversation } : {}),
    channels: {
      feishu: {
        channel: 'feishu',
        hasCredential: remoteState.accountLabel !== null,
        accountLabel: remoteState.accountLabel,
        enabled: remoteState.enabled,
        status: remoteState.problem ?? { state: remoteState.enabled ? 'connected' : 'stopped' },
        boundPeer: remoteState.boundPeer,
        pairing: remoteState.pairing,
      },
      weixin: {
        channel: 'weixin',
        hasCredential: weixinRemote.accountLabel !== null,
        accountLabel: weixinRemote.accountLabel,
        enabled: weixinRemote.enabled,
        status: { state: weixinRemote.enabled ? 'connected' : 'stopped' },
        boundPeer: weixinRemote.boundPeer,
        pairing: null,
      },
    },
  }
}
function pushRemoteSnapshot() {
  const next = remoteSnapshot()
  for (const listener of remoteListeners) listener(next)
}
window.remoteHarness = {
  pair(displayName) {
    remoteState.pairing = null
    remoteState.boundPeer = { displayName, userIdTail: '9f3c', boundAt: Date.parse('2026-10-25T06:05:00Z') }
    const next = remoteSnapshot()
    for (const listener of remoteListeners) listener(next)
  },
  weixinScanned() {
    releaseWeixinScan?.()
    releaseWeixinScan = null
  },
  codexStartFailed(failed) {
    remoteState.codexStartFailed = failed
    pushRemoteSnapshot()
  },
  feishuProblem(problem) {
    remoteState.problem = problem ? feishuProblemStatuses[problem] : null
    pushRemoteSnapshot()
  },
  releaseReads() {
    remoteReadsHeld = false
    for (const release of heldRemoteReads.splice(0)) release()
  },
  phoneRequest(request) {
    remoteState.lastRequest = request
      ? { receivedAt: Date.now() - request.minutesAgo * 60_000, state: request.state, ...(request.reason ? { reason: request.reason } : {}) }
      : null
    remoteState.pendingApprovals = request?.pendingApprovals ?? 0
    pushRemoteSnapshot()
  },
}
const codexRemoteMethods = {
  getCodexRemoteState: async () => {
    const snapshot = remoteSnapshot()
    if (remoteReadsHeld) await new Promise<void>((resolve) => { heldRemoteReads.push(resolve) })
    return snapshot
  },
  onCodexRemoteStateChanged: (listener: (snapshot: RemoteSnapshot) => void) => {
    remoteListeners.add(listener)
    return () => { remoteListeners.delete(listener) }
  },
  setCodexRemoteAutoStart: async (enabled: boolean) => {
    record('remote-auto-start', enabled)
    remoteState.autoStart = enabled
    return remoteSnapshot()
  },
  openExternal: async (url: string) => {
    record('openExternal', url)
    return true
  },
  stopCodexRemoteTurn: async () => {
    record('remote-stop-turn')
    remoteState.pendingApprovals = 0
    if (remoteState.lastRequest?.state === 'running') remoteState.lastRequest = { ...remoteState.lastRequest, state: 'stopped' }
    return remoteSnapshot()
  },
  declineCodexRemoteApprovals: async () => {
    record('remote-decline-approvals')
    remoteState.pendingApprovals = 0
    return remoteSnapshot()
  },
  setCodexRemoteIdleClose: async (hours: 4 | 12 | null) => {
    record('remote-idle-close', hours)
    remoteState.idleCloseHours = hours
    return remoteSnapshot()
  },
  setCodexRemoteModel: async (model: string | null) => {
    record('remote-model', model)
    remoteState.model = model
    return remoteSnapshot()
  },
  setCodexRemotePermission: async (permission: 'default' | 'readOnly') => {
    record('remote-permission', permission)
    remoteState.permission = permission
    return remoteSnapshot()
  },
  listCodexRemoteConversations: async () => {
    record('remote-conversations')
    const mode = query.get('remoteConversations')
    if (mode === 'broken') throw new Error('无法读取对话列表，请稍后重试。')
    if (mode === 'old') return { supported: false as const }
    return { supported: true as const, items: mode === 'none' ? [] : [...remoteConversations] }
  },
  chooseCodexRemoteConversation: async (id: string | null) => {
    record('remote-conversation', id)
    const target = id === null ? null : remoteConversations.find((entry) => entry.id === id) ?? null
    if (id !== null && !target) throw new Error('无法读取对话列表，请稍后重试。')
    if (target?.id === remoteConversations[1].id && query.has('remoteConversationFolderRefused')) throw new Error('该对话所在的文件夹不允许用于遥控，请选择其他对话。')
    remoteState.conversation = target
    if (target) {
      if (!remoteState.workspaces.includes(target.folder)) remoteState.workspaces.push(target.folder)
      remoteState.workspaceDirectory = target.folder
    }
    return remoteSnapshot()
  },
  // 「手机端使用的模型」那张单，跟首页 Codex「配置」读的是同一个接口。
  listConfiguredModels: async () => ['fixture-model', 'gpt-6.3-sol', 'gpt-6.1-mini'],
  chooseCodexRemoteWorkspace: async () => {
    record('remote-workspace')
    // 头一个选的就用它；之后每次加一个新的（YF-19），跟主进程一样不换正在用的。
    const next = remoteState.workspaces.length === 0 ? '~/projects/demo' : `~/projects/new-${remoteState.workspaces.length}`
    remoteState.workspaces.push(next)
    remoteState.workspaceDirectory ??= next
    return remoteSnapshot()
  },
  useCodexRemoteWorkspace: async (folder: string) => {
    record('remote-workspace-use', folder)
    if (!remoteState.workspaces.includes(folder)) throw new Error('该文件夹已不在列表中。')
    remoteState.workspaceDirectory = folder
    return remoteSnapshot()
  },
  removeCodexRemoteWorkspace: async (folder: string) => {
    record('remote-workspace-remove', folder)
    if (folder === remoteState.workspaceDirectory) throw new Error('使用中的文件夹无法移除，请先切换至其他文件夹。')
    remoteState.workspaces = remoteState.workspaces.filter((entry) => entry !== folder)
    return remoteSnapshot()
  },
  saveCodexRemoteFeishuCredentials: async (request: Parameters<V2Bridge['saveCodexRemoteFeishuCredentials']>[0]) => {
    // App Secret 不记：测试只看主进程收到的是哪个应用。
    record('remote-feishu-save', request.appId)
    if (request.appSecret === 'wrong-secret') throw new Error('飞书应用的 App ID 或 App Secret 不正确，请在飞书开放平台核对后重新填写。')
    remoteState.accountLabel = request.appId
    // 主进程存好新凭据会重启渠道，原来停着的那种毛病跟着没了。
    remoteState.problem = null
    return remoteSnapshot()
  },
  clearCodexRemoteCredentials: async (channel: Parameters<V2Bridge['clearCodexRemoteCredentials']>[0]) => {
    record('remote-clear', channel)
    if (channel === 'weixin') {
      weixinRemote.accountLabel = null
      weixinRemote.enabled = false
      weixinRemote.boundPeer = null
      return remoteSnapshot()
    }
    remoteState.accountLabel = null
    remoteState.enabled = false
    remoteState.pairing = null
    remoteState.boundPeer = null
    return remoteSnapshot()
  },
  reconnectCodexRemoteChannel: async (channel: Parameters<V2Bridge['reconnectCodexRemoteChannel']>[0]) => {
    record('remote-reconnect', channel)
    if (channel === 'feishu' && remoteState.enabled) remoteState.problem = null
    return remoteSnapshot()
  },
  setCodexRemoteChannelEnabled: async (channel: Parameters<V2Bridge['setCodexRemoteChannelEnabled']>[0], enabled: boolean) => {
    record('remote-enable', [channel, enabled])
    if (channel === 'weixin') {
      weixinRemote.enabled = enabled
      return remoteSnapshot()
    }
    remoteState.enabled = enabled
    if (!enabled) remoteState.pairing = null
    return remoteSnapshot()
  },
  startCodexRemotePairing: async (channel: Parameters<V2Bridge['startCodexRemotePairing']>[0]) => {
    record('remote-pair', channel)
    remoteState.pairing = { code: '482915', expiresAt: Date.now() + 10 * 60_000 }
    return remoteSnapshot()
  },
  cancelCodexRemotePairing: async (channel: Parameters<V2Bridge['cancelCodexRemotePairing']>[0]) => {
    record('remote-cancel-pairing', channel)
    remoteState.pairing = null
    return remoteSnapshot()
  },
  unbindCodexRemotePeer: async (channel: Parameters<V2Bridge['unbindCodexRemotePeer']>[0]) => {
    record('remote-unbind', channel)
    remoteState.boundPeer = null
    return remoteSnapshot()
  },
  startWeixinRemoteLogin: async () => {
    record('remote-weixin-login-start')
    weixinRemote.stage = 'code'
    return { loginId: weixinLoginId, phase: 'waiting-scan' as const, qrImage: weixinQrImage, expiresAt: Date.now() + 5 * 60_000, retryAfterMs: 0 }
  },
  pollWeixinRemoteLogin: async (input: Parameters<V2Bridge['pollWeixinRemoteLogin']>[0]) => {
    record('remote-weixin-login-poll', input.verifyCode ?? null)
    if (input.verifyCode !== undefined) {
      if (input.verifyCode !== '2580') return { loginId: input.loginId, phase: 'verify-code-wrong' as const, retryAfterMs: 0 }
      weixinRemote.stage = 'scanned'
      return { loginId: input.loginId, phase: 'scanned' as const, retryAfterMs: 0 }
    }
    if (weixinRemote.stage === 'scanned') {
      // 主进程存好登录信息时推一份新快照，卡片靠它变成「已登录」。
      weixinRemote.stage = 'idle'
      weixinRemote.accountLabel = 'ClawBot decb'
      weixinRemote.boundPeer = { userIdTail: 'c0de', boundAt: Date.parse('2026-11-11T03:40:00Z') }
      pushRemoteSnapshot()
      return { loginId: input.loginId, phase: 'confirmed' as const, retryAfterMs: 0, boundByScan: true }
    }
    // 跟主进程的长轮询一样：手机还没扫，这一次查询就挂着不回。
    await new Promise<void>((resolve) => {
      releaseWeixinScan = resolve
    })
    return { loginId: input.loginId, phase: 'need-verify-code' as const, retryAfterMs: 0 }
  },
  cancelWeixinRemoteLogin: async (loginId: Parameters<V2Bridge['cancelWeixinRemoteLogin']>[0]) => {
    record('remote-weixin-login-cancel', loginId)
    weixinRemote.stage = 'idle'
  },
} satisfies Partial<V2Bridge>
const mcpAuthMethods = {
  listMcpServers: async () => codexMcpServers(mcpAuthStatus),
  loginMcpServer: async (name: string) => {
    record('mcp-login', name)
    const status = await new Promise<string>((resolve) => { mcpLogins.push(resolve) })
    return codexMcpServers(status)
  },
  cancelMcpLogin: async (name: string) => {
    record('mcp-cancel-login', name)
    const stopped = await new Promise<boolean | 'error'>((resolve) => { acknowledgeMcpCancel = resolve })
    if (stopped === 'error') throw new Error('停止授权失败，请重试')
    return stopped
  },
} satisfies Partial<V2Bridge>
// customMarket：Codex 下有一个客户自己加的插件市场，用来看「移除市场」先问一句（D67）。
let customMarkets = [{ name: 'my-market', root: '/Users/me/my-market' }]
const customMarketMethods = {
  listPlugins: async () => ({ plugins: [], marketplaces: customMarkets }),
  removeMarketplace: async (name: string) => {
    record('remove-marketplace', name)
    customMarkets = customMarkets.filter((market) => market.name !== name)
    return { plugins: [], marketplaces: customMarkets }
  },
  // 「添加插件市场」那张表单交上来的：照主进程加给 Codex CLI，清单里多一个。
  addMarketplace: async (input: Parameters<V2Bridge['addMarketplace']>[0]) => {
    record('add-marketplace', input)
    customMarkets = [...customMarkets, { name: 'new-market', root: '/Users/me/new-market' }]
    return { plugins: [], marketplaces: customMarkets }
  },
} satisfies Partial<V2Bridge>
const codexCatalogPlugin = {
  provider: 'codex' as const,
  kind: 'plugin' as const,
  id: 'game-studio@openai-api-curated',
  name: 'Game Studio',
  description: 'Design and prototype browser games',
  installed: false,
  enabled: false,
  scope: null,
  currentVersion: null,
  latestVersion: '0.1.2',
  source: { kind: 'native' as const, locator: 'openai-api-curated', reference: null },
  update: { state: 'unsupported' as const, reason: '扩展尚未安装', checkedAt: null },
  operations: { install: true, uninstall: true, enable: false, disable: false, update: false },
}
let nextKeyGroupsRequest: 'ready' | 'deferred' | 'failed' = 'ready'
// 主进程按原因抛不同的错误（NewApiAuthenticationError 的中文、限流的英文原文……），
// 夹具让用例自己指定原文，才能验证 R-G5 之后这些原因不再被抹成同一句。
let nextKeyGroupsFailure = '分组读取暂时失败，请重试'
let releaseKeyGroups: (() => void) | null = null
window.keyGroupsHarness = {
  requests: 0,
  setGroups(names) { keyGroups = names.map((name) => ({ name, description: name, ratio: 1 })) },
  deferNext() { nextKeyGroupsRequest = 'deferred' },
  failNext(message) {
    nextKeyGroupsRequest = 'failed'
    nextKeyGroupsFailure = message ?? '分组读取暂时失败，请重试'
  },
  release() { releaseKeyGroups?.(); releaseKeyGroups = null },
}
const paymentWindowTerminalListeners = new Set<(event: AccountPaymentWindowTerminalEvent) => void>()
let openPaymentTradeNo: string | null = null
let paymentWindowTerminalSubscriptions = 0
window.paymentTerminalSubscriptions = () => ({
  added: paymentWindowTerminalSubscriptions,
  live: paymentWindowTerminalListeners.size,
})
window.emitPaymentWindowTerminal = (event) => {
  if (event.status === 'success' && event.tradeNo === 'XM-VISUAL-TOPUP') {
    balance.quota = 1400
    balance.displayAmount = 14
  }
  paymentWindowTerminalListeners.forEach((listener) => listener(event))
}
document.documentElement.dataset.theme = query.get('theme') ?? 'light'
document.documentElement.dataset.os = query.get('os') ?? 'win'
document.body.style.margin = '0'
document.body.style.background = 'var(--bg)'
document.body.style.fontFamily = 'var(--font)'
document.body.style.color = 'var(--text)'
document.body.style.fontSize = '14px'
const time = '2026-09-07T01:00:00Z'
const profile = {
  userId: 7,
  username: '本地测试',
  displayName: '本地测试',
  email: 'test@example.invalid',
  group: 'default',
  quota: 1000,
  usedQuota: 100,
  requestCount: 12,
  affCode: 'TEST',
  affCount: 2,
  // noRebate 演从来没赚过返利的账号：可转和累计都是 0。
  // fractionalRebate 配 sub2apiReliability 演历史账号带小数的返利（1 个单位 = 1 美元，余额 F4）。
  affQuota: query.has('noRebate') ? 0 : query.has('fractionalRebate') ? 3.456 : 100,
  affHistoryQuota: query.has('noRebate') ? 0 : 150,
}
const balance = {
  quota: 1000,
  usedQuota: 100,
  quotaPerUnit: 100,
  quotaDisplayType: 'USD',
  usdExchangeRate: 1,
  displayAmount: 10,
}
// remoteLowBalance：外壳那份共享余额只剩 $0.80（手机遥控卡上的余额提醒，YF-12）。别的页不读它，照旧读 getAccountBalance。
const lowBalanceStore: AccountBalanceStore | null = query.has('remoteLowBalance')
  ? (() => {
      const snapshot = { scope: 'fixture', balance: { ...balance, quota: 80 }, loading: false, updatedAt: 1, error: null, reads: 0, networkFailures: 0 }
      return {
        getSnapshot: () => snapshot,
        subscribe: () => () => undefined,
        setScope: () => undefined,
        setVisible: () => undefined,
        refresh: async () => undefined,
        scheduleActivity: () => undefined,
        dispose: () => undefined,
      }
    })()
  : null
let settings: Awaited<ReturnType<V2Bridge['getSettings']>> = {
  version: 2,
  workspace: 'C:/test-project',
  theme: query.get('theme') === 'dark' ? 'dark' : 'light',
  uiSkin: initialSkin,
  reducedMotion: query.has('evidence'),
  checkUpdatesOnStartup: true,
  runDiagnosticsOnStartup: false,
  crashReportingNoticeShown: true,
  usageStatsNoticeShown: true,
}
const capabilities = {
  available: true,
  readable: true,
  readonly: false,
  source: 'sqlite-jsonl' as const,
  reason: '',
  operations: {
    list: true,
    detail: true,
    exportMarkdown: true,
    archive: true,
    restore: true,
  },
}
const session = {
  id: 'codex:session-1',
  nativeId: 'session-1',
  provider: 'codex' as const,
  title: '测试会话',
  cwd: 'C:/test-project',
  model: 'test-model',
  archived: false,
  readonly: false,
  createdAt: 1788742800,
  updatedAt: 1788742800,
  messageCount: 2,
  sourcePath: 'C:/test-session',
  detailAvailable: true,
  cwdExists: true,
}
// 工作目录已经被删掉或搬走的那条记录。CLI 是按目录找回对话的,目录没了就接不上,
// 所以按钮留在原位但按不动。默认不出现,免得改动现有用例看到的那一行。
const missingFolderSession = {
  ...session,
  cwdExists: false,
}
// 同一个工具、同一个目录的第二条(更旧的)记录:「继续对话」是按目录接最近一条,
// 所以只有最近那条该有按钮。默认不出现,免得改动现有用例看到的行数。
const olderSameFolderSession = {
  ...session,
  id: 'codex:session-0',
  nativeId: 'session-0',
  title: '同一目录里更早的会话',
  createdAt: 1788739200,
  updatedAt: 1788739200,
}
const backup = {
  id: 'backup-1',
  provider: 'codex' as const,
  reason: 'manual' as const,
  createdAt: time,
  fileCount: 1,
  existingFileCount: 1,
  totalSize: 128,
  valid: true,
  error: null,
  ...(query.has('backupOtherKey')
    ? { keyOwnership: 'other' as const, keyAccountName: 'old-user' }
    : { keyOwnership: 'current' as const, keyAccountName: null }),
}
// brokenBackup：再加两份校验没过的（R2-2）。一份清单还读得出来，知道是 Codex 的、哪天存的；一份清单读不出来，时间也没有。
type BackupRow = Awaited<ReturnType<V2Bridge['listBackups']>>[number]
const brokenBackups: BackupRow[] = [
  { id: 'backup-torn', provider: 'codex', reason: 'pre-save', createdAt: '2026-09-06T01:00:00Z', fileCount: 0, existingFileCount: 0, totalSize: 0, valid: false, error: '备份文件必须是普通文件' },
  { id: 'backup-unreadable', provider: null, reason: null, createdAt: null, fileCount: 0, existingFileCount: 0, totalSize: 0, valid: false, error: '备份清单不是有效 JSON' },
]
let backupRows: BackupRow[] = empty ? [] : query.has('brokenBackup') ? [backup, ...brokenBackups] : [backup]
// longNames：后台给出不能断行的超长分组名、支付方式名、模型名，看它们撑不撑出卡片（#1133 第 7 条）。
const longName = query.has('longNames') ? 'SuperLongIdentifierWithoutAnySpacesOrBreakOpportunities_20261017_ABCDEFGHIJKLMNOPQRSTUVWXYZ' : ''
const key = {
  id: 1,
  name: 'Test key',
  maskedKey: 'sk-****abcd',
  group: longName ? `default-${longName}` : 'default',
  status: 1,
  remainQuota: 1000,
  unlimitedQuota: false,
  usedQuota: 10,
  createdAt: time,
  expiredAt: null as string | null,
  accessedAt: time,
}
// 「按工具分账」按托管 Key 的固定名称认工具，夹具照搬真实命名：一把有上限、
// 一把不限额，另外两个工具还没签发过，这样四种格子在一张表里都能看到。
// 撤销工具在用的 Key：keyInUse 让那把 Test key 标成 Claude Code 在用；
// replaceFails=N 让自动换新的前 N 次失败，好看到「重新更换」那条出路。
const keyInUse = query.has('keyInUse')
let replaceFailures = Number(query.get('replaceFails') ?? 0)
// replaceSkipped：那个工具的配置是手填的，自动换新把它跳过（#478）。
const replaceSkipped = query.has('replaceSkipped')
// replaceExpired：在用的那把已过有效期（KEY-04），不点「确认更换」就停在主进程那句；expiredKeyTools：从首页「前往确认」进来。
const replaceExpired = query.has('replaceExpired')
// revokeHold：撤销密钥的请求挂着不回，好看执行中这几秒弹窗还能不能关（#1099 第 2 条）。
let releaseHeldRevoke: (() => void) | undefined
window.releaseRevoke = () => { releaseHeldRevoke?.(); releaseHeldRevoke = undefined }
async function rewriteKey(provider: ProviderId, options?: KeyRewriteOptions) {
  record('rewriteKey', options?.confirmExpiredReplacement ? [provider, 'confirm'] : provider)
  if (replaceSkipped) throw new KeyRewriteSkippedError([{ provider, reason: 'manual', message: 'Claude Code 保留手动填写的密钥' }])
  if (replaceExpired && !options?.confirmExpiredReplacement) throw new Error(inheritedKeyExpiredMessage)
  if (replaceFailures <= 0) return true
  replaceFailures--
  return false
}
// keyCount=N：N 把普通 Key，按真实接口那样分页，撤销会真的少一把（#496）。
const pagedKeys = query.has('keyCount')
  ? Array.from({ length: Number(query.get('keyCount')) }, (_, index) => ({ ...key, id: 100 + index, name: `paged-key-${index + 1}` }))
  : null
const managedKeys = query.has('managedKeys')
  ? [
      { ...key, id: 11, name: 'xingmang-desktop-claude', group: 'Claude-MAX', unlimitedQuota: false, remainQuota: 1200, usedQuota: 600 },
      { ...key, id: 12, name: 'xingmang-desktop-codex', group: 'GPT', unlimitedQuota: true, remainQuota: 0, usedQuota: 200 },
    ]
  : null
// stoppedKeys：一把网页上停用的、一把过了到期时间的、一把正常的，看「启用」摆在哪几行、点了怎样（总单 Q2）。
// 到期那把照主进程 enableKey 的规矩不给开，回同一句话。
const stoppedKeys = query.has('stoppedKeys')
  ? [
      { ...key, id: 21, name: 'disabled-key', status: 2, unlimitedQuota: true, remainQuota: 0 },
      { ...key, id: 22, name: 'expired-key', status: 3, expiredAt: '2026-01-01T00:00:00.000Z' },
      { ...key },
    ]
  : null
window.changeKeyElsewhere = (id, patch) => {
  const stored = managedKeys?.find((entry) => entry.id === id)
  if (stored) Object.assign(stored, patch)
}
let activeUserId = 7
let taskReads = 0
let detailReads = 0
// ?sessionsReadFailed：进页那一次（列表和上面那排数量各读一次）Claude Code 有记录没读出来，「重新读取」之后读全了。
let sessionListReads = 0
const nativeConfig = {
  exists: true,
  hasApiKey: true,
  matchesRelay: true,
  configurationOwnership: 'account' as const,
  baseUrl: 'https://xm.solov.cc',
  actualBaseUrl: 'https://xm.solov.cc',
  model: 'fixture-model',
  apiKeyPreview: 'sk-***',
  dataDirectory: 'C:/test-config',
  dataDirectoryExists: true,
  files: [],
  updatedAt: null,
}
const configs: Awaited<ReturnType<V2Bridge['getConfig']>> = {
  workspace: 'C:/test-project',
  providers: {
    claude: { ...nativeConfig },
    codex: { ...nativeConfig, codexAuthMode: 'chatgpt' },
    gemini: { ...nativeConfig },
    grok: { ...nativeConfig },
  },
}
const cliStatus = {
  installed: true,
  version: '1',
  path: 'C:/test-tool',
  installDirectory: 'C:/test-tools',
  latestVersion: '1',
  updateAvailable: false,
  uninstall: { available: true, reason: null, manualCommand: null },
}
const systemSnapshot: Awaited<ReturnType<V2Bridge['scanSystem']>> = {
  checkedAt: time,
  network: {
    publicIp: null,
    countryCode: null,
    region: 'unknown',
    checkedAt: time,
    error: null,
  },
  runtime: {
    node: { ...cliStatus },
    npm: { ...cliStatus },
    python: { ...cliStatus },
    git: { ...cliStatus },
  },
  clis: {
    claude: { ...cliStatus },
    codex: { ...cliStatus },
    gemini: { ...cliStatus },
    // 部分同步失败那条要两个能勾的工具：Gemini CLI 下线后由装好的 Grok CLI 顶上。
    grok: { ...cliStatus, installed: query.has('partial') },
  },
  desktopApps: {
    codex: {
      ...cliStatus,
      appVersion: '1',
      mirrorVersion: null,
      mirrorUpdateAvailable: false,
      mirrorError: null,
      running: false,
    },
  },
}
// 「插件」页（page=extensions）一次读齐三种：每家装了哪些、官方市场里还能装哪些。
// hubRemoved 记下「从所有工具里移除」卸掉的，下一次读列表就不再有它（extensionOk 时）。
const hubRemoved = new Set<string>()
function hubItem(
  provider: 'claude' | 'codex' | 'grok',
  kind: 'mcp' | 'skill' | 'plugin',
  id: string,
  name: string,
  description: string,
  installed: boolean,
) {
  return {
    provider,
    kind,
    id,
    name,
    description,
    installed,
    enabled: installed,
    scope: installed ? ('user' as const) : null,
    currentVersion: installed ? '1.0.0' : null,
    latestVersion: '1.0.0',
    source: { kind: kind === 'skill' ? ('local' as const) : ('native' as const), locator: kind === 'skill' ? `C:/skills/${id}/SKILL.md` : null, reference: null },
    update: installed ? { state: 'up-to-date' as const, reason: '已是最新', checkedAt: time } : { state: 'unsupported' as const, reason: '扩展尚未安装', checkedAt: null },
    operations: { install: true, uninstall: true, enable: installed, disable: installed, update: false },
  }
}
function hubItems(provider: Parameters<V2Bridge['listProviderExtensions']>[0]) {
  if (empty) return provider === 'codex' && codexCatalogReady ? [codexCatalogPlugin] : []
  const claudeMarket = [
    ['supabase', 'Supabase', 'Database operations, auth, storage and realtime'],
    ['vercel', 'Vercel', 'Manage deployments, check build status'],
    ['stripe', 'Stripe', 'Stripe development plugin for Claude'],
    ['cloudflare', 'Cloudflare', 'Build and deploy on Cloudflare Workers'],
    ['datadog', 'Datadog', 'Query logs, metrics and traces'],
  ] as const
  const codexMarket = [
    ['linear', 'Linear', 'Plan and build products'],
    ['figma', 'Figma', 'Figma design-to-code workflows'],
    ['twilio-developer-kit', 'Twilio Developer Kit', 'Build, debug and ship on Twilio'],
    ['temporal', 'Temporal', 'Develop with Temporal'],
  ] as const
  // 下面几个开关各给某一家多放一条，用例拿它看某一种情况：
  // claudeMcp=名字 / codexMcp=名字 / grokMcp=名字：那一家「我的（全局）」里自己加的一条连接（看「装到别的工具」、同名不换掉）；
  // mcpAuth：Codex 里也有「测试连接」，要登录授权；scopedExtensions：Claude 仅在当前项目中使用的插件（local）；
  // pluginUpdate：Claude 的 code-review 有新版本。
  const extra = (target: 'claude' | 'codex' | 'grok', key: string) => {
    const name = query.get(key)
    return name ? [hubItem(target, 'mcp', name, name, '', true)] : []
  }
  const codeReview = hubItem('claude', 'plugin', 'code-review@claude-plugins-official', 'code-review', '', true)
  const items =
    provider === 'claude'
      ? [
          hubItem('claude', 'mcp', 'browser', 'browser', '', true),
          hubItem('claude', 'mcp', 'files', 'files', '', true),
          hubItem('claude', 'mcp', 'test-extension', '测试连接', '本机测试连接', true),
          ...extra('claude', 'claudeMcp'),
          query.has('pluginUpdate')
            ? {
                ...codeReview,
                latestVersion: '1.1.0',
                update: { state: 'update-available' as const, reason: '发现新版本', checkedAt: time },
                operations: { ...codeReview.operations, update: true },
              }
            : codeReview,
          ...(query.has('scopedExtensions') ? [{ ...hubItem('claude', 'plugin', 'local-plugin', '本项目插件', '只在这一档里出现', true), scope: 'local' as const }] : []),
          hubItem('claude', 'skill', 'test-skill', '测试技能', '本机测试技能', true),
          ...claudeMarket.map(([id, name, line]) => hubItem('claude', 'plugin', `${id}@claude-plugins-official`, name, line, false)),
        ]
      : provider === 'codex'
        ? [
            hubItem('codex', 'mcp', 'browser', 'browser', '', true),
            ...(query.has('mcpAuth') ? [hubItem('codex', 'mcp', 'test-extension', '测试连接', '本机测试连接', true)] : []),
            ...extra('codex', 'codexMcp'),
            hubItem('codex', 'plugin', 'sentry@openai-api-curated', 'Sentry', 'Inspect recent Sentry issues and events', true),
            ...codexMarket.map(([id, name, line]) => hubItem('codex', 'plugin', `${id}@openai-api-curated`, name, line, false)),
            ...(codexCatalogReady ? [codexCatalogPlugin] : []),
          ]
        : extra('grok', 'grokMcp')
  return items.filter((item) => !hubRemoved.has(`${provider}:${item.kind}:${item.id}`))
}
// claudeMcpUnread：Claude Code 的 ~/.claude.json 读坏了，连接照列、全局那层说不准有没有同名（看加连接时停下）。
const claudeMcpUnreadScopes: Array<'user' | 'local'> = ['user', 'local']
// 「插件」页读的列表；listProviderExtensions 先记一笔再交给它，用例数得出读了几次。
function extensionList(provider: Parameters<V2Bridge['listProviderExtensions']>[0]) {
  return {
    provider,
    checkedAt: time,
    capabilities: {
      mcp: provider === 'claude' && query.has('claudeMcpUnread')
        ? { list: true, reason: null, unreadScopes: claudeMcpUnreadScopes }
        : { list: true, reason: null },
      skill: { list: true, reason: null },
      plugin: { list: true, reason: null },
    },
    warnings: [],
    // 缺 Python 的机器是多数：添加 uvx 型连接前那条提示就是靠它出的。
    runtimes: { python: false, uv: false },
    ...(provider === 'codex'
      ? { marketplace: { name: 'openai-api-curated', registered: codexCatalogReady, reason: null } }
      : {}),
    items: hubItems(provider),
  }
}
const apiMethods = {
  onInstallProgress: () => () => undefined,
  onCodexDesktopInstallProgress: () => () => undefined,
  onNodeRuntimeInstallProgress: () => () => undefined,
  onPythonRuntimeInstallProgress: () => () => undefined,
  onCodexDesktopLaunchProgress: () => () => undefined,
  // 「开发票」只叫主进程开开票窗口，不带参数；invoiceFail 时与主进程那条通道抛错一样。
  openAccountInvoicePortal: async (...args: unknown[]) => {
    record('open-invoice-portal', args)
    if (query.has('invoiceFail')) throw new Error("Error invoking remote method 'account:open-invoice-portal': Error: 开票中心打开失败，请稍后重试；如仍无法打开，请联系客服。")
  },
  onExternalClientLaunchProgress: () => () => undefined,
  getAccountSession: async () => ({
    authenticated: true,
    ...(query.has('sub2apiReliability') ? { siteId: 'solov-api' as const, realmId: 'api-account' as const, capabilities: {
      supportsRegistration: false, supportsPasswordReset: false, supportsKeyManagement: true, supportsUsage: true,
      supportsBilling: true, supportsSubscriptions: true, supportsProfileUpdate: true, supportsSessionManagement: false,
      supportsAutoKeyProvision: true, supportsAccountSession: true, supportsSubscriptionPreference: false,
      supportsSubscriptionPayment: false, supportsSubscriptionBalancePurchase: false, supportsDashboard: true,
      supportsDashboardTrends: false, supportsTasks: false,
    } } : {}),
    account: {
      userId: activeUserId,
      username: profile.username,
      group: 'default',
      role: 1,
      quota: 1000,
      usedQuota: 100,
    },
  }),
  getAccountProfile: async () => {
    record('get-profile')
    if (fail === 'profile' || failingOnce('profile')) throw new Error('账号资料服务暂时不可用')
    const read = { ...profile, userId: activeUserId }
    if (deferNextProfileRead) {
      deferNextProfileRead = false
      await new Promise<void>((resolve) => { releaseProfileRead = resolve })
    }
    return read
  },
  updateAccountDisplayName: async (input: { displayName: string }) => {
    record('update-display-name', input)
    profile.displayName = input.displayName
    return { updated: true as const }
  },
  transferAccountAffiliateQuota: async (input: { quota: number }) => {
    record('transfer-affiliate-quota', input)
    // 历史账号的后台只收和可转返利一分不差的全额，差一点就拒（同 sub2api-relay-backend.ts）。
    if (query.has('sub2apiReliability') && Math.abs(input.quota - profile.affQuota) > 1e-9) {
      throw new Error('返利只能一次性全部转入，请使用当前可转余额')
    }
    profile.affQuota -= input.quota
  },
  getAccountBalance: async () => { record('get-balance'); return { ...balance, ...(query.has('sub2apiReliability') ? { quotaPerUnit: 1 } : {}) } },
  listSavedAccounts: async () => [
    {
      id: 'saved-test',
      origin: 'https://xm.solov.cc',
      userId: 7,
      username: '本地测试',
      updatedAt: time,
    },
    ...(query.has('sync')
      ? [
          {
            id: 'saved-target',
            origin: 'https://xm.solov.cc',
            userId: 8,
            username: '目标账号',
            updatedAt: time,
          },
        ]
      : []),
  ],
  getConfig: async () => configs,
  scanSystem: async (force?: boolean) => {
    record('scan-sync', force)
    return systemSnapshot
  },
  switchSavedAccount: async (id: string) => {
    record('switch-account', id)
    // 与主进程 SAVED_EXPIRED 同一句（electron/realm-account.ts）。
    if (fail === 'switch') throw new Error('该已保存账号的登录已失效，当前账号未变化。请点击「重新登录该账号」重新登录。')
    activeUserId = 8
    for (const config of Object.values(configs.providers)) {
      if (config.configurationOwnership === 'account') config.configurationOwnership = 'unknown'
    }
    if (query.has('revalidate')) configs.providers.grok.matchesRelay = false
    return {
      authenticated: true,
      account: {
        userId: 8,
        username: '目标账号',
        group: 'default',
        role: 1,
        quota: 1000,
        usedQuota: 0,
      },
    }
  },
  configureManagedCliKeys: async (
    input: Parameters<V2Bridge['configureManagedCliKeys']>[0],
  ) => {
    record('sync-config', input)
    if (input.intent !== 'explicit' || input.providers.length !== 1) throw new Error('显式同步必须逐个工具确认')
    const configured = input.providers.filter((id) => !query.has('partial') || id !== 'grok')
    for (const provider of configured) configs.providers[provider].configurationOwnership = 'account'
    return {
      configured,
      failed:
        query.has('partial') && input.providers.includes('grok')
          ? [
              {
                provider: 'grok' as const,
                message: 'Grok 配置文件正在使用',
              },
            ]
          : [],
    }
  },
  getAccountKeys: async (input?: { page?: number; pageSize?: number; keyword?: string }) => {
    // 额度上限卡按 100 一页翻（loadManagedCliKeys），密钥列表按 20；概览数把数也按 100，测试要等概览读完再设。
    if (input?.pageSize === 100 && failingOnce('toolKeyLimits')) throw new Error('密钥服务暂时不可用')
    if (pagedKeys) {
      const page = input?.page ?? 1
      const pageSize = input?.pageSize ?? 20
      // 与主进程 searchAccountKeys 一样：带搜索词时在整张列表里筛完再分页（#495）。
      const needle = input?.keyword?.toLowerCase()
      if (needle) record('searchAccountKeys', input?.keyword)
      const matched = needle ? pagedKeys.filter((entry) => `${entry.name} ${entry.group}`.toLowerCase().includes(needle)) : pagedKeys
      return { page, pageSize, total: matched.length, keys: matched.slice((page - 1) * pageSize, page * pageSize) }
    }
    return {
      page: 1,
      pageSize: 20,
      total: empty ? 0 : (stoppedKeys ?? managedKeys)?.length ?? 1,
      // 每次读都给一份新的，跟真的跨进程一样：页面手里那份不会跟着夹具里存的悄悄变。
      keys: empty ? [] : (stoppedKeys ?? managedKeys)?.map((entry) => ({ ...entry })) ?? [keyInUse ? { ...key, managedProvider: 'claude' as const, ...(replaceExpired ? { expiredAt: '2020-01-01T00:00:00.000Z' } : {}) } : key],
    }
  },
  updateAccountKey: async (input: Parameters<V2Bridge['updateAccountKey']>[0]) => {
    record('updateAccountKey', input)
    // managedKeys 那几把照真后台整条覆盖，下一次读就是写进去的样子；不限额时后台留着原来的剩余额度。
    const stored = managedKeys?.find((entry) => entry.id === input.id)
    if (stored) Object.assign(stored, {
      name: input.name,
      group: input.group,
      unlimitedQuota: input.unlimitedQuota,
      remainQuota: input.unlimitedQuota ? stored.remainQuota : input.remainQuota,
      expiredAt: input.expiredTime === -1 ? null : new Date(input.expiredTime * 1000).toISOString(),
    })
  },
  enableAccountKey: async (id: number) => {
    record('enableAccountKey', id)
    const stored = stoppedKeys?.find((entry) => entry.id === id)
    if (stored?.expiredAt) throw new Error(accountKeyEnableExpiredMessage)
    if (stored) stored.status = 1
  },
  revokeAccountKey: async (id: number) => {
    record('revokeAccountKey', id)
    if (query.has('revokeHold')) await new Promise<void>((resolve) => { releaseHeldRevoke = resolve })
    const index = pagedKeys?.findIndex((entry) => entry.id === id) ?? -1
    if (pagedKeys && index >= 0) pagedKeys.splice(index, 1)
  },
  getAccountUsableGroups: async () => {
    window.keyGroupsHarness.requests++
    const groups = keyGroups.map((group) => ({ ...group }))
    const state = nextKeyGroupsRequest
    nextKeyGroupsRequest = 'ready'
    if (state === 'failed') throw new Error(nextKeyGroupsFailure)
    if (state === 'deferred') await new Promise<void>((resolve) => { releaseKeyGroups = resolve })
    return groups
  },
  getAccountDashboard: async (input: { startTimestamp?: number; endTimestamp?: number }) => {
    record('get-dashboard', input)
    if (fail === 'dashboard') throw new Error('用量服务暂时不可用')
    return {
    startTimestamp: 1,
    endTimestamp: 2,
    buckets: [],
    models: [],
    // usageDetail=sub-cent：一天只花 $0.0032，看柱子和日均不再写成 $0.00（D53）。
    quota: query.get('usageDetail') === 'sub-cent' ? 0.32 : 500,
    count: 11,
    tokens: 2000,
    discardedCount: 0,
    ...(query.has('sub2apiReliability') ? { coverage: 'all-time-summary' as const } : {}),
  } },
  getAccountPriceList: async () => {
    record('get-price-list')
    if (fail === 'prices') throw new Error('价目暂时不可用')
    return { rows: [
      { model: 'gpt-image-2', group: '图片模型', kind: 'call' as const, perCall: 0.06 },
      { model: 'claude-tiered', group: 'Claude', kind: 'tiered' as const },
      { model: 'gpt-5.6-sol', group: 'GPT', kind: 'token' as const, input: 1.25, output: 10 },
    ] }
  },
  getAccountTasks: async () => {
    if (fail === 'tasks') throw new Error('任务服务暂时不可用')
    const completed = ++taskReads > 1
    return {
      page: 1,
      pageSize: 20,
      total: query.has('taskTransition') ? 1 : 0,
      tasks: query.has('taskTransition')
        ? [
            {
              id: 44,
              taskId: 'fixture-task',
              platform: 'video',
              group: 'default',
              quota: 10,
              action: 'video',
              status: completed ? 'SUCCESS' : 'IN_PROGRESS',
              failReason: '',
              resultUrl: completed
                ? 'https://cdn.upstream.example.test/fixture-task.mp4'
                : '',
              submitAt: time,
              startAt: time,
              finishAt: completed ? time : '',
              progress: completed ? '100%' : '50%',
              originModelName: 'test-video',
              upstreamModelName: 'test-video',
            },
          ]
        : [],
    }
  },
  getAccountUsage: async (input: Parameters<V2Bridge['getAccountUsage']>[0]) => {
    record('query-usage', input)
    if (fail === 'usage') throw new Error('调用记录服务暂时不可用')
    if (query.get('usageDetail') === 'billing-sources') {
      const records = usageBillingFixtures()
      return { page: 1, pageSize: 20, total: records.length, records, stats: { quota: 0, rpm: 0, tpm: 0 } }
    }
    // usagePages：三页明细（每页 20 条），看翻页以后换时间范围会不会回第一页。
    if (query.has('usagePages')) return {
      page: input.page ?? 1,
      pageSize: 20,
      total: 60,
      records: Array.from({ length: 20 }, (_, index) => ({ ...usageDetailFixture('tiered'), id: (input.page ?? 1) * 100 + index })),
      stats: { quota: 0, rpm: 0, tpm: 0 },
    }
    return {
    page: 1,
    pageSize: 20,
    total: query.has('usageDetail') ? 1 : 0,
    records: query.has('usageDetail')
      ? [{ ...usageDetailFixture(query.get('usageDetail') || 'tiered'), ...(longName ? { modelName: `gpt-${longName}` } : {}) }]
      : [],
    stats: { quota: 0, rpm: 0, tpm: 0 },
  } },
  getAccountTopupOrders: async (
    input: Parameters<V2Bridge['getAccountTopupOrders']>[0],
  ) => {
    record('query-orders', input)
    if (fail === 'orders') throw new Error('订单服务暂时不可用')
    return {
      page: 1,
      pageSize: 20,
      total: 1,
      orders: [
        {
          id: 2,
          amount: 10,
          money: 10,
          tradeNo: 'TEST-ORDER',
          paymentMethod: 'stripe',
          paymentProvider: 'stripe',
          createdAt: time,
          completedAt: time,
          status: 'success' as const,
        },
      ],
    }
  },
  getAccountTopupInfo: async () => {
    record('get-topup-info')
    if (fail === 'topup') throw new Error('充值服务暂时不可用')
    return {
    onlineTopupEnabled: true,
    stripeTopupEnabled: true,
    creemTopupEnabled: false,
    waffoPancakeTopupEnabled: false,
    redemptionEnabled: true,
    paymentComplianceConfirmed: true,
    paymentComplianceTermsVersion: '1',
    // noPayment：后台一个支付渠道都没开，只能用充值码兑换。
    // Stripe 只给订阅结账用，充值表单只摆易支付的渠道（B30）：默认那份两样都有，充值用支付宝、
    // 有 Stripe 价格的套餐照旧先摆 Stripe。stripeOnly：后台只开了 Stripe，充值表单没有能用的渠道。
    paymentMethods: query.has('noPayment') ? [] : query.has('stripeOnly')
      ? [
          {
            name: 'Stripe',
            type: 'stripe',
            provider: 'stripe' as const,
            color: null,
            icon: null,
            minTopup: 1,
          },
        ]
      : query.has('multiPayment')
      ? [
          {
            name: 'Stripe',
            type: 'stripe',
            provider: 'stripe' as const,
            color: null,
            icon: null,
            minTopup: 1,
          },
          {
            name: '支付宝',
            type: 'alipay',
            provider: 'epay' as const,
            color: null,
            icon: null,
            minTopup: 1,
          },
          {
            name: '微信支付',
            type: 'wxpay',
            provider: 'epay' as const,
            color: null,
            icon: null,
            minTopup: 20,
          },
        ]
      : [
          {
            name: longName ? `Stripe-${longName}` : 'Stripe',
            type: 'stripe',
            provider: 'stripe' as const,
            color: null,
            icon: null,
            minTopup: 1,
          },
          {
            name: longName ? `支付宝-${longName}` : '支付宝',
            type: 'alipay',
            provider: 'epay' as const,
            color: null,
            icon: null,
            minTopup: 1,
          },
        ],
    // highMinimum：最低充值额比默认那档 10 还高。
    minTopup: query.has('highMinimum') || topupMinimumRaised ? 20 : 1,
    amountOptions: [10, 20],
    discounts: fixtureTopupDiscounts(),
    topupLink: null,
  } },
  quoteAccountTopupAmount: async (
    input: Parameters<V2Bridge['quoteAccountTopupAmount']>[0],
  ) => {
    if (holdNextTopupQuote) {
      holdNextTopupQuote = false
      record('quote-topup-held', input)
      await new Promise<void>((resolve, reject) => {
        heldTopupQuote = { release: resolve, fail: (message) => reject(new Error(message)) }
      })
    }
    return {
      amount: input.amount,
      payableAmount: topupPromotionRunning() && input.amount === 20 ? 16 : input.amount,
    }
  },
  createAccountTopupPayment: async (
    input: Parameters<V2Bridge['createAccountTopupPayment']>[0],
  ) => {
    record('create-topup-payment', input)
    await holdPaymentIfAsked()
    if (query.has('fastPayment')) window.emitPaymentWindowTerminal({ status: 'success', tradeNo: 'XM-VISUAL-TOPUP' })
    // fail=topupPayment：后台没建成这笔充值订单（M3）。
    if (fail === 'topupPayment') throw new Error('充值服务暂时不可用')
    openPaymentTradeNo = 'XM-VISUAL-TOPUP'
    return { opened: true as const, tradeNo: 'XM-VISUAL-TOPUP' }
  },
  // 和主进程一样：窗口里有能查的订单，关窗就报「已关闭、还在确认」，再接着在后台问。
  closeAccountPaymentWindow: async () => {
    record('close-payment-window')
    const tradeNo = openPaymentTradeNo
    openPaymentTradeNo = null
    if (tradeNo) window.emitPaymentWindowTerminal({ status: 'closed', tradeNo, confirming: true })
  },
  redeemAccountTopupCode: async (code: string) => {
    record('redeem-code', code)
    if (fail === 'redeem') throw new Error('充值码无效或已被使用')
    const type = query.get('redemptionType')
    if (type === 'subscription' || type === 'concurrency') return { type, quotaAdded: 0 }
    return { quotaAdded: 5 }
  },
  getAccountSubscriptionPlans: async () => query.has('subscriptionExternal') && !externalPlanRemoved ? [{
    id: 1,
    title: '外部订阅',
    subtitle: '测试外部支付状态',
    priceAmount: 29,
    currency: 'CNY',
    durationUnit: 'month' as const,
    durationValue: 1,
    customSeconds: 0,
    allowBalancePay: false,
    allowWalletOverflow: false,
    maxPurchasePerUser: 1,
    totalAmount: 1000,
    upgradeGroup: 'default',
    downgradeGroup: 'default',
    quotaResetPeriod: 'monthly' as const,
    quotaResetCustomSeconds: 0,
    stripePriceId: 'stripe-price',
    creemProductId: null,
    waffoPancakeProductId: null,
    ...externalPlanPatch,
  }] : [],
  createAccountSubscriptionPayment: async (
    input: Parameters<V2Bridge['createAccountSubscriptionPayment']>[0],
  ) => {
    record('create-subscription-payment', input)
    await holdPaymentIfAsked()
    openPaymentTradeNo = 'XM-VISUAL-SUBSCRIPTION'
    return {
      opened: true as const,
      tradeNo: 'XM-VISUAL-SUBSCRIPTION',
      expiresAt: '2026-09-07T13:30:00+08:00',
    }
  },
  purchaseAccountSubscriptionWithBalance: async (planId: number) => {
    record('purchase-subscription-balance', planId)
    await holdPaymentIfAsked()
    return { purchased: true as const }
  },
  getAccountSubscriptionSelf: async () => {
    record('get-subscriptions')
    if (fail === 'subscriptions' || failingOnce('subscriptions')) throw new Error('订阅服务暂时不可用')
    if (query.has('sub2apiReliability')) return {
      billingPreference: null, activeSubscriptions: [], allSubscriptions: [{
        id: 4, planId: 1, groupName: '周期订阅', status: 'active', source: 'sub2api', amountTotal: null, amountUsed: null,
        startedAt: time, endsAt: '2026-10-01T00:00:00Z', nextResetAt: null, quotaPeriods: [
          { period: 'daily' as const, limit: 5, used: 1, limitState: 'limited' as const, windowStartedAt: null },
          { period: 'weekly' as const, limit: 20, used: 4, limitState: 'limited' as const, windowStartedAt: null },
          { period: 'monthly' as const, limit: null, used: 12, limitState: 'unknown' as const, windowStartedAt: null },
        ],
      }],
    }
    // 两个账号后台报回来的各种订阅状态，外加一个界面不认识的。
    if (query.has('subscriptionStates')) return {
      billingPreference: 'subscription_first' as const,
      activeSubscriptions: [],
      allSubscriptions: ([['月卡一号', 'active'], ['月卡二号', 'expired'], ['月卡三号', 'cancelled'], ['月卡四号', 'suspended'], ['月卡五号', 'paused']] as const).map(([groupName, status], index) => ({
        id: 10 + index, planId: 1, groupName, status, source: 'order', amountTotal: 1000, amountUsed: 100,
        startedAt: time, endsAt: '2026-10-01T00:00:00Z', nextResetAt: null,
      })),
    }
    return {
    billingPreference: fixtureBillingPreference(),
    activeSubscriptions: [],
    allSubscriptions: [],
  } },
  getAccountLoginSessions: async () => {
    if (fail === 'devices') throw new Error('设备服务暂时不可用')
    return [
      {
        sid: 'device-1',
        current: true,
        loginMethod: 'password',
        ip: '127.0.0.1',
        userAgent: 'Test browser',
        createdAt: time,
        lastActiveAt: time,
        expiresAt: time,
      },
      // otherDevice：同一个账号还在另一台电脑上登着。
      ...(query.has('otherDevice')
        ? [{
            sid: 'device-2',
            current: false,
            loginMethod: 'password',
            ip: '10.0.0.2',
            userAgent: 'Other browser',
            createdAt: time,
            lastActiveAt: time,
            expiresAt: time,
          }]
        : []),
    ]
  },
  listAccountKeyModels: async () => ['test-model'],
  copyAccountKey: async (id: number) => record('copy-key', id),
  createAccountKey: async (
    input: Parameters<V2Bridge['createAccountKey']>[0],
  ) => record('create-key', input),
  saveConfigWithAccountKey: async (
    input: Parameters<V2Bridge['saveConfigWithAccountKey']>[0],
  ) => {
    record('configure-key', input)
    throw new Error('配置写入失败，原配置已保留')
  },
  listProviderSessions: async (input?: Parameters<V2Bridge['listProviderSessions']>[0]) => {
    // 「同时搜索对话内容」：只在勾上时记一笔，别的用例看到的调用照旧；搜「没说过」时一条都不给。
    if (input?.searchContent) record('list-sessions-content', { search: input.search, searchContent: input.searchContent })
    const none = empty || Boolean(input?.searchContent && input.search === '没说过')
    sessionListReads += 1
    const readFailed = query.has('sessionsReadFailed') && sessionListReads <= 2
    return {
    items: none ? [] : query.has('sameFolder') ? [session, olderSameFolderSession]
      : query.has('missingFolder') ? [missingFolderSession] : [session],
    total: none ? 0 : query.has('sameFolder') ? 2 : 1,
    page: 1,
    pageSize: 20,
    pages: 1,
    stats: {
      total: 1,
      byProvider: { codex: 1, claude: 0, gemini: 0, grok: 0 },
    },
    capabilities: {
      codex: { ...capabilities, provider: 'codex' as const },
      claude: { ...capabilities, provider: 'claude' as const, ...(readFailed ? { readFailed: true } : {}) },
      gemini: { ...capabilities, provider: 'gemini' as const },
      grok: { ...capabilities, provider: 'grok' as const },
    },
    }
  },
  getProviderSessionDetail: async () => {
    detailReads += 1
    if (query.has('detailFailure') && detailReads === 1)
      throw new Error('会话详情暂时不可读')
    if (query.has('turnActivity')) {
      return {
        session,
        messages: [
          { role: 'user', text: '帮我把测试修好', timestamp: time },
          {
            role: 'assistant',
            text: '测试已经修好了',
            timestamp: time,
            activity: { commands: 3, commandNames: ['npm', 'git'], fileCount: 2, files: ['sum.ts', 'sum.test.ts'], failedSteps: 1 },
          },
        ],
        messageStats: { total: 2, user: 1, assistant: 1, system: 0, other: 0, invalidLines: 0 },
        messagesTruncated: false,
        sourceTruncated: false,
      }
    }
    return {
      session,
      messages: [{ role: 'user', text: '这是一条测试消息', timestamp: time }],
      messageStats: {
        total: 1,
        user: 1,
        assistant: 0,
        system: 0,
        other: 0,
        invalidLines: 0,
      },
      messagesTruncated: false,
      sourceTruncated: false,
    }
  },
  archiveSession: async (id: string) => {
    record('archive', id)
    throw new Error('测试归档失败')
  },
  exportProviderSession: async (id: string) => {
    record('export-session', id)
    return null
  },
  launchCli: async (
    provider: Parameters<V2Bridge['launchCli']>[0],
    workspace: string,
    mode?: Parameters<V2Bridge['launchCli']>[2],
    sessionId?: Parameters<V2Bridge['launchCli']>[3],
  ) => {
    record('launch-cli', sessionId === undefined ? { provider, workspace, mode } : { provider, workspace, mode, sessionId })
    return {}
  },
  listProviderExtensions: async (
    provider: Parameters<V2Bridge['listProviderExtensions']>[0],
  ) => {
    record('list-extensions', provider)
    return extensionList(provider)
  },
  ensureProviderMarketplace: async (
    provider: Parameters<V2Bridge['ensureProviderMarketplace']>[0],
  ) => {
    record('ensure-marketplace', provider)
    codexCatalogAttempts += 1
    if (query.has('codexCatalogOffline') && codexCatalogAttempts === 1)
      throw new Error('插件目录下载失败，当前网络无法连接或速度过慢。请稍后再次点击「下载插件目录」，或更换网络后重试。')
    codexCatalogReady = true
    return api.listProviderExtensions(provider)
  },
  // Windows 是唯一由本应用代装 Python 的平台，那颗按钮只在这里出得来。
  getPlatformCapabilities: async () => platformCapabilitiesFor('win32', 'x64'),
  checkProviderMcpHealth: async (
    provider: Parameters<V2Bridge['checkProviderMcpHealth']>[0],
  ) => {
    record('mcp-health', provider)
    mcpHealthAttempts += 1
    if (query.has('mcpHealthFail') && mcpHealthAttempts === 1) throw new Error('连接检测没有跑完')
    return {
      provider,
      checkedAt: time,
      supported: true,
      reason: null,
      entries: [
        { id: 'test-extension', state: 'failed' as const, detail: '启动失败：找不到 uvx' },
      ],
    }
  },
  installPythonRuntime: async () => {
    record('install-python')
    throw new Error('测试环境不装 Python')
  },
  mutateProviderExtension: async (
    input: Parameters<V2Bridge['mutateProviderExtension']>[0],
  ) => {
    record('extension', input)
    if (query.has('extensionHold') && input.action !== 'uninstall') await new Promise<void>((resolve) => { releaseHeldExtension = resolve })
    // extensionOk：改动照常成功，用来看成功以后那句提示。
    if (query.has('extensionOk')) {
      if (input.action === 'uninstall') hubRemoved.add(`${input.provider}:${input.kind}:${input.id}`)
      return extensionList(input.provider)
    }
    throw new Error('扩展操作失败，已有配置保留')
  },
  // Codex 插件的开关走它自己的接口（主进程改 config.toml），不走上面那条通用的扩展改动。
  togglePlugin: async (selector: string, enabled: boolean) => {
    record('toggle-plugin', [selector, enabled])
    if (query.has('extensionOk')) return { plugins: [], marketplaces: [] }
    throw new Error('扩展操作失败，已有配置保留')
  },
  // Codex 的连接走它自己的原生接口；夹具只记下收到了什么。
  addMcpServer: async (input: Parameters<V2Bridge['addMcpServer']>[0]) => {
    record('add-mcp', input)
    return []
  },
  // 「也装到别的工具」：只收名字，连接本身由主进程读。copyMcpFail=工具：装进那个工具时失败。
  copyMcpToTool: async (input: Parameters<V2Bridge['copyMcpToTool']>[0]) => {
    record('copy-mcp', input)
    if (query.get('copyMcpFail') === input.to) throw new Error('扩展操作失败，已有配置保留')
  },
  // 技能「从压缩包导入」：选文件窗口和解压都在主进程，夹具直接交回一个解好的技能文件夹；
  // skillArchive=empty 时照主进程原话报没找到技能。
  chooseSkillArchive: async () => {
    record('choose-skill-archive')
    if (query.get('skillArchive') === 'empty') throw new Error('该压缩包中未找到技能（需包含一个 SKILL.md 文件）。')
    return { archiveName: 'pdf-helper.zip', directory: 'C:/Users/test/AppData/Roaming/xingmang/skill-archives/a1/pdf-helper' }
  },
  // 导入框关掉时让主进程删解开的那份；夹具只记下来。
  discardSkillArchives: async () => {
    record('discard-skill-archives')
  },
  importSkill: async (input: Parameters<V2Bridge['importSkill']>[0]) => {
    record('import-skill', input)
    return []
  },
  ...(query.has('mcpAuth') ? mcpAuthMethods : {}),
  ...(query.has('customMarket') ? customMarketMethods : {}),
  ...codexRemoteMethods,
  listBackups: async () => backupRows,
  deleteBackup: async (id: string) => {
    record('deleteBackup', id)
    backupRows = backupRows.filter((row) => row.id !== id)
  },
  createBackup: async (provider: Parameters<V2Bridge['createBackup']>[0]) => {
    record('create-backup', provider)
    return { ...backup, id: `backup-${provider}`, provider }
  },
  inspectBackup: async () => ({
    ...backup,
    files: [
      {
        targetRelativePath: 'config.toml',
        backupRelativePath: 'config.toml',
        existed: true,
        size: 128,
        sha256: 'test',
      },
    ],
  }),
  restoreBackup: async (id: string) => {
    record('restore-backup', id)
    return {
      provider: 'codex' as const,
      restoredBackupId: id,
      preRestoreBackupId: 'before-restore',
      restoredFiles: ['config.toml'],
      removedFiles: [],
    }
  },
  // 「星芒占用空间」（D100）：六行各回各的；storageInstalling 时下载那一行说正在装工具。
  inspectStorageUsage: async (part: Parameters<V2Bridge['inspectStorageUsage']>[0]) => {
    record('inspect-storage', part)
    const megabyte = 1024 * 1024
    if (part === 'works') return { bytes: 2.1 * 1024 * megabyte }
    if (part === 'thumbnails') return { bytes: 120 * megabyte }
    if (part === 'chat-history') return { bytes: 35 * megabyte }
    if (part === 'logs') return { bytes: 20 * megabyte }
    if (part === 'backups') return { bytes: 15 * megabyte, backupCount: storageBackupsCleaned ? 10 : 24 }
    return { bytes: 800 * megabyte, installing: query.has('storageInstalling') }
  },
  cleanStorage: async (target: Parameters<V2Bridge['cleanStorage']>[0]) => {
    record('clean-storage', target)
    if (target === 'backups') storageBackupsCleaned = true
    return { freedBytes: 120 * 1024 * 1024, kept: 0 }
  },
  checkProviderConnection: async (provider: Parameters<V2Bridge['checkProviderConnection']>[0]) => {
    record('check-connection', provider)
    return {
      provider, siteId: 'solov', ok: true, layer: 'network' as const, status: 200, durationMs: 12,
      checkedAt: new Date().toISOString(), detail: null, endpoint: null, model: 'gpt-6-astra',
      summary: '连接正常，gpt-6-astra 可以直接使用', nextStep: '无需处理',
      evidence: '已核对当前账号的可用模型清单，gpt-6-astra 在其中',
    }
  },
  getSettings: async () => {
    // fail=settings-read：设置本身读不到（读设置文件出错），别的照常。
    if (fail === 'settings-read') throw new Error('设置文件暂时读不到')
    return settings
  },
  // largeTextByDefault：Windows 文本大小调大了的电脑，新装时「大字」开着（D81、X-2）。
  getWindowCapabilities: async () => ({ tray: true, notifications: true, ...(query.has('largeTextByDefault') ? { largeTextByDefault: true as const } : {}) }),
  // transfer=usage-off：「迁移到新电脑」的文件里「匿名使用统计」是关，这台还是新装的开，主进程交来「直接关」；
  // transfer=usage-on：文件里是开，这台关过（配 usageOff），只进询问框（X-3）。没有对话，不用登录。
  // transfer=theme-dark：文件里是深色，这台还是新装的浅色，主进程交来「直接换」（D24）。
  importAppData: async () => {
    record('import-app-data')
    const transfer = query.get('transfer')
    if (transfer === 'theme-dark') {
      return { conversations: [], settings: { version: 2, theme: 'dark' }, conflictingSettings: { version: 2 }, conflictLabels: [] }
    }
    if (transfer !== 'usage-off' && transfer !== 'usage-on') throw new Error('未提供测试方法 importAppData')
    return {
      conversations: [],
      settings: { version: 2 },
      conflictingSettings: { version: 2 },
      ...(transfer === 'usage-off'
        ? { conflictLabels: [], anonymousUsage: false }
        : { conflictLabels: ['匿名使用统计'], conflictingAnonymousUsage: true }),
    }
  },
  saveSettings: async (patch: Parameters<V2Bridge['saveSettings']>[0]) => {
    record('settings', patch)
    if (fail === 'settings') throw new Error('设置写入失败')
    settings = {
      ...settings,
      ...(patch.theme ? { theme: patch.theme } : {}),
      ...(patch.uiSkin && patch.uiSkin !== 'auto'
        ? { uiSkin: patch.uiSkin }
        : {}),
      ...(patch.desktopNotifications !== undefined
        ? { desktopNotifications: patch.desktopNotifications }
        : {}),
      ...(patch.reducedMotion !== undefined
        ? { reducedMotion: patch.reducedMotion }
        : {}),
      ...(patch.checkUpdatesOnStartup !== undefined
        ? { checkUpdatesOnStartup: patch.checkUpdatesOnStartup }
        : {}),
      ...(patch.autoUpdate !== undefined
        ? { autoUpdate: patch.autoUpdate }
        : {}),
      // 只有显式关闭才留在记录里，和 app-settings.ts 的落盘语义一致。
      ...(patch.crashReporting === false
        ? { crashReporting: false as const }
        : {}),
    }
    if (patch.crashReporting === true) delete settings.crashReporting
    return settings
  },
  getRuntimeLogs: async () => ({
    generatedAt: time,
    directory: 'C:/test-logs',
    filePath: 'C:/test-logs/log',
    sizeBytes: 64,
    total: query.has('manyLogs') ? 650 : 3,
    // manyLogs：日志多到主进程只回了最近一部分，列表一次先放 100 条。
    truncated: query.has('manyLogs'),
    counts: { debug: 0, info: 2, warn: 0, error: 1 },
    sources: ['fixture', 'updater'],
    currentProcessId: 4242,
    startedAt: time,
    entries: empty || logsCleared
      ? []
      : query.has('manyLogs')
        ? Array.from({ length: 150 }, (_, index) => ({
            id: `${time}:4242:${index + 1}`,
            timestamp: time,
            level: 'info' as const,
            source: 'fixture',
            event: 'test',
            message: `第 ${index + 1} 条测试日志`,
            detail: null,
          }))
        : [
          {
            id: `${time}:4242:1`,
            timestamp: time,
            level: 'info' as const,
            source: 'fixture',
            event: 'test',
            message: '测试日志',
            detail: null,
          },
          {
            id: `${time}:4242:2`,
            timestamp: time,
            level: 'error' as const,
            source: 'updater',
            event: 'download',
            message: '本次启动的更新失败',
            detail: { code: 'ENOENT' },
          },
          {
            id: '2026-01-01T00:00:00.000Z:1111:5',
            timestamp: '2026-01-01T00:00:00.000Z',
            level: 'info' as const,
            source: 'updater',
            event: 'download',
            message: '上次启动的更新记录',
            detail: null,
          },
        ],
  }),
  clearRuntimeLogs: async () => {
    record('clear-logs')
    logsCleared = true
  },
  getFeedbackReport: async () => {
    if (fail === 'feedbackReport') throw new Error('诊断报告生成失败')
    return {
      id: 'report-snapshot-7',
      text: '固定的脱敏报告内容',
      entries: 1,
      selfChecked: !query.has('selfCheckMissing'),
    }
  },
  copyFeedbackReport: async (target?: string | FeedbackMessageCopyRequest | SupportTextCheckRequest) => {
    // 「复制给客服」交的是留言（J1）：拼好、现取报告、写剪贴板都在主进程，夹具只记下页面交过来的那几样。
    if (typeof target === 'object') {
      if ('verifySupportText' in target) return { entries: 0, supportTextChecked: true as const }
      record('copy-feedback-message', target)
      return fail === 'feedbackReport' && target.attachReport ? { entries: 0, reportMissing: true as const } : { entries: 1 }
    }
    record('copy-report', target)
    return { entries: 1 }
  },
  exportFeedbackReport: async (id?: string) => {
    record('export-report', id)
    return { outputPath: 'C:\test-report.txt' }
  },
  revealExportedFile: async (filePath: string) => {
    record('reveal-file', filePath)
    return true
  },
  getUpdateState: async () => {
    // fail=update：只有更新状态读不到，设置页照常打开，版本卡自己说没读到。
    if (fail === 'update') throw new Error('更新状态暂时读不到')
    return {
      // updateDownloaded：新版本已经下好，版本卡的主按钮换成「重启并安装」。
      phase: query.has('updateDownloaded') ? 'downloaded' as const : 'available' as const,
      currentVersion: '0.1.31',
      availableVersion: '0.1.32',
      releaseName: '测试版本',
      releaseNotesText: '测试更新内容',
      checkedAt: time,
      progress: null,
      error: null,
      development: true,
      ...(query.has('autoUpdate') ? { autoUpdateSupported: true } : {}),
    }
  },
  downloadUpdate: async () => {
    record('download-update')
    throw new Error('测试下载失败')
  },
  onUpdateState: () => () => undefined,
  onAccountPaymentWindowTerminal: (listener: (event: AccountPaymentWindowTerminalEvent) => void) => {
    paymentWindowTerminalSubscriptions++
    paymentWindowTerminalListeners.add(listener)
    return () => { paymentWindowTerminalListeners.delete(listener) }
  },
  runDiagnostics: async () => ({
    version: 1 as const,
    generatedAt: time,
    durationMs: 30,
    counts: { pass: 1, warn: 1, fail: 0, error: 0 },
    items: empty
      ? []
      : [
          {
            code: 'RUNTIME_NODE',
            title: 'Node.js 运行环境',
            state: 'pass' as const,
            summary: '已找到可用版本',
            durationMs: 10,
          },
          {
            code: 'XINGMANG_NETWORK',
            title: '星芒连接',
            state: 'warn' as const,
            summary: '连接需要检查',
            durationMs: 20,
          },
        ],
  }),
} satisfies Partial<V2Bridge>
const api = new Proxy(apiMethods, {
  get(target, key: keyof V2Bridge) {
    const method = Reflect.get(target, key)
    if (fail === 'load' && !String(key).startsWith('on'))
      return async () => {
        throw new Error('本机测试读取失败，已有数据保留')
      }
    if (method) return method
    return async (...args: unknown[]) => {
      record(key, args)
      throw new Error(`未提供测试方法 ${key}`)
    }
  },
}) as unknown as V2Bridge
if (query.has('system')) {
  let systemState: PlatformSystemState = {
    preferences: {
      version: 1,
      themePreference: settings.theme,
      highContrast: false,
      // usageOff：这台电脑上亲手关过「匿名使用统计」。
      ...(query.has('usageOff') ? { privacy: { anonymousUsage: false } } : {}),
    },
    appearance: {
      theme: settings.theme,
      highContrast: false,
      systemHighContrast: false,
    },
    startup: {
      supported: true,
      requested: false,
      enabled: false,
      approvalRequired: false,
      note: '打开后，开机时会在托盘里待命，不弹窗口。',
    },
  }
  const listeners = new Set<(value: PlatformSystemState) => void>()
  const changed = () => {
    for (const listener of listeners) listener(systemState)
    return systemState
  }
  // fail=platform-broken：系统界面设置文件坏了（深查 DM-3），主进程没建起系统设置服务，读和写一律
  // 报「系统设置尚未准备好。」（electron/platform/install-system-api.ts），点「重新读取」也不会好。
  const platformBroken = fail === 'platform-broken'
  const guard = () => {
    if (platformBroken) throw new Error('系统设置尚未准备好。')
    if (fail === 'platform') throw new Error('平台设置写入失败')
  }
  // fail=platform-read：第一次读系统状态失败，点「重新读取」再读就好了。
  let platformReadFailures = fail === 'platform-read' ? 1 : 0
  const platform: XingmangPlatformApi = {
    getState: async () => {
      if (platformBroken) throw new Error('系统设置尚未准备好。')
      if (platformReadFailures > 0) {
        platformReadFailures -= 1
        throw new Error('系统状态暂时读不到')
      }
      return systemState
    },
    setThemePreference: async (themePreference) => {
      guard()
      record('platform-theme', themePreference)
      systemState = {
        ...systemState,
        preferences: { ...systemState.preferences, themePreference },
        appearance: {
          ...systemState.appearance,
          theme: themePreference === 'system' ? 'dark' : themePreference,
        },
      }
      return changed()
    },
    setHighContrast: async (highContrast) => {
      guard()
      record('platform-contrast', highContrast)
      systemState = {
        ...systemState,
        preferences: { ...systemState.preferences, highContrast },
        appearance: { ...systemState.appearance, highContrast },
      }
      return changed()
    },
    setStartup: async (enabled) => {
      guard()
      record('platform-startup', enabled)
      systemState = {
        ...systemState,
        startup: { ...systemState.startup, requested: enabled, enabled },
      }
      return changed()
    },
    getProxyStatus: async () => {
      record('platform-proxy')
      return {
        readOnly: true,
        scope: 'electron-session',
        targetOrigin: 'https://fixture.invalid',
        route: 'direct',
        summary: '应用窗口当前直接连接',
        note: '仅测试应用窗口路由，账号与工具流量保持原有链路。',
      }
    },
    setNotificationPreference: async (kind, enabled) => {
      guard()
      record('platform-notification', { kind, enabled })
      systemState = {
        ...systemState,
        preferences: {
          ...systemState.preferences,
          notifications: {
            install: true,
            balance: true,
            task: true,
            cliUpdate: true,
            announcement: true,
            spend: true,
            acceleration: true,
            cliTrouble: true,
            cliTurn: true,
            ...systemState.preferences.notifications,
            [kind]: enabled,
          },
        },
      }
      return changed()
    },
    setPrivacyPreference: async (kind, enabled) => {
      guard()
      record('platform-privacy', { kind, enabled })
      const privacy = { anonymousUsage: true, ...systemState.preferences.privacy }
      privacy[kind] = enabled
      systemState = {
        ...systemState,
        preferences: { ...systemState.preferences, privacy },
      }
      return changed()
    },
    testNotification: async () => {
      record('test-notification')
      return settings.desktopNotifications !== false ? 'requested' : 'disabled'
    },
    // fail=notification-settings：系统没让打开通知设置那一页。
    openNotificationSettings: async () => {
      record('open-notification-settings')
      return fail !== 'notification-settings'
    },
    notifyActivity: async (kind, eventKey) => {
      record('activity-notification', { kind, eventKey })
      return 'requested'
    },
    onStateChanged: (listener) => {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
  }
  window.xingmangPlatform = platform
}
const root = createRoot(document.getElementById('root')!)
// 首页设置窗口保存并读回之后发给密钥页的信号（#546）；测试用事件模拟它。
let toolConfigConfirmed: { provider: 'claude' | 'codex' | 'grok'; sequence: number } | null = null
let pageActive: boolean | undefined
let rechargeAmount = query.has('rechargeAmount') ? Number(query.get('rechargeAmount')) : undefined
let rechargeRequest: number | undefined
// switcher：和 App.tsx 一样，「切换账号」打开装着保存账号的弹窗（v4 起个人中心不再自带这张卡）。
// 切完不自动关，好看清切换结果。
let switcherOpen = false
function openSwitcher() {
  record('open-account-switcher')
  if (!query.has('switcher')) return
  switcherOpen = true
  renderFixture()
}
function closeSwitcher() {
  switcherOpen = false
  renderFixture()
}
const renderFixture = (paymentReturn?: {
  sequence: number
  order: string | null
}) =>
  root.render(
    // 设置页存好了只弹小提示（不再挂在页顶），夹具要有地方弹出来，测试才看得到。
    <ToastProvider>
    <Shell
      activePage={page}
      platform={query.get('os') === 'mac' ? 'mac' : 'win'}
      account={{
        signedIn: true,
        displayName: profile.username,
        balance: '$10.00',
      }}
      version="0.1.31"
      environment={{ tone: 'ok', label: '环境正常', issues: 0 }}
      adapter={{ navigate: (next) => record('navigate', next) }}
    >
      <AccountBalanceContext.Provider value={lowBalanceStore}>
      <BalanceTierProvider value="warn">
        <BusinessPage
          api={api}
          page={page}
          accountTab={
            paymentReturn
              ? 'orders'
              : ((query.get('accountTab') as Parameters<
                  typeof BusinessPage
                >[0]['accountTab']) ?? undefined)
          }
          accountTabRequest={rechargeRequest}
          accountRechargeAmount={rechargeAmount}
          paymentReturn={paymentReturn}
          navigate={(next, section) => record('navigate', section === undefined ? next : [next, section])}
          openLogin={() => record('login')}
          switchAccount={openSwitcher}
          openHelp={query.has('help') ? () => record('open-help') : undefined}
          // 设置 › 隐私数据的协议交给外壳那个弹窗：这里只记下要开哪一份。
          openLegal={(kind) => record('open-legal', kind)}
          onRewriteKey={rewriteKey}
          accountExpiredKeyTools={query.has('expiredKeyTools') ? ['claude'] : undefined}
          openConfig={(provider) => record('openConfig', provider)}
          toolConfigConfirmed={toolConfigConfirmed}
          // 设置 › 备份迁移恢复成功后，外壳要让首页重读这个工具的配置。
          onBackupRestored={(provider) => record('backup-restored', provider)}
          // installedProviders=claude,codex：扩展几页认得哪些工具没装；不带 = 还没检测完（旧行为）。
          installedProviders={query.get('installedProviders')?.split(',').filter(Boolean)}
          // codexDesktop：装了 Codex 桌面端（不管命令行装没装）；扩展页靠它认 Codex 连接能不能加。
          codexDesktopInstalled={query.has('codexDesktop')}
          installTool={query.has('installedProviders') ? async (tool) => {
            record('install-tool', tool)
            return 'installed' as const
          } : undefined}
          // 反馈与客服页右边那张客服卡；noSupport = 读不到客服信息时整张卡不出现。
          support={query.has('noSupport') ? undefined : {
            identity: '星芒 0.1.31 · Windows · 已登录 test-user',
            lastFailure: '最近一次失败：安装 Codex CLI · 网络超时',
            open: () => record('open-support'),
            copyIdentity: () => record('copy-identity'),
          }}
          // feedbackTab=log：像错误框「查看日志」那样直接落在运行日志。
          feedbackRequest={query.get('feedbackTab') === 'log' ? { sequence: 1, tab: 'log' } : undefined}
          active={pageActive}
        />
      </BalanceTierProvider>
      </AccountBalanceContext.Provider>
      {switcherOpen && (
        <Dialog open title="切换账号" width={480} onClose={closeSwitcher}>
          <SavedAccounts api={api} onLogin={() => { record('login'); closeSwitcher() }} />
        </Dialog>
      )}
    </Shell>
    </ToastProvider>,
  )
let paymentSequence = 0
window.addEventListener('test-payment-return', () =>
  renderFixture({ sequence: ++paymentSequence, order: 'TEST-ORDER' }),
)
// 真实环境里余额 store 每 30 秒 publish 一次，整棵树跟着重渲染；夹具用一次
// root.render 复现同一件事，不动任何页面状态。
window.rerenderFixture = () => renderFixture()
// 切走、切回各自提交一次：两次挨着的 render 会被 React 并成一次，页面就从没「藏起来」过。
window.setPageActive = (active) => {
  pageActive = active
  flushSync(() => renderFixture())
}
window.pickRechargeTier = (amount) => {
  rechargeAmount = amount
  rechargeRequest = (rechargeRequest ?? 0) + 1
  renderFixture()
}
window.addEventListener('test-tool-config-confirmed', (event) => {
  const provider = (event as CustomEvent<'claude' | 'codex' | 'grok'>).detail
  toolConfigConfirmed = { provider, sequence: (toolConfigConfirmed?.sequence ?? 0) + 1 }
  renderFixture()
})
renderFixture()
