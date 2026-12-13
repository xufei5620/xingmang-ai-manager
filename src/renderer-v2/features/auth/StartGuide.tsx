import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { Check, Clapperboard, Copy, Download, FolderOpen, Info, KeyRound, LogIn, MessageSquare, Play, RefreshCw, Settings, Terminal, UserPlus, UserRound, Zap, type LucideIcon } from 'lucide-react'
import type { AccountSourceSwitchResult, ProviderConfigSummary, ProviderId } from '../../../../electron/ipc-contract'
import { BrandIcon, Button, Dialog, Pill, Progress, useToast } from '../../ui'
import { guideRecommendedTool, guideRecommendedToolFor, officialAccountNames, officialAccountNotes, tools as toolRegistry, type ToolDef } from '../../registry/tools'
import { FirstRunSteps } from '../tools/FirstRun'
import { dismissFirstRun, getFirstRunStorage, readFirstRunDismissals } from '../tools/first-run-dismissal'
import { chooseWorkspaceLabel } from '../tools/recent-workspaces'
import { switchAccountLabel, type ToolUpdateOffer } from '../tools/model'
import { installAccountGateLabel, installAccountGateNotice, type InstallAccountGate } from '../tools/install-gate'
import { statuses } from '../../registry/status'
import { matchNetworkFailureMessage, officialRegistryUnreachableMarker } from '../../../../electron/network-failure'
import { configLinkRefusalIn } from '../../../../electron/config-link-refusal'
import { classifyOperationError, operationTargetOf, presentOperationError, type OperationAction, type OperationActionId, type OperationErrorKey } from '../../operation-error'
import { speaksChinese, supportDetailOf, userFacingErrorMessage } from '../../business-common'
import { useLatestRequest } from '../../latest-request'
import { redactSecretPatterns } from '../../../../electron/redaction-patterns'
import { buildSupportBundle, type SupportFailure, type SupportIdentityInput } from '../app/SupportIdentity'
import { errors } from '../../registry/errors'
import type { AccountBootstrapPhase } from '../tools/account-bootstrap'
import { type GuideProgress, clearGuideLoginHandoff, clearGuideProgress, getGuideStorage, readGuideLoginHandoff, readGuideProgress, writeGuideLoginHandoff, writeGuideProgress } from './guide-progress'
import { buildGuideSetupResult, walletEmptyLead, type GuideSetupResult } from './guide-result'
import './auth.css'

export type GuideRoute = 'claude' | 'codex' | 'codexDesktop' | 'grok' | 'chat' | 'create'
/** 要装工具的那几条；「在星芒中直接提问」「生成图片和视频」什么都不装。 */
export type GuideToolRoute = Exclude<GuideRoute, 'chat' | 'create'>
export type GuideStep = 'choose' | 'prepare' | 'connect' | 'ready'
export interface GuideToolState {
  id: GuideToolRoute
  installed: boolean
  configured: boolean
  configurationConflict?: string
  source: 'account' | 'official' | 'manual' | 'unknown' | 'none'
  version?: string
  runtimeReady?: boolean
  /** 这台电脑上装它、用它都不需要 Node.js（Windows 版 Grok，第十八批 8）；缺省 = 需要。 */
  runtimeNotNeeded?: boolean
  /** 缺 Node.js 时「安装」会先把它装上（Windows 代装）；缺省 = 旧行为，先单独准备。 */
  runtimeAutoPrepare?: boolean
  detectionError?: boolean
  supported?: boolean
  installMode?: 'managed' | 'external' | 'unavailable'
  /** 来源是官方账号，但这个 CLI 里还没完成官方登录（R-G7）。 */
  officialLoginRequired?: boolean
  officialLoginUnknown?: boolean
  /** 装着的版本建议先换掉（旧了，或有已知问题）；缺省 = 不提。只是建议，不挡「下一步」。 */
  update?: ToolUpdateOffer | null
  model?: string
  workspace?: string
  /**
   * 最后一步打开时多半落在星芒刚建、还空着的项目文件夹里：「新建并打开」建的就是它，记着的那个也还空着。
   * 那句粘进去的话换成让它动手做点东西（D45）。缺省 = 不是，照旧。
   */
  freshFolder?: boolean
  /**
   * 最后一步那颗「打开」落在哪，跟首页这个工具的「打开」同一套（D46，新手流程 N2）：newFolder = 没用过、
   * 也没记过文件夹，替他新建项目文件夹打开（已知40）；lastFolder = 在首页「打开」写着的那个文件夹里开。
   * 这两种旁边再给一颗「选择其他文件夹…」。缺省 = 记录还没读到，「打开」弹选择窗口，不另给。
   */
  opensIn?: 'newFolder' | 'lastFolder'
  /**
   * 来源没确认（source 为 unknown）时，Key 到底是哪种（方案盘查 2026-09-25）：
   * otherSite = 不是当前账号所在站的 Key，在这里用不了；otherAccount = 当前账号
   * 那个站上、却认不出是当前账号的 Key，能用但用量可能算到别的账号上；changed =
   * 替当前账号写过、之后在软件之外被改动过。缺省 = 按 otherSite 处理（旧行为：拦住）。
   */
  keyState?: 'otherSite' | 'otherAccount' | 'changed'
  /**
   * 最近那一轮写账号密钥没给它写成（主路卡点 F14，装完自动写的那一轮最常见）：text 是首页横幅
   * 同一句，retry = 给不给「重新同步」（账号没开通的不给）。缺省 = 没有失败。
   */
  keySyncFailure?: { text: string; retry: boolean }
}
interface GuideProgressNotice {
  label: string
  percent?: number
  phase?: AccountBootstrapPhase | 'configured'
}

export interface StartGuideProps {
  platform: 'win' | 'mac' | 'linux'
  tools: readonly GuideToolState[]
  signedIn: boolean
  busy?: boolean
  initialProgress?: GuideProgress
  preparing?: boolean
  preparationLabel?: string
  toolBusy?: (route: GuideToolRoute) => boolean
  installJob?: (route: GuideToolRoute) => { cancellable?: boolean; cancelling?: boolean } | undefined
  onCancelInstall?: (route: GuideToolRoute) => Promise<{ cancelled: boolean; reason: string | null }>
  beforeToolAction?: (route: GuideToolRoute) => Promise<void>
  /**
   * 正在跑的那件事做到哪一步。label 是首页工具卡片上同一句；percent 缺省 = 这一段报不出百分比
   * （微软商店下载、弹授权窗口前那句），只写字、不画进度条。
   */
  progress?: { label: string; percent?: number }
  toolProgress?: (route: GuideToolRoute) => GuideProgressNotice | undefined
  onDetect: () => Promise<void>
  /** version：点名装哪个版本（「更新」到推荐版本时）；缺省 = 按名单或最新版。 */
  onInstall: (route: GuideToolRoute, version?: string) => Promise<boolean | void>
  onInstallRuntime?: () => Promise<void>
  resumeKey?: string
  onConfigure: (route: GuideToolRoute) => Promise<void>
  /**
   * 第 3 步的一键「改用 <账号名>」：主进程先备份、再写入、再自检，连不上自动恢复原样，
   * 失败时抛错。返回 null = 没切（还没登录，先去登录了）。缺省 = 旧行为，只给「打开配置」。
   */
  onSwitchAccount?: (route: GuideToolRoute) => Promise<AccountSourceSwitchResult | null>
  /**
   * 第 3 步的「重新同步」：只给这个工具把账号密钥再写一次，跟装完以后那一轮一样。返回 true = 写好了，
   * 引导替他点「下一步」。缺省 = 不给这颗按钮，写失败时只剩「前往连接」。
   */
  onBootstrapRetry?: (route: GuideToolRoute) => Promise<boolean>
  /** 按钮上的账号名；没登录为 null。 */
  accountName?: string | null
  /**
   * 失败时「联系客服」「前往充值」「前往备份迁移」「更新 Node.js」这些出口；缺省 = 只给「重试」。
   * retry 只在安装类失败时带上：换完 Node.js 要接着重装刚才那个工具。
   */
  onFailureAction?: (action: OperationActionId, retry?: () => void) => void
  /** 这台电脑能不能由本软件把 Node.js 换成新版（只有 Windows）；缺省 = 不能。 */
  canReplaceNode?: boolean
  /** 当前账号余额是 $0、也没有能用的订阅：最后一步先说这件事，「前往充值」放到最上面。缺省 = 不知道，照旧。 */
  walletEmpty?: boolean
  /**
   * 没登录、余额为 $0 时不让装（yoyo 2026-12-13「装前登录字」）：「准备工具」这一步的「安装」「更新」换成「登录后安装」
   * 「充值后更新」这类，点了去登录（登好回到这一步）或去充值。缺省 = 不拦。
   */
  installGate?: InstallAccountGate | null
  onLogin: (progress: GuideProgress) => void
  /**
   * 选了「做图、做视频」、还没登录时点「下一步」：先去登录，登好了就算走完引导、进视频剪辑页。
   * 登录以后引导会按新账号重开，「登好了接着走完」只能由调用方记着。缺省 = 调 onLogin，
   * 引导还开着、登好了就在这里走完。
   */
  onCreateLogin?: () => void
  /** 第一步给不给「做图、做视频」：当前账号用不了视频剪辑（历史账号）时不给。缺省 = 给。 */
  createAvailable?: boolean
  /** 最后一步没登录时的「注册新账号」；缺省 = 不给这颗按钮。 */
  onRegister?: (progress: GuideProgress) => void
  /**
   * chooseFolder：「选择其他文件夹…」那一下，弹选择窗口（只对命令行工具有意义）。缺省 = 跟首页那颗「打开」
   * 一样落在 opensIn 说的地方。回 false = 没打开（选文件夹时关了窗口、「暂不打开」），引导停在这一步。
   */
  onLaunch: (route: GuideRoute, chooseFolder?: boolean) => Promise<boolean | void>
  /** landing：走完以后进哪一页。「前往对话」进聊天页，「做图、做视频」进视频剪辑页，「进入首页」「打开 X」「前往充值」都先回首页。 */
  onComplete: (route: GuideRoute, landing: GuideLanding, options?: { launched?: boolean }) => void
  onBack?: () => void
  onHelp?: () => void
  /** 账号、版本、系统；给了才在红字旁出「复制给客服」（和错误框同一份内容）。 */
  support?: SupportIdentityInput
  /** 引导里的失败也记进帮助框的「最近一次出错」；缺省 = 不记。 */
  onFailure?: (failure: SupportFailure) => void
}

export type GuideLanding = 'home' | 'chat' | 'video'

/** 这条路要不要装工具、连工具：聊天和「做图、做视频」都只在星芒里用。 */
export function isGuideToolRoute(route: GuideRoute | null | undefined): route is GuideToolRoute {
  return Boolean(route) && route !== 'chat' && route !== 'create'
}

const steps: readonly { id: GuideStep; title: string }[] = [{ id: 'choose', title: '选一种开始方式' }, { id: 'prepare', title: '准备工具' }, { id: 'connect', title: '确认连接' }, { id: 'ready', title: '准备就绪' }]

/** 第一步每个选项下面那句话（v4）。Linux 上没有桌面端，Codex CLI 那句不提「和桌面端共用」。 */
function guideChoiceNote(id: ToolDef['id'], platform: StartGuideProps['platform']): string {
  if (id === 'codexDesktop') return '无需终端，安装后即可编写代码'
  if (id === 'codex') return platform === 'linux' ? '终端版' : '终端版，与桌面端共用配置'
  if (id === 'claude') return '在终端中由 AI 阅读项目、修改代码'
  return '在终端中由 Grok 阅读项目、修改代码'
}

/** 中文句子里夹工具名、账号名：英文名和汉字之间留一个空格，汉字结尾的不留（「Claude Code 还没装好」「Codex 桌面端还没装好」）。 */
function spaceAfter(name: string): string {
  return /[\u4e00-\u9fff]$/.test(name) ? name : `${name} `
}
function spaceBefore(name: string): string {
  return /^[A-Za-z0-9]/.test(name) ? ` ${name}` : name
}

/**
 * A Codex config that carries no relay key only tells us the user picked the
 * official account; the ChatGPT session itself lives in auth.json and shows up
 * as `codexAuthMode`. Treating the two as one made the guide report "已连接"
 * for someone who still has to sign in the first time they open Codex.
 * For Claude, only an explicit absence means another login is required.
 */
export function guideOfficialLoginRequired(provider: ProviderId, source: GuideToolState['source'], summary: Pick<ProviderConfigSummary, 'codexAuthMode' | 'officialLoginPresent'> | null | undefined): boolean {
  if (source !== 'official') return false
  if (provider === 'claude') return summary?.officialLoginPresent === false
  return provider === 'codex' && summary?.codexAuthMode !== 'chatgpt'
}

const installFailureKeys = new Set<string>(['toolRunning', 'installBlocked', 'downloadTimeout', 'downloadUnreachable', 'downloadSourceError', 'officialRegistryUnreachable', 'diskFull', 'certDate', 'tlsIntercepted', 'toolCertOutdatedNode', 'toolCertElevated', 'elevationDeclined', 'permission'])

/**
 * 授权窗口那句（windows-elevation.ts）后半截按账号类型写好了下一步：普通账号换管理员账号去装、公司电脑联系 IT。
 * 认出原因以后原话折在「原始信息（供客服查看）」里，客户不会点开，所以把这半截接在红字里（#1096）。
 * 主进程那句说的是错误框的「重试」，引导里这颗按钮同样叫「重试」（第 3 批按钮名统一前叫「再试一次」，那时要换字），原样接上。
 */
function elevationNextStep(key: string, message: string): string {
  if (key !== 'elevationDeclined') return ''
  const next = (/(?:已取消管理员授权|未获得管理员权限)，[^。]*。(.+)$/.exec(message)?.[1].trim() ?? '')
  return !next || /[。！？]$/.test(next) ? next : `${next}。`
}

/**
 * 装之前到 npm 官方源核对清单那一步没连上（#1057 第5b条）：开加速还是换个网络，主进程按平台写在那句的最后。
 * 认出原因以后原话折起来，客户看不到这一句，和授权那句一样接在红字里（主路卡点 F12）。
 */
function officialRegistryNextStep(key: string, message: string): string {
  if (key !== 'officialRegistryUnreachable') return ''
  const rest = message.slice(message.indexOf(officialRegistryUnreachableMarker))
  const next = /^[^。]*。(.+)$/.exec(rest)?.[1].trim() ?? ''
  return !next || /[。！？]$/.test(next) ? next : `${next}。`
}

/**
 * 网络那几类（证书日期对不上、证书被换、连不上下载源），主进程那句只说原因，下一步交给错误目录
 *（npm-failure-reasons.ts 里这几类的 nextStep 是 null）。引导以前只拿标题放进括号，再叫人点「重试」：
 * 证书被换的那种重试只会撞同一个错，目录里「换个网络（比如手机热点）」那句客户看不到（主路卡点 F12）。
 * 目录正文说的是错误框的「重试」，引导里这颗按钮同样叫「重试」；正文已经说到怎么重试、还不行怎么办，
 * 后面不再接那句通用的。
 */
const installNetworkFailureKeys = new Set<string>(['certDate', 'tlsIntercepted', 'downloadUnreachable'])

function installNetworkNextStep(key: OperationErrorKey): string {
  return installNetworkFailureKeys.has(key) ? errors[key].body : ''
}

/**
 * 引导红字的三样东西，和错误框一个规矩（#670）：上屏那句、认出来的原因（认不出为空）、
 * 给客服看的原话（脱路径、打码，和上屏那句一样时不留）。
 */
export interface GuideFailure {
  message: string
  reason?: string
  detail?: string
}

const unrecognized = '（未能识别问题类型，原始信息如下）'

/** 认不出原因时往哪儿指：有「复制给客服」就让他复制，没有才说「需要帮助」。 */
function guideFailureTail(unknown: boolean, copyable: boolean): string {
  return unknown && copyable ? '请点击「重试」；如仍失败，请点击「复制给客服」并发送给客服。' : '请点击「重试」；如仍失败，请点击「需要帮助」。'
}

function guideDetail(error: unknown, shown: string): string | undefined {
  const raw = supportDetailOf(error)
  return raw && raw !== shown ? raw : undefined
}

/**
 * 「安装」把运行环境和工具串成一次之后，失败得说清是哪一段没装上，再给一个
 * 能点的出口；authErrorMessage 是为登录写的，会把下载超时说成「连接星芒服务器
 * 超时」、再补一句「输入已保留」，放在这里全是错的。认不出原因时原话不再丢掉
 * （第二十一批 1）：红字说一句「原话在下面」，原话折在下面给客服看。
 */
export function guideInstallFailure(error: unknown, name: string, canReplaceNode = false, copyable = false): GuideFailure {
  const message = error instanceof Error ? error.message : typeof error === 'string' ? error : ''
  const key = classifyOperationError(message)
  // 这一类重试只会撞同一个错，出路是换 Node.js（第十九批 1）；换完引导接着装。
  if (key === 'toolCertOutdatedNode' && canReplaceNode) {
    const shown = `${name} 安装失败：本机 Node.js 版本过旧，无法识别企业证书。请点击「更新 Node.js」，更新后将自动继续安装。`
    return { message: shown, reason: errors[key].title, detail: guideDetail(error, shown) }
  }
  // 安装走的是下载源，「超时」只能说网络连不上，不能指向星芒服务器（目录里那条的标题
  // 现在也是这么写的，这里单写一份，目录再改也不跟着走）；账号、计费那几类在安装里不会出现，也不借。
  const reason = key === 'timeout' ? '网络连接失败' : installFailureKeys.has(key) ? errors[key].title : undefined
  const detail = guideDetail(error, '')
  const why = reason ? `（${reason}）` : detail ? unrecognized : ''
  const what = /运行环境安装失败/.test(message) ? `运行环境安装失败${why}，${name} 尚未开始安装` : `${name} 安装失败${why}`
  const tail = installNetworkNextStep(key) || guideFailureTail(!reason && Boolean(detail), copyable)
  return { message: `${what}。${elevationNextStep(key, message)}${officialRegistryNextStep(key, message)}${tail}`, reason, detail }
}

/**
 * 引导里除「安装」以外的几步（准备环境、检测、确认连接、打开工具）
 * 失败时的说法（全面检测 Q8）。这几步都不是登录，以前借 authErrorMessage 翻译，
 * 于是「Node.js 下载超时」成了「连接星芒服务器超时」，主进程写好的中文原因
 * （「请先确认账号连接，再打开工具。」）被换成「输入已保留，请稍后重试」。
 * 现在按统一的操作失败分类说出是哪一类；分不出类的中文原话本身就是给人看的，
 * 原样留着（先脱路径再打码，I13）；分不出类的英文原文不再丢，折在红字下面。
 */
export function guideStepFailure(error: unknown, action: string, copyable = false): GuideFailure {
  const message = userFacingErrorMessage(error)
  // 主进程已经按受限网络的几种情形写好了中文（DNS、证书被替换、门户认证没做完），原样上屏。
  const network = matchNetworkFailureMessage(message)
  if (network) return { message: network, reason: network, detail: guideDetail(error, network) }
  // 「改用当前账号」写的是工具的配置文件，没权限时不叫人去查安装目录（已知29）。
  const key = classifyOperationError(message, operationTargetOf(action))
  // 这几步多半连的是下载源或本机，「超时」只能说网络连不上，不能指向星芒服务器
  //（同上，不借目录里那条的标题）。
  if (key === 'timeout') return { message: `${action}失败：网络连接失败。请检查网络后点击「重试」。`, reason: '网络连接失败', detail: guideDetail(error, '') }
  // 目录里那句叫人点错误框的「重试」「联系客服」，引导里这两颗按钮叫「重试」「复制给客服」。
  if (key === 'configPermission') {
    const title = errors[key].title
    const tail = copyable ? '如仍失败，请点击「复制给客服」并发送给客服。' : '如仍失败，请点击「需要帮助」。'
    return { message: `${action}失败：${title}。通常是安全软件拦截或文件被其他程序占用。请关闭正在使用该工具的窗口后点击「重试」，${tail}`, reason: title, detail: guideDetail(error, '') }
  }
  // 配置文件是个链接（#1100 第2条）：是哪个文件、换成什么，只有主进程那句里有。目录正文叫人看「下面这句话」，
  // 引导里原话折在「原始信息（供客服查看）」里，所以把那一句取出来放上红字，外面包的「改用当前账号未完成：」不重复。
  const linked = key === 'configLink' ? configLinkRefusalIn(message) : null
  if (linked) {
    const tail = copyable ? '如需协助，请点击「复制给客服」并发送给客服。' : '如需协助，请点击「需要帮助」。'
    return { message: `${action}失败：${linked}${tail}`, reason: errors.configLink.title, detail: guideDetail(error, linked) }
  }
  if (key !== 'unknown') {
    const { title, body } = errors[key]
    return { message: `${action}失败：${title}。${body ? body.replace(/。?$/, '。') : ''}`, reason: title, detail: guideDetail(error, '') }
  }
  // 脱完路径的占位词「本机路径」本身是汉字，带路径的英文不能因为它就算成中文（第三十批 A）。
  if (speaksChinese(message)) return { message: redactSecretPatterns(message) }
  const detail = guideDetail(error, '')
  return { message: `${action}失败${detail ? unrecognized : ''}。${guideFailureTail(Boolean(detail), copyable)}`, detail }
}

/** 「复制给客服」里「做什么」那一行：说清是引导里的哪一步、哪个工具。 */
export function guideSupportAction(action: string, name: string): string {
  if (action === '安装工具') return `新手引导 · 安装 ${name}`
  if (action === '更新工具') return `新手引导 · 更新 ${name}`
  if (action === '打开工具') return `新手引导 · 打开 ${name}`
  if (action === '改用当前账号') return `新手引导 · ${name} 改用当前账号`
  return `新手引导 · ${action}`
}

/** 「改用」失败时在「重试」之外给的出口；重试已经有自己的按钮，这里不再给。 */
export function guideFailureExits(reason: unknown): OperationAction[] {
  return presentOperationError(userFacingErrorMessage(reason))?.actions.filter((action) => action.id !== 'retry' && action.id !== 'copyPath') ?? []
}

/** 引导里会装东西的几步：失败时和错误框一样给出口，不只「重试」（第十九批 1）。 */
const guideInstallActions = new Set(['安装工具', '更新工具', '准备环境'])

/**
 * 安装类失败的出口：和错误框（operationErrorActions）同一张表。「更新 Node.js」
 * 只有 Windows 换得了，换不了时重试只会撞同一个错，改给「联系客服」；分不出类的
 * 也至少给「联系客服」，别让人只剩「重试」。
 */
export function guideInstallExits(reason: unknown, canReplaceNode = false): OperationAction[] {
  const all = guideFailureExits(reason)
  const exits = all.filter((action) => canReplaceNode || action.id !== 'replaceNode')
  if (exits.length && exits.length === all.length) return exits
  return exits.some((action) => action.id === 'support') ? exits : [...exits, { id: 'support', label: '联系客服' }]
}

/**
 * 引导第一步默认选中哪一项（第十一批候选 1）。上次停在半路的按上次的来；新来的
 * 直接给推荐项，新手一路「下一步」就能走完。推荐项按平台给（guideRecommendedToolFor，
 * Linux 是 Codex CLI），在当前平台上看不到时不替他选。
 */
export function defaultGuideRoute(restored: GuideRoute | null | undefined, visible: readonly string[], recommended: GuideRoute = guideRecommendedTool): GuideRoute | null {
  if (restored) return restored
  return visible.includes(recommended) ? recommended : null
}

/**
 * 「确认连接」这一步只对需要人看一眼的情况停下来（第十一批候选 3）。装完工具后
 * 账号 Key 已经自动写好、检测也确认连上了，这一步就是纯过场，直接跳到最后一步。
 * 已有第三方配置、官方账号（要看它自己的限制和登录状态）、手动填的密钥都照旧停下；
 * 聊天路线不在这里改。
 */
export function guideCanSkipConnect(route: GuideRoute | null, state: GuideToolState | undefined, signedIn: boolean): boolean {
  if (!isGuideToolRoute(route) || !state || state.source !== 'account') return false
  const readiness = resolveGuideReadiness(route, state, signedIn)
  return readiness.prepared && readiness.connected
}

/** 这一步要不要看 Node.js：桌面端与不需要它的命令行工具都不看。 */
function guideNeedsNodeRuntime(route: GuideRoute | null, state: GuideToolState | undefined): boolean {
  return route !== 'codexDesktop' && state?.runtimeNotNeeded !== true
}

/**
 * 「准备工具」那一行右边的徽标。点了「安装」「更新」以后跟首页工具卡片一个说法（registry/status.ts 的
 * 「安装中」「更新中」）：原来停在「未安装」「可更新」上、只把按钮变灰，客户看不出已经在装（yoyo 2026-12-02 真机）。
 */
export function guideToolStatus(installed: boolean, update: Pick<ToolUpdateOffer, 'knownIssue'> | null, activity: 'install' | 'update' | null): { label: string; tone: 'ok' | 'warn' | 'accent' } {
  if (activity === 'install') return { label: statuses.tool.installing[0], tone: statuses.tool.installing[1] }
  if (activity === 'update') return { label: statuses.tool.updating[0], tone: statuses.tool.updating[1] }
  if (!installed) return { label: '未安装', tone: 'warn' }
  if (update) return { label: update.knownIssue ? '有已知问题' : '可更新', tone: 'warn' }
  return { label: '已安装', tone: 'ok' }
}
export function resolveGuideReadiness(route: GuideRoute | null, state: GuideToolState | undefined, signedIn: boolean) {
  if (!route) return { prepared: false, connected: false }
  if (!isGuideToolRoute(route)) return { prepared: true, connected: signedIn }
  return { prepared: Boolean(state && state.installed && !state.detectionError && state.supported !== false && state.installMode !== 'unavailable' && (!guideNeedsNodeRuntime(route, state) || state.runtimeReady === true)), connected: Boolean(state && !state.configurationConflict && !state.detectionError && (signedIn || state.source !== 'account') && state.source !== 'none' && !state.officialLoginRequired && !state.officialLoginUnknown
    // 来源没确认的只放行 Key 就在当前账号那个站上、确实能用的两种；别的站的 Key 在这里用不了。
    && (state.source !== 'unknown' || state.keyState === 'otherAccount' || state.keyState === 'changed')
    && (state.configured || state.source === 'official')) }
}

// v4：引导是叠在欢迎页或主界面上面的弹窗（640 宽），不再整页换掉它们。
export function StartGuide(props: StartGuideProps) {
  return <ScopedStartGuide key={`${props.resumeKey ?? 'volatile'}:${props.platform}`} {...props} />
}

/**
 * 很多客户是客服远程装好的，走完引导也没人告诉他钱从哪来、没钱了去哪充。
 * onRecharge 只在最后一步、而且花的确实是当前账号的余额时才给。
 *
 * collapse：最后一步一切正常时（allClear）收成一行，只留装好的版本、用的账号和费用（D46，新手流程 N5）；
 * 有一行要人看一眼就整张摊开。第 3 步那张不收。
 */
function GuideResultCard({ result, collapse = false }: { result: GuideSetupResult; collapse?: boolean }) {
  if (collapse && result.allClear) return <section className="auth-guide-result auth-guide-result-line" aria-label="安装与连接结果" data-testid="guide-result" data-collapsed="true">
    <Pill tone={result.install.tone} testId="guide-result-install">{result.install.value}</Pill>
    <Pill tone={result.connection.tone} testId="guide-result-connection">{result.connection.value}</Pill>
    <p className="auth-guide-result-billing" data-testid="guide-result-billing">费用：{result.billing}</p>
  </section>
  return <section className="auth-guide-result" aria-label="安装与连接结果" data-testid="guide-result">
    {([
      ['install', '安装情况', result.install],
      ['connection', '用的账号', result.connection],
      ['next', '下一步', result.next],
    ] as const).map(([id, label, row]) => <div className="auth-guide-result-row" key={id} data-testid={`guide-result-${id}`}>
      <strong>{label}</strong><div><Pill tone={row.tone}>{row.value}</Pill><p>{row.detail}</p></div>
    </div>)}
    <p className="auth-guide-result-billing" data-testid="guide-result-billing">费用：{result.billing}</p>
  </section>
}

/** 「准备工具」装机时的 4 阶段可视化节点状态。 */
export interface GuideInstallPhase {
  id: 'env' | 'install' | 'key' | 'verify'
  label: string
  status: 'done' | 'active' | 'pending'
}

/**
 * 百分比只属于当前下载。安装回执才能进入连接阶段，旧配置和“正在复核”都不能证明写入成功。
 */
export function resolveGuideInstallPhases(input: {
  label?: string
  percent?: number
  runtimeReady?: boolean
  runtimeNotNeeded?: boolean
  installed?: boolean
  configured?: boolean
  signedIn?: boolean
  phase?: GuideProgressNotice['phase']
  activity: 'install' | 'update' | 'runtime' | null
}): GuideInstallPhase[] {
  const text = input.label ?? ''
  const runtime = input.activity === 'runtime' || /运行环境|Node\.js|准备环境/.test(text)
  const connecting = input.signedIn !== false && !/失败|取消|下载/.test(text)
    && (input.phase || /正在写入.*密钥|正在同步账号密钥|正在验通连接/.test(text))
  // configured 仅来自这一轮写入后的配置回读，不代表已经通过联网测试。
  const activeIndex = runtime ? 0 : !connecting ? 1 : input.phase === 'configured' ? 3 : 2
  const connectionLabel = input.signedIn === false ? '登录后连接账号'
    : input.phase === 'verifying' ? '复核账号配置'
      : input.phase === 'inspecting' || input.phase === 'syncing' ? '核对连接方式' : '写入当前账号密钥'

  const definitions: ReadonlyArray<{ id: GuideInstallPhase['id']; label: string }> = [
    { id: 'env', label: '检查运行环境' },
    { id: 'install', label: input.activity === 'update' ? '下载并更新工具' : '下载并安装工具' },
    { id: 'key', label: connectionLabel },
    { id: 'verify', label: '刷新工具状态' },
  ]
  return definitions.map((item, index) => ({
    ...item,
    status: index < activeIndex ? 'done' : index === activeIndex ? 'active' : 'pending',
  }))
}

/** 装机进行中的 4 阶段可视化步进卡：顶部环形进度 + 银金扫光当前态 + 4 节点绿勾/脉冲步进。 */
function GuideInstallStepper({
  name,
  phases,
  progress,
  pending,
}: {
  name: string
  phases: readonly GuideInstallPhase[]
  progress?: { label: string; percent?: number }
  pending: string
}) {
  const panel = useRef<HTMLElement>(null)
  // 矮窗口下进度会落在固定页脚之后。只在进度区出现时滚动，不随每个百分比抢滚动位置。
  useLayoutEffect(() => { panel.current?.scrollIntoView({ block: 'nearest', behavior: 'instant' }) }, [])
  const activePhase = phases.find((item) => item.status === 'active') ?? phases[phases.length - 1]
  const hasPercent = typeof progress?.percent === 'number' && Number.isFinite(progress.percent)
  const percent = hasPercent ? Math.max(0, Math.min(100, Math.round(progress.percent!))) : null
  const radius = 17
  const circumference = 2 * Math.PI * radius
  const dashOffset = percent !== null ? circumference * (1 - percent / 100) : circumference * 0.72
  return (
    <section ref={panel} className="auth-install-stepper" aria-label="安装进度阶段" data-testid="guide-install-stepper">
      <div className="auth-install-stepper-head">
        <div className={`auth-install-ring${percent === null ? ' is-indeterminate' : ''}`} aria-hidden="true">
          <svg viewBox="0 0 42 42">
            <circle className="auth-install-ring-track" cx="21" cy="21" r={radius} />
            <circle
              className="auth-install-ring-fill"
              cx="21"
              cy="21"
              r={radius}
              strokeDasharray={circumference}
              strokeDashoffset={dashOffset}
            />
          </svg>
          <span className="auth-install-ring-value">{percent !== null ? `${percent}%` : `${Math.min(phases.findIndex((p) => p.status === 'active') + 1, 4)}/4`}</span>
        </div>
        <div className="auth-install-stepper-copy">
          <strong className="auth-install-stepper-title">{activePhase.label}</strong>
          <span className="auth-install-stepper-sub">正在准备 {name}，安装后请确认连接方式</span>
        </div>
      </div>
      <ol className="auth-install-phases">
        {phases.map((phase, index) => (
          <li key={phase.id} className={`auth-install-phase is-${phase.status}`} data-phase={phase.id} data-status={phase.status}>
            <span className="auth-install-phase-dot" aria-hidden="true">
              {phase.status === 'done' ? <Check size={12} strokeWidth={2.6} /> : <span>{index + 1}</span>}
            </span>
            <span className="auth-install-phase-label">{phase.label}</span>
          </li>
        ))}
      </ol>
      {progress ? (
        hasPercent ? (
          <Progress value={progress.percent!} label={progress.label} testId="guide-progress" />
        ) : (
          <p className="auth-hint auth-install-stage-detail" role="status" data-testid="guide-progress-text">{progress.label}</p>
        )
      ) : pending ? (
        <p className="auth-hint auth-install-stage-detail" role="status">正在{pending}，请稍候</p>
      ) : null}
    </section>
  )
}

/** v4 引导里「图标 + 标题 + 一句说明」那种卡：ok 是已经办好（绿底），off 是还差一步（灰底）。 */
function GuideStateCard({ tone, icon: Icon, title, children }: { tone: 'ok' | 'off'; icon: LucideIcon; title: string; children: ReactNode }) {
  return <div className="auth-guide-state" data-tone={tone}><Icon size={18} aria-hidden="true" /><div><strong>{title}</strong><span>{children}</span></div></div>
}

/** 复制成功只弹一句短提示并在按钮原地呈现 1.5s 已复制反馈；写不进剪贴板时提示留在框里。 */
function GuideFirstTaskPrompt({ prompt, copiedNotice, disabled }: { prompt: string; copiedNotice: string; disabled: boolean }) {
  const [failed, setFailed] = useState(false)
  const [copied, setCopied] = useState(false)
  const timerRef = useRef<number | null>(null)
  const toast = useToast()
  const active = useRef(false)
  useEffect(() => {
    active.current = true
    return () => {
      active.current = false
      if (timerRef.current !== null) window.clearTimeout(timerRef.current)
    }
  }, [])
  function copyPrompt() {
    if (!navigator.clipboard?.writeText) { setFailed(true); return }
    void navigator.clipboard.writeText(prompt).then(
      () => {
        if (!active.current) return
        setFailed(false)
        setCopied(true)
        if (timerRef.current !== null) window.clearTimeout(timerRef.current)
        timerRef.current = window.setTimeout(() => {
          if (active.current) setCopied(false)
        }, 1_500)
        toast.show(copiedNotice, 'ok')
      },
      () => { if (active.current) setFailed(true) },
    )
  }
  return <div className="auth-guide-first-task" data-testid="guide-first-task">
    <span className="auth-guide-first-task-label">发送第一条消息</span>
    <p><code data-testid="guide-first-task-prompt">{prompt}</code></p>
    <Button size="xs" variant="ghost" icon={copied ? Check : Copy} disabled={disabled} onClick={copyPrompt} testId="guide-first-task-copy">{copied ? <span data-copied="true">已复制</span> : '复制'}</Button>
    {failed && <p className="auth-guide-first-task-note" role="status" data-testid="guide-first-task-copy-status">复制失败，请手动选中上方内容复制</p>}
  </div>
}

function ScopedStartGuide({ platform, tools, signedIn, busy = false, initialProgress, preparing, preparationLabel, toolBusy, installJob, onCancelInstall, beforeToolAction, toolProgress, progress: fallbackProgress, onDetect, onInstall, onInstallRuntime, resumeKey, onConfigure, onSwitchAccount, onBootstrapRetry, accountName = null, onFailureAction, canReplaceNode = false, walletEmpty = false, installGate = null, onLogin, onCreateLogin, createAvailable = true, onRegister, onLaunch, onComplete, onBack, onHelp, support, onFailure }: StartGuideProps) {
  // 「登录后安装」那一下记着走到哪了：登好以后引导按新账号重开，没走过的接着回到「准备工具」这一步。
  const [restored] = useState(() => initialProgress ?? readGuideProgress(getGuideStorage(), resumeKey, platform) ?? (signedIn ? readGuideLoginHandoff(getGuideStorage(), platform) : null))
  const recommended = guideRecommendedToolFor(platform, tools.find((entry) => entry.id === guideRecommendedTool))
  const options = toolRegistry.filter((item) => !item.hidden?.(platform)).sort((a, b) => Number(b.id === recommended) - Number(a.id === recommended) || a.shortcutIndex - b.shortcutIndex)
  // 平台能力可能后到。只调整默认推荐，保留用户选择和登录前进度。
  const [selection, setRoute] = useState(restored?.route)
  const route = defaultGuideRoute(selection, options.map((item) => item.id), recommended)
  const [step, setStep] = useState<GuideStep>(restored?.step ?? 'choose')
  const [pending, setPending] = useState('')
  const [error, setError] = useState('')
  // 上一次失败的那一步，留着给「重试」原样再跑一遍；以前只有「安装」有这颗按钮。
  const [failed, setFailed] = useState<{ action: string; work: () => Promise<void> } | null>(null)
  // 「改用」失败时除了「重试」还要给的出口（没开通找客服、余额不足去充值、恢复失败去备份迁移）。
  const [failureExits, setFailureExits] = useState<OperationAction[]>([])
  // 这次失败交给客服的那份（原因、原话、哪一步）；复制的是出错那一刻的内容。
  const [failureNote, setFailureNote] = useState<SupportFailure | null>(null)
  const [supportCopy, setSupportCopy] = useState<{ state: 'ok' | 'failed'; text: string } | null>(null)
  // 这一轮引导里改用过的是哪个工具、结果如何：第 4 步据此说「已改用」还是「没能确认能用」。
  const [switched, setSwitched] = useState<{ route: GuideRoute; result: AccountSourceSwitchResult } | null>(null)
  // 改用、重新同步成功后替用户点「下一步」。跨登录只恢复步骤，必须对新账号和最新来源再确认。
  const advanceAfterSwitch = useRef<GuideRoute | null>(null)
  // 「做图、做视频」点「下一步」时还没登录：先去登录，登好了（引导还开着的话）就在这里走完。
  const createAfterLogin = useRef(false)
  const [storageWarning, setStorageWarning] = useState('')
  const lock = useRef(false)
  // 在「准备工具」这一步点「安装」成功后记下路线；等检测结果跟上来、工具确实
  // 装好了，就替用户点那一下「下一步」。
  const advanceAfterInstall = useRef<GuideRoute | null>(null)
  const owner = useLatestRequest()
  const heading = useRef<HTMLHeadingElement>(null)
  const failureMessage = useRef<HTMLParagraphElement>(null)
  useLayoutEffect(() => {
    if (error) failureMessage.current?.scrollIntoView({ block: 'start', behavior: 'instant' })
  }, [error])
  useEffect(() => () => { lock.current = false }, [])
  useEffect(() => { heading.current?.focus() }, [step])
  useEffect(() => { if (!initialProgress && !preparing && restored && isGuideToolRoute(restored.route) && restored.step !== 'choose') void run('检测工具', onDetect) }, [])
  useEffect(() => { if (signedIn) clearGuideLoginHandoff(getGuideStorage()) }, [])
  const tool = tools.find((item) => item.id === route)
  const definition = toolRegistry.find((item) => item.id === route)
  const name = route === 'chat' ? '星芒聊天' : definition?.name ?? ''
  const readiness = resolveGuideReadiness(route, tool, signedIn)
  // 游客能查看已装工具、进首页，但不能拿上次登录留下的配置直接打开。
  const guestPreview = !signedIn && tool?.source === 'account' && tool.configured && readiness.prepared
  const skipConnect = guestPreview || guideCanSkipConnect(route, tool, signedIn)
  // 工具还没装、缺的运行环境又都能代装时，这一步只剩一颗「安装」：它会先把
  // 环境装上再装工具。工具已经装了却缺环境（比如 Node 版本太旧）时没有「安装」
  // 可点，运行环境那一行照旧给自己的按钮，不然用户会卡在这一步。
  // 装着的版本旧了（或有已知问题）只是一句建议加一颗按钮，「下一步」照常能点（Q50）。
  // 只在工具和运行环境都齐了时才提：没齐的时候先要做的是把它们准备好。
  const update = readiness.prepared && tool?.update ? tool.update : null
  const updateLabel = update?.newer === false ? '切换到推荐版本' : '更新'
  // 拦着的是「安装」还是「更新」：工具没装、能一键装的拦「安装」；装着、建议更新的拦「更新」（「切换到推荐版本」点了照样拦，只是不换字）。
  const gatedInstall = Boolean(installGate && tool && !tool.detectionError && !tool.installed && tool.supported !== false && tool.installMode !== 'unavailable' && tool.installMode !== 'external')
  const gatedUpdate = Boolean(installGate && tool && !tool.detectionError && update && !update.manualHint && updateLabel === '更新')
  const oneButton = Boolean(tool && !tool.installed && route !== 'codexDesktop' && (!guideNeedsNodeRuntime(route, tool) || tool.runtimeReady || tool.runtimeAutoPrepare))
  // Node.js 由本软件准备的平台，运行环境那几句说「自动」「一键」，别把人支到软件外面去。
  // Mac、Linux 按能力判断（Mac 第十六批 2 起、Linux 版拆分 ② 起由本软件准备）。Mac 以前照旧写
  // 「在应用外安装」、按钮叫「安装指南」，点下去其实是星芒自己去下（已知9）。
  const runtimeByApp = platform === 'win' || tools.some((entry) => entry.runtimeAutoPrepare === true)
  const readyTitle = guestPreview ? '确认账号' : '准备就绪'
  const currentStep = steps.findIndex((item) => item.id === step)
  // 检测可离开。写入、安装和打开仍持有向导锁，外部任务只挡相应工具的操作。
  const navigationLocked = busy || Boolean(pending && pending !== '检测工具')
  const waiting = isGuideToolRoute(route) && Boolean(preparing || toolBusy?.(route))
  const locked = busy || waiting || Boolean(pending)
  const saveProgress = (chosen: GuideRoute, currentStep: GuideStep) => {
    if (!writeGuideProgress(getGuideStorage(), resumeKey, { route: chosen, step: currentStep })) setStorageWarning('引导进度保存失败，当前步骤可继续')
    else setStorageWarning('')
  }
  const choose = (chosen: GuideRoute) => { if (navigationLocked) return; createAfterLogin.current = false; setRoute(chosen); setSwitched(null); setError(''); setFailed(null); saveProgress(chosen, 'choose') }
  const install = () => {
    if (!isGuideToolRoute(route)) return
    const chosen = route
    const ticket = owner.capture()
    void run('安装工具', async () => { const installed = await onInstall(chosen); if (installed !== false && ticket()) advanceAfterInstall.current = chosen })
  }
  // 更新不接「装好后替他点下一步」：工具本来就装好了，更新被取消时版本没变，
  // 跟着往下走会让人以为已经更完。
  const updateTool = () => {
    if (!isGuideToolRoute(route) || !update || update.manualHint) return
    const chosen = route
    const version = update.version ?? undefined
    void run('更新工具', async () => { await onInstall(chosen, version) })
  }
  useEffect(() => {
    if (!advanceAfterInstall.current) return
    if (step !== 'prepare' || route !== advanceAfterInstall.current) { advanceAfterInstall.current = null; return }
    if (locked || !readiness.prepared) return
    advanceAfterInstall.current = null
    setError(''); setFailed(null)
    move(skipConnect ? 'ready' : 'connect')
  }, [step, route, locked, readiness.prepared, skipConnect])
  useEffect(() => {
    if (!advanceAfterSwitch.current) return
    if (step !== 'connect' || route !== advanceAfterSwitch.current) { advanceAfterSwitch.current = null; return }
    if (locked || !readiness.prepared || !readiness.connected) return
    advanceAfterSwitch.current = null
    move('ready')
  }, [step, route, locked, readiness.prepared, readiness.connected])
  const requestLogin = () => { if (route) onLogin({ route, step }) }
  const move = (nextStep: GuideStep) => { setStep(nextStep); if (route) saveProgress(route, nextStep) }
  const complete = (chosen: GuideRoute, landing: GuideLanding, options?: { launched?: boolean }) => {
    clearGuideProgress(getGuideStorage(), resumeKey)
    // 在引导完成页已经展示过该工具的首条使用提示，回到首页不再重复弹「运行第一条命令」造成双重引导压迫感。
    if (step === 'ready' && isGuideToolRoute(chosen) && readiness.prepared && readiness.connected) {
      const storage = getFirstRunStorage()
      dismissFirstRun(storage, readFirstRunDismissals(storage), chosen)
    }
    onComplete(chosen, landing, options)
  }
  // 去充值就算走完引导：否则下次登录引导又从头弹出来，客户以为刚才没弄好。
  const recharge = (chosen: GuideRoute) => { if (locked) return; complete(chosen, 'home'); onFailureAction?.('recharge') }
  // 「登录后安装」「充值后安装」：去登录的记下这一步，登好回来接着装；去充值的不算走完引导，充好回来还停在这一步。
  const stopAtInstallGate = (gate: InstallAccountGate) => {
    if (locked || !isGuideToolRoute(route)) return
    if (gate === 'login') {
      writeGuideLoginHandoff(getGuideStorage(), { route, step: 'prepare' })
      onLogin({ route, step: 'prepare' })
      return
    }
    onFailureAction?.('recharge')
  }
  const run = async (action: string, work: () => Promise<void>) => {
    if (lock.current || busy || (waiting && action !== '检测工具')) return
    const ticket = owner.capture()
    lock.current = true; setPending(action); setError(''); setFailed(null); setFailureExits([]); setFailureNote(null); setSupportCopy(null)
    let started = false
    try {
      if (action !== '检测工具' && isGuideToolRoute(route) && beforeToolAction) await beforeToolAction(route)
      if (!ticket()) return
      started = true
      await work()
    }
    catch (reason) {
      if (!ticket()) return
      const failure = action === '安装工具' ? guideInstallFailure(reason, name, canReplaceNode, Boolean(support)) : guideStepFailure(reason, action, Boolean(support))
      const note: SupportFailure = { at: new Date(), action: guideSupportAction(action, name), message: failure.message, reason: failure.reason, detail: failure.detail }
      setError(failure.message)
      setFailureNote(note)
      onFailure?.(note)
      // 复核未通过时原回调持有旧配置，不能让「重试」绕过重新选择。
      if (started) setFailed({ action, work })
      if (action === '改用当前账号' && onFailureAction) setFailureExits(guideFailureExits(reason))
      else if (guideInstallActions.has(action) && onFailureAction) setFailureExits(guideInstallExits(reason, canReplaceNode))
    }
    finally { if (ticket()) { lock.current = false; setPending('') } }
  }
  const copySupport = () => {
    if (!support || !failureNote) return
    const text = buildSupportBundle(support, failureNote)
    const ticket = owner.capture()
    // 剪贴板写不进时把同一份摆出来让他自己选中，和错误框一个处理。
    if (!navigator.clipboard?.writeText) { setSupportCopy({ state: 'failed', text }); return }
    void navigator.clipboard.writeText(text).then(
      () => { if (ticket()) setSupportCopy({ state: 'ok', text }) },
      () => { if (ticket()) setSupportCopy({ state: 'failed', text }) },
    )
  }
  const switchAccount = () => {
    if (!isGuideToolRoute(route) || !onSwitchAccount || locked) return
    const chosen = route
    if (!signedIn) { requestLogin(); return }
    const ticket = owner.capture()
    void run('改用当前账号', async () => {
      const result = await onSwitchAccount(chosen)
      if (!result || !ticket()) return
      setSwitched({ route: chosen, result })
      advanceAfterSwitch.current = chosen
    })
  }
  // 跟「先在星芒里聊天」一样什么都不装：登录了就算走完，进视频剪辑页（画布在左边栏它上面那一行）。
  const startCreate = () => {
    if (signedIn) { complete('create', 'video'); return }
    if (onCreateLogin) { onCreateLogin(); return }
    createAfterLogin.current = true
    requestLogin()
  }
  useEffect(() => {
    if (!createAfterLogin.current || !signedIn || locked) return
    createAfterLogin.current = false
    if (step === 'choose' && route === 'create') complete('create', 'video')
  }, [signedIn, locked, step, route])
  const retryKeySync = () => {
    if (!isGuideToolRoute(route) || !onBootstrapRetry || locked) return
    const chosen = route
    const ticket = owner.capture()
    // 算在「确认连接」这一步里：等的时候、万一出错时说的都是这一步现成的话。
    void run('确认连接', async () => { if (await onBootstrapRetry(chosen) && ticket()) advanceAfterSwitch.current = chosen })
  }
  const next = () => {
    if (navigationLocked || !route || (step === 'connect' && locked)) return
    if (step === 'choose' && route === 'create') { startCreate(); return }
    if (step === 'choose') { setRoute(route); move('prepare'); if (!waiting && isGuideToolRoute(route)) void run('检测工具', onDetect) }
    else if (step === 'prepare' && readiness.prepared) move(!locked && skipConnect ? 'ready' : 'connect')
    else if (step === 'connect' && readiness.prepared && (readiness.connected || guestPreview)) move('ready')
    setError(''); setFailed(null)
  }
  const launch = (chooseFolder = false) => {
    if (!route || !readiness.prepared || !readiness.connected) return
    const chosen = route
    void run('打开工具', async () => {
      const ticket = owner.capture()
      const launched = await onLaunch(chosen, chooseFolder)
      if (launched !== false && ticket()) complete(chosen, chosen === 'chat' ? 'chat' : 'home', chosen === 'chat' ? undefined : { launched: true })
    })
  }
  // Codex 桌面端自己管工作区，只有命令行工具打开时要选文件夹。
  const opensFolder = isGuideToolRoute(route) && route !== 'codexDesktop'
  // 「打开」不弹选择窗口的时候（替他新建、或在上次的文件夹里开），旁边给一颗「选择其他文件夹…」，跟首页一样（D46）。
  const offerOtherFolder = opensFolder && tool?.opensIn !== undefined
  // 保留着官方来源的工具,在这一步也要看到它自己的限制(registry/tools.ts 的
  // officialAccountNotes),否则用户会拿着一份用不了的连接走完引导。
  const officialNote = isGuideToolRoute(route) && tool?.source === 'official' ? officialAccountNotes[route === 'codexDesktop' ? 'codex' : route] : null
  const officialName = isGuideToolRoute(route) ? officialAccountNames[route === 'codexDesktop' ? 'codex' : route] ?? '官方账号' : '官方账号'
  const switchLabel = switchAccountLabel(accountName)
  // 来源没确认时按 Key 的归属分三种说法；没接「改用」的调用方仍走旧的「打开配置」那条路。
  const conflict = tool?.configurationConflict
  const foreign = !conflict && tool?.source === 'unknown' && onSwitchAccount ? tool.keyState ?? 'otherSite' : null
  const codexShared = route === 'codex' || route === 'codexDesktop' ? 'Codex CLI 与 Codex 桌面端共用此设置，将同步修改。' : ''
  const foreignLead = { otherSite: `${name} 现在用的不是当前账号的密钥。`, otherAccount: `${name} 当前使用的密钥可能不属于当前账号。`, changed: `${name} 的配置在软件之外被改动过。` }
  const switchButton = signedIn ? switchLabel : '登录后改用我的账号'
  // 装完自动写密钥没写成（主路卡点 F14）：先说首页那句，主按钮是「重新同步」，不叫客户自己去选来源、密钥和模型。
  // 别处的 Key 是被跳过、不是没写成，照旧走「改用」那条路。
  const keySyncFailure = isGuideToolRoute(route) && signedIn && !foreign && !readiness.connected ? tool?.keySyncFailure ?? null : null
  const offerKeySync = Boolean(keySyncFailure?.retry && onBootstrapRetry)
  const foreignCallout = { otherSite: `点击「${switchButton}」继续。修改前将自动备份当前设置。`, otherAccount: `用量可能计入其他账号。点击「${switchButton}」切换为当前账号，修改前将自动备份。`, changed: `如需恢复为当前账号的设置，请点击「${switchButton}」，修改前将自动备份。` }
  // 官方账号本来就能用，「改用」只是旁边一颗次要按钮；没登录时不给，免得点了先弹登录。
  const offerSwitch = Boolean(!conflict && onSwitchAccount && (foreign || (tool?.source === 'official' && signedIn)))
  const switchedHere = switched && switched.route === route && switched.result.target === tool?.source ? switched.result : null
  const sourceLabel = tool?.source === 'official' ? tool.officialLoginRequired ? `${officialName}（未登录）` : officialName : tool?.source === 'account' ? '当前账号' : tool?.source === 'manual' ? '自己的密钥' : tool?.source === 'unknown' ? '正在使用其他来源的配置' : '尚未选择连接方式'
  // 切换的回执：失败时原因一定要留着（余额不足、网络不通），只去掉和标题重复的开头；
  // 真有备份编号才说能找回。
  function switchReceipt(result: AccountSourceSwitchResult) {
    const backup = result.backupId.trim() ? '原设置已备份，可在「设置 › 备份迁移」中恢复。' : ''
    if (result.target === 'official') return `已切换回 ${officialName}。${result.loginRequired ? `请打开 ${name}，并使用 ${officialName}登录。` : ''}${backup}`
    if (result.verified) return `已${switchLabel}。${backup}`
    return `${result.message.replace(/^已改用当前账号[，。]?/, '')}${backup}`
  }
  // 有「更新 Node.js」时它才是出路：排在「重试」前面、当主按钮，和错误框一个规矩。
  const replaceFirst = Boolean(onFailureAction && failureExits.some((action) => action.id === 'replaceNode'))
  const result = route && !waiting ? buildGuideSetupResult({ route, tool, signedIn, readiness, name, officialName, accountName, switched: switchedHere, walletEmpty }) : null
  // 第 3 步：没装好、没登录、已用当前账号或官方账号连好、聊天这几种照 v4 一张卡说清；别处的 Key、官方账号还没登录、
  // 手动填的密钥这些要人看一眼的，照旧是说明加按钮，下面再带结果卡。
  const connectCard = conflict ? <p className="auth-guide-callout" data-testid="guide-config-conflict">{conflict}</p>
    : !isGuideToolRoute(route) || foreign || tool?.officialLoginRequired || tool?.officialLoginUnknown || !readiness.prepared ? null
    : tool?.source === 'official' ? <GuideStateCard tone="ok" icon={Check} title={`已用${spaceBefore(officialName)}连好 ${name}`}>费用由官方订阅承担，不扣除当前账号余额。如需改用当前账号，请在首页工具卡片上切换。</GuideStateCard>
      : tool?.source === 'account' && readiness.connected && signedIn ? <GuideStateCard tone="ok" icon={Check} title={`已用当前账号连好 ${name}`}>账号专属密钥已写入，与账号余额共用额度，无需额外填写。</GuideStateCard>
        : !signedIn && !readiness.connected ? <GuideStateCard tone="off" icon={UserRound} title="登录后自动连接">登录后将自动为 {name} 写入专属密钥，无需手动配置。</GuideStateCard>
          : null
  const notPrepared = !waiting && isGuideToolRoute(route) && !readiness.prepared
    ? tool?.detectionError ? <GuideStateCard tone="off" icon={RefreshCw} title="检测未完成">请重新检测工具状态。</GuideStateCard>
      : <GuideStateCard tone="off" icon={Download} title={`${spaceAfter(name)}尚未安装`}>请返回上一步完成安装后再连接。</GuideStateCard> : null
  const readyToOpen = !waiting && readiness.prepared && readiness.connected
  const showRecharge = Boolean(step === 'ready' && onFailureAction && route && readyToOpen && result?.usesAccountBalance)
  const unverifiedSwitch = switchedHere?.target === 'account' && !switchedHere.verified
  // 余额是 $0 时打开了也用不了：顶上那句换成首页的原话，「前往充值」紧跟在下面当主按钮，
  // 不用往下翻（主路卡点 F3）。「打开」照样能点，只是退成次按钮。没试通的改用自己带着出口，不叠这一套。
  const walletFirst = Boolean(showRecharge && result?.walletEmpty && !unverifiedSwitch)
  // 第 3 步还没连好时「下一步」灰着，悬停说一句还差什么（W81）；正忙着的时候灰着是别的原因，不说这句。
  const connectPending = step === 'connect' && (!readiness.prepared || (!readiness.connected && !guestPreview))
  const preparePending = step === 'prepare' && !readiness.prepared
  const nextDisabled = navigationLocked || (step === 'connect' && locked) || !route || preparePending || connectPending
  const nextTitle = locked ? undefined : preparePending ? '请先完成运行环境与工具安装' : connectPending ? '请先完成上一项连接' : undefined
  const job = isGuideToolRoute(route) ? installJob?.(route) : undefined
  const installing = pending === '安装工具' || (Boolean(job) && !tool?.installed && pending !== '更新工具')
  const jobActive = Boolean(job)
  const [stopHint, setStopHint] = useState('')
  const cancellation = useLatestRequest()
  useEffect(() => {
    setStopHint('')
    return cancellation.invalidate
  }, [route, jobActive, cancellation])
  async function cancelInstallation() {
    if (!isGuideToolRoute(route) || !job?.cancellable || job.cancelling || !onCancelInstall) return
    const current = cancellation.begin()
    try {
      const outcome = await onCancelInstall(route)
      if (current()) setStopHint(outcome.cancelled ? '正在停止安装，请等待检测结果。' : outcome.reason || '此步骤已无法取消。')
    } catch {
      if (current()) setStopHint('未能确认取消结果，请等待安装结束后重新检测。')
    }
  }

  // 「安装指南」交给软件外面去装，按钮不转圈、徽标也不改「安装中」。
  const activity = installing && tool?.installMode !== 'external' ? 'install' : pending === '更新工具' || job ? 'update' : null
  const toolStatus = guideToolStatus(Boolean(tool?.installed), update, activity)
  const installStepperActivity: 'install' | 'update' | 'runtime' | null = activity ?? (pending === '准备环境' ? 'runtime' : null)
  const showInstallStepper = step === 'prepare' && isGuideToolRoute(route)
    && (installStepperActivity !== null || (busy && Boolean(fallbackProgress)))
  const currentProgress = isGuideToolRoute(route) ? toolProgress?.(route) : undefined
  const progress = currentProgress ?? fallbackProgress
  const installPhases = showInstallStepper ? resolveGuideInstallPhases({
    signedIn, phase: currentProgress?.phase, label: progress?.label,
    percent: progress?.percent,
    runtimeReady: tool?.runtimeReady,
    runtimeNotNeeded: tool?.runtimeNotNeeded || route === 'codexDesktop',
    activity: installStepperActivity,
  }) : null
  const pause = () => { if (navigationLocked) return; if (route) saveProgress(route, step); onBack?.() }
  const footer = <>
    {step !== 'ready' && onBack && <Button variant="ghost" disabled={navigationLocked} onClick={pause} testId="guide-pause">稍后继续</Button>}
    {onHelp && <Button variant="ghost" disabled={navigationLocked && !job} onClick={onHelp} testId="guide-help">需要帮助</Button>}
    <span className="auth-footer-spacer" />
    <span className="auth-guide-count">第 {currentStep + 1} 步，共 4 步</span>
    {step !== 'choose' && <Button variant="secondary" disabled={navigationLocked} onClick={() => {
      if (pending === '检测工具') { owner.invalidate(); lock.current = false; setPending('') }
      setError(''); setFailed(null); move(steps[currentStep - 1].id)
    }} testId="guide-back">上一步</Button>}
    {step !== 'ready' && !(step === 'connect' && foreign === 'otherSite') && <Button variant={nextDisabled ? 'secondary' : 'primary'} disabled={nextDisabled} title={nextTitle} onClick={next} testId="guide-next">下一步</Button>}
    {/* 最后一步的「打开」「进入首页」放在底栏，跟「上一步」排在一起，内容再长也不用往下翻（D46，新手流程 N5）。 */}
    {step === 'ready' && <>
      <Button variant="secondary" disabled={navigationLocked || !route} onClick={() => { if (route) complete(route, 'home') }} testId="guide-home">进入首页</Button>
      <Button variant={(signedIn || readyToOpen) && !walletFirst ? 'primary' : 'secondary'} icon={route === 'chat' ? MessageSquare : Play} loading={pending === '打开工具'} disabled={locked || !readyToOpen} onClick={() => launch()} testId={route === 'chat' ? 'guide-chat' : 'guide-open-tool'}>{route === 'chat' ? '前往创作' : `打开 ${name}`}</Button>
    </>}
  </>
  return <Dialog open title="新手引导" width={640} testId="onboarding-page" busy={navigationLocked} onClose={pause} initialFocus={heading} footer={footer}>
    <div className="auth-guide" data-testid="start-guide" data-guide-step={step} data-guide-route={route ?? ''} aria-busy={locked} data-busy={locked}>
      <ol className="auth-stepper start-guide-steps" aria-label="首次使用进度">{steps.map((item, index) => <li key={item.id} aria-current={item.id === step ? 'step' : undefined} data-completed={index < currentStep}><i aria-hidden="true" /><span>{item.id === 'ready' ? readyTitle : item.title}</span></li>)}</ol>
      {/* 步骤名已经在上面那条进度里；这一行只给读屏和换步时落焦点用。 */}
      <h3 ref={heading} tabIndex={-1} className="auth-guide-heading" data-testid="guide-heading">{step === 'ready' ? readyTitle : steps[currentStep].title}</h3>
      <div className="auth-guide-body">
        {step === 'choose' && <><p className="auth-guide-lead">请选择一项，之后可随时安装其他工具。</p><fieldset className="auth-guide-choices" disabled={navigationLocked}><legend>开始方式</legend>{options.map((item) => <label className="auth-guide-choice" data-selected={route === item.id} key={item.id}><input type="radio" name="start-guide-route" value={item.id} checked={route === item.id} onChange={() => choose(item.id as GuideRoute)} data-testid={`guide-route-${item.id}`} /><BrandIcon tool={item.id} size={40} variant="tile" /><span className="auth-guide-choice-text"><strong>{item.name}{item.id === recommended && <Pill tone="accent" testId="guide-recommended">推荐</Pill>}</strong><span>{guideChoiceNote(item.id, platform)}</span></span></label>)}<label className="auth-guide-choice" data-selected={route === 'chat'}><input type="radio" name="start-guide-route" value="chat" checked={route === 'chat'} onChange={() => choose('chat')} data-testid="guide-route-chat" /><span className="auth-guide-chat-tile"><MessageSquare size={18} aria-hidden="true" /></span><span className="auth-guide-choice-text"><strong>在星芒中直接提问</strong><span>无需安装，在「创作」中提问</span></span></label>{(createAvailable || route === 'create') && <label className="auth-guide-choice" data-selected={route === 'create'}><input type="radio" name="start-guide-route" value="create" checked={route === 'create'} onChange={() => choose('create')} data-testid="guide-route-create" /><span className="auth-guide-chat-tile"><Clapperboard size={18} aria-hidden="true" /></span><span className="auth-guide-choice-text"><strong>生成图片和视频</strong><span>无需安装，在「创作」中使用画布和视频</span></span></label>}</fieldset></>}
        {step === 'prepare' && route === 'chat' && <GuideStateCard tone="ok" icon={Check} title="无需准备">在「创作」中直接提问，费用从当前账号余额扣除。</GuideStateCard>}
        {step === 'prepare' && isGuideToolRoute(route) && <>
          <p className="auth-guide-lead">{readiness.prepared ? update ? `${name} 已安装，但${update.knownIssue ? '该版本存在已知问题，使用时可能出错' : '版本较旧'}，建议先${update.manualHint ? '用它原来的方式更新' : `点击「${updateLabel}」`}。${update.knownIssue ? '' : '也可不更新，直接点击「下一步」。'}` : `${name} 已安装。` : oneButton ? '请点击「安装」，所需运行环境将一并安装。' : `核对 ${name} 的安装状态，再按顺序准备。`}</p>
          {waiting && !tool ? <p role="status">正在检测工具…</p> : !tool || tool.detectionError ? <p className="auth-error" role="alert">暂时无法确认工具是否已安装，请重新检测。</p> : <div className="auth-guide-checklist">
            {guideNeedsNodeRuntime(route, tool) && <div className="auth-guide-check-row"><Terminal size={20} aria-hidden="true" /><div><strong>运行环境</strong><p>{tool.runtimeReady ? '运行环境已就绪' : oneButton ? '安装时将一并安装' : runtimeByApp ? '命令行工具需要运行环境' : '在应用外安装完成后回来重新检测'}</p></div><Pill tone={tool.runtimeReady ? 'ok' : oneButton ? 'neutral' : 'warn'}>{tool.runtimeReady ? '已就绪' : oneButton ? '自动准备' : '待准备'}</Pill>{!tool.runtimeReady && !oneButton && onInstallRuntime && <Button variant="primary" size="sm" icon={Download} disabled={locked} onClick={() => void run('准备环境', onInstallRuntime)} testId="guide-node">{runtimeByApp ? '一键安装' : '安装指南'}</Button>}</div>}
            <div className="auth-guide-check-row"><BrandIcon tool={route} size={26} /><div><strong>{name}</strong><p>{installing ? signedIn ? '正在安装并配置账号…' : '正在安装…' : activity === 'update' ? '正在更新…' : tool.installed ? `已安装${tool.version ? ` v${tool.version}` : ''}${update?.target ? `，${update.newer ? '新版' : '推荐版本'}是 ${update.target}` : readiness.prepared ? '，可继续设置' : ''}` : '未安装'}</p></div><Pill tone={toolStatus.tone} testId="guide-tool-status">{toolStatus.label}</Pill>{update && !update.manualHint && <Button size="sm" icon={Download} loading={activity === 'update'} disabled={locked} onClick={gatedUpdate && installGate ? () => stopAtInstallGate(installGate) : updateTool} testId="guide-update">{activity === 'update' ? toolStatus.label : gatedUpdate && installGate ? installAccountGateLabel(installGate, '更新') : updateLabel}</Button>}{!tool.installed && tool.supported !== false && tool.installMode !== 'unavailable' && <Button variant={!guideNeedsNodeRuntime(route, tool) || oneButton || tool.runtimeReady ? 'primary' : 'secondary'} size="sm" icon={Download} disabled={locked || (!oneButton && guideNeedsNodeRuntime(route, tool) && !tool.runtimeReady)} loading={activity === 'install'} onClick={gatedInstall && installGate ? () => stopAtInstallGate(installGate) : install} testId="guide-install">{activity === 'install' ? toolStatus.label : tool.installMode === 'external' ? '安装指南' : gatedInstall && installGate ? installAccountGateLabel(installGate, '安装') : '安装'}</Button>}</div>
            {update?.manualHint && <p className="auth-hint" data-testid="guide-update-manual">{update.manualHint}</p>}
            {(tool.supported === false || tool.installMode === 'unavailable') && <p className="auth-error">当前平台暂不支持该工具，请返回选择其他开始方式。</p>}
          </div>}
          <div className="auth-form-actions">
            {job?.cancellable && onCancelInstall && <Button size="sm" disabled={job.cancelling} onClick={() => void cancelInstallation()} testId="guide-install-cancel">{job.cancelling ? '正在停止' : '取消安装'}</Button>}
            <Button variant="ghost" size="sm" icon={RefreshCw} disabled={locked} onClick={() => void run('检测工具', onDetect)} testId="guide-installed-rescan">已安装，重新检测</Button>
          </div>
          {job && (stopHint || !job.cancellable) && <p className="auth-hint" role="status" data-testid="guide-install-cancel-status">{stopHint || '当前步骤无法取消，请等待安装完成。'}</p>}
          {showInstallStepper && installPhases && (
            <GuideInstallStepper name={name} phases={installPhases} progress={progress} pending={pending} />
          )}
        </>}
        {step === 'prepare' && isGuideToolRoute(route) && installGate && (gatedInstall || gatedUpdate) && <p className="auth-guide-note" data-testid="guide-install-gate-note" data-gate={installGate}><Info size={15} aria-hidden="true" /><span>{installAccountGateNotice(installGate)}</span></p>}
        {step === 'prepare' && installing && walletEmpty && !installGate && <p className="auth-guide-note" data-testid="guide-prepare-wallet-hint"><Info size={15} aria-hidden="true" /><span>{walletEmptyLead}</span></p>}
        {step === 'prepare' && !signedIn && !(isGuideToolRoute(route) && (gatedInstall || gatedUpdate)) && !error && !showInstallStepper && <p className="auth-hint">{tool?.installMode === 'external' ? '登录后会自动连接账号。' : '登录后可确认账号和连接方式。'}</p>}
        {step === 'connect' && route === 'chat' && <>{signedIn ? <GuideStateCard tone="ok" icon={Check} title="账号已就绪">创作与各工具共用当前账号的余额。</GuideStateCard> : <GuideStateCard tone="off" icon={UserRound} title="登录后即可使用">登录后即可在「创作」中提问，无需任何配置。</GuideStateCard>}{!signedIn && <div className="auth-form-actions"><Button variant="primary" icon={LogIn} onClick={requestLogin} testId="guide-login">登录账号</Button></div>}</>}
        {platform === 'win' && route === 'codexDesktop' && (step === 'connect' || step === 'ready') && (
          <p className="auth-hint" data-testid="guide-codex-windows">开始菜单中可能显示为 ChatGPT。打开后在侧栏切换到 Codex。请在星芒中设置密钥，勿粘贴到原厂登录页。已打开的应用需退出后重新打开。</p>
        )}
        {step === 'connect' && isGuideToolRoute(route) && !waiting && readiness.prepared && <>
          {keySyncFailure && <p className="auth-error" role="alert" data-testid="guide-key-sync-failure">{keySyncFailure.text}</p>}
          {connectCard ?? <>{foreign ? <p className="auth-guide-lead" data-testid="guide-foreign-key" data-key-state={foreign}>{foreignLead[foreign]}</p> : <p className="auth-guide-lead">{name} 的连接方式：<strong>{sourceLabel}</strong></p>}<p className="auth-guide-callout" data-testid={tool?.officialLoginRequired ? 'guide-official-login' : undefined}>{foreign ? `${foreignCallout[foreign]}${codexShared}` : tool?.source === 'unknown' ? '原有配置已保留。请先查看处理步骤，确认需保留的设置后再选择连接方式。' : tool?.officialLoginUnknown ? `登录状态未确认。请在 ${name} 中核对官方账号后重新检测。` : tool?.officialLoginRequired ? `当前选择的是官方账号，但尚未在 ${name} 中登录。请打开 ${name}，并使用 ${officialName}登录后重新检测，或在配置中改用当前账号。` : readiness.connected ? '当前连接已确认。如需更换密钥、模型或工作文件夹，请打开配置。' : '打开配置选择连接来源、密钥、模型和工作文件夹，确认后保存。'}</p></>}
          {officialNote && <p className="auth-hint" data-testid="guide-official-note">{officialNote}</p>}{tool?.model && <p className="auth-hint">模型：{tool.model}</p>}{tool?.workspace && <p className="auth-hint">工作文件夹：{tool.workspace}</p>}
          <div className="auth-form-actions">{!signedIn && !conflict && !foreign && !readiness.connected && <Button variant="primary" icon={LogIn} disabled={locked} onClick={requestLogin} testId="guide-login">登录账号</Button>}{offerKeySync && <Button variant="primary" icon={KeyRound} disabled={locked} onClick={retryKeySync} testId="guide-key-sync-retry">重新同步</Button>}{offerSwitch && <Button icon={KeyRound} variant={foreign === 'otherSite' ? 'primary' : 'secondary'} loading={pending === '改用当前账号'} disabled={locked} onClick={switchAccount} testId="guide-switch-account">{switchButton}</Button>}{foreign !== 'otherSite' && <><Button icon={Settings} variant={readiness.connected || offerSwitch || offerKeySync || !signedIn ? 'secondary' : 'primary'} disabled={locked} onClick={() => void run('确认连接', () => onConfigure(route))} testId="guide-config">{conflict ? '查看处理方式' : tool?.source === 'unknown' && !foreign ? '查看已有配置处理步骤' : readiness.connected ? '查看连接配置' : '前往连接'}</Button><Button variant="ghost" icon={RefreshCw} disabled={locked} onClick={() => void run('检测工具', onDetect)} testId="guide-connection-rescan">重新检测</Button></>}</div>
          {!connectCard && result && <GuideResultCard result={result} />}
        </>}
        {(step === 'connect' || step === 'ready') && notPrepared}
        {step === 'ready' && <>
          {!waiting && readiness.prepared && <p className="auth-guide-lead" data-testid={walletFirst ? 'guide-wallet-empty' : undefined}>{guestPreview ? '已有账号设置，请先登录再打开工具。' : walletFirst ? walletEmptyLead : route === 'chat' ? '请从一个问题开始，逐步熟悉星芒。' : readiness.connected ? unverifiedSwitch ? `${name} 已改用当前账号，但未能确认连接可用。` : `${name} 已准备好。打开工具，即可开始第一次任务。` : '工具或配置状态已变化，请返回复核。'}</p>}
          {walletFirst && route && <div className="auth-form-actions" data-testid="guide-recharge"><Button variant="primary" icon={Zap} disabled={locked} onClick={() => recharge(route)} testId="guide-recharge-button">前往充值</Button></div>}
          {/* 「已用当前账号连好。想换密钥或模型，点这里」引导里不再出（D46）：新手用不着，下面一行已经写着用的是当前账号。 */}
          {switchedHere && <div className="auth-hint auth-guide-connected" data-testid="guide-switched-note" data-backup-id={switchedHere.backupId.trim() || undefined}><p>{switchReceipt(switchedHere)}</p>{switchedHere.target === 'account' && !switchedHere.verified && onFailureAction && guideFailureExits(switchedHere.message).map((action) => <Button key={action.id} size="sm" disabled={locked} onClick={() => onFailureAction(action.id)} testId={`guide-exit-${action.id}`}>{action.label}</Button>)}</div>}
          {result && !guestPreview && <GuideResultCard result={result} collapse />}
          {/* 只给那句中文：「新开一个终端，敲这一条」引导里不给（D46），点「打开」星芒就替他敲了，首页那份照旧。 */}
          {platform === 'win' && route === 'grok' && readyToOpen && <p className="auth-hint" data-testid="guide-terminal-check">可从星芒打开 Grok。如需在终端使用，请新开终端运行 grok --version，确认能看到版本号。</p>}
          {definition?.firstRun && readyToOpen && <FirstRunSteps key={`${route}:${tool?.freshFolder === true}`} name={name} firstRun={definition.firstRun} testId="guide-first-run" freshFolder={tool?.freshFolder === true} withCommand={false} />}
          {result?.prompt && readyToOpen && <GuideFirstTaskPrompt key={route} prompt={result.prompt} copiedNotice={route === 'chat' ? '已复制，请粘贴到对话中发送' : `已复制，请粘贴到 ${spaceAfter(name)}中发送`} disabled={locked} />}
          <div className="auth-guide-ready-actions">
            {!signedIn && !readyToOpen && <Button variant="primary" icon={LogIn} disabled={locked} onClick={requestLogin} testId="guide-ready-login">前往登录</Button>}
            {offerOtherFolder && readyToOpen && <Button variant="secondary" icon={FolderOpen} disabled={locked} onClick={() => launch(true)} testId="guide-open-tool-choose-folder">{chooseWorkspaceLabel}</Button>}
            {showRecharge && !walletFirst && route && <span className="auth-guide-recharge" data-testid="guide-recharge"><Button variant="ghost" icon={Zap} disabled={locked} onClick={() => recharge(route)} testId="guide-recharge-button">前往充值</Button></span>}
            {!signedIn && readyToOpen && <Button variant="secondary" icon={LogIn} disabled={locked} onClick={requestLogin} testId="guide-ready-login">前往登录</Button>}
            {!signedIn && onRegister && <Button variant="secondary" icon={UserPlus} disabled={locked} onClick={() => route && onRegister({ route, step })} testId="guide-ready-register">注册新账号</Button>}
            <span className="auth-footer-spacer" />
            <Button variant="ghost" size="sm" icon={RefreshCw} disabled={locked} onClick={() => void run('检测工具', onDetect)} testId="guide-ready-rescan">重新检测</Button>
          </div>
        </>}
        {!pending && preparationLabel && <p className="auth-hint" role="status">{preparationLabel}</p>}
        {waiting && tool && !pending && !preparationLabel && step !== 'choose' && <p className="auth-hint" role="status">正在核对工具和账号设置，完成后即可操作。</p>}
        {!showInstallStepper && pending && <p className="auth-hint" role="status">正在{pending}，请稍候</p>}{!showInstallStepper && progress && (busy || pending) && (typeof progress.percent === 'number' ? <Progress value={progress.percent} label={progress.label} testId="guide-progress" /> : <p className="auth-hint" role="status" data-testid="guide-progress-text">{progress.label}</p>)}
        {error && <p ref={failureMessage} className="auth-error" role="alert" data-testid="guide-error">{error}</p>}
        {error && failureNote?.detail && <details className="auth-guide-raw" open={!failureNote.reason} data-testid="guide-error-raw"><summary>原始信息（供客服查看）</summary><pre>{failureNote.detail}</pre></details>}{error && (replaceFirst || failed || (support && failureNote) || (onFailureAction && failureExits.some((action) => action.id !== 'replaceNode'))) && <div className="auth-form-actions auth-guide-exits">{error && replaceFirst && failed && <Button variant="primary" disabled={locked} onClick={() => onFailureAction?.('replaceNode', () => void run(failed.action, failed.work))} testId="guide-exit-replaceNode">更新 Node.js</Button>}{error && failed && <Button icon={RefreshCw} disabled={locked} onClick={() => void run(failed.action, failed.work)} testId="guide-retry">重试</Button>}{error && support && failureNote && <Button icon={Copy} disabled={locked} onClick={copySupport} testId="guide-copy-support">复制给客服</Button>}{error && onFailureAction && failureExits.filter((action) => action.id !== 'replaceNode').map((action) => <Button key={action.id} disabled={locked} onClick={() => onFailureAction(action.id)} testId={`guide-exit-${action.id}`}>{action.label}</Button>)}</div>}{error && supportCopy && <p className="auth-hint" role="status" data-testid="guide-copy-support-status">{supportCopy.state === 'ok' ? '已复制，请发送给客服' : '复制失败，请手动选中以下内容复制'}</p>}{error && supportCopy?.state === 'failed' && <pre className="auth-guide-support-text" data-testid="guide-copy-support-text">{supportCopy.text}</pre>}{storageWarning && <p className="auth-hint" role="status">{storageWarning}</p>}
      </div>
    </div>
  </Dialog>
}
