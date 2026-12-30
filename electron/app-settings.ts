import { isUtf8 } from 'node:buffer'
import fs from 'node:fs'
import { promises as fsPromises } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { copyBoundedFileExclusive, readBoundedFile } from './bounded-file'
import { relayRoutePreferenceAllowed, relayRouteSiteIds, relaySites, type RelayRouteLine, type RelayRouteLines, type RelayRoutePreferences } from './relay-sites'
import { providerIds, type ProviderId } from './catalog'
import type { CodexPayloadNotice, ToolRouteRestartHint } from './running-tools'
import { parseWindowState, type AppCloseBehavior, type AppUiScale, type AppWindowState } from './window-preferences'
import {
  appendSafeUtf8File,
  assertSafeDataFile,
  ensureSafeDataDirectory,
  readSafeFileBytesSync,
  readSafeUtf8FileSync,
  removeSafeDataFile,
  renameWithTransientRetry,
} from './safe-local-data'
import { isRecord } from './input-guards'
import { isRecoveryUuid, parseStrictJson } from './recovery-inbox-v1'

/** 工具线路要给客户看的状态（xm 三线路 5.1.5、C20，main.ts 从 tool-route-controller.ts 整理出来）。 */
export interface RelayToolRouteStatus {
  /** 服务端说洛杉矶线路正在整体切换，这边先不改配置：首页安静显示一行。 */
  readonly serverSwitching?: true
  /** 所有候选线路都不通，这回该提示（同一原因 24 小时一次）；恢复以后不再给。appReachable = 管理工具自己能连上。 */
  readonly outage?: { readonly id: number; readonly reason: 'reset' | 'certificate' | 'dns' | 'unreachable' | 'hijack'; readonly appReachable: boolean }
  /**
   * 判成劫持、已经改用另一条线路（每台电脑 7 天最多一次）；出来以后半小时内给界面。line 是被指错、换下来的
   * 那条，缺省按线路2（加这个字段以前只会从线路2 换下来）。
   */
  readonly hijack?: { readonly id: number; readonly line?: 'direct' | 'primary' }
}

export type AppTheme = 'light' | 'dark'
export type AppUiSkin = 'dawn' | 'obsidian' | 'mist' | 'aurora'
export type { AppCloseBehavior, AppUiScale, AppWindowState } from './window-preferences'

/**
 * Which download-source order the installers use (IMPROVEMENT-PLAN 2.4).
 * 'auto' probes the network region and picks automatically; the two pinned
 * values force the order and let install paths skip the region probe. Only
 * the pinned values are ever persisted -- 'auto' is represented by the field
 * being absent, keeping "缺省 = 旧行为".
 */
export type MirrorPolicy = 'auto' | 'mirror-first' | 'official-first'
export type PinnedMirrorPolicy = Exclude<MirrorPolicy, 'auto'>

/**
 * Answer to the one-time "启用 Codex 中文界面？" question. Absent is a third
 * state on purpose: it means the user has not been asked yet, which the launch
 * path reads as "do not open the port, and ask once".
 */
export type CodexChineseRuntimePatchChoice = 'enabled' | 'disabled'

/**
 * 星芒替客户往客户自己的文件里放的几样，在这台电脑上出现过的记一笔（seededToolDefaults）：
 * - `claude:fallbackModel`：Claude Code settings.json 的备用型号（#1415）；
 * - `codex:response-language`、`grok:response-language`：配置目录里星芒放的那份「用中文回复」（#1432）；
 * - `vscode:login-prompt`、`cursor:login-prompt`：编辑器用户设置里关掉 Claude Code 插件登录页那一行（#1422）。
 * 出现过以后不见了，就是客户（或客服）删的，或者恢复了一份更早的备份：那是客户的选择，不再补回（0.2.22 第二轮
 * 回归第 2、3 条）。从没出现过的照旧补。
 */
export const seededToolDefaultIds = [
  'claude:fallbackModel',
  'codex:response-language',
  'grok:response-language',
  'vscode:login-prompt',
  'cursor:login-prompt',
] as const

export type SeededToolDefault = typeof seededToolDefaultIds[number]

export interface AppSettings {
  version: 2
  workspace: string
  /**
   * 设置页「项目文件夹」那一行最近一次点「更换」选定 workspace 的时刻（毫秒，0.2.25 总单 Q1）。首页「打开」拿它
   * 跟这个工具最近一条对话的时间比：设置页换得更晚，就先进换的这个；之后又在别的文件夹里用过这个工具，以那次为准。
   * 只有 settings:save 带着 workspaceChosen 时由主进程记上；workspace 被别处（首页「选择其他文件夹…」、新建项目
   * 文件夹）换成另一个文件夹就去掉，它说的已经不是现在这个了。缺省 = 旧行为：首页先看各工具自己的对话记录。
   */
  workspaceChosenAt?: number
  theme: AppTheme
  checkUpdatesOnStartup: boolean
  runDiagnosticsOnStartup: boolean
  /** Whether the sidebar's collapsible "更多" group is expanded. Absent = collapsed (pre-#67 behavior). */
  sidebarMoreExpanded?: boolean
  /**
   * Which relay-sites.ts RelaySite the CLIs were last configured against.
   * 已不参与路由：站点由当前登录账号决定（main.ts 把 getRelaySiteId 绑到
   * accounts.getSiteId()，readStoredConfig 会用它覆盖这个字段），这里保留
   * 只为兼容老配置文件，不要再把它接回任何选择界面（D-03）。
   * Absent = the default site. Consumers must resolve this through
   * resolveRelaySite(), never index relaySites directly, so an id from a
   * newer version that removed a site degrades to the default instead of
   * crashing.
   */
  relaySiteId?: string
  /**
   * 每个账号站的连接线路：auto（「自动」）、primary（「只用线路1」）、direct（「只用线路2」）。
   * 缺省（整个字段或某个站没写）算「自动」；#872 起存下的 direct / primary 原样当后两个。
   */
  relayEndpointIds?: RelayRoutePreferences
  /** IPC runtime snapshot only: the preferences applied at startup, never persisted by settings writes. */
  readonly activeRelayEndpointIds?: RelayRoutePreferences
  /** IPC runtime snapshot only: the line each site uses right now ('auto' can move during a run). */
  readonly relayRouteLines?: RelayRouteLines
  /**
   * IPC runtime snapshot only: 星芒账号写进工具配置的那条线路（xm 三线路的工具线路，tool-route-controller.ts），
   * 可以和上面管理工具自己用的那条不一样。一直是定下来的。不落盘，也不做回显核对。
   */
  readonly relayToolRouteLines?: { readonly solov: Readonly<RelayRouteLine> }
  /** IPC runtime snapshot only: 工具线路这会儿要给客户看的状态。 */
  readonly relayToolRouteStatus?: RelayToolRouteStatus
  /**
   * 「切换线路后提醒重新打开工具」。缺省 = 开，和 crashReporting 一样只把客户亲手关掉的 false 落盘。
   * 关掉以后只在首页标「需重开生效」（xm 三线路 C10）。
   */
  toolRouteRestartHints?: boolean
  /** IPC runtime snapshot only: 连接线路因为连不上换了以后，要客户重开的工具（running-tools.ts）。 */
  readonly toolRouteRestartHint?: ToolRouteRestartHint
  /** IPC runtime snapshot only: Codex 有个对话太大、要客户新开对话（codex-payload-limit.ts）。 */
  readonly codexPayloadNotice?: CodexPayloadNotice
  /** IPC runtime snapshot only: R6 切回了整份写入的老路；缺省 = 主进程定点改写。 */
  readonly toolRouteRewrite?: 'merge'
  /**
   * Pinned download-source order. Absent = 'auto' (probe the region, the
   * entire install base's behavior pre-2.4). Unknown values degrade to
   * absent so a newer version's policy string can never fail the read.
   */
  mirrorPolicy?: PinnedMirrorPolicy
  /**
   * Providers the user explicitly switched back to their native subscription.
   * This is intentionally durable: an absent relay key is not enough to tell
   * "user chose official" apart from "managed provisioning has not run yet".
   */
  officialProviders?: ProviderId[]
  /** User explicitly uninstalled Codex Desktop and does not want auto-reinstall. */
  codexDesktopInstallDisabled?: boolean
  /**
   * 安装/更新 CLI 时跟随 npm latest,而不是 cli-verified-versions.ts 里的
   * 推荐版本。缺省 = 装推荐版本——这是 N1 有意做的默认行为变更(上游针对
   * 第三方 base URL 的回归反复出现过),不是「缺省 = 旧行为」的漏写。
   * 没有名单的工具无论这个开关如何都装 latest。
   */
  alwaysInstallLatestCli?: boolean
  /**
   * 设置里「仅允许 Claude Code 修改项目文件夹内的文件」（Fable 第二轮 Q6）。缺省 = 关，不改老客户的习惯。
   * 只经 config:set-claude-write-boundary 改（它同时对齐 Claude Code 的配置），settings:save 不收这一项。
   */
  claudeWritesInsideProject?: boolean
  /**
   * 设置里「Claude Code 提交代码时不署名」（同类对比 备选 6）。缺省 = 关，Claude Code 照官方原样署名。
   * 只经 config:set-claude-commit-attribution 改（它同时对齐 Claude Code 的配置），settings:save 不收这一项。
   */
  claudeHidesCommitAttribution?: boolean
  /**
   * 设置里「给 AI 的长期嘱咐」（总单 Q4 C5）：上次保存的那段话，写进三家工具全局说明里星芒那一段
   * （standing-instructions.ts）。缺省 = 没写过。只经 config:save-standing-instructions 改（它同时写那三份文件），
   * settings:save 不收这一项。
   */
  standingInstructions?: string
  /** 只记 API Key 页面三组的开合，不记账号、密钥或搜索词。 */
  accessKeyGroups?: { local: boolean; other: boolean; stopped: boolean }
  /**
   * 切回官方账号时问过客户「要不要让官方 Claude Code 先问再执行？」（Fable 复查第一轮 3）。只问一次，点哪个都算问过，
   * 只落 true。只经 config:answer-claude-command-confirmation 记，settings:save 不收这一项。
   */
  claudeCommandConfirmationAnswered?: boolean
  /**
   * 客户在首页 Antigravity 卡上选了「Google 账号」（切回官方账号）：星芒不再替 Antigravity 写中转设置，打开时不签密钥，
   * 换账号、换线路也不跟。和 officialProviders 同理要落盘：没有星芒的设置分不清是「客户选了官方」还是「还没写过」。
   * 只落 true，改用当前账号时整个去掉。只经 antigravity:switch-source 改，settings:save 不收这一项。
   */
  antigravityOfficial?: boolean
  /**
   * 崩溃与未捕获异常自动上报。缺省 = 开启——和 alwaysInstallLatestCli 一样,
   * 这是有意的默认行为选择而不是「缺省 = 旧行为」的漏写:一个没人报的崩溃
   * 等于没修。只有关闭才落盘，包括设置损坏后无法确认客户选择时的保护性关闭。
   */
  crashReporting?: boolean
  /** 仅运行时。原件读不准时暂用备份或默认外观，不能把临时值当成客户的上报选择。 */
  readonly settingsUnavailable?: true
  /**
   * 已经用一次性卡片告诉过用户「出错时会把错误报告发到海外的错误收集服务」。只落 true：
   * 老版本没有这个字段，读出来就是「还没说过」，升级后说一次。和 crashReporting 的开关
   * 互不影响——告知不等于同意，也不改上报的缺省。
   */
  crashReportingNoticeShown?: boolean
  /**
   * 已经用一次性卡片告诉过用户「每天会发一次匿名使用情况」（usage-stats.ts）。只落 true，同上：
   * 告知不改开关，开关本身在系统界面设置那份文件里（privacy.anonymousUsage）。
   */
  usageStatsNoticeShown?: boolean
  /** 这台电脑已单独说明问题自查上报（X-66）。只落 true，不从上面两条告知或开关推断。 */
  problemReportingNoticeShown?: boolean
  /**
   * Consent for the Codex Desktop Chinese runtime patch (E-S3). That patch
   * needs a loopback CDP port which stays open for the whole Codex session and
   * accepts any local client, so consent must never be inferred from
   * config.toml -- `localeOverride = "zh-CN"` is a value this program writes
   * itself. Only 'enabled' opens the port; absent and 'disabled' behave the
   * same at launch and differ only in whether the user still gets asked.
   */
  codexDesktopChineseRuntimePatch?: CodexChineseRuntimePatchChoice
  /** Absent follows the theme: dawn for light, obsidian for dark. */
  uiSkin?: AppUiSkin
  reducedMotion?: boolean
  /**
   * Absent = enabled. Only an explicit opt-out is stored, the same as
   * crashReporting; versions before 0.2.10 never wrote `false`, so a file
   * from them reads as enabled either way.
   */
  desktopNotifications?: boolean
  /**
   * 本软件自己的自动更新（不是四家 CLI 的）。缺省 = 开启，和 crashReporting 一样只把
   * 用户亲手关掉的 false 落盘：老版本从没写过这个字段，读出来就是开着。开着时新版本在
   * 后台下好，等用户退出或下次打开时装上；关掉就回到「提示一下，由你点」。
   */
  autoUpdate?: boolean
  /**
   * 「使用显卡加速显示」。缺省 = 开启，和 crashReporting 一样只把用户亲手关掉的 false
   * 落盘。主进程在 ready 之前读它，改了要重开软件才生效。
   */
  hardwareAcceleration?: boolean
  /**
   * 「大字」：只把说明文字和小字调大一档，正文和布局不动。缺省 = 关，和
   * reducedMotion 一样只把打开的 true 落盘。
   */
  largeText?: boolean
  /** Absent = automatic. A pinned percentage multiplies the automatic zoom. */
  uiScale?: Exclude<AppUiScale, 'auto'>
  /**
   * 客户选过「大字」或「界面缩放」（含快捷键、经典界面恢复默认），或者星芒已照 Windows
   * 文本大小替他开过一次「大字」（D81）。只落 true，1.0 恢复默认时清掉。
   */
  textSizeChosen?: boolean
  /** 只在 1.0 恢复默认后持续跟随。老文件可能只有 largeText，不能把手选的大字当成自动打开的。 */
  followSystemTextSize?: boolean
  /** Absent = ask. The host must keep a visible entry when no tray exists. */
  closeBehavior?: Exclude<AppCloseBehavior, 'ask'>
  /**
   * 第一次缩到托盘时已经告诉过用户窗口去哪了。只落 true：老版本没有这个字段，
   * 读出来就是「还没说过」，升级后第一次缩到托盘会说一次。
   */
  trayHintShown?: boolean
  /**
   * 打开工具前已经问过「要不要换成新一代默认型号」的记录，形如 `claude:claude-opus-5-5`，写法见
   * offeredModelUpgradeKey（tool-model-check.ts）。只增不减：问过一次，不管换没换都不再问（第十五批 6）。
   */
  offeredModelUpgrades?: string[]
  /** 见 seededToolDefaultIds。只增不减，读到不认识的项就丢掉。 */
  seededToolDefaults?: SeededToolDefault[]
  /**
   * 切回官方账号前，这家工具接着当前账号时客户选的型号。切回官方以后配置里就没有它了（Grok 连那张表一起
   * 拿掉），再「改用当前账号」时拿它当原来的型号，账号还列着就留着，不再悄悄回到默认（0.2.24 深查
   * 「反复切换」N5）。每次从当前账号切回官方都换成那一刻的型号；只有主进程写，渲染层改不了它。
   */
  relayModelsBeforeOfficial?: Partial<Record<ProviderId, string>>
  windowState?: AppWindowState
}

/**
 * Field-wise update applied on top of the persisted record (①栏11). Absent
 * field = keep the persisted value. Two writers used to send whole records
 * built from renderer state; whichever landed second silently reverted the
 * other's fields (the settings page's relaySiteId vs the sidebar's "更多"
 * toggle). With an update object each writer states only its own intent, so
 * ordering no longer matters.
 *
 * Clearing semantics for the optional fields:
 * - mirrorPolicy: the wire value 'auto' explicitly clears the pinned policy
 *   back to "absent = probe the region" -- absence here means keep, so the
 *   old "absent = auto" trick can no longer express a reset.
 * - sidebarMoreExpanded: false clears (persisted as absent, the collapsed
 *   default), true sets.
 * - relaySiteId: no clear operation -- the site picker always names a
 *   concrete site, and resolveRelaySite treats the default id and absence
 *   identically.
 */
export interface AppSettingsUpdate {
  version: 2
  workspace?: string
  /**
   * settings:save 入参：这次的 workspace 是设置页那一行亲手换的。是哪一刻由主进程定（处理器把它换成
   * workspaceChosenAt），渲染层给不出时间。不带 workspace 时不算数，本身不落盘。
   */
  workspaceChosen?: boolean
  /** Only the host sets this (see AppSettings.workspaceChosenAt); settings:save never takes it from the renderer. */
  workspaceChosenAt?: number
  theme?: AppTheme
  checkUpdatesOnStartup?: boolean
  runDiagnosticsOnStartup?: boolean
  sidebarMoreExpanded?: boolean
  relaySiteId?: string
  relayEndpointIds?: RelayRoutePreferences
  mirrorPolicy?: MirrorPolicy
  officialProviders?: ProviderId[]
  codexDesktopInstallDisabled?: boolean
  alwaysInstallLatestCli?: boolean
  claudeWritesInsideProject?: boolean
  claudeHidesCommitAttribution?: boolean
  /** '' 清空。只由 config:save-standing-instructions 带，settings:save 的解析不收。 */
  standingInstructions?: string
  accessKeyGroups?: AppSettings['accessKeyGroups']
  /** true is sticky and false is ignored, like trayHintShown. */
  claudeCommandConfirmationAnswered?: boolean
  /** false removes it; absent keeps what is on disk. */
  antigravityOfficial?: boolean
  crashReporting?: boolean
  /** true is sticky and false is ignored, like trayHintShown. */
  crashReportingNoticeShown?: boolean
  /** Same as crashReportingNoticeShown. */
  usageStatsNoticeShown?: boolean
  /** Only the 1.0 notice sets this. False or absent never clears it. */
  problemReportingNoticeShown?: boolean
  codexDesktopChineseRuntimePatch?: CodexChineseRuntimePatchChoice
  uiSkin?: AppUiSkin | 'auto'
  reducedMotion?: boolean
  desktopNotifications?: boolean
  autoUpdate?: boolean
  hardwareAcceleration?: boolean
  largeText?: boolean
  /** 主进程在 1.0 恢复默认和后续跟随系统字号时带上，普通字号更新仍视为手选。 */
  followSystemTextSize?: boolean
  toolRouteRestartHints?: boolean
  uiScale?: AppUiScale
  closeBehavior?: AppCloseBehavior
  /** Only the host sets this; true is sticky and false is ignored. */
  trayHintShown?: boolean
  /** Only the host sets this; entries are added to the stored list, never removed. */
  offeredModelUpgrades?: string[]
  /** Same as offeredModelUpgrades. */
  seededToolDefaults?: SeededToolDefault[]
  /** Only the host sets this; each provider named replaces its stored entry, the others stay. */
  relayModelsBeforeOfficial?: Partial<Record<ProviderId, string>>
  /** null explicitly resets saved placement; absence preserves it. */
  windowState?: AppWindowState | null
}

interface LegacyAppSettings {
  version: 1
  workspace: string
  theme?: unknown
  scanOnStartup?: unknown
}

export interface AppSettingsWriteHooks {
  beforeReplace?: (targetPath: string) => void | Promise<void>
}

const writeQueues = new Map<string, Promise<void>>()

/**
 * settings.json 每换成一份新内容就在这里说一声。主窗口的界面缩放以前靠每 0.5 秒 stat 一次这个文件
 * 来发现变化（platform/renderer-v2.ts，0.2.24 性能深查 R5），缩到托盘也照跑；能写这个文件的只有本进程
 * 里下面这几个函数，换完直接通知就够了。内容没变不写，也就不通知。
 */
const settingsWriteListeners = new Map<string, Set<() => void>>()

function settingsFileKey(filePath: string): string {
  return path.resolve(filePath).toLowerCase()
}

/** 订阅这份设置文件被换成新内容；返回退订函数。监听器抛错不影响那次写入。 */
export function onAppSettingsWritten(filePath: string, listener: () => void): () => void {
  const key = settingsFileKey(filePath)
  const listeners = settingsWriteListeners.get(key) ?? new Set<() => void>()
  listeners.add(listener)
  settingsWriteListeners.set(key, listeners)
  return () => {
    const current = settingsWriteListeners.get(key)
    if (!current) return
    current.delete(listener)
    if (current.size === 0) settingsWriteListeners.delete(key)
  }
}

function notifySettingsWritten(filePath: string): void {
  const listeners = settingsWriteListeners.get(settingsFileKey(filePath))
  if (!listeners) return
  for (const listener of [...listeners]) {
    try {
      listener()
    } catch {
      // The file is already replaced; a listener failing must not turn that write into a rejection.
    }
  }
}
const MAX_SETTINGS_BYTES = 1024 * 1024

export function defaultAppSettings(homeDirectory = os.homedir()): AppSettings {
  return {
    version: 2,
    workspace: homeDirectory,
    // New installs and first update reads start in the readable light
    // presentation. An explicit skin/theme choice is preserved once stored.
    theme: 'light',
    uiSkin: 'mist',
    checkUpdatesOnStartup: true,
    runDiagnosticsOnStartup: false,
  }
}

function optionalBoolean(value: unknown, fallback: boolean): boolean {
  return typeof value === 'boolean' ? value : fallback
}

function parseTheme(value: unknown): AppTheme {
  return value === 'light' || value === 'dark' ? value : 'light'
}

// A stale/unknown id (a downgrade after a site was removed upstream, or a
// hand-edited settings.json) degrades to "absent" here rather than being
// stored as-is -- resolveRelaySite() would fall back to the default site
// either way, but filtering here keeps the persisted file itself honest
// about which site it actually names.
function parseRelaySiteId(value: unknown): string | undefined {
  return typeof value === 'string' && relaySites.some((site) => site.id === value)
    ? value
    : undefined
}

/** Stored preferences cannot supply a URL or borrow another account site's line. */
export function parseRelayRoutePreferences(value: unknown): RelayRoutePreferences | undefined {
  if (!isRecord(value)) return undefined
  const preferences: RelayRoutePreferences = {}
  for (const siteId of relayRouteSiteIds) {
    const preference = value[siteId]
    if (relayRoutePreferenceAllowed(siteId, preference)) preferences[siteId] = preference
  }
  return Object.keys(preferences).length ? preferences : undefined
}

function parseMirrorPolicy(value: unknown): PinnedMirrorPolicy | undefined {
  return value === 'mirror-first' || value === 'official-first' ? value : undefined
}

// An unknown value degrades to "not asked yet" rather than to a silent
// 'enabled': a hand-edited or newer settings file must never be able to turn
// the debugging port on by accident.
function parseChineseRuntimePatch(value: unknown): CodexChineseRuntimePatchChoice | undefined {
  return value === 'enabled' || value === 'disabled' ? value : undefined
}

function parseUiSkin(value: unknown): AppUiSkin | undefined {
  return value === 'dawn' || value === 'obsidian' || value === 'mist' || value === 'aurora' ? value : undefined
}

function parseUiScale(value: unknown): AppSettings['uiScale'] {
  return value === '90' || value === '100' || value === '110' || value === '125' ? value : undefined
}

function parseCloseBehavior(value: unknown): AppSettings['closeBehavior'] {
  return value === 'tray' || value === 'quit' ? value : undefined
}

function parseOfficialProviders(value: unknown): ProviderId[] | undefined {
  if (!Array.isArray(value)) return undefined
  const seen = new Set<ProviderId>()
  for (const entry of value) {
    if (typeof entry !== 'string' || !providerIds.includes(entry as ProviderId)) continue
    seen.add(entry as ProviderId)
  }
  return providerIds.filter((provider) => seen.has(provider))
}

const MAX_OFFERED_MODEL_UPGRADES = 32
const offeredModelUpgradePattern = /^[a-z]+:[A-Za-z0-9._[\]-]{1,120}$/

/**
 * 「问过换新型号」那条记录怎么写。型号名放得进记录的照原样（老版本记的就是这样，读出来照样对得上）；放不下的记成
 * 名字的哈希。远端型号表的默认型号可以带 : / @ +、最长 128 个字，以前照原样写进去、读回来被丢掉，拒绝过的客户
 * 每次开机都再被问一次（#1154 第 2 条）。记录只拿来比对问没问过，哈希一样认得出，读法不用放宽。
 */
export function offeredModelUpgradeKey(provider: ProviderId, model: string): string {
  const plain = `${provider}:${model}`
  if (offeredModelUpgradePattern.test(plain)) return plain
  return `${provider}:sha256-${createHash('sha256').update(model, 'utf8').digest('hex')}`
}

function parseOfferedModelUpgrades(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  const seen = new Set<string>()
  for (const entry of value) {
    if (typeof entry !== 'string' || !offeredModelUpgradePattern.test(entry)) continue
    seen.add(entry)
  }
  return [...seen].slice(-MAX_OFFERED_MODEL_UPGRADES)
}

const MAX_REMEMBERED_MODEL_LENGTH = 256

/** 读不懂的项丢掉：它只是「原来选的型号」的线索，用之前还要对账号列着的型号，读坏了不该挡住读设置。 */
function parseRelayModelsBeforeOfficial(value: unknown): Partial<Record<ProviderId, string>> {
  if (!isRecord(value)) return {}
  const models: Partial<Record<ProviderId, string>> = {}
  for (const provider of providerIds) {
    const model = value[provider]
    if (typeof model !== 'string') continue
    const trimmed = model.trim()
    if (!trimmed || trimmed.length > MAX_REMEMBERED_MODEL_LENGTH || /[\u0000-\u001F\u007F]/.test(trimmed)) continue
    models[provider] = trimmed
  }
  return models
}

// 手改坏了的（不是字符串、太长）当没写过：设置页那一格空着，三家文件里那一段原样留着，下次保存再换。
// 上限跟 standing-instructions.ts 的 STANDING_INSTRUCTIONS_MAX_LENGTH 一样；这里不 import 它，免得设置文件
// 的读写拖上配置写入那一串模块。
function parseStandingInstructions(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const text = value.trim()
  return text && [...text].length <= 2000 ? text : undefined
}

function parseAccessKeyGroups(value: unknown): AppSettings['accessKeyGroups'] {
  if (!isRecord(value)) return undefined
  const { local, other, stopped } = value
  if (typeof local !== 'boolean' || typeof other !== 'boolean' || typeof stopped !== 'boolean') return undefined
  return { local, other, stopped }
}

function parseSeededToolDefaults(value: unknown): SeededToolDefault[] {
  if (!Array.isArray(value)) return []
  return seededToolDefaultIds.filter((entry) => value.includes(entry))
}

function parseWorkspaceChosenAt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : undefined
}

function requireWorkspace(value: unknown): string {
  if (typeof value !== 'string' || !value.trim()) {
    throw new Error('settings.workspace 必须是非空字符串')
  }
  return value
}

function migrateV1(value: LegacyAppSettings): AppSettings {
  return {
    version: 2,
    workspace: requireWorkspace(value.workspace),
    theme: 'light',
    checkUpdatesOnStartup: true,
    runDiagnosticsOnStartup: optionalBoolean(value.scanOnStartup, false),
    uiSkin: 'mist',
  }
}

function parseSettingsValue(value: unknown): AppSettings {
  if (!isRecord(value)) throw new Error('settings 必须是 JSON 对象')
  if (value.version === 1) return migrateV1(value as unknown as LegacyAppSettings)
  if (value.version !== 2) throw new Error('settings 版本不受支持')

  // Evaluated once and compared against undefined explicitly: a truthiness
  // check would silently swallow a (pathological but type-legal) empty-string
  // site id, and calling the parser twice invites the two results drifting.
  const relaySiteId = parseRelaySiteId(value.relaySiteId)
  const relayEndpointIds = parseRelayRoutePreferences(value.relayEndpointIds)
  const mirrorPolicy = parseMirrorPolicy(value.mirrorPolicy)
  const officialProviders = parseOfficialProviders(value.officialProviders)
  const codexDesktopChineseRuntimePatch = parseChineseRuntimePatch(value.codexDesktopChineseRuntimePatch)
  const uiSkin = parseUiSkin(value.uiSkin)
  // The v3.1.1 renderer is the first release with the product-selected first-run
  // appearance. Older settings files have no uiSkin field, so their stored
  // dark value was the old default rather than an explicit personal choice.
  // Promote those records once they are read; a later explicit choice is
  // persisted with uiSkin and remains untouched.
  const firstAppearance = uiSkin === undefined
  const uiScale = parseUiScale(value.uiScale)
  const closeBehavior = parseCloseBehavior(value.closeBehavior)
  const windowState = parseWindowState(value.windowState)
  const offeredModelUpgrades = parseOfferedModelUpgrades(value.offeredModelUpgrades)
  const seededToolDefaults = parseSeededToolDefaults(value.seededToolDefaults)
  const relayModelsBeforeOfficial = parseRelayModelsBeforeOfficial(value.relayModelsBeforeOfficial)
  const standingInstructions = parseStandingInstructions(value.standingInstructions)
  const accessKeyGroups = parseAccessKeyGroups(value.accessKeyGroups)
  const workspaceChosenAt = parseWorkspaceChosenAt(value.workspaceChosenAt)
  return {
    version: 2,
    workspace: requireWorkspace(value.workspace),
    ...(workspaceChosenAt !== undefined ? { workspaceChosenAt } : {}),
    theme: firstAppearance ? 'light' : parseTheme(value.theme),
    checkUpdatesOnStartup: optionalBoolean(value.checkUpdatesOnStartup, true),
    runDiagnosticsOnStartup: optionalBoolean(
      value.runDiagnosticsOnStartup,
      optionalBoolean(value.scanOnStartup, false),
    ),
    // A malformed value degrades to "collapsed" (the pre-#67 default) rather
    // than failing the whole read, matching every other optional field here.
    ...(optionalBoolean(value.sidebarMoreExpanded, false) ? { sidebarMoreExpanded: true as const } : {}),
    ...(relaySiteId !== undefined ? { relaySiteId } : {}),
    ...(relayEndpointIds !== undefined ? { relayEndpointIds } : {}),
    ...(mirrorPolicy !== undefined ? { mirrorPolicy } : {}),
    ...(officialProviders && officialProviders.length > 0 ? { officialProviders } : {}),
    ...(optionalBoolean(value.codexDesktopInstallDisabled, false) ? { codexDesktopInstallDisabled: true as const } : {}),
    ...(optionalBoolean(value.alwaysInstallLatestCli, false) ? { alwaysInstallLatestCli: true as const } : {}),
    ...(optionalBoolean(value.claudeWritesInsideProject, false) ? { claudeWritesInsideProject: true as const } : {}),
    ...(optionalBoolean(value.claudeHidesCommitAttribution, false) ? { claudeHidesCommitAttribution: true as const } : {}),
    ...(standingInstructions ? { standingInstructions } : {}),
    ...(accessKeyGroups ? { accessKeyGroups } : {}),
    ...(value.claudeCommandConfirmationAnswered === true ? { claudeCommandConfirmationAnswered: true as const } : {}),
    ...(value.antigravityOfficial === true ? { antigravityOfficial: true as const } : {}),
    // Only the explicit opt-out survives a round trip; anything else (absent,
    // true, a hand-edited string) reads back as "reporting on".
    ...(value.crashReporting === false ? { crashReporting: false as const } : {}),
    ...(value.crashReportingNoticeShown === true ? { crashReportingNoticeShown: true as const } : {}),
    ...(value.usageStatsNoticeShown === true ? { usageStatsNoticeShown: true as const } : {}),
    ...(value.problemReportingNoticeShown === true ? { problemReportingNoticeShown: true as const } : {}),
    ...(codexDesktopChineseRuntimePatch !== undefined ? { codexDesktopChineseRuntimePatch } : {}),
    uiSkin: uiSkin ?? 'mist',
    ...(optionalBoolean(value.reducedMotion, false) ? { reducedMotion: true as const } : {}),
    ...(value.desktopNotifications === false ? { desktopNotifications: false as const } : {}),
    ...(value.autoUpdate === false ? { autoUpdate: false as const } : {}),
    ...(value.toolRouteRestartHints === false ? { toolRouteRestartHints: false as const } : {}),
    ...(value.hardwareAcceleration === false ? { hardwareAcceleration: false as const } : {}),
    ...(optionalBoolean(value.largeText, false) ? { largeText: true as const } : {}),
    ...(uiScale !== undefined ? { uiScale } : {}),
    ...(value.textSizeChosen === true ? { textSizeChosen: true as const } : {}),
    ...(value.followSystemTextSize === true && value.textSizeChosen !== true && uiScale === undefined ? { followSystemTextSize: true as const } : {}),
    ...(closeBehavior !== undefined ? { closeBehavior } : {}),
    ...(value.trayHintShown === true ? { trayHintShown: true as const } : {}),
    ...(offeredModelUpgrades.length > 0 ? { offeredModelUpgrades } : {}),
    ...(seededToolDefaults.length > 0 ? { seededToolDefaults } : {}),
    ...(Object.keys(relayModelsBeforeOfficial).length > 0 ? { relayModelsBeforeOfficial } : {}),
    ...(windowState !== undefined ? { windowState } : {}),
  }
}

type SettingsFileRead =
  | { readonly state: 'missing' | 'unavailable'; readonly settings?: never }
  | { readonly state: 'damaged'; readonly settings?: AppSettings }
  | { readonly state: 'valid'; readonly settings: AppSettings }

function readSettingsContent(filePath: string): { text: string; validUtf8: boolean } | null {
  const bytes = readSafeFileBytesSync(filePath, '应用设置文件', MAX_SETTINGS_BYTES)
  if (bytes === null) return null
  // 先验原始字节。转成文字再查，坏字节和客户自己输入的 U+FFFD 就分不出来了。
  return { validUtf8: isUtf8(bytes), text: bytes.toString('utf8').replace(/^\uFEFF/, '') }
}

function tryReadSettings(filePath: string, homeDirectory: string): SettingsFileRead {
  try {
    const content = readSettingsContent(filePath)
    if (content === null) return { state: 'missing' }
    let value: unknown
    try {
      value = JSON.parse(content.text)
    } catch (error) {
      return { state: error instanceof SyntaxError ? 'damaged' : 'unavailable' }
    }
    if (isRecord(value) && (value.version === 1 || value.version === 2) && !Object.hasOwn(value, 'workspace')) {
      // 缺项时只救回版本明确的偏好。重复的版本号不能靠最后一个决定，旧的选择时间也不属于默认目录。
      parseStrictJson(Buffer.from(content.text), MAX_SETTINGS_BYTES)
      const settings = parseSettingsValue({ ...value, workspace: homeDirectory, workspaceChosenAt: undefined })
      return content.validUtf8 ? { state: 'damaged', settings } : { state: 'damaged' }
    }
    // 即使某个字符串里有坏字节，也不能把能辨认的新版当成旧版损坏来恢复。
    // 不支持的格式仍由 parseSettingsValue 拒绝，解码有损的值绝不交给调用方。
    const settings = parseSettingsValue(value)
    return content.validUtf8 ? { state: 'valid', settings } : { state: 'damaged' }
  } catch {
    return { state: 'unavailable' }
  }
}

interface CachedSettingsRead {
  readonly identity: string
  readonly settings: AppSettings
}

// 主窗口每次 resize、platform/renderer-v2.ts 每次重算缩放都同步读一遍 settings.json，拖窗口时
// 一秒几十次，每次都是 open + 三次 stat + realpath（0.2.22 性能体检第 8 条）。文件没变就直接给
// 上次解析的结果。只认 lstat 看到的同一个普通文件：设备号、inode、大小、修改时间、变更时间都
// 一样才算没变；不是普通文件、有第二个硬链接、读不出 stat 的一律照旧走完整校验的读。只缓存主
// 文件读成功的结果，备份与缺省不缓存，主文件坏了下一次照旧落到备份。ctime 用户态改不了，所以
// 同一 inode 上任何写入、改权限、换名都看得见；自己的保存走临时文件 rename，inode 必变。
const settingsReadCache = new Map<string, CachedSettingsRead>()

function settingsFileIdentity(filePath: string): string | null {
  try {
    const stats = fs.lstatSync(filePath, { bigint: true, throwIfNoEntry: false })
    if (!stats || !stats.isFile() || stats.nlink !== 1n) return null
    return `${stats.dev}:${stats.ino}:${stats.size}:${stats.mtimeNs}:${stats.ctimeNs}`
  } catch {
    return null
  }
}

function readPrimarySettings(filePath: string, identity: string | null, homeDirectory: string): SettingsFileRead {
  const key = path.resolve(filePath)
  const cached = identity === null ? undefined : settingsReadCache.get(key)
  if (cached && cached.identity === identity) return { state: 'valid', settings: structuredClone(cached.settings) }
  const result = tryReadSettings(filePath, homeDirectory)
  if (result.state === 'valid' && identity !== null) settingsReadCache.set(key, { identity, settings: structuredClone(result.settings) })
  else settingsReadCache.delete(key)
  return result
}

interface SettingsRecovery {
  /** null means the safe read confirmed absence, not that verification is optional. */
  readonly primaryIdentity: string | null
  readonly backupIdentity: string | null
  readonly damagedBackup: boolean
}

type SettingsRead = {
  readonly settings: AppSettings
} & (
  | { readonly source: 'primary' | 'new' | 'unavailable'; readonly recovery?: never }
  | { readonly source: 'recoverable'; readonly recovery: SettingsRecovery }
)

function readSettingsRecord(filePath: string, homeDirectory: string): SettingsRead {
  // 在读之前记身份，避免把刚换进去的文件当成缓存或恢复时用过的那一份。
  const primaryIdentity = settingsFileIdentity(filePath)
  const primary = readPrimarySettings(filePath, primaryIdentity, homeDirectory)
  if (primary.state === 'valid') return { source: 'primary', settings: primary.settings }
  const backupIdentity = settingsFileIdentity(`${filePath}.bak`)
  const backup = tryReadSettings(`${filePath}.bak`, homeDirectory)
  const settings = primary.settings ?? backup.settings ?? defaultAppSettings(homeDirectory)
  if (primary.state === 'missing' && primaryIdentity === null) {
    if (backup.state === 'missing' && backupIdentity === null) return { source: 'new', settings }
    // A failed stat alone also yields null. Require the safe read to confirm
    // absence and a supported, identifiable backup before rebuilding anything.
    if (backup.state === 'valid' && backupIdentity !== null) {
      return { source: 'recoverable', settings, recovery: { primaryIdentity, backupIdentity, damagedBackup: false } }
    }
  }
  if (primary.state === 'damaged' && primaryIdentity !== null && backup.state !== 'unavailable'
    && (backup.state === 'missing') === (backupIdentity === null)) {
    return { source: 'recoverable', settings, recovery: { primaryIdentity, backupIdentity, damagedBackup: backup.state === 'damaged' } }
  }
  return { source: 'unavailable', settings }
}

/** 只取可供显示的偏好。上报和保存需要区分是否读到了原件。 */
export function readAppSettings(filePath: string, homeDirectory = os.homedir()): AppSettings {
  return readSettingsRecord(filePath, homeDirectory).settings
}

function runtimeSettings({ source, settings }: SettingsRead): AppSettings {
  return source === 'new' || source === 'primary' ? settings : { ...recoveredSettings(settings), settingsUnavailable: true }
}

function recoveredSettings(settings: AppSettings, update?: AppSettingsUpdate): AppSettings {
  // 两套界面点开关都单独保存这一项。整份设置和混合更新可能带着旧值，不能据此重新开启。
  // 即使是刚点的开关，问题自查也必须等这次恢复后重新告知。
  const enabled = update?.crashReporting === true && Object.hasOwn(update, 'crashReporting')
    && Object.keys(update).every(key => key === 'version' || key === 'crashReporting')
  const { problemReportingNoticeShown: _shown, crashReporting: _old, ...preferences } = settings
  return enabled ? preferences : { ...preferences, crashReporting: false }
}

function settingsForWrite(record: SettingsRead, update: AppSettingsUpdate, requireCurrent = false): AppSettings {
  if (record.source === 'unavailable' || (requireCurrent && record.source === 'recoverable')) {
    throw new Error('无法读取当前设置，原文件已保留。请检查后重试。')
  }
  const merged = mergeAppSettings(record.settings, update)
  return record.recovery ? recoveredSettings(merged, update) : merged
}

// Problem reporting requires a valid primary record. Never infer consent
// from a backup, the default settings or a partially readable preference.
function problemPreferences(content: string | null) {
  if (!content) return null
  const raw = parseStrictJson(Buffer.from(content), MAX_SETTINGS_BYTES)
  if (!isRecord(raw) || raw.version !== 2 || raw.problemReportingNoticeShown !== true
    || (raw.crashReporting !== undefined && typeof raw.crashReporting !== 'boolean')
    || (raw.problemReportingBatch !== undefined && !isRecoveryUuid(raw.problemReportingBatch))) return null
  return { enabled: parseSettingsValue(raw).crashReporting !== false, batch: raw.problemReportingBatch }
}

export function readProblemReportingBatch(filePath: string, usageBatch: string): string | null {
  if (!isRecoveryUuid(usageBatch)) return null
  const content = readSettingsContent(filePath)
  if (!content?.validUtf8) return null
  const prefs = problemPreferences(content.text)
  if (!prefs?.enabled) return null
  return prefs.batch ? usageBatch + ':' + prefs.batch : usageBatch
}

// An import writes an immutable archive before committing its digest. The same
// rename publishes both the archive and the new preferences. Keep this local
// index out of AppSettings, which can be returned to a renderer.
interface TransferIndex {
  archives: Record<string, string>
  themeBatch?: string
}

const transferDigest = /^[a-f0-9]{64}$/

function transferIndex(content: string | null): TransferIndex {
  if (!content) return { archives: {} }
  const value: unknown = JSON.parse(content.replace(/^\uFEFF/, ''))
  if (!isRecord(value) || value.transferIndex === undefined) return { archives: {} }
  const index = value.transferIndex
  if (!isRecord(index) || !isRecord(index.archives)
    || (index.themeBatch !== undefined && !isRecoveryUuid(index.themeBatch))) throw new Error('无法读取迁移记录')
  const archives: Record<string, string> = {}
  for (const [owner, digest] of Object.entries(index.archives)) {
    if (!transferDigest.test(owner) || typeof digest !== 'string' || !transferDigest.test(digest)) throw new Error('无法读取迁移记录')
    archives[owner] = digest
  }
  return { archives, ...(index.themeBatch ? { themeBatch: index.themeBatch } : {}) }
}

export function readTransferIndex(filePath: string): TransferIndex {
  return transferIndex(readSafeUtf8FileSync(filePath, '应用设置文件', MAX_SETTINGS_BYTES))
}

export function commitDataTransfer(filePath: string, input: {
  owner: string
  previous: string | undefined
  archive: string | undefined
  themeBatch?: string
  update: AppSettingsUpdate
  check(current: AppSettings): void
}): Promise<void> {
  return enqueueSettingsOperation(filePath, async () => {
    const record = readSettingsRecord(filePath, os.homedir())
    const merged = settingsForWrite(record, input.update, true)
    const current = readSafeUtf8FileSync(filePath, '应用设置文件', MAX_SETTINGS_BYTES)
    if ((current === null) !== (record.source === 'new')) throw new Error('本机设置已变化，请重新选择文件')
    const index = transferIndex(current)
    if (!transferDigest.test(input.owner) || index.archives[input.owner] !== input.previous
      || (input.archive !== undefined && !transferDigest.test(input.archive))
      || (input.themeBatch !== undefined && !isRecoveryUuid(input.themeBatch))) throw new Error('迁移记录已改变，请重新选择文件')
    input.check(record.settings)
    if (input.archive) index.archives[input.owner] = input.archive
    if (input.themeBatch) index.themeBatch = input.themeBatch
    const content = settingsContent(merged, current, index)
    if (content === current) return
    await performAtomicSettingsWrite(filePath, merged, {
      beforeReplace: () => input.check(record.settings),
    }, undefined, content)
  })
}

function primaryText(filePath: string): string | null {
  try {
    const content = readSettingsContent(filePath)
    return content?.validUtf8 ? content.text : null
  } catch {
    return null
  }
}

function settingsContent(settings: AppSettings, current: string | null, index = transferIndex(current)): string {
  const next = parseSettingsValue(settings)
  // Keep this local generation out of AppSettings (also returned over IPC).
  // Revoke it in the same atomic replacement as the opt-out. A crash or a
  // busy queue after that point must not revive the previous generation.
  let previous
  try {
    previous = problemPreferences(current)
  } catch {
    // Do not restore the notice or the generation from a damaged primary.
  }
  const reporting = previous ? {
    problemReportingNoticeShown: true,
    problemReportingBatch: previous.enabled === (next.crashReporting !== false) ? previous.batch : randomUUID(),
  } : {}
  const transfer = index.themeBatch || Object.keys(index.archives).length ? { transferIndex: index } : {}
  const content = `${JSON.stringify({ ...next, ...reporting, ...transfer }, null, 2)}\n`
  if (Buffer.byteLength(content) > MAX_SETTINGS_BYTES) throw new Error('应用设置文件过大，本次未保存')
  return content
}

function preservedTransferIndex(filePath: string, current: string | null, recovery?: SettingsRecovery): TransferIndex {
  if (!recovery) {
    if (current === null && settingsFileIdentity(filePath) !== null) throw new Error('无法读取应用设置文件')
    return transferIndex(current)
  }
  return recovery.damagedBackup ? { archives: {} } : readTransferIndex(`${filePath}.bak`)
}

async function writeDurableUtf8(filePath: string, content: string): Promise<void> {
  const handle = await fsPromises.open(filePath, 'wx', 0o600)
  try {
    await handle.writeFile(content, { encoding: 'utf8' })
    await handle.sync()
  } finally {
    await handle.close()
  }
}

async function removeIfPresent(filePath: string): Promise<void> {
  await removeSafeDataFile(filePath, '应用设置临时文件')
}

function assertSettingsIdentity(target: string, expected: string | null): void {
  const present = assertSafeDataFile(target, '应用设置文件')
  if (present !== (expected !== null) || settingsFileIdentity(target) !== expected) {
    throw new Error('保存期间设置发生变化，请重试。')
  }
}

class UnavailableSettingsBackup extends Error {}

async function performAtomicSettingsWrite(
  filePath: string,
  settings: AppSettings,
  hooks: AppSettingsWriteHooks,
  recovery?: SettingsRecovery,
  content?: string,
): Promise<void> {
  if (content === undefined) {
    const current = recovery ? null : primaryText(filePath)
    content = settingsContent(settings, current, preservedTransferIndex(filePath, current, recovery))
  }
  const directory = path.dirname(filePath)
  const temporaryPath = path.join(directory, `.${path.basename(filePath)}.${randomUUID()}.tmp`)
  const backupPath = `${filePath}.bak`
  const backupTemporaryPath = `${backupPath}.${randomUUID()}.tmp`

  ensureSafeDataDirectory(directory, '应用设置目录')
  const identity = recovery ? recovery.primaryIdentity : settingsFileIdentity(filePath)
  const kept: Array<{ path: string; identity: string }> = []

  async function preserveDamaged(original: string): Promise<void> {
    const label = '损坏的应用设置'
    const bytes = await readBoundedFile(original, MAX_SETTINGS_BYTES, label)
    // The name only locates a candidate across retries and restarts. Compare
    // the actual bytes, including invalid UTF-8. Leave one fallback slot for
    // an interrupted copy without ever overwriting a conflicting file.
    const id = createHash('sha256').update(original === filePath ? 'primary' : 'backup').update(bytes).digest('hex').slice(0, 32)
    const invalidCopy = new Error('无法确认损坏设置的副本，原文件已保留。')
    let available: string | undefined
    for (const suffix of ['', '-1']) {
      const target = `${filePath}.corrupt-${id}${suffix}.bak`
      if (!assertSafeDataFile(target, label)) {
        available ??= target
        continue
      }
      const copyIdentity = settingsFileIdentity(target)
      if (!copyIdentity) throw invalidCopy
      if (!(await readBoundedFile(target, MAX_SETTINGS_BYTES, label)).equals(bytes)) continue
      // A prior process may have stopped before fsync. An empty durable
      // append checks the opened handle and flushes it without writing bytes.
      await appendSafeUtf8File(target, '', label, { durable: true })
      assertSettingsIdentity(target, copyIdentity)
      kept.push({ path: target, identity: copyIdentity })
      return
    }
    if (!available) throw invalidCopy
    await copyBoundedFileExclusive(original, available, MAX_SETTINGS_BYTES, label)
    const copyIdentity = settingsFileIdentity(available)
    if (!copyIdentity || !(await readBoundedFile(available, MAX_SETTINGS_BYTES, label)).equals(bytes)) throw invalidCopy
    kept.push({ path: available, identity: copyIdentity })
  }
  function assertUnchanged(): void {
    assertSettingsIdentity(filePath, identity)
    if (recovery) assertSettingsIdentity(backupPath, recovery.backupIdentity)
    for (const copy of kept) assertSettingsIdentity(copy.path, copy.identity)
  }
  try {
    await writeDurableUtf8(temporaryPath, content)

    // A damaged primary must never replace the last known-good backup.
    assertUnchanged()
    const primary = tryReadSettings(filePath, settings.workspace)
    if (primary.state === 'unavailable' || (primary.state === 'missing') !== (identity === null)
      || (primary.state === 'damaged') !== (recovery !== undefined && identity !== null)) {
      throw new Error('无法核对当前设置，原文件已保留。请重试。')
    }
    if (recovery) {
      // Keep the original bytes (even invalid UTF-8) durably before the atomic
      // replacement. Never rotate a damaged primary into the recovery source.
      if (identity !== null) await preserveDamaged(filePath)
      if (recovery.damagedBackup) await preserveDamaged(backupPath)
    } else if (primary.state === 'valid') {
      assertSafeDataFile(backupPath, '应用设置备份')
      // 主文件正常时，平时读设置不用打开备份。轮换前仍要保护新版写过的备份。
      const backupIdentity = settingsFileIdentity(backupPath)
      if (tryReadSettings(backupPath, os.homedir()).state === 'unavailable') {
        throw new UnavailableSettingsBackup('无法核对设置备份，原文件已保留。请检查后重试。')
      }
      await fsPromises.copyFile(filePath, backupTemporaryPath, fs.constants.COPYFILE_EXCL)
      await renameWithTransientRetry(backupTemporaryPath, backupPath, () => {
        assertUnchanged()
        assertSettingsIdentity(backupPath, backupIdentity)
      })
    }

    await renameWithTransientRetry(temporaryPath, filePath, async () => {
      await hooks.beforeReplace?.(filePath)
      assertUnchanged()
    })
  } finally {
    await Promise.allSettled([
      removeIfPresent(temporaryPath),
      removeIfPresent(backupTemporaryPath),
    ])
  }
  notifySettingsWritten(filePath)
}

/**
 * 磁盘上已经是这份内容就不写，写了返回 true。开机界面会把当前深浅色发一遍（window:set-theme），
 * 关窗会存一遍窗口位置，多数时候什么都没变，以前也照样走一遍临时文件、fsync、拷 .bak、改名
 * （0.2.24 性能深查 R4）。C 盘一满、或杀毒软件锁住这个文件，这次白写还会失败，跟开机那次整理
 * （normalizeAppSettings）想避开的是同一件事，所以两处用同一个口径。
 */
async function writeSettingsIfChanged(
  filePath: string,
  settings: AppSettings,
  hooks: AppSettingsWriteHooks,
  recovery?: SettingsRecovery,
): Promise<boolean> {
  const current = recovery ? null : primaryText(filePath)
  const content = settingsContent(settings, current, preservedTransferIndex(filePath, current, recovery))
  if (current === content) return false
  await performAtomicSettingsWrite(filePath, settings, hooks, recovery, content)
  return true
}

function enqueueSettingsOperation<T>(filePath: string, operation: () => Promise<T>): Promise<T> {
  const queueKey = settingsFileKey(filePath)
  const previous = writeQueues.get(queueKey) ?? Promise.resolve()
  const result = previous.then(operation)
  const tail = result.then(() => undefined, () => undefined)
  writeQueues.set(queueKey, tail)
  void tail.then(() => {
    if (writeQueues.get(queueKey) === tail) writeQueues.delete(queueKey)
  })
  return result
}

export function writeAppSettings(
  filePath: string,
  settings: AppSettings,
  hooks: AppSettingsWriteHooks = {},
): Promise<void> {
  return enqueueSettingsOperation(filePath, () => {
    assertSafeDataFile(filePath, '应用设置文件')
    const record = readSettingsRecord(filePath, settings.workspace)
    // 整份保存也可能是损坏后的第一次操作。此时要留住备份里这次没有带来的偏好。
    const next = record.source === 'primary' || record.source === 'new' ? settings : settingsForWrite(record, settings)
    return performAtomicSettingsWrite(filePath, next, hooks, record.recovery)
  })
}

export function mergeAppSettings(base: AppSettings, update: AppSettingsUpdate): AppSettings {
  const sidebarMoreExpanded = update.sidebarMoreExpanded ?? base.sidebarMoreExpanded ?? false
  const relaySiteId = update.relaySiteId ?? base.relaySiteId
  const relayEndpointIds = {
    ...parseRelayRoutePreferences(base.relayEndpointIds),
    ...parseRelayRoutePreferences(update.relayEndpointIds),
  }
  const mirrorPolicy = update.mirrorPolicy === 'auto'
    ? undefined
    : update.mirrorPolicy ?? base.mirrorPolicy
  const officialProviders = update.officialProviders === undefined
    ? base.officialProviders
    : parseOfficialProviders(update.officialProviders) ?? []
  const codexDesktopInstallDisabled = update.codexDesktopInstallDisabled === undefined
    ? base.codexDesktopInstallDisabled
    : update.codexDesktopInstallDisabled
  const alwaysInstallLatestCli = update.alwaysInstallLatestCli === undefined
    ? base.alwaysInstallLatestCli
    : update.alwaysInstallLatestCli
  const claudeWritesInsideProject = update.claudeWritesInsideProject ?? base.claudeWritesInsideProject
  const claudeHidesCommitAttribution = update.claudeHidesCommitAttribution ?? base.claudeHidesCommitAttribution
  const standingInstructions = update.standingInstructions === undefined
    ? base.standingInstructions
    : parseStandingInstructions(update.standingInstructions)
  const crashReporting = update.crashReporting ?? base.crashReporting
  const accessKeyGroups = parseAccessKeyGroups(update.accessKeyGroups ?? base.accessKeyGroups)
  // Both sides are re-parsed, unlike the fields above which trust the base:
  // this one decides whether Codex starts with a local debugging port, so an
  // unrecognized value from either side must read as "not asked yet" (E-S3).
  const codexDesktopChineseRuntimePatch = parseChineseRuntimePatch(update.codexDesktopChineseRuntimePatch)
    ?? parseChineseRuntimePatch(base.codexDesktopChineseRuntimePatch)
  const uiSkin = update.uiSkin === 'auto'
    ? 'mist' as const
    : parseUiSkin(update.uiSkin) ?? base.uiSkin ?? 'mist'
  const reducedMotion = update.reducedMotion ?? base.reducedMotion
  const desktopNotifications = update.desktopNotifications ?? base.desktopNotifications
  const toolRouteRestartHints = update.toolRouteRestartHints ?? base.toolRouteRestartHints
  const autoUpdate = update.autoUpdate ?? base.autoUpdate
  const hardwareAcceleration = update.hardwareAcceleration ?? base.hardwareAcceleration
  const largeText = update.largeText ?? base.largeText
  const uiScale = update.uiScale === 'auto' ? undefined : parseUiScale(update.uiScale) ?? base.uiScale
  // 手动关掉大字、选回「自动」也算选过（D81）。只有主进程明确要求跟随时才撤销这个选择。
  const writesTextSize = update.largeText !== undefined || update.uiScale !== undefined || update.followSystemTextSize !== undefined
  const followSystemTextSize = uiScale === undefined && (writesTextSize ? update.followSystemTextSize : base.followSystemTextSize) === true
  const textSizeChosen = !followSystemTextSize && (base.textSizeChosen === true || writesTextSize)
  const closeBehavior = update.closeBehavior === 'ask' ? undefined : parseCloseBehavior(update.closeBehavior) ?? base.closeBehavior
  const windowState = update.windowState === null ? undefined : parseWindowState(update.windowState) ?? base.windowState
  const offeredModelUpgrades = parseOfferedModelUpgrades([...(base.offeredModelUpgrades ?? []), ...(update.offeredModelUpgrades ?? [])])
  const seededToolDefaults = parseSeededToolDefaults([...(base.seededToolDefaults ?? []), ...(update.seededToolDefaults ?? [])])
  const relayModelsBeforeOfficial = parseRelayModelsBeforeOfficial({ ...base.relayModelsBeforeOfficial, ...update.relayModelsBeforeOfficial })
  const workspace = update.workspace ?? base.workspace
  // 设置页换的那一刻跟着那个文件夹走：别处把 workspace 换成另一个文件夹，这个时刻说的就不是它了（Q1）。
  // 同一个文件夹再写一遍（老界面存设置时整份带回、首页选择器又选到它）不算换。
  const workspaceChosenAt = parseWorkspaceChosenAt(update.workspaceChosenAt)
    ?? (workspace === base.workspace ? base.workspaceChosenAt : undefined)
  return {
    version: 2,
    workspace,
    ...(workspaceChosenAt !== undefined ? { workspaceChosenAt } : {}),
    theme: update.theme ?? base.theme,
    checkUpdatesOnStartup: update.checkUpdatesOnStartup ?? base.checkUpdatesOnStartup,
    runDiagnosticsOnStartup: update.runDiagnosticsOnStartup ?? base.runDiagnosticsOnStartup,
    ...(sidebarMoreExpanded ? { sidebarMoreExpanded: true as const } : {}),
    ...(relaySiteId !== undefined ? { relaySiteId } : {}),
    ...(Object.keys(relayEndpointIds).length ? { relayEndpointIds } : {}),
    ...(mirrorPolicy !== undefined ? { mirrorPolicy } : {}),
    ...(officialProviders && officialProviders.length > 0 ? { officialProviders } : {}),
    ...(codexDesktopInstallDisabled ? { codexDesktopInstallDisabled: true as const } : {}),
    ...(alwaysInstallLatestCli ? { alwaysInstallLatestCli: true as const } : {}),
    ...(claudeWritesInsideProject === true ? { claudeWritesInsideProject: true as const } : {}),
    ...(claudeHidesCommitAttribution === true ? { claudeHidesCommitAttribution: true as const } : {}),
    ...(standingInstructions ? { standingInstructions } : {}),
    ...(accessKeyGroups ? { accessKeyGroups } : {}),
    ...(update.claudeCommandConfirmationAnswered === true || base.claudeCommandConfirmationAnswered === true ? { claudeCommandConfirmationAnswered: true as const } : {}),
    ...((update.antigravityOfficial ?? base.antigravityOfficial) === true ? { antigravityOfficial: true as const } : {}),
    ...(crashReporting === false ? { crashReporting: false as const } : {}),
    ...(update.crashReportingNoticeShown === true || base.crashReportingNoticeShown === true ? { crashReportingNoticeShown: true as const } : {}),
    ...(update.usageStatsNoticeShown === true || base.usageStatsNoticeShown === true ? { usageStatsNoticeShown: true as const } : {}),
    ...(update.problemReportingNoticeShown === true || base.problemReportingNoticeShown === true ? { problemReportingNoticeShown: true as const } : {}),
    ...(codexDesktopChineseRuntimePatch !== undefined ? { codexDesktopChineseRuntimePatch } : {}),
    uiSkin,
    ...(reducedMotion ? { reducedMotion: true as const } : {}),
    ...(desktopNotifications === false ? { desktopNotifications: false as const } : {}),
    ...(autoUpdate === false ? { autoUpdate: false as const } : {}),
    ...(toolRouteRestartHints === false ? { toolRouteRestartHints: false as const } : {}),
    ...(hardwareAcceleration === false ? { hardwareAcceleration: false as const } : {}),
    ...(largeText ? { largeText: true as const } : {}),
    ...(uiScale !== undefined ? { uiScale } : {}),
    ...(textSizeChosen ? { textSizeChosen: true as const } : {}),
    ...(followSystemTextSize ? { followSystemTextSize: true as const } : {}),
    ...(closeBehavior !== undefined ? { closeBehavior } : {}),
    ...(update.trayHintShown === true || base.trayHintShown === true ? { trayHintShown: true as const } : {}),
    ...(offeredModelUpgrades.length > 0 ? { offeredModelUpgrades } : {}),
    ...(seededToolDefaults.length > 0 ? { seededToolDefaults } : {}),
    ...(Object.keys(relayModelsBeforeOfficial).length > 0 ? { relayModelsBeforeOfficial } : {}),
    ...(windowState !== undefined ? { windowState } : {}),
  }
}

export function updateAppSettings(
  filePath: string,
  update: AppSettingsUpdate,
  hooks: AppSettingsWriteHooks = {},
  homeDirectory = os.homedir(),
  recovery: 'allow-backup' | 'require-current' = 'allow-backup',
): Promise<AppSettings> {
  // The merge base is read INSIDE the queued slot, not at call time: two
  // concurrent updates each merge against the record the previous write
  // actually produced. Reading the base before enqueueing would reintroduce
  // the stale-base race this function exists to close, just with a narrower
  // window.
  return enqueueSettingsOperation(filePath, async () => {
    const record = readSettingsRecord(filePath, homeDirectory)
    // 不能靠一次迟到的「知道了」恢复旧设置或重新开启上报。
    const merged = settingsForWrite(record, update, recovery === 'require-current' || update.problemReportingNoticeShown === true)
    await writeSettingsIfChanged(filePath, merged, hooks, record.recovery)
    return merged
  })
}

/**
 * 启动时那次「按当前格式整理一遍」。以前每次开软件都无条件重写 settings.json：
 * C 盘一满、或杀毒软件锁住这个文件，写失败就一路抛到启动兜底，软件直接打不开。
 * 现在磁盘上的内容已经是整理后的样子就不写；真要写而写不进去，由调用方决定
 * 要不要拦启动（main.ts 不拦，照常用读到的设置打开）。
 */
export function normalizeAppSettings(
  filePath: string,
  homeDirectory = os.homedir(),
): Promise<{ settings: AppSettings; written: boolean }> {
  return enqueueSettingsOperation(filePath, async () => {
    const record = readSettingsRecord(filePath, homeDirectory)
    if (record.source === 'unavailable') return { settings: runtimeSettings(record), written: false }
    const settings = settingsForWrite(record, { version: 2 })
    try {
      return { settings, written: await writeSettingsIfChanged(filePath, settings, {}, record.recovery) }
    } catch (error) {
      if (error instanceof UnavailableSettingsBackup) return { settings, written: false }
      throw error
    }
  })
}

/**
 * Serializes a single official-account preference update against the latest
 * on-disk settings. Keeping this as a dedicated queued operation avoids two
 * concurrent provider switches reading the same stale array and losing each
 * other's marker.
 */
export function setOfficialProvider(
  filePath: string,
  provider: ProviderId,
  official: boolean,
  hooks: AppSettingsWriteHooks = {},
  homeDirectory = os.homedir(),
): Promise<AppSettings> {
  return enqueueSettingsOperation(filePath, async () => {
    const record = readSettingsRecord(filePath, homeDirectory)
    const providers = new Set(record.settings.officialProviders ?? [])
    if (official) providers.add(provider)
    else providers.delete(provider)
    const merged = settingsForWrite(record, {
      version: 2,
      officialProviders: providerIds.filter((entry) => providers.has(entry)),
    })
    await performAtomicSettingsWrite(filePath, merged, hooks, record.recovery)
    return merged
  })
}

export class AppSettingsStore {
  constructor(
    private readonly filePath: string,
    private readonly homeDirectory = os.homedir(),
  ) {}

  get dataDirectory(): string { return path.dirname(this.filePath) }

  read(): AppSettings {
    return runtimeSettings(readSettingsRecord(this.filePath, this.homeDirectory))
  }

  write(settings: AppSettings, hooks: AppSettingsWriteHooks = {}): Promise<void> {
    return writeAppSettings(this.filePath, settings, hooks)
  }

  update(update: AppSettingsUpdate, hooks: AppSettingsWriteHooks = {}): Promise<AppSettings> {
    return updateAppSettings(this.filePath, update, hooks, this.homeDirectory)
  }

  setOfficialProvider(provider: ProviderId, official: boolean, hooks: AppSettingsWriteHooks = {}): Promise<AppSettings> {
    return setOfficialProvider(this.filePath, provider, official, hooks, this.homeDirectory)
  }

  normalize(): Promise<{ settings: AppSettings; written: boolean }> {
    return normalizeAppSettings(this.filePath, this.homeDirectory)
  }
}
