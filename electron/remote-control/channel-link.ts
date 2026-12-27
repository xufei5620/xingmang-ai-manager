import type {
  RemoteApprovalOutcome, RemoteChannelAdapter, RemoteChannelId, RemoteChannelLogDetail, RemoteChannelLogLevel,
  RemoteChannelStatus, RemoteImageFetchResult, RemoteInbound, RemoteOutboundApproval, RemotePeer, RemoteProgressCard,
} from '../codex-remote-channel'
import { generatePairingCode, isStaleInbound, isStaleOnlyByClock, sentWhileOpen } from '../codex-remote-service'
import type { CodexRemoteBoundPeer } from '../codex-remote-store'
import { normalizePairingAttempt, splitRemoteText, staleMessageNotice } from '../codex-remote-text'
import type { RemoteControlChannelSnapshot, RemoteControlChannelState } from '../ui-bridge/core/remote-control-contract'
import type { ChannelVault } from './channel-vault'
import { pairedMessage, phoneMessages } from './messages'

export const pairingLifetimeMs = 10 * 60_000
export const maximumPairingFailures = 20
/** 一次回答最多拆成几条发，免得一个很长的回答刷屏。 */
const maximumReplyChunks = 5
/** 道别最多等这么久：换账号、退出软件都在等它。 */
export const farewellTimeoutMs = 1500
const seenLimit = 512
const staleNoticeGapMs = 60_000

export type SetTimer = (callback: () => void, delayMs: number) => () => void

export interface ChannelLinkOptions {
  readonly channel: RemoteChannelId
  createAdapter(): RemoteChannelAdapter
  readonly vault: ChannelVault
  readonly platform: NodeJS.Platform
  readonly now: () => number
  readonly setTimer: SetTimer
  randomInt(maximumExclusive: number): number
  /** 发出去的每一段字都先过它：遮住密钥和完整位置。 */
  toPhoneText(text: string): string
  log(level: RemoteChannelLogLevel, event: string, detail?: RemoteChannelLogDetail): void
  onChanged(): void
  /** 绑定的人在一对一私聊里发来的、没过期、没见过的。 */
  onMessage(message: RemoteInbound): void
  /** 换了一部手机绑上，旧的马上失效。 */
  onRebound(): void
  /** 绑上了一个人，已经存好。 */
  onBound(userId: string): void
}

interface Pairing {
  readonly code: string
  readonly expiresAt: number
  failures: number
}

/** 一个渠道的一条连接：开、关、配对、认人、去重、收发。让 AI 做什么不归它管。 */
export interface ChannelLink {
  readonly id: RemoteChannelId
  /** 从盘上读绑定的人和有没有凭据；读不出来抛错。 */
  load(): Promise<void>
  view(): RemoteControlChannelSnapshot
  boundUserId(): string | null
  hasCredential(): boolean
  isOpen(): boolean
  /** 连着或者正在自己重连；停在要重新登录、要客户点重新连接上的不算。 */
  isWorking(): boolean
  /**
   * 要先等上一条连接收完尾；那时已经不想开了（换了账号、又关了）就不开。
   * `greeting` 等连上了再发一次。
   */
  open(isWanted: () => boolean, greeting?: string): Promise<void>
  /** 这一刻起不再收，等着发的也不发了；还能用 `close` 的道别和更新卡片收尾。 */
  stopReceiving(): void
  close(farewell?: string): Promise<void>
  /** 电脑刚从睡眠醒来：睡着时错过的不补做。 */
  ignoreEarlierMessages(): void
  startPairing(): void
  cancelPairing(): void
  /** 扫码时已经在电脑上输过手机上那串数字，直接认扫码的人。 */
  bindVerifiedPerson(userId: string): Promise<boolean>
  say(text: string): Promise<boolean>
  maximumTextLength(): number
  /**
   * 发一条要客户点头的：有按钮的发卡片，没有的发整段文字。没发出去交回 null：客户没看到的就不能算他同意过。
   * `handle` 是之后改卡片用的，改不了的渠道是 null。
   */
  sendApproval(message: RemoteOutboundApproval): Promise<{ readonly handle: string | null } | null>
  /** 交回有没有改成。 */
  updateApproval(handle: string, message: RemoteOutboundApproval, outcome: RemoteApprovalOutcome): Promise<boolean>
  hasButtons(): boolean
  showsProgressCard(): boolean
  sendProgress(card: RemoteProgressCard): Promise<string | null>
  updateProgress(handle: string, card: RemoteProgressCard): Promise<boolean>
  fetchImage(ref: string, maximumBytes: number): Promise<RemoteImageFetchResult>
}

interface Session {
  readonly adapter: RemoteChannelAdapter
  readonly openedAt: number
  /** 比它早的都算旧消息；电脑睡醒以后从醒来那一刻算。 */
  startedAt: number
  receiving: boolean
  everConnected: boolean
  status: RemoteChannelStatus
  replyContext: string | undefined
  greeting: string | null
}

function describeState(session: Session | null, hasCredential: boolean, bound: boolean): RemoteControlChannelState {
  if (!hasCredential) return 'not-connected'
  if (!session?.receiving) return 'off'
  switch (session.status.state) {
    case 'connected':
      return bound ? 'connected' : 'pairing'
    case 'needs-login':
      return 'needs-login'
    case 'error':
      return session.status.halted ? 'failed' : 'reconnecting'
    case 'connecting':
    case 'stopped':
      return session.everConnected ? 'reconnecting' : 'connecting'
  }
}

export function createChannelLink(options: ChannelLinkOptions): ChannelLink {
  const { channel, vault, now, log } = options
  let credentialPresent = false
  let boundPeer: CodexRemoteBoundPeer | null = null
  let session: Session | null = null
  let pairing: Pairing | null = null
  let pairingLocked = false
  let closing: Promise<void> = Promise.resolve()
  let sending: Promise<unknown> = Promise.resolve()
  let lastStaleNoticeAt = Number.NEGATIVE_INFINITY
  const seen = new Set<string>()

  function report(event: string, error: unknown): void {
    // 平台的报错里可能带着消息和令牌，只记是哪一类错。
    log('warn', event, { channel, ...(error instanceof Error ? { name: error.name } : {}) })
  }

  function peerOf(person: CodexRemoteBoundPeer): RemotePeer {
    return { channel, userId: person.userId }
  }

  function issueCode(): void {
    pairing = { code: generatePairingCode(options.randomInt), expiresAt: now() + pairingLifetimeMs, failures: 0 }
    pairingLocked = false
  }

  function currentPairing(): Pairing | null {
    if (pairing && now() >= pairing.expiresAt) pairing = null
    return pairing
  }

  function waitBriefly(work: Promise<unknown>): Promise<void> {
    return new Promise((resolve) => {
      const cancel = options.setTimer(resolve, farewellTimeoutMs)
      function finish(): void {
        cancel()
        resolve()
      }
      work.then(finish, finish)
    })
  }

  async function deliver(target: Session, person: CodexRemoteBoundPeer, text: string, replyContext: string | undefined): Promise<boolean> {
    const chunks = splitRemoteText(options.toPhoneText(text), target.adapter.capabilities.maxTextLength, maximumReplyChunks)
    try {
      for (const chunk of chunks) await target.adapter.send(peerOf(person), { kind: 'text', text: chunk }, replyContext)
      return true
    } catch (error) {
      report('remote.send-failed', error)
      return false
    }
  }

  /** 一条接一条发，长回答不会跟后面的提示混在一起。 */
  function inOrder<T>(work: () => Promise<T>): Promise<T> {
    const next = sending.then(work, work)
    sending = next.catch(() => undefined)
    return next
  }

  function say(text: string): Promise<boolean> {
    const target = session
    const person = boundPeer
    if (!target || !person) return Promise.resolve(false)
    const { replyContext } = target
    return inOrder(() => deliver(target, person, text, replyContext))
  }

  async function bind(person: CodexRemoteBoundPeer, isCurrent: () => boolean, replyContext?: string): Promise<boolean> {
    const previous = boundPeer
    try {
      await vault.update(channel, (record) => {
        // 存之前再看一眼：等着存的时候关了遥控、换了账号，这个人就不能再绑上。
        if (!isCurrent()) throw new Error('绑定已取消')
        record.boundPeer = person
      })
    } catch (error) {
      report('remote.bind-failed', error)
      return false
    }
    const target = session
    const changedPhone = previous !== null && previous.userId !== person.userId
    if (target && changedPhone) {
      const { replyContext: before } = target
      void inOrder(() => deliver(target, previous, phoneMessages.replaced, before))
    }
    boundPeer = person
    if (target) target.replyContext = replyContext
    pairing = null
    pairingLocked = false
    log('info', 'remote.paired', { channel })
    void say(pairedMessage(options.platform))
    options.onBound(person.userId)
    if (changedPhone) options.onRebound()
    options.onChanged()
    return true
  }

  /** 是不是在对配对码。对上、对错都不当成要跟 AI 说的话；绑定的人发来的错码除外，那可能就是一句话。 */
  async function tryPairing(target: Session, message: RemoteInbound): Promise<boolean> {
    const current = currentPairing()
    if (!current || message.kind !== 'text') return false
    const attempt = normalizePairingAttempt(message.text)
    if (!attempt) return false
    if (attempt !== current.code) {
      if (message.peer.userId === boundPeer?.userId) return false
      current.failures += 1
      if (current.failures >= maximumPairingFailures) {
        pairing = null
        pairingLocked = true
        log('warn', 'remote.pairing-locked', { channel })
        options.onChanged()
      }
      return true
    }
    // 先收起来再去存：两个人同时发来同一个码，只有先到的那个算数。
    pairing = null
    const displayName = message.peer.displayName?.trim().slice(0, 64)
    const person: CodexRemoteBoundPeer = { userId: message.peer.userId, boundAt: now(), ...(displayName ? { displayName } : {}) }
    seen.add(message.messageId)
    const isCurrent = () => session === target && target.receiving
    if (await bind(person, isCurrent, message.replyContext)) {
      void vault.rememberMessage(channel, message.messageId).catch((error: unknown) => report('remote.remember-failed', error))
    } else if (isCurrent() && !pairing) {
      pairing = current
      options.onChanged()
    }
    return true
  }

  function noticeStale(target: Session, sentAt: number, clockAheadMs: number | undefined): void {
    // 积下一堆旧消息时只回一次。
    if (now() - lastStaleNoticeAt < staleNoticeGapMs) return
    lastStaleNoticeAt = now()
    if (isStaleOnlyByClock(sentAt, target.startedAt, now(), clockAheadMs)) void say(phoneMessages.clockAhead)
    else if (sentWhileOpen(sentAt, target.openedAt)) void say(staleMessageNotice(Math.max(1, Math.round((now() - sentAt) / 60_000))))
    else void say(phoneMessages.sentBeforeOpening)
  }

  async function receive(target: Session, message: RemoteInbound): Promise<void> {
    if (session !== target || !target.receiving) return
    // 群里的、别人的，不处理也不回话，也不记日志里是谁。
    if (!message.direct) return
    const isOld = message.sentAt !== undefined && isStaleInbound(message.sentAt, target.startedAt, now())
    if (!isOld && await tryPairing(target, message)) return
    if (session !== target || !target.receiving) return
    if (!boundPeer || message.peer.userId !== boundPeer.userId) return
    if (message.replyContext !== undefined) target.replyContext = message.replyContext
    if ('messageId' in message) {
      if (seen.has(message.messageId)) return
      seen.add(message.messageId)
      for (const id of seen) {
        if (seen.size <= seenLimit) break
        seen.delete(id)
      }
      void vault.rememberMessage(channel, message.messageId).catch((error: unknown) => report('remote.remember-failed', error))
    }
    if (isOld && message.sentAt !== undefined) {
      noticeStale(target, message.sentAt, message.clockAheadMs)
      return
    }
    options.onMessage(message)
  }

  function start(opened: Session): void {
    // 连上要好几秒，不让界面等着；连没连上走 onStatus。
    opened.adapter.start({
      onInbound(message) {
        void receive(opened, message).catch((error: unknown) => report('remote.receive-failed', error))
      },
      onStatus(status) {
        if (session !== opened) return
        const before = opened.status.state
        opened.status = status
        if (status.state === 'connected') opened.everConnected = true
        if (before !== status.state) log('info', 'remote.status', { channel, state: status.state })
        const { greeting } = opened
        if (status.state === 'connected' && greeting && opened.receiving) {
          opened.greeting = null
          void say(greeting)
        }
        options.onChanged()
      },
    }).catch((error: unknown) => {
      report('remote.start-failed', error)
      if (session !== opened) return
      opened.status = { state: 'error', halted: true }
      options.onChanged()
    })
  }

  function stopReceiving(): void {
    if (!session?.receiving) return
    session.receiving = false
    pairing = null
    pairingLocked = false
    session.adapter.cancelPendingSends?.()
    options.onChanged()
  }

  /** 改一张已经发出去的卡片；连接已经关了、改不成都交回 false。 */
  async function amend(event: string, work: (adapter: RemoteChannelAdapter) => Promise<void> | undefined): Promise<boolean> {
    try {
      const working = session ? work(session.adapter) : undefined
      if (!working) return false
      await working
      return true
    } catch (error) {
      report(event, error)
      return false
    }
  }

  return {
    id: channel,
    async load() {
      const [record, credential] = await Promise.all([vault.read(channel), vault.readCredential(channel)])
      boundPeer = record.boundPeer
      credentialPresent = credential !== null
      for (const id of record.recentMessageIds) seen.add(id)
    },
    view() {
      const state = describeState(session, credentialPresent, boundPeer !== null)
      const code = state === 'pairing' || state === 'connected' ? currentPairing() : null
      return {
        channel,
        state,
        customerMessage: state === 'needs-login' || state === 'failed' ? session?.status.message ?? null : null,
        boundPerson: boundPeer
          ? { displayName: boundPeer.displayName ?? null, idTail: boundPeer.userId.slice(-4), boundAt: new Date(boundPeer.boundAt).toISOString() }
          : null,
        pairing: code ? { code: code.code, expiresAt: new Date(code.expiresAt).toISOString() } : null,
        pairingLocked,
      }
    },
    boundUserId: () => boundPeer?.userId ?? null,
    hasCredential: () => credentialPresent,
    isOpen: () => session?.receiving ?? false,
    isWorking: () => Boolean(session?.receiving && session.status.state !== 'needs-login' && !session.status.halted),
    async open(isWanted, greeting) {
      await closing
      if (session || !isWanted()) return
      const opened: Session = {
        adapter: options.createAdapter(), openedAt: now(), startedAt: now(), receiving: true, everConnected: false, status: { state: 'connecting' }, replyContext: undefined,
        greeting: greeting ?? null,
      }
      session = opened
      lastStaleNoticeAt = Number.NEGATIVE_INFINITY
      if (!boundPeer) issueCode()
      options.onChanged()
      start(opened)
    },
    stopReceiving,
    close(farewell) {
      const ending = session
      if (!ending) return closing
      stopReceiving()
      const person = boundPeer
      const connected = ending.status.state === 'connected'
      const { replyContext } = ending
      session = null
      const earlier = sending
      closing = (async () => {
        // 前面交出去的几条连同道别一起最多等这么久，不让断网的渠道拖住换账号。
        await waitBriefly(earlier.then(async () => {
          if (farewell && person && connected) await deliver(ending, person, farewell, replyContext)
        }))
        await ending.adapter.stop().catch((error: unknown) => report('remote.stop-failed', error))
      })()
      options.onChanged()
      return closing
    },
    ignoreEarlierMessages() {
      // 判断旧消息时往前宽限了 1 分钟，这里补回来。
      if (session) session.startedAt = now() + staleNoticeGapMs
    },
    startPairing() {
      issueCode()
      options.onChanged()
    },
    cancelPairing() {
      pairing = null
      pairingLocked = false
      options.onChanged()
    },
    bindVerifiedPerson: (userId) => bind({ userId, boundAt: now() }, () => true),
    say,
    maximumTextLength: () => session?.adapter.capabilities.maxTextLength ?? 1000,
    async sendApproval(message) {
      const target = session
      const person = boundPeer
      if (!target || !person) return null
      return inOrder(async () => {
        try {
          if (target.adapter.sendApproval && target.adapter.updateApproval) {
            return { handle: await target.adapter.sendApproval(peerOf(person), message) }
          }
          await target.adapter.send(peerOf(person), message, target.replyContext)
          return { handle: null }
        } catch (error) {
          report('remote.approval-send-failed', error)
          return null
        }
      })
    },
    updateApproval: (handle, message, outcome) => amend('remote.approval-update-failed', (adapter) => adapter.updateApproval?.(handle, message, outcome)),
    hasButtons: () => session?.adapter.capabilities.approvalButtons ?? false,
    showsProgressCard: () => Boolean(session?.adapter.sendProgress && session.adapter.updateProgress),
    async sendProgress(card) {
      const target = session
      if (!target?.adapter.sendProgress || !boundPeer) return null
      return target.adapter.sendProgress(peerOf(boundPeer), card).catch((error: unknown) => {
        report('remote.progress-failed', error)
        return null
      })
    },
    updateProgress: (handle, card) => amend('remote.progress-failed', (adapter) => adapter.updateProgress?.(handle, card)),
    async fetchImage(ref, maximumBytes) {
      const adapter = session?.adapter
      if (!adapter?.fetchImage) return { ok: false, reason: 'failed' }
      return adapter.fetchImage(ref, maximumBytes).catch((): RemoteImageFetchResult => ({ ok: false, reason: 'failed' }))
    },
  }
}
