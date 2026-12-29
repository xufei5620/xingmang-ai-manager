/**
 * 匿名使用统计（2026-10-26 yoyo 选了方案里的「推荐档」，方案全文在项目文件「遥测方案.md」）。
 *
 * 每台电脑每天最多发成一次，内容整个写在请求地址里，发到更新目录底下的 stats/：更新目录本来就挂在
 * Cloudflare 上，update-feed-stats 工作流拿现成的只读令牌按地址数。不带电脑编号：客户端自己保证一天
 * 只发成一次，所以「某天收到几条某版本」就是那天有几台电脑在用它。下好没装、试装没装上这种要把几天
 * 连起来看的事，客户端直接从本机的更新记录里带结论，不用服务器去拼。
 *
 * This module decides every byte that can leave the machine, so it stays free
 * of Electron and the disk and is pinned by tests. Each path segment comes from
 * a closed vocabulary or a strict version pattern, and anything else turns into
 * `x`. Free text never reaches the path: an error message (which may carry a
 * path, a user name or a key) is reduced in memory to fixed codes. The
 * optional install breakdown follows the same rule as the original path.
 */
import { InstallAccountGateError } from './install-account-gate'
import { isInstallCancelledError } from './install-cancellation'
import {
  installReasonCodes, installStepCodes, installTargetCodes, legacyInstallTargetCodes,
  type AppxInstallOutcome, type AppxInstallTarget, type InstallFailureReason, type InstallFailureStep,
} from './install-failure-codes'
import type { InstallProgressStage } from './ipc-contract'
import { classifyNetworkFailure } from './network-failure'
import { npmFailureReasonFor, type NpmFailureKind } from './npm-failure-reasons'
import type { RelayEndpointRoutingSnapshot } from './relay-sites'
import { RemoteFeatureOffError } from './remote-features'
import type { AgentToolId } from './ui-bridge/core/agents-contract'

/**
 * 先发 Cloudflare 那份（Mac 每 15 分钟就读一次这里，国内连得上）；连不上再发洛杉矶那份，它把
 * /xingmang-manager/ 原样转给同一个地方。两处都是固定地址，不跟着账号或设置变。
 */
export const usageStatsOrigins = ['https://updatesnew.shenfengwl.fun', 'https://xm-direct.solov.cc'] as const
export const usageStatsPathPrefix = '/xingmang-manager/stats/'
const schemaVersion = 'v1'
export const usageStatsDisableEnvironmentKey = 'XINGMANG_DISABLE_USAGE_STATS'

export type UsageInstallTarget = keyof typeof installTargetCodes
export type UsageFailureCategory = NpmFailureKind
export type UsageUpdateStep = 'check' | 'download' | 'install'
export type UsageHangKind = 'unresponsive' | 'stall' | 'paymentSlow' | 'paymentFailed' | 'unexpectedExit'

export interface InstallDetail {
  readonly step: InstallFailureStep
  readonly reason: Exclude<InstallFailureReason, 'cancelled'>
}

interface InstallEvent {
  kind: 'install'
  target: UsageInstallTarget
  category: UsageFailureCategory
  detail?: InstallDetail
  /** 问题编号区分工具更新和安装，旧日报仍把两者合在安装里计数。 */
  toolUpdate?: true
}

export type UsageStatsEvent =
  | InstallEvent
  | { kind: 'update'; step: UsageUpdateStep; category: UsageFailureCategory }
  // 意外退出的时间只供主进程判断，日报只计这一次退出。
  | { kind: 'hang'; hang: UsageHangKind; exitTimes?: readonly number[] }

// 部署次数只进日报。安装失败本身已经单独记过，不能再作为问题上报一次。
export type UsageCounterEvent = UsageStatsEvent | { kind: 'appx'; target: AppxInstallTarget; outcome: AppxInstallOutcome }

/** 键是 usageEventKey 给的那几种，值是 1 到 usageCounterCap 的整数。 */
export type UsageStatsCounters = Readonly<Record<string, number>>

// 地址里的缩写。改了任何一个，scripts/update-feed-stats.cjs 那边的解码表和
// scripts/fixtures/usage-stats-path.txt 要一起改（两边的测试都读那份样例）。
const categoryCodes: Readonly<Record<UsageFailureCategory, string>> = { machine: 'mac', certificate: 'crt', network: 'net', source: 'src', other: 'oth' }
const stepCodes: Readonly<Record<UsageUpdateStep, string>> = { check: 'chk', download: 'dl', install: 'ins' }
const hangCodes: Readonly<Record<UsageHangKind, string>> = { unresponsive: 'w', stall: 's', paymentSlow: 'ps', paymentFailed: 'pf', unexpectedExit: 'e' }

/** 一种计数攒到这么多就不再往上加：够看出「很多」，也让地址长度有上限。 */
export const usageCounterCap = 99
/** 没发出去的计数最多留这么久，再旧的直接丢掉，不攒。 */
export const usageCounterMaxAgeMs = 7 * 24 * 60 * 60 * 1000
/** 付款页从点下去到打开超过这么久，算一次「打开慢」。 */
export const usagePaymentSlowMs = 10_000
/** 主进程一次没动弹超过这么久算卡住；再长的多半是电脑睡着了，不算。 */
export const usageStallThresholdMs = 2_000
const usageSleepGapMs = 30_000
const maxPathLength = 1_500
// 旧字段全取最长值共 1089 字符。每种细分至多 15 个（含分隔符），先保证旧字段和已存的细分
// 都能发出去。超过这个种类数，原来的大类和已有的组合仍继续计数。
const maxInstallDetails = Math.floor((maxPathLength - 1089 - '?j='.length) / 15)

const installChannels: Readonly<Record<string, UsageInstallTarget>> = {
  'desktop:install-codex': 'codexDesktop',
  'runtime:install-node': 'node',
  'runtime:install-git': 'git',
  'runtime:install-python': 'python',
}
const cliTargets: ReadonlySet<string> = new Set(['claude', 'codex', 'grok'])
/**
 * 只有下列安装通道的第一个参数（装哪个工具的代号）会交到这里来，别的通道一个参数都不给（ipc.ts）：
 * 登录、密钥、飞书凭据这些入参从构造上就碰不到统计。
 */
export const usageArgumentChannels: ReadonlySet<string> = new Set(['cli:install', 'external-clients:install', 'antigravity:install'])
const externalTargets: ReadonlySet<string> = new Set(['claudeDesktop', 'workbuddy', 'opencode'])
const paymentChannels: ReadonlySet<string> = new Set(['account:create-topup-payment', 'account:create-subscription-payment'])

export function usageEventKey(event: UsageCounterEvent): string {
  if (event.kind === 'appx') {
    const outcome = event.outcome === 'ok' ? 'ok' : installReasonCodes[event.outcome]
    return `a~${installTargetCodes[event.target]}~${outcome}`
  }
  if (event.kind === 'install') return `i~${installTargetCodes[event.target]}~${categoryCodes[event.category]}`
  if (event.kind === 'update') return `f~${stepCodes[event.step]}~${categoryCodes[event.category]}`
  return `h~${hangCodes[event.hang]}`
}

function buildAllowedCounterKeys(): ReadonlySet<string> {
  const keys = new Set<string>()
  for (const target of ['codexDesktop', 'claudeDesktop'] as const) {
    for (const outcome of ['ok', 'busy', 'permission', 'blocked', 'disk-full', 'integrity', 'unsupported-os', 'timeout', 'unreachable', 'interrupted', 'unknown'] as const) {
      keys.add(usageEventKey({ kind: 'appx', target, outcome }))
    }
  }
  const categories = Object.keys(categoryCodes) as UsageFailureCategory[]
  for (const target of Object.keys(legacyInstallTargetCodes) as UsageInstallTarget[]) {
    for (const category of categories) keys.add(usageEventKey({ kind: 'install', target, category }))
  }
  for (const target of Object.values(installTargetCodes)) {
    for (const step of Object.values(installStepCodes)) {
      for (const reason of Object.values(installReasonCodes)) {
        if (reason !== installReasonCodes.cancelled) keys.add('j~' + target + '~' + step + '~' + reason)
      }
    }
  }
  for (const step of Object.keys(stepCodes) as UsageUpdateStep[]) {
    for (const category of categories) keys.add(usageEventKey({ kind: 'update', step, category }))
  }
  for (const hang of Object.keys(hangCodes) as UsageHangKind[]) keys.add(usageEventKey({ kind: 'hang', hang }))
  return keys
}

const allowedCounterKeys = buildAllowedCounterKeys()

function validCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
}

export function addUsageEvent(counters: UsageStatsCounters, event: UsageCounterEvent): UsageStatsCounters {
  const next = { ...counters }
  function count(key: string): void {
    if (allowedCounterKeys.has(key)) next[key] = Math.min(usageCounterCap, (counters[key] ?? 0) + 1)
  }
  if (event.kind !== 'install' || Object.hasOwn(legacyInstallTargetCodes, event.target)) count(usageEventKey(event))
  if (event.kind === 'install' && event.detail) {
    const key = 'j~' + installTargetCodes[event.target] + '~' + installStepCodes[event.detail.step] + '~' + installReasonCodes[event.detail.reason]
    if (Object.hasOwn(counters, key) || Object.keys(counters).filter((name) => name.startsWith('j~')).length < maxInstallDetails) count(key)
  }
  return next
}

/** 发出去的那部分扣掉；发送路上新记的留着，下一次再发。 */
export function subtractUsageCounters(current: UsageStatsCounters, sent: UsageStatsCounters): UsageStatsCounters {
  const next: Record<string, number> = {}
  for (const [key, count] of Object.entries(current)) {
    const remaining = count - (sent[key] ?? 0)
    if (remaining > 0) next[key] = remaining
  }
  return next
}

/** 本机文件是用户可写的：认不出的键、不是正整数的值都丢掉，超过上限的压回上限。 */
export function parseUsageCounters(value: unknown): UsageStatsCounters {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return {}
  const counters: Record<string, number> = {}
  let details = 0
  for (const [key, count] of Object.entries(value)) {
    if (!allowedCounterKeys.has(key) || !validCount(count)) continue
    if (key.startsWith('j~') && ++details > maxInstallDetails) continue
    counters[key] = Math.min(usageCounterCap, count)
  }
  return counters
}

export interface UsageStatsState {
  /** 最晚已发送或无法排除已送达的日期（UTC，YYYYMMDD）。 */
  lastSentDay: string | null
  /** 当天试过几次；一天最多试 usageMaxAttemptsPerDay 次。 */
  attemptDay: string | null
  attempts: number
  /** Only local. Counters without the current batch must never enter a report. */
  usageBatch?: string
  counters: UsageStatsCounters
  /** 现在这批计数里最早那条是什么时候记的；超过 usageCounterMaxAgeMs 整批丢掉。 */
  countersSince: number | null
}

export const usageMaxAttemptsPerDay = 3
const dayPattern = /^\d{8}$/

export function emptyUsageStatsState(): UsageStatsState {
  return { lastSentDay: null, attemptDay: null, attempts: 0, counters: {}, countersSince: null }
}

export function parseUsageStatsState(content: string): UsageStatsState {
  let value: unknown
  try {
    value = JSON.parse(content)
  } catch {
    return emptyUsageStatsState()
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return emptyUsageStatsState()
  const record = value as Record<string, unknown>
  if (record.version !== 1) return emptyUsageStatsState()
  const day = (candidate: unknown): string | null => typeof candidate === 'string' && dayPattern.test(candidate) ? candidate : null
  const attempts = typeof record.attempts === 'number' && Number.isSafeInteger(record.attempts) && record.attempts >= 0
    ? Math.min(record.attempts, usageMaxAttemptsPerDay)
    : 0
  const since = typeof record.countersSince === 'number' && Number.isSafeInteger(record.countersSince) && record.countersSince > 0 ? record.countersSince : null
  const counters = parseUsageCounters(record.counters)
  return {
    lastSentDay: day(record.lastSentDay),
    attemptDay: day(record.attemptDay),
    attempts,
    ...(typeof record.usageBatch === 'string' && record.usageBatch.length === 36 ? { usageBatch: record.usageBatch } : {}),
    counters,
    countersSince: Object.keys(counters).length ? since : null,
  }
}

export function serializeUsageStatsState(state: UsageStatsState): string {
  return `${JSON.stringify({ version: 1, ...state })}\n`
}

/** 计数攒得太久（一直连不上、一直没发成）就整批丢掉，不拿一周前的事算今天的。 */
export function withoutExpiredCounters(state: UsageStatsState, now: number): UsageStatsState {
  if (state.countersSince === null || now - state.countersSince <= usageCounterMaxAgeMs) return state
  return { ...state, counters: {}, countersSince: null }
}

/** 按 UTC 算哪一天：工作流按 Cloudflare 的时间分天，两边用同一个口径。 */
export function usageStatsDay(date: Date): string {
  return date.toISOString().slice(0, 10).replaceAll('-', '')
}

export function shouldSendUsageStats(input: {
  packaged: boolean
  localBuild: boolean
  env: NodeJS.ProcessEnv
  /** 设置里「匿名使用统计」本机存的值；没碰过是 undefined。 */
  preference: boolean | undefined
}): boolean {
  // 开发版、本机自己编的版本不是客户；GitHub Actions 里真装真开的打包版也不是。
  if (!input.packaged || input.localBuild) return false
  if (input.env[usageStatsDisableEnvironmentKey] === '1' || input.env.CI === 'true') return false
  // 没碰过 = 开（yoyo 10-26 选的默认）；以前亲手关过的，本机存着 false，照旧关。
  return input.preference !== false
}

const appVersionPattern = /^\d{1,6}\.\d{1,6}\.\d{1,6}(?:-[0-9A-Za-z.]{1,30})?$/
const toolVersionPattern = /^\d{1,6}(?:\.\d{1,6}){0,3}(?:-[0-9A-Za-z.]{1,30})?$/

function appVersionToken(version: string): string {
  return appVersionPattern.test(version) ? version : 'x'
}

/** Windows 10、11 共用 10.0 这个内核号，只能按版本号里的 build 分：22000 起是 11。 */
export function resolveUsageOs(input: { platform: string; release: string; systemVersion?: string | null }): string {
  if (input.platform === 'win32') {
    const build = /^10\.0\.(\d{4,6})(?:\.|$)/.exec(input.release)?.[1]
    if (!build) return 'wx'
    return Number(build) >= 22000 ? 'w11' : 'w10'
  }
  if (input.platform === 'darwin') {
    const major = /^(\d{1,2})(?:\.|$)/.exec(input.systemVersion ?? '')?.[1]
    return major ? `m${major}` : 'mx'
  }
  if (input.platform === 'linux') return 'lx'
  return 'x'
}

function archToken(arch: string): string {
  return arch === 'x64' || arch === 'arm64' || arch === 'ia32' ? arch : 'x'
}

export type UsageAccountKind = 'xm' | 'api' | 'none'

/** 只看登的是哪一类账号，不看是谁。 */
export function usageAccountKind(siteId: string, authenticated: boolean): UsageAccountKind {
  if (!authenticated) return 'none'
  if (siteId === 'solov') return 'xm'
  if (siteId === 'solov-api') return 'api'
  return 'none'
}

export interface UsageRouteChoice {
  preference: 'auto' | 'primary' | 'direct'
  line: 'primary' | 'direct'
}

export function usageRouteChoice(routing: RelayEndpointRoutingSnapshot, siteId: string): UsageRouteChoice | null {
  const site = routing.resolve(siteId)
  if (site.id !== 'solov' && site.id !== 'solov-api') return null
  return { preference: routing.preferences[site.id], line: routing.lines()[site.id].line }
}

function routeToken(route: UsageRouteChoice | null): string {
  if (!route) return 'x'
  return `${route.preference === 'auto' ? 'a' : 'm'}${route.line === 'direct' ? 2 : 1}`
}

export type UsageUpdateState = { state: 'current' } | { state: 'downloaded' | 'install-failed'; version: string }

function releaseParts(version: string): [number, number, number] | null {
  const match = /^(\d{1,6})\.(\d{1,6})\.(\d{1,6})$/.exec(version)
  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : null
}

function isNewerRelease(candidate: string, current: string): boolean {
  const left = releaseParts(candidate)
  const right = releaseParts(current)
  if (!left || !right) return false
  for (let index = 0; index < 3; index += 1) {
    if (left[index] !== right[index]) return left[index] > right[index]
  }
  return false
}

/**
 * 「下好了没装」和「装了没装上」（#1385 一直分不开的那件事）。本机的更新记录（pending-update.json）
 * 里，下好的版本比正在运行的新，又已经在打开时、退出时或开机后台试着装过它，就是装了没装上；
 * 没试过就是下好了还在等。装上了的那一版开机时就从记录里清掉了（resolveRecordToWriteAtLaunch）。
 */
export function resolveUsageUpdateState(record: {
  downloadedVersion: string | null
  attemptedVersion: string | null
  quitAttemptedVersion?: string | null
  backgroundInstall?: { version: string } | null
}, currentVersion: string): UsageUpdateState {
  const downloaded = record.downloadedVersion
  if (!downloaded || !isNewerRelease(downloaded, currentVersion)) return { state: 'current' }
  const tried = record.attemptedVersion === downloaded
    || record.quitAttemptedVersion === downloaded
    || record.backgroundInstall?.version === downloaded
  return { state: tried ? 'install-failed' : 'downloaded', version: downloaded }
}

function updateStateToken(update: UsageUpdateState): string {
  if (update.state === 'current') return 'ok'
  const version = appVersionToken(update.version)
  return `${update.state === 'downloaded' ? 'dl' : 'ff'}~${version}`
}

export interface UsageToolInventory {
  /** 版本号；装了但读不出版本是空串；null = 没装；没有这一项 = 这次没检测到。 */
  clis: Partial<Record<'claude' | 'codex' | 'grok', string | null>>
  /** 下线的 Gemini CLI 还在不在（老客户的不卸不删）；null = 没检测到。 */
  gemini: boolean | null
  desktops: Partial<Record<'codexDesktop' | 'claudeDesktop' | 'workbuddy' | 'opencode', boolean>>
}

/** 首页检测里一个工具的结果（SystemSnapshot 的 clis、desktopApps 各项），只用到这几个字段。 */
export interface UsageToolProbe {
  installed: boolean
  version?: string | null
  /** 探测本身出错：装没装不知道，按没检测到算，不能算成没装。 */
  detectionFailed?: boolean
}

function probed(status: UsageToolProbe | undefined): status is UsageToolProbe {
  return status !== undefined && status.detectionFailed !== true
}

/** 只读首页检测已经拿到的结果，不为了发统计另起一轮检测。 */
export function usageToolInventory(
  scan: { clis: Partial<Record<string, UsageToolProbe>>; desktopApps: { codex: UsageToolProbe } } | null,
  externalClients: readonly { tool: string; installed: boolean; detectionError?: string | null }[] | null,
): UsageToolInventory {
  const inventory: { clis: Record<string, string | null>; gemini: boolean | null; desktops: Record<string, boolean> } = { clis: {}, gemini: null, desktops: {} }
  if (scan) {
    for (const provider of ['claude', 'codex', 'grok'] as const) {
      const status = scan.clis[provider]
      if (probed(status)) inventory.clis[provider] = status.installed ? status.version ?? '' : null
    }
    const gemini = scan.clis.gemini
    inventory.gemini = probed(gemini) ? gemini.installed : null
    if (probed(scan.desktopApps.codex)) inventory.desktops.codexDesktop = scan.desktopApps.codex.installed
  }
  for (const client of externalClients ?? []) {
    if (externalTargets.has(client.tool) && !client.detectionError) inventory.desktops[client.tool] = client.installed
  }
  return inventory
}

function flagToken(value: boolean | null | undefined): string {
  if (value === undefined || value === null) return 'x'
  return value ? '1' : '0'
}

// 命令行工具一格：版本号；0 = 没装；v = 装了但读不出版本（版本号认不出也算这种）；x = 这次没检测到。
function toolsToken(tools: UsageToolInventory): string {
  const cli = (provider: 'claude' | 'codex' | 'grok'): string => {
    const version = tools.clis[provider]
    if (version === undefined) return 'x'
    if (version === null) return '0'
    return toolVersionPattern.test(version) ? version : 'v'
  }
  return [
    `cc~${cli('claude')}`,
    `cx~${cli('codex')}`,
    `gk~${cli('grok')}`,
    `gm~${flagToken(tools.gemini)}`,
    `cdx~${flagToken(tools.desktops.codexDesktop)}`,
    `cd~${flagToken(tools.desktops.claudeDesktop)}`,
    `wb~${flagToken(tools.desktops.workbuddy)}`,
    `oc~${flagToken(tools.desktops.opencode)}`,
  ].join('_')
}

function countersToken(counters: UsageStatsCounters, prefix: 'i' | 'f' | 'h' | 'j' | 'a'): string {
  const items = Object.entries(counters)
    .filter(([key, count]) => key.startsWith(`${prefix}~`) && allowedCounterKeys.has(key) && validCount(count))
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
    .map(([key, count]) => `${key.slice(2)}~${Math.min(usageCounterCap, count)}`)
  return items.length ? items.join('_') : '0'
}

export interface UsageStatsSnapshot {
  appVersion: string
  /** resolveUsageOs 给的那个词。 */
  os: string
  arch: string
  account: UsageAccountKind
  route: UsageRouteChoice | null
  autoUpdate: boolean
  update: UsageUpdateState
  tools: UsageToolInventory
}

const osTokenPattern = /^(?:w10|w11|wx|m\d{1,2}|mx|lx|x)$/

/**
 * 一天那一条的地址（不含主机）。段的先后固定，每段「字母-值」：
 * v1 / d-日期 / a-星芒版本 / o-系统 / c-芯片 / k-账号类型 / r-线路 / u-自动更新 / s-更新状态 /
 * t-装了哪些工具 / i-安装失败 / f-更新失败 / h-卡住。可选查询参数 j = 工具~安装步骤~原因~次数，
 * a = 工具~Appx 部署结果~次数。问题队列另按剩余长度追加 p。
 * 旧接收端只取 clientRequestPath，不能给路径加一段，否则整天的记录都会被丢掉。
 */
export function buildUsageStatsPath(day: string, snapshot: UsageStatsSnapshot, counters: UsageStatsCounters): string | null {
  if (!dayPattern.test(day)) return null
  const account = snapshot.account === 'xm' || snapshot.account === 'api' ? snapshot.account : 'no'
  const segments = [
    schemaVersion,
    `d-${day}`,
    `a-${appVersionToken(snapshot.appVersion)}`,
    `o-${osTokenPattern.test(snapshot.os) ? snapshot.os : 'x'}`,
    `c-${archToken(snapshot.arch)}`,
    `k-${account}`,
    `r-${routeToken(snapshot.route)}`,
    `u-${snapshot.autoUpdate ? 1 : 0}`,
    `s-${updateStateToken(snapshot.update)}`,
    `t-${toolsToken(snapshot.tools)}`,
    `i-${countersToken(counters, 'i')}`,
    `f-${countersToken(counters, 'f')}`,
    `h-${countersToken(counters, 'h')}`,
  ]
  let path = `${usageStatsPathPrefix}${segments.join('/')}`
  // Belt and braces: every token above is already drawn from a closed set,
  // so this only fails if a future edit lets free text in.
  if (path.length > maxPathLength || !/^[A-Za-z0-9/._~-]+$/.test(path)) return null
  // Preserve the existing breakdown first. Never trim individual Appx
  // outcomes to fit: successes and failures share the same denominator.
  for (const prefix of ['j', 'a'] as const) {
    const token = countersToken(counters, prefix)
    if (token === '0' || !/^[a-z0-9_~]+$/.test(token)) continue
    const part = (path.includes('?') ? '&' : '?') + prefix + '=' + token
    if (path.length + part.length <= maxPathLength) path += part
  }
  return path
}

function failureText(error: unknown): string {
  if (typeof error === 'string') return error.slice(0, 2_000)
  if (typeof error !== 'object' || error === null) return ''
  const record = error as { message?: unknown; code?: unknown }
  const parts = [record.message, record.code].filter((part): part is string => typeof part === 'string')
  return parts.join(' ').slice(0, 2_000)
}

/** 报错原文只在这里过一遍，出去的只有这五类里的一个。 */
export function usageFailureCategory(error: unknown): UsageFailureCategory {
  const text = failureText(error)
  const npm = text ? npmFailureReasonFor(text) : null
  if (npm) return npm.kind
  const network = classifyNetworkFailure(error)
  if (network === 'tls' || network === 'certDate') return 'certificate'
  if (network === 'serviceUnavailable') return 'source'
  if (network) return 'network'
  return 'other'
}

// Do not mutate or wrap the installer's error: cancellation, rollback and
// customer messages all need the original. No error is kept alive by this map.
const cliFailureStages = new WeakMap<object, InstallProgressStage>()

export function noteCliFailureStage(error: unknown, stage: InstallProgressStage | undefined): void {
  if (stage && typeof error === 'object' && error !== null) cliFailureStages.set(error, stage)
}

// msiexec、winget、系统部署错误。相同的 HRESULT 可能是十六进制、带符号或无符号的退出码。
// 1603 只说明安装失败，不能据此推测权限或系统版本。
const installerReasons = new Map<number, InstallFailureReason>([
  [1602, 'cancelled'], [1603, 'unknown'], [1618, 'busy'], [1620, 'integrity'],
  [1625, 'blocked'], [1633, 'unsupported-os'], [1925, 'permission'],
  [0x80070005, 'permission'], [0x80070070, 'disk-full'], [0x800704c7, 'cancelled'],
  [0x80073cfd, 'unsupported-os'],
  [0x8a150008, 'unreachable'], [0x8a150011, 'integrity'], [0x8a150019, 'permission'],
  [0x8a15001b, 'blocked'], [0x8a15001c, 'blocked'], [0x8a15002d, 'blocked'],
  [0x8a15002e, 'interrupted'], [0x8a15003a, 'blocked'], [0x8a150102, 'busy'],
  [0x8a150103, 'busy'], [0x8a150105, 'disk-full'], [0x8a150107, 'unreachable'],
  [0x8a15010c, 'cancelled'], [0x8a15010f, 'blocked'],
])

function installerReason(code: unknown): InstallFailureReason | undefined {
  if (typeof code === 'string' && /^(?:-?\d{1,10}|0x[\da-f]{8})$/i.test(code)) code = Number(code)
  if (typeof code !== 'number' || !Number.isInteger(code) || code < -0x80000000 || code > 0xffffffff) return
  const unsigned = code >>> 0
  // HRESULT_FROM_WIN32 wraps MSI exit codes such as 1602 (0x80070642).
  return installerReasons.get(unsigned) ?? (unsigned >>> 16 === 0x8007 ? installerReasons.get(unsigned & 0xffff) : undefined)
}

function finalInstallMessage(error: unknown): string {
  // npmFailureSentence 把各个源的错误码汇总到最后一句，不能把前一个源的超时算在后一个源上。
  const sources = failureText(error).split(/；(?:官方源|Python 官方安装包|npm 官方源|国内 npm 镜像)：/)
  const last = sources.at(-1) ?? ''
  return sources.length === 1 ? last : last.replace(/（错误码 (?:[A-Z0-9_]+、)+([A-Z0-9_]+)）/, '（错误码 $1）')
}

/** 同样是 ETIMEDOUT，本机检查超时不能提示换网络，也不能算成下载超时。 */
export function classifyLocalInstallCheckFailure(text: string): 'permission-timeout' | 'runtime-timeout' | 'permission-check' | null {
  if (/安装目录权限核对超时|无法确认受保护目录.*的所有者.*\bETIMEDOUT\b/.test(text)) return 'permission-timeout'
  if (/运行环境版本检查超时/.test(text)) return 'runtime-timeout'
  if (/安装(?:位置安全|目录权限)|受保护目录.*(?:ACL|所有者|管理权限|非管理员身份写入)/.test(text)) return 'permission-check'
  return null
}

// 只有命中的那段输出知道这是本机检查，离开这一步再读外层报错就分不清了。
type InstallReasonMatch = InstallFailureReason | 'local-timeout'

function installReasonIn(text: string): InstallReasonMatch | undefined {
  if (/安装已取消|已取消(?:安装|管理员授权)|用户取消了安装|操作已取消|INSTALL_CANCELLED_BY_USER/i.test(text)) return 'cancelled'
  // 不把版本号、文件夹名、端口里的四位数字当退出码。
  for (const match of text.matchAll(/\b0x[\da-f]{8}\b|(?:退出码|错误码?|exit(?:ed with)? code|msiexec(?:\.exe)?)[:：\s]*(-?\d{1,10})\b/gi)) {
    const reason = installerReason(match[1] ?? match[0])
    if (reason) return reason
  }
  if (/\bENOSPC\b|空间不足|磁盘已满|no space left on device/i.test(text)) return 'disk-full'
  const check = classifyLocalInstallCheckFailure(text)
  if (check) return check === 'permission-check' ? 'permission' : 'local-timeout'
  if (/\b(?:EBUSY|ETXTBSY)\b|文件被占用|正在安装中|正在安装(?:其他|别的)程序|another installation is already in progress/i.test(text)) return 'busy'
  if (/安全软件.{0,10}(?:拦截|隔离|删除)|杀毒软件.{0,10}(?:拦截|隔离)|Windows 拒绝了本次安装|blocked by policy/i.test(text)) return 'blocked'
  if (/\b(?:EPERM|EACCES)\b|拒绝访问|没有管理员权限|未获得管理员权限|权限不足|permission denied|access (?:is )?denied/i.test(text)) return 'permission'
  if (/(?:未检测到|未找到|请先安装|缺少|需要)(?:可用的)?\s*(?:Node\.js|npm)\b|node: command not found/i.test(text)) return 'missing-node'
  if (/(?:Windows|macOS|系统)\s*版本(?:过旧|过低|不支持)|需要 macOS [\d.]+ 或更高版本|当前平台不支持|不支持当前处理器架构|仅支持 Windows|requires OS version/i.test(text)) return 'unsupported-os'
  if (/EINTEGRITY|校验失败|未通过校验|验证失败|完整性不符|数字签名|SHA-?(?:256|512).{0,12}(?:不匹配|不一致)|安装包不完整|不是官方原版/i.test(text)) return 'integrity'
  if (/超时|TIMED_OUT|ETIMEDOUT|ESOCKETTIMEDOUT|E(?:CONNECTION|IDLE|RESPONSE|TRANSFER)TIMEOUT|timeout|timed out/i.test(text)) return 'timeout'
  if (/ECONNRESET|ECONNABORTED|EPIPE|ERR_STREAM_PREMATURE_CLOSE|ERR_CONNECTION_(?:RESET|CLOSED|ABORTED)|socket hang up|premature close|连接提前结束|连接已?中断|没下完|下载不完整/i.test(text)) return 'interrupted'
  if (/网络不通|下载源出错|无法连接|无法解析下载源|HTTP [45]\d\d|\bE(?:40[134]|429|5\d\d)\b/i.test(text) || classifyNetworkFailure(text)) return 'unreachable'
  return
}

function installFailureStep(reason: InstallDetail['reason'], progress?: string): InstallDetail['step'] {
  if (progress === 'configure' || progress === 'launch' || progress === 'check') return progress
  if (reason === 'integrity') return 'verify'
  if (reason === 'missing-node' || reason === 'unsupported-os') return 'check'
  if (progress === 'install') return 'install'
  if (reason === 'unreachable' || reason === 'interrupted') return 'download'
  if (progress === 'verify' || progress === 'final-check') return 'verify'
  if (progress === 'download' || progress === 'official-download' || progress === 'switch-route') return 'download'
  if (reason === 'timeout') return 'download'
  if (progress === 'version' && reason !== 'busy') return 'check'
  return 'install'
}

/** 首页只判一次，编号和观察器共用这份结果；经典版和智能体页也从这里归类。 */
export function resolveInstallFailureDetail(error: unknown, progress?: string): InstallDetail | null {
  let current = error
  let reason: InstallReasonMatch | undefined
  let fallback: InstallFailureReason = 'unknown'
  let step = typeof error === 'object' && error !== null ? cliFailureStages.get(error) ?? progress : progress
  // 最外层是安装服务最后的结论。只有它没说清时才看命令输出和内层错误，避免数到前一个下载源。
  for (let depth = 0; depth < 5 && current != null; depth++) {
    if (isInstallCancelledError(current) || current instanceof InstallAccountGateError || current instanceof RemoteFeatureOffError) return null
    const record = typeof current === 'object' ? current as Record<string, unknown> : {}
    const text = finalInstallMessage(current)
    if (depth === 0 && step !== 'configure') {
      if (/写入配置|配置失败|配置账号失败/.test(text)) step = 'configure'
      else if (/打开工具失败|启动失败|无法启动/.test(text)) step = 'launch'
      else if (/下载超时|下载失败|未能下载/.test(text)) step = 'download'
    }
    if (/fetch failed|下载失败，请检查网络/i.test(text) || record.reason === 'unreachable') fallback = 'unreachable'
    else if (record.reason === 'unsupported') fallback = 'unsupported-os'
    else if (record.reason === 'damaged') fallback = 'integrity'
    else if (record.reason === 'blocked') fallback = 'blocked'
    else fallback = installerReason(record.storeExitCode) ?? fallback
    reason = installerReason(record.exitCode) ?? installerReason(record.code) ?? installReasonIn(text)
    for (const field of [record.code, record.stderr, record.detail]) {
      if (!reason && typeof field === 'string') reason = installReasonIn(field.slice(0, 2000))
    }
    if (reason) break
    current = record.cause ?? record.originalError ?? record.official
  }
  reason ??= fallback
  if (reason === 'cancelled') return null
  if (reason === 'local-timeout') {
    reason = 'timeout'
    if (!step || step === 'runtime') step = 'install'
  }
  return { step: installFailureStep(reason, step), reason }
}

function installEvent(target: UsageInstallTarget, error: unknown, progress?: string, detail = resolveInstallFailureDetail(error, progress)): InstallEvent | null {
  return detail ? { kind: 'install', target, category: usageFailureCategory(error), detail } : null
}

// 1.0 的安装在后台完成，不能把按钮请求被接收当成操作结果。交回原观察器的是归类后的事件，
// 不从进度广播或通知再记一遍（首页和智能体页会同时看着同一份进度）。
// DeepSeek 桌面端单独安装，结果不计入命令行版。
const panelTargets: Readonly<Record<Exclude<AgentToolId, 'deepseek-desktop'> | 'dsh', UsageInstallTarget>> = {
  dsh: 'deepseek', deepseek: 'deepseek', codex: 'codex', claude: 'claude', grok: 'grok',
  'codex-desktop': 'codexDesktop', 'claude-desktop': 'claudeDesktop', workbuddy: 'workbuddy',
  antigravity: 'antigravity', 'antigravity-desktop': 'antigravityDesktop',
}

export type InstallFailureObserver = (tool: string, error: unknown, progress?: string, task?: 'install' | 'update', detail?: InstallDetail) => void

export function createInstallFailureObserver(observe?: (operation: UsageOperation) => void): InstallFailureObserver {
  return (tool, error, progress, task, detail) => {
    if (!observe || !Object.hasOwn(panelTargets, tool)) return
    try {
      const event = installEvent(panelTargets[tool as keyof typeof panelTargets], error, progress, detail)
      if (event) observe(task === 'update' ? { ...event, toolUpdate: true } : event)
    } catch {
      // 统计出错不能打断安装失败后的清理和提示。
    }
  }
}

export type UsageOperation = InstallEvent | {
  channel: string
  /** 只有 usageArgumentChannels 中的通道传第一个参数，其余通道都是空的。 */
  args: readonly unknown[]
  durationMs: number
  failed: boolean
  error?: unknown
}

function installTarget(channel: string, args: readonly unknown[]): UsageInstallTarget | null {
  if (Object.hasOwn(installChannels, channel)) return installChannels[channel]
  const tool = args[0]
  if (channel === 'cli:install' && typeof tool === 'string' && cliTargets.has(tool)) return tool as UsageInstallTarget
  if (channel === 'external-clients:install' && typeof tool === 'string' && externalTargets.has(tool)) return tool as UsageInstallTarget
  if (channel === 'antigravity:install') {
    if (tool === 'cli') return 'antigravity'
    if (tool === 'desktop') return 'antigravityDesktop'
  }
  return null
}

/** 主窗口一次操作结束：装东西失败了、付款页没打开或打开得慢，各记一笔；其余的不记。 */
export function usageEventForOperation(operation: UsageOperation): UsageStatsEvent | null {
  if ('kind' in operation) return operation
  if (paymentChannels.has(operation.channel)) {
    if (operation.failed) return { kind: 'hang', hang: 'paymentFailed' }
    return operation.durationMs >= usagePaymentSlowMs ? { kind: 'hang', hang: 'paymentSlow' } : null
  }
  if (!operation.failed || isInstallCancelledError(operation.error)) return null
  const target = installTarget(operation.channel, operation.args)
  return target ? installEvent(target, operation.error) : null
}

export interface UsageUpdateView {
  error: { code: string; message: string; detail?: string; automatic?: boolean } | null
  failedStep?: UsageUpdateStep | null
}

/**
 * 更新失败只在「刚出错」那一下记一笔：同一个错误随着进度、重画会被反复推出来。开机或每 3 小时自己
 * 跑的检查没查成不记（网一抖就有，客户也看不见）；「上次自动装没装上」由每天那条的更新状态说，
 * 不再按次数记。
 */
export function usageEventForUpdate(previous: UsageUpdateView | null, next: UsageUpdateView): UsageStatsEvent | null {
  const error = next.error
  const step = next.failedStep
  if (!error || !step) return null
  if (step === 'check' && error.automatic) return null
  if (error.code === 'UPDATE_PREVIOUS_AUTO_INSTALL_FAILED') return null
  if (previous?.error && previous.failedStep === step && previous.error.code === error.code && previous.error.message === error.message) return null
  const category = /STALLED|TIMEOUT/.test(error.code)
    ? 'network'
    : usageFailureCategory({ message: [error.message, error.detail ?? ''].join(' '), code: error.code })
  return { kind: 'update', step, category }
}

/**
 * 主进程计时器隔了多久才轮到：比该轮到的晚 2 秒以上算卡住了一次。晚 30 秒以上的多半是电脑睡着、
 * 合上盖子，不算。只在星芒的窗口在前台时量（main.ts 按窗口得失焦点开关），后台被系统放慢的不算。
 */
export function isMainProcessStall(expectedMs: number, elapsedMs: number): boolean {
  const lag = elapsedMs - expectedMs
  return lag >= usageStallThresholdMs && lag < usageSleepGapMs
}
