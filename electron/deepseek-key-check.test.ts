import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  checkDeepSeekKey,
  DeepSeekKeyCheckError,
  deepSeekKeyFailureForStatus,
  deepSeekModelsFromResponse,
} from './deepseek-key-check'
import { deepSeekKeyMessages } from './deepseek-platform'

// 「验证密钥」只问 DeepSeek 的 /models。这里一律注入假的 fetch，不对 DeepSeek 发真请求。
const key = 'sk-deepseekfixture0123456789abcdef'
const modelList = JSON.stringify({ object: 'list', data: [{ id: 'deepseek-v4-pro', object: 'model' }, { id: 'deepseek-flash', object: 'model' }, { id: 'deepseek-flash', object: 'model' }, { id: 'deepseek-chat', object: 'model' }] })

function respond(body: BodyInit | null, init: ResponseInit = {}, url?: string): Response {
  const response = new Response(body, init)
  if (url !== undefined) Object.defineProperty(response, 'url', { value: url })
  return response
}

async function failureOf(promise: Promise<unknown>): Promise<DeepSeekKeyCheckError> {
  const error = await promise.then(() => null, (cause: unknown) => cause)
  expect(error).toBeInstanceOf(DeepSeekKeyCheckError)
  return error as DeepSeekKeyCheckError
}

afterEach(() => {
  vi.useRealTimers()
})

describe('checking a DeepSeek platform key', () => {
  it('asks only the fixed models endpoint, never follows a redirect and sends the key only in the Authorization header', async () => {
    const fetchImpl = vi.fn(async () => respond(modelList, { status: 200, headers: { 'content-type': 'application/json' } }))
    await expect(checkDeepSeekKey(key, fetchImpl)).resolves.toEqual({ models: ['deepseek-v4-pro', 'deepseek-flash'] })
    expect(fetchImpl).toHaveBeenCalledTimes(1)
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit]
    expect(url).toBe('https://api.deepseek.com/models')
    expect(init.method).toBe('GET')
    expect(init.redirect).toBe('manual')
    expect(init.signal).toBeInstanceOf(AbortSignal)
    expect(init.headers).toEqual({ Accept: 'application/json', Authorization: `Bearer ${key}` })
  })

  it('names a refused key, an empty balance and everything else as one of the confirmed sentences, keeping only the status', async () => {
    for (const [status, failure] of [[401, 'invalid'], [403, 'invalid'], [402, 'balance'], [429, 'unreachable'], [500, 'unreachable'], [503, 'unreachable'], [302, 'unreachable'], [404, 'unreachable']] as const) {
      expect(deepSeekKeyFailureForStatus(status)).toBe(failure)
      const error = await failureOf(checkDeepSeekKey(key, async () => respond(`{"error":{"message":"bad key ${key}"}}`, { status })))
      expect(error.failure).toBe(failure)
      expect(error.status).toBe(status)
      expect(error.message).toBe(deepSeekKeyMessages[failure])
      // 原话里可能夹着请求和密钥片段，错误里一个字都不带。
      expect(JSON.stringify({ ...error, message: error.message })).not.toContain(key)
    }
  })

  it('treats an answer that came from anywhere but the DeepSeek endpoint as unreachable', async () => {
    for (const url of ['https://api.deepseek.com.evil.example/models', 'https://api.deepseek.com/login', 'https://user:pass@api.deepseek.com/models', 'not a url']) {
      const error = await failureOf(checkDeepSeekKey(key, async () => respond(modelList, { status: 200 }, url)))
      expect(error.failure).toBe('unreachable')
    }
    await expect(checkDeepSeekKey(key, async () => respond(modelList, { status: 200 }, 'https://api.deepseek.com/models'))).resolves.toEqual({ models: ['deepseek-v4-pro', 'deepseek-flash'] })
  })

  it('stops reading an oversized or foreign answer and calls it unreachable', async () => {
    const huge = `{"data":[${'{"id":"deepseek-flash"},'.repeat(20_000)}{"id":"x"}]}`
    expect(huge.length).toBeGreaterThan(256 * 1024)
    expect((await failureOf(checkDeepSeekKey(key, async () => respond(huge, { status: 200 })))).failure).toBe('unreachable')
    expect((await failureOf(checkDeepSeekKey(key, async () => respond('<html>blocked</html>', { status: 200 })))).failure).toBe('unreachable')
    expect((await failureOf(checkDeepSeekKey(key, async () => respond('{"data":"nope"}', { status: 200 })))).failure).toBe('unreachable')
  })

  it('accepts a working key whose list no longer names either model', async () => {
    await expect(checkDeepSeekKey(key, async () => respond('{"object":"list","data":[{"id":"deepseek-renamed"},null,{"id":7}]}', { status: 200 }))).resolves.toEqual({ models: [] })
    expect(deepSeekModelsFromResponse('{"data":[]}')).toEqual([])
    expect(deepSeekModelsFromResponse('[]')).toBeNull()
    expect(deepSeekModelsFromResponse('null')).toBeNull()
  })

  it('gives up after ten seconds and reports what kind of network failure it was without the original text', async () => {
    vi.useFakeTimers()
    const fetchImpl = vi.fn((_url: string, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(init.signal?.reason))
    }))
    const pending = failureOf(checkDeepSeekKey(key, fetchImpl as unknown as typeof fetch))
    await vi.advanceTimersByTimeAsync(9_999)
    expect(fetchImpl).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1)
    const error = await pending
    expect(error.failure).toBe('unreachable')
    expect(error.status).toBeNull()

    vi.useRealTimers()
    const refused = await failureOf(checkDeepSeekKey(key, async () => { throw Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error(`connect ECONNREFUSED 1.2.3.4:443 ${key}`), { code: 'ECONNREFUSED' }) }) }))
    expect(refused.failure).toBe('unreachable')
    expect(refused.networkReason).toBe('refused')
    expect(refused.networkCode).toBe('ECONNREFUSED')
    expect(JSON.stringify({ ...refused, message: refused.message })).not.toContain(key)
  })
})
