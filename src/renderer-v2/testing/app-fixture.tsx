import { Fragment, StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import QRCode from 'qrcode'
import { version as packageVersion } from '../../../package.json'
import { ipcEventChannels, type AntigravityStatus, type AiLibraryEntry, type AppSettingsV2, type AppConfigSummary, type AccountSessionState, type ExternalClientStatus, type ExternalToolId, type MultiProviderSessionPage, type ProviderId, type RelayRouteLine, type RelayRouteLines, type RelayRoutePreferences, type SystemSnapshot, type XingmangApi, type AiChatHistorySnapshot, type CanvasProjectListEntry } from '../../../electron/ipc-contract'
import RendererV2App from '../App'
import { createPreviewAccelerationApi } from './acceleration-fixture'
import { accelerationTrialSeconds } from '../../../electron/acceleration-contract'
import { getSourceMarkerStorage, writeManualSourceMarker } from '../features/tools/source-marker'
import { resolveManagedCliKeyProfiles } from '../../../electron/catalog'
import { ExternalUrlBlockedError } from '../../../electron/external-url-blocked'
import { buildClaudeDesktopInstallFailureMessage } from '../../../electron/claude-desktop-install-failure'
import { codexDesktopActivationBrokenSentence, codexDesktopActivationOfflineSentence, codexDesktopWindowsUpdateBlockedSentence } from '../../../electron/codex-desktop-known-issues'
import { accountScope } from '../account-context'
import { createConversation, createWorkspace, type ChatMessage } from '../features/chat/state'
import { exportableConversations } from '../features/chat/storage'
import { assetThumbnailUrl } from '../../../electron/asset-thumbnail'
import { serializeVideoStudioItem, type VideoStudioItem } from '../features/video-studio/library'
import { createVideoStudioProject, defaultVideoStudioSettings, serializeVideoStudioProject, videoStudioDraftsStorageKey, videoStudioStorageKey, type VideoStudioProject } from '../features/video-studio/project'
import { relayProviderBaseUrlMatches, relayProviderBaseUrls } from '../../../electron/relay-sites'
import type { DeepSeekCodexModel } from '../../../electron/deepseek-platform'
import '../styles/tokens.css'
import '../styles/components.css'
import '../styles/shell.css'
import '../app.css'
import '../styles/contrast.css'

const query = new URLSearchParams(location.search)
const accelerationDemo = createPreviewAccelerationApi({ remainingSeconds: query.has('accelerationExhausted') ? 0 : query.has('accelerationShort') ? 3 : accelerationTrialSeconds, storage: window.localStorage })
const noticesRead = new Set<string>(query.has('noticesRead') ? ['12', '8'] : [])
const localNoticesRead = new Map<string, string[]>()
declare global { interface Window { fixtureNoticeStore?: (scope: string, ids: string[]) => Promise<string[]>; fixtureSupportQrCode: (url: string) => Promise<string> } }
window.fixtureSupportQrCode = (url) => QRCode.toDataURL(url, { width: 192, margin: 1, errorCorrectionLevel: 'M' })
const pendingNoticeMarks = new Map<string, () => void>()
const nativeFixtureScope = 'xm-native-12345678fixture'
const nativeFixturePng = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='
const nativeFixtureLogo = `data:image/svg+xml;base64,${btoa('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 176 69"><path fill="currentColor" d="M0 0h176v69H0z"/></svg>')}`
const nativeFixtureNotice = `<div class="${nativeFixtureScope}" data-xm-native="fixture-v1">
  <style data-xm-base>@import url("https://attacker.invalid/import.css");.${nativeFixtureScope}{--xm-native-art-0:url("${nativeFixturePng}");color:#123}.${nativeFixtureScope} .title{font-weight:700;background-image:url("https://attacker.invalid/pixel.png");border-image-source:\\75\\72\\6c(\\68\\74\\74\\70\\73\\3a//attacker.invalid/escaped.png);color:rgb(12,34,56)}.${nativeFixtureScope} .art{background-image:var(--xm-native-art-0)}.outside-escape{--escaped:1}</style>
  <style data-xm-switch>.${nativeFixtureScope}>[data-xm-state]{display:block}</style>
  <div data-xm-state="zh-light" lang="zh-CN"><h1 class="title" onmouseover="window.nativeXss=true">亮色公告</h1><img class="logo" src="${nativeFixtureLogo}" alt="Xingmang AI" width="176" height="69"><div class="art" style="background-image:var(--xm-native-art-0)"></div><a class="safe-link" href="https://xm.solov.cc/help">官方说明</a><a class="unsafe-link" href="javascript:alert(1)" data-xm-external-href="https://attacker.invalid/forged">危险链接</a><img class="qr" src="${nativeFixturePng}" alt="二维码" width="144" height="144"><img class="remote" src="https://attacker.invalid/image.png" onerror="window.nativeXss=true"><form><input value="secret"></form><script>window.nativeXss=true</script></div>
  <div data-xm-state="zh-dark" lang="zh-CN" hidden><h1 class="title">暗色公告</h1><img class="logo" src="${nativeFixtureLogo}" alt="Xingmang AI" width="176" height="69"><a class="safe-link" href="https://xm.solov.cc/help">官方说明</a></div>
  <div data-xm-state="en-light" lang="en" hidden><h1>English light</h1></div>
  <div data-xm-state="en-dark" lang="en" hidden><h1>English dark</h1></div>
</div>`
const collectionFixture = `<div class="xm-newapi-collection-fixture1234" data-newapi-collection="v1">
  <header class="collection-header"><h1>星芒 AI 公告合集</h1><p>3 条公告</p></header>
  ${['图片模型上线', '旧模型下架通知', '发票中心上线'].map((title, index) => `<details class="collection-entry" id="collection-${index}" ${index === 0 ? 'open' : ''}>
    <summary class="collection-summary"><span class="collection-meta"><span>最新</span><time>2026-09-09</time></span><span class="collection-entry-title">${title}</span></summary>
    <div class="collection-body">${nativeFixtureNotice.replaceAll('亮色公告', `${title}亮色详情`).replaceAll('暗色公告', `${title}暗色详情`)}</div>
  </details>`).join('')}
</div>`
let noticeOverride: Awaited<ReturnType<XingmangApi['getAccountNotice']>> = null
// 「内容 → 公告」时间线，时间相对当前时钟：一条两小时前、一条昨天、一条一个月前。
function timelineFixture() {
  const now = Date.now()
  const hour = 60 * 60 * 1000
  return [
    { id: `newapi-${'a'.repeat(64)}`, type: 'success' as const, publishedAt: new Date(now - 2 * hour).toISOString(), extra: '有问题请[联系客服](https://work.weixin.qq.com/kfid/fixture)，勿发送 API 密钥。', content: '**图片模型上线**\n新模型已上线，三步即可使用：\n1. 打开「配置」\n2. 选择图片分组\n3. 选择模型' },
    { id: `newapi-${'b'.repeat(64)}`, type: 'warning' as const, publishedAt: new Date(now - 24 * hour).toISOString(), extra: '', content: '**本周维护通知**\n周六凌晨维护半小时。' },
    { id: `newapi-${'c'.repeat(64)}`, type: 'ongoing' as const, publishedAt: new Date(now - 30 * 24 * hour).toISOString(), extra: '', content: '**开票中心上线测试**\n测试阶段可能存在问题。' },
  ]
}
// The Chinese runtime patch defaults to an answered 'enabled' here.
// `chineseUnanswered` leaves it unanswered like a fresh install, which since
// 2026-12-02 opens Codex straight away (the patch is on by default).
// ?antigravityWorkspaceGone：主进程记着的项目文件夹（上次选的）已经被删了，打开 Antigravity 命令行时报
// 「项目文件夹不存在」（antigravity-service.ts 的 openCli）。这时 getConfig 同主进程，回的是记着的那个
// （rememberedWorkspaceFor），选过新的以后回新选的那个（launch.ts 的 rememberWorkspace）。
const fixtureGoneWorkspace = 'C:\\work\\deleted-project'
const rememberStoredWorkspace = query.has('antigravityWorkspaceGone')
let settings: AppSettingsV2 = { version: 2, workspace: rememberStoredWorkspace ? fixtureGoneWorkspace : 'C:\\Fixture', theme: query.get('theme') === 'dark' ? 'dark' : 'light', runDiagnosticsOnStartup: query.has('diagnostics'), checkUpdatesOnStartup: query.has('startupUpdate'),
  ...(query.has('crashNotice') ? {} : { crashReportingNoticeShown: true as const }),
  ...(query.has('chineseUnanswered') ? {} : { codexDesktopChineseRuntimePatch: 'enabled' as const }) }
// ?longUsername：历史账号没有用户名时界面上写的是邮箱，用一个真实长度的（42 字）。
const account = { userId: 17, username: query.has('productDemo') ? '拾光小店' : query.has('longUsername') ? 'zhangwei.developer2026@company-mail.com.cn' : 'fixture-user', group: 'default', role: 1, quota: 6_200_000, usedQuota: 0 }
let inviteLinkTaken = false
let session: AccountSessionState = { authenticated: query.get('guest') !== '1', account: query.get('guest') === '1' ? null : account }
const sub2ApiMetadata = { siteId: 'solov-api' as const, realmId: 'api-account' as const, capabilities: { supportsRegistration: false, supportsPasswordReset: false, supportsKeyManagement: true, supportsUsage: false, supportsBilling: false, supportsSubscriptions: false, supportsProfileUpdate: true, supportsSessionManagement: false, supportsAutoKeyProvision: true, supportsAccountSession: true } }
if (query.has('sub2api')) session = { ...session, ...sub2ApiMetadata }
// 默认历史账号刻意模拟缺少能力的旧宿主。以下场景使用两站当前能力，仍全部走本页的合成响应。
const billingFixture = query.get('billingFixture')
if (billingFixture && session.siteId === 'solov-api') {
  session.capabilities = { ...sub2ApiMetadata.capabilities, supportsUsage: true, supportsBilling: true,
    supportsSubscriptions: true, supportsSubscriptionPayment: true, supportsSubscriptionPreference: false,
    supportsSubscriptionBalancePurchase: false, supportsDashboard: true, supportsDashboardTrends: false, supportsTasks: false }
}
let paidPlan = billingFixture === 'limited' || billingFixture === 'empty' || billingFixture === 'ending'
let billingOrder: Awaited<ReturnType<XingmangApi['getAccountSubscriptionSelf']>>['billingPreference']
  = billingFixture === 'wallet' ? 'wallet_only' : 'subscription_only'
let groupChecks = 0
const fixturePlan = { id: 71, title: 'Claude 包月', subtitle: '', priceAmount: 2, currency: 'USD',
  durationUnit: 'day' as const, durationValue: 10, customSeconds: 0, allowBalancePay: !query.has('sub2api'),
  allowWalletOverflow: false, maxPurchasePerUser: 0, totalAmount: null, upgradeGroup: 'Claude 包月', downgradeGroup: '',
  quotaResetPeriod: 'never' as const, quotaResetCustomSeconds: 0, stripePriceId: null, creemProductId: null, waffoPancakeProductId: null }
// 开机账号恢复超过启动画面的等待上限：会话先答「正在恢复 17 号账号」（restoring=solov-api 恢复的是历史账号）。
if (query.has('restoring')) session = { authenticated: false, account: null, restoring: { account: query.get('restoring') === 'unknown' ? null : { siteId: query.get('restoring') === 'solov-api' ? 'solov-api' : 'solov', userId: account.userId } } }
// 两套包各认一种账号（yoyo 2026-12-04，同主进程 realm-account-service 的 accountSite）：?apiPackage 只认历史账号，不带只认星芒账号。
const fixtureAccountSite = query.has('apiPackage') ? 'solov-api' as const : 'solov' as const
// Settings deliberately retain the historical site: active session owns routing.
settings.relaySiteId = 'solov'
// ?mergeRoute：服务状态把换线路切回老办法（R6 merge），星芒账号换线路照旧由界面整份写入；不带时由主进程定点改地址（xm 三线路 C9），界面不迁。
if (query.has('mergeRoute')) settings = { ...settings, toolRouteRewrite: 'merge' }
// ?autoRelay=direct|primary|pending：星芒账号线路没选过（「自动」），后台查出来走直连 / 退回了默认线路 /
// 还没查出来（直连适配第二步）。不带它时照旧写死一条线路，别的用例不会被开机那一轮迁移带着走。
const storedRoutes: RelayRoutePreferences = query.has('autoRelay') ? { 'solov-api': 'primary' } : { solov: query.has('directRelayActive') ? 'direct' : 'primary', 'solov-api': 'primary' }
if (billingFixture) {
  const site = session.siteId ?? 'solov'
  settings.relaySiteId = site
  storedRoutes[site] = query.get('billingLine') === 'direct' ? 'direct' : 'primary'
}
settings.relayEndpointIds = storedRoutes
settings = { ...settings, activeRelayEndpointIds: { solov: storedRoutes.solov ?? 'auto', 'solov-api': storedRoutes['solov-api'] ?? 'auto' } }
let autoRelayLine: RelayRouteLine = { line: query.get('autoRelay') === 'direct' ? 'direct' : 'primary', settled: query.get('autoRelay') !== 'pending' }
// 同主进程：写死一条线路的就走那一条、算定下来了；「自动」的按 autoRelayLine 报，用例可以中途换（setRelayRoute）。
function fixtureRouteLines(): RelayRouteLines {
  function lineOf(siteId: 'solov' | 'solov-api'): RelayRouteLine {
    const active = settings.activeRelayEndpointIds?.[siteId] ?? 'auto'
    return active === 'auto' ? autoRelayLine : { line: active, settled: true }
  }
  return { solov: lineOf('solov'), 'solov-api': lineOf('solov-api') }
}
// 同主进程（app-settings.ts 的合并、settings:save 处理器）：设置页「更换」带着 workspaceChosen 才记下那一刻；
// 别处换成另一个文件夹，那一刻就不算数了（0.2.25 总单 Q1）。
function fixtureRememberWorkspace(workspace: string, chosenOnSettingsPage: boolean) {
  const { workspaceChosenAt, ...rest } = settings
  const kept = chosenOnSettingsPage ? Date.now() : workspace === settings.workspace ? workspaceChosenAt : undefined
  settings = { ...rest, workspace, ...(kept === undefined ? {} : { workspaceChosenAt: kept }) }
}
const routeDetectedAt = Date.now()
function settingsView(): AppSettingsV2 {
  if (window.v2Test && Object.hasOwn(window.v2Test, 'routeSnapshot')) return { ...settings, relayRouteLines: fixtureRouteLines(), relayToolRouteStatus: window.v2Test.routeSnapshot }
  if (query.has('routeOutage') && !autoRelayLine.settled) {
    return { ...settings, relayRouteLines: fixtureRouteLines(), relayToolRouteStatus: { outage: { id: routeDetectedAt, reason: 'reset', appReachable: query.get('routeOutage') === 'reachable' } } }
  }
  return { ...settings, relayRouteLines: fixtureRouteLines() }
}
const status = { installed: true, version: '1.2.3', path: 'C:\\Fixture\\bin', installDirectory: 'C:\\Fixture', latestVersion: '1.2.3', updateAvailable: false,
  uninstall: { available: true, reason: null, manualCommand: null, delegated: false } }
// 同主进程：已下架的 OpenCode（yoyo 2026-12-06）不在检测结果里。
const externalStatuses: ExternalClientStatus[] = (['workbuddy', 'claudeDesktop'] as ExternalToolId[]).map((tool) => ({
  tool, installed: query.has('clientModels') || query.has('externalInstalled'), version: '1.2.3', path: `C:\\Fixture\\${tool}.exe`, installDirectory: 'C:\\Fixture', running: false,
  // 同主进程：WorkBuddy 星芒不装、不给下载（yoyo 2026-11-18「下线」），没装时首页是「重新检测」。
  installSupported: tool !== 'workbuddy' && query.get('externalUnsupported') !== tool, launchSupported: true, detectionError: query.get('externalDetectionError') === tool ? '客户端路径读取失败' : null,
  ...(tool === 'claudeDesktop' && query.has('downloadClient') ? { officialDownloadUrl: 'https://claude.com/download' } : {}),
  installHint: query.get('externalUnsupported') === tool ? '当前平台请从官方页面手动安装' : null,
  configured: query.get('externalReady') === tool, model: query.get('externalReady') === tool ? 'fixture-model' : null,
  configurationSource: query.get('externalOther') === tool ? 'other' : query.get('externalReady') === tool ? 'xingmang' : 'missing',
  ...(tool === 'claudeDesktop' ? { configurationReady: query.get('externalReady') === tool || query.get('externalLocalReady') === tool } : {}),
  configurationError: query.get('externalConfigError') === tool ? '当前配置读取失败，可在客户端中检查' : null,
  // ?externalPristine=claudeDesktop：主进程现看这一家从没配置过（决定单 D7 的自动连只认它）。
  ...(query.get('externalPristine') === tool ? { pristine: true } : {}),
}))
const externalOwnerSite = session.siteId ?? 'solov'
// ?antigravity=missing|installed|unconfigured|closeFirst|official：首页 Antigravity 两张卡（同主进程 antigravity-service.ts）。
// 没带就同 Linux：这台电脑不摆这两张卡，别的用例的首页照旧。closeFirst = 都装着、桌面端开着拿不到新设置。
// official = 都装着、客户切回了官方账号（用自己的 Google 账号登录，星芒不写设置）。
const antigravityMode = query.get('antigravity')
const antigravityStatus: AntigravityStatus = { supported: antigravityMode !== null,
  cliInstalled: antigravityMode !== null && antigravityMode !== 'missing', desktopInstalled: antigravityMode !== null && antigravityMode !== 'missing',
  configured: ['installed', 'closeFirst', 'changed', 'cleanupFailure'].includes(antigravityMode ?? ''),
  ...(antigravityMode === 'official' ? { official: true as const } : {}),
  ...(antigravityMode === 'external' ? { external: true as const } : {}) }
const configValue = { exists: true, hasApiKey: true, matchesRelay: true, configurationOwnership: 'account' as const, baseUrl: 'https://xm.solov.cc/v1', actualBaseUrl: 'https://xm.solov.cc/v1', model: 'fixture-model', apiKeyPreview: 'sk-***', dataDirectory: 'C:\\Fixture', dataDirectoryExists: true, files: [], updatedAt: null }
const config: AppConfigSummary = { workspace: settings.workspace, providers: { claude: { ...configValue }, codex: { ...configValue }, gemini: { ...configValue }, grok: { ...configValue } } }
if (query.has('restoreDirectRoute')) {
  settings.relayEndpointIds = { solov: 'direct', 'solov-api': 'primary' }
  settings = { ...settings, activeRelayEndpointIds: { ...settings.relayEndpointIds } }
  config.providers.claude = { ...config.providers.claude, baseUrl: relayProviderBaseUrls('solov', 'direct').claude,
    actualBaseUrl: relayProviderBaseUrls('solov', 'primary').claude }
}
// ?routedSwitch：同主进程，地址按当前账号那个站生效的线路报，工具配置里写着的地址原样留着，
// 对不上的就不算当前账号的。工具先连着开机那个账号生效的线路。
function activeSiteBaseUrls() {
  const siteId = session.siteId ?? 'solov'
  return relayProviderBaseUrls(siteId, fixtureRouteLines()[siteId].line)
}
function reportRoutedConfig() {
  const expected = activeSiteBaseUrls()
  for (const provider of Object.keys(config.providers) as ProviderId[]) {
    const current = config.providers[provider]
    current.baseUrl = expected[provider]
    current.matchesRelay = current.hasApiKey && Boolean(current.actualBaseUrl) && relayProviderBaseUrlMatches(provider, current.actualBaseUrl, current.baseUrl)
  }
}
if (billingFixture || query.has('routedSwitch') || query.has('autoRelay')) {
  for (const provider of Object.keys(config.providers) as ProviderId[]) {
    config.providers[provider] = { ...config.providers[provider], actualBaseUrl: activeSiteBaseUrls()[provider], updatedAt: '2026-09-07T00:00:00Z' }
  }
  reportRoutedConfig()
}
if (billingFixture) config.providers.claude.configurationAccountMatched = true
if (query.has('cliMissingModels')) for (const provider of Object.values(config.providers)) provider.model = ''
const detectedModelsByProvider: Record<ProviderId, string[]> = {
  claude: ['claude-opus-4-8', 'claude-opus-5', 'claude-opus-5-5', ...(query.has('cliModelHints') ? ['claude-opus-6'] : []), 'fixture-model'],
  codex: ['codex-auto-review', 'gpt-6-astra', 'gpt-6.3-astra', 'fixture-model'],
  gemini: ['gemini-3.7-flash', 'gemini-3.8-flash-high', 'fixture-model'],
  grok: ['grok-4', 'grok-4.6', 'fixture-model'],
}
const detectedModels = query.has('cliDefaultModels') ? Object.values(detectedModelsByProvider).flat() : ['fixture-model', 'fixture-other']
if (query.has('keyOptions')) {
  config.providers.codex.apiKeyPreview = 'sk-co••••1234'
  config.providers.claude.apiKeyPreview = 'sk-cl••••5678'
}
const selectedKeyIds = new Map<ProviderId, number>()
const keyMetadataReads = new Map<ProviderId, number>()
const pendingKeyMetadata = new Map<ProviderId, () => void>()
// 扣住某个工具「读配置里那把 Key 的模型」：扣着时来几次都等着（开发模式下 React 会把
// 打开窗口时的那次读连发两遍），放开时一起答。
const heldConfiguredModels = new Map<ProviderId, Array<() => void>>()
if ((query.get('guest') === '1' && !query.has('existing')) || query.has('missingConfig')) for (const provider of Object.values(config.providers)) { provider.exists = false; provider.hasApiKey = false; provider.matchesRelay = false; provider.actualBaseUrl = ''; provider.model = '' }
if (query.has('official')) { config.providers.codex.hasApiKey = false; config.providers.codex.codexAuthMode = 'chatgpt'; config.providers.codex.actualBaseUrl = '' }
// ?officialEmail=1：读得出 ChatGPT 登录的邮箱和套餐（配置里的官方账号那一栏、「查看 ChatGPT 账号额度」）。
if (query.has('officialEmail')) { config.providers.codex.officialAccountEmail = 'chatgpt@example.test'; config.providers.codex.officialAccountPlan = 'Plus' }
if (query.has('unknown')) { config.providers.codex.matchesRelay = false; config.providers.codex.actualBaseUrl = 'https://other.example.test/v1' }
// ?codexDeepSeek：Codex 已经在用客户自己的 DeepSeek 开放平台密钥（主进程按地址认出 codexDeepSeek）。
if (query.has('codexDeepSeek')) config.providers.codex = { ...config.providers.codex, codexDeepSeek: true, matchesRelay: false, actualBaseUrl: 'https://api.deepseek.com', model: 'deepseek-flash', apiKeyPreview: 'sk-de••••cdef', configurationOwnership: 'manual' }
// ?codexBroken：Codex 自己读不了 config.toml（主进程 configBroken），重置之后才好。
if (query.has('codexBroken')) config.providers.codex.configBroken = true
if (query.has('nativeConflict')) {
  for (const [id, reason] of [
    ['codex', 'Codex 启用了旧版 profile，请备份 config.toml，只注释顶层 profile 这一行。'],
    ['claude', '请先备份 settings.json，再将 env 里的 CLAUDE_CODE_USE_BEDROCK 设为 0。'],
    ['grok', '请检查 [models] 的 allowed_models，确认允许目标型号后再试。'],
  ] as const) config.providers[id] = { ...config.providers[id], configurationConflict: reason, matchesRelay: false }
}
if (query.has('projectModel')) config.providers.codex.workspaceModelOverride = true
if (query.has('customCodex')) config.providers.codex = { ...config.providers.codex, codexCustomProvider: true, matchesRelay: false, actualBaseUrl: 'https://lab.invalid', codexAuthMode: 'chatgpt', hasApiKey: false }
// ?codexUnreadable：同上，再照真机那样星芒也读不出中转地址和型号（2026-11-18 客户：中文用户名吃掉了反斜杠），
// 工具就成了「没连上」，打开时走到「配置文件坏了」那一句。
if (query.has('codexUnreadable')) config.providers.codex = { ...config.providers.codex, configBroken: true, matchesRelay: false, actualBaseUrl: '', model: '' }
// ?hooksAutoRepaired=codex：打开软件时主进程替客户把指向旧位置的提醒设置改好了（cliHooksAutoRepaired）。
for (const provider of Object.keys(config.providers) as ProviderId[]) if (query.get('hooksAutoRepaired') === provider) config.providers[provider].cliHooksAutoRepaired = true
// ?codexAuthBroken：Codex 读不了 auth.json（主进程 codexAuthBroken），星芒也读不出 Key。
if (query.has('codexAuthBroken')) { config.providers.codex.codexAuthBroken = true; config.providers.codex.hasApiKey = false }
// ?claudeBroken：Claude Code 读不了 settings.json，星芒也读不出 Key，来源会被认成官方账号（已知44）。
if (query.has('claudeBroken')) config.providers.claude = { ...config.providers.claude, configBroken: true, hasApiKey: false, matchesRelay: false, actualBaseUrl: '', model: '', configurationOwnership: 'missing' }
// ?claudeUnconfigured：Claude Code 装好了、还没写上当前账号的密钥（刚装完，开机那一轮同步还没做完）。
if (query.has('claudeUnconfigured')) config.providers.claude = { ...config.providers.claude, exists: false, hasApiKey: false, matchesRelay: false, actualBaseUrl: '', model: '', configurationOwnership: 'missing' }
// ?notEnabled=grok：这个工具装好了还没写密钥，开机那一轮给它签密钥时服务端说账号没开通它（分组不可用）。
for (const provider of Object.keys(config.providers) as ProviderId[]) if (query.get('notEnabled') === provider) config.providers[provider] = { ...config.providers[provider], exists: false, hasApiKey: false, matchesRelay: false, actualBaseUrl: '', model: '', configurationOwnership: 'missing' }
if (query.has('unknownClaude')) { config.providers.claude.exists = true; config.providers.claude.hasApiKey = true; config.providers.claude.matchesRelay = false; config.providers.claude.actualBaseUrl = 'https://other.example.test' }
if (query.has('manualClaude')) {
  config.providers.claude = { ...configValue, configurationOwnership: 'manual' }
  writeManualSourceMarker(getSourceMarkerStorage(), configValue.baseUrl, 'claude', true)
}
if (query.has('unownedClaude')) config.providers.claude = { ...configValue, configurationOwnership: 'unknown' }
if (query.has('changedClaude')) config.providers.claude = { ...configValue, configurationOwnership: 'changed' }
if (query.has('lostManualMarker')) writeManualSourceMarker(getSourceMarkerStorage(), configValue.baseUrl, 'claude', false)
const readOnlyConfigOwner = { siteId: session.siteId ?? 'solov', userId: account.userId }
if (query.has('readOnlyAccountMatch')) {
  for (const provider of Object.keys(config.providers) as ProviderId[]) {
    config.providers[provider].configurationOwnership = 'unknown'
    if (query.get('matchedMissingModel') === provider) config.providers[provider].model = ''
    if (query.get('matchedManualMarker') === provider) writeManualSourceMarker(getSourceMarkerStorage(), config.providers[provider].baseUrl, provider, true)
  }
}
const system: SystemSnapshot = { checkedAt: '2026-09-07T01:00:00Z',
  network: { region: 'unknown', publicIp: null, countryCode: null, checkedAt: '2026-09-07T01:00:00Z', error: null },
  runtime: { node: { ...status, version: 'v24.0.0' }, npm: { ...status, version: '11.0.0' }, python: { ...status, version: '3.12.0' }, git: { ...status, version: '2.43.0' } },
  clis: { claude: { ...status }, codex: { ...status, installed: !query.has('codexMissing') }, gemini: { ...status, installed: query.has('allInstalled') }, grok: { ...status, installed: query.has('allInstalled') } },
  // 主进程报 Codex 桌面端时不带 uninstall，能不能卸只看平台能力（Mac 上不能）。
  desktopApps: { codex: { ...status, uninstall: undefined, appVersion: '1.2.3', mirrorVersion: null, mirrorUpdateAvailable: false, mirrorError: null, running: query.has('running') } },
}
// 版本串解析不出来的 Node（自编译 / 魔改）：tooOld 仍是 false，只有
// versionStatus 说得出「认不出来」。
if (query.has('nodeVersionUnknown')) {
  system.runtime.node = { ...system.runtime.node, version: 'custom build', tooOld: false, versionStatus: 'unknown' }
}
// 旧夹具故意省略运行依赖表，覆盖向后兼容。noNode 同时模拟当前平台能力和安装来源。
if (query.has('noNode')) system.clis.claude.installSource = 'npm'
if (query.has('desktopOnly') || query.has('noNode')) {
  system.runtime.node = { ...system.runtime.node, installed: false, version: null, path: null }
  system.runtime.npm = { ...system.runtime.npm, installed: false, version: null, path: null }
}
if (query.has('claudeLogin')) Object.assign(config.providers.claude, {
  hasApiKey: false, actualBaseUrl: '', matchesRelay: false, apiKeyPreview: null, configurationOwnership: 'unknown',
  officialLoginPresent: query.get('claudeLogin') === 'unknown' ? null : query.get('claudeLogin') === 'present',
})
let failInstallCheck = query.has('failInstallCheck')
if (query.has('emptyTools')) system.desktopApps.codex = { ...system.desktopApps.codex, installed: false, version: null, appVersion: null, path: null }
if (query.has('desktopOnly') || query.has('emptyTools')) {
  for (const provider of Object.keys(system.clis) as ProviderId[]) system.clis[provider] = { ...system.clis[provider], installed: false, version: null, path: null }
}
// 有可用更新的 CLI：首页工具行会挂出「更新」按钮。
if (query.has('cliUpdate')) {
  system.clis.claude = { ...system.clis.claude, latestVersion: '2.0.0', updateAvailable: true }
}
// 官方安装器装的 Claude Code：星芒卸得掉，按钮照给，点了先问再换成星芒装的（第三十一批 B）。
if (query.has('nativeInstall')) {
  system.clis.claude = { ...system.clis.claude, installSource: 'native' }
}
// 官方安装器装的 Codex：星芒卸不掉，维护页不给 npm「重新安装」（#481），通知也不为它叫人回来。
if (query.has('nativeCodex')) {
  system.clis.codex = { ...system.clis.codex, installSource: 'native',
    uninstall: { available: false, reason: '这份 Codex 不是本工具装的，请用它原来的方式卸载', manualCommand: null } }
}
if (query.has('codexUpdate')) {
  system.clis.codex = { ...system.clis.codex, latestVersion: '2.0.0', updateAvailable: true }
}
// 探针抛错时主进程给的就是这个形状（`buildToolStatusFromSettled`）：装没装没有结论，
// 版本号也没有，只有一句原因。
if (query.has('detectionFailed')) {
  // =eperm：探针拿到的是系统给的英文原话（安全软件拦了读目录），界面要换成中文说法（第二十六批 D）。
  system.clis.claude = { ...system.clis.claude, installed: false, version: null, path: null,
    detectionFailed: true, detectionError: query.get('detectionFailed') === 'eperm'
      ? "EPERM: operation not permitted, scandir 'C:\\Users\\fixture\\AppData\\Roaming\\npm'"
      : '本地探针暂时不可用' }
}
// 缺 Git（可选环境）：首页运行环境行给中文提示 + Windows「安装 Git」按钮，装完 Claude Code
// 的第一条命令卡下面也补一句。
if (query.has('gitMissing')) {
  system.runtime.git = { ...status, installed: false, version: null, path: null }
}
// 缺 Python（可选环境）：首页那一行写「可选 · 未安装」；「外接工具」页加要 Python 的连接时给「自动安装 Python」。
if (query.has('pythonMissing')) {
  system.runtime.python = { ...status, installed: false, version: null, path: null }
}
// 运行环境自己的探针抛错：整块系统状态是读到的，只有 Node.js 这一行没有结论。
if (query.has('runtimeDetectionFailed')) {
  system.runtime.node = { ...system.runtime.node, installed: false, version: null, path: null,
    detectionFailed: true, detectionError: '读取 Node.js 安装位置时被拒绝' }
}
// 更新检查失败的 CLI：装是装上了，但这次没能比出有没有新版本，页面要说清原因。
if (query.has('cliUpdateFailed')) {
  system.clis.claude = { ...system.clis.claude, updateAvailable: false, updateCheck: 'failed',
    updateError: '已安装 CLI 的版本号无法解析，不能判断是否有更新' }
}
// ?codexMacUpdate（配 os=mac）：Codex 桌面端开着，存储桶里有 1.3.0，首页那一行给「可更新到 v1.3.0」。
// 点了更新，holdNextInstall 能把它压在半路，releaseInstall 才换上新版；同主进程，换的时候星芒把它关掉了。
if (query.has('codexMacUpdate')) {
  system.desktopApps.codex = { ...system.desktopApps.codex, running: true, latestVersion: '1.3.0', updateAvailable: true,
    updateCheck: 'checked', updateState: 'available', mirrorVersion: '1.3.0', mirrorUpdateAvailable: true }
}
if (query.has('desktopDetectionFailed')) {
  system.desktopApps.codex = { ...system.desktopApps.codex, installed: false, version: null, path: null, appVersion: null,
    detectionFailed: true, detectionError: '已找到 Codex 应用，但签名验证未完成，请重新检测' }
}
// 首次安装失败时快照里还没有 installDirectory——目录要等 npm 写完才存在。
// 主进程另外给出「会装到哪」，错误面板上的「复制路径」复制的正是它（A2 余项）。
if (query.has('installPermissionDenied')) {
  // 未装那一侧的形状要与主进程一致：installDirectory 为 null，落点单独给。
  system.clis.grok = { ...system.clis.grok, installed: false, version: null, path: null, installDirectory: null,
    installTarget: '/home/fixture/.npm-global/lib/node_modules/@xai-official/grok' }
}
if (query.has('uninstallUnavailable')) {
  system.clis.claude = {
    ...system.clis.claude,
    uninstall: {
      available: false,
      reason: '当前安装来源不支持安全自动卸载',
      manualCommand: null,
      delegated: false,
    },
  }
}
declare global { interface Window { v2Test: { routeSnapshot?: AppSettingsV2['relayToolRouteStatus']; calls: Array<{ method: string; args: unknown[] }>; unexpected: string[]; errors: string[]; fail: string; failMessage: string; emit(name: string, payload: unknown): void; renameLibraryAsset(assetId: string, name: string): void; releaseBootstrap(): void; releaseLaunch(): void; holdNextExternalScan(): void; releaseExternalScan(): void; holdNextConfigRead(): void; releaseConfigRead(): void; holdAccountKeys(): void; releaseAccountKeys(): void; holdNextScan(): void; releaseScan(): void; setExternalStatus(tool: ExternalToolId, patch: Partial<ExternalClientStatus>): void; releaseBalance(error?: string): void; holdNextBalance(): void; setBalance(amount: number): void; addSpend(quota: number): void; releaseKeyMetadata(provider: ProviderId): void; holdConfiguredModels(provider: ProviderId): void; releaseConfiguredModels(provider: ProviderId): void; releaseNoticeMark(id: string): void; setNotice(value: Awaited<ReturnType<XingmangApi['getAccountNotice']>>): void; timelineFixture(): ReturnType<typeof timelineFixture>; holdNextConfigSave(): void; releaseConfigSave(error?: string): void; holdNextResponses(): void; releaseResponses(): void; holdNextAccountSession(): void; releaseAccountSession(): void; signOutAccountPageSessionReads(): void; accountPageSessionSignedOutServed(): number; dropSessionSilently(): void; holdNextUninstall(): void; releaseUninstall(): void; holdNextInstall(): void; releaseInstall(error?: string): void; holdNextNodeInstall(): void; releaseNodeInstall(): void; addRecentSession(id: string, provider: ProviderId, cwd: string, updatedAt: number): void; setRelayRoute(line: RelayRouteLine): void; setToolsRunning(running: boolean): void; setAntigravityConfigured(configured: boolean): void; holdNextImport(): void; releaseImport(): void; holdNextChatHistoryRead(): void; releaseChatHistoryRead(): void; chatHistory(): { ids: string[]; index: string }; releaseChatImage(): void; releaseChatVideo(): void; setCanvasProjects(projects: CanvasProjectListEntry[]): void; videoFilms(scope?: string): { index: string | null; ids: string[] } } } }
const listeners = new Map<string, Set<(payload: unknown) => void>>()
let releaseBootstrap: () => void = () => undefined
let releaseLaunch: () => void = () => undefined
let cancelExternalInstall: ((error: Error) => void) | null = null
let holdExternalScan = false
// 工具开没开（inspectRunningTools）；?runningTools 开机时都开着，用例可以中途关掉（setToolsRunning）。
let fixtureToolsRunning = query.has('runningTools')
// ?bypassLeft：Claude Code 切回官方以后还是「不逐条确认就执行」、又没问过，主进程让界面问一句（Fable 复查第一轮 3）；答过就不再问。
let commandConfirmationAnswered = false
function commandConfirmationQuestion(provider: ProviderId) {
  return provider === 'claude' && query.has('bypassLeft') && !commandConfirmationAnswered ? { askCommandConfirmation: true } : {}
}
let releaseExternalScan: () => void = () => undefined
let holdConfigRead = false
let releaseConfigRead: () => void = () => undefined
// 扣住读账号密钥列表：外接工具弹窗打开时要等它和工具配置一起回来。扣着时来几次都等着（开发模式下
// React 会把打开窗口时的那次读连发两遍），放开时一起答。
let heldAccountKeys: Array<() => void> | null = null
let holdScan = query.has('holdFirstScan')
let releaseScan: () => void = () => undefined
/** ?cachedScan：开机那一轮还没跑完。同主进程，这时谁来要真结果（首页、账号 Key 同步）都接这同一轮，releaseScan 一起放行。 */
let startupScan: Promise<void> | null = null
/** ?launchRemembers：同主进程，打开过一次之后读配置也带着那个目录。 */
let launchedWorkspace: string | undefined
// 「新建项目文件夹」在夹具里总是落在这一个（同主进程的 XingmangProjects\my-project）。
const fixtureStarterWorkspace = 'C:\\Users\\fixture\\Documents\\XingmangProjects\\my-project'
let releaseBalance: (error?: string) => void = () => undefined
let balanceReads = 0
let nextBalanceHeld = false
// emptyWallet：当前账号余额是 $0（新账号还没充值），首页工具卡换「前往充值」。
let balanceOverride: number | null = query.has('emptyWallet') ? 0 : null
// 今天又花了多少（额度单位）：本月、最近 7 天的合计和今天那根柱子都加上它（F3，停在首页时用量跟着余额刷新）。
let extraSpend = 0
/** 哪些工具在本次夹具生命周期里被重新写过一次 Key。 */
const keyRewritten = new Set<ProviderId>()
let nextConfigSaveHeld = false
let releaseConfigSave: (error?: string) => void = () => undefined
let nextResponsesHeld = false
let releaseResponses: () => void = () => undefined
let nextAccountSessionHeld = false
let releaseAccountSession: () => void = () => undefined
// 个人中心自己读会话一律答「没登录」，外壳和别处的读照常：两边说法对不上。
let accountPageSessionSignedOut = false
let accountPageSessionSignedOutServed = 0
let nextUninstallHeld = false
let releaseUninstall: () => void = () => undefined
let leftoverCleanups = 0
let nextInstallHeld = false
let releaseInstall: (error?: string) => void = () => undefined
// 同主进程：Node.js 按 runtime:node 一个键排队，没装完时再要一次拿到的是同一次（installation-queue.ts）。
let nodeInstallInFlight: ReturnType<XingmangApi['installNodeRuntime']> | null = null
let imageSkillUpdated = false
let imageToolInstalledReported = false
let nextNodeInstallHeld = false
let releaseNodeInstall: () => void = () => undefined
// ?chatImport：聊天记录存在内存里（读写同主进程那份的规矩），「迁移到新电脑」导入的文件里有一个旧电脑上的对话（R28-2）。
let nextImportHeld = false
let releaseImport: () => void = () => undefined
let nextChatHistoryReadHeld = false
let releaseChatHistoryRead: () => void = () => undefined
// ?chatImportContinued：第二次起导入的文件里，那个对话在旧电脑上又接着聊了一句（设置 X-4）。
let importAppDataCount = 0
// 约 3.2 GB，跟贴给 yoyo 的那句一样。
const fixtureWorks = { images: 96, videos: 30, audios: 2, bytes: 3_435_973_837 }
// ?chatImage：对话页能选出图的模型，出的图压着不回，releaseChatImage 才交出来（D44 换账号先问一句）。
let releaseChatImage: () => void = () => undefined
// ?chatVideo：对话页的「生成视频」能选到视频的模型，价目里有它按次的价；交出去的那一段压着不回，releaseChatVideo 才交出来（融合第 2 步）。
let releaseChatVideo: () => void = () => undefined
const chatHistoryFiles = new Map<string, AiChatHistorySnapshot>()
// 「创作」左边那一列。视频存在内存里，读写同主进程那份的规矩：只重写交来的、只删点名的，记号只在带了的那一次动。
// ?videoFilms：这个账号存着两条视频（一条今天动过、写了两个镜头，一条三天前只写了想法）。
// ?legacyVideoDrafts：0.2.24 留在本机存储里的草稿，手头一条、草稿箱一条，还没抄成文件。
// ?canvasProjects：画布里做过两个项目；不带就是一个都没有。v2Test.setCanvasProjects 换成别的（在画布窗口里改了名、删了）。
const videoProjectFiles = new Map<string, { index: string | null, projects: Map<string, string> }>()
const fixtureVideoScope = 'xm-account:17'
function fixtureFilm(idea: string, title: string, shots: Array<{ prompt: string, caption: string }>): VideoStudioProject {
  return { ...createVideoStudioProject({ ...defaultVideoStudioSettings(), idea }), title, shots: shots.map((shot, index) => ({ id: `fixture-shot-${index + 1}`, ...shot, status: 'idle' as const })) }
}
const fixtureFilms: VideoStudioItem[] = [
  { id: 'fixture-film-cat', updatedAt: Date.now() - 20 * 60_000, project: fixtureFilm('一只橘猫在下雨的街头找回家的路', '橘猫回家', [{ prompt: '雨夜街头的橘猫', caption: '下雨了' }, { prompt: '橘猫跳上台阶', caption: '到家了' }]) },
  { id: 'fixture-film-sea', name: '海边那条', updatedAt: Date.now() - 3 * 86_400_000, project: fixtureFilm('海边日落，镜头慢慢拉远', '', []) },
]
// 主窗口的作品库（融合第 3 步）。编号照主进程那种 43 个字符；时间跟着页面上的钟算，「30 分钟前」「昨天」不随跑的时刻变。
// ?library：作品库里已经有三张图（最新那张在画布里起过名字、记着当时那句话）和两段视频。?library=many 再加 30 张图，够翻一页。
// ?videoFilms=library：「橘猫回家」第一镜用的就是作品库里那段视频，上一次拼好的成片也在里面，作品库说得出它们哪来的。
// 对话里出的图、出的视频（?chatImage、?chatVideo）交出来时排进最前面，同主进程把新作品存进作品库。
function fixtureLibraryId(label: string): string {
  return label.padEnd(43, '0')
}
function fixtureLibraryTime(minutesAgo: number): string {
  return new Date(Date.now() - minutesAgo * 60_000).toISOString()
}
const fixtureLibraryClipId = fixtureLibraryId('libvid-cat-')
const fixtureLibraryFilmId = fixtureLibraryId('libvid-film-')
const fixtureLibrary: AiLibraryEntry[] = query.has('library') ? [
  { assetId: fixtureLibraryId('libimg-poster-'), mediaType: 'image', createdAt: fixtureLibraryTime(30), mimeType: 'image/png', fileName: 'xingmang-image-poster.png', name: '双 11 主图', prompt: '双 11 促销海报，红金配色' },
  { assetId: fixtureLibraryFilmId, mediaType: 'video', createdAt: fixtureLibraryTime(45), fileName: 'xingmang-video-film.mp4' },
  { assetId: fixtureLibraryClipId, mediaType: 'video', createdAt: fixtureLibraryTime(120), fileName: 'xingmang-video-cat.mp4' },
  { assetId: fixtureLibraryId('libimg-cat-'), mediaType: 'image', createdAt: fixtureLibraryTime(26 * 60), mimeType: 'image/png', fileName: 'xingmang-image-cat.png' },
  { assetId: fixtureLibraryId('libimg-sea-'), mediaType: 'image', createdAt: fixtureLibraryTime(3 * 24 * 60), mimeType: 'image/jpeg', fileName: 'xingmang-image-sea.jpg' },
  ...(query.get('library') === 'many' ? Array.from({ length: 30 }, (_, index): AiLibraryEntry => ({ assetId: fixtureLibraryId(`libimg-more-${index}-`), mediaType: 'image', createdAt: fixtureLibraryTime(5 * 24 * 60 + index), mimeType: 'image/png', fileName: `xingmang-image-more-${index}.png` })) : []),
] : []
function addFixtureLibraryEntry(entry: AiLibraryEntry) {
  if (!fixtureLibrary.some((item) => item.assetId === entry.assetId)) fixtureLibrary.unshift(entry)
}
if (query.get('videoFilms') === 'compose') {
  const cat = fixtureFilms[0].project
  fixtureFilms[0] = { ...fixtureFilms[0], project: { ...cat, shots: [{
    ...cat.shots[0], status: 'done', clip: { assetId: fixtureLibraryClipId, thumbnailUrl: assetThumbnailUrl(fixtureLibraryClipId, 'video'), width: 1280, height: 720, durationSeconds: 5 },
  }] } }
}
if (query.get('videoFilms') === 'library') {
  const cat = fixtureFilms[0].project
  fixtureFilms[0] = { ...fixtureFilms[0], project: {
    ...cat,
    shots: cat.shots.map((shot, index) => index === 0 ? { ...shot, status: 'done' as const, clip: { assetId: fixtureLibraryClipId, thumbnailUrl: assetThumbnailUrl(fixtureLibraryClipId, 'video'), width: 1280, height: 720, durationSeconds: 5 } } : shot),
    exported: { assetId: fixtureLibraryFilmId, thumbnailUrl: assetThumbnailUrl(fixtureLibraryFilmId, 'video'), width: 1280, height: 720, durationSeconds: 10 },
  } }
}
// ?videoFilms=pending：上次关软件时「橘猫回家」第一镜还在出，记着请求号；重开后去接回（resumeAiVideo），releaseChatVideo 才交出来。
if (query.get('videoFilms') === 'pending') {
  const cat = fixtureFilms[0].project
  fixtureFilms[0] = { ...fixtureFilms[0], project: { ...cat, shots: cat.shots.map((shot, index) => index === 0 ? { ...shot, requestId: 'fixture-pending-clip' } : shot) } }
}
if (query.has('videoFilms')) videoProjectFiles.set(fixtureVideoScope, { index: null, projects: new Map(fixtureFilms.map((film) => { const file = serializeVideoStudioItem(film); return [file.key, file.content] })) })
if (query.has('legacyVideoDrafts')) {
  // 照 0.2.24 的两格写：手头那一条没有时间，草稿箱里的带 savedAt。刷新页面时已经有了就不重写，同真机上「老版本留下的」。
  if (!localStorage.getItem(videoStudioStorageKey(fixtureVideoScope))) localStorage.setItem(videoStudioStorageKey(fixtureVideoScope), JSON.stringify(serializeVideoStudioProject(fixtureFilms[0].project)))
  if (!localStorage.getItem(videoStudioDraftsStorageKey(fixtureVideoScope))) localStorage.setItem(videoStudioDraftsStorageKey(fixtureVideoScope), JSON.stringify({ version: 1, drafts: [{ id: 'fixture-draft-sea', savedAt: fixtureFilms[1].updatedAt, project: serializeVideoStudioProject(fixtureFilms[1].project) }] }))
}
// ?canvasWorks（融合第 5 步）：「双 11 主图」这个画布项目里生成过两张图、一段视频，都在作品库里，项目卡上有封面；
// 「门店海报」什么都没做过。?canvasWorks=many 再加 30 张图，够翻一页。对话里那张起过名字的图也放在它的节点上（只是用过）。
const fixtureCanvasProject = { projectId: 'fixture-canvas-poster', projectName: '双 11 主图' }
const fixtureCanvasCoverId = fixtureLibraryId('canvas-img-banner-')
if (query.has('canvasWorks')) {
  fixtureLibrary.push(
    { assetId: fixtureCanvasCoverId, mediaType: 'image', createdAt: fixtureLibraryTime(15), mimeType: 'image/png', fileName: 'xingmang-canvas-banner.png', prompt: '主图横幅，红金配色，留出标题位置', canvas: fixtureCanvasProject },
    { assetId: fixtureLibraryId('canvas-vid-spin-'), mediaType: 'video', createdAt: fixtureLibraryTime(60), fileName: 'xingmang-canvas-spin.mp4', prompt: '产品缓慢旋转展示', canvas: fixtureCanvasProject },
    { assetId: fixtureLibraryId('canvas-img-detail-'), mediaType: 'image', createdAt: fixtureLibraryTime(27 * 60), mimeType: 'image/png', fileName: 'xingmang-canvas-detail.png', canvas: fixtureCanvasProject },
    ...(query.get('canvasWorks') === 'many' ? Array.from({ length: 30 }, (_, index): AiLibraryEntry => ({ assetId: fixtureLibraryId(`canvas-img-more-${index}-`), mediaType: 'image', createdAt: fixtureLibraryTime(6 * 24 * 60 + index), mimeType: 'image/png', fileName: `xingmang-canvas-more-${index}.png`, canvas: fixtureCanvasProject })) : []),
  )
  const held = fixtureLibrary.find((entry) => entry.assetId === fixtureLibraryId('libimg-poster-'))
  if (held) held.canvas = { ...fixtureCanvasProject, used: true }
}
let canvasProjects: CanvasProjectListEntry[] = query.has('canvasProjects')
  ? [{ id: 'fixture-canvas-poster', name: '双 11 主图', updatedAt: Date.now() - 2 * 3_600_000, ...(query.has('canvasWorks') ? { cover: { assetId: fixtureCanvasCoverId, mediaType: 'image' as const } } : {}) }, { id: 'fixture-canvas-old', name: '门店海报', updatedAt: Date.now() - 9 * 86_400_000 }]
  : []
const configSaveMethods = new Set(['saveConfig', 'saveConfigWithAccountKey', 'configureManagedCliKeys', 'switchToOfficialAccount', 'switchAccountSource', 'saveSettings'])
window.v2Test = { renameLibraryAsset(assetId, name) {
  const item = fixtureLibrary.find((entry) => entry.assetId === assetId)
  if (!item) throw new Error('测试作品不存在')
  item.name = name
  window.v2Test.emit('onAiAssetsChanged', { mediaType: item.mediaType, reason: 'updated', assetId })
}, calls: [], unexpected: [], errors: [], fail: '', failMessage: '', emit(name, payload) { if (name === 'onAccountSessionChanged') session = payload as AccountSessionState; listeners.get(name)?.forEach((listener) => listener(payload)) }, releaseBootstrap() { releaseBootstrap() }, releaseLaunch() { releaseLaunch() }, holdNextExternalScan() { holdExternalScan = true }, releaseExternalScan() { releaseExternalScan() }, holdNextConfigRead() { holdConfigRead = true }, releaseConfigRead() { releaseConfigRead() }, holdAccountKeys() { heldAccountKeys = heldAccountKeys ?? [] }, releaseAccountKeys() { const held = heldAccountKeys ?? []; heldAccountKeys = null; for (const resolve of held) resolve() }, holdNextScan() { holdScan = true }, releaseScan() { releaseScan() }, setExternalStatus(tool, patch) { Object.assign(externalStatuses.find((entry) => entry.tool === tool)!, patch) }, releaseBalance(error) { releaseBalance(error) }, holdNextBalance() { nextBalanceHeld = true }, setBalance(amount) { balanceOverride = amount }, addSpend(quota) { extraSpend += quota }, releaseKeyMetadata(provider) { pendingKeyMetadata.get(provider)?.(); pendingKeyMetadata.delete(provider) }, holdConfiguredModels(provider) { heldConfiguredModels.set(provider, heldConfiguredModels.get(provider) ?? []) }, releaseConfiguredModels(provider) { const held = heldConfiguredModels.get(provider) ?? []; heldConfiguredModels.delete(provider); for (const resolve of held) resolve() }, releaseNoticeMark(id) { pendingNoticeMarks.get(id)?.(); pendingNoticeMarks.delete(id) }, setNotice(value) { noticeOverride = value }, timelineFixture() { return timelineFixture() }, holdNextConfigSave() { nextConfigSaveHeld = true }, releaseConfigSave(error) { releaseConfigSave(error) }, holdNextResponses() { nextResponsesHeld = true }, releaseResponses() { releaseResponses() }, holdNextAccountSession() { nextAccountSessionHeld = true }, releaseAccountSession() { releaseAccountSession() }, signOutAccountPageSessionReads() { accountPageSessionSignedOut = true }, accountPageSessionSignedOutServed() { return accountPageSessionSignedOutServed }, dropSessionSilently() { session = { authenticated: false, account: null } }, holdNextUninstall() { nextUninstallHeld = true }, releaseUninstall() { releaseUninstall() }, holdNextInstall() { nextInstallHeld = true }, releaseInstall(error) { releaseInstall(error) }, holdNextNodeInstall() { nextNodeInstallHeld = true }, releaseNodeInstall() { releaseNodeInstall() }, addRecentSession(id, provider, cwd, updatedAt) { recentWorkspaceSessions.unshift(recentWorkspaceSession(id, provider, cwd, updatedAt)) }, setRelayRoute(line) { autoRelayLine = line; reportRoutedConfig() }, setToolsRunning(running) { fixtureToolsRunning = running }, setAntigravityConfigured(configured) { antigravityStatus.configured = configured }, holdNextImport() { nextImportHeld = true }, releaseImport() { releaseImport() }, holdNextChatHistoryRead() { nextChatHistoryReadHeld = true }, releaseChatHistoryRead() { releaseChatHistoryRead() }, chatHistory() { const index = [...chatHistoryFiles.values()][0]?.index ?? ''; return { ids: index ? (JSON.parse(index) as { conversations: Array<{ id: string }> }).conversations.map((entry) => entry.id) : [], index } }, releaseChatImage() { releaseChatImage() }, releaseChatVideo() { releaseChatVideo() }, setCanvasProjects(projects) { canvasProjects = projects }, videoFilms(scope = fixtureVideoScope) { const stored = videoProjectFiles.get(scope); return { index: stored?.index ?? null, ids: [...(stored?.projects.keys() ?? [])] } } }
if (query.has('startupConfigFail')) window.v2Test.fail = 'getConfig'
// subscriptionReadFail：订阅一直读不到（网络抖、服务端慢），不知道这个账号有没有订阅（F1）。
if (query.has('subscriptionReadFail')) window.v2Test.fail = 'getAccountSubscriptionSelf'
window.addEventListener('error', (event) => window.v2Test.errors.push(event.message))
window.addEventListener('unhandledrejection', (event) => window.v2Test.errors.push(String(event.reason)))
// ?elevated：星芒这次本身就带着管理员权限在跑（自带 Administrator 之类），装东西不弹授权窗口（已知19）。
const capabilities = { platform: query.get('os') === 'mac' ? 'macos' : query.get('os') === 'linux' ? 'linux' : 'windows', architecture: 'x64', isMac: query.get('os') === 'mac', nodeRuntimeInstall: query.has('runtimeExternal') ? 'external' : 'managed', pythonRuntimeInstall: query.has('runtimeExternal') ? 'external' : 'managed', ...(query.has('noNode') ? { cliNeedsNodeRuntime: { claude: true, codex: true, gemini: true, grok: ['mac', 'linux'].includes(query.get('os') ?? '') } } : {}), cliInstall: { claude: 'managed', codex: 'managed', gemini: 'managed', grok: 'managed' }, codexDesktop: { install: query.has('manualDesktop') ? 'external' : 'managed', launch: true, uninstall: query.get('os') !== 'mac', windowsStore: true }, ...(query.has('elevated') ? { processElevated: true } : {}), ...(query.has('apiPackage') ? { packageSite: 'api' as const } : {}) } as const
const balance = { quota: 6_200_000, usedQuota: 0, quotaPerUnit: 500_000, quotaDisplayType: 'USD', usdExchangeRate: 7.3, displayAmount: 12.4 }
/** ?runningTools：问到的工具都还开着，问到 Codex 时桌面端也开着，且能替用户重开。 */
function fixtureRunningTools(providers: readonly ProviderId[]) {
  return { running: [...providers], unknown: [], codexDesktopRunning: providers.includes('codex'), canRestartCodexDesktop: true }
}
/** ?sessionArchive：Claude 的记录也能归档 / 恢复，用来盯住记录页归档后首页「最近」跟着重读（#544）。 */
function sessionCapability(provider: ProviderId): MultiProviderSessionPage['capabilities'][ProviderId] {
  const mutable = query.has('sessionArchive') && provider === 'claude'
  const deletable = query.has('sessionDelete') && provider === 'claude'
  return { provider, available: true, readable: true, readonly: !mutable, source: 'jsonl', reason: '', operations: { list: true, detail: true, exportMarkdown: true, archive: mutable, restore: mutable, delete: deletable } }
}
// 首页「打开」的最近目录是从会话记录里的 cwd 推出来的（N7），所以这里要有带目录的记录。
// 同一个目录两条记录，用来盯住去重。
function recentWorkspaceSession(id: string, provider: ProviderId, cwd: string, updatedAt: number, cwdExists = true, detailAvailable = true): MultiProviderSessionPage['items'][number] {
  return { id: `${provider}:${id}`, provider, nativeId: id, title: `会话 ${id}`, cwd, model: 'fixture-model',
    archived: false, readonly: true, createdAt: updatedAt, updatedAt, messageCount: 2,
    sourcePath: `C:\\Fixture\\${id}.jsonl`, detailAvailable, cwdExists }
}
const recentWorkspaceSessions = [
  recentWorkspaceSession('1', 'claude', 'C:\\work\\my-app', 400),
  // older-app 的目录已经被删掉了:卡片上这一行的「继续对话」该按不动（候选 7）。
  recentWorkspaceSession('2', 'claude', 'C:\\work\\older-app', 300, false),
  recentWorkspaceSession('3', 'claude', 'C:\\work\\my-app', 200),
  // 这条 Codex 记录只剩摘要（rollout 文件不在了）：记录页照样能点开，详情里说明只有摘要、不能导出。
  recentWorkspaceSession('4', 'codex', 'C:\\work\\codex-app', 100, true, false),
  // 已下线的 Gemini CLI 的老记录：新主进程已经不列它了，夹具照旧给，是要盯住界面自己也不画它。
  recentWorkspaceSession('5', 'gemini', 'C:\\work\\a-very-long-project-name', 50),
]
// v2Test.addRecentSession 是「打开工具以后在终端里又聊了一条」：排在最前面，同主进程按时间倒序给的列表。
function fixtureSetArchived(nativeId: string, archived: boolean) {
  const item = recentWorkspaceSessions.find((entry) => entry.nativeId === nativeId)
  if (!item) throw new Error('会话不存在。')
  item.archived = archived
  return { sessionId: nativeId, archived, backupPath: 'C:\\Fixture\\backup', rolloutPath: item.sourcePath, operationId: `fixture-${nativeId}` }
}
let replacingClaude = false
async function uninstallFixture(provider: ProviderId) {
  if (nextUninstallHeld) {
    nextUninstallHeld = false
    await new Promise<void>((resolve) => { releaseUninstall = resolve })
  }
  const previousVersion = system.clis[provider].version
  system.clis[provider] = { ...system.clis[provider], installed: false, version: null, path: null, installDirectory: null, installSource: undefined }
  // 管理员模式下的第二轮：官方安装器那份已经卸掉，剩下的交给普通窗口去卸，等客户在那边卸完。
  if (query.has('uninstallHandOff')) return { outcome: 'delegated' as const, previousVersion }
  // 程序已经卸掉，只剩几个旧版本文件删不掉（Claude Code 还开着）。
  if (query.has('uninstallLeftovers')) {
    const reason = 'Claude Code 已卸载，但有 1 个旧版本文件未能删除，可能仍有 Claude Code 在运行。'
    return { outcome: 'manual-required' as const, previousVersion, error: reason,
      manualHelp: { reason, manualCommand: 'Remove-Item -LiteralPath "C:\\Users\\Fixture\\.local\\share\\claude\\versions\\1.2.3"', cleanUpAvailable: true } }
  }
  return { outcome: 'uninstalled' as const, previousVersion }
}

const methods = {
  listAccelerationLines: async () => query.has('accelerationPreview') ? accelerationDemo.listAccelerationLines?.('xm-account:17') ?? [] : [],
  pingAccelerationLine: async (_scope: string, lineId: string) => {
    const line = await accelerationDemo.pingAccelerationLine?.('xm-account:17', lineId)
    if (!line) throw new Error('加速线路不存在。')
    return line
  },
  refreshNetworkLocation: async (): Promise<SystemSnapshot['network']> => {
    if (!query.has('accelerationPreview')) return structuredClone(system.network)
    const scope = `${session.siteId === 'solov-api' ? 'api' : 'xm'}-account:${session.account?.userId ?? 17}`
    const connection = await accelerationDemo.getAccelerationState(scope)
    // Documentation-only IPs; this fixture must never query the user's network.
    return connection.phase === 'active'
      ? { region: 'outside-mainland-china', countryCode: 'SG', publicIp: '203.0.113.24', checkedAt: new Date().toISOString(), error: null }
      : { region: 'mainland-china', countryCode: 'CN', publicIp: '198.51.100.18', checkedAt: new Date().toISOString(), error: null }
  },
  getAccelerationState: async (scope: string) => query.has('accelerationPreview')
    ? accelerationDemo.getAccelerationState(scope)
    : { scope, phase: 'unavailable' as const, mode: 'system-proxy' as const, totalSeconds: accelerationTrialSeconds, remainingSeconds: null, sessionSeconds: 0, measuredAt: new Date().toISOString(), connectedAt: null, line: null, error: null },
  getAccelerationPreference: accelerationDemo.getAccelerationPreference,
  saveAccelerationPreference: accelerationDemo.saveAccelerationPreference,
  startAcceleration: accelerationDemo.startAcceleration,
  stopAcceleration: accelerationDemo.stopAcceleration,
  redeemAccelerationCode: async (scope: string, code: string) => {
    if (query.has('accelerationBonusPending')) await new Promise<void>((resolve) => { releaseLaunch = resolve })
    return accelerationDemo.redeemAccelerationCode!(scope, code)
  },
  getSettings: async () => settingsView(),
  saveSettings: async (patch) => { if (patch.workspace !== undefined) fixtureRememberWorkspace(patch.workspace, patch.workspaceChosen === true); settings = { ...settings, relayEndpointIds: patch.relayEndpointIds ?? settings.relayEndpointIds, theme: patch.theme ?? settings.theme, reducedMotion: patch.reducedMotion ?? settings.reducedMotion, hardwareAcceleration: patch.hardwareAcceleration ?? settings.hardwareAcceleration, largeText: patch.largeText ?? settings.largeText, ...(patch.uiScale === undefined ? {} : { uiScale: patch.uiScale === 'auto' ? undefined : patch.uiScale }), codexDesktopChineseRuntimePatch: patch.codexDesktopChineseRuntimePatch ?? settings.codexDesktopChineseRuntimePatch, crashReporting: patch.crashReporting ?? settings.crashReporting, crashReportingNoticeShown: patch.crashReportingNoticeShown || settings.crashReportingNoticeShown, checkUpdatesOnStartup: patch.checkUpdatesOnStartup ?? settings.checkUpdatesOnStartup, autoUpdate: patch.autoUpdate ?? settings.autoUpdate }; return settingsView() },
  // ?writeBoundary=kept|later：主进程没当场改 Claude Code 的配置（客户自己写过这一项 / 现在不是星芒在管它的配置），开关照样记下。
  setClaudeWriteBoundary: async (enabled: boolean) => {
    settings = { ...settings, claudeWritesInsideProject: enabled }
    const applied = query.get('writeBoundary')
    return { enabled, applied: applied === 'kept' || applied === 'later' ? applied : 'written' as const }
  },
  setClaudeCommitAttribution: async (hidden: boolean) => {
    settings = { ...settings, claudeHidesCommitAttribution: hidden }
    return { enabled: hidden, applied: 'written' as const }
  },
  // ?standingMissed=grok：那一家的说明文件里星芒那一段的标记被改坏了，这次没写；?standingMissed=all 三家都没写上。
  saveStandingInstructions: async (text: string) => {
    const missed = query.get('standingMissed')
    const instructions = text.replace(/\r\n?/g, '\n').trim()
    const tools = (['claude', 'codex', 'grok'] as const).map((provider) => missed === 'all' || missed === provider
      ? { provider, outcome: 'skipped' as const, reason: '文件中由星芒维护的段落标记已被修改，为避免改动您自行编写的内容，本次未写入。' }
      : { provider, outcome: instructions ? 'written' as const : 'removed' as const })
    if (missed !== 'all') settings = { ...settings, standingInstructions: instructions || undefined }
    return { text: settings.standingInstructions ?? '', tools }
  },
  getPlatformCapabilities: async () => capabilities,
  // 「插件」页（0.2.25）一进来就三家一起读，装了 Codex 就另读它的登录状态和市场；默认什么都没有，要内容的用例自己换。
  listMcpServers: async () => [],
  listSkills: async () => [],
  listPlugins: async () => ({ plugins: [], marketplaces: [] }),
  getAccountSession: async () => {
    if (nextAccountSessionHeld) {
      nextAccountSessionHeld = false
      await new Promise<void>((resolve) => { releaseAccountSession = resolve })
    }
    // 账号概览里的卡片也读会话，个人中心请外壳再问的那一次也从页面里发起：只认直接从
    // pages-account.tsx 发出的那几次（栈上第一行是这里，第二行是上面的 Proxy）。
    if (accountPageSessionSignedOut && new Error().stack?.split('\n')[3]?.includes('pages-account.tsx')) {
      accountPageSessionSignedOutServed += 1
      return { authenticated: false, account: null }
    }
    return session
  },
  getAccountBalance: async () => {
    const value = session.siteId === 'solov-api' ? { ...balance, quota: 12.4, quotaPerUnit: 1 } : { ...balance }
    if (billingFixture) { value.displayAmount = 100; value.quota = 100 * value.quotaPerUnit }
    if (session.account?.userId === 18) { value.displayAmount = 24.8; value.quota = 24.8 * value.quotaPerUnit }
    if (balanceOverride !== null) { value.displayAmount = balanceOverride; value.quota = balanceOverride * value.quotaPerUnit }
    if (nextBalanceHeld || (query.has('balancePending') && ++balanceReads === 1)) await new Promise<void>((resolve, reject) => {
      nextBalanceHeld = false
      releaseBalance = (error) => error ? reject(new Error(error)) : resolve()
    })
    return value
  },
  getAccountTasks: async ({ page = 1, pageSize = 10 }) => ({ page, pageSize, total: 0, tasks: [] }),
  getAccountUsage: async () => ({ page: 1, pageSize: 1, total: 0, records: [], stats: { quota: billingFixture ? (session.siteId === 'solov-api' ? 7 : 3_500_000) : 1_000_000 + extraSpend, rpm: 0, tpm: 0 } }),
  // 首页余额卡和个人中心账号概览的「近 7 天花费」都是一天查一次看板（v4 批 04、批 06）：按星期几回一个固定的数，
  // 柱子有高有低。
  getAccountDashboard: async (input) => {
    const start = new Date((input.startTimestamp ?? 0) * 1000)
    const quota = [40_000, 120_000, 0, 180_000, 80_000, 240_000, 100_000][start.getDay()] + (start.toDateString() === new Date().toDateString() ? extraSpend : 0)
    return { startTimestamp: input.startTimestamp ?? 0, endTimestamp: input.endTimestamp ?? 0, buckets: [], models: [], quota, count: quota ? 3 : 0, tokens: quota * 2, discardedCount: 0, coverage: 'range' as const }
  },
  // 个人中心一打开就是账号概览，「我的订阅」卡读一次。这里没有订阅。
  getAccountSubscriptionSelf: async () => {
    const history = session.siteId === 'solov-api'
    const subscriptions = paidPlan ? [{ id: 33, planId: history ? 4 : fixturePlan.id, status: 'active', source: history ? 'sub2api' : 'order',
      ...(history ? { groupName: fixturePlan.title, quotaPeriods: [{ period: 'daily' as const, limit: 5, used: 1, limitState: 'limited' as const, windowStartedAt: null }] } : {}),
      amountTotal: history ? null : 28_000_000, amountUsed: history ? null : billingFixture === 'empty' ? 28_000_000 : 0,
      startedAt: new Date(Date.now() - 60000).toISOString(), endsAt: new Date(Date.now() + (billingFixture === 'ending' ? 1000 : 864000000)).toISOString(), nextResetAt: null }] : []
    return { billingPreference: billingFixture && !history ? billingOrder : null, activeSubscriptions: subscriptions, allSubscriptions: subscriptions }
  },
  getAccountSubscriptionPlans: async () => billingFixture ? [fixturePlan] : [],
  quoteAccountTopupAmount: async input => ({ amount: input.amount, payableAmount: input.amount }),
  purchaseAccountSubscriptionWithBalance: async () => {
    if (billingFixture !== 'wallet') throw new Error('未启用模拟余额购买')
    paidPlan = true
    return { purchased: true as const }
  },
  updateAccountSubscriptionPreference: async preference => { billingOrder = preference; return preference },
  createAccountSubscriptionPayment: async () => {
    if (!billingFixture || session.siteId !== 'solov-api') throw new Error('未启用模拟支付')
    paidPlan = true
    const event = { status: 'success', tradeNo: 'FIXTURE-PAID' }
    window.v2Test.emit('onAccountPaymentWindowTerminal', event)
    return { opened: true as const, tradeNo: event.tradeNo, expiresAt: null }
  },
  // 主进程替用户绕开连不上的代理：改成直连以后余额照常读得到（只演这一种结果）。
  bypassBrokenProxy: async () => {
    if (window.v2Test.fail === 'getAccountBalance') window.v2Test.fail = ''
    return 'direct' as const
  },
  // 检查页、首页断网横条的「打开网络设置」「打开系统代理设置」：系统设置页打开了。
  openNetworkSettings: async () => true,
  getWindowCapabilities: async () => ({ tray: true, notifications: true, ...(query.has('lowEnd') ? { lowEndDevice: true } : {}), ...(query.has('displayCompat') && settings.hardwareAcceleration === undefined ? { displayCompat: 'auto' as const } : {}), ...(query.has('claudeDesktopRepaired') ? { claudeDesktopRepaired: true as const } : {}), ...(query.has('rendererRestored') ? { rendererRestored: true as const } : {}) }),
  reportWindowActivity: async () => undefined,
  relaunchApp: async () => true,
  uninstallApp: async () => ({ trashed: true, leftovers: [] }),
  // 设置 › 工具管理里的「手机遥控 Codex」只读一次状态；操作的界面测在 e2e/v2-business 里。
  getCodexRemoteState: async () => ({
    revision: 1,
    available: true,
    credentialPersistence: 'durable' as const,
    workspaceDirectory: null,
    task: 'idle' as const,
    pendingApprovals: 0,
    channels: {
      feishu: { channel: 'feishu' as const, hasCredential: false, accountLabel: null, enabled: false, status: { state: 'stopped' as const }, boundPeer: null, pairing: null },
      weixin: { channel: 'weixin' as const, hasCredential: false, accountLabel: null, enabled: false, status: { state: 'stopped' as const }, boundPeer: null, pairing: null },
    },
  }),
  getUpdateState: async () => ({ phase: query.has('startupUpdate') || query.has('updateCheckFail') ? 'idle' : 'disabled', currentVersion: query.has('productDemo') ? packageVersion : '0.1.31', availableVersion: null, releaseName: null, releaseNotesText: null, checkedAt: null, progress: null, error: null, development: true, ...(query.has('justUpdated') ? { installedRelease: { justUpdated: true, previousVersion: '0.1.30', notes: ['更新装完第一次打开会告诉你已经更新到哪一版。', '更新页能看到当前这一版改了什么。'] } } : {}) }),
  runStartupUpdate: async () => {
    if (query.has('holdUpdate')) await new Promise<void>(() => {})
    throw new Error('本地更新源暂时不可用')
  },
  // 用户自己点「检查更新」时失败的那一条，与启动时自动跑的那一条分开：前者仍要
  // 在更新页上报错，后者只挂一条可关掉的提示。
  checkForUpdates: async () => {
    if (query.has('updateCheckFail')) throw new Error('更新服务器暂时连不上')
    if (query.has('updateRetryAvailable')) return { phase: 'available' as const, currentVersion: '0.1.31', availableVersion: '0.1.32', releaseName: null, releaseNotesText: null, checkedAt: new Date().toISOString(), progress: null, error: null, development: true }
    return { phase: 'idle' as const, currentVersion: '0.1.31', availableVersion: null, releaseName: null, releaseNotesText: null, checkedAt: new Date().toISOString(), progress: null, error: null, development: true }
  },
  downloadUpdate: async () => ({ phase: 'downloading' as const, currentVersion: '0.1.31', availableVersion: '0.1.32', releaseName: null, releaseNotesText: null, checkedAt: new Date().toISOString(), progress: null, error: null, development: true }),
  // 已知31：带 installPostponed 时当作还有工具在装、客户在主进程问的那一句里点了「继续安装」。
  installUpdate: async () => ({ accepted: true as const, ...(query.has('installPostponed') ? { postponed: true as const } : {}) }),
  // 状态栏、侧栏角标和开机提示按检查页「需要处理」那一组数（diagnosticsCountsOf），所以几项跟三档的数对得上：
  // ?diagnosticIssues 是「待处理」，?diagnosticWarnings 是没装的工具（归「可选」）。
  runDiagnostics: async () => {
    if (query.has('diagnosticsFail')) throw new Error('本机环境检查没有跑完')
    const fail = Number(query.get('diagnosticIssues') ?? 0)
    const warn = Number(query.get('diagnosticWarnings') ?? 0)
    const failCount = Number.isFinite(fail) && fail > 0 ? fail : 0
    const warnCount = Number.isFinite(warn) && warn > 0 ? warn : 0
    const items = [
      ...Array.from({ length: failCount }, (_, index) => ({ code: `FIXTURE_ISSUE_${index + 1}`, title: `示例问题 ${index + 1}`, state: 'fail' as const, summary: '本地测试里的一项待处理', durationMs: 1 })),
      ...Array.from({ length: warnCount }, (_, index) => ({ code: `CLI_FIXTURE_${index + 1}`, title: `示例工具 ${index + 1}`, state: 'warn' as const, summary: '未安装', details: { installed: false }, durationMs: 1 })),
    ]
    return { version: 1, generatedAt: new Date().toISOString(), durationMs: 1, counts: { pass: 1, warn: warnCount, fail: failCount, error: 0 }, items }
  },
  reportRendererError: async () => undefined,
  // 三个工具各跑一遍：真实用户多半只配了一两个，所以夹具默认给出「两个能用、
  // 一个还没配」的混合态，而不是三条一样的结论。
  // 外部客户端：装好的那两个各给一条结论，没装的那条 installed 为 false，检查页
  // 据此不列它（同真实主进程的取舍）。
  checkExternalClientConnection: async (tool) => {
    const installed = externalStatuses.find((entry) => entry.tool === tool)?.installed === true
    const base = { tool, siteId: 'solov', installed, endpoint: null as string | null, model: null as string | null,
      detail: null as string | null, status: null as number | null, durationMs: 11, checkedAt: new Date().toISOString() }
    if (!installed) {
      return { ...base, ok: false, layer: 'unconfigured' as const, summary: `尚未检测到 ${tool}`,
        nextStep: '请先在首页安装该客户端或点击「重新检测」，安装完成后再返回自检' }
    }
    if (externalStatuses.find((entry) => entry.tool === tool)?.configurationSource !== 'xingmang') {
      return { ...base, ok: false, layer: 'unconfigured' as const, summary: `尚未为 ${tool} 写入星芒配置`,
        nextStep: '请在首页点击该客户端的「配置」，选择密钥和模型并保存，再返回自检' }
    }
    return { ...base, ok: true, layer: 'network' as const, status: 200, endpoint: 'https://fixture.invalid/v1/models',
      model: 'fixture-model', summary: '当前账号的密钥和模型 fixture-model 都可用', nextStep: '无需处理',
      evidence: '已用配置里的密钥核对当前账号的可用模型清单，fixture-model 在其中；客户端中实际发起的对话由客户端自行发送，本机无法检测' }
  },
  checkProviderConnection: async (provider, approval) => {
    const base = { provider, siteId: 'solov', detail: null as string | null, status: 200 as number | null, durationMs: 12, checkedAt: new Date().toISOString() }
    if (provider === 'grok') {
      return { ...base, ok: false, layer: 'unconfigured' as const, summary: '还没有给 Grok CLI 写入星芒配置', nextStep: '请在首页为该工具写入星芒密钥，完成后再进行自检', endpoint: null, model: null, status: null }
    }
    // 密钥层失败一次，重写 Key 之后再测就该是正常的——这正是「重新写入密钥」
    // 按钮要证明的那条路。
    if (query.has('connectionCredential') && provider === 'claude' && !keyRewritten.has('claude')) {
      return { ...base, ok: false, layer: 'credential' as const, summary: '密钥被拒绝（HTTP 401）', nextStep: '请在「个人中心 › 密钥管理」中确认该工具的密钥是否仍然有效，必要时重新写入', endpoint: 'https://fixture.invalid/v1/messages', model: 'claude-opus-5', detail: 'invalid_api_key', status: 401 }
    }
    if (query.has('connectionFailure') && provider === 'claude') {
      return { ...base, ok: false, layer: 'group' as const, summary: '当前账号分组下没有可用渠道（HTTP 503）', nextStep: '请在「个人中心」确认该工具对应的套餐仍在有效期内，再点击「重新写入密钥」重新签发', endpoint: 'https://fixture.invalid/v1/messages', model: 'claude-opus-5', detail: '当前分组下无可用渠道', status: 503 }
    }
    if (query.has('connectionUnavailable') && provider === 'codex') throw new Error('自检没能完成')
    if (approval?.acknowledgeBilling === true && provider === 'claude') return {
      ...base, ok: true, layer: 'network' as const, verificationLevel: 'messages' as const,
      summary: '测试消息已收到回复', nextStep: '无需处理', evidence: '已用 claude-opus-5 发送一次最小请求',
      endpoint: 'https://fixture.invalid/v1/messages', model: 'claude-opus-5',
    }
    const model = provider === 'codex' ? 'gpt-6-astra' : 'claude-opus-5'
    return {
      ...base, ok: true, layer: 'network' as const, verificationLevel: 'model-catalog' as const,
      ...(provider === 'claude' ? { testId: '1'.repeat(32) } : {}),
      summary: `模型清单包含 ${model}，未验证实际调用`, nextStep: '请在工具中确认',
      evidence: `已用配置中的密钥核对模型清单，未向 ${model} 发送消息`, endpoint: 'https://fixture.invalid/v1/models', model,
    }
  },
  probeCodexResponses: async (acknowledgeBilling, expectedAccountScope) => {
    if (!acknowledgeBilling) throw new Error('请先勾选确认：本次检测将消耗当前账号少量额度')
    if (expectedAccountScope !== accountScope(session)) throw new Error('当前账号已变更，请重新勾选确认后再检测')
    if (nextResponsesHeld) {
      nextResponsesHeld = false
      await new Promise<void>((resolve) => { releaseResponses = resolve })
    }
    if (query.has('responsesFailure')) {
      return { ok: false, layer: 'protocol' as const, summary: '模型未能读取测试工具的结果',
        nextStep: '请稍后重试；如持续出现，请联系客服', endpoint: 'https://fixture.invalid/v1/responses',
        model: 'gpt-6-astra', detail: null, status: 200, durationMs: 15, checkedAt: new Date().toISOString() }
    }
    return { ok: true, layer: 'network' as const, verificationLevel: 'responses-tool-json' as const,
      summary: 'gpt-6-astra 能正常调用工具', nextStep: '无需处理',
      evidence: 'gpt-6-astra 已调用一次不做任何修改的测试工具，并正确读取了结果；Codex 中的实际工作情况仍以实际使用为准',
      endpoint: 'https://fixture.invalid/v1/responses', model: 'gpt-6-astra',
      detail: null, status: 200, durationMs: 15, checkedAt: new Date().toISOString() }
  },
  scanSystem: async (_force, options) => {
    if (failInstallCheck && _force && window.v2Test.calls.some(entry => ['installCli', 'installCodexDesktop'].includes(entry.method))) {
      failInstallCheck = false
      throw new Error('安装后系统检测超时')
    }
    // 同主进程：开机首屏先拿上次落盘的结果（Grok 那时还没装），真扫描随后才回来。
    if (options?.acceptCached && query.has('cachedScan')) {
      const cached = structuredClone(system)
      cached.clis.grok = { ...cached.clis.grok, installed: false, version: null }
      startupScan = new Promise<void>((resolve) => { releaseScan = () => { startupScan = null; resolve() } })
      return { ...cached, cachedAt: '2026-09-21T10:00:00.000Z' }
    }
    if (query.has('desktopEvent')) window.v2Test.emit('onCodexDesktopStatus', { status: { ...system.desktopApps.codex, appVersion: '9.9.9' } })
    const result = structuredClone(system)
    if (startupScan) await startupScan
    else if (holdScan) { holdScan = false; await new Promise<void>((resolve) => { releaseScan = resolve }) }
    return result
  },
  getConfig: async () => {
    const result = structuredClone(config)
    if (rememberStoredWorkspace) result.rememberedWorkspace = settings.workspace
    if (launchedWorkspace) result.rememberedWorkspace = launchedWorkspace
    // 同主进程（isUntouchedStarterWorkspace）：夹具里替用户建的那个文件夹一直空着。
    if (launchedWorkspace === fixtureStarterWorkspace) result.rememberedWorkspaceFresh = true
    // 同主进程：设置页换的那一个，首页据此先进它（Q1）。
    if (settings.workspaceChosenAt !== undefined) {
      result.rememberedWorkspace = settings.workspace
      result.rememberedWorkspaceChosenAt = settings.workspaceChosenAt
    }
    // 同主进程：恢复中没有账号可比，来源只会是 unknown，并带上「待定」标记。
    if (session.restoring) {
      result.ownershipPending = true
      for (const provider of Object.values(result.providers)) if (provider.configurationOwnership === 'account' || provider.configurationOwnership === 'changed') provider.configurationOwnership = 'unknown'
    }
    if (query.has('readOnlyAccountMatch')) {
      const matched = session.authenticated && session.account?.userId === readOnlyConfigOwner.userId && (session.siteId ?? 'solov') === readOnlyConfigOwner.siteId
      for (const provider of Object.values(result.providers)) provider.configurationAccountMatched = matched && !query.has('matchedUnavailable')
    }
    if (holdConfigRead) { holdConfigRead = false; await new Promise<void>((resolve) => { releaseConfigRead = resolve }) }
    return result
  },
  scanExternalClients: async (_force, options) => {
    if (failInstallCheck && window.v2Test.calls.some(entry => entry.method === 'installExternalClient')) {
      failInstallCheck = false
      throw new Error('安装后客户端检测超时')
    }
    // 同主进程：开机那一读只要上次落盘的那份，没有就是空列表。?externalCached 时上次的结果是
    // WorkBuddy 已装好、已配好（这次真检测回来的照夹具的默认值，没装）。
    if (options?.cachedOnly) {
      if (!query.has('externalCached')) return []
      return structuredClone(externalStatuses).map((entry) => ({ ...entry,
        ...(entry.tool === 'workbuddy' ? { installed: true, version: '0.9.0', configured: true, configurationSource: 'xingmang' as const, model: 'cached-model' } : {}),
        cachedAt: '2026-10-05T10:00:00.000Z' }))
    }
    // 回到星芒窗口时只看 WorkBuddy 一家（yoyo 2026-11-18「改」）：同主进程，回的列表里只有它那一条。
    if (options?.only === 'workbuddy') {
      const only = structuredClone(externalStatuses.filter(entry => entry.tool === 'workbuddy'))
      if (query.has('workBuddyAppears')) Object.assign(only[0], { installed: true, pristine: true })
      return only
    }
    const result = structuredClone(externalStatuses)
    if (query.has('otherVolume')) {
      const claude = result.find(entry => entry.tool === 'claudeDesktop')
      if (claude) Object.assign(claude, { installed: false, detectionError: 'Claude Desktop 安装在 D 盘，星芒无法识别，需移回 C 盘才能使用。' })
    }
    if (query.has('externalAccountOwned') && (!session.authenticated || session.account?.userId !== account.userId || (session.siteId ?? 'solov') !== externalOwnerSite)) {
      const owned = result.find((entry) => entry.tool === query.get('externalAccountOwned'))
      if (owned?.configured) Object.assign(owned, { configured: false, configurationSource: 'other' })
    }
    if (options?.only) return result.filter(entry => entry.tool === options.only)
    if (holdExternalScan) { holdExternalScan = false; await new Promise<void>((resolve) => { releaseExternalScan = resolve }) }
    return result
  },
  inspectAntigravity: async () => structuredClone(antigravityStatus),
  installAntigravity: async (target) => {
    window.v2Test.emit('onAntigravityInstallProgress', { target, phase: 'downloading', percent: 42 })
    if (target === 'cli') antigravityStatus.cliInstalled = true
    else antigravityStatus.desktopInstalled = true
    window.v2Test.emit('onAntigravityInstallProgress', { target, phase: 'configuring', percent: null })
    // 同主进程：没登录照样装好，设置没写成的那句随结果回来。
    if (!session.authenticated) return { status: structuredClone(antigravityStatus), configureError: '请先登录账号，再设置 Antigravity' }
    antigravityStatus.configured = true
    if (failInstallCheck) return { status: { supported: true, cliInstalled: false, desktopInstalled: false, configured: false, incomplete: true } }
    return { status: structuredClone(antigravityStatus) }
  },
  openAntigravityDesktop: async () => {
    if (antigravityMode === 'changed') {
      antigravityStatus.external = true
      throw new Error('已保留 Antigravity 的外部配置。')
    }
    if (!antigravityStatus.official) antigravityStatus.configured = true
    return antigravityMode === 'closeFirst' ? { opened: false, closeFirst: true as const } : { opened: true }
  },
  openAntigravityCli: async (workspace) => {
    if (workspace === fixtureGoneWorkspace) throw new Error('项目文件夹不存在，请重新选择')
    if (!antigravityStatus.official) antigravityStatus.configured = true
  },
  // 同主进程 switchSource：切回官方撤掉星芒写的设置，改用当前账号重新写；两张卡共用这一份。
  switchAntigravitySource: async (target) => {
    if (target === 'restore') {
      antigravityStatus.configured = false
      antigravityStatus.external = true
      delete antigravityStatus.canRestore
      return { status: structuredClone(antigravityStatus), message: '已恢复 Antigravity 原来的外部配置。' }
    }
    if (target === 'official' && antigravityMode === 'cleanupFailure') {
      antigravityStatus.configured = false
      antigravityStatus.incomplete = true
      throw new Error('未能移除原网关，请重试。')
    }
    if (antigravityStatus.external && target === 'account') {
      delete antigravityStatus.external
      antigravityStatus.canRestore = true
    }
    if (target === 'official') {
      antigravityStatus.configured = false
      antigravityStatus.official = true
      return { status: structuredClone(antigravityStatus), message: '已切回官方账号。下次打开 Antigravity 时请使用您自己的 Google 账号登录；如 Antigravity 正在运行，请完全退出后重新打开。' }
    }
    delete antigravityStatus.official
    antigravityStatus.configured = true
    return { status: structuredClone(antigravityStatus), message: '已改用当前账号。如 Antigravity 正在运行，请完全退出后重新打开以生效。' }
  },
  installExternalClient: async (tool) => {
    window.v2Test.emit('onExternalClientInstallProgress', { tool, phase: 'downloading', message: '正在下载安装包', percent: 36 })
    if (query.has('externalInstallPending')) await new Promise<void>((resolve, reject) => { releaseLaunch = resolve; cancelExternalInstall = reject })
    // ?externalInstallFailure=claudeDesktop：主进程两路都没装上时写好的那句（claude-desktop-install-failure.ts）。
    if (query.get('externalInstallFailure') === tool && tool === 'claudeDesktop') throw new Error(buildClaudeDesktopInstallFailureMessage('unreachable', { wingetTried: true }))
    if (query.has('externalInstallFailure')) throw new Error('客户端安装失败，请重试')
    const current = externalStatuses.find((entry) => entry.tool === tool)!
    Object.assign(current, { installed: true, version: '2.0.0' })
    window.v2Test.emit('onExternalClientInstallProgress', { tool, phase: 'completed', message: '安装完成', percent: 100 })
    return structuredClone(current)
  },
  // 同主进程：下载那一段点了就停，安装那一步拒绝并给原因（externalCancelRefused）。
  cancelExternalClientInstall: async (tool) => {
    if (query.has('externalCancelRefused')) return { cancelled: false, reason: '正在安装 Claude Desktop，此步骤中断将留下未安装完成的程序，请等待安装结束。' }
    cancelExternalInstall?.(new Error(`${tool} 安装已取消`))
    return { cancelled: true, reason: null }
  },
  // ?externalLaunchElevated：同主进程在「星芒是右键以管理员身份运行的」时打开 Claude Desktop 的回法。
  launchExternalClient: async (tool) => {
    if (query.has('externalLaunchPending')) await new Promise<void>((resolve) => { releaseLaunch = resolve })
    externalStatuses.find((entry) => entry.tool === tool)!.running = true
    return tool === 'claudeDesktop' && query.has('externalLaunchElevated') ? { preparationSkipped: 'elevated' } : {}
  },
  // 同主进程：只改 Claude Desktop 登录页那个选择，星芒那份留着；?externalReconnect 时那份已经用不上。
  switchExternalClientSource: async (tool, target) => {
    const current = externalStatuses.find((entry) => entry.tool === tool)!
    if (target === 'account' && query.has('externalReconnect')) return { tool, target, outcome: 'reconnect' as const }
    if (target === 'official') Object.assign(current, { configured: false, configurationReady: false, configurationSource: 'other', officialAccount: true })
    else Object.assign(current, { configured: true, configurationReady: true, configurationSource: 'xingmang', officialAccount: undefined })
    return { tool, target, outcome: 'switched' as const, backups: ['C:\\Fixture\\Claude-3p\\claude_desktop_config.json.bak'],
      message: target === 'official' ? '已切回官方账号，原配置已备份。' : '已改用当前账号，原配置已备份。' }
  },
  chooseWorkspace: async (options) => {
    if (query.has('workspaceCancel')) return null
    const workspace = options?.createStarter ? fixtureStarterWorkspace : 'C:\\Selected Project'
    fixtureRememberWorkspace(workspace, false)
    config.workspace = workspace
    return workspace
  },
  takeExternalDeepLink: async () => {
    if (query.has('deepLinkFail')) throw new Error('回跳参数已过期')
    // 已登录时点开的邀请链接：主进程只交出一次，跟真的一样。
    if (query.has('inviteLink') && !inviteLinkTaken) { inviteLinkTaken = true; return { kind: 'invite' as const, code: query.get('inviteLink') ?? '' } }
    return null
  },
  // 首页活动卡片按它列档位：110 付 100、240 付 200、4000 付 2000。
  ...(billingFixture || query.has('emptyOrders') ? {
    getAccountTopupOrders: async ({ page = 1, pageSize = 20 }: Parameters<XingmangApi['getAccountTopupOrders']>[0]) => ({ page, pageSize, total: 0, orders: [] }),
  } : {}),
  getAccountTopupInfo: async () => ({ onlineTopupEnabled: true, stripeTopupEnabled: false, creemTopupEnabled: false, waffoPancakeTopupEnabled: false, redemptionEnabled: true, paymentComplianceConfirmed: true, paymentComplianceTermsVersion: '1',
    paymentMethods: billingFixture && session.siteId === 'solov-api'
      ? [{ type: 'alipay', name: '模拟支付', provider: 'epay' as const, color: null, icon: null, minTopup: 1 }] : [],
    minTopup: 1, amountOptions: [10, 110, 240, 4000], discounts: { 110: 100 / 110, 240: 200 / 240, 4000: 0.5 }, topupLink: null }),
  getAccountNotice: async () => {
    if (noticeOverride) return noticeOverride
    if (query.has('noticeTimeline')) return { id: 'newapi-timeline-fixture', text: query.has('noticeCollection') ? collectionFixture : '', bulletins: timelineFixture() }
    if (query.has('noticeCollection')) return { id: 'newapi-collection-fixture', text: collectionFixture }
    if (query.has('noticeOversized')) throw new Error("Error invoking remote method 'account:get-notice': Error: 公告读取响应超过 512 KB 安全上限")
    if (query.has('noticeNative')) return { id: 'native-notice', text: nativeFixtureNotice }
    if (query.has('noticeMarkdown')) return { id: 'markdown-notice', text: '# 服务公告\n\n- 第一项\n- 第二项\n\n**重点提醒**：请查看 [官方说明](https://xm.solov.cc/help)。' }
    // 公告里的图（D89 a）：官网的一张能下、一张下不下来，外站的一张不该交给主进程。
    if (query.has('noticeImage')) return { id: 'image-notice', text: query.has('noticeImageHtml')
      ? '<p>活动海报</p><img src="https://xm.solov.cc/qr.png" alt="官方二维码"><img src="https://xm.solov.cc/missing.png" alt="下不下来"><img src="https://attacker.invalid/qr.png" alt="外部图片">'
      : '# 活动海报\n\n![官方二维码](https://xm.solov.cc/qr.png)\n\n![下不下来](https://xm.solov.cc/missing.png)\n\n![外部图片](https://attacker.invalid/qr.png)' }
    if (session.siteId === 'solov-api') return query.has('noticeEmpty') ? null : {
      id: 'sub2api-notices', text: '服务通知\n\n套餐更新', entries: [
        { id: '12', title: query.has('noticeLongTitle') ? '服务通知：模型与套餐更新说明 / Service announcement: updated models and subscriptions, pricing details and account usage policies' : '服务通知', text: '**系统升级完成**，请重新读取分组。', read: noticesRead.has('12'), publishedAt: '2026-09-28T12:00:00.000Z' },
        { id: '8', title: '套餐更新', text: '<p>套餐详情已更新</p><script>window.nativeXss=true</script>', read: noticesRead.has('8'), publishedAt: '2026-09-20T12:00:00.000Z' },
      ],
    }
    return { id: 'local-notice', text: '本地测试公告' }
  },
  getAccountNoticeImage: async (url: string) => {
    if (url === 'https://xm.solov.cc/qr.png') return nativeFixturePng
    throw new Error("Error invoking remote method 'account:get-notice-image': Error: 公告图片下载失败，服务返回 HTTP 404")
  },
  markAccountNoticeRead: async (_snapshotId: string, entryId: string) => {
    if (query.has('noticeMarkPending')) await new Promise<void>((resolve) => pendingNoticeMarks.set(entryId, resolve))
    noticesRead.add(entryId)
  },
  syncLocalNoticeReads: async (scope: string, ids: string[]) => {
    if (window.fixtureNoticeStore) return window.fixtureNoticeStore(scope, ids)
    const next = [...new Set([...(localNoticesRead.get(scope) ?? []), ...ids])].slice(-200)
    localNoticesRead.set(scope, next)
    return next
  },
  getAccountStatus: async () => ({ systemName: 'Fixture', version: '1', setupComplete: true, quotaPerUnit: 500000, quotaDisplayType: 'USD', usdExchangeRate: 7.3, registerEnabled: true, passwordRegisterEnabled: true, emailVerificationEnabled: true, turnstileCheckEnabled: false }),
  // rememberedLegacy：历史账号记住过注册邮箱（#480 复核 F12，昵称和邮箱不一样）。
  getRememberedAccountLogin: async (siteId) => query.has('rememberedLegacy') && siteId === 'solov-api' ? { identifier: 'user@example.test', password: 'fixture-password' } : null,
  setRememberedAccountLogin: async () => {},
  loginAccount: async (input) => { if (input.siteId !== undefined && input.siteId !== fixtureAccountSite) throw new Error('本软件不支持该账号。'); const resolvedSite = input.siteId ?? (query.has('sub2api') ? 'solov-api' : fixtureAccountSite); session = { authenticated: true, account, ...(resolvedSite === 'solov-api' ? sub2ApiMetadata : { siteId: 'solov' as const }) }; return { ...session, account, accessExpiresAt: null } },
  registerAccount: async () => {},
  // 同主进程：会话变化的事件先到界面，退出这次调用后返回（#1098）。
  logoutAccount: async () => {
    session = { ...session, authenticated: false, account: null }
    window.v2Test.emit('onAccountSessionChanged', session)
  },
  // codexOlderSessions：Codex 聊过两次，只是都比首页取的最近 60 条旧，列表里一条也没有（已知40）。
  listProviderSessions: async () => ({ items: query.has('recentWorkspaces') ? recentWorkspaceSessions.map((item) => ({ ...item })) : [], page: 1, pageSize: 60, total: query.has('recentWorkspaces') ? recentWorkspaceSessions.length : 0, pages: 1, stats: { total: query.has('recentWorkspaces') ? recentWorkspaceSessions.length : query.has('codexOlderSessions') ? 2 : 0, byProvider: { claude: query.has('recentWorkspaces') ? 3 : 0, codex: query.has('recentWorkspaces') ? 1 : query.has('codexOlderSessions') ? 2 : 0, gemini: query.has('recentWorkspaces') ? 1 : 0, grok: 0 } }, capabilities: { claude: sessionCapability('claude'), codex: sessionCapability('codex'), gemini: sessionCapability('gemini'), grok: sessionCapability('grok') } }),
  openProviderSessionDirectory: async () => true,
  openProviderConfigDirectory: async () => true,
  getProviderSessionDetail: async (id: string) => {
    const item = recentWorkspaceSessions.find((entry) => entry.id === id)
    if (!item) throw new Error('会话不存在。')
    return { session: { ...item }, messages: [], messageStats: { total: 0, user: 0, assistant: 0, system: 0, other: 0, invalidLines: 0 }, messagesTruncated: false, sourceTruncated: false }
  },
  archiveSession: async (nativeId: string) => fixtureSetArchived(nativeId, true),
  restoreSession: async (nativeId: string) => fixtureSetArchived(nativeId, false),
  deleteProviderSession: async (id: string) => {
    const index = recentWorkspaceSessions.findIndex((entry) => entry.id === id)
    if (index < 0) throw new Error('会话不存在。')
    const [item] = recentWorkspaceSessions.splice(index, 1)
    return { id, provider: item.provider, deletedFiles: 1 }
  },
  listBackups: async () => [],
  // 「备份迁移」最下面的「星芒占用空间」（D100）一点开这一组就六行各问一次；这里只给个小数，业务回归在 e2e/v2-business。
  inspectStorageUsage: async (part) => (part === 'backups' ? { bytes: 4096, backupCount: 0 } : part === 'downloads' ? { bytes: 0, installing: false } : { bytes: 4096 }),
  cleanStorage: async () => ({ freedBytes: 0, kept: 0 }),
  exportDiagnostics: async () => ({ outputPath: 'C:\\Fixture\\xingmang-diagnostics.txt' }),
  revealExportedFile: async () => true,
  launchCli: async (_provider, workspace) => {
    // ?workspaceGone：记录里的 my-app 已经被删了，同主进程打开时报这一句（provider-launch-service.ts 的 launchProviderOperation）。
    if (query.has('workspaceGone') && workspace === 'C:\\work\\my-app') throw new Error('项目文件夹不存在，请重新选择')
    // ?launchDeclined：头一次打开时在「不建议在此文件夹中打开」那一问里点了「暂不打开」，主进程回 declined（N11）。
    if (query.has('launchDeclined') && window.v2Test.calls.filter((call) => call.method === 'launchCli').length === 1) return { declined: true }
    if (query.has('launchRemembers')) {
      launchedWorkspace = config.workspace
      return { rememberedWorkspace: launchedWorkspace, ...(launchedWorkspace === fixtureStarterWorkspace ? { rememberedWorkspaceFresh: true } : {}) }
    }
    // ?launchReadOnly：打开前试写不进去（只读盘），主进程照样打开，带回 workspaceReadOnly（D17）。
    if (query.has('launchReadOnly')) return { workspaceReadOnly: true }
    return query.has('launchPending') ? new Promise<{}>((resolve) => { releaseLaunch = () => resolve({}) }) : query.has('launchOverride') ? { configOverrideNotice: '该项目文件夹中有独立的设置，将导致 Claude Code 不使用当前账号，余额与用量将无法对应。如非有意设置，请更换文件夹打开。' } : {}
  },
  launchCodexDesktop: async () => {
    // ?codexLaunchFailure=activation：Windows 不肯起已装好的 Codex（0x80270254）；=offline：Windows 联网核对许可超时
    // （0x80072EE2）；=windows-update：Windows 更新服务被关了，第一次启动验证不了；=generic：等了 38 秒没起来。
    // 几句都是主进程 describeCodexDesktopLaunchFailure 写出来的原样。
    const failure = query.get('codexLaunchFailure')
    if (failure === 'activation') throw new Error(`Codex 桌面端未能打开：${codexDesktopActivationBrokenSentence(38)}`)
    if (failure === 'offline') throw new Error(`Codex 桌面端未能打开：${codexDesktopActivationOfflineSentence(58)}`)
    if (failure === 'windows-update') throw new Error(`Codex 桌面端未能打开：${codexDesktopWindowsUpdateBlockedSentence(62)}`)
    if (failure === 'generic') throw new Error('Codex 桌面端未能打开：等待 38 秒，Codex 未能启动。请关闭所有 Codex 窗口后点击「重试」。如需确认是否为 Codex 自身问题，可在开始菜单中搜索「ChatGPT」并直接打开：如同样无法打开，则为 Codex 当前版本的问题，可等待微软商店更新，或先使用 Codex CLI；如开始菜单中可以打开而星芒中无法打开，请联系客服。')
    return { restarted: false, status: system.desktopApps.codex, ...(query.has('localeLaunchWarning') ? { chineseLocale: { status: 'failed' as const, message: 'Codex 已打开，但本次未能切换为中文界面。请先保存当前工作，再在首页点击「打开」，选择「重开 Codex」重试。' } } : {}) }
  },
  // ?restartPostponed：「创作」里还有事在做，客户在主进程那一问（D10）里点了「等待完成」，这次没发重启。
  restartWindows: async () => query.has('restartPostponed') ? { postponed: true as const } : {},
  inspectCodexDesktopLocale: async () => ({ installed: true, version: 'fixture', running: true, configPath: 'C:\\Fixture\\config.toml', configuredLocale: 'zh-CN', effectiveLocale: 'zh-CN', chineseResources: { available: true, frontendChunk: true, menuLocale: true, pakLocale: true, resourceRoot: 'C:\\Fixture' }, needsRestart: true, error: null }),
  setCodexDesktopLocale: async (locale) => {
    settings = { ...settings, codexDesktopChineseRuntimePatch: locale === 'zh-CN' ? 'enabled' : 'disabled' }
    const failed = query.has('localeRetry') && window.v2Test.calls.filter((call) => call.method === 'setCodexDesktopLocale').length === 1
    return { installed: true, version: 'fixture', running: true, configPath: 'C:\\Fixture\\config.toml', configuredLocale: locale, effectiveLocale: locale, chineseResources: { available: true, frontendChunk: true, menuLocale: true, pakLocale: true, resourceRoot: 'C:\\Fixture' }, needsRestart: failed, error: null, restarted: true, runtimeVerified: !failed,
      ...(failed ? { warning: '中文设置已保存，但本次未确认中文界面生效。请再次启用中文界面以重试。' } : {}) }
  },
  getCodexDesktopStatus: async () => structuredClone(system.desktopApps.codex),
  // 配置里「界面语言与文件夹权限」头一次展开就读一次（UI v4）。
  inspectCodexWorkspacePermissions: async () => ({ configPath: 'C:\\Fixture\\config.toml', workspace: config.workspace, configExists: true, trustLevel: 'trusted' as const, approvalPolicy: null, permissionProfile: null, sandboxMode: null, control: 'available' as const, error: null }),
  // 「安装」遇到缺 / 认不出的 Node 会先走这一步（第十一批 2），装完运行环境即就绪。
  installNodeRuntime: () => {
    nodeInstallInFlight ??= (async () => {
      // 停在半路，好看「正在准备 Node.js 运行环境」那一段里再点别的工具（并发竞态 BF3）。
      if (nextNodeInstallHeld) {
        nextNodeInstallHeld = false
        await new Promise<void>((resolve) => { releaseNodeInstall = resolve })
      }
      if (query.has('nodeInstallFail')) throw new Error('下载 Node.js 时 ETIMEDOUT')
      system.runtime.node = { ...system.runtime.node, installed: true, version: 'v24.0.0', tooOld: false, versionStatus: 'supported' }
      system.runtime.npm = { ...system.runtime.npm, installed: true, version: '11.0.0' }
      return { installed: true as const, action: 'installed' as const, method: 'msi' as const, source: null, version: 'v24.0.0', architecture: 'x64' as const, pathRefreshRequired: true, systemRestartRequired: query.has('nodeRestart') }
    })().finally(() => { nodeInstallInFlight = null })
    return nodeInstallInFlight
  },
  // 首页「安装 Git」：主进程按当前用户代装，装完重新检测就能看到版本。
  installGitRuntime: async () => {
    if (query.has('gitInstallFail')) throw new Error('Git 没装上。国内镜像：HTTP 404；Git 官方源：下载超时')
    // Mac 上客户在苹果的安装窗口里点了「取消」（第十六批 2）。
    if (query.has('gitCancel')) return { installed: false, action: 'cancelled' as const, source: null, version: null, architecture: 'arm64' as const, pathRefreshRequired: false, message: '未安装 Git。如有需要，请再次点击「安装 Git」。' }
    system.runtime.git = { ...system.runtime.git, installed: true, version: '2.55.0', path: 'C:\\Users\\Fixture\\AppData\\Local\\Programs\\Git\\cmd\\git.exe' }
    return { installed: true as const, action: 'installed' as const, source: 'npmmirror' as const, version: '2.55.0.5', architecture: 'x64' as const, pathRefreshRequired: true }
  },
  // Windows 上由主进程代装 Python，装完重新检测就能看到版本。
  installPythonRuntime: async () => {
    system.runtime.python = { ...system.runtime.python, installed: true, version: '3.13.7', path: 'C:\\Users\\Fixture\\AppData\\Local\\Programs\\Python\\Python313\\python.exe' }
    return { installed: true as const, action: 'installed' as const, method: 'exe' as const, source: 'python-org' as const, version: '3.13.7', architecture: 'x64' as const, pathRefreshRequired: true }
  },
  installCli: async (provider, version, replace) => {
    // 停在半路，好看「安装中」那一行；releaseInstall 带一句话就当没装上（取消也是这样结束的）。
    if (nextInstallHeld) {
      nextInstallHeld = false
      await new Promise<void>((resolve, reject) => { releaseInstall = (error) => error ? reject(new Error(error)) : resolve() })
    }
    let removed
    if (replace) {
      replacingClaude = true
      window.v2Test.emit('onInstallProgress', { provider, state: 'output', message: '正在卸载' })
      try {
        removed = await uninstallFixture(provider)
        if (removed.outcome === 'delegated') return removed
        if (query.has('switchWriteFailure')) throw new Error('Claude Code 安装失败：网络连接中断 ETIMEDOUT')
      } finally { replacingClaude = false }
    }
    if (query.has('installPermissionDenied')) throw new Error(`Grok CLI 安装失败：npm 官方源：EPERM: operation not permitted, mkdir`)
    system.clis[provider] = { ...system.clis[provider], installed: true, version: query.has('wrongVersion') ? '1.1.0' : version ?? '2.0.0', latestVersion: '2.0.0', updateAvailable: false, ...(replace ? { installSource: 'npm' as const } : {}) }
    return removed
  },
  // 同主进程：取消只是递个话，那次安装自己报错结束（测试里用 releaseInstall 放行）。
  cancelCliInstall: async () => replacingClaude ? { cancelled: false, reason: '此步骤已无法取消。' } : { cancelled: true, reason: null },
  // 同主进程：卸完这一份就不在了，也不再带安装来源。
  uninstallCli: uninstallFixture,
  // 「一键清理」：第一次那个文件还被占着，第二次删掉了。
  cleanUninstallLeftovers: async () => {
    leftoverCleanups += 1
    return { remaining: leftoverCleanups === 1 ? 1 : 0 }
  },
  installCodexDesktop: async () => {
    if (!system.desktopApps.codex.installed) {
      system.desktopApps.codex = { ...system.desktopApps.codex, installed: true, version: '1.2.3', appVersion: '1.2.3' }
      return { action: 'installed' as const, previousVersion: null, installedVersion: '1.2.3' }
    }
    if (!query.has('codexMacUpdate')) return { action: 'unchanged' as const, previousVersion: '1.2.3', installedVersion: '1.2.3' }
    if (nextInstallHeld) {
      nextInstallHeld = false
      await new Promise<void>((resolve, reject) => { releaseInstall = (error) => error ? reject(new Error(error)) : resolve() })
    }
    system.desktopApps.codex = { ...system.desktopApps.codex, version: '1.3.0', appVersion: '1.3.0', latestVersion: '1.3.0', running: false,
      updateAvailable: false, updateState: 'latest', mirrorUpdateAvailable: false }
    return { action: 'updated' as const, previousVersion: '1.2.3', installedVersion: '1.3.0' }
  },
  getAccountKeys: async () => {
    const held = heldAccountKeys
    if (held) await new Promise<void>((resolve) => held.push(resolve))
    // clientKeyGroups：编号倒序，最新那把是 8 月 AI 对话在 Claude-ANTI 里签的，那个分组账号现在用不了（见 getAccountUsableGroups）。
    if (query.has('clientKeyGroups')) return { keys: [
      { id: 403, name: 'xingmang-chat-msu81uct-5e3c562e6de0', group: 'Claude-ANTI', maskedKey: 'sk-u7••••dtsW', status: 1, remainQuota: 10, usedQuota: 0, unlimitedQuota: true, createdAt: '', accessedAt: null, expiredAt: null },
      { id: 402, name: 'my-claude', group: 'Claude AWS-B', maskedKey: 'sk-66••••gPdO', status: 1, remainQuota: 10, usedQuota: 0, unlimitedQuota: true, createdAt: '', accessedAt: null, expiredAt: null },
      { id: 401, name: 'xingmang-desktop-claude', group: 'Claude-MAX', maskedKey: 'sk-cl••••5678', status: 1, remainQuota: 10, usedQuota: 0, unlimitedQuota: true, createdAt: '', accessedAt: null, expiredAt: null },
    ], total: 3, page: 1, pageSize: 100 }
    return { keys: query.has('keyOptions') ? [
    { id: 201, name: 'coding-key', group: 'Codex_pro', maskedKey: 'sk-se••••9012', status: 1, remainQuota: 10, usedQuota: 0, unlimitedQuota: true, createdAt: '', accessedAt: null, expiredAt: null },
    { id: 202, name: 'custom-key', group: 'Custom group', maskedKey: 'sk-ot••••1234', status: 1, remainQuota: 10, usedQuota: 0, unlimitedQuota: true, createdAt: '', accessedAt: null, expiredAt: null },
  ] : [], total: query.has('keyOptions') ? 2 : 0, page: 1, pageSize: 100 }
  },
  getAccountKeyOptions: async (provider: ProviderId) => {
    const reads = (keyMetadataReads.get(provider) ?? 0) + 1
    keyMetadataReads.set(provider, reads)
    if (query.get('keyMetadataFail') === provider) throw new Error('当前密钥信息暂时无法获取')
    if (query.get('keyMetadataPending') === provider && reads === 1) await new Promise<void>((resolve) => pendingKeyMetadata.set(provider, resolve))
    const automatic = resolveManagedCliKeyProfiles(session.siteId)[provider]
    const keyId = selectedKeyIds.get(provider)
    const stored = config.providers[provider]
    return { current: { preview: stored.hasApiKey ? stored.apiKeyPreview : null, keyId: keyId ?? null,
      name: keyId === 201 ? 'coding-key' : keyId === 202 ? 'custom-key' : null,
      group: keyId === 201 ? 'Codex_pro' : keyId === 202 ? 'Custom group' : null },
      automatic: { name: automatic.keyName, group: automatic.group } }
  },
  // clientGroupRejected：Claude-MAX 那把一检测就是服务端删了分组（列表里还当它能用，比如分组是刚删的），Claude AWS-B 那把能用。
  listAccountKeyModels: async (id: number) => {
    if (query.has('clientGroupRejected') && id === 401) throw new Error('模型查询失败，服务返回 403：无权访问 Claude-MAX 分组 (request id: fixture-20261119)')
    if (query.has('clientGroupRejected') && id === 402) return ['claude-fixture']
    return id === 201 ? ['gpt-5.6-sol'] : query.has('emptyKeyModels') ? [] : ['fixture-model', 'fixture-other']
  },
  saveConfigWithAccountKey: async (input) => {
    selectedKeyIds.set(input.provider, input.keyId)
    config.providers[input.provider] = { ...config.providers[input.provider], configurationOwnership: 'account', model: input.model, apiKeyPreview: input.keyId === 201 ? 'sk-se••••9012' : 'sk-ot••••1234' }
    return { backups: [], files: [] }
  },
  switchToOfficialAccount: async (provider: ProviderId, mode?: 'merge' | 'reset' | 'repair') => {
    // 真实的 Codex 切回官方后 config.toml 不再指向中转，actualBaseUrl 为空。
    const rebuilt = mode === 'reset' || mode === 'repair'
    config.providers[provider] = { ...config.providers[provider], hasApiKey: false,
      ...(provider === 'codex' ? { codexAuthMode: 'chatgpt' as const, actualBaseUrl: '', matchesRelay: false } : {}),
      ...(rebuilt ? { configBroken: false, codexAuthBroken: false } : {}) }
    return { backups: [], files: [], ...(rebuilt ? {} : commandConfirmationQuestion(provider)) }
  },
  answerClaudeCommandConfirmation: async (choice: 'ask' | 'keep') => {
    commandConfirmationAnswered = true
    return { choice, changed: choice === 'ask' }
  },
  switchAccountSource: async (provider: ProviderId, target: 'account' | 'official') => {
    if (target === 'official') {
      config.providers[provider] = { ...config.providers[provider], hasApiKey: false, matchesRelay: false, actualBaseUrl: '',
        ...(provider === 'codex' ? { codexAuthMode: 'chatgpt' as const } : {}) }
      return { provider, target, backupId: 'fixture-backup', verified: false, loginRequired: false, message: '已切回官方账号，原来的配置已备份。',
        ...(query.has('runningTools') ? { runningTools: fixtureRunningTools([provider]) } : {}), ...commandConfirmationQuestion(provider) }
    }
    // 真实的切换遇到工具读不了的文件改走重置，切完文件就好了。
    config.providers[provider] = { ...config.providers[provider], hasApiKey: true, matchesRelay: true, actualBaseUrl: config.providers[provider].baseUrl,
      configurationOwnership: 'account', configBroken: false, codexAuthBroken: false, ...(provider === 'codex' ? { codexAuthMode: 'apikey' as const, codexDeepSeek: false } : {}),
      // 从 DeepSeek 开放平台切回来，型号换回当前账号那边的。
      ...(provider === 'codex' && config.providers.codex.codexDeepSeek ? { model: 'fixture-model' } : {}) }
    return { provider, target, backupId: 'fixture-backup', verified: true, loginRequired: false, message: '已改用当前账号，连接自检通过。',
      ...(query.has('runningTools') ? { runningTools: fixtureRunningTools([provider]) } : {}) }
  },
  inspectRunningTools: async (providers: ProviderId[]) => fixtureToolsRunning
    ? fixtureRunningTools(providers)
    : { running: [], unknown: [], codexDesktopRunning: false, canRestartCodexDesktop: false },
  // modelGone：Claude Code 里设的默认模型当前账号用不了，打开前该问一句；换过之后就不再问。
  checkToolModels: async (provider: ProviderId) => query.has('modelListed') ? { status: 'ok' as const, pickerRefreshed: false }
    : query.has('modelGone') && provider === 'claude' && config.providers.claude.model !== 'claude-opus-5-5'
    ? { status: 'unavailable' as const, model: config.providers.claude.model, replacement: 'claude-opus-5-5' }
    : { status: 'skipped' as const },
  // cliModelHints：服务状态文件的型号表把 Claude Code 的默认换成 claude-opus-6、Codex 的换成 gpt-fixture。
  getCliModelHints: async () => query.has('cliModelHints') ? { claude: { default: 'claude-opus-6' }, codex: { default: 'gpt-fixture' } } : null,
  // templateFilled：开机恢复账号后给老配置补齐了新版设置，角落该说一句。
  // templateDeferred：开机那轮 Codex 开着没补成，隔一阵再要（retry）时已经关了、补上了。
  fillToolTemplateDefaults: async (retry?: boolean) => query.has('templateDeferred')
    ? retry ? { filled: ['codex'] as ProviderId[] } : { filled: [] as ProviderId[], pending: ['codex'] as ProviderId[] }
    : { filled: query.has('templateFilled') ? ['codex', 'claude'] as ProviderId[] : [] },
  // keyOptions、clientKeyGroups 列出的密钥所在的分组账号都还能用，只有 Claude-ANTI 那把不行。
  getAccountUsableGroups: async () => [
    { name: session.siteId === 'solov-api' ? 'Codex_pro' : 'GPT', description: 'Codex', ratio: 1 },
    ...(query.has('keyOptions') && session.siteId !== 'solov-api' ? [{ name: 'Codex_pro', description: 'Codex', ratio: 1 }] : []),
    ...(query.has('keyOptions') ? [{ name: 'Custom group', description: 'Custom', ratio: 1 }] : []),
    ...(query.has('clientKeyGroups') ? [{ name: 'Claude-MAX', description: 'Claude', ratio: 1 }, { name: 'Claude AWS-B', description: 'Claude', ratio: 1 }] : []),
  ],
  createAccountKey: async () => undefined,
  changeAccountPassword: async () => {
    if (session.siteId === 'solov-api') {
      session = { ...session, authenticated: false, account: null }
      window.v2Test.emit('onAccountSessionChanged', session)
    }
    return { changed: true as const }
  },
  listConfiguredModels: async (provider: ProviderId) => {
    const held = heldConfiguredModels.get(provider)
    if (held) await new Promise<void>((resolve) => held.push(resolve))
    // codexGrokModels：密钥能用 grok-4.6 和 grok-4.7，Codex 的两处型号列表只该列出 grok-4.7。
    if (query.has('codexGrokModels')) return ['gpt-6-astra', 'grok-4.6', 'grok-4.7']
    return query.has('clientModels') ? ['gpt-fixture', 'deepseek-fixture', 'claude-fixture'] : query.has('cliDefaultModels') ? detectedModelsByProvider[provider] : [config.providers[provider].model || 'fixture-model']
  },
  configureExternalTool: async (tool, input) => {
    if (query.has('clientSaveFailure')) throw new Error('配置保存失败，原配置已保留')
    const saving = externalStatuses.find((entry) => entry.tool === tool)!
    // 同主进程：自动连的那一次只写从没配置过的。
    if (input.automatic && !saving.pristine) throw new Error(`${tool} 已有配置或正在运行，本次未自动连接`)
    delete saving.pristine
    Object.assign(saving, { configured: true, ...(tool === 'claudeDesktop' ? { configurationReady: true } : {}), model: input.model, configurationSource: 'xingmang', configurationError: null })
    return { tool, model: input.model, path: tool === 'claudeDesktop' ? 'C:\\Fixture\\Claude-3p\\configLibrary\\fixture.json' : `C:\\Fixture\\${tool}\\config.json`,
      files: [], backups: ['C:\\Fixture\\config.bak'], outcome: 'configured' as const,
      message: '配置已保存，请重新打开客户端。', restartRequired: true,
      connectionVerified: true,
      connection: { tool, siteId: 'solov', installed: true, ok: true, layer: 'network' as const,
        summary: `当前账号的密钥和模型 ${input.model} 都可用`, nextStep: '无需处理',
        evidence: `已用配置里的密钥核对当前账号的可用模型清单，${input.model} 在其中；客户端中实际发起的对话由客户端自行发送，本机无法检测`,
        endpoint: 'https://fixture.invalid/v1/models', model: input.model, detail: null, status: 200, durationMs: 9,
        checkedAt: new Date().toISOString() } }
  },
  listModels: async () => detectedModels,
  syncManagedCliKeys: async () => {
    // ?regrouped=claude：这个工具的 Key 换了分组（买了订阅、订阅到期），开机这一轮要给已连好的它换 Key。
    // 同主进程：已下线的 Gemini CLI 不再领 Key。
    const providers = ['claude', 'codex', 'grok'] as ProviderId[]
    if (query.has('retryCodex')) return { ready: [], failed: [{ provider: 'grok' as const, group: 'group', message: '分组不可用' }] }
    const regrouped = providers.filter((provider) => query.get('regrouped') === provider)
    // ?imageSkillStale：画图技能里有客户改过的文件、没自动换成新版，首页出带「更新」的那句；点过「更新」换好以后不再带。
    const imageSkillStale = query.has('imageSkillStale') && !imageSkillUpdated ? { imageSkillStale: '0123456789abcdef0123456789abcdef' } : {}
    // ?imageToolInstalled=codex 或 claude,codex：画图工具这一轮才登记进这几家。同主进程：只有登记上的那一轮带，后面几轮不带。
    const installedNow = imageToolInstalledReported ? [] : providers.filter((provider) => (query.get('imageToolInstalled') ?? '').split(',').includes(provider))
    imageToolInstalledReported = true
    const imageToolInstalled = installedNow.length ? { imageToolInstalled: installedNow } : {}
    const result = { ready: providers.map((provider) => ({ provider, group: `${provider}-group`, name: `${provider}-key` })), failed: [], ...(regrouped.length ? { regrouped } : {}), ...imageSkillStale, ...imageToolInstalled }
    if (!query.has('bootstrapPending')) return result
    return new Promise<typeof result>((resolve) => { releaseBootstrap = () => resolve(result) })
  },
  // ?imageSkillUpdate=busy：文件被占着没换成；=failed：别的原因没换成；=throw：主进程直接报错。缺省 = 换好了。
  updateImageSkill: async () => {
    const outcome = query.get('imageSkillUpdate')
    if (outcome === 'throw') throw new Error("EPERM: operation not permitted, open 'C:\\Users\\fixture\\.claude\\skills\\images\\SKILL.md'")
    if (outcome === 'busy') return { updated: false, busy: true }
    if (outcome === 'failed') return { updated: false }
    imageSkillUpdated = true
    return { updated: true }
  },
  configureManagedCliKeys: async (input) => {
    if (input.subscriptionCheck) {
      if (++groupChecks === 1 && billingFixture === 'timeout') return { subscriptionIssue: 'network' as const, configured: [], failed: [] }
      if (billingFixture === 'unauthorized') return { subscriptionIssue: 'auth' as const, configured: [], failed: [] }
      if (billingFixture === 'existing') return { subscriptionCurrent: ['claude' as const], configured: [], failed: [] }
    }
    const configured: ProviderId[] = []
    const failed: Array<{ provider: ProviderId; message: string }> = []
    for (const provider of input.providers) {
      if (query.has('retryCodex') && provider === 'codex' && window.v2Test.calls.filter(entry => entry.method === 'configureManagedCliKeys').length === 1) {
        failed.push({ provider, message: 'ETIMEDOUT' })
        continue
      }
      if (query.has('bootstrapPartial') && provider === 'claude' && window.v2Test.calls.filter((entry) => entry.method === 'configureManagedCliKeys').length === 1) {
        failed.push({ provider, message: 'Claude 分组暂时不可用' })
        continue
      }
      if (query.get('notEnabled') === provider) {
        failed.push({ provider, message: '分组不存在、不可用或名称重复，请确认账号可用分组' })
        continue
      }
      // 真机上只更新要照着原文件改，读不了的 config.toml 会被拒（config-files.ts 的 describeBrokenConfig）。
      if (query.has('codexUnreadable') && provider === 'codex' && config.providers.codex.configBroken && input.mode !== 'reset' && input.mode !== 'repair') {
        failed.push({ provider, message: 'Codex 的配置文件内容有误（第 2 行附近），星芒未改动该文件。' })
        continue
      }
      keyRewritten.add(provider)
      config.providers[provider] = { ...config.providers[provider], configurationOwnership: 'account', exists: true, hasApiKey: true, matchesRelay: true, actualBaseUrl: config.providers[provider].baseUrl, model: input.preferredModels[provider] || 'fixture-model', ...(provider === 'codex' ? { codexAuthMode: 'apikey' as const } : {}), ...(input.mode === 'reset' || input.mode === 'repair' ? { configBroken: false, codexAuthBroken: false } : {}) }
      if (query.has('autoFallback') && provider === 'codex') {
        config.providers[provider].model = 'gpt-5.6-sol'
        config.providers[provider].apiKeyPreview = 'sk-se••••9012'
        selectedKeyIds.set(provider, 201)
      }
      configured.push(provider)
    }
    return { configured, failed }
  },
  saveConfig: async (input) => {
    const current = config.providers[input.provider]
    if ('source' in input) {
      // DeepSeek 开放平台：主进程写的是 DeepSeek 的地址，认出来是 codexDeepSeek，不是当前账号的站。
      config.providers.codex = { ...current, codexDeepSeek: true, configurationOwnership: 'manual', exists: true, hasApiKey: true, matchesRelay: false,
        actualBaseUrl: 'https://api.deepseek.com', model: input.model, codexAuthMode: 'apikey' }
      return { backups: [], files: [] }
    }
    config.providers[input.provider] = {
      ...current,
      configurationOwnership: input.apiKey ? 'manual' : current.configurationOwnership,
      exists: true,
      hasApiKey: true,
      matchesRelay: true,
      actualBaseUrl: current.baseUrl,
      model: input.model,
      ...(input.provider === 'codex' ? { codexAuthMode: 'apikey' as const, codexDeepSeek: false } : {}),
    }
    return { backups: [], files: [] }
  },
  // 「验证密钥」：两个型号都在；要它没过就用 v2Test.fail 带上主进程那几句。
  checkCodexDeepSeekKey: async () => ({ models: ['deepseek-flash', 'deepseek-v4-pro'] as DeepSeekCodexModel[] }),
  refreshOfficialChatGptUsage: async () => ({ planLabel: 'Plus', renewsAt: null, resetCredits: null, windows: [{ id: 'weekly', label: '周限额', remainingPercent: 72, resetAt: null }], checkedAt: new Date().toISOString() }),
  listAiChatGroups: async () => query.has('productDemo')
    ? [{ name: '图片创作', description: '图片编辑', ratio: 1, image: true }]
    : [{ name: 'fixture-group', description: '本地测试分组', ratio: 1 }],
  openCanvasWindow: async () => undefined,
  // 照主进程那份的规矩列：垃圾桶和音频不在这里；film 只认点名的那几段视频；搜索对名字、那句描述、画布项目的名字，或者页面先搜到的编号。
  // 带了 canvasProjectId 就只列那个画布项目里生成的（只是放在它节点上的不算），各类的数也只数这一份。
  listAiLibrary: async (input) => {
    const films = new Set(input.filmAssetIds ?? [])
    const matched = new Set(input.matchedAssetIds ?? [])
    const search = (input.search ?? '').trim().toLocaleLowerCase('zh-CN')
    const kind = input.kind ?? 'all'
    const isFilm = (entry: AiLibraryEntry) => entry.mediaType === 'video' && films.has(entry.assetId)
    const scope = input.canvasProjectId ? fixtureLibrary.filter((entry) => entry.canvas?.projectId === input.canvasProjectId && !entry.canvas?.used) : fixtureLibrary
    const listed = scope
      .filter((entry) => kind === 'all' || (kind === 'film' ? isFilm(entry) : kind === 'clip' ? entry.mediaType === 'video' && !isFilm(entry) : entry.mediaType === kind))
      .filter((entry) => !search || matched.has(entry.assetId) || [entry.name ?? '', entry.prompt ?? '', entry.canvas?.projectName ?? ''].some((value) => value.toLocaleLowerCase('zh-CN').includes(search)))
      .sort((left, right) => right.createdAt.localeCompare(left.createdAt) || right.assetId.localeCompare(left.assetId))
    const offset = input.offset ?? 0
    const limit = input.limit ?? 24
    const items = listed.slice(offset, offset + limit)
    return {
      items: structuredClone(items), offset, limit, total: listed.length, hasMore: offset + items.length < listed.length,
      counts: { image: scope.filter((entry) => entry.mediaType === 'image').length, video: scope.filter((entry) => entry.mediaType === 'video').length, film: scope.filter(isFilm).length },
    }
  },
  saveAiChatAsset: async () => ({ saved: true }),
  // 「变清晰」：清晰版排进作品库最前面（交回的宽高按 512 见方的原图算）；?upscaleHold 一直不回，看按钮转圈。
  upscaleAiChatAsset: async (input: { assetId: string, scale: 2 | 4, prompt?: string }) => {
    if (query.has('upscaleHold')) return new Promise<never>(() => undefined)
    const assetId = fixtureLibraryId(`upscaled-${input.scale}x-${fixtureLibrary.length}-`)
    const width = 512 * input.scale
    const height = 512 * input.scale
    addFixtureLibraryEntry({ assetId, mediaType: 'image', createdAt: new Date().toISOString(), mimeType: 'image/png', fileName: `xingmang-${assetId}.png`, ...(input.prompt ? { prompt: input.prompt } : {}) })
    return { assetId, localUrl: `xingmang-asset://${assetId}`, mimeType: 'image/png' as const, fileName: `xingmang-${assetId}.png`, width, height }
  },
  readAiVideoClipRange: async () => {
    if (query.get('videoFilms') !== 'compose') throw new Error('测试未启用片段读取')
    await new Promise<void>((resolve) => window.addEventListener('fixture-fail-compose', () => resolve(), { once: true }))
    throw new Error('本地测试片段读取失败')
  },
  saveAiVideo: async () => ({ saved: true }),
  openAiVideo: async () => undefined,
  openDiagnosticFolder: async () => true,
  // 开机那张失效代理提示（装着 Codex 桌面端、开机环境检查关着时才问）：?closedProxy 时电脑中有一条指向本机 7890、没开的代理。
  getClosedProxyHint: async () => query.has('closedProxy') ? { port: 7890 } : null,
  // 视频工作台一打开就读一次价格表（确认框里那句「预计约」）；这里一行都没有，确认框照旧只报余额。?chatVideo 时有那个视频模型按次的价。
  getAccountPriceList: async () => ({ rows: query.has('chatVideo') ? [{ model: 'grok-imagine-video-1.5', group: 'fixture-group', kind: 'call' as const, perCall: 0.25 }] : [] }),
  listCanvasProjects: async () => structuredClone(canvasProjects),
  // ?canvasStay：画布那边正开着别的项目，客户在它的关闭确认里选了留下。
  openCanvasProject: async () => !query.has('canvasStay'),
  // 「新建画布」：建一个空白项目加进清单（左边那一列跟着多一行），名字照主进程的写法取固定的那一刻。
  createCanvasProject: async () => {
    const created = { id: `fixture-canvas-blank-${canvasProjects.length + 1}`, name: '未命名画布 11 月 27 日 14:30', updatedAt: Date.now() }
    canvasProjects = [created, ...canvasProjects]
    return { projectId: created.id, projectName: created.name }
  },
  // 「添加到画布」：选了现成的项目就回它的名字；新建的加进清单（左边那一列跟着多一行）。清单里没有的编号照主进程那句话拒绝。
  addImageToCanvasProject: async (input) => {
    if ('projectId' in input) {
      const project = canvasProjects.find((entry) => entry.id === input.projectId)
      if (!project) throw new Error('未找到该画布项目，可能已归档或删除。')
      return { projectId: project.id, projectName: project.name, created: false }
    }
    const created = { id: `fixture-canvas-new-${canvasProjects.length + 1}`, name: input.newProjectName, updatedAt: Date.now() }
    canvasProjects = [created, ...canvasProjects]
    return { projectId: created.id, projectName: created.name, created: true }
  },
  // Phase 3/4 统一多媒体「添加到画布」（图片 / 视频 / 音频）。
  addMediaToCanvasProject: async (input) => {
    if ('projectId' in input) {
      const project = canvasProjects.find((entry) => entry.id === input.projectId)
      if (!project) throw new Error('未找到该画布项目，可能已归档或删除。')
      return { projectId: project.id, projectName: project.name, created: false, assetId: input.assetId, mediaType: input.mediaType }
    }
    const created = { id: `fixture-canvas-new-${canvasProjects.length + 1}`, name: input.newProjectName, updatedAt: Date.now() }
    canvasProjects = [created, ...canvasProjects]
    return { projectId: created.id, projectName: created.name, created: true, assetId: input.assetId, mediaType: input.mediaType }
  },
  // Phase 4 决策 5A：「在创作工坊中打开」把 video-studio 工程副本转存为画布项目，绝不删改原工程。
  openVideoProjectInCanvas: async (input) => {
    const created = { id: `fixture-canvas-video-${canvasProjects.length + 1}`, name: input.name, updatedAt: Date.now() }
    canvasProjects = [created, ...canvasProjects]
    const shotCount = input.project && typeof input.project === 'object' && 'shots' in input.project && Array.isArray((input.project as { shots?: unknown }).shots)
      ? (input.project as { shots: unknown[] }).shots.length
      : 0
    return { projectId: created.id, projectName: created.name, opened: !query.has('canvasStay'), shotCount }
  },
  readVideoStudioProjects: async (scope) => {
    const stored = videoProjectFiles.get(scope)
    return { index: stored?.index ?? null, projects: [...(stored?.projects ?? [])].map(([key, content]) => ({ key, content })) }
  },
  writeVideoStudioProjects: async (input) => {
    const stored = videoProjectFiles.get(input.scope) ?? { index: null, projects: new Map<string, string>() }
    for (const file of input.put) stored.projects.set(file.key, file.content)
    for (const key of input.remove) stored.projects.delete(key)
    if (input.index !== undefined) stored.index = input.index
    videoProjectFiles.set(input.scope, stored)
  },
  prepareAiChatGroup: async (group: string) => ({ group, models: ['gpt-test', ...(query.has('chatImage') ? ['gpt-image-2'] : []), ...(query.has('chatVideo') ? ['grok-imagine-video-1.5'] : [])], keyCreated: false }),
  generateAiVideo: async (input) => {
    // 没开 ?chatVideo 的用例不该出视频：照旧记成没 mock 的调用，clean() 会报出来。
    if (!query.has('chatVideo')) { window.v2Test.unexpected.push('generateAiVideo'); throw new Error('Missing mock: generateAiVideo') }
    await new Promise<void>((resolve) => { releaseChatVideo = resolve })
    // 一单一段：编号跟着请求号走，两段不会撞成同一个。缩略图地址是主进程给的那种：视频工作台读回一条视频时只认这种，别的当这一段没有。
    const assetId = input.requestId.replace(/[^A-Za-z0-9_-]/g, '').padEnd(43, 'c').slice(0, 43)
    addFixtureLibraryEntry({ assetId, mediaType: 'video', createdAt: new Date().toISOString(), fileName: `${assetId}.mp4` })
    return { assetId, thumbnailUrl: assetThumbnailUrl(assetId, 'video'), width: 1280, height: 720, durationSeconds: 5 }
  },
  resumeAiVideo: async (requestId) => {
    if (query.get('videoFilms') !== 'pending') { window.v2Test.unexpected.push('resumeAiVideo'); throw new Error('Missing mock: resumeAiVideo') }
    // StrictMode 把挂上时那一下跑两遍，同一个请求号会问两遍（主进程两遍接的是同一份）：一次放行两边都交。
    await new Promise<void>((resolve) => { const earlier = releaseChatVideo; releaseChatVideo = () => { earlier(); resolve() } })
    const assetId = requestId.replace(/[^A-Za-z0-9_-]/g, '').padEnd(43, 'c').slice(0, 43)
    addFixtureLibraryEntry({ assetId, mediaType: 'video', createdAt: new Date().toISOString(), fileName: `${assetId}.mp4` })
    return { assetId, thumbnailUrl: assetThumbnailUrl(assetId, 'video'), width: 1280, height: 720, durationSeconds: 5 }
  },
  generateAiImage: async (input) => {
    // 没开 ?chatImage 的用例不该出图：照旧记成没 mock 的调用，clean() 会报出来。
    if (!query.has('chatImage')) { window.v2Test.unexpected.push('generateAiImage'); throw new Error('Missing mock: generateAiImage') }
    await new Promise<void>((resolve) => { releaseChatImage = resolve })
    addFixtureLibraryEntry({ assetId: 'b'.repeat(43), mediaType: 'image', createdAt: new Date().toISOString(), mimeType: 'image/png', fileName: `${input.requestId}.png` })
    return [{ assetId: 'b'.repeat(43), localUrl: '/assets/brand/v3/symbol-standard.svg', mimeType: 'image/png' as const, fileName: `${input.requestId}.png`, width: 288, height: 256 }]
  },
  startAiChat: async (input) => ({ requestId: input.requestId, accepted: true }),
  cancelAiChat: async () => ({ canceled: true, mayStillComplete: false }),
  readAiChatHistory: async (scope) => {
    if (!query.has('chatImport')) return { index: null, conversations: [] }
    if (nextChatHistoryReadHeld) {
      nextChatHistoryReadHeld = false
      await new Promise<void>((resolve) => { releaseChatHistoryRead = resolve })
    }
    return structuredClone(chatHistoryFiles.get(scope) ?? { index: null, conversations: [] })
  },
  writeAiChatHistory: async (input) => {
    if (query.has('firstPhraseWriteFails') && importAppDataCount === 1) throw new Error('常用语写入失败，请重试')
    if (!query.has('chatImport')) return
    const files = new Map((chatHistoryFiles.get(input.scope)?.conversations ?? []).map((file) => [file.key, file.content]))
    for (const file of input.put) files.set(file.key, file.content)
    chatHistoryFiles.set(input.scope, { index: input.index, conversations: input.keys.map((key) => ({ key, content: files.get(key) ?? '' })) })
  },
  importAppData: async () => {
    if (nextImportHeld) {
      nextImportHeld = false
      await new Promise<void>((resolve) => { releaseImport = resolve })
    }
    importAppDataCount += 1
    if (query.has('onlyPhrases')) return {
      conversations: [], phrases: ['旧电脑上存的一句', '旧电脑上存的一句'], conflictLabels: [], conflictingSettings: { version: 2 },
      settings: { version: 2, ...(query.has('phraseSettings') ? { reducedMotion: true } : {}) },
    }
    const messages = [{ id: 'old-message', role: 'user' as const, content: '旧电脑上问过的话', reasoning: '', status: 'complete' as const, createdAt: 1 }]
    if (query.has('chatImportContinued') && importAppDataCount > 1) messages.push({ id: 'old-message-later', role: 'user' as const, content: '旧电脑上后来又问的', reasoning: '', status: 'complete' as const, createdAt: 2 })
    // ?transferPicture：旧电脑上那个对话里有一张出好的图，文件是带着作品导出的，图原样在文件里。
    const picture: ChatMessage[] = query.has('transferPicture') ? [{ id: 'old-picture', role: 'assistant', content: '画好了', reasoning: '', status: 'complete', createdAt: 2, assets: [{ assetId: 'p'.repeat(43), localUrl: `xingmang-asset://image/${'p'.repeat(43)}`, mimeType: 'image/png', fileName: '星芒图片.png' }] }] : []
    const conversation = { ...createConversation(undefined, 'from-old-computer'), title: '旧电脑上的对话', messages: [...messages, ...picture] }
    // ?transferWorksMissing：文件里说带了作品，旁边却没有「作品」文件夹（只拷了那一份文件）。
    const works = query.has('transferWorksMissing') ? { ...fixtureWorks, state: 'missing' as const } : { ...fixtureWorks, state: 'ready' as const, token: 'fixture-works-token' }
    // ?transferCanvasProjects：文件里还带了 4 个画布项目，跟作品同一处（「作品」不在时它也不在）。
    const canvasProjects = { count: 4, state: query.has('transferWorksMissing') ? 'missing' as const : 'ready' as const }
    // ?transferInstructions：文件里带了「给 AI 的长期嘱咐」，这台电脑上没写过；=conflict 时这台写过另一段，要先问。
    const instructions = query.get('transferInstructions')
    const conflictLabels = instructions === 'conflict' ? ['给 AI 的长期嘱咐'] : []
    return {
      conversations: exportableConversations({ ...createWorkspace('old-computer'), conversations: [conversation] }, { withWorks: query.has('transferWorks') }), phrases: ['旧电脑上存的一句'], settings: { version: 2 }, conflictingSettings: { version: 2 }, conflictLabels,
      ...(query.has('transferWorks') ? { works } : {}),
      ...(query.has('transferWorks') && query.has('transferCanvasProjects') ? { canvasProjects } : {}),
      ...(instructions === null ? {} : instructions === 'conflict' ? { conflictingStandingInstructions: '回答请尽量简洁。' } : { standingInstructions: '回答请尽量简洁。' }),
    }
  },
  // 「搬作品改」：?transferWorks 时当前账号作品库里有 128 件作品，导出前先问带不带。
  // ?transferCanvasProjects：另有 4 个画布项目（连同它们的文件约 35 MB），其中 1 个的文件夹在拔掉的移动硬盘上。
  inspectAppWorks: async () => query.has('transferWorks')
    ? { ...fixtureWorks, ...(query.has('transferCanvasProjects') ? { bytes: fixtureWorks.bytes + 35 * 1024 ** 2, canvasProjects: 3, canvasProjectsUnreachable: 1 } : {}) }
    : { images: 0, videos: 0, audios: 0, bytes: 0 },
  exportAppData: async (input) => input.includeWorks
    ? { outputPath: 'C:\\Users\\fixture\\Downloads\\星芒数据导出-2026-11-22\\星芒聊天记录与设置.json', conversations: input.conversations.length, phrases: input.phrases?.length ?? 0, videoProjects: input.videoProjects?.length ?? 0, works: { folderName: '星芒数据导出-2026-11-22', count: 128, ...(query.has('transferCanvasProjects') ? { canvasProjects: 3 } : {}) } }
    : { outputPath: 'C:\\Users\\fixture\\Downloads\\星芒聊天记录与设置-2026-11-22.json', conversations: input.conversations.length, phrases: input.phrases?.length ?? 0, videoProjects: input.videoProjects?.length ?? 0 },
  importAppWorks: async (token) => {
    if (token !== 'fixture-works-token') throw new Error('请再次点击「导入」。')
    return { status: 'done' as const, added: 120, existing: 8, failed: 0, ...(query.has('transferCanvasProjects') ? { canvasProjects: { added: 3, existing: 1, full: 0, failed: 0 } } : {}) }
  },
  // 不带账号来源时主进程按当前账号读；历史账号那边没有协议，跟真的一样报「当前账号暂不支持此功能」。
  getLegalDocument: async (kind, siteId) => {
    if ((siteId ?? (session.authenticated && query.has('sub2api') ? 'solov-api' : 'solov')) !== 'solov') throw new Error('当前账号暂不支持此功能')
    return { kind, markdown: '# 本地协议\n\n测试内容。', fetchedAt: '2026-09-07T00:00:00Z' }
  },
  getAccountProfile: async () => ({ ...account, displayName: account.username, email: 'fixture@example.com', requestCount: 0, affCode: 'test', affCount: 0, affQuota: 0, affHistoryQuota: 0 }),
  getAccountLoginSessions: async () => [],
  listSavedAccounts: async () => query.has('crossSite') ? [{ id: 'saved-aa0017', origin: 'https://api.solov.cc', userId: 17, username: 'fixture-user', updatedAt: '2026-09-07T00:00:00Z' }] : query.has('savedAccount') ? [{ id: 'saved-18', origin: 'https://xm.solov.cc', userId: 18, username: 'saved-user', updatedAt: '2026-09-07T00:00:00Z' }] : [],
  switchSavedAccount: async () => {
    const nextAccount = query.has('crossSite') ? account : { ...account, userId: 18, username: 'saved-user' }
    session = { authenticated: true, account: nextAccount, ...(query.has('crossSite') ? sub2ApiMetadata : {}) }
    if (query.has('savedAccount') && !query.has('readOnlyAccountMatch')) for (const provider of Object.values(config.providers)) { provider.exists = false; provider.hasApiKey = false; provider.matchesRelay = false; provider.actualBaseUrl = ''; provider.model = '' }
    if (query.has('routedSwitch')) {
      reportRoutedConfig()
      // 归属是按账号记的：换了账号，上一个账号写的配置主进程就认不出归谁了。
      for (const provider of Object.values(config.providers)) if (provider.configurationOwnership === 'account') provider.configurationOwnership = 'unknown'
    }
    return session
  },
  openExternal: async () => {
    // 与主进程 external:open 拒绝时一样：经 IPC 过桥后只剩 toString() 与通道前缀。
    if (query.has('externalBlocked')) throw new Error(`Error invoking remote method 'external:open': ${new ExternalUrlBlockedError().toString()}`)
    return true
  },
} satisfies Partial<XingmangApi>
const eventNames = new Set(Object.keys(ipcEventChannels))
const api = new Proxy(methods, { get(target, name) {
  if (typeof name !== 'string') return undefined
  if (eventNames.has(name)) return (callback: (payload: unknown) => void) => { const group = listeners.get(name) ?? new Set(); group.add(callback); listeners.set(name, group); return () => group.delete(callback) }
  return async (...args: unknown[]) => {
    window.v2Test.calls.push({ method: name, args: name === 'loginAccount' ? [] : args })
    if (window.v2Test.fail === name) throw new Error(window.v2Test.failMessage || '本地测试操作失败')
    const operation = Reflect.get(target, name)
    if (typeof operation !== 'function') { window.v2Test.unexpected.push(name); throw new Error(`Missing mock: ${name}`) }
    if (nextConfigSaveHeld && configSaveMethods.has(name)) await new Promise<void>((resolve, reject) => {
      nextConfigSaveHeld = false
      releaseConfigSave = (error) => error ? reject(new Error(error)) : resolve()
    })
    return Reflect.apply(operation, target, args)
  }
} }) as unknown as XingmangApi
window.xingmang = api
const FixtureRoot = query.has('singleMount') ? Fragment : StrictMode
createRoot(document.getElementById('root')!).render(<FixtureRoot><RendererV2App api={api} accelerationPreview={query.has('accelerationPreview')} /></FixtureRoot>)
