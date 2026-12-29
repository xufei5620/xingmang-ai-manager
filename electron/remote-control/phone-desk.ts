import type { UnattendedRateLimiter } from '../automations/unattended-rate-limiter'
import {
  remoteImagesPerPrompt, type RemoteChannelId, type RemoteChannelLogDetail, type RemoteChannelLogLevel, type RemoteInbound,
} from '../codex-remote-channel'
import { sniffRemoteImageType } from '../codex-remote-images'
import type { UiAccountLease } from '../ui-bridge/core/common'
import type { RemoteControlPreferences } from '../ui-bridge/core/remote-control-contract'
import { createApprovalDesk, type ApprovalDesk } from './approval-desk'
import { farewellTimeoutMs, type ChannelLink, type SetTimer } from './channel-link'
import { parsePhoneCommand, type PhoneCommand } from './commands'
import type {
  HostedChatError, HostedChatEvent, HostedChatImage, HostedChatPort, HostedChatProviderId, HostedChatResult, HostedChatSendResult,
} from './hosted-chat-port'
import {
  conversationMissingMessage, conversationsMessage, conversationSwitchedMessage, failedMessage, helpMessage, insufficientBalanceMessage, newConversationMessage,
  notSentMessage, phoneMessages, progressMessage, providerUnavailableMessage, receivedMessage, statusMessage, unknownApprovalMessage,
} from './messages'
import { withoutLinks, type PhoneTextOptions } from './phone-text'
import { createQuestionDesk, type QuestionDesk } from './question-desk'
import { repeatedRequestNumber, requestNumber } from './request-number'
import type { AccountState, PhoneConversation, SendOutcome } from './state-store'

export const turnLimitMs = 60 * 60_000
export const progressEveryMs = 5 * 60_000
/** 对话服务一张图最多收这么大。 */
export const imageLimitBytes = 2 * 1024 * 1024
const heldImagesLifetimeMs = 10 * 60_000
const retryConfirmationMs = 10 * 60_000
/** 对话服务一直不回话，等到这时就按说不准算，跟自动任务一样长。 */
export const sendTimeoutMs = 3 * 60_000
/** 找 AI、开对话、接回对话最多等这么久。这几步什么都没发出去。 */
export const prepareTimeoutMs = 60_000
/** 叫停最多等这么久没有回音就照实说没确认，客户能再停一次。 */
export const stopTimeoutMs = 30_000
/** 满 1 小时那一次没停成，隔这么久再停。 */
const stopAgainMs = 5 * 60_000
const maximumFailures = 3
/** 说不准发没发出去的，最多记着这么多条，等它们自己有动静。 */
const rememberedUncertain = 5
const listedConversations = 10
/** 刚换好账号那一下，对话服务可能还没认出这次登录，隔一会儿再试一次。 */
const accountSettleMs = 500
const permission = 'ask-every-write'
const newConversationTitle = '手机上的对话'
const carryOnText = '请继续完成刚才的任务。'

export interface AccountBook {
  view(): Readonly<AccountState>
  /** 写成了才算数；写不成抛错。 */
  update(mutate: (account: AccountState) => void): Promise<void>
}

/** 内部入口里手机遥控用得到的那几样。 */
export type PhoneChats =
  & Pick<HostedChatPort, 'open' | 'resume' | 'send' | 'stop' | 'respondApproval' | 'respondQuestion' | 'readLatestAnswer' | 'getActiveTurnCount' | 'subscribe'>
  & { listProviders(input: { readonly lease: UiAccountLease }): Promise<HostedChatResult<{ readonly providers: ReadonlyArray<{ readonly id: string; readonly availability: string }> }>> }

export interface PhoneDeskOptions {
  readonly chats: PhoneChats
  readonly limiter: UnattendedRateLimiter
  readonly lease: UiAccountLease
  readonly book: AccountBook
  readonly links: Readonly<Record<RemoteChannelId, ChannelLink>>
  /** 电脑上的对话也列出来时给。没有就只列手机上开过的。 */
  readonly listComputerConversations?: (lease: UiAccountLease) => Promise<readonly PhoneConversation[]>
  takeApprovalNumber(): Promise<number>
  createNonce(): string
  textOptions(): PhoneTextOptions
  toPhoneText(text: string): string
  readonly now: () => number
  readonly setTimer: SetTimer
  log(level: RemoteChannelLogLevel, event: string, detail?: RemoteChannelLogDetail): void
  /** 手机上发了「关闭遥控」。 */
  onCloseRequested(): void
  onChanged(): void
}

type TurnPhase = 'preparing' | 'queued' | 'sending' | 'running' | 'ended'

type StopReason = 'customer' | 'time-limit' | 'closing'
/** 工具确认关了、对话服务说停了但工具没确认关、没停成（还在做）。 */
type StopOutcome = 'closed' | 'left-open' | 'refused'

interface PhoneTurn {
  readonly channel: RemoteChannelId
  /** 重试可能复用发送编号，关闭确认只认这一次，且不把发送编号交给界面。 */
  readonly taskId: string
  readonly number: string
  readonly text: string
  readonly imageRefs: readonly string[]
  images: readonly HostedChatImage[] | null
  conversation: PhoneConversation | null
  readonly startedAt: number
  phase: TurnPhase
  outcome: SendOutcome | null
  result: 'completed' | 'stopped' | 'failed' | null
  hasProgress: boolean
  /** 正在停。没停成的会改回 null，这一轮还算在做，能再停。 */
  stopping: StopReason | null
  /** 手机上或者满 1 小时叫停过，那次没确认停下。 */
  stopAsked: boolean
  /** 结束时工具有没有确认关掉。 */
  toolClosed: boolean
  /** 收下时给的编号。用原编号问回来的，靠它认是不是这一条的回答。 */
  turnId: string | null
  /** 收到过这一轮的动静。 */
  seen: boolean
  readonly abort: AbortController
  readonly timers: Array<() => void>
  approvals: ApprovalDesk | null
  questions: QuestionDesk | null
  progress: { readonly handle: string; readonly stopNonce: string } | null
}

interface HeldImages {
  readonly images: readonly HostedChatImage[]
  readonly at: number
}

/** 一个账号在手机上的事：指令、一轮一轮的任务、确认和提问。换了账号就整个扔掉，另建一个。 */
export interface PhoneDesk {
  receive(channel: RemoteChannelId, message: RemoteInbound): void
  /** 同一个人续期：在跑的不停，接下来几步用新的这次登录。 */
  renewLease(lease: UiAccountLease): void
  phoneChanged(channel: RemoteChannelId): void
  /** 这个渠道关了：它发起的那一轮停下，等着的卡片作废。 */
  channelClosed(channel: RemoteChannelId): Promise<void>
  activeTaskId(channel: RemoteChannelId): string | undefined
  runningCount(): number
  dispose(): Promise<void>
}

function titleOf(text: string): string {
  const line = text.replace(/\s+/g, ' ').trim()
  if (!line) return newConversationTitle
  const characters = [...line]
  return characters.length > 30 ? `${characters.slice(0, 30).join('')}…` : line
}

function asProvider(id: string): HostedChatProviderId | null {
  return id === 'dsh' || id === 'codex' || id === 'claude' ? id : null
}

export function createPhoneDesk(options: PhoneDeskOptions): PhoneDesk {
  const { chats, book, links, now, setTimer, log } = options
  let lease = options.lease
  let disposed = false
  let active: PhoneTurn | null = null
  let last: PhoneTurn | null = null
  let paused: 'failures' | 'time-limit' | null = null
  let failures = 0
  let retryAsked: { readonly turn: PhoneTurn; readonly at: number } | null = null
  /** 「新对话」之后、发第一句之前。文件夹沿用原来那个对话的，手机上选不了别的。 */
  let draft: { readonly providerId: HostedChatProviderId | null; readonly projectPath: string | null } | null = null
  let listed: readonly PhoneConversation[] | null = null
  let unreadAnswer: { readonly channel: RemoteChannelId; readonly text: string } | null = null
  const held = new Map<RemoteChannelId, HeldImages>()
  const fetching = new Map<RemoteChannelId, Promise<void>>()
  /** 这次打开、这次登录里已经接上的对话；别的要先接回来才能发。 */
  const connected = new Map<string, number>()
  const pauses = new Set<() => void>()
  let closingCards: Promise<void> = Promise.resolve()
  /** 用原编号重试过的。 */
  const repeatedNumbers = new Set<string>()
  /** 说不准发没发出去的那几条。其中哪一条其实跑起来了，就接着管它。 */
  const uncertain = new Map<string, PhoneTurn>()
  /** 停过、但工具没确认关掉的那一轮：再发「停止」时接着停它。 */
  let leftOpen: PhoneTurn | null = null
  const unsubscribe = chats.subscribe(onEvent)

  function preferences(): RemoteControlPreferences {
    return book.view().preferences
  }

  function say(channel: RemoteChannelId, text: string): Promise<boolean> {
    return links[channel].say(text)
  }

  function isLive(turn: PhoneTurn): boolean {
    return !disposed && active === turn && turn.phase !== 'ended' && turn.stopping === null
  }

  function currentConversation(): PhoneConversation | null {
    const { conversations, currentConversationId } = book.view()
    return conversations.find(({ id }) => id === currentConversationId) ?? null
  }

  /** 记不下也不影响这一步已经做完的事，下次再记。 */
  function noteQuietly(mutate: (account: AccountState) => void): void {
    if (disposed) return
    void book.update(mutate).catch(() => log('warn', 'remote.note-failed'))
  }

  function noteOutcome(turn: PhoneTurn, outcome: SendOutcome): void {
    turn.outcome = outcome
    noteQuietly((account) => {
      account.sends = account.sends.map((record) => (record.number === turn.number ? { ...record, outcome } : record))
    })
  }

  // ---- 一轮的结束 ----

  function end(turn: PhoneTurn, result: PhoneTurn['result']): void {
    if (turn.phase === 'ended') return
    turn.phase = 'ended'
    turn.result = result
    for (const cancel of turn.timers.splice(0)) cancel()
    turn.questions?.clear()
    void turn.approvals?.void()
    if (turn.progress) {
      void links[turn.channel].updateProgress(turn.progress.handle, { state: result === 'completed' ? 'done' : result === 'stopped' ? 'stopped' : 'failed', steps: [] })
    }
    if (active === turn) active = null
    options.onChanged()
  }

  /** 连着 3 次没做成先停下，免得一直扣费又一直不成。 */
  function countFailure(): string {
    failures += 1
    if (failures < maximumFailures) return ''
    paused = 'failures'
    return `\n${phoneMessages.pausedAfterFailures}`
  }

  function reasonOf(error: HostedChatError): string {
    return withoutLinks(error.customerMessage)
  }

  function endNotSent(turn: PhoneTurn, error: HostedChatError): void {
    noteOutcome(turn, 'not-sent')
    end(turn, null)
    log('info', 'remote.turn', { channel: turn.channel, result: 'not-sent' })
    if (error.code === 'TURN_ALREADY_RUNNING') {
      void say(turn.channel, phoneMessages.busyOnComputer)
      return
    }
    if (error.code === 'CONVERSATION_NOT_FOUND') {
      noteQuietly((account) => { account.currentConversationId = null })
      connected.delete(turn.conversation?.id ?? '')
      void say(turn.channel, phoneMessages.conversationGone)
      return
    }
    const text = error.code === 'INSUFFICIENT_BALANCE' ? insufficientBalanceMessage(reasonOf(error)) : notSentMessage(reasonOf(error))
    void say(turn.channel, text + countFailure())
  }

  function endUnsent(turn: PhoneTurn, text: string): void {
    end(turn, null)
    void say(turn.channel, text)
  }

  function finishCompleted(turn: PhoneTurn, answer: string): void {
    // 叫停晚了一步，它已经做完了：回答照样给，停的那一边不再说「已停止」。
    end(turn, 'completed')
    failures = 0
    log('info', 'remote.turn', { channel: turn.channel, result: 'completed' })
    const text = answer.trim() ? answer : phoneMessages.emptyAnswer
    if (preferences().notifyOnComplete) void say(turn.channel, text)
    else unreadAnswer = { channel: turn.channel, text }
  }

  function finishBroken(turn: PhoneTurn, event: Extract<HostedChatEvent, { type: 'stopped' | 'failed' }>): void {
    const { stopping } = turn
    turn.hasProgress = event.hasProgress
    turn.toolClosed = event.toolClosed
    if (!event.toolClosed) leftOpen = turn
    end(turn, event.type)
    log('info', 'remote.turn', { channel: turn.channel, result: event.type })
    // 是手机上叫停的、满 1 小时停的、关遥控停的，停下的那一边自己会说。
    if (stopping) return
    // 工具没确认关掉，文件可能还在变：不能让客户以为已经停干净了。
    const stillOpen = event.toolClosed ? '' : `\n${phoneMessages.toolStillOpen}`
    const error = event.type === 'failed' ? event.error : null
    if (error?.code === 'INSUFFICIENT_BALANCE' || event.reason === 'insufficient-balance') {
      void say(turn.channel, insufficientBalanceMessage(error ? reasonOf(error) : '') + stillOpen + countFailure())
      return
    }
    switch (event.reason) {
      case 'user-stopped':
        // 手机上叫停过、当时没确认停下，现在才停下来的，不能说成是电脑上停的。
        void say(turn.channel, (turn.stopAsked ? phoneMessages.stopped : phoneMessages.stoppedOnComputer) + stillOpen)
        return
      case 'context-full':
        void say(turn.channel, failedMessage('这个对话太长了，请发送「新对话」后重新说明。') + stillOpen + countFailure())
        return
      case 'network-disconnected':
        void say(turn.channel, failedMessage('网络中断。恢复后可回复「重试」。') + stillOpen + countFailure())
        return
      case 'tool-exited':
      case 'app-restarted':
        void say(turn.channel, failedMessage('电脑上的 AI 意外退出。可回复「重试」。') + stillOpen + countFailure())
        return
      case null:
        void say(turn.channel, (error ? failedMessage(reasonOf(error)) : '没有完成，请到电脑上查看。') + stillOpen + countFailure())
    }
  }

  // ---- 对话服务的消息 ----

  function turnOf(number: string): PhoneTurn | null {
    if (active?.number === number) return active
    // 说不准发没发出去的那条，其实在电脑上跑起来了：接着管它，别让它等确认等到没人理。
    const found = active ? undefined : uncertain.get(number)
    if (!found) return null
    uncertain.delete(number)
    active = found
    last = found
    noteOutcome(found, 'accepted')
    found.phase = 'running'
    watch(found)
    options.onChanged()
    // 说不准那会儿就叫停过的，跑起来了也要停。
    const { stopping } = found
    if (stopping) void stopRunning(found, stopping)
    return found
  }

  function rememberUncertain(turn: PhoneTurn): void {
    uncertain.set(turn.number, turn)
    for (const number of uncertain.keys()) {
      if (uncertain.size <= rememberedUncertain) break
      uncertain.delete(number)
    }
  }

  function onEvent(event: HostedChatEvent): void {
    if (disposed) return
    if (event.type === 'account-reset') return accountReset()
    const turn = turnOf(event.clientRequestId)
    if (!turn) return
    turn.seen = true
    if (turn.phase !== 'running') {
      turn.phase = 'running'
      watch(turn)
    }
    switch (event.type) {
      case 'text':
      case 'step':
        turn.hasProgress = true
        return
      case 'turn-started':
      case 'reasoning':
        return
      case 'approval-opened':
        turn.hasProgress = true
        // 正在停的那一轮又来要确认的，对话服务停下时会一起收掉，先不拿去问客户；没停成再问。
        if (turn.stopping) void approvalsOf(turn).void()
        approvalsOf(turn).open(event.request, { writeTargets: event.writeTargets, fileChanges: event.fileChanges })
        return
      case 'question-opened':
        if (turn.stopping) questionsOf(turn).hold()
        questionsOf(turn).open(event.request)
        options.onChanged()
        return
      case 'request-closed':
        if (!turn.approvals?.requestClosed(event.requestId)) turn.questions?.requestClosed(event.requestId)
        options.onChanged()
        return
      case 'completed':
        turn.hasProgress = true
        return finishCompleted(turn, event.answer)
      case 'stopped':
      case 'failed':
        return finishBroken(turn, event)
    }
  }

  /** 对话服务换账号时把它那边的都停了，接上的对话也要重新接。 */
  function accountReset(): void {
    connected.clear()
    uncertain.clear()
    leftOpen = null
    if (active?.phase !== 'running') return
    const turn = active
    end(turn, 'stopped')
    if (!turn.stopping) void say(turn.channel, phoneMessages.interruptedByAccount)
  }

  async function control(turn: PhoneTurn, call: (conversationId: string) => Promise<HostedChatResult<unknown>>): Promise<HostedChatResult<unknown>> {
    if (!turn.conversation) return { ok: false, error: { code: 'CONVERSATION_NOT_FOUND', customerMessage: phoneMessages.conversationGone, retryable: false } }
    return call(turn.conversation.id)
  }

  function approvalsOf(turn: PhoneTurn): ApprovalDesk {
    turn.approvals ??= createApprovalDesk({
      link: links[turn.channel],
      provider: turn.conversation?.providerId ?? 'codex',
      respond: (requestId, decision) => control(turn, (conversationId) => chats.respondApproval({ lease, conversationId, requestId, decision })),
      takeNumber: options.takeApprovalNumber,
      createNonce: options.createNonce,
      textOptions: options.textOptions,
      notifies: () => preferences().notifyOnRequest,
      isViewOnly: () => preferences().viewOnly,
      now, setTimer, log,
      onChanged: options.onChanged,
    })
    return turn.approvals
  }

  function questionsOf(turn: PhoneTurn): QuestionDesk {
    turn.questions ??= createQuestionDesk({
      say: (text) => say(turn.channel, text),
      respond: (requestId, answers, freeTextAnswers) => control(turn, (conversationId) =>
        chats.respondQuestion({ lease, conversationId, requestId, answers, ...(Object.keys(freeTextAnswers).length > 0 ? { freeTextAnswers } : {}) })),
      notifies: () => preferences().notifyOnRequest,
      isViewOnly: () => preferences().viewOnly,
    })
    return turn.questions
  }

  /** 满 1 小时停下、隔一阵报一次还在做。 */
  function watch(turn: PhoneTurn): void {
    turn.timers.push(setTimer(() => void stopAtLimit(turn), Math.max(0, turn.startedAt + turnLimitMs - now())))
    function tick(): void {
      void reportProgress(turn).finally(() => {
        if (turn.phase === 'running') turn.timers.push(setTimer(tick, progressEveryMs))
      })
    }
    turn.timers.push(setTimer(tick, progressEveryMs))
  }

  async function reportProgress(turn: PhoneTurn): Promise<void> {
    if (await settleRepeated(turn)) return
    if (!isLive(turn) || (turn.approvals?.count() ?? 0) > 0 || turn.questions?.isWaiting()) return
    const link = links[turn.channel]
    const text = progressMessage(now() - turn.startedAt)
    // 现成的进度卡标题写死了是 Codex 在做，别的 AI 只发文字。
    if (turn.conversation?.providerId !== 'codex' || !link.showsProgressCard()) {
      await link.say(text)
      return
    }
    if (turn.progress) {
      await link.updateProgress(turn.progress.handle, { state: 'running', steps: [], elapsed: text, stopNonce: turn.progress.stopNonce })
      return
    }
    const stopNonce = options.createNonce()
    const handle = await link.sendProgress({ state: 'running', steps: [], elapsed: text, stopNonce })
    if (!handle) return
    if (turn.phase === 'running') turn.progress = { handle, stopNonce }
    else await link.updateProgress(handle, { state: turn.result === 'completed' ? 'done' : 'stopped', steps: [] })
  }

  // ---- 停下 ----

  /** 关掉的时候一起收掉，不留定时器，也不留等不到头的。 */
  function waitAtMost(delayMs: number, work?: Promise<unknown>): Promise<void> {
    return new Promise((resolve) => {
      function finish(): void {
        cancel()
        pauses.delete(finish)
        resolve()
      }
      const cancel = setTimer(finish, delayMs)
      pauses.add(finish)
      work?.then(finish, finish)
    })
  }

  /** 到点还没等到，或者出了错，交回 null。 */
  async function within<T>(delayMs: number, work: () => Promise<T>): Promise<{ readonly value: T } | null> {
    const box: { value?: { readonly value: T } } = {}
    const running = new Promise<T>((resolve) => { resolve(work()) })
    await waitAtMost(delayMs, running.then((value) => { box.value = { value } }))
    return box.value ?? null
  }

  async function requestStop(turn: PhoneTurn): Promise<StopOutcome> {
    const { conversation } = turn
    if (!conversation) return 'closed'
    const answered = await within(stopTimeoutMs, () => chats.stop({ lease, conversationId: conversation.id }))
    if (!answered?.value.ok) return 'refused'
    return answered.value.data.toolClosed ? 'closed' : 'left-open'
  }

  /** 先作废手机上的卡片，再停对话；改卡片要走网络，不让它拖住停下。 */
  function withdrawRequests(turn: PhoneTurn): void {
    const cards = turn.approvals?.void()
    if (cards) closingCards = waitAtMost(farewellTimeoutMs, cards)
    turn.questions?.hold()
  }

  /** 停在跑的那一轮，停没停成照实告诉手机。关遥控、退出时停的不说，另有一句道别。 */
  async function stopRunning(turn: PhoneTurn, why: StopReason): Promise<void> {
    turn.stopping = why
    withdrawRequests(turn)
    const outcome = await requestStop(turn)
    if (turn.phase !== 'ended') {
      if (outcome === 'refused' && why !== 'closing' && !disposed) return keepRunning(turn, why)
      turn.toolClosed = outcome === 'closed'
      end(turn, 'stopped')
    } else if (outcome !== 'refused') turn.toolClosed = outcome === 'closed'
    leftOpen = turn.toolClosed ? null : turn
    // 叫停以前就做完了的，回答已经发过去了。
    if (disposed || why === 'closing' || turn.result === 'completed') return
    await say(turn.channel, !turn.toolClosed ? phoneMessages.stopUnconfirmed : why === 'time-limit' ? phoneMessages.pausedAfterHour : phoneMessages.stopped)
  }

  /** 没停成的不能当作停了：它还在做、还在扣费，要能再停，等确认的也要接着问。 */
  function keepRunning(turn: PhoneTurn, why: StopReason): void {
    const isFirst = !turn.stopAsked
    turn.stopAsked = true
    turn.stopping = null
    turn.approvals?.restore()
    turn.questions?.restore()
    options.onChanged()
    if (why === 'time-limit') turn.timers.push(setTimer(() => void stopAtLimit(turn), stopAgainMs))
    if (why === 'customer' || isFirst) void say(turn.channel, phoneMessages.stopUnconfirmed)
  }

  /** 还没交给对话服务的，就地取消；正在交的收不回来，等它有了结果由 `submit` 接着停。 */
  function cancelBeforeRunning(turn: PhoneTurn, why: StopReason): 'cancelled' | 'handing-over' {
    turn.stopping = why
    turn.abort.abort()
    if (turn.phase !== 'sending') {
      end(turn, null)
      return 'cancelled'
    }
    return 'handing-over'
  }

  /** 关遥控、换账号、退出：不等客户，也不说停没停成。 */
  async function closeTurn(turn: PhoneTurn): Promise<void> {
    if (turn.phase === 'running') await stopRunning(turn, 'closing')
    else if (cancelBeforeRunning(turn, 'closing') === 'handing-over') await requestStop(turn)
  }

  async function stopAtLimit(turn: PhoneTurn): Promise<void> {
    if (!isLive(turn)) return
    paused = 'time-limit'
    await stopRunning(turn, 'time-limit')
  }

  async function stopFromPhone(channel: RemoteChannelId): Promise<void> {
    const turn = active
    if (!turn) return stopLeftOver(channel)
    if (turn.stopping) {
      if (turn.stopping !== 'closing') await say(channel, phoneMessages.stopping)
      return
    }
    if (turn.phase === 'running') return stopRunning(turn, 'customer')
    if (cancelBeforeRunning(turn, 'customer') === 'cancelled') {
      await say(channel, phoneMessages.stoppedBeforeSending)
      return
    }
    // 先叫一次：对话服务要是正在起工具，这一下就省得它真的发出去。停没停成等 `submit` 有了结果再说。
    void requestStop(turn)
    await say(channel, phoneMessages.stopping)
  }

  /** 手机这边没有在做的，可电脑上也许还有：上次没停干净的，或者说不准发没发出去的那条。 */
  async function stopLeftOver(channel: RemoteChannelId): Promise<void> {
    const suspect = leftOpen ?? [...uncertain.values()].at(-1)
    if (!suspect?.conversation) {
      await say(channel, phoneMessages.nothingToStop)
      return
    }
    const wasOpen = suspect === leftOpen
    // 说不准的那条要是还没跑起来，等它一跑起来就停。
    if (!wasOpen) suspect.stopping = 'customer'
    const outcome = await requestStop(suspect)
    // 等的时候它跑起来了，或者又开始了一件：那边自己会说。
    if (disposed || active || (wasOpen ? leftOpen !== suspect : uncertain.get(suspect.number) !== suspect)) return
    if (outcome === 'closed' && wasOpen) leftOpen = null
    await say(channel, outcome !== 'closed' ? phoneMessages.stopUnconfirmed : wasOpen ? phoneMessages.stopped : phoneMessages.nothingToStop)
  }

  // ---- 发一句 ----

  /** 换账号的通知可能比登录早到一步：头一次说「账号已切换」的，等一下再试一次。这时肯定什么都没发出去。 */
  async function afterAccountSettles<T>(isWanted: () => boolean, call: () => Promise<T>, isRefused: (result: T) => boolean): Promise<T> {
    const first = await call()
    if (!isRefused(first) || !isWanted()) return first
    await waitAtMost(accountSettleMs)
    return isWanted() ? call() : first
  }

  function isAccountRefusal(result: HostedChatResult<unknown>): boolean {
    return !result.ok && result.error.code === 'ACCOUNT_SWITCHED'
  }

  /** 点了名的只能是那一个；没点名的接着用上次的，它用不了再换一个能用的。 */
  async function chooseProvider(preferred: HostedChatProviderId | null, isWanted: () => boolean): Promise<HostedChatResult<HostedChatProviderId | null>> {
    const wanted = preferred ?? book.view().conversations.at(-1)?.providerId ?? null
    const result = await afterAccountSettles(isWanted, () => chats.listProviders({ lease }), isAccountRefusal)
    if (!result.ok) return result
    const ready = result.data.providers.filter(({ availability }) => availability === 'ready').map(({ id }) => asProvider(id))
    if (wanted && ready.includes(wanted)) return { ok: true, data: wanted }
    return { ok: true, data: preferred ? null : ready.find((id) => id !== null) ?? null }
  }

  async function openConversation(turn: PhoneTurn): Promise<HostedChatError | null> {
    const isWanted = () => isLive(turn)
    const chosen = await chooseProvider(draft?.providerId ?? null, isWanted)
    if (!isLive(turn)) return null
    if (!chosen.ok) return chosen.error
    const providerId = chosen.data
    if (!providerId) return { code: 'PROVIDER_UNAVAILABLE', customerMessage: phoneMessages.noProvider, retryable: false }
    const projectPath = draft?.projectPath ?? null
    // 标题会存在电脑上，手机上发来的话里可能带着密钥。
    const title = titleOf(options.toPhoneText(turn.text))
    const opened = await afterAccountSettles(isWanted, () => chats.open({ lease, providerId, projectPath, title, permission }), isAccountRefusal)
    if (!opened.ok) return opened.error
    turn.conversation = { id: opened.data.conversationId, providerId, title, projectPath, updatedAt: now() }
    connected.set(opened.data.conversationId, lease.sessionRevision)
    return null
  }

  async function resumeConversation(turn: PhoneTurn, conversation: PhoneConversation): Promise<HostedChatError | null> {
    turn.conversation = conversation
    if (connected.get(conversation.id) === lease.sessionRevision) return null
    const { id: conversationId, projectPath } = conversation
    const resumed = await afterAccountSettles(() => isLive(turn), () => chats.resume({ lease, conversationId, projectPath }), isAccountRefusal)
    // 位置是主进程自己填的，说参数不对就是那个文件夹没了。
    if (!resumed.ok) return resumed.error.code === 'INVALID_INPUT' ? { ...resumed.error, code: 'CONVERSATION_NOT_FOUND' } : resumed.error
    connected.set(conversationId, lease.sessionRevision)
    return null
  }

  async function loadImages(channel: RemoteChannelId, refs: readonly string[]): Promise<HostedChatImage[] | string> {
    const images: HostedChatImage[] = []
    for (const ref of refs.slice(0, remoteImagesPerPrompt)) {
      const fetched = await links[channel].fetchImage(ref, imageLimitBytes)
      if (!fetched.ok) {
        switch (fetched.reason) {
          case 'too-large': return phoneMessages.imageTooLarge
          case 'permission': return phoneMessages.imagePermission
          case 'failed': return phoneMessages.imagesUnavailable
        }
      }
      const type = sniffRemoteImageType(fetched.bytes)
      if (type !== 'png' && type !== 'jpeg' && type !== 'webp') return phoneMessages.imageFormat
      images.push({ bytes: fetched.bytes })
    }
    return images
  }

  async function gatherImages(turn: PhoneTurn): Promise<string | null> {
    if (turn.images) return null
    await fetching.get(turn.channel)
    const waiting = held.get(turn.channel)
    held.delete(turn.channel)
    const earlier = waiting && now() - waiting.at < heldImagesLifetimeMs ? waiting.images : []
    const own = await loadImages(turn.channel, turn.imageRefs)
    if (typeof own === 'string') return own
    turn.images = [...earlier, ...own].slice(0, remoteImagesPerPrompt)
    if (earlier.length + turn.imageRefs.length > remoteImagesPerPrompt && isLive(turn)) void say(turn.channel, phoneMessages.tooManyImages)
    return null
  }

  async function run(turn: PhoneTurn): Promise<void> {
    const imageProblem = await gatherImages(turn)
    if (!isLive(turn)) return
    if (imageProblem) return endUnsent(turn, imageProblem)
    const known = turn.conversation ?? currentConversation()
    const prepared = await within(prepareTimeoutMs, () => (known ? resumeConversation(turn, known) : openConversation(turn)))
    if (!isLive(turn)) return
    const refused = prepared ? prepared.value : { code: 'UNSUPPORTED', customerMessage: phoneMessages.notResponding, retryable: true } as const
    if (refused) return endNotSent(turn, refused)
    const { conversation } = turn
    if (!conversation) return
    try {
      await options.limiter.acquire({
        signal: turn.abort.signal,
        onQueued() {
          turn.phase = 'queued'
          options.onChanged()
          void say(turn.channel, phoneMessages.queued)
        },
      })
    } catch {
      // 排队时被停掉，停的那一边已经说过了。
      return
    }
    if (!isLive(turn)) return
    try {
      // 先记下再交出去：记不下就不发。发了却没记，软件重开以后同一条会再做一遍、再扣一次费。
      await book.update((account) => {
        account.conversations = [...account.conversations.filter(({ id }) => id !== conversation.id), { ...conversation, updatedAt: now() }]
        account.currentConversationId = conversation.id
        account.sends = [
          ...account.sends.filter(({ number }) => number !== turn.number),
          { number: turn.number, conversationId: conversation.id, outcome: 'sending', at: now() },
        ]
      })
    } catch {
      if (isLive(turn)) endUnsent(turn, phoneMessages.notStored)
      return
    }
    if (!isLive(turn)) return noteOutcome(turn, 'not-sent')
    draft = null
    turn.phase = 'sending'
    turn.outcome = 'sending'
    await submit(turn, conversation)
  }

  async function submit(turn: PhoneTurn, conversation: PhoneConversation): Promise<void> {
    const images = turn.images ?? []
    // 到点还没回话也是说不准：可能已经送到了，不能当成没发。
    const answered = await within(sendTimeoutMs, () => afterAccountSettles<HostedChatSendResult>(
      () => isLive(turn),
      () => chats.send({
        lease, conversationId: conversation.id, clientRequestId: turn.number, text: turn.text, permission, ...(images.length > 0 ? { images } : {}),
      }),
      (result) => result.outcome === 'not-sent' && result.error.code === 'ACCOUNT_SWITCHED',
    ))
    const sent = answered?.value ?? null
    if (disposed) return
    // 回应没拿到，可是已经看到它在电脑上跑起来了：那就是收下了，以那边为准。
    if (sent?.outcome === 'accepted' || turn.phase !== 'sending') return accepted(turn, conversation, sent?.outcome === 'accepted' ? sent.turnId : null)
    noteOutcome(turn, sent?.outcome ?? 'unknown')
    if (sent?.outcome === 'not-sent') {
      if (!turn.stopping) return endNotSent(turn, sent.error)
      end(turn, null)
      if (turn.stopping === 'customer') void say(turn.channel, phoneMessages.stoppedBeforeSending)
      return
    }
    end(turn, null)
    rememberUncertain(turn)
    log('info', 'remote.turn', { channel: turn.channel, result: 'unknown' })
    if (turn.stopping) {
      if (turn.stopping === 'customer') void say(turn.channel, phoneMessages.stopUncertain)
      return
    }
    void say(turn.channel, phoneMessages.uncertain + countFailure())
  }

  async function accepted(turn: PhoneTurn, conversation: PhoneConversation, turnId: string | null): Promise<void> {
    noteOutcome(turn, 'accepted')
    turn.turnId = turnId
    if (turn.phase === 'sending') {
      turn.phase = 'running'
      watch(turn)
    }
    // 交出去的那会儿就叫停了：先前那一下不一定停得到，收下以后再停一次，停没停成由它去说。
    if (turn.stopping) return stopRunning(turn, turn.stopping)
    if (turn.phase === 'ended') return
    void say(turn.channel, receivedMessage(conversation.providerId, turn.images?.length ?? 0))
    await settleRepeated(turn)
  }

  /**
   * 用原来的编号问回来的，可能早就做完了、停了、没做成，不会再有新的消息来。做完的把回答给他；
   * 没在跑、也没有回答的照实说，不让手机一直等着。交回这一轮是不是已经有结果了。
   */
  async function settleRepeated(turn: PhoneTurn): Promise<boolean> {
    if (!repeatedNumbers.has(turn.number) || turn.seen || !turn.conversation || !isLive(turn)) return false
    const answer = await chats.readLatestAnswer({ lease, conversationId: turn.conversation.id }).catch(() => null)
    if (!isLive(turn) || turn.seen) return turn.phase === 'ended'
    if (answer?.ok && answer.data.status === 'found' && turn.turnId !== null && answer.data.turnId === turn.turnId) {
      finishCompleted(turn, answer.data.text)
      return true
    }
    if (chats.getActiveTurnCount() > 0) return false
    // 可能做过一部分，再重试要先问一句。
    turn.hasProgress = true
    end(turn, 'failed')
    log('info', 'remote.turn', { channel: turn.channel, result: 'failed' })
    void say(turn.channel, phoneMessages.repeatUnfinished)
    return true
  }

  function start(input: Pick<PhoneTurn, 'channel' | 'number' | 'text' | 'imageRefs' | 'images' | 'conversation'>): void {
    const turn: PhoneTurn = {
      ...input, taskId: options.createNonce(), startedAt: now(), phase: 'preparing', outcome: null, result: null, hasProgress: false,
      stopping: null, stopAsked: false, toolClosed: true, turnId: null, seen: false,
      abort: new AbortController(), timers: [], approvals: null, questions: null, progress: null,
    }
    active = turn
    last = turn
    leftOpen = null
    uncertain.delete(turn.number)
    retryAsked = null
    unreadAnswer = null
    options.onChanged()
    run(turn).catch((error: unknown) => {
      log('warn', 'remote.turn-failed', error instanceof Error ? { name: error.name } : {})
      if (isLive(turn)) endNotSent(turn, { code: 'UNSUPPORTED', customerMessage: '电脑上出了点问题，请稍后重试。', retryable: true })
    })
  }

  /** 能不能接一件新的事；不能时已经回过话了。 */
  function refuses(channel: RemoteChannelId): boolean {
    const reason = preferences().viewOnly ? phoneMessages.viewOnly
      : active ? phoneMessages.busy
        : paused === 'failures' ? phoneMessages.pausedAfterFailures
          : paused === 'time-limit' ? phoneMessages.pausedAfterHour
            : null
    if (reason) void say(channel, reason)
    return reason !== null
  }

  function prompt(channel: RemoteChannelId, message: { readonly peer: { readonly userId: string }; readonly messageId: string }, text: string, imageRefs: readonly string[]): void {
    if (refuses(channel)) return
    const number = requestNumber(channel, message.peer.userId, message.messageId)
    // 盘上记着这一条已经交出去过：平台又送了一遍，不再做。
    if (book.view().sends.some((record) => record.number === number)) return
    start({ channel, number, text, imageRefs, images: null, conversation: null })
  }

  function retry(channel: RemoteChannelId, userId: string, messageId: string): void {
    if (refuses(channel)) return
    const previous = last
    if (!previous || previous.channel !== channel) {
      void say(channel, phoneMessages.nothingToRetry)
      return
    }
    const { text, imageRefs, images, conversation } = previous
    if (previous.result === null) {
      // 没发出去，或者说不准发没发出去：编号不变，对话服务真没收到过才会开始做。
      repeatedNumbers.add(previous.number)
      start({ channel, number: previous.number, text, imageRefs, images, conversation })
      return
    }
    if (!previous.hasProgress && previous.result === 'failed') {
      start({ channel, number: repeatedRequestNumber(channel, userId, messageId), text, imageRefs, images, conversation })
      return
    }
    retryAsked = { turn: previous, at: now() }
    void say(channel, phoneMessages.retryRepeats)
  }

  function confirmRetry(channel: RemoteChannelId, userId: string, messageId: string): void {
    if (refuses(channel)) return
    const asked = retryAsked
    retryAsked = null
    if (!asked || asked.turn.channel !== channel || now() - asked.at >= retryConfirmationMs) {
      void say(channel, phoneMessages.retryExpired)
      return
    }
    const { text, imageRefs, images, conversation } = asked.turn
    start({ channel, number: repeatedRequestNumber(channel, userId, messageId), text, imageRefs, images, conversation })
  }

  // ---- 指令 ----

  async function listConversations(channel: RemoteChannelId): Promise<readonly PhoneConversation[]> {
    const own = book.view().conversations
    let others: readonly PhoneConversation[] = []
    try {
      others = await options.listComputerConversations?.(lease) ?? []
    } catch {
      await say(channel, phoneMessages.conversationsUnavailable)
    }
    const byId = new Map([...own, ...others].map((conversation) => [conversation.id, conversation]))
    listed = [...byId.values()].sort((left, right) => right.updatedAt - left.updatedAt).slice(0, listedConversations)
    return listed
  }

  async function showConversations(channel: RemoteChannelId): Promise<void> {
    const conversations = await listConversations(channel)
    if (disposed) return
    const { currentConversationId } = book.view()
    await say(channel, conversationsMessage(conversations.map(({ id, title, providerId, updatedAt }) => ({ title, providerId, updatedAt, current: id === currentConversationId }))))
  }

  async function useConversation(channel: RemoteChannelId, index: number): Promise<void> {
    if (refuses(channel)) return
    // 认的是上一次列给他看的那份，不是现在的次序：列完以后电脑上又聊了别的，「对话 2」不能换成另一个。
    const conversation = (listed ?? await listConversations(channel))[index - 1]
    if (disposed) return
    if (active) {
      await say(channel, phoneMessages.switchWhileBusy)
      return
    }
    if (!conversation) {
      await say(channel, conversationMissingMessage(index))
      return
    }
    try {
      await book.update((account) => {
        account.conversations = [...account.conversations.filter(({ id }) => id !== conversation.id), conversation]
        account.currentConversationId = conversation.id
      })
    } catch {
      await say(channel, phoneMessages.notSaved)
      return
    }
    draft = null
    await say(channel, conversationSwitchedMessage(conversation.title))
  }

  async function startConversation(channel: RemoteChannelId, providerId: HostedChatProviderId | null): Promise<void> {
    if (refuses(channel)) return
    if (providerId) {
      const chosen = await chooseProvider(providerId, () => !disposed)
      if (disposed) return
      if (!chosen.ok || !chosen.data) {
        await say(channel, providerUnavailableMessage(providerId))
        return
      }
    }
    if (active) {
      await say(channel, phoneMessages.switchWhileBusy)
      return
    }
    const projectPath = currentConversation()?.projectPath ?? draft?.projectPath ?? null
    try {
      await book.update((account) => { account.currentConversationId = null })
    } catch {
      await say(channel, phoneMessages.notSaved)
      return
    }
    draft = { providerId, projectPath }
    await say(channel, newConversationMessage(providerId))
  }

  async function showStatus(channel: RemoteChannelId): Promise<void> {
    const conversation = active?.conversation ?? currentConversation()
    const turn = active
    const state = turn ? (turn.phase === 'queued' ? 'queued' : 'running') : paused ? 'paused' : 'idle'
    await say(channel, statusMessage({
      conversation: conversation && { ...conversation, current: true },
      state,
      runningForMs: turn ? now() - turn.startedAt : 0,
      pendingApprovals: turn?.approvals?.count() ?? 0,
      waitingForAnswer: turn?.questions?.isWaiting() ?? false,
      viewOnly: preferences().viewOnly,
    }))
    if (disposed) return
    // 关了通知的，问到「状态」才把等着确认的和做完的回答给他看。
    if (turn?.channel === channel) {
      await turn.approvals?.showAll()
      await turn.questions?.show()
    }
    if (unreadAnswer?.channel === channel) {
      const { text } = unreadAnswer
      unreadAnswer = null
      await say(channel, `${phoneMessages.answerReady}\n${text}`)
    }
  }

  function resume(channel: RemoteChannelId, userId: string, messageId: string): void {
    if (preferences().viewOnly) {
      void say(channel, phoneMessages.viewOnly)
      return
    }
    const reason = paused
    paused = null
    failures = 0
    if (reason === 'time-limit' && last?.conversation) {
      start({ channel, number: requestNumber(channel, userId, messageId), text: carryOnText, imageRefs: [], images: [], conversation: last.conversation })
      return
    }
    void say(channel, phoneMessages.resumed)
  }

  async function answerApproval(channel: RemoteChannelId, command: Extract<PhoneCommand, { kind: 'approval' }>, nonce?: string | null): Promise<void> {
    const approvals = active?.channel === channel ? active.approvals : null
    if (command.approvalId === null) {
      await say(channel, phoneMessages.approvalNeedsNumber)
      return
    }
    if (approvals) return approvals.answer(command.approvalId, command.decision, nonce)
    await say(channel, nonce === undefined ? unknownApprovalMessage(command.approvalId) : phoneMessages.staleCard)
  }

  function receiveText(channel: RemoteChannelId, message: Extract<RemoteInbound, { kind: 'text' }>): void {
    const command = parsePhoneCommand(message.text)
    const { userId } = message.peer
    const { messageId } = message
    const questions = active?.channel === channel ? active.questions : null
    switch (command.kind) {
      case 'help':
        return void say(channel, helpMessage(options.textOptions().platform))
      case 'status':
        return void showStatus(channel)
      case 'stop':
        return void stopFromPhone(channel)
      case 'close':
        return options.onCloseRequested()
      case 'conversations':
        return void showConversations(channel)
      case 'use-conversation':
        return void useConversation(channel, command.index)
      case 'new-conversation':
        return void startConversation(channel, command.providerId)
      case 'retry':
        return retry(channel, userId, messageId)
      case 'confirm-retry':
        return confirmRetry(channel, userId, messageId)
      case 'approval':
        // 没有等着确认的时候，「同意」就是要跟 AI 说的一句话。
        if (command.approvalId !== null || (active?.approvals?.count() ?? 0) > 0) return void answerApproval(channel, command)
        break
      case 'resume':
        if (paused && !active) return resume(channel, userId, messageId)
        break
      case 'prompt':
        break
    }
    const text = message.text.trim()
    if (questions?.takesAnswer()) return void questions.answer(text)
    if (text) prompt(channel, message, text, [])
  }

  function receiveImages(channel: RemoteChannelId, message: Extract<RemoteInbound, { kind: 'image' }>): void {
    const text = message.text?.trim()
    if (text) return prompt(channel, message, text, message.images)
    if (refuses(channel)) return
    const work = (fetching.get(channel) ?? Promise.resolve()).then(async () => {
      const images = await loadImages(channel, message.images)
      if (disposed) return
      if (typeof images === 'string') {
        await say(channel, images)
        return
      }
      const before = held.get(channel)
      const kept = before && now() - before.at < heldImagesLifetimeMs ? before.images : []
      held.set(channel, { images: [...kept, ...images].slice(0, remoteImagesPerPrompt), at: now() })
      if (kept.length + images.length > remoteImagesPerPrompt) await say(channel, phoneMessages.tooManyImages)
      // 图片和说明分两条连着发时，说明已经在等了，不用再催。
      else if (!active) await say(channel, phoneMessages.needsText)
    }).finally(() => {
      if (fetching.get(channel) === work) fetching.delete(channel)
    })
    fetching.set(channel, work)
  }

  return {
    receive(channel, message) {
      if (disposed) return
      switch (message.kind) {
        case 'text':
          return receiveText(channel, message)
        case 'image':
          return receiveImages(channel, message)
        case 'unsupported':
          return void say(channel, phoneMessages.unsupported)
        case 'approval':
          return void answerApproval(channel, { kind: 'approval', decision: message.decision, approvalId: message.approvalId }, message.nonce)
        case 'stop':
          if (message.nonce !== null && active?.progress?.stopNonce === message.nonce) return void stopFromPhone(channel)
          return void say(channel, phoneMessages.staleCard)
      }
    },
    renewLease(next) {
      lease = next
    },
    phoneChanged(channel) {
      held.delete(channel)
      retryAsked = null
      if (active?.channel === channel) active.approvals?.reissue()
    },
    async channelClosed(channel) {
      held.delete(channel)
      // 说不准的那几条，关了遥控以后才跑起来的也要停。
      for (const turn of uncertain.values()) if (turn.channel === channel) turn.stopping = 'closing'
      if (active?.channel === channel) await closeTurn(active)
      await closingCards
    },
    activeTaskId: (channel) => active?.channel === channel ? active.taskId : undefined,
    runningCount: () => (active ? 1 : 0),
    async dispose() {
      const turn = active
      disposed = true
      unsubscribe()
      if (turn) await closeTurn(turn)
      await closingCards
      for (const finish of [...pauses]) finish()
    },
  }
}
