import {
  AI_CHAT_ENDPOINTS,
  buildChatCompletionsRequest,
  toChatCompletionsWireBody,
  type AiChatMessage,
  type AiChatParameters,
  type ChatCompletionsRequestBody,
  type ChatCompletionsWireBody,
} from './ai-chat-protocol'
import { chatKeyQuotaExhaustedMessage } from './account-key-quota'
import { ChatKeyQuotaExhaustedError, type ChatCredentialCoordinator } from './chat-credential-coordinator'
import { observeAiOperation, type AiOperationStartedObserver } from './ai-operation-lifecycle'
import { classifyNetworkFailure, isHtmlContentType, isJsonContentType, isServiceUnavailableResponse, networkFailureMessages } from './network-failure'
import { extractRelayErrorDetail } from './relay-quota-failure'
import { modelProbeFailure, resolveAiRequestQuota, type AiRequestQuota } from './ai-request-quota'
import { classifyChatRequestFailure } from './native-chat/types'
import { ChatKeyDisabledError, chatKeyDisabledMessage } from './new-api-client'
import { unsentRequestFailure } from './relay-line-fetch'
import { reportRelayAnswer, reportRelayDispatch } from './relay-request-id'
import type { AiRelayBillingObserver } from './ai-operation-progress'
import { AiAnswerCutOffError, resolveAnswerCutOff, type AiAnswerCutOff } from './ai-answer-cut-off'

export type { AiAnswerCutOff } from './ai-answer-cut-off'

export const AI_CHAT_STREAM_LIMITS = {
  requestIdLength: 160,
  // `fetch` resolves after response headers arrive. Reasoning models and a
  // queued relay can legitimately take longer than 15 seconds to produce that
  // first response, while the total request remains bounded below.
  connectionTimeoutMs: 60_000,
  // 长思考模型可能好几分钟不出一个字，有的中转连保活注释都不发。45 秒就断，
  // 会把已经在计费的回复截掉（Q43）。收到任何字节都算有动静，见 resetIdleTimer。
  idleTimeoutMs: 180_000,
  // 总时长只防连接一直挂着不放；长思考加长回复也该在半小时内写完。
  totalTimeoutMs: 1_800_000,
  batchIntervalMs: 50,
  eventBytes: 256 * 1024,
  fragmentBytes: 64 * 1024,
  outputBytes: 2 * 1024 * 1024,
  responseBytes: 8 * 1024 * 1024,
  errorBytes: 16 * 1024,
  concurrentRequests: 32,
  concurrentRequestsPerSender: 4,
} as const

export type AiChatStreamLimits = {
  [Key in keyof typeof AI_CHAT_STREAM_LIMITS]: number
}

export type AiChatStreamErrorCode =
  | 'credential-error'
  | 'key-quota-exhausted'
  | 'model-unavailable'
  | 'connection-timeout'
  | 'idle-timeout'
  | 'total-timeout'
  | 'network-error'
  | 'upstream-http-error'
  | 'service-unavailable'
  | 'invalid-stream-response'
  | 'stream-closed'
  | 'response-limit-exceeded'
  | 'event-limit-exceeded'
  | 'fragment-limit-exceeded'
  | 'output-limit-exceeded'
  | 'image-unavailable'

export type AiChatStreamEvent =
  | {
      type: 'delta'
      requestId: string
      sequence: number
      content?: string
      reasoning?: string
    }
  | {
      type: 'complete'
      requestId: string
      sequence: number
      durationMs: number
      receivedBytes: number
      outputBytes: number
      /** Set when the answer was cut short (output cap or content filter); absent = finished normally. */
      cutOff?: AiAnswerCutOff
    }
  | {
      type: 'error'
      requestId: string
      sequence: number
      code: AiChatStreamErrorCode
      message: string
    }
  | {
      type: 'canceled'
      requestId: string
      sequence: number
    }

export type AiChatStreamLogEntry = {
  requestId: string
  status: 'complete' | 'error' | 'canceled' | 'sender-gone'
  phase: 'credential' | 'response-headers' | 'response-stream'
  errorCode?: AiChatStreamErrorCode
  httpStatus?: number
  cutOff?: AiAnswerCutOff
  durationMs: number
  receivedBytes: number
  outputBytes: number
}

export type StartAiChatStreamInput = {
  senderId: number
  /** 主进程接单时的账号，在凭据准备期间也能按账号停掉请求。 */
  expectedUserId?: number
  requestId: string
  group: string
  model: string
  messages: readonly AiChatMessage[]
  parameters?: AiChatParameters
}

export type StartAiChatStreamResult = {
  accepted: true
  requestId: string
}

export interface AiChatServiceClock {
  now(): number
  setTimeout(callback: () => void, delayMs: number): unknown
  clearTimeout(handle: unknown): void
}

/** 一次性请求里 Claude 平时写的长度上限，见 defaultOnceParameters。 */
export const usualClaudeAnswerTokens = 16_000

/**
 * 客户自己设过的照旧带上，没设的：
 * - Claude 从 Opus 4.7、Sonnet 5 起不收 temperature，GPT 从 5 起也只收默认值，写了整次请求会被拒（HTTP 400）。
 * - 不写长度上限时，账号站替 Claude 填 8,192，思考也算在里面。写到一半被截断的回答不能用，钱却已经花了。
 *   3 系列本身就只能写这么多。别家按自己的上限来，写了反而可能截短。
 */
function defaultOnceParameters(model: string): AiChatParameters {
  const name = model.trim()
  if (/^claude-(?!3)/i.test(name)) return { maxTokens: usualClaudeAnswerTokens }
  return /^(?:claude|gpt|chatgpt|o\d)/i.test(name) ? {} : { temperature: 0 }
}

export interface CompleteAiChatOnceInput {
  expectedUserId?: number
  group: string
  model: string
  messages: readonly AiChatMessage[]
  parameters?: AiChatParameters
  signal?: AbortSignal
  /** The canvas run's 实扣 bookkeeping (画布完善第 2b 条第 3 步). */
  billing?: AiRelayBillingObserver
  /**
   * Resolves the image ids in `messages` to data URIs (画布完善第 6 条). Called
   * only once the credential names the account, with that account's user id,
   * and before anything is sent; a throw stops the request unpaid.
   */
  readImages?(userId: number, signal: AbortSignal): Promise<ReadonlyMap<string, string>>
  /**
   * 凭据和内容都备好、付费请求发出去之前等它做完；抛错就不发。没人看着的任务在这里把「已交出」写进硬盘，
   * 以后断电、断线才分得清这一次到底发没发。
   */
  beforeSend?(): Promise<void>
  /** 等响应头最多多久，缺省跟聊天一样。 */
  connectionTimeoutMs?: number
}

/**
 * completeOnce 的失败。文字跟以前一样；code 给没人看着的任务分辨「确定没发出去」「对方拒绝」「结果不明」，
 * 光看文字分不出来。answered 是对方明确拒绝，那种不扣费；超时和服务器出错不算，后面的模型可能还在写。
 */
export class AiChatOnceError extends Error {
  readonly code: AiChatStreamErrorCode
  readonly answered: boolean
  readonly quota: AiRequestQuota | null
  /** 对方说这把密钥、这个分组用不了这个型号：再发一次还是一样，要换一家或重读名单。 */
  readonly modelRefused: boolean

  constructor(message: string, code: AiChatStreamErrorCode, answered: boolean, quota: AiRequestQuota | null, modelRefused = false) {
    super(message)
    this.name = 'AiChatOnceError'
    this.code = code
    this.answered = answered
    this.quota = quota
    this.modelRefused = modelRefused
  }
}

export interface AiChatService {
  start(input: StartAiChatStreamInput): StartAiChatStreamResult
  completeOnce(input: CompleteAiChatOnceInput): Promise<string>
  cancel(senderId: number, requestId: string, expectedUserId?: number): boolean
  cancelSender(senderId: number): number
  cancelUser(userId: number): number
  cancelAll(): number
  activeCount(): number
  whenIdle(): Promise<void>
  dispose(): void
}

type FetchImplementation = (input: string | URL, init?: RequestInit) => Promise<Response>

export type AiChatServiceOptions = {
  credentialCoordinator: Pick<ChatCredentialCoordinator, 'resolveCredential'>
  emit(senderId: number, event: AiChatStreamEvent): void
  fetchImpl?: FetchImplementation
  baseUrl?: string
  /** 这个站的账号后端。缺省按 new-api，Sub2API 计费复查那句余额不足不认（见 classifySub2apiBillingFailure）。 */
  backend?: 'new-api' | 'sub2api'
  clock?: AiChatServiceClock
  log?: (entry: AiChatStreamLogEntry) => void
  limits?: Partial<AiChatStreamLimits>
  onRequestStarted?: AiOperationStartedObserver
  /** Reads an image the user attached, as a data URI, from the account's own store. */
  readChatImage?: (userId: number, assetId: string) => Promise<string>
}

type ResolvedLimits = AiChatStreamLimits

type TerminalStatus = AiChatStreamLogEntry['status']

type ActiveRequest = {
  key: string
  senderId: number
  requestId: string
  userId: number | null
  body: ChatCompletionsRequestBody
  group: string
  controller: AbortController
  reader: ReadableStreamDefaultReader<Uint8Array> | null
  startedAt: number
  receivedBytes: number
  outputBytes: number
  sequence: number
  pendingContent: string
  pendingReasoning: string
  received: ReceivedOutput
  completed: boolean
  cutOff: AiAnswerCutOff | null
  phase: AiChatStreamLogEntry['phase']
  responseStatus: number | null
  connectionTimer: unknown | null
  idleTimer: unknown | null
  totalTimer: unknown | null
  batchTimer: unknown | null
  onSettled(): void
}

class StreamFailure extends Error {
  readonly code: AiChatStreamErrorCode
  readonly quota: AiRequestQuota | null
  readonly modelRefused: boolean

  constructor(code: AiChatStreamErrorCode, message: string, quota: AiRequestQuota | null = null, modelRefused = false) {
    super(message)
    this.name = 'StreamFailure'
    this.code = code
    this.quota = quota
    this.modelRefused = modelRefused
  }
}

/** 截断时手里已经有什么：决定超时提示要不要说「上面是已经收到的部分」。 */
type ReceivedOutput = 'none' | 'reasoning' | 'content'

type StreamTimeoutCode = 'idle-timeout' | 'total-timeout'

const CONTROL_CHARACTER_PATTERN = /[\u0000-\u001f\u007f]/
/** 502、504、524 是中间的入口等不到结果自己回的，请求可能已经交给模型，所以 5xx 和 408 都不在里面。 */
const REFUSAL_STATUSES = new Set([400, 401, 402, 403, 404, 413, 422, 429])
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308])

const SAFE_ERROR_MESSAGES: Record<AiChatStreamErrorCode, string> = {
  'credential-error': '无法准备所选分组，请检查登录状态和密钥',
  'key-quota-exhausted': chatKeyQuotaExhaustedMessage,
  'model-unavailable': '当前模型不在所选分组的可用列表中，请刷新后重新选择',
  'connection-timeout': 'AI 服务响应较慢，本次等待已超时，请重试',
  'idle-timeout': 'AI 服务长时间未返回内容，已停止，请重试',
  'total-timeout': '本次对话超过最长处理时间，已停止，请重试',
  'network-error': '无法连接 AI 服务，请检查网络后重试',
  'upstream-http-error': 'AI 服务暂时无法完成请求',
  'service-unavailable': networkFailureMessages.serviceUnavailable,
  'invalid-stream-response': 'AI 服务返回了无法识别的数据',
  'stream-closed': 'AI 服务提前结束了本次响应，请重试',
  'response-limit-exceeded': 'AI 服务返回的数据超过安全上限',
  'event-limit-exceeded': 'AI 服务单个事件超过安全上限',
  'fragment-limit-exceeded': 'AI 服务单次输出超过安全上限',
  'output-limit-exceeded': 'AI 服务累计输出超过安全上限',
  'image-unavailable': '刚附加的图片已找不到，本次未发送，也未扣费。请重新添加图片后再发送',
}

// 超时停下时已经显示出来的内容不撤回，所以提示要说清哪些是半截、可能已经计费，
// 别让人以为回复本来就这么短，也别让人以为这次白等没扣钱。
const TIMEOUT_MESSAGES: Record<StreamTimeoutCode, Record<ReceivedOutput, string>> = {
  'idle-timeout': {
    none: SAFE_ERROR_MESSAGES['idle-timeout'],
    reasoning: '思考过程长时间无新内容，已停止，尚未收到正式回复；上方的思考过程可能已计费，可重新生成',
    content: '回复长时间无新内容，已停止；上方为已收到的部分，该部分可能已计费',
  },
  'total-timeout': {
    none: SAFE_ERROR_MESSAGES['total-timeout'],
    reasoning: '思考超过最长处理时间，已停止，尚未收到正式回复；上方的思考过程可能已计费',
    content: '回复超过最长处理时间，已停止；上方为已收到的部分，该部分可能已计费',
  },
}

function timeoutFailure(code: StreamTimeoutCode, received: ReceivedOutput): StreamFailure {
  return new StreamFailure(code, TIMEOUT_MESSAGES[code][received])
}

function defaultClock(): AiChatServiceClock {
  return {
    now: () => Date.now(),
    setTimeout(callback, delayMs) {
      const timer = setTimeout(callback, delayMs)
      timer.unref?.()
      return timer
    },
    clearTimeout(handle) {
      clearTimeout(handle as NodeJS.Timeout)
    },
  }
}

function requirePositiveSafeInteger(value: number, label: string): number {
  if (!Number.isSafeInteger(value) || value <= 0) throw new TypeError(`${label}必须是正整数`)
  return value
}

function resolveLimits(overrides: Partial<AiChatStreamLimits> = {}): ResolvedLimits {
  const resolved = { ...AI_CHAT_STREAM_LIMITS, ...overrides }
  for (const [name, value] of Object.entries(resolved)) requirePositiveSafeInteger(value, name)
  if (resolved.fragmentBytes > resolved.eventBytes) {
    throw new TypeError('fragmentBytes不能大于eventBytes')
  }
  return resolved
}

function validateBaseUrl(value: string): URL {
  let parsed: URL
  try {
    parsed = new URL(value)
  } catch {
    throw new TypeError('AI 服务地址格式错误')
  }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password) {
    throw new TypeError('AI 服务地址必须是不含凭据的 HTTPS 地址')
  }
  parsed.pathname = parsed.pathname.replace(/\/+$/, '') + '/'
  parsed.search = ''
  parsed.hash = ''
  return parsed
}

function requireSenderId(value: number): number {
  if (!Number.isSafeInteger(value) || value <= 0) throw new TypeError('AI聊天发送方标识格式错误')
  return value
}

function requireRequestId(value: string, maximumLength: number): string {
  if (typeof value !== 'string') throw new TypeError('AI聊天请求标识格式错误')
  const normalized = value.trim()
  if (!normalized || normalized.length > maximumLength || CONTROL_CHARACTER_PATTERN.test(normalized)) {
    throw new TypeError('AI聊天请求标识格式错误')
  }
  return normalized
}

function operationKey(senderId: number, requestId: string): string {
  return `${senderId}\u0000${requestId}`
}

function byteLength(value: string): number {
  return Buffer.byteLength(value, 'utf8')
}

function responseOriginIsTrusted(response: Response, expectedOrigin: string): boolean {
  if (!response.url) return true
  try {
    return new URL(response.url).origin === expectedOrigin
  } catch {
    return false
  }
}

/**
 * The error body is read (bounded) only so the three quota cases can be told
 * apart; its text never leaves this function's caller as-is. An oversized or
 * undecodable body degrades to null, which keeps the old status-only wording.
 */
async function readBoundedErrorPayload(
  response: Response,
  maximumBytes: number,
): Promise<unknown> {
  const declaredLength = Number(response.headers.get('content-length'))
  if (Number.isFinite(declaredLength) && declaredLength > maximumBytes) {
    await response.body?.cancel().catch(() => undefined)
    return null
  }
  if (!response.body) return null
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let received = 0
  try {
    for (;;) {
      const chunk = await reader.read()
      if (chunk.done) break
      if (!chunk.value) continue
      received += chunk.value.byteLength
      if (received > maximumBytes) {
        await reader.cancel().catch(() => undefined)
        return null
      }
      chunks.push(chunk.value)
    }
  } catch {
    return null
  } finally {
    reader.releaseLock()
  }
  try {
    return JSON.parse(Buffer.concat(chunks, received).toString('utf8')) as unknown
  } catch {
    return null
  }
}

/**
 * 服务端说清了是哪一种的 400 / 404（#1101 第2条）。以前一律是「AI 服务暂时无法完成请求」，客户照着
 * 「稍后再试」，对话太长、内容被拦、型号没了都是怎么等都一样。认的是服务端原话里的关键词，原话本身不上屏。
 */
const rejectedRequestMessages: readonly { test: RegExp; message: string }[] = [
  {
    test: /context_length_exceeded|maximum context length|context length|context window|prompt is too long|too many tokens|上下文[^。]{0,8}(?:超|过长|上限)/i,
    message: '当前对话过长，已超过此模型单次可读取的长度。请新建对话继续，或更换支持更长内容的模型。',
  },
  {
    test: /content_policy_violation|content[_ ]policy|safety system|content[_ ]filter|content_management|sensitive[_ ]words?|敏感词|内容[^。]{0,8}(?:审核|违规|不合规)/i,
    message: '本次内容未通过 AI 服务的安全审核，未返回回复。请调整表述后重新发送；如持续被拦截，请更换模型。',
  },
]

// 型号可能带小数点。只认紧跟在「模型」后的型号，不能把下一句话里找不到的文件也算进去。
const modelNotFound = /\bmodel_not_found\b|\bmodel\s+(?:["'`]?[\w./:-]{1,128}["'`]?\s+)?(?:does not exist|not found)\b|模型\s*(?:[「“"'`]?[\w./:-]{1,128}[」”"'`]?\s*)?(?:不存在|未找到)/i
// 请求里漏了 model 这一栏时，说法里也有「model … not found」。那是这次请求没写对，换模型没有用。
const missingParameter = /\bmissing_required_parameter\b|\b(?:missing|required)\b[^.。]{0,60}\b(?:parameter|param|field|argument)s?\b|\bmodel\s+["'`]?(?:parameter|param|field|argument)\b|缺少[^。]{0,20}参数/i
const modelDenied = /(?:无权(?:限)?|没有权限)(?:访问|使用)(?:该|此|这个|所选)?模型|没有(?:访问|使用)(?:该|此|这个|所选)?模型的权限|(?:(?:no permission|not authorized|not allowed) to (?:access|use)|no access to|(?:does not|doesn't|do not|don't) have (?:access to|permission to (?:access|use))) (?:the |this )?model\b|\bmodel_access_denied\b/i

function isUnknownModel(detail: string): boolean {
  return modelNotFound.test(detail) && !missingParameter.test(detail)
}

/** new-api 在所选分组下这个型号没有可用渠道时回 JSON 503「当前分组 x 下对于模型 y 无可用渠道」。 */
const noChannelPattern = /无可用(?:的)?渠道|no available channel/i

/**
 * 维护、网关错误和防护层验证页要排在额度与 401/403 之前认：防护层的验证页正是 403，
 * 照下面那条会被说成「API Key 无权使用」，用户于是去换 Key、换分组。
 * 「无可用渠道」又要排在维护前面（#1093 第12b条）：它也是 503，可说的是这个分组下这个型号用不了，
 * 换个型号或分组马上就能发，说成「维护、稍后再试」客户只会干等。认法同 connection-check.ts 的 groupAnswer。
 */
function safeHttpFailure(status: number, headers: Headers, payload: unknown, backend: AiChatServiceOptions['backend']): StreamFailure {
  const detail = extractRelayErrorDetail(payload)
  const json = isJsonContentType(headers.get('content-type'))
  if (status === 503 && json && noChannelPattern.test(detail)) {
    return new StreamFailure('upstream-http-error', '所选分组下的该模型暂不可用。请更换模型或分组后重新发送；如问题持续，请联系客服。', null, true)
  }
  if (isServiceUnavailableResponse({ status, json, headers })) {
    return new StreamFailure('service-unavailable', SAFE_ERROR_MESSAGES['service-unavailable'])
  }
  const quota = resolveAiRequestQuota(status, payload, backend)
  if (quota) return new StreamFailure('upstream-http-error', quota.message, quota.kind)
  if (status === 401 || status === 403) {
    // IP 限制也会回 JSON 403。只有明确拒绝这个型号或分组，才让 Bot 暂停并请客户更换模型。
    const refused = status === 403 && json && (isUnknownModel(detail) || modelDenied.test(detail)
      || classifyChatRequestFailure(status, detail)?.code === 'MODEL_UNAVAILABLE')
    return new StreamFailure('upstream-http-error', '当前密钥无权使用所选模型或分组', null, refused)
  }
  if (status === 429) {
    return new StreamFailure('upstream-http-error', '请求过于频繁，请稍后重试')
  }
  if (status === 400 || status === 404) {
    const rejected = rejectedRequestMessages.find((entry) => entry.test.test(detail))
    if (rejected) return new StreamFailure('upstream-http-error', rejected.message)
    if (isUnknownModel(detail)) return new StreamFailure('upstream-http-error', SAFE_ERROR_MESSAGES['model-unavailable'], null, true)
  }
  if (status === 400) {
    return new StreamFailure('upstream-http-error', 'AI 服务未接受本次请求（HTTP 400）。请更换模型，或将参数恢复默认后重试；如问题持续，请联系客服。')
  }
  return new StreamFailure('upstream-http-error', SAFE_ERROR_MESSAGES['upstream-http-error'])
}

/**
 * 准备分组要向账号服务签发或读取 Key；账号服务在维护时那一步失败，不能说成
 * 「请检查登录状态和 API Key」。聊天 Key 自己的上限用完了要照直说。其余失败仍按
 * 凭据问题报，只给一句不带细节的话。
 */
function credentialFailure(error: unknown, backend: AiChatServiceOptions['backend']): StreamFailure {
  const refusal = modelProbeFailure(error, backend ?? 'new-api')
  if (error instanceof ChatKeyQuotaExhaustedError) {
    return new StreamFailure('key-quota-exhausted', refusal?.kind === 'keyLimit' ? refusal.message : SAFE_ERROR_MESSAGES['key-quota-exhausted'])
  }
  if (error instanceof ChatKeyDisabledError) return new StreamFailure('credential-error', chatKeyDisabledMessage)
  if (refusal?.kind === 'group') return new StreamFailure('model-unavailable', refusal.message)
  if (refusal?.kind === 'empty') return new StreamFailure('model-unavailable', SAFE_ERROR_MESSAGES['model-unavailable'])
  if (refusal) return new StreamFailure('upstream-http-error', refusal.message, refusal.kind)
  const network = classifyNetworkFailure(error)
  if (network === 'serviceUnavailable') {
    return new StreamFailure('service-unavailable', SAFE_ERROR_MESSAGES['service-unavailable'])
  }
  // 断网、校园网拦截这类失败，账号服务那一层已经说清了原因和下一步；换成「请检查
  // 登录状态和 API Key」会让人去改一个本来没坏的 Key。
  if (network) return new StreamFailure('network-error', networkFailureMessages[network])
  return new StreamFailure('credential-error', SAFE_ERROR_MESSAGES['credential-error'])
}

/**
 * 对话请求没拿到回应：代理没开、解析不出地址、要先上网认证、证书被换，出路各不一样，按 network-failure.ts
 * 归好的原因说，跟账号、登录那边是同一句（深查 W-2）。认不出的才说笼统那句「无法连接」。
 */
function connectionFailure(error: unknown): StreamFailure {
  const network = classifyNetworkFailure(error)
  if (network === 'serviceUnavailable') return new StreamFailure('service-unavailable', SAFE_ERROR_MESSAGES['service-unavailable'])
  return new StreamFailure('network-error', network ? networkFailureMessages[network] : SAFE_ERROR_MESSAGES['network-error'])
}

/**
 * 回应头是 200 却不是流：回网页的是半路上别人答的（上网认证页、公司网的拦截页），这次没进到 AI 服务，
 * 不是服务回了乱码。别的才算「无法识别的数据」（深查 W-2）。
 */
function nonStreamAnswerFailure(contentType: string): StreamFailure {
  if (isHtmlContentType(contentType)) return new StreamFailure('network-error', networkFailureMessages.intercepted)
  return new StreamFailure('invalid-stream-response', SAFE_ERROR_MESSAGES['invalid-stream-response'])
}

/**
 * 回复读到一半读不下去了：读回应正文时抛的错都出在连接上（被掐断、正文没收全），不是服务回了乱码，
 * 乱码由解析那一步自己报。认得出的按网络原因说；认不出的（正文没收全这类错误码 network-failure.ts 不归类）
 * 照连接提前断了说，点「重新生成」就好（深查 W-2）。
 */
function interruptedStreamFailure(error: unknown): StreamFailure {
  const network = classifyNetworkFailure(error)
  if (network && network !== 'serviceUnavailable') return new StreamFailure('network-error', networkFailureMessages[network])
  return new StreamFailure('stream-closed', SAFE_ERROR_MESSAGES['stream-closed'])
}

function findFrameDelimiter(value: string): { index: number; length: number } | null {
  const match = /\r\n\r\n|\n\n|\r\r/.exec(value)
  return match ? { index: match.index, length: match[0].length } : null
}

function eventData(frame: string): string | null {
  const data: string[] = []
  for (const line of frame.split(/\r\n|\r|\n/)) {
    if (!line.startsWith('data:')) continue
    const value = line.slice(5)
    data.push(value.startsWith(' ') ? value.slice(1) : value)
  }
  return data.length > 0 ? data.join('\n') : null
}

class BoundedSseParser {
  private readonly decoder = new TextDecoder('utf-8', { fatal: true })
  private buffer = ''
  private bareJsonFrame = ''

  constructor(private readonly maximumEventBytes: number) {}

  push(chunk: Uint8Array): string[] {
    let decoded: string
    try {
      decoded = this.decoder.decode(chunk, { stream: true })
    } catch {
      throw new StreamFailure('invalid-stream-response', SAFE_ERROR_MESSAGES['invalid-stream-response'])
    }
    this.buffer += decoded
    return this.drain(false)
  }

  finish(): string[] {
    try {
      this.buffer += this.decoder.decode()
    } catch {
      throw new StreamFailure('invalid-stream-response', SAFE_ERROR_MESSAGES['invalid-stream-response'])
    }
    return this.drain(true)
  }

  /** 最后一段不是 SSE 事件、看着像 JSON 的文本（见 streamClosedFailure），解析不了给 null。 */
  bareJson(): unknown {
    if (!this.bareJsonFrame) return null
    try {
      return JSON.parse(this.bareJsonFrame) as unknown
    } catch {
      return null
    }
  }

  private drain(includeTrailingFrame: boolean): string[] {
    const result: string[] = []
    for (;;) {
      const delimiter = findFrameDelimiter(this.buffer)
      if (!delimiter) break
      const frame = this.buffer.slice(0, delimiter.index)
      this.buffer = this.buffer.slice(delimiter.index + delimiter.length)
      this.assertEventBound(frame)
      this.collect(frame, result)
    }
    if (includeTrailingFrame && this.buffer) {
      const frame = this.buffer
      this.buffer = ''
      this.assertEventBound(frame)
      this.collect(frame, result)
    } else if (byteLength(this.buffer) > this.maximumEventBytes) {
      throw new StreamFailure('event-limit-exceeded', SAFE_ERROR_MESSAGES['event-limit-exceeded'])
    }
    return result
  }

  private collect(frame: string, result: string[]): void {
    const data = eventData(frame)
    if (data !== null) {
      result.push(data)
      return
    }
    const text = frame.trim()
    if (text.startsWith('{')) this.bareJsonFrame = text
  }

  private assertEventBound(frame: string): void {
    if (byteLength(frame) > this.maximumEventBytes) {
      throw new StreamFailure('event-limit-exceeded', SAFE_ERROR_MESSAGES['event-limit-exceeded'])
    }
  }
}

/**
 * 流没等到结束标记就断了。Sub2API 的 Claude 兼容分组排队时已经回过 200 和心跳，复查计费没过却照普通
 * 请求回 JSON（gateway_handler_chat_completions.go 的 chatCompletionsErrorResponse 不看 streamStarted），
 * 这段不带 data: 前缀接在心跳后面，SSE 只取 data: 行，以前就说成「提前结束」，客户照着重试，排队一样、
 * 结果一样（#1240 第2条）。只在历史账号站认，只认余额不足那一句，其余照旧。
 */
function streamClosedFailure(parser: BoundedSseParser, backend: AiChatServiceOptions['backend']): StreamFailure {
  const quota = backend === 'sub2api' ? resolveAiRequestQuota(200, parser.bareJson(), backend) : null
  return quota
    ? new StreamFailure('upstream-http-error', quota.message, quota.kind)
    : new StreamFailure('stream-closed', SAFE_ERROR_MESSAGES['stream-closed'])
}

interface ParsedDelta {
  content: string
  reasoning: string
  finished: boolean
  cutOff: AiAnswerCutOff | null
}

function parsedDelta(data: string, backend: AiChatServiceOptions['backend']): ParsedDelta {
  if (byteLength(data) === 0) return { content: '', reasoning: '', finished: false, cutOff: null }
  let payload: unknown
  try {
    payload = JSON.parse(data) as unknown
  } catch {
    throw new StreamFailure('invalid-stream-response', SAFE_ERROR_MESSAGES['invalid-stream-response'])
  }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new StreamFailure('invalid-stream-response', SAFE_ERROR_MESSAGES['invalid-stream-response'])
  }
  const record = payload as Record<string, unknown>
  if (record.error !== undefined || record.type === 'error' || record.type === 'upstream_error') {
    const quota = backend === 'sub2api' ? resolveAiRequestQuota(200, record, backend) : null
    throw new StreamFailure('upstream-http-error', quota?.message ?? SAFE_ERROR_MESSAGES['upstream-http-error'], quota?.kind)
  }
  const choices = record.choices
  if (!Array.isArray(choices) || choices.length === 0) return { content: '', reasoning: '', finished: false, cutOff: null }
  const first = choices[0]
  if (!first || typeof first !== 'object' || Array.isArray(first)) return { content: '', reasoning: '', finished: false, cutOff: null }
  const choice = first as Record<string, unknown>
  const finishReason = choice.finish_reason
  const finished = typeof finishReason === 'string' && Boolean(finishReason.trim())
  // 到了长度上限、被内容审核拦下，流照样正常收尾；不看原因，半截回答就跟说完了一样（D10）。
  const cutOff = finished ? resolveAnswerCutOff(finishReason) : null
  const delta = choice.delta
  const hasDelta = Boolean(delta && typeof delta === 'object' && !Array.isArray(delta))
  const fields = hasDelta
    ? delta as Record<string, unknown>
    : {}
  const message = choice.message
  const completedFields = message && typeof message === 'object' && !Array.isArray(message)
    ? message as Record<string, unknown>
    : {}
  return {
    content: typeof fields.content === 'string'
      ? fields.content
      : typeof fields.refusal === 'string'
        ? fields.refusal
        : !hasDelta && typeof completedFields.content === 'string'
          ? completedFields.content
          : (!hasDelta && typeof completedFields.refusal === 'string' ? completedFields.refusal : ''),
    reasoning: typeof fields.reasoning_content === 'string'
      ? fields.reasoning_content
      : typeof fields.reasoning === 'string'
        ? fields.reasoning
        : !hasDelta && typeof completedFields.reasoning_content === 'string'
          ? completedFields.reasoning_content
          : (!hasDelta && typeof completedFields.reasoning === 'string' ? completedFields.reasoning : ''),
    finished,
    cutOff,
  }
}

function missingImageNote(count: number): string {
  return `（这里原本附了 ${count} 张图片，已经找不到了）`
}

/**
 * Images are read only after the credential names the account, so a renderer
 * can only ever send pictures that account's own store holds. An image that
 * went missing from an earlier turn becomes a sentence instead of failing the
 * whole conversation; one missing from the turn being sent stops the request
 * before anything is paid for.
 */
export async function resolveChatImages(
  body: ChatCompletionsRequestBody,
  userId: number,
  readChatImage: AiChatServiceOptions['readChatImage'],
): Promise<ChatCompletionsWireBody> {
  const ids = [...new Set(body.messages.flatMap((message) => message.images ?? []))]
  if (!ids.length) return toChatCompletionsWireBody(body, new Map())
  const resolved = new Map<string, string>()
  const missing = new Set<string>()
  await Promise.all(ids.map(async (id) => {
    try {
      if (!readChatImage) throw new Error('chat images are not available')
      resolved.set(id, await readChatImage(userId, id))
    } catch {
      missing.add(id)
    }
  }))
  let latestUser = -1
  body.messages.forEach((message, index) => { if (message.role === 'user') latestUser = index })
  if (body.messages[latestUser]?.images?.some((id) => missing.has(id))) {
    throw new StreamFailure('image-unavailable', SAFE_ERROR_MESSAGES['image-unavailable'])
  }
  const messages = body.messages.map((message) => {
    const lost = message.images?.filter((id) => missing.has(id)).length ?? 0
    if (!lost) return message
    const note = missingImageNote(lost)
    return {
      ...message,
      content: message.content.trim() ? `${message.content}\n${note}` : note,
      images: message.images!.filter((id) => !missing.has(id)),
    }
  })
  return toChatCompletionsWireBody({ ...body, messages }, resolved)
}

export function createAiChatService(options: AiChatServiceOptions): AiChatService {
  const fetchImpl = options.fetchImpl ?? fetch
  const clock = options.clock ?? defaultClock()
  const limits = resolveLimits(options.limits)
  const baseUrl = validateBaseUrl(options.baseUrl ?? 'https://xm.solov.cc')
  const endpoint = new URL(AI_CHAT_ENDPOINTS.chatCompletions.replace(/^\//, ''), baseUrl)
  const active = new Map<string, ActiveRequest>()
  // completeOnce 没有窗口、不进 active；换账号、退出登录时 cancelAll 照样要把它们停下，
  // 不然换账号得等一段写到一半的回答（视频剪辑的分镜、画布的文字节点）写完。
  const onceControllers = new Map<AbortController, number | undefined>()
  const idleWaiters = new Set<() => void>()
  let disposed = false

  function clearTimer(request: ActiveRequest, name: 'connectionTimer' | 'idleTimer' | 'totalTimer' | 'batchTimer'): void {
    const timer = request[name]
    if (timer !== null) clock.clearTimeout(timer)
    request[name] = null
  }

  function clearAllTimers(request: ActiveRequest): void {
    clearTimer(request, 'connectionTimer')
    clearTimer(request, 'idleTimer')
    clearTimer(request, 'totalTimer')
    clearTimer(request, 'batchTimer')
  }

  function notifyIdle(): void {
    if (active.size !== 0) return
    for (const resolve of idleWaiters) resolve()
    idleWaiters.clear()
  }

  function writeLog(request: ActiveRequest, status: TerminalStatus, errorCode?: AiChatStreamErrorCode): void {
    try {
      options.log?.({
        requestId: request.requestId,
        status,
        phase: request.phase,
        ...(errorCode ? { errorCode } : {}),
        ...(request.responseStatus === null ? {} : { httpStatus: request.responseStatus }),
        ...(request.cutOff ? { cutOff: request.cutOff } : {}),
        durationMs: Math.max(0, clock.now() - request.startedAt),
        receivedBytes: request.receivedBytes,
        outputBytes: request.outputBytes,
      })
    } catch { /* diagnostic logging must never affect request cleanup */ }
  }

  function tryEmit(request: ActiveRequest, event: AiChatStreamEvent): boolean {
    try {
      options.emit(request.senderId, event)
      return true
    } catch {
      return false
    }
  }

  function removeRequest(request: ActiveRequest, status: TerminalStatus, errorCode?: AiChatStreamErrorCode): void {
    if (request.completed) return
    request.completed = true
    clearAllTimers(request)
    request.pendingContent = ''
    request.pendingReasoning = ''
    if (active.get(request.key) === request) active.delete(request.key)
    writeLog(request, status, errorCode)
    request.onSettled()
    notifyIdle()
  }

  function terminateForMissingSender(request: ActiveRequest): void {
    removeRequest(request, 'sender-gone')
    request.controller.abort()
    void request.reader?.cancel().catch(() => undefined)
  }

  function flush(request: ActiveRequest): boolean {
    clearTimer(request, 'batchTimer')
    if (request.completed) return false
    const content = request.pendingContent
    const reasoning = request.pendingReasoning
    if (!content && !reasoning) return true
    request.pendingContent = ''
    request.pendingReasoning = ''
    request.sequence += 1
    const emitted = tryEmit(request, {
      type: 'delta',
      requestId: request.requestId,
      sequence: request.sequence,
      ...(content ? { content } : {}),
      ...(reasoning ? { reasoning } : {}),
    })
    if (!emitted) terminateForMissingSender(request)
    return emitted
  }

  function scheduleFlush(request: ActiveRequest): void {
    if (request.completed || request.batchTimer !== null) return
    request.batchTimer = clock.setTimeout(() => {
      request.batchTimer = null
      flush(request)
    }, limits.batchIntervalMs)
  }

  function complete(request: ActiveRequest, cutOff: AiAnswerCutOff | null = null): void {
    if (request.completed || !flush(request)) return
    request.sequence += 1
    request.cutOff = cutOff
    const event: AiChatStreamEvent = {
      type: 'complete',
      requestId: request.requestId,
      sequence: request.sequence,
      durationMs: Math.max(0, clock.now() - request.startedAt),
      receivedBytes: request.receivedBytes,
      outputBytes: request.outputBytes,
      ...(cutOff ? { cutOff } : {}),
    }
    if (!tryEmit(request, event)) {
      terminateForMissingSender(request)
      return
    }
    removeRequest(request, 'complete')
  }

  function fail(request: ActiveRequest, failure: StreamFailure): void {
    if (request.completed) return
    if (!flush(request)) return
    request.sequence += 1
    const emitted = tryEmit(request, {
      type: 'error',
      requestId: request.requestId,
      sequence: request.sequence,
      code: failure.code,
      message: failure.message,
    })
    if (!emitted) {
      terminateForMissingSender(request)
      return
    }
    removeRequest(request, 'error', failure.code)
    request.controller.abort()
    void request.reader?.cancel().catch(() => undefined)
  }

  // Any received byte counts as liveness, not just visible answer text:
  // reasoning deltas, role-only chunks and SSE comment keep-alives (`: PING`)
  // all prove the relay is still working on this paid request. Only a
  // connection that sends nothing at all for idleTimeoutMs is treated as dead.
  function resetIdleTimer(request: ActiveRequest): void {
    clearTimer(request, 'idleTimer')
    if (request.completed) return
    request.idleTimer = clock.setTimeout(() => {
      request.idleTimer = null
      fail(request, timeoutFailure('idle-timeout', request.received))
    }, limits.idleTimeoutMs)
  }

  function appendDelta(request: ActiveRequest, content: string, reasoning: string): void {
    for (const fragment of [content, reasoning]) {
      if (byteLength(fragment) > limits.fragmentBytes) {
        throw new StreamFailure('fragment-limit-exceeded', SAFE_ERROR_MESSAGES['fragment-limit-exceeded'])
      }
    }
    const addedBytes = byteLength(content) + byteLength(reasoning)
    if (request.outputBytes + addedBytes > limits.outputBytes) {
      throw new StreamFailure('output-limit-exceeded', SAFE_ERROR_MESSAGES['output-limit-exceeded'])
    }
    request.outputBytes += addedBytes
    request.pendingContent += content
    request.pendingReasoning += reasoning
    if (content) request.received = 'content'
    else if (reasoning && request.received === 'none') request.received = 'reasoning'
    if (content || reasoning) scheduleFlush(request)
  }

  function handleEvent(request: ActiveRequest, data: string): boolean {
    if (request.completed) return true
    if (data.trim() === '[DONE]') {
      complete(request)
      return true
    }
    const delta = parsedDelta(data, options.backend)
    appendDelta(request, delta.content, delta.reasoning)
    if (!delta.finished) return false
    // 聊天页把已经出来的字留着，只在下面说一句没写完；要不要接着写由客户决定，这里不自动再发付费请求。
    complete(request, delta.cutOff)
    return true
  }

  async function run(request: ActiveRequest): Promise<void> {
    try {
      let credential: Awaited<ReturnType<ChatCredentialCoordinator['resolveCredential']>>
      try {
        credential = await options.credentialCoordinator.resolveCredential(request.group)
      } catch (error) {
        throw credentialFailure(error, options.backend)
      }
      if (request.completed) return
      if (request.userId !== null && request.userId !== credential.userId) {
        throw new StreamFailure('credential-error', '账号已切换，请重新发起聊天')
      }
      request.userId = credential.userId
      if (!credential.models.includes(request.body.model)) {
        throw new StreamFailure('model-unavailable', SAFE_ERROR_MESSAGES['model-unavailable'])
      }
      const wireBody = await resolveChatImages(request.body, credential.userId, options.readChatImage)
      if (request.completed) return
      request.phase = 'response-headers'
      request.connectionTimer = clock.setTimeout(() => {
        request.connectionTimer = null
        fail(request, new StreamFailure('connection-timeout', SAFE_ERROR_MESSAGES['connection-timeout']))
      }, limits.connectionTimeoutMs)

      let response: Response
      try {
        response = await fetchImpl(endpoint, {
          method: 'POST',
          headers: {
            Accept: 'text/event-stream',
            Authorization: `Bearer ${credential.apiKey}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(wireBody),
          credentials: 'omit',
          redirect: 'manual',
          signal: request.controller.signal,
        })
      } catch (error) {
        if (request.completed) return
        throw connectionFailure(error)
      }
      clearTimer(request, 'connectionTimer')
      // 总时长放宽到半小时后，读错误体这一步不能只靠它兜底。
      resetIdleTimer(request)
      request.responseStatus = response.status
      if (request.completed) {
        await response.body?.cancel().catch(() => undefined)
        return
      }
      if (!responseOriginIsTrusted(response, baseUrl.origin) || REDIRECT_STATUSES.has(response.status)) {
        await response.body?.cancel().catch(() => undefined)
        throw new StreamFailure('network-error', SAFE_ERROR_MESSAGES['network-error'])
      }
      if (!response.ok) {
        throw safeHttpFailure(response.status, response.headers, await readBoundedErrorPayload(response, limits.errorBytes), options.backend)
      }
      const contentType = response.headers.get('content-type')?.toLowerCase() ?? ''
      if (!contentType.includes('text/event-stream') || !response.body) {
        await response.body?.cancel().catch(() => undefined)
        throw nonStreamAnswerFailure(contentType)
      }

      request.phase = 'response-stream'
      resetIdleTimer(request)
      const parser = new BoundedSseParser(limits.eventBytes)
      const reader = response.body.getReader()
      request.reader = reader
      let receivedDone = false
      try {
        while (!request.completed) {
          let chunk: ReadableStreamReadResult<Uint8Array>
          try {
            chunk = await reader.read()
          } catch (error) {
            throw interruptedStreamFailure(error)
          }
          if (request.completed) break
          if (chunk.done) {
            for (const data of parser.finish()) {
              if (handleEvent(request, data)) {
                receivedDone = true
                break
              }
            }
            break
          }
          if (!chunk.value?.byteLength) continue
          request.receivedBytes += chunk.value.byteLength
          if (request.receivedBytes > limits.responseBytes) {
            throw new StreamFailure('response-limit-exceeded', SAFE_ERROR_MESSAGES['response-limit-exceeded'])
          }
          resetIdleTimer(request)
          for (const data of parser.push(chunk.value)) {
            if (handleEvent(request, data)) {
              receivedDone = true
              break
            }
          }
          if (receivedDone || request.completed) break
        }
      } finally {
        request.reader = null
        reader.releaseLock()
      }
      if (receivedDone || request.completed) return
      throw streamClosedFailure(parser, options.backend)
    } catch (error) {
      if (request.completed) return
      const failure = error instanceof StreamFailure
        ? error
        : new StreamFailure('invalid-stream-response', SAFE_ERROR_MESSAGES['invalid-stream-response'])
      fail(request, failure)
    }
  }

  async function completeOnce(input: CompleteAiChatOnceInput): Promise<string> {
    const onSettled = observeAiOperation(options.onRequestStarted)
    try {
      return await completeOnceRequest(input)
    } finally {
      onSettled()
    }
  }

  async function completeOnceRequest(input: CompleteAiChatOnceInput): Promise<string> {
    if (disposed) throw new Error('AI聊天服务已停止')
    const body = buildChatCompletionsRequest({
      model: input.model,
      messages: input.messages,
      stream: true,
      parameters: { ...defaultOnceParameters(input.model), ...(input.parameters ?? {}) },
    })
    // 停止和总超时从这一刻起算：准备 Key 可能要等账号服务好几秒，这段时间里点了
    // 停止，必须在付费请求发出去之前生效。
    const controller = new AbortController()
    let reader: ReadableStreamDefaultReader<Uint8Array> | null = null
    const onAbort = () => {
      controller.abort()
      void reader?.cancel().catch(() => undefined)
    }
    if (input.signal?.aborted) throw new Error('已取消')
    input.signal?.addEventListener('abort', onAbort, { once: true })
    controller.signal.addEventListener('abort', () => { void reader?.cancel().catch(() => undefined) }, { once: true })
    onceControllers.set(controller, input.expectedUserId)
    // 与流式聊天同一套三道时限：等响应头、两次收到数据之间、总时长。只有总时长时，
    // 放宽到半小时后一个不出声的连接会把画布节点挂住半小时。
    let timedOut: 'connection-timeout' | StreamTimeoutCode | null = null
    let stageTimer: unknown | null = null
    let answered = false
    function stopFor(code: 'connection-timeout' | StreamTimeoutCode): void {
      if (timedOut || controller.signal.aborted) return
      timedOut = code
      controller.abort()
      void reader?.cancel().catch(() => undefined)
    }
    function armStageTimer(code: 'connection-timeout' | 'idle-timeout', delayMs: number): void {
      if (stageTimer !== null) clock.clearTimeout(stageTimer)
      stageTimer = clock.setTimeout(() => {
        stageTimer = null
        stopFor(code)
      }, delayMs)
    }
    const totalTimer = clock.setTimeout(() => stopFor('total-timeout'), limits.totalTimeoutMs)
    try {
      let credential: Awaited<ReturnType<ChatCredentialCoordinator['resolveCredential']>>
      try {
        credential = await options.credentialCoordinator.resolveCredential(input.group)
      } catch (error) {
        controller.signal.throwIfAborted()
        throw credentialFailure(error, options.backend)
      }
      if (controller.signal.aborted) throw controller.signal.reason
      if (input.expectedUserId !== undefined && input.expectedUserId !== credential.userId) {
        throw new StreamFailure('credential-error', '账号已切换，请重新发起请求')
      }
      onceControllers.set(controller, credential.userId)
      if (!credential.models.includes(body.model)) {
        throw new StreamFailure('model-unavailable', SAFE_ERROR_MESSAGES['model-unavailable'])
      }
      // Ids without a reader stay unresolved, and toChatCompletionsWireBody
      // refuses them rather than send a literal asset id to the relay.
      let images: ReadonlyMap<string, string> = new Map()
      if (input.readImages) {
        try {
          images = await input.readImages(credential.userId, controller.signal)
        } catch (error) {
          if (controller.signal.aborted) throw controller.signal.reason
          // The reader's own words say which picture and what to do about it.
          throw new StreamFailure('image-unavailable', error instanceof Error && error.message ? error.message : SAFE_ERROR_MESSAGES['image-unavailable'])
        }
      }
      if (controller.signal.aborted) throw controller.signal.reason
      const wireBody = JSON.stringify(toChatCompletionsWireBody(body, images))
      if (input.beforeSend) {
        await input.beforeSend()
        if (controller.signal.aborted) throw controller.signal.reason
      }
      armStageTimer('connection-timeout', input.connectionTimeoutMs ?? limits.connectionTimeoutMs)
      reportRelayDispatch(input.billing, true)
      let response: Response
      try {
        response = await fetchImpl(endpoint, {
          method: 'POST',
          headers: {
            Accept: 'text/event-stream',
            Authorization: `Bearer ${credential.apiKey}`,
            'Content-Type': 'application/json',
          },
          body: wireBody,
          credentials: 'omit',
          redirect: 'manual',
          signal: controller.signal,
        })
      } catch (error) {
        if (unsentRequestFailure(error)) reportRelayDispatch(input.billing, false)
        throw error
      }
      reportRelayAnswer(input.billing, response.headers)
      armStageTimer('idle-timeout', limits.idleTimeoutMs)
      if (!responseOriginIsTrusted(response, baseUrl.origin) || REDIRECT_STATUSES.has(response.status)) {
        await response.body?.cancel().catch(() => undefined)
        throw new StreamFailure('network-error', SAFE_ERROR_MESSAGES['network-error'])
      }
      if (!response.ok) {
        const payload = await readBoundedErrorPayload(response, limits.errorBytes)
        const failure = safeHttpFailure(response.status, response.headers, payload, options.backend)
        answered = REFUSAL_STATUSES.has(response.status) || (response.status === 503 && failure.modelRefused)
        throw failure
      }
      const contentType = response.headers.get('content-type')?.toLowerCase() ?? ''
      if (!contentType.includes('text/event-stream') || !response.body) {
        await response.body?.cancel().catch(() => undefined)
        throw nonStreamAnswerFailure(contentType)
      }
      const parser = new BoundedSseParser(limits.eventBytes)
      const streamReader = response.body.getReader()
      reader = streamReader
      let text = ''
      let receivedBytes = 0
      let outputBytes = 0
      try {
        for (;;) {
          const chunk = await streamReader.read()
          // 超时或停止后取消读取，read 会以 done 返回；不能再把缓冲里的半截当成结果。
          if (controller.signal.aborted) throw controller.signal.reason
          // 思考内容和保活注释都算有动静，与流式聊天同一口径。
          if (chunk.value?.byteLength) armStageTimer('idle-timeout', limits.idleTimeoutMs)
          const frames = chunk.done ? parser.finish() : parser.push(chunk.value ?? new Uint8Array())
          if (!chunk.done) {
            receivedBytes += chunk.value?.byteLength ?? 0
            if (receivedBytes > limits.responseBytes) {
              throw new StreamFailure('response-limit-exceeded', SAFE_ERROR_MESSAGES['response-limit-exceeded'])
            }
          }
          for (const data of frames) {
            if (data.trim() === '[DONE]') return text
            const delta = parsedDelta(data, options.backend)
            const added = byteLength(delta.content)
            if (added > limits.fragmentBytes) {
              throw new StreamFailure('fragment-limit-exceeded', SAFE_ERROR_MESSAGES['fragment-limit-exceeded'])
            }
            if (outputBytes + added > limits.outputBytes) {
              throw new StreamFailure('output-limit-exceeded', SAFE_ERROR_MESSAGES['output-limit-exceeded'])
            }
            outputBytes += added
            text += delta.content
            // 这条路径的调用方拿到什么都当成整段（画布节点的结果、要解析的表格），半截不能交回去。
            if (delta.cutOff) throw new AiAnswerCutOffError(delta.cutOff)
            if (delta.finished) return text
          }
          if (chunk.done) break
        }
      } finally {
        reader = null
        streamReader.releaseLock()
      }
      // 没等到结束标记连接就断了：手里只是半截，交给调用方当成完整结果会被当真。
      throw streamClosedFailure(parser, options.backend)
    } catch (error) {
      // 时限先认：超时后取消读取会让读取以「连接提前结束」收尾，那不是真正的原因。
      // 这条路径从不交回半截结果，所以只用「什么都没拿到」那一句。
      if (timedOut) throw new AiChatOnceError(SAFE_ERROR_MESSAGES[timedOut], timedOut, answered, null)
      if (error instanceof AiAnswerCutOffError) throw error
      if (error instanceof StreamFailure) throw new AiChatOnceError(error.message, error.code, answered, error.quota, error.modelRefused)
      if (input.signal?.aborted || controller.signal.aborted) throw new Error('已取消')
      const failure = connectionFailure(error)
      throw new AiChatOnceError(failure.message, failure.code, answered, null)
    } finally {
      clock.clearTimeout(totalTimer)
      if (stageTimer !== null) clock.clearTimeout(stageTimer)
      input.signal?.removeEventListener('abort', onAbort)
      onceControllers.delete(controller)
    }
  }

  function start(input: StartAiChatStreamInput): StartAiChatStreamResult {
    if (disposed) throw new Error('AI聊天服务已停止')
    const senderId = requireSenderId(input.senderId)
    const requestId = requireRequestId(input.requestId, limits.requestIdLength)
    const key = operationKey(senderId, requestId)
    if (active.has(key)) throw new Error('相同 AI聊天请求正在处理中')
    if (active.size >= limits.concurrentRequests) throw new Error('AI聊天并发请求过多')
    const senderRequests = [...active.values()].filter((request) => request.senderId === senderId).length
    if (senderRequests >= limits.concurrentRequestsPerSender) throw new Error('当前窗口的 AI聊天请求过多')

    const body = buildChatCompletionsRequest({
      model: input.model,
      messages: input.messages,
      stream: true,
      parameters: input.parameters,
    })
    const controller = new AbortController()
    const request: ActiveRequest = {
      key,
      senderId,
      requestId,
      userId: input.expectedUserId ?? null,
      body,
      group: input.group,
      controller,
      reader: null,
      startedAt: clock.now(),
      receivedBytes: 0,
      outputBytes: 0,
      sequence: 0,
      pendingContent: '',
      pendingReasoning: '',
      received: 'none',
      completed: false,
      cutOff: null,
      phase: 'credential',
      responseStatus: null,
      connectionTimer: null,
      idleTimer: null,
      totalTimer: null,
      batchTimer: null,
      onSettled: observeAiOperation(options.onRequestStarted),
    }
    active.set(key, request)
    request.totalTimer = clock.setTimeout(() => {
      request.totalTimer = null
      fail(request, timeoutFailure('total-timeout', request.received))
    }, limits.totalTimeoutMs)
    void run(request)
    return { accepted: true, requestId }
  }

  function cancelRequest(request: ActiveRequest, emitCanceled = true): boolean {
    if (request.completed) return false
    removeRequest(request, 'canceled')
    request.controller.abort()
    void request.reader?.cancel().catch(() => undefined)
    if (emitCanceled) {
      request.sequence += 1
      tryEmit(request, {
        type: 'canceled',
        requestId: request.requestId,
        sequence: request.sequence,
      })
    }
    return true
  }

  function cancel(senderIdInput: number, requestIdInput: string, expectedUserId?: number): boolean {
    const senderId = requireSenderId(senderIdInput)
    const requestId = requireRequestId(requestIdInput, limits.requestIdLength)
    const request = active.get(operationKey(senderId, requestId))
    if (!request || (expectedUserId !== undefined && request.userId !== expectedUserId)) return false
    return cancelRequest(request)
  }

  function cancelWhere(predicate: (request: ActiveRequest) => boolean): number {
    let canceled = 0
    for (const request of [...active.values()]) {
      if (predicate(request) && cancelRequest(request)) canceled += 1
    }
    return canceled
  }

  function cancelSender(senderIdInput: number): number {
    const senderId = requireSenderId(senderIdInput)
    return cancelWhere((request) => request.senderId === senderId)
  }

  function cancelOnce(userId?: number): number {
    let canceled = 0
    for (const [controller, owner] of [...onceControllers]) {
      if (userId !== undefined && userId !== owner) continue
      if (controller.signal.aborted) continue
      controller.abort()
      canceled += 1
    }
    return canceled
  }

  function cancelUser(userId: number): number {
    requirePositiveSafeInteger(userId, '用户标识')
    return cancelOnce(userId) + cancelWhere((request) => request.userId === userId)
  }

  function cancelAll(): number {
    return cancelOnce() + cancelWhere(() => true)
  }

  function whenIdle(): Promise<void> {
    if (active.size === 0) return Promise.resolve()
    return new Promise((resolve) => idleWaiters.add(resolve))
  }

  function dispose(): void {
    if (disposed) return
    disposed = true
    cancelAll()
  }

  return {
    start,
    completeOnce,
    cancel,
    cancelSender,
    cancelUser,
    cancelAll,
    activeCount: () => active.size,
    whenIdle,
    dispose,
  }
}
