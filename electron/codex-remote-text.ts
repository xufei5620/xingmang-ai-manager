import { redactHomeDirectory } from './startup-log'
import { isRecord } from './input-guards'
import { isServiceUnavailableResponse } from './network-failure'
import { classifyRelayQuotaFailure, relayQuotaFailureMessages } from './relay-quota-failure'
import { remoteConversationTime, type RemoteApprovalKind, type RemoteApprovalOutcome, type RemoteApprovalRequest } from './codex-remote-channel'
import { redactSecretPatterns } from './redaction-patterns'
import { cutAtBreak, redactWrappedSecrets } from './wrapped-secrets'

// 手机遥控发到聊天里的字、从聊天里认的指令，飞书、微信共用。字都在这一张表里，改字只改这里。

export const remoteMessages = {
  paired: '配对成功，本机的 Codex 现仅响应您的消息。直接发送消息即可下达任务，发送「帮助」可查看可用指令。',
  received: '已收到，Codex 开始处理。',
  busy: 'Codex 正在处理上一条消息，请待其完成后再发送，或发送「停止」中断。',
  emptyAnswer: '本轮已完成，Codex 未返回文字回复。',
  interrupted: '已停止。',
  // 请 Codex 停、它没答应（回了错、10 秒没回）时（M01）：这一轮照旧算在做，后来停下了再说「已停止。」。
  stopPending: 'Codex 仍在处理上一条消息，尚未停止。停止后将通知您，您也可稍后再次发送「停止」。',
  newThreadStopPending: '上一条消息尚未停止，新对话未开启。Codex 停止后将通知您，届时请再次发送「新对话」。',
  nothingToStop: '当前没有正在处理的任务。',
  newThread: '已开始新对话。',
  // 语音、文件这些（YF-14，yoyo 2026-11-11「图片改」）：图片能发了，这句跟着改。
  unsupported: '目前仅支持文字和图片，暂不支持语音和文件，请改用文字发送。',
  help: '直接发送消息即可让 Codex 执行任务。\n可用指令：新对话、对话、停止、状态、文件夹、关闭遥控、重试、帮助。\nCodex 执行需要您确认的操作前会先询问，请回复「同意」或「拒绝」。',
  closedOnComputer: '遥控已在电脑上关闭。',
  // 手机上发「关闭遥控」（Fable 手机遥控 YF-17，yoyo 2026-11-11「第三批改」）：开着的渠道都收到这一句。
  closedFromPhone: '遥控已关闭。如需继续使用，请在电脑端的星芒中重新开启。',
  quitting: '电脑端的星芒已退出，遥控已停止。请重新打开星芒并开启遥控后继续使用。',
  // 开了「打开星芒时自动打开遥控」（YF-9）时退出说的这句（手机遥控深查 YR-8，yoyo 2026-11-18「这些都按照你的推荐」）：
  // 再打开星芒就会自己连上，不用再去设置里开。
  quittingAutoStart: '电脑端的星芒已退出，遥控已停止。星芒再次打开时将自动连接。',
  quitAborted: '电脑端的星芒未退出，遥控仍保持开启，可继续使用。',
  stalled: '该任务 1 小时内无任何进展，已停止。请重新描述需要执行的任务。',
  codexUnavailable: '电脑端的 Codex 启动失败，请在电脑端的星芒中查看。',
  commandRefused: 'Codex 请求运行的命令过长，无法在手机上完整显示，已自动拒绝。如确有需要，请在电脑端直接使用 Codex 完成此操作。',
  commandHidden: 'Codex 请求运行的命令中含有密钥等需要隐去的内容，无法在手机上完整显示，已自动拒绝。如确有需要，请在电脑端直接使用 Codex 完成此操作。',
  fileNameHidden: 'Codex 请求修改的文件中，有文件名含密钥等需要隐去的内容，无法在手机上完整显示，已自动拒绝。如确有需要，请在电脑端直接使用 Codex 完成此操作。',
  permissionsRefused: 'Codex 请求了额外权限，但请求范围无法在手机上完整显示，已自动拒绝。如确有需要，请在电脑端直接使用 Codex 完成此操作。',
  staleApprovalCard: '此卡片已失效（已处理、已超时，或电脑端的星芒已重启），本次操作未生效。如有需要您确认的操作，将另发新卡片。',
  clockAhead: '电脑与手机的时间相差过大，此消息未执行。请校准电脑时间后重新发送。',
  // 以下四句是 0.2.24 深查 D66（手机遥控.md YKS-3、16、18、19），yoyo 11-10「决定单照推荐」。
  codexStarting: '电脑正在启动 Codex，请稍候；如需取消，请发送「停止」。',
  threadReset: '当前为新对话，Codex 无法读取此前的对话内容。',
  unbound: '您已在电脑端被解绑，此后发送的消息将不再执行。',
  idleClosingSoon: '遥控将在 10 分钟后自动关闭，如需继续使用，请回复任意消息。',
  // 手机上发「重试」、这次打开以后还没交给 Codex 过一句时（Fable 手机遥控 YF-22，yoyo 2026-11-11「状态重试改」）。
  nothingToRetry: '暂无可重新发送的上一条消息，请直接发送需要执行的任务。',
  // 点的是上一轮留下的进度卡上的「停止」（YF-15，yoyo 2026-11-11「进度改」）：这一轮不停。
  staleProgressCard: '此卡片属于上一轮，当前任务未停止。如需停止，请发送「停止」。',
  // 手机上换文件夹（YF-19）：这一轮还没做完（含等你同意）时不换，免得改到一半换了地方。
  workspaceBusy: 'Codex 正在处理上一条消息，请待其完成后再切换文件夹。',
  // 手机上发图片（YF-14，yoyo 2026-11-11「图片改」）。图和字在聊天里是分开的两条，只有图时先攒着等下一句话。
  imageReceived: '已收到图片。请再发送一条消息说明需要 Codex 执行的任务，图片将一并提交。',
  imagesFull: '每次最多附带 5 张图片，此图片未接收。',
  imageTooLarge: '图片过大，未能接收。请发送较小的图片或截取部分内容。',
  imagePermissionFeishu: '电脑未能获取此图片。请在飞书后台开通「获取单聊、群组消息」权限，并重新发布一个版本。',
  imageFailed: '电脑未能获取此图片，请重新发送。',
  // 以下两句是 Codex 复核 M03，yoyo 2026-11-18「这些都按照你的推荐」。
  // 做完了、回答当时没送到手机，手机那头通了补发：放在原回答前面。
  answerResent: '此前有一条回复未能送达，现补发如下：',
  // 发「重试」时碰上补发：上一条其实做完了，这次不让 Codex 再做一遍。
  retryAfterAnswerResent: '上一条消息已处理完成，回复即为上方内容，因此本次未重新执行。如确需重新执行，请再次发送「重试」。',
  // 以下几句是手机上接着电脑上已有的 Codex 对话（yoyo 2026-11-22 北京 13:15「接对话字改」，原文第 19、22、24~27、29 句）。
  conversationsEmpty: '电脑端已添加的文件夹中暂无 Codex 对话，发送消息即可开始新对话。',
  conversationKeepApart: '请勿在电脑端和手机端同时向该对话发送消息。',
  conversationBusy: 'Codex 正在处理上一条消息，请待其完成后再切换对话。',
  conversationAlreadyCurrent: '当前已在该对话中。',
  conversationResumeFailed: '无法继续该对话，请稍后重试，或发送「新对话」开始新对话。',
  conversationUnsupported: '当前 Codex 版本暂不支持继续已有对话，请发送「新对话」开始新对话。',
  conversationNewFromComputer: '电脑端已切换为新对话。',
  // 开着的对话改回「与电脑端相同」，却读不出电脑上的默认型号（#2375 R5，yoyo 2026-12-15「全部按照推荐」，确认词「遥控型号沿用提示」）：
  // 这一句还用着之前单独选的，下一句再读。
  modelFollowUnread: '未能读取电脑端的默认模型，本轮沿用上一轮的模型，下次再尝试同步。',
  // 一条消息里带的图一张都没收下（M04）：字不交给 Codex，免得它没看到图就开始做。
  imagesMissedPromptHeld: '图片均未接收成功，本条消息中的文字未发送给 Codex，请重新发送图片和文字。',
  // 换了干活的文件夹（M06）：攒着还没用的图跟「新对话」一样清掉，手机上换的接在「已切到…」后面说一声。
  pendingImagesDroppedOnFolderSwitch: '此前发送、尚未使用的图片已清除，如需使用请重新发送。',
  // 换过文件夹以后发「重试」（M06）：上一句是在原来的文件夹里说的，不搬到新文件夹里再做一遍。
  retryAfterFolderSwitch: '文件夹已切换，上一条消息不会在新文件夹中重新执行，如需执行请重新发送。',
  // 「文件夹 N」按手机上看到的那份单子取（M18），取到的那个已在电脑上移除时。
  folderListChanged: '电脑端的文件夹列表已变更，请发送「文件夹」重新查看。',
} as const

export interface RemoteConversationLine {
  title: string
  /** 文件夹的名字（最后一段），不是整条路径。 */
  folderName: string
  updatedAt: number
  current: boolean
}

/**
 * 手机上发「对话」的回复（接对话第 18 句）：一段一行，正在用的标「当前对话」；举的例子是第一段不是当前的。
 * 一段都没有时是第 19 句。
 */
export function conversationListMessage(conversations: readonly RemoteConversationLine[]): string {
  if (conversations.length === 0) return remoteMessages.conversationsEmpty
  const lines = conversations.map((entry, index) => `${index + 1}. ${entry.title}（${entry.folderName}，${remoteConversationTime(entry.updatedAt)}${entry.current ? '，当前对话' : ''}）`)
  const other = conversations.findIndex((entry) => !entry.current)
  return [
    '本机最近的 Codex 对话（仅限电脑端已添加的文件夹）：',
    ...lines,
    `请发送「对话 ${other >= 0 ? other + 1 : 1}」继续该对话。`,
  ].join('\n')
}

/**
 * 手机上换好了对话（第 20 句），后面接权限被降下来的那句（第 21 句，没降就不带）和第 22 句。
 * lowered 是降到的那一档。
 */
export function conversationSwitchedMessage(title: string, lowered: 'default' | 'readOnly' | null): string {
  const level = lowered === 'readOnly' ? '只读' : '默认'
  return [
    `已切换到对话「${title}」，请发送消息继续。遥控的规则（不发送密钥和密码、回复简洁等）将保留在该对话中，在电脑端继续时同样生效。`,
    ...(lowered ? [`该对话原有权限超出遥控允许的范围，已调整为「${level}」，在电脑端继续时也将保持「${level}」。`] : []),
    remoteMessages.conversationKeepApart,
  ].join('\n')
}

/** 「对话 N」没有第 N 段（第 23 句）。 */
export function conversationMissingMessage(index: number): string {
  return `不存在第 ${index} 个对话，请发送「对话」查看列表。`
}

/** 电脑页上换了已有对话，手机上收到的（第 28 句）。 */
export function conversationSwitchedFromComputerMessage(title: string): string {
  return `电脑端已切换到对话「${title}」。`
}

/** 「收到」那句（YF-14）：带着图的说几张，没带图的照旧。 */
export function receivedMessage(imageCount: number): string {
  return imageCount > 0 ? `已收到（含 ${imageCount} 张图片），Codex 开始处理。` : remoteMessages.received
}

/** 飞书进度卡的标题（YF-15，yoyo 2026-11-11「进度改」）：做着的时候、做完、停了、没做完。 */
export const progressCardTitles = {
  running: 'Codex 正在处理',
  done: '已完成',
  stopped: '已停止',
  failed: '未完成',
} as const

/** 进度卡上每一步前面的记号（YF-15）：做完、正在做、还没做。 */
export const progressStepMarks = {
  completed: '✓',
  inProgress: '▶',
  pending: '○',
} as const

/** 进度卡上「停止」那颗按钮（YF-15）：点了跟发「停止」一样。 */
export const progressStopButton = '停止'

const retryPreviewLength = 20

/** 「重试」时先说重发的是哪一句（YF-22）：只带前 20 个字，免得一大段又刷一遍屏。 */
export function retryMessage(text: string): string {
  const characters = [...text.trim().replace(/\s+/g, ' ')]
  const head = characters.slice(0, retryPreviewLength).join('')
  return `重新发送上一条：「${characters.length > retryPreviewLength ? `${head}…` : head}」`
}

/**
 * 闲着自动关时手机上收到的那句（YF-10）：时长跟着设置里选的走；选了「不自动关」时根本不会关，也就不发。
 * 开了「打开星芒时自动打开遥控」（YF-9）的，星芒下次打开会自己连上，换一句说（YR-8，yoyo 2026-11-18「这些都按照你的推荐」）。
 */
export function idleClosedMessage(hours: number, autoStart = false): string {
  return autoStart
    ? `${hours} 小时内无新消息，遥控已自动关闭。星芒下次打开时将自动连接；如需立即使用，请在电脑端重新开启。`
    : `${hours} 小时内无新消息，遥控已自动关闭。如需继续使用，请在电脑端的星芒中重新开启。`
}

/** 遥控开着时发的、到电脑时已超过 10 分钟的消息照旧不执行，只给绑定的人回这一句（D66 / YKS-9）。 */
export function staleMessageNotice(minutes: number): string {
  return `此消息发送于 ${minutes} 分钟前，当时电脑未连接，因此未执行。如仍需执行，请重新发送。`
}

export function turnFailedMessage(reason: string): string {
  return reason ? `本轮未完成：${reason}` : '本轮未完成。'
}

/**
 * 这一轮没做完的原因里，客户自己能处理的那几种（D66 / YKS-8）。以前把 Codex 和中转的原话（英文、JSON）
 * 原样发到手机，余额不够也看不出来；认得出的换成下面的大白话，原话只进日志。认不出的照旧发原话，
 * 硬说成「连不上」会让人在跟网络无关的故障上一直等。
 */
export type RemoteTurnFailure = 'balance' | 'keyLimit' | 'login' | 'context' | 'connection'

export const remoteTurnFailureMessages: Readonly<Record<RemoteTurnFailure, string>> = {
  balance: '余额不足，请充值后重新发送。',
  // 单子上的四句里没有这一种（密钥自己设的上限用完了，充值也没用），用软件里已有的那句。
  keyLimit: turnFailedMessage(relayQuotaFailureMessages.keyLimit),
  login: '电脑端登录已失效，请在电脑端的星芒中重新登录。',
  context: '当前对话过长，请发送「新对话」重新开始。',
  connection: '电脑暂时无法连接星芒线路，请稍后重新发送。',
}

interface CodexErrorInfoSummary {
  kind: string
  httpStatusCode: number | null
}

/**
 * Codex's `codexErrorInfo` (checked against rust-v0.167.0,
 * app-server-protocol v2 `CodexErrorInfo`): unit variants arrive as a bare
 * camelCase string ("contextWindowExceeded"), the HTTP ones as a one-key
 * object ({ httpConnectionFailed: { httpStatusCode: 403 } }). Anything else
 * is unknown and yields null.
 */
function readCodexErrorInfo(value: unknown): CodexErrorInfoSummary | null {
  if (typeof value === 'string' && value) return { kind: value, httpStatusCode: null }
  if (!isRecord(value)) return null
  const entries = Object.entries(value)
  if (entries.length !== 1) return null
  const [kind, detail] = entries[0]
  const status = isRecord(detail) ? detail.httpStatusCode : null
  return { kind, httpStatusCode: typeof status === 'number' && Number.isInteger(status) ? status : null }
}

/**
 * A relay answer Codex did not expect becomes `unexpected status 403 Forbidden: <body>`
 * (UnexpectedResponseError's Display); the body is where new-api and Sub2API
 * say whose money ran out, so the classifier reads the status from there when
 * codexErrorInfo carries none.
 */
function statusInMessage(message: string): number | null {
  const match = /unexpected status (\d{3})(?!\d)/.exec(message)
  return match ? Number(match[1]) : null
}

// Codex's transport-level failures. With no HTTP status the request never got
// an answer; with one, only a gateway-class answer counts as "cannot reach".
const connectionErrorKinds: ReadonlySet<string> = new Set([
  'httpConnectionFailed',
  'responseStreamConnectionFailed',
  'responseStreamDisconnected',
  'responseTooManyFailedAttempts',
])

export function classifyRemoteTurnFailure(message: string, codexErrorInfo: unknown): RemoteTurnFailure | null {
  const info = readCodexErrorInfo(codexErrorInfo)
  const status = info?.httpStatusCode ?? statusInMessage(message)
  // 余额、密钥那几句以服务端写死的原话为准（relay-quota-failure.ts），排在笼统的「连不上」前面。
  const quota = status === null ? null : classifyRelayQuotaFailure(status, message)
  if (quota === 'balance' || quota === 'keyLimit') return quota
  if (quota === 'keyInvalid' || info?.kind === 'unauthorized') return 'login'
  if (info?.kind === 'contextWindowExceeded') return 'context'
  if (info?.kind === 'serverOverloaded') return 'connection'
  if (info && connectionErrorKinds.has(info.kind)) {
    if (info.httpStatusCode === null || isServiceUnavailableResponse({ status: info.httpStatusCode, json: false })) return 'connection'
  }
  return null
}

export function approvalAcceptedMessage(id: string): string {
  return `已同意第 ${id} 条。`
}

export function approvalDeclinedMessage(id: string): string {
  return `已拒绝第 ${id} 条。`
}

export function approvalExpiredMessage(id: string, minutes: number): string {
  return `第 ${id} 条在 ${minutes} 分钟内未获回复，已自动拒绝。`
}

/** 等你同意的快过期时提醒一次（Fable 手机遥控 YF-20，yoyo 2026-11-11「第三批改」）。 */
export function approvalExpiringMessage(id: string, minutesLeft: number): string {
  return `第 ${id} 条仍在等待您的确认，将于 ${minutesLeft} 分钟后自动拒绝。请回复「同意 ${id}」或「拒绝 ${id}」。`
}

export function unknownApprovalMessage(id: string): string {
  return `不存在第 ${id} 条待确认的操作。`
}

export function whichApprovalMessage(ids: readonly string[]): string {
  return `当前有 ${ids.length} 条待确认（${ids.join('、')}），请回复「同意 编号」或「拒绝 编号」。`
}

export interface RemoteStatusSummary {
  workspace: string
  running: boolean
  pendingApprovals: number
  /** 这一轮从收到那一刻起过了多久；不在处理时不看（YF-18）。 */
  runningForMs?: number
  /** Codex 计划里正在做的那一步（turn/plan/updated）；没报过计划时不填，就不写「做到…」。 */
  step?: string | null
  /** 账号余额（美元）；没登录、读不到时不填，就没有这一行。 */
  balanceUsd?: number | null
  /** 设置里选的「多久没消息就自动关」；选了「不自动关」（null）就没有这一行。 */
  idleCloseHours?: number | null
}

/**
 * 电脑上打开遥控、第一次连上时给配对过的人发的这一句（Fable 手机遥控 YF-11，yoyo 2026-11-11「第三批改」）。
 * workspace 是已换成 ~ 的工作文件夹，跟「状态」里那行同一种写法。
 */
export function remoteOpenedMessage(workspace: string): string {
  return `电脑端已开启遥控，现在可以发送消息。工作文件夹：${workspace}`
}

/** 「状态」里「已经多久」那种写法（YF-18）：已经不到 1 分钟、已经 6 分钟、已经 1 小时 5 分钟。 */
export function remoteRunningForText(ms: number): string {
  const minutes = Math.floor(Math.max(0, ms) / 60_000)
  if (minutes < 1) return '已用时不到 1 分钟'
  if (minutes < 60) return `已用时 ${minutes} 分钟`
  const rest = minutes % 60
  return rest ? `已用时 ${Math.floor(minutes / 60)} 小时 ${rest} 分钟` : `已用时 ${Math.floor(minutes / 60)} 小时`
}

/**
 * 美元金额跟电脑上同一种写法：带千分位、两位小数，欠费的负号写在 $ 前面（renderer-v2 的
 * dollars()，余额审查 F7）。
 */
export function remoteDollars(amount: number): string {
  const text = Math.abs(amount).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
  return amount < 0 && text !== '0.00' ? `-$${text}` : `$${text}`
}

const maxStatusStepLength = 30

/**
 * 「状态」的回复（YF-18，yoyo 2026-11-11「状态重试改」）：以前只有工作文件夹和「现在」两行，
 * 现在「现在」带上跑了多久、做到哪一步，再加余额和还有多久自动关，最多四行。读不到的那一样不写。
 * 「状态」这一句本身就让自动关的计时重新起算，所以剩下的总是设置里那个整时长。
 */
export function statusMessage(status: RemoteStatusSummary): string {
  let now = '空闲'
  if (status.pendingApprovals > 0) now = `待确认 ${status.pendingApprovals} 条`
  else if (status.running) {
    const step = status.step ? status.step.replace(/\s+/g, ' ').trim() : ''
    now = `正在处理，${remoteRunningForText(status.runningForMs ?? 0)}`
    if (step) now += `，当前步骤「${truncateRemoteText(step, maxStatusStepLength)}」`
  }
  const lines = [`工作文件夹：${status.workspace}`, `当前状态：${now}`]
  if (typeof status.balanceUsd === 'number' && Number.isFinite(status.balanceUsd)) lines.push(`余额：${remoteDollars(status.balanceUsd)}`)
  if (status.idleCloseHours) lines.push(`${status.idleCloseHours} 小时内无新消息将自动关闭`)
  return lines.join('\n')
}

/**
 * 没有能原地更新的卡片的渠道（微信）每满 5 分钟发的那句（YF-15，yoyo 2026-11-11「进度改」）。
 * 步骤是 Codex 计划里正在做的那一步，没报计划就不写「现在这一步」。
 */
export function progressTextMessage(runningForMs: number, step: string | null): string {
  const shown = step ? step.replace(/\s+/g, ' ').trim() : ''
  const head = `仍在处理，${remoteRunningForText(runningForMs)}。`
  return shown ? `${head}当前步骤：${truncateRemoteText(shown, maxStatusStepLength)}` : head
}

/**
 * 手机上发「文件夹」的回复（YF-19）：电脑上加过的一个一行，正在用的标出来；不止一个时说怎么切，
 * 举的例子是第一个没在用的。只有一个时说去电脑上加。
 */
export function workspaceListMessage(folders: readonly string[], current: string | null): string {
  const lines = folders.map((folder, index) => `${index + 1}. ${folder}${folder === current ? '（使用中）' : ''}`)
  const other = folders.findIndex((folder) => folder !== current)
  if (folders.length > 1 && other >= 0) lines.push(`回复「文件夹 ${other + 1}」即可切换。`)
  else lines.push('如需使用其他文件夹，请先在电脑端的「工作文件夹」中添加。')
  return lines.join('\n')
}

/** 手机上切好了文件夹（YF-19）：新文件夹从新对话开始，前面说的 Codex 不记得。 */
export function workspaceSwitchedMessage(folder: string): string {
  return `已切换至 ${folder}，将从新对话开始。`
}

/** 切的就是正在用的那个（YF-19）。 */
export function workspaceAlreadyInUseMessage(folder: string): string {
  return `当前已在使用 ${folder}。`
}

/** 「文件夹 N」没有第 N 个（YF-19）。 */
export function workspaceMissingMessage(index: number): string {
  return `不存在第 ${index} 个文件夹，请发送「文件夹」查看列表。`
}

/** 要切过去的文件夹被移走、删掉了（YF-19）：手机上没法重新选，让他回电脑上看。 */
export function workspaceUnusableMessage(folder: string): string {
  return `${folder} 当前无法打开，可能已被移动或删除，请在电脑端检查。`
}

/** 做完小结里「用时」那种写法（YF-16）：45 秒、3 分 20 秒、1 小时 5 分。 */
export function remoteTookText(ms: number): string {
  const seconds = Math.max(1, Math.round(ms / 1000))
  if (seconds < 60) return `${seconds} 秒`
  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) return seconds % 60 ? `${minutes} 分 ${seconds % 60} 秒` : `${minutes} 分`
  return minutes % 60 ? `${Math.floor(minutes / 60)} 小时 ${minutes % 60} 分` : `${Math.floor(minutes / 60)} 小时`
}

const maxSummaryFileNames = 3

/**
 * 做完以后接在 Codex 回答后面的那一行（YF-16，yoyo 2026-11-11「状态重试改」）：用了多久、改了哪些文件。
 * fileNames 是这一轮真改成了的文件，只写文件名不写路径，最多列 3 个，其余说「另外 N 个」。
 */
export function turnSummaryLine(tookMs: number, fileNames: readonly string[]): string {
  const took = `用时 ${remoteTookText(tookMs)}`
  if (!fileNames.length) return `${took}。`
  const shown = fileNames.slice(0, maxSummaryFileNames).join('、')
  const more = fileNames.length > maxSummaryFileNames ? `，另有 ${fileNames.length - maxSummaryFileNames} 个` : ''
  return `${took}，修改了 ${fileNames.length} 个文件：${shown}${more}。`
}

const approvalTitles: Record<RemoteApprovalKind, string> = {
  command: 'Codex 请求运行命令',
  'terminal-input': 'Codex 请求向运行中的程序输入内容',
  network: 'Codex 请求访问网站',
  'file-change': 'Codex 请求修改文件',
  other: 'Codex 请求执行一项需要您确认的操作',
}

export function approvalTitle(kind: RemoteApprovalKind): string {
  return approvalTitles[kind]
}

/** 没有按钮的渠道发这一段；有按钮的渠道也把它当卡片正文。 */
export function formatApprovalText(request: RemoteApprovalRequest): string {
  return `${formatApprovalBody(request)}\n请回复「同意 ${request.approvalId}」或「拒绝 ${request.approvalId}」。`
}

/**
 * 审批的正文（要做什么、在哪、为什么），不带「回 同意 N」那句：处理过的卡片只留这些（YK-8，「同意卡改」一并批的）。
 * Codex 自己说的那句排在命令前头、标「Codex 说明：」，命令原文放最后、前面单起一行「命令原文：」
 * （yoyo 2026-11-19「改」）：小白先看懂要做什么，再决定要不要细看那段命令。
 */
export function formatApprovalBody(request: RemoteApprovalRequest): string {
  const lines = [`${approvalTitle(request.kind)}（第 ${request.approvalId} 条）：`]
  if (request.reason) lines.push(`Codex 说明：${request.reason}`)
  if (request.cwd) lines.push(`在：${request.cwd}`)
  if (request.summary && request.kind === 'command') lines.push('命令原文：')
  if (request.summary) lines.push(request.summary)
  return lines.join('\n')
}

/** 处理过的审批卡的标题（YK-8，yoyo 2026-11-11「同意卡改」）。 */
export function approvalOutcomeTitle(outcome: RemoteApprovalOutcome, id: string): string {
  if (outcome === 'accepted') return `已同意（第 ${id} 条）`
  if (outcome === 'expired') return `未回复，已自动拒绝（第 ${id} 条）`
  return `已拒绝（第 ${id} 条）`
}

/** 改文件审批卡上一行说的那个文件，路径已经换成手机上显示的样子。 */
export interface RemoteFileChangeLine {
  /** Codex 的 PatchChangeKind；老版本 Codex 不给时是 null，只列路径。 */
  kind: 'add' | 'delete' | 'update' | null
  path: string
  /** 改完挪到的位置（Update 带 move_path 时）。 */
  movePath?: string
  /** 加了、删了多少行；Codex 没给改动内容时不填，这一行就不带行数。 */
  added?: number
  removed?: number
}

/**
 * 改文件卡片上的一行（D66 / YKS-10）：前面写新建、删除、改、挪到，后面带「+12 -3 行」。
 * 删文件和改一行以前在手机上长得一样，客户没法判断该不该同意。
 */
export function formatFileChangeLine(change: RemoteFileChangeLine): string {
  let line = change.path
  if (change.kind === 'add') line = `新建 ${change.path}`
  else if (change.kind === 'delete') line = `删除 ${change.path}`
  else if (change.kind === 'update') line = change.movePath ? `${change.path} 移动到 ${change.movePath}` : `修改 ${change.path}`
  return change.added === undefined || change.removed === undefined ? line : `${line} +${change.added} -${change.removed} 行`
}

export type RemoteCommand =
  | { kind: 'prompt'; text: string }
  | { kind: 'new-thread' }
  | { kind: 'stop' }
  | { kind: 'status' }
  | { kind: 'help' }
  | { kind: 'close' }
  | { kind: 'retry' }
  /** 「文件夹」列出电脑上加过的，「文件夹 2」切到第 2 个（YF-19）；index 从 1 数。 */
  | { kind: 'folders' }
  | { kind: 'use-folder'; index: number }
  /** 「对话」列出电脑上已加文件夹里最近的 Codex 对话，「对话 2」接着第 2 段聊；index 从 1 数。 */
  | { kind: 'conversations' }
  | { kind: 'use-conversation'; index: number }
  | { kind: 'approval'; decision: 'accept' | 'decline'; approvalId?: string }

const plainCommands: Record<string, RemoteCommand['kind']> = {
  新对话: 'new-thread',
  停止: 'stop',
  状态: 'status',
  帮助: 'help',
  关闭遥控: 'close',
  重试: 'retry',
  文件夹: 'folders',
  对话: 'conversations',
}

/**
 * 只认整条消息就是指令的（前面可以带 / 或全角／）。「同意」「拒绝」只在有等你同意的操作时才算指令，
 * 别的时候照常交给 Codex：「拒绝」两个字本身也可能是客户想说的话。
 */
export function parseRemoteCommand(text: string, hasPendingApprovals: boolean): RemoteCommand {
  const trimmed = text.trim()
  const bare = trimmed.replace(/^[/／]\s*/, '')
  const plain = plainCommands[bare]
  if (plain === 'new-thread' || plain === 'stop' || plain === 'status' || plain === 'help' || plain === 'close' || plain === 'retry' || plain === 'folders' || plain === 'conversations') return { kind: plain }
  const folder = /^文件夹\s*(\d{1,2})$/.exec(bare)
  if (folder) return { kind: 'use-folder', index: Number(folder[1]) }
  const conversation = /^对话\s*(\d{1,2})$/.exec(bare)
  if (conversation) return { kind: 'use-conversation', index: Number(conversation[1]) }
  if (hasPendingApprovals) {
    const match = /^(同意|拒绝)(?:\s*(?:第\s*)?(\d{1,4})\s*条?)?$/.exec(bare)
    if (match) {
      return {
        kind: 'approval',
        decision: match[1] === '同意' ? 'accept' : 'decline',
        ...(match[2] ? { approvalId: String(Number(match[2])) } : {}),
      }
    }
  }
  return { kind: 'prompt', text: trimmed }
}

/**
 * 配对码只认整条消息就是这 6 位数字（中间、两边的空格不算）。手机输入法切在全角时发来的是「１２３４５６」，
 * JS 的 \d 只认半角，不先换过来就什么反应都没有，客户会以为坏了（YR-10）。只换全角数字，别的写法照旧不认。
 */
export function normalizePairingAttempt(text: string): string | null {
  const compact = text
    .replace(/\s+/g, '')
    .replace(/[０-９]/g, (digit) => String.fromCharCode(digit.charCodeAt(0) - 0xfee0))
  return /^\d{6}$/.test(compact) ? compact : null
}

export interface RemoteRedactionOptions {
  /** 一定要遮住的原值：当前 Codex 用的密钥、渠道自己的密钥。 */
  secrets: readonly string[]
  homeDirectory: string
  platform?: NodeJS.Platform
}

/**
 * 主目录换成 ~。redactHomeDirectory 在 Windows、Mac 上写 %USERPROFILE%，那是给客服看日志的；
 * 手机上给客户自己看，统一写 ~ 好认。
 */
export function remoteDisplayPath(text: string, homeDirectory: string, platform?: NodeJS.Platform): string {
  return redactHomeDirectory(text, homeDirectory, platform).split('%USERPROFILE%').join('~')
}

const remoteTextCutNotice = '\n…（内容过长，其余部分未发送，请在电脑端查看）'
/** 显示上限以保护后的文字为准。对很大的输出多读一段，避免在显示上限处拆开仍要识别的内容。 */
const maximumRemoteSource = 100_000

/** 发出电脑的每一段字都过这里（I13）：认得出形状的密钥、点名的原值、主目录路径。 */
export function redactRemoteText(text: string, options: RemoteRedactionOptions): string {
  const secrets = [...new Set(options.secrets.filter((secret) => secret.length >= 6))]
    .sort((left, right) => right.length - left.length)
  // 编码过的内容解开以后也按这一份再看一遍：已知的密钥不一定长得像公用表里的样子。
  function redactPlain(value: string): string {
    return redactSecretPatterns(secrets.reduce((rest, secret) => rest.split(secret).join('[已隐去]'), value))
  }
  function plainPath(value: string): string {
    return value.replace(/[\\/]+/g, '/').toLowerCase()
  }
  const home = plainPath(options.homeDirectory)
  const lookahead = secrets.reduce((length, item) => Math.max(length, item.length), 4096)
  const source = text.slice(0, maximumRemoteSource + lookahead)
  const result = redactWrappedSecrets(source, {
    redactPlain,
    mentions: (decoded) => home.length > 3 && plainPath(decoded).includes(home),
  }).split('[REDACTED]').join('[已隐去]')
  const shown = remoteDisplayPath(result, options.homeDirectory, options.platform)
  const clipped = cutAtBreak(shown, maximumRemoteSource)
  return source.length < text.length || clipped.length < shown.length ? clipped + remoteTextCutNotice : clipped
}

export function truncateRemoteText(text: string, maxLength: number): string {
  if (text.length <= maxLength) return text
  return `${text.slice(0, Math.max(0, maxLength - 1))}…`
}

/**
 * 按渠道的长度上限切成几条，尽量在换行处断开；超过条数上限的部分不发，最后一条末尾说明。
 * 一次回答最多发这么几条，免得一个超长输出刷屏、吃光飞书免费版的调用次数。
 */
export function splitRemoteText(text: string, maxLength: number, maxChunks: number): string[] {
  const chunks: string[] = []
  let rest = text.trim()
  const notice = remoteTextCutNotice
  while (rest && chunks.length < maxChunks) {
    if (rest.length <= maxLength) {
      chunks.push(rest)
      rest = ''
      break
    }
    const window = rest.slice(0, maxLength)
    const breakAt = window.lastIndexOf('\n')
    const cut = breakAt > maxLength / 2 ? breakAt : maxLength
    chunks.push(rest.slice(0, cut).trimEnd())
    rest = rest.slice(cut).replace(/^\n+/, '')
  }
  if (rest && chunks.length) {
    const last = chunks[chunks.length - 1]
    chunks[chunks.length - 1] = `${last.slice(0, Math.max(0, maxLength - notice.length))}${notice}`
  }
  return chunks
}
