import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  AI_CHAT_STREAM_LIMITS,
  createAiChatService,
  type AiChatStreamEvent,
  type AiChatStreamLogEntry,
} from './ai-chat-service'
import { AiAnswerCutOffError, aiAnswerCutOffMessages } from './ai-answer-cut-off'
import { ChatKeyQuotaExhaustedError, type ChatCredentialCoordinator } from './chat-credential-coordinator'
import { networkFailureMessages } from './network-failure'
import { ChatKeyDisabledError, chatKeyDisabledMessage } from './new-api-client'
import { relayQuotaFailureMessages } from './relay-quota-failure'

const encoder = new TextEncoder()
type TestFetch = (input: string | URL, init?: RequestInit) => Promise<Response>

function credentialCoordinator(apiKey = 'sk-super-secret-never-emit', models = ['gpt-5.4']) {
  return {
    resolveCredential: vi.fn(async (group: string) => ({
      userId: 7,
      group,
      models,
      keyCreated: false,
      apiKey,
      keyId: 3,
      keyName: 'chat-key',
    })),
  } as Pick<ChatCredentialCoordinator, 'resolveCredential'>
}

function sseResponse(chunks: readonly Uint8Array[], delayBeforeCloseMs = 0): Response {
  return new Response(new ReadableStream<Uint8Array>({
    async start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk)
      if (delayBeforeCloseMs > 0) await new Promise((resolve) => setTimeout(resolve, delayBeforeCloseMs))
      controller.close()
    },
  }), { headers: { 'content-type': 'text/event-stream; charset=utf-8' } })
}

function controlledSseResponse() {
  let controller: ReadableStreamDefaultController<Uint8Array> | null = null
  const response = new Response(new ReadableStream<Uint8Array>({
    start(value) { controller = value },
  }), { headers: { 'content-type': 'text/event-stream' } })
  return {
    response,
    enqueue(value: string) { controller?.enqueue(encoder.encode(value)) },
    close() { controller?.close() },
  }
}

function startInput(senderId = 1, requestId = 'request-1') {
  return {
    senderId,
    requestId,
    group: 'codex-pro',
    model: 'gpt-5.4',
    messages: [{ role: 'user' as const, content: '你好' }],
  }
}

describe('AI chat streaming service', () => {
  it('decodes UTF-8 across chunks, handles reasoning/content/DONE, and final-flushes one batch', async () => {
    const events: Array<{ senderId: number; event: AiChatStreamEvent }> = []
    const full = encoder.encode([
      'data: {"choices":[{"delta":{"reasoning_content":"思考"}}]}\n\n',
      'data: {"choices":[{"delta":{"content":"你好"}}]}\n\n',
      'data: [DONE]\n\n',
    ].join(''))
    const splitInsideChineseCodePoint = full.findIndex((byte) => byte >= 0xe0) + 1
    const fetchImpl = vi.fn<TestFetch>(async () => sseResponse([
      full.slice(0, splitInsideChineseCodePoint),
      full.slice(splitInsideChineseCodePoint),
    ]))
    const service = createAiChatService({
      credentialCoordinator: credentialCoordinator(),
      fetchImpl,
      emit: (senderId, event) => events.push({ senderId, event }),
    })

    expect(service.start(startInput())).toEqual({ accepted: true, requestId: 'request-1' })
    await service.whenIdle()

    expect(events).toEqual([
      {
        senderId: 1,
        event: {
          type: 'delta',
          requestId: 'request-1',
          sequence: 1,
          content: '你好',
          reasoning: '思考',
        },
      },
      {
        senderId: 1,
        event: expect.objectContaining({
          type: 'complete',
          requestId: 'request-1',
          sequence: 2,
          outputBytes: Buffer.byteLength('你好思考'),
        }),
      },
    ])
    const [, init] = fetchImpl.mock.calls[0]
    expect(String(fetchImpl.mock.calls[0][0])).toBe('https://xm.solov.cc/v1/chat/completions')
    expect(JSON.parse(String(init?.body))).toMatchObject({ model: 'gpt-5.4', stream: true })
    expect(JSON.parse(String(init?.body))).toHaveProperty('messages')
    expect(init?.credentials).toBe('omit')
  })

  it('allows a slow first response and accepts finish_reason without a trailing DONE frame', async () => {
    expect(AI_CHAT_STREAM_LIMITS.connectionTimeoutMs).toBe(60_000)
    const events: AiChatStreamEvent[] = []
    const fetchImpl = vi.fn<TestFetch>(async () => sseResponse([
      encoder.encode([
        'data: {"choices":[{"message":{"refusal":"这个请求无法处理"},"finish_reason":"stop"}]}\n\n',
      ].join('')),
    ]))
    const service = createAiChatService({
      credentialCoordinator: credentialCoordinator(),
      fetchImpl,
      emit: (_senderId, event) => events.push(event),
    })

    service.start(startInput())
    await service.whenIdle()

    expect(events).toEqual([
      expect.objectContaining({ type: 'delta', content: '这个请求无法处理' }),
      expect.objectContaining({ type: 'complete' }),
    ])
  })

  it('keeps the text of an answer cut off at the output cap and says it was cut off', async () => {
    const events: AiChatStreamEvent[] = []
    const logs: AiChatStreamLogEntry[] = []
    const fetchImpl = vi.fn<TestFetch>(async () => sseResponse([
      encoder.encode('data: {"choices":[{"delta":{"content":"第一段，写到一半"}}]}\n\n'),
      encoder.encode('data: {"choices":[{"delta":{},"finish_reason":"length"}]}\n\n'),
      encoder.encode('data: [DONE]\n\n'),
    ]))
    const service = createAiChatService({
      credentialCoordinator: credentialCoordinator(),
      fetchImpl,
      emit: (_senderId, event) => events.push(event),
      log: (entry) => logs.push(entry),
    })

    service.start(startInput())
    await service.whenIdle()

    expect(events).toEqual([
      expect.objectContaining({ type: 'delta', content: '第一段，写到一半' }),
      expect.objectContaining({ type: 'complete', cutOff: 'length' }),
    ])
    expect(logs).toEqual([expect.objectContaining({ status: 'complete', cutOff: 'length' })])
    // Continuing is the customer's call: nothing is sent again on their behalf.
    expect(fetchImpl).toHaveBeenCalledOnce()
  })

  it('says a filtered answer was stopped even when no text came back', async () => {
    const events: AiChatStreamEvent[] = []
    const fetchImpl = vi.fn<TestFetch>(async () => sseResponse([
      encoder.encode('data: {"choices":[{"delta":{},"finish_reason":"content_filter"}]}\n\n'),
    ]))
    const service = createAiChatService({
      credentialCoordinator: credentialCoordinator(),
      fetchImpl,
      emit: (_senderId, event) => events.push(event),
    })

    service.start(startInput())
    await service.whenIdle()

    expect(events).toEqual([expect.objectContaining({ type: 'complete', cutOff: 'filtered' })])
  })

  it('marks nothing on a normal finish', async () => {
    const events: AiChatStreamEvent[] = []
    const logs: AiChatStreamLogEntry[] = []
    const fetchImpl = vi.fn<TestFetch>(async () => sseResponse([
      encoder.encode('data: {"choices":[{"delta":{"content":"说完了"},"finish_reason":"stop"}]}\n\n'),
    ]))
    const service = createAiChatService({
      credentialCoordinator: credentialCoordinator(),
      fetchImpl,
      emit: (_senderId, event) => events.push(event),
      log: (entry) => logs.push(entry),
    })

    service.start(startInput())
    await service.whenIdle()

    expect(events.at(-1)).toMatchObject({ type: 'complete' })
    expect(events.at(-1)).not.toHaveProperty('cutOff')
    expect(logs[0]).not.toHaveProperty('cutOff')
  })

  it('rejects a model outside the resolved group before sending a paid request', async () => {
    const events: AiChatStreamEvent[] = []
    const fetchImpl = vi.fn<TestFetch>()
    const coordinator = credentialCoordinator()
    coordinator.resolveCredential = vi.fn(async (group: string) => ({
      userId: 7,
      group,
      models: ['another-model'],
      keyCreated: false,
      apiKey: 'sk-never-sent',
      keyId: 3,
      keyName: 'chat-key',
    }))
    const service = createAiChatService({
      credentialCoordinator: coordinator,
      fetchImpl,
      emit: (_senderId, event) => events.push(event),
    })

    service.start(startInput())
    await service.whenIdle()

    expect(fetchImpl).not.toHaveBeenCalled()
    expect(events).toEqual([expect.objectContaining({ type: 'error', code: 'model-unavailable' })])
  })

  it.each([
    ['模型查询失败，服务返回 403：用户额度不足', 'upstream-http-error', '这个模型暂时用不了，换一个模型试试', 'unavailable'],
    ['模型查询失败，服务返回 403：上游返回用户额度不足 private', 'upstream-http-error', '这个模型暂时用不了，换一个模型试试', 'unavailable'],
    ['模型查询失败，服务返回 403：API_KEY_EXPIRED', 'upstream-http-error', relayQuotaFailureMessages.keyInvalid, 'keyInvalid'],
    ['模型查询失败，服务返回 403：无权访问 private 分组', 'model-unavailable', '当前账号不能使用这个分组，请换一个分组或模型后重试。', null],
    ['当前 API Key 没有返回可用模型', 'model-unavailable', '当前模型不在所选分组的可用列表中，请刷新后重新选择', null],
  ] as const)('keeps model probe refusals safe before either paid path: %s', async (detail, code, message, quota) => {
    const coordinator = credentialCoordinator()
    vi.mocked(coordinator.resolveCredential).mockRejectedValue(new Error(detail))
    const events: AiChatStreamEvent[] = []
    const fetchImpl = vi.fn<TestFetch>()
    const service = createAiChatService({ credentialCoordinator: coordinator, fetchImpl, emit: (_sender, event) => events.push(event) })
    service.start(startInput())
    await service.whenIdle()
    expect(events).toEqual([expect.objectContaining({ type: 'error', code, message })])
    await expect(service.completeOnce(startInput())).rejects.toMatchObject({ code, message, quota, answered: false })
    expect(fetchImpl).not.toHaveBeenCalled()
    expect(coordinator.resolveCredential).toHaveBeenCalledTimes(2)
  })

  it('says the chat key\'s own cap is used up instead of the generic preparation failure', async () => {
    const events: AiChatStreamEvent[] = []
    const fetchImpl = vi.fn<TestFetch>()
    const coordinator = credentialCoordinator()
    coordinator.resolveCredential = vi.fn(async () => { throw new ChatKeyQuotaExhaustedError() })
    const service = createAiChatService({
      credentialCoordinator: coordinator,
      fetchImpl,
      emit: (_senderId, event) => events.push(event),
    })

    service.start(startInput())
    await service.whenIdle()

    expect(fetchImpl).not.toHaveBeenCalled()
    expect(events).toEqual([expect.objectContaining({ type: 'error', code: 'key-quota-exhausted', message: relayQuotaFailureMessages.keyLimit })])
  })

  it('never promises to replace a key the customer disabled', async () => {
    const coordinator = credentialCoordinator()
    const stopped = new ChatKeyDisabledError()
    stopped.message += ' private'
    vi.mocked(coordinator.resolveCredential).mockRejectedValue(stopped)
    const fetchImpl = vi.fn<TestFetch>()
    const service = createAiChatService({ credentialCoordinator: coordinator, fetchImpl, emit: vi.fn() })
    await expect(service.completeOnce(startInput())).rejects.toMatchObject({ message: chatKeyDisabledMessage, quota: null, answered: false })
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it('coalesces nearby chunks on the configured batching interval', async () => {
    const stream = controlledSseResponse()
    const events: AiChatStreamEvent[] = []
    const service = createAiChatService({
      credentialCoordinator: credentialCoordinator(),
      fetchImpl: vi.fn(async () => stream.response),
      emit: (_senderId, event) => events.push(event),
      limits: { batchIntervalMs: 5 },
    })
    service.start(startInput())
    await vi.waitFor(() => expect(service.activeCount()).toBe(1))
    stream.enqueue('data: {"choices":[{"delta":{"content":"A"}}]}\n\n')
    stream.enqueue('data: {"choices":[{"delta":{"content":"B"}}]}\n\n')
    await new Promise((resolve) => setTimeout(resolve, 15))
    stream.enqueue('data: [DONE]\n\n')
    await service.whenIdle()

    expect(events.filter((event) => event.type === 'delta')).toEqual([expect.objectContaining({ content: 'AB' })])
  })

  it('owns identical request IDs independently by sender and drops all late data after cancel', async () => {
    const streams = [controlledSseResponse(), controlledSseResponse()]
    const events: Array<{ senderId: number; event: AiChatStreamEvent }> = []
    let nextStream = 0
    const fetchImpl = vi.fn<TestFetch>(async () => streams[nextStream++].response)
    const service = createAiChatService({
      credentialCoordinator: credentialCoordinator(),
      fetchImpl,
      emit: (senderId, event) => events.push({ senderId, event }),
    })
    service.start(startInput(11, 'same-id'))
    service.start(startInput(22, 'same-id'))
    await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(2))

    expect(service.cancel(22, 'missing')).toBe(false)
    expect(service.cancel(11, 'same-id')).toBe(true)
    expect(service.cancel(11, 'same-id')).toBe(false)
    streams[1].enqueue('data: {"choices":[{"delta":{"content":"sender-two"}}]}\n\n')
    streams[1].enqueue('data: [DONE]\n\n')
    await service.whenIdle()

    expect(events.filter(({ senderId }) => senderId === 11)).toEqual([{
      senderId: 11,
      event: { type: 'canceled', requestId: 'same-id', sequence: 1 },
    }])
    expect(events.some(({ senderId, event }) => senderId === 22 && event.type === 'delta')).toBe(true)
    expect(events.every(({ senderId, event }) => senderId !== 11 || event.type === 'canceled')).toBe(true)
  })

  it('only stops the requesting account while a stream is waiting for credentials', async () => {
    const credential = credentialCoordinator()
    const resolve = credential.resolveCredential
    let release!: () => void
    const waiting = new Promise<void>((done) => { release = done })
    credential.resolveCredential = async (group) => {
      await waiting
      return { ...await resolve(group), userId: group === 'other' ? 8 : 7 }
    }
    const fetchImpl = vi.fn<TestFetch>(async () => sseResponse([encoder.encode('data: [DONE]\n\n')]))
    const events: AiChatStreamEvent[] = []
    const service = createAiChatService({
      credentialCoordinator: credential, fetchImpl, emit: (_sender, event) => events.push(event),
    })
    try {
      service.start({ ...startInput(1, 'first'), expectedUserId: 7 })
      service.start({ ...startInput(1, 'second'), group: 'other', expectedUserId: 8 })
      expect(service.cancel(1, 'first', 8)).toBe(false)
      expect(service.cancelUser(9)).toBe(0)
      expect(service.cancelUser(7)).toBe(1)
      expect(service.cancelUser(7)).toBe(0)
      expect(service.activeCount()).toBe(1)
      release()
      await service.whenIdle()
      expect(fetchImpl).toHaveBeenCalledOnce()
      expect(events.map(({ requestId, type }) => [requestId, type])).toEqual([
        ['first', 'canceled'], ['second', 'complete'],
      ])
    } finally {
      service.dispose()
      release()
    }
  })

  it('checks the account on individual stops before and after a stream resolves its credentials', async () => {
    const fetchImpl = vi.fn<TestFetch>(async () => controlledSseResponse().response)
    const service = createAiChatService({ credentialCoordinator: credentialCoordinator(), fetchImpl, emit: vi.fn() })
    try {
      service.start({ ...startInput(1, 'bound'), expectedUserId: 7 })
      service.start(startInput(1, 'unbound'))
      expect(service.cancel(1, 'unbound', 7)).toBe(false)
      expect(service.cancel(1, 'bound', 7)).toBe(true)
      await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalledOnce())
      expect(service.cancel(1, 'unbound', 8)).toBe(false)
      expect(service.cancel(1, 'unbound', 7)).toBe(true)
    } finally {
      service.dispose()
    }
  })

  it('cancelSender and cancelUser terminate only requests they own', async () => {
    const streams = [controlledSseResponse(), controlledSseResponse(), controlledSseResponse()]
    let nextStream = 0
    const fetchImpl = vi.fn<TestFetch>(async () => streams[nextStream++].response)
    const service = createAiChatService({
      credentialCoordinator: credentialCoordinator(),
      fetchImpl,
      emit: vi.fn(),
    })
    service.start(startInput(1, 'a'))
    service.start(startInput(1, 'b'))
    service.start(startInput(2, 'c'))
    await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(3))

    expect(service.cancelSender(1)).toBe(2)
    expect(service.activeCount()).toBe(1)
    expect(service.cancelUser(7)).toBe(1)
    expect(service.activeCount()).toBe(0)
  })

  it('applies connection, idle, and total timeouts with safe errors', async () => {
    const runCase = async (
      fetchImpl: () => Promise<Response>,
      limits: { connectionTimeoutMs?: number; idleTimeoutMs?: number; totalTimeoutMs?: number },
      expectedCode: string,
    ) => {
      const events: AiChatStreamEvent[] = []
      const service = createAiChatService({
        credentialCoordinator: credentialCoordinator(),
        fetchImpl,
        emit: (_senderId, event) => events.push(event),
        limits: {
          connectionTimeoutMs: 15,
          idleTimeoutMs: 15,
          totalTimeoutMs: 40,
          ...limits,
        },
      })
      service.start(startInput())
      await service.whenIdle()
      expect(events.at(-1)).toMatchObject({ type: 'error', code: expectedCode })
    }

    await runCase(() => new Promise(() => undefined), { connectionTimeoutMs: 5 }, 'connection-timeout')
    const idle = controlledSseResponse()
    await runCase(async () => idle.response, { idleTimeoutMs: 5 }, 'idle-timeout')
    await runCase(() => new Promise(() => undefined), { connectionTimeoutMs: 50, totalTimeoutMs: 5 }, 'total-timeout')
  })

  it('enforces event, fragment, output, and cumulative response bounds', async () => {
    const runBound = async (payload: string, limits: Record<string, number>, expectedCode: string) => {
      const events: AiChatStreamEvent[] = []
      const service = createAiChatService({
        credentialCoordinator: credentialCoordinator(),
        fetchImpl: vi.fn(async () => sseResponse([encoder.encode(payload)])),
        emit: (_senderId, event) => events.push(event),
        limits,
      })
      service.start(startInput())
      await service.whenIdle()
      expect(events.at(-1)).toMatchObject({ type: 'error', code: expectedCode })
    }

    await runBound(`data: ${'x'.repeat(200)}\n\n`, { eventBytes: 100, fragmentBytes: 50 }, 'event-limit-exceeded')
    await runBound(
      `data: {"choices":[{"delta":{"content":"${'x'.repeat(80)}"}}]}\n\n`,
      { eventBytes: 200, fragmentBytes: 50 },
      'fragment-limit-exceeded',
    )
    await runBound(
      'data: {"choices":[{"delta":{"content":"123456"}}]}\n\n'
        + 'data: {"choices":[{"delta":{"content":"789012"}}]}\n\n',
      { eventBytes: 100, fragmentBytes: 50, outputBytes: 10 },
      'output-limit-exceeded',
    )
    await runBound(
      'data: {"choices":[{"delta":{"content":"123"}}]}\n\n',
      { eventBytes: 100, fragmentBytes: 50, responseBytes: 20, errorBytes: 10 },
      'response-limit-exceeded',
    )
  })

  it('never emits API keys, Authorization, upstream URLs, or raw error bodies', async () => {
    const secret = 'sk-production-secret-123456'
    const upstreamBody = JSON.stringify({
      error: { message: `Bearer ${secret} failed at https://private.example/path` },
    })
    const events: AiChatStreamEvent[] = []
    const fetchImpl = vi.fn<TestFetch>(async () => new Response(upstreamBody, {
      status: 403,
      headers: { 'content-type': 'application/json' },
    }))
    const logs: AiChatStreamLogEntry[] = []
    const service = createAiChatService({
      credentialCoordinator: credentialCoordinator(secret),
      fetchImpl,
      emit: (_senderId, event) => events.push(event),
      log: (entry) => logs.push(entry),
    })
    service.start(startInput())
    await service.whenIdle()

    const exposed = JSON.stringify({ events, logs })
    expect(exposed).not.toContain(secret)
    expect(exposed).not.toContain('Authorization')
    expect(exposed).not.toContain('private.example')
    expect(events).toEqual([expect.objectContaining({
      type: 'error',
      code: 'upstream-http-error',
      message: '当前密钥无权使用所选模型或分组',
    })])
    expect(logs[0]).toEqual(expect.objectContaining({
      requestId: 'request-1',
      status: 'error',
      phase: 'response-headers',
      errorCode: 'upstream-http-error',
      httpStatus: 403,
      receivedBytes: 0,
      outputBytes: 0,
    }))
    expect(fetchImpl.mock.calls[0][1]?.headers).toMatchObject({ Authorization: `Bearer ${secret}` })
  })

  it.each([
    [403, { error: { message: '用户额度不足, 剩余额度: ＄0.000000 (request id: r1)', type: 'new_api_error', code: 'insufficient_user_quota' } }, relayQuotaFailureMessages.balance],
    [403, { error: { message: 'token quota is not enough, token remain quota: ＄0.001000, need quota: ＄0.050000', code: 'pre_consume_token_quota_failed' } }, relayQuotaFailureMessages.keyLimit],
    [401, { error: { message: '无效的令牌 (request id: r2)', type: 'new_api_error', code: '' } }, relayQuotaFailureMessages.keyInvalid],
    [403, { code: 'INSUFFICIENT_BALANCE', message: 'Insufficient account balance' }, '这个模型暂时用不了，换一个模型试试'],
    [429, { error: { message: 'API key 额度已用完', type: 'insufficient_quota', code: 'insufficient_quota' } }, relayQuotaFailureMessages.keyLimit],
    [429, { error: { message: 'You exceeded your current quota', code: 'insufficient_quota' } }, '这个模型暂时用不了，换一个模型试试'],
    [429, { error: { message: 'rate limited', code: 'rate_limit_exceeded' } }, '请求过于频繁，请稍后重试'],
    [429, {}, '请求过于频繁，请稍后重试'],
  ])('tells balance, key limit and dead key apart on HTTP %s', async (status, payload, expected) => {
    const events: AiChatStreamEvent[] = []
    const service = createAiChatService({
      credentialCoordinator: credentialCoordinator(),
      fetchImpl: vi.fn<TestFetch>(async () => new Response(JSON.stringify(payload), {
        status,
        headers: { 'content-type': 'application/json' },
      })),
      emit: (_senderId, event) => events.push(event),
    })
    service.start(startInput())
    await service.whenIdle()
    expect(events).toEqual([expect.objectContaining({ type: 'error', code: 'upstream-http-error', message: expected })])
  })

  it.each([
    [402, null, '这个模型暂时用不了'],
    [403, { error: { message: '订阅额度不足', code: 'insufficient_user_quota' } }, '订阅额度暂不可用'],
    [403, { type: 'upstream_error', error: { message: '用户额度不足', code: 'insufficient_user_quota' } }, '这个模型暂时用不了'],
  ] as const)('only asks the classic canvas to top up for a confirmed wallet refusal (%s %j)', async (status, payload, message) => {
    const events: AiChatStreamEvent[] = []
    const service = createAiChatService({
      credentialCoordinator: credentialCoordinator(),
      fetchImpl: vi.fn<TestFetch>(async () => new Response(payload && JSON.stringify(payload), { status, headers: { 'content-type': 'application/json' } })),
      emit: (_senderId, event) => events.push(event),
    })
    service.start(startInput())
    await service.whenIdle()
    expect(events).toEqual([expect.objectContaining({ type: 'error', code: 'upstream-http-error', message: expect.stringContaining(message) })])
  })

  // Sub2API 等并发槽位时先回 200 和心跳，复查计费没过才在流里发这一帧（relay-quota-failure.ts）。
  const sub2apiBalanceFrame = ':\n\nevent: error\ndata: {"error":{"message":"insufficient balance","type":"billing_error"}}\n\n'

  it('points the history-account site to recharging when the balance runs short mid-stream', async () => {
    const events: AiChatStreamEvent[] = []
    const service = createAiChatService({
      credentialCoordinator: credentialCoordinator(),
      backend: 'sub2api',
      fetchImpl: vi.fn<TestFetch>(async () => sseResponse([encoder.encode(sub2apiBalanceFrame)])),
      emit: (_senderId, event) => events.push(event),
    })
    service.start(startInput())
    await service.whenIdle()
    expect(events).toEqual([expect.objectContaining({ type: 'error', code: 'upstream-http-error', message: relayQuotaFailureMessages.balance })])
    await expect(service.completeOnce({ group: 'default', model: 'gpt-5.4', messages: [{ role: 'user', content: 'hi' }] }))
      .rejects.toThrow(relayQuotaFailureMessages.balance)
  })

  it.each([
    ['the same frame on new-api, where only an upstream channel can send it', undefined, sub2apiBalanceFrame],
    ['a forwarded billing refusal on the historical site', 'sub2api', 'data: {"type":"upstream_error","error":{"type":"billing_error","message":"insufficient balance"}}\n\n'],
    ['an upstream channel quota error relayed mid-stream', 'sub2api', 'data: {"error":{"message":"用户额度不足, 剩余额度: ＄0.000000","code":"insufficient_user_quota"}}\n\n'],
    ['another billing check that is not the balance', 'sub2api', 'event: error\ndata: {"error":{"message":"daily usage limit exceeded","type":"billing_error"}}\n\n'],
  ] as const)('keeps the old wording for %s', async (_label, backend, frame) => {
    const events: AiChatStreamEvent[] = []
    const service = createAiChatService({
      credentialCoordinator: credentialCoordinator(),
      backend,
      fetchImpl: vi.fn<TestFetch>(async () => sseResponse([encoder.encode(frame)])),
      emit: (_senderId, event) => events.push(event),
    })
    service.start(startInput())
    await service.whenIdle()
    expect(events).toEqual([expect.objectContaining({ type: 'error', code: 'upstream-http-error', message: 'AI 服务暂时无法完成请求' })])
  })

  // 开流之前同一句复查没过回的是 HTTP 403 加这段 JSON（#1240）；Claude 兼容分组外面还包一层 type: error。
  const sub2apiBalanceBody = { error: { message: 'insufficient balance', type: 'billing_error' } }

  it.each([
    ['the historical account wallet envelope', { code: 'INSUFFICIENT_BALANCE', message: 'Insufficient account balance' }],
    ['the OpenAI envelope', sub2apiBalanceBody],
    ['the Anthropic envelope', { type: 'error', error: { type: 'billing_error', message: 'insufficient balance' } }],
  ])('points the history-account site to recharging when the billing re-check fails before the stream (%s)', async (_label, payload) => {
    const events: AiChatStreamEvent[] = []
    const service = createAiChatService({
      credentialCoordinator: credentialCoordinator(),
      backend: 'sub2api',
      fetchImpl: vi.fn<TestFetch>(async () => new Response(JSON.stringify(payload), {
        status: 403,
        headers: { 'content-type': 'application/json; charset=utf-8' },
      })),
      emit: (_senderId, event) => events.push(event),
    })
    service.start(startInput())
    await service.whenIdle()
    expect(events).toEqual([expect.objectContaining({ type: 'error', code: 'upstream-http-error', message: relayQuotaFailureMessages.balance })])
    await expect(service.completeOnce({ group: 'default', model: 'gpt-5.4', messages: [{ role: 'user', content: 'hi' }] }))
      .rejects.toThrow(relayQuotaFailureMessages.balance)
  })

  it.each([
    ['the same body on new-api, where only an upstream channel can send it', undefined, 403, sub2apiBalanceBody],
    ['another billing check that is not the balance', 'sub2api', 403, { error: { message: 'daily usage limit exceeded', type: 'billing_error' } }],
    ['the same body on a status the billing re-check never uses', 'sub2api', 400, sub2apiBalanceBody],
  ] as const)('keeps the status wording for %s', async (_label, backend, status, payload) => {
    const events: AiChatStreamEvent[] = []
    const service = createAiChatService({
      credentialCoordinator: credentialCoordinator(),
      backend,
      fetchImpl: vi.fn<TestFetch>(async () => new Response(JSON.stringify(payload), {
        status,
        headers: { 'content-type': 'application/json' },
      })),
      emit: (_senderId, event) => events.push(event),
    })
    service.start(startInput())
    await service.whenIdle()
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({ type: 'error', code: 'upstream-http-error' })
    expect(events[0]).not.toMatchObject({ message: relayQuotaFailureMessages.balance })
  })

  // Claude 兼容分组排队回过心跳以后，复查没过的 JSON 不带 data: 前缀直接接在流后面（#1240 第2条）。
  const claudeGroupPings = 'data: {"type": "ping"}\n\n'.repeat(2)
  const bareBalanceJson = '{"error":{"message":"insufficient balance","type":"billing_error"}}'

  it('points the history-account site to recharging when the balance JSON follows the queue heartbeats', async () => {
    const events: AiChatStreamEvent[] = []
    const service = createAiChatService({
      credentialCoordinator: credentialCoordinator(),
      backend: 'sub2api',
      fetchImpl: vi.fn<TestFetch>(async () => sseResponse([encoder.encode(claudeGroupPings), encoder.encode(bareBalanceJson)])),
      emit: (_senderId, event) => events.push(event),
    })
    service.start(startInput())
    await service.whenIdle()
    expect(events).toEqual([expect.objectContaining({ type: 'error', code: 'upstream-http-error', message: relayQuotaFailureMessages.balance })])
    await expect(service.completeOnce({ group: 'default', model: 'gpt-5.4', messages: [{ role: 'user', content: 'hi' }] }))
      .rejects.toThrow(relayQuotaFailureMessages.balance)
  })

  it.each([
    ['the same text on new-api', undefined, bareBalanceJson],
    ['a billing check with a conflicting code', 'sub2api', '{"error":{"message":"insufficient balance","type":"billing_error","code":"API_KEY_QUOTA_EXHAUSTED"}}'],
    ['another bare billing error', 'sub2api', '{"error":{"message":"daily usage limit exceeded","type":"billing_error"}}'],
    ['text that is not JSON', 'sub2api', '{"error":{"message":"insufficient balance"'],
  ] as const)('still says the stream ended early for %s', async (_label, backend, tail) => {
    const events: AiChatStreamEvent[] = []
    const service = createAiChatService({
      credentialCoordinator: credentialCoordinator(),
      backend,
      fetchImpl: vi.fn<TestFetch>(async () => sseResponse([encoder.encode(claudeGroupPings), encoder.encode(tail)])),
      emit: (_senderId, event) => events.push(event),
    })
    service.start(startInput())
    await service.whenIdle()
    expect(events).toEqual([expect.objectContaining({ type: 'error', code: 'stream-closed', message: 'AI 服务提前结束了本次响应，请重试' })])
  })

  it('falls back to the status-only wording when the error body is oversized', async () => {
    const events: AiChatStreamEvent[] = []
    const body = JSON.stringify({ error: { message: `用户额度不足${'x'.repeat(20 * 1024)}` } })
    const service = createAiChatService({
      credentialCoordinator: credentialCoordinator(),
      fetchImpl: vi.fn<TestFetch>(async () => new Response(body, { status: 403 })),
      emit: (_senderId, event) => events.push(event),
    })
    service.start(startInput())
    await service.whenIdle()
    expect(events).toEqual([expect.objectContaining({ message: '当前密钥无权使用所选模型或分组' })])
  })

  // 服务端说清了是哪一种的，按它说下一步；原话本身不上屏（#1101 第2条、#1093 第12b条）。
  it.each([
    ['a conversation over the context window', 400,
      { error: { message: "This model's maximum context length is 128000 tokens. However, your messages resulted in 130512 tokens.", type: 'invalid_request_error', code: 'context_length_exceeded' } },
      '当前对话过长，已超过此模型单次可读取的长度。请新建对话继续，或更换支持更长内容的模型。'],
    ['a prompt the upstream calls too long', 400, { error: { message: 'prompt is too long: 210000 tokens > 200000 maximum', type: 'invalid_request_error' } },
      '当前对话过长，已超过此模型单次可读取的长度。请新建对话继续，或更换支持更长内容的模型。'],
    ['a moderation refusal', 400, { error: { message: 'Your request was rejected as a result of our safety system.', code: 'content_policy_violation' } },
      '本次内容未通过 AI 服务的安全审核，未返回回复。请调整表述后重新发送；如持续被拦截，请更换模型。'],
    ['the relay sensitive-word filter', 400, { error: { message: 'sensitive words detected', type: 'new_api_error', code: 'sensitive_words_detected' } },
      '本次内容未通过 AI 服务的安全审核，未返回回复。请调整表述后重新发送；如持续被拦截，请更换模型。'],
    ['a model the upstream does not know', 404, { error: { message: 'The model `gpt-old` does not exist or you do not have access to it.', code: 'model_not_found' } },
      '当前模型不在所选分组的可用列表中，请刷新后重新选择'],
    ['any other bad request', 400, { error: { message: 'Unsupported parameter: temperature', type: 'invalid_request_error' } },
      'AI 服务未接受本次请求（HTTP 400）。请更换模型，或将参数恢复默认后重试；如问题持续，请联系客服。'],
    ['a group without a channel for the model', 503, { error: { message: '当前分组 default 下对于模型 gpt-x 无可用渠道 (request id: r3)', type: 'new_api_error', code: 'model_not_found' } },
      '所选分组下的该模型暂不可用。请更换模型或分组后重新发送；如问题持续，请联系客服。'],
  ])('says what to do next for %s', async (_label, status, payload, expected) => {
    const events: AiChatStreamEvent[] = []
    const service = createAiChatService({
      credentialCoordinator: credentialCoordinator(),
      fetchImpl: vi.fn<TestFetch>(async () => new Response(JSON.stringify(payload), {
        status,
        headers: { 'content-type': 'application/json' },
      })),
      emit: (_senderId, event) => events.push(event),
    })
    service.start(startInput())
    await service.whenIdle()
    expect(events).toEqual([expect.objectContaining({ type: 'error', code: 'upstream-http-error', message: expected })])
  })

  it('keeps the old wording for a rejection it cannot name', async () => {
    const events: AiChatStreamEvent[] = []
    const service = createAiChatService({
      credentialCoordinator: credentialCoordinator(),
      fetchImpl: vi.fn<TestFetch>(async () => new Response('{"error":{"message":"entity too large"}}', { status: 413, headers: { 'content-type': 'application/json' } })),
      emit: (_senderId, event) => events.push(event),
    })
    service.start(startInput())
    await service.whenIdle()
    expect(events).toEqual([expect.objectContaining({ code: 'upstream-http-error', message: 'AI 服务暂时无法完成请求' })])
  })

  it.each([
    ['a gateway error page', 502, { 'content-type': 'text/html' }],
    ['an edge origin timeout', 522, { 'content-type': 'text/html' }],
    ['a managed challenge', 403, { 'content-type': 'text/html', 'cf-mitigated': 'challenge' }],
  ])('says the service is unavailable for %s instead of blaming the key', async (_label, status, headers) => {
    const events: AiChatStreamEvent[] = []
    const service = createAiChatService({
      credentialCoordinator: credentialCoordinator(),
      fetchImpl: vi.fn<TestFetch>(async () => new Response('<html>Just a moment...</html>', { status, headers })),
      emit: (_senderId, event) => events.push(event),
    })
    service.start(startInput())
    await service.whenIdle()
    expect(events).toEqual([expect.objectContaining({
      type: 'error',
      code: 'service-unavailable',
      message: networkFailureMessages.serviceUnavailable,
    })])
  })

  it('keeps a JSON 403 from the relay on the key and group wording', async () => {
    const events: AiChatStreamEvent[] = []
    const service = createAiChatService({
      credentialCoordinator: credentialCoordinator(),
      fetchImpl: vi.fn<TestFetch>(async () => new Response('{"error":{"message":"forbidden"}}', { status: 403, headers: { 'content-type': 'application/json', server: 'cloudflare' } })),
      emit: (_senderId, event) => events.push(event),
    })
    service.start(startInput())
    await service.whenIdle()
    expect(events).toEqual([expect.objectContaining({ code: 'upstream-http-error' })])
  })

  it('does not blame the login or the key when preparing the group fails because the service is down', async () => {
    const coordinator = credentialCoordinator()
    coordinator.resolveCredential = vi.fn(async () => {
      throw new Error(`${networkFailureMessages.serviceUnavailable}（HTTP 503）`)
    })
    const events: AiChatStreamEvent[] = []
    const fetchImpl = vi.fn<TestFetch>()
    const service = createAiChatService({ credentialCoordinator: coordinator, fetchImpl, emit: (_senderId, event) => events.push(event) })
    service.start(startInput())
    await service.whenIdle()
    expect(events).toEqual([expect.objectContaining({ code: 'service-unavailable' })])
    expect(fetchImpl).not.toHaveBeenCalled()
    await expect(service.completeOnce({ group: 'default', model: 'gpt-5.4', messages: [{ role: 'user', content: 'hi' }] }))
      .rejects.toThrow(networkFailureMessages.serviceUnavailable)
  })

  it('rejects media models, duplicate ownership keys, and excessive per-sender concurrency', async () => {
    const streams = Array.from({ length: 3 }, () => controlledSseResponse())
    let nextStream = 0
    const fetchImpl = vi.fn<TestFetch>(async () => streams[nextStream++].response)
    const service = createAiChatService({
      credentialCoordinator: credentialCoordinator(),
      fetchImpl,
      emit: vi.fn(),
      limits: { concurrentRequestsPerSender: 2 },
    })
    expect(() => service.start({ ...startInput(), model: 'gpt-image-2' })).toThrow('media models')
    expect(() => service.start({ ...startInput(), model: 'grok-imagine-video' })).toThrow('media models')
    service.start(startInput(1, 'a'))
    expect(() => service.start(startInput(1, 'a'))).toThrow('正在处理中')
    service.start(startInput(1, 'b'))
    expect(() => service.start(startInput(1, 'c'))).toThrow('当前窗口')
    service.dispose()
    await service.whenIdle()
  })

  it('collects a completeOnce stream without emitting to a renderer', async () => {
    const emit = vi.fn()
    const fetchImpl = vi.fn<TestFetch>(async () => sseResponse([
      encoder.encode('data: {"choices":[{"delta":{"content":"{\\"shots\\":[]}"}}]}\n\n'),
      encoder.encode('data: [DONE]\n\n'),
    ]))
    const service = createAiChatService({
      credentialCoordinator: credentialCoordinator(),
      fetchImpl,
      emit,
    })
    const text = await service.completeOnce({
      group: 'Gemini',
      model: 'gpt-5.4',
      messages: [{ role: 'user', content: '解析' }],
    })
    expect(text).toContain('shots')
    expect(emit).not.toHaveBeenCalled()
    expect(fetchImpl.mock.calls[0][1]?.credentials).toBe('omit')
    service.dispose()
  })

  // Claude (Opus 4.7, Sonnet 5 on) and GPT (5 on) answer HTTP 400 to a temperature nobody asked for, and the
  // relay caps a Claude answer at 8,192 tokens, thinking included, unless the request names its own limit.
  it.each([
    ['claude-sonnet-5', undefined, undefined, 16_000],
    ['claude-opus-5-5', undefined, undefined, 16_000],
    ['claude-3-5-haiku', undefined, undefined, undefined],
    ['gpt-6.1-sol', undefined, undefined, undefined],
    ['deepseek-flash', undefined, 0, undefined],
    ['claude-sonnet-5', 0.5, 0.5, 16_000],
  ])('sends %s only the settings it takes (customer temperature %s)', async (model, chosen, temperature, maxTokens) => {
    const fetchImpl = vi.fn<TestFetch>(async () => sseResponse([encoder.encode('data: {"choices":[{"delta":{"content":"好"}}]}\n\ndata: [DONE]\n\n')]))
    const service = createAiChatService({ credentialCoordinator: credentialCoordinator(undefined, [model]), fetchImpl, emit: vi.fn() })
    await service.completeOnce({ group: 'any', model, messages: [{ role: 'user', content: 'hi' }], ...(chosen === undefined ? {} : { parameters: { temperature: chosen } }) })
    const body = JSON.parse(String(fetchImpl.mock.calls[0][1]?.body))
    expect([body.temperature, body.max_tokens]).toEqual([temperature, maxTokens])
    service.dispose()
  })

  it('reads a canvas text node\'s pictures for the credential\'s account and sends them with the prompt', async () => {
    const fetchImpl = vi.fn<TestFetch>(async () => sseResponse([
      encoder.encode('data: {"choices":[{"delta":{"content":"一只橘猫"}}]}\n\n'),
      encoder.encode('data: [DONE]\n\n'),
    ]))
    const coordinator = credentialCoordinator()
    const service = createAiChatService({ credentialCoordinator: coordinator, fetchImpl, emit: vi.fn() })
    const assetId = 'a'.repeat(43)
    const readImages = vi.fn(async () => {
      // Read only once the credential has named the account.
      expect(coordinator.resolveCredential).toHaveBeenCalled()
      return new Map([[assetId, 'data:image/png;base64,iVBORw0KGgo=']])
    })
    const text = await service.completeOnce({
      group: 'GPT', model: 'gpt-5.4', messages: [{ role: 'user', content: '描述这张图', images: [assetId] }], readImages,
    })
    expect(text).toBe('一只橘猫')
    expect(readImages).toHaveBeenCalledWith(7, expect.any(AbortSignal))
    const body = JSON.parse(String(fetchImpl.mock.calls[0][1]?.body))
    expect(body.messages).toEqual([{ role: 'user', content: [
      { type: 'text', text: '描述这张图' },
      { type: 'image_url', image_url: { url: 'data:image/png;base64,iVBORw0KGgo=' } },
    ] }])
    service.dispose()
  })

  it('stops a canvas text request unpaid with the reader\'s own words when a picture cannot be read', async () => {
    const fetchImpl = vi.fn<TestFetch>()
    const service = createAiChatService({ credentialCoordinator: credentialCoordinator(), fetchImpl, emit: vi.fn() })
    const reports: unknown[] = []
    await expect(service.completeOnce({
      group: 'GPT', model: 'gpt-5.4', messages: [{ role: 'user', content: '描述', images: ['a'.repeat(43)] }],
      readImages: async () => { throw new Error('视觉图片单张不能超过 4 MB，当前未提交文字生成；请更换较小的图片后重试') },
      billing: { onRelayDispatch: (sent) => { reports.push(['dispatch', sent]) }, onRelayAnswer: (id) => { reports.push(['answer', id]) } },
    })).rejects.toThrow('视觉图片单张不能超过 4 MB，当前未提交文字生成；请更换较小的图片后重试')
    // An image id nobody resolved never goes out as a literal id either.
    await expect(service.completeOnce({
      group: 'GPT', model: 'gpt-5.4', messages: [{ role: 'user', content: '描述', images: ['a'.repeat(43)] }],
    })).rejects.toThrow()
    expect(fetchImpl).not.toHaveBeenCalled()
    expect(reports).toEqual([])
    service.dispose()
  })

  it('reports a completeOnce request leaving and the request id it was answered with', async () => {
    const fetchImpl = vi.fn<TestFetch>(async () => {
      const answer = sseResponse([encoder.encode('data: {"choices":[{"delta":{"content":"好"}}]}\n\n'), encoder.encode('data: [DONE]\n\n')])
      answer.headers.set('x-oneapi-request-id', 'req-parse-1')
      return answer
    })
    const service = createAiChatService({ credentialCoordinator: credentialCoordinator(), fetchImpl, emit: vi.fn() })
    const reports: unknown[] = []
    await service.completeOnce({
      group: 'Gemini', model: 'gpt-5.4', messages: [{ role: 'user', content: '解析' }],
      billing: { onRelayDispatch: (sent) => { reports.push(['dispatch', sent]) }, onRelayAnswer: (id) => { reports.push(['answer', id]) } },
    })
    expect(reports).toEqual([['dispatch', true], ['answer', 'req-parse-1']])
    service.dispose()
  })

  it.each([
    ['ERR_NAME_NOT_RESOLVED', [true, false]],
    ['ERR_INTERNET_DISCONNECTED', [true]],
  ] as const)('tracks whether a completeOnce request may have been sent after %s', async (code, expected) => {
    const fetchImpl = vi.fn<TestFetch>().mockRejectedValue(new Error(`net::${code}`))
    const service = createAiChatService({ credentialCoordinator: credentialCoordinator(), fetchImpl, emit: vi.fn() })
    const reports: unknown[] = []
    await expect(service.completeOnce({
      group: 'Gemini', model: 'gpt-5.4', messages: [{ role: 'user', content: '解析' }],
      billing: { onRelayDispatch: (sent) => { reports.push(['dispatch', sent]) }, onRelayAnswer: (id) => { reports.push(['answer', id]) } },
    })).rejects.toThrow()
    expect(fetchImpl).toHaveBeenCalledOnce()
    expect(reports).toEqual(expected.map((sent) => ['dispatch', sent]))
    service.dispose()
  })

  it('says what went wrong with the network instead of blaming the key when preparing the group fails offline', async () => {
    const coordinator = credentialCoordinator()
    coordinator.resolveCredential = vi.fn(async () => {
      throw new Error(networkFailureMessages.offline)
    })
    const events: AiChatStreamEvent[] = []
    const fetchImpl = vi.fn<TestFetch>()
    const service = createAiChatService({ credentialCoordinator: coordinator, fetchImpl, emit: (_senderId, event) => events.push(event) })
    service.start(startInput())
    await service.whenIdle()
    expect(events).toEqual([expect.objectContaining({ code: 'network-error', message: networkFailureMessages.offline })])
    await expect(service.completeOnce({ group: 'default', model: 'gpt-5.4', messages: [{ role: 'user', content: 'hi' }] }))
      .rejects.toThrow(networkFailureMessages.offline)
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  // 深查 W-2：网断了、被拦到认证页，以前都说「AI 服务返回了无法识别的数据」或笼统一句「无法连接」。
  it.each([
    ['the proxy is not running', 'net::ERR_PROXY_CONNECTION_FAILED', networkFailureMessages.proxy],
    ['the name does not resolve', 'net::ERR_NAME_NOT_RESOLVED', networkFailureMessages.dns],
    ['a captive portal cancels the redirect', 'Redirect was cancelled', networkFailureMessages.intercepted],
  ])('names the network cause when the request fails before any answer because %s', async (_label, failure, expected) => {
    const events: AiChatStreamEvent[] = []
    // Electron's net.fetch rejects with a bare Error carrying only the net:: text (no code, no cause).
    const fetchImpl = vi.fn<TestFetch>(async () => { throw new Error(failure) })
    const service = createAiChatService({ credentialCoordinator: credentialCoordinator(), fetchImpl, emit: (_senderId, event) => events.push(event) })
    service.start(startInput())
    await service.whenIdle()
    expect(events).toEqual([expect.objectContaining({ type: 'error', code: 'network-error', message: expected })])
    await expect(service.completeOnce({ group: 'default', model: 'gpt-5.4', messages: [{ role: 'user', content: 'hi' }] }))
      .rejects.toThrow(expected)
    service.dispose()
  })

  it('keeps the general connection wording for a request failure it cannot classify', async () => {
    const events: AiChatStreamEvent[] = []
    const fetchImpl = vi.fn<TestFetch>(async () => { throw new TypeError('fetch failed') })
    const service = createAiChatService({ credentialCoordinator: credentialCoordinator(), fetchImpl, emit: (_senderId, event) => events.push(event) })
    service.start(startInput())
    await service.whenIdle()
    expect(events).toEqual([expect.objectContaining({ code: 'network-error', message: '无法连接 AI 服务，请检查网络后重试' })])
    await expect(service.completeOnce({ group: 'default', model: 'gpt-5.4', messages: [{ role: 'user', content: 'hi' }] }))
      .rejects.toThrow('无法连接 AI 服务，请检查网络后重试')
    service.dispose()
  })

  it('says a web page answered when a captive portal returns 200 HTML instead of the stream', async () => {
    const events: AiChatStreamEvent[] = []
    const portal = () => new Response('<html><body>请先登录上网认证</body></html>', { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } })
    const service = createAiChatService({ credentialCoordinator: credentialCoordinator(), fetchImpl: vi.fn<TestFetch>(async () => portal()), emit: (_senderId, event) => events.push(event) })
    service.start(startInput())
    await service.whenIdle()
    expect(events).toEqual([expect.objectContaining({ code: 'network-error', message: networkFailureMessages.intercepted })])
    await expect(service.completeOnce({ group: 'default', model: 'gpt-5.4', messages: [{ role: 'user', content: 'hi' }] }))
      .rejects.toThrow(networkFailureMessages.intercepted)

    // A 200 that is neither a stream nor a web page is still something the service sent and we cannot read.
    const jsonEvents: AiChatStreamEvent[] = []
    const json = createAiChatService({
      credentialCoordinator: credentialCoordinator(),
      fetchImpl: vi.fn<TestFetch>(async () => new Response('{"id":"x"}', { status: 200, headers: { 'content-type': 'application/json' } })),
      emit: (_senderId, event) => jsonEvents.push(event),
    })
    json.start(startInput())
    await json.whenIdle()
    expect(jsonEvents).toEqual([expect.objectContaining({ code: 'invalid-stream-response', message: 'AI 服务返回了无法识别的数据' })])
    service.dispose()
    json.dispose()
  })

  it.each([
    ['the connection is reset', 'net::ERR_CONNECTION_RESET', 'network-error', networkFailureMessages.refused],
    ['the body is cut short', 'net::ERR_INCOMPLETE_CHUNKED_ENCODING', 'stream-closed', 'AI 服务提前结束了本次响应，请重试'],
  ])('keeps the received text and blames the connection, not the data, when %s mid-reply', async (_label, failure, code, expected) => {
    const events: AiChatStreamEvent[] = []
    let pulls = 0
    const fetchImpl = vi.fn<TestFetch>(async () => new Response(new ReadableStream<Uint8Array>({
      pull(controller) {
        pulls += 1
        if (pulls === 1) controller.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"前半段"}}]}\n\n'))
        else controller.error(new Error(failure))
      },
    }), { headers: { 'content-type': 'text/event-stream' } }))
    const service = createAiChatService({ credentialCoordinator: credentialCoordinator(), fetchImpl, emit: (_senderId, event) => events.push(event) })
    service.start(startInput())
    await service.whenIdle()
    expect(events).toEqual([
      expect.objectContaining({ type: 'delta', content: '前半段' }),
      expect.objectContaining({ type: 'error', code, message: expected }),
    ])
    service.dispose()
  })

  it('still reports a garbled frame as unreadable data', async () => {
    const events: AiChatStreamEvent[] = []
    const service = createAiChatService({
      credentialCoordinator: credentialCoordinator(),
      fetchImpl: vi.fn<TestFetch>(async () => sseResponse([encoder.encode('data: {not json\n\n')])),
      emit: (_senderId, event) => events.push(event),
    })
    service.start(startInput())
    await service.whenIdle()
    expect(events).toEqual([expect.objectContaining({ code: 'invalid-stream-response', message: 'AI 服务返回了无法识别的数据' })])
    service.dispose()
  })

  it('cancels a pending storyboard only for its account and rejects a changed credential before submission', async () => {
    const coordinator = credentialCoordinator()
    const fetchImpl = vi.fn<TestFetch>()
    const service = createAiChatService({ credentialCoordinator: coordinator, fetchImpl, emit: vi.fn() })
    const input = { ...startInput(), expectedUserId: 7 }
    const pending = service.completeOnce(input)
    const wrong = service.cancelUser(8)
    const stopped = service.cancelUser(7)
    const repeated = service.cancelUser(7)
    await expect(pending).rejects.toThrow('已取消')
    expect([wrong, stopped, repeated]).toEqual([0, 1, 0])
    await expect(service.completeOnce({ ...input, expectedUserId: 8 })).rejects.toThrow('账号已切换')
    expect(fetchImpl).not.toHaveBeenCalled()
    service.dispose()
  })

  it('preserves cancellation when a pending storyboard credential fails', async () => {
    const coordinator = credentialCoordinator()
    vi.mocked(coordinator.resolveCredential).mockRejectedValueOnce(new Error('unavailable'))
    const fetchImpl = vi.fn<TestFetch>()
    const service = createAiChatService({ credentialCoordinator: coordinator, fetchImpl, emit: vi.fn() })
    const pending = service.completeOnce({ ...startInput(), expectedUserId: 7 })
    expect(service.cancelUser(7)).toBe(1)
    await expect(pending).rejects.toThrow('已取消')
    expect(fetchImpl).not.toHaveBeenCalled()
    service.dispose()
  })

  it('tracks the resolved account for a completeOnce request without a preselected user', async () => {
    const stream = controlledSseResponse()
    const fetchImpl = vi.fn<TestFetch>(async () => stream.response)
    const service = createAiChatService({ credentialCoordinator: credentialCoordinator(), fetchImpl, emit: vi.fn() })
    const pending = service.completeOnce(startInput())
    const result = expect(pending).rejects.toThrow('已取消')
    await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalledOnce())
    const counts = [service.cancelUser(8), service.cancelUser(7), service.cancelAll()]
    await result
    expect(counts).toEqual([0, 1, 0])
    service.dispose()
  })

  it('stops a completeOnce request while the key is still being prepared, before anything is sent', async () => {
    const coordinator = credentialCoordinator()
    const resolveCredential = coordinator.resolveCredential
    let releaseCredential: () => void = () => undefined
    const credentialGate = new Promise<void>((resolve) => { releaseCredential = resolve })
    coordinator.resolveCredential = vi.fn(async (group: string) => {
      await credentialGate
      return resolveCredential(group)
    })
    const fetchImpl = vi.fn<TestFetch>()
    const service = createAiChatService({ credentialCoordinator: coordinator, fetchImpl, emit: vi.fn() })
    const stop = new AbortController()
    const pending = service.completeOnce({ group: 'Gemini', model: 'gpt-5.4', messages: [{ role: 'user', content: '解析' }], signal: stop.signal })
    await vi.waitFor(() => expect(coordinator.resolveCredential).toHaveBeenCalledOnce())
    stop.abort()
    releaseCredential()
    await expect(pending).rejects.toThrow('已取消')
    expect(fetchImpl).not.toHaveBeenCalled()
    service.dispose()
  })

  it('reports a completeOnce total timeout as a timeout, not as a cancel', async () => {
    const fetchImpl = vi.fn<TestFetch>(async (_input, init) => new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), { once: true })
    }))
    const service = createAiChatService({
      credentialCoordinator: credentialCoordinator(),
      fetchImpl,
      emit: vi.fn(),
      limits: { totalTimeoutMs: 5 },
    })
    await expect(service.completeOnce({ group: 'Gemini', model: 'gpt-5.4', messages: [{ role: 'user', content: '解析' }] }))
      .rejects.toThrow('本次对话超过最长处理时间')
    service.dispose()
  })

  it('does not hand back half an answer when a completeOnce stream closes without finishing', async () => {
    const fetchImpl = vi.fn<TestFetch>(async () => sseResponse([
      encoder.encode('data: {"choices":[{"delta":{"content":"{\\"shots\\":["}}]}\n\n'),
    ]))
    const service = createAiChatService({ credentialCoordinator: credentialCoordinator(), fetchImpl, emit: vi.fn() })
    await expect(service.completeOnce({ group: 'Gemini', model: 'gpt-5.4', messages: [{ role: 'user', content: '解析' }] }))
      .rejects.toThrow('AI 服务提前结束了本次响应')

    const finished = vi.fn<TestFetch>(async () => sseResponse([
      encoder.encode('data: {"choices":[{"delta":{"content":"完整"},"finish_reason":"stop"}]}\n\n'),
    ]))
    const finishing = createAiChatService({ credentialCoordinator: credentialCoordinator(), fetchImpl: finished, emit: vi.fn() })
    await expect(finishing.completeOnce({ group: 'Gemini', model: 'gpt-5.4', messages: [{ role: 'user', content: '解析' }] }))
      .resolves.toBe('完整')
    service.dispose()
    finishing.dispose()
  })

  it('does not hand back a completeOnce answer cut off at the output cap or by the content check', async () => {
    for (const [reason, cutOff] of [['length', 'length'], ['content_filter', 'filtered']] as const) {
      const fetchImpl = vi.fn<TestFetch>(async () => sseResponse([
        encoder.encode('data: {"choices":[{"delta":{"content":"{\\"shots\\":["}}]}\n\n'),
        encoder.encode(`data: {"choices":[{"delta":{},"finish_reason":"${reason}"}]}\n\n`),
        encoder.encode('data: [DONE]\n\n'),
      ]))
      const service = createAiChatService({ credentialCoordinator: credentialCoordinator(), fetchImpl, emit: vi.fn() })
      const outcome = service.completeOnce({ group: 'Gemini', model: 'gpt-5.4', messages: [{ role: 'user', content: '解析' }] })
      await expect(outcome).rejects.toBeInstanceOf(AiAnswerCutOffError)
      await expect(outcome).rejects.toMatchObject({ cutOff, message: aiAnswerCutOffMessages[cutOff] })
      expect(fetchImpl).toHaveBeenCalledOnce()
      service.dispose()
    }
  })

  it('rejects an unavailable completeOnce model before sending a request', async () => {
    const fetchImpl = vi.fn<TestFetch>()
    const service = createAiChatService({
      credentialCoordinator: credentialCoordinator(),
      fetchImpl,
      emit: vi.fn(),
    })

    await expect(service.completeOnce({
      group: 'Gemini',
      model: 'gpt-5.5',
      messages: [{ role: 'user', content: '解析' }],
    })).rejects.toThrow('当前模型不在所选分组')
    expect(fetchImpl).not.toHaveBeenCalled()
    service.dispose()
  })
})

describe('AI chat time limits for long-thinking models', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  const reasoningFrame = 'data: {"choices":[{"delta":{"reasoning_content":"想"}}]}\n\n'
  const keepAliveFrame = ': PING\n\n'
  const finishFrame = 'data: {"choices":[{"delta":{"content":"完整"},"finish_reason":"stop"}]}\n\n'

  function streamingService(stream: ReturnType<typeof controlledSseResponse>, limits: { idleTimeoutMs: number; totalTimeoutMs: number }) {
    const events: AiChatStreamEvent[] = []
    const fetchImpl = vi.fn<TestFetch>(async () => stream.response)
    const service = createAiChatService({
      credentialCoordinator: credentialCoordinator(),
      fetchImpl,
      emit: (_senderId, event) => events.push(event),
      limits,
    })
    return { events, fetchImpl, service }
  }

  it('tolerates minutes of silence while keeping every limit finite', () => {
    expect(AI_CHAT_STREAM_LIMITS.idleTimeoutMs).toBeGreaterThanOrEqual(120_000)
    expect(AI_CHAT_STREAM_LIMITS.totalTimeoutMs).toBeGreaterThanOrEqual(20 * 60_000)
    expect(AI_CHAT_STREAM_LIMITS.totalTimeoutMs).toBeLessThanOrEqual(60 * 60_000)
    expect(AI_CHAT_STREAM_LIMITS.idleTimeoutMs).toBeLessThan(AI_CHAT_STREAM_LIMITS.totalTimeoutMs)
  })

  it('keeps a stream alive while only reasoning deltas or SSE keep-alive comments arrive', async () => {
    vi.useFakeTimers()
    const stream = controlledSseResponse()
    const { events, service } = streamingService(stream, { idleTimeoutMs: 1_000, totalTimeoutMs: 60_000 })
    service.start(startInput())
    await vi.advanceTimersByTimeAsync(0)
    for (let index = 0; index < 5; index += 1) {
      stream.enqueue(reasoningFrame)
      await vi.advanceTimersByTimeAsync(800)
    }
    for (let index = 0; index < 5; index += 1) {
      stream.enqueue(keepAliveFrame)
      await vi.advanceTimersByTimeAsync(800)
    }
    expect(service.activeCount()).toBe(1)
    stream.enqueue(finishFrame)
    await vi.advanceTimersByTimeAsync(100)
    await service.whenIdle()

    expect(events.some((event) => event.type === 'error')).toBe(false)
    expect(events.at(-1)).toMatchObject({ type: 'complete' })
    const deltas = events.filter((event) => event.type === 'delta')
    expect(deltas.map((event) => event.reasoning ?? '').join('')).toBe('想想想想想')
    expect(deltas.map((event) => event.content ?? '').join('')).toBe('完整')
  })

  it('stops on real silence, keeps the partial answer, and says what was received and may be billed', async () => {
    vi.useFakeTimers()
    const runSilence = async (frames: readonly string[]) => {
      const stream = controlledSseResponse()
      const { events, fetchImpl, service } = streamingService(stream, { idleTimeoutMs: 1_000, totalTimeoutMs: 60_000 })
      service.start(startInput())
      await vi.advanceTimersByTimeAsync(0)
      for (const frame of frames) stream.enqueue(frame)
      await vi.advanceTimersByTimeAsync(999)
      expect(service.activeCount()).toBe(1)
      await vi.advanceTimersByTimeAsync(2)
      await service.whenIdle()
      expect(fetchImpl.mock.calls[0][1]?.signal?.aborted).toBe(true)
      return events
    }

    const withAnswer = await runSilence([reasoningFrame, 'data: {"choices":[{"delta":{"content":"前半段"}}]}\n\n'])
    expect(withAnswer).toEqual([
      expect.objectContaining({ type: 'delta', content: '前半段', reasoning: '想' }),
      expect.objectContaining({
        type: 'error',
        code: 'idle-timeout',
        message: '回复长时间无新内容，已停止；上方为已收到的部分，该部分可能已计费',
      }),
    ])

    const thinkingOnly = await runSilence([reasoningFrame])
    expect(thinkingOnly.at(-1)).toMatchObject({
      type: 'error',
      code: 'idle-timeout',
      message: '思考过程长时间无新内容，已停止，尚未收到正式回复；上方的思考过程可能已计费，可重新生成',
    })

    const nothing = await runSilence([keepAliveFrame])
    expect(nothing).toEqual([
      expect.objectContaining({ type: 'error', code: 'idle-timeout', message: 'AI 服务长时间未返回内容，已停止，请重试' }),
    ])
  })

  it('still enforces the total cap while keep-alives keep arriving', async () => {
    vi.useFakeTimers()
    const stream = controlledSseResponse()
    const { events, service } = streamingService(stream, { idleTimeoutMs: 1_000, totalTimeoutMs: 3_000 })
    service.start(startInput())
    await vi.advanceTimersByTimeAsync(0)
    stream.enqueue('data: {"choices":[{"delta":{"content":"开头"}}]}\n\n')
    for (let index = 0; index < 8 && service.activeCount() > 0; index += 1) {
      stream.enqueue(keepAliveFrame)
      await vi.advanceTimersByTimeAsync(500)
    }
    await service.whenIdle()
    expect(events).toEqual([
      expect.objectContaining({ type: 'delta', content: '开头' }),
      expect.objectContaining({
        type: 'error',
        code: 'total-timeout',
        message: '回复超过最长处理时间，已停止；上方为已收到的部分，该部分可能已计费',
      }),
    ])
  })

  it('keeps the user stop as a cancel, not a timeout, after part of the answer arrived', async () => {
    vi.useFakeTimers()
    const stream = controlledSseResponse()
    const { events, service } = streamingService(stream, { idleTimeoutMs: 1_000, totalTimeoutMs: 60_000 })
    service.start(startInput())
    await vi.advanceTimersByTimeAsync(0)
    stream.enqueue('data: {"choices":[{"delta":{"content":"一半"}}]}\n\n')
    await vi.advanceTimersByTimeAsync(100)
    expect(service.cancel(1, 'request-1')).toBe(true)
    await vi.advanceTimersByTimeAsync(5_000)
    expect(events.map((event) => event.type)).toEqual(['delta', 'canceled'])
  })

  it('applies the same liveness rule to completeOnce without ever returning half an answer', async () => {
    vi.useFakeTimers()
    const alive = controlledSseResponse()
    const aliveService = createAiChatService({
      credentialCoordinator: credentialCoordinator(),
      fetchImpl: vi.fn<TestFetch>(async () => alive.response),
      emit: vi.fn(),
      limits: { idleTimeoutMs: 1_000, totalTimeoutMs: 60_000 },
    })
    const finished = aliveService.completeOnce({ group: 'Gemini', model: 'gpt-5.4', messages: [{ role: 'user', content: '解析' }] })
    await vi.advanceTimersByTimeAsync(0)
    for (const frame of [reasoningFrame, keepAliveFrame, reasoningFrame, keepAliveFrame, reasoningFrame]) {
      alive.enqueue(frame)
      await vi.advanceTimersByTimeAsync(800)
    }
    alive.enqueue(finishFrame)
    await expect(finished).resolves.toBe('完整')

    const silent = controlledSseResponse()
    const silentService = createAiChatService({
      credentialCoordinator: credentialCoordinator(),
      fetchImpl: vi.fn<TestFetch>(async () => silent.response),
      emit: vi.fn(),
      limits: { idleTimeoutMs: 1_000, totalTimeoutMs: 60_000 },
    })
    const cut = silentService.completeOnce({ group: 'Gemini', model: 'gpt-5.4', messages: [{ role: 'user', content: '解析' }] })
    const cutResult = expect(cut).rejects.toThrow('AI 服务长时间未返回内容，已停止，请重试')
    await vi.advanceTimersByTimeAsync(0)
    silent.enqueue('data: {"choices":[{"delta":{"content":"{\\"shots\\":["}}]}\n\n')
    await vi.advanceTimersByTimeAsync(1_001)
    await cutResult
    aliveService.dispose()
    silentService.dispose()
  })

  it('bounds the completeOnce wait for response headers and lets a user stop end a silent read', async () => {
    vi.useFakeTimers()
    const hanging = createAiChatService({
      credentialCoordinator: credentialCoordinator(),
      fetchImpl: vi.fn<TestFetch>(async (_input, init) => new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), { once: true })
      })),
      emit: vi.fn(),
      limits: { connectionTimeoutMs: 1_000, idleTimeoutMs: 5_000, totalTimeoutMs: 60_000 },
    })
    const waiting = hanging.completeOnce({ group: 'Gemini', model: 'gpt-5.4', messages: [{ role: 'user', content: '解析' }] })
    const waitingResult = expect(waiting).rejects.toThrow('AI 服务响应较慢，本次等待已超时，请重试')
    await vi.advanceTimersByTimeAsync(1_001)
    await waitingResult

    const stream = controlledSseResponse()
    const stop = new AbortController()
    const stoppable = createAiChatService({
      credentialCoordinator: credentialCoordinator(),
      fetchImpl: vi.fn<TestFetch>(async () => stream.response),
      emit: vi.fn(),
      limits: { idleTimeoutMs: 60_000, totalTimeoutMs: 120_000 },
    })
    const stopped = stoppable.completeOnce({ group: 'Gemini', model: 'gpt-5.4', messages: [{ role: 'user', content: '解析' }], signal: stop.signal })
    const stoppedResult = expect(stopped).rejects.toThrow('已取消')
    await vi.advanceTimersByTimeAsync(0)
    stream.enqueue(reasoningFrame)
    await vi.advanceTimersByTimeAsync(10)
    stop.abort()
    await vi.advanceTimersByTimeAsync(0)
    await stoppedResult
    hanging.dispose()
    stoppable.dispose()
  })

  it('stops completeOnce requests on cancelAll, so an account switch does not wait for half an answer', async () => {
    const stream = controlledSseResponse()
    const fetchImpl = vi.fn<TestFetch>(async () => stream.response)
    const service = createAiChatService({ credentialCoordinator: credentialCoordinator(), fetchImpl, emit: vi.fn() })
    const pending = service.completeOnce({ group: 'Gemini', model: 'gpt-5.4', messages: [{ role: 'user', content: '分镜' }] })
    const result = expect(pending).rejects.toThrow('已取消')
    await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalledOnce())
    stream.enqueue(reasoningFrame)
    expect(service.cancelAll()).toBe(1)
    await result
    expect(service.cancelAll()).toBe(0)
    service.dispose()
  })
})

describe('AI chat attached images', () => {
  const first = 'A'.repeat(43)
  const second = 'B'.repeat(43)

  it('stops a stream with changed account credentials before reading images or sending', async () => {
    const fetchImpl = vi.fn<TestFetch>()
    const readChatImage = vi.fn(async () => 'data:image/png;base64,AAAA')
    const events: AiChatStreamEvent[] = []
    const service = createAiChatService({
      credentialCoordinator: credentialCoordinator(), fetchImpl, readChatImage,
      emit: (_sender, event) => events.push(event),
    })
    service.start({ ...startInput(), expectedUserId: 8, messages: [{ role: 'user', content: '看图', images: [first] }] })
    await service.whenIdle()
    expect(readChatImage).not.toHaveBeenCalled()
    expect(fetchImpl).not.toHaveBeenCalled()
    expect(events).toEqual([expect.objectContaining({ code: 'credential-error' })])
    service.dispose()
  })

  it('reads attached images for the credential account and sends them as image parts', async () => {
    const bodies: unknown[] = []
    const fetchImpl = vi.fn<TestFetch>(async (_input, init) => {
      bodies.push(JSON.parse(String(init?.body)))
      return sseResponse([encoder.encode('data: [DONE]\n\n')])
    })
    const readChatImage = vi.fn(async (_userId: number, assetId: string) => `data:image/png;base64,${assetId.slice(0, 4)}`)
    const events: AiChatStreamEvent[] = []
    const service = createAiChatService({ credentialCoordinator: credentialCoordinator(), fetchImpl, readChatImage, emit: (_senderId, event) => events.push(event) })

    service.start({ ...startInput(), messages: [{ role: 'user', content: '这是什么报错', images: [first] }] })
    await service.whenIdle()

    expect(readChatImage).toHaveBeenCalledWith(7, first)
    expect(bodies[0]).toMatchObject({
      messages: [{ role: 'user', content: [
        { type: 'text', text: '这是什么报错' },
        { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } },
      ] }],
    })
    expect(events.at(-1)).toMatchObject({ type: 'complete' })
  })

  it('keeps text-only messages as plain strings', async () => {
    const bodies: unknown[] = []
    const fetchImpl = vi.fn<TestFetch>(async (_input, init) => {
      bodies.push(JSON.parse(String(init?.body)))
      return sseResponse([encoder.encode('data: [DONE]\n\n')])
    })
    const service = createAiChatService({ credentialCoordinator: credentialCoordinator(), fetchImpl, emit: () => undefined })
    service.start(startInput())
    await service.whenIdle()
    expect(bodies[0]).toMatchObject({ messages: [{ role: 'user', content: '你好' }] })
  })

  it('stops before the paid request when an image on the turn being sent is gone', async () => {
    const fetchImpl = vi.fn<TestFetch>()
    const events: AiChatStreamEvent[] = []
    const service = createAiChatService({
      credentialCoordinator: credentialCoordinator(),
      fetchImpl,
      readChatImage: async () => { throw new Error('missing') },
      emit: (_senderId, event) => events.push(event),
    })
    service.start({ ...startInput(), messages: [{ role: 'user', content: '', images: [first] }] })
    await service.whenIdle()
    expect(fetchImpl).not.toHaveBeenCalled()
    expect(events.at(-1)).toMatchObject({ type: 'error', code: 'image-unavailable', message: expect.stringContaining('未扣费') })
  })

  it('turns an image missing from an earlier turn into a sentence instead of failing', async () => {
    const bodies: Array<{ messages: unknown[] }> = []
    const fetchImpl = vi.fn<TestFetch>(async (_input, init) => {
      bodies.push(JSON.parse(String(init?.body)))
      return sseResponse([encoder.encode('data: [DONE]\n\n')])
    })
    const service = createAiChatService({
      credentialCoordinator: credentialCoordinator(),
      fetchImpl,
      readChatImage: async (_userId, assetId) => {
        if (assetId === first) throw new Error('deleted')
        return 'data:image/jpeg;base64,BBBB'
      },
      emit: () => undefined,
    })
    service.start({ ...startInput(), messages: [
      { role: 'user', content: '', images: [first] },
      { role: 'assistant', content: '看到了' },
      { role: 'user', content: '再看这张', images: [second] },
    ] })
    await service.whenIdle()
    expect(bodies[0].messages[0]).toEqual({ role: 'user', content: '（这里原本附了 1 张图片，已经找不到了）' })
    expect(bodies[0].messages[2]).toMatchObject({ content: [{ type: 'text' }, { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,BBBB' } }] })
  })

  it('refuses images on the one-shot canvas path', async () => {
    const fetchImpl = vi.fn<TestFetch>()
    const service = createAiChatService({ credentialCoordinator: credentialCoordinator(), fetchImpl, emit: () => undefined })
    await expect(service.completeOnce({ group: 'codex-pro', model: 'gpt-5.4', messages: [{ role: 'user', content: 'x', images: [first] }] })).rejects.toThrow()
    expect(fetchImpl).not.toHaveBeenCalled()
  })
})
