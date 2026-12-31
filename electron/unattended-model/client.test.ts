import fc from 'fast-check'
import { describe, expect, it, vi } from 'vitest'
import { createAiChatService } from '../ai-chat-service'
import { AI_CHAT_LIMITS } from '../ai-chat-protocol'
import { ChatKeyQuotaExhaustedError } from '../chat-credential-coordinator'
import { relayQuotaFailureMessages } from '../relay-quota-failure'
import { deepSeekOffMessage } from '../remote-features'
import { createUnattendedModelClient, unattendedModelLimits, type UnattendedModelRequest } from './client'

const models: Record<string, string[]> = { 'claude-group': ['claude-sonnet-5'], 'codex-group': ['gpt-6.1-sol'], other: ['deepseek-flash'] }
const sse = (text: string) => new Response(`data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\ndata: [DONE]\n\n`, { headers: { 'content-type': 'text/event-stream' } })

function setup(fetchImpl: (url: string | URL, init?: RequestInit) => Promise<Response>, backend?: 'sub2api', isDeepSeekOff?: () => Promise<boolean>) {
  let account: { userId: number; epoch: number } | null = { userId: 7, epoch: 1 }
  const fetch = vi.fn(fetchImpl)
  const listGroups = vi.fn(async () => Object.keys(models).map((name) => ({ name })))
  const listModels = vi.fn(async (group: string) => models[group] ?? [])
  const chat = createAiChatService({
    credentialCoordinator: { resolveCredential: async (group) => ({ userId: 7, group, models: models[group] ?? [], keyCreated: false, apiKey: 'fake', keyId: 1, keyName: 'k' }) },
    fetchImpl: fetch,
    ...(backend && { backend }),
    emit: () => undefined,
  })
  const client = createUnattendedModelClient({ chat, listGroups, listModels, currentAccount: () => account, isDeepSeekOff })
  return { client, fetch, listGroups, listModels, setAccount: (next: typeof account) => { account = next } }
}

const request = (change: Partial<UnattendedModelRequest> = {}): UnattendedModelRequest => ({
  family: 'deepseek', messages: [{ role: 'user', content: '材料' }], signal: new AbortController().signal, onHandedOver: async () => undefined, ...change,
})

describe('unattended model client', () => {
  it('sends one request with no tools and returns the whole answer', async () => {
    const { client, fetch } = setup(async () => sse('好'))
    await expect(client.complete(request())).resolves.toBe('好')
    expect(fetch).toHaveBeenCalledTimes(1)
    const body = JSON.parse(String(fetch.mock.calls[0]?.[1]?.body))
    expect(body.model).toBe('deepseek-flash')
    for (const key of ['tools', 'functions', 'tool_choice', 'web_search_options']) expect(body).not.toHaveProperty(key)
  })

  // The relay fills in 8,192 for Claude when nothing is written, thinking included: a paid answer then breaks off unread.
  it.each([
    ['claude', undefined, 16_000],
    ['claude', 23_000, 23_000],
    ['claude', 90_000, 32_000],
    ['deepseek', 23_000, undefined],
    ['gpt', 23_000, undefined],
  ] as const)('gives %s room for an answer of %s tokens', async (family, answerTokens, expected) => {
    const { client, fetch } = setup(async () => sse('好'))
    await client.complete(request({ family, answerTokens }))
    const body = JSON.parse(String(fetch.mock.calls[0]?.[1]?.body))
    expect(body.max_tokens).toBe(expected)
  })

  it('lists families without asking a model anything', async () => {
    const { client, fetch, listGroups } = setup(async () => sse(''))
    const options = await client.listOptions()
    expect(options.filter(({ available }) => available).map(({ family }) => family)).toEqual(['deepseek', 'gpt', 'claude'])
    expect(options.find(({ family }) => family === 'gemini')?.unavailableReason).toBe('暂未开放')
    await client.listOptions()
    expect(listGroups).toHaveBeenCalledTimes(1)
    expect(fetch).not.toHaveBeenCalled()
  })

  it('offers the other families and sends DeepSeek nothing while it is switched off', async () => {
    let off = true
    const { client, fetch } = setup(async () => sse('好'), undefined, async () => off)
    const options = await client.listOptions()
    expect(options.filter(({ available }) => available).map(({ family }) => family)).toEqual(['gpt', 'claude'])
    expect(options.find(({ family }) => family === 'deepseek')?.unavailableReason).toBe('已暂时停用')
    await expect(client.complete(request())).rejects.toMatchObject({ kind: 'not-sent', reason: 'unavailable', message: deepSeekOffMessage })
    expect(fetch).not.toHaveBeenCalled()
    off = false
    await expect(client.complete(request())).resolves.toBe('好')
  })

  it('sends and records nothing when DeepSeek is switched off right before the request leaves', async () => {
    let asked = 0
    const { client, fetch } = setup(async () => sse('好'), undefined, async () => { asked += 1; return asked > 1 })
    const onHandedOver = vi.fn(async () => undefined)
    await expect(client.complete(request({ onHandedOver }))).rejects.toMatchObject({ kind: 'not-sent', reason: 'unavailable', message: deepSeekOffMessage })
    expect(onHandedOver).not.toHaveBeenCalled()
    expect(fetch).not.toHaveBeenCalled()
  })

  it('never reads a second group after the account changes during a successful or failed lookup', async () => {
    await fc.assert(fc.asyncProperty(fc.integer({ min: 1, max: 20 }), fc.boolean(), async (userId, failed) => {
      const { client, listModels, setAccount, fetch } = setup(async () => sse(''))
      listModels.mockImplementationOnce(async () => {
        setAccount({ userId, epoch: 2 })
        if (failed) throw new Error('offline')
        return []
      })
      const pending = client.complete(request()).catch((error: unknown) => error)
      const outcome = await pending
      expect(listModels).toHaveBeenCalledOnce()
      expect(outcome).toMatchObject({ kind: 'not-sent', reason: 'canceled' })
      expect(fetch).not.toHaveBeenCalled()
    }))
  })

  it('does not start a catalog lookup for an already canceled request', async () => {
    const { client, listGroups, listModels, fetch } = setup(async () => sse(''))
    await expect(client.complete(request({ signal: AbortSignal.abort() }))).rejects.toMatchObject({ kind: 'not-sent', reason: 'canceled' })
    expect(listGroups).not.toHaveBeenCalled()
    expect(listModels).not.toHaveBeenCalled()
    expect(fetch).not.toHaveBeenCalled()
  })

  it('never falls through to another group when the usual one could not be read', async () => {
    const { client, listModels, fetch } = setup(async () => sse('好'))
    listModels.mockRejectedValueOnce(new Error('offline'))
    const options = await client.listOptions()
    expect(options.filter(({ available }) => available).length).toBeLessThan(3)
    expect(options.some(({ unavailableReason }) => unavailableReason === '暂时没读到，请重试')).toBe(true)
    expect((await client.listOptions()).filter(({ available }) => available)).toHaveLength(3)
    const unread = setup(async () => sse('好'))
    unread.listModels.mockRejectedValue(new Error('offline'))
    await expect(unread.client.complete(request())).rejects.toMatchObject({ kind: 'not-sent', message: '暂时没读到，请重试' })
    expect(unread.fetch).not.toHaveBeenCalled()
    expect(fetch).not.toHaveBeenCalled()
  })

  it('keeps a key limit local to the affected group and reads it again after the limit changes', async () => {
    const { client, listModels, fetch } = setup(async () => sse('好'))
    listModels.mockImplementation(async (group) => {
      if (group === 'codex-group') throw new ChatKeyQuotaExhaustedError()
      // 别的分组也有 GPT，不能在首选分组额度用完时改用它。
      return [...(models[group] ?? []), 'gpt-6.1-sol']
    })
    const onHandedOver = vi.fn(async () => undefined)
    const [options] = await Promise.all([
      client.listOptions(),
      expect(client.complete(request({ family: 'gpt', onHandedOver }))).rejects.toMatchObject({
        kind: 'not-sent', reason: 'other', message: relayQuotaFailureMessages.keyLimit,
      }),
    ])
    expect(options.find(({ family }) => family === 'gpt')).toMatchObject({ available: false, unavailableReason: relayQuotaFailureMessages.keyLimit })
    expect(options.find(({ family }) => family === 'claude')).toMatchObject({ available: true, unavailableReason: null })
    expect(listModels.mock.calls.filter(([group]) => group === 'codex-group')).toHaveLength(1)
    expect(onHandedOver).not.toHaveBeenCalled()
    expect(fetch).not.toHaveBeenCalled()
    listModels.mockImplementation(async (group) => models[group] ?? [])
    await expect(client.complete(request({ family: 'gpt', onHandedOver }))).resolves.toBe('好')
    expect(onHandedOver).toHaveBeenCalledWith({ group: 'codex-group', model: 'gpt-6.1-sol' })
    expect(fetch).toHaveBeenCalledTimes(1)
  })

  it('refuses material over its own limit before asking anything', async () => {
    expect(unattendedModelLimits.messageLength).toBeLessThanOrEqual(AI_CHAT_LIMITS.messageLength)
    expect(unattendedModelLimits.totalLength).toBeLessThanOrEqual(AI_CHAT_LIMITS.totalMessageLength)
    expect(unattendedModelLimits.messages).toBeLessThanOrEqual(AI_CHAT_LIMITS.messageCount)
    const { client, fetch, listGroups } = setup(async () => sse('好'))
    for (const messages of [[{ role: 'user' as const, content: '长'.repeat(40_001) }], Array.from({ length: 4 }, () => ({ role: 'user' as const, content: '长'.repeat(30_001) }))]) {
      await expect(client.complete(request({ messages }))).rejects.toMatchObject({ kind: 'not-sent', message: '材料过长，请减少' })
    }
    expect(listGroups).not.toHaveBeenCalled()
    expect(fetch).not.toHaveBeenCalled()
  })

  it('does not call an empty answer a success', async () => {
    const { client } = setup(async () => new Response('data: {"choices":[{"delta":{"tool_calls":[{"index":0}]},"finish_reason":"tool_calls"}]}\n\n', { headers: { 'content-type': 'text/event-stream' } }))
    await expect(client.complete(request())).rejects.toMatchObject({ kind: 'unknown', message: 'AI 没有给出回答' })
  })

  it('reports not sent when the customer stops while the hand-over is being written', async () => {
    const controller = new AbortController()
    const { client, fetch } = setup(async () => sse('好'))
    await expect(client.complete(request({ signal: controller.signal, onHandedOver: async () => controller.abort() }))).rejects.toMatchObject({ kind: 'not-sent', reason: 'canceled' })
    expect(fetch).not.toHaveBeenCalled()
  })

  it('recognises a low balance that arrives inside a started stream', async () => {
    const { client } = setup(async () => new Response(`data: ${JSON.stringify({ error: { type: 'billing_error', message: 'Insufficient balance' } })}\n\n`, { headers: { 'content-type': 'text/event-stream' } }), 'sub2api')
    await expect(client.complete(request())).rejects.toMatchObject({ kind: 'rejected', reason: 'insufficient-balance' })
  })

  it.each([
    [402, {}, 'unavailable', '这个模型暂时用不了'],
    [403, { code: 'insufficient_user_quota', message: '订阅额度不足或未配置订阅: no active subscription' }, 'subscription-limit', '没有生效的订阅'],
    [403, { code: 'insufficient_user_quota', message: '订阅额度已用完' }, 'subscription-limit', '订阅额度已用完'],
    [403, { code: 'insufficient_user_quota', message: '上游渠道用户额度不足' }, 'unavailable', '这个模型暂时用不了'],
    [403, { code: 'insufficient_user_quota' }, 'unavailable', '这个模型暂时用不了'],
    [429, { code: 'insufficient_quota', message: '上游渠道额度不足' }, 'unavailable', '这个模型暂时用不了'],
    [429, { type: 'upstream_error', code: 'insufficient_quota' }, 'unavailable', '这个模型暂时用不了'],
    [429, { message: 'Provider quota exceeded' }, 'unavailable', '这个模型暂时用不了'],
    [429, { message: '上游额度已用完' }, 'unavailable', '这个模型暂时用不了'],
    [429, { message: 'upstream rate limited' }, 'other', '请求过于频繁'],
    [429, { message: 'rate limited' }, 'other', '请求过于频繁'],
  ] as const)('keeps bot and mail rejections off the wallet path for HTTP %s %j', async (status, error, reason, message) => {
    const { client, fetch } = setup(async () => new Response(JSON.stringify({ error }), { status, headers: { 'content-type': 'application/json' } }))
    await expect(client.complete(request())).rejects.toMatchObject({ kind: 'rejected', reason, message: expect.stringContaining(message) })
    expect(fetch).toHaveBeenCalledOnce()
  })

  it('checks the active site before offering to top up and keeps weekly limits separate', async () => {
    const refused = (error: object, backend?: 'sub2api') => setup(async () =>
      new Response(JSON.stringify({ error }), { status: 403, headers: { 'content-type': 'application/json' } }), backend).client.complete(request())
    const balance = { code: 'INSUFFICIENT_BALANCE', message: 'Insufficient account balance' }
    await expect(refused(balance, 'sub2api')).rejects.toMatchObject({ kind: 'rejected', reason: 'insufficient-balance' })
    await expect(refused(balance)).rejects.toMatchObject({ kind: 'rejected', reason: 'unavailable' })
    await expect(refused({ type: 'billing_error', message: 'weekly usage limit exceeded' }, 'sub2api'))
      .rejects.toMatchObject({ kind: 'rejected', reason: 'subscription-limit', message: expect.stringContaining('每周') })
  })

  it('does not send when the hand-over could not be written down', async () => {
    const { client, fetch } = setup(async () => sse('好'))
    await expect(client.complete(request({ onHandedOver: async () => { throw new Error('disk full') } }))).rejects.toMatchObject({ kind: 'not-sent', message: '无法保存运行记录，本次未发送', cause: { message: 'disk full' } })
    expect(fetch).not.toHaveBeenCalled()
  })

  it('writes the hand-over before the request leaves', async () => {
    const order: string[] = []
    const { client } = setup(async () => { order.push('sent'); return sse('好') })
    await client.complete(request({ onHandedOver: async ({ group, model }) => { order.push(`${group}/${model}`) } }))
    expect(order).toEqual(['other/deepseek-flash', 'sent'])
  })

  it('tells a refusal, a lost answer and a low balance apart, and never sends again', async () => {
    const refused = setup(async () => new Response('{"error":{"message":"bad"}}', { status: 400, headers: { 'content-type': 'application/json' } }))
    await expect(refused.client.complete(request())).rejects.toMatchObject({ kind: 'rejected', reason: 'other' })
    expect(refused.fetch).toHaveBeenCalledTimes(1)
    const broke = setup(async () => new Response('{"error":{"message":"用户额度不足","code":"insufficient_user_quota"}}', { status: 403, headers: { 'content-type': 'application/json' } }))
    await expect(broke.client.complete(request())).rejects.toMatchObject({ kind: 'rejected', reason: 'insufficient-balance' })
    const lost = setup(async () => new Response('data: {"choices":[{"delta":{"content":"半"}}]}\n\n', { headers: { 'content-type': 'text/event-stream' } }))
    await expect(lost.client.complete(request())).rejects.toMatchObject({ kind: 'unknown' })
    expect(lost.fetch).toHaveBeenCalledTimes(1)
    const reset = setup(async () => { throw new TypeError('socket closed') })
    await expect(reset.client.complete(request())).rejects.toMatchObject({ kind: 'unknown' })
  })

  it.each([[400, 'rejected'], [401, 'rejected'], [429, 'rejected'], [408, 'unknown'], [500, 'unknown'], [502, 'unknown'], [503, 'unknown'], [504, 'unknown'], [524, 'unknown']] as const)('calls HTTP %d %s, because a gateway timeout may still be billed', async (status, kind) => {
    const { client, fetch } = setup(async () => new Response('{"error":{"message":"bad"}}', { status, headers: { 'content-type': 'application/json' } }))
    await expect(client.complete(request())).rejects.toMatchObject({ kind })
    expect(fetch).toHaveBeenCalledTimes(1)
  })

  it('treats the relay saying it has no channel as a refusal, but not a gateway page', async () => {
    const own = setup(async () => new Response(JSON.stringify({ error: { message: '当前分组 x 下对于模型 y 无可用渠道' } }), { status: 503, headers: { 'content-type': 'application/json' } }))
    await expect(own.client.complete(request())).rejects.toMatchObject({ kind: 'rejected' })
    const gateway = setup(async () => new Response('<html>524: A timeout occurred</html>', { status: 524, headers: { 'content-type': 'text/html' } }))
    await expect(gateway.client.complete(request())).rejects.toMatchObject({ kind: 'unknown' })
  })

  it.each([[403, '该令牌无权访问模型 y'], [503, '当前分组 x 下对于模型 y 无可用渠道']] as const)('calls the model unavailable on HTTP %d and reads the list again next time', async (status, message) => {
    const { client, fetch, listModels } = setup(async () => new Response(JSON.stringify({ error: { message } }), { status, headers: { 'content-type': 'application/json' } }))
    await expect(client.complete(request())).rejects.toMatchObject({ kind: 'rejected', reason: 'unavailable' })
    expect(fetch).toHaveBeenCalledTimes(1)
    const read = listModels.mock.calls.length
    await client.listOptions()
    expect(listModels.mock.calls.length).toBeGreaterThan(read)
  })

  it.each([
    [400, { message: '模型 private-model 不存在' }, undefined],
    [404, { code: 'model_not_found', message: 'private-model' }, 'sub2api'],
    [404, { message: 'The model `private-model-1.5` does not exist' }, undefined],
    [400, { code: 'model_not_found', message: 'private-model' }, 'sub2api'],
    [403, { message: 'No permission to access model private-model' }, undefined],
    [403, { message: '无权访问 private-model 分组' }, 'sub2api'],
    [403, { code: 'model_not_found', message: 'private-model' }, undefined],
    [403, { message: 'Project does not have access to model private-model' }, undefined],
    [403, { message: '没有权限使用该模型' }, 'sub2api'],
    [404, { message: '该模型未找到' }, undefined],
    [400, { message: 'The model `private-model-1.5` does not exist or you do not have access to it.' }, undefined],
  ] as const)('refreshes the model list only on the next lookup after an explicit rejection (%s %j)', async (status, error, backend) => {
    const { client, fetch, listGroups } = setup(async () => Response.json({ error }, { status }), backend)
    const pending = client.complete(request())
    await expect(pending).rejects.toMatchObject({ kind: 'rejected', reason: 'unavailable' })
    await expect(pending).rejects.not.toThrow('private-model')
    expect(listGroups).toHaveBeenCalledOnce()
    await client.listOptions()
    expect(listGroups).toHaveBeenCalledTimes(2)
    expect(fetch).toHaveBeenCalledOnce()
  })

  it('treats a missing model field as a broken request, whatever the wording says', async () => {
    const error = { code: 'missing_required_parameter', param: 'model', message: 'model not found' }
    const { client } = setup(async () => Response.json({ error }, { status: 400 }))
    await expect(client.complete(request())).rejects.toMatchObject({ kind: 'rejected', reason: 'other' })
  })

  it.each([
    [403, 'IP access denied', undefined],
    [403, '访问受限，请联系管理员', 'sub2api'],
    [404, 'Route not found', 'sub2api'],
    [404, 'Model loaded. File not found', undefined],
    [400, '模型参数不存在', 'sub2api'],
    [400, 'maximum context length exceeded', undefined],
    [400, 'Required model parameter not found', undefined],
    [400, 'Missing required parameter: model not found', 'sub2api'],
    [400, 'model field not found', undefined],
    [403, 'Project does not have access to this IP range', undefined],
  ] as const)('does not suggest another model for an unrelated refusal (%s %s)', async (status, message, backend) => {
    const { client, fetch, listGroups } = setup(async () => Response.json({ error: { message } }, { status }), backend)
    await expect(client.complete(request())).rejects.toMatchObject({ kind: 'rejected', reason: 'other' })
    await client.listOptions()
    expect(listGroups).toHaveBeenCalledOnce()
    expect(fetch).toHaveBeenCalledOnce()
  })

  it('does not blame the model for a protection page', async () => {
    const { client } = setup(async () => new Response('<html>Just a moment...</html>', { status: 403, headers: { 'content-type': 'text/html' } }))
    await expect(client.complete(request())).rejects.toMatchObject({ reason: 'other' })
  })

  it('does not blame the model for a key that is renewed on the next request', async () => {
    const { client } = setup(async () => new Response('{"error":{"message":"无效的令牌"}}', { status: 401, headers: { 'content-type': 'application/json' } }))
    await expect(client.complete(request())).rejects.toMatchObject({ kind: 'rejected', reason: 'other' })
  })

  it('waits three minutes for the first sign of an answer, then calls the outcome unknown', async () => {
    vi.useFakeTimers()
    try {
      const { client, fetch } = setup((_url, init) => new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new Error('aborted')))
      }))
      const settled = vi.fn()
      const outcome = client.complete(request()).catch((error: unknown) => { settled(); return error })
      await vi.advanceTimersByTimeAsync(179_000)
      expect(settled).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(2_000)
      expect(await outcome).toMatchObject({ kind: 'unknown', reason: 'other' })
      expect(fetch).toHaveBeenCalledTimes(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it('refuses a family the account cannot use', async () => {
    const { client, fetch } = setup(async () => sse('好'))
    await expect(client.complete(request({ family: 'gemini' }))).rejects.toMatchObject({ kind: 'not-sent', reason: 'unavailable' })
    expect(fetch).not.toHaveBeenCalled()
  })

  it('stops at once and calls the outcome unknown once the request has left', async () => {
    const controller = new AbortController()
    const { client } = setup((_url, init) => new Promise((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(new Error('aborted')))
      controller.abort()
    }))
    await expect(client.complete(request({ signal: controller.signal }))).rejects.toMatchObject({ kind: 'unknown', reason: 'canceled' })
  })

  it('drops an answer that arrives after switching account and back', async () => {
    const context = setup(async () => {
      context.setAccount({ userId: 8, epoch: 2 })
      context.setAccount({ userId: 7, epoch: 3 })
      return sse('旧账号的回答')
    })
    await expect(context.client.complete(request())).rejects.toMatchObject({ kind: 'unknown', reason: 'canceled' })
  })

  it('does nothing while signed out', async () => {
    const { client, fetch, listGroups, setAccount } = setup(async () => sse('好'))
    setAccount(null)
    await expect(client.complete(request())).rejects.toMatchObject({ kind: 'not-sent', reason: 'signed-out' })
    expect(listGroups).not.toHaveBeenCalled()
    expect(fetch).not.toHaveBeenCalled()
  })
})
