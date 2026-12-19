import { afterEach, describe, expect, it, vi } from 'vitest'
import type { RemoteChannelDependencies, RemoteChannelStatus, RemoteInbound } from './codex-remote-channel'
import { createWeixinRemoteChannel, nextWeixinBackoffMs, toWeixinRemoteInbound } from './codex-remote-weixin'
import type { WeixinInboundMessage } from './codex-remote-weixin-api'
import { encodeWeixinCredential } from './codex-remote-weixin-credential'

const owner = 'owner@im.wechat'

afterEach(() => {
  vi.useRealTimers()
})

function credentialText(ownerUserId: string | null = owner): string {
  return encodeWeixinCredential({ version: 1, token: 'tok', botId: 'b1@im.bot', origin: 'https://ilinkai.weixin.qq.com', ownerUserId })
}

function message(overrides: Partial<WeixinInboundMessage> = {}): WeixinInboundMessage {
  return {
    messageId: '1',
    fromUserId: owner,
    groupId: null,
    messageType: 1,
    createdAt: 1761379200000,
    contextToken: 'ctx',
    text: '看下测试',
    images: [],
    hasMedia: false,
    ...overrides,
  }
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(typeof body === 'string' ? body : JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
}

interface Harness {
  dependencies: RemoteChannelDependencies
  requests: Array<{ url: string; body: Record<string, unknown> }>
  logs: string[]
}

function harness(credential: string | null, respond: (url: string, body: Record<string, unknown>, index: number) => Response | Promise<Response>): Harness {
  const requests: Harness['requests'] = []
  const logs: string[] = []
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) as Record<string, unknown> : {}
    requests.push({ url, body })
    if (init?.signal?.aborted) throw new DOMException('aborted', 'AbortError')
    return respond(url, body, requests.length - 1)
  }) as typeof fetch
  return {
    requests,
    logs,
    dependencies: {
      fetch: fetchImpl,
      readCredential: async () => credential,
      writeCredential: async () => undefined,
      log: (_level, event) => {
        logs.push(event)
      },
      now: () => 1761379200000,
      appVersion: '0.2.21',
    },
  }
}

function blockUntilAborted(): Promise<Response> {
  return new Promise(() => undefined)
}

describe('toWeixinRemoteInbound', () => {
  it('hands the owner text with its reply context and sent time', () => {
    expect(toWeixinRemoteInbound(message(), owner)).toEqual({
      kind: 'text',
      peer: { channel: 'weixin', userId: owner },
      direct: true,
      replyContext: 'ctx',
      sentAt: 1761379200000,
      messageId: '1',
      text: '看下测试',
    })
  })

  it('drops other senders, the bot echo and empty messages', () => {
    expect(toWeixinRemoteInbound(message({ fromUserId: 'stranger@im.wechat' }), owner)).toBeNull()
    expect(toWeixinRemoteInbound(message({ messageType: 2 }), owner)).toBeNull()
    expect(toWeixinRemoteInbound(message({ text: '   ' }), owner)).toBeNull()
  })

  it('reports media as unsupported and group messages as not direct', () => {
    expect(toWeixinRemoteInbound(message({ text: null, hasMedia: true }), owner)).toMatchObject({ kind: 'unsupported', messageId: '1' })
    expect(toWeixinRemoteInbound(message({ groupId: 'g1' }), owner)).toMatchObject({ direct: false })
  })

  // YF-14：带图的交成 image，同一条里的字跟着；取图句柄底座不解读。
  it('hands images over as handles with the words sent alongside', () => {
    const inbound = toWeixinRemoteInbound(message({ text: '看这张', images: [{ encryptQueryParam: 'q1', aesKeyHex: null }] }), owner)
    expect(inbound).toMatchObject({ kind: 'image', messageId: '1', text: '看这张', images: [expect.any(String)] })
    expect(toWeixinRemoteInbound(message({ text: null, images: [{ encryptQueryParam: 'q1', aesKeyHex: null }] }), owner)).not.toHaveProperty('text')
  })

  it('leaves owner filtering to pairing when the login gave no owner', () => {
    expect(toWeixinRemoteInbound(message({ fromUserId: 'someone@im.wechat' }), null)).toMatchObject({ kind: 'text' })
  })
})

describe('nextWeixinBackoffMs', () => {
  it('doubles from two seconds up to one minute', () => {
    expect(nextWeixinBackoffMs(0)).toBe(2_000)
    expect(nextWeixinBackoffMs(2_000)).toBe(4_000)
    expect(nextWeixinBackoffMs(40_000)).toBe(60_000)
    expect(nextWeixinBackoffMs(60_000)).toBe(60_000)
  })
})

describe('createWeixinRemoteChannel', () => {
  // YF-14：取图句柄只认自己交出去的样子，取的时候只去腾讯图片服务器。
  it('fetches an image by the handle it handed over and refuses handles it did not make', async () => {
    const picture = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 9, 9, 9])
    const { dependencies, requests, logs } = harness(credentialText(), () => new Response(new Uint8Array(picture), { status: 200 }))
    const channel = createWeixinRemoteChannel(dependencies, { botAgent: 'XingmangAI/test' })
    const inbound = toWeixinRemoteInbound(message({ text: null, images: [{ encryptQueryParam: 'q1', aesKeyHex: null }] }), owner)
    const handle = inbound?.kind === 'image' ? inbound.images[0] : ''
    await expect(channel.fetchImage?.(handle, 1024)).resolves.toEqual({ ok: true, bytes: picture })
    expect(requests.map((request) => request.url)).toEqual(['https://novac2c.cdn.weixin.qq.com/c2c/download?encrypted_query_param=q1'])
    await expect(channel.fetchImage?.('{"q":"q1","k":"short"}', 1024)).resolves.toEqual({ ok: false, reason: 'failed' })
    await expect(channel.fetchImage?.('not json', 1024)).resolves.toEqual({ ok: false, reason: 'failed' })
    expect(requests).toHaveLength(1)
    expect(logs).toContain('weixin-image-fetch-failed')
  })

  it('asks for a login when nothing has been scanned yet', async () => {
    const { dependencies, requests } = harness(null, () => jsonResponse({}))
    const statuses: RemoteChannelStatus[] = []
    const channel = createWeixinRemoteChannel(dependencies, { botAgent: 'XingmangAI/test' })
    await channel.start({ onInbound: () => undefined, onStatus: (status) => statuses.push(status) })
    expect(statuses).toEqual([{ state: 'needs-login', message: '尚未使用微信扫码登录' }])
    expect(requests).toHaveLength(0)
    expect(channel.capabilities).toEqual({ approvalButtons: false, maxTextLength: 4000 })
  })

  it('delivers owner messages once, skipping strangers and redelivered ids', async () => {
    const batch = JSON.stringify({
      ret: 0,
      get_updates_buf: 'next',
      msgs: [
        { message_id: 1, from_user_id: owner, message_type: 1, create_time_ms: 1761379200000, context_token: 'c1', item_list: [{ type: 1, text_item: { text: '一' } }] },
        { message_id: 2, from_user_id: 'stranger@im.wechat', message_type: 1, item_list: [{ type: 1, text_item: { text: '偷' } }] },
        { message_id: 3, from_user_id: owner, message_type: 2, item_list: [{ type: 1, text_item: { text: '回声' } }] },
      ],
    })
    let pollCount = 0
    const { dependencies, requests, logs } = harness(credentialText(), (url) => {
      if (url.endsWith('/notifystart') || url.endsWith('/notifystop')) return jsonResponse({ ret: 0 })
      pollCount += 1
      return pollCount <= 2 ? jsonResponse(batch) : blockUntilAborted()
    })
    const inbound: RemoteInbound[] = []
    const statuses: RemoteChannelStatus[] = []
    const channel = createWeixinRemoteChannel(dependencies, { botAgent: 'XingmangAI/test' })
    await channel.start({ onInbound: (item) => inbound.push(item), onStatus: (status) => statuses.push(status) })
    await vi.waitFor(() => expect(pollCount).toBe(3))
    expect(inbound).toHaveLength(1)
    expect(inbound[0]).toMatchObject({ kind: 'text', text: '一', replyContext: 'c1', messageId: '1' })
    expect(statuses.map((status) => status.state)).toEqual(['connecting', 'connected'])
    expect(logs).toContain('weixin-inbound-ignored')
    const polls = requests.filter((request) => request.url.endsWith('/getupdates'))
    expect(polls.map((request) => request.body.get_updates_buf)).toEqual(['', 'next', 'next'])
    await channel.stop()
    expect(requests.at(-1)?.url).toBe('https://ilinkai.weixin.qq.com/ilink/bot/msg/notifystop')
  })

  // #1407 P3-5：每次打开都从空游标拉，第一批里可能有星芒关着时发的旧消息；旧不旧要看发送时间，没带的不执行。
  it('holds back a message without a sent time from the first batch after opening', async () => {
    const first = JSON.stringify({
      ret: 0,
      get_updates_buf: 'next',
      msgs: [
        { message_id: 11, from_user_id: owner, message_type: 1, item_list: [{ type: 1, text_item: { text: '不知道什么时候发的' } }] },
        { message_id: 12, from_user_id: owner, message_type: 1, create_time_ms: 1761379200000, item_list: [{ type: 1, text_item: { text: '带时间的' } }] },
      ],
    })
    const later = JSON.stringify({
      ret: 0,
      get_updates_buf: 'later',
      msgs: [
        { message_id: 11, from_user_id: owner, message_type: 1, item_list: [{ type: 1, text_item: { text: '不知道什么时候发的' } }] },
        { message_id: 13, from_user_id: owner, message_type: 1, item_list: [{ type: 1, text_item: { text: '打开以后发的' } }] },
      ],
    })
    let pollCount = 0
    const { dependencies, logs } = harness(credentialText(), (url) => {
      if (url.includes('/msg/notify')) return jsonResponse({ ret: 0 })
      pollCount += 1
      if (pollCount === 1) return jsonResponse(first)
      return pollCount === 2 ? jsonResponse(later) : blockUntilAborted()
    })
    const inbound: RemoteInbound[] = []
    const channel = createWeixinRemoteChannel(dependencies, { botAgent: 'XingmangAI/test' })
    await channel.start({ onInbound: (item) => inbound.push(item), onStatus: () => undefined })
    await vi.waitFor(() => expect(pollCount).toBe(3))
    // 第一批里没时间的那条不执行，之后重发也不执行；后面拉到的新消息照常交出去。
    expect(inbound.map((item) => (item.kind === 'text' ? item.text : item.kind))).toEqual(['带时间的', '打开以后发的'])
    expect(logs).toContain('weixin-inbound-ignored')
    await channel.stop()
  })

  // #1407 P3-5：拿每批回应里的时间估电脑上的时间快了多少，交给底座认「只因时间不准才被当成旧消息」。
  it('tells the core how far this computer runs ahead of WeChat, from the time each batch came back with', async () => {
    const batch = JSON.stringify({
      ret: 0,
      get_updates_buf: 'next',
      msgs: [{ message_id: 21, from_user_id: owner, message_type: 1, create_time_ms: 1761379200000, item_list: [{ type: 1, text_item: { text: '刚发的' } }] }],
    })
    let pollCount = 0
    const { dependencies } = harness(credentialText(), (url) => {
      if (url.includes('/msg/notify')) return jsonResponse({ ret: 0 })
      pollCount += 1
      if (pollCount > 1) return blockUntilAborted()
      return new Response(batch, { status: 200, headers: { 'Content-Type': 'application/json', Date: 'Sat, 25 Oct 2025 07:45:00 GMT' } })
    })
    const inbound: RemoteInbound[] = []
    const channel = createWeixinRemoteChannel(dependencies, { botAgent: 'XingmangAI/test' })
    await channel.start({ onInbound: (item) => inbound.push(item), onStatus: () => undefined })
    await vi.waitFor(() => expect(pollCount).toBe(2))
    // The harness clock reads 08:00:00Z; WeChat answered at 07:45:00Z.
    expect(inbound).toHaveLength(1)
    expect(inbound[0]).toMatchObject({ kind: 'text', text: '刚发的', clockAheadMs: 15 * 60_000 })
    await channel.stop()
  })

  it('stops polling and asks for a new scan when the session expires', async () => {
    let pollCount = 0
    const { dependencies } = harness(credentialText(), (url) => {
      if (url.includes('/msg/notify')) return jsonResponse({ ret: 0 })
      pollCount += 1
      return jsonResponse({ ret: -14 })
    })
    const statuses: RemoteChannelStatus[] = []
    const channel = createWeixinRemoteChannel(dependencies, { botAgent: 'XingmangAI/test' })
    await channel.start({ onInbound: () => undefined, onStatus: (status) => statuses.push(status) })
    await vi.waitFor(() => expect(statuses.at(-1)?.state).toBe('needs-login'))
    expect(pollCount).toBe(1)
  })

  it('backs off after a network failure and recovers', async () => {
    let pollCount = 0
    const sleeps: number[] = []
    const { dependencies } = harness(credentialText(), (url) => {
      if (url.includes('/msg/notify')) return jsonResponse({ ret: 0 })
      pollCount += 1
      if (pollCount === 1) throw new TypeError('fetch failed')
      if (pollCount === 2) return jsonResponse({ ret: 0, msgs: [] })
      return blockUntilAborted()
    })
    const statuses: RemoteChannelStatus[] = []
    const channel = createWeixinRemoteChannel(dependencies, {
      botAgent: 'XingmangAI/test',
      sleep: async (milliseconds) => {
        sleeps.push(milliseconds)
      },
    })
    await channel.start({ onInbound: () => undefined, onStatus: (status) => statuses.push(status) })
    await vi.waitFor(() => expect(pollCount).toBe(3))
    expect(sleeps).toEqual([2_000])
    expect(statuses.map((status) => status.state)).toEqual(['connecting', 'error', 'connected'])
    expect(statuses[1].message).toBe('无法连接微信，正在重试')
    // 还在自己重试，不算停下（YKS-12）：防睡照样挡着，网络回来了才连得回去。
    expect(statuses[1].halted).toBeUndefined()
    await channel.stop()
  })

  // M10：网断成请求一直不回的样子时，长轮询只是在本机等到超时，从没收到过微信的回应，卡片也不能变绿。
  it('does not show connected while every long poll only times out locally, and recovers on a real answer', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    let pollCount = 0
    const { dependencies, logs } = harness(credentialText(), (url) => {
      if (url.includes('/msg/notify')) return jsonResponse({ ret: 0 })
      pollCount += 1
      return pollCount === 3 ? jsonResponse({ ret: 0, msgs: [] }) : blockUntilAborted()
    })
    const statuses: RemoteChannelStatus[] = []
    const channel = createWeixinRemoteChannel(dependencies, { botAgent: 'XingmangAI/test' })
    await channel.start({ onInbound: () => undefined, onStatus: (status) => statuses.push(status) })
    await vi.waitFor(() => expect(pollCount).toBe(1))
    // The first poll waits 35 s plus 10 s of grace before giving up locally.
    await vi.advanceTimersByTimeAsync(45_000)
    await vi.waitFor(() => expect(pollCount).toBe(2))
    expect(statuses.map((status) => status.state)).toEqual(['connecting'])
    await vi.advanceTimersByTimeAsync(45_000)
    await vi.waitFor(() => expect(pollCount).toBe(4))
    expect(statuses).toEqual([{ state: 'connecting' }, { state: 'error', message: '无法连接微信，正在重试' }, { state: 'connected' }])
    expect(logs.filter((event) => event === 'weixin-poll-timeout')).toHaveLength(2)
    await channel.stop()
  })

  it('keeps the error it reported when the next long poll only times out locally', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    let pollCount = 0
    const { dependencies } = harness(credentialText(), (url) => {
      if (url.includes('/msg/notify')) return jsonResponse({ ret: 0 })
      pollCount += 1
      if (pollCount === 1) throw new TypeError('fetch failed')
      return blockUntilAborted()
    })
    const statuses: RemoteChannelStatus[] = []
    const channel = createWeixinRemoteChannel(dependencies, { botAgent: 'XingmangAI/test', sleep: async () => undefined })
    await channel.start({ onInbound: () => undefined, onStatus: (status) => statuses.push(status) })
    await vi.waitFor(() => expect(pollCount).toBe(2))
    await vi.advanceTimersByTimeAsync(45_000)
    await vi.waitFor(() => expect(pollCount).toBe(3))
    expect(statuses.map((status) => status.state)).toEqual(['connecting', 'error'])
    await channel.stop()
  })

  it('resends without the reply context when it has gone stale', async () => {
    const { dependencies, requests } = harness(credentialText(), (_url, _body, index) => jsonResponse(index === 0 ? { ret: -2 } : { ret: 0 }))
    const channel = createWeixinRemoteChannel(dependencies, { botAgent: 'XingmangAI/test' })
    await channel.send({ channel: 'weixin', userId: owner }, { kind: 'text', text: '完成了' }, 'old-ctx')
    expect(requests).toHaveLength(2)
    expect((requests[0].body.msg as Record<string, unknown>).context_token).toBe('old-ctx')
    expect((requests[1].body.msg as Record<string, unknown>).context_token).toBeUndefined()
  })

  it('sends the plain text of an approval request', async () => {
    const { dependencies, requests } = harness(credentialText(), () => jsonResponse({ ret: 0 }))
    const channel = createWeixinRemoteChannel(dependencies, { botAgent: 'XingmangAI/test' })
    await channel.send({ channel: 'weixin', userId: owner }, {
      kind: 'approval',
      request: { approvalId: '1', nonce: 'nonce-of-one', kind: 'command', summary: 'npm test' },
      text: 'Codex 想运行：npm test\n请回复「同意 1」或「拒绝 1」',
    }, 'ctx')
    const msg = requests[0].body.msg as { item_list: Array<{ text_item: { text: string } }> }
    expect(msg.item_list[0].text_item.text).toBe('Codex 想运行：npm test\n请回复「同意 1」或「拒绝 1」')
  })

  it('never sends to anyone but the scanning user', async () => {
    const { dependencies, requests } = harness(credentialText(), () => jsonResponse({ ret: 0 }))
    const channel = createWeixinRemoteChannel(dependencies, { botAgent: 'XingmangAI/test' })
    await expect(channel.send({ channel: 'weixin', userId: 'stranger@im.wechat' }, { kind: 'text', text: 'x' })).rejects.toThrow('扫码登录的微信账号')
    expect(requests).toHaveLength(0)
  })

  it('retries a send once after a transient network failure', async () => {
    const { dependencies, requests } = harness(credentialText(), (_url, _body, index) => {
      if (index === 0) throw new TypeError('fetch failed')
      return jsonResponse({ ret: 0 })
    })
    const channel = createWeixinRemoteChannel(dependencies, { botAgent: 'XingmangAI/test', sleep: async () => undefined })
    await channel.send({ channel: 'weixin', userId: owner }, { kind: 'text', text: 'x' }, 'ctx')
    expect(requests).toHaveLength(2)
  })

  // M14：电脑上关了遥控，正等着重发的那条不再发；之后交给它的（道别那句）照常发。
  it('drops a send that is waiting to retry once the remote is being closed, and still sends the next one', async () => {
    const { dependencies, requests, logs } = harness(credentialText(), (_url, _body, index) => {
      if (index === 0) throw new TypeError('fetch failed')
      return jsonResponse({ ret: 0 })
    })
    let asleep!: () => void
    const sleepStarted = new Promise<void>((resolve) => { asleep = resolve })
    const channel = createWeixinRemoteChannel(dependencies, {
      botAgent: 'XingmangAI/test',
      sleep: (_milliseconds, signal) => new Promise((resolve) => {
        asleep()
        signal.addEventListener('abort', () => resolve(), { once: true })
      }),
    })
    const pending = channel.send({ channel: 'weixin', userId: owner }, { kind: 'text', text: '做完了' }, 'ctx')
    await sleepStarted
    channel.cancelPendingSends?.()
    await expect(pending).rejects.toThrow()
    await channel.send({ channel: 'weixin', userId: owner }, { kind: 'text', text: '遥控已在电脑上关闭。' }, 'ctx')
    expect(requests).toHaveLength(2)
    const msg = requests[1].body.msg as { item_list: Array<{ text_item: { text: string } }> }
    expect(msg.item_list[0].text_item.text).toBe('遥控已在电脑上关闭。')
    expect(logs).toContain('weixin-send-cancelled')
  })

  it('aborts a Weixin post already in flight on disable but lets the farewell through', async () => {
    const { dependencies } = harness(credentialText(), () => jsonResponse({ ret: 0 }))
    const signals: AbortSignal[] = []
    dependencies.fetch = async (_input, init) => {
      if (init?.signal) signals.push(init.signal)
      return signals.length === 1 ? blockUntilAborted() : jsonResponse({ ret: 0 })
    }
    const channel = createWeixinRemoteChannel(dependencies, { botAgent: 'XingmangAI/test' })
    const peer = { channel: 'weixin' as const, userId: owner }
    const pending = channel.send(peer, { kind: 'text', text: '做完了' })
    await vi.waitFor(() => expect(signals).toHaveLength(1))
    channel.cancelPendingSends?.()
    expect(signals[0].aborted).toBe(true)
    await expect(pending).rejects.toThrow('微信遥控已关闭')
    await channel.send(peer, { kind: 'text', text: '已关闭' })
    expect(signals.map((signal) => signal.aborted)).toEqual([true, false])
  })

  it('aborts a Weixin image and an active post on stop but still sends the lifecycle notice', async () => {
    const { dependencies } = harness(credentialText(), () => jsonResponse({ ret: 0 }))
    const signals: AbortSignal[] = []
    const notices: string[] = []
    dependencies.fetch = async (input, init) => {
      const url = String(input)
      if (url.endsWith('/notifystart') || url.endsWith('/notifystop')) {
        notices.push(url.slice(url.lastIndexOf('/') + 1))
        return jsonResponse({ ret: 0 })
      }
      if (!url.endsWith('/getupdates') && init?.signal) signals.push(init.signal)
      return blockUntilAborted()
    }
    const channel = createWeixinRemoteChannel(dependencies, { botAgent: 'XingmangAI/test' })
    await channel.start({ onInbound: () => undefined, onStatus: () => undefined })
    const inbound = toWeixinRemoteInbound(message({ text: null, images: [{ encryptQueryParam: 'q1', aesKeyHex: null }] }), owner)
    const image = channel.fetchImage?.(inbound?.kind === 'image' ? inbound.images[0] : '', 1024)
    const messageResult = channel.send({ channel: 'weixin', userId: owner }, { kind: 'text', text: '做完了' })
    await vi.waitFor(() => expect(signals).toHaveLength(2))
    const rejected = expect(messageResult).rejects.toThrow()
    await channel.stop()
    expect(signals.every((signal) => signal.aborted)).toBe(true)
    await rejected
    await expect(image).resolves.toEqual({ ok: false, reason: 'failed' })
    expect(notices).toEqual(['notifystart', 'notifystop'])
  })

  it('aborts a Weixin send on stop even when the polling loop has already ended', async () => {
    const { dependencies } = harness(credentialText(), () => blockUntilAborted())
    const signals: AbortSignal[] = []
    dependencies.fetch = async (_input, init) => {
      if (init?.signal) signals.push(init.signal)
      return blockUntilAborted()
    }
    const channel = createWeixinRemoteChannel(dependencies, { botAgent: 'XingmangAI/test' })
    const pending = channel.send({ channel: 'weixin', userId: owner }, { kind: 'text', text: '做完了' })
    await vi.waitFor(() => expect(signals).toHaveLength(1))
    await channel.stop()
    expect(signals[0].aborted).toBe(true)
    await expect(pending).rejects.toThrow('微信遥控已关闭')
  })

  it('does not start a Weixin poll after stop while reading the saved login', async () => {
    const { dependencies, requests } = harness(credentialText(), () => blockUntilAborted())
    let release!: (stored: string) => void
    dependencies.readCredential = () => new Promise((resolve) => { release = resolve })
    const channel = createWeixinRemoteChannel(dependencies, { botAgent: 'XingmangAI/test' })
    const pending = channel.start({ onInbound: () => undefined, onStatus: () => undefined })
    await channel.stop()
    release(credentialText())
    await pending
    expect(requests).toHaveLength(0)
  })

  it('can be stopped repeatedly and before it ever started', async () => {
    const { dependencies } = harness(credentialText(), () => jsonResponse({ ret: 0 }))
    const channel = createWeixinRemoteChannel(dependencies, { botAgent: 'XingmangAI/test' })
    await channel.stop()
    await channel.stop()
  })
})
