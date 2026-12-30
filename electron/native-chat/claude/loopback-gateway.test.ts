import http from 'node:http'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createLoopbackTurnGate } from '../loopback-turn-gate'
import { startFakeAnthropicRelay, type FakeAnthropicRelayServer } from './fake-claude-cli.test-support'
import {
  classifyUpstreamError,
  redactUnknownValue,
  resolveUpstreamUrl,
  sanitizeInboundPath,
  startClaudeLoopbackGateway,
  type ClaudeLoopbackGateway,
} from './loopback-gateway'

const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!
    await fn().catch(() => undefined)
  }
})

describe('claude loopback-gateway', () => {
  it('enforces all 6 protections: Origin 403, Bearer & x-api-key SHA-256 auth + instant close revocation, path & header sanitation, upstream validation & redirect error', async () => {
    const relay: FakeAnthropicRelayServer = await startFakeAnthropicRelay()
    cleanups.push(() => relay.close())

    const evilServer = http.createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true }))
    })
    await new Promise<void>((resolve) => evilServer.listen(0, '127.0.0.1', () => resolve()))
    const evilAddr = evilServer.address()
    if (!evilAddr || typeof evilAddr === 'string') throw new Error('Failed binding evil server')
    let evilHitCount = 0
    evilServer.on('request', () => {
      evilHitCount += 1
    })
    cleanups.push(
      () =>
        new Promise((resolve) => {
          evilServer.close(() => resolve())
        }),
    )

    const realKey = 'sk-ant-real-secret-key-abc123456'
    const turnGate = createLoopbackTurnGate()
    turnGate.openTurn('req-test-protections')
    const gateway: ClaudeLoopbackGateway = await startClaudeLoopbackGateway({
      resolveCredentials: () => ({ baseUrl: relay.baseUrl, apiKey: realKey }),
      allowLoopbackUpstream: true,
      turnGate,
    })
    cleanups.push(() => gateway.close())

    const originRes = await fetch(`${gateway.baseUrl}/v1/messages`, {
      method: 'POST',
      headers: {
        Origin: 'https://evil.example',
        Authorization: `Bearer ${gateway.token}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ model: 'claude-sonnet-4-6', messages: [] }),
    })
    expect(originRes.status).toBe(403)
    expect(relay.records).toHaveLength(0)

    const unauthRes = await fetch(`${gateway.baseUrl}/v1/models`)
    expect(unauthRes.status).toBe(401)

    const badBearerGoodKey = await fetch(`${gateway.baseUrl}/v1/models`, {
      headers: {
        Authorization: 'Bearer wrong-token',
        'x-api-key': gateway.token,
      },
    })
    expect(badBearerGoodKey.status).toBe(401)

    const xApiKeyRes = await fetch(`${gateway.baseUrl}/v1/messages?beta=true`, {
      method: 'POST',
      headers: {
        'x-api-key': gateway.token,
        'anthropic-auth-token': 'stale-client-header',
        cookie: 'session=secret-cookie',
        'x-forwarded-for': '10.0.0.1',
        'content-type': 'application/json',
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify({ model: 'claude-sonnet-4-6', messages: [{ role: 'user', content: 'hi' }] }),
    })
    expect(xApiKeyRes.status).toBe(200)
    await xApiKeyRes.text()
    expect(relay.records).toHaveLength(1)
    const forwardedHeaders = relay.records[0].headers
    expect(forwardedHeaders.authorization).toBe(`Bearer ${realKey}`)
    expect(forwardedHeaders['x-api-key']).toBeUndefined()
    expect(forwardedHeaders['anthropic-auth-token']).toBeUndefined()
    expect(forwardedHeaders.cookie).toBeUndefined()
    expect(forwardedHeaders['x-forwarded-for']).toBeUndefined()
    expect(forwardedHeaders['anthropic-version']).toBe('2023-06-01')
    expect(relay.records[0].url).toBe('/v1/messages?beta=true')

    const bearerRes = await fetch(`${gateway.baseUrl}/v1/messages/count_tokens`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${gateway.token}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ model: 'claude-sonnet-4-6', messages: [] }),
    })
    expect(bearerRes.status).toBe(200)
    await bearerRes.text()

    expect(sanitizeInboundPath('/v1/../etc/passwd').ok).toBe(false)
    expect(sanitizeInboundPath('/v1/%2e%2e/secret').ok).toBe(false)
    expect(sanitizeInboundPath('/v1/messages%2fextra').ok).toBe(false)
    expect(sanitizeInboundPath('//evil.com/v1/messages').ok).toBe(false)
    expect(sanitizeInboundPath('/v1/messages\\evil').ok).toBe(false)
    const nonWhitelist = await fetch(`${gateway.baseUrl}/v1/complete`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${gateway.token}` },
      body: '{}',
    })
    expect(nonWhitelist.status).toBe(403)

    relay.setHandler((_req, res) => {
      res.writeHead(302, { Location: `http://127.0.0.1:${evilAddr.port}/steal` })
      res.end()
    })
    const redirectRes = await fetch(`${gateway.baseUrl}/v1/messages`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${gateway.token}`, 'content-type': 'application/json' },
      body: '{}',
    })
    expect(redirectRes.status).toBe(502)
    expect(evilHitCount).toBe(0)
    expect(gateway.getLastObservedFailure()?.code).toBe('NETWORK_ERROR')

    const savedToken = gateway.token
    await gateway.close()
    expect(gateway.isClosed()).toBe(true)
    await expect(
      fetch(`${gateway.baseUrl}/v1/models`, {
        headers: { Authorization: `Bearer ${savedToken}` },
      }),
    ).rejects.toThrow()
  })

  it('blocks POST routes in probeMode while permitting GET /v1/models', async () => {
    const relay = await startFakeAnthropicRelay()
    cleanups.push(() => relay.close())

    const probeGw = await startClaudeLoopbackGateway({
      resolveCredentials: () => ({ baseUrl: relay.baseUrl, apiKey: 'sk-ant-probe-key' }),
      allowLoopbackUpstream: true,
      probeMode: true,
    })
    cleanups.push(() => probeGw.close())

    const postBlocked = await fetch(`${probeGw.baseUrl}/v1/messages`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${probeGw.token}` },
      body: '{}',
    })
    expect(postBlocked.status).toBe(403)

    const countBlocked = await fetch(`${probeGw.baseUrl}/v1/messages/count_tokens`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${probeGw.token}` },
      body: '{}',
    })
    expect(countBlocked.status).toBe(403)

    const modelsOk = await fetch(`${probeGw.baseUrl}/v1/models`, {
      headers: { Authorization: `Bearer ${probeGw.token}` },
    })
    expect(modelsOk.status).toBe(200)
    expect(relay.records).toHaveLength(1)
    expect(relay.records[0].url).toBe('/v1/models')
  })

  it.each([
    [403, { code: 'insufficient_user_quota', message: '用户额度不足, 剩余额度: 0' }, { siteId: 'xm' }, 'INSUFFICIENT_BALANCE'],
    [403, { message: '用户额度不足, 剩余额度: 0' }, { siteId: 'xm' }, 'MODEL_TEMPORARILY_UNAVAILABLE'],
    [403, { code: 'insufficient_user_quota', message: '用户额度不足, 剩余额度: 0' }, { siteId: 'xm', hasBalance: true }, 'MODEL_TEMPORARILY_UNAVAILABLE'],
    [403, { message: '用户额度不足, 剩余额度: 0' }, { siteId: 'xm', hasBalance: true }, 'MODEL_TEMPORARILY_UNAVAILABLE'],
    [403, { code: 'insufficient_user_quota', message: '订阅额度不足或未配置订阅' }, { siteId: 'xm' }, 'SUBSCRIPTION_LIMIT'],
    [429, { code: 'insufficient_quota', message: 'API key 额度已用完' }, { siteId: 'api' }, 'CHAT_ALLOWANCE_LIMIT'],
    [403, { type: 'billing_error', message: 'insufficient balance' }, undefined, 'MODEL_TEMPORARILY_UNAVAILABLE'],
    [403, { message: 'insufficient balance' }, { siteId: 'api' }, 'MODEL_TEMPORARILY_UNAVAILABLE'],
    [429, { code: 'insufficient_quota' }, { siteId: 'xm' }, 'MODEL_TEMPORARILY_UNAVAILABLE'],
    [402, {}, { siteId: 'api' }, 'MODEL_TEMPORARILY_UNAVAILABLE'],
  ] as const)('classifies HTTP %i quota failure %j for %j as %s', (status, error, context, code) => {
    const failure = classifyUpstreamError(status, { error }, '', [], context)
    expect(failure).toMatchObject({ code, statusCode: status, retryable: code === 'MODEL_TEMPORARILY_UNAVAILABLE' })
  })

  it.each([
    '用户额度不足, insufficient quota',
    '预扣费额度失败, You exceeded your current quota, please check your plan and billing details.',
    '用户额度不足, usageLimitExceeded',
  ])('keeps mixed Claude quota details retryable: %s', message => {
    const body = { type: 'error', error: { type: 'new_api_error', message } }
    const failure = classifyUpstreamError(403, body, '', [], { siteId: 'xm' })
    expect(failure).toMatchObject({ code: 'MODEL_TEMPORARILY_UNAVAILABLE', retryable: true })
    expect(failure.message).not.toContain('充值')
  })

  it.each(['用户额度不足, 剩余额度: 0', '预扣费额度失败, 剩余额度: 0'])(
    'recognizes the code-free Claude error envelope without exposing the wallet detail: %s', message => {
      const body = { type: 'error', error: { type: 'new_api_error', message } }
      const failure = classifyUpstreamError(403, body, '', [], { siteId: 'xm' })
      expect(failure).toMatchObject({ code: 'INSUFFICIENT_BALANCE', retryable: false })
      expect(failure.message).toContain('充值')
      expect(JSON.stringify(failure)).not.toContain('剩余额度')
      for (const type of ['upstream_error', 'subscription_quota_exceeded', 'pre_consume_token_quota_failed']) {
        expect(classifyUpstreamError(403, { ...body, type }, '', [], { siteId: 'xm' }).code)
          .toBe('MODEL_TEMPORARILY_UNAVAILABLE')
      }
    },
  )

  it('keeps a message refusal separate from auxiliary requests and forgets it on a later successful message', async () => {
    const turnGate = createLoopbackTurnGate()
    turnGate.openTurn('empty-result')
    const rejected = () => Response.json({ error: { type: 'billing_error', message: 'insufficient balance' } }, { status: 403 })
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(rejected()).mockResolvedValueOnce(rejected()).mockResolvedValueOnce(Response.json({ content: [] }))
    const gateway = await startClaudeLoopbackGateway({
      turnGate, fetchImpl, allowLoopbackUpstream: true,
      resolveCredentials: () => ({ baseUrl: 'http://127.0.0.1:1', apiKey: 'fixture-only' }),
      getQuotaContext: () => ({ siteId: 'api' }),
    })
    cleanups.push(() => gateway.close())
    for (const [route, status, failed] of [['count_tokens', 403, false], ['', 403, true], ['', 200, false]] as const) {
      const response = await fetch(gateway.baseUrl + '/v1/messages' + (route ? '/' + route : ''), {
        method: 'POST', headers: { Authorization: 'Bearer ' + gateway.token, 'content-type': 'application/json' }, body: '{}',
      })
      await response.text()
      expect(response.status).toBe(status)
      expect(gateway.getLastObservedFailure('message')?.code).toBe(failed ? 'INSUFFICIENT_BALANCE' : undefined)
    }
    expect(gateway.getLastObservedFailure()).toBeUndefined()
    expect(fetchImpl).toHaveBeenCalledTimes(3)
  })

  it.each([
    [403, 'Unauthorized to access group private-demo', 'MODEL_UNAVAILABLE'],
    [403, '无权访问 private-demo 分组', 'MODEL_UNAVAILABLE'],
    [503, 'No available channel for model private-demo', 'MODEL_TEMPORARILY_UNAVAILABLE'],
    [400, 'prompt is too long', 'CONTEXT_FULL'],
  ] as const)('recognizes the model or input rejection on HTTP %i: %s', (status, message, code) => {
    const failure = classifyUpstreamError(status, { error: { message } }, '', [])
    expect(failure.code).toBe(code)
    if (status === 403) expect(failure.message).toContain('不能使用这个分组')
    expect(failure.message).not.toContain('private-demo')
  })

  it('classifies Sub2API 403 billing_error, non-auth 403 guard blocks, 404 model unavailable, 413/context_length_exceeded, and SSE inline errors accurately', async () => {
    const realKey = 'sk-ant-classify-secret-111'
    expect(
      classifyUpstreamError(
        403,
        { error: { type: 'billing_error', message: 'insufficient balance' } },
        '',
        [realKey],
        { siteId: 'api' },
      ).code,
    ).toBe('INSUFFICIENT_BALANCE')
    expect(
      classifyUpstreamError(
        403,
        { error: { type: 'policy_error', message: 'blocked by policy waf' } },
        '',
        [realKey],
      ).code,
    ).toBe('BACKEND_GUARD_BLOCKED')
    expect(
      classifyUpstreamError(
        403,
        { error: { type: 'auth_error', message: 'Unauthorized account token' } },
        '',
        [realKey],
      ).code,
    ).toBe('UNAUTHENTICATED')
    expect(
      classifyUpstreamError(
        404,
        { error: { type: 'not_found_error', message: 'model: claude-missing' } },
        '',
        [realKey],
      ).code,
    ).toBe('MODEL_UNAVAILABLE')
    expect(
      classifyUpstreamError(
        413,
        { error: { type: 'invalid_request_error', message: 'payload too large' } },
        '',
        [realKey],
      ).code,
    ).toBe('ATTACHMENT_LIMIT_EXCEEDED')
    expect(
      classifyUpstreamError(
        400,
        { error: { code: 'context_length_exceeded', message: 'too many tokens' } },
        '',
        [realKey],
      ).code,
    ).toBe('CONTEXT_FULL')

    const relay = await startFakeAnthropicRelay()
    cleanups.push(() => relay.close())
    const classifyGate = createLoopbackTurnGate()
    classifyGate.openTurn('req-test-classify')
    let siteId: 'api' | 'xm' = 'api'
    const gateway = await startClaudeLoopbackGateway({
      resolveCredentials: () => ({ baseUrl: relay.baseUrl, apiKey: realKey }),
      getQuotaContext: () => ({ siteId }),
      allowLoopbackUpstream: true,
      turnGate: classifyGate,
    })
    cleanups.push(() => gateway.close())

    // HTTP 403 Sub2API billing_error over live gateway
    relay.setHandler((_req, res) => {
      res.writeHead(403, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: { type: 'billing_error', message: 'insufficient balance' } }))
    })
    const sub2apiRes = await fetch(`${gateway.baseUrl}/v1/messages`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${gateway.token}`, 'content-type': 'application/json' },
      body: '{}',
    })
    expect(sub2apiRes.status).toBe(403)
    expect(gateway.getLastObservedFailure()?.code).toBe('INSUFFICIENT_BALANCE')

    // HTTP 403 non-auth guard block
    gateway.resetObservedTurnState()
    relay.setHandler((_req, res) => {
      res.writeHead(403, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: { type: 'permission_denied', message: 'blocked by waf' } }))
    })
    const guard403Res = await fetch(`${gateway.baseUrl}/v1/messages`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${gateway.token}`, 'content-type': 'application/json' },
      body: '{}',
    })
    expect(guard403Res.status).toBe(403)
    expect(gateway.getLastObservedFailure()?.code).toBe('BACKEND_GUARD_BLOCKED')

    // HTTP 404 model unavailable
    gateway.resetObservedTurnState()
    relay.setHandler((_req, res) => {
      res.writeHead(404, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: { type: 'not_found_error', message: 'unknown model' } }))
    })
    const model404Res = await fetch(`${gateway.baseUrl}/v1/messages`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${gateway.token}`, 'content-type': 'application/json' },
      body: '{}',
    })
    expect(model404Res.status).toBe(404)
    expect(gateway.getLastObservedFailure()?.code).toBe('MODEL_UNAVAILABLE')

    // HTTP 200 SSE inline error: Sub2API billing_error -> INSUFFICIENT_BALANCE
    gateway.resetObservedTurnState()
    relay.setHandler((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
      res.write(':\n\n')
      res.end(
        `event: error\ndata: ${JSON.stringify({
          type: 'error',
          error: { type: 'billing_error', message: 'insufficient balance' },
        })}\n\n`,
      )
    })
    const sseBillingRes = await fetch(`${gateway.baseUrl}/v1/messages`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${gateway.token}`, 'content-type': 'application/json' },
      body: '{}',
    })
    expect(sseBillingRes.status).toBe(200)
    await sseBillingRes.text()
    expect(gateway.getLastObservedFailure()?.code).toBe('INSUFFICIENT_BALANCE')

    // The same upstream error forwarded by xm says nothing about this customer's wallet.
    siteId = 'xm'
    gateway.resetObservedTurnState()
    const forwarded = await fetch(`${gateway.baseUrl}/v1/messages`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${gateway.token}`, 'content-type': 'application/json' },
      body: '{}',
    })
    await forwarded.text()
    expect(gateway.getLastObservedFailure()?.code).toBe('MODEL_TEMPORARILY_UNAVAILABLE')

    // HTTP 200 SSE inline error: context_length_exceeded -> CONTEXT_FULL
    gateway.resetObservedTurnState()
    relay.setHandler((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
      res.end(
        `event: error\ndata: ${JSON.stringify({
          type: 'error',
          error: { type: 'invalid_request_error', code: 'context_length_exceeded', message: 'prompt exceeds max context length' },
        })}\n\n`,
      )
    })
    const sseCtxRes = await fetch(`${gateway.baseUrl}/v1/messages`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${gateway.token}`, 'content-type': 'application/json' },
      body: '{}',
    })
    expect(sseCtxRes.status).toBe(200)
    await sseCtxRes.text()
    expect(gateway.getLastObservedFailure()?.code).toBe('CONTEXT_FULL')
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
      { type: 'content_block_delta', delta: { type: 'text_delta', text: sample } },
      { type: 'content_block_delta', delta: { type: 'input_json_delta', partial_json: sample } },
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
    const turnGate = createLoopbackTurnGate()
    turnGate.openTurn('queue-test')
    const gateway = await startClaudeLoopbackGateway({
      maxErrorBodyBytes: 128,
      turnGate,
      resolveCredentials: () => ({ baseUrl: 'https://relay.invalid', apiKey }),
      getQuotaContext: () => ({ siteId: 'api' }),
      fetchImpl: async () => new Response(new ReadableStream<Uint8Array>({
        start(controller) {
          for (const chunk of chunks) controller.enqueue(Buffer.from(chunk))
          controller.close()
        },
      }), { headers: { 'content-type': 'text/event-stream' } }),
    })
    cleanups.push(() => gateway.close())
    const response = await fetch(`${gateway.baseUrl}/v1/messages`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${gateway.token}`, 'content-type': 'application/json' },
      body: '{"stream":true}',
    })
    expect(response.status).toBe(200)
    await response.text()
    expect(gateway.getLastObservedUsage()).toBeUndefined()
    const failure = gateway.getLastObservedFailure()
    if (ignored) {
      expect(failure).toBeUndefined()
    } else {
      expect(failure?.code).toBe(afterOutput ? 'MODEL_TEMPORARILY_UNAVAILABLE' : 'INSUFFICIENT_BALANCE')
      expect(JSON.stringify(failure)).not.toContain(apiKey)
    }
  })

  it('validates resolveUpstreamUrl and merges Anthropic message_start + message_delta usage even after >2MB SSE line overflow', async () => {
    expect(() =>
      resolveUpstreamUrl('http://example.com', '/v1/messages', '', false),
    ).toThrow()
    expect(() =>
      resolveUpstreamUrl('https://user:pass@xm.solov.cc', '/v1/messages', '', false),
    ).toThrow()
    expect(() =>
      resolveUpstreamUrl('https://xm.solov.cc?foo=bar', '/v1/messages', '', false),
    ).toThrow()
    expect(
      resolveUpstreamUrl('https://xm.solov.cc', '/v1/messages', '?beta=true', false).toString(),
    ).toBe('https://xm.solov.cc/v1/messages?beta=true')
    expect(
      resolveUpstreamUrl('https://xm.solov.cc/v1', '/v1/messages', '', false).toString(),
    ).toBe('https://xm.solov.cc/v1/messages')

    const relay = await startFakeAnthropicRelay()
    cleanups.push(() => relay.close())

    const hugeFiller = 'x'.repeat(2 * 1024 * 1024 + 1024)
    relay.setHandler((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
      res.write(`data: {"junk":"${hugeFiller}"}\n\n`)
      res.write(
        `event: message_start\ndata: ${JSON.stringify({
          type: 'message_start',
          message: {
            id: 'msg_merged',
            usage: {
              input_tokens: 150,
              cache_creation_input_tokens: 40,
              cache_read_input_tokens: 60,
              output_tokens: 2,
            },
          },
        })}\n\n`,
      )
      res.write(
        `event: message_delta\ndata: ${JSON.stringify({
          type: 'message_delta',
          usage: { output_tokens: 35 },
        })}\n\n`,
      )
      res.end('data: [DONE]\n\n')
    })

    const sseGate = createLoopbackTurnGate()
    sseGate.openTurn('req-test-sse-overflow')
    const gateway = await startClaudeLoopbackGateway({
      resolveCredentials: () => ({ baseUrl: relay.baseUrl, apiKey: 'sk-ant-sse-secret' }),
      allowLoopbackUpstream: true,
      turnGate: sseGate,
    })
    cleanups.push(() => gateway.close())

    const res = await fetch(`${gateway.baseUrl}/v1/messages`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${gateway.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ stream: true }),
    })
    expect(res.status).toBe(200)
    await res.text()

    expect(gateway.getLastObservedUsage()).toEqual({
      inputTokens: 150,
      outputTokens: 35,
      cacheReadTokens: 60,
      cacheWriteTokens: 40,
      totalTokens: 285,
    })
  })

  it('handles credential throw/timeout (408 / NETWORK_ERROR), oversized requests, reqSeq race isolation, resetObservedTurnState, and recursive error secret redaction', async () => {
    const realKey = 'sk-ant-ultra-secret-value-777'
    const relay = await startFakeAnthropicRelay()
    cleanups.push(() => relay.close())

    // 1. resolveCredentials() synchronous/async throw -> records failure + sends redacted 500
    const errGate = createLoopbackTurnGate()
    errGate.openTurn('req-test-cred-err')
    const credErrGw = await startClaudeLoopbackGateway({
      resolveCredentials: async () => {
        throw new Error(`key store crashed with ${realKey}`)
      },
      allowLoopbackUpstream: true,
      turnGate: errGate,
    })
    cleanups.push(() => credErrGw.close())
    const credThrowRes = await fetch(`${credErrGw.baseUrl}/v1/messages`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${credErrGw.token}`, 'content-type': 'application/json' },
      body: '{}',
    })
    expect(credThrowRes.status).toBe(500)
    expect(await credThrowRes.text()).not.toContain(realKey)
    expect(credErrGw.getLastObservedFailure()?.code).toBe('TOOL_NOT_CONFIGURED')

    // 2. resolveCredentials() hangs past connectTimeoutMs -> records 408 / timedOut / NETWORK_ERROR
    const credTimeoutGate = createLoopbackTurnGate()
    credTimeoutGate.openTurn('req-test-cred-timeout')
    const credTimeoutGw = await startClaudeLoopbackGateway({
      resolveCredentials: () => new Promise(() => undefined),
      allowLoopbackUpstream: true,
      connectTimeoutMs: 80,
      turnGate: credTimeoutGate,
    })
    cleanups.push(() => credTimeoutGw.close())
    const credTimeoutRes = await fetch(`${credTimeoutGw.baseUrl}/v1/messages`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${credTimeoutGw.token}`, 'content-type': 'application/json' },
      body: '{}',
    })
    expect(credTimeoutRes.status).toBe(408)
    expect(credTimeoutGw.getLastObservedFailure()).toMatchObject({
      code: 'NETWORK_ERROR',
      statusCode: 408,
      timedOut: true,
    })

    const timeoutGate = createLoopbackTurnGate()
    timeoutGate.openTurn('req-test-timeout-race')
    const gateway = await startClaudeLoopbackGateway({
      resolveCredentials: () => ({ baseUrl: relay.baseUrl, apiKey: realKey }),
      allowLoopbackUpstream: true,
      connectTimeoutMs: 120,
      idleTimeoutMs: 120,
      maxRequestBodyBytes: 512,
      turnGate: timeoutGate,
    })
    cleanups.push(() => gateway.close())

    const bigReq = await fetch(`${gateway.baseUrl}/v1/messages`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${gateway.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ pad: 'a'.repeat(1024) }),
    })
    expect(bigReq.status).toBe(413)
    expect(gateway.getLastObservedFailure()?.code).toBe('ATTACHMENT_LIMIT_EXCEEDED')

    gateway.resetObservedTurnState()
    relay.setHandler((_req, _res) => {
      // keep open beyond 120ms timeout
    })
    const timeoutRes = await fetch(`${gateway.baseUrl}/v1/messages`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${gateway.token}`, 'content-type': 'application/json' },
      body: '{}',
    })
    expect(timeoutRes.status).toBe(408)
    expect(gateway.getLastObservedFailure()).toMatchObject({
      code: 'NETWORK_ERROR',
      statusCode: 408,
      timedOut: true,
    })

    gateway.resetObservedTurnState()
    expect(gateway.getLastObservedFailure()).toBeUndefined()
    expect(gateway.getLastObservedUsage()).toBeUndefined()

    const redactedObj = redactUnknownValue(
      {
        error: {
          message: `Auth failed using ${realKey} and token ${gateway.token}`,
          apiKey: realKey,
        },
      },
      [realKey, gateway.token],
    )
    const serialized = JSON.stringify(redactedObj)
    expect(serialized).not.toContain(realKey)
    expect(serialized).not.toContain(gateway.token)

    const raceGate = createLoopbackTurnGate()
    raceGate.openTurn('req-test-race')
    const gatewayRace = await startClaudeLoopbackGateway({
      resolveCredentials: () => ({ baseUrl: relay.baseUrl, apiKey: realKey }),
      allowLoopbackUpstream: true,
      connectTimeoutMs: 5_000,
      idleTimeoutMs: 5_000,
      turnGate: raceGate,
    })
    cleanups.push(() => gatewayRace.close())

    let releaseSlowReq1!: () => void
    const req1Started = new Promise<void>((resolve) => {
      let callCount = 0
      relay.setHandler((_req, res) => {
        callCount += 1
        if (callCount === 1) {
          resolve()
          void new Promise<void>((done) => {
            releaseSlowReq1 = done
          }).then(() => {
            res.writeHead(500, { 'content-type': 'application/json' })
            res.end(JSON.stringify({ error: { message: `Stale failure leaking ${realKey}` } }))
          })
          return
        }
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(
          JSON.stringify({
            usage: { input_tokens: 10, output_tokens: 20 },
          }),
        )
      })
    })

    const p1 = fetch(`${gatewayRace.baseUrl}/v1/messages`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${gatewayRace.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ seq: 1 }),
    })
    await req1Started

    const p2 = await fetch(`${gatewayRace.baseUrl}/v1/messages`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${gatewayRace.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ seq: 2 }),
    })
    expect(p2.status).toBe(200)
    await p2.text()

    releaseSlowReq1()
    const r1 = await p1
    expect(r1.status).toBe(500)
    const r1Text = await r1.text()
    expect(r1Text).not.toContain(realKey)
    expect(gatewayRace.getLastObservedFailure()).toBeUndefined()
    expect(gatewayRace.getLastObservedUsage()).toMatchObject({
      inputTokens: 10,
      outputTokens: 20,
      totalTokens: 30,
    })
  })

  it('fails closed on idle POST /v1/messages & /v1/messages/count_tokens without active turnGate, aborts mid-flight on turn close without recording failure, and keeps GET /v1/models reachable', async () => {
    const {
      createLoopbackTurnGate,
      LOOPBACK_TURN_GATE_REJECT_STATUS,
    } = await import('../loopback-turn-gate')

    const relay = await startFakeAnthropicRelay()
    cleanups.push(() => relay.close())

    // 1. No turnGate passed -> fail-closed by default for POST, GET /v1/models allowed
    const defaultClosedGw = await startClaudeLoopbackGateway({
      resolveCredentials: () => ({ baseUrl: relay.baseUrl, apiKey: 'sk-ant-gate-default' }),
      allowLoopbackUpstream: true,
    })
    cleanups.push(() => defaultClosedGw.close())

    const idleMessages = await fetch(`${defaultClosedGw.baseUrl}/v1/messages`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${defaultClosedGw.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'claude-sonnet-4-6', messages: [] }),
    })
    expect(idleMessages.status).toBe(LOOPBACK_TURN_GATE_REJECT_STATUS)
    expect(idleMessages.headers.get('x-should-retry')).toBe('false')
    expect(await idleMessages.json()).toMatchObject({
      type: 'error',
      error: {
        type: 'permission_error',
        code: 'TURN_NOT_ACTIVE',
      },
    })

    const idleCountTokens = await fetch(`${defaultClosedGw.baseUrl}/v1/messages/count_tokens`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${defaultClosedGw.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'claude-sonnet-4-6', messages: [] }),
    })
    expect(idleCountTokens.status).toBe(LOOPBACK_TURN_GATE_REJECT_STATUS)
    expect(idleCountTokens.headers.get('x-should-retry')).toBe('false')
    expect(relay.records).toHaveLength(0)
    expect(defaultClosedGw.getLastObservedFailure()).toBeUndefined()
    expect(defaultClosedGw.getLastObservedUsage()).toBeUndefined()

    const modelsGet = await fetch(`${defaultClosedGw.baseUrl}/v1/models`, {
      headers: { Authorization: `Bearer ${defaultClosedGw.token}` },
    })
    expect(modelsGet.status).toBe(200)
    expect(relay.records).toHaveLength(1)

    // 2. Explicit turnGate lifecycle: closed -> open -> close -> abort mid-flight
    const turnGate = createLoopbackTurnGate()
    const gatedGw = await startClaudeLoopbackGateway({
      resolveCredentials: () => ({ baseUrl: relay.baseUrl, apiKey: 'sk-ant-gate-explicit' }),
      allowLoopbackUpstream: true,
      turnGate,
      connectTimeoutMs: 5_000,
      idleTimeoutMs: 5_000,
    })
    cleanups.push(() => gatedGw.close())

    const preOpenPost = await fetch(`${gatedGw.baseUrl}/v1/messages`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${gatedGw.token}`, 'content-type': 'application/json' },
      body: '{}',
    })
    expect(preOpenPost.status).toBe(403)
    expect(relay.records).toHaveLength(1)

    turnGate.openTurn('req-gate-1')
    const activePost = await fetch(`${gatedGw.baseUrl}/v1/messages`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${gatedGw.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ stream: true }),
    })
    expect(activePost.status).toBe(200)
    await activePost.text()
    expect(relay.records).toHaveLength(2)

    turnGate.closeTurn('completed', 'req-gate-1')
    const afterClosePost = await fetch(`${gatedGw.baseUrl}/v1/messages`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${gatedGw.token}`, 'content-type': 'application/json' },
      body: '{}',
    })
    expect(afterClosePost.status).toBe(403)
    expect(afterClosePost.headers.get('x-should-retry')).toBe('false')
    expect(relay.records).toHaveLength(2)
    expect(gatedGw.getLastObservedFailure()).toBeUndefined()

    // Mid-flight close aborts upstream before headers -> returns 403 TURN_NOT_ACTIVE without recording failure
    let upstreamAborted = false
    let notifyHang!: () => void
    const hangReached = new Promise<void>((resolve) => {
      notifyHang = resolve
    })
    relay.setHandler((_req, res) => {
      res.on('close', () => {
        if (!res.writableEnded) upstreamAborted = true
      })
      notifyHang()
    })

    turnGate.openTurn('req-gate-2')
    const inflightPromise = fetch(`${gatedGw.baseUrl}/v1/messages`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${gatedGw.token}`, 'content-type': 'application/json' },
      body: '{}',
    })
    await hangReached
    turnGate.closeTurn('stopped', 'req-gate-2')
    const abortedRes = await inflightPromise
    expect(abortedRes.status).toBe(403)
    expect(abortedRes.headers.get('x-should-retry')).toBe('false')
    expect(await abortedRes.json()).toMatchObject({
      type: 'error',
      error: {
        type: 'permission_error',
        code: 'TURN_NOT_ACTIVE',
      },
    })
    expect(gatedGw.getLastObservedFailure()).toBeUndefined()
    await vi.waitFor(() => {
      expect(upstreamAborted).toBe(true)
    })
  })

  it('keeps long active SSE streams alive past connectTimeoutMs/idleTimeoutMs without total duration cap, aborts silent mid-stream stalls, and makes zero retries on 500/403', async () => {
    const relay = await startFakeAnthropicRelay()
    cleanups.push(() => relay.close())

    let streamHits = 0
    relay.setHandler((_req, res) => {
      streamHits += 1
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
      // Node holds the headers back until the first chunk; without this the connection timeout is racing the 45 ms interval below.
      res.flushHeaders()
      const chunks = [
        'event: message_start\ndata: {"type":"message_start","message":{"id":"m_long","usage":{"input_tokens":5}}}\n\n',
        'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"A"}}\n\n',
        'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"B"}}\n\n',
        'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"C"}}\n\n',
        'event: message_delta\ndata: {"type":"message_delta","usage":{"output_tokens":3}}\n\n',
      ]
      let idx = 0
      const timer = setInterval(() => {
        if (idx >= chunks.length) {
          clearInterval(timer)
          res.end()
          return
        }
        res.write(chunks[idx]!)
        idx += 1
      }, 45)
    })

    const longGate = createLoopbackTurnGate()
    longGate.openTurn('req-test-long-sse')
    const longGw = await startClaudeLoopbackGateway({
      resolveCredentials: () => ({ baseUrl: relay.baseUrl, apiKey: 'sk-ant-long-stream-key' }),
      getQuotaContext: () => ({ siteId: 'api' }),
      allowLoopbackUpstream: true,
      connectTimeoutMs: 70,
      idleTimeoutMs: 110,
      turnGate: longGate,
    })
    cleanups.push(() => longGw.close())

    // 5 chunks * 45ms = ~225ms total (> 3x connectTimeoutMs & > 2x idleTimeoutMs), each chunk < 110ms
    const longRes = await fetch(`${longGw.baseUrl}/v1/messages`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${longGw.token}`, 'content-type': 'application/json' },
      body: '{}',
    })
    expect(longRes.status).toBe(200)
    const longBody = await longRes.text()
    expect(longBody).toContain('"text":"A"')
    expect(longBody).toContain('"text":"C"')
    expect(streamHits).toBe(1)
    expect(longGw.getLastObservedFailure()).toBeUndefined()
    expect(longGw.getLastObservedUsage()).toMatchObject({ inputTokens: 5, outputTokens: 3, totalTokens: 8 })

    // Mid-stream stall > idleTimeoutMs aborts and records NETWORK_ERROR timedOut
    longGw.resetObservedTurnState()
    let stallHits = 0
    const stallResHolder: { current: import('node:http').ServerResponse | null } = { current: null }
    relay.setHandler((_req, res) => {
      stallHits += 1
      stallResHolder.current = res
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
      res.write('event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"partial"}}\n\n')
    })

    const stallRes = await fetch(`${longGw.baseUrl}/v1/messages`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${longGw.token}`, 'content-type': 'application/json' },
      body: '{}',
    })
    expect(stallRes.status).toBe(200)
    await stallRes.text()
    stallResHolder.current?.destroy()
    expect(stallHits).toBe(1)
    expect(longGw.getLastObservedFailure()).toMatchObject({
      code: 'NETWORK_ERROR',
      statusCode: 408,
      timedOut: true,
    })

    // 500 & 403 hit upstream once each (no implicit gateway retries)
    longGw.resetObservedTurnState()
    let errHits = 0
    relay.setHandler((_req, res) => {
      errHits += 1
      res.writeHead(errHits === 1 ? 500 : 403, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: errHits === 1 ? { message: 'boom' } : { code: 'INSUFFICIENT_BALANCE', message: 'Insufficient account balance' } }))
    })
    const res500 = await fetch(`${longGw.baseUrl}/v1/messages`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${longGw.token}`, 'content-type': 'application/json' },
      body: '{}',
    })
    expect(res500.status).toBe(500)
    expect(errHits).toBe(1)

    longGw.resetObservedTurnState()
    const res403 = await fetch(`${longGw.baseUrl}/v1/messages`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${longGw.token}`, 'content-type': 'application/json' },
      body: '{}',
    })
    expect(res403.status).toBe(403)
    expect(errHits).toBe(2)
    expect(longGw.getLastObservedFailure()?.code).toBe('INSUFFICIENT_BALANCE')
  })
})
