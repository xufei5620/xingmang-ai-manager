import type { RemoteApprovalOutcome, RemoteChannelLogDetail, RemoteChannelLogLevel, RemoteOutboundApproval } from '../codex-remote-channel'
import { describeApproval, type ApprovalView } from './approval-text'
import type { ChannelLink, SetTimer } from './channel-link'
import type { RemoteDecision } from './commands'
import type { HostedApprovalRequest, HostedChatProviderId, HostedChatResult, HostedChatWriteTarget } from './hosted-chat-port'
import {
  approvalAcceptedMessage, approvalAlreadyHandledMessage, approvalDeclinedMessage, approvalExpiredMessage, approvalExpiringMessage,
  approvalHandledElsewhereMessage, approvalOnlyDeclinableMessage, phoneMessages, unknownApprovalMessage,
} from './messages'
import type { PhoneTextOptions } from './phone-text'

export const approvalLifetimeMs = 10 * 60_000
export const approvalReminderMs = 7 * 60_000
const rememberedNumbers = 50

export interface ApprovalDeskOptions {
  readonly link: Pick<ChannelLink, 'say' | 'sendApproval' | 'updateApproval' | 'updateProgress' | 'maximumTextLength' | 'hasButtons'>
  readonly provider: HostedChatProviderId
  respond(requestId: string, decision: 'allow-once' | 'deny'): Promise<HostedChatResult<unknown>>
  /** 跟经典界面接着数，写盘记下。 */
  takeNumber(): Promise<number>
  createNonce(): string
  textOptions(): PhoneTextOptions
  /** 「需要确认时通知我」。关着时不主动发，手机上发「状态」才看得到。 */
  notifies(): boolean
  isViewOnly(): boolean
  readonly now: () => number
  readonly setTimer: SetTimer
  log(level: RemoteChannelLogLevel, event: string, detail?: RemoteChannelLogDetail): void
  onChanged(): void
}

interface Pending {
  readonly requestId: string
  readonly nonce: string
  readonly expiresAt: number
  readonly request: HostedApprovalRequest
  readonly writeTargets: readonly HostedChatWriteTarget[] | null
  approvalId: string | null
  view: ApprovalView | null
  /** 整段内容真的发到手机上了。没发到的，手机上回「同意」不算数。 */
  shown: boolean
  showing: boolean
  card: { readonly handle: string; readonly message: RemoteOutboundApproval } | null
  phase: 'open' | 'answering' | 'closed'
  /** 正在交手机的回答时，对话服务说这一条已经没了。 */
  goneMeanwhile: boolean
  readonly timers: Array<() => void>
}

/** 一轮里等客户点头的那几条：编号、发卡片、收回答、到点自动拒绝。只管手机发起的这一轮。 */
export interface ApprovalDesk {
  open(request: HostedApprovalRequest, writeTargets: readonly HostedChatWriteTarget[] | null): void
  /** 对话服务说这条已经不在等了。不是我们答的就是在电脑上处理的。交回是不是这里管的。 */
  requestClosed(requestId: string): boolean
  /** 按钮点的带着 `nonce`，打字回的没有。 */
  answer(approvalId: string, decision: RemoteDecision, nonce?: string | null): Promise<void>
  count(): number
  /** 「状态」问到时，把没发过的补发出来。 */
  showAll(): Promise<void>
  /** 换了一部手机：旧卡片全部作废，重新编号发到新手机上。 */
  reissue(): void
  /** 这一轮停了、换账号了：不再等，手机上的卡片变成作废。 */
  void(): Promise<void>
}

type Ending = RemoteApprovalOutcome | 'elsewhere' | 'void'

export function createApprovalDesk(options: ApprovalDeskOptions): ApprovalDesk {
  const { link } = options
  const pending: Pending[] = []
  const handled = new Set<string>()

  function remove(entry: Pending): void {
    entry.phase = 'closed'
    for (const cancel of entry.timers.splice(0)) cancel()
    const index = pending.indexOf(entry)
    if (index >= 0) pending.splice(index, 1)
    if (entry.approvalId) {
      handled.add(entry.approvalId)
      for (const id of handled) {
        if (handled.size <= rememberedNumbers) break
        handled.delete(id)
      }
    }
    options.onChanged()
  }

  async function updateCard(card: Pending['card'], ending: Ending): Promise<void> {
    if (!card) return
    if (ending !== 'elsewhere' && ending !== 'void') return link.updateApproval(card.handle, card.message, ending)
    // 审批卡只有同意、拒绝、超时三种样子，借进度卡把它换成一句话、去掉按钮：说成同意或拒绝都可能不对。
    const id = card.message.request.approvalId
    return link.updateProgress(card.handle, {
      state: ending === 'elsewhere' ? 'done' : 'stopped',
      steps: [{ text: ending === 'elsewhere' ? approvalHandledElsewhereMessage(id) : `第 ${id} 条已作废。`, status: 'completed' }],
    })
  }

  async function close(entry: Pending, ending: Ending): Promise<void> {
    remove(entry)
    await updateCard(entry.card, ending)
  }

  async function show(entry: Pending): Promise<void> {
    if (entry.shown || entry.showing || !entry.view || !entry.approvalId) return
    entry.showing = true
    const { view } = entry
    let card: Pending['card'] = null
    if (view.allowable) {
      const message: RemoteOutboundApproval = {
        kind: 'approval',
        request: { approvalId: entry.approvalId, nonce: entry.nonce, kind: view.kind, summary: '' },
        text: link.hasButtons() ? view.body : view.text,
      }
      const sent = await link.sendApproval(message)
      entry.shown = sent !== null
      if (sent?.handle) card = { handle: sent.handle, message }
    } else {
      // 不能同意的不发卡片：卡片上一定有「同意」。
      entry.shown = await link.say(view.text)
    }
    entry.showing = false
    entry.card = card
    // 发卡片那一下已经在电脑上处理了，卡片补成处理过的样子。
    if (entry.phase === 'closed') await updateCard(card, 'elsewhere')
  }

  async function prepare(entry: Pending): Promise<void> {
    const approvalId = String(await options.takeNumber())
    if (entry.phase === 'closed') return
    entry.approvalId = approvalId
    entry.view = describeApproval({
      approval: entry.request.approval,
      writeTargets: entry.writeTargets,
      approvalId,
      provider: options.provider,
      maxLength: link.maximumTextLength(),
      options: options.textOptions(),
    })
    if (options.notifies()) await show(entry)
  }

  async function respond(entry: Pending, decision: 'allow-once' | 'deny'): Promise<'done' | 'gone' | 'failed'> {
    entry.phase = 'answering'
    entry.goneMeanwhile = false
    const result = await options.respond(entry.requestId, decision).catch(() => null)
    if (result?.ok) return 'done'
    if (entry.goneMeanwhile || (result && result.error.code === 'INTERACTIVE_REQUEST_EXPIRED')) return 'gone'
    return 'failed'
  }

  /** 有人在电脑上先答了，或者这一轮已经停了、作废了，都不再往手机上说第二句。 */
  function isGone(entry: Pending): boolean {
    return entry.phase === 'closed'
  }

  async function settleElsewhere(entry: Pending): Promise<void> {
    const { approvalId, shown } = entry
    await close(entry, 'elsewhere')
    if (approvalId && shown) await link.say(approvalHandledElsewhereMessage(approvalId))
  }

  async function expire(entry: Pending): Promise<void> {
    if (entry.phase !== 'open') return
    const result = await respond(entry, 'deny')
    if (isGone(entry)) return
    if (result === 'gone') return settleElsewhere(entry)
    // 没交成也不能再等着：手机上已经过期，电脑上仍看得到，这一轮满 1 小时会停。
    const { approvalId, shown } = entry
    await close(entry, 'expired')
    if (approvalId && shown) await link.say(result === 'done' ? approvalExpiredMessage(approvalId) : phoneMessages.approvalNotApplied)
  }

  function remind(entry: Pending): void {
    if (entry.phase !== 'open' || !entry.approvalId || !entry.shown || !options.notifies()) return
    void link.say(approvalExpiringMessage(entry.approvalId, entry.view?.allowable ?? false))
  }

  function add(request: HostedApprovalRequest, writeTargets: readonly HostedChatWriteTarget[] | null, expiresAt: number): void {
    const entry: Pending = {
      requestId: request.requestId, nonce: options.createNonce(), expiresAt, request, writeTargets,
      approvalId: null, view: null, shown: false, showing: false, card: null, phase: 'open', goneMeanwhile: false, timers: [],
    }
    pending.push(entry)
    const remaining = Math.max(0, expiresAt - options.now())
    entry.timers.push(options.setTimer(() => void expire(entry), remaining))
    const untilReminder = remaining - (approvalLifetimeMs - approvalReminderMs)
    if (untilReminder > 0) entry.timers.push(options.setTimer(() => remind(entry), untilReminder))
    options.onChanged()
    void prepare(entry).catch(() => options.log('warn', 'remote.approval-show-failed'))
  }

  return {
    open: (request, writeTargets) => add(request, writeTargets, options.now() + approvalLifetimeMs),
    requestClosed(requestId) {
      const entry = pending.find((candidate) => candidate.requestId === requestId)
      if (!entry) return false
      if (entry.phase === 'answering') entry.goneMeanwhile = true
      else void settleElsewhere(entry)
      return true
    },
    async answer(approvalId, decision, nonce) {
      const fromCard = nonce !== undefined
      const entry = pending.find((candidate) => candidate.approvalId === approvalId)
      if (!entry || (fromCard && nonce !== entry.nonce)) {
        await link.say(fromCard ? phoneMessages.staleCard : handled.has(approvalId) ? approvalAlreadyHandledMessage(approvalId) : unknownApprovalMessage(approvalId))
        return
      }
      if (entry.phase !== 'open') {
        await link.say(approvalAlreadyHandledMessage(approvalId))
        return
      }
      // 定时器可能因为电脑睡着而晚到，过了点就不能再同意。
      if (options.now() >= entry.expiresAt) return expire(entry)
      if (decision === 'accept') {
        const refusal = options.isViewOnly() ? phoneMessages.viewOnlyApproval
          : !entry.shown ? unknownApprovalMessage(approvalId)
            : !entry.view?.allowable ? approvalOnlyDeclinableMessage(approvalId)
              : null
        if (refusal) {
          await link.say(refusal)
          return
        }
      }
      const result = await respond(entry, decision === 'accept' ? 'allow-once' : 'deny')
      if (isGone(entry)) return
      if (result === 'gone') return settleElsewhere(entry)
      if (result === 'failed') {
        entry.phase = 'open'
        // 到点的那一下正好在交回答，定时器已经用掉了，这里补上。
        if (options.now() >= entry.expiresAt) return expire(entry)
        await link.say(phoneMessages.approvalNotApplied)
        return
      }
      await close(entry, decision === 'accept' ? 'accepted' : 'declined')
      await link.say(decision === 'accept' ? approvalAcceptedMessage(approvalId) : approvalDeclinedMessage(approvalId))
    },
    count: () => pending.length,
    async showAll() {
      for (const entry of [...pending]) await show(entry)
    },
    reissue() {
      for (const entry of [...pending]) {
        if (entry.phase !== 'open') continue
        void close(entry, 'void')
        add(entry.request, entry.writeTargets, entry.expiresAt)
      }
    },
    async void() {
      const cards = pending.map(({ card }) => card)
      for (const entry of [...pending]) remove(entry)
      await Promise.all(cards.map((card) => updateCard(card, 'void')))
    },
  }
}
