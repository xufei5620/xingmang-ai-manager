import { describe, expect, it, vi } from 'vitest'
import { createAiChatService } from '../ai-chat-service'
import { createUnattendedModelClient, type UnattendedModelRequest } from './client'

const models: Record<string, string[]> = { 'claude-group': ['claude-sonnet-5'], 'codex-group': ['gpt-6.1-sol'], other: ['deepseek-flash'] }
const sse = (text: string) => new Response(`data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\ndata: [DONE]\n\n`, { headers: { 'content-type': 'text/event-stream' } })

function setup(fetchImpl: (url: string | URL, init?: RequestInit) => Promise<Response>) {
  let account: { userId: number; revision: number } | null = { userId: 7, revision: 1 }
  const fetch = vi.fn(fetchImpl)
  const listGroups = vi.fn(async () => Object.keys(models).map((name) => ({ name })))
  const listModels = vi.fn(async (group: string) => models[group] ?? [])
  const chat = createAiChatService({
    credentialCoordinator: { resolveCredential: async (group) => ({ userId: 7, group, models: models[group] ?? [], keyCreated: false, apiKey: 'fake', keyId: 1, keyName: 'k' }) },
    fetchImpl: fetch,
    emit: () => undefined,
  })
  const client = createUnattendedModelClient({ chat, listGroups, listModels, currentAccount: () => account })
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

  it('lists families without asking a model anything', async () => {
    const { client, fetch, listGroups } = setup(async () => sse(''))
    const options = await client.listOptions()
    expect(options.filter(({ available }) => available).map(({ family }) => family)).toEqual(['deepseek', 'gpt', 'claude'])
    expect(options.find(({ family }) => family === 'gemini')?.unavailableReason).toBe('暂未开放')
    await client.listOptions()
    expect(listGroups).toHaveBeenCalledTimes(1)
    expect(fetch).not.toHaveBeenCalled()
  })

  it('asks again next time when one group could not be read', async () => {
    const { client, listModels } = setup(async () => sse(''))
    listModels.mockRejectedValueOnce(new Error('offline'))
    expect((await client.listOptions()).filter(({ available }) => available)).toHaveLength(2)
    expect((await client.listOptions()).filter(({ available }) => available)).toHaveLength(3)
  })

  it('does not send when the hand-over could not be written down', async () => {
    const { client, fetch } = setup(async () => sse('好'))
    await expect(client.complete(request({ onHandedOver: async () => { throw new Error('disk full') } }))).rejects.toMatchObject({ kind: 'not-sent', message: '没能保存，任务没有开始' })
    expect(fetch).not.toHaveBeenCalled()
  })

  it('writes the hand-over before the request leaves', async () => {
    const order: string[] = []
    const { client } = setup(async () => { order.push('sent'); return sse('好') })
    await client.complete(request({ onHandedOver: async () => { order.push('written') } }))
    expect(order).toEqual(['written', 'sent'])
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
      context.setAccount({ userId: 8, revision: 2 })
      context.setAccount({ userId: 7, revision: 3 })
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
