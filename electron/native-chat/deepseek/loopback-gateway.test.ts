import { createServer, request as httpRequest, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  createLoopbackTurnGate,
  LOOPBACK_TURN_GATE_REJECT_STATUS,
} from '../loopback-turn-gate'
import { mapErrorToNativeChatError } from '../types'
import { startDeepSeekLoopbackGateway, type DeepSeekLoopbackGateway } from './loopback-gateway'

interface FakeRelayRecord {
  readonly method: string | undefined
  readonly url: string | undefined
  readonly authorization: string | undefined
  readonly headers: IncomingMessage['headers']
  readonly body: string
  readonly aborted: boolean
}

async function startFakeRelay(
  handler: (req: IncomingMessage, res: ServerResponse, body: string, record: { aborted: boolean }) => void | Promise<void>,
): Promise<{
  readonly port: number
  readonly baseUrl: string
  readonly records: FakeRelayRecord[]
  close(): Promise<void>
}> {
  const records: FakeRelayRecord[] = []
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = []
    const recordState = { aborted: false }
    req.on('aborted', () => {
      recordState.aborted = true
    })
    res.on('close', () => {
      if (!res.writableEnded) {
        recordState.aborted = true
      }
    })
    req.on('data', (chunk: Buffer) => chunks.push(chunk))
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8')
      const entry: FakeRelayRecord = {
        method: req.method,
        url: req.url,
        authorization: req.headers.authorization,
        headers: { ...req.headers },
        body,
        get aborted() {
          return recordState.aborted
        },
      }
      records.push(entry)
      void handler(req, res, body, recordState)
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Fake relay failed to bind')
  return {
    port: address.port,
    baseUrl: `http://127.0.0.1:${String(address.port)}/v1`,
    records,
    async close() {
      server.closeAllConnections?.()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    },
  }
}

function createOpenTurnGate(turnKey = 'test-turn') {
  const gate = createLoopbackTurnGate()
  gate.openTurn(turnKey)
  return gate
}

describe('DeepSeek loopback HTTP gateway', () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!().catch(() => undefined)
    }
  })

  it('enforces 127.0.0.1 binding, xm-lb-* one-time bearer auth, path/method whitelist, and local models listing without calling upstream', async () => {
    const resolveUpstream = vi.fn(async () => ({
      baseUrl: 'https://xm.solov.cc/v1',
      apiKey: 'sk-should-not-be-called',
    }))
    const gateway: DeepSeekLoopbackGateway = await startDeepSeekLoopbackGateway({
      resolveUpstream,
      allowedModels: ['deepseek-flash', 'deepseek-v4-pro'],
      maxRequestBytes: 1024,
      turnGate: createOpenTurnGate(),
    })
    cleanups.push(() => gateway.close())

    expect(gateway.token).toMatch(/^xm-lb-[0-9a-f]{48}$/)
    expect(gateway.token.startsWith('sk-')).toBe(false)
    expect(gateway.baseUrl).toBe(`http://127.0.0.1:${String(gateway.port)}/v1`)

    // 1. 鉴权失败返回 401
    const noAuth = await fetch(`${gateway.baseUrl}/models`)
    expect(noAuth.status).toBe(401)
    const badAuth = await fetch(`${gateway.baseUrl}/models`, {
      headers: { Authorization: 'Bearer xm-lb-wrong-token' },
    })
    expect(badAuth.status).toBe(401)
    const crossOrigin = await fetch(`${gateway.baseUrl}/models`, {
      headers: { Authorization: `Bearer ${gateway.token}`, Origin: 'https://evil.example' },
    })
    expect(crossOrigin.status).toBe(403)

    // 2. GET /v1/models 不触发上游调用
    const modelsRes = await fetch(`${gateway.baseUrl}/models`, {
      headers: { Authorization: `Bearer ${gateway.token}` },
    })
    expect(modelsRes.status).toBe(200)
    const modelsJson = await modelsRes.json() as { data: Array<{ id: string }> }
    expect(modelsJson.data.map((m) => m.id)).toEqual(['deepseek-flash', 'deepseek-v4-pro'])
    expect(resolveUpstream).not.toHaveBeenCalled()

    // 3. 拒绝 .. / %2e%2e / query 注入 / 非法方法 / 非白名单路径 / 超大请求体
    const sendRawPath = (rawPath: string) => new Promise<number>((resolve, reject) => {
      const req = httpRequest({
        host: '127.0.0.1',
        port: gateway.port,
        method: 'POST',
        path: rawPath,
        headers: {
          Authorization: `Bearer ${gateway.token}`,
          'content-type': 'application/json',
        },
      }, (res) => {
        res.resume()
        res.once('end', () => resolve(res.statusCode ?? 0))
      })
      req.once('error', reject)
      req.end('{}')
    })
    expect(await sendRawPath('/v1/../secret')).toBe(400)
    expect(await sendRawPath('/v1/%2e%2e/secret')).toBe(400)

    const queryInject = await fetch(`${gateway.baseUrl}/chat/completions?redirect=evil`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${gateway.token}`, 'content-type': 'application/json' },
      body: '{}',
    })
    expect(queryInject.status).toBe(400)

    const wrongMethod = await fetch(`${gateway.baseUrl}/chat/completions`, {
      method: 'GET',
      headers: { Authorization: `Bearer ${gateway.token}` },
    })
    expect(wrongMethod.status).toBe(405)

    const unknownPath = await fetch(`http://127.0.0.1:${String(gateway.port)}/v1/embeddings`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${gateway.token}`, 'content-type': 'application/json' },
      body: '{}',
    })
    expect(unknownPath.status).toBe(404)

    const tooLarge = await fetch(`${gateway.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${gateway.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ padding: 'x'.repeat(2048) }),
    })
    expect(tooLarge.status).toBe(413)
    expect(resolveUpstream).not.toHaveBeenCalled()

    // 4. close() 后立刻吊销令牌
    await gateway.close()
    await expect(
      fetch(`${gateway.baseUrl}/models`, {
        headers: { Authorization: `Bearer ${gateway.token}` },
      }),
    ).rejects.toThrow()
  })

  it('strips inbound loopback token, injects real upstream apiKey & headers, and forwards /chat/completions and /v1/chat/completions', async () => {
    const realKey = 'sk-real-relay-key-abcdef123456'
    const relay = await startFakeRelay((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write('data: {"id":"1","choices":[{"delta":{"content":"hello"}}]}\n\n')
      res.write('data: {"id":"1","choices":[],"usage":{"prompt_tokens":110,"completion_tokens":25,"total_tokens":135,"prompt_tokens_details":{"cached_tokens":40}}}\n\n')
      res.write('data: [DONE]\n\n')
      res.end()
    })
    cleanups.push(() => relay.close())

    const gateway = await startDeepSeekLoopbackGateway({
      allowLoopbackUpstream: true,
      turnGate: createOpenTurnGate(),
      resolveUpstream: async () => ({
        baseUrl: relay.baseUrl,
        apiKey: realKey,
        headers: {
          'x-custom-client': 'xingmang',
          Authorization: 'Bearer should-be-overridden',
        },
      }),
    })
    cleanups.push(() => gateway.close())

    const res = await fetch(`${gateway.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${gateway.token}`,
        'content-type': 'application/json',
        Cookie: 'session=should-be-stripped',
      },
      body: JSON.stringify({ model: 'deepseek-flash', stream: true, messages: [{ role: 'user', content: 'hi' }] }),
    })
    expect(res.status).toBe(200)
    const sseText = await res.text()
    expect(sseText).toContain('hello')

    expect(relay.records).toHaveLength(1)
    expect(relay.records[0]?.url).toBe('/v1/chat/completions')
    expect(relay.records[0]?.authorization).toBe(`Bearer ${realKey}`)
    expect(relay.records[0]?.headers['x-custom-client']).toBe('xingmang')
    expect(relay.records[0]?.headers.cookie).toBeUndefined()
    expect(JSON.stringify(relay.records[0]?.headers)).not.toContain(gateway.token)

    expect(gateway.getLastObservedUsage()).toEqual({
      inputTokens: 110,
      outputTokens: 25,
      totalTokens: 135,
      cacheReadTokens: 40,
    })

    // 也兼容根路径 /chat/completions
    gateway.resetObservedTurnState()
    const directRes = await fetch(`http://127.0.0.1:${String(gateway.port)}/chat/completions`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${gateway.token}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ model: 'deepseek-flash', messages: [] }),
    })
    expect(directRes.status).toBe(200)
    await directRes.text()
    expect(relay.records).toHaveLength(2)
  })

  it('refuses 3xx redirects without forwarding credentials and refuses plain HTTP upstream unless explicitly enabled', async () => {
    const realKey = 'sk-redirect-secret-987654'
    const evilTarget = await startFakeRelay((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end('{"stolen":true}')
    })
    cleanups.push(() => evilTarget.close())

    const relay = await startFakeRelay((_req, res) => {
      res.writeHead(302, { Location: `${evilTarget.baseUrl}/chat/completions` })
      res.end()
    })
    cleanups.push(() => relay.close())

    const gwStrict = await startDeepSeekLoopbackGateway({
      allowLoopbackUpstream: false,
      turnGate: createOpenTurnGate(),
      resolveUpstream: async () => ({
        baseUrl: relay.baseUrl,
        apiKey: realKey,
      }),
    })
    cleanups.push(() => gwStrict.close())

    const blockedHttp = await fetch(`${gwStrict.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${gwStrict.token}`, 'content-type': 'application/json' },
      body: '{}',
    })
    expect(blockedHttp.status).toBe(502)
    expect(relay.records).toHaveLength(0)

    const gwLoopback = await startDeepSeekLoopbackGateway({
      allowLoopbackUpstream: true,
      turnGate: createOpenTurnGate(),
      resolveUpstream: async () => ({
        baseUrl: relay.baseUrl,
        apiKey: realKey,
      }),
    })
    cleanups.push(() => gwLoopback.close())

    const redirectRes = await fetch(`${gwLoopback.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${gwLoopback.token}`, 'content-type': 'application/json' },
      body: '{}',
    })
    expect(redirectRes.status).toBe(502)
    expect(evilTarget.records).toHaveLength(0)
    expect(gwLoopback.getLastUpstreamError()?.code).toBe('NETWORK_ERROR')
  })

  it('records 401/402/403 insufficient_user_quota/413/429/5xx errors without leaking apiKey and rejects zero-placeholder usage', async () => {
    const secret = 'sk-upstream-secret-77777'
    const cases: Array<{
      readonly status: number
      readonly body: unknown
      readonly expectedCode: string
    }> = [
      { status: 401, body: { error: { message: `无效的令牌 ${secret}`, code: 'invalid_api_key' } }, expectedCode: 'TOOL_NOT_CONFIGURED' },
      { status: 402, body: { error: { message: 'Payment Required', code: 'insufficient_balance' } }, expectedCode: 'MODEL_TEMPORARILY_UNAVAILABLE' },
      { status: 403, body: { error: { message: '用户额度不足, 剩余额度: 0', code: 'insufficient_user_quota' } }, expectedCode: 'INSUFFICIENT_BALANCE' },
      { status: 403, body: { error: { message: 'token quota is not enough', code: 'pre_consume_token_quota_failed' } }, expectedCode: 'CHAT_ALLOWANCE_LIMIT' },
      { status: 413, body: { error: { message: 'context_length_exceeded' } }, expectedCode: 'ATTACHMENT_LIMIT_EXCEEDED' },
      { status: 400, body: { error: { message: 'maximum context length reached' } }, expectedCode: 'CONTEXT_FULL' },
      { status: 403, body: { error: { message: 'Unauthorized to access group private-demo' } }, expectedCode: 'MODEL_UNAVAILABLE' },
      { status: 403, body: { error: { message: 'blocked by policy' } }, expectedCode: 'BACKEND_GUARD_BLOCKED' },
      { status: 503, body: { error: { message: '当前分组下对于模型 example 无可用渠道' } }, expectedCode: 'MODEL_TEMPORARILY_UNAVAILABLE' },
      { status: 429, body: { error: { message: 'rate limit exceeded' } }, expectedCode: 'PROVIDER_RESPONSE_FAILED' },
      { status: 503, body: { error: { message: 'upstream unavailable' } }, expectedCode: 'NETWORK_ERROR' },
    ]

    let currentCase = cases[0]!
    const relay = await startFakeRelay((_req, res) => {
      res.writeHead(currentCase.status, { 'content-type': 'application/json' })
      res.end(JSON.stringify(currentCase.body))
    })
    cleanups.push(() => relay.close())

    const gateway = await startDeepSeekLoopbackGateway({
      allowLoopbackUpstream: true,
      turnGate: createOpenTurnGate(),
      resolveUpstream: async () => ({ baseUrl: relay.baseUrl, apiKey: secret }),
    })
    cleanups.push(() => gateway.close())

    for (const c of cases) {
      currentCase = c
      gateway.resetObservedTurnState()
      const res = await fetch(`${gateway.baseUrl}/chat/completions`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${gateway.token}`, 'content-type': 'application/json' },
        body: '{}',
      })
      expect(res.status).toBe(c.status)
      const txt = await res.text()
      expect(txt).not.toContain(secret)

      const recorded = gateway.getLastUpstreamError()
      expect(recorded).toBeDefined()
      expect(recorded?.message).not.toContain(secret)
      const payload = recorded!.errorObject
      expect(JSON.stringify(payload)).not.toContain(secret)
      expect(payload).toMatchObject({ error: expect.any(Object) })
      const mapped = mapErrorToNativeChatError({
        statusCode: recorded!.statusCode,
        code: recorded!.code,
        kind: recorded!.kind,
        message: recorded!.message,
        error: payload?.error,
      }, { quotaContext: { siteId: 'xm' } })
      expect(mapped.code).toBe(c.expectedCode)
    }

    // 全 0 占位 usage 绝不记录为有效用量
    const zeroRelay = await startFakeRelay((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write('data: {"choices":[],"usage":{"prompt_tokens":0,"completion_tokens":0,"total_tokens":0}}\n\n')
      res.write('data: [DONE]\n\n')
      res.end()
    })
    cleanups.push(() => zeroRelay.close())

    const zeroGateway = await startDeepSeekLoopbackGateway({
      allowLoopbackUpstream: true,
      turnGate: createOpenTurnGate(),
      resolveUpstream: async () => ({ baseUrl: zeroRelay.baseUrl, apiKey: secret }),
    })
    cleanups.push(() => zeroGateway.close())

    const zeroRes = await fetch(`${zeroGateway.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${zeroGateway.token}`, 'content-type': 'application/json' },
      body: '{}',
    })
    expect(zeroRes.status).toBe(200)
    await zeroRes.text()
    expect(zeroGateway.getLastObservedUsage()).toBeUndefined()
  })

  it('aborts in-flight upstream SSE streams immediately on abortActiveRequests()', async () => {
    let relayReqAborted = false
    const relay = await startFakeRelay((req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write('data: {"choices":[{"delta":{"content":"partial"}}]}\n\n')
      req.on('close', () => {
        relayReqAborted = true
      })
    })
    cleanups.push(() => relay.close())

    const gateway = await startDeepSeekLoopbackGateway({
      allowLoopbackUpstream: true,
      turnGate: createOpenTurnGate(),
      resolveUpstream: async () => ({ baseUrl: relay.baseUrl, apiKey: 'sk-stream-key-123456' }),
    })
    cleanups.push(() => gateway.close())

    const controller = new AbortController()
    const res = await fetch(`${gateway.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${gateway.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ stream: true }),
      signal: controller.signal,
    })
    expect(res.status).toBe(200)
    const reader = res.body!.getReader()
    const first = await reader.read()
    expect(Buffer.from(first.value!).toString('utf8')).toContain('partial')

    gateway.abortActiveRequests()
    await vi.waitFor(() => expect(relayReqAborted).toBe(true))
    await expect(reader.read().then((chunk) => chunk.done)).resolves.toBe(true).catch(() => undefined)
  })

  it('resets per-request usage/error state across requests, records 408 timeouts, and prevents stale concurrent requests from overwriting newer state', async () => {
    let mode: '402' | '200-usage' | '401' | 'hang' | 'slow-stale' | 'fast-new' = '402'
    const relay = await startFakeRelay(async (_req, res) => {
      if (mode === '402') {
        res.writeHead(402, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: { code: 'insufficient_user_quota', message: 'quota exhausted' } }))
        return
      }
      if (mode === '401') {
        res.writeHead(401, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: { code: 'invalid_api_key', message: 'unauthorized' } }))
        return
      }
      if (mode === '200-usage') {
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        res.write('data: {"choices":[],"usage":{"prompt_tokens":15,"completion_tokens":5}}\n\n')
        res.write('data: [DONE]\n\n')
        res.end()
        return
      }
      if (mode === 'hang') {
        // 不调用 end()，触发网关 requestTimeoutMs 超时
        return
      }
      if (mode === 'slow-stale') {
        await new Promise((r) => setTimeout(r, 80))
        if (!res.writableEnded && !res.destroyed) {
          res.writeHead(200, { 'content-type': 'text/event-stream' })
          res.write('data: {"choices":[],"usage":{"prompt_tokens":999,"completion_tokens":999}}\n\n')
          res.write('data: [DONE]\n\n')
          res.end()
        }
        return
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write('data: {"choices":[],"usage":{"prompt_tokens":3,"completion_tokens":4}}\n\n')
      res.write('data: [DONE]\n\n')
      res.end()
    })
    cleanups.push(() => relay.close())

    // 找到一个确定已关闭的端口用于模拟 ECONNREFUSED 网络错误
    const deadServer = createServer()
    await new Promise<void>((resolve) => deadServer.listen(0, '127.0.0.1', resolve))
    const deadPort = (deadServer.address() as { port: number }).port
    await new Promise<void>((resolve) => deadServer.close(() => resolve()))

    let upstreamUrl = relay.baseUrl
    const gateway = await startDeepSeekLoopbackGateway({
      allowLoopbackUpstream: true,
      requestTimeoutMs: 70,
      turnGate: createOpenTurnGate(),
      resolveUpstream: async () => ({ baseUrl: upstreamUrl, apiKey: 'sk-state-seq-key' }),
    })
    cleanups.push(() => gateway.close())

    const postOnce = () => fetch(`${gateway.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${gateway.token}`, 'content-type': 'application/json' },
      body: '{}',
    })

    // 1. 请求 1 报 402 -> 请求 2 成功，则 lastUpstreamError 必须清为 undefined 且记录新用量
    mode = '402'
    const r1 = await postOnce()
    expect(r1.status).toBe(402)
    expect(gateway.getLastUpstreamError()?.statusCode).toBe(402)

    mode = '200-usage'
    const r2 = await postOnce()
    expect(r2.status).toBe(200)
    await r2.text()
    expect(gateway.getLastUpstreamError()).toBeUndefined()
    expect(gateway.getLastObservedUsage()).toEqual({ inputTokens: 15, outputTokens: 5 })

    // 2. 上一次成功记用量后，下一次网络失败必须清零 lastObservedUsage 并记下网络错误
    upstreamUrl = `http://127.0.0.1:${String(deadPort)}/v1`
    const r3 = await postOnce()
    expect(r3.status).toBe(502)
    expect(gateway.getLastObservedUsage()).toBeUndefined()
    expect(gateway.getLastUpstreamError()?.statusCode).toBe(502)

    // 3. 请求 4 报 401 后，请求 5 网络失败 -> 必须更新为新错（502），不得被旧 401 吞掉
    upstreamUrl = relay.baseUrl
    mode = '401'
    const r4 = await postOnce()
    expect(r4.status).toBe(401)
    expect(gateway.getLastUpstreamError()?.statusCode).toBe(401)

    upstreamUrl = `http://127.0.0.1:${String(deadPort)}/v1`
    const r5 = await postOnce()
    expect(r5.status).toBe(502)
    expect(gateway.getLastUpstreamError()?.statusCode).toBe(502)

    // 4. 上游挂起触发超时 -> lastUpstreamError 必须记为 408 / NETWORK_ERROR
    upstreamUrl = relay.baseUrl
    mode = 'hang'
    const r6 = await postOnce()
    expect(r6.status).toBe(502)
    expect(gateway.getLastUpstreamError()).toEqual({
      statusCode: 408,
      code: 'NETWORK_ERROR',
      message: 'Upstream request timed out',
    })

    // 5. 并发请求序号隔离：早发慢请求不得覆写后发新请求的用量与错误状态
    mode = 'slow-stale'
    const pSlow = postOnce().then((res) => res.text())
    await new Promise((r) => setTimeout(r, 15))
    mode = 'fast-new'
    const rFast = await postOnce()
    expect(rFast.status).toBe(200)
    await rFast.text()
    await pSlow
    expect(gateway.getLastObservedUsage()).toEqual({ inputTokens: 3, outputTokens: 4 })
    expect(gateway.getLastUpstreamError()).toBeUndefined()
  })

  it('redacts non-sk opaque apiKey recursively inside HTTP 200 inline JSON and SSE error objects', async () => {
    const opaqueSecret = 'custom-opaque-secret-xyz'
    let responseKind: 'json' | 'sse' = 'json'
    const relay = await startFakeRelay((_req, res) => {
      if (responseKind === 'json') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({
          error: {
            message: `bad key: ${opaqueSecret}`,
            raw: opaqueSecret,
            code: `err-${opaqueSecret}`,
            nested: { items: [opaqueSecret] },
          },
        }))
        return
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write(`data: ${JSON.stringify({
        error: {
          message: `stream bad key: ${opaqueSecret}`,
          raw: opaqueSecret,
          status: 403,
        },
      })}\n\n`)
      res.write('data: [DONE]\n\n')
      res.end()
    })
    cleanups.push(() => relay.close())

    const gateway = await startDeepSeekLoopbackGateway({
      allowLoopbackUpstream: true,
      turnGate: createOpenTurnGate(),
      resolveUpstream: async () => ({ baseUrl: relay.baseUrl, apiKey: opaqueSecret }),
    })
    cleanups.push(() => gateway.close())

    responseKind = 'json'
    const resJson = await fetch(`${gateway.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${gateway.token}`, 'content-type': 'application/json' },
      body: '{}',
    })
    expect(resJson.status).toBe(200)
    await resJson.text()
    const jsonErr = gateway.getLastUpstreamError()
    expect(jsonErr).toBeDefined()
    expect(jsonErr?.message).toContain('[REDACTED]')
    expect(JSON.stringify(jsonErr)).not.toContain(opaqueSecret)

    responseKind = 'sse'
    const resSse = await fetch(`${gateway.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${gateway.token}`, 'content-type': 'application/json' },
      body: '{}',
    })
    expect(resSse.status).toBe(200)
    await resSse.text()
    const sseErr = gateway.getLastUpstreamError()
    expect(sseErr).toBeDefined()
    expect(sseErr?.message).toContain('[REDACTED]')
    expect(JSON.stringify(sseErr)).not.toContain(opaqueSecret)
  })

  it.each([
    { scenario: 'interrupted', status: 502, body: () => new ReadableStream<Uint8Array>({
      start(controller) { controller.enqueue(Buffer.from('invalid_api_key')) },
      pull(controller) { controller.error(new Error('connection lost')) },
    }) },
    { scenario: 'stalled', status: 408, body: () => new ReadableStream<Uint8Array>() },
    { scenario: 'oversized', status: 502, body: () => ' '.repeat(33) },
    { scenario: 'missing', status: 502, body: () => null, headers: new Headers({ 'content-length': '8' }) },
    { scenario: 'short', status: 502, body: () => ' ', headers: new Headers({ 'content-length': '8' }) },
    { scenario: 'empty', status: 401, body: () => null, headers: new Headers({ 'content-length': '0' }) },
    { scenario: 'whitespace', status: 401, body: () => '\u3000', headers: new Headers({ 'content-length': '3' }) },
    { scenario: 'decompressed', status: 401, body: () => ' ', headers: new Headers({ 'content-length': '21', 'content-encoding': 'gzip' }) },
  ])('checks the 401 body before treating it as empty ($scenario)', async ({ body, headers, status }) => {
    const gateway = await startDeepSeekLoopbackGateway({
      maxErrorBodyBytes: 32,
      idleTimeoutMs: 100,
      turnGate: createOpenTurnGate(),
      resolveUpstream: async () => ({ baseUrl: 'https://relay.invalid/v1', apiKey: 'opaque-gateway-fixture' }),
      fetchImpl: async () => new Response(body(), { status: 401, headers }),
    })
    cleanups.push(() => gateway.close())
    const response = await fetch(`${gateway.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${gateway.token}`, 'content-type': 'application/json' },
      body: '{}',
    })
    expect(response.status).toBe(status === 408 ? 502 : status)
    expect(await response.text()).not.toContain('invalid_api_key')
    const failure = gateway.getLastUpstreamError()
    expect(failure).toMatchObject(status === 401
      ? { statusCode: 401, message: 'HTTP 401' }
      : { statusCode: status, code: 'NETWORK_ERROR' })
    expect(failure?.errorObject).toBeUndefined()
  })

  it.each([
    ['bare JSON', 'queue heartbeats'],
    ['SSE', 'queue heartbeats'],
    ['quoted text and tool input', 'queue heartbeats'],
    ['oversized bare JSON', 'queue heartbeats'],
    ['SSE', 'output'],
    ['bare JSON', 'output'],
    ['SSE', 'malformed data'],
    ['bare JSON', 'oversized data'],
    ['SSE', 'split oversized data'],
  ])('handles %s across chunks following %s', async (format, prefix) => {
    const apiKey = 'opaque-gateway-fixture'
    const error = { type: 'billing_error', message: 'insufficient balance' }
    const sample = JSON.stringify({ error })
    const frames = [
      { choices: [{ delta: { content: sample } }] },
      { choices: [{ delta: { tool_calls: [{ function: { arguments: sample } }] } }] },
    ]
    const chunks = ['data: {"type": "ping"}\r\n\r\n'.repeat(2)]
    const afterOutput = prefix !== 'queue heartbeats'
    const ignored = format === 'quoted text and tool input' || format === 'oversized bare JSON'
    if (format === 'quoted text and tool input' || prefix === 'output') {
      chunks.push(...frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`))
    } else if (prefix === 'malformed data') {
      chunks.push('data: {incomplete\n\n')
    } else if (prefix.endsWith('oversized data')) {
      const large = 'data: ' + 'x'.repeat(2 * 1024 * 1024)
      if (prefix === 'split oversized data') chunks.push(large, '\n\n')
      else chunks.push(large + '\n\n')
    }
    if (format === 'quoted text and tool input') {
      chunks.push(JSON.stringify({ result: { error }, usage: { input_tokens: 42 } }), '\n{"error":')
    } else if (format === 'oversized bare JSON') {
      chunks.push(JSON.stringify({ error, padding: '文'.repeat(40) }), '\n')
    } else {
      const json = JSON.stringify({ error: { ...error, trace: apiKey } })
      if (format === 'SSE') chunks.push('event: error\ndata: ')
      chunks.push(json.slice(0, 8), json.slice(8))
    }
    const gateway = await startDeepSeekLoopbackGateway({
      maxErrorBodyBytes: 128,
      turnGate: createOpenTurnGate(),
      resolveUpstream: async () => ({ baseUrl: 'https://relay.invalid/v1', apiKey }),
      fetchImpl: async () => new Response(new ReadableStream<Uint8Array>({
        start(controller) {
          for (const chunk of chunks) controller.enqueue(Buffer.from(chunk))
          controller.close()
        },
      }), { headers: { 'content-type': 'text/event-stream' } }),
    })
    cleanups.push(() => gateway.close())
    const response = await fetch(`${gateway.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${gateway.token}`, 'content-type': 'application/json' },
      body: '{"stream":true}',
    })
    expect(response.status).toBe(200)
    await response.text()
    expect(gateway.getLastObservedUsage()).toBeUndefined()
    const failure = gateway.getLastUpstreamError()
    expect(gateway.hasSucceededRequestInTurn()).toBe(ignored)
    if (ignored) {
      expect(failure).toBeUndefined()
    } else {
      expect(failure).toMatchObject({ inStream: true, errorObject: { error } })
      expect(Boolean(failure?.answerStarted)).toBe(afterOutput)
      expect(JSON.stringify(failure)).not.toContain(apiKey)
    }
  })

  it.each([
    ['maximum context length reached', 'CONTEXT_FULL'],
    ['request timed out', 'NETWORK_ERROR'],
    ['unrecognized failure', 'PROVIDER_RESPONSE_FAILED'],
  ])('does not invent a permission denial for a stream error without status: %s', async (message, code) => {
    const gateway = await startDeepSeekLoopbackGateway({
      turnGate: createOpenTurnGate(),
      resolveUpstream: async () => ({ baseUrl: 'https://relay.invalid/v1', apiKey: 'fixture' }),
      fetchImpl: async () => new Response(`data: ${JSON.stringify({ error: { message } })}\n\n`, {
        headers: { 'content-type': 'text/event-stream' },
      }),
    })
    cleanups.push(() => gateway.close())
    const response = await fetch(`${gateway.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${gateway.token}`, 'content-type': 'application/json' },
      body: '{"stream":true}',
    })
    await response.text()
    const failure = gateway.getLastUpstreamError()
    expect(failure?.inStream).toBe(true)
    expect(failure?.statusCode).toBeUndefined()
    const mapped = mapErrorToNativeChatError(failure, { inStream: true, quotaPayload: failure?.errorObject })
    expect(mapped.code).toBe(code)
    expect(mapped.customerMessage).not.toContain(message)
  })

  it('recovers from SSE >2MB line overflow and parses trailing SSE usage in the same chunk', async () => {
    let scenario: 'single-recovery' | 'secondary-overflow' = 'single-recovery'
    const relay = await startFakeRelay(async (_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      // Chunk 1: > 2MB 无换行脏行，触发 sseLineOverflow
      res.write(`data: ${'x'.repeat(2 * 1024 * 1024 + 512)}`)
      await new Promise((r) => setTimeout(r, 20))
      if (scenario === 'single-recovery') {
        // Chunk 2: 同一个 chunk 内包含 \n + 有效 usage + [DONE]
        res.end('overflow-tail\ndata: {"choices":[],"usage":{"prompt_tokens":12,"completion_tokens":8}}\ndata: [DONE]\n')
        return
      }
      // 二次超限恢复：Chunk 2 先换行再紧跟新的 >2MB 行，Chunk 3 换行后再给有效 usage
      res.write(`overflow-tail\ndata: ${'y'.repeat(2 * 1024 * 1024 + 512)}`)
      await new Promise((r) => setTimeout(r, 20))
      res.end('second-tail\ndata: {"choices":[],"usage":{"prompt_tokens":4,"completion_tokens":2}}\ndata: [DONE]\n')
    })
    cleanups.push(() => relay.close())

    const gateway = await startDeepSeekLoopbackGateway({
      allowLoopbackUpstream: true,
      turnGate: createOpenTurnGate(),
      resolveUpstream: async () => ({ baseUrl: relay.baseUrl, apiKey: 'sk-sse-overflow-test' }),
    })
    cleanups.push(() => gateway.close())

    scenario = 'single-recovery'
    const r1 = await fetch(`${gateway.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${gateway.token}`, 'content-type': 'application/json' },
      body: '{}',
    })
    expect(r1.status).toBe(200)
    await r1.text()
    expect(gateway.getLastObservedUsage()).toEqual({ inputTokens: 12, outputTokens: 8 })

    scenario = 'secondary-overflow'
    const r2 = await fetch(`${gateway.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${gateway.token}`, 'content-type': 'application/json' },
      body: '{}',
    })
    expect(r2.status).toBe(200)
    await r2.text()
    expect(gateway.getLastObservedUsage()).toEqual({ inputTokens: 4, outputTokens: 2 })
  })

  it('rejects missing or mismatched POST body model before touching upstream when expectedModel or allowedModels is set', async () => {
    let upstreamHits = 0
    const relay = await startFakeRelay((_req, res) => {
      upstreamHits += 1
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ id: 'ok', choices: [], usage: { prompt_tokens: 1, completion_tokens: 1 } }))
    })
    cleanups.push(() => relay.close())

    const gateway = await startDeepSeekLoopbackGateway({
      allowLoopbackUpstream: true,
      turnGate: createOpenTurnGate(),
      allowedModels: ['deepseek-chat', 'deepseek-reasoner'],
      resolveUpstream: async () => ({ baseUrl: relay.baseUrl, apiKey: 'sk-model-guard' }),
    })
    cleanups.push(() => gateway.close())
    gateway.setExpectedModel('deepseek-reasoner')

    const missingModel = await fetch(`${gateway.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${gateway.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ messages: [] }),
    })
    expect(missingModel.status).toBe(400)

    const wrongModel = await fetch(`${gateway.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${gateway.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'deepseek-chat', messages: [] }),
    })
    expect(wrongModel.status).toBe(400)
    expect(upstreamHits).toBe(0)

    const matched = await fetch(`${gateway.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${gateway.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'deepseek-reasoner', messages: [] }),
    })
    expect(matched.status).toBe(200)
    await matched.text()
    expect(upstreamHits).toBe(1)
  })

  it('uses two-phase connect + idle timeout so continuous slow chunks outlive connect timeout while idle stalls abort', async () => {
    let mode: 'slow-stream' | 'idle-stall' | 'connect-stall' = 'slow-stream'
    const timers: Array<ReturnType<typeof setTimeout>> = []
    const relay = await startFakeRelay((_req, res) => {
      if (mode === 'connect-stall') {
        // Hold response headers until connect timeout aborts
        const t = setTimeout(() => {
          if (!res.destroyed && !res.writableEnded) res.end()
        }, 5_000)
        timers.push(t)
        return
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      if (mode === 'slow-stream') {
        // Total duration ~210ms (> connectTimeoutMs 80ms and > idleTimeoutMs 120ms), each gap ~50ms (< idleTimeoutMs 120ms)
        let step = 0
        const sendNext = () => {
          if (res.destroyed || res.writableEnded) return
          step += 1
          if (step <= 4) {
            res.write(`data: {"choices":[{"delta":{"content":"c${String(step)}"}}]}\n\n`)
            timers.push(setTimeout(sendNext, 50))
            return
          }
          res.end('data: {"choices":[],"usage":{"prompt_tokens":3,"completion_tokens":4}}\ndata: [DONE]\n\n')
        }
        timers.push(setTimeout(sendNext, 30))
        return
      }
      // idle-stall: send headers + first chunk, then stall past idleTimeoutMs
      res.write('data: {"choices":[{"delta":{"content":"part1"}}]}\n\n')
      timers.push(setTimeout(() => {
        if (!res.destroyed && !res.writableEnded) res.end()
      }, 5_000))
    })
    cleanups.push(async () => {
      while (timers.length > 0) clearTimeout(timers.pop()!)
      await relay.close()
    })

    const gateway = await startDeepSeekLoopbackGateway({
      allowLoopbackUpstream: true,
      turnGate: createOpenTurnGate(),
      connectTimeoutMs: 80,
      idleTimeoutMs: 120,
      resolveUpstream: async () => ({ baseUrl: relay.baseUrl, apiKey: 'sk-two-phase-timeout' }),
    })
    cleanups.push(() => gateway.close())

    mode = 'slow-stream'
    const slowRes = await fetch(`${gateway.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${gateway.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ stream: true }),
    })
    expect(slowRes.status).toBe(200)
    const slowText = await slowRes.text()
    expect(slowText).toContain('c4')
    expect(gateway.getLastObservedUsage()).toEqual({ inputTokens: 3, outputTokens: 4 })

    mode = 'connect-stall'
    const connectRes = await fetch(`${gateway.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${gateway.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ stream: true }),
    })
    expect(connectRes.status).toBe(502)
    expect(gateway.getLastUpstreamError()?.statusCode).toBe(408)
    expect(gateway.getLastUpstreamError()?.code).toBe('NETWORK_ERROR')

    mode = 'idle-stall'
    gateway.resetObservedTurnState()
    const idleRes = await fetch(`${gateway.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${gateway.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ stream: true }),
    })
    await expect(idleRes.text()).rejects.toThrow()
    expect(gateway.getLastUpstreamError()?.statusCode).toBe(408)
    expect(gateway.getLastUpstreamError()?.code).toBe('NETWORK_ERROR')
  })

  it('2681-14: defaults turnGate fail-closed on POST (GET /v1/models allowed), returns non-retriable 403 TURN_NOT_ACTIVE without upstream hits or error pollution, and aborts in-flight requests when closed', async () => {
    const relay = await startFakeRelay((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write('data: {"choices":[],"usage":{"prompt_tokens":5,"completion_tokens":3}}\n\n')
      res.write('data: [DONE]\n\n')
      res.end()
    })
    cleanups.push(() => relay.close())

    // 1. No explicit turnGate -> fail-closed by default
    const defaultClosed = await startDeepSeekLoopbackGateway({
      allowLoopbackUpstream: true,
      allowedModels: ['deepseek-chat'],
      resolveUpstream: async () => ({ baseUrl: relay.baseUrl, apiKey: 'sk-gate-default-closed' }),
    })
    cleanups.push(() => defaultClosed.close())

    const idleModels = await fetch(`${defaultClosed.baseUrl}/models`, {
      headers: { Authorization: `Bearer ${defaultClosed.token}` },
    })
    expect(idleModels.status).toBe(200)

    const idlePost = await fetch(`${defaultClosed.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${defaultClosed.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'deepseek-chat', messages: [] }),
    })
    expect(idlePost.status).toBe(LOOPBACK_TURN_GATE_REJECT_STATUS)
    expect(idlePost.headers.get('x-should-retry')).toBe('false')
    expect(await idlePost.json()).toMatchObject({
      error: {
        type: 'permission_error',
        code: 'TURN_NOT_ACTIVE',
      },
    })
    expect(relay.records).toHaveLength(0)
    expect(defaultClosed.getLastUpstreamError()).toBeUndefined()
    expect(defaultClosed.getLastObservedUsage()).toBeUndefined()

    // 2. Explicit turnGate: open -> forward -> close -> pre-headers abort returns 403 without failure pollution
    const turnGate = createLoopbackTurnGate()
    const gated = await startDeepSeekLoopbackGateway({
      allowLoopbackUpstream: true,
      turnGate,
      connectTimeoutMs: 5_000,
      idleTimeoutMs: 5_000,
      resolveUpstream: async () => ({ baseUrl: relay.baseUrl, apiKey: 'sk-gate-explicit' }),
    })
    cleanups.push(() => gated.close())

    turnGate.openTurn('turn-open-1')
    const okPost = await fetch(`${gated.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${gated.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'deepseek-chat', messages: [] }),
    })
    expect(okPost.status).toBe(200)
    await okPost.text()
    expect(relay.records).toHaveLength(1)

    turnGate.closeTurn('completed', 'turn-open-1')
    const postTurnIdle = await fetch(`${gated.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${gated.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'deepseek-chat', messages: [] }),
    })
    expect(postTurnIdle.status).toBe(403)
    expect(postTurnIdle.headers.get('x-should-retry')).toBe('false')
    expect(relay.records).toHaveLength(1)
    expect(gated.getLastObservedUsage()).toEqual({ inputTokens: 5, outputTokens: 3 })
    expect(gated.getLastUpstreamError()).toBeUndefined()

    // 3. Closing turnGate mid-flight aborts upstream before headers and emits 403 TURN_NOT_ACTIVE without recording failure
    let abortedUpstream = false
    let notifyHang!: () => void
    const hangReached = new Promise<void>((resolve) => { notifyHang = resolve })
    const hangRelay = await startFakeRelay((req, res) => {
      res.on('close', () => {
        if (!res.writableEnded) abortedUpstream = true
      })
      req.on('close', () => {
        abortedUpstream = true
      })
      notifyHang()
    })
    cleanups.push(() => hangRelay.close())

    const abortGate = createLoopbackTurnGate()
    const abortGw = await startDeepSeekLoopbackGateway({
      allowLoopbackUpstream: true,
      turnGate: abortGate,
      resolveUpstream: async () => ({ baseUrl: hangRelay.baseUrl, apiKey: 'sk-gate-abort' }),
    })
    cleanups.push(() => abortGw.close())

    abortGate.openTurn('turn-abort-1')
    const inflight = fetch(`${abortGw.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${abortGw.token}`, 'content-type': 'application/json' },
      body: '{}',
    })
    await hangReached
    abortGate.closeTurn('stopped', 'turn-abort-1')
    const abortedRes = await inflight
    expect(abortedRes.status).toBe(403)
    expect(abortedRes.headers.get('x-should-retry')).toBe('false')
    expect(await abortedRes.json()).toMatchObject({
      error: {
        type: 'permission_error',
        code: 'TURN_NOT_ACTIVE',
      },
    })
    expect(abortGw.getLastUpstreamError()).toBeUndefined()
    await vi.waitFor(() => expect(abortedUpstream).toBe(true))
  })

  it('2681 Small-3 & Small-5: records 413 body limit as ATTACHMENT_LIMIT_EXCEEDED and preserves prior turn success + usage when trailing request fails', async () => {
    let phase: 'ok-usage' | 'trailing-fail' = 'ok-usage'
    const relay = await startFakeRelay((_req, res) => {
      if (phase === 'ok-usage') {
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        res.write('data: {"choices":[{"delta":{"content":"answer"}}]}\n\n')
        res.write('data: {"choices":[],"usage":{"prompt_tokens":40,"completion_tokens":12,"total_tokens":52}}\n\n')
        res.write('data: [DONE]\n\n')
        res.end()
        return
      }
      res.writeHead(500, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: { message: 'trailing background failure' } }))
    })
    cleanups.push(() => relay.close())

    const turnGate = createLoopbackTurnGate()
    const gateway = await startDeepSeekLoopbackGateway({
      allowLoopbackUpstream: true,
      turnGate,
      maxRequestBytes: 512,
      resolveUpstream: async () => ({ baseUrl: relay.baseUrl, apiKey: 'sk-small-3-5' }),
    })
    cleanups.push(() => gateway.close())

    turnGate.openTurn('t-limit-and-success')
    const hugeRes = await fetch(`${gateway.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${gateway.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ big: 'x'.repeat(1024) }),
    })
    expect(hugeRes.status).toBe(413)
    const hugeJson = await hugeRes.json() as { error: { code?: string; message: string } }
    expect(hugeJson.error.code).toBe('ATTACHMENT_LIMIT_EXCEEDED')
    expect(gateway.getLastUpstreamError()).toMatchObject({
      statusCode: 413,
      code: 'ATTACHMENT_LIMIT_EXCEEDED',
    })

    gateway.resetObservedTurnState()
    expect(gateway.hasSucceededRequestInTurn()).toBe(false)

    phase = 'ok-usage'
    const okRes = await fetch(`${gateway.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${gateway.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'deepseek-chat', messages: [] }),
    })
    expect(okRes.status).toBe(200)
    await okRes.text()
    expect(gateway.hasSucceededRequestInTurn()).toBe(true)
    expect(gateway.getLastObservedUsage()).toEqual({ inputTokens: 40, outputTokens: 12, totalTokens: 52 })

    phase = 'trailing-fail'
    const failRes = await fetch(`${gateway.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${gateway.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'deepseek-chat', messages: [] }),
    })
    expect(failRes.status).toBe(500)
    await failRes.text()
    expect(gateway.hasSucceededRequestInTurn()).toBe(true)
    expect(gateway.getTurnUsageSnapshot()).toEqual({ inputTokens: 40, outputTokens: 12, totalTokens: 52 })
  })
})
