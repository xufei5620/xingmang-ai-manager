import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import http, { type IncomingMessage, type ServerResponse } from 'node:http'
import { StringDecoder } from 'node:string_decoder'
import {
  discardResponseBody,
  readBoundedResponseChunks,
  readBoundedResponseText,
} from '../../bounded-response'
import { redactDiagnosticText } from '../../diagnostics-redaction'
import { isNetworkAuthenticationFailure, isNetworkAuthenticationResponse, networkAuthenticationMessage } from '../../network-failure'
import { redactSecretShapes } from '../../redaction-patterns'
import { extractRelayErrorDetail } from '../../relay-quota-failure'
import {
  DEFAULT_LOOPBACK_CONNECT_TIMEOUT_MS,
  DEFAULT_LOOPBACK_IDLE_TIMEOUT_MS,
  createLoopbackRequestTimeout,
} from '../loopback-timeout'
import {
  LOOPBACK_TURN_GATE_REJECT_HEADERS,
  LOOPBACK_TURN_GATE_REJECT_STATUS,
  buildAnthropicLoopbackTurnGateRejectErrorBody,
  createLoopbackTurnGate,
  type LoopbackTurnGate,
} from '../loopback-turn-gate'
import { normalizeNativeChatTokenUsage } from '../options'
import {
  classifyChatQuotaError,
  classifyChatRequestFailure,
  conversationTooLargeMessage,
  describeChatQuota,
  nativeChatRequestLimitBytes,
  type NativeChatErrorCode,
  type NativeChatQuotaContext,
  type NativeChatTokenUsage,
} from '../types'

export const CLAUDE_LOOPBACK_DEFAULT_CONNECT_TIMEOUT_MS = DEFAULT_LOOPBACK_CONNECT_TIMEOUT_MS
export const CLAUDE_LOOPBACK_DEFAULT_IDLE_TIMEOUT_MS = DEFAULT_LOOPBACK_IDLE_TIMEOUT_MS
export const CLAUDE_LOOPBACK_MAX_REQUEST_BODY_BYTES = nativeChatRequestLimitBytes
export const CLAUDE_LOOPBACK_MAX_RESPONSE_BODY_BYTES = 16 * 1024 * 1024
export const CLAUDE_LOOPBACK_MAX_ERROR_BODY_BYTES = 64 * 1024
export const CLAUDE_LOOPBACK_MAX_SSE_LINE_BYTES = 2 * 1024 * 1024

export interface ClaudeUpstreamCredentials {
  baseUrl: string
  apiKey: string
}

export interface ClaudeObservedFailure {
  code: NativeChatErrorCode
  statusCode?: number
  message: string
  detail: string
  retryable: boolean
  timedOut?: boolean
}

export interface ClaudeLoopbackGatewayOptions {
  resolveCredentials: () => Promise<ClaudeUpstreamCredentials | null> | ClaudeUpstreamCredentials | null
  getQuotaContext?: () => NativeChatQuotaContext
  probeMode?: boolean
  turnGate?: LoopbackTurnGate
  allowLoopbackUpstream?: boolean
  connectTimeoutMs?: number
  idleTimeoutMs?: number
  maxRequestBodyBytes?: number
  maxResponseBodyBytes?: number
  maxErrorBodyBytes?: number
  maxSseLineBytes?: number
  fetchImpl?: typeof fetch
  onLog?: (level: 'info' | 'warn' | 'error', event: string, meta?: Record<string, unknown>) => void
}

export interface ClaudeLoopbackGateway {
  readonly baseUrl: string
  readonly token: string
  readonly probeMode: boolean
  isClosed(): boolean
  resetObservedTurnState(): void
  getLastObservedUsage(): NativeChatTokenUsage | undefined
  getLastObservedFailure(scope?: 'message'): ClaudeObservedFailure | undefined
  abortActiveRequests(): void
  close(): Promise<void>
}

export interface RawAnthropicUsageAccumulator {
  inputTokens?: number
  outputTokens?: number
  cacheReadTokens?: number
  cacheWriteTokens?: number
  totalTokens?: number
  contextWindowTokens?: number
}

const HOP_BY_HOP_AND_AUTH_HEADERS = new Set([
  'authorization',
  'x-api-key',
  'anthropic-auth-token',
  'cookie',
  'set-cookie',
  'origin',
  'host',
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'proxy-connection',
  'te',
  'trailers',
  'transfer-encoding',
  'upgrade',
  'content-length',
  'forwarded',
  'via',
])

const SENSITIVE_KEY_PATTERN =
  /^(authorization|x-api-key|anthropic-auth-token|api[-_]?key|access[-_]?token|refresh[-_]?token|token|secret|password|cookie|set-cookie)$/i

const EXPLICIT_AUTH_403_PATTERN =
  /\b(unauthenticated|unauthorized|invalid.?token|token.?expired|authentication)\b/i

const WHITELISTED_ROUTES: ReadonlyMap<string, readonly ('GET' | 'POST')[]> = new Map([
  ['/v1/messages', ['POST']],
  ['/v1/messages/count_tokens', ['POST']],
  ['/v1/models', ['GET']],
])

function sha256Digest(value: string): Buffer {
  return createHash('sha256').update(value, 'utf8').digest()
}

function timingSafeEqualToken(provided: string, expected: string): boolean {
  if (!provided || !expected) {
    return false
  }
  const left = sha256Digest(provided)
  const right = sha256Digest(expected)
  return timingSafeEqual(left, right)
}

function collectExtraSecrets(secrets: readonly (string | undefined)[]): readonly string[] {
  const result: string[] = []
  for (const item of secrets) {
    if (typeof item === 'string' && item.trim().length > 0) {
      result.push(item.trim())
    }
  }
  return result
}

export function redactClaudeDiagnosticString(
  text: string,
  extraSecrets: readonly (string | undefined)[] = [],
): string {
  const sensitiveValues = collectExtraSecrets(extraSecrets)
  const stage1 = redactDiagnosticText(text, {
    ...(sensitiveValues.length > 0 ? { sensitiveValues } : {}),
  })
  return redactSecretShapes(stage1)
}

export function redactUnknownValue(
  value: unknown,
  extraSecrets: readonly (string | undefined)[] = [],
  depth = 0,
  seen = new WeakSet<object>(),
): unknown {
  if (value === null || value === undefined) {
    return value
  }
  if (typeof value === 'string') {
    return redactClaudeDiagnosticString(value, extraSecrets)
  }
  if (typeof value === 'number' || typeof value === 'boolean') {
    return value
  }
  if (depth >= 8) {
    return '[TRUNCATED]'
  }
  if (Array.isArray(value)) {
    if (seen.has(value)) {
      return '[CIRCULAR]'
    }
    seen.add(value)
    return value.map((item) => redactUnknownValue(item, extraSecrets, depth + 1, seen))
  }
  if (typeof value === 'object') {
    if (seen.has(value)) {
      return '[CIRCULAR]'
    }
    seen.add(value)
    const out: Record<string, unknown> = {}
    for (const [key, entryValue] of Object.entries(value as Record<string, unknown>)) {
      if (SENSITIVE_KEY_PATTERN.test(key)) {
        out[key] = '[REDACTED]'
      } else {
        out[key] = redactUnknownValue(entryValue, extraSecrets, depth + 1, seen)
      }
    }
    return out
  }
  return String(value)
}

export function sanitizeInboundPath(
  rawUrl: string | undefined,
): { ok: true; pathname: string; search: string } | { ok: false; reason: string } {
  if (!rawUrl || typeof rawUrl !== 'string') {
    return { ok: false, reason: 'missing-url' }
  }
  if (!rawUrl.startsWith('/') || rawUrl.startsWith('//')) {
    return { ok: false, reason: 'invalid-path-prefix' }
  }
  for (let i = 0; i < rawUrl.length; i += 1) {
    const code = rawUrl.charCodeAt(i)
    if (code < 0x20 || code === 0x7f) {
      return { ok: false, reason: 'control-char' }
    }
  }
  if (rawUrl.includes('\\')) {
    return { ok: false, reason: 'backslash' }
  }
  const qIndex = rawUrl.indexOf('?')
  const rawPath = qIndex >= 0 ? rawUrl.slice(0, qIndex) : rawUrl
  const lowerRawPath = rawPath.toLowerCase()
  if (
    lowerRawPath.includes('%2f') ||
    lowerRawPath.includes('%5c') ||
    lowerRawPath.includes('%2e') ||
    lowerRawPath.includes('%00') ||
    rawPath.includes('//')
  ) {
    return { ok: false, reason: 'encoded-or-double-slash' }
  }

  for (const rawSegment of rawPath.split('/')) {
    if (rawSegment === '.' || rawSegment === '..') {
      return { ok: false, reason: 'dot-segment' }
    }
  }

  let parsed: URL
  try {
    parsed = new URL(rawUrl, 'http://127.0.0.1')
  } catch {
    return { ok: false, reason: 'url-parse-failed' }
  }
  if (parsed.hostname !== '127.0.0.1' || parsed.username || parsed.password) {
    return { ok: false, reason: 'unexpected-authority' }
  }
  if (parsed.hash) {
    return { ok: false, reason: 'unexpected-hash' }
  }

  for (const segment of parsed.pathname.split('/')) {
    if (segment === '.' || segment === '..') {
      return { ok: false, reason: 'dot-segment' }
    }
  }

  return {
    ok: true,
    pathname: parsed.pathname,
    search: parsed.search,
  }
}

export function resolveUpstreamUrl(
  rawBaseUrl: string,
  inboundPathname: string,
  inboundSearch: string,
  allowLoopbackUpstream: boolean,
): URL {
  if (!rawBaseUrl || typeof rawBaseUrl !== 'string') {
    throw new Error('Upstream base URL is empty')
  }
  let base: URL
  try {
    base = new URL(rawBaseUrl)
  } catch {
    throw new Error('Invalid upstream base URL')
  }
  if (base.username || base.password) {
    throw new Error('Upstream URL must not contain credentials')
  }
  if (base.search || base.hash) {
    throw new Error('Upstream URL must not contain query or hash')
  }
  if (base.protocol === 'https:') {
    // allowed
  } else if (base.protocol === 'http:' && allowLoopbackUpstream) {
    const port = Number(base.port)
    if (base.hostname !== '127.0.0.1' || !Number.isInteger(port) || port <= 0 || port > 65535) {
      throw new Error('Loopback HTTP upstream must target 127.0.0.1:<port>')
    }
  } else {
    throw new Error('Upstream protocol must be HTTPS')
  }

  const normalizedBasePath = base.pathname.replace(/\/+$/, '')
  let targetPath: string
  if (!normalizedBasePath) {
    targetPath = inboundPathname
  } else if (normalizedBasePath.endsWith('/v1') && inboundPathname.startsWith('/v1/')) {
    targetPath = `${normalizedBasePath}${inboundPathname.slice(3)}`
  } else if (normalizedBasePath.endsWith('/v1') && inboundPathname === '/v1') {
    targetPath = normalizedBasePath
  } else {
    targetPath = `${normalizedBasePath}${inboundPathname}`
  }

  const target = new URL(base.origin)
  target.pathname = targetPath
  target.search = inboundSearch
  return target
}

function readSingleHeaderValue(value: string | string[] | undefined): string | null {
  if (typeof value === 'string') {
    return value
  }
  if (Array.isArray(value)) {
    if (value.length === 1 && typeof value[0] === 'string') {
      return value[0]
    }
    return null
  }
  return null
}

function verifyInboundToken(req: IncomingMessage, expectedToken: string): boolean {
  const authHeaderRaw = req.headers.authorization
  const apiKeyHeaderRaw = req.headers['x-api-key']
  const authHeader = readSingleHeaderValue(authHeaderRaw)
  const apiKeyHeader = readSingleHeaderValue(apiKeyHeaderRaw)

  if (authHeaderRaw !== undefined && authHeader === null) {
    return false
  }
  if (apiKeyHeaderRaw !== undefined && apiKeyHeader === null) {
    return false
  }

  let hasAtLeastOneValidHeader = false

  if (authHeader !== null) {
    const match = authHeader.match(/^Bearer\s+(.+)$/i)
    if (!match) {
      return false
    }
    const providedBearer = match[1].trim()
    if (!timingSafeEqualToken(providedBearer, expectedToken)) {
      return false
    }
    hasAtLeastOneValidHeader = true
  }

  if (apiKeyHeader !== null) {
    const providedKey = apiKeyHeader.trim()
    if (!timingSafeEqualToken(providedKey, expectedToken)) {
      return false
    }
    hasAtLeastOneValidHeader = true
  }

  return hasAtLeastOneValidHeader
}

function buildSanitizedUpstreamHeaders(
  reqHeaders: http.IncomingHttpHeaders,
  upstreamApiKey: string,
): Headers {
  const headers = new Headers()
  for (const [rawKey, rawValue] of Object.entries(reqHeaders)) {
    if (rawValue === undefined) {
      continue
    }
    const lower = rawKey.toLowerCase()
    if (
      HOP_BY_HOP_AND_AUTH_HEADERS.has(lower) ||
      lower.startsWith('x-forwarded-') ||
      lower.startsWith('sec-fetch-')
    ) {
      continue
    }
    if (Array.isArray(rawValue)) {
      for (const item of rawValue) {
        if (typeof item === 'string' && item.length > 0) {
          headers.append(lower, item)
        }
      }
    } else if (typeof rawValue === 'string' && rawValue.length > 0) {
      headers.set(lower, rawValue)
    }
  }
  headers.set('authorization', `Bearer ${upstreamApiKey}`)
  return headers
}

function readBoundedInboundBody(
  req: IncomingMessage,
  maxBytes: number,
  signal: AbortSignal,
): Promise<Buffer> {
  if (signal.aborted) {
    return Promise.reject(new Error('INBOUND_BODY_ABORTED'))
  }
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let totalBytes = 0
    let settled = false

    const cleanup = () => {
      signal.removeEventListener('abort', onAbort)
    }

    const fail = (err: Error) => {
      if (settled) {
        return
      }
      settled = true
      cleanup()
      reject(err)
    }

    const onAbort = () => {
      fail(new Error('INBOUND_BODY_ABORTED'))
    }

    signal.addEventListener('abort', onAbort, { once: true })

    req.on('data', (chunk: Buffer) => {
      if (settled) {
        return
      }
      totalBytes += chunk.length
      if (totalBytes > maxBytes) {
        const overflow = new Error(`Inbound request body exceeded ${maxBytes} bytes`) as Error & {
          statusCode?: number
        }
        overflow.statusCode = 413
        fail(overflow)
        req.resume()
        return
      }
      chunks.push(chunk)
    })

    req.on('end', () => {
      if (settled) {
        return
      }
      settled = true
      cleanup()
      resolve(Buffer.concat(chunks))
    })

    req.on('error', (error) => {
      fail(error instanceof Error ? error : new Error(String(error)))
    })
  })
}

function raceWithAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    void promise.catch(() => undefined)
    return Promise.reject(new Error('ABORTED'))
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      void promise.catch(() => undefined)
      reject(new Error('ABORTED'))
    }
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort)
        resolve(value)
      },
      (err) => {
        signal.removeEventListener('abort', onAbort)
        reject(err)
      },
    )
  })
}

function nonNegNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined
}

function positiveNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined
}

export function extractAnthropicUsageObject(payload: unknown): Record<string, unknown> | null {
  if (!payload || typeof payload !== 'object') {
    return null
  }
  const obj = payload as Record<string, unknown>
  if (obj.usage && typeof obj.usage === 'object' && !Array.isArray(obj.usage)) {
    return obj.usage as Record<string, unknown>
  }
  if (obj.message && typeof obj.message === 'object' && !Array.isArray(obj.message)) {
    const msg = obj.message as Record<string, unknown>
    if (msg.usage && typeof msg.usage === 'object' && !Array.isArray(msg.usage)) {
      return msg.usage as Record<string, unknown>
    }
  }
  return null
}

function buildNormalizedFromAccumulator(
  acc: RawAnthropicUsageAccumulator,
): NativeChatTokenUsage | undefined {
  const hasPart =
    acc.inputTokens !== undefined ||
    acc.outputTokens !== undefined ||
    acc.cacheReadTokens !== undefined ||
    acc.cacheWriteTokens !== undefined
  const computedTotal =
    acc.totalTokens !== undefined
      ? acc.totalTokens
      : hasPart
        ? (acc.inputTokens ?? 0) +
          (acc.outputTokens ?? 0) +
          (acc.cacheReadTokens ?? 0) +
          (acc.cacheWriteTokens ?? 0)
        : undefined
  return normalizeNativeChatTokenUsage({
    inputTokens: acc.inputTokens,
    outputTokens: acc.outputTokens,
    cacheReadTokens: acc.cacheReadTokens,
    cacheWriteTokens: acc.cacheWriteTokens,
    totalTokens: computedTotal,
    contextWindowTokens: acc.contextWindowTokens,
  })
}

export function mergeAnthropicTokenUsage(
  prev: RawAnthropicUsageAccumulator,
  payload: unknown,
): { raw: RawAnthropicUsageAccumulator; normalized: NativeChatTokenUsage | undefined } {
  const usageObj = extractAnthropicUsageObject(payload)
  if (!usageObj) {
    return { raw: prev, normalized: buildNormalizedFromAccumulator(prev) }
  }
  const next: RawAnthropicUsageAccumulator = {
    inputTokens: nonNegNumber(usageObj.input_tokens ?? usageObj.inputTokens) ?? prev.inputTokens,
    outputTokens: nonNegNumber(usageObj.output_tokens ?? usageObj.outputTokens) ?? prev.outputTokens,
    cacheReadTokens:
      nonNegNumber(usageObj.cache_read_input_tokens ?? usageObj.cacheReadTokens) ?? prev.cacheReadTokens,
    cacheWriteTokens:
      nonNegNumber(usageObj.cache_creation_input_tokens ?? usageObj.cacheWriteTokens) ?? prev.cacheWriteTokens,
    totalTokens: nonNegNumber(usageObj.total_tokens ?? usageObj.totalTokens) ?? prev.totalTokens,
    contextWindowTokens:
      positiveNumber(usageObj.context_window ?? usageObj.contextWindowTokens) ?? prev.contextWindowTokens,
  }
  return {
    raw: next,
    normalized: buildNormalizedFromAccumulator(next),
  }
}

function sendJsonError(
  res: ServerResponse,
  statusCode: number,
  errorType: string,
  message: string,
  code?: NativeChatErrorCode,
): void {
  if (res.headersSent) {
    if (!res.writableEnded) {
      res.end()
    }
    return
  }
  if (res.writableEnded || res.destroyed) {
    return
  }
  const body = JSON.stringify({
    type: 'error',
    error: {
      type: errorType,
      message,
      ...(code ? { code } : {}),
    },
  })
  res.writeHead(statusCode, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    ...(statusCode === 413 || statusCode === 408 ? { connection: 'close' } : {}),
  })
  res.end(body)
}

export function classifyUpstreamError(
  statusCode: number,
  parsedBody: unknown,
  fallbackDetail: string,
  extraSecrets: readonly (string | undefined)[],
  quotaContext?: NativeChatQuotaContext,
): ClaudeObservedFailure {
  const redactedBody = parsedBody !== undefined ? redactUnknownValue(parsedBody, extraSecrets) : undefined
  const extracted =
    redactedBody !== undefined ? extractRelayErrorDetail(redactedBody) : ''
  const detail = redactClaudeDiagnosticString(
    extracted || fallbackDetail.trim() || `HTTP ${statusCode}`,
    extraSecrets,
  )

  const quotaCode = classifyChatQuotaError(statusCode, redactedBody, detail, quotaContext)
  if (quotaCode) {
    const message = describeChatQuota(quotaCode, detail, quotaContext).customerMessage
    return {
      code: quotaCode,
      statusCode,
      message,
      detail: message,
      retryable: quotaCode === 'MODEL_TEMPORARILY_UNAVAILABLE',
    }
  }

  const rejection = classifyChatRequestFailure(statusCode, detail)
  if (rejection) {
    return {
      code: rejection.code,
      statusCode,
      message: rejection.customerMessage,
      detail: rejection.customerMessage,
      retryable: rejection.code === 'MODEL_TEMPORARILY_UNAVAILABLE',
    }
  }

  if (statusCode === 401) {
    return {
      code: 'UNAUTHENTICATED',
      statusCode,
      message: detail,
      detail,
      retryable: false,
    }
  }

  if (statusCode === 403) {
    const isAuthFailure = EXPLICIT_AUTH_403_PATTERN.test(detail)
    return {
      code: isAuthFailure ? 'UNAUTHENTICATED' : 'BACKEND_GUARD_BLOCKED',
      statusCode,
      message: detail,
      detail,
      retryable: false,
    }
  }

  if (statusCode === 408 || statusCode === 502 || statusCode === 503 || statusCode === 504) {
    return {
      code: 'NETWORK_ERROR',
      statusCode,
      message: detail,
      detail,
      retryable: true,
    }
  }

  if (statusCode === 429 || statusCode >= 500) {
    return {
      code: 'PROVIDER_UNAVAILABLE',
      statusCode,
      message: detail,
      detail,
      retryable: true,
    }
  }

  return {
    code: 'PROVIDER_RESPONSE_FAILED',
    statusCode,
    message: detail,
    detail,
    retryable: false,
  }
}

export async function startClaudeLoopbackGateway(
  options: ClaudeLoopbackGatewayOptions,
): Promise<ClaudeLoopbackGateway> {
  const token = randomBytes(32).toString('base64url')
  const probeMode = Boolean(options.probeMode)
  const turnGate = options.turnGate ?? createLoopbackTurnGate()
  const allowLoopbackUpstream = Boolean(options.allowLoopbackUpstream)
  const connectTimeoutMs = options.connectTimeoutMs ?? DEFAULT_LOOPBACK_CONNECT_TIMEOUT_MS
  const idleTimeoutMs = options.idleTimeoutMs ?? DEFAULT_LOOPBACK_IDLE_TIMEOUT_MS
  const maxRequestBodyBytes = options.maxRequestBodyBytes ?? CLAUDE_LOOPBACK_MAX_REQUEST_BODY_BYTES
  const maxResponseBodyBytes = options.maxResponseBodyBytes ?? CLAUDE_LOOPBACK_MAX_RESPONSE_BODY_BYTES
  const maxErrorBodyBytes = options.maxErrorBodyBytes ?? CLAUDE_LOOPBACK_MAX_ERROR_BODY_BYTES
  const maxSseLineBytes = options.maxSseLineBytes ?? CLAUDE_LOOPBACK_MAX_SSE_LINE_BYTES
  const fetchImpl = options.fetchImpl ?? fetch

  let closed = false
  let revoked = false
  let nextRequestSeq = 0
  let activeMessageSeq = 0
  let activeAuxSeq = 0
  let turnEpoch = 0
  let lastObservedUsage: NativeChatTokenUsage | undefined
  let lastObservedFailure: ClaudeObservedFailure | undefined
  let lastMessageFailure: ClaudeObservedFailure | undefined
  const activeControllers = new Map<number, AbortController>()

  const sendTurnGateRejected = (res: ServerResponse): void => {
    if (res.headersSent || res.writableEnded || res.destroyed) {
      return
    }
    const body = buildAnthropicLoopbackTurnGateRejectErrorBody()
    res.writeHead(LOOPBACK_TURN_GATE_REJECT_STATUS, {
      ...LOOPBACK_TURN_GATE_REJECT_HEADERS,
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    })
    res.end(body)
  }

  const handleRequest = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    if (req.headers.origin !== undefined) {
      sendJsonError(res, 403, 'forbidden', 'Origin header is not allowed')
      return
    }

    if (closed || revoked || !verifyInboundToken(req, token)) {
      sendJsonError(res, 401, 'authentication_error', 'Unauthorized')
      return
    }

    const sanitizedPath = sanitizeInboundPath(req.url)
    if (!sanitizedPath.ok) {
      sendJsonError(res, 403, 'forbidden', `Rejected path: ${sanitizedPath.reason}`)
      return
    }
    const method = (req.method ?? 'GET').toUpperCase()
    const allowedMethods = WHITELISTED_ROUTES.get(sanitizedPath.pathname)
    if (!allowedMethods || (method !== 'GET' && method !== 'POST') || !allowedMethods.includes(method)) {
      sendJsonError(res, 403, 'forbidden', 'Route or method not allowed')
      return
    }
    if (probeMode && method === 'POST') {
      sendJsonError(res, 403, 'forbidden', 'Write API routes disabled in probe mode')
      return
    }

    const turnLease = method === 'POST' ? turnGate.tryAcquire() : null
    if (turnLease && !turnLease.allowed) {
      sendTurnGateRejected(res)
      return
    }

    const reqSeq = ++nextRequestSeq
    const isMessageRoute = sanitizedPath.pathname === '/v1/messages'
    if (isMessageRoute) {
      activeMessageSeq = reqSeq
      lastObservedFailure = undefined
      lastMessageFailure = undefined
    } else {
      activeAuxSeq = reqSeq
    }
    const requestEpoch = turnEpoch
    let recordedThisRequestError = false

    const canRecordForTurn = () => {
      if (closed || requestEpoch !== turnEpoch) {
        return false
      }
      if (isMessageRoute) {
        return reqSeq === activeMessageSeq
      }
      return reqSeq >= activeMessageSeq && reqSeq === activeAuxSeq
    }

    const recordFailureOnce = (failure: ClaudeObservedFailure) => {
      if (recordedThisRequestError) {
        return
      }
      recordedThisRequestError = true
      if (canRecordForTurn()) {
        lastObservedFailure = failure
        if (isMessageRoute) lastMessageFailure = failure
      }
    }

    // Do not give the tool a proxy challenge or an untrusted page to interpret as a reply.
    const rejectNetworkAuthentication = (statusCode: number) => {
      recordFailureOnce({
        code: 'NETWORK_ERROR', statusCode, message: networkAuthenticationMessage, detail: networkAuthenticationMessage, retryable: false,
      })
      if (res.headersSent || res.writableEnded || res.destroyed) return
      res.setHeader('x-should-retry', 'false')
      sendJsonError(res, statusCode, 'api_error', networkAuthenticationMessage, 'NETWORK_ERROR')
    }

    const parentController = new AbortController()
    let gateAborted = false
    const onTurnGateAbort = () => {
      gateAborted = true
      parentController.abort(new Error('LOOPBACK_TURN_GATE_CLOSED'))
    }
    if (turnLease) {
      if (turnLease.signal.aborted) {
        onTurnGateAbort()
      } else {
        turnLease.signal.addEventListener('abort', onTurnGateAbort, { once: true })
      }
    }
    activeControllers.set(reqSeq, parentController)

    const timeout = createLoopbackRequestTimeout({
      connectTimeoutMs,
      idleTimeoutMs,
      parentSignal: parentController.signal,
    })

    const onClientClose = () => {
      if (!res.writableEnded) {
        parentController.abort(new Error('DOWNSTREAM_CLIENT_CLOSED'))
      }
    }
    res.on('close', onClientClose)

    let resolvedCredentials: ClaudeUpstreamCredentials | null = null
    try {
      try {
        resolvedCredentials = await raceWithAbort(
          Promise.resolve().then(() => options.resolveCredentials()),
          timeout.signal,
        )
      } catch (credErr) {
        if (timeout.isTimedOut()) {
          const failure: ClaudeObservedFailure = {
            code: 'NETWORK_ERROR',
            statusCode: 408,
            message: 'Upstream credential resolution timed out',
            detail: 'Upstream credential resolution timed out',
            retryable: true,
            timedOut: true,
          }
          recordFailureOnce(failure)
          sendJsonError(res, 408, 'timeout_error', failure.message, 'NETWORK_ERROR')
          return
        }
        if (gateAborted) {
          sendTurnGateRejected(res)
          return
        }
        if (timeout.signal.aborted || closed) {
          return
        }
        const safeMsg = redactClaudeDiagnosticString(
          credErr instanceof Error ? credErr.message : String(credErr),
          [token],
        )
        const failure: ClaudeObservedFailure = {
          code: 'TOOL_NOT_CONFIGURED',
          statusCode: 500,
          message: safeMsg,
          detail: safeMsg,
          retryable: false,
        }
        recordFailureOnce(failure)
        sendJsonError(res, 500, 'api_error', safeMsg, 'TOOL_NOT_CONFIGURED')
        return
      }

      if (!resolvedCredentials || !resolvedCredentials.apiKey || !resolvedCredentials.baseUrl) {
        const failure: ClaudeObservedFailure = {
          code: 'TOOL_NOT_CONFIGURED',
          statusCode: 401,
          message: 'Upstream credentials unavailable',
          detail: 'Upstream credentials unavailable',
          retryable: false,
        }
        recordFailureOnce(failure)
        sendJsonError(res, 401, 'authentication_error', failure.message, 'TOOL_NOT_CONFIGURED')
        return
      }

      // 一次请求中的 HTTP 和流式错误都按发出请求时的账号判断。
      const quotaContext = options.getQuotaContext?.()
      let upstreamUrl: URL
      try {
        upstreamUrl = resolveUpstreamUrl(
          resolvedCredentials.baseUrl,
          sanitizedPath.pathname,
          sanitizedPath.search,
          allowLoopbackUpstream,
        )
      } catch (err) {
        const detail = redactClaudeDiagnosticString(
          err instanceof Error ? err.message : 'Invalid upstream URL',
          [resolvedCredentials.apiKey, token],
        )
        const failure: ClaudeObservedFailure = {
          code: 'NETWORK_ERROR',
          statusCode: 502,
          message: detail,
          detail,
          retryable: false,
        }
        recordFailureOnce(failure)
        sendJsonError(res, 502, 'api_error', detail, 'NETWORK_ERROR')
        return
      }

      let inboundBody: Buffer | undefined
      if (method === 'POST') {
        try {
          inboundBody = await readBoundedInboundBody(req, maxRequestBodyBytes, timeout.signal)
        } catch (err) {
          if (timeout.isTimedOut()) {
            const failure: ClaudeObservedFailure = {
              code: 'NETWORK_ERROR',
              statusCode: 408,
              message: 'Inbound request timed out',
              detail: 'Inbound request timed out',
              retryable: true,
              timedOut: true,
            }
            recordFailureOnce(failure)
            sendJsonError(res, 408, 'timeout_error', failure.message, 'NETWORK_ERROR')
            return
          }
          if (gateAborted) {
            sendTurnGateRejected(res)
            return
          }
          if (timeout.signal.aborted || closed) {
            return
          }
          const status =
            err && typeof err === 'object' && 'statusCode' in err && (err as { statusCode?: number }).statusCode === 413
              ? 413
              : 400
          const code: NativeChatErrorCode = status === 413 ? 'ATTACHMENT_LIMIT_EXCEEDED' : 'PROVIDER_RESPONSE_FAILED'
          const msg = status === 413 ? conversationTooLargeMessage : 'Invalid request body'
          const failure: ClaudeObservedFailure = {
            code,
            statusCode: status,
            message: msg,
            detail: msg,
            retryable: false,
          }
          recordFailureOnce(failure)
          sendJsonError(res, status, 'invalid_request_error', msg, code)
          return
        }
      }

      if (timeout.signal.aborted || closed) {
        if (timeout.isTimedOut()) {
          const failure: ClaudeObservedFailure = {
            code: 'NETWORK_ERROR',
            statusCode: 408,
            message: 'Upstream request timed out',
            detail: 'Upstream request timed out',
            retryable: true,
            timedOut: true,
          }
          recordFailureOnce(failure)
          sendJsonError(res, 408, 'timeout_error', failure.message, 'NETWORK_ERROR')
        } else if (gateAborted) {
          sendTurnGateRejected(res)
        }
        return
      }

      const upstreamHeaders = buildSanitizedUpstreamHeaders(
        req.headers,
        resolvedCredentials.apiKey,
      )

      let upstreamResponse: Response
      try {
        upstreamResponse = await fetchImpl(upstreamUrl.toString(), {
          method,
          headers: upstreamHeaders,
          ...(inboundBody !== undefined ? { body: new Uint8Array(inboundBody) } : {}),
          redirect: 'error',
          signal: timeout.signal,
        })
        timeout.onHeadersReceived()
      } catch (err) {
        if (timeout.isTimedOut()) {
          const failure: ClaudeObservedFailure = {
            code: 'NETWORK_ERROR',
            statusCode: 408,
            message: 'Upstream request timed out',
            detail: 'Upstream request timed out',
            retryable: true,
            timedOut: true,
          }
          recordFailureOnce(failure)
          sendJsonError(res, 408, 'timeout_error', failure.message, 'NETWORK_ERROR')
          return
        }
        if (gateAborted) {
          sendTurnGateRejected(res)
          return
        }
        if (timeout.signal.aborted || closed) {
          return
        }
        if (isNetworkAuthenticationFailure(err)) {
          rejectNetworkAuthentication(502)
          return
        }
        const rawMessage = err instanceof Error ? err.message : String(err)
        const safeMessage = redactClaudeDiagnosticString(rawMessage, [
          resolvedCredentials.apiKey,
          token,
        ])
        const failure: ClaudeObservedFailure = {
          code: 'NETWORK_ERROR',
          statusCode: 502,
          message: safeMessage,
          detail: safeMessage,
          retryable: true,
        }
        recordFailureOnce(failure)
        sendJsonError(res, 502, 'api_error', safeMessage, 'NETWORK_ERROR')
        return
      }

      const redirect = upstreamResponse.status >= 300 && upstreamResponse.status < 400
      const contentType = upstreamResponse.headers.get('content-type') ?? 'application/json; charset=utf-8'
      if (upstreamResponse.type === 'opaqueredirect' || isNetworkAuthenticationResponse(upstreamResponse.status, contentType)) {
        discardResponseBody(upstreamResponse.body)
        rejectNetworkAuthentication(redirect || upstreamResponse.type === 'opaqueredirect' ? 502 : 403)
        return
      }
      if (redirect) {
        discardResponseBody(upstreamResponse.body)
        const failure: ClaudeObservedFailure = {
          code: 'NETWORK_ERROR',
          statusCode: 502,
          message: 'Upstream redirect blocked',
          detail: 'Upstream redirect blocked',
          retryable: false,
        }
        recordFailureOnce(failure)
        sendJsonError(res, 502, 'api_error', failure.message, 'NETWORK_ERROR')
        return
      }

      const secrets = [resolvedCredentials.apiKey, token]

      if (!upstreamResponse.ok) {
        let errorText = ''
        try {
          errorText = await readBoundedResponseText(
            upstreamResponse,
            maxErrorBodyBytes,
            'claude-loopback-upstream-error',
            { guard: { signal: timeout.signal, onChunk: () => timeout.onChunk() } },
          )
        } catch (readErr) {
          if (timeout.isTimedOut()) {
            const failure: ClaudeObservedFailure = {
              code: 'NETWORK_ERROR',
              statusCode: 408,
              message: 'Upstream error body timed out',
              detail: 'Upstream error body timed out',
              retryable: true,
              timedOut: true,
            }
            recordFailureOnce(failure)
            sendJsonError(res, 408, 'timeout_error', failure.message, 'NETWORK_ERROR')
            return
          }
          errorText = readErr instanceof Error ? readErr.message : ''
        }

        if (isNetworkAuthenticationResponse(upstreamResponse.status, contentType, errorText)) {
          rejectNetworkAuthentication(403)
          return
        }
        let parsedErrorJson: unknown
        try {
          parsedErrorJson = errorText ? JSON.parse(errorText) : undefined
        } catch {
          parsedErrorJson = undefined
        }

        const failure = classifyUpstreamError(
          upstreamResponse.status,
          parsedErrorJson,
          errorText,
          secrets,
          quotaContext,
        )
        recordFailureOnce(failure)

        const safeErrorPayload =
          parsedErrorJson !== undefined
            ? redactUnknownValue(parsedErrorJson, secrets)
            : {
                type: 'error',
                error: {
                  type: 'api_error',
                  message: failure.detail,
                  code: failure.code,
                },
              }
        if (!res.headersSent && !res.writableEnded && !res.destroyed) {
          res.writeHead(upstreamResponse.status, {
            'content-type': 'application/json; charset=utf-8',
            'cache-control': 'no-store',
          })
          res.end(JSON.stringify(safeErrorPayload))
        }
        return
      }

      const isEventStream = contentType.toLowerCase().includes('text/event-stream')

      if (isEventStream) {
        res.writeHead(upstreamResponse.status, {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-cache, no-store',
        })

        let usageAcc: RawAnthropicUsageAccumulator = {}
        let answerStarted = false
        let sseBuffer = ''
        let sseLineBytes = 0
        let skippingOverflowLine = false
        const decoder = new StringDecoder('utf8')

        const processSseLine = (line: string) => {
          const isData = line.startsWith('data:')
          const jsonPart = (isData ? line.slice(5) : line).trim()
          // 历史站排队保活后可能直接接普通 JSON，只认整行的错误对象，不从正文或工具参数里找。
          if (!jsonPart || (!isData && !jsonPart.startsWith('{'))) return
          if (jsonPart === '[DONE]' || (!isData && Buffer.byteLength(line) > maxErrorBodyBytes)) {
            answerStarted = true
            return
          }
          try {
            const eventPayload = JSON.parse(jsonPart) as Record<string, unknown>
            if (eventPayload.type === 'ping' && Object.keys(eventPayload).length === 1) return
            const isError = isData
              ? eventPayload.type === 'error' || eventPayload.error
              : eventPayload.error && typeof eventPayload.error === 'object' && !Array.isArray(eventPayload.error)
            if (isError) {
              // 历史站只在排队结束、模型还没开始回答时复查余额。之后同一句话不能归到客户账户。
              const failure = classifyUpstreamError(
                upstreamResponse.status,
                eventPayload,
                'Upstream stream error',
                secrets,
                answerStarted ? undefined : quotaContext,
              )
              recordFailureOnce(failure)
            }
            if (isData && sanitizedPath.pathname === '/v1/messages') {
              const merged = mergeAnthropicTokenUsage(usageAcc, eventPayload)
              usageAcc = merged.raw
              if (merged.normalized && canRecordForTurn()) {
                lastObservedUsage = merged.normalized
              }
            }
          } catch {
            // 无法确认前面只有保活时，后续报错不能用来提示客户充值。
          }
          answerStarted = true
        }

        const consumeSseChunk = (chunkText: string) => {
          let cursor = 0
          while (cursor < chunkText.length) {
            const nl = chunkText.indexOf('\n', cursor)
            if (nl === -1) {
              const tail = chunkText.slice(cursor)
              if (skippingOverflowLine) {
                break
              }
              const tailBytes = Buffer.byteLength(tail, 'utf8')
              if (sseLineBytes + tailBytes > maxSseLineBytes) {
                sseBuffer = ''
                sseLineBytes = 0
                skippingOverflowLine = true
                answerStarted = true
                options.onLog?.('warn', 'claude-loopback-sse-line-overflow', {
                  maxSseLineBytes,
                })
                break
              }
              sseBuffer += tail
              sseLineBytes += tailBytes
              break
            }

            const part = chunkText.slice(cursor, nl)
            cursor = nl + 1
            if (skippingOverflowLine) {
              skippingOverflowLine = false
              sseBuffer = ''
              sseLineBytes = 0
              continue
            }
            const partBytes = Buffer.byteLength(part, 'utf8')
            if (sseLineBytes + partBytes > maxSseLineBytes) {
              sseBuffer = ''
              sseLineBytes = 0
              answerStarted = true
              options.onLog?.('warn', 'claude-loopback-sse-line-overflow', {
                maxSseLineBytes,
              })
              continue
            }
            const fullLine = sseBuffer + part
            sseBuffer = ''
            sseLineBytes = 0
            processSseLine(fullLine)
          }
        }

        try {
          await readBoundedResponseChunks(
            upstreamResponse,
            maxResponseBodyBytes,
            'claude-loopback-sse-response',
            (chunk) => {
              if (closed || res.writableEnded) {
                return
              }
              res.write(chunk)
              consumeSseChunk(decoder.write(chunk))
            },
            { guard: { signal: timeout.signal, onChunk: () => timeout.onChunk() } },
          )
          const trailing = decoder.end()
          if (trailing) {
            consumeSseChunk(trailing)
          }
          if (!skippingOverflowLine && sseBuffer.length > 0) {
            processSseLine(sseBuffer)
          }
        } catch (streamErr) {
          if (timeout.isTimedOut()) {
            recordFailureOnce({
              code: 'NETWORK_ERROR',
              statusCode: 408,
              message: 'Upstream stream timed out',
              detail: 'Upstream stream timed out',
              retryable: true,
              timedOut: true,
            })
          } else if (!gateAborted && !timeout.signal.aborted && !closed) {
            const detail = redactClaudeDiagnosticString(
              streamErr instanceof Error ? streamErr.message : String(streamErr),
              secrets,
            )
            recordFailureOnce({
              code: 'NETWORK_ERROR',
              statusCode: 502,
              message: detail,
              detail,
              retryable: true,
            })
          }
        } finally {
          if (!res.writableEnded) {
            res.end()
          }
        }
        return
      }

      let responseText = ''
      try {
        responseText = await readBoundedResponseText(
          upstreamResponse,
          maxResponseBodyBytes,
          'claude-loopback-json-response',
          { guard: { signal: timeout.signal, onChunk: () => timeout.onChunk() } },
        )
      } catch (readErr) {
        if (timeout.isTimedOut()) {
          const failure: ClaudeObservedFailure = {
            code: 'NETWORK_ERROR',
            statusCode: 408,
            message: 'Upstream response timed out',
            detail: 'Upstream response timed out',
            retryable: true,
            timedOut: true,
          }
          recordFailureOnce(failure)
          sendJsonError(res, 408, 'timeout_error', failure.message, 'NETWORK_ERROR')
          return
        }
        if (gateAborted) {
          sendTurnGateRejected(res)
          return
        }
        if (timeout.signal.aborted || closed) {
          return
        }
        const detail = redactClaudeDiagnosticString(
          readErr instanceof Error ? readErr.message : String(readErr),
          secrets,
        )
        const failure: ClaudeObservedFailure = {
          code: 'NETWORK_ERROR',
          statusCode: 502,
          message: detail,
          detail,
          retryable: true,
        }
        recordFailureOnce(failure)
        sendJsonError(res, 502, 'api_error', detail, 'NETWORK_ERROR')
        return
      }

      if (isNetworkAuthenticationResponse(upstreamResponse.status, contentType, responseText)) {
        rejectNetworkAuthentication(403)
        return
      }
      if (sanitizedPath.pathname === '/v1/messages' && responseText) {
        try {
          const parsedJson = JSON.parse(responseText) as unknown
          if (
            parsedJson &&
            typeof parsedJson === 'object' &&
            !Array.isArray(parsedJson) &&
            ((parsedJson as Record<string, unknown>).type === 'error' ||
              (parsedJson as Record<string, unknown>).error)
          ) {
            recordFailureOnce(
              classifyUpstreamError(
                upstreamResponse.status,
                parsedJson,
                'Upstream error payload',
                secrets,
                quotaContext,
              ),
            )
          }
          const merged = mergeAnthropicTokenUsage({}, parsedJson)
          if (merged.normalized && canRecordForTurn()) {
            lastObservedUsage = merged.normalized
          }
        } catch {
          // ignore non-JSON body parsing
        }
      }

      if (!res.headersSent && !res.writableEnded && !res.destroyed) {
        res.writeHead(upstreamResponse.status, {
          'content-type': contentType,
          'cache-control': 'no-store',
        })
        res.end(responseText)
      }
    } finally {
      if (turnLease) {
        turnLease.signal.removeEventListener('abort', onTurnGateAbort)
        turnLease.release()
      }
      timeout.dispose()
      res.removeListener('close', onClientClose)
      activeControllers.delete(reqSeq)
    }
  }

  const server = http.createServer((req, res) => {
    void handleRequest(req, res).catch((err) => {
      const detail = redactClaudeDiagnosticString(
        err instanceof Error ? err.message : String(err),
        [token],
      )
      options.onLog?.('error', 'claude-loopback-unhandled-error', { detail })
      sendJsonError(res, 500, 'api_error', 'Internal loopback gateway error', 'PROVIDER_RESPONSE_FAILED')
    })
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
  if (!address || typeof address === 'string') {
    await new Promise<void>((resolve) => server.close(() => resolve()))
    throw new Error('Failed to bind Claude loopback gateway on 127.0.0.1')
  }
  const baseUrl = `http://127.0.0.1:${address.port}`

  const abortActiveRequests = () => {
    for (const controller of activeControllers.values()) {
      try {
        controller.abort(new Error('LOOPBACK_REQUEST_ABORTED'))
      } catch {
        // ignore abort error
      }
    }
    activeControllers.clear()
  }

  return {
    baseUrl,
    token,
    probeMode,
    isClosed() {
      return closed
    },
    resetObservedTurnState() {
      turnEpoch += 1
      lastObservedUsage = undefined
      lastObservedFailure = undefined
      lastMessageFailure = undefined
    },
    getLastObservedUsage() {
      return lastObservedUsage
    },
    getLastObservedFailure(scope) {
      return scope === 'message' ? lastMessageFailure : lastObservedFailure
    },
    abortActiveRequests,
    async close() {
      if (closed) {
        return
      }
      closed = true
      revoked = true
      turnGate.dispose('gateway-closed')
      abortActiveRequests()
      await new Promise<void>((resolve) => {
        server.close(() => resolve())
        if (typeof server.closeAllConnections === 'function') {
          server.closeAllConnections()
        }
      })
    },
  }
}
