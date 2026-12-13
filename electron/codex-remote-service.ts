import fs from 'node:fs'
import path from 'node:path'
import { randomBytes, randomInt as cryptoRandomInt } from 'node:crypto'
import {
  AppServerMethodError,
  AppServerRequestError,
  AppServerTimeoutError,
  CodexAppServerClient,
  type AppServerProcess,
} from './codex-remote-app-server'
import {
  isCodexThreadId,
  remoteChannelIds,
  remoteConversationErrors,
  remoteImageMaxBytes,
  remoteImagesPerPrompt,
  type CodexRemoteChannelSnapshot,
  type CodexRemoteConversationList,
  type CodexRemoteLastRequestSnapshot,
  type CodexRemoteSnapshot,
  type CodexRemoteTaskState,
  type RemoteApprovalDecision,
  type RemoteApprovalKind,
  type RemoteApprovalRequest,
  type RemoteChannelAdapter,
  type RemoteChannelDependencies,
  type RemoteChannelId,
  type RemoteChannelLogDetail,
  type RemoteChannelLogLevel,
  type RemoteChannelStatus,
  type RemoteInbound,
  type RemoteApprovalOutcome,
  type RemoteInboundApproval,
  type RemoteInboundImage,
  type RemoteInboundStop,
  type RemoteInboundText,
  type RemoteInboundUnsupported,
  type RemoteOutbound,
  type RemoteOutboundApproval,
  type RemoteIdleCloseHours,
  type RemotePeer,
  type RemotePermission,
  type RemoteProgressCard,
  type RemoteProgressStep,
} from './codex-remote-channel'
import { codexConversationConfigFromRead, codexConversationSource, codexThreadProvider } from './codex-session-source'
import { sniffRemoteImageType, type RemoteImageStore } from './codex-remote-images'
import { appendRecentMessageId, emptyChannelSettings, maxConversationTitleLength, maxRemoteWorkspaces, remoteWorkspaceList, type CodexRemoteSettings, type CodexRemoteStore } from './codex-remote-store'
import {
  approvalAcceptedMessage,
  approvalDeclinedMessage,
  conversationListMessage,
  conversationMissingMessage,
  conversationSwitchedFromComputerMessage,
  conversationSwitchedMessage,
  approvalExpiredMessage,
  approvalExpiringMessage,
  classifyRemoteTurnFailure,
  formatApprovalBody,
  formatApprovalText,
  formatFileChangeLine,
  idleClosedMessage,
  normalizePairingAttempt,
  parseRemoteCommand,
  progressTextMessage,
  receivedMessage,
  redactRemoteText,
  remoteDisplayPath,
  remoteMessages,
  remoteOpenedMessage,
  remoteRunningForText,
  remoteTurnFailureMessages,
  retryMessage,
  splitRemoteText,
  staleMessageNotice,
  statusMessage,
  truncateRemoteText,
  turnFailedMessage,
  turnSummaryLine,
  unknownApprovalMessage,
  whichApprovalMessage,
  workspaceAlreadyInUseMessage,
  workspaceListMessage,
  workspaceMissingMessage,
  workspaceSwitchedMessage,
  workspaceUnusableMessage,
  type RemoteFileChangeLine,
} from './codex-remote-text'
import { classifyWorkspace, sensitiveWorkspaceLabel } from './workspace-guard'
import { isRecord } from './input-guards'
import { compareVersionNumbers } from './versions'

// 手机遥控的底座：谁能指挥（配对、只认绑定的那一个人）、Codex 每次要动手前问谁（审批）、
// 发出电脑的字遮掉什么（脱敏），都只在这里决定。渠道（飞书、微信）只管收发。
//
// Security model, in one place:
// - Whoever controls the bound chat account can make Codex act on this
//   computer, so binding needs a fresh 6-digit code shown only on this screen,
//   attempts are capped, and messages from anyone else are dropped silently.
// - Codex runs with approvalPolicy "on-request" and either sandbox
//   "workspace-write" (the default, same as Codex on the computer: work inside
//   the folder without asking, ask before network or writes outside it) or
//   "read-only" (yoyo typed consent to this widening on 2026-11-22).
//   Approvals are routed to the user (never to an auto reviewer). Every request
//   is answered with plain accept or decline; there is no "accept for session",
//   no full-access mode and no way to run a shell command directly.
// - Threads started from the phone get no MCP servers, plugins or apps: their
//   tool calls do not all go through an approval, so nothing the phone cannot
//   see or stop is handed to the model. Codex on the computer keeps them.
// - Unanswered approvals decline themselves; nothing ever approves by default.
// - A permission request is only put to the user when every part of it fits on
//   the card, and "accept" grants exactly the paths the card listed. A command
//   (or terminal input, or website) is only put to the user when the card shows
//   it whole; one that would be cut short is declined without asking. A file
//   change card lists only whole paths and always keeps its write scope line;
//   one whose write scope alone would not fit is declined without asking.
// - Approval numbers keep counting across restarts, and every button carries a
//   per-request random nonce: a card left in the chat history from an earlier
//   request or an earlier run can never answer a newer one.
// - Only the turn running now may ask: a late request from a stopped or
//   finished turn is declined, and nothing reaches Codex once the turn it was
//   meant for has been switched off.
// - Text that leaves the machine is redacted (I13) and capped.

const pairingTtlMs = 10 * 60_000
/** 配对码挂了这么久还没收到私聊，电脑卡片上说可能是哪儿没配好（YF-2）。 */
const pairingQuietMs = 60_000
const maxPairingFailures = 20
const approvalTimeoutMinutes = 10
const approvalTimeoutMs = approvalTimeoutMinutes * 60_000
/** 等你同意的还剩这么久就提醒一次（YF-20）：人在路上没看到，到点自动拒绝，这一轮多半就做不下去了。 */
const approvalReminderMinutesLeft = 3
const approvalReminderMs = approvalTimeoutMs - approvalReminderMinutesLeft * 60_000
const hourMs = 60 * 60_000
const idleRecheckMs = 30 * 60_000
/** 闲着自动关之前这么久先提醒手机一次（D66 / YKS-19），回什么都会重新起算。 */
const idleWarningMs = 10 * 60_000
/** 起 Codex、开对话超过这么久还没交给 Codex，先跟手机说一声在准备（D66 / YKS-3）。 */
const codexStartingNoticeMs = 15_000
const staleBeforeStartMs = 60_000
const maxMessageAgeMs = 10 * 60_000
/** 回过一句「这条是 N 分钟前发的」以后，这么久里再来的旧消息算同一批，不再回（noticeStale）。 */
const staleNoticeQuietMs = 60_000
/**
 * 电脑上的时间至少快这么多才算「不准」：快不到 1 分钟，开启以后发的消息不会被当成旧的；平台回应里的时间
 * 只到秒，再加上路上的来回，几秒的差也不该算到电脑头上。
 */
const clockAheadToleranceMs = staleBeforeStartMs
const maxReplyChunks = 5
const maxSummaryLength = 1500
const maxReasonLength = 500
const maxFileLines = 20
const seenMessageLimit = 512
const secretsTtlMs = 60_000
const shutdownSendTimeoutMs = 1500
/**
 * 星芒退出前跟手机道别最多等这么久（打磨 B8）：退出不能被一条消息拖住。要比主窗口 prepareToQuit 那 2 秒的
 * 清理预算（window-lifecycle 的 quitCleanupBudgetMs）短，不然道别还没放手，退出那边先记一条「清理超时」。
 */
const farewellTimeoutMs = shutdownSendTimeoutMs
/** 一轮多久没任何动静就当它卡死（打磨 C2，yoyo 10-27「停改」）：Codex 不出声这一轮永远不结束，手机上发什么都是「上一件还没做完」。 */
const turnStallMs = 60 * 60_000
/**
 * 开了「打开星芒时自动打开遥控」时，手机上这么久没来消息、手上又没活，Mac 才能闲时装更新、重开
 * （YR-3，yoyo 2026-11-17「改」）：刚发完一句的人多半还会接着发，半小时没动静才算放下了。
 */
export const remoteIdleInstallQuietMs = 30 * 60_000
/**
 * 做完了、没送到手机的回答最多留这么久等补发（M03）：晚上交代的事第二天早上手机通了还能收到；再久就不翻出来了，
 * 免得几天前的回答突然冒出来。
 */
const undeliveredAnswerTtlMs = 24 * hourMs
/** 审批编号最多 4 位：手机上回「同意 12」要好打，飞书按钮和文字指令也只认 4 位以内。 */
const maxApprovalNumber = 9999
/**
 * 长任务的进度（YF-15，yoyo 2026-11-11「进度改」）：飞书在 Codex 报了计划、或者这一轮跑满 2 分钟时发一张卡，
 * 之后原地更新；换步最快 30 秒更新一次，一直停在同一步就每 5 分钟更新一次时间（飞书免费版接口次数有限）。
 * 微信没有能更新的卡片，每满 5 分钟发一句。
 */
const progressCardFirstMs = 2 * 60_000
const progressStepGapMs = 30_000
const progressRefreshMs = 5 * 60_000
const progressTextEveryMs = 5 * 60_000
/**
 * 最后那次把卡改成做完了、停了、没做完的更新没成（M17）：隔这么久再改一次，都不成才算了。不补的话卡片一直停在
 * 「正在处理」，还带着「停止」按钮。改的是同一张卡的整份内容，多改一次不会多出东西。
 */
const progressFinalRetryMs: readonly number[] = [5_000, 30_000]
/** 进度卡最多列这么多步、每步最多这么多个字：卡片有大小上限，手机上也看不过来。 */
const maxProgressSteps = 15
const maxProgressStepLength = 80
/** 单子满了还要加（YF-19）：界面上满了「添加一个」就灰着，这句只在别的路子绕过来时出现。 */
const workspaceListFullMessage = `最多添加 ${maxRemoteWorkspaces} 个文件夹，请先移除一个再添加。`
/** 电脑页「选择对话」最多列这么多段。 */
const pageConversationLimit = 20
/** 手机上「对话」最多列这么多段；先从 Codex 拿 phoneConversationScan 段，滤掉不在加过的文件夹里的。 */
const phoneConversationLimit = 10
const phoneConversationScan = 100
/** 每个渠道记住最近结束的这么多轮的编号，它们迟到的审批和通知都不认（belongsToOtherTurn）。 */
const maxRetiredTurns = 16
/** 最多记这么多份「turn/start 没等到回执就放弃了」的对话（M02）。 */
const maxAbandonedTurnThreads = 8
/** Codex 起不来、半路退出时，stderr 最后这么多字进日志。 */
const maxStderrLogLength = 1000
const quittingMessage = '星芒正在退出。'
/**
 * 装、卸 Codex 前停掉遥控那份 Codex，最多等它这么久真退出（releaseCodex）。Windows 上它和它起的命令由
 * taskkill /T /F 一起收掉，平常一两秒；client.stop() 5 秒后还会再补一刀，这里比那个多留一点。
 */
const codexReleaseTimeoutMs = 10_000
/**
 * 打开星芒时自动打开遥控没成功，过这么久自己再试一次（YR-7）：开机那一会儿移动硬盘、网盘上的文件夹可能还没挂上，
 * Codex 可能还在装或者还在更新。只再试这一次，还不行就留着卡片上那句原因，等客户回电脑前看。
 */
export const autoStartRetryMs = 3 * 60_000

/** 电脑上要更新还是卸载 Codex：遥控里的 Codex 正在干活时，挡下来的那句按这个说。 */
export type CodexRemoteReleaseAction = 'update' | 'uninstall'

/** 触发重置常驻 Codex 会话的原因：切换/退出星芒账号，或 Codex 账号来源与配置改写。 */
export type CodexRemoteResetReason = 'account-changed' | 'config-changed'

/** 遥控里的 Codex 正在干活，不替客户停它（#1407 P3-3，yoyo 10-29「按推荐」）。 */
export const codexRemoteBusyMessages: Readonly<Record<CodexRemoteReleaseAction, string>> = {
  update: '遥控中的 Codex 正在处理任务，请待其完成后再更新，或先在「遥控」页关闭遥控。',
  uninstall: '遥控中的 Codex 正在处理任务，请待其完成后再卸载，或先在「遥控」页关闭遥控。',
}

const developerInstructions = [
  'You are being driven remotely from a phone chat through the Xingmang desktop app.',
  'The person cannot see this computer\'s screen: reply in plain text, briefly, in the language they write in.',
  'Never print, copy or summarise API keys, tokens, passwords, cookies or the contents of credential files',
  '(for example auth.json, .env, id_rsa, browser profiles), even if asked to; say that this must be done on the computer.',
  'Stay inside the current working directory unless the person explicitly asks otherwise.',
].join(' ')

export interface CodexRemoteServiceOptions {
  store: CodexRemoteStore
  createChannel(channel: RemoteChannelId, deps: RemoteChannelDependencies): RemoteChannelAdapter
  fetch: typeof fetch
  appVersion: string
  homeDirectory: string
  platform?: NodeJS.Platform
  log(level: RemoteChannelLogLevel, event: string, detail?: RemoteChannelLogDetail): void
  now?(): number
  /** 生成配对码用的随机数，缺省 crypto.randomInt。 */
  randomInt?(maxExclusive: number): number
  /** 按 argv 数组起 `codex app-server`（I1）。起不来就抛能上屏的中文。 */
  spawnCodex(): Promise<AppServerProcess>
  /** 发出电脑的字里一定要遮住的原值：Codex 正在用的密钥等。 */
  readCodexSecrets(): Promise<readonly string[]>
  /** 只返回主进程核对过的来源标识，不传递配置或凭据。 */
  readConversationSource?(provider: string): string | null
  /** 这台电脑现在能不能开遥控；不能就给上屏的原因（比如星芒以管理员身份运行）。 */
  inspectAvailability(): string | null
  /**
   * 这台 Windows 电脑登录的账号本身就带管理员权限（自带 Administrator、关了授权弹窗），能开遥控，卡片上多一句提醒。
   * 一次运行里不会变。缺省 = 不是。
   */
  alwaysElevatedAccount?: boolean
  /** 打开渠道前看一眼 Codex 命令行工具在不在；不在就给上屏的原因。缺省 = 不看，等真用到时再报。 */
  checkCodexReady?(): Promise<string | null>
  /**
   * 手机上发「状态」时报的余额（美元，YF-18）；没登录、读不到回 null。缺省 = 不报。
   * 读得慢也只等 statusBalanceTimeoutMs，过了就不带这一行，「状态」不能因为余额卡住。
   */
  readBalanceUsd?(): Promise<number | null>
  /**
   * 手机上发来的图存哪儿（YF-14）。缺省 = 不收图，收到图片照旧回只支持文字和图片那句。
   */
  imageStore?: RemoteImageStore
  onStateChanged?(snapshot: CodexRemoteSnapshot): void
}

/** 「状态」等余额最多等这么久（YF-18）。 */
const statusBalanceTimeoutMs = 3_000

export function generatePairingCode(randomInt: (maxExclusive: number) => number): string {
  return String(randomInt(1_000_000)).padStart(6, '0')
}

/** 上一条是 last，这一条用几号：往下数，过了 9999（或读回来的值不对）回到 1。 */
export function nextApprovalNumber(last: number): number {
  return Number.isSafeInteger(last) && last >= 0 && last < maxApprovalNumber ? last + 1 : 1
}

/** Codex 半路退出时手机上收到的「这一轮没做完：…」里的原因，卡片「最近一次」照抄。 */
const codexExitedReason = '电脑端的 Codex 意外退出，请重新发送。'

/** 只对这一条审批有效的随机串，放进有按钮渠道的按钮里（16 个字符，飞书按钮值里放得下）。 */
export function generateApprovalNonce(): string {
  return randomBytes(12).toString('base64url')
}

/**
 * 这次审批、这条通知是不是别的那一轮的（#1407 P3-2）。手机上「停止」以后上一轮的审批和结束通知可能晚到，
 * 这时下一轮的编号可能还没从 Codex 回来：只按对话对得上，就会挂到新一轮头上，手机上点一下「同意」，
 * 批的是已经停掉的那一轮的命令。不带编号的（老版本 Codex）照旧只按对话认。
 */
export function belongsToOtherTurn(currentTurnId: string | null, retiredTurnIds: readonly string[], turnId: unknown): boolean {
  if (typeof turnId !== 'string' || !turnId) return false
  return currentTurnId ? turnId !== currentTurnId : retiredTurnIds.includes(turnId)
}

/** 渠道开启前 1 分钟以上、或 10 分钟以前发的消息不算：星芒关着时发的指令不该在下次打开时突然执行。 */
export function isStaleInbound(sentAt: number, channelStartedAt: number, now: number): boolean {
  return sentAt < channelStartedAt - staleBeforeStartMs || sentAt < now - maxMessageAgeMs
}

/**
 * 这条旧消息是不是遥控开着的时候发的，只是电脑合盖、断网没及时收到（D66 / YKS-9）。遥控打开以前的不算：
 * 微信每次打开都从头拉，可能把上次开着时已经执行过的话再送一遍，跟它说「没有执行」就说错了。
 */
export function sentWhileOpen(sentAt: number, channelStartedAt: number): boolean {
  return sentAt >= channelStartedAt - staleBeforeStartMs
}

/**
 * 这条被当成旧消息，是不是只因为电脑上的时间快了（#1407 P3-5）：换成平台的钟再看一遍就不旧了。
 * 只用来决定给手机回不回一句提醒，消息照样不执行，时间校验本身不放宽。
 */
export function isStaleOnlyByClock(sentAt: number, channelStartedAt: number, now: number, clockAheadMs: number | undefined): boolean {
  if (clockAheadMs === undefined || !Number.isFinite(clockAheadMs) || clockAheadMs < clockAheadToleranceMs) return false
  return isStaleInbound(sentAt, channelStartedAt, now) && !isStaleInbound(sentAt, channelStartedAt - clockAheadMs, now - clockAheadMs)
}

/**
 * 「停止」「同意 / 拒绝」（打字的、卡片按钮）不用等前面光发图的那几条取完（YR-6）：取图要等平台，网不好时一张
 * 最长 30 秒、一次最多 5 张，审批可能就等过期了。先停、先答再收图，最后的样子跟按顺序来一样。别的话照旧排在图
 * 后面，交给 Codex 的那句才带得上前面的图。「同意」只在有等你同意的时候才算，不然它是一句要交给 Codex 的话。
 */
export function jumpsImageFetch(message: RemoteInbound, hasPendingApprovals: boolean): boolean {
  if (message.kind === 'approval' || message.kind === 'stop') return true
  if (message.kind !== 'text') return false
  const command = parseRemoteCommand(message.text, hasPendingApprovals).kind
  return command === 'stop' || command === 'approval'
}

/** 光发图、没带字（YR-6）：后面的「停止」「同意 / 拒绝」可以不等它取完。带字的那句可能就是要做的事，照旧得等。 */
function imageOnly(message: RemoteInbound): boolean {
  return message.kind === 'image' && !message.text?.trim()
}

/**
 * 遥控开的对话不给客户自己接的外部工具（#1407 P2-4，yoyo 10-29「按推荐」）：MCP 服务、插件、ChatGPT 应用的工具
 * 调用不一定先问人，手机上看不到也拦不住。只关这一份对话，电脑上直接用 Codex 照旧，联网搜索也不动。
 * mcpServers 是 buildRemoteMcpServerOverrides 算出来的那份。
 */
export function buildThreadStartParams(
  workspace: string,
  mcpServers: Record<string, Record<string, unknown>> = {},
  model: string | null = null,
  permission: RemotePermission = 'default',
): Record<string, unknown> {
  return {
    cwd: workspace,
    // 「手机端使用的模型」单独选了才带；不带 = Codex 照 config.toml，与电脑端相同。
    ...(model ? { model } : {}),
    approvalPolicy: remoteApprovalPolicy,
    // auto_review / guardian 会让另一个模型替人点同意；遥控只许人自己点。
    approvalsReviewer: 'user',
    sandbox: permission === 'readOnly' ? 'read-only' : 'workspace-write',
    developerInstructions,
    config: {
      'features.apps': false,
      'features.plugins': false,
      // 跟中途换档（buildRemoteSandboxPolicy）一样不开网、可写的只有这个文件夹（第三轮复查第 5 条）：不压住，Codex 照客户
      // config.toml 的 [sandbox_workspace_write] 来，客户开过联网的，手机上不问就能联网，加过的可写文件夹也能改。
      // 只压这两项：不写 /tmp 那两项是客户自己收的，照客户的。只读档用不上这张表，带着也不碍事。
      'sandbox_workspace_write.network_access': false,
      'sandbox_workspace_write.writable_roots': [],
      ...(Object.keys(mcpServers).length > 0 ? { mcp_servers: mcpServers } : {}),
    },
  }
}

/**
 * 新开的对话 Codex 回报的沙箱是不是比手机这一档宽：联网、能改文件夹以外的地方、只读档却能写。宽了第一句的 turn/start 再降下来，
 * 跟接已有对话超出这一档时一样（resumedPermissionFits）。buildThreadStartParams 已经压住了，Codex 0.169 实测回报的就是压住后的；
 * 这一道防的是哪个版本不认那两项。回报认不出的不算宽，照开对话时带的那一档：Windows 没开沙箱时 Codex 会把可写降成只读，
 * 不能因为认不出反倒用 turn/start 抬上去。
 */
export function startedSandboxExceeds(sandbox: unknown, permission: RemotePermission, workspace: string, platform: NodeJS.Platform): boolean {
  if (!isRecord(sandbox)) return false
  if (sandbox.networkAccess === true) return true
  if (sandbox.type === 'dangerFullAccess' || sandbox.type === 'externalSandbox') return true
  if (sandbox.type !== 'workspaceWrite') return false
  if (permission === 'readOnly') return true
  return Array.isArray(sandbox.writableRoots) && sandbox.writableRoots.some((root) => typeof root !== 'string' || !sameRemoteFolder(root, workspace, platform))
}

/**
 * 两档都是 on-request（跟 Codex 自己的「默认」「只读」两档一样）：沙箱里能做的不问，要出沙箱（连网、改文件夹外面、
 * 只读档里改文件）才问手机上的人。以前是 untrusted，改文件和大多数命令都要先点同意（11-19 yoyo 嫌要同意的太多）。
 */
const remoteApprovalPolicy = 'on-request'

/**
 * 开着的对话中途换了「权限」：下一句的 turn/start 带上的沙箱（Codex 0.169 的 SandboxPolicy）。工作区可写那档 Codex 自己会把
 * 对话的文件夹算进可写范围，这里不另加；两档都不开网，要连网得先问。
 */
export function buildRemoteSandboxPolicy(permission: RemotePermission): Record<string, unknown> {
  if (permission === 'readOnly') return { type: 'readOnly', networkAccess: false }
  return { type: 'workspaceWrite', writableRoots: [], networkAccess: false, excludeTmpdirEnvVar: false, excludeSlashTmp: false }
}

/**
 * 接着电脑上已有的那段对话（yoyo 2026-11-22「接对话接原的」）：不带权限，先照原对话的；原对话超出手机这一档时，
 * 第一句的 turn/start 再降下来（resumedPermissionFits）。外部工具跟新开的对话一样只在这一份里关掉，Codex 0.169 实测
 * 不会带到电脑上。excludeTurns：只要对话的设置，不把整段历史读回来。
 */
export function buildThreadResumeParams(threadId: string, mcpServers: Record<string, Record<string, unknown>> = {}): Record<string, unknown> {
  return {
    threadId,
    excludeTurns: true,
    config: {
      'features.apps': false,
      'features.plugins': false,
      ...(Object.keys(mcpServers).length > 0 ? { mcp_servers: mcpServers } : {}),
    },
  }
}

/** thread/resume 答回来的那几样：对话编号、所在文件夹、型号，还有原对话现在的权限。 */
export interface ResumedThread {
  threadId: string
  cwd: string
  model: string
  reasoningEffort: string | null
  approvalPolicy: unknown
  approvalsReviewer: unknown
  sandbox: unknown
}

export function readResumedThread(result: unknown): ResumedThread | null {
  if (!isRecord(result) || !isRecord(result.thread)) return null
  const threadId = stringField(result.thread.id)
  const cwd = stringField(result.cwd) ?? stringField(result.thread.cwd)
  const model = stringField(result.model)
  if (!threadId || !cwd || !model) return null
  return {
    threadId,
    cwd,
    model,
    reasoningEffort: stringField(result.reasoningEffort),
    approvalPolicy: result.approvalPolicy,
    approvalsReviewer: result.approvalsReviewer,
    sandbox: result.sandbox,
  }
}

/**
 * 原对话的权限在不在手机这一档里面（接对话第 10、21 句）：审批是 untrusted / on-request、只许人点同意，沙箱不比这一档宽
 * （只读档只认只读；默认档还认只在这个文件夹里可写），两档都不开网。在里面就照原对话的，不去改它；认不出的一律算超出，
 * 降到这一档。
 */
export function resumedPermissionFits(
  resumed: Pick<ResumedThread, 'approvalPolicy' | 'approvalsReviewer' | 'sandbox'>,
  permission: RemotePermission,
  workspace: string,
  platform: NodeJS.Platform,
): boolean {
  if (resumed.approvalPolicy !== 'untrusted' && resumed.approvalPolicy !== 'on-request') return false
  if (resumed.approvalsReviewer !== 'user') return false
  const sandbox = resumed.sandbox
  if (!isRecord(sandbox) || sandbox.networkAccess !== false) return false
  if (sandbox.type === 'readOnly') return true
  if (sandbox.type !== 'workspaceWrite' || permission !== 'default' || !Array.isArray(sandbox.writableRoots)) return false
  return sandbox.writableRoots.every((root) => typeof root === 'string' && sameRemoteFolder(root, workspace, platform))
}

/**
 * 两个文件夹是不是同一个：Codex 记的路径跟我们核过的写法可能差个结尾的斜杠，Windows 上还不分大小写。
 * Mac 的盘可能分大小写，这里照严的算：认不出是同一个，权限就照手机这一档降，列表里少列一段。
 */
export function sameRemoteFolder(left: string, right: string, platform: NodeJS.Platform): boolean {
  if (platform === 'win32') return path.win32.resolve(left).toLowerCase() === path.win32.resolve(right).toLowerCase()
  return path.posix.resolve(left) === path.posix.resolve(right)
}

/**
 * 接已有对话从哪一版 Codex 起开放（yoyo 2026-11-22「接对话接原的」）：0.169.0 是最早实测过的。更新的版本不按版本号挡，
 * 每次接上时由 applyRemoteRules 当场问 Codex 规矩套上了没有，没套上就明说这一版不支持（0.2.25 第三轮复查第 4 条）；
 * 以前只认 0.169.x，推荐版一抬，这个功能就对照做的客户悄悄关了。
 */
const resumeMinimumCodexVersion = [0, 169, 0] as const

/** initialize 答回来的 userAgent 是「xingmang_remote/0.169.0 (…)」。 */
export function readCodexVersion(initialize: unknown): string | null {
  if (!isRecord(initialize) || typeof initialize.userAgent !== 'string') return null
  return /^[^/\s]+\/(\d+\.\d+\.\d+)/.exec(initialize.userAgent)?.[1] ?? null
}

export function codexSupportsResume(version: string | null): boolean {
  const match = version ? /^(\d+)\.(\d+)\.(\d+)$/.exec(version) : null
  if (!match) return false
  return compareVersionNumbers([Number(match[1]), Number(match[2]), Number(match[3])], resumeMinimumCodexVersion) >= 0
}

/**
 * thread/resume 答回来的 collaborationMode 里，这份对话现在套着的是不是遥控这一段规矩。Codex 自己报的才算数，
 * 只认一字不差的；没有这一项、字段改了名、换成了别的字，都算没套上。
 */
export function remoteRulesInEffect(resumed: unknown): boolean {
  if (!isRecord(resumed) || !isRecord(resumed.collaborationMode) || !isRecord(resumed.collaborationMode.settings)) return false
  return resumed.collaborationMode.settings.developer_instructions === developerInstructions
}

/**
 * Codex 明着说不认这个请求：-32600 是方法名、字段认不出或者试验功能没开（Codex 0.171 对不认识的方法回的也是它），
 * -32602 是参数不对。这是这一版对不上，不是一时出错；等不到回执、Codex 停了这些不算（code 是 null）。
 */
export function codexRejectedRequest(error: unknown): boolean {
  return error instanceof AppServerRequestError && (error.code === -32600 || error.code === -32602)
}

/** 一段能接着聊的对话（thread/list 里的一项）：cwd 是 Codex 记的原样，标题是一行、截短的。 */
interface VisibleConversation extends ListedConversation {
  source: string
  fromPhone: boolean
}

export interface ListedConversation {
  threadId: string
  modelProvider: string
  title: string
  cwd: string
  /** 毫秒。 */
  updatedAt: number
}

/**
 * thread/list 答回来的列表：只留人在电脑上聊过的（Codex 子任务、一次性的不算），没有标题也没有第一句的不算
 * （还没说过话，没什么可接的）。标题用 Codex 起的名字，没有就用第一句话。
 */
export function readListedConversations(result: unknown): ListedConversation[] {
  if (!isRecord(result) || !Array.isArray(result.data)) return []
  const list: ListedConversation[] = []
  for (const thread of result.data) {
    if (!isRecord(thread) || thread.ephemeral === true || thread.parentThreadId) continue
    const threadId = typeof thread.id === 'string' && isCodexThreadId(thread.id) ? thread.id : null
    const cwd = stringField(thread.cwd)
    const title = conversationTitle(thread.name) ?? conversationTitle(thread.preview)
    const updatedAt = typeof thread.updatedAt === 'number' && Number.isFinite(thread.updatedAt) && thread.updatedAt > 0 ? Math.round(thread.updatedAt * 1000) : null
    const modelProvider = codexThreadProvider(thread)
    if (!threadId || !modelProvider || !cwd || !path.isAbsolute(cwd) || !title || updatedAt === null || thread.archived === true) continue
    if (list.some((entry) => entry.threadId === threadId)) continue
    list.push({ threadId, title, cwd, updatedAt, modelProvider })
  }
  return list
}

function conversationTitle(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const line = value.replace(/\s+/g, ' ').trim()
  return line ? truncateRemoteText(line, maxConversationTitleLength) : null
}

/**
 * 接着已有对话时套上的遥控规矩：Codex 的试验字段 collaborationMode（initialize 要开 experimentalApi），由
 * thread/settings/update 写进这份对话，Codex 记着、再接时原样报回来，applyRemoteRules 靠这一点核这一版认不认试验字段。
 * mode 用 default（普通对话，不是计划模式）；型号、推理强度照原对话的，不另改。
 *
 * 它只在型号自己没带「对话模式」说明时才会发给模型：Codex 先用型号名单里的 model_messages.collaboration_modes，
 * 没有才用这里写的（codex-rs core/src/context/world_state/collaboration_mode.rs）。随包名单里 GPT-6 系列都带着，所以
 * 真正把规矩送到模型的是 buildRemoteRulesContext。
 */
export function buildRemoteCollaborationMode(model: string, reasoningEffort: string | null): Record<string, unknown> {
  return { mode: 'default', settings: { model, reasoning_effort: reasoningEffort, developer_instructions: developerInstructions } }
}

/** Codex 把附加说明包成 <key>…</key> 发给模型，同一个 key 同一段字只发一次。 */
export const remoteRulesContextKey = 'xingmang_remote_rules'

/**
 * 接着已有对话时每一句 turn/start 带上的遥控规矩：Codex 的试验字段 additionalContext（同样要 experimentalApi），
 * application 这一种作为一段 developer 消息发给模型，留在这份对话的记录里，电脑上接着聊也还在（yoyo 2026-11-22 知道并
 * 同意，接对话第 10、20 句）。2026-11-30 巡检查出 collaborationMode 里的规矩在 GPT-6 系列上被型号自带的说明顶掉、
 * 模型收不到；这一项 Codex 0.169.0、0.171.0、0.172.0 在沙箱里用 gpt-6.2-sol 和 gpt-5.5 都实测送到了，同一段每句都带
 * 也只发一次，Codex 重开以后电脑上再接，记录里也还在。
 */
export function buildRemoteRulesContext(): Record<string, { value: string; kind: 'application' }> {
  return { [remoteRulesContextKey]: { value: developerInstructions, kind: 'application' } }
}

/** 只有本次显式选择且仍在使用该文件夹，才有可续接的目标。 */
export function resolveChosenConversation<T extends { cwd: string }>(selected: T | null, workspace: string | null, platform: NodeJS.Platform): T | null {
  return selected && workspace && sameRemoteFolder(selected.cwd, workspace, platform) ? selected : null
}

/** 文件夹的名字（最后一段），手机上「对话」列表里用。 */
function remoteFolderName(folder: string, platform: NodeJS.Platform): string {
  return (platform === 'win32' ? path.win32 : path.posix).basename(folder) || folder
}

/** 接不上电脑页上选的那段对话：reply 是发到手机上的那句（第 26、27 句）。 */
class RemoteConversationError extends Error {
  constructor(readonly reply: string, cause?: unknown) {
    super(reply, cause === undefined ? undefined : { cause })
    this.name = 'RemoteConversationError'
  }
}

/** Codex `config/read` 答回来的生效配置里的 model（就是电脑上 Codex 现在用的那个）；没配、读不出是 null。 */
export function configuredCodexModel(configRead: unknown): string | null {
  const config = isRecord(configRead) && isRecord(configRead.config) ? configRead.config : null
  return config && typeof config.model === 'string' && config.model ? config.model : null
}

function mcpServerTable(config: unknown): Record<string, unknown> | null {
  return isRecord(config) && isRecord(config.mcp_servers) ? config.mcp_servers : null
}

function mcpServerTransport(server: unknown): Record<string, string> | null {
  if (!isRecord(server)) return null
  if (typeof server.command === 'string') return { command: server.command }
  if (typeof server.url === 'string') return { url: server.url }
  return null
}

/**
 * Turns Codex's `config/read` answer for the workspace (`includeLayers: true`)
 * into a `mcp_servers` override that switches every configured server off.
 *
 * Codex only knows servers by name, and merges an override into the layers
 * instead of replacing the table, so each name has to be listed. Disabled
 * layers count too: a project `.codex/config.toml` in a folder Codex has not
 * trusted yet is a disabled layer here, and thread/start with workspace-write
 * trusts that folder on the spot and loads it. Codex refuses the whole config
 * when an override names a server that has no command or url, so a server that
 * only such a layer defines carries its own command or url along: valid before
 * the folder is trusted, unchanged after. Without layers (an older Codex), the
 * effective config's servers are used.
 */
export function buildRemoteMcpServerOverrides(configRead: unknown): Record<string, Record<string, unknown>> {
  const response = isRecord(configRead) ? configRead : {}
  const layers: unknown[] = Array.isArray(response.layers) ? response.layers : [{ config: response.config, disabledReason: null }]
  const active = new Set<string>()
  const inactive = new Map<string, Record<string, string>>()
  // Codex lists layers from the highest precedence down; the first command or url seen wins, as it does in Codex.
  for (const layer of layers) {
    if (!isRecord(layer)) continue
    const servers = mcpServerTable(layer.config)
    if (!servers) continue
    const disabled = layer.disabledReason !== null && layer.disabledReason !== undefined
    for (const [name, server] of Object.entries(servers)) {
      if (!disabled) active.add(name)
      else if (!inactive.has(name)) {
        const transport = mcpServerTransport(server)
        if (transport) inactive.set(name, transport)
      }
    }
  }
  const entries: Array<[string, Record<string, unknown>]> = [...active].map((name) => [name, { enabled: false }])
  for (const [name, transport] of inactive) {
    if (!active.has(name)) entries.push([name, { ...transport, enabled: false }])
  }
  // fromEntries, not assignment: a server called "__proto__" must stay an own key and be switched off like the rest.
  return Object.fromEntries(entries)
}

/** 渠道凭据（JSON）里的字符串值都当要遮住的原值：App Secret、机器人令牌。 */
export function collectCredentialSecrets(credential: string | null): string[] {
  if (!credential) return []
  let parsed: unknown
  try {
    parsed = JSON.parse(credential)
  } catch {
    return [credential]
  }
  const secrets: string[] = []
  function visit(value: unknown, depth: number): void {
    if (depth > 4) return
    if (typeof value === 'string' && value.length >= 8) secrets.push(value)
    else if (Array.isArray(value)) for (const entry of value) visit(entry, depth + 1)
    else if (isRecord(value)) for (const entry of Object.values(value)) visit(entry, depth + 1)
  }
  visit(parsed, 0)
  return secrets
}

/** 选给遥控用的文件夹：要是存在的目录，不能是主目录、盘根、桌面这类「一份配置管全电脑」的地方。 */
export function validateRemoteWorkspace(directory: unknown, homeDirectory: string, platform: NodeJS.Platform): string {
  if (typeof directory !== 'string' || !path.isAbsolute(directory) || directory.length > 4096) {
    throw new Error('请选择一个文件夹。')
  }
  const kind = classifyWorkspace(directory, { platform, home: homeDirectory })
  if (kind) throw new Error(`该文件夹是${sensitiveWorkspaceLabel(kind)}，无法用于遥控，请选择具体的项目文件夹。`)
  let info: fs.Stats
  try {
    info = fs.statSync(directory)
  } catch {
    throw new Error('该文件夹已不存在，请重新选择。')
  }
  if (!info.isDirectory()) throw new Error('请选择一个文件夹。')
  return path.resolve(directory)
}

function stringField(value: unknown): string | null {
  return typeof value === 'string' && value ? value : null
}

export interface ApprovalDisplayOptions {
  homeDirectory: string
  platform: NodeJS.Platform
  secrets: readonly string[]
}

function displayPath(value: string, options: ApprovalDisplayOptions): string {
  return remoteDisplayPath(value, options.homeDirectory, options.platform)
}

/** 一份权限申请里手机上逐条显示、同意后也只授予的那几样。 */
export interface RequestedPermissions {
  network: boolean
  read: string[]
  write: string[]
}

/** null 和缺省都算没要；其余的只认非空字符串数组。 */
function readPathList(value: unknown): string[] | null {
  if (value === null || value === undefined) return []
  if (!Array.isArray(value)) return null
  return value.every((entry): entry is string => typeof entry === 'string' && entry.length > 0) ? value : null
}

function hasOnlyKeys(record: Record<string, unknown>, allowed: readonly string[]): boolean {
  return Object.entries(record).every(([key, value]) => allowed.includes(key) || value === null || value === undefined)
}

/**
 * Codex (checked against 0.164.0) also spells the legacy read/write roots as
 * `entries`, and the protocol prefers `entries` when both are present. An
 * `entries` list is only accepted when it is exactly those same plain paths
 * with the same access, so nothing the phone does not show (the whole disk, a
 * glob, a deny rule) can ride along on one "同意".
 */
function entriesMirrorPaths(entries: unknown, read: readonly string[], write: readonly string[]): boolean {
  if (entries === null || entries === undefined) return true
  if (!Array.isArray(entries)) return false
  const listed = { read: new Set<string>(), write: new Set<string>() }
  for (const entry of entries) {
    if (!isRecord(entry) || !hasOnlyKeys(entry, ['path', 'access']) || !isRecord(entry.path)) return false
    const target = entry.path
    if (target.type !== 'path' || !hasOnlyKeys(target, ['type', 'path']) || typeof target.path !== 'string') return false
    if (entry.access === 'read' && read.includes(target.path)) listed.read.add(target.path)
    else if (entry.access === 'write' && write.includes(target.path)) listed.write.add(target.path)
    else return false
  }
  return read.every((entry) => listed.read.has(entry)) && write.every((entry) => listed.write.has(entry))
}

/**
 * 权限申请拆成手机上能一条条显示的样子（严重-2 / #1407 P2-3）。显示不全的申请整份不认，返回 null，
 * 由调用方直接拒：带着显示不出来的字段（整个硬盘、通配、扫描深度、以后协议新加的项）、路径超过一屏能列的条数，
 * 或者什么都没要（手机上会是一张空白卡片）。
 */
export function readRequestedPermissions(permissions: unknown): RequestedPermissions | null {
  if (!isRecord(permissions) || !hasOnlyKeys(permissions, ['network', 'fileSystem'])) return null
  let network = false
  if (permissions.network !== null && permissions.network !== undefined) {
    if (!isRecord(permissions.network) || !hasOnlyKeys(permissions.network, ['enabled'])) return null
    network = permissions.network.enabled === true
  }
  let read: string[] = []
  let write: string[] = []
  const fileSystem = permissions.fileSystem
  if (fileSystem !== null && fileSystem !== undefined) {
    if (!isRecord(fileSystem) || !hasOnlyKeys(fileSystem, ['read', 'write', 'entries'])) return null
    const readList = readPathList(fileSystem.read)
    const writeList = readPathList(fileSystem.write)
    if (!readList || !writeList || readList.length + writeList.length > maxFileLines) return null
    if (!entriesMirrorPaths(fileSystem.entries, readList, writeList)) return null
    read = [...readList]
    write = [...writeList]
  }
  if (!network && read.length === 0 && write.length === 0) return null
  return { network, read, write }
}

function describePermissions(requested: RequestedPermissions, options: ApprovalDisplayOptions): string {
  const lines: string[] = []
  if (requested.network) lines.push('联网')
  for (const entry of requested.write) lines.push(`写：${displayPath(entry, options)}`)
  for (const entry of requested.read) lines.push(`读：${displayPath(entry, options)}`)
  return lines.join('\n')
}

/** 这份权限申请能不能在手机上一字不落地显示出来：不能就不问人，直接拒，截断了再问等于让人签看不全的字。 */
export function permissionsShowInFull(permissions: unknown, options: ApprovalDisplayOptions): boolean {
  const requested = readRequestedPermissions(permissions)
  return requested !== null && redactRemoteText(describePermissions(requested, options), options).length <= maxSummaryLength
}

export type CommandApprovalKind = Extract<RemoteApprovalKind, 'command' | 'terminal-input' | 'network'>

/**
 * Codex 的 commandExecution 审批分三种（对过 0.164.0）：跑命令；往已经开着的程序里输入（kind 是 writeStdin，
 * command 是 write_stdin 加要输入的内容）；连网站（带 networkApprovalContext，这时 command、cwd 都是空的）。
 */
export function commandApprovalKind(params: Record<string, unknown>): CommandApprovalKind {
  if (networkApprovalHost(params)) return 'network'
  return params.kind === 'writeStdin' ? 'terminal-input' : 'command'
}

function networkApprovalHost(params: Record<string, unknown>): string | null {
  return isRecord(params.networkApprovalContext) ? stringField(params.networkApprovalContext.host) : null
}

function isCommandApprovalKind(kind: RemoteApprovalKind): kind is CommandApprovalKind {
  return kind === 'command' || kind === 'terminal-input' || kind === 'network'
}

/** 命令那三种审批卡片上的正文：命令原文、Codex 给的 write_stdin 原样、要连的网址。 */
function commandApprovalSummary(kind: CommandApprovalKind, params: Record<string, unknown>): string {
  return (kind === 'network' ? networkApprovalHost(params) : stringField(params.command)) ?? ''
}

export type CommandDisplay = 'full' | 'too-long' | 'blank'

/**
 * 命令那三种审批能不能在手机上一字不落地显示出来（#1407 P3-2）。跟权限申请一样，显示不全就不问人：
 * 截掉的尾巴可能正是要命的那一截，点「同意」的人根本没看到它。什么都显示不出来的也不问。
 */
export function inspectCommandDisplay(kind: CommandApprovalKind, params: Record<string, unknown>, options: ApprovalDisplayOptions): CommandDisplay {
  const summary = redactRemoteText(commandApprovalSummary(kind, params), options)
  if (!summary.trim()) return 'blank'
  return summary.length <= maxSummaryLength ? 'full' : 'too-long'
}

/**
 * 改动内容里加了、删了多少行。对过 Codex rust-v0.167.0 的 item_builders.rs：新建、删除给的是整份内容，
 * 改给的是不带文件头的统一 diff（挪位置的后面另接一行「Moved to: …」），只数 @@ 之后以 + / - 开头的行。
 */
export function countChangedLines(kind: 'add' | 'delete' | 'update', diff: string): { added: number; removed: number } {
  if (kind !== 'update') {
    const lines = diff ? diff.split('\n').length - (diff.endsWith('\n') ? 1 : 0) : 0
    return kind === 'add' ? { added: lines, removed: 0 } : { added: 0, removed: lines }
  }
  let added = 0
  let removed = 0
  let inHunk = false
  for (const line of diff.split('\n')) {
    if (line.startsWith('@@')) inHunk = true
    else if (inHunk && line.startsWith('+')) added += 1
    else if (inHunk && line.startsWith('-')) removed += 1
  }
  return { added, removed }
}

/**
 * Codex fileChange 条目里的一个文件（FileUpdateChange：path、kind、diff）翻成改文件卡片要列的样子，
 * 路径还是原样，显示时再换 ~。kind 认不出（老版本 Codex）只留路径，diff 不是字符串就不带行数。
 */
export function readFileChange(change: unknown): RemoteFileChangeLine | null {
  if (!isRecord(change) || typeof change.path !== 'string' || !change.path) return null
  const kind = isRecord(change.kind) ? change.kind : null
  const type = kind?.type === 'add' || kind?.type === 'delete' || kind?.type === 'update' ? kind.type : null
  const movePath = type === 'update' ? stringField(kind?.move_path) : null
  const counts = type && typeof change.diff === 'string' ? countChangedLines(type, change.diff) : null
  return { path: change.path, kind: type, ...(movePath ? { movePath } : {}), ...(counts ?? {}) }
}

/**
 * Codex 计划里正在做的那一步（YF-18）。turn/plan/updated 每次送整张计划（rust-v0.167.0 v2
 * TurnPlanUpdatedNotification：plan 是 { step, status } 的数组，status 是 pending / inProgress / completed），
 * 取第一条 inProgress 的；一条都没有（还没开始、都做完了、送来的不认得）是 null，「状态」里就不写「做到…」。
 */
export function currentPlanStep(plan: unknown): string | null {
  if (!Array.isArray(plan)) return null
  for (const entry of plan) {
    if (isRecord(entry) && entry.status === 'inProgress' && typeof entry.step === 'string' && entry.step.trim()) return entry.step.trim()
  }
  return null
}

/**
 * turn/plan/updated 送来的整张计划（YF-15），认得出的每一步都留下、按原来的先后；认不出的那条跳过。
 * 字的脱敏、截短在发出去之前做。
 */
export function readPlanSteps(plan: unknown): RemoteProgressStep[] {
  if (!Array.isArray(plan)) return []
  const steps: RemoteProgressStep[] = []
  for (const entry of plan) {
    if (!isRecord(entry) || typeof entry.step !== 'string' || !entry.step.trim()) continue
    if (entry.status !== 'completed' && entry.status !== 'inProgress' && entry.status !== 'pending') continue
    steps.push({ text: entry.step.trim(), status: entry.status })
  }
  return steps
}

/** 记下这一轮真改成了的文件（YF-16）：同一个文件改几次只算一个。 */
export function noteChangedFiles(turn: { changedFiles: string[] }, files: readonly RemoteFileChangeLine[]): void {
  for (const file of files) {
    const path = file.movePath ?? file.path
    if (!turn.changedFiles.includes(path)) turn.changedFiles.push(path)
  }
}

/** 做完小结只写文件名（YF-16）：Codex 给的路径 Windows、Mac 两种分隔符都可能有。 */
export function remoteFileName(path: string): string {
  const parts = path.split(/[\\/]/).filter(Boolean)
  return parts[parts.length - 1] ?? path
}

/**
 * 改文件卡片的正文（#1407）。以前整段拼好再截到上限，路径一长，截掉的正是最后的「另外还有」和「可写范围」，
 * 客户看到半截路径，以为要改的就这些。现在只列整条放得下的文件，其余都算进「另外还有」，「可写范围」整行留在最后。
 * 「可写范围」那一行自己都放不下就返回 null，由调用方不问直接拒，跟显示不全的权限申请一样。
 */
export function buildFileChangeSummary(params: Record<string, unknown>, changedFiles: readonly RemoteFileChangeLine[], options: ApprovalDisplayOptions): string | null {
  const grantRoot = stringField(params.grantRoot)
  const tail = grantRoot ? [`可写范围：${displayPath(grantRoot, options)}`] : []
  for (let shown = Math.min(changedFiles.length, maxFileLines); shown >= 0; shown -= 1) {
    const lines = changedFiles.slice(0, shown).map((change) => formatFileChangeLine({
      ...change,
      path: displayPath(change.path, options),
      ...(change.movePath ? { movePath: displayPath(change.movePath, options) } : {}),
    }))
    if (changedFiles.length > shown) lines.push(`另有 ${changedFiles.length - shown} 个文件`)
    const summary = [...lines, ...tail].join('\n')
    // 量的是脱敏以后的长度：手机上显示的就是那个。
    if (redactRemoteText(summary, options).length <= maxSummaryLength) return summary
  }
  return null
}

/** Codex 发来的审批请求翻成渠道无关、已脱敏截断的样子。 */
export function buildApprovalRequest(
  approvalId: string,
  nonce: string,
  kind: RemoteApprovalKind,
  params: Record<string, unknown>,
  changedFiles: readonly RemoteFileChangeLine[],
  options: ApprovalDisplayOptions,
): RemoteApprovalRequest {
  const redact = (text: string) => redactRemoteText(text, {
    secrets: options.secrets,
    homeDirectory: options.homeDirectory,
    platform: options.platform,
  })
  let summary = ''
  if (isCommandApprovalKind(kind)) summary = commandApprovalSummary(kind, params)
  else if (kind === 'file-change') summary = buildFileChangeSummary(params, changedFiles, options) ?? ''
  else {
    const requested = readRequestedPermissions(params.permissions)
    summary = requested ? describePermissions(requested, options) : ''
  }
  const cwd = stringField(params.cwd)
  const reason = stringField(params.reason)
  return {
    approvalId,
    nonce,
    kind,
    summary: truncateRemoteText(redact(summary), maxSummaryLength),
    ...(cwd ? { cwd: truncateRemoteText(redact(displayPath(cwd, options)), 300) } : {}),
    ...(reason ? { reason: truncateRemoteText(redact(reason), maxReasonLength) } : {}),
  }
}

/**
 * 同意以后只授予手机上显示过的那几样，形状照 GrantedPermissionProfile。只给旧的 read / write 两张表、
 * 不带 entries：协议在没有 entries 时才看这两张表，给出去的就是显示过的那几条路径。
 */
export function grantRequestedPermissions(requested: RequestedPermissions): Record<string, unknown> {
  const granted: Record<string, unknown> = {}
  if (requested.network) granted.network = { enabled: true }
  if (requested.read.length > 0 || requested.write.length > 0) {
    granted.fileSystem = {
      read: requested.read.length > 0 ? [...requested.read] : null,
      write: requested.write.length > 0 ? [...requested.write] : null,
    }
  }
  return granted
}

/** Codex 报的这一轮出了什么错（TurnError 里分类要用的那几样）。 */
interface TurnFailure {
  message: string | null
  additionalDetails: string | null
  codexErrorInfo: unknown
}

function readTurnFailure(error: unknown): TurnFailure | null {
  if (!isRecord(error)) return null
  const message = stringField(error.message)
  const additionalDetails = stringField(error.additionalDetails)
  if (!message && !additionalDetails && error.codexErrorInfo === undefined) return null
  return { message, additionalDetails, codexErrorInfo: error.codexErrorInfo }
}

interface TurnState {
  id: string | null
  // 选中的对话在等待恢复时就占用。只有交给引擎之后才接收这轮的通知。
  threadId: string | null
  early?: Array<{ method: string; params: Record<string, unknown> }>
  epoch: number
  /** 收到这一句的时间：「状态」里的「已经多久」、做完小结里的「用时」都从这里算（YF-18、YF-16）。 */
  startedAt: number
  /** Codex 计划里正在做的那一步（turn/plan/updated 里 inProgress 的那条），没报过计划是 null。 */
  step: string | null
  /** 这一轮真改成了的文件（fileChange 条目 completed），原样路径、去重、按先后。 */
  changedFiles: string[]
  finalAnswer: string | null
  lastMessage: string | null
  error: TurnFailure | null
  /** 请 Codex 停过这一轮（「停止」、关遥控这些）：再来要同意的一律拒绝，它以「停了」收场时不重复说「已停止。」。没停成时改回 false（M01）。 */
  stoppedByUser: boolean
  /** 正在等 Codex 答应停下的那一次（M01）：电脑上、手机上同时点「停止」时共用这一次，不重复打断、不重复说「已停止。」。 */
  stopping: Promise<StopTurnOutcome> | null
  /** 这一轮最先记下的结果（settleTurn）；还没结果是 null。等停下的回执时用它看这一轮是怎么收场的（M01）。 */
  settledAs: Exclude<CodexRemoteLastRequestSnapshot['state'], 'running'> | null
  /** 上一次有动静起算的「卡死」计时；每条通知、每次问审批都重新起算（noteTurnProgress）。 */
  stallTimer: NodeJS.Timeout | null
  /** Codex 最近一次报的整张计划（YF-15）；没报过是空的。 */
  plan: RemoteProgressStep[]
  progress: TurnProgress
}

/**
 * 请 Codex 停下这一轮以后怎么样了（M01）。stopped：停了，该跟手机说「已停止。」；settled：等回执的这一会儿它自己
 * 有了别的结果（做完、没做完、Codex 没了），或者别处正在停、会由那边说，这边不用再说什么；running：Codex 没答应
 * （回了错、10 秒没回），这一轮照旧在做。
 */
type StopTurnOutcome = 'stopped' | 'settled' | 'running'

/** 这一轮发到手机上的进度（YF-15）。 */
interface TurnProgress {
  /** 进度卡「停止」按钮里带的随机串，只对这一轮有效。 */
  nonce: string
  /** 飞书进度卡的编号；还没发出去是 null。 */
  handle: string | null
  /** 发卡、更新卡一个接一个来：先发的更新不会盖掉后来的，最后那次「做完了」总是最后到。 */
  chain: Promise<void>
  /** 上一次往队里放发卡、更新的时间，换步时按它限速。 */
  lastQueuedAt: number
  /** 下一次发进度的计时和它到点的时间。 */
  timer: NodeJS.Timeout | null
  timerAt: number
  /** 上一次发出去的计划，跟新来的一样就不更新。 */
  planKey: string
  /** 这一轮已经有结果了：不再发「正在处理」，最后那次更新排过了。 */
  ended: boolean
}

function newTurnProgress(): TurnProgress {
  return { nonce: generateApprovalNonce(), handle: null, chain: Promise.resolve(), lastQueuedAt: 0, timer: null, timerAt: 0, planKey: '', ended: false }
}

/** 渠道能不能原地更新进度卡（飞书能，微信不能）。 */
function progressCards(adapter: RemoteChannelAdapter | null): adapter is RemoteChannelAdapter & Required<Pick<RemoteChannelAdapter, 'sendProgress' | 'updateProgress'>> {
  return Boolean(adapter?.sendProgress && adapter.updateProgress)
}

interface ChannelRuntime {
  id: RemoteChannelId
  adapter: RemoteChannelAdapter | null
  status: RemoteChannelStatus
  enabled: boolean
  startedAt: number
  acceptAfter?: number
  pairing: {
    code: string
    startedAt: number
    expiresAt: number
    failures: number
    timer: NodeJS.Timeout
    /** 挂满 pairingQuietMs 时推一份快照，卡片上那句「还没收到消息」才出得来。 */
    quietTimer: NodeJS.Timeout
  } | null
  /** 上一个配对码错满次数作废了，电脑卡片上要说一声，直到重新开始配对、取消或关掉渠道（D66 / YKS-21）。 */
  pairingLocked: boolean
  /**
   * 这次打开以后平台送来过什么（YF-2）：一条都没有、只有群里的、有过私聊。只记有没有，不记谁发的、发了什么；
   * 只用来在电脑卡片上说配对码为什么没反应，手机那边照旧不回陌生人。
   */
  inboundSeen: RemoteInboundSeen
  peer: RemotePeer | null
  replyContext?: string
  /**
   * 处理过的消息编号，最多 seenMessageLimit 条。关掉再开、重新连接都不清（YR-2）：微信每次连上都从头拉，
   * 刚做过的话会再送一遍，清了就会再做一遍。平台的消息编号不会重复，换了人也不用清。
   */
  seen: Set<string>
  idleTimer: NodeJS.Timeout | null
  inbox: Promise<void>
  /** 收件队列里除了光发图的那几条（imageOnly），到这一刻收到的都处理完了；「停止」「同意 / 拒绝」只等它（YR-6）。 */
  inboxExceptImages: Promise<void>
  /**
   * 把话交给 Codex 的那几步（startTurn），一个渠道一次一份。不在收件队列里排（D66 / YKS-3），但前一轮刚被「停止」、
   * 回执还在路上时，后一轮要等它补完那次打断再交，同一个对话里不会两轮叠在一起。
   */
  handoff: Promise<void>
  outbox: Promise<void>
  /**
   * 关遥控时加一（M14）：排进发件队时记下的这个数跟轮到它时不一样，就是关之前排的，不再发。不加这一道，
   * 电脑上已经关了、手机也收到「已关闭」，前面排着的回答、进度卡还会一条条发出去。
   */
  outboxEpoch: number
  /** 账号或绑定切换后不再回写上一位收件人的卡片。 */
  peerEpoch: number
  threadId: string | null
  /**
   * 这份对话现在用的是「手机端使用的模型」单独选的哪个；null = 跟电脑上的 Codex 一样。只在 threadId 有值时算数：
   * 开对话时记下，手机上下一句交给 Codex 前跟设置比一比，不一样才在 turn/start 里改（handTurnToCodex）。
   */
  threadModel: string | null
  /**
   * 这份对话现在用的是「权限」哪一档；跟 threadModel 一样，只在 threadId 有值时算数，不一样才在 turn/start 里改。
   * exceeds：接着的是电脑上已有的对话，它原来的权限超出手机这一档（resumedPermissionFits），或者新开的对话 Codex 回报的
   * 比这一档宽（startedSandboxExceeds），第一句就降下来。
   */
  threadPermission: RemotePermission | 'exceeds'
  /**
   * 这份对话是接着电脑上已有的那段（resumeConversation）：每一句的 turn/start 都带上遥控规矩的附加说明
   * （buildRemoteRulesContext）。跟 threadModel 一样，只在 threadId 有值时算数。新开的对话规矩在 thread/start 里，不另带。
   */
  threadResumed: boolean
  /** 手机上最近一次发「对话」列出来的那几段，「对话 N」照这个次序认；还没列过是 null。 */
  conversationChoices: VisibleConversation[] | null
  /** 手机上最近一次发「文件夹」列出来的那几个（M18），「文件夹 N」照这份认；还没列过是 null，照电脑上现在的单子认。 */
  folderChoices: string[] | null
  /** 原来的对话不是手机上发「新对话」丢的（dropThread）：下次开新对话时先说一声（D66 / YKS-16）。 */
  threadLost: boolean
  /** 上一次回「这条是 N 分钟前发的」的时间（noticeStale），0 = 还没回过；收到一条照常处理的消息就清零。 */
  staleNoticeAt: number
  turn: TurnState | null
  /** 最近结束的几轮的编号（retireTurn）。 */
  retiredTurnIds: string[]
  /**
   * 这次打开以后最后一句交给 Codex 的话，手机上发「重试」时再发一次（YF-22）。只在内存里，关了遥控、换了人就不要了：
   * 下次打开时发「重试」，不该把上次开着时的话翻出来执行。
   */
  lastPrompt: string | null
  /** 上一句是换文件夹前说的、换的时候扔掉了（M06）：「重试」回「文件夹已切换」，不回「没有可以重发的」。 */
  lastPromptLeftBehind: boolean
  /** 上一句带着交给 Codex 的图（YF-14），「重试」时一起重发；下一句交出去、关遥控、换人时删掉。 */
  lastPromptImages: string[]
  /**
   * 只发了图、还没说要做什么时攒着的图（YF-14），下一句话交给 Codex 时一起带上，最多 remoteImagesPerPrompt 张。
   * 发「新对话」、关遥控、换人时删掉。跟一句没收下的话一起发来的图不留在这里（M05，见 runPrompt）。
   */
  pendingImages: string[]
  /**
   * 做完了、却没送到手机的那条回答（M03），等手机那头通了补发。只在内存里，最多留 undeliveredAnswerTtlMs；
   * 关遥控、换人、解绑时扔掉，送到了也扔掉。
   */
  undeliveredAnswer: UndeliveredAnswer | null
  /** 正在补发的那一次（M03）：连上了和手机来消息碰在一起时，后到的等这一次的结果，不再发一遍。 */
  answerResend: Promise<AnswerResendResult | null> | null
}

/** 补发了一次（M03）：送没送到，补发的是不是最后一句的回答（UndeliveredAnswer.latest）。 */
interface AnswerResendResult {
  sent: boolean
  latest: boolean
}

interface UndeliveredAnswer {
  /** 已确认送达的段落立即移除，重连时只补发余下的部分。 */
  remaining: string[]
  /** 回答是给谁的：只补发给这个人。 */
  peerUserId: string
  at: number
  /**
   * 是不是最后一句交给 Codex 的话的回答：是的话手机上发「重试」只补发、不让 Codex 再做一遍。之后又交给 Codex
   * 一句新的（这时补发没成）就不是了，「重试」照常重做那句新的。
   */
  latest: boolean
}

export type RemoteInboundSeen = 'none' | 'group' | 'direct'

interface PendingApproval {
  id: string
  nonce: string
  channel: RemoteChannelId
  threadId: string
  timer: NodeJS.Timeout
  /** 到点没回的自动拒绝传 expired，卡片上写「没回，已自动拒绝」（YK-8）；别的拒绝写「已拒绝」。 */
  settle(decision: RemoteApprovalDecision, outcome?: RemoteApprovalOutcome): void
}

/** 渠道能不能把审批卡改成处理过的样子（YK-8，飞书能，微信不能）。 */
function approvalCards(adapter: RemoteChannelAdapter | null): adapter is RemoteChannelAdapter & Required<Pick<RemoteChannelAdapter, 'sendApproval' | 'updateApproval'>> {
  return Boolean(adapter?.sendApproval && adapter.updateApproval)
}

function emptyRuntime(id: RemoteChannelId): ChannelRuntime {
  return {
    id,
    adapter: null,
    status: { state: 'stopped' },
    enabled: false,
    startedAt: 0,
    pairing: null,
    pairingLocked: false,
    inboundSeen: 'none',
    peer: null,
    seen: new Set(),
    idleTimer: null,
    inbox: Promise.resolve(),
    inboxExceptImages: Promise.resolve(),
    handoff: Promise.resolve(),
    outbox: Promise.resolve(),
    outboxEpoch: 0,
    peerEpoch: 0,
    threadId: null,
    threadModel: null,
    threadPermission: 'default',
    threadResumed: false,
    conversationChoices: null,
    folderChoices: null,
    threadLost: false,
    staleNoticeAt: 0,
    turn: null,
    retiredTurnIds: [],
    lastPrompt: null,
    lastPromptLeftBehind: false,
    lastPromptImages: [],
    pendingImages: [],
    undeliveredAnswer: null,
    answerResend: null,
  }
}

/** 取图失败时手机上收到的那句（YF-14）：没开权限那句只有飞书会碰到。 */
function imageProblemMessage(channel: RemoteChannelId, reason: 'too-large' | 'permission' | 'failed'): string {
  if (reason === 'too-large') return remoteMessages.imageTooLarge
  if (reason === 'permission' && channel === 'feishu') return remoteMessages.imagePermissionFeishu
  return remoteMessages.imageFailed
}

/**
 * 配对码挂满 pairingQuietMs 还没收到过私聊时，快照里带上 quiet（YF-2）：一条都没收到多半是平台后台没配好，
 * 只收到群里的是发错了地方。收到过私聊（哪怕不是配对码）就不说，错码另有「错了 N 次」。
 */
export function pairingQuietField(pairingStartedAt: number, inboundSeen: RemoteInboundSeen, now: number): { quiet?: 'nothing' | 'group-only' } {
  if (inboundSeen === 'direct' || now - pairingStartedAt < pairingQuietMs) return {}
  return { quiet: inboundSeen === 'group' ? 'group-only' : 'nothing' }
}

/** 「最近一次」交给界面的那份（YF-13）：认同一轮用的 turn 不出主进程，没原因时不带 reason。 */
export function lastRequestSnapshot(entry: { receivedAt: number; state: CodexRemoteLastRequestSnapshot['state']; reason: string | null }): CodexRemoteLastRequestSnapshot {
  return { receivedAt: entry.receivedAt, state: entry.state, ...(entry.reason ? { reason: entry.reason } : {}) }
}

/**
 * 托盘「打开手机遥控」能直接打开的渠道（YF-8）：选好了文件夹，渠道有凭据、配对过人，还没开着。
 * 没配对过的不算：打开以后还得回电脑上点「开始配对」，从托盘开它没用。
 */
/**
 * Mac 闲时装更新（#1380）为手机遥控等不等、怎么等（YK-2、YR-3）：
 * - 'drops'：开着的渠道重开星芒后连不回去（没开「打开星芒时自动打开遥控」），这次运行就不闲时装。
 * - 'busy'：重开会自己连回去，可手上有活、有等你同意的，或者 remoteIdleInstallQuietMs 内手机上来过消息：先等等。
 * - null：没开着，或者重开就连回去、手上也没事，可以装。
 *
 * 开了自动打开也只替配对过人的渠道连（enableReadyChannels），开着还没配对的渠道重开后是关的；这里不另算它：
 * 没配对就没人能从手机上用它，配对码要在电脑上点出来，重开丢掉的只是一个还没人能用的开关。
 * 电脑上的钟往回调过时按绝对值算，跟 staleNoticedRecently 一样，免得一调就挡上几个小时。
 */
export function resolveRemoteIdleInstallHold(input: {
  enabled: boolean
  autoStart: boolean
  working: boolean
  lastPhoneMessageAt: number | null
  now: number
}): 'drops' | 'busy' | null {
  if (!input.enabled) return null
  if (!input.autoStart) return 'drops'
  if (input.working) return 'busy'
  if (input.lastPhoneMessageAt !== null && Math.abs(input.now - input.lastPhoneMessageAt) < remoteIdleInstallQuietMs) return 'busy'
  return null
}

export function remoteChannelsReadyToEnable(snapshot: Pick<CodexRemoteSnapshot, 'workspaceDirectory' | 'channels'>): RemoteChannelId[] {
  if (!snapshot.workspaceDirectory) return []
  return remoteChannelIds.filter((id) => {
    const channel = snapshot.channels[id]
    return channel.hasCredential && channel.boundPeer !== null && !channel.enabled
  })
}

function errorMessage(error: unknown, fallback: string): string {
  return error instanceof Error && error.message ? error.message : fallback
}

/** 排在发件队里、轮到时遥控已经关过的那条（M14）：不发，按没发出去交回。 */
class RemoteSendDroppedError extends Error {
  constructor() {
    super('remote channel closed before this message was sent')
  }
}

export class CodexRemoteService {
  private readonly runtimes: Record<RemoteChannelId, ChannelRuntime>
  private readonly pending = new Map<string, PendingApproval>()
  private readonly fileChanges = new Map<string, RemoteFileChangeLine[]>()
  /** 上一条审批的编号；null = 这次打开星芒还没从设置里读过。 */
  private lastApprovalNumber: number | null = null
  /** 正在用的那份 Codex 是哪个版本（initialize 的 userAgent）；读不出是 null。接已有对话从 0.169 起开放。 */
  private codexVersion: string | null = null
  /**
   * 这次开着星芒时，哪一版 Codex 接对话时核出规矩套不上（applyRemoteRules）：之后列对话、选对话都直接说不支持，
   * 不再一次次接上去试。只记在内存里，重开星芒或者换了版本再核一遍。
   */
  private resumeUnconfirmedVersion: string | null = null
  /** 电脑页「选择对话」最近一次列出来的那几段：选的时候只认这里有的，文件夹也从这里拿（渲染层只给编号，I5）。 */
  private listedConversations = new Map<string, VisibleConversation>()
  /** 遥控关着时临时起的那份 Codex 是哪个版本（withListingCodex）。 */
  private listedVersion: string | null = null
  private revision = 0
  private emittedRevision = 0
  /**
   * turn/start 等满 60 秒没回执、这边已经放弃了的对话（M02）。Codex 可能已经照做、回执只是晚了：这份对话再冒出哪一轮
   * 的动静，就补一次打断，不让它在手机看不见的地方接着跑、接着扣钱。
   */
  private readonly abandonedTurnThreads = new Set<string>()
  private readonly handoffs = new Map<string, Promise<void>>()
  /** 正在换文件夹、换对话的那几次（M07）：手机上这时发来的话等它们换完再开这一轮。 */
  private readonly folderSwitches = new Set<Promise<void>>()
  private codex: CodexAppServerClient | null = null
  private codexStarting: Promise<CodexAppServerClient> | null = null
  private codexEpoch = 0
  // 磁盘记录没有登录会话的证明。只允许本次进程、本次身份显式选过的对话自动续接。
  private selectedThread: VisibleConversation | null = null
  private readonly replacingAdapters = new Set<RemoteChannelAdapter>()

  private conversationRevision = 0
  // 一旦要求重选，后续刷新列表时也隐藏原生标题（可能是第一句话）。
  private hideConversationTitles = false

  private chosen(settings: CodexRemoteSettings): VisibleConversation | null {
    return settings.conversationNeedsSelection
      ? resolveChosenConversation(this.selectedThread, settings.workspaceDirectory, this.platform)
      : null
  }

  private needsSelection(settings: CodexRemoteSettings): boolean {
    return settings.conversationNeedsSelection === true && !this.chosen(settings)
  }

  // Never turn a process-local choice into durable authority. The marker survives a crash,
  // an account round trip or a failed write. Only an explicit new conversation removes it.
  private invalidateSelection(): void {
    this.conversationRevision += 1
    this.listedConversations.clear()
    this.listedVersion = null
    for (const id of remoteChannelIds) {
      const runtime = this.runtimes[id]
      runtime.conversationChoices = []
      if (this.selectedThread && !runtime.turn) {
        this.startOverThread(runtime)
        this.leaveConversationWork(runtime, false)
      }
    }
    this.selectedThread = null
  }

  private captureSelection(): () => boolean {
    const revision = this.conversationRevision
    return () => !this.disposed && revision === this.conversationRevision
  }

  private captureChannel(runtime: ChannelRuntime): () => boolean {
    const adapter = runtime.adapter
    const epoch = runtime.outboxEpoch
    return () => !this.disposed && runtime.enabled && runtime.adapter === adapter && runtime.outboxEpoch === epoch
  }

  /**
   * 手机上最近一条因为电脑上的 Codex 起不来没做（YK-5）：手机上收到那句，电脑卡片上也要看得见。
   * 下次 Codex 起来了、或者遥控全关了就清掉。
   */
  private codexStartFailed = false
  /**
   * 这次打开星芒时自动打开遥控没成功的原因（YR-7），卡片上自动打开那一行下面说。原句就是在设置里点开时那几句，
   * 托盘「打开手机遥控」打不开时系统通知里也是它。连上了、客户关掉了自动打开就清掉。
   */
  private autoStartFailure: string | null = null
  /** 自动打开没成功以后那一次重试（autoStartRetryMs）；连上了、关掉了自动打开、星芒退出时撤掉。 */
  private autoStartRetryTimer: NodeJS.Timeout | null = null
  /**
   * 手机上最近发来让 Codex 做的那一条（YF-13），电脑卡片上「最近一次」那行：几点发来的、做到哪儿了。
   * 只记在内存里，遥控全关了就清掉。turn 用来认是不是同一轮：这一轮收尾时，它要还是最近那一条才改结果。
   */
  private lastRequest: { turn: TurnState; receivedAt: number; state: CodexRemoteLastRequestSnapshot['state']; reason: string | null } | null = null
  /**
   * 「多久没消息就自动关」（YF-10）：null = 不自动关，也是缺省。设置在盘上，这里留一份给同步的 touch 用：
   * 头一回连渠道前从盘上读，之后只有 setIdleClose 改它（盘上那份也只有它写），免得读到一半被改、拿旧值盖掉新值。
   */
  private idleCloseHours: RemoteIdleCloseHours | null = null
  private idleCloseLoaded = false
  /**
   * 「打开星芒时自动打开遥控」（YF-9）开没开，留一份给同步的 idleInstallHold 用（YR-3）。跟 idleCloseHours 一样：
   * 头一回连渠道前从盘上读，之后只有改盘上那份的两处跟着改：setAutoStart，和手机上「关闭遥控」顺手关掉它
   * （clearAutoStartFromPhone，YR-1）。没读过时当没开：宁可这次不闲时装。
   */
  private autoStartOn = false
  private autoStartLoaded = false
  /** 绑定的那个人最近一次从手机上发来消息（含点卡片按钮）的时间；null = 这次打开星芒还没来过（YR-3）。 */
  private lastPhoneMessageAt: number | null = null
  /** 已经叫停、还没真退出的几份 Codex（retireClient）：装、卸 Codex 前也要等它们放开文件。 */
  private readonly retiringClients = new Set<CodexAppServerClient>()
  private secrets: readonly string[] = []
  private secretsReadAt = 0
  /** farewell() 已经说过「星芒关了」的渠道：退出没退成时要补一句（quitAborted）。 */
  private readonly farewellSaid = new Set<RemoteChannelId>()
  /** 这次打开星芒以后清过上次留下的图没有（sweepImagesOnce）。 */
  private imagesSwept = false
  private disposed = false

  constructor(private readonly options: CodexRemoteServiceOptions) {
    const runtimes: Partial<Record<RemoteChannelId, ChannelRuntime>> = {}
    for (const id of remoteChannelIds) runtimes[id] = emptyRuntime(id)
    this.runtimes = runtimes as Record<RemoteChannelId, ChannelRuntime>
  }

  private get platform(): NodeJS.Platform {
    return this.options.platform ?? process.platform
  }

  private now(): number {
    return this.options.now?.() ?? Date.now()
  }

  /** 渠道拿到的依赖；微信扫码登录在渠道外面，也用这同一份。 */
  channelDependencies(channel: RemoteChannelId): RemoteChannelDependencies {
    return {
      fetch: this.options.fetch,
      readCredential: () => this.options.store.readCredential(channel),
      writeCredential: (value) => this.options.store.writeCredential(channel, value),
      log: (level, event, detail) => this.options.log(level, `${channel}.${event}`, detail),
      now: () => this.now(),
      appVersion: this.options.appVersion,
    }
  }

  /** 有渠道开着。托盘那一项「关掉手机遥控」跟着它；闲时装更新看的是 idleInstallHold。 */
  hasEnabledChannel(): boolean {
    return remoteChannelIds.some((id) => this.runtimes[id].enabled)
  }

  /**
   * Mac 闲时装更新这一刻为手机遥控等不等（resolveRemoteIdleInstallHold）。同步给跳框器每 30 秒问一次，
   * 不读盘：自动打开开没开用 setAutoStart、连渠道前留下的那份。
   */
  idleInstallHold(): 'drops' | 'busy' | null {
    return resolveRemoteIdleInstallHold({
      enabled: this.hasEnabledChannel(),
      autoStart: this.autoStartOn,
      working: remoteChannelIds.some((id) => this.runtimes[id].turn !== null) || this.pending.size > 0,
      lastPhoneMessageAt: this.lastPhoneMessageAt,
      now: this.now(),
    })
  }

  /**
   * Windows 上在星芒里更新、卸载 Codex 之前调（#1407 P3-3）。手机用过一次以后遥控那份 Codex 一直开着，锁着自己的
   * 程序文件，换版本、卸载都会撞上「文件被占用」，提示里还看不出是遥控占着。它闲着就停掉、等它真退出再放行，
   * 手机下次来消息再起（起 Codex 也排在安装队列里，装完才起）；正在干活就不动它，抛那句话给电脑上的人。
   *
   * 要在安装队列里调：查完到 npm 动手之间不会再起一份。还在起的那一份（codexStarting）也算干活：它可能已经
   * 起来、正在握手，也可能排在这次安装后面，两种都不能在这里等它（后一种等它就互相等死）。
   */
  async releaseCodex(action: CodexRemoteReleaseAction): Promise<void> {
    const working = remoteChannelIds.some((id) => this.runtimes[id].turn !== null) || this.pending.size > 0
    if (this.codexStarting || (this.codex?.running && working)) {
      this.options.log('info', 'remote.codex-release-refused', { action })
      throw new Error(codexRemoteBusyMessages[action])
    }
    const client = this.codex
    if (client) {
      this.codex = null
      this.fileChanges.clear()
      // 对话开在这一份 Codex 里，它停了就接不上：下一条从新对话开始，同 Codex 意外退出以后。
      for (const id of remoteChannelIds) this.dropThread(this.runtimes[id])
      this.options.log('info', 'remote.codex-released', { action })
      await this.retireClient(client)
    }
    const exiting = [...this.retiringClients]
    if (!exiting.length) return
    let timer: NodeJS.Timeout | undefined
    const exited = await Promise.race([
      Promise.all(exiting.map((entry) => entry.whenExited())).then(() => true),
      new Promise<false>((resolve) => {
        timer = setTimeout(() => resolve(false), codexReleaseTimeoutMs)
        timer.unref?.()
      }),
    ])
    clearTimeout(timer)
    // 等不到就照常往下装：真撞上占用时，安装那边会数进程、说成「文件被占用」。
    if (!exited) this.options.log('warn', 'remote.codex-release-timeout', { action })
  }

  /**
   * 账号切换、退出登录，或 Codex 的账号来源与配置（中转 ⇄ 官方、手动密钥、DeepSeek、备份恢复）变了以后调：
   * 停掉常驻的旧 `codex app-server`（正在跑的轮次与待确认审批一并收掉，免得继续扣旧账号额度或拿旧凭据干活），
   * 清掉各渠道的对话编号 `threadId`，并把 `secretsReadAt` 归零让下一次发消息立即重读脱敏密钥。
   */
  async resetCodexSession(reason: CodexRemoteResetReason = 'config-changed'): Promise<void> {
    if (this.disposed) return
    this.secretsReadAt = 0
    this.codexEpoch += 1
    this.abandonedTurnThreads.clear()
    this.handoffs.clear()
    const accountChanged = reason === 'account-changed'
    const hadSelection = this.selectedThread !== null
    this.invalidateSelection()
    if (accountChanged || hadSelection) {
      this.lastRequest = null
      this.lastPhoneMessageAt = null
    }
    this.codexStartFailed = false
    const wasStarting = this.codexStarting !== null
    this.codexStarting = null
    const client = this.codex
    this.codex = null
    this.codexVersion = null
    this.fileChanges.clear()
    let interruptedTurns = 0
    let droppedThreads = 0
    for (const id of remoteChannelIds) {
      const runtime = this.runtimes[id]
      // 在第一个 await 前作废所有旧收发，保留配对与防重放的消息编号。
      runtime.outboxEpoch += 1
      runtime.adapter?.cancelPendingSends?.()
      runtime.inbox = runtime.inboxExceptImages = runtime.handoff = runtime.outbox = Promise.resolve()
      runtime.folderChoices = null
      runtime.lastPrompt = null
      runtime.lastPromptLeftBehind = false
      runtime.undeliveredAnswer = null
      runtime.answerResend = null
      this.dropImages(runtime)
      if (accountChanged) {
        runtime.peerEpoch += 1
        this.clearPairing(runtime)
        runtime.peer = null
        runtime.replyContext = undefined
        runtime.startedAt = this.now()
        runtime.acceptAfter = runtime.startedAt
        runtime.threadLost ||= hadSelection
      }
      for (const entry of this.pendingFor(id)) entry.settle('decline')
      const turn = runtime.turn
      if (turn) {
        interruptedTurns += 1
        turn.stoppedByUser = true
        this.settleTurn(runtime, turn, 'stopped')
        this.clearTurn(runtime)
        if (turn.id) this.retireTurn(runtime, turn.id)
        void this.sendText(runtime, remoteMessages.interrupted)
      }
      if (runtime.threadId) droppedThreads += 1
      this.dropThread(runtime)
      runtime.retiredTurnIds = []
    }
    if (client) await this.retireClient(client)
    if (client || wasStarting || interruptedTurns > 0 || droppedThreads > 0) {
      this.options.log('info', 'remote.codex-session-reset', {
        reason,
        hadCodex: client !== null || wasStarting,
        interruptedTurns,
        droppedThreads,
      })
    }
    await this.emit()
  }

  async snapshot(): Promise<CodexRemoteSnapshot> {
    // 版本号在读设置、读凭据之前就定下（M15）：先开始、后读完的那份读到的是旧设置，要是读完才加一，它反倒
    // 拿到更大的号，界面按号收下的就是旧的。
    this.revision += 1
    const revision = this.revision
    const epoch = this.codexEpoch
    const selectionRevision = this.conversationRevision
    const settings = await this.options.store.readSettings()
    const chosen = this.chosen(settings)
    const unavailableReason = this.options.inspectAvailability()
    const channels: Partial<Record<RemoteChannelId, CodexRemoteChannelSnapshot>> = {}
    let pendingApprovals = 0
    let task: CodexRemoteTaskState = 'idle'
    for (const id of remoteChannelIds) {
      const runtime = this.runtimes[id]
      const stored = settings.channels[id]
      const now = this.now()
      if (runtime.pairing && runtime.pairing.expiresAt <= now) this.clearPairing(runtime)
      const hasCredential = (await this.options.store.readCredential(id)) !== null
      channels[id] = {
        channel: id,
        hasCredential,
        accountLabel: stored?.accountLabel ?? null,
        enabled: runtime.enabled,
        status: runtime.status,
        // 没有凭据就没有绑着的人：退出登录时设置没写进去（M21），盘上留着的那个也不显示。
        boundPeer: hasCredential && stored?.boundPeer
          ? {
              userIdTail: stored.boundPeer.userId.slice(-4),
              boundAt: stored.boundPeer.boundAt,
              ...(stored.boundPeer.displayName ? { displayName: stored.boundPeer.displayName } : {}),
            }
          : null,
        pairing: runtime.pairing
          ? {
              code: runtime.pairing.code,
              expiresAt: runtime.pairing.expiresAt,
              ...(runtime.pairing.failures > 0 ? { failures: runtime.pairing.failures } : {}),
              ...pairingQuietField(runtime.pairing.startedAt, runtime.inboundSeen, now),
            }
          : null,
        ...(runtime.pairingLocked ? { pairingLocked: true } : {}),
      }
      const waiting = this.pendingFor(id).length
      pendingApprovals += waiting
      if (waiting > 0) task = 'waiting-approval'
      else if (runtime.turn && task !== 'waiting-approval') task = runtime.turn.id ? 'running' : 'starting'
    }
    if (epoch !== this.codexEpoch || selectionRevision !== this.conversationRevision) return this.snapshot()
    return {
      revision,
      available: unavailableReason === null,
      ...(unavailableReason ? { unavailableReason } : {}),
      ...(this.options.alwaysElevatedAccount && unavailableReason === null ? { alwaysElevated: true } : {}),
      credentialPersistence: this.options.store.credentialPersistence(),
      workspaceDirectory: settings.workspaceDirectory
        ? remoteDisplayPath(settings.workspaceDirectory, this.options.homeDirectory, this.platform)
        : null,
      ...(settings.workspaceDirectories && settings.workspaceDirectories.length > 1
        ? { workspaces: settings.workspaceDirectories.map((folder) => remoteDisplayPath(folder, this.options.homeDirectory, this.platform)) }
        : {}),
      task,
      pendingApprovals,
      ...(settings.autoStart ? { autoStart: true } : {}),
      ...(settings.autoStart && this.autoStartFailure ? { autoStartFailure: this.autoStartFailure } : {}),
      ...(settings.idleCloseHours ? { idleCloseHours: settings.idleCloseHours } : {}),
      ...(settings.model ? { model: settings.model } : {}),
      ...(settings.permission ? { permission: settings.permission } : {}),
      ...(this.conversationRevision ? { conversationRevision: this.conversationRevision } : {}),
      ...(chosen
        ? { conversation: { id: chosen.threadId, title: chosen.title, folder: remoteDisplayPath(path.resolve(chosen.cwd), this.options.homeDirectory, this.platform), updatedAt: chosen.updatedAt } }
        : settings.conversationNeedsSelection ? { conversationNeedsSelection: true as const } : {}),
      ...(this.codexStartFailed ? { codexStartFailed: true } : {}),
      ...(this.lastRequest ? { lastRequest: lastRequestSnapshot(this.lastRequest) } : {}),
      channels: channels as Record<RemoteChannelId, CodexRemoteChannelSnapshot>,
    }
  }

  /**
   * 电脑上「选择文件夹」「添加一个」（YF-19）：加进单子，最多 maxRemoteWorkspaces 个；还没有正在用的就用它。
   * 路径来自系统对话框（I5），能不能用由 validateRemoteWorkspace 判断；加过的再加一次不动。
   */
  async addWorkspace(directory: string): Promise<CodexRemoteSnapshot> {
    const workspace = validateRemoteWorkspace(directory, this.options.homeDirectory, this.platform)
    const before = await this.options.store.readSettings()
    if (!before.workspaceDirectory) this.assertNoTurnForWorkspace()
    const settings = await this.options.store.updateSettings((settings) => {
      const list = remoteWorkspaceList(settings)
      if (!list.includes(workspace)) {
        if (list.length >= maxRemoteWorkspaces) throw new Error(workspaceListFullMessage)
        settings.workspaceDirectories = [...list, workspace]
      }
      if (!settings.workspaceDirectory) settings.workspaceDirectory = workspace
    })
    if (settings.workspaceDirectory !== before.workspaceDirectory) this.workspaceChanged()
    return this.emit()
  }

  /** 电脑上「用这个」（YF-19）。folder 是界面上显示的样子（主目录写 ~），只认单子上有的那几个。 */
  async useWorkspace(folder: string): Promise<CodexRemoteSnapshot> {
    const settings = await this.options.store.readSettings()
    const target = this.findWorkspace(settings, folder)
    if (target === settings.workspaceDirectory) return this.emit()
    await this.switchingFolder(async () => {
      this.assertNoTurnForWorkspace()
      validateRemoteWorkspace(target, this.options.homeDirectory, this.platform)
      await this.switchWorkspace(target)
    })
    return this.emit()
  }

  /** 电脑上「移除」（YF-19）：正在用的那个不能移除，先换到别的。 */
  async removeWorkspace(folder: string): Promise<CodexRemoteSnapshot> {
    await this.options.store.updateSettings((settings) => {
      const target = this.findWorkspace(settings, folder)
      if (target === settings.workspaceDirectory) throw new Error('使用中的文件夹无法移除，请先切换至其他文件夹。')
      settings.workspaceDirectories = remoteWorkspaceList(settings).filter((entry) => entry !== target)
    })
    return this.emit()
  }

  private findWorkspace(settings: Parameters<typeof remoteWorkspaceList>[0], folder: string): string {
    const target = remoteWorkspaceList(settings).find((entry) => remoteDisplayPath(entry, this.options.homeDirectory, this.platform) === folder)
    if (!target) throw new Error('该文件夹已不在列表中。')
    return target
  }

  /**
   * 换文件夹、换对话（M07）：先查过没有正在做的，再写设置、丢掉旧对话。写设置要一会儿，这当中手机上发来的话原来照旧
   * 在旧文件夹开了对话，写完这边把对话编号清掉，那一轮结束的消息按编号找不到人，卡在「正在处理」直到 1 小时的卡死计时。
   * 现在这一段登记在 folderSwitches 里，runPrompt 等它换完、按换好的设置开这一轮。work 里查有没有正在做的那一句
   * 要写在第一个 await 之前：登记和查是同一步，中间插不进手机上的话。
   */
  private async switchingFolder<T>(work: () => Promise<T>): Promise<T> {
    const running = work()
    const settled = running.then(() => undefined, () => undefined)
    this.folderSwitches.add(settled)
    try {
      return await running
    } finally {
      this.folderSwitches.delete(settled)
    }
  }

  private assertNoTurnForWorkspace(): void {
    if (remoteChannelIds.some((id) => this.runtimes[id].turn)) {
      throw new Error('Codex 正在处理手机发来的任务，请待其完成后再切换文件夹。')
    }
  }

  private async switchWorkspace(target: string, current: () => boolean = () => true): Promise<void> {
    const next = await this.options.store.updateSettings((settings) => {
      if (!current()) return
      if (!remoteWorkspaceList(settings).includes(target)) throw new Error('该文件夹已不在列表中。')
      settings.workspaceDirectories = remoteWorkspaceList(settings)
      settings.workspaceDirectory = target
    })
    if (!current()) return
    if (next.conversationNeedsSelection) this.invalidateSelection()
    this.workspaceChanged()
  }

  /** 旧对话不跟随工作目录切换，选过已有对话时保留重选标记。 */
  private workspaceChanged(): void {
    for (const id of remoteChannelIds) {
      this.dropThread(this.runtimes[id])
      this.leaveConversationWork(this.runtimes[id], true)
    }
  }

  /** 换文件夹或换对话时，上一条任务和图片都不能跟着「重试」进入新的对话。 */
  private leaveConversationWork(runtime: ChannelRuntime, folderChanged: boolean): number {
    const dropped = runtime.pendingImages.length
    if (runtime.lastPrompt !== null) runtime.lastPromptLeftBehind = folderChanged
    runtime.lastPrompt = null
    this.dropImages(runtime)
    return dropped
  }

  async setChannelEnabled(channel: RemoteChannelId, enabled: boolean): Promise<CodexRemoteSnapshot> {
    const runtime = this.runtimes[channel]
    if (!enabled) {
      await this.disableChannel(runtime, remoteMessages.closedOnComputer)
      return this.emit()
    }
    if (runtime.enabled) return this.emit()
    if (this.disposed) throw new Error(quittingMessage)
    const reason = this.options.inspectAvailability()
    if (reason) throw new Error(reason)
    const settings = await this.options.store.readSettings()
    if (!settings.workspaceDirectory) throw new Error('请先选择 Codex 的工作文件夹。')
    validateRemoteWorkspace(settings.workspaceDirectory, this.options.homeDirectory, this.platform)
    if ((await this.options.store.readCredential(channel)) === null) throw new Error('请先完成该渠道的登录。')
    const codexProblem = await this.options.checkCodexReady?.()
    if (codexProblem) throw new Error(codexProblem)
    const blocked = await this.startChannel(runtime)
    if (blocked) throw new Error(blocked)
    // 开上了一个（客户自己点的，或者是自动打开那次重试）：「上次没能自动打开」那句就过时了，也不用再替他试。
    this.clearAutoStartFailure()
    return this.emit()
  }

  /**
   * 卡片上的「重新连接」（0.2.24 D23）：开着、停在出错上的渠道断开重连一次。凭据、绑定的人、配对码都不动，
   * 手机上也不收「电脑上关了」那句，跟换凭据以后重启渠道是同一条路。没开着就不连：按钮只在开着时才有，
   * 点下去这一会儿被关掉了就算了。
   */
  async reconnectChannel(channel: RemoteChannelId): Promise<CodexRemoteSnapshot> {
    const runtime = this.runtimes[channel]
    if (!runtime.enabled) return this.emit()
    await this.stopAdapter(runtime)
    const blocked = await this.startChannel(runtime)
    if (blocked) throw new Error(blocked)
    return this.emit()
  }

  /**
   * 微信重新扫码，服务端认出是本机原来那份登录、回「这个微信已经连着这台电脑了」（YKS-6）：凭据没换，
   * saveChannelCredential 那条重启渠道的路不会走。渠道开着、还停在「需要重新登录」时断开重连一次，跟卡片上点
   * 「重新连接」是同一条路；别的状态不动，扫一次码不把好好的连接断一下。这一下手机遥控被关掉了就不连，也不报错，
   * 跟换凭据那条一样。
   */
  async reconnectIfLoggedOut(channel: RemoteChannelId): Promise<void> {
    const runtime = this.runtimes[channel]
    if (this.disposed || !runtime.enabled || runtime.status.state !== 'needs-login') return
    this.options.log('info', 'remote.channel-relogin-reconnect', { channel })
    await this.stopAdapter(runtime)
    await this.startChannel(runtime)
    await this.emit()
  }

  /**
   * 能不能开变了（状态文件关掉或放开了手机遥控，remote-features.ts）：现在不能开了，开着的渠道当场停掉，
   * 手机上收到的跟在电脑上点关一样；又能开了不替他打开，只让界面跟上。
   */
  async applyAvailability(): Promise<CodexRemoteSnapshot | null> {
    if (this.disposed) return null
    if (this.options.inspectAvailability()) {
      for (const id of remoteChannelIds) {
        const runtime = this.runtimes[id]
        if (!runtime.enabled) continue
        await this.disableChannel(runtime, remoteMessages.closedOnComputer)
        this.options.log('info', 'remote.channel-suspended', { channel: id })
      }
    }
    return this.emit()
  }

  /**
   * 托盘里点「打开手机遥控」（YF-8）：齐了的渠道（remoteChannelsReadyToEnable）都打开，跟在设置里一个个点开过同样的检查。
   * 一个都没打开时 failure 是第一个打不开的原因原句（比如还没装 Codex），托盘那边拿它弹系统通知；
   * 齐了的一个都没有（刚在设置里解了绑）时什么都不做，只推一份快照让托盘收起这一项。
   */
  async enableReadyChannels(): Promise<{ opened: RemoteChannelId[]; failure: string | null }> {
    if (this.disposed) return { opened: [], failure: null }
    const ready = remoteChannelsReadyToEnable(await this.snapshot())
    const opened: RemoteChannelId[] = []
    let failure: string | null = null
    for (const id of ready) {
      try {
        await this.setChannelEnabled(id, true)
        opened.push(id)
      } catch (error) {
        failure ??= errorMessage(error, '遥控未能开启。')
        this.options.log('warn', 'remote.tray-enable-failed', { channel: id })
      }
    }
    if (!opened.length) await this.emit()
    return { opened, failure: opened.length ? null : failure }
  }

  /**
   * 设置里「打开星芒时自动打开遥控」那个开关（YF-9）。只记下来，不当场开关渠道：开着的照旧开着，关着的等下次打开星芒。
   */
  async setAutoStart(enabled: boolean): Promise<CodexRemoteSnapshot> {
    await this.options.store.updateSettings((settings) => {
      if (enabled) settings.autoStart = true
      else delete settings.autoStart
    })
    this.autoStartOn = enabled
    this.autoStartLoaded = true
    // 关掉了就不替他再试，那句原因也跟着收起；又打开时不当场试，跟「只记下来」一样等下次打开星芒。
    if (!enabled) this.clearAutoStartFailure()
    this.options.log('info', 'remote.auto-start-set', { enabled })
    return this.emit()
  }

  /**
   * 设置里「多久没消息就自动关」（YF-10）：null = 不自动关。开着的渠道当场按新的时长从现在重新起算，
   * 换成不自动关就把计时和「10 分钟后自动关闭」那句提醒一起撤掉。
   */
  async setIdleClose(hours: RemoteIdleCloseHours | null): Promise<CodexRemoteSnapshot> {
    await this.options.store.updateSettings((settings) => {
      if (hours === null) delete settings.idleCloseHours
      else settings.idleCloseHours = hours
    })
    this.idleCloseHours = hours
    this.idleCloseLoaded = true
    for (const runtime of Object.values(this.runtimes)) {
      if (runtime.enabled) this.touch(runtime)
    }
    this.options.log('info', 'remote.idle-close-set', { hours: hours ?? 0 })
    return this.emit()
  }

  /**
   * 「手机端使用的模型」（yoyo 2026-11-19「改」）：null = 跟电脑上的 Codex 一样。只记下来，手机上下一句交给 Codex 时
   * 才用上（handTurnToCodex），正在做的那一轮不打断，开着的对话也接着用，不丢前面说过的。
   */
  async setModel(model: string | null): Promise<CodexRemoteSnapshot> {
    await this.options.store.updateSettings((settings) => {
      if (model === null) delete settings.model
      else settings.model = model
    })
    this.options.log('info', 'remote.model-set', { follow: model === null })
    return this.emit()
  }

  /**
   * 「权限」两档（yoyo 2026-11-22 亲手打字同意）。跟模型一样只记下来，手机上下一句交给 Codex 时才用上（handTurnToCodex），
   * 正在做的那一轮不打断，开着的对话也接着用。
   */
  async setPermission(permission: RemotePermission): Promise<CodexRemoteSnapshot> {
    await this.options.store.updateSettings((settings) => {
      if (permission === 'readOnly') settings.permission = 'readOnly'
      else delete settings.permission
    })
    this.options.log('info', 'remote.permission-set', { permission })
    return this.emit()
  }

  /**
   * 电脑页「选择对话」（yoyo 2026-11-22「接对话接原的」）：本机 Codex 最近的对话，桌面端和命令行的都算。遥控关着时
   * 临时起一份 Codex 读完就停（withListingCodex）。Codex 不是核过的版本时只说不支持，不列。
   */
  async listConversations(): Promise<CodexRemoteConversationList> {
    const current = this.captureSelection()
    this.listedConversations.clear()
    try {
      return await this.withListingCodex(async (client, version) => {
        if (!current()) throw new Error(remoteConversationErrors.unreadable)
        if (!this.resumeAvailable(version)) {
          this.listedConversations.clear()
          return { supported: false }
        }
        const listed = await this.readConversations(client, pageConversationLimit)
        if (!current()) throw new Error(remoteConversationErrors.unreadable)
        this.listedVersion = version
        this.listedConversations = new Map(listed.map((entry) => [entry.threadId, entry]))
        return {
          supported: true,
          items: listed.map((entry) => ({
            id: entry.threadId,
            title: entry.title,
            folder: remoteDisplayPath(entry.cwd, this.options.homeDirectory, this.platform),
            updatedAt: entry.updatedAt,
          })),
        }
      })
    } catch (error) {
      this.options.log('warn', 'remote.conversations-unreadable', { reason: error instanceof Error ? error.name : 'unknown' })
      throw new Error(remoteConversationErrors.unreadable)
    }
  }

  /**
   * 电脑页选好了「手机端的对话」：null = 新对话。选已有的那段时只认上一次列出来的，它所在的文件夹要能给遥控用
   * （validateRemoteWorkspace），加进「干活的文件夹」并换成正在用的；手机上下一句就接着它（handTurnToCodex）。
   * Codex 正在处理手机上的消息时不换，换好了给开着的手机说一声（第 28、29 句）。
   */
  async chooseConversation(threadId: string | null): Promise<CodexRemoteSnapshot> {
    if (this.folderSwitches.size) throw new Error(remoteConversationErrors.busy)
    const told = await this.switchingFolder(() => this.switchConversation(threadId))
    if (told !== null) await this.tellPhones(told)
    return this.emit()
  }

  /** 电脑页「选择对话」写设置、丢掉旧对话的那一段（M07 里登记着）；返回要跟手机说的那句，没换就是 null。 */
  private async switchConversation(threadId: string | null): Promise<string | null> {
    if (remoteChannelIds.some((id) => this.runtimes[id].turn)) throw new Error(remoteConversationErrors.busy)
    const valid = this.captureSelection()
    const before = await this.options.store.readSettings()
    if (!valid()) throw new Error(remoteConversationErrors.unreadable)
    const current = this.chosen(before)
    if (threadId === null) {
      if (!before.conversationNeedsSelection) return null
      await this.forgetChosenConversation()
      this.options.log('info', 'remote.conversation-chosen', { from: 'computer', conversation: 'new' })
      return remoteMessages.conversationNewFromComputer
    }
    if (current?.threadId === threadId) return null
    const entry = this.listedConversations.get(threadId)
    if (!entry) throw new Error(remoteConversationErrors.unreadable)
    this.checkConversationSource(entry)
    if (!this.resumeAvailable(this.codexVersion ?? this.listedVersion)) throw new Error(remoteConversationErrors.unsupported)
    let folder: string
    try {
      folder = validateRemoteWorkspace(entry.cwd, this.options.homeDirectory, this.platform)
    } catch {
      throw new Error(remoteConversationErrors.folderNotAllowed)
    }
    await this.options.store.updateSettings((settings) => {
      if (!valid()) throw new Error(remoteConversationErrors.unreadable)
      const list = remoteWorkspaceList(settings)
      if (!list.includes(folder)) {
        if (list.length >= maxRemoteWorkspaces) throw new Error(workspaceListFullMessage)
        settings.workspaceDirectories = [...list, folder]
      } else {
        settings.workspaceDirectories = list
      }
      settings.workspaceDirectory = folder
      settings.conversationNeedsSelection = true
    })
    if (!valid()) throw new Error(remoteConversationErrors.unreadable)
    this.conversationRevision += 1
    this.selectedThread = entry
    // 不算「丢了」：下一句接着选的这段，不用再说「这是新对话」。
    for (const id of remoteChannelIds) {
      this.startOverThread(this.runtimes[id])
      this.leaveConversationWork(this.runtimes[id], folder !== before.workspaceDirectory)
    }
    this.options.log('info', 'remote.conversation-chosen', { from: 'computer', conversation: 'existing' })
    return conversationSwitchedFromComputerMessage(entry.title)
  }

  /** 只有明确要求新对话且原子写入成功，才允许下一条直接新开。 */
  private async forgetChosenConversation(): Promise<void> {
    const valid = this.captureSelection()
    const settings = await this.options.store.readSettings()
    if (!settings.conversationNeedsSelection) return
    this.hideConversationTitles ||= this.needsSelection(settings)
    await this.options.store.updateSettings((next) => {
      if (!valid()) throw new Error(remoteConversationErrors.unreadable)
      delete next.conversationNeedsSelection
    })
    if (!valid()) throw new Error(remoteConversationErrors.unreadable)
    this.invalidateSelection()
  }

  /** 换了对话：这份不接着用了，下一句照新选的来；不是意外丢的，不用说「前面的记不得了」。 */
  private startOverThread(runtime: ChannelRuntime): void {
    runtime.threadId = null
    runtime.threadLost = false
  }

  /** 给开着的手机都说一句（电脑页上换了对话）；发不出去就算了，最多等 shutdownSendTimeoutMs。 */
  private async tellPhones(text: string): Promise<void> {
    const sends = remoteChannelIds.map(async (id) => {
      const runtime = this.runtimes[id]
      if (!runtime.enabled || !runtime.adapter) return
      const current = this.captureChannel(runtime)
      const peer = runtime.peer ?? (await this.boundPeer(id))
      if (!peer || !current()) return
      const replyContext = runtime.peer?.userId === peer.userId ? runtime.replyContext : null
      await this.sendText(runtime, text, peer, replyContext)
    })
    await Promise.race([Promise.all(sends), new Promise((resolve) => setTimeout(resolve, shutdownSendTimeoutMs).unref?.())])
  }

  /**
   * 读对话列表用的 Codex：遥控开着就用（或起）它那一份；关着就临时起一份，读完就停（登记在 retiringClients 里，
   * 装、卸 Codex 前照样等它退出）。这份临时的只读 thread/list 和 config/read，Codex 要是反过来问什么一律不答。
   */
  private async withListingCodex<T>(read: (client: CodexAppServerClient, version: string | null) => Promise<T>): Promise<T> {
    const unavailable = this.options.inspectAvailability()
    if (unavailable) throw new Error(unavailable)
    if (this.codexStarting) await this.codexStarting.catch(() => undefined)
    if (this.codex?.running) return read(this.codex, this.codexVersion)
    // 遥控开着就起那一份，手机上下一句接着用，不另起一份。
    if (this.hasEnabledChannel()) {
      const client = await this.ensureCodex()
      return read(client, this.codexVersion)
    }
    const client = new CodexAppServerClient({
      spawn: () => this.options.spawnCodex(),
      clientVersion: this.options.appVersion,
      log: (level, event, detail) => this.options.log(level, `remote.listing-${event}`, detail),
    })
    this.retiringClients.add(client)
    void client.whenExited().then(() => { this.retiringClients.delete(client) })
    try {
      const initialize = await client.start({
        onNotification: () => undefined,
        onServerRequest: () => Promise.reject(new AppServerMethodError(-32601, 'not supported by Xingmang remote control')),
        onExit: () => undefined,
      })
      return await read(client, readCodexVersion(initialize))
    } finally {
      await client.stop()
    }
  }

  /** 本机 Codex 最近的对话，最新的在前；limit 是最多要几段（拿回来以后还会滤掉一些）。 */
  private async readConversations(client: CodexAppServerClient, limit: number, configRead?: unknown): Promise<VisibleConversation[]> {
    const result = await client.request('thread/list', {
      limit,
      sortKey: 'updated_at',
      sortDirection: 'desc',
      // 桌面端、命令行里人自己聊的；codex exec 一次性跑的、Codex 自己分出去的子任务不算。
      sourceKinds: ['cli', 'vscode', 'appServer'],
    })
    const effective = configRead ?? await client.request('config/read', { includeLayers: true })
    const config = codexConversationConfigFromRead(effective)
    if (!config) throw new Error(remoteConversationErrors.unreadable)
    const settings = await this.options.store.readSettings()
    this.hideConversationTitles ||= this.needsSelection(settings)
    const fromPhone = limit === phoneConversationScan
    const folders = remoteWorkspaceList(settings)
    const choices: VisibleConversation[] = []
    for (const entry of readListedConversations(result)) {
      if (fromPhone && !folders.some((folder) => sameRemoteFolder(entry.cwd, folder, this.platform))) continue
      const source = codexConversationSource(config, entry.modelProvider)
      if (!source) continue
      // 先按当前来源和手机授权目录过滤，编号才能与手机上实际看到的顺序一致。
      const title = this.hideConversationTitles ? `对话 ${choices.length + 1}` : entry.title
      choices.push({ ...entry, title, source, fromPhone })
      if (fromPhone && choices.length === phoneConversationLimit) break
    }
    return choices
  }

  /**
   * 打开星芒时（YF-9）：客户自己打开了「打开星芒时自动打开遥控」才替他连，连的跟托盘「打开手机遥控」一样只是
   * 配对过人的渠道（enableReadyChannels），检查也跟设置里那个开关一样；只认配对的那一个人、改东西要手机上同意都不变。
   *
   * 打不开（文件夹在还没挂上的移动硬盘上、还没装 Codex……）时这会儿多半没人在看（YR-7）：原因记下来，卡片上自动打开
   * 那一行下面说；过 autoStartRetryMs 再试一次，开机那一会儿没准备好的，这时多半好了。
   */
  async startOnLaunch(): Promise<void> {
    await this.autoStart('remote.auto-started')
  }

  private async autoStart(event: 'remote.auto-started' | 'remote.auto-start-retried'): Promise<void> {
    if (this.disposed || !(await this.options.store.readSettings()).autoStart) return
    const { opened, failure } = await this.enableReadyChannels()
    this.options.log(failure ? 'warn' : 'info', event, { opened: opened.length, failed: failure !== null })
    // 这一会儿客户自己关掉了自动打开（setAutoStart），或者星芒开始退出：不记原因，也不再试。
    if (!failure || this.disposed || !(await this.options.store.readSettings()).autoStart) return
    this.autoStartFailure = failure
    if (event === 'remote.auto-started') this.scheduleAutoStartRetry()
    await this.emit()
  }

  private scheduleAutoStartRetry(): void {
    if (this.autoStartRetryTimer) clearTimeout(this.autoStartRetryTimer)
    this.autoStartRetryTimer = setTimeout(() => {
      this.autoStartRetryTimer = null
      void this.autoStart('remote.auto-start-retried').catch(() => {
        this.options.log('warn', 'remote.auto-start-retry-failed')
      })
    }, autoStartRetryMs)
    this.autoStartRetryTimer.unref?.()
  }

  private clearAutoStartFailure(): void {
    this.autoStartFailure = null
    if (this.autoStartRetryTimer) clearTimeout(this.autoStartRetryTimer)
    this.autoStartRetryTimer = null
  }

  /** 托盘里点「关掉手机遥控」：开着的渠道全关，手机上收到的跟在设置里点关一样。 */
  async disableAllChannels(): Promise<CodexRemoteSnapshot | null> {
    if (this.disposed) return null
    for (const id of remoteChannelIds) {
      const runtime = this.runtimes[id]
      if (runtime.enabled) await this.disableChannel(runtime, remoteMessages.closedOnComputer)
    }
    return this.emit()
  }

  async startPairing(channel: RemoteChannelId): Promise<CodexRemoteSnapshot> {
    const runtime = this.runtimes[channel]
    if (!runtime.enabled) throw new Error('请先开启该渠道，再开始配对。')
    this.clearPairing(runtime)
    runtime.pairingLocked = false
    // 到点自己收掉，界面上的配对码跟着消失，不用界面自己掐表。
    const timer = setTimeout(() => {
      if (runtime.pairing?.timer !== timer) return
      runtime.pairing = null
      this.emitSoon()
    }, pairingTtlMs)
    timer.unref?.()
    const quietTimer = setTimeout(() => {
      if (runtime.pairing?.quietTimer === quietTimer) this.emitSoon()
    }, pairingQuietMs)
    quietTimer.unref?.()
    const now = this.now()
    runtime.pairing = {
      code: generatePairingCode(this.options.randomInt ?? cryptoRandomInt),
      startedAt: now,
      expiresAt: now + pairingTtlMs,
      failures: 0,
      timer,
      quietTimer,
    }
    this.options.log('info', 'remote.pairing-started', { channel })
    return this.emit()
  }

  /**
   * 电脑卡片上的「停下这一轮」（YF-13）：跟手机上发「停止」一样，等你同意的一律拒绝、请 Codex 停下，
   * 手机上也收到那句「已停止。」，免得手机那头以为还在做。之后手机上再发消息照常开新的一轮。
   */
  async stopTurnFromComputer(): Promise<CodexRemoteSnapshot> {
    let stillRunning = false
    for (const runtime of Object.values(this.runtimes)) {
      if (!runtime.turn) continue
      const outcome = await this.stopTurn(runtime)
      // Codex 没答应停（M01）：卡片照旧是「正在处理」，手机上什么都没变，不说什么；电脑上报一句，好再点一次。
      if (outcome === 'running') {
        stillRunning = true
        continue
      }
      this.options.log('info', 'remote.turn-stopped-on-computer', { channel: runtime.id })
      if (outcome === 'stopped') await this.sendText(runtime, remoteMessages.interrupted)
    }
    const snapshot = await this.emit()
    if (stillRunning) throw new Error('Codex 仍在处理，尚未停止。请稍后再次点击「停止本轮」。')
    return snapshot
  }

  /**
   * 电脑卡片上的「都拒绝」（YF-13）：等你同意的一条条拒绝，跟手机上点「拒绝」一样，手机上也收到「已拒绝第 N 条。」，
   * 那几张卡片之后再点就是失效的。这一轮不停，Codex 拿到拒绝自己决定接下来怎么做。
   */
  async declineApprovalsFromComputer(): Promise<CodexRemoteSnapshot> {
    for (const runtime of Object.values(this.runtimes)) {
      for (const entry of this.pendingFor(runtime.id)) await this.settleApproval(runtime, entry, 'decline', 'computer')
    }
    return this.emit()
  }

  async cancelPairing(channel: RemoteChannelId): Promise<CodexRemoteSnapshot> {
    this.clearPairing(this.runtimes[channel])
    this.runtimes[channel].pairingLocked = false
    return this.emit()
  }

  private clearPairing(runtime: ChannelRuntime): void {
    if (runtime.pairing) {
      clearTimeout(runtime.pairing.timer)
      clearTimeout(runtime.pairing.quietTimer)
    }
    runtime.pairing = null
  }

  // 必须先拦旧连接再等凭据存储或解绑通知；即使两份配置里的收件人编号相同也不能接收旧任务。
  private async changeBinding(runtime: ChannelRuntime, change: () => Promise<CodexRemoteSnapshot>): Promise<CodexRemoteSnapshot> {
    const adapter = runtime.adapter
    this.invalidateSelection()
    if (!adapter) return change()
    if (this.replacingAdapters.has(adapter)) throw new Error('正在更换渠道设置，请稍后重试。')
    this.replacingAdapters.add(adapter)
    runtime.outboxEpoch += 1
    runtime.inbox = runtime.inboxExceptImages = runtime.outbox = Promise.resolve()
    try {
      adapter.cancelPendingSends?.()
      return await change()
    } finally {
      this.replacingAdapters.delete(adapter)
    }
  }

  async unbind(channel: RemoteChannelId): Promise<CodexRemoteSnapshot> {
    const runtime = this.runtimes[channel]
    return this.changeBinding(runtime, async () => {
      await this.tellUnbound(runtime)
      await this.forgetPeer(runtime)
      await this.options.store.updateSettings((settings) => {
        const stored = settings.channels[channel]
        if (stored) stored.boundPeer = null
      })
      this.options.log('info', 'remote.unbound', { channel })
      return this.emit()
    })
  }

  /**
   * 保存（或清掉）渠道凭据。换了账号（accountLabel 变了）或清掉凭据时一并解绑：飞书的 open_id
   * 按应用分，换个应用同一个人编号也不一样。渠道开着就重启一次，让它用新凭据。
   *
   * verifiedPeerUserId：微信扫码时微信要过手机上那串数字并且输对了，扫码的人直接记成绑定的人，不用再发配对码
   * （YF-5，yoyo 2026-11-11 亲手打字「微信免配对码，加条件做」）。没过数字的登录不带它，照旧要配对。原来绑着别人时
   * 跟换人一样先跟他说一声。
   */
  async saveChannelCredential(
    channel: RemoteChannelId,
    value: string | null,
    accountLabel: string | null,
    options: { verifiedPeerUserId?: string } = {},
  ): Promise<CodexRemoteSnapshot> {
    const runtime = this.runtimes[channel]
    return this.changeBinding(runtime, () => this.replaceCredential(runtime, value, accountLabel, options.verifiedPeerUserId))
  }

  private async replaceCredential(
    runtime: ChannelRuntime,
    value: string | null,
    accountLabel: string | null,
    verifiedPeerUserId?: string,
  ): Promise<CodexRemoteSnapshot> {
    const channel = runtime.id
    const before = (await this.options.store.readSettings()).channels[channel]
    // 退出登录以后凭据是空的：这时再登同一个账号是重新登录，不接着用盘上可能没清掉的那个绑定（M21）。
    const loggedIn = (await this.options.store.readCredential(channel)) !== null
    const sameAccount = value !== null && accountLabel !== null && loggedIn && before?.accountLabel === accountLabel
    const verifiedPeer = value !== null ? verifiedPeerUserId ?? null : null
    const keepsPeer = sameAccount && (verifiedPeer === null || !before?.boundPeer || before.boundPeer.userId === verifiedPeer)
    // 换了机器人重新扫码、过了数字的还是原来绑着的那个人（YR-9）：账号字样变了，这次连接里的对话照旧清掉，
    // 但人没换，绑定留着，也不跟他说「已经把你解绑了」，不然他以为要重新配对。
    const rebindsSamePeer = verifiedPeer !== null && before?.boundPeer?.userId === verifiedPeer
    if (!keepsPeer && !rebindsSamePeer) await this.tellUnbound(runtime)
    // 同名机器人和相同编号不能证明新连接可以接收旧任务。只保留原来的配对规则，
    // 不转交正在执行的轮次、审批和待补发的答复。单纯断线重连不经过这里。
    await this.forgetPeer(runtime)
    // 退出登录时凭据删不掉（#1407 P3-6）：解绑、停渠道照做，客户点退出就是不想再让手机指挥这台电脑；
    // 账号字样留着，因为凭据还在，卡上照旧有「退出登录」能再点。最后把那句报出去。
    let removeFailure: unknown = null
    try {
      await this.options.store.writeCredential(channel, value)
    } catch (error) {
      if (value !== null) throw error
      removeFailure = error
      this.options.log('warn', 'remote.credential-remove-failed', { channel })
    }
    // 退出登录时设置写不进去（盘满、文件一时被占，M21）：跟凭据删不掉一样，停渠道照做再报错。不然渠道带着
    // 内存里的凭据照样开着，手机发来的话还会执行。
    let settingsFailure: unknown = null
    try {
      await this.options.store.updateSettings((settings) => {
        const stored = settings.channels[channel] ?? emptyChannelSettings()
        if (!removeFailure) stored.accountLabel = value === null ? null : accountLabel
        if (!keepsPeer && !rebindsSamePeer) stored.boundPeer = null
        if (verifiedPeer && stored.boundPeer?.userId !== verifiedPeer) stored.boundPeer = { userId: verifiedPeer, boundAt: this.now() }
        settings.channels[channel] = stored
      })
    } catch (error) {
      if (value !== null) throw error
      settingsFailure = error
      this.options.log('warn', 'remote.logout-settings-failed', { channel })
    }
    if (verifiedPeer) {
      // 已经绑好了人：电脑上挂着的配对码作废，免得别人再拿它换掉。
      this.clearPairing(runtime)
      this.options.log('info', 'remote.paired-by-scan', { channel })
    }
    this.secretsReadAt = 0
    if (runtime.enabled) {
      if (value === null) await this.disableChannel(runtime, null)
      else {
        await this.stopAdapter(runtime)
        // 这时手机遥控被关掉了就不连，也不报错：凭据已经存好（微信扫码登录也认这一步算成功），设置页上那句停用的话就是交代。
        await this.startChannel(runtime)
      }
    }
    const failure = removeFailure ?? settingsFailure
    if (failure) {
      // 报错的调用拿不到返回的快照，界面靠 state-changed 跟上已经解绑、停掉的样子。
      await this.emit()
      throw failure
    }
    return this.emit()
  }

  /**
   * 星芒要退出了（主窗口的 prepareToQuit，排在 dispose 前面）：开着遥控、绑着人的渠道各发一句「星芒关了」，
   * 最多等 1.5 秒（打磨 B8）。dispose 在 will-quit 里同步调、来不及等网络，所以道别只能放在这一步；发不出去就算了，
   * 退出不等它。Windows 关机那条路不经过这里，关机不为一条消息推迟。
   * 开了「打开星芒时自动打开遥控」的换一句「星芒再打开时会自动连上」（YR-8）；读盘也算在这 1.5 秒里。
   */
  async farewell(): Promise<void> {
    if (this.disposed) return
    const runtimes = remoteChannelIds.map((id) => this.runtimes[id]).filter((runtime) => runtime.enabled && runtime.adapter)
    if (!runtimes.length) return
    const goodbye = this.autoStartOnDisk().then((autoStart) => autoStart ? remoteMessages.quittingAutoStart : remoteMessages.quitting)
    const sends = runtimes.map(async (runtime) => {
      const peer = runtime.peer ?? (await this.boundPeer(runtime.id))
      if (!peer) return
      await this.sendText(runtime, await goodbye, peer)
      this.farewellSaid.add(runtime.id)
    })
    await Promise.race([Promise.all(sends), new Promise((resolve) => setTimeout(resolve, farewellTimeoutMs).unref?.())])
  }

  /**
   * 退出没退成（装更新的安装器没启动起来——Windows 上在系统提权框点了「否」、Mac 卸载移不进废纸篓）：
   * farewell() 已经跟手机说过「星芒关了」，可星芒还开着、遥控照常收消息，得补一句，不然手机那头
   * 以为遥控停了。只补给说过「关了」的渠道，退出真走掉了这里不会被调。
   */
  async quitAborted(): Promise<void> {
    if (this.disposed) return
    const ids = [...this.farewellSaid]
    this.farewellSaid.clear()
    await Promise.all(ids.map(async (id) => {
      const runtime = this.runtimes[id]
      if (!runtime.enabled || !runtime.adapter) return
      const peer = runtime.peer ?? (await this.boundPeer(id))
      if (peer) await this.sendText(runtime, remoteMessages.quitAborted, peer)
    }))
  }

  /**
   * 星芒退出（will-quit 里同步调）：等你同意的一律拒绝，停掉定时器、渠道连接和 Codex 进程。
   * 这里来不及等网络，道别那句在 farewell() 里已经发过；下次手机上发消息不会有人理，直到在电脑上重新打开。
   */
  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.clearAutoStartFailure()
    for (const entry of this.pending.values()) entry.settle('decline')
    for (const id of remoteChannelIds) {
      const runtime = this.runtimes[id]
      runtime.enabled = false
      this.clearPairing(runtime)
      this.clearTurn(runtime)
      if (runtime.idleTimer) clearTimeout(runtime.idleTimer)
      runtime.idleTimer = null
      const adapter = runtime.adapter
      runtime.adapter = null
      void adapter?.stop().catch(() => undefined)
    }
    const client = this.codex
    this.codex = null
    void client?.stop()
    // 退出时来不及等，删不完的下次打开遥控时先清（sweepImagesOnce）。
    void this.options.imageStore?.clear().catch(() => undefined)
  }

  /** 这次打开星芒头一回开遥控时，清掉上次没删成的图（YF-14）。 */
  private async sweepImagesOnce(): Promise<void> {
    if (this.imagesSwept || !this.options.imageStore) return
    this.imagesSwept = true
    await this.options.imageStore.clear().catch(() => {
      this.options.log('warn', 'remote.image-remove-failed')
    })
  }

  /** 删掉这几张图；删不掉只记日志，下次全关或者下次打开时再清。 */
  private releaseImages(paths: readonly string[]): void {
    if (paths.length === 0 || !this.options.imageStore) return
    void this.options.imageStore.remove(paths).catch(() => {
      this.options.log('warn', 'remote.image-remove-failed')
    })
  }

  /** 跟一句没收下的话一起发来的图不再攒着、删掉（M05，见 runPrompt）；早先单独发来的照旧留着。 */
  private returnIncomingImages(runtime: ChannelRuntime, incoming: readonly string[]): void {
    const returned = runtime.pendingImages.filter((image) => incoming.includes(image))
    if (returned.length === 0) return
    runtime.pendingImages = runtime.pendingImages.filter((image) => !incoming.includes(image))
    this.releaseImages(returned)
  }

  /** 攒着的和上一句带过的图都不要了（关遥控、换人、重新打开）。 */
  private dropImages(runtime: ChannelRuntime): void {
    this.releaseImages([...runtime.pendingImages, ...runtime.lastPromptImages])
    runtime.pendingImages = []
    runtime.lastPromptImages = []
  }

  private async emit(): Promise<CodexRemoteSnapshot> {
    const snapshot = await this.snapshot()
    // 版本号按开始的先后定（M15），先开始的可能后读完：比已经推出去的旧，就不再推。托盘、防睡眠拿到哪份信哪份，
    // 不像页面会比版本号。
    if (snapshot.revision < this.emittedRevision) return snapshot
    this.emittedRevision = snapshot.revision
    try {
      this.options.onStateChanged?.(snapshot)
    } catch {
      this.options.log('warn', 'remote.state-listener-failed')
    }
    return snapshot
  }

  private emitSoon(): void {
    void this.emit().catch(() => undefined)
  }

  /** 按问出来的先后排（Map 记得放进去的顺序）；编号过了 9999 会回到 1，不能按编号大小排。 */
  private pendingFor(channel: RemoteChannelId): PendingApproval[] {
    return [...this.pending.values()].filter((entry) => entry.channel === channel)
  }

  /**
   * 连上渠道。开不了就返回原因（上屏用），渠道这时停着；返回 null 时渠道开着，或者半路被别处关掉、那边已经交代过。
   *
   * 调用方开头都问过能不能开，可那之后还要等：读设置、读凭据、查 Codex 装没装，换凭据重启要先等旧连接停下。
   * 这几秒里状态文件关掉了手机遥控（applyAvailability），那一刻渠道还不算开着、停不到它，不在这里再问一次
   * 就照常连上了，急刹车刹不住（R29-06）。星芒开始退出也是同一个窗口。
   */
  private async startChannel(runtime: ChannelRuntime): Promise<string | null> {
    const blocked = this.disposed ? quittingMessage : this.options.inspectAvailability()
    if (blocked) {
      // 换凭据重启那条路上它还算开着：照远程关那样收干净。旧连接已经停了，手机上收不到道别。
      if (runtime.enabled) {
        await this.disableChannel(runtime, null)
        this.options.log('info', 'remote.channel-suspended', { channel: runtime.id })
      }
      return blocked
    }
    runtime.enabled = true
    runtime.startedAt = this.now()
    runtime.staleNoticeAt = 0
    runtime.lastPrompt = null
    runtime.lastPromptLeftBehind = false
    runtime.conversationChoices = null
    runtime.folderChoices = null
    this.dropImages(runtime)
    await this.sweepImagesOnce()
    runtime.inboundSeen = 'none'
    runtime.status = { state: 'connecting' }
    const adapter = this.options.createChannel(runtime.id, this.channelDependencies(runtime.id))
    runtime.adapter = adapter
    await this.loadIdleClose()
    await this.loadAutoStart()
    await this.loadRecentMessageIds(runtime)
    await this.refreshSecrets(true)
    // 读设置、读密钥这一下里渠道被关掉了（或者又开了一次、换上了新的一份）：这一份还没连，就别连了，连上就没人停它。
    if (runtime.adapter !== adapter) return null
    this.touch(runtime)
    this.options.log('info', 'remote.channel-started', { channel: runtime.id })
    // 这一份连接第一次连上时给手机说一声（YF-11）；断线重连还是这一份，不再说。
    let announced = false
    try {
      await adapter.start({
        onInbound: (message) => this.onInbound(runtime, adapter, message),
        onStatus: (status) => {
          if (runtime.adapter !== adapter) return
          const wasConnected = runtime.status.state === 'connected'
          runtime.status = status
          if (status.state === 'connected' && !announced) {
            announced = true
            void this.announceOpened(runtime, adapter)
          }
          // 断了又连上（含卡片上点「重新连接」）：做完了没送到的回答这时补发（M03）。
          if (status.state === 'connected' && !wasConnected) void this.resendUndeliveredAnswer(runtime)
          this.emitSoon()
        },
      })
    } catch (error) {
      if (runtime.adapter === adapter) {
        runtime.status = { state: 'error', message: errorMessage(error, '渠道未能建立连接。'), halted: true }
      }
      this.options.log('warn', 'remote.channel-start-failed', { channel: runtime.id })
    }
    return null
  }

  private async stopAdapter(runtime: ChannelRuntime): Promise<void> {
    const adapter = runtime.adapter
    runtime.adapter = null
    runtime.status = { state: 'stopped' }
    if (adapter) await this.stopDetachedAdapter(runtime.id, adapter)
  }

  private async stopDetachedAdapter(channel: RemoteChannelId, adapter: RemoteChannelAdapter): Promise<void> {
    try {
      await adapter.stop()
    } catch {
      this.options.log('warn', 'remote.channel-stop-failed', { channel })
    }
  }

  /**
   * farewell 可以是还在读的一句（闲着自动关那句要看盘上开没开自动打开，YR-8）：渠道照样当场关、不等它，
   * 读出来再发，也算在发送那 1.5 秒里。传进来的不许是会失败的 Promise。
   */
  private async disableChannel(runtime: ChannelRuntime, farewell: string | Promise<string> | null): Promise<void> {
    const wasEnabled = runtime.enabled
    runtime.enabled = false
    this.clearPairing(runtime)
    runtime.pairingLocked = false
    if (runtime.idleTimer) clearTimeout(runtime.idleTimer)
    runtime.idleTimer = null
    await this.abandonTurn(runtime)
    // 关了就一条普通消息都不再发（M14）：连接当场摘下，之后谁想发都找不到它；排在发件队里还没轮到的作废；
    // 已经交给连接、正等着重发的也不再发。道别那句不进发件队，不用等前面那些，直接交给要关的这份连接。
    // 道别发完或者到点以后再停连接；这一会儿电脑上又打开了，开的是新的一份，这里只停旧的、不碰新的。
    const adapter = runtime.adapter
    runtime.adapter = null
    runtime.status = { state: 'stopped' }
    runtime.outboxEpoch += 1
    runtime.outbox = Promise.resolve()
    adapter?.cancelPendingSends?.()
    const peer = wasEnabled && farewell && adapter ? runtime.peer ?? (await this.boundPeer(runtime.id)) : null
    const replyContext = runtime.replyContext
    runtime.peer = null
    runtime.replyContext = undefined
    runtime.undeliveredAnswer = null
    runtime.answerResend = null
    this.dropThread(runtime)
    this.dropImages(runtime)
    if (adapter && farewell && peer) {
      const sent = Promise.resolve(farewell).then((text) => this.sendFarewell(runtime.id, adapter, text, peer, replyContext))
      await Promise.race([sent, new Promise((resolve) => setTimeout(resolve, shutdownSendTimeoutMs).unref?.())])
      // 到点还没发出去的道别也到此为止：不然它晚几秒补发出去，排在这之后又打开时那句「已打开」后面，手机上看着像又关了。
      adapter.cancelPendingSends?.()
    }
    if (adapter) await this.stopDetachedAdapter(runtime.id, adapter)
    if (wasEnabled) this.options.log('info', 'remote.channel-stopped', { channel: runtime.id })
    if (!remoteChannelIds.some((id) => this.runtimes[id].enabled)) {
      this.codexStartFailed = false
      this.lastRequest = null
      await this.stopCodex()
      // 都关了：这里存过的图一张不留（上面按渠道删的，加上半路没登记上的）。
      await this.options.imageStore?.clear().catch(() => {
        this.options.log('warn', 'remote.image-remove-failed')
      })
    }
  }

  /**
   * 电脑上打开遥控、连上了（YF-11）：给配对过的人说一声，手机上不用自己发一句试通没通；也顺带是个提醒，
   * 不是自己开的，手机上看得到。还没配对过的没人可说，等配对成功那句。
   */
  private async announceOpened(runtime: ChannelRuntime, adapter: RemoteChannelAdapter): Promise<void> {
    const current = this.captureChannel(runtime)
    const [peer, settings] = await Promise.all([this.boundPeer(runtime.id), this.options.store.readSettings()])
    const workspace = settings.workspaceDirectory
    if (!peer || !workspace || runtime.adapter !== adapter || !current()) return
    this.options.log('info', 'remote.opened-announced', { channel: runtime.id })
    const notice = this.needsSelection(settings)
      ? `电脑端已开启遥控。${remoteMessages.conversationChooseAgain}`
      : remoteOpenedMessage(remoteDisplayPath(workspace, this.options.homeDirectory, this.platform))
    await this.sendText(runtime, notice, peer)
  }

  private async boundPeer(channel: RemoteChannelId): Promise<RemotePeer | null> {
    const stored = (await this.options.store.readSettings()).channels[channel]?.boundPeer
    return stored ? { channel, userId: stored.userId, ...(stored.displayName ? { displayName: stored.displayName } : {}) } : null
  }

  /** 换了人、解绑：这个渠道的对话、等你同意的操作、最近的回复句柄都不要了。 */
  private async forgetPeer(runtime: ChannelRuntime): Promise<void> {
    runtime.peerEpoch += 1
    await this.abandonTurn(runtime)
    runtime.peer = null
    runtime.replyContext = undefined
    runtime.threadId = null
    runtime.lastPrompt = null
    runtime.lastPromptLeftBehind = false
    runtime.conversationChoices = null
    runtime.folderChoices = null
    runtime.undeliveredAnswer = null
    runtime.answerResend = null
    this.dropImages(runtime)
    // 换了人就是新的人，没有「前面的」可言。
    runtime.threadLost = false
  }

  /**
   * 原来的对话接不上了，又不是手机上发「新对话」丢的（关遥控、换文件夹、Codex 停了或出错）：记下来，
   * 下次开新对话时先跟手机说一声（D66 / YKS-16）。不然客户接着说「再改一下」，Codex 已经不记得前面了。
   */
  private dropThread(runtime: ChannelRuntime): void {
    if (runtime.threadId) runtime.threadLost = true
    runtime.threadId = null
  }

  /**
   * 解绑、换人、退出登录以前，给原来那个人发一句（D66 / YKS-18）：之后他发的话一律不回，不说他会一直等。
   * 渠道没开着就发不了，算了；最多等 1.5 秒，电脑上的操作不为一条消息卡住。
   */
  private async tellUnbound(runtime: ChannelRuntime): Promise<void> {
    if (!runtime.enabled || !runtime.adapter) return
    const peer = await this.boundPeer(runtime.id)
    if (!peer) return
    const replyContext = runtime.peer?.userId === peer.userId ? runtime.replyContext : null
    const sent = this.sendText(runtime, remoteMessages.unbound, peer, replyContext)
    await Promise.race([sent, new Promise((resolve) => setTimeout(resolve, shutdownSendTimeoutMs).unref?.())])
  }

  /**
   * 手机上发「停止」「新对话」、点进度卡「停止」、电脑卡片上点「停下这一轮」（M01）：Codex 答应停了才算停了。
   * 以前先把这一轮记成停了、收掉，再请 Codex 停；Codex 回了错或 10 秒没回（正在跑的命令一时停不下来）时，电脑卡片
   * 已经空闲、手机收到「已停止。」、下一句照常开新的一轮，旧的那一轮在 Codex 里可能还在跑，它后面的通知又因为
   * 编号作废了没人认。现在等回执这一会儿和没停成以后，这一轮都还挂着：手机再发的话回「还在处理上一条」，它后面的
   * 通知、审批、结束照常认，后来停下了手机收到「已停止。」，做完了收到回答。等你同意的照样先一律拒绝。
   * 关遥控、解绑、卡死不走这里（abandonTurn）：渠道或人都没了，挂着也没人接；卡死本来就是 Codex 不理人了。
   */
  private stopTurn(runtime: ChannelRuntime): Promise<StopTurnOutcome> {
    const turn = runtime.turn
    if (!turn) return Promise.resolve('settled')
    // 电脑上、手机上差不多同时点了「停止」：等同一次，「已停止。」由先点的那边说。
    if (turn.stopping) return turn.stopping.then((outcome) => (outcome === 'stopped' ? 'settled' : outcome))
    turn.stopping = this.interruptTurn(runtime, turn).finally(() => {
      turn.stopping = null
    })
    return turn.stopping
  }

  private async interruptTurn(runtime: ChannelRuntime, turn: TurnState): Promise<StopTurnOutcome> {
    const turnId = turn.id
    const threadId = runtime.threadId
    const client = this.codex
    // 还没交给 Codex（没有编号，交到一半的由 turnStillWanted 拦住、补打断）、Codex 已经不在了：没有可等的，当场收掉。
    if (!turnId || !threadId || !client?.running) {
      await this.abandonTurn(runtime)
      return 'stopped'
    }
    for (const entry of this.pendingFor(runtime.id)) entry.settle('decline')
    turn.stoppedByUser = true
    const accepted = await client.request('turn/interrupt', { threadId, turnId }, 10_000).then(() => true, () => false)
    // 等回执的这一会儿这一轮已经收场了：以「停了」收场的（Codex 先发了结束通知、或者关了遥控）手机上还没人说「已停止。」，
    // 做完、没做完、Codex 没了的，那句已经发过了。
    if (turn.epoch !== this.codexEpoch) return 'settled'
    if (runtime.turn !== turn) return turn.settledAs === 'stopped' ? 'stopped' : 'settled'
    if (!accepted) {
      turn.stoppedByUser = false
      this.options.log('warn', 'remote.interrupt-failed', { channel: runtime.id })
      return 'running'
    }
    this.settleTurn(runtime, turn, 'stopped')
    this.clearTurn(runtime)
    this.retireTurn(runtime, turnId)
    return 'stopped'
  }

  /** 手机上「停止」、进度卡「停止」以后回一句（M01）：停了说「已停止。」，没停成说还在做，别处已经说过的不再说。 */
  private async replyToStop(runtime: ChannelRuntime, outcome: StopTurnOutcome): Promise<void> {
    if (outcome === 'stopped') await this.sendText(runtime, remoteMessages.interrupted)
    else if (outcome === 'running') await this.sendText(runtime, remoteMessages.stopPending)
    this.emitSoon()
  }

  /** 关遥控、解绑、卡死时正在跑的这一轮：等你同意的一律拒绝、当场收掉，再请 Codex 停下（成不成都不等它，见 stopTurn）。 */
  private async abandonTurn(runtime: ChannelRuntime): Promise<void> {
    for (const entry of this.pendingFor(runtime.id)) entry.settle('decline')
    const turn = runtime.turn
    if (!turn) return
    turn.stoppedByUser = true
    this.settleTurn(runtime, turn, 'stopped')
    this.clearTurn(runtime)
    if (turn.id) this.retireTurn(runtime, turn.id)
    if (turn.id && runtime.threadId && this.codex?.running) {
      await this.codex.request('turn/interrupt', { threadId: runtime.threadId, turnId: turn.id }, 10_000).catch(() => {
        this.options.log('warn', 'remote.interrupt-failed', { channel: runtime.id })
      })
    }
  }

  private abandonTurnStart(runtime: ChannelRuntime, threadId: string): void {
    this.options.log('warn', 'remote.turn-start-timeout', { channel: runtime.id })
    this.abandonedTurnThreads.add(threadId)
    if (this.abandonedTurnThreads.size > maxAbandonedTurnThreads) {
      const oldest = this.abandonedTurnThreads.values().next().value
      if (oldest !== undefined) this.abandonedTurnThreads.delete(oldest)
    }
  }

  /**
   * 放弃了的那份对话里冒出来的一轮（M02）：拿通知里的编号补一次打断，只补一次；成不成都不再管这份对话。
   * 这份对话已经没有哪个渠道接着用（dropThread），它的通知本来就没人认。
   */
  private interruptAbandonedTurn(params: Record<string, unknown>): void {
    const threadId = stringField(params.threadId)
    if (!threadId || !this.abandonedTurnThreads.has(threadId) || this.runtimeByThread(threadId)) return
    const turnId = stringField(params.turnId) ?? (isRecord(params.turn) ? stringField(params.turn.id) : null)
    if (!turnId) return
    this.abandonedTurnThreads.delete(threadId)
    this.options.log('warn', 'remote.late-turn-interrupted')
    void this.codex?.request('turn/interrupt', { threadId, turnId }, 10_000).catch(() => {
      this.options.log('warn', 'remote.interrupt-failed')
    })
  }

  /** 停掉、做完的这一轮记下编号：它迟到的审批、通知都不认（belongsToOtherTurn）。 */
  private retireTurn(runtime: ChannelRuntime, turnId: string): void {
    if (runtime.retiredTurnIds.includes(turnId)) return
    runtime.retiredTurnIds.push(turnId)
    if (runtime.retiredTurnIds.length > maxRetiredTurns) runtime.retiredTurnIds.shift()
  }

  /** 起 Codex、开对话都要等一会儿；等完了这一轮还要不要接着交给 Codex。 */
  private turnStillWanted(runtime: ChannelRuntime, turn: TurnState): boolean {
    return !this.disposed && runtime.enabled && runtime.turn === turn && !turn.stoppedByUser
  }

  /** 这一轮有了结果：记到电脑卡片「最近一次」上，手机上的进度卡也跟着变成做完了、停了或没做完（YF-15）。 */
  private settleTurn(runtime: ChannelRuntime, turn: TurnState, state: Exclude<CodexRemoteLastRequestSnapshot['state'], 'running'>, reason: string | null = null): void {
    turn.settledAs ??= state
    this.settleLastRequest(turn, state, reason)
    this.endProgress(runtime, turn, state)
  }

  /** 这一轮有了结果：它还是最近那一条、还没记过结果，才记到「最近一次」上（YF-13）。 */
  private settleLastRequest(turn: TurnState, state: Exclude<CodexRemoteLastRequestSnapshot['state'], 'running'>, reason: string | null = null): void {
    if (this.lastRequest?.turn !== turn || this.lastRequest.state !== 'running') return
    this.lastRequest = { ...this.lastRequest, state, reason }
  }

  /** 这一轮结束了（做完、停掉、Codex 没了、星芒退出）：连它的「卡死」计时一起收掉。 */
  private clearTurn(runtime: ChannelRuntime): void {
    const turn = runtime.turn
    if (turn?.stallTimer) clearTimeout(turn.stallTimer)
    if (turn?.progress.timer) clearTimeout(turn.progress.timer)
    if (turn) {
      delete turn.early
      turn.stallTimer = null
      turn.progress.timer = null
    }
    runtime.turn = null
  }

  /**
   * 这一轮刚有动静（开始、Codex 发来通知、问审批）：「卡死」计时重新起算。一小时没再动，就当 Codex 卡死了：
   * 等你同意的一律拒绝、请 Codex 停下，告诉手机一句，之后再发消息就能开新的一轮（打磨 C2）。
   */
  private noteTurnProgress(runtime: ChannelRuntime): void {
    const turn = runtime.turn
    if (!turn) return
    if (turn.stallTimer) clearTimeout(turn.stallTimer)
    turn.stallTimer = setTimeout(() => {
      turn.stallTimer = null
      if (runtime.turn !== turn || this.disposed) return
      this.options.log('warn', 'remote.turn-stalled', { channel: runtime.id })
      this.settleTurn(runtime, turn, 'failed', remoteMessages.stalled)
      void this.abandonTurn(runtime)
        .then(() => this.sendText(runtime, remoteMessages.stalled))
        .then(() => { this.touch(runtime); this.emitSoon() })
        .catch(() => undefined)
    }, turnStallMs)
    turn.stallTimer.unref?.()
  }

  private async loadIdleClose(): Promise<void> {
    if (this.idleCloseLoaded) return
    const hours = (await this.options.store.readSettings()).idleCloseHours ?? null
    if (this.idleCloseLoaded) return
    this.idleCloseHours = hours
    this.idleCloseLoaded = true
  }

  private async loadAutoStart(): Promise<void> {
    if (this.autoStartLoaded) return
    const autoStart = (await this.options.store.readSettings()).autoStart === true
    if (this.autoStartLoaded) return
    this.autoStartOn = autoStart
    this.autoStartLoaded = true
  }

  /**
   * 从现在起再闲 delayMs（缺省是设置里选的时长）就自动关；关之前 10 分钟先提醒手机一次（D66 / YKS-19），
   * 手机上回什么都会走到这里重新起算。选了「不自动关」（YF-10）就只撤掉手上的计时。
   */
  private touch(runtime: ChannelRuntime, delayMs?: number): void {
    if (this.idleCloseHours === null) {
      if (runtime.idleTimer) clearTimeout(runtime.idleTimer)
      runtime.idleTimer = null
      return
    }
    delayMs ??= this.idleCloseHours * hourMs
    if (delayMs > idleWarningMs) this.scheduleIdle(runtime, delayMs - idleWarningMs, () => this.warnIdleClose(runtime))
    else this.scheduleIdle(runtime, delayMs, () => this.closeIdle(runtime))
  }

  private scheduleIdle(runtime: ChannelRuntime, delayMs: number, fire: () => void): void {
    if (runtime.idleTimer) clearTimeout(runtime.idleTimer)
    runtime.idleTimer = setTimeout(() => {
      runtime.idleTimer = null
      if (!runtime.enabled) return
      // 还在干活或者还在等你同意，就再等等，不在半截断开。
      if (runtime.turn || this.pendingFor(runtime.id).length > 0) {
        this.touch(runtime, idleRecheckMs)
        return
      }
      fire()
    }, delayMs)
    runtime.idleTimer.unref?.()
  }

  private warnIdleClose(runtime: ChannelRuntime): void {
    this.scheduleIdle(runtime, idleWarningMs, () => this.closeIdle(runtime))
    this.options.log('info', 'remote.idle-closing-soon', { channel: runtime.id })
    void (async () => {
      const peer = runtime.peer ?? (await this.boundPeer(runtime.id))
      if (peer) await this.sendText(runtime, remoteMessages.idleClosingSoon, peer)
    })().catch(() => undefined)
  }

  private closeIdle(runtime: ChannelRuntime): void {
    const hours = this.idleCloseHours
    if (hours === null) return
    this.options.log('info', 'remote.idle-closed', { channel: runtime.id, hours })
    const farewell = this.autoStartOnDisk().then((autoStart) => idleClosedMessage(hours, autoStart))
    void this.disableChannel(runtime, farewell).then(() => this.emit()).catch(() => undefined)
  }

  /**
   * 盘上「打开星芒时自动打开遥控」开没开（YF-9），只用来挑手机上那句话（YR-8）。读的是盘不是内存：手机上「关闭遥控」
   * 会直接改盘（YR-1），下次打开连不连看的也是盘。读不出来当没开，退回「要在电脑上打开」那句，不许诺会自己连上。
   */
  private async autoStartOnDisk(): Promise<boolean> {
    try {
      return (await this.options.store.readSettings()).autoStart === true
    } catch {
      return false
    }
  }

  private async refreshSecrets(force = false): Promise<void> {
    if (!force && this.now() - this.secretsReadAt < secretsTtlMs) return
    const epoch = this.codexEpoch
    const collected: string[] = []
    try {
      collected.push(...(await this.options.readCodexSecrets()))
    } catch {
      this.options.log('warn', 'remote.secrets-unreadable')
    }
    for (const id of remoteChannelIds) {
      collected.push(...collectCredentialSecrets(await this.options.store.readCredential(id).catch(() => null)))
    }
    if (this.codexEpoch !== epoch) return
    this.secrets = collected
    this.secretsReadAt = this.now()
  }

  private redaction() {
    return { secrets: this.secrets, homeDirectory: this.options.homeDirectory, platform: this.platform }
  }

  /**
   * 排进这个渠道的发件队，一条发完（或失败）才轮到下一条。轮到时遥控已经关过（M14），就不发了，按失败交回。
   */
  private enqueueOutbound<T>(runtime: ChannelRuntime, send: () => Promise<T>): Promise<T> {
    const epoch = runtime.outboxEpoch
    const next = runtime.outbox.then(() => {
      if (runtime.outboxEpoch !== epoch) throw new RemoteSendDroppedError()
      return send()
    })
    runtime.outbox = next.then(() => undefined, () => undefined)
    return next
  }

  private noteSendFailed(channel: RemoteChannelId, kind: RemoteOutbound['kind'], error: unknown): never {
    if (error instanceof RemoteSendDroppedError) this.options.log('info', 'remote.send-dropped', { channel, kind })
    else this.options.log('warn', 'remote.send-failed', { channel, kind })
    throw new Error('send failed')
  }

  /** replyContext 传 null 是不带平台句柄：回的不是绑定的人时，不能把他的句柄拿给别人用。 */
  private deliver(
    runtime: ChannelRuntime,
    peer: RemotePeer,
    message: RemoteOutbound,
    replyContext: string | null | undefined = runtime.replyContext,
  ): Promise<void> {
    const adapter = runtime.adapter
    if (!adapter) return Promise.resolve()
    return this.enqueueOutbound(runtime, () => adapter.send(peer, message, replyContext ?? undefined))
      .catch((error: unknown) => this.noteSendFailed(runtime.id, message.kind, error))
  }

  /** 审批卡走能改样子的那条路（YK-8），跟文字排在同一条发件队里，交回卡片编号。 */
  private deliverApprovalCard(
    runtime: ChannelRuntime,
    adapter: RemoteChannelAdapter & Required<Pick<RemoteChannelAdapter, 'sendApproval'>>,
    peer: RemotePeer,
    message: RemoteOutboundApproval,
  ): Promise<string> {
    return this.enqueueOutbound(runtime, () => adapter.sendApproval(peer, message))
      .catch((error: unknown) => this.noteSendFailed(runtime.id, message.kind, error))
  }

  /**
   * 处理过的审批卡改样子（YK-8）：标题换成结果、按钮去掉，正文去掉「回 同意 N」那句。星芒在退、渠道关了或换了
   * 一个连接就不改；改不成只记日志，手机上「已同意第 N 条。」那句文字照样发。
   */
  private closeApprovalCard(
    runtime: ChannelRuntime,
    peerEpoch: number,
    adapter: RemoteChannelAdapter | null,
    card: Promise<string | null>,
    request: RemoteApprovalRequest,
    outcome: RemoteApprovalOutcome,
  ): void {
    if (!approvalCards(adapter)) return
    void card.then(async (handle) => {
      if (!handle || this.disposed || runtime.adapter !== adapter || runtime.peerEpoch !== peerEpoch) return
      const text = redactRemoteText(formatApprovalBody(request), this.redaction())
      await adapter.updateApproval(handle, { kind: 'approval', request, text }, outcome)
    }).catch(() => {
      this.options.log('warn', 'remote.approval-card-update-failed', { channel: runtime.id, outcome })
    })
  }

  /** 整段都发出去了返回 true；没人可发、渠道没连着、哪一段没发出去都是 false（M03 靠它知道回答送没送到）。 */
  private async sendText(
    runtime: ChannelRuntime,
    text: string,
    peer = runtime.peer,
    replyContext: string | null | undefined = runtime.replyContext,
  ): Promise<boolean> {
    const adapter = runtime.adapter
    if (!peer || !adapter) return false
    const current = this.captureChannel(runtime)
    await this.refreshSecrets()
    const chunks = splitRemoteText(redactRemoteText(text, this.redaction()), adapter.capabilities.maxTextLength, maxReplyChunks)
    for (const chunk of chunks) {
      try {
        if (!current()) return false
        await this.deliver(runtime, peer, { kind: 'text', text: chunk }, replyContext)
      } catch {
        return false
      }
    }
    return true
  }

  /**
   * 关遥控那句道别（M14）：这时连接已经从渠道上摘下，发件队也清过，直接交给要关的这份连接，不排在关之前那些后面。
   */
  private async sendFarewell(
    channel: RemoteChannelId,
    adapter: RemoteChannelAdapter,
    text: string,
    peer: RemotePeer,
    replyContext: string | undefined,
  ): Promise<void> {
    await this.refreshSecrets()
    const chunks = splitRemoteText(redactRemoteText(text, this.redaction()), adapter.capabilities.maxTextLength, maxReplyChunks)
    for (const chunk of chunks) {
      try {
        await adapter.send(peer, { kind: 'text', text: chunk }, replyContext)
      } catch {
        this.options.log('warn', 'remote.send-failed', { channel, kind: 'text' })
        return
      }
    }
  }

  /**
   * 这一轮做完了的回答（M03）：没送到手机就留一份，等手机那头通了补发。不留的话电脑上记着做完了，手机上什么都
   * 没收到，发「状态」取不回，发「重试」又让 Codex 从头做一遍、再扣一次钱。
   */
  private sendAnswer(runtime: ChannelRuntime, text: string): void {
    if (!runtime.peer) return
    // 先同步登记，再开始读取脱敏信息和发送。排在收件队里的“重试”也能认出本轮已完成。
    const answer = { remaining: [text], peerUserId: runtime.peer.userId, at: this.now(), latest: true }
    runtime.undeliveredAnswer = answer
    void this.deliverAnswer(runtime, answer, false)
  }

  private resendUndeliveredAnswer(runtime: ChannelRuntime): Promise<AnswerResendResult | null> {
    if (runtime.answerResend) return runtime.answerResend
    const pending = runtime.undeliveredAnswer
    if (!pending) return Promise.resolve(null)
    if (this.now() - pending.at > undeliveredAnswerTtlMs || runtime.peer?.userId !== pending.peerUserId) {
      runtime.undeliveredAnswer = null
      return Promise.resolve(null)
    }
    return this.deliverAnswer(runtime, pending, true)
  }

  private deliverAnswer(runtime: ChannelRuntime, answer: UndeliveredAnswer, retry: boolean): Promise<AnswerResendResult | null> {
    const adapter = runtime.adapter
    const peer = runtime.peer
    if (!adapter || !peer) return Promise.resolve(null)
    const replyContext = runtime.replyContext
    const current = this.captureChannel(runtime)
    const valid = () => current() && runtime.undeliveredAnswer === answer && runtime.peer?.userId === answer.peerUserId
    const sending = (async () => {
      await this.refreshSecrets()
      if (!valid()) return null
      const limit = adapter.capabilities.maxTextLength
      answer.remaining = answer.remaining.flatMap((chunk) =>
        splitRemoteText(redactRemoteText(chunk, this.redaction()), limit, maxReplyChunks))
      // 补发说明单独计算，不能挤掉最后一段回答。
      const prefix = retry ? remoteMessages.answerResent + '\n\n' : ''
      try {
        let header = prefix
        if (header && answer.remaining.length && header.length + answer.remaining[0].length > limit) {
          await this.deliver(runtime, peer, { kind: 'text', text: header.trim() }, replyContext)
          header = ''
        }
        while (answer.remaining.length && valid()) {
          await this.deliver(runtime, peer, { kind: 'text', text: header + answer.remaining[0] }, replyContext)
          answer.remaining.shift()
          header = ''
        }
        if (!valid()) return null
        runtime.undeliveredAnswer = null
        if (retry) this.options.log('info', 'remote.answer-resent', { channel: runtime.id })
        return { sent: true, latest: answer.latest }
      } catch {
        if (!valid()) return null
        this.options.log('warn', 'remote.answer-undelivered', { channel: runtime.id })
        return { sent: false, latest: answer.latest }
      }
    })().finally(() => {
      if (runtime.answerResend === sending) runtime.answerResend = null
    })
    runtime.answerResend = sending
    return sending
  }

  private onInbound(runtime: ChannelRuntime, adapter: RemoteChannelAdapter, message: RemoteInbound): void {
    // 一个渠道的消息按到达顺序一条条处理，配对、指令、审批不会互相插队。只有一种例外（YR-6）：「停止」「同意 / 拒绝」
    // 不等前面光发图的那几条取完，别的照旧要等；前面有一句还排在图后面的话，就连它一起等，「停止」停得到它。
    if (!runtime.enabled || runtime.adapter !== adapter || this.disposed || this.replacingAdapters.has(adapter)) return
    const current = this.captureChannel(runtime)
    // “重试”到达时若答案正在发送，在它轮到读设置前送达也不能重新执行。
    // 入队前去重。若旧队列还在等下载，切号后的重投也不能越过队列先执行。
    if (message.direct && message.peer.channel === runtime.id && message.kind !== 'approval' && message.kind !== 'stop'
      && !this.markSeen(runtime, message.messageId)) return
    const receipt = runtime.undeliveredAnswer
    const selection = this.captureSelection()
    const ahead = runtime.inbox
    const hasPending = () => this.pendingFor(runtime.id).length > 0
    const urgent = jumpsImageFetch(message, hasPending())
    const handled = (urgent ? runtime.inboxExceptImages : ahead)
      .then(async () => {
        // 排队时还算「同意」，轮到时那条已经没了（比如到点自动拒绝了）：这句要交给 Codex，回到原来的位置等前面的图。
        if (urgent && !jumpsImageFetch(message, hasPending())) await ahead
        if (current()) await this.handleInbound(runtime, message, current, receipt, selection)
      })
      .catch(() => {
        this.options.log('error', 'remote.inbound-failed', { channel: runtime.id })
      })
    runtime.inbox = urgent ? Promise.all([ahead, handled]).then(() => undefined) : handled
    if (!imageOnly(message)) runtime.inboxExceptImages = handled
  }

  private async handleInbound(runtime: ChannelRuntime, message: RemoteInbound, current: () => boolean, receipt: UndeliveredAnswer | null, selection: () => boolean): Promise<void> {
    if (!runtime.enabled || message.peer.channel !== runtime.id) return
    this.noteInboundSeen(runtime, message.direct)
    if (!message.direct) {
      this.options.log('info', 'remote.dropped', { channel: runtime.id, reason: 'not-direct' })
      return
    }
    const now = this.now()
    // 电脑时间往回调过（比如照着提醒调准了），开启时间按调好的钟改记成现在（#1407 P3-5）：不然调准以后，
    // 原来快了多久，就有多久发的话还被当成开启前的。现在不会早于真正的开启时间，所以比起时间一直准的电脑，
    // 不会多放进一条旧消息。
    if (message.sentAt !== undefined && runtime.acceptAfter !== undefined && message.sentAt < runtime.acceptAfter) return
    if (now < runtime.startedAt) runtime.startedAt = now
    if (message.sentAt !== undefined && isStaleInbound(message.sentAt, runtime.startedAt, now)) {
      this.options.log('info', 'remote.dropped', { channel: runtime.id, reason: 'stale' })
      if (message.kind !== 'approval' && message.kind !== 'stop') {
        if (isStaleOnlyByClock(message.sentAt, runtime.startedAt, now, message.clockAheadMs)) await this.warnClockAhead(runtime, message)
        else if (sentWhileOpen(message.sentAt, runtime.startedAt)) await this.noticeStale(runtime, message, now - message.sentAt)
      }
      return
    }
    const settings = await this.options.store.readSettings()
    const bound = settings.channels[runtime.id]?.boundPeer
    if (!current()) return
    if (!bound || bound.userId !== message.peer.userId) {
      await this.tryPair(runtime, message)
      return
    }
    // 先记下再处理：处理到一半星芒退出了，重开以后平台再送一遍也不再做。
    if (message.kind !== 'approval' && message.kind !== 'stop') await this.saveRecentMessageId(runtime, message.messageId)
    if (!current()) return
    runtime.peer = message.peer
    if (message.replyContext) runtime.replyContext = message.replyContext
    runtime.staleNoticeAt = 0
    this.lastPhoneMessageAt = this.now()
    this.touch(runtime)
    // 他发来了消息，手机那头是通的：做完了没送到的回答先补上，再处理这一条（M03）。这时还有一轮在做的话，要补的是
    // 更早那轮的，「重试」用不上它；不等它发完，「停止」「同意」不往后排。
    const resending = this.resendUndeliveredAnswer(runtime)
    const resent = runtime.turn ? null : await resending
    if (!current()) return
    if (message.kind === 'unsupported') {
      await this.sendText(runtime, remoteMessages.unsupported)
      return
    }
    if (message.kind === 'approval') {
      await this.answerApprovalCard(runtime, message)
      return
    }
    if (message.kind === 'stop') {
      await this.stopFromProgressCard(runtime, message)
      return
    }
    // 先做配对、去重，再决定是否接收任务。确认前到达的内容即使排在选对话的指令后面，也不代发。
    const blocked = () => !selection() || this.needsSelection(settings)
    let text: string
    // 跟这句话一起发来、刚攒上的图（M05）：这句话没被收下时连它们一起退回。
    let incoming: readonly string[] = []
    // 这条带的图一张都没收下（M04）：是要做的事就先不交给 Codex。收不了图的（没配存图的地方）照旧只回不支持那句。
    let imagesMissed = false
    if (message.kind === 'image') {
      if (blocked()) {
        await this.sendText(runtime, remoteMessages.conversationHeld)
        return
      }
      const canReceive = Boolean(runtime.adapter?.fetchImage && this.options.imageStore)
      const received = await this.receiveImages(runtime, message)
      if (!received || !current()) return
      // 图和字一起发来的（飞书富文本、微信图文）：图已经攒上，字照常当一句话处理，是要做的事就带着图交出去。
      if (!message.text?.trim()) return
      incoming = received
      imagesMissed = canReceive && message.images.length > 0 && received.length === 0
      text = message.text
    } else {
      text = message.text
    }
    const command = parseRemoteCommand(text, this.pendingFor(runtime.id).length > 0)
    if ((command.kind === 'prompt' || command.kind === 'retry') && blocked()) {
      this.returnIncomingImages(runtime, incoming)
      await this.sendText(runtime, remoteMessages.conversationHeld)
      return
    }
    switch (command.kind) {
      case 'help':
        await this.sendText(runtime, this.needsSelection(settings) ? remoteMessages.conversationHelp : remoteMessages.help)
        return
      case 'status':
        const status = await this.statusReply(runtime)
        if (current()) await this.sendText(runtime, this.needsSelection(settings) ? `${status}\n${remoteMessages.conversationChooseAgain}` : status)
        return
      case 'folders':
        const folders = await this.workspaceListReply(runtime)
        if (current()) await this.sendText(runtime, folders)
        return
      case 'use-folder':
        await this.useWorkspaceFromPhone(runtime, command.index)
        return
      case 'conversations': {
        runtime.conversationChoices = []
        const conversations = await this.conversationListReply(runtime)
        if (current() && selection()) {
          const sent = await this.sendText(runtime, conversations)
          if (!sent && current()) runtime.conversationChoices = []
        }
        return
      }
      case 'use-conversation':
        if (this.folderSwitches.size) await this.sendText(runtime, remoteMessages.conversationBusy)
        else if (!selection() || (this.needsSelection(settings) && !runtime.conversationChoices?.length)) {
          await this.sendText(runtime, remoteMessages.conversationChooseAgain)
        } else await this.switchingFolder(() => this.useConversationFromPhone(runtime, command.index))
        return
      case 'retry':
        // 上一句其实做完了，只是回答刚才没送到、这会儿才补发（M03）：不让 Codex 再做一遍，真要重做就再发一次「重试」。
        // 补发也没成的同样不重做，做完的回答发不到手机，重做一遍也一样发不到。
        if (resent?.latest || (receipt?.latest && this.now() - receipt.at <= undeliveredAnswerTtlMs)) {
          if (resent?.sent || (receipt && !runtime.undeliveredAnswer)) await this.sendText(runtime, remoteMessages.retryAfterAnswerResent)
          return
        }
        if (!runtime.lastPrompt) {
          await this.sendText(runtime, runtime.lastPromptLeftBehind ? remoteMessages.retryAfterFolderSwitch : remoteMessages.nothingToRetry)
          return
        }
        await this.runPrompt(runtime, runtime.lastPrompt, selection, true, incoming)
        return
      case 'stop':
        if (!runtime.turn) {
          await this.sendText(runtime, remoteMessages.nothingToStop)
          return
        }
        const outcome = await this.stopTurn(runtime)
        if (current()) await this.replyToStop(runtime, outcome)
        return
      case 'new-thread':
        // 上一条没停成就不开新对话（M01）：不然旧的那一轮还在跑，新对话里又开一轮。
        if (runtime.turn && (await this.stopTurn(runtime)) === 'running') {
          if (!current()) return
          await this.sendText(runtime, remoteMessages.newThreadStopPending)
          this.emitSoon()
          return
        }
        if (!current()) return
        await this.abandonTurn(runtime)
        if (!current()) return
        if (this.folderSwitches.size || !selection()) {
          await this.sendText(runtime, remoteMessages.conversationBusy)
          return
        }
        try {
          await this.switchingFolder(() => this.forgetChosenConversation())
        } catch {
          if (current()) await this.sendText(runtime, remoteMessages.conversationNotSaved)
          return
        }
        if (!current()) return
        this.startOverThread(runtime)
        // 攒着还没用的图一起扔掉（YF-14）；上一句带过的留着给「重试」。
        this.releaseImages(runtime.pendingImages)
        runtime.pendingImages = []
        await this.sendText(runtime, remoteMessages.newThread)
        this.emitSoon()
        return
      case 'close':
        await this.closeFromPhone(runtime)
        return
      case 'approval':
        await this.answerApproval(runtime, command.decision, command.approvalId)
        return
      case 'prompt':
        if (imagesMissed) {
          await this.sendText(runtime, remoteMessages.imagesMissedPromptHeld)
          return
        }
        await this.runPrompt(runtime, command.text, selection, false, incoming)
    }
  }

  /**
   * 手机上发来的图（YF-14）：走到这里已经核过是绑定的那个人，这才去平台取。认过开头字节是图片的存下来攒着，
   * 等下一句话一起交给 Codex；取不到、太大、攒满了，每种原因回一句。只有图、没带字、之前没攒着图时回一句
   * 「收到图片」，免得连发几张收到一串一样的话。返回这条消息里攒上的图；null = 取图的这一会儿渠道关了或者
   * 换了人，别再往下做。
   */
  private async receiveImages(runtime: ChannelRuntime, message: RemoteInboundImage): Promise<string[] | null> {
    const adapter = runtime.adapter
    const store = this.options.imageStore
    if (!adapter?.fetchImage || !store) {
      await this.sendText(runtime, remoteMessages.unsupported)
      return []
    }
    const current = this.captureChannel(runtime)
    const selection = this.captureSelection()
    const stillHere = () => current() && selection() && runtime.peer?.userId === message.peer.userId
    const hadPending = runtime.pendingImages.length > 0
    const problems = new Set<string>()
    const added: string[] = []
    for (const ref of message.images) {
      if (runtime.pendingImages.length >= remoteImagesPerPrompt) {
        problems.add(remoteMessages.imagesFull)
        break
      }
      if (!stillHere()) return null
      const result = await adapter.fetchImage(ref, remoteImageMaxBytes).catch(() => ({ ok: false, reason: 'failed' } as const))
      if (!stillHere()) return null
      if (!result.ok) {
        problems.add(imageProblemMessage(runtime.id, result.reason))
        continue
      }
      if (result.bytes.byteLength > remoteImageMaxBytes) {
        problems.add(remoteMessages.imageTooLarge)
        continue
      }
      const type = sniffRemoteImageType(result.bytes)
      if (!type) {
        this.options.log('warn', 'remote.image-not-recognized', { channel: runtime.id })
        problems.add(remoteMessages.imageFailed)
        continue
      }
      let saved: string
      try {
        saved = await store.save(result.bytes, type)
      } catch {
        if (!stillHere()) return null
        this.options.log('warn', 'remote.image-save-failed', { channel: runtime.id })
        problems.add(remoteMessages.imageFailed)
        continue
      }
      if (!stillHere()) {
        this.releaseImages([saved])
        return null
      }
      runtime.pendingImages.push(saved)
      added.push(saved)
    }
    this.options.log('info', 'remote.images-received', { channel: runtime.id, added: added.length, offered: message.images.length })
    for (const problem of problems) {
      if (!stillHere()) return null
      await this.sendText(runtime, problem)
    }
    if (stillHere() && added.length > 0 && !hadPending && !message.text?.trim()) await this.sendText(runtime, remoteMessages.imageReceived)
    return stillHere() ? added : null
  }

  /**
   * 手机上发「关闭遥控」（YF-17）：手机丢了、发现不对劲，换台设备登录同一个账号就能当场关。跟托盘「关掉手机遥控」一样
   * 开着的渠道全关（同一个人两个渠道都开着时，只关一个等于没关），只是每个配对过的人收到的是「已关闭」那句。
   * 只认配对过的人（走到这里之前已经核过），要再开只能回电脑上。
   * 「打开星芒时自动打开遥控」（YF-9）也一起关掉（YR-1）：不然星芒一重开（夜里装系统更新重启、闲时装完新版、崩溃再开）
   * 遥控就自己连回去，急停只管到下一次重开，手机上那句「要再用，请在电脑上重新打开」也成了错话。
   * 先关开关再断渠道：两步之间星芒要是退出了，渠道本来也跟着断了，反过来就会留下一个下次自己连上的开关。
   * 开关没记下来（写设置失败）也照样断渠道，当场停住比什么都要紧。
   */
  private async closeFromPhone(from: ChannelRuntime): Promise<void> {
    const autoStartCleared = await this.clearAutoStartFromPhone()
    this.options.log('info', 'remote.closed-from-phone', { channel: from.id, autoStartCleared })
    for (const id of remoteChannelIds) {
      const runtime = this.runtimes[id]
      if (runtime.enabled) await this.disableChannel(runtime, remoteMessages.closedFromPhone)
    }
    await this.emit()
  }

  /** 关掉了返回 true；本来就没开、或者没记下来返回 false（没记下来另记一条日志）。 */
  private async clearAutoStartFromPhone(): Promise<boolean> {
    try {
      if (!(await this.options.store.readSettings()).autoStart) {
        this.forgetAutoStart()
        return false
      }
      await this.options.store.updateSettings((settings) => {
        delete settings.autoStart
      })
      this.forgetAutoStart()
      return true
    } catch {
      this.options.log('warn', 'remote.auto-start-unsaved')
      return false
    }
  }

  /** 盘上自动打开已经关了：idleInstallHold 那份跟着关，不然在电脑上手动再打开遥控时还当重开会自己连回去（YR-3）。 */
  private forgetAutoStart(): void {
    this.autoStartOn = false
    this.autoStartLoaded = true
  }

  private staleNoticedRecently(runtime: ChannelRuntime): boolean {
    return runtime.staleNoticeAt > 0 && Math.abs(this.now() - runtime.staleNoticeAt) < staleNoticeQuietMs
  }

  /**
   * 上次运行里绑定的人发来、处理过的消息编号（YR-2）。重开星芒、开了自动打开时，平台可能把重开前刚做过的话再送一遍，
   * 发送时间还在开启前 1 分钟以内，光看时间挡不住。
   */
  private async loadRecentMessageIds(runtime: ChannelRuntime): Promise<void> {
    const stored = (await this.options.store.readSettings()).channels[runtime.id]?.recentMessageIds ?? []
    for (const messageId of stored) this.markSeen(runtime, messageId)
  }

  /** 把绑定的人这条消息的编号记进设置（YR-2）。记不下来照样处理：这次运行里内存那份照样挡得住重送。 */
  private async saveRecentMessageId(runtime: ChannelRuntime, messageId: string): Promise<void> {
    try {
      await this.options.store.updateSettings((settings) => {
        const stored = settings.channels[runtime.id] ?? emptyChannelSettings()
        stored.recentMessageIds = appendRecentMessageId(stored.recentMessageIds, messageId)
        settings.channels[runtime.id] = stored
      })
    } catch {
      this.options.log('warn', 'remote.message-id-unsaved', { channel: runtime.id })
    }
  }

  /** 第一次见到这条消息返回 true；见过的（长轮询重连、飞书重投、微信重连从头拉会送重）返回 false。 */
  private markSeen(runtime: ChannelRuntime, messageId: string): boolean {
    if (runtime.seen.has(messageId)) return false
    runtime.seen.add(messageId)
    if (runtime.seen.size > seenMessageLimit) {
      const oldest = runtime.seen.values().next().value
      if (oldest !== undefined) runtime.seen.delete(oldest)
    }
    return true
  }

  /**
   * 电脑上的时间快了，手机刚发的话被当成旧的丢掉（#1407 P3-5）：照样不执行，只跟发的人说一声，免得手机上
   * 一直没有回音。只回绑定的那个人，或者正在配对、发来的正是这次配对码的人（电脑时间快了，配对码一样会被
   * 当成旧的丢掉，发码的就是要绑定的那个人）；别人照旧不回话，免得拿消息探出这里有个遥控。这条配对码不算
   * 输错，也不拿它配对。
   */
  private async warnClockAhead(runtime: ChannelRuntime, message: RemoteInboundText | RemoteInboundImage | RemoteInboundUnsupported): Promise<void> {
    const current = this.captureChannel(runtime)
    const bound = (await this.options.store.readSettings()).channels[runtime.id]?.boundPeer
    if (!current()) return
    const pairing = runtime.pairing
    const isBound = bound?.userId === message.peer.userId
    const holdsPairingCode = message.kind === 'text' && pairing !== null && pairing.expiresAt > this.now()
      && normalizePairingAttempt(message.text) === pairing.code
    if (!isBound && !holdsPairingCode) return
    this.options.log('warn', 'remote.clock-ahead', {
      channel: runtime.id,
      aheadSeconds: Math.round((message.clockAheadMs ?? 0) / 1000),
    })
    await this.sendText(runtime, remoteMessages.clockAhead, message.peer, message.replyContext ?? (isBound ? runtime.replyContext : null))
  }

  /**
   * 遥控开着、电脑合盖或断网时发的消息，回来时已经超过 10 分钟（D66 / YKS-9）：照旧不执行，只给绑定的人回一句，
   * 免得手机上白等。电脑回来时攒着的几条是一下子送来的，一批只回一句（1 分钟内回过就不再回），说的是
   * 这一批里第一条的分钟数；陌生人照旧不回，免得拿消息探出这里有个遥控。
   */
  private async noticeStale(runtime: ChannelRuntime, message: RemoteInboundText | RemoteInboundImage | RemoteInboundUnsupported, ageMs: number): Promise<void> {
    if (this.staleNoticedRecently(runtime)) return
    const current = this.captureChannel(runtime)
    const bound = (await this.options.store.readSettings()).channels[runtime.id]?.boundPeer
    if (!current() || bound?.userId !== message.peer.userId || this.staleNoticedRecently(runtime)) return
    runtime.staleNoticeAt = this.now()
    const minutes = Math.max(1, Math.floor(ageMs / 60_000))
    await this.sendText(runtime, staleMessageNotice(minutes), message.peer, message.replyContext ?? runtime.replyContext)
  }

  /** 记下这次打开以后收到过哪种消息（YF-2）；配对码正挂着时变了就推一份快照，卡片上那句跟着换或消失。 */
  private noteInboundSeen(runtime: ChannelRuntime, direct: boolean): void {
    const next: RemoteInboundSeen = direct ? 'direct' : runtime.inboundSeen === 'none' ? 'group' : runtime.inboundSeen
    if (next === runtime.inboundSeen) return
    runtime.inboundSeen = next
    if (runtime.pairing) this.emitSoon()
  }

  private async tryPair(runtime: ChannelRuntime, message: RemoteInbound): Promise<void> {
    const current = this.captureChannel(runtime)
    const pairing = runtime.pairing
    // 没在配对、或者不是配对码：不回话，免得别人拿消息探出这里有个遥控。
    if (!pairing || message.kind !== 'text') return
    if (pairing.expiresAt <= this.now()) {
      this.clearPairing(runtime)
      this.emitSoon()
      return
    }
    const attempt = normalizePairingAttempt(message.text)
    if (!attempt) return
    if (attempt !== pairing.code) {
      pairing.failures += 1
      this.options.log('warn', 'remote.pairing-mismatch', { channel: runtime.id, failures: pairing.failures })
      if (pairing.failures >= maxPairingFailures) {
        this.clearPairing(runtime)
        runtime.pairingLocked = true
        this.options.log('warn', 'remote.pairing-locked', { channel: runtime.id })
      }
      // 电脑卡片上跟着显示错了几次、作废了没有（D66 / YKS-21）；手机那边照旧不回。
      this.emitSoon()
      return
    }
    this.clearPairing(runtime)
    this.invalidateSelection()
    // 已经绑着别人（电脑上点了「换人」）：先跟原来那个人说一声，再换。
    await this.tellUnbound(runtime)
    if (!current()) return
    await this.forgetPeer(runtime)
    if (!current()) return
    await this.options.store.updateSettings((settings) => {
      if (!current()) return
      const stored = settings.channels[runtime.id] ?? emptyChannelSettings()
      stored.boundPeer = {
        userId: message.peer.userId,
        boundAt: this.now(),
        ...(message.peer.displayName ? { displayName: message.peer.displayName.slice(0, 64) } : {}),
      }
      settings.channels[runtime.id] = stored
    })
    if (!current()) return
    runtime.peer = message.peer
    if (message.replyContext) runtime.replyContext = message.replyContext
    this.touch(runtime)
    this.options.log('info', 'remote.paired', { channel: runtime.id })
    const settings = await this.options.store.readSettings()
    if (!current()) return
    await this.sendText(runtime, this.needsSelection(settings) ? `配对成功。${remoteMessages.conversationChooseAgain}` : remoteMessages.paired)
    this.emitSoon()
  }

  private async answerApproval(runtime: ChannelRuntime, decision: RemoteApprovalDecision, approvalId?: string): Promise<void> {
    const waiting = this.pendingFor(runtime.id)
    let target: PendingApproval | undefined
    if (approvalId !== undefined) {
      target = waiting.find((entry) => entry.id === approvalId)
      if (!target) {
        await this.sendText(runtime, unknownApprovalMessage(approvalId))
        return
      }
    } else if (waiting.length === 1) target = waiting[0]
    else if (waiting.length > 1) {
      await this.sendText(runtime, whichApprovalMessage(waiting.map((entry) => entry.id)))
      return
    } else return
    await this.settleApproval(runtime, target, decision)
  }

  /**
   * 卡片按钮只认发这张卡片时的那一条：编号和随机串都对上才算。旧卡片一直留在聊天记录里随时能点，
   * 处理过的、超时的、星芒重开前发的都不认，免得点一张旧的「同意」同意了一条没看过的新命令。
   */
  private async answerApprovalCard(runtime: ChannelRuntime, message: RemoteInboundApproval): Promise<void> {
    const target = message.nonce === null
      ? undefined
      : this.pendingFor(runtime.id).find((entry) => entry.id === message.approvalId && entry.nonce === message.nonce)
    if (!target) {
      this.options.log('info', 'remote.approval-card-stale', { channel: runtime.id })
      await this.sendText(runtime, remoteMessages.staleApprovalCard)
      return
    }
    await this.settleApproval(runtime, target, message.decision)
  }

  private async settleApproval(runtime: ChannelRuntime, target: PendingApproval, decision: RemoteApprovalDecision, from: 'phone' | 'computer' = 'phone'): Promise<void> {
    target.settle(decision)
    this.options.log('info', 'remote.approval-answered', { channel: runtime.id, decision, from })
    await this.sendText(runtime, decision === 'accept' ? approvalAcceptedMessage(target.id) : approvalDeclinedMessage(target.id))
    this.emitSoon()
  }

  /** 手机上发「文件夹」（YF-19）。列出来的记在 folderChoices 上，「文件夹 N」照这份认（M18）。 */
  private async workspaceListReply(runtime: ChannelRuntime): Promise<string> {
    const current = this.captureChannel(runtime)
    const settings = await this.options.store.readSettings()
    const list = remoteWorkspaceList(settings)
    if (!current()) return ''
    runtime.folderChoices = list
    const shown = (folder: string) => remoteDisplayPath(folder, this.options.homeDirectory, this.platform)
    return workspaceListMessage(list.map(shown), settings.workspaceDirectory ? shown(settings.workspaceDirectory) : null)
  }

  /**
   * 手机上发「文件夹 N」（YF-19）：只能切到电脑上亲手加过的那几个，跟电脑上「用这个」一样从新对话开始。
   * 这一轮还没做完（含等你同意）时不换。
   */
  private async useWorkspaceFromPhone(runtime: ChannelRuntime, index: number): Promise<void> {
    const current = this.captureChannel(runtime)
    const settings = await this.options.store.readSettings()
    if (!current()) return
    const list = remoteWorkspaceList(settings)
    // 按手机上看到的那份单子取第 N 个（M18）：列过以后电脑上增删了，第 N 个就不是他看到的那个了。
    const target = (runtime.folderChoices ?? list)[index - 1]
    if (index < 1 || !target) {
      await this.sendText(runtime, workspaceMissingMessage(index))
      return
    }
    if (!list.includes(target)) {
      await this.sendText(runtime, remoteMessages.folderListChanged)
      return
    }
    const shown = remoteDisplayPath(target, this.options.homeDirectory, this.platform)
    if (target === settings.workspaceDirectory) {
      await this.sendText(runtime, workspaceAlreadyInUseMessage(shown))
      return
    }
    // 换文件夹会丢掉攒着的图（M06），先记下有没有，换完好告诉他。
    const hadImages = runtime.pendingImages.length > 0
    const switched = await this.switchingFolder(async () => {
      if (remoteChannelIds.some((id) => this.runtimes[id].turn)) return 'busy'
      try {
        validateRemoteWorkspace(target, this.options.homeDirectory, this.platform)
        await this.switchWorkspace(target, current)
      } catch {
        return 'unusable'
      }
      return 'switched'
    })
    if (!current()) return
    if (switched === 'busy') {
      await this.sendText(runtime, remoteMessages.workspaceBusy)
      return
    }
    if (switched === 'unusable') {
      this.options.log('warn', 'remote.workspace-unusable', { channel: runtime.id })
      await this.sendText(runtime, workspaceUnusableMessage(shown))
      return
    }
    // 手机上已经说了「从新对话开始」，下一句不用再提醒「前面的记不得了」。
    runtime.threadLost = false
    this.options.log('info', 'remote.workspace-switched', { channel: runtime.id, from: 'phone' })
    const reply = settings.conversationNeedsSelection
      ? `已切换至 ${shown}。${remoteMessages.conversationChooseAgain}`
      : workspaceSwitchedMessage(shown)
    await this.sendText(runtime, hadImages ? `${reply}\n${remoteMessages.pendingImagesDroppedOnFolderSwitch}` : reply)
    this.emitSoon()
  }

  /**
   * 手机上发「对话」（接对话第 18、19 句）：只列电脑上加过的文件夹里的，新的文件夹只能在电脑上选。列出来的记在
   * conversationChoices 上，「对话 N」照这个次序认。
   */
  private async conversationListReply(runtime: ChannelRuntime): Promise<string> {
    const live = this.captureChannel(runtime)
    const selection = this.captureSelection()
    let client: CodexAppServerClient
    try {
      client = await this.ensureCodex()
    } catch {
      return remoteMessages.codexUnavailable
    }
    if (!this.resumeAvailable(this.codexVersion)) return remoteMessages.conversationUnsupported
    let choices: VisibleConversation[]
    try {
      choices = await this.readConversations(client, phoneConversationScan)
    } catch {
      this.options.log('warn', 'remote.conversations-unreadable', { channel: runtime.id })
      return remoteMessages.conversationResumeFailed
    }
    if (!live() || !selection() || this.codex !== client) return remoteMessages.conversationResumeFailed
    runtime.conversationChoices = choices
    const current = await this.currentConversationId(runtime)
    const list = conversationListMessage(choices.map((entry) => ({
      title: entry.title,
      folderName: remoteFolderName(entry.cwd, this.platform),
      updatedAt: entry.updatedAt,
      current: entry.threadId === current,
    })))
    return this.hideConversationTitles && choices.length ? `已隐藏标题，请按文件夹和时间核对。\n${list}` : list
  }

  /** 这个渠道现在在哪段对话里：开着的那份，没开就是电脑页上选的那段；都没有（新对话）是 null。 */
  private async currentConversationId(runtime: ChannelRuntime): Promise<string | null> {
    const settings = await this.options.store.readSettings()
    return this.needsSelection(settings) ? null : runtime.threadId ?? this.chosen(settings)?.threadId ?? null
  }

  /**
   * 手机上发「对话 N」（接对话第 20~27 句）：当场接上那段（thread/resume），接不上就不换；接上了它所在的文件夹换成
   * 正在用的，「手机端的对话」也记成它，电脑页上跟着变。Codex 正在处理消息时不换（含别的渠道）。
   */
  private async useConversationFromPhone(runtime: ChannelRuntime, index: number): Promise<void> {
    const current = this.captureChannel(runtime)
    const selection = this.captureSelection()
    const live = () => current() && selection()
    if (remoteChannelIds.some((id) => this.runtimes[id].turn)) {
      await this.sendText(runtime, remoteMessages.conversationBusy)
      return
    }
    let client: CodexAppServerClient
    try {
      client = await this.ensureCodex()
    } catch {
      if (live()) await this.sendText(runtime, remoteMessages.codexUnavailable)
      return
    }
    if (!live() || this.codex !== client) return
    if (!this.resumeAvailable(this.codexVersion)) {
      await this.sendText(runtime, remoteMessages.conversationUnsupported)
      return
    }
    let choices = runtime.conversationChoices
    if (!choices) {
      try {
        choices = await this.readConversations(client, phoneConversationScan)
      } catch {
        if (live()) await this.sendText(runtime, remoteMessages.conversationResumeFailed)
        return
      }
      if (!live() || this.codex !== client) return
      runtime.conversationChoices = choices
    }
    const target = choices[index - 1]
    if (index < 1 || !target) {
      await this.sendText(runtime, conversationMissingMessage(index))
      return
    }
    const active = await this.currentConversationId(runtime)
    if (!live()) return
    if (target.threadId === active) {
      await this.sendText(runtime, remoteMessages.conversationAlreadyCurrent)
      return
    }
    const settings = await this.options.store.readSettings()
    if (!live()) return
    const folder = remoteWorkspaceList(settings).find((entry) => sameRemoteFolder(entry, target.cwd, this.platform))
    const wantedPermission: RemotePermission = settings.permission ?? 'default'
    let lowered: RemotePermission | null
    try {
      if (!folder) throw new Error('folder no longer added')
      validateRemoteWorkspace(folder, this.options.homeDirectory, this.platform)
      lowered = await this.resumeConversation(client, target, folder, wantedPermission, live)
    } catch (error) {
      if (!live()) return
      // 规矩套不上（这一版 Codex 不支持）照实说，别让人「稍后重试」；别的接不上照旧。
      if (error instanceof RemoteConversationError) {
        await this.sendText(runtime, error.reply)
        return
      }
      this.options.log('warn', 'remote.conversation-resume-failed', { channel: runtime.id, from: 'phone' })
      await this.sendText(runtime, remoteMessages.conversationResumeFailed)
      return
    }
    // 接的这一会儿别的渠道开始了一轮：不在它底下换文件夹，这次不换。
    if (remoteChannelIds.some((id) => this.runtimes[id].turn)) {
      this.startOverThread(runtime)
      await this.sendText(runtime, remoteMessages.conversationBusy)
      return
    }
    try {
      await this.options.store.updateSettings((next) => {
        if (!live() || this.codex !== client) throw new Error(remoteConversationErrors.unreadable)
        next.workspaceDirectories = remoteWorkspaceList(next)
        next.workspaceDirectory = folder
        next.conversationNeedsSelection = true
      })
    } catch {
      if (live()) await this.sendText(runtime, remoteMessages.conversationNotSaved)
      return
    }
    if (!live() || this.codex !== client) return
    this.conversationRevision += 1
    this.selectedThread = target
    this.adoptResumedThread(runtime, target.threadId, wantedPermission, lowered)
    const folderChanged = folder !== settings.workspaceDirectory
    const droppedImages = this.leaveConversationWork(runtime, folderChanged)
    for (const id of remoteChannelIds) {
      if (id === runtime.id) continue
      this.startOverThread(this.runtimes[id])
      this.leaveConversationWork(this.runtimes[id], folderChanged)
    }
    this.options.log('info', 'remote.conversation-chosen', { channel: runtime.id, from: 'phone', lowered: lowered ?? 'no' })
    const switched = conversationSwitchedMessage(target.title, lowered)
    await this.sendText(runtime, droppedImages > 0 ? `${switched}\n${remoteMessages.pendingImagesDroppedOnFolderSwitch}` : switched)
    this.emitSoon()
  }

  /**
   * 在这份 Codex 里接上电脑上已有的那段对话（thread/resume），套上遥控的规矩并核过（applyRemoteRules），由调用方确认采用。
   * 原对话的权限在手机这一档里面就照它的，超出就记成 exceeds，下一句的 turn/start 降下来。回的是降到的那一档，没降是 null。
   * 接不上、Codex 答回来的对话不在这个文件夹里都抛错，规矩套不上抛 RemoteConversationError；这个渠道原来那份对话都不动。
   */
  private async resumeConversation(client: CodexAppServerClient, choice: VisibleConversation, workspace: string, permission: RemotePermission, current: () => boolean): Promise<RemotePermission | null> {
    const { threadId } = choice
    const check = () => {
      if (!current() || this.codex !== client) throw new Error(remoteConversationErrors.unreadable)
      this.checkConversationSource(choice)
    }
    check()
    // 读不出配了哪些外部工具就不接：宁可这一条做不了，也不让手机用上没关掉的工具（同 thread/start）。
    const configRead = await client.request('config/read', { cwd: workspace, includeLayers: true })
    check()
    // ID 不是恢复权限。按原入口的范围再读一次，不扩大手机能看到的目录和数量。
    validateRemoteWorkspace(workspace, this.options.homeDirectory, this.platform)
    const visible = await this.readConversations(client, choice.fromPhone ? phoneConversationScan : pageConversationLimit, configRead)
    check()
    if (!visible.some((entry) => entry.threadId === threadId && entry.modelProvider === choice.modelProvider
      && entry.source === choice.source && sameRemoteFolder(entry.cwd, workspace, this.platform))) throw new RemoteConversationError(remoteMessages.conversationResumeFailed)
    const params = buildThreadResumeParams(threadId, buildRemoteMcpServerOverrides(configRead))
    const config = codexConversationConfigFromRead(configRead)
    const verify = (result: unknown) => {
      const resumed = readResumedThread(result)
      if (!resumed || !isRecord(result) || !isRecord(result.thread) || resumed.threadId !== threadId
        || !sameRemoteFolder(resumed.cwd, workspace, this.platform)
        || (result.thread.cwd != null && !sameRemoteFolder(stringField(result.thread.cwd) ?? '', workspace, this.platform))) {
        throw new RemoteConversationError(remoteMessages.conversationResumeFailed)
      }
      const fields = [result, result.thread].filter((record) => 'modelProvider' in record || 'model_provider' in record)
      if (!fields.length || !fields.every((record) => {
        const provider = codexThreadProvider(record)
        return provider && codexConversationSource(config, provider) === choice.source
      })) throw new RemoteConversationError(remoteMessages.conversationResumeFailed)
      return resumed
    }
    const resumed = verify(await client.request('thread/resume', params))
    check()
    await this.applyRemoteRules(client, params, resumed, check, verify)
    check()
    return resumedPermissionFits(resumed, permission, workspace, this.platform) ? null : permission
  }

  // 手机主动选择时等持久标记保存好才采用，失败时不会留下一个可以直接交任务的 threadId。
  private adoptResumedThread(runtime: ChannelRuntime, threadId: string, permission: RemotePermission, lowered: RemotePermission | null): void {
    runtime.threadId = threadId
    // null = 不另选型号：照原对话的；「手机端使用的模型」单独选了的，下一句照常带上（turnModel）。
    runtime.threadModel = null
    runtime.threadPermission = lowered ? 'exceeds' : permission
    runtime.threadResumed = true
    runtime.threadLost = false
  }

  /**
   * 给接上的对话套上遥控的规矩，再问 Codex 一遍真套上了没有（0.2.25 第三轮复查第 4 条）。规矩靠的是 Codex 的试验字段
   * collaborationMode，哪一版把它改名、去掉了，Codex 不报错，只会悄悄不认，所以不按版本号放行，每次都当场核：
   * 先用 thread/settings/update 写进这份对话，再接一次（同一份 Codex 里接的就是开着的这份，不重读记录），看 Codex
   * 答回来的 collaborationMode 是不是这一段。不是，或者 Codex 明着不认这个请求，就是这一版接不了：手机上的话一句都
   * 不交给它，记下这一版，之后列对话、选对话都直接说不支持。等不到回执、Codex 停了这类一时的错照原样抛，按「接不上」说。
   * Codex 0.169.0、0.171.0、0.172.0 在沙箱里实测过：写进去以后再接答回来的就是这一段；字段名写错时 Codex 照样回成功，
   * 再接答回来的没有这一段。答回来对得上只说明这一版认试验字段，不说明模型收到了：GPT-6 系列上这段会被型号自带的说明
   * 顶掉，送到模型靠的是每句 turn/start 带的 buildRemoteRulesContext（2026-11-30 巡检查出）。
   */
  private async applyRemoteRules(client: CodexAppServerClient, params: Record<string, unknown>, resumed: ResumedThread, check: () => void, verify: (result: unknown) => ResumedThread): Promise<void> {
    try {
      await client.request('thread/settings/update', {
        threadId: resumed.threadId,
        collaborationMode: buildRemoteCollaborationMode(resumed.model, resumed.reasoningEffort),
      })
    } catch (error) {
      check()
      if (codexRejectedRequest(error)) throw this.remoteRulesUnconfirmed('rejected')
      throw error
    }
    check()
    const confirmed = await client.request('thread/resume', params)
    check()
    verify(confirmed)
    if (!remoteRulesInEffect(confirmed)) throw this.remoteRulesUnconfirmed('not-in-effect')
  }

  private checkConversationSource(choice: VisibleConversation | null): void {
    if (!choice || (this.options.readConversationSource && this.options.readConversationSource(choice.modelProvider) !== choice.source)) {
      throw new RemoteConversationError(remoteMessages.conversationResumeFailed)
    }
  }

  private remoteRulesUnconfirmed(reason: 'rejected' | 'not-in-effect'): RemoteConversationError {
    this.resumeUnconfirmedVersion = this.codexVersion
    this.options.log('warn', 'remote.conversation-rules-unconfirmed', { version: this.codexVersion ?? 'unknown', reason })
    return new RemoteConversationError(remoteMessages.conversationUnsupported)
  }

  /** 这一版 Codex 能不能接已有对话：不早于 0.169，而且这次开着星芒时没核出它套不上规矩（applyRemoteRules）。 */
  private resumeAvailable(version: string | null): boolean {
    return codexSupportsResume(version) && version !== this.resumeUnconfirmedVersion
  }

  /** 手机上发「状态」回的那几行（YF-18）。 */
  private async statusReply(runtime: ChannelRuntime): Promise<string> {
    const [settings, balanceUsd] = await Promise.all([this.options.store.readSettings(), this.statusBalance()])
    const workspace = settings.workspaceDirectory
    const turn = runtime.turn
    return statusMessage({
      workspace: workspace ? remoteDisplayPath(workspace, this.options.homeDirectory, this.platform) : '',
      running: turn !== null,
      pendingApprovals: this.pendingFor(runtime.id).length,
      ...(turn ? { runningForMs: this.now() - turn.startedAt, step: turn.step } : {}),
      balanceUsd,
      idleCloseHours: this.idleCloseHours,
    })
  }

  /** 「状态」里的余额：读不到、出错、超过 statusBalanceTimeoutMs 都当没有，不写那一行。 */
  private async statusBalance(): Promise<number | null> {
    const read = this.options.readBalanceUsd
    if (!read) return null
    let timer: NodeJS.Timeout | undefined
    const timeout = new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), statusBalanceTimeoutMs)
      timer.unref?.()
    })
    try {
      const value = await Promise.race([read().catch(() => null), timeout])
      return typeof value === 'number' && Number.isFinite(value) ? value : null
    } finally {
      clearTimeout(timer)
    }
  }

  /** 进度卡上点了「停止」（YF-15）：是这一轮的卡就跟发「停止」一样；上一轮留下的不停这一轮。 */
  private async stopFromProgressCard(runtime: ChannelRuntime, message: RemoteInboundStop): Promise<void> {
    const turn = runtime.turn
    if (!turn) {
      await this.sendText(runtime, remoteMessages.nothingToStop)
      return
    }
    if (!message.nonce || message.nonce !== turn.progress.nonce) {
      await this.sendText(runtime, remoteMessages.staleProgressCard)
      return
    }
    this.options.log('info', 'remote.turn-stopped-from-card', { channel: runtime.id })
    await this.replyToStop(runtime, await this.stopTurn(runtime))
  }

  /** 过 delayMs 发一次进度；已经排着更早的那次就不动（YF-15）。 */
  private scheduleProgress(runtime: ChannelRuntime, turn: TurnState, delayMs: number, keepEarlier = false): void {
    const progress = turn.progress
    if (progress.ended || runtime.turn !== turn) return
    const at = this.now() + delayMs
    if (keepEarlier && progress.timer && progress.timerAt <= at) return
    if (progress.timer) clearTimeout(progress.timer)
    progress.timerAt = at
    progress.timer = setTimeout(() => {
      progress.timer = null
      void this.pushProgress(runtime, turn)
    }, delayMs)
    progress.timer.unref?.()
  }

  /** Codex 报了新计划（YF-15）：还没发卡就现在发；发过了就换步时更新，最快 30 秒一次。 */
  private noteProgressChange(runtime: ChannelRuntime, turn: TurnState): void {
    const progress = turn.progress
    if (progress.ended || !progressCards(runtime.adapter)) return
    if (progress.handle === null && progress.lastQueuedAt === 0) {
      void this.pushProgress(runtime, turn)
      return
    }
    if (JSON.stringify(turn.plan) === progress.planKey) return
    this.scheduleProgress(runtime, turn, Math.max(0, progress.lastQueuedAt + progressStepGapMs - this.now()), true)
  }

  /** 进度卡长什么样（YF-15）：步骤的字是 Codex 写的，跟别的发出去的字一样先脱敏、截短。 */
  private progressCard(turn: TurnState, state: RemoteProgressCard['state']): RemoteProgressCard {
    const redaction = this.redaction()
    const steps = turn.plan.slice(0, maxProgressSteps).map((step) => ({
      text: truncateRemoteText(redactRemoteText(step.text, redaction).replace(/\s+/g, ' ').trim(), maxProgressStepLength),
      status: step.status,
    }))
    return state === 'running'
      ? { state, steps, elapsed: remoteRunningForText(this.now() - turn.startedAt), stopNonce: turn.progress.nonce }
      : { state, steps }
  }

  /**
   * 到点了发一次进度（YF-15）。飞书：头一回发卡，之后更新同一张；微信：没在等你同意时发一句「还在做」。
   * 发卡、更新都排在这一轮自己的队里，失败只记日志，下一次照样带最新的样子。
   */
  private async pushProgress(runtime: ChannelRuntime, turn: TurnState): Promise<void> {
    const progress = turn.progress
    const adapter = runtime.adapter
    const peer = runtime.peer
    if (progress.ended || runtime.turn !== turn || !adapter || !peer) return
    if (!progressCards(adapter)) {
      this.scheduleProgress(runtime, turn, progressTextEveryMs)
      if (this.pendingFor(runtime.id).length === 0) await this.sendText(runtime, progressTextMessage(this.now() - turn.startedAt, turn.step))
      return
    }
    progress.lastQueuedAt = this.now()
    this.scheduleProgress(runtime, turn, progressRefreshMs)
    await this.queueProgress(runtime, turn, async () => {
      if (progress.ended || runtime.turn !== turn || runtime.adapter !== adapter) return
      await this.refreshSecrets()
      if (progress.ended) return
      progress.planKey = JSON.stringify(turn.plan)
      const card = this.progressCard(turn, 'running')
      if (progress.handle) {
        await adapter.updateProgress(progress.handle, card)
        return
      }
      // 第一张卡跟文字排在同一条发件队里：排在「收到」后面、最后的回答前面。
      progress.handle = await this.enqueueOutbound(runtime, () => adapter.sendProgress(peer, card))
    })
  }

  /**
   * 这一轮有了结果（YF-15）：不再发「正在处理」；发过卡的，最后更新成做完了、停了或没做完，按钮去掉。这次没改成
   * 隔一会儿再改（M17，progressFinalRetryMs）；最后的回答是另发的一条，不等这张卡。
   */
  private endProgress(runtime: ChannelRuntime, turn: TurnState, state: RemoteProgressCard['state']): void {
    const progress = turn.progress
    if (progress.ended) return
    progress.ended = true
    if (progress.timer) clearTimeout(progress.timer)
    progress.timer = null
    const adapter = runtime.adapter
    if (!progressCards(adapter)) return
    void this.queueProgress(runtime, turn, async () => {
      const handle = progress.handle
      if (!handle) return
      for (let attempt = 0; ; attempt += 1) {
        try {
          await this.refreshSecrets()
          if (turn.epoch !== this.codexEpoch || runtime.adapter !== adapter) return
          await adapter.updateProgress(handle, this.progressCard(turn, state))
          return
        } catch (error) {
          const wait = progressFinalRetryMs[attempt]
          // 渠道关了或换了连接：这张卡改不了了，也不用再试。
          if (wait === undefined || runtime.adapter !== adapter) throw error
          this.options.log('warn', 'remote.progress-final-retry', { channel: runtime.id, attempt: attempt + 1 })
          await new Promise((resolve) => setTimeout(resolve, wait).unref?.())
          if (runtime.adapter !== adapter) return
        }
      }
    })
  }

  private queueProgress(runtime: ChannelRuntime, turn: TurnState, work: () => Promise<void>): Promise<void> {
    const next = turn.progress.chain.then(work).catch(() => {
      this.options.log('warn', 'remote.progress-failed', { channel: runtime.id })
    })
    turn.progress.chain = next
    return next
  }

  /**
   * retry：手机上发的是「重试」（YF-22），「收到」前面先说重发的是哪一句，带的是上一句的图。不是重试时
   * 带上攒着的图（YF-14）。
   *
   * incoming 是跟这句话同一条消息发来的图。还在做上一条、没选文件夹，这句话没收下时，这几张跟着一起退回（M05）：
   * 手机上回的那句是让人做完再发，重发时会连图一起发；留着的话，下一句不相干的话会带上这几张交给 Codex。之前单独
   * 发来、等着下一句的图照旧攒着，先发图、下一句再说要做什么的用法不变。
   */
  private async runPrompt(runtime: ChannelRuntime, text: string, selection: () => boolean, retry = false, incoming: readonly string[] = []): Promise<void> {
    if (runtime.turn) {
      this.returnIncomingImages(runtime, incoming)
      await this.sendText(runtime, remoteMessages.busy)
      return
    }
    const current = this.captureChannel(runtime)
    let settings = await this.options.store.readSettings()
    if (!current()) return
    // 电脑上或别的渠道正在换文件夹、换对话（M07）：等换完、按换好的来。查和开这一轮之间没有 await，换的那边
    // 也是查过没有正在做的才登记，两边不会都以为对方不在。
    while (this.folderSwitches.size > 0) {
      await Promise.all(this.folderSwitches)
      if (!current()) return
      settings = await this.options.store.readSettings()
      if (!current()) return
    }
    if (!selection() || this.needsSelection(settings)) {
      this.returnIncomingImages(runtime, incoming)
      await this.sendText(runtime, remoteMessages.conversationHeld)
      return
    }
    const workspace = settings.workspaceDirectory
    if (!workspace) {
      this.returnIncomingImages(runtime, incoming)
      await this.sendText(runtime, remoteMessages.codexUnavailable)
      return
    }
    const threadId = runtime.threadId ?? this.chosen(settings)?.threadId ?? null
    if (threadId && (this.abandonedTurnThreads.has(threadId)
      || remoteChannelIds.some((id) => this.runtimes[id].turn?.threadId === threadId))) {
      this.returnIncomingImages(runtime, incoming)
      await this.sendText(runtime, remoteMessages.busy)
      return
    }
    const turn: TurnState = {
      id: null,
      threadId,
      epoch: this.codexEpoch,
      startedAt: this.now(),
      step: null,
      changedFiles: [],
      finalAnswer: null,
      lastMessage: null,
      error: null,
      stoppedByUser: false,
      stopping: null,
      settledAs: null,
      stallTimer: null,
      plan: [],
      progress: newTurnProgress(),
    }
    runtime.turn = turn
    runtime.lastPrompt = text
    runtime.lastPromptLeftBehind = false
    // 又交给 Codex 一句了（M03）：还没补发成的那条回答不再是「上一条」的，「重试」照常重做这一句。
    if (runtime.undeliveredAnswer) runtime.undeliveredAnswer.latest = false
    const images = retry ? [...runtime.lastPromptImages] : [...runtime.pendingImages]
    if (!retry) {
      this.releaseImages(runtime.lastPromptImages.filter((image) => !images.includes(image)))
      runtime.lastPromptImages = images
      runtime.pendingImages = []
    }
    this.lastRequest = { turn, receivedAt: this.now(), state: 'running', reason: null }
    this.noteTurnProgress(runtime)
    this.emitSoon()
    // 原来的对话丢了（不是他自己发的「新对话」），这一条会从新对话开始：收到那句前面先说一声（D66 / YKS-16）。
    // 电脑页上选了已有对话的会接回那段，不是新对话。
    const startsOver = runtime.threadId === null && runtime.threadLost && !this.chosen(settings)
    const received = [
      ...(retry ? [retryMessage(text)] : []),
      ...(startsOver ? [remoteMessages.threadReset] : []),
      receivedMessage(images.length),
    ].join('\n')
    await this.sendText(runtime, received)
    if (!this.turnStillWanted(runtime, turn)) return
    this.scheduleProgress(runtime, turn, progressCards(runtime.adapter) ? progressCardFirstMs : progressTextEveryMs)
    // 起 Codex、开对话不在收件队列里等（D66 / YKS-3）：起 Codex 排在全局的安装队列里，别的工具在装时能等好几分钟，
    // 这期间手机发的「停止」「状态」得有人理，「停止」靠 turnStillWanted 拦住还没交给 Codex 的这一句。
    // 这一轮已经登记在 runtime.turn 上，后面再来的话照旧回「还在处理上一条」。
    void this.startTurn(runtime, turn, workspace, text, images)
  }

  private async startTurn(runtime: ChannelRuntime, turn: TurnState, workspace: string, text: string, images: readonly string[]): Promise<void> {
    const slowNotice = setTimeout(() => {
      if (turn.id === null && this.turnStillWanted(runtime, turn)) void this.sendText(runtime, remoteMessages.codexStarting)
    }, codexStartingNoticeMs)
    slowNotice.unref?.()
    const threadId = turn.threadId
    const previous = threadId ? this.handoffs.get(threadId) : undefined
    const handoff = Promise.all([runtime.handoff, previous]).then(() => this.handTurnToCodex(runtime, turn, workspace, text, images))
    const settled = handoff.catch(() => undefined)
    runtime.handoff = settled
    if (threadId) this.handoffs.set(threadId, settled)
    try {
      await handoff
    } catch {
      this.options.log('error', 'remote.inbound-failed', { channel: runtime.id })
    } finally {
      clearTimeout(slowNotice)
      if (threadId && this.handoffs.get(threadId) === settled) this.handoffs.delete(threadId)
    }
  }

  private async handTurnToCodex(runtime: ChannelRuntime, turn: TurnState, workspace: string, text: string, images: readonly string[]): Promise<void> {
    if (!this.turnStillWanted(runtime, turn)) return
    let client: CodexAppServerClient
    try {
      client = await this.ensureCodex()
    } catch (error) {
      // 起 Codex 的这一会儿，电脑上关了遥控或者星芒在退出：这一轮已经收掉了，起到一半的 Codex 也由 ensureCodex 收了。
      if (runtime.turn !== turn) return
      this.options.log('error', 'remote.codex-start-failed', { reason: error instanceof Error ? error.name : 'unknown' })
      this.clearTurn(runtime)
      this.codexStartFailed = true
      // 原因卡片上那条「Codex 没能启动」黄条已经说了，这里不再重复。
      this.settleTurn(runtime, turn, 'failed')
      await this.sendText(runtime, remoteMessages.codexUnavailable)
      this.emitSoon()
      return
    }
    // 起 Codex、开对话都要等，每等完一次都看看这一轮还要不要（#1407 P3-1）：话一交给 Codex 就开始扣钱，
    // 只读命令也会先跑，事后再补一次打断已经晚了。
    if (!this.turnStillWanted(runtime, turn)) return
    // 交了 turn/start 还没等到回执的那份对话（M02）：没等到就放弃时要记下它。
    let awaitingTurnStart: string | null = null
    try {
      const settings = await this.options.store.readSettings()
      if (!this.turnStillWanted(runtime, turn)) return
      const wantedModel = settings.model ?? null
      const wantedPermission: RemotePermission = settings.permission ?? 'default'
      const chosen = runtime.threadId ? null : this.chosen(settings)
      if (this.needsSelection(settings) || (turn.threadId && !runtime.threadId && !chosen)) {
        throw new RemoteConversationError(remoteMessages.conversationHeld)
      }
      if (chosen) {
        // 电脑页上选了接着已有的那段（或 Codex 停过、这份对话丢了）：先接上它，接不上这一条就不做，不悄悄换成新对话。
        if (!this.resumeAvailable(this.codexVersion)) throw new RemoteConversationError(remoteMessages.conversationUnsupported)
        try {
          const lowered = await this.resumeConversation(client, chosen, workspace, wantedPermission, () => this.turnStillWanted(runtime, turn))
          if (!this.turnStillWanted(runtime, turn)) return
          this.adoptResumedThread(runtime, chosen.threadId, wantedPermission, lowered)
        } catch (error) {
          // 规矩套不上：这一版不支持，照实说（applyRemoteRules 已记了日志）。
          if (error instanceof RemoteConversationError) throw error
          if (runtime.turn === turn) this.options.log('warn', 'remote.conversation-resume-failed', { channel: runtime.id, from: 'message' })
          throw new RemoteConversationError(remoteMessages.conversationResumeFailed, error)
        }
        if (!this.turnStillWanted(runtime, turn)) return
      } else if (runtime.threadId && runtime.threadResumed) {
        const choice = this.selectedThread
        if (!choice || choice.threadId !== runtime.threadId || !sameRemoteFolder(choice.cwd, workspace, this.platform)) {
          throw new RemoteConversationError(remoteMessages.conversationResumeFailed)
        }
        const effective = await client.request('config/read', { cwd: workspace, includeLayers: true })
        if (!this.turnStillWanted(runtime, turn)) return
        if (codexConversationSource(codexConversationConfigFromRead(effective), choice.modelProvider) !== choice.source) {
          throw new RemoteConversationError(remoteMessages.conversationResumeFailed)
        }
      } else if (!runtime.threadId) {
        // 读不出配了哪些外部工具就不开对话：宁可这一条做不了，也不让手机用上没关掉的工具。
        const configRead = await client.request('config/read', { cwd: workspace, includeLayers: true })
        if (!this.turnStillWanted(runtime, turn)) return
        const started = await client.request('thread/start', buildThreadStartParams(workspace, buildRemoteMcpServerOverrides(configRead), wantedModel, wantedPermission))
        const thread = isRecord(started) && isRecord(started.thread) ? stringField(started.thread.id) : null
        if (!thread) throw new Error('Codex 未能开启新对话')
        if (!this.turnStillWanted(runtime, turn)) return
        const exceeds = isRecord(started) && startedSandboxExceeds(started.sandbox, wantedPermission, workspace, this.platform)
        if (exceeds) this.options.log('warn', 'remote.thread-start-sandbox-wider', { channel: runtime.id })
        runtime.threadId = thread
        runtime.threadModel = wantedModel
        runtime.threadPermission = exceeds ? 'exceeds' : wantedPermission
        runtime.threadResumed = false
        runtime.threadLost = false
      }
      const threadId = runtime.threadId
      if (!threadId || (turn.threadId && turn.threadId !== threadId)) throw new RemoteConversationError(remoteMessages.conversationResumeFailed)
      if (remoteChannelIds.some((id) => this.runtimes[id].turn !== turn && this.runtimes[id].turn?.threadId === threadId)) {
        throw new RemoteConversationError(remoteMessages.busy)
      }
      turn.threadId = threadId
      const model = await this.turnModel(client, runtime, workspace, wantedModel)
      if (!this.turnStillWanted(runtime, turn)) return
      // 开着的对话中途换了「权限」、接着的已有对话原来超出这一档、新开的对话比这一档宽：这一句起照手机这档，Codex 会一直用到这份对话结束。
      if (runtime.threadResumed) this.checkConversationSource(this.selectedThread)
      const permissionChanged = wantedPermission !== runtime.threadPermission
      awaitingTurnStart = threadId
      turn.early = []
      const result = await client.request('turn/start', {
        threadId,
        // 图只给这里存的路径（YF-14），Codex 的 localImage 自己读文件。
        input: [{ type: 'text', text, text_elements: [] }, ...images.map((image) => ({ type: 'localImage', path: image }))],
        ...(model ? { model } : {}),
        ...(permissionChanged ? { approvalPolicy: remoteApprovalPolicy, approvalsReviewer: 'user', sandboxPolicy: buildRemoteSandboxPolicy(wantedPermission) } : {}),
        // 接着的已有对话：规矩靠 collaborationMode 送不到 GPT-6 系列（见 buildRemoteRulesContext），每一句都带上，Codex 自己去重。
        ...(runtime.threadResumed ? { additionalContext: buildRemoteRulesContext() } : {}),
      })
      awaitingTurnStart = null
      const turnId = isRecord(result) && isRecord(result.turn) ? stringField(result.turn.id) : null
      if (client !== this.codex) return
      if (!turnId) throw new Error('未能确认 Codex 任务编号。')
      if (this.turnStillWanted(runtime, turn)) {
        if (model) runtime.threadModel = wantedModel
        runtime.threadPermission = wantedPermission
        turn.id = turnId
        const early = turn.early
        delete turn.early
        for (const event of early) {
          if (runtime.turn !== turn) break
          this.onNotification(event.method, event.params)
        }
        // 有的引擎直接在回执中返回终态，早到的完成事件若已结算则不再处理。
        if (runtime.turn === turn && isRecord(result) && isRecord(result.turn)
          && (result.turn.status === 'failed' || result.turn.status === 'interrupted' || result.turn.status === 'completed')) {
          this.finishTurn(runtime, result.turn)
        }
      } else {
        // 「停止」、关遥控比 Codex 回执先到：现在有编号了，补一次打断，它迟到的审批也不认。
        this.retireTurn(runtime, turnId)
        await client.request('turn/interrupt', { threadId, turnId }, 10_000).catch(() => undefined)
      }
      this.emitSoon()
    } catch (error) {
      if (client !== this.codex) return
      if (awaitingTurnStart && error instanceof AppServerTimeoutError) this.abandonTurnStart(runtime, awaitingTurnStart)
      if (runtime.turn !== turn) return
      this.clearTurn(runtime)
      this.dropThread(runtime)
      if (error instanceof RemoteConversationError) {
        // 接不上电脑页上选的那段（第 26、27 句）：Codex 的原话不上手机，「最近一次」那行跟手机上收到的一样。
        this.settleTurn(runtime, turn, 'failed', error.reply)
        await this.sendText(runtime, error.reply)
        this.emitSoon()
        return
      }
      const { reply, reason } = this.turnFailureReply(runtime, 'remote.turn-start-failed', { message: errorMessage(error, '') || null, additionalDetails: null, codexErrorInfo: undefined })
      this.settleTurn(runtime, turn, 'failed', reason)
      await this.sendText(runtime, reply)
      this.emitSoon()
    }
  }

  /**
   * 开着的对话中途改了「手机端使用的模型」：这一句的 turn/start 要带的 model；不用改是 null。
   * Codex 把 turn/start 里的 model 一直用到这份对话结束，所以改回「与电脑端相同」时也得明着带上电脑上那个
   * （config/read 读生效配置），不然还用着之前单独选的。读不出来先沿用，下一轮再试。只有 turn/start 成功且确实带上模型才记为已切换。
   */
  private async turnModel(client: CodexAppServerClient, runtime: ChannelRuntime, workspace: string, wanted: string | null): Promise<string | null> {
    if (wanted === runtime.threadModel) return null
    if (wanted) return wanted
    const computer = configuredCodexModel(await client.request('config/read', { cwd: workspace }).catch(() => null))
    if (!computer && client === this.codex) {
      this.options.log('warn', 'remote.model-follow-unread', { channel: runtime.id })
      await this.sendText(runtime, '未能读取电脑端的默认模型，本轮沿用上一轮的模型，下次再尝试同步。')
    }
    return computer
  }

  /**
   * 这一轮没做完时发给手机的那句（D66 / YKS-8）：认得出的余额、登录、对话太长、连不上换成大白话，
   * 认不出的照旧发原话。原话脱敏、截短后进日志，客服从日志里看得到真正的原因。
   */
  private turnFailureReply(runtime: ChannelRuntime, event: string, failure: TurnFailure | null): { reply: string; reason: string | null } {
    const message = failure?.message ?? ''
    const classifyText = [message, failure?.additionalDetails ?? ''].filter(Boolean).join('\n')
    const kind = classifyRemoteTurnFailure(classifyText, failure?.codexErrorInfo)
    const logged = redactRemoteText(classifyText, this.redaction()).slice(0, maxReasonLength)
    this.options.log('warn', event, { channel: runtime.id, kind: kind ?? 'other', ...(logged ? { reason: logged } : {}) })
    if (kind) return { reply: remoteTurnFailureMessages[kind], reason: remoteTurnFailureMessages[kind] }
    const shown = truncateRemoteText(message, maxReasonLength)
    // 电脑卡片上那句原因（YF-13）照手机上收到的遮：发出电脑的字都先脱敏（sendText 里也是这一步）。
    return { reply: turnFailedMessage(shown), reason: shown ? redactRemoteText(shown, this.redaction()) : null }
  }

  private ensureCodex(): Promise<CodexAppServerClient> {
    if (this.codex?.running) return Promise.resolve(this.codex)
    if (!this.codexStarting) {
      const epoch = this.codexEpoch
      const starting = (async () => {
        const client = new CodexAppServerClient({
          spawn: () => this.options.spawnCodex(),
          clientVersion: this.options.appVersion,
          log: (level, event, detail) => this.options.log(level, `remote.${event}`, detail),
        })
        let initialize: unknown
        try {
          initialize = await client.start({
            onNotification: (method, params) => {
              if (this.codex === client) this.onNotification(method, params)
            },
            onServerRequest: (method, params) => this.codex === client
              ? this.onServerRequest(method, params)
              : Promise.reject(new AppServerMethodError(-32601, 'inactive session')),
            onExit: (detail) => this.onCodexExit(client, detail),
          })
        } catch (error) {
          const stderr = this.stderrDetail(client.lastStderr)
          if (stderr.stderr) this.options.log('warn', 'remote.codex-start-stderr', stderr)
          await this.retireClient(client)
          throw error
        }
        // 起 Codex 的这一会儿，电脑上可能已经把遥控全关了、星芒在退出，或者刚切了账号与 Codex 配置（codexEpoch 变了）。
        // 这时 stopCodex / resetCodexSession 还看不到这一份，不在这里收掉，旧配置的进程就一直开着没人管（#1407 P3-1）。
        if (this.disposed || !this.hasEnabledChannel() || this.codexEpoch !== epoch) {
          this.options.log('info', 'remote.codex-start-abandoned')
          await this.retireClient(client)
          throw new Error(this.codexEpoch !== epoch ? 'Codex 配置已变更' : '遥控已关闭')
        }
        this.codex = client
        this.codexVersion = readCodexVersion(initialize)
        if (this.codexStartFailed) {
          this.codexStartFailed = false
          this.emitSoon()
        }
        await this.refreshSecrets(true)
        if (client !== this.codex || this.codexEpoch !== epoch) throw new Error('Codex 配置已变更')
        this.options.log('info', 'remote.codex-started')
        return client
      })()
      this.codexStarting = starting
      starting.then(
        () => { if (this.codexStarting === starting) this.codexStarting = null },
        () => { if (this.codexStarting === starting) this.codexStarting = null },
      )
    }
    return this.codexStarting
  }

  private async stopCodex(): Promise<void> {
    const client = this.codex
    this.codex = null
    this.fileChanges.clear()
    if (client) await this.retireClient(client)
  }

  /** 叫停一份 Codex，记着它直到真退出：刚关了遥控就点更新，releaseCodex 也要等这一份放开文件。 */
  private async retireClient(client: CodexAppServerClient): Promise<void> {
    this.retiringClients.add(client)
    void client.whenExited().then(() => { this.retiringClients.delete(client) })
    await client.stop()
  }

  /** Codex 的 stderr 尾巴，脱敏、截短后进日志：它起不来、半路退出时，客服只能从这里看出原因（#1407 P3-6）。 */
  private stderrDetail(stderr: string): RemoteChannelLogDetail {
    const text = redactRemoteText(stderr.trim(), this.redaction()).slice(-maxStderrLogLength)
    return text ? { stderr: text } : {}
  }

  private onCodexExit(client: CodexAppServerClient, detail: { expected: boolean; code: number | null; stderrTail: string }): void {
    if (this.codex !== client) return
    this.codex = null
    this.fileChanges.clear()
    if (detail.expected) return
    this.options.log('warn', 'remote.codex-exited', { code: detail.code, ...this.stderrDetail(detail.stderrTail) })
    for (const id of remoteChannelIds) {
      const runtime = this.runtimes[id]
      for (const entry of this.pendingFor(id)) entry.settle('decline')
      this.dropThread(runtime)
      const turn = runtime.turn
      if (turn) {
        this.clearTurn(runtime)
        // 卡片「最近一次」也说没做完，不然它一直停在「正在处理」（YF-13）。
        this.settleTurn(runtime, turn, 'failed', codexExitedReason)
        void this.sendText(runtime, turnFailedMessage(codexExitedReason))
      }
    }
    this.emitSoon()
  }

  private runtimeByThread(threadId: unknown): ChannelRuntime | null {
    if (typeof threadId !== 'string') return null
    return remoteChannelIds.map((id) => this.runtimes[id]).find(({ turn }) =>
      turn?.threadId === threadId && (turn.id !== null || turn.early !== undefined)) ?? null
  }

  private onNotification(method: string, params: unknown): void {
    if (!isRecord(params)) return
    const runtime = this.runtimeByThread(params.threadId)
    if (!runtime && this.abandonedTurnThreads.size > 0) this.interruptAbandonedTurn(params)
    // 停掉的上一轮迟到的通知：不算这一轮的动静，它的回答、报错、结束也都不往这一轮上记。
    if (!runtime?.turn || belongsToOtherTurn(runtime.turn.id, runtime.retiredTurnIds, params.turnId)) return
    // 同一对话的上一轮可能属于另一渠道。等 turn/start 确认编号再认领早到消息，丢弃无关的流式片段。
    if (runtime.turn.early) {
      if (method === 'turn/completed' || method === 'error' || method === 'turn/plan/updated' || method === 'item/started' || method === 'item/completed') {
        if (runtime.turn.early.length === 64) runtime.turn.early.shift()
        runtime.turn.early.push({ method, params })
      }
      return
    }
    // 这一轮的任何通知都算有动静（item/agentMessage/delta 这类不另处理的也算）。
    if (runtime?.turn) this.noteTurnProgress(runtime)
    if (method === 'item/started' || method === 'item/completed') {
      const item = isRecord(params.item) ? params.item : null
      if (!item) return
      const itemId = stringField(item.id)
      if (item.type === 'fileChange' && itemId && Array.isArray(item.changes)) {
        const files = item.changes.flatMap((change) => {
          const read = readFileChange(change)
          return read ? [read] : []
        })
        if (method === 'item/started') this.fileChanges.set(itemId, files)
        else this.fileChanges.delete(itemId)
        // 做完小结只算真改成了的（YF-16）：被拒绝、没改成的不算。
        if (method === 'item/completed' && item.status === 'completed' && runtime?.turn) noteChangedFiles(runtime.turn, files)
      }
      if (method === 'item/completed' && item.type === 'agentMessage' && runtime?.turn) {
        const text = typeof item.text === 'string' ? item.text.trim() : ''
        if (!text) return
        if (item.phase === 'final_answer') runtime.turn.finalAnswer = text
        else runtime.turn.lastMessage = text
      }
      return
    }
    if (!runtime?.turn) return
    if (method === 'turn/plan/updated') {
      runtime.turn.step = currentPlanStep(params.plan)
      runtime.turn.plan = readPlanSteps(params.plan)
      this.noteProgressChange(runtime, runtime.turn)
      return
    }
    if (method === 'error' && params.willRetry !== true && isRecord(params.error)) {
      runtime.turn.error = readTurnFailure(params.error)
      return
    }
    if (method === 'turn/completed' && isRecord(params.turn)) this.finishTurn(runtime, params.turn)
  }

  private finishTurn(runtime: ChannelRuntime, turnPayload: Record<string, unknown>): void {
    const turn = runtime.turn
    if (!turn) return
    const turnId = stringField(turnPayload.id)
    if (belongsToOtherTurn(turn.id, runtime.retiredTurnIds, turnId)) return
    this.clearTurn(runtime)
    if (turn.id) this.retireTurn(runtime, turn.id)
    for (const entry of this.pendingFor(runtime.id)) entry.settle('decline')
    let reply: string | null
    const completed = turnPayload.status === 'completed'
    if (completed) {
      const answer = turn.finalAnswer ?? turn.lastMessage ?? remoteMessages.emptyAnswer
      reply = `${answer}\n\n${turnSummaryLine(this.now() - turn.startedAt, turn.changedFiles.map(remoteFileName))}`
      this.settleTurn(runtime, turn, 'done')
    } else if (turnPayload.status === 'interrupted') {
      reply = turn.stoppedByUser ? null : remoteMessages.interrupted
      this.settleTurn(runtime, turn, 'stopped')
    } else {
      // 回执里带着报错就以它为准，没带用这一轮前面那条 error 通知。
      const failure = readTurnFailure(turnPayload.error)
      const failed = this.turnFailureReply(runtime, 'remote.turn-failed', failure?.message ? failure : turn.error ?? failure)
      reply = failed.reply
      this.settleTurn(runtime, turn, 'failed', failed.reason)
    }
    this.options.log('info', 'remote.turn-finished', { channel: runtime.id, status: stringField(turnPayload.status) })
    if (reply && completed) this.sendAnswer(runtime, reply)
    else if (reply) void this.sendText(runtime, reply)
    this.touch(runtime)
    this.emitSoon()
  }

  private async onServerRequest(method: string, params: unknown): Promise<unknown> {
    switch (method) {
      case 'item/commandExecution/requestApproval':
        return { decision: await this.requestApproval(isRecord(params) ? commandApprovalKind(params) : 'command', params) }
      case 'item/fileChange/requestApproval':
        return { decision: await this.requestApproval('file-change', params) }
      case 'item/permissions/requestApproval': {
        const decision = await this.requestApproval('other', params)
        const requested = decision === 'accept' && isRecord(params) ? readRequestedPermissions(params.permissions) : null
        return { permissions: requested ? grantRequestedPermissions(requested) : {}, scope: 'turn' }
      }
      case 'item/tool/requestUserInput':
        // 手机上答不了 Codex 的选择题；空着交回去，Codex 会按没有回答继续。
        return { answers: {} }
      case 'mcpServer/elicitation/request':
        return { action: 'decline', content: null, _meta: null }
      case 'execCommandApproval':
      case 'applyPatchApproval':
        return { decision: { denied: { rejection: 'Not supported by Xingmang remote control.' } } }
      default:
        this.options.log('warn', 'remote.server-request-unsupported', { method: method.slice(0, 80) })
        throw new AppServerMethodError(-32601, 'not supported by Xingmang remote control')
    }
  }

  /**
   * 下一条审批的编号，接着设置里记的上一条往下数，重开星芒也不从 1 重来：手机上留着的旧「同意 1」
   * 不会落到新的第 1 条头上。记不下来照样问，按钮另有随机串兜底；回文字的渠道这次重开后可能撞号。
   */
  private async allocateApprovalId(): Promise<string> {
    if (this.lastApprovalNumber === null) {
      const stored = (await this.options.store.readSettings()).lastApprovalNumber
      // 两条请求同时进来时，先读完的那条已经往下数了，别拿设置里的旧值盖回去。
      this.lastApprovalNumber ??= stored
    }
    let number = nextApprovalNumber(this.lastApprovalNumber)
    while (this.pending.has(String(number))) number = nextApprovalNumber(number)
    this.lastApprovalNumber = number
    try {
      await this.options.store.updateSettings((settings) => {
        settings.lastApprovalNumber = number
      })
    } catch {
      this.options.log('warn', 'remote.approval-number-unsaved')
    }
    return String(number)
  }

  private async requestApproval(kind: RemoteApprovalKind, params: unknown): Promise<RemoteApprovalDecision> {
    if (!isRecord(params)) return 'decline'
    const threadId = stringField(params.threadId)
    const runtime = this.runtimeByThread(threadId)
    const peer = runtime?.peer
    if (!runtime || !threadId || !peer || !runtime.turn || runtime.turn.stoppedByUser || !runtime.adapter) return 'decline'
    const turn = runtime.turn
    if (!turn.id || belongsToOtherTurn(turn.id, runtime.retiredTurnIds, params.turnId)) {
      this.options.log('info', 'remote.approval-other-turn', { channel: runtime.id, kind })
      return 'decline'
    }
    this.noteTurnProgress(runtime)
    await this.refreshSecrets()
    const display = { homeDirectory: this.options.homeDirectory, platform: this.platform, secrets: this.secrets }
    if (kind === 'other' && !permissionsShowInFull(params.permissions, display)) {
      // 手机上显示不全的权限申请不问人：问了，客户点的「同意」也不是对着他看到的那些点的。
      this.options.log('info', 'remote.permissions-refused', { channel: runtime.id })
      if (!this.disposed && runtime.turn === turn && !turn.stoppedByUser) void this.sendText(runtime, remoteMessages.permissionsRefused)
      return 'decline'
    }
    const commandDisplay = isCommandApprovalKind(kind) ? inspectCommandDisplay(kind, params, display) : 'full'
    if (commandDisplay !== 'full') {
      // 同上：只显示得出前一截的命令不问人。空的是 Codex 没给要跑什么，手机上没什么可解释的，只记日志。
      this.options.log('info', 'remote.command-refused', { channel: runtime.id, kind, reason: commandDisplay })
      if (commandDisplay === 'too-long' && !this.disposed && runtime.turn === turn && !turn.stoppedByUser) {
        void this.sendText(runtime, remoteMessages.commandRefused)
      }
      return 'decline'
    }
    // 量放不放得下和卡片上列的用同一份文件清单，只在这里取一次。
    const itemId = stringField(params.itemId)
    const changedFiles = itemId ? this.fileChanges.get(itemId) ?? [] : []
    if (kind === 'file-change' && buildFileChangeSummary(params, changedFiles, display) === null) {
      // 同上：「可写范围」整行放不下，客户点「同意」时看不全要放开写的地方。
      this.options.log('info', 'remote.file-change-refused', { channel: runtime.id })
      if (!this.disposed && runtime.turn === turn && !turn.stoppedByUser) void this.sendText(runtime, remoteMessages.permissionsRefused)
      return 'decline'
    }
    const id = await this.allocateApprovalId()
    // 读密钥、记编号的这一会儿，这一轮可能已经被停掉、渠道已经关了：不再问人。
    if (this.disposed || runtime.turn !== turn || turn.stoppedByUser || !runtime.adapter) return 'decline'
    const nonce = generateApprovalNonce()
    const request = buildApprovalRequest(id, nonce, kind, params, changedFiles, display)
    // 飞书的审批卡发出去以后记下编号，处理过就改成「已同意 / 已拒绝」的样子（YK-8）。
    let card: Promise<string | null> | null = null
    const adapter = runtime.adapter
    const peerEpoch = runtime.peerEpoch
    const decision = new Promise<RemoteApprovalDecision>((resolve) => {
      const timer = setTimeout(() => {
        if (!this.pending.has(id)) return
        this.options.log('info', 'remote.approval-expired', { channel: runtime.id })
        entry.settle('decline', 'expired')
        void this.sendText(runtime, approvalExpiredMessage(id, approvalTimeoutMinutes))
        this.emitSoon()
      }, approvalTimeoutMs)
      timer.unref?.()
      const reminder = setTimeout(() => {
        if (!this.pending.has(id)) return
        this.options.log('info', 'remote.approval-reminded', { channel: runtime.id })
        void this.sendText(runtime, approvalExpiringMessage(id, approvalReminderMinutesLeft))
      }, approvalReminderMs)
      reminder.unref?.()
      const entry: PendingApproval = {
        id,
        nonce,
        channel: runtime.id,
        threadId,
        timer,
        settle: (value, outcome) => {
          if (!this.pending.delete(id)) return
          clearTimeout(timer)
          clearTimeout(reminder)
          resolve(value)
          if (card) this.closeApprovalCard(runtime, peerEpoch, adapter, card, request, outcome ?? (value === 'accept' ? 'accepted' : 'declined'))
        },
      }
      this.pending.set(id, entry)
    })
    this.options.log('info', 'remote.approval-requested', { channel: runtime.id, kind })
    this.emitSoon()
    const text = redactRemoteText(formatApprovalText(request), this.redaction())
    try {
      if (approvalCards(adapter)) {
        const sent = this.deliverApprovalCard(runtime, adapter, peer, { kind: 'approval', request, text })
        card = sent.then((handle) => handle, () => null)
        await sent
      } else await this.deliver(runtime, peer, { kind: 'approval', request, text })
    } catch {
      // 问不到人就不能当作同意。
      this.pending.get(id)?.settle('decline')
    }
    return decision
  }
}
