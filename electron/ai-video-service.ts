import {
  AI_CHAT_ENDPOINTS,
  buildVideoGenerationRequest,
  resolveAiModelCapability,
  type MiniMaxVideoAspectRatio,
  type MiniMaxVideoMode,
  type MiniMaxVideoResolution,
  type VideoModelProvider,
} from './ai-chat-protocol'
import { createHash } from 'node:crypto'
import { lookup as nodeLookup } from 'node:dns/promises'
import { BlockList, isIP } from 'node:net'
import { isPublicAiAssetAddress } from './ai-asset-store'
import { discardResponseBody, raceAbort, readBoundedResponseBytes, readBoundedResponseChunks, requestWithAbort, type ResponseBodyGuard } from './bounded-response'
import { BoundedOperationQueue } from './bounded-operation-queue'
import type { ChatCredentialCoordinator } from './chat-credential-coordinator'
import { inspectMp4Video, type AiStoredVideoAsset, type AiVideoComposedWriteSession } from './ai-video-asset-store'
import { AI_VIDEO_TASK_VERSION, MAXIMUM_VIDEO_TASKS, normalizeAiVideoTaskPrompt } from './ai-video-task-store'
import type { AiVideoTaskStore, FinishedAiVideoAsset, StoredAiVideoTask } from './ai-video-task-store'
import { observeAiOperation, type AiOperationStartedObserver } from './ai-operation-lifecycle'
import type { AiOperationProgressObserver, AiOperationProgressUpdate } from './ai-operation-progress'
import { reportRelayAnswer, reportRelayDispatch } from './relay-request-id'
import { aiVideoDiskFullMessage, aiVideoInterceptedSubmissionMessage, aiVideoTaskRecordLostPrefix, aiVideoUnconfirmedSubmissionMessage } from './ai-video-submission'
import { isNetworkAuthenticationFailure, isNetworkAuthenticationResponse, isServiceUnavailableResponse, networkAuthenticationMessage, networkFailureMessages, proxyAuthRequiredStatus } from './network-failure'
import { AiRequestQuotaError, resolveAiRequestQuota } from './ai-request-quota'
import { isMediaModerationRefusal } from './ai-media-moderation'
import { matchRelayQuotaFailureMessage } from './relay-quota-failure'
import { unsentRequestFailure } from './relay-line-fetch'
import { classifyStorageFailure } from './startup-failure'
import { routeRecoveryVideos, type RecoveryVideoOptions } from './recovery-video-router'

const DEFAULT_POLL_INTERVAL_MS = 2_000
const DEFAULT_MAXIMUM_POLL_INTERVAL_MS = 10_000
const DEFAULT_MAXIMUM_WAIT_MS = 30 * 60_000
const DEFAULT_MAXIMUM_POLL_OUTAGE_MS = 5 * 60_000
const DEFAULT_REQUEST_TIMEOUT_MS = 60_000
const MAXIMUM_JSON_BYTES = 2 * 1024 * 1024
const MAXIMUM_VIDEO_BYTES = 512 * 1024 * 1024
const MAXIMUM_MINIMAX_IMAGE_BYTES = 20 * 1024 * 1024
const MAXIMUM_MINIMAX_VIDEO_BYTES = 100 * 1024 * 1024
const MAXIMUM_MINIMAX_AUDIO_BYTES = 50 * 1024 * 1024
const MAXIMUM_MINIMAX_MEDIA_BYTES = 120 * 1024 * 1024
const MAXIMUM_ERROR_MESSAGE = 300
// 带参考素材的提交，按这个最慢的上行速度（1 Mbps）先把正文传上去的时间留出来，再算等回话的那段（见 videoUploadAllowanceMs）。
const SLOWEST_UPLOAD_BYTES_PER_SECOND = 128 * 1024
const TASK_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/
const ASSET_ID_PATTERN = /^[A-Za-z0-9_-]{43}$/

// Fake-IP proxies (Clash and friends, very common among our users) answer
// every DNS query with an address from the 198.18.0.0/15 benchmarking range
// and route the connection through the proxy. Nothing real lives there on a
// home or office LAN, so allowing it keeps signed CDN downloads working
// without reopening loopback, RFC 1918, link-local or metadata targets.
const fakeIpProxyAddresses = new BlockList()
fakeIpProxyAddresses.addSubnet('198.18.0.0', 15, 'ipv4')

export type AiVideoDnsLookup = (hostname: string) => Promise<readonly string[]>

export interface AiVideoGenerationInput {
  requestId: string
  /** The client is replaying an earlier, unconfirmed request, not starting a new shot. */
  recoveryRetry?: boolean
  group: string
  model: string
  prompt: string
  seconds: string
  imageAssetId?: string
  imageAssetIds?: string[]
  videoAssetIds?: string[]
  audioAssetIds?: string[]
  width?: number
  height?: number
  mode?: MiniMaxVideoMode
  resolution?: MiniMaxVideoResolution
  aspectRatio?: MiniMaxVideoAspectRatio
  promptOptimization?: boolean
  expectedUserId?: number
  projectId?: string
  runId?: string
  nodeId?: string
  attemptId?: string
  graphRevision?: string
}

export interface GeneratedAiVideoAsset extends AiStoredVideoAsset {
  taskId: string
}

interface VideoAssetMetadata {
  taskId: string
  projectId?: string
  prompt?: string
}

export interface AiVideoAssetWriter {
  prepareProject?(userId: number, projectId?: string): Promise<void>
  /**
   * 新提交视频前试写一次保存位置，写不进就在扣费之前停下。续查已付费的旧任务不走
   * 这里：那笔钱已经花了，拦下来只会让视频更拿不回来。
   */
  assertWritable?(userId: number, projectId?: string): Promise<void>
  storeMp4(userId: number, bytes: Buffer, metadata: VideoAssetMetadata): Promise<AiStoredVideoAsset>
  beginMp4?(userId: number, metadata: VideoAssetMetadata): Promise<AiVideoComposedWriteSession>
  readImageDataUri(userId: number, assetId: string, projectId?: string): Promise<string>
  readOwned?(
    userId: number,
    assetId: string,
    kind: 'image' | 'video' | 'audio',
    projectId?: string,
  ): Promise<{ asset: { mimeType?: string; fileName?: string }; bytes: Buffer }>
}

export interface AiVideoProgressObserver extends AiOperationProgressObserver {
  /**
   * 这一单马上要交给服务端，本机那条「交出去了、还没回音」的记录却没写进去（磁盘满、文件被杀毒软件占着）。
   * 视频剪辑页收到后替主进程记下这一笔：关掉重开以后主进程查不到这一单，不能当它没发过（总单 #42，N2）。
   */
  onSubmissionUnrecorded?(): void
}

export interface AiVideoCancelResult {
  /** 本机不再等这次生成；不代表服务端的任务被取消了，界面不能据此说「取消成功」。 */
  canceled: boolean
  mayStillComplete: boolean
}

interface ActiveVideoRequest {
  senderId: number
  requestId: string
  controller: AbortController
  userId?: number
  // See ActiveImageRequest.expectedUserId: a stop pressed before the
  // credential resolves must still match the submitting account.
  expectedUserId?: number
  taskId?: string
  dispatched: boolean
  // Set when the person stopped it (stop, closing the canvas) rather than the
  // account changing or the app quitting: only then does a service built with
  // finishDispatchedAfterStop go on to fetch the paid clip.
  finishAfterStop?: boolean
}

/** 停下以后接着取回的那一单最后怎样了，只记日志用。 */
export type AiVideoAfterStopOutcome =
  | { taskId: string; assetId: string }
  | { taskId: string; error: string }

interface MiniMaxMediaPart {
  field: 'images' | 'videos' | 'audios'
  bytes: Buffer
  mimeType: string
  fileName: string
}

function ownedBy(operation: ActiveVideoRequest, userId: number): boolean {
  const owner = operation.userId ?? operation.expectedUserId
  return owner !== undefined && owner === userId
}

function requestKey(senderId: number, requestId: string): string {
  return `${senderId}:${requestId}`
}

function requiredIdentifier(value: string, label: string, maximum: number): string {
  const normalized = typeof value === 'string' ? value.trim() : ''
  if (!normalized || normalized.length > maximum || /[\x00-\x1F\x7F]/.test(normalized)) throw new Error(`${label}格式错误`)
  return normalized
}

function requiredTaskId(value: unknown): string {
  if (typeof value !== 'string' || !TASK_ID_PATTERN.test(value)) throw new Error('视频接口没有返回有效的任务标识')
  return value
}

function safeUpstreamMessage(value: unknown): string {
  if (typeof value !== 'string') return ''
  return value
    .replace(/\bBearer\s+\S+/gi, 'Bearer [REDACTED]')
    .replace(/\bsk-[a-z0-9._-]{8,}\b/gi, '[REDACTED]')
    .replace(/https?:\/\/\S+/gi, '[远程地址]')
    .replace(/[\x00-\x1F\x7F]/g, ' ')
    .trim()
    .slice(0, MAXIMUM_ERROR_MESSAGE)
}

function videoRequestFailure(
  status: number,
  payload: Record<string, unknown> | undefined,
  retryAfter?: string | null,
  provider?: VideoModelProvider,
): Error {
  const detail = payload ? errorDetail(payload) : ''
  if (provider === 'minimax-h3' && /invalid\s+url\s*\(\s*post\b.*(?:video_generation|\[本地路径\])/i.test(detail)) {
    return new Error('MiniMax 视频渠道协议配置错误：当前渠道仍在使用旧 Hailuo 接口，请管理员改为 Sora/OpenAI Video 透传后重试；本次未创建任务')
  }
  // 视频只在星芒账号站开放。保留嵌套消息供辨认，不能拿它冒充站点自己的拒单。
  const quota = resolveAiRequestQuota(status, payload, 'new-api', detail)
  if (quota) return new AiRequestQuotaError(quota)
  // 只有提交时才传 provider。查询或下载被拒不能据此判定视频任务失败。
  if (provider && isDefiniteVideoRejection(status, payload) && isMediaModerationRefusal(payload, detail)) {
    return new AiVideoModerationRefusal(detail || '内容未通过安全审核')
  }
  if (matchRelayQuotaFailureMessage(detail) === 'balance') return new Error('视频请求未被接受，请检查生成设置后重试')
  if (status === 403) return new Error('当前账号暂无该视频模型权限，请切换其他模型')
  if (status === 413) return new Error('视频参考素材超过接口大小限制，请压缩或减少素材后重试')
  if (status === 422) return new Error(detail ? `视频参数或参考素材不合法：${detail}` : '视频参数或参考素材不合法，请检查生成模式和素材数量')
  if (status === 429) {
    const wait = retryAfter && /^\d{1,6}$/.test(retryAfter) ? `，请等待 ${retryAfter} 秒` : ''
    return new Error(`视频并发已满或资源正在冷却${wait}后重试`)
  }
  if (status >= 500) return new Error('视频服务暂时不可用，请稍后重试')
  return new Error(detail || `视频请求失败，服务返回 ${status}`)
}

function miniMaxProgress(payload: Record<string, unknown>): AiOperationProgressUpdate | null {
  const detail = payload.progress_detail && typeof payload.progress_detail === 'object' && !Array.isArray(payload.progress_detail)
    ? payload.progress_detail as Record<string, unknown>
    : undefined
  const value = typeof payload.progress === 'number' && Number.isFinite(payload.progress)
    ? Math.max(0, Math.min(100, payload.progress))
    : undefined
  const mode = detail?.mode === 'determinate' || detail?.mode === 'indeterminate' ? detail.mode : undefined
  const health = detail?.health === 'delayed' ? 'delayed' as const : detail?.health === 'normal' ? 'normal' as const : undefined
  if (value === undefined && mode === undefined && health === undefined) return null
  return {
    ...(value === undefined ? {} : { value }),
    ...(mode === undefined ? {} : { mode }),
    ...(health === undefined ? {} : { health }),
  }
}

function mediaFileName(kind: 'image' | 'video' | 'audio', index: number, mimeType: string): string {
  const extensionByMime: Readonly<Record<string, string>> = {
    'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp',
    'video/mp4': 'mp4', 'video/webm': 'webm', 'video/quicktime': 'mov',
    'audio/mpeg': 'mp3', 'audio/wav': 'wav', 'audio/x-wav': 'wav', 'audio/ogg': 'ogg', 'audio/mp4': 'm4a',
  }
  const extension = extensionByMime[mimeType]
  if (!extension) throw new Error(`MiniMax 不支持该${kind === 'image' ? '图片' : kind === 'video' ? '视频' : '音频'}格式`)
  return `${kind}-${index + 1}.${extension}`
}

/**
 * 提交正文要先传上去，这段时间不该算进等服务端回话的那 60 秒（0.2.27 复查 C4-18）：以前从发起算起，
 * MiniMax 带 50MB 参考素材、上行 5Mbps 要传 80 多秒，到 60 秒自己掐断报「结果不明」。按 1 Mbps 留出上传的时间，
 * 只有文字的提交几百字节，等于不加。
 *
 * 只能按大小估、不能按「传完了没有」算：Electron 的 net.fetch 先把整个正文读进内存、带着长度一次发出去，
 * 拿不到上传进度（2026-12-15 在 Electron 45.4.1 里实测：流式正文也一样被整个先读完，也不让用分块传输）。
 */
export function videoUploadAllowanceMs(bodyBytes: number): number {
  if (!Number.isFinite(bodyBytes) || bodyBytes <= 0) return 0
  return Math.ceil(bodyBytes / SLOWEST_UPLOAD_BYTES_PER_SECOND * 1_000)
}

function ambiguousVideoSubmission(intercepted = false): Error {
  return new Error(intercepted ? aiVideoInterceptedSubmissionMessage : aiVideoUnconfirmedSubmissionMessage)
}

/**
 * 服务端对这次状态查询给了明确答复（任务不存在、密钥失效、没有权限）：再查一遍还是
 * 这个答复，轮询就此停下。别的失败——网断了一下、等回应超时、5xx、408、429、网关页、
 * 中间哪一层回的网页——只说明这一次没问到，任务在服务端照常生成。
 */
export class VideoPollRejected extends Error {}

/** 不再等这一单了，但跟客户说好了「下次启动时将继续查询」：这句话靠本机那条任务记录兑现。 */
class VideoPollStopped extends Error {}

/** 服务端把这一单标成 failed 或 cancelled，不会再有片段了。钱扣没扣、退没退，这里都不知道。 */
export class AiVideoTaskFailed extends Error {}
/** 审核可能在提交时就拒绝，也可能等任务结束才有结论。 */
export class AiVideoModerationRefusal extends AiVideoTaskFailed {}

function boundedReadOptions(label: string, guard?: ResponseBodyGuard) {
  return {
    oversizeMessage: `${label}超过安全上限`,
    requireNonEmpty: { missingBodyMessage: `${label}没有内容`, emptyMessage: `${label}为空` },
    guard,
  }
}

function readBoundedBytes(response: Response, maximumBytes: number, label: string, guard?: ResponseBodyGuard): Promise<Buffer> {
  return readBoundedResponseBytes(response, maximumBytes, label, boundedReadOptions(label, guard))
}

interface VideoDownloadDescriptor {
  url?: string
  urlExpiresAt?: unknown
  contentType?: string
  sizeBytes?: number
  sha256?: string
}

function parseExpiry(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) {
    // API timestamps are seconds; accept milliseconds as well for compatibility.
    return value < 10_000_000_000 ? value * 1_000 : value
  }
  if (typeof value !== 'string' || value.trim() === '') return undefined
  const numeric = Number(value)
  if (Number.isFinite(numeric)) return numeric < 10_000_000_000 ? numeric * 1_000 : numeric
  const parsed = Date.parse(value)
  return Number.isFinite(parsed) ? parsed : undefined
}

function validDownloadUrl(value: unknown): URL | undefined {
  if (typeof value !== 'string' || value.length > 8_192) return undefined
  let url: URL
  try { url = new URL(value) } catch { return undefined }
  if (url.protocol !== 'https:' || url.username || url.password || url.hash || !url.hostname) return undefined
  // Signed object URLs may be on a separate TOS host, but local/private targets are never valid.
  const host = url.hostname.toLowerCase()
  const ipHost = host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host
  if (isIP(ipHost) !== 0 || host === 'localhost' || host.endsWith('.localhost')) return undefined
  return url
}

export function isAllowedVideoDownloadAddress(address: string): boolean {
  if (isPublicAiAssetAddress(address)) return true
  const literal = address.split('%', 1)[0]
  return isIP(literal) === 4 && fakeIpProxyAddresses.check(literal, 'ipv4')
}

async function defaultVideoDnsLookup(hostname: string): Promise<readonly string[]> {
  return (await nodeLookup(hostname, { all: true, verbatim: true })).map((entry) => entry.address)
}

async function readVideoResponseText(response: Response, guard?: ResponseBodyGuard, strictRejection = false): Promise<string> {
  const bytes = await readBoundedBytes(response, MAXIMUM_JSON_BYTES, '视频接口响应', guard)
  if (strictRejection) {
    const length = response.headers.get('content-length')
    if (response.headers.has('content-range')
      || (length !== null && !response.headers.has('content-encoding') && Number(length) !== bytes.length)) {
      throw new Error('视频接口返回数据不完整')
    }
  }
  return bytes.toString('utf8')
}

function parseVideoResponse(text: string): Record<string, unknown> {
  let payload: unknown
  try {
    payload = JSON.parse(text) as unknown
  } catch {
    throw new Error('视频接口返回的不是有效 JSON')
  }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw new Error('视频接口返回数据不完整')
  return payload as Record<string, unknown>
}

async function responseJson(response: Response, guard?: ResponseBodyGuard): Promise<Record<string, unknown>> {
  return parseVideoResponse(await readVideoResponseText(response, guard))
}

/** 回退后，只有完整且明确的拒单才允许再次付费。不能凭 4xx 忽略任务回执。 */
function isDefiniteVideoRejection(status: number, payload?: Record<string, unknown>): boolean {
  if (!payload || ![400, 401, 402, 403, 404, 405, 413, 415, 422, 429].includes(status)) return false
  if (payload.id != null || payload.task_id != null || payload.data != null || payload.success === true) return false
  if (payload.status != null && payload.status !== 'error' && payload.status !== status && payload.status !== String(status)) return false
  return payload.error != null || typeof payload.message === 'string'
    || payload.detail != null || payload.success === false
}

function upstreamMessage(value: unknown, depth = 0): unknown {
  if (depth > 4) return value
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const record = value as Record<string, unknown>
    return upstreamMessage(record.error ?? record.message, depth + 1)
  }
  if (typeof value !== 'string') return value
  const trimmed = value.trim()
  if (trimmed.length === 0 || trimmed.length > 4_096 || !trimmed.startsWith('{')) return value
  try {
    return upstreamMessage(JSON.parse(trimmed), depth + 1)
  } catch {
    return value
  }
}

function errorDetail(payload: Record<string, unknown>): string {
  return safeUpstreamMessage(upstreamMessage(payload))
}

/**
 * 两次查询之间这段时间有多少算进「最多等 30 分钟」。隔得比查询节奏能解释的长很多（超过 3 倍），就是电脑睡着了
 * （合盖、休眠），只按一轮正常的长短算；时钟往回跳的那一截不算。合盖半小时一醒来就判超时、镜头标红，客户照着
 * 点重新生成就是同一段付两次钱（0.2.24 深查睡眠 S1）。
 */
export function awakeVideoPollSpan(previousAt: number, at: number, expectedMs: number): number {
  const span = at - previousAt
  if (!Number.isFinite(span) || span < 0) return 0
  return span > 3 * expectedMs ? expectedMs : span
}

/** 等满了也停下时上屏的那句：和查不到进度那条同一句，这单已经扣了钱、服务端多半还在出，不能叫人重来。 */
function videoPollStoppedError(taskId: string, cause?: unknown): Error {
  return new VideoPollStopped(`暂时无法查询视频进度，服务端可能仍在生成，请勿重复提交；下次启动时将继续查询（任务 ${taskId}）。`, cause === undefined ? undefined : { cause })
}

/** 服务端回了任务号、本机却没能记下这一单时说的那句（钱扣了，关掉星芒以后接不回来）。 */
function videoTaskRecordLostError(taskId: string, cause?: unknown): Error {
  return new Error(`${aiVideoTaskRecordLostPrefix}（任务 ${taskId}），请勿重复提交`, cause === undefined ? undefined : { cause })
}

export function delayVideoPoll(milliseconds: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(signal.reason)
  return new Promise<void>((resolve, reject) => {
    const complete = () => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }
    const timer = setTimeout(complete, milliseconds)
    const onAbort = () => {
      clearTimeout(timer)
      reject(signal.reason)
    }
    signal.addEventListener('abort', onAbort, { once: true })
    void Promise.resolve().then(() => {
      if (!signal.aborted) return
      signal.removeEventListener('abort', onAbort)
      clearTimeout(timer)
      reject(signal.reason)
    })
  })
}

type RecoveryVideoWriter = (chunk: Buffer) => Promise<void>
/**
 * 只供主进程已登记的找回尝试使用。分块取件只返回已校验的 16 字节文件头，兼容调用返回全片。
 * `beforeDownload` 在服务端说做好了、还没开始下载时叫，等它回来才下：等的那几分钟里不用先占着写盘的文件。
 */
export type RecoveryVideoFetch = (
  task: StoredAiVideoTask, signal: AbortSignal, assertCurrent: () => void, writeChunk?: RecoveryVideoWriter,
  beforeDownload?: () => Promise<void>,
) => Promise<Buffer>

function createRecoveryVideoStream(writeChunk: RecoveryVideoWriter, assertCurrent: () => void) {
  const maximumChunk = 1024 * 1024
  // Keep an independent allocation: a view of the first network chunk could
  // retain the entire response. Do not expose any bytes until ftyp checks out.
  const header = Buffer.alloc(16)
  let collected = 0
  let started = false
  async function emit(bytes: Uint8Array): Promise<void> {
    assertCurrent()
    started = true
    await writeChunk(Buffer.from(bytes))
    assertCurrent()
  }
  async function write(value: Uint8Array): Promise<void> {
    if (collected < header.length) {
      const previous = collected
      const part = value.subarray(0, header.length - previous)
      header.set(part, previous)
      collected += part.length
      if (collected < header.length) return
      inspectMp4Video(header)
      if (previous) await emit(header.subarray(0, previous))
    }
    for (let start = 0; start < value.length; start += maximumChunk) {
      await emit(value.subarray(start, start + maximumChunk))
    }
  }
  return {
    write,
    get started() { return started },
    get prefix() { return header.subarray(0, collected) },
  }
}

interface AiVideoServiceOptions {
  registerRecoveryFetch?: (fetch: RecoveryVideoFetch) => void
  /** The isolated strict queue for new purchases made after takeover. */
  afterTakeover?: true
  readRecoveryKey?: (userId: number, group: string) => Promise<string | undefined>
  captureVideoRoute?(userId?: number): () => void
  baseUrl: string
  credentials: Pick<ChatCredentialCoordinator, 'resolveCredential'>
  tasks: Pick<AiVideoTaskStore, 'list' | 'reserve' | 'commitReservation' | 'releaseReservation' | 'remove' | 'finish' | 'findFinished' | 'markUnconfirmed' | 'clearUnconfirmed' | 'findUnconfirmed'>
  assets: AiVideoAssetWriter
  fetchImpl?: typeof fetch
  pollIntervalMs?: number
  maximumPollIntervalMs?: number
  maximumWaitMs?: number
  /** 状态查询连续查不到多久就不再等；任务记录照样留着。 */
  maximumPollOutageMs?: number
  requestTimeoutMs?: number
  dnsLookup?: AiVideoDnsLookup
  now?: () => Date
  /**
   * 交给服务端的那一单等完了（出好、失败、停下）就提醒主窗口刷新余额，同聊天、生图（account-usage-tracker.ts）。
   * 没交出去的没扣钱，不提醒；开机续取、页面接回的那一单等完也提醒。
   */
  onRequestStarted?: AiOperationStartedObserver
  /**
   * 画布那份打开（复查第 4 块 C4-09「视频停止改」）：客户点停止、关画布时，已经交给服务端、拿到任务号的视频不等下次
   * 登录，当场接着等完、存进付钱那个账号的本项目素材库，同出图 #1394 第 6 条。换账号、退出照旧停下，任务记录留着，
   * 下次登录 resumeUser 接着取回。视频剪辑页那份不开。
   */
  finishDispatchedAfterStop?: boolean
  onFinishedAfterStop?(outcome: AiVideoAfterStopOutcome): void
}

export function createAiVideoService(options: AiVideoServiceOptions & { recovery?: RecoveryVideoOptions }): AiVideoService {
  if (!options.recovery) return createVideoQueue(options)
  return routeRecoveryVideos(options.recovery, (overrides) => createVideoQueue({ ...options, ...overrides }))
}

function createVideoQueue(options: AiVideoServiceOptions) {
  const baseUrl = new URL(options.baseUrl)
  if (baseUrl.protocol !== 'https:' || baseUrl.username || baseUrl.password) throw new Error('视频服务地址必须使用 HTTPS')
  const fetchImpl = options.fetchImpl ?? fetch
  const pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS
  const maximumPollIntervalMs = options.maximumPollIntervalMs ?? DEFAULT_MAXIMUM_POLL_INTERVAL_MS
  const maximumWaitMs = options.maximumWaitMs ?? DEFAULT_MAXIMUM_WAIT_MS
  const maximumPollOutageMs = options.maximumPollOutageMs ?? DEFAULT_MAXIMUM_POLL_OUTAGE_MS
  const requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS
  const now = options.now ?? (() => new Date())
  const dnsLookup = options.dnsLookup ?? defaultVideoDnsLookup
  if (!Number.isSafeInteger(pollIntervalMs) || pollIntervalMs < 1
    || !Number.isSafeInteger(maximumPollIntervalMs) || maximumPollIntervalMs < pollIntervalMs
    || !Number.isSafeInteger(maximumWaitMs) || maximumWaitMs < 1
    || !Number.isSafeInteger(maximumPollOutageMs) || maximumPollOutageMs < 1
    || !Number.isSafeInteger(requestTimeoutMs) || requestTimeoutMs < 1) throw new Error('视频服务超时配置无效')
  const active = new Map<string, ActiveVideoRequest>()

  async function readMiniMaxMedia(
    userId: number,
    projectId: string | undefined,
    references: {
      images: readonly string[]
      videos: readonly string[]
      audios: readonly string[]
    },
    check?: () => void,
  ): Promise<MiniMaxMediaPart[]> {
    if (!options.assets.readOwned) throw new Error('当前版本缺少 MiniMax 本地素材读取能力')
    const descriptors = [
      ...references.images.map((assetId) => ({ assetId, kind: 'image' as const, field: 'images' as const, maximum: MAXIMUM_MINIMAX_IMAGE_BYTES })),
      ...references.videos.map((assetId) => ({ assetId, kind: 'video' as const, field: 'videos' as const, maximum: MAXIMUM_MINIMAX_VIDEO_BYTES })),
      ...references.audios.map((assetId) => ({ assetId, kind: 'audio' as const, field: 'audios' as const, maximum: MAXIMUM_MINIMAX_AUDIO_BYTES })),
    ]
    const allIds = descriptors.map((entry) => entry.assetId)
    if (allIds.some((assetId) => !ASSET_ID_PATTERN.test(assetId))) throw new Error('MiniMax 参考素材资产标识格式错误')
    if (new Set(allIds).size !== allIds.length) throw new Error('MiniMax 参考素材不能重复')
    let totalBytes = 0
    const counts = { image: 0, video: 0, audio: 0 }
    const parts: MiniMaxMediaPart[] = []
    for (const descriptor of descriptors) {
      const owned = await options.assets.readOwned(userId, descriptor.assetId, descriptor.kind, projectId)
      check?.()
      if (!Buffer.isBuffer(owned.bytes) || owned.bytes.byteLength === 0) throw new Error('MiniMax 参考素材为空')
      if (owned.bytes.byteLength > descriptor.maximum) {
        const label = descriptor.kind === 'image' ? '图片' : descriptor.kind === 'video' ? '视频' : '音频'
        throw new Error(`MiniMax 单个参考${label}超过接口大小限制`)
      }
      totalBytes += owned.bytes.byteLength
      if (totalBytes > MAXIMUM_MINIMAX_MEDIA_BYTES) throw new Error('MiniMax 参考素材合计超过 120 MiB 限制')
      const mimeType = typeof owned.asset.mimeType === 'string' ? owned.asset.mimeType.toLowerCase() : ''
      const index = counts[descriptor.kind]++
      parts.push({
        field: descriptor.field,
        bytes: owned.bytes,
        mimeType,
        fileName: mediaFileName(descriptor.kind, index, mimeType),
      })
    }
    return parts
  }

  function miniMaxMultipart(
    body: ReturnType<typeof buildVideoGenerationRequest>,
    parts: readonly MiniMaxMediaPart[],
  ): FormData {
    if (!('mode' in body)) throw new Error('MiniMax 请求参数格式错误')
    const form = new FormData()
    form.set('model', body.model)
    form.set('mode', body.mode)
    form.set('resolution', body.resolution)
    form.set('prompt', body.prompt)
    form.set('seconds', body.seconds)
    form.set('aspect_ratio', body.aspect_ratio)
    form.set('prompt_optimization', String(body.prompt_optimization))
    for (const part of parts) {
      form.append(part.field, new Blob([part.bytes], { type: part.mimeType }), part.fileName)
    }
    return form
  }

  async function downloadHostAllowed(url: URL): Promise<boolean> {
    try {
      const addresses = await dnsLookup(url.hostname)
      return addresses.length > 0 && addresses.every(isAllowedVideoDownloadAddress)
    } catch {
      return false
    }
  }

  /**
   * One request from headers to the last body byte under a single deadline
   * and the operation's stop signal. The consumer reads the body inside, so a
   * server that sends headers and then stalls can no longer outlive either.
   * A consumer that calls touch() (the MP4 download) turns the deadline into
   * an inactivity timeout, because a large clip on a slow line legitimately
   * takes longer than one request timeout while still making progress. A
   * request with a large body (uploadBytes) gets the time to send it on top
   * of the first deadline, since nothing can answer before it has arrived.
   */
  async function fetchAndRead<T>(
    url: URL,
    init: RequestInit,
    operationSignal: AbortSignal,
    consume: (response: Response, guard: Required<ResponseBodyGuard> & {
      whileWriting(write: () => Promise<void>): Promise<void>
    }) => Promise<T>,
    allowContentRedirect = false,
    uploadBytes = 0,
    checks: { assertCurrent?: () => void; signed?: boolean } = {},
  ): Promise<T> {
    let target = url
    let requestInit = init
    for (let redirectDepth = 0; ; redirectDepth += 1) {
      if (operationSignal.aborted) throw operationSignal.reason
      checks.assertCurrent?.()
      const controller = new AbortController()
      const onAbort = () => controller.abort(operationSignal.reason)
      operationSignal.addEventListener('abort', onAbort, { once: true })
      let timer: ReturnType<typeof setTimeout> | undefined
      let deadlineMs = requestTimeoutMs + videoUploadAllowanceMs(uploadBytes)
      const touch = () => {
        clearTimeout(timer)
        timer = setTimeout(() => controller.abort(new Error('视频接口请求超时')), deadlineMs)
        deadlineMs = requestTimeoutMs
      }
      touch()
      try {
        // The relay itself is configured, not supplied by a response; every
        // other host came from the relay and must not resolve into this
        // machine or its LAN.
        if (checks.signed || target.origin !== baseUrl.origin) {
          const allowed = await raceAbort(downloadHostAllowed(target), controller.signal)
          checks.assertCurrent?.()
          if (!allowed) throw new Error('视频下载地址指向本机或内网，已拒绝')
        }
        const response = await requestWithAbort(controller.signal, () => fetchImpl(target, {
          ...requestInit, redirect: allowContentRedirect ? 'manual' : 'error', signal: controller.signal,
        }))
        try {
          checks.assertCurrent?.()
        } catch (error) {
          discardResponseBody(response.body)
          throw error
        }
        if (allowContentRedirect && response.status >= 300 && response.status < 400) {
          discardResponseBody(response.body)
          if (redirectDepth >= 3) throw new Error('视频下载重定向次数超过安全上限')
          const location = response.headers.get('location')
          const redirectUrl = validDownloadUrl(location ? new URL(location, target).href : undefined)
          if (!redirectUrl) throw new Error('视频下载重定向地址不可信')
          const headers = new Headers(requestInit.headers)
          headers.delete('Authorization')
          target = redirectUrl
          requestInit = { ...requestInit, headers }
          continue
        }
        if (response.url) {
          const finalUrl = new URL(response.url)
          if (finalUrl.origin !== target.origin) {
            discardResponseBody(response.body)
            throw new Error('视频接口响应来源不可信')
          }
        }
        return await consume(response, {
          signal: controller.signal,
          onChunk() {
            checks.assertCurrent?.()
            touch()
          },
          async whileWriting(write) {
            // A slow disk is not a stalled network. Cancellation still reaches the write loop.
            clearTimeout(timer)
            try { await write() } finally { touch() }
          },
        })
      } finally {
        clearTimeout(timer)
        operationSignal.removeEventListener('abort', onAbort)
      }
    }
  }

  async function queryTask(
    taskId: string, apiKey: string, signal: AbortSignal, assertCurrent?: () => void,
  ): Promise<Record<string, unknown>> {
    return fetchAndRead(new URL(`${AI_CHAT_ENDPOINTS.videos}/${encodeURIComponent(taskId)}`, baseUrl), {
      method: 'GET',
      headers: { Accept: 'application/json', Authorization: `Bearer ${apiKey}` },
    }, signal, async (response, guard) => {
      const bodyGuard = { signal: guard.signal, onChunk: assertCurrent }
      if (response.ok) return responseJson(response, bodyGuard)
      // new-api answers every /v1 error as a JSON object. An HTML or empty
      // 4xx came from something in between (a CDN challenge that stripped its
      // headers, a proxy's block page), so it says nothing about the task and
      // only a JSON 4xx counts as a definite answer.
      let payload: Record<string, unknown> | undefined
      try {
        payload = await responseJson(response, bodyGuard)
      } catch (error) {
        if (guard.signal.aborted) throw error
      }
      const failure = videoRequestFailure(response.status, payload, response.headers.get('retry-after'))
      if (!payload || response.status >= 500 || response.status === 408 || response.status === 429
        || isServiceUnavailableResponse({ status: response.status, json: true, headers: response.headers })) throw failure
      throw new VideoPollRejected(failure.message)
    }, false, 0, { assertCurrent })
  }

  // 只限开机批量续查。两次轮询之间不占名额，避免两段还在生成的视频挡住后面已经出好的片段。
  function recoveryStep<T>(queue: BoundedOperationQueue | undefined, signal: AbortSignal, step: () => Promise<T>): Promise<T> {
    if (!queue) return step()
    return queue.enqueue(() => {
      signal.throwIfAborted()
      return step()
    }).promise
  }

  async function pollTask(
    task: Pick<StoredAiVideoTask, 'userId' | 'taskId'>,
    apiKey: string,
    signal: AbortSignal,
    progress?: AiOperationProgressObserver,
    queue?: BoundedOperationQueue,
    access?: { assertCurrent?: () => void; readOnly?: true },
  ): Promise<Record<string, unknown>> {
    const check = access?.assertCurrent
    // 只算醒着等的时间（awakeVideoPollSpan）；到了时限也先查完这一轮再停，查到出好了就照常拿回来。
    let waited = 0
    let checkedAt = Date.now()
    let interval = pollIntervalMs
    let failingSince: number | undefined
    for (;;) {
      check?.()
      const at = Date.now()
      waited += awakeVideoPollSpan(checkedAt, at, interval + requestTimeoutMs)
      checkedAt = at
      let payload: Record<string, unknown>
      try {
        payload = await recoveryStep(queue, signal, () => queryTask(task.taskId, apiKey, signal, check))
      } catch (error) {
        check?.()
        if (signal.aborted || error instanceof VideoPollRejected) throw error
        // 这单已经提交、已经扣了钱（new-api 提交时预扣，失败才退）。查询网一抖、网关回个 502 就判
        // 失败，客户照着「稍后重试」重跑，等于同一段视频付两次钱（#1076）。所以按原来的节奏接着查，
        // 一直查不到才停；本地任务记录留着，下次启动还会续查。从这一轮失败结束时起算，而不是从
        // 上次查到时起算：电脑睡醒后第一次查询多半连不上，那段睡眠不能算进去。
        failingSince ??= Date.now()
        if (Date.now() - failingSince >= maximumPollOutageMs) {
          // 这时上屏的原话（「视频服务暂时不可用，请稍后重试」「视频接口请求超时」、英文的 fetch failed）
          // 都在叫客户重来，可这单已经提交、服务端多半还在生成，重来就是再付一次钱（#1076 第2条）。
          // 换成同一句，原话挂在 cause 上进日志。终态的错（failed、cancelled、JSON 4xx）不走这里。
          throw videoPollStoppedError(task.taskId, error)
        }
        await delayVideoPoll(interval, signal)
        interval = Math.min(maximumPollIntervalMs, interval * 2)
        continue
      }
      check?.()
      failingSince = undefined
      if (requiredTaskId(payload.id) !== task.taskId) throw new Error('视频任务状态与请求不匹配')
      const status = typeof payload.status === 'string' ? payload.status.toLowerCase() : ''
      const update = miniMaxProgress(payload)
      if (update && progress?.onProgress) {
        await progress.onProgress(update)
        check?.()
      }
      if (status === 'completed') return payload
      if (status === 'failed' || status === 'cancelled') {
        const message = safeUpstreamMessage(
          payload.error && typeof payload.error === 'object' ? (payload.error as Record<string, unknown>).message : undefined,
        ) || (status === 'cancelled' ? '视频任务已取消' : '视频生成失败')
        if (!access?.readOnly) await options.tasks.remove(task.userId, task.taskId).catch(() => undefined)
        if (isMediaModerationRefusal(payload, message)) throw new AiVideoModerationRefusal(message)
        throw new AiVideoTaskFailed(message)
      }
      if (!['queued', 'in_progress', 'processing', 'submitted'].includes(status)) throw new Error('视频接口返回了未知任务状态')
      // 本地任务记录留着，下次启动还会续查；页面上那一镜记着请求号，「重新生成」也是先接回。
      if (waited > maximumWaitMs) throw videoPollStoppedError(task.taskId)
      await delayVideoPoll(interval, signal)
      interval = Math.min(maximumPollIntervalMs, interval * 2)
    }
  }

  function downloadDescriptor(completed: Record<string, unknown>): VideoDownloadDescriptor {
    return {
      url: typeof completed.url === 'string' ? completed.url : undefined,
      urlExpiresAt: completed.url_expires_at ?? completed.asset_expires_at,
      contentType: typeof completed.content_type === 'string' ? completed.content_type : undefined,
      sizeBytes: typeof completed.size_bytes === 'number' ? completed.size_bytes : undefined,
      sha256: typeof completed.sha256 === 'string' ? completed.sha256 : undefined,
    }
  }

  // Only the classic flow may open the old asset library. Recovery can only
  // send bytes to the already registered attempt in the main process.
  async function fetchVideo(
    taskId: string,
    apiKey: string,
    signal: AbortSignal,
    descriptor: VideoDownloadDescriptor,
    destination:
      | { readOnly: true; assertCurrent: () => void; writeChunk?: RecoveryVideoWriter; beginMp4?: never }
      | { readOnly?: false; assertCurrent?: () => void; beginMp4?: () => Promise<AiVideoComposedWriteSession> },
  ): Promise<Buffer | AiVideoComposedWriteSession> {
    const { assertCurrent, beginMp4 } = destination
    const expiry = parseExpiry(descriptor.urlExpiresAt)
    const signedUrl = validDownloadUrl(descriptor.url)
    const expiryProvided = descriptor.urlExpiresAt !== undefined && descriptor.urlExpiresAt !== null
    const signedUrlFresh = Boolean(signedUrl && (!expiryProvided || (expiry !== undefined && expiry > now().getTime())))
    const relayContentUrl = new URL(`${AI_CHAT_ENDPOINTS.videos}/${encodeURIComponent(taskId)}/content`, baseUrl)
    let writeFailed = false
    async function fetchVerified(downloadUrl: URL, signed: boolean): Promise<Buffer | AiVideoComposedWriteSession> {
      // 每个下载地址用自己的临时文件和摘要，签名地址返回坏内容时不能把两份拼在一起。
      const target: { session?: AiVideoComposedWriteSession } = {}
      const digest = descriptor.sha256 === undefined ? undefined : createHash('sha256')
      const stream = destination.readOnly && destination.writeChunk
        ? createRecoveryVideoStream(destination.writeChunk, destination.assertCurrent)
        : undefined
      const chunks: Buffer[] = [] // Recovery and injected writers without a streaming method.
      let position = 0
      try {
        const { contentType, length } = await fetchAndRead(downloadUrl, {
          method: 'GET',
          headers: {
            Accept: 'video/mp4',
            // TOS signed URLs authenticate via their query string. Never leak the API key there.
            ...(signed ? {} : { Authorization: `Bearer ${apiKey}` }),
          },
        }, signal, async (response, guard) => {
          if (!response.ok) {
            const payload = await responseJson(response, { signal: guard.signal, onChunk: assertCurrent }).catch((error: unknown) => {
              if (guard.signal.aborted) throw error
              return {}
            })
            assertCurrent?.()
            throw videoRequestFailure(response.status, payload, response.headers.get('retry-after'))
          }
          const declaredType = response.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase()
          if (declaredType && declaredType !== 'video/mp4' && declaredType !== 'application/octet-stream') {
            discardResponseBody(response.body)
            throw new Error('视频下载响应类型不受支持')
          }
          if (destination.readOnly && (response.status === 206 || response.headers.has('content-range'))) {
            discardResponseBody(response.body)
            throw new Error('视频下载内容不完整')
          }
          const length = await readBoundedResponseChunks(response, MAXIMUM_VIDEO_BYTES, '视频文件', async (value) => {
            if (stream) {
              digest?.update(value)
              await guard.whileWriting(() => stream.write(value))
              assertCurrent?.()
              return
            }
            if (!beginMp4) {
              const chunk = Buffer.from(value)
              digest?.update(chunk)
              chunks.push(chunk)
              return
            }
            try {
              await guard.whileWriting(async () => {
                // onChunk checked this read. Opening the file and splitting a
                // large read into multiple writes both yield to account changes.
                if (!target.session) {
                  target.session = await beginMp4()
                  assertCurrent?.()
                }
                const session = target.session
                for (let start = 0; start < value.length; start += session.maximumChunkBytes) {
                  guard.signal.throwIfAborted()
                  if (start > 0) assertCurrent?.()
                  const chunk = Buffer.from(value.subarray(start, start + session.maximumChunkBytes))
                  digest?.update(chunk)
                  await session.writeChunk(position, chunk)
                  position += chunk.length
                }
              })
            } catch (error) {
              writeFailed = true
              throw error
            }
          }, boundedReadOptions('视频文件', guard))
          const declaredLength = response.headers.get('content-length')
          if (destination.readOnly && declaredLength !== null && !response.headers.has('content-encoding') && Number(declaredLength) !== length) {
            throw new Error('视频下载内容不完整')
          }
          return { contentType: declaredType, length }
        }, downloadUrl.origin === baseUrl.origin && !signed, 0, { signed, assertCurrent })
        assertCurrent?.()
        if (descriptor.contentType) {
          const expectedType = descriptor.contentType.split(';', 1)[0].trim().toLowerCase()
          if (expectedType !== 'video/mp4' && expectedType !== 'application/octet-stream') throw new Error('视频文件类型不受支持')
          if (contentType && contentType !== expectedType) throw new Error('视频下载响应类型与任务不匹配')
        }
        if (descriptor.sizeBytes !== undefined
          && (!Number.isSafeInteger(descriptor.sizeBytes) || descriptor.sizeBytes < 1 || length !== descriptor.sizeBytes)) {
          throw new Error('视频文件大小校验失败')
        }
        if (descriptor.sha256 !== undefined && (!/^[a-f0-9]{64}$/i.test(descriptor.sha256)
          || digest?.digest('hex') !== descriptor.sha256.toLowerCase())) {
          throw new Error('视频文件完整性校验失败')
        }
        if (target.session) return target.session
        const bytes = stream?.prefix ?? (chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, length))
        if (destination.readOnly) inspectMp4Video(bytes, contentType)
        return bytes
      } catch (error) {
        // An attempted write may already have appended bytes even on failure.
        // Only a new attempt may retry, never append another GET to this one.
        if (stream?.started) writeFailed = true
        if (target.session) await target.session.abort().catch(() => undefined)
        throw error
      }
    }
    async function fetchFromSignedThenRelay(url: URL): Promise<Buffer | AiVideoComposedWriteSession> {
      try {
        return await fetchVerified(url, true)
      } catch (error) {
        if (signal.aborted || writeFailed) throw error
        assertCurrent?.()
        // 签名地址下不动（存储那边连不上、拒了、超时、交来的文件对不上）：中转自己的下载口还能把同一段视频交出来，
        // 这一单已经付过钱，不能就此作罢、等下次启动再试（0.2.27 复查 C4-29）。中转那边也没下下来才报它的原因。
        return fetchVerified(relayContentUrl, false)
      }
    }
    return signedUrl && signedUrlFresh ? fetchFromSignedThenRelay(signedUrl) : fetchVerified(relayContentUrl, false)
  }

  // A processing job releases the slot between polls, so a later, completed
  // clip can be saved without waiting for an entire polling timeout.
  const paidQueue = options.registerRecoveryFetch
    ? new BoundedOperationQueue({ maxActive: 2, maxQueued: MAXIMUM_VIDEO_TASKS }) : undefined
  options.registerRecoveryFetch?.(async ({ userId, taskId, group }, signal, checkSession, writeChunk, beforeDownload) => {
    function assertCurrent(): void {
      signal.throwIfAborted()
      checkSession()
    }
    assertCurrent()
    requiredTaskId(taskId)
    if (!Number.isSafeInteger(userId) || userId <= 0 || !options.readRecoveryKey) throw new Error('无法核对视频任务的账号')
    const readKey = options.readRecoveryKey
    const apiKey = await recoveryStep(paidQueue, signal, () => {
      assertCurrent()
      return raceAbort(readKey(userId, group), signal)
    })
    assertCurrent()
    if (!apiKey?.trim()) throw new Error('当前账号缺少取回这段视频的密钥，请勿重新提交')
    const completed = await pollTask({ userId, taskId }, apiKey, signal, undefined, paidQueue, { readOnly: true, assertCurrent })
    assertCurrent()
    const descriptor = downloadDescriptor(completed)
    // A malformed integrity field is not the same as an absent one. Do not
    // issue a delivery receipt for bytes that could not be checked.
    if ((completed.sha256 != null && !descriptor.sha256)
      || (completed.content_type != null && !descriptor.contentType)
      || (completed.size_bytes != null && (!descriptor.sizeBytes || descriptor.sizeBytes > MAXIMUM_VIDEO_BYTES))) {
      throw new Error('视频文件校验信息无效')
    }
    if (beforeDownload) await raceAbort(beforeDownload(), signal)
    const bytes = await recoveryStep(paidQueue, signal, () => {
      assertCurrent()
      return fetchVideo(taskId, apiKey, signal, descriptor, { readOnly: true, assertCurrent, writeChunk })
    })
    assertCurrent()
    if (!Buffer.isBuffer(bytes)) throw new Error('视频内容无效')
    return bytes
  })

  async function downloadTask(
    task: StoredAiVideoTask,
    apiKey: string,
    signal: AbortSignal,
    descriptor: VideoDownloadDescriptor,
    check: (() => void) | undefined,
    progress?: AiOperationProgressObserver,
  ): Promise<GeneratedAiVideoAsset> {
    check?.()
    await progress?.onStage('downloading')
    const metadata = {
      taskId: task.taskId,
      ...(task.projectId ? { projectId: task.projectId } : {}),
      ...(task.prompt ? { prompt: task.prompt } : {}),
    }
    const beginMp4 = options.assets.beginMp4?.bind(options.assets, task.userId, metadata)
    let downloaded: Buffer | AiVideoComposedWriteSession | undefined
    let asset: AiStoredVideoAsset
    try {
      downloaded = await fetchVideo(task.taskId, apiKey, signal, descriptor, { beginMp4, assertCurrent: check })
      signal.throwIfAborted()
      check?.()
      await progress?.onStage('saving')
      signal.throwIfAborted()
      check?.()
      asset = Buffer.isBuffer(downloaded)
        ? await options.assets.storeMp4(task.userId, downloaded, metadata)
        : await downloaded.finish()
    } catch (error) {
      if (downloaded && !Buffer.isBuffer(downloaded)) await downloaded.abort().catch(() => undefined)
      // 这一单已经付过钱了。盘满存不下时任务记录还留着（下面的 finish 没走到），下次启动 resumeUser 会再取一次，
      // 所以要说清别重新生成：照「请稍后重试」再点一次，就是再扣一次钱（D38）。别的存不进去的原因照原话。
      if (classifyStorageFailure(error) === 'disk-full') throw new Error(aiVideoDiskFullMessage, { cause: error })
      throw error
    }
    // A stale route must not look like a best-effort receipt write failure.
    check?.()
    try {
      await options.tasks.finish(task, {
        assetId: asset.assetId,
        ...(asset.width ? { width: asset.width } : {}),
        ...(asset.height ? { height: asset.height } : {}),
        ...(asset.durationSeconds ? { durationSeconds: asset.durationSeconds } : {}),
      })
    } catch {
      // 片段已经存进去了，只是任务记录没改过来（文件被占着、盘满）：照样交出片段。报失败的话客户只当没出来，
      // 再点一次就再扣一次钱（0.2.27 复查 C4-26）。记录还留着，下次启动最多再取一份同样的片段。
    }
    check?.()
    return { ...asset, taskId: task.taskId }
  }

  async function pollAndDownload(
    task: StoredAiVideoTask, apiKey: string, signal: AbortSignal, check: (() => void) | undefined,
    progress?: AiOperationProgressObserver, queue?: BoundedOperationQueue,
  ): Promise<GeneratedAiVideoAsset> {
    const completed = await pollTask(task, apiKey, signal, progress, queue, { assertCurrent: check })
    return recoveryStep(queue, signal, () => downloadTask(task, apiKey, signal, downloadDescriptor(completed), check, progress))
  }

  async function finishExisting(
    task: StoredAiVideoTask, signal: AbortSignal, check: (() => void) | undefined,
    progress?: AiOperationProgressObserver, queue?: BoundedOperationQueue,
  ): Promise<GeneratedAiVideoAsset> {
    const credential = await recoveryStep(queue, signal, async () => {
      check?.()
      const resolved = await raceAbort(options.credentials.resolveCredential(task.group), signal)
      signal.throwIfAborted()
      if (resolved.userId !== task.userId) throw new Error('登录账号已变化，已停止视频任务查询')
      check?.()
      await options.assets.prepareProject?.(task.userId, task.projectId)
      return resolved
    })
    return pollAndDownload(task, credential.apiKey, signal, check, progress, queue)
  }

  // 同一个服务端任务只查一份、只存一次。出片段的那次、开机续查、视频剪辑页重开回来接，可能同时碰上
  // 同一个任务：后来的等先来的那份结果，不再自己查一遍、下载一遍、存出第二个文件。
  const finishing = new Map<string, Promise<GeneratedAiVideoAsset>>()
  function finishOnce(task: StoredAiVideoTask, run: () => Promise<GeneratedAiVideoAsset>): Promise<GeneratedAiVideoAsset> {
    const key = `${task.userId}:${task.taskId}`
    const running = finishing.get(key)
    if (running) return running
    // A canceled wait can settle before its download has removed its temporary file.
    const started = track(run())
    finishing.set(key, started)
    const settle = () => { if (finishing.get(key) === started) finishing.delete(key) }
    void started.then(settle, settle)
    return started
  }

  async function generate(
    senderId: number,
    input: AiVideoGenerationInput,
    progress?: AiVideoProgressObserver,
  ): Promise<GeneratedAiVideoAsset> {
    if (!Number.isSafeInteger(senderId) || senderId <= 0) throw new Error('视频窗口标识格式错误')
    const requestId = requiredIdentifier(input.requestId, '视频请求标识', 160)
    const key = requestKey(senderId, requestId)
    if (active.has(key)) throw new Error('该视频请求正在处理中')
    const check = options.captureVideoRoute?.(input.expectedUserId)
    const operation: ActiveVideoRequest = {
      senderId, requestId, expectedUserId: input.expectedUserId, controller: new AbortController(), dispatched: false,
    }
    let reservationId: string | undefined
    let preflightOwner: number | undefined
    // 交出去前那条「结果不明」的记录没写进去（见下面 markUnconfirmed）。
    let unrecorded = false
    // 拿到任务号以后在等的那一份：停下后接着取回时要先等它松手（见 finishAfterStop）。
    let submittedTask: StoredAiVideoTask | undefined
    let waiting: Promise<GeneratedAiVideoAsset> | undefined
    // 服务端回了任务号，本机那条任务记录却没写进去（见下面 commitReservation）。
    let recordMissing = false
    // 等不下去了、要跟客户说「下次启动时将继续查询」之前再写一次记录；写进去了那句话才作数。
    const recordedLate = async (task: StoredAiVideoTask): Promise<boolean> => {
      if (!reservationId) return false
      check?.()
      try {
        await options.tasks.commitReservation(reservationId, task)
        reservationId = undefined
        recordMissing = false
        return true
      } catch {
        return false
      }
    }
    const unclearSubmission = async (intercepted = false): Promise<Error> => {
      check?.()
      // 磁盘满、文件被占这类多半一会儿就过去：这时补写进去，重开以后主进程自己就能照实说「结果不明」。
      if (unrecorded && operation.userId) await options.tasks.markUnconfirmed(operation.userId, requestId).catch(() => undefined)
      return ambiguousVideoSubmission(intercepted)
    }
    active.set(key, operation)
    const settled = observeAiOperation(options.onRequestStarted)
    try {
      if (options.afterTakeover) {
        // Bind the new request to its account before validation. Only a
        // completed hold can later become positive evidence of non-submission.
        if (input.expectedUserId === undefined) throw new Error('无法核对视频请求账号')
        await options.tasks.markUnconfirmed(input.expectedUserId, requestId)
        preflightOwner = input.expectedUserId
        check?.()
        operation.controller.signal.throwIfAborted()
      }
      const credential = await options.credentials.resolveCredential(input.group)
      check?.()
      operation.controller.signal.throwIfAborted()
      operation.userId = credential.userId
      if (input.expectedUserId !== undefined && input.expectedUserId !== credential.userId) {
        throw new Error('登录账号已变化，请重新运行视频生成')
      }
      if (!credential.models.includes(input.model)) {
        throw new Error(`当前分组「${input.group}」不提供模型「${input.model}」，请重新选择可用模型`)
      }
      const capability = resolveAiModelCapability(input.model)
      if (capability.kind !== 'video') throw new Error('当前模型不是可用的视频模型')
      await options.assets.prepareProject?.(credential.userId, input.projectId)
      check?.()
      await options.assets.assertWritable?.(credential.userId, input.projectId)
      check?.()
      const imageAssetIds = [
        ...(input.imageAssetId ? [input.imageAssetId] : []),
        ...(input.imageAssetIds ?? []),
      ]
      const videoAssetIds = input.videoAssetIds ?? []
      const audioAssetIds = input.audioAssetIds ?? []
      let image: string | undefined
      if (capability.provider === 'grok-video' && imageAssetIds[0] !== undefined) {
        if (!ASSET_ID_PATTERN.test(imageAssetIds[0])) throw new Error('视频参考图片资产标识格式错误')
        image = input.projectId
          ? await options.assets.readImageDataUri(credential.userId, imageAssetIds[0], input.projectId)
          : await options.assets.readImageDataUri(credential.userId, imageAssetIds[0])
      }
      const body = buildVideoGenerationRequest({
        model: input.model, prompt: input.prompt, seconds: input.seconds,
        ...(image ? { image } : {}),
        ...(input.width !== undefined ? { width: input.width, height: input.height } : {}),
        ...(input.mode ? { mode: input.mode } : {}),
        ...(input.resolution ? { resolution: input.resolution } : {}),
        ...(input.aspectRatio ? { aspectRatio: input.aspectRatio } : {}),
        ...(input.promptOptimization !== undefined ? { promptOptimization: input.promptOptimization } : {}),
        imageCount: imageAssetIds.length,
        videoCount: videoAssetIds.length,
        audioCount: audioAssetIds.length,
      })
      const mediaParts = capability.provider === 'minimax-h3'
        ? await readMiniMaxMedia(credential.userId, input.projectId, {
          images: imageAssetIds,
          videos: videoAssetIds,
          audios: audioAssetIds,
        }, check)
        : []
      const requestBody: BodyInit = mediaParts.length > 0 ? miniMaxMultipart(body, mediaParts) : JSON.stringify(body)
      // 表单里另有几行字段和分隔，跟动辄几 MB 的素材比可以不计。
      const requestBytes = typeof requestBody === 'string'
        ? Buffer.byteLength(requestBody)
        : mediaParts.reduce((total, part) => total + part.bytes.byteLength, 0)
      if (operation.controller.signal.aborted) throw operation.controller.signal.reason
      check?.()
      reservationId = await options.tasks.reserve(credential.userId)
      if (operation.controller.signal.aborted) throw operation.controller.signal.reason
      // Written before the POST so that any way of losing the reply, the app
      // being killed included, still leaves "sent, outcome unknown" behind for
      // resumeRequest. A failed write does not hold the request up (it costs
      // the clip nothing), but it must not cost the warning either: the page
      // is told to keep the record itself, and the write is tried once more if
      // the outcome does turn out unclear. A record left by an earlier unclear
      // attempt under the same id stays even if this one never gets through:
      // that attempt may still have been paid for.
      check?.()
      if (preflightOwner !== undefined && !await options.tasks.findUnconfirmed(preflightOwner, requestId)) {
        throw new Error('视频任务记录已变化，请先核对后再提交。')
      }
      const earlierUnclear = preflightOwner !== undefined ? false : await options.tasks.markUnconfirmed(credential.userId, requestId).catch((error: unknown) => {
        if (options.captureVideoRoute) throw error
        unrecorded = true
        return true
      })
      preflightOwner = undefined
      const forgetSubmission = async () => {
        check?.()
        if (!earlierUnclear) await options.tasks.clearUnconfirmed(credential.userId, requestId).catch(() => undefined)
      }
      if (operation.controller.signal.aborted) {
        await forgetSubmission()
        throw operation.controller.signal.reason
      }
      check?.()
      operation.dispatched = true
      if (unrecorded) {
        try { progress?.onSubmissionUnrecorded?.() } catch { /* the page's copy is a fallback; it must not stop paid work */ }
      }
      reportRelayDispatch(progress, true)
      let submitted: { response: Response; payload?: Record<string, unknown>; intercepted?: boolean }
      try {
        const headers: Record<string, string> = {
          Accept: 'application/json',
          Authorization: `Bearer ${credential.apiKey}`,
          ...(typeof requestBody === 'string' ? { 'Content-Type': 'application/json' } : {}),
          ...(capability.provider === 'minimax-h3' ? { 'Idempotency-Key': requestId } : {}),
        }
        submitted = await fetchAndRead(new URL(AI_CHAT_ENDPOINTS.videos, baseUrl), {
          method: 'POST',
          headers,
          body: requestBody,
        }, operation.controller.signal, async (response, guard) => {
          if (isNetworkAuthenticationResponse(response.status)) {
            discardResponseBody(response.body)
            return { response, intercepted: true }
          }
          let text: string | undefined
          try {
            text = await readVideoResponseText(response, { signal: guard.signal }, options.afterTakeover && !response.ok)
            return { response, payload: parseVideoResponse(text) }
          } catch (error) {
            // Once headers arrive even a network read error is not proof the
            // POST was unsent. The strict queue keeps the hold on a bad body.
            if (operation.controller.signal.aborted) throw error
            return { response, intercepted: isNetworkAuthenticationResponse(response.status, response.headers.get('content-type'), text) }
          }
        }, false, requestBytes, { assertCurrent: check })
      } catch (error) {
        check?.()
        if (operation.controller.signal.aborted) throw error
        // 断网、解析不出地址、连不上、代理回绝：这一单根本没出去，没扣钱。照网络原因说，也不留「结果不明」
        // 那条记录，不然这一镜一直挂着「结果不明」、重开以后还这么说（深查 W-1）。
        const unsent = unsentRequestFailure(error)
        if (unsent) {
          operation.dispatched = false
          reportRelayDispatch(progress, false)
          await forgetSubmission()
          throw new Error(networkFailureMessages[unsent])
        }
        throw await unclearSubmission(isNetworkAuthenticationFailure(error))
      }
      check?.()
      const { response } = submitted
      // 只有代理明确回了 407 才能放开这一单。登录网页和跳转都可能出现在服务端收单以后。
      if (response.status === proxyAuthRequiredStatus) {
        operation.dispatched = false
        reportRelayDispatch(progress, false)
        await forgetSubmission()
        throw new Error(networkAuthenticationMessage)
      }
      // 提交这一下就是扣费那一下；画布跑完按这个号到用量记录里对实扣（画布完善第 2b 条第 3 步）。
      reportRelayAnswer(progress, response.headers)
      if (submitted.intercepted) throw await unclearSubmission(true)
      const payload = submitted.payload
      // A timeout, conflicting receipt or unfamiliar response cannot authorize
      // another purchase. Only a definite rejection clears the strict hold.
      if (options.afterTakeover && !response.ok && !isDefiniteVideoRejection(response.status, payload)) {
        throw await unclearSubmission()
      }
      if (!payload) {
        if (!response.ok && response.status < 500) {
          await forgetSubmission()
          throw videoRequestFailure(response.status, payload, response.headers.get('retry-after'))
        }
        throw await unclearSubmission()
      }
      if (!response.ok) {
        if (response.status >= 500) throw await unclearSubmission()
        await forgetSubmission()
        throw videoRequestFailure(response.status, payload, response.headers.get('retry-after'), capability.provider)
      }
      let taskId: string
      try {
        taskId = requiredTaskId(payload.id)
      } catch {
        throw await unclearSubmission()
      }
      // A prompt too odd to record must not sink a task the server already
      // accepted; the clip then simply lands without one.
      let recordedPrompt: string | undefined
      try {
        recordedPrompt = normalizeAiVideoTaskPrompt(body.prompt)
      } catch {
        recordedPrompt = undefined
      }
      const task: StoredAiVideoTask = {
        version: AI_VIDEO_TASK_VERSION,
        userId: credential.userId,
        taskId,
        group: requiredIdentifier(input.group, '视频分组', 128),
        model: body.model,
        requestId,
        createdAt: now().toISOString(),
        ...(input.projectId ? { projectId: input.projectId } : {}),
        ...(input.runId ? { runId: input.runId } : {}),
        ...(input.nodeId ? { nodeId: input.nodeId } : {}),
        ...(input.attemptId ? { attemptId: input.attemptId } : {}),
        ...(input.graphRevision ? { graphRevision: input.graphRevision } : {}),
        ...(recordedPrompt ? { prompt: recordedPrompt } : {}),
      }
      check?.()
      try {
        await options.tasks.commitReservation(reservationId, task)
        reservationId = undefined
      } catch {
        // 服务端已经收下、扣了钱，只是本机这条记录没写进去（磁盘满、文件被杀毒软件占着）。以前就此报错放弃，
        // 片段明明还在生成也不去取（0.2.27 复查 C4-26）。照常查进度、下载；只有等不下去时才要靠这条记录，
        // 到那时再写一次（recordedLate），还写不进去才照实说记录丢了。预留不放：这一单还占着一个位置。
        recordMissing = true
      }
      check?.()
      operation.taskId = task.taskId
      submittedTask = task
      await progress?.onStage('processing')
      waiting = finishOnce(task, () => pollAndDownload(task, credential.apiKey, operation.controller.signal, check, progress))
      return await raceAbort(waiting, operation.controller.signal)
    } catch (error) {
      check?.()
      if (preflightOwner !== undefined) {
        await options.tasks.clearUnconfirmed(preflightOwner, requestId).catch(() => undefined)
      }
      if (operation.controller.signal.aborted) {
        if (operation.taskId) {
          if (options.finishDispatchedAfterStop && operation.finishAfterStop && submittedTask) finishAfterStop(submittedTask, waiting, check)
          if (recordMissing && submittedTask && !await recordedLate(submittedTask)) throw videoTaskRecordLostError(submittedTask.taskId, error)
          throw new Error('已停止等待；服务端可能仍在生成视频，下次启动时将继续查询')
        }
        if (operation.dispatched) throw await unclearSubmission()
        throw new Error('已取消视频请求')
      }
      // 这两句跟客户说好了下次启动接着取回，记录没写进去就兑现不了。
      const promisesNextLaunch = error instanceof VideoPollStopped
        || (error instanceof Error && error.message === aiVideoDiskFullMessage)
      if (recordMissing && submittedTask && promisesNextLaunch && !await recordedLate(submittedTask)) {
        throw videoTaskRecordLostError(submittedTask.taskId, error)
      }
      throw error
    } finally {
      if (reservationId && operation.userId) {
        await options.tasks.releaseReservation(operation.userId, reservationId).catch(() => undefined)
      }
      if (active.get(key) === operation) active.delete(key)
      if (operation.dispatched) settled()
    }
  }

  // 停下的只是那个窗口的等待，这一单已经付过钱：另起一份按账号记的等待（跟 resumeUser 同一个键，开机续查不会再查
  // 一遍），等完存进付钱那个账号的本项目素材库，画布素材库跟着刷新。不再回报给原来那个节点。换账号、退出时
  // cancelUser、cancelAll 照样把它停下，任务记录留着，下次登录接着取回。
  function finishAfterStop(
    task: StoredAiVideoTask, stopped: Promise<GeneratedAiVideoAsset> | undefined, check: (() => void) | undefined,
  ): void {
    const key = requestKey(-task.userId, task.taskId)
    if (active.has(key)) return
    const operation: ActiveVideoRequest = {
      senderId: -task.userId, requestId: task.taskId, userId: task.userId, taskId: task.taskId,
      controller: new AbortController(), dispatched: true,
    }
    active.set(key, operation)
    const settled = observeAiOperation(options.onRequestStarted)
    void track((async () => {
      let outcome: AiVideoAfterStopOutcome
      try {
        // The stopped wait has to let go of the task first, or finishOnce
        // would hand back its rejection; if it got the clip just before the
        // stop, that clip is the answer and nothing is fetched twice.
        const fetched = await stopped?.catch(() => undefined)
        check?.()
        const asset = fetched ?? await raceAbort(finishOnce(task, () => finishExisting(task, operation.controller.signal, check)), operation.controller.signal)
        check?.()
        outcome = { taskId: task.taskId, assetId: asset.assetId }
      } catch (error) {
        outcome = { taskId: task.taskId, error: safeUpstreamMessage(error instanceof Error ? error.message : String(error)) }
      } finally {
        if (active.get(key) === operation) active.delete(key)
        settled()
      }
      try { options.onFinishedAfterStop?.(outcome) } catch { /* logging is best effort */ }
    })())
  }

  // 「停止」只停本机这边的等待，不去服务端取消：new-api 没有 /v1/videos/{id}/cancel 这条
  // 路由，默认线路和直连都回 404「Invalid URL」（服务端 2026-10-06 确认）。已提交的任务照常
  // 生成、照常扣费，本地任务记录留着，下次启动接着把视频取回来。
  function cancel(senderId: number, requestIdInput: string, expectedUserId?: number): AiVideoCancelResult {
    const requestId = requiredIdentifier(requestIdInput, '视频请求标识', 160)
    const operation = active.get(requestKey(senderId, requestId))
    if (!operation || operation.controller.signal.aborted || (expectedUserId !== undefined && !ownedBy(operation, expectedUserId))) {
      return { canceled: false, mayStillComplete: false }
    }
    operation.finishAfterStop = true
    operation.controller.abort(new Error('用户停止等待视频生成'))
    return { canceled: true, mayStillComplete: operation.dispatched }
  }

  function cancelMatching(predicate: (operation: ActiveVideoRequest) => boolean, finishAfterStop = false): number {
    let canceled = 0
    for (const operation of active.values()) {
      if (!predicate(operation) || operation.controller.signal.aborted) continue
      operation.finishAfterStop = finishAfterStop
      operation.controller.abort(new Error('已停止等待视频生成'))
      canceled += 1
    }
    return canceled
  }

  async function resumeUser(userId: number): Promise<GeneratedAiVideoAsset[]> {
    // Keep the original session even while listing, waiting for a slot or
    // completing a stopped request. The same account can log in again.
    const check = options.captureVideoRoute?.(userId)
    // 任务号不允许为空。清单读完前先登记这一批，换号或退出时不能漏掉仍在读盘的续查。
    const listingKey = requestKey(-userId, '')
    if (active.has(listingKey)) return []
    const listing: ActiveVideoRequest = {
      senderId: -userId, requestId: '', userId, controller: new AbortController(), dispatched: false,
    }
    active.set(listingKey, listing)
    let tasks: StoredAiVideoTask[]
    try {
      tasks = await raceAbort(options.tasks.list(userId), listing.controller.signal)
      if (listing.controller.signal.aborted) return []
      check?.()
    } catch (error) {
      if (listing.controller.signal.aborted) return []
      throw error
    } finally {
      active.delete(listingKey)
    }
    // 所有任务先登记到 active，排队中的任务也能随原账号一起取消。
    const queue = new BoundedOperationQueue({ maxActive: 2, maxQueued: tasks.length })
    const results = await Promise.allSettled(tasks.map(async (task) => {
      const key = requestKey(-userId, task.taskId)
      if (active.has(key)) throw new Error('视频任务正在恢复查询')
      const operation: ActiveVideoRequest = {
        senderId: -userId, requestId: task.taskId, userId, taskId: task.taskId,
        controller: new AbortController(), dispatched: true,
      }
      active.set(key, operation)
      const settled = observeAiOperation(options.onRequestStarted)
      try {
        return await raceAbort(finishOnce(task, () => finishExisting(task, operation.controller.signal, check, undefined, queue)), operation.controller.signal)
      } finally {
        if (active.get(key) === operation) active.delete(key)
        settled()
      }
    }))
    await queue.whenIdle()
    return results.flatMap((result) => result.status === 'fulfilled' ? [result.value] : [])
  }

  /**
   * 视频剪辑页重开以后，拿镜头上记着的请求号回来接那一段：还在出就等它出完，已经出完的直接给片段；
   * 交出去了却没拿到任务号的（回包丢了、服务端出错、提交到一半停了、软件被关掉）照「提交结果不明确」报错，
   * 页面照样提醒可能已经扣了钱，不能当它没发过；都没有（没交出去、服务端说失败了、记录太旧被挤掉）回 null，
   * 页面当这一镜还没生成。只查、只下载，永不重新提交：那一单的钱已经付过了。
   */
  async function resumeRequest(
    senderId: number,
    userId: number,
    requestIdInput: string,
    progress?: AiOperationProgressObserver,
  ): Promise<FinishedAiVideoAsset | null> {
    if (!Number.isSafeInteger(senderId) || senderId <= 0) throw new Error('视频窗口标识格式错误')
    if (!Number.isSafeInteger(userId) || userId <= 0) throw new Error('AI 视频账号标识格式错误')
    const requestId = requiredIdentifier(requestIdInput, '视频请求标识', 160)
    const key = requestKey(senderId, requestId)
    const check = options.captureVideoRoute?.(userId)
    const task = (await options.tasks.list(userId)).find((entry) => entry.requestId === requestId)
    check?.()
    if (!task) {
      const finished = await options.tasks.findFinished(userId, requestId)
      check?.()
      if (finished) return finished
      const unconfirmed = await options.tasks.findUnconfirmed(userId, requestId)
      check?.()
      if (unconfirmed) throw ambiguousVideoSubmission()
      return null
    }
    const operation: ActiveVideoRequest = {
      senderId, requestId, userId, taskId: task.taskId, controller: new AbortController(), dispatched: true,
    }
    active.set(key, operation)
    const settled = observeAiOperation(options.onRequestStarted)
    try {
      await progress?.onStage('processing')
      return await raceAbort(finishOnce(task, () => finishExisting(task, operation.controller.signal, check, progress)), operation.controller.signal)
    } catch (error) {
      if (operation.controller.signal.aborted) throw new Error('已停止等待；服务端可能仍在生成视频，下次启动时将继续查询')
      throw error
    } finally {
      if (active.get(key) === operation) active.delete(key)
      settled()
    }
  }

  async function resumeVideoTask(senderId: number, userId: number, taskIdInput: string, expectedProjectId?: string): Promise<GeneratedAiVideoAsset> {
    if (!Number.isSafeInteger(senderId) || senderId <= 0) throw new Error('视频窗口标识格式错误')
    if (!Number.isSafeInteger(userId) || userId <= 0) throw new Error('AI 视频账号标识格式错误')
    const taskId = requiredIdentifier(taskIdInput, '视频任务标识', 256)
    if (!TASK_ID_PATTERN.test(taskId)) throw new Error('视频任务标识格式错误')
    const check = options.captureVideoRoute?.(userId)
    const task = (await options.tasks.list(userId)).find((entry) => (
      entry.userId === userId && entry.taskId === taskId
    ))
    check?.()
    if (!task) throw new Error('当前账号没有可恢复的该视频任务')
    if (expectedProjectId !== undefined && task.projectId !== expectedProjectId) {
      throw new Error('该视频任务不属于当前画布项目')
    }
    const key = requestKey(-userId, taskId)
    if (active.has(key)) throw new Error('视频任务正在恢复查询')
    const operation: ActiveVideoRequest = {
      senderId,
      requestId: taskId,
      userId,
      taskId,
      controller: new AbortController(),
      dispatched: true,
    }
    active.set(key, operation)
    const settled = observeAiOperation(options.onRequestStarted)
    try {
      return await finishExisting(task, operation.controller.signal, check)
    } finally {
      if (active.get(key) === operation) active.delete(key)
      settled()
    }
  }

  const pendingWork = new Set<Promise<unknown>>()
  function track<T>(operation: Promise<T>): Promise<T> {
    pendingWork.add(operation)
    void operation.then(() => pendingWork.delete(operation), () => pendingWork.delete(operation))
    return operation
  }
  // 这个窗口里还没回的请求，按「窗口:请求」记。页面刷新以后同一个窗口拿原来的请求号回来接
  // （resumeRequest），接的就是这一份，哪怕它还在提交、服务端任务号还没拿到。
  const live = new Map<string, Promise<FinishedAiVideoAsset | null>>()
  function remember<T extends FinishedAiVideoAsset | null>(key: string, operation: Promise<T>): Promise<T> {
    if (live.has(key)) return operation
    live.set(key, operation)
    const settle = () => { if (live.get(key) === operation) live.delete(key) }
    void operation.then(settle, settle)
    return operation
  }
  return {
    generate: (senderId: number, input: AiVideoGenerationInput, progress?: AiVideoProgressObserver) => {
      const result = track(generate(senderId, input, progress))
      // generate 自己会拒掉同一个窗口里重复的请求号；那一次不能顶掉正在出的那一份。
      return typeof input.requestId === 'string' ? remember(requestKey(senderId, input.requestId.trim()), result) : result
    },
    resumeRequest: (...args: Parameters<typeof resumeRequest>) => {
      const [senderId, , requestId] = args
      const key = requestKey(senderId, typeof requestId === 'string' ? requestId.trim() : '')
      return live.get(key) ?? remember(key, track(resumeRequest(...args)))
    },
    cancel,
    /** finishDispatched：客户关画布、在关窗框里选停止时给 true，已付钱的那几单接着取回（见 finishAfterStop）；切换账号不给。 */
    cancelSender: (senderId: number, stop: { finishDispatched?: boolean } = {}) => cancelMatching((operation) => operation.senderId === senderId, stop.finishDispatched === true),
    cancelUser: (userId: number) => cancelMatching((operation) => ownedBy(operation, userId)),
    cancelAll: () => cancelMatching(() => true),
    /** 还有视频在出或在取回（闲时自动装更新要等它们做完）。 */
    hasActiveRequests: () => active.size > 0,
    resumeUser: (...args: Parameters<typeof resumeUser>) => track(resumeUser(...args)),
    resumeVideoTask: (...args: Parameters<typeof resumeVideoTask>) => track(resumeVideoTask(...args)),
    whenIdle: async () => { while (pendingWork.size) await Promise.allSettled([...pendingWork]) },
  }
}

export type AiVideoService = ReturnType<typeof createVideoQueue>
