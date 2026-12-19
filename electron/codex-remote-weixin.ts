import type {
  RemoteChannelAdapter,
  RemoteChannelDependencies,
  RemoteChannelHandlers,
  RemoteChannelStatus,
  RemoteImageFetchResult,
  RemoteInbound,
  RemoteOutbound,
  RemotePeer,
} from './codex-remote-channel'
import { RemoteHttpError } from './codex-remote-http'
import {
  WeixinIlinkError,
  downloadWeixinImage,
  fetchWeixinUpdates,
  isWeixinUserMessage,
  notifyWeixinLifecycle,
  sendWeixinText,
  weixinTextLimit,
  type WeixinIlinkContext,
  type WeixinImageRef,
  type WeixinInboundMessage,
} from './codex-remote-weixin-api'
import { decodeWeixinCredential, type WeixinCredential } from './codex-remote-weixin-credential'

// 微信渠道：长轮询收消息、发文字。配对、审批、脱敏、陈旧消息都在底座做（codex-remote-channel.ts
// 开头那段）；这里只多守一条：只交回扫码登录的那个微信用户发来的消息，也只往他那里发。

const initialBackoffMs = 2_000
const maximumBackoffMs = 60_000
const sendRetryDelayMs = 1_000
const recentIdLimit = 512
const defaultLongPollMs = 35_000
// 连着这么多次本机等到超时都没回音，就当连不上（M10）。一次可能只是哪一下慢了，两次就是一分半钟没有任何回应。
const timeoutsBeforeError = 2

export interface WeixinChannelOptions {
  botAgent: string
  /** 测试里换成立即返回的。 */
  sleep?: (milliseconds: number, signal: AbortSignal) => Promise<void>
}

function abortableSleep(milliseconds: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve()
      return
    }
    const timer = setTimeout(done, milliseconds)
    timer.unref?.()
    function done(): void {
      clearTimeout(timer)
      signal.removeEventListener('abort', done)
      resolve()
    }
    signal.addEventListener('abort', done, { once: true })
  })
}

export function nextWeixinBackoffMs(current: number): number {
  return Math.min(maximumBackoffMs, current <= 0 ? initialBackoffMs : current * 2)
}

/**
 * 把一条 iLink 消息换成交给底座的样子；不该交的返回 null。机器人自己发出去的那条也会从长轮询
 * 里回来，只留用户发的。
 */
export function toWeixinRemoteInbound(message: WeixinInboundMessage, ownerUserId: string | null): RemoteInbound | null {
  if (!isWeixinUserMessage(message)) return null
  if (ownerUserId && message.fromUserId !== ownerUserId) return null
  const base = {
    peer: { channel: 'weixin' as const, userId: message.fromUserId },
    direct: message.groupId === null,
    ...(message.contextToken ? { replyContext: message.contextToken } : {}),
    ...(message.createdAt !== null && message.createdAt > 0 ? { sentAt: message.createdAt } : {}),
  }
  const text = message.text !== null && message.text.trim() ? message.text : null
  if (message.images.length > 0) {
    return { ...base, kind: 'image', messageId: message.messageId, images: message.images.map(encodeWeixinImageRef), ...(text !== null ? { text } : {}) }
  }
  if (text !== null) return { ...base, kind: 'text', messageId: message.messageId, text }
  if (message.hasMedia) return { ...base, kind: 'unsupported', messageId: message.messageId }
  return null
}

/** 交给底座的取图句柄（YF-14）：底座原样交还 fetchImage，这里再解开、再核一遍。 */
export function encodeWeixinImageRef(ref: WeixinImageRef): string {
  return JSON.stringify({ q: ref.encryptQueryParam, k: ref.aesKeyHex })
}

function decodeWeixinImageRef(value: string): WeixinImageRef | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(value)
  } catch {
    return null
  }
  if (typeof parsed !== 'object' || parsed === null) return null
  const { q, k } = parsed as { q?: unknown; k?: unknown }
  if (typeof q !== 'string' || (k !== null && (typeof k !== 'string' || !/^[0-9a-f]{32}$/.test(k)))) return null
  return { encryptQueryParam: q, aesKeyHex: k }
}

function isTransientSendFailure(error: unknown): boolean {
  if (error instanceof RemoteHttpError) return error.reason === 'network' || error.reason === 'timeout'
  if (error instanceof WeixinIlinkError) {
    return error.reason === 'rejected' && error.code !== undefined && (error.code === -1 || error.code >= 500)
  }
  return false
}

function failureReason(error: unknown): string {
  if (error instanceof WeixinIlinkError || error instanceof RemoteHttpError) return error.reason
  return 'unknown'
}

// 收消息失败后都会自己重试，界面上只说批过的那一句（微信-界面文字.md 第 20 条），原因进日志。
const pollRetryMessage = '无法连接微信，正在重试'

export function createWeixinRemoteChannel(dependencies: RemoteChannelDependencies, options: WeixinChannelOptions): RemoteChannelAdapter {
  const sleep = options.sleep ?? abortableSleep
  let controller: AbortController | null = null
  let loop: Promise<void> | null = null
  let credential: WeixinCredential | null = null
  let handlers: RemoteChannelHandlers | null = null
  // 关遥控时换一个（M14）：等着重发的那一下当场醒来，醒来发现换过了就不再发。
  let pendingSends = new AbortController()
  let lastStatus: RemoteChannelStatus | null = null
  const recentIds: string[] = []
  const recentIdSet = new Set<string>()

  function context(signal: AbortSignal, origin: string): WeixinIlinkContext {
    return { fetch: dependencies.fetch, origin, botAgent: options.botAgent, signal }
  }

  function report(status: RemoteChannelStatus): void {
    if (lastStatus && lastStatus.state === status.state && lastStatus.message === status.message) return
    lastStatus = status
    handlers?.onStatus(status)
  }

  function remember(messageId: string): boolean {
    if (recentIdSet.has(messageId)) return false
    recentIdSet.add(messageId)
    recentIds.push(messageId)
    while (recentIds.length > recentIdLimit) {
      const dropped = recentIds.shift()
      if (dropped !== undefined) recentIdSet.delete(dropped)
    }
    return true
  }

  /**
   * fromStart：这一批是从空游标拉的（每次打开都从头拉，游标不落盘），里面可能有星芒关着时发的旧消息。
   * 旧不旧靠发送时间判断（底座的 isStaleInbound），没带时间的判断不了，宁可不执行（#1407 P3-5）。
   */
  function deliver(message: WeixinInboundMessage, owner: string | null, fromStart: boolean, clockAheadMs: number | undefined): void {
    const inbound = toWeixinRemoteInbound(message, owner)
    if (!inbound) {
      if (isWeixinUserMessage(message)) {
        dependencies.log('info', 'weixin-inbound-ignored', { reason: owner && message.fromUserId !== owner ? 'not-owner' : 'empty' })
      }
      return
    }
    if (!remember(message.messageId)) return
    if (fromStart && inbound.sentAt === undefined) {
      dependencies.log('info', 'weixin-inbound-ignored', { reason: 'no-sent-time' })
      return
    }
    handlers?.onInbound(clockAheadMs === undefined ? inbound : { ...inbound, clockAheadMs })
  }

  async function run(active: WeixinCredential, signal: AbortSignal): Promise<void> {
    try {
      await notifyWeixinLifecycle(context(signal, active.origin), active.token, 'start')
    } catch (error) {
      if (signal.aborted) return
      // 只是打个招呼，失败不耽误收消息；令牌过期留给下面的长轮询报。
      dependencies.log('warn', 'weixin-notify-start-failed', { reason: failureReason(error) })
    }
    let cursor = ''
    let longPollMs = defaultLongPollMs
    let backoffMs = 0
    let timeouts = 0
    // 电脑上的时间比微信快多少，每拉回一批就拿回应里的时间重估（RemoteInbound.clockAheadMs）。
    let clockAheadMs: number | undefined
    while (!signal.aborted) {
      try {
        const fromStart = cursor === ''
        const updates = await fetchWeixinUpdates(context(signal, active.origin), active.token, cursor, longPollMs)
        if (signal.aborted) return
        if (updates.timedOut) {
          // 没等来回音不算连上，也不清掉已经报的错（M10）：不然从没收到过微信的回应，卡片照样变绿，
          // 手机上还会收到「已打开」、补发没送到的回答。超时本身已经等了很久，不再另外退避。
          timeouts += 1
          dependencies.log('warn', 'weixin-poll-timeout', { count: timeouts })
          if (timeouts >= timeoutsBeforeError) report({ state: 'error', message: pollRetryMessage })
          continue
        }
        timeouts = 0
        cursor = updates.cursor
        longPollMs = updates.nextLongPollMs
        backoffMs = 0
        if (updates.serverTime !== undefined) clockAheadMs = dependencies.now() - updates.serverTime
        report({ state: 'connected' })
        for (const message of updates.messages) deliver(message, active.ownerUserId, fromStart, clockAheadMs)
      } catch (error) {
        if (signal.aborted) return
        if (error instanceof WeixinIlinkError && (error.reason === 'session-expired' || error.reason === 'refused')) {
          dependencies.log('warn', 'weixin-login-expired', { reason: error.reason, code: error.code ?? null })
          report({ state: 'needs-login', message: '微信登录已失效，请在电脑端重新扫码' })
          return
        }
        backoffMs = nextWeixinBackoffMs(backoffMs)
        dependencies.log('warn', 'weixin-poll-failed', { reason: failureReason(error), retryInMs: backoffMs })
        report({ state: 'error', message: pollRetryMessage })
        await sleep(backoffMs, signal)
      }
    }
  }

  async function loadCredential(signal: AbortSignal): Promise<WeixinCredential | null> {
    const active = decodeWeixinCredential(await dependencies.readCredential())
    if (signal.aborted) return null
    credential = active
    return active
  }

  async function sendOnce(
    active: WeixinCredential,
    peer: RemotePeer,
    text: string,
    contextToken: string | null,
    signal: AbortSignal,
  ): Promise<void> {
    try {
      await sendWeixinText(context(signal, active.origin), active.token, peer.userId, text, contextToken)
    } catch (error) {
      // 对方很久没说话，context_token 过期了：去掉它再发一次，腾讯插件也是不带它照发。
      if (!signal.aborted && error instanceof WeixinIlinkError && error.reason === 'stale-context' && contextToken) {
        await sendWeixinText(context(signal, active.origin), active.token, peer.userId, text, null)
        return
      }
      throw error
    }
  }

  return {
    id: 'weixin',
    capabilities: { approvalButtons: false, maxTextLength: weixinTextLimit },

    async start(nextHandlers) {
      if (controller) return
      if (pendingSends.signal.aborted) pendingSends = new AbortController()
      handlers = nextHandlers
      lastStatus = null
      // 先登记这一轮。读登录信息时关掉渠道，迟到的结果不得重启轮询。
      const current = new AbortController()
      controller = current
      let active: WeixinCredential | null
      try {
        active = await loadCredential(current.signal)
      } catch (error) {
        if (current.signal.aborted) return
        controller = null
        throw error
      }
      if (current.signal.aborted) return
      if (!active) {
        controller = null
        report({ state: 'needs-login', message: '尚未使用微信扫码登录' })
        return
      }
      report({ state: 'connecting' })
      loop = run(active, current.signal).finally(() => {
        if (controller === current) {
          controller = null
          loop = null
        }
      })
    },

    async stop() {
      const current = controller
      const running = loop
      const active = credential
      controller = null
      loop = null
      credential = null
      // 尚未开始轮询或轮询已经结束时，仍可能有独立发送在等网络。
      pendingSends.abort()
      if (!current) return
      current.abort()
      await running?.catch(() => undefined)
      if (running && active) {
        await notifyWeixinLifecycle({ fetch: dependencies.fetch, origin: active.origin, botAgent: options.botAgent }, active.token, 'stop').catch((error: unknown) => {
          dependencies.log('warn', 'weixin-notify-stop-failed', { reason: failureReason(error) })
        })
      }
    },

    async fetchImage(ref: string, maxBytes: number): Promise<RemoteImageFetchResult> {
      const decoded = decodeWeixinImageRef(ref)
      const result = decoded
        ? await downloadWeixinImage(dependencies.fetch, decoded, maxBytes, controller?.signal ?? pendingSends.signal)
        : { ok: false as const, reason: 'failed' as const, failure: 'bad-ref' }
      if (result.ok) return { ok: true, bytes: result.bytes }
      dependencies.log('warn', 'weixin-image-fetch-failed', { reason: result.reason, ...('failure' in result && result.failure ? { failure: result.failure } : {}) })
      return { ok: false, reason: result.reason }
    },

    cancelPendingSends() {
      pendingSends.abort()
      pendingSends = new AbortController()
    },

    async send(peer: RemotePeer, message: RemoteOutbound, replyContext?: string) {
      const cancelled = controller ? AbortSignal.any([controller.signal, pendingSends.signal]) : pendingSends.signal
      if (cancelled.aborted) throw new Error('微信遥控已关闭，这条消息不再发送')
      const active = credential ?? await loadCredential(cancelled)
      if (cancelled.aborted) throw new Error('微信遥控已关闭，这条消息不再发送')
      if (!active) throw new Error('尚未使用微信扫码登录')
      if (peer.channel !== 'weixin') throw new Error('该联系人不属于微信渠道')
      // 底座只往绑定的人发；这里再挡一道，令牌只给扫码的那个人发消息。
      if (active.ownerUserId && peer.userId !== active.ownerUserId) throw new Error('仅可发送给扫码登录的微信账号')
      const contextToken = replyContext ?? null
      try {
        await sendOnce(active, peer, message.text, contextToken, cancelled)
      } catch (error) {
        if (error instanceof WeixinIlinkError && (error.reason === 'session-expired' || error.reason === 'refused')) {
          report({ state: 'needs-login', message: '微信登录已失效，请在电脑端重新扫码' })
          throw error
        }
        if (cancelled.aborted) {
          dependencies.log('info', 'weixin-send-cancelled')
          throw new Error('微信遥控已关闭，这条消息不再发送')
        }
        if (!isTransientSendFailure(error)) throw error
        await sleep(sendRetryDelayMs, cancelled)
        // 电脑上关了遥控（M14）：手机已经收到「已关闭」，这条不再补发。
        if (cancelled.aborted) {
          dependencies.log('info', 'weixin-send-cancelled')
          throw error
        }
        await sendOnce(active, peer, message.text, contextToken, cancelled)
      }
    },
  }
}
