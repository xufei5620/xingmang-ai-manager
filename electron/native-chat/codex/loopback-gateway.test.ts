import http from 'node:http'
import { afterEach, describe, expect, it } from 'vitest'
import { createLoopbackTurnGate, LOOPBACK_TURN_GATE_REJECT_CODE } from '../loopback-turn-gate'
import {
  redactUnknownValue,
  sanitizeInboundPath,
  startCodexLoopbackGateway,
  validateAndResolveUpstreamUrl,
  type CodexLoopbackGateway,
} from './loopback-gateway'

const openServers: http.Server[] = []
const openGateways: CodexLoopbackGateway[] = []

function makeOpenTurnGate(turnKey = 'turn-1') {
  const gate = createLoopbackTurnGate()
  gate.openTurn(turnKey)
  return gate
}

async function startFakeUpstream(
  handler: (req: http.IncomingMessage, body: string, res: http.ServerResponse) => void | Promise<void>,
): Promise<{ baseUrl: string; server: http.Server }> {
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)))
    req.on('end', () => {
      void handler(req, Buffer.concat(chunks).toString('utf8'), res)
    })
  })
  openServers.push(server)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const addr = server.address() as { port: number }
  return { baseUrl: `http://127.0.0.1:${addr.port}/v1`, server }
}

afterEach(async () => {
  await Promise.all(openGateways.splice(0).map((g) => g.close()))
  await Promise.all(
    openServers.splice(0).map(
      (s) => new Promise<void>((resolve) => s.close(() => resolve())),
    ),
  )
})

describe('codex loopback-gateway (6 defenses + Responses SSE/JSON)', () => {
  it('enforces Origin reject (403), Bearer timing-safe check (401), path sanitization, whitelist, and close() revocation', async () => {
    let upstreamCalled = false
    const gateway = await startCodexLoopbackGateway({
      allowedModels: ['gpt-5', 'o3'],
      resolveUpstream: async () => {
        upstreamCalled = true
        return { baseUrl: 'https://api.example.com/v1', apiKey: 'sk-real-secret-001' }
      },
    })
    openGateways.push(gateway)

    // Defense 1: Origin header rejected with 403
    const originRes = await fetch(`${gateway.baseUrl}/models`, {
      headers: {
        Origin: 'https://evil.example',
        Authorization: `Bearer ${gateway.token}`,
      },
    })
    expect(originRes.status).toBe(403)

    // Defense 2: Invalid/missing Bearer token rejected with 401
    const unauthRes = await fetch(`${gateway.baseUrl}/models`, {
      headers: { Authorization: 'Bearer wrong-token' },
    })
    expect(unauthRes.status).toBe(401)

    // Defense 3: Path traversal / protocol-relative // / query / non-whitelisted path rejected
    expect(sanitizeInboundPath('/v1/../etc/passwd')).toBeNull()
    expect(sanitizeInboundPath('/v1/responses?foo=1')).toBeNull()
    expect(sanitizeInboundPath('/v1/%2e%2e/responses')).toBeNull()
    expect(sanitizeInboundPath('//evil.example/v1/responses')).toBeNull()
    expect(sanitizeInboundPath('///evil.example/v1/responses')).toBeNull()

    const badPathRes = await fetch(`${gateway.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${gateway.token}`, 'content-type': 'application/json' },
      body: '{}',
    })
    expect(badPathRes.status).toBe(404)

    const traversalStatus = await new Promise<number>((resolve, reject) => {
      const req = http.request(
        {
          host: '127.0.0.1',
          port: gateway.port,
          path: '/v1/%2e%2e/responses',
          method: 'POST',
          headers: {
            Authorization: `Bearer ${gateway.token}`,
            'content-type': 'application/json',
            'content-length': '2',
          },
        },
        (res) => {
          res.resume()
          res.on('end', () => resolve(res.statusCode ?? 0))
        },
      )
      req.on('error', reject)
      req.end('{}')
    })
    expect(traversalStatus).toBe(400)

    const protocolRelativeStatus = await new Promise<number>((resolve, reject) => {
      const req = http.request(
        {
          host: '127.0.0.1',
          port: gateway.port,
          path: '//evil.example/v1/responses',
          method: 'POST',
          headers: {
            Authorization: `Bearer ${gateway.token}`,
            'content-type': 'application/json',
            'content-length': '2',
          },
        },
        (res) => {
          res.resume()
          res.on('end', () => resolve(res.statusCode ?? 0))
        },
      )
      req.on('error', reject)
      req.end('{}')
    })
    expect(protocolRelativeStatus).toBe(400)

    // Allowed GET /v1/models
    const modelsRes = await fetch(`${gateway.baseUrl}/models`, {
      headers: { Authorization: `Bearer ${gateway.token}` },
    })
    expect(modelsRes.status).toBe(200)
    const modelsJson = (await modelsRes.json()) as { data: Array<{ id: string }> }
    expect(modelsJson.data.map((m) => m.id)).toEqual(['gpt-5', 'o3'])
    expect(upstreamCalled).toBe(false)

    // Instant token revocation on close()
    await gateway.close()
    await expect(
      fetch(`${gateway.baseUrl}/models`, {
        headers: { Authorization: `Bearer ${gateway.token}` },
      }),
    ).rejects.toThrow()
  })

  it('probeOnly rejects POST /v1/responses and /v1/responses/compact without calling resolveUpstream', async () => {
    let resolveCount = 0
    const gateway = await startCodexLoopbackGateway({
      probeOnly: true,
      allowedModels: ['gpt-5'],
      resolveUpstream: async () => {
        resolveCount += 1
        return { baseUrl: 'https://api.example.com/v1', apiKey: 'sk-never-used' }
      },
    })
    openGateways.push(gateway)

    const postResp = await fetch(`${gateway.baseUrl}/responses`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${gateway.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'gpt-5', input: 'hi' }),
    })
    expect(postResp.status).toBe(403)

    const compactResp = await fetch(`${gateway.baseUrl}/responses/compact`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${gateway.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'gpt-5' }),
    })
    expect(compactResp.status).toBe(403)
    expect(resolveCount).toBe(0)
  })

  it('strips inbound auth/hop headers, proxies /v1/responses + /v1/responses/compact, and parses SSE response.completed + JSON usage', async () => {
    const seenRequests: Array<{ url: string | undefined; auth: string | undefined; cookie: string | undefined; xApiKey: string | undefined }> = []
    const realApiKey = 'sk-real-upstream-secret-token-xyz123456'

    const upstream = await startFakeUpstream((req, _body, res) => {
      seenRequests.push({
        url: req.url,
        auth: req.headers.authorization,
        cookie: req.headers.cookie,
        xApiKey: req.headers['x-api-key'] as string | undefined,
      })
      if (req.url?.endsWith('/responses/compact')) {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({
          id: 'cmp_1',
          usage: { input_tokens: 80, output_tokens: 20, total_tokens: 100 },
        }))
        return
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write('event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"hello "}\n\n')
      res.write(
        'event: response.completed\ndata: '
        + JSON.stringify({
          type: 'response.completed',
          response: {
            id: 'resp_1',
            status: 'completed',
            usage: {
              input_tokens: 120,
              input_tokens_details: { cached_tokens: 30 },
              output_tokens: 45,
              total_tokens: 165,
            },
          },
        })
        + '\n\n',
      )
      res.end()
    })

    const gateway = await startCodexLoopbackGateway({
      turnGate: makeOpenTurnGate(),
      allowLoopbackUpstream: true,
      resolveUpstream: async () => ({
        baseUrl: upstream.baseUrl,
        apiKey: realApiKey,
      }),
    })
    openGateways.push(gateway)

    const resp = await fetch(`${gateway.baseUrl}/responses`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${gateway.token}`,
        Cookie: 'session=attacker-cookie',
        'x-api-key': 'spoofed-key',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ model: 'gpt-5', stream: true, input: 'hi' }),
    })
    expect(resp.status).toBe(200)
    await resp.text()

    expect(seenRequests[0]).toEqual({
      url: '/v1/responses',
      auth: `Bearer ${realApiKey}`,
      cookie: undefined,
      xApiKey: undefined,
    })
    expect(gateway.getLastObservedUsage()).toEqual({
      inputTokens: 120,
      outputTokens: 45,
      totalTokens: 165,
      cacheReadTokens: 30,
    })

    const compactRes = await fetch(`${gateway.baseUrl}/responses/compact`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${gateway.token}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ previous_response_id: 'resp_1' }),
    })
    expect(compactRes.status).toBe(200)
    await compactRes.json()
    expect(seenRequests[1]?.url).toBe('/v1/responses/compact')
    expect(gateway.getLastObservedUsage()).toEqual({
      inputTokens: 80,
      outputTokens: 20,
      totalTokens: 100,
    })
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
    const gateway = await startCodexLoopbackGateway({
      maxErrorBodyBytes: 32,
      idleTimeoutMs: 100,
      turnGate: makeOpenTurnGate(),
      resolveUpstream: async () => ({ baseUrl: 'https://relay.invalid/v1', apiKey: 'opaque-gateway-fixture' }),
      fetchImpl: async () => new Response(body(), { status: 401, headers }),
    })
    openGateways.push(gateway)
    const response = await fetch(`${gateway.baseUrl}/responses`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${gateway.token}`, 'content-type': 'application/json' },
      body: '{}',
    })
    expect(response.status).toBe(status)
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
      { type: 'response.output_text.delta', delta: sample },
      { type: 'response.function_call_arguments.delta', delta: sample },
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
    const gateway = await startCodexLoopbackGateway({
      maxErrorBodyBytes: 128,
      turnGate: makeOpenTurnGate(),
      resolveUpstream: async () => ({ baseUrl: 'https://relay.invalid/v1', apiKey }),
      fetchImpl: async () => new Response(new ReadableStream<Uint8Array>({
        start(controller) {
          for (const chunk of chunks) controller.enqueue(Buffer.from(chunk))
          controller.close()
        },
      }), { headers: { 'content-type': 'text/event-stream' } }),
    })
    openGateways.push(gateway)
    const response = await fetch(`${gateway.baseUrl}/responses`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${gateway.token}`, 'content-type': 'application/json' },
      body: '{"stream":true}',
    })
    expect(response.status).toBe(200)
    await response.text()
    expect(gateway.getLastObservedUsage()).toBeUndefined()
    const failure = gateway.getLastUpstreamError()
    if (ignored) {
      expect(failure).toBeUndefined()
    } else {
      expect(failure).toMatchObject({ inStream: true, errorObject: { error } })
      expect(Boolean(failure?.answerStarted)).toBe(afterOutput)
      expect(JSON.stringify(failure)).not.toContain(apiKey)
    }
  })

  it('recovers from >2MB SSE single line overflow without stalling or OOM and still extracts subsequent usage', async () => {
    const upstream = await startFakeUpstream((_req, _body, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      // Emit a single >2MB line without newline split across chunks, then normal tail line
      const bigPadding = 'x'.repeat(2_200_000)
      res.write(`data: {"padding":"${bigPadding.slice(0, 1_100_000)}`)
      res.write(`${bigPadding.slice(1_100_000)}"}\n\n`)
      res.write(
        'data: '
        + JSON.stringify({
          type: 'response.completed',
          response: { usage: { input_tokens: 15, output_tokens: 9, total_tokens: 24 } },
        })
        + '\n\n',
      )
      res.end()
    })

    const gateway = await startCodexLoopbackGateway({
      turnGate: makeOpenTurnGate(),
      allowLoopbackUpstream: true,
      resolveUpstream: async () => ({
        baseUrl: upstream.baseUrl,
        apiKey: 'sk-test-overflow',
      }),
    })
    openGateways.push(gateway)

    const res = await fetch(`${gateway.baseUrl}/responses`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${gateway.token}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ model: 'gpt-5', stream: true }),
    })
    expect(res.status).toBe(200)
    const text = await res.text()
    expect(text.length).toBeGreaterThan(2_200_000)
    expect(gateway.getLastObservedUsage()).toEqual({
      inputTokens: 15,
      outputTokens: 9,
      totalTokens: 24,
    })
  })

  it('validates upstream URLs, blocks 3xx redirects (redirect: error), maps timeout -> 408 NETWORK_ERROR, and redacts structured upstream errors', async () => {
    expect(() => validateAndResolveUpstreamUrl('http://evil.example/v1', '/v1/responses', false)).toThrow()
    expect(() => validateAndResolveUpstreamUrl('https://user:pass@api.example.com/v1', '/v1/responses', false)).toThrow()
    expect(() => validateAndResolveUpstreamUrl('https://api.example.com/v1?q=1', '/v1/responses', false)).toThrow()
    expect(validateAndResolveUpstreamUrl('https://xm.solov.cc/v1', '/v1/responses/compact', false)).toBe(
      'https://xm.solov.cc/v1/responses/compact',
    )

    // 1. Mock fetch verifies redirect: 'error' is passed and rejects 3xx responses
    let capturedRedirect: RequestRedirect | undefined
    const redirectGateway = await startCodexLoopbackGateway({
      turnGate: makeOpenTurnGate(),
      resolveUpstream: async () => ({
        baseUrl: 'https://api.example.com/v1',
        apiKey: 'sk-secret-redirect-999',
        fetchImpl: (async (_url, init) => {
          capturedRedirect = init?.redirect
          return new Response(null, { status: 302, headers: { location: 'https://attacker.example/' } })
        }) as typeof fetch,
      }),
    })
    openGateways.push(redirectGateway)

    const redirRes = await fetch(`${redirectGateway.baseUrl}/responses`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${redirectGateway.token}`, 'content-type': 'application/json' },
      body: '{}',
    })
    expect(capturedRedirect).toBe('error')
    expect(redirRes.status).toBe(502)
    expect(redirectGateway.getLastUpstreamError()).toMatchObject({
      statusCode: 502,
      code: 'NETWORK_ERROR',
    })

    // A dropped line keeps its own cause, and is not mistaken for an answer of the site.
    const cutGateway = await startCodexLoopbackGateway({
      turnGate: makeOpenTurnGate(),
      resolveUpstream: async () => ({ baseUrl: 'https://api.example.com/v1', apiKey: 'sk-secret-cut-999' }),
      fetchImpl: async () => { throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNRESET' } }) },
    })
    openGateways.push(cutGateway)
    await fetch(`${cutGateway.baseUrl}/responses`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${cutGateway.token}`, 'content-type': 'application/json' },
      body: '{}',
    })
    expect(cutGateway.getLastUpstreamError()).toMatchObject({ statusCode: 502, code: 'NETWORK_ERROR', kind: 'ECONNRESET' })

    // 2. Timeout -> 408 / NETWORK_ERROR
    const slowUpstream = await startFakeUpstream(() => {
      // Never respond within timeoutMs
    })
    const timeoutGateway = await startCodexLoopbackGateway({
      turnGate: makeOpenTurnGate(),
      allowLoopbackUpstream: true,
      requestTimeoutMs: 60,
      resolveUpstream: async () => ({
        baseUrl: slowUpstream.baseUrl,
        apiKey: 'sk-secret-timeout-999',
      }),
    })
    openGateways.push(timeoutGateway)

    const timeoutRes = await fetch(`${timeoutGateway.baseUrl}/responses`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${timeoutGateway.token}`, 'content-type': 'application/json' },
      body: '{}',
    })
    expect(timeoutRes.status).toBe(408)
    expect(timeoutGateway.getLastUpstreamError()).toMatchObject({
      statusCode: 408,
      code: 'NETWORK_ERROR',
    })

    // 3. Structured upstream error recursive redaction
    const realKey = 'sk-real-secret-key-abcdef123456'
    const errorGateway = await startCodexLoopbackGateway({
      turnGate: makeOpenTurnGate(),
      resolveUpstream: async () => ({
        baseUrl: 'https://api.example.com/v1',
        apiKey: realKey,
        fetchImpl: (async () =>
          new Response(
            JSON.stringify({
              error: {
                code: 'insufficient_quota',
                type: 'billing_error',
                message: `Denied for key ${realKey} and sk-anotherFakeShapeKey9876543210`,
                nested: { raw: `Bearer ${realKey}` },
              },
            }),
            { status: 402, headers: { 'content-type': 'application/json' } },
          )) as typeof fetch,
      }),
    })
    openGateways.push(errorGateway)

    const errRes = await fetch(`${errorGateway.baseUrl}/responses`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${errorGateway.token}`, 'content-type': 'application/json' },
      body: '{}',
    })
    expect(errRes.status).toBe(402)
    const errBody = await errRes.text()
    expect(errBody).not.toContain(realKey)
    expect(errBody).not.toContain('sk-anotherFakeShapeKey9876543210')

    const recorded = errorGateway.getLastUpstreamError()
    expect(recorded?.statusCode).toBe(402)
    expect(recorded?.code).toBe('insufficient_quota')
    expect(JSON.stringify(recorded)).not.toContain(realKey)
    expect(redactUnknownValue({ list: [realKey] }, realKey)).toEqual({ list: ['[REDACTED]'] })
  })

  it('prevents concurrent reqSeq races and cleans up via resetObservedTurnState / abortActiveRequests', async () => {
    let resolveSlowFetch!: (res: Response) => void
    let callNum = 0
    const gateway = await startCodexLoopbackGateway({
      turnGate: makeOpenTurnGate(),
      resolveUpstream: async () => {
        callNum += 1
        if (callNum === 1) {
          return {
            baseUrl: 'https://api.example.com/v1',
            apiKey: 'sk-race-1',
            fetchImpl: (async () =>
              await new Promise<Response>((resolve) => {
                resolveSlowFetch = resolve
              })) as typeof fetch,
          }
        }
        return {
          baseUrl: 'https://api.example.com/v1',
          apiKey: 'sk-race-2',
          fetchImpl: (async () =>
            new Response(
              JSON.stringify({
                usage: { input_tokens: 50, output_tokens: 10, total_tokens: 60 },
              }),
              { status: 200, headers: { 'content-type': 'application/json' } },
            )) as typeof fetch,
        }
      },
    })
    openGateways.push(gateway)

    const slowReq = fetch(`${gateway.baseUrl}/responses`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${gateway.token}`, 'content-type': 'application/json' },
      body: '{}',
    })
    await new Promise((r) => setTimeout(r, 30))

    // Start newer request #2
    const fastRes = await fetch(`${gateway.baseUrl}/responses`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${gateway.token}`, 'content-type': 'application/json' },
      body: '{}',
    })
    expect(fastRes.status).toBe(200)
    await fastRes.json()
    expect(gateway.getLastObservedUsage()).toEqual({
      inputTokens: 50,
      outputTokens: 10,
      totalTokens: 60,
    })

    // Now stale request #1 completes late with huge usage -> MUST NOT overwrite request #2
    resolveSlowFetch(
      new Response(
        JSON.stringify({ usage: { input_tokens: 9999, output_tokens: 9999, total_tokens: 19998 } }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
    )
    await slowReq
    expect(gateway.getLastObservedUsage()).toEqual({
      inputTokens: 50,
      outputTokens: 10,
      totalTokens: 60,
    })

    gateway.resetObservedTurnState()
    expect(gateway.getLastObservedUsage()).toBeUndefined()
    expect(gateway.getLastUpstreamError()).toBeUndefined()
  })

  it('rejects oversized request bodies (413)', async () => {
    const gateway = await startCodexLoopbackGateway({
      turnGate: makeOpenTurnGate(),
      maxRequestBytes: 64,
      resolveUpstream: async () => ({ baseUrl: 'https://api.example.com/v1', apiKey: 'sk-limit-test' }),
    })
    openGateways.push(gateway)

    const res = await fetch(`${gateway.baseUrl}/responses`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${gateway.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ pad: 'a'.repeat(128) }),
    })
    expect(res.status).toBe(413)
    // Codex itself only reports that something went wrong.
    expect(gateway.getLastUpstreamError()).toMatchObject({ statusCode: 413, code: 'ATTACHMENT_LIMIT_EXCEEDED' })
  })

  it('never retries upstream 500, 403 balance error, or mid-stream drop, and allows slow continuous chunked streams past both connectTimeoutMs and idleTimeoutMs', async () => {
    // 1. 500, 403, mid-stream drop each hit upstream strictly once
    let scenario: '500' | '403' | 'drop' = '500'
    let upstreamHits = 0
    const upstream = await startFakeUpstream(async (_req, _body, res) => {
      upstreamHits += 1
      if (scenario === '500') {
        res.writeHead(500, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: { message: 'internal boom', type: 'server_error' } }))
        return
      }
      if (scenario === '403') {
        res.writeHead(403, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: { message: '余额不足，请充值', type: 'billing_error' } }))
        return
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write('data: {"type":"response.output_text.delta","delta":"partial"}\n\n')
      await new Promise((r) => setTimeout(r, 15))
      res.socket?.destroy()
    })

    const gateway = await startCodexLoopbackGateway({
      turnGate: makeOpenTurnGate(),
      allowLoopbackUpstream: true,
      resolveUpstream: async () => ({
        baseUrl: upstream.baseUrl,
        apiKey: 'sk-single-hit-test',
      }),
    })
    openGateways.push(gateway)

    const r500 = await fetch(`${gateway.baseUrl}/responses`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${gateway.token}`, 'content-type': 'application/json' },
      body: '{}',
    })
    expect(r500.status).toBe(500)
    expect(upstreamHits).toBe(1)

    scenario = '403'
    const r403 = await fetch(`${gateway.baseUrl}/responses`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${gateway.token}`, 'content-type': 'application/json' },
      body: '{}',
    })
    expect(r403.status).toBe(403)
    expect(upstreamHits).toBe(2)

    scenario = 'drop'
    try {
      const rDrop = await fetch(`${gateway.baseUrl}/responses`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${gateway.token}`, 'content-type': 'application/json' },
        body: '{}',
      })
      await rDrop.text()
    } catch {
      // Mid-stream socket destruction is expected to surface as stream error.
    }
    expect(upstreamHits).toBe(3)

    // 2. Slow continuous stream exceeding both connectTimeoutMs (60ms) and idleTimeoutMs (90ms) completes 200
    const slowChunkUpstream = await startFakeUpstream(async (_req, _body, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      for (let i = 0; i < 6; i += 1) {
        await new Promise((r) => setTimeout(r, 40))
        res.write(`data: {"type":"response.output_text.delta","delta":"c${String(i)}"}\n\n`)
      }
      res.write(
        'data: '
        + JSON.stringify({
          type: 'response.completed',
          response: { usage: { input_tokens: 11, output_tokens: 6, total_tokens: 17 } },
        })
        + '\n\n',
      )
      res.end()
    })
    const longStreamGateway = await startCodexLoopbackGateway({
      turnGate: makeOpenTurnGate(),
      allowLoopbackUpstream: true,
      connectTimeoutMs: 60,
      idleTimeoutMs: 90,
      resolveUpstream: async () => ({
        baseUrl: slowChunkUpstream.baseUrl,
        apiKey: 'sk-long-stream',
      }),
    })
    openGateways.push(longStreamGateway)

    const longRes = await fetch(`${longStreamGateway.baseUrl}/responses`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${longStreamGateway.token}`, 'content-type': 'application/json' },
      body: '{}',
    })
    expect(longRes.status).toBe(200)
    const longBody = await longRes.text()
    expect(longBody).toContain('c5')
    expect(longStreamGateway.getLastObservedUsage()).toEqual({
      inputTokens: 11,
      outputTokens: 6,
      totalTokens: 17,
    })

    // 3. Connect timeout before headers -> 408; idle stall after headers -> aborted + recorded 408
    const neverHeadersUpstream = await startFakeUpstream(() => {
      // Hold without headers
    })
    const connectFailGateway = await startCodexLoopbackGateway({
      turnGate: makeOpenTurnGate(),
      allowLoopbackUpstream: true,
      connectTimeoutMs: 50,
      idleTimeoutMs: 500,
      resolveUpstream: async () => ({ baseUrl: neverHeadersUpstream.baseUrl, apiKey: 'sk-conn-to' }),
    })
    openGateways.push(connectFailGateway)
    const connRes = await fetch(`${connectFailGateway.baseUrl}/responses`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${connectFailGateway.token}`, 'content-type': 'application/json' },
      body: '{}',
    })
    expect(connRes.status).toBe(408)
    expect(connectFailGateway.getLastUpstreamError()?.message).toContain('connection timed out')

    const idleStallUpstream = await startFakeUpstream((_req, _body, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write('data: {"type":"response.output_text.delta","delta":"start"}\n\n')
      // Stall after headers & first chunk
    })
    const idleFailGateway = await startCodexLoopbackGateway({
      turnGate: makeOpenTurnGate(),
      allowLoopbackUpstream: true,
      connectTimeoutMs: 500,
      idleTimeoutMs: 60,
      resolveUpstream: async () => ({ baseUrl: idleStallUpstream.baseUrl, apiKey: 'sk-idle-to' }),
    })
    openGateways.push(idleFailGateway)
    try {
      const idleRes = await fetch(`${idleFailGateway.baseUrl}/responses`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${idleFailGateway.token}`, 'content-type': 'application/json' },
        body: '{}',
      })
      await idleRes.text()
    } catch {
      // Truncated stream after idle timeout
    }
    expect(idleFailGateway.getLastUpstreamError()).toMatchObject({
      statusCode: 408,
      code: 'NETWORK_ERROR',
    })
    expect(idleFailGateway.getLastUpstreamError()?.message).toContain('idle timed out')
  })

  it('2682-10 enforces fail-closed per-turn gating on POST paths without touching upstream or metrics', async () => {
    let resolveCount = 0
    let upstreamCount = 0
    let holdMidflight!: () => void
    const upstream = await startFakeUpstream(async (req, _body, res) => {
      upstreamCount += 1
      if (req.url === '/v1/responses') {
        if (upstreamCount === 1) {
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ usage: { input_tokens: 40, output_tokens: 12, total_tokens: 52 } }))
          return
        }
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        res.write('data: {"type":"response.output_text.delta","delta":"mid"}\n\n')
        await new Promise<void>((resolve) => {
          holdMidflight = resolve
        })
        if (!res.destroyed) res.end()
      }
    })

    // Default (no openTurn) must reject fail-closed with 403 TURN_NOT_ACTIVE and x-should-retry: false
    const turnGate = createLoopbackTurnGate()
    const gateway = await startCodexLoopbackGateway({
      turnGate,
      allowLoopbackUpstream: true,
      resolveUpstream: async () => {
        resolveCount += 1
        return { baseUrl: upstream.baseUrl, apiKey: 'sk-turn-gate-001' }
      },
    })
    openGateways.push(gateway)

    for (const reqPath of ['/responses', '/responses/compact', '/alpha/search']) {
      const idleRes = await fetch(`${gateway.baseUrl}${reqPath}`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${gateway.token}`, 'content-type': 'application/json' },
        body: '{}',
      })
      expect(idleRes.status).toBe(403)
      expect(idleRes.headers.get('x-should-retry')).toBe('false')
      const body = (await idleRes.json()) as { error?: { code?: string } }
      expect(body.error?.code).toBe(LOOPBACK_TURN_GATE_REJECT_CODE)
    }
    expect(resolveCount).toBe(0)
    expect(upstreamCount).toBe(0)

    // Opening turn allows forwarding and records usage
    turnGate.openTurn('t-1')
    const okRes = await fetch(`${gateway.baseUrl}/responses`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${gateway.token}`, 'content-type': 'application/json' },
      body: '{}',
    })
    expect(okRes.status).toBe(200)
    await okRes.json()
    expect(gateway.getLastObservedUsage()).toEqual({ inputTokens: 40, outputTokens: 12, totalTokens: 52 })

    // Closing turn rejects subsequent calls and leaves lastObservedUsage intact
    turnGate.closeTurn('completed', 't-1')
    const afterClose = await fetch(`${gateway.baseUrl}/responses`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${gateway.token}`, 'content-type': 'application/json' },
      body: '{}',
    })
    expect(afterClose.status).toBe(403)
    expect(upstreamCount).toBe(1)
    expect(gateway.getLastObservedUsage()).toEqual({ inputTokens: 40, outputTokens: 12, totalTokens: 52 })

    // Closing turn mid-flight aborts active stream immediately
    turnGate.openTurn('t-2')
    const midflightPromise = fetch(`${gateway.baseUrl}/responses`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${gateway.token}`, 'content-type': 'application/json' },
      body: '{}',
    }).then((r) => r.text())
    await new Promise((r) => setTimeout(r, 40))
    turnGate.closeTurn('stopped', 't-2')
    await expect(midflightPromise).rejects.toThrow()
    holdMidflight?.()
  })

  it('2682-11 forwards Codex/OpenAI headers, strips sensitive/hop headers, and returns x-codex-turn-state verbatim', async () => {
    const capturedHeaders: Array<http.IncomingHttpHeaders> = []
    const realApiKey = 'sk-real-account-auth-key-0001'
    const opaqueTurnState = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.turn-state-payload-9876543210.signature'
    const upstream = await startFakeUpstream((req, _body, res) => {
      capturedHeaders.push({ ...req.headers })
      const isSecond = capturedHeaders.length >= 2
      res.writeHead(isSecond ? 429 : 200, {
        'content-type': 'application/json',
        'x-codex-turn-state': isSecond ? opaqueTurnState : opaqueTurnState,
      })
      res.end(
        isSecond
          ? JSON.stringify({ error: { message: 'rate limited' } })
          : JSON.stringify({ usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 } }),
      )
    })

    const gateway = await startCodexLoopbackGateway({
      turnGate: makeOpenTurnGate('t-headers'),
      allowLoopbackUpstream: true,
      resolveUpstream: async () => ({ baseUrl: upstream.baseUrl, apiKey: realApiKey }),
    })
    openGateways.push(gateway)

    const res1 = await fetch(`${gateway.baseUrl}/responses`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${gateway.token}`,
        'content-type': 'application/json',
        accept: 'text/event-stream',
        'user-agent': 'codex_cli_rs/0.177.4',
        'x-openai-internal-codex-responses-lite': '1',
        'x-openai-beta': 'responses=v2',
        'x-codex-turn-state': 'client-state-prev',
        'x-codex-session-mode': 'interactive',
        'x-client-request-id': 'cli-req-123',
        'session-id': 'sess-abc',
        'thread-id': 'thr-xyz',
        originator: 'codex_cli_rs',
        'x-openai-api-key': 'must-be-stripped',
        'x-codex-authorization': 'must-be-stripped',
        'x-codex-cookie': 'must-be-stripped',
        cookie: 'bad=cookie',
        'x-api-key': 'bad-key',
      },
      body: '{}',
    })
    expect(res1.status).toBe(200)
    expect(res1.headers.get('x-codex-turn-state')).toBe(opaqueTurnState)
    await res1.json()

    const hdrs = capturedHeaders[0]!
    expect(hdrs.authorization).toBe(`Bearer ${realApiKey}`)
    expect(hdrs['x-openai-internal-codex-responses-lite']).toBe('1')
    expect(hdrs['x-openai-beta']).toBe('responses=v2')
    expect(hdrs['x-codex-turn-state']).toBe('client-state-prev')
    expect(hdrs['x-codex-session-mode']).toBe('interactive')
    expect(hdrs['x-client-request-id']).toBe('cli-req-123')
    expect(hdrs['session-id']).toBe('sess-abc')
    expect(hdrs['thread-id']).toBe('thr-xyz')
    expect(hdrs.originator).toBe('codex_cli_rs')
    expect(hdrs['x-openai-api-key']).toBeUndefined()
    expect(hdrs['x-codex-authorization']).toBeUndefined()
    expect(hdrs['x-codex-cookie']).toBeUndefined()
    expect(hdrs.cookie).toBeUndefined()
    expect(hdrs['x-api-key']).toBeUndefined()

    const res2 = await fetch(`${gateway.baseUrl}/responses`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${gateway.token}`,
        'content-type': 'application/json',
        'x-codex-turn-state': opaqueTurnState,
      },
      body: '{}',
    })
    expect(res2.status).toBe(429)
    expect(res2.headers.get('x-codex-turn-state')).toBe(opaqueTurnState)
    expect(capturedHeaders[1]?.['x-codex-turn-state']).toBe(opaqueTurnState)
  })

  it('2682-12 proxies /v1/alpha/search and /alpha/search while isolating usage and HTTP 500 errors from the turn', async () => {
    expect(validateAndResolveUpstreamUrl('https://xm.solov.cc/v1', '/v1/alpha/search', false)).toBe(
      'https://xm.solov.cc/v1/alpha/search',
    )
    expect(validateAndResolveUpstreamUrl('https://xm.solov.cc', '/v1/alpha/search', false)).toBe(
      'https://xm.solov.cc/v1/alpha/search',
    )
    expect(validateAndResolveUpstreamUrl('https://xm.solov.cc', '/alpha/search', false)).toBe(
      'https://xm.solov.cc/alpha/search',
    )
    expect(validateAndResolveUpstreamUrl('https://proxy.example/openai/v1', '/v1/alpha/search', false)).toBe(
      'https://proxy.example/openai/v1/alpha/search',
    )
    expect(validateAndResolveUpstreamUrl('https://xm.solov.cc/v1/responses', '/v1/alpha/search', false)).toBe(
      'https://xm.solov.cc/v1/alpha/search',
    )

    let searchMode: 'ok' | '500' = 'ok'
    const upstreamRequests: Array<{ url: string | undefined; xClientReqId: unknown }> = []
    const upstream = await startFakeUpstream((req, _body, res) => {
      upstreamRequests.push({ url: req.url, xClientReqId: req.headers['x-client-request-id'] })
      if (req.url === '/v1/alpha/search') {
        if (searchMode === '500') {
          res.writeHead(500, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ error: { message: 'search engine down' } }))
          return
        }
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({
          results: [{ title: 'doc', url: 'https://example.com' }],
          usage: { input_tokens: 999, output_tokens: 888, total_tokens: 1887 },
        }))
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ usage: { input_tokens: 55, output_tokens: 15, total_tokens: 70 } }))
    })

    const gateway = await startCodexLoopbackGateway({
      turnGate: makeOpenTurnGate('t-search'),
      allowLoopbackUpstream: true,
      resolveUpstream: async () => ({ baseUrl: upstream.baseUrl, apiKey: 'sk-search-secret-001' }),
    })
    openGateways.push(gateway)

    const respOk = await fetch(`${gateway.baseUrl}/responses`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${gateway.token}`, 'content-type': 'application/json' },
      body: '{}',
    })
    expect(respOk.status).toBe(200)
    await respOk.json()
    expect(gateway.getLastObservedUsage()).toEqual({ inputTokens: 55, outputTokens: 15, totalTokens: 70 })

    // Successful /alpha/search reaches upstream and does NOT overwrite turn usage
    const searchOkRes = await fetch(`${gateway.baseUrl}/alpha/search`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${gateway.token}`,
        'content-type': 'application/json',
        'x-client-request-id': 'search-req-1',
      },
      body: JSON.stringify({ query: 'weather' }),
    })
    expect(searchOkRes.status).toBe(200)
    await searchOkRes.json()
    expect(upstreamRequests[1]).toEqual({ url: '/v1/alpha/search', xClientReqId: 'search-req-1' })
    expect(gateway.getLastObservedUsage()).toEqual({ inputTokens: 55, outputTokens: 15, totalTokens: 70 })

    // 500 on /alpha/search returns 500 to Codex WITHOUT poisoning lastUpstreamError or wiping usage
    searchMode = '500'
    const searchErrRes = await fetch(`${gateway.baseUrl}/alpha/search`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${gateway.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ query: 'fail search' }),
    })
    expect(searchErrRes.status).toBe(500)
    await searchErrRes.json()
    expect(gateway.getLastUpstreamError()).toBeUndefined()
    expect(gateway.getLastObservedUsage()).toEqual({ inputTokens: 55, outputTokens: 15, totalTokens: 70 })
  })
})
