import { remoteRunningForText } from '../codex-remote-text'
import { remoteConversationTime } from '../codex-remote-channel'
import type { HostedChatProviderId } from './hosted-chat-port'

// 发到手机上的字都在这里。codex-remote-text.ts 里那一套写死了是 Codex 在做，这里是哪个 AI 就写哪个。

export const providerNames: Readonly<Record<HostedChatProviderId, string>> = { codex: 'Codex', claude: 'Claude', dsh: 'DeepSeek' }

export const phoneMessages = {
  busy: '正在回答，请稍后再发。如需中断，请发送「停止」。',
  busyOnComputer: '电脑上正在进行这个对话，请等它完成后再发。',
  viewOnly: '电脑上已设为「仅允许查看」，手机上不能下达任务。可发送「状态」查看进度。',
  viewOnlyApproval: '电脑上已设为「仅允许查看」，手机上只能拒绝。',
  unsupported: '目前只支持文字和图片，请改用文字发送。',
  queued: '一分钟内发送较多，正在排队，稍后会自动开始。',
  notStored: '电脑上暂时存不了这条消息的记录，因此没有发送。请稍后重新发送。',
  uncertain: '不确定是否已送达，可能已扣费，因此不会自动重发。请在电脑上查看，或回复「重试」核对。',
  nothingToStop: '当前没有手机上发起的任务。',
  stopped: '已停止。',
  stoppedOnComputer: '任务已在电脑上停止。',
  stopping: '正在停止，停下后会告诉您。',
  stopUncertain: '已要求停止，但不确定这条消息是否已送达，可能已扣费。请在电脑上查看，或再次发送「停止」。',
  stoppedBeforeSending: '已停止，这条消息没有发出去。',
  stopUnconfirmed: '已要求停止，但没有确认停下。请再次发送「停止」，或到电脑上查看。',
  toolStillOpen: '电脑上的 AI 可能还没有完全停下，请先到电脑上确认。',
  notResponding: '电脑上的 AI 暂时没有回应，请稍后重试。',
  repeatUnfinished: '这条消息之前已送达，但没有拿到结果，可能没有完成。请在电脑上查看，或回复「重试」重做。',
  nothingToRetry: '没有可以重试的消息，请重新发送。',
  retryRepeats: '上一条可能已经做过一部分，重试会从头再做一遍，并再次扣费。确定要重做请回复「确认重试」。',
  retryExpired: '没有等待确认的重试。如需重试，请先发送「重试」。',
  pausedAfterFailures: '已连续 3 次没有完成，先停下了。请检查电脑和网络，回复「继续」后再发送消息。',
  pausedAfterHour: '这个任务已经做了 1 小时，先停下了。回复「继续」接着做。',
  resumed: '可以继续了。请重新发送消息，或回复「重试」。',
  emptyAnswer: '已完成，没有文字回复。',
  answerReady: '上一条已完成。',
  needsText: '已收到图片，请再发一句话说明要做什么。',
  imagesUnavailable: '图片没有取到，这条消息没有发送。请重新发送。',
  imagePermission: '飞书应用没有读取图片的权限，这条消息没有发送。请在飞书开放平台开通「获取单聊、群组消息」后重试。',
  imageTooLarge: '单张图片不能超过 2 MB，这条消息没有发送。请压缩后重新发送。',
  imageFormat: '只支持 PNG、JPG 和 WebP 图片，这条消息没有发送。',
  tooManyImages: '一次最多发送 5 张图片，多出的没有收下。',
  approvalNeedsNumber: '请带上编号，例如「同意 3」或「拒绝 3」。',
  staleCard: '这张卡片已失效，本次操作没有生效。',
  approvalNotApplied: '没有生效，请到电脑上处理。',
  answerNotApplied: '没有提交成功，请到电脑上回答。',
  questionOnComputer: 'AI 有一个问题需要在电脑上回答，请到电脑上查看。',
  answerNotAnOption: '请回复选项前的数字。',
  conversationGone: '原来的对话打不开了，这条消息没有发送。再发一次会开始新对话。',
  conversationsUnavailable: '暂时无法读取对话列表，请稍后重试。',
  conversationsEmpty: '还没有对话，直接发送消息即可开始。',
  switchWhileBusy: '正在回答，请等它完成，或先发送「停止」。',
  notSaved: '电脑上暂时存不了，没有切换，请稍后重试。',
  noProvider: '电脑上还没有可用的 AI，请到电脑上的星芒中设置后再发送。',
  interruptedByAccount: '电脑上的登录有变化，正在做的任务已中断。',
  closedOnPhone: '遥控已关闭。如需继续使用，请在电脑上的星芒中重新开启。',
  closedOnComputer: '遥控已在电脑上关闭。',
  disconnected: '电脑上已断开连接，需要重新配对才能继续使用。',
  replaced: '电脑上已换成另一部手机，这里不能再使用。',
  accountChanged: '电脑上的星芒账号已退出或切换，遥控已关闭。',
  quitting: '电脑上的星芒已退出，遥控已停止。',
  opened: '遥控已开启，现在可以发送消息。',
  clockAhead: '电脑与手机的时间相差太多，这条消息没有执行。请校准电脑时间后重新发送。',
  sentBeforeOpening: '遥控开启以前发送的消息不会执行，如仍需要请重新发送。',
} as const

/** Windows 上连读文件也会来问一次；别的系统上只读的不一定问。 */
function askingFirst(platform: NodeJS.Platform): string {
  return platform === 'win32' ? 'AI 读文件、运行命令都会先问您' : 'AI 改文件、运行会改动文件的命令都会先问您'
}

export function pairedMessage(platform: NodeJS.Platform): string {
  return `配对成功，这台电脑上的星芒只听您的消息。直接发送消息即可下达任务，${askingFirst(platform)}，每条都要单独回复。发送「帮助」可查看用法。`
}

export function helpMessage(platform: NodeJS.Platform): string {
  return [
    `直接发送文字或图片，AI 就会在您的电脑上开始处理。${askingFirst(platform)}，一个任务里可能要问很多次，每条都要单独回复。`,
    '也可以发送：',
    '同意 3、拒绝 3：回复第 3 条待确认的操作',
    '状态：查看进度',
    '停止：停下正在做的任务',
    '对话：查看最近的对话，发送「对话 2」切换',
    '新对话：重新开始，也可以发送「新对话 Claude」',
    '重试：重新发送上一条',
    '关闭遥控：在手机上关闭，需要到电脑上重新开启',
  ].join('\n')
}

export function receivedMessage(provider: HostedChatProviderId, images: number): string {
  return images > 0 ? `已收到（含 ${images} 张图片），${providerNames[provider]} 开始处理。` : `已收到，${providerNames[provider]} 开始处理。`
}

export function notSentMessage(reason: string): string {
  return `没有发送：${reason}`
}

export function failedMessage(reason: string): string {
  return `没有完成：${reason}`
}

/** 站点给的原话照说，去哪里充值由我们补上。 */
export function insufficientBalanceMessage(reason: string): string {
  const said = reason || '余额不足'
  return `${/[。！？!?.]$/.test(said) ? said : `${said}。`}请在电脑上的星芒中充值后再试。`
}

export function newConversationMessage(provider: HostedChatProviderId | null): string {
  return provider ? `下一条消息将开始新对话，由 ${providerNames[provider]} 回答。` : '下一条消息将开始新对话。'
}

export function providerUnavailableMessage(provider: HostedChatProviderId): string {
  return `${providerNames[provider]} 现在用不了，没有切换。请到电脑上的星芒中查看。`
}

export interface ConversationLine {
  readonly title: string
  readonly providerId: HostedChatProviderId
  readonly updatedAt: number
  readonly current: boolean
}

export function conversationsMessage(lines: readonly ConversationLine[]): string {
  if (lines.length === 0) return phoneMessages.conversationsEmpty
  const other = lines.findIndex((line) => !line.current)
  return [
    '最近的对话：',
    ...lines.map((line, index) => `${index + 1}. ${line.title}（${providerNames[line.providerId]}，${remoteConversationTime(line.updatedAt)}${line.current ? '，当前' : ''}）`),
    ...(other >= 0 ? [`发送「对话 ${other + 1}」可切换。`] : []),
  ].join('\n')
}

export function conversationSwitchedMessage(title: string): string {
  return `已切换到「${title}」，请发送消息继续。`
}

export function conversationMissingMessage(index: number): string {
  return `没有第 ${index} 个对话，请发送「对话」查看列表。`
}

export function progressMessage(runningForMs: number): string {
  return `仍在处理，${remoteRunningForText(runningForMs)}。`
}

export interface PhoneStatus {
  readonly conversation: ConversationLine | null
  readonly state: 'idle' | 'queued' | 'running' | 'paused'
  readonly runningForMs: number
  readonly pendingApprovals: number
  readonly waitingForAnswer: boolean
  readonly viewOnly: boolean
}

export function statusMessage(status: PhoneStatus): string {
  const { conversation } = status
  let state = '空闲'
  if (status.state === 'queued') state = '正在排队'
  else if (status.state === 'paused') state = '已暂停，回复「继续」后再发送消息'
  else if (status.pendingApprovals > 0) state = `有 ${status.pendingApprovals} 条等您确认`
  else if (status.waitingForAnswer) state = '有一个问题等您回答'
  else if (status.state === 'running') state = `正在处理，${remoteRunningForText(status.runningForMs)}`
  return [
    conversation ? `当前对话：${conversation.title}（${providerNames[conversation.providerId]}）` : '当前对话：新对话',
    `状态：${state}`,
    ...(status.viewOnly ? ['仅允许查看：已打开'] : []),
  ].join('\n')
}

export function approvalAcceptedMessage(id: string): string {
  return `已同意第 ${id} 条。`
}

export function approvalDeclinedMessage(id: string): string {
  return `已拒绝第 ${id} 条。`
}

export function approvalExpiredMessage(id: string): string {
  return `第 ${id} 条 10 分钟内没有回复，已自动拒绝。`
}

/** 这一条在哪里能同意。内容不完整的、会删除文件的，对话服务哪里都只收「拒绝」，不能叫客户白跑一趟电脑。 */
export type ApprovalPlace = 'phone' | 'computer' | 'nowhere'

export function approvalExpiringMessage(id: string, place: ApprovalPlace): string {
  return `第 ${id} 条还在等您确认，3 分钟后自动拒绝。${approvalReplyHint(id, place)}`
}

export function approvalReplyHint(id: string, place: ApprovalPlace): string {
  switch (place) {
    case 'phone': return `请回复「同意 ${id}」或「拒绝 ${id}」。`
    case 'computer': return `请到电脑上处理，或回复「拒绝 ${id}」。`
    case 'nowhere': return `请回复「拒绝 ${id}」。`
  }
}

export function approvalHandledElsewhereMessage(id: string): string {
  return `第 ${id} 条已在电脑上处理。`
}

export function approvalAlreadyHandledMessage(id: string): string {
  return `第 ${id} 条已经处理过了。`
}

export function approvalOnlyDeclinableMessage(id: string, place: ApprovalPlace): string {
  return `第 ${id} 条${place === 'nowhere' ? '只能拒绝' : '不能在手机上同意'}，${approvalReplyHint(id, place)}`
}

/** 问的时候和点同意的时候，要写的文件已经不是同一个样子。 */
export function approvalChangedMessage(id: string): string {
  return `没有生效：要改的内容刚刚有变化，第 ${id} 条只能拒绝，${approvalReplyHint(id, 'nowhere')}`
}

export function approvalUnconfirmedMessage(id: string): string {
  return `不确定第 ${id} 条有没有生效，请到电脑上查看。`
}

export function unknownApprovalMessage(id: string): string {
  return `没有第 ${id} 条待确认的操作。`
}
