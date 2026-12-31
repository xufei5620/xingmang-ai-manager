import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { StringDecoder } from 'node:string_decoder'
import {
  discardResponseBody,
  readBoundedResponseBytes,
  readBoundedResponseChunks,
} from '../../bounded-response'
import { inspectNetworkPagePrefix, isNetworkAuthenticationFailure, isNetworkAuthenticationResponse, networkAuthenticationMessage } from '../../network-failure'
import { redactSecretShapes } from '../../redaction-patterns'
import { extractRelayErrorDetail } from '../../relay-quota-failure'
import {
  DEFAULT_LOOPBACK_CONNECT_TIMEOUT_MS,
  DEFAULT_LOOPBACK_IDLE_TIMEOUT_MS,
  createLoopbackRequestTimeout,
} from '../loopback-timeout'
import {
  createLoopbackTurnGate,
  LOOPBACK_TURN_GATE_REJECT_HEADERS,
  LOOPBACK_TURN_GATE_REJECT_STATUS,
  buildLoopbackTurnGateRejectErrorBody,
  type LoopbackTurnGate,
} from '../loopback-turn-gate'
import { normalizeNativeChatTokenUsage } from '../options'
import { conversationTooLargeMessage, nativeChatRequestLimitBytes, type NativeChatTokenUsage } from '../types'

const DEFAULT_MAX_RESPONSE_BYTES = 64 * 1024 * 1024
const DEFAULT_MAX_ERROR_BODY_BYTES = 64 * 1024
const DEFAULT_MAX_SSE_LINE_BYTES = 2 * 1024 * 1024
const DEFAULT_MAX_JSON_INSPECT_BYTES = 2 * 1024 * 1024

const ALLOWED_POST_PATHS = new Set(['/v1/chat/completions', '/chat/completions'])
const ALLOWED_GET_PATHS = new Set(['/v1/models', '/models'])
const STRIPPED_REQUEST_HEADERS = new Set([
  'authorization',
  'host',
  'connection',
  'content-length',
  'transfer-encoding',
  'cookie',
  'origin',
  'proxy-authorization',
  'te',
  'trailer',
  'upgrade',
])

export interface DeepSeekLoopbackUpstreamTarget {
  readonly baseUrl: string
  readonly apiKey: string
  readonly headers?: Readonly<Record<string, string>>
  readonly fetchImpl?: typeof fetch
  readonly allowLoopbackUpstream?: boolean
}

export interface DeepSeekLoopbackUpstreamError {
  readonly statusCode?: number
  /** An error inside a successful HTTP response, not an HTTP rejection. */
  readonly inStream?: true
  /** Earlier data was not a confirmed heartbeat, including malformed or oversized lines. */
  readonly answerStarted?: true
  readonly code?: string
  readonly kind?: string | null
  readonly message: string
  /** The full redacted response body, including the error envelope when present. */
  readonly errorObject?: Readonly<Record<string, unknown>>
}

export interface DeepSeekLoopbackGatewayOptions {
  readonly resolveUpstream: () => Promise<DeepSeekLoopbackUpstreamTarget>
  readonly allowedModels?: readonly string[]
  readonly getExpectedModel?: () => string | null | undefined
  readonly turnGate?: LoopbackTurnGate
  readonly allowLoopbackUpstream?: boolean
  readonly maxRequestBytes?: number
  readonly maxResponseBytes?: number
  readonly maxErrorBodyBytes?: number
  readonly connectTimeoutMs?: number
  readonly idleTimeoutMs?: number
  readonly requestTimeoutMs?: number
  readonly fetchImpl?: typeof fetch
}

export interface DeepSeekLoopbackGateway {
  readonly port: number
  readonly baseUrl: string
  readonly token: string
  setExpectedModel(modelId: string | null): void
  getLastObservedUsage(): NativeChatTokenUsage | undefined
  getTurnUsageSnapshot(): NativeChatTokenUsage | undefined
  hasSucceededRequestInTurn(): boolean
  getLastUpstreamError(): DeepSeekLoopbackUpstreamError | undefined
  resetObservedTurnState(): void
  abortActiveRequests(): void
  close(): Promise<void>
}

function sha256(value: string): Buffer {
  return createHash('sha256').update(value, 'utf8').digest()
}

function verifyBearerToken(headerValue: string | undefined, expectedHash: Buffer, active: boolean): boolean {
  if (!active || typeof headerValue !== 'string') return false
  const match = /^Bearer\s+(\S+)$/i.exec(headerValue.trim())
  if (!match) return false
  return timingSafeEqual(sha256(match[1]!), expectedHash)
}

function redactSecret(text: string, apiKey?: string): string {
  let result = text
  if (apiKey && apiKey.length >= 3) {
    result = result.split(apiKey).join('[REDACTED]')
  }
  return redactSecretShapes(result)
}

function sanitizeInboundPath(rawUrl: string | undefined): string | null {
  if (typeof rawUrl !== 'string' || !rawUrl.startsWith('/')) return null
  if (/[\0\\?#]/.test(rawUrl)) return null
  if (rawUrl.includes('..') || /%2e/i.test(rawUrl)) return null
  let parsed: URL
  try {
    parsed = new URL(rawUrl, 'http://127.0.0.1')
  } catch {
    return null
  }
  if (parsed.search || parsed.hash) return null
  return parsed.pathname
}

function validateAndResolveUpstreamUrl(
  baseUrl: string,
  incomingPath: string,
  allowLoopbackUpstream: boolean,
): string {
  if (typeof baseUrl !== 'string' || !baseUrl.trim()) {
    throw new Error('上游地址无效')
  }
  let parsed: URL
  try {
    parsed = new URL(baseUrl.trim())
  } catch {
    throw new Error('上游地址格式错误')
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new Error('上游地址不允许包含凭据、查询参数或片段')
  }
  const isHttps = parsed.protocol === 'https:'
  const isAllowedLoopback =
    allowLoopbackUpstream
    && parsed.protocol === 'http:'
    && parsed.hostname === '127.0.0.1'
    && Boolean(parsed.port)
  if (!isHttps && !isAllowedLoopback) {
    throw new Error('上游地址仅允许 HTTPS（或显式允许的本机回环地址）')
  }

  const trimmedPath = parsed.pathname.replace(/\/+$/, '')
  let nextPath: string
  if (trimmedPath.endsWith('/chat/completions')) {
    nextPath = trimmedPath
  } else if (trimmedPath.endsWith('/v1')) {
    nextPath = `${trimmedPath}/chat/completions`
  } else if (trimmedPath === '') {
    nextPath = incomingPath
  } else {
    nextPath = `${trimmedPath}/chat/completions`
  }
  parsed.pathname = nextPath
  return parsed.toString()
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

function extractUsageCandidate(raw: unknown): NativeChatTokenUsage | undefined {
  if (!isPlainObject(raw)) return undefined
  const promptDetails = isPlainObject(raw.prompt_tokens_details) ? raw.prompt_tokens_details : undefined
  const completionDetails = isPlainObject(raw.completion_tokens_details) ? raw.completion_tokens_details : undefined
  const candidate: Record<string, unknown> = {
    inputTokens: raw.inputTokens ?? raw.input_tokens ?? raw.prompt_tokens,
    outputTokens: raw.outputTokens ?? raw.output_tokens ?? raw.completion_tokens,
    totalTokens: raw.totalTokens ?? raw.total_tokens,
    cacheReadTokens:
      raw.cacheReadTokens
      ?? raw.cache_read_input_tokens
      ?? raw.cached_tokens
      ?? promptDetails?.cached_tokens,
    cacheWriteTokens:
      raw.cacheWriteTokens
      ?? raw.cache_creation_input_tokens
      ?? raw.cache_write_input_tokens
      ?? completionDetails?.cache_creation_tokens,
  }
  return normalizeNativeChatTokenUsage(candidate)
}

function redactUnknownValue(value: unknown, apiKey?: string, depth = 0): unknown {
  if (depth > 16 || value === null || value === undefined) return value
  if (typeof value === 'string') {
    return redactSecret(value, apiKey)
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactUnknownValue(item, apiKey, depth + 1))
  }
  if (isPlainObject(value)) {
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(value)) {
      out[k] = redactUnknownValue(v, apiKey, depth + 1)
    }
    return out
  }
  return value
}

function buildUpstreamErrorRecord(
  statusCode: number,
  bodyText: string,
  apiKey?: string,
): DeepSeekLoopbackUpstreamError {
  const safeBody = redactSecret(bodyText, apiKey)
  let parsed: unknown
  try {
    parsed = safeBody.trim() ? JSON.parse(safeBody) : undefined
  } catch {
    parsed = undefined
  }
  const redactedParsed = parsed !== undefined ? redactUnknownValue(parsed, apiKey) : undefined
  const errorObj = isPlainObject(redactedParsed) && isPlainObject(redactedParsed.error) ? redactedParsed.error : redactedParsed
  const rec = isPlainObject(errorObj) ? errorObj : undefined
  const code = typeof rec?.code === 'string' && rec.code.trim() ? redactSecret(rec.code.trim(), apiKey) : undefined
  const kind = typeof rec?.type === 'string' && rec.type.trim() ? redactSecret(rec.type.trim(), apiKey) : undefined
  const detail = redactSecret(extractRelayErrorDetail(redactedParsed) || safeBody.trim().slice(0, 512), apiKey)
  return {
    statusCode,
    ...(code ? { code } : {}),
    ...(kind ? { kind } : {}),
    // “Upstream” is evidence of a forwarded refusal only when the site supplied it.
    message: detail || `HTTP ${String(statusCode)}`,
    ...(isPlainObject(redactedParsed) ? { errorObject: redactedParsed } : {}),
  }
}

function writeJsonResponse(
  res: ServerResponse,
  statusCode: number,
  payload: unknown,
): void {
  if (res.writableEnded || res.destroyed) return
  const body = JSON.stringify(payload)
  res.writeHead(statusCode, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  })
  res.end(body)
}

async function readBoundedRequestBody(req: IncomingMessage, maxBytes: number): Promise<{ ok: true; text: string } | { ok: false; status: number; message: string }> {
  const declared = Number(req.headers['content-length'])
  if (Number.isFinite(declared) && declared > maxBytes) {
    return { ok: false, status: 413, message: 'Request body exceeds limit' }
  }
  return await new Promise((resolve) => {
    const chunks: Buffer[] = []
    let total = 0
    let settled = false

    const finish = (outcome: { ok: true; text: string } | { ok: false; status: number; message: string }) => {
      if (settled) return
      settled = true
      req.removeListener('data', onData)
      req.removeListener('end', onEnd)
      req.removeListener('error', onError)
      resolve(outcome)
    }

    const onData = (chunk: Buffer | string) => {
      const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk
      total += buf.byteLength
      if (total > maxBytes) {
        req.destroy()
        finish({ ok: false, status: 413, message: 'Request body exceeds limit' })
        return
      }
      chunks.push(buf)
    }
    const onEnd = () => {
      const text = Buffer.concat(chunks, total).toString('utf8')
      finish({ ok: true, text })
    }
    const onError = () => {
      finish({ ok: false, status: 400, message: 'Failed to read request body' })
    }

    req.on('data', onData)
    req.on('end', onEnd)
    req.on('error', onError)
  })
}

async function writeChunkWithBackpressure(res: ServerResponse, chunk: Uint8Array, signal: AbortSignal): Promise<void> {
  if (res.writableEnded || res.destroyed || signal.aborted) return
  const canContinue = res.write(chunk)
  if (canContinue) return
  await new Promise<void>((resolve, reject) => {
    const onDrain = () => {
      cleanup()
      resolve()
    }
    const onClose = () => {
      cleanup()
      resolve()
    }
    const onAbort = () => {
      cleanup()
      reject(signal.reason)
    }
    const cleanup = () => {
      res.removeListener('drain', onDrain)
      res.removeListener('close', onClose)
      signal.removeEventListener('abort', onAbort)
    }
    res.on('drain', onDrain)
    res.on('close', onClose)
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

/**
 * 启动仅供当前 DeepSeek 会话使用的本机 127.0.0.1 回环转发网关：
 * - 一次性随机令牌（绝不暴露给非本机监听，也绝不把真实中转密钥传入 DSH 子进程环境）
 * - 每次按需解析真实上游并剥离本地令牌
 * - 强制 redirect: 'manual' 拒绝一切 3xx 跳转（守 I10）
 * - 旁路解析非零真实 token 用量与精确状态错误码
 */
export async function startDeepSeekLoopbackGateway(
  options: DeepSeekLoopbackGatewayOptions,
): Promise<DeepSeekLoopbackGateway> {
  const token = `xm-lb-${randomBytes(24).toString('hex')}`
  const tokenHash = sha256(token)
  const turnGate = options.turnGate ?? createLoopbackTurnGate()
  const maxRequestBytes = options.maxRequestBytes ?? nativeChatRequestLimitBytes
  const maxResponseBytes = options.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES
  const maxErrorBodyBytes = options.maxErrorBodyBytes ?? DEFAULT_MAX_ERROR_BODY_BYTES
  const connectTimeoutMs =
    options.connectTimeoutMs ?? options.requestTimeoutMs ?? DEFAULT_LOOPBACK_CONNECT_TIMEOUT_MS
  const idleTimeoutMs =
    options.idleTimeoutMs ?? options.requestTimeoutMs ?? DEFAULT_LOOPBACK_IDLE_TIMEOUT_MS
  const allowedModels = [...(options.allowedModels ?? [])]

  let closed = false
  let expectedModel: string | null = null
  let requestCounter = 0
  let activeRequestSeq = 0
  let lastObservedUsage: NativeChatTokenUsage | undefined
  let lastValidUsageInTurn: NativeChatTokenUsage | undefined
  let lastUpstreamError: DeepSeekLoopbackUpstreamError | undefined
  let turnSucceededCount = 0
  const activeRequests = new Map<AbortController, ServerResponse>()

  function sendTurnGateRejected(res: ServerResponse): void {
    if (res.headersSent || res.writableEnded || res.destroyed) {
      return
    }
    const body = buildLoopbackTurnGateRejectErrorBody()
    res.writeHead(LOOPBACK_TURN_GATE_REJECT_STATUS, {
      ...LOOPBACK_TURN_GATE_REJECT_HEADERS,
      'cache-control': 'no-store',
    })
    res.end(body)
  }

  function recordUsageFromParsed(
    parsed: unknown,
    apiKey: string | undefined,
    onUsage: (usage: NativeChatTokenUsage) => void,
    onError: (errRecord: DeepSeekLoopbackUpstreamError) => void,
    answerStarted = false,
  ): void {
    if (!isPlainObject(parsed)) return
    if (isPlainObject(parsed.error)) {
      const redactedObj = redactUnknownValue(parsed, apiKey)
      const redactedRecord = isPlainObject(redactedObj) ? redactedObj : undefined
      const errSub = redactedRecord && isPlainObject(redactedRecord.error) ? redactedRecord.error : undefined
      const rawMsg = extractRelayErrorDetail(redactedRecord) || 'Upstream stream error'
      const msg = redactSecret(rawMsg, apiKey)
      const code = typeof errSub?.code === 'string' && errSub.code.trim()
        ? redactSecret(errSub.code.trim(), apiKey)
        : undefined
      const kind = typeof errSub?.type === 'string' && errSub.type.trim()
        ? redactSecret(errSub.type.trim(), apiKey)
        : undefined
      onError({
        ...(typeof errSub?.status === 'number' ? { statusCode: errSub.status } : {}),
        inStream: true,
        ...(answerStarted ? { answerStarted: true as const } : {}),
        ...(code ? { code } : {}),
        ...(kind ? { kind } : {}),
        message: msg || 'Upstream stream error',
        ...(redactedRecord ? { errorObject: redactedRecord } : {}),
      })
      return
    }
    const direct = extractUsageCandidate(parsed.usage)
    if (direct) {
      onUsage(direct)
      return
    }
    if (Array.isArray(parsed.choices)) {
      for (const choice of parsed.choices) {
        if (isPlainObject(choice)) {
          const nested = extractUsageCandidate(choice.usage)
          if (nested) onUsage(nested)
        }
      }
    }
  }

  async function handleChatCompletions(
    req: IncomingMessage,
    res: ServerResponse,
    pathname: string,
  ): Promise<void> {
    const turnLease = turnGate.tryAcquire()
    if (!turnLease.allowed) {
      sendTurnGateRejected(res)
      return
    }

    try {
      const bodyRead = await readBoundedRequestBody(req, maxRequestBytes)
      if (!bodyRead.ok) {
        if (bodyRead.status === 413) {
          const errSeq = ++requestCounter
          activeRequestSeq = errSeq
          lastUpstreamError = {
            statusCode: 413,
            code: 'ATTACHMENT_LIMIT_EXCEEDED',
            message: conversationTooLargeMessage,
          }
          writeJsonResponse(res, 413, {
            error: {
              message: conversationTooLargeMessage,
              type: 'invalid_request_error',
              code: 'ATTACHMENT_LIMIT_EXCEEDED',
            },
          })
          return
        }
        writeJsonResponse(res, bodyRead.status, { error: { message: bodyRead.message, type: 'invalid_request_error' } })
        return
      }
      let parsedBody: unknown
      try {
        parsedBody = JSON.parse(bodyRead.text)
      } catch {
        writeJsonResponse(res, 400, { error: { message: 'Invalid JSON request body', type: 'invalid_request_error' } })
        return
      }
      if (!isPlainObject(parsedBody)) {
        writeJsonResponse(res, 400, { error: { message: 'Request body must be a JSON object', type: 'invalid_request_error' } })
        return
      }

      const expected = expectedModel ?? (options.getExpectedModel?.()?.trim() || null)
      if (expected || allowedModels.length > 0) {
        const requestedModel = typeof parsedBody.model === 'string' ? parsedBody.model.trim() : ''
        if (!requestedModel) {
          writeJsonResponse(res, 400, {
            error: { message: 'Request body must include a valid model', type: 'invalid_request_error' },
          })
          return
        }
        if (expected && requestedModel !== expected) {
          writeJsonResponse(res, 400, {
            error: { message: 'Requested model does not match expected session model', type: 'invalid_request_error' },
          })
          return
        }
        if (allowedModels.length > 0 && !allowedModels.includes(requestedModel)) {
          writeJsonResponse(res, 400, {
            error: { message: 'Requested model is not allowed', type: 'invalid_request_error' },
          })
          return
        }
      }

      if (turnLease.signal.aborted) {
        sendTurnGateRejected(res)
        return
      }

      const reqSeq = ++requestCounter
      activeRequestSeq = reqSeq
      lastObservedUsage = undefined
      lastUpstreamError = undefined

      let recordedThisRequestError = false
      let gateAborted = false

      const setUsageForRequest = (usage: NativeChatTokenUsage) => {
        if (reqSeq === activeRequestSeq) {
          lastObservedUsage = usage
        }
        lastValidUsageInTurn = usage
      }
      const setErrorForRequest = (errRecord: DeepSeekLoopbackUpstreamError) => {
        recordedThisRequestError = true
        if (reqSeq === activeRequestSeq) {
          lastUpstreamError = errRecord
        }
      }

      // Give the tool a non-retryable local refusal instead of a proxy challenge or portal page.
      const rejectNetworkAuthentication = (statusCode: number) => {
        setErrorForRequest({ statusCode, code: 'NETWORK_ERROR', message: networkAuthenticationMessage })
        if (res.headersSent || res.writableEnded || res.destroyed) return
        res.setHeader('x-should-retry', 'false')
        writeJsonResponse(res, statusCode, {
          error: { message: networkAuthenticationMessage, type: 'network_error', code: 'NETWORK_ERROR' },
        })
      }

      const controller = new AbortController()
      activeRequests.set(controller, res)
      const timeout = createLoopbackRequestTimeout({
        connectTimeoutMs,
        idleTimeoutMs,
        parentSignal: controller.signal,
      })

      const onTurnGateAbort = () => {
        gateAborted = true
        controller.abort(new Error('Loopback turn gate closed'))
      }
      turnLease.signal.addEventListener('abort', onTurnGateAbort, { once: true })

      const onResponseClose = () => {
        if (!res.writableEnded) {
          controller.abort(new Error('Loopback client disconnected'))
        }
      }
      res.on('close', onResponseClose)

      let targetApiKey: string | undefined
      try {
        const target = await options.resolveUpstream()
        timeout.signal.throwIfAborted()
        if (gateAborted || turnLease.signal.aborted) {
          gateAborted = true
          sendTurnGateRejected(res)
          return
        }
        if (closed) {
          writeJsonResponse(res, 503, { error: { message: 'Gateway closed', type: 'service_unavailable' } })
          return
        }
        if (typeof target.apiKey !== 'string' || !target.apiKey.trim()) {
          throw new Error('缺少可用上游密钥')
        }
        targetApiKey = target.apiKey

        const allowLoopback = target.allowLoopbackUpstream ?? options.allowLoopbackUpstream ?? false
        const upstreamUrl = validateAndResolveUpstreamUrl(target.baseUrl, pathname, allowLoopback)

        const outboundHeaders = new Headers()
        if (target.headers) {
          for (const [k, v] of Object.entries(target.headers)) {
            if (!STRIPPED_REQUEST_HEADERS.has(k.toLowerCase()) && typeof v === 'string') {
              outboundHeaders.set(k, v)
            }
          }
        }
        for (const headerName of ['accept', 'user-agent'] as const) {
          const val = req.headers[headerName]
          if (typeof val === 'string' && val.trim() && !outboundHeaders.has(headerName)) {
            outboundHeaders.set(headerName, val)
          }
        }
        outboundHeaders.set('content-type', 'application/json')
        outboundHeaders.set('authorization', `Bearer ${target.apiKey}`)

        const fetchFn = target.fetchImpl ?? options.fetchImpl ?? globalThis.fetch
        const upstreamResponse = await fetchFn(upstreamUrl, {
          method: 'POST',
          headers: outboundHeaders,
          body: bodyRead.text,
          redirect: 'manual',
          signal: timeout.signal,
        })
        timeout.onHeadersReceived()

        if (gateAborted || turnLease.signal.aborted) {
          gateAborted = true
          discardResponseBody(upstreamResponse.body)
          sendTurnGateRejected(res)
          return
        }

        const redirect = upstreamResponse.status >= 300 && upstreamResponse.status < 400
        const contentType = upstreamResponse.headers.get('content-type') || 'application/json; charset=utf-8'
        if (upstreamResponse.type === 'opaqueredirect' || isNetworkAuthenticationResponse(upstreamResponse.status, contentType)) {
          discardResponseBody(upstreamResponse.body)
          rejectNetworkAuthentication(redirect || upstreamResponse.type === 'opaqueredirect' ? 502 : 403)
          return
        }
        if (redirect) {
          discardResponseBody(upstreamResponse.body)
          setErrorForRequest({
            statusCode: 502,
            code: 'NETWORK_ERROR',
            message: `Upstream redirect refused (HTTP ${String(upstreamResponse.status || 302)})`,
          })
          writeJsonResponse(res, 502, {
            error: { message: 'Upstream redirect refused', type: 'network_error', code: 'NETWORK_ERROR' },
          })
          return
        }

        if (!upstreamResponse.ok) {
          const errBytes = await readBoundedResponseBytes(
            upstreamResponse,
            maxErrorBodyBytes,
            'DeepSeek 回环网关上游错误',
            { guard: { signal: timeout.signal } },
          ).catch(() => null)
          // 只有读完的空白 401 才能按密钥失效处理。fetch 解压后的长度不能和压缩长度比较。
          const encoding = upstreamResponse.headers.get('content-encoding')?.toLowerCase()
          const declared = Number(upstreamResponse.headers.get('content-length'))
          if (!errBytes || ((!encoding || encoding === 'identity') && errBytes.length < declared)) {
            throw new Error('未能完整读取上游错误响应')
          }
          const errText = errBytes.toString('utf8')
          if (isNetworkAuthenticationResponse(upstreamResponse.status, contentType, errText)) {
            rejectNetworkAuthentication(403)
            return
          }
          const recorded = buildUpstreamErrorRecord(upstreamResponse.status, errText, targetApiKey)
          setErrorForRequest(recorded)
          const safeOutText = redactSecret(errText, targetApiKey)
          if (!res.writableEnded && !res.destroyed) {
            res.writeHead(upstreamResponse.status, {
              'content-type': contentType,
              'cache-control': 'no-store',
            })
            res.end(safeOutText || JSON.stringify({ error: { message: recorded.message } }))
          }
          return
        }

        const isSse = contentType.toLowerCase().includes('text/event-stream')
        // Hold only a possible split HTML tag, never an SSE event or a JSON object.
        let pendingPrefix: Buffer | undefined
        const writeSuccessHeaders = () => {
          if (res.headersSent || res.writableEnded || res.destroyed) return
          res.writeHead(upstreamResponse.status, {
            'content-type': contentType,
            'cache-control': 'no-store',
          })
        }
        if (isSse) writeSuccessHeaders()

        const sseDecoder = isSse ? new StringDecoder('utf8') : null
        let answerStarted = false
        let sseBuffer = ''
        let sseLineOverflow = false
        const jsonChunks: Buffer[] = []
        let jsonBytes = 0
        let jsonInspectOverflow = false

        const processSseLine = (rawLine: string) => {
          const line = rawLine.trim()
          const isData = line.startsWith('data:')
          // 历史站排队保活后可能直接接普通 JSON，只认整行的错误对象，不从正文或工具参数里找。
          if (!isData && !line.startsWith('{')) return
          const payload = isData ? line.slice(5).trim() : line
          if (!payload) return
          if (payload === '[DONE]' || (!isData && Buffer.byteLength(rawLine) > maxErrorBodyBytes)) {
            answerStarted = true
            return
          }
          try {
            const parsed: unknown = JSON.parse(payload)
            if (isPlainObject(parsed) && parsed.type === 'ping' && Object.keys(parsed).length === 1) return
            if (isData || (isPlainObject(parsed) && isPlainObject(parsed.error))) {
              recordUsageFromParsed(parsed, targetApiKey, setUsageForRequest, setErrorForRequest, answerStarted)
            }
          } catch {
            // 无法确认前面只有保活时，后续报错不能用来提示客户充值。
          }
          answerStarted = true
        }

        await readBoundedResponseChunks(
          upstreamResponse,
          maxResponseBytes,
          'DeepSeek 回环网关上游流',
          async (chunk) => {
            timeout.onChunk()
            if (!res.headersSent) {
              const prefix = pendingPrefix ? Buffer.concat([pendingPrefix, chunk.subarray(0, 2048)]) : Buffer.from(chunk.subarray(0, 2048))
              const page = inspectNetworkPagePrefix(upstreamResponse.status, prefix.toString('utf8'))
              if (page === undefined) {
                pendingPrefix = prefix
                return
              }
              if (page) {
                rejectNetworkAuthentication(403)
                throw new Error(networkAuthenticationMessage)
              }
              writeSuccessHeaders()
              if (pendingPrefix) {
                await writeChunkWithBackpressure(res, pendingPrefix, timeout.signal)
                pendingPrefix = undefined
              }
            }
            if (isSse && sseDecoder) {
              let remaining = sseDecoder.write(chunk)
              if (sseLineOverflow) {
                const nl = remaining.indexOf('\n')
                if (nl === -1) {
                  remaining = ''
                } else {
                  sseLineOverflow = false
                  sseBuffer = ''
                  remaining = remaining.slice(nl + 1)
                }
              }
              if (!sseLineOverflow && remaining.length > 0) {
                sseBuffer += remaining
                let newlineIndex = sseBuffer.indexOf('\n')
                while (newlineIndex !== -1) {
                  const line = sseBuffer.slice(0, newlineIndex)
                  sseBuffer = sseBuffer.slice(newlineIndex + 1)
                  if (Buffer.byteLength(line, 'utf8') <= DEFAULT_MAX_SSE_LINE_BYTES) {
                    processSseLine(line)
                  } else {
                    answerStarted = true
                  }
                  newlineIndex = sseBuffer.indexOf('\n')
                }
                if (Buffer.byteLength(sseBuffer, 'utf8') > DEFAULT_MAX_SSE_LINE_BYTES) {
                  sseBuffer = ''
                  sseLineOverflow = true
                  answerStarted = true
                }
              }
            } else if (!jsonInspectOverflow) {
              if (jsonBytes + chunk.byteLength <= DEFAULT_MAX_JSON_INSPECT_BYTES) {
                jsonChunks.push(Buffer.from(chunk))
                jsonBytes += chunk.byteLength
              } else {
                jsonChunks.length = 0
                jsonInspectOverflow = true
              }
            }

            await writeChunkWithBackpressure(res, chunk, timeout.signal)
          },
          { guard: { signal: timeout.signal } },
        )

        writeSuccessHeaders()
        if (pendingPrefix) await writeChunkWithBackpressure(res, pendingPrefix, timeout.signal)
        if (isSse && sseDecoder) {
          const tail = sseDecoder.end()
          const finalText = sseLineOverflow ? '' : sseBuffer + tail
          if (finalText.trim()) processSseLine(finalText)
        } else if (!jsonInspectOverflow && jsonChunks.length > 0) {
          try {
            recordUsageFromParsed(
              JSON.parse(Buffer.concat(jsonChunks, jsonBytes).toString('utf8')),
              targetApiKey,
              setUsageForRequest,
              setErrorForRequest,
            )
          } catch {
            // 非 JSON 响应不影响透传
          }
        }

        if (!recordedThisRequestError && !gateAborted) {
          turnSucceededCount += 1
        }

        if (!res.writableEnded && !res.destroyed) {
          res.end()
        }
      } catch (error) {
        const isTimedOut = timeout.isTimedOut()
        if (gateAborted || turnLease.signal.aborted) {
          if (!res.headersSent && !res.writableEnded && !res.destroyed) {
            sendTurnGateRejected(res)
          } else if (!res.writableEnded && !res.destroyed) {
            res.destroy()
          }
          return
        }
        if (!(timeout.signal.aborted && !isTimedOut) && !recordedThisRequestError) {
          if (isTimedOut) {
            setErrorForRequest({
              statusCode: 408,
              code: 'NETWORK_ERROR',
              message: 'Upstream request timed out',
            })
          } else if (!res.headersSent && isNetworkAuthenticationFailure(error)) {
            rejectNetworkAuthentication(502)
            return
          } else {
            const rawCode =
              (typeof (error as { code?: unknown } | undefined)?.code === 'string' && (error as { code: string }).code)
              || (typeof (error as { cause?: { code?: unknown } } | undefined)?.cause?.code === 'string' && (error as { cause: { code: string } }).cause.code)
              || undefined
            const detailParts = [
              error instanceof Error ? error.message : String(error),
              error instanceof Error && (error as { cause?: unknown }).cause instanceof Error
                ? (error as { cause: Error }).cause.message
                : '',
            ].filter(Boolean)
            const msg = redactSecret(detailParts.join(': '), targetApiKey)
            setErrorForRequest({
              statusCode: 502,
              code: rawCode ?? 'NETWORK_ERROR',
              message: msg || 'Upstream request failed',
            })
          }
        }
        if (!res.headersSent && !res.writableEnded && !res.destroyed) {
          writeJsonResponse(res, 502, {
            error: { message: 'Upstream gateway failure', type: 'network_error' },
          })
        } else if (!res.writableEnded && !res.destroyed) {
          res.destroy()
        }
      } finally {
        turnLease.signal.removeEventListener('abort', onTurnGateAbort)
        timeout.dispose()
        res.removeListener('close', onResponseClose)
        activeRequests.delete(controller)
      }
    } finally {
      turnLease.release()
    }
  }

  const server: Server = createServer((req, res) => {
    if (closed) {
      writeJsonResponse(res, 503, { error: { message: 'Gateway closed' } })
      return
    }
    if (req.headers.origin !== undefined) {
      writeJsonResponse(res, 403, { error: { message: 'Cross-origin requests are forbidden' } })
      return
    }
    if (!verifyBearerToken(req.headers.authorization, tokenHash, !closed)) {
      writeJsonResponse(res, 401, { error: { message: 'Unauthorized', type: 'authentication_error' } })
      return
    }

    const pathname = sanitizeInboundPath(req.url)
    if (!pathname) {
      writeJsonResponse(res, 400, { error: { message: 'Invalid request path', type: 'invalid_request_error' } })
      return
    }

    const method = (req.method || 'GET').toUpperCase()
    if (ALLOWED_GET_PATHS.has(pathname)) {
      if (method !== 'GET') {
        writeJsonResponse(res, 405, { error: { message: 'Method not allowed' } })
        return
      }
      writeJsonResponse(res, 200, {
        object: 'list',
        data: allowedModels.map((id) => ({
          id,
          object: 'model',
          created: 0,
          owned_by: 'xingmang',
        })),
      })
      return
    }

    if (ALLOWED_POST_PATHS.has(pathname)) {
      if (method !== 'POST') {
        writeJsonResponse(res, 405, { error: { message: 'Method not allowed' } })
        return
      }
      void handleChatCompletions(req, res, pathname)
      return
    }

    writeJsonResponse(res, 404, { error: { message: 'Not found', type: 'invalid_request_error' } })
  })

  await new Promise<void>((resolve, reject) => {
    const onError = (err: Error) => {
      server.removeListener('listening', onListening)
      reject(err)
    }
    const onListening = () => {
      server.removeListener('error', onError)
      resolve()
    }
    server.once('error', onError)
    server.once('listening', onListening)
    server.listen(0, '127.0.0.1')
  })

  const address = server.address()
  if (!address || typeof address === 'string' || !address.port) {
    server.close()
    throw new Error('DeepSeek 本机回环网关监听失败')
  }
  const port = address.port

  function abortActiveRequests(): void {
    for (const [controller, res] of [...activeRequests.entries()]) {
      controller.abort(new Error('Aborted by stopTurn'))
      if (!res.writableEnded && !res.destroyed) {
        res.destroy()
      }
    }
    activeRequests.clear()
  }

  async function close(): Promise<void> {
    if (closed) return
    closed = true
    turnGate.dispose('gateway-closed')
    abortActiveRequests()
    server.closeAllConnections?.()
    await new Promise<void>((resolve) => {
      server.close(() => resolve())
    })
  }

  function setExpectedModel(modelId: string | null): void {
    expectedModel = typeof modelId === 'string' && modelId.trim() ? modelId.trim() : null
  }

  return {
    port,
    baseUrl: `http://127.0.0.1:${String(port)}/v1`,
    token,
    setExpectedModel,
    getLastObservedUsage: () => lastObservedUsage,
    getTurnUsageSnapshot: () => lastValidUsageInTurn,
    hasSucceededRequestInTurn: () => turnSucceededCount > 0,
    getLastUpstreamError: () => lastUpstreamError,
    resetObservedTurnState: () => {
      lastObservedUsage = undefined
      lastValidUsageInTurn = undefined
      lastUpstreamError = undefined
      turnSucceededCount = 0
    },
    abortActiveRequests,
    close,
  }
}
