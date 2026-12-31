import {
  AI_CHAT_ENDPOINTS,
  buildGeminiImageEditRequest,
  buildImageGenerationRequest,
  resolveAiModelCapability,
  type GeminiImageGenerationRequestBody,
  type ImageQuality,
  type ImageResolution,
} from './ai-chat-protocol'
import {
  BoundedOperationQueue,
  type BoundedOperationHandle,
} from './bounded-operation-queue'
import { AI_IMAGE_KEPT_IN_MEMORY_ERROR_CODE, AI_IMAGE_KEPT_UNSAVED_ERROR_CODE, describeAiAssetDownloadFailure, inspectAiImage, type AiAssetDownloadFailureDetail, type AiRemoteDownloadOptions } from './ai-asset-store'
import { imageEditMaskUnsupportedMessage } from './ai-image-model-catalog'
import { aiImageDownloadMessages } from './ai-image-download-messages'
import { discardResponseBody, readBoundedResponseBytes } from './bounded-response'
import type { ChatCredentialCoordinator } from './chat-credential-coordinator'
import type { AiChatStreamEvent } from './ipc-contract'
import type { AiOperationProgressObserver, AiOperationProgressStage } from './ai-operation-progress'
import { readRelayRequestId, reportRelayAnswer, reportRelayDispatch } from './relay-request-id'
import { observeAiOperation, type AiOperationStartedObserver } from './ai-operation-lifecycle'
import { isNetworkAuthenticationFailure, isNetworkAuthenticationResponse, networkAuthenticationMessage, networkFailureMessages, proxyAuthRequiredStatus } from './network-failure'
import { isMediaModerationRefusal } from './ai-media-moderation'
import { AiRequestQuotaError, resolveAiRequestQuota } from './ai-request-quota'
import { unsentRequestFailure } from './relay-line-fetch'

const DEFAULT_TIMEOUT_MS = 320_000
const DEFAULT_MAX_ACTIVE = 2
const DEFAULT_MAX_QUEUED = 64
const MAXIMUM_RESPONSE_BYTES = 96 * 1024 * 1024
const MAXIMUM_ERROR_MESSAGE = 300
const MAXIMUM_EDIT_SOURCE_BYTES = 64 * 1024 * 1024
const MAXIMUM_EDIT_SOURCE_IMAGES = 4
const ASSET_ID_PATTERN = /^[A-Za-z0-9_-]{43}$/
const AI_ASSET_DOWNLOAD_ERROR_CODE = 'AI_IMAGE_DOWNLOAD_FAILED'
// 没下下来的链接记多久、记几单，「重新下载」靠它们。链接多久失效由对方定，过了一天多半早就失效了；
// 一单只是一两条链接，记 32 单足够，再多丢最早的。只在内存里：链接带签名，不写盘、不交给页面。
const HELD_DOWNLOAD_TTL_MS = 24 * 60 * 60 * 1000
const MAXIMUM_HELD_DOWNLOADS = 32
// 「重新下载」时对方回这几个，链接就是没了：出图那一刻已经隔着 2、5、10、20 秒等过一轮，不会再是「图还没放好」。
// 带签名的对象存储链接过了期回的是 403（拒绝签名），不是 404：以前当网络问题留着按钮，怎么点都是 403（复查 C4-25）。
const EXPIRED_DOWNLOAD_STATUSES = new Set([403, 404, 410])
/** 停止以后才收到的图，钱已经扣了，存好后在素材栏里带着这个标签（#1394 第 6 条）。素材标签最多 32 字。 */
export const chargedAfterStopAssetTag = '已停止，但已扣费'

export interface GeneratedAiAsset {
  assetId: string
  localUrl: string
  mimeType: 'image/png' | 'image/jpeg' | 'image/webp'
  width?: number
  height?: number
  fileName: string
  revisedPrompt?: string
}

export interface AiImageAssetWriter {
  prepareProject?(userId: number, projectId?: string): Promise<void>
  /** 发请求前试写一次保存位置；写不进就在扣费之前停下（见 AiAssetStore.assertWritable）。 */
  assertWritable?(userId: number, projectId?: string): Promise<void>
  /** 1.0 画布只在内嵌图校验不通过时返回 null，继续收同包其余图片。写入失败仍须抛错。 */
  storeBase64(userId: number, value: string, metadata?: { revisedPrompt?: string; projectId?: string; prompt?: string }): Promise<GeneratedAiAsset | null>
  storeRemoteUrl(userId: number, url: string, metadata?: { revisedPrompt?: string; projectId?: string; prompt?: string }, downloadOptions?: AiRemoteDownloadOptions): Promise<GeneratedAiAsset>
  /** 1.0 由原单保留下载地址。同包其余图片仍要逐一接收，不能把没下完的算进成功列表。 */
  deferRemoteDownload?(url: string): void
  readOwned(userId: number, assetId: string, projectId?: string): Promise<{ asset: GeneratedAiAsset; bytes: Buffer }>
  /** 给刚存好的图追加一个标签，客户自己加的不动。只有画布那份实现。 */
  addTag?(userId: number, assetIds: readonly string[], tag: string, projectId?: string): Promise<void>
}

export interface AiImageGenerationInput {
  requestId: string
  group: string
  model: string
  prompt: string
  size?: string
  quality?: ImageQuality
  imageResolution?: ImageResolution
  expectedUserId?: number
  projectId?: string
}

/**
 * A masked edit (画布完善第 5 条). The relay's edits endpoint repaints the
 * transparent part of `mask` and needs it at exactly the source image's pixel
 * size, so the request takes one source and checks that size against the bytes
 * it is about to send.
 */
export interface AiImageEditMask {
  width: number
  height: number
  /** The PNG sent as `mask`; built only once the source has been checked. */
  png(signal: AbortSignal): Promise<Uint8Array>
}

export interface AiImageEditInput extends AiImageGenerationInput {
  sourceAssetIds: string[]
  expectedUserId?: number
  mask?: AiImageEditMask
}

export interface AiImageCancelResult {
  canceled: boolean
  mayStillComplete: boolean
}

/**
 * 图出了、钱扣了、照链接下载却没下来时进日志的那几项（11-25 客户改图那次，画布这条路只留了界面上那句话，
 * 查不出是 404 还是连不上）。只记链接的域名，不记整条链接：链接里带着签名。请求编号是中转用量记录里那一条，
 * 服务端拿它对得上是哪一笔、退哪一笔。
 */
export interface AiImageDownloadFailureLog extends AiAssetDownloadFailureDetail {
  requestId: string
  relayRequestId?: string
  reason: string
  /** 客户点「重新下载」那一次没下下来；出图当时那一次不带。 */
  manualRetry?: true
}

/** 下载失败的错误换成日志那一条；原因里万一带了链接，换成占位。不是下载失败返回 null。 */
export function buildImageDownloadFailureLog(
  error: unknown,
  requestId: string,
  relayRequestId: string | null,
): AiImageDownloadFailureLog | null {
  const detail = describeAiAssetDownloadFailure(error)
  if (!detail) return null
  const raw = error instanceof Error ? error.message : String(error)
  return {
    requestId,
    ...(relayRequestId ? { relayRequestId } : {}),
    ...detail,
    reason: raw.replace(/https?:\/\/\S+/gi, '[远程地址]').slice(0, 300),
  }
}

/** 出图扣过费、照链接没下下来时记着的那一单，「重新下载」照它再下一次。 */
interface HeldImageDownload {
  requestId: string
  userId: number
  projectId?: string
  /** 还没存下的链接，按回包里的次序；存下一张去掉一张。 */
  entries: Array<{ url: string; metadata?: AiImageStoreMetadata }>
  /** 这一单已经存下的图（出图当时存下的、上次重新下载存下的），全部下完时连同它们一起交回，那条回复显示整组。 */
  recovered: GeneratedAiAsset[]
  heldUntil: number
  /** 正在重新下载的那一次：连点两下共用它，不会同时下两遍。 */
  retrying?: Promise<GeneratedAiAsset[]>
  /** 点了停止以后接着收、没下下来的那一单：重新下载回来的图跟停了以后收完的一样打「已停止，但已扣费」。 */
  afterStop?: true
}

type AiImageStoreMetadata = { revisedPrompt?: string; projectId?: string; prompt?: string }

/**
 * 停止后还在收的那张图最后怎样了，进日志。downloadHeld：图生成了、钱扣了、照链接没下下来，链接记着能「重新下载」；
 * 只在客户自己点停止时带上点停止的那个页面和付钱的账号，换账号、关窗时不带，别的账号的页面永远听不到这一单（C4-28）。
 */
export type AiImageAfterStopOutcome =
  | { requestId: string; stored: number }
  | { requestId: string; error: string; downloadHeld?: { senderId: number; userId: number } }

/**
 * 停了以后没下下来、链接还记着的那一单（outcome.downloadHeld）要告诉哪个页面、告诉什么：对话页据此把那条回复换成
 * 「已生成但下载失败」并放「重新下载」（C4-28）。别的结局什么都不发。
 */
export function buildImageDownloadHeldNotice(outcome: AiImageAfterStopOutcome): { senderId: number; event: AiChatStreamEvent } | null {
  if (!('error' in outcome) || !outcome.downloadHeld) return null
  return { senderId: outcome.downloadHeld.senderId, event: { requestId: outcome.requestId, type: 'image-download-held' } }
}

interface ActiveImageRequest {
  senderId: number
  requestId: string
  handle: BoundedOperationHandle<GeneratedAiAsset[]>
  userId?: number
  // The account the caller submitted for. userId is only known once the
  // credential resolves, so a stop pressed while queued or preparing has to
  // be matched against this instead, or it is refused and the paid request
  // still goes out.
  expectedUserId?: number
  dispatched: boolean
  cancelReason?: 'user' | 'sender' | 'account' | 'application' | 'timeout' | 'shutdown'
  projectId?: string
  // Set when a stop lets an already paid request run on. The caller has been
  // released by then and its run already reads as stopped, so nothing about
  // this request may reach it again.
  detached?: boolean
  release: (reason: Error) => void
  // Settles once the queued work has finished, was dropped before it started,
  // or was handed off by a stop. whenIdle waits for exactly this.
  ownedWorkDone: Promise<void>
  onSettled: () => void
}

function ownedBy(operation: ActiveImageRequest, userId: number): boolean {
  const owner = operation.userId ?? operation.expectedUserId
  return owner !== undefined && owner === userId
}

function requestKey(senderId: number, requestId: string): string {
  return `${senderId}:${requestId}`
}

function requiredRequestId(value: string): string {
  const normalized = value.trim()
  if (!normalized || normalized.length > 160 || /[\x00-\x1F\x7F]/.test(normalized)) {
    throw new Error('生图请求标识格式错误')
  }
  return normalized
}

function requiredSourceAssetIds(value: readonly string[]): string[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAXIMUM_EDIT_SOURCE_IMAGES) {
    throw new Error(`图片编辑需要 1-${MAXIMUM_EDIT_SOURCE_IMAGES} 张参考图片`)
  }
  if (value.some((assetId) => typeof assetId !== 'string' || !ASSET_ID_PATTERN.test(assetId))) {
    throw new Error('图片编辑参考资产标识格式错误')
  }
  if (new Set(value).size !== value.length) throw new Error('图片编辑参考资产不能重复')
  return [...value]
}

function safeUpstreamMessage(value: unknown): string {
  if (typeof value !== 'string') return ''
  const redacted = value
    .replace(/\bBearer\s+\S+/gi, 'Bearer [REDACTED]')
    .replace(/\bsk-[a-z0-9._-]{8,}\b/gi, '[REDACTED]')
    .replace(/https?:\/\/\S+/gi, '[远程地址]')
    .replace(/[\x00-\x1F\x7F]/g, ' ')
    .trim()
  return redacted.slice(0, MAXIMUM_ERROR_MESSAGE)
}

// 参考图的文件太大（file size must be less than 20 MB 这类）。原话里也有 size，以前被下面那条说成「尺寸不支持」，
// 客户换了尺寸照样失败。只认带「文件」或字节单位的说法：尺寸不对的原话写的是 1024x1024 这类，不带 MB。
const referenceTooLargePattern = /\bfile\b[^.]{0,40}\b(?:size|large|limit)|\d+(?:\.\d+)?\s*(?:mb|kb|mib|kib|bytes)\b|payload too large|entity too large|文件[^。]{0,10}(?:过大|太大|超过)|图片[^。]{0,6}(?:过大|太大)/i

// Both the code and the text are evidence only. An unexpected reply can even
// quote one of our own prompts, so only locally authored messages reach the UI.
function imageRequestFailure(status: number, payload?: unknown, backend?: 'new-api' | 'sub2api'): Error {
  const error = payload && typeof payload === 'object'
    ? (payload as { error?: { message?: unknown }; message?: unknown })
    : {}
  const detail = safeUpstreamMessage(error.error?.message ?? error.message)
  const normalized = detail.toLowerCase()
  if (status >= 400 && status < 500 && isMediaModerationRefusal(payload, detail)) {
    return new Error('本次描述或参考图未通过安全审核，未生成图片。请调整描述或更换图片后重试。')
  }
  if (status === 400 && referenceTooLargePattern.test(detail)) {
    return new Error('参考图过大，服务端无法接收。请更换较小的图片或压缩后重试。')
  }
  if (status === 400 && normalized.includes('size')) {
    return new Error('当前模型不支持这个图片尺寸，请更换尺寸后重试')
  }
  if (status === 400 && normalized.includes('quality')) {
    return new Error('当前模型不支持这个画质档位，请更换画质后重试')
  }
  const quota = resolveAiRequestQuota(status, payload, backend)
  if (quota) return new AiRequestQuotaError(quota)
  if (status === 403 && /access to model|permission|forbidden|无权限/.test(normalized)) {
    return new Error('当前账号暂无该生图模型权限，请切换其他模型')
  }
  if (status === 429) return new Error('生图服务繁忙，请稍后重试')
  if (status >= 500) return new Error('生图服务暂时不可用，请稍后重试')
  return new Error('生图请求未被接受，请检查生成设置后重试')
}

/**
 * 图已经生成、扣过费，写不进作品库，但已经先暂存好了（深查 S-1，yoyo 2026-11-17 回「暂存改」）。之后登录时、
 * 软件开着时隔一阵会自动补存进作品库（ai-unsaved-image-stash.ts），所以要说清别重新生成：再点一次就是再扣一次钱。
 * 对话页认「请勿重新生成」原样上屏（renderer-v2 的 chatErrorMessage）。
 */
export const aiImageKeptUnsavedMessage = '图片已生成并已扣费，但未能存入作品库，已为您临时保存。请勿重新生成，释放部分空间后将自动存入作品库。'

/**
 * 同一种情形，但暂存文件夹也写不进、只留在内存里（11-18 复核 A02，总单 #61）：一退出就没了，上面那句没提这个，
 * 客户以为收好了就退出。补存照旧会自己再试，所以仍说「将自动存入作品库」。对话页认的「请勿重新生成」要留着。
 */
export const aiImageKeptInMemoryMessage = '图片已生成并已扣费，但本机暂时无法保存，已临时保存在星芒中，退出后将丢失。请勿重新生成，也请暂勿退出星芒，释放部分空间后将自动存入作品库。'

/**
 * 图已经下下来（或本来就在回包里）、往作品库写那一步没成时给客户的那句话。
 * 出图当时和「重新下载」时是同一套说法。
 */
function paidImageStoreFailure(error: unknown): Error {
  if ((error as { code?: unknown } | null)?.code === AI_IMAGE_KEPT_UNSAVED_ERROR_CODE) {
    return new Error(aiImageKeptUnsavedMessage, { cause: error })
  }
  if ((error as { code?: unknown } | null)?.code === AI_IMAGE_KEPT_IN_MEMORY_ERROR_CODE) {
    return new Error(aiImageKeptInMemoryMessage, { cause: error })
  }
  // 原因挂在 cause 上：界面只说这一句，运行日志（ipc.ts 记失败时连 cause 一起写）里要看得到是盘满、没权限还是被占用（深查 S-1）。
  return new Error('图片已生成但本地保存失败，本次可能已扣费，请勿立即重复提交；请先检查保存位置所在磁盘的可用空间', { cause: error })
}

function isKeptPaidImage(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code
  return code === AI_IMAGE_KEPT_UNSAVED_ERROR_CODE || code === AI_IMAGE_KEPT_IN_MEMORY_ERROR_CODE
}

function ambiguousImageSubmission(intercepted = false): Error {
  return new Error((intercepted ? networkAuthenticationMessage : '') + '生图提交结果不明确，服务端可能仍在生成图片，请勿立即重复提交')
}

function isAssetDownloadError(error: unknown): boolean {
  return Boolean(error && typeof error === 'object'
    && (error as { code?: unknown }).code === AI_ASSET_DOWNLOAD_ERROR_CODE)
}

function responseEntries(payload: unknown): Array<{
  url?: string
  b64Json?: string
  revisedPrompt?: string
}> {
  if (!payload || typeof payload !== 'object') {
    throw new Error('生图接口返回数据不完整')
  }
  const data = (payload as { data?: unknown }).data
  if (!Array.isArray(data)) return chatCompletionImageEntries(payload)
  const results = data.slice(0, 8).flatMap((value) => {
    if (!value || typeof value !== 'object') return []
    const entry = value as Record<string, unknown>
    const rawUrl = typeof entry.url === 'string' && entry.url.length <= 128 * 1024 * 1024 ? entry.url : undefined
    const dataUrl = rawUrl?.startsWith('data:image/') ? rawUrl : undefined
    const url = rawUrl && !dataUrl && rawUrl.length <= 8_192 ? rawUrl : undefined
    const b64Json = typeof entry.b64_json === 'string' && entry.b64_json.length <= 128 * 1024 * 1024
      ? entry.b64_json
      : dataUrl
    if (!url && !b64Json) return []
    const revisedPrompt = typeof entry.revised_prompt === 'string'
      ? entry.revised_prompt.slice(0, 40_000)
      : undefined
    return [{ url, b64Json, revisedPrompt }]
  })
  if (results.length === 0) throw new Error('生图接口没有返回图片')
  return results
}

const CHAT_IMAGE_MARKDOWN_PATTERN = /!\[[^\]\r\n]{0,128}\]\(data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/=\r\n]+)\)/gi

function chatCompletionImageEntries(payload: unknown): Array<{
  b64Json: string
}> {
  const choices = (payload as { choices?: unknown }).choices
  if (!Array.isArray(choices)) throw new Error('生图接口返回数据不完整')
  const results: Array<{ b64Json: string }> = []
  for (const value of choices.slice(0, 8)) {
    if (!value || typeof value !== 'object') continue
    const message = (value as { message?: unknown }).message
    if (!message || typeof message !== 'object') continue
    const content = (message as { content?: unknown }).content
    if (typeof content !== 'string') continue
    for (const match of content.matchAll(CHAT_IMAGE_MARKDOWN_PATTERN)) {
      const base64 = match[2].replace(/[\r\n]/g, '')
      const b64Json = `data:${match[1].toLowerCase()};base64,${base64}`
      if (b64Json.length <= 128 * 1024 * 1024) results.push({ b64Json })
      if (results.length >= 8) return results
    }
  }
  if (results.length === 0) throw new Error('生图接口没有返回图片')
  return results
}

export function createAiImageService(options: {
  baseUrl: string
  /** 这个站的账号后端。缺省按 new-api，Sub2API 计费复查那句余额不足不认（见 classifySub2apiBillingFailure）。 */
  backend?: 'new-api' | 'sub2api'
  credentials: Pick<ChatCredentialCoordinator, 'resolveCredential'>
  assets: AiImageAssetWriter
  fetchImpl?: typeof fetch
  timeoutMs?: number
  maxActive?: number
  maxQueued?: number
  onRequestStarted?: AiOperationStartedObserver
  /**
   * 画布那份打开：停止、关窗、换号时，已经发出去的请求不掐断，照样收完、存进付钱的那个账号并打上
   * 标签，钱扣了图不丢（#1394 第 6 条）。还没发出去的照旧取消，原来的总超时照旧算。
   * AI 对话页那份 2026-12-09 起也开（yoyo 同意「停了也收图」），收完的图只进作品库，不回填那条回复。
   */
  finishDispatchedAfterStop?: boolean
  onFinishedAfterStop?(outcome: AiImageAfterStopOutcome): void
  /** 扣过费的图照链接下载、重试完仍没下来时调一次，只用来记日志。 */
  onRemoteDownloadFailed?(entry: AiImageDownloadFailureLog): void
  /** 测试用：记着的链接到没到期按它算。 */
  now?: () => number
  /**
   * 走对话接口发的参考图（Gemini）发出去之前先缩一缩，交回要发的字节（生产里是 ai-chat-attachments.ts 的
   * prepareImageReference）。不给就原样发。改图接口那条路不经过它。
   */
  prepareReference?(bytes: Buffer): Buffer
}) {
  const baseUrl = new URL(options.baseUrl)
  if (baseUrl.protocol !== 'https:' || baseUrl.username || baseUrl.password) {
    throw new Error('生图服务地址必须使用 HTTPS')
  }
  const fetchImpl = options.fetchImpl ?? fetch
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const now = options.now ?? Date.now
  const active = new Map<string, ActiveImageRequest>()
  // Paid pictures whose link did not download, by request id. The request id
  // is the caller's own (the page's, or canvas-run:<attempt>), so the page
  // can ask for its picture again without ever seeing the signed link.
  const heldDownloads = new Map<string, HeldImageDownload>()
  // Requests whose queued work is still running for a caller. It outlives
  // `active`, which a stop empties before the aborted work has wound down.
  const ownedWork = new Set<ActiveImageRequest>()
  const queue = new BoundedOperationQueue({
    maxActive: options.maxActive ?? DEFAULT_MAX_ACTIVE,
    maxQueued: options.maxQueued ?? DEFAULT_MAX_QUEUED,
  })

  async function runImageOperation(
    senderId: number,
    input: AiImageGenerationInput,
    request: (
      credential: Awaited<ReturnType<ChatCredentialCoordinator['resolveCredential']>>,
      signal: AbortSignal,
      markDispatched: () => void,
    ) => Promise<Response>,
    progress?: AiOperationProgressObserver,
  ): Promise<GeneratedAiAsset[]> {
    if (!Number.isSafeInteger(senderId) || senderId <= 0) throw new Error('生图窗口标识格式错误')
    const requestId = requiredRequestId(input.requestId)
    const key = requestKey(senderId, requestId)
    if (active.has(key)) throw new Error('该生图请求正在处理中')
    const operation = {
      senderId, requestId, expectedUserId: input.expectedUserId, dispatched: false,
      ...(input.projectId ? { projectId: input.projectId } : {}),
    } as ActiveImageRequest
    const released = new Promise<never>((_resolve, reject) => { operation.release = reject })
    let finishWork!: () => void
    const workFinished = new Promise<void>((resolve) => { finishWork = resolve })
    operation.ownedWorkDone = Promise.race([workFinished, released.catch(() => undefined)])
    async function reportStage(stage: AiOperationProgressStage): Promise<void> {
      if (!operation.detached) await progress?.onStage(stage)
    }
    const handle = queue.enqueue(async (signal) => {
      const timeout = setTimeout(() => {
        operation.cancelReason = 'timeout'
        operation.handle.cancel(new Error('生图请求超时'))
      }, timeoutMs)
      try {
        const credential = await options.credentials.resolveCredential(input.group)
        signal.throwIfAborted()
        operation.userId = credential.userId
        if (input.expectedUserId !== undefined && credential.userId !== input.expectedUserId) {
          throw new Error('登录账号已变化，请重新运行图片生成')
        }
        if (!credential.models.includes(input.model)) {
          throw new Error(`当前分组「${input.group}」不提供模型「${input.model}」，请重新选择可用模型`)
        }
        await options.assets.prepareProject?.(credential.userId, input.projectId)
        await options.assets.assertWritable?.(credential.userId, input.projectId)
        if (signal.aborted) throw signal.reason
        let response: Response
        try {
          response = await request(credential, signal, () => {
            operation.dispatched = true
            reportRelayDispatch(progress, true)
          })
        } catch (error) {
          if (!signal.aborted && operation.dispatched) {
            // 断网、解析不出地址、连不上、代理回绝：请求根本没出去，没扣钱，照网络原因说，客户放心再点一次。
            // 说成「结果不明确，请勿重复提交」，客户会以为扣了钱还不敢重试（深查 W-1）。
            const unsent = unsentRequestFailure(error)
            if (unsent) {
              operation.dispatched = false
              reportRelayDispatch(progress, false)
              throw new Error(networkFailureMessages[unsent])
            }
            throw ambiguousImageSubmission(isNetworkAuthenticationFailure(error))
          }
          throw error
        }
        // 407 是代理在转交前拦下的。正文可能直接断流，不能等读完才撤回派发。
        if (response.status === proxyAuthRequiredStatus) {
          discardResponseBody(response.body)
          operation.dispatched = false
          reportRelayDispatch(progress, false)
          throw new Error(networkAuthenticationMessage)
        }
        // 画布跑完按这个号到用量记录里对实扣（画布完善第 2b 条第 3 步）。
        reportRelayAnswer(progress, response.headers)
        if (isNetworkAuthenticationResponse(response.status)) {
          discardResponseBody(response.body)
          throw ambiguousImageSubmission(true)
        }
        await reportStage('processing')
        await reportStage('downloading')
        let body: string | undefined
        let payload: unknown
        try {
          const bytes = await readBoundedResponseBytes(response, MAXIMUM_RESPONSE_BYTES, '生图', {
            oversizeMessage: '生图响应超过安全上限',
          })
          body = bytes.toString('utf8')
          payload = JSON.parse(body) as unknown
        } catch {
          if (signal.aborted) throw signal.reason
          if (isNetworkAuthenticationResponse(response.status, response.headers.get('content-type'), body)) throw ambiguousImageSubmission(true)
          if (!response.ok && response.status < 500) throw imageRequestFailure(response.status)
          throw ambiguousImageSubmission()
        }
        if (!response.ok) {
          if (response.status >= 500) throw ambiguousImageSubmission()
          throw imageRequestFailure(response.status, payload, options.backend)
        }
        let entries: ReturnType<typeof responseEntries>
        try {
          entries = responseEntries(payload)
        } catch {
          throw ambiguousImageSubmission()
        }
        // 到这里图已经生成、钱已经扣了。下载有资产库自己的超时，本地保存不出网，
        // 再让总超时打断只会报成「服务端可能仍在生成」，而用户照着重试就又扣一次。
        clearTimeout(timeout)
        const results: GeneratedAiAsset[] = []
        let hasDeferredDownload = false
        await reportStage('saving')
        function metadataFor(entry: (typeof entries)[number]): AiImageStoreMetadata | undefined {
          const metadata = {
            ...(entry.revisedPrompt ? { revisedPrompt: entry.revisedPrompt } : {}),
            ...(input.projectId ? { projectId: input.projectId } : {}),
            // What the user actually typed, not the provider's rewrite: it is
            // what they will search for months later.
            ...(input.prompt ? { prompt: input.prompt } : {}),
          }
          return Object.keys(metadata).length > 0 ? metadata : undefined
        }
        for (const [index, entry] of entries.entries()) {
          if (signal.aborted) throw signal.reason
          const storedMetadata = metadataFor(entry)
          try {
            const asset = entry.b64Json
              ? await options.assets.storeBase64(credential.userId, entry.b64Json, storedMetadata)
              : await options.assets.storeRemoteUrl(credential.userId, entry.url!, storedMetadata)
            if (asset !== null) results.push(asset)
          } catch (error) {
            if (signal.aborted) throw signal.reason
            if (entry.url && !entry.b64Json && options.assets.deferRemoteDownload) {
              options.assets.deferRemoteDownload(entry.url)
              hasDeferredDownload = true
              continue
            }
            if (!entry.b64Json && isAssetDownloadError(error)) {
              const logEntry = buildImageDownloadFailureLog(error, requestId, readRelayRequestId(response.headers))
              try { if (logEntry) options.onRemoteDownloadFailed?.(logEntry) } catch { /* logging is best effort */ }
              // 这张和回包里后面还没下的链接都记着，客户点「重新下载」时再下，不用再花一次钱。
              holdDownload({
                requestId,
                userId: credential.userId,
                ...(input.projectId ? { projectId: input.projectId } : {}),
                entries: entries.slice(index).flatMap((pending) => pending.url && !pending.b64Json
                  ? [{ url: pending.url, ...(metadataFor(pending) ? { metadata: metadataFor(pending) } : {}) }]
                  : []),
                recovered: [...results],
                heldUntil: now() + HELD_DOWNLOAD_TTL_MS,
              })
              throw new Error(aiImageDownloadMessages.failed, { cause: error })
            }
            throw paidImageStoreFailure(error)
          }
        }
        if (!results.length && !hasDeferredDownload) throw ambiguousImageSubmission()
        return results
      } finally {
        clearTimeout(timeout)
        finishWork()
      }
    })
    operation.handle = handle
    operation.onSettled = observeAiOperation(options.onRequestStarted)
    active.set(key, operation)
    ownedWork.add(operation)
    void operation.ownedWorkDone.then(() => ownedWork.delete(operation))
    try {
      return await Promise.race([handle.promise, released])
    } catch (error) {
      if (operation.cancelReason) {
        if (operation.cancelReason === 'timeout') {
          if (operation.dispatched) throw new Error('生图请求超时；服务端可能仍在生成图片，请勿立即重复提交')
          throw new Error('生图请求超时')
        }
        if (operation.dispatched) {
          throw new Error('已停止等待；服务端可能仍在生成图片，请勿立即重复提交')
        }
        throw new Error('已取消生图请求')
      }
      if (error instanceof Error && error.message === '操作队列已关闭') {
        throw new Error('已停止等待；服务端可能仍在生成图片，请勿立即重复提交')
      }
      throw error
    } finally {
      if (active.get(key) === operation) active.delete(key)
      // Dropped from the queue before it started: no work will ever finish.
      if (handle.state() === 'settled') finishWork()
      // A released request reports its usage once the server has answered.
      if (!operation.detached) operation.onSettled()
    }
  }

  async function generate(
    senderId: number,
    input: AiImageGenerationInput,
    progress?: AiOperationProgressObserver,
  ): Promise<GeneratedAiAsset[]> {
    const capability = resolveAiModelCapability(input.model)
    if (capability.kind !== 'image') throw new Error('当前模型不支持图片生成')
    const body = buildImageGenerationRequest(input)
    return runImageOperation(senderId, input, (credential, signal, markDispatched) => {
      markDispatched()
      const endpoint = capability.provider === 'gemini-image'
        ? AI_CHAT_ENDPOINTS.chatCompletions
        : AI_CHAT_ENDPOINTS.imageGenerations
      return fetchImpl(new URL(endpoint, baseUrl), {
        method: 'POST',
        headers: {
          Accept: 'application/json',
          Authorization: `Bearer ${credential.apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(body),
        redirect: 'error',
        signal,
      })
    }, progress)
  }

  async function edit(
    senderId: number,
    input: AiImageEditInput,
    progress?: AiOperationProgressObserver,
  ): Promise<GeneratedAiAsset[]> {
    const capability = resolveAiModelCapability(input.model)
    if (capability.kind !== 'image') {
      throw new Error('当前模型不支持图片编辑，请换用支持编辑的图像模型')
    }
    if (input.mask && !capability.supportsMask) {
      throw new Error(imageEditMaskUnsupportedMessage)
    }
    if (!capability.supportsEdits) {
      throw new Error('当前模型不支持图片编辑，请换用支持编辑的图像模型')
    }
    const fields = buildImageGenerationRequest(input)
    if ('messages' in fields) return editThroughChat(senderId, input, fields, progress)
    if (!('prompt' in fields) || !('n' in fields)) {
      throw new Error('当前模型不支持 Images API 图片编辑')
    }
    const sourceAssetIds = requiredSourceAssetIds(input.sourceAssetIds)
    const mask = input.mask
    if (mask && sourceAssetIds.length !== 1) throw new Error('局部修改只能用一张原图')
    return runImageOperation(senderId, input, async (credential, signal, markDispatched) => {
      const form = new FormData()
      let sourceBytes = 0
      for (const assetId of sourceAssetIds) {
        const source = input.projectId
          ? await options.assets.readOwned(credential.userId, assetId, input.projectId)
          : await options.assets.readOwned(credential.userId, assetId)
        sourceBytes += source.bytes.byteLength
        if (sourceBytes > MAXIMUM_EDIT_SOURCE_BYTES) throw new Error('图片编辑参考图总大小超过 64 MB 安全上限')
        if (signal.aborted) throw signal.reason
        if (mask) {
          // The size of the bytes going out, not the one recorded when the
          // asset was stored: the relay compares the mask with these.
          const inspected = inspectAiImage(source.bytes)
          if (inspected.width !== mask.width || inspected.height !== mask.height) {
            throw new Error('原图像素尺寸与蒙版不一致，请重新核对蒙版后运行')
          }
        }
        form.append('image', new File(
          [Uint8Array.from(source.bytes)],
          source.asset.fileName,
          { type: source.asset.mimeType },
        ))
      }
      if (mask) {
        const png = await mask.png(signal)
        if (signal.aborted) throw signal.reason
        form.append('mask', new File([Uint8Array.from(png)], 'mask.png', { type: 'image/png' }))
      }
      form.set('model', fields.model)
      form.set('prompt', fields.prompt)
      form.set('n', String(fields.n))
      if (fields.response_format) form.set('response_format', fields.response_format)
      if (fields.size) form.set('size', fields.size)
      if (fields.quality) form.set('quality', fields.quality)
      markDispatched()
      return fetchImpl(new URL(AI_CHAT_ENDPOINTS.imageEdits, baseUrl), {
        method: 'POST',
        headers: {
          Accept: 'application/json',
          Authorization: `Bearer ${credential.apiKey}`,
        },
        body: form,
        redirect: 'error',
        signal,
      })
    }, progress)
  }

  // Gemini: the relay's edits endpoint does not take it, so the references
  // ride along in the same chat request its pictures are drawn with. They are
  // read here, for the account the credential names, exactly like the
  // multipart path; the renderer only ever named them by id.
  async function editThroughChat(
    senderId: number,
    input: AiImageEditInput,
    fields: GeminiImageGenerationRequestBody,
    progress?: AiOperationProgressObserver,
  ): Promise<GeneratedAiAsset[]> {
    const sourceAssetIds = requiredSourceAssetIds(input.sourceAssetIds)
    if (input.mask) throw new Error(imageEditMaskUnsupportedMessage)
    return runImageOperation(senderId, input, async (credential, signal, markDispatched) => {
      const references: string[] = []
      let sourceBytes = 0
      for (const assetId of sourceAssetIds) {
        const source = input.projectId
          ? await options.assets.readOwned(credential.userId, assetId, input.projectId)
          : await options.assets.readOwned(credential.userId, assetId)
        sourceBytes += source.bytes.byteLength
        if (sourceBytes > MAXIMUM_EDIT_SOURCE_BYTES) throw new Error('图片编辑参考图总大小超过 64 MB 安全上限')
        if (signal.aborted) throw signal.reason
        const bytes = options.prepareReference ? options.prepareReference(source.bytes) : source.bytes
        // The type the bytes actually are, not the one on record: shrinking
        // may have turned a PNG into a JPEG.
        references.push(`data:${inspectAiImage(bytes).mimeType};base64,${bytes.toString('base64')}`)
      }
      const body = buildGeminiImageEditRequest(fields, references)
      if (signal.aborted) throw signal.reason
      markDispatched()
      return fetchImpl(new URL(AI_CHAT_ENDPOINTS.chatCompletions, baseUrl), {
        method: 'POST',
        headers: {
          Accept: 'application/json',
          Authorization: `Bearer ${credential.apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(body),
        redirect: 'error',
        signal,
      })
    }, progress)
  }

  function holdDownload(held: HeldImageDownload): void {
    heldDownloads.delete(held.requestId)
    while (heldDownloads.size >= MAXIMUM_HELD_DOWNLOADS) {
      const oldest = heldDownloads.keys().next().value
      if (oldest === undefined) break
      heldDownloads.delete(oldest)
    }
    heldDownloads.set(held.requestId, held)
  }

  // Drops a held download once it is past its day, so an expired link reads
  // the same as one this run of the app never held.
  function heldDownload(requestId: string): HeldImageDownload | undefined {
    const held = heldDownloads.get(requestId)
    if (held && held.heldUntil <= now() && !held.retrying) {
      heldDownloads.delete(requestId)
      return undefined
    }
    return held
  }

  /** 这一单的链接还记着没有：画布运行记录据此告诉页面，这个节点能不能「重新下载」。 */
  function hasHeldDownload(userId: number, requestIdInput: string, expectedProjectId?: string): boolean {
    let requestId: string
    try {
      requestId = requiredRequestId(requestIdInput)
    } catch {
      return false
    }
    const held = heldDownload(requestId)
    return Boolean(held && held.userId === userId && held.projectId === expectedProjectId && held.entries.length > 0)
  }

  /**
   * 客户点「重新下载」：照记着的链接再下一次，存进出图时那个账号、那个项目。不发生图请求，不扣费。
   * 对方说链接没了（403 签名过期、404、410）就不再记着；连不上、超时这类留着，还能再点。
   */
  async function retryDownload(userId: number, requestIdInput: string, expectedProjectId?: string): Promise<GeneratedAiAsset[]> {
    const requestId = requiredRequestId(requestIdInput)
    const held = heldDownload(requestId)
    if (!held || held.projectId !== expectedProjectId || held.entries.length === 0) {
      throw new Error(aiImageDownloadMessages.expired)
    }
    if (held.userId !== userId) throw new Error(aiImageDownloadMessages.accountChanged)
    held.retrying ??= downloadHeld(held).finally(() => { held.retrying = undefined })
    return held.retrying
  }

  // The picture is stored either way; only the label can be missing.
  async function tagChargedAfterStop(userId: number, assets: readonly GeneratedAiAsset[], projectId?: string): Promise<void> {
    if (assets.length === 0 || !options.assets.addTag) return
    try {
      await options.assets.addTag(userId, assets.map((asset) => asset.assetId), chargedAfterStopAssetTag, projectId)
    } catch {
      // Best effort, as above.
    }
  }

  async function downloadHeld(held: HeldImageDownload): Promise<GeneratedAiAsset[]> {
    while (held.entries.length > 0) {
      const [entry] = held.entries
      try {
        // 客户点的「重新下载」只要一次：出图那一轮已经隔着停顿再要过，现在还是 404 多半是链接过期了，
        // 再自动等 2、5、10、20 秒只是让客户对着转圈白等 37 秒，最后还是同一句「已过期」。没下成客户可以再点。
        held.recovered.push(await options.assets.storeRemoteUrl(held.userId, entry.url, entry.metadata, { retry: false }))
        held.entries.shift()
      } catch (error) {
        if (isAssetDownloadError(error)) {
          const logEntry = buildImageDownloadFailureLog(error, held.requestId, null)
          try { if (logEntry) options.onRemoteDownloadFailed?.({ ...logEntry, manualRetry: true }) } catch { /* logging is best effort */ }
          const status = describeAiAssetDownloadFailure(error)?.httpStatus
          if (status !== undefined && EXPIRED_DOWNLOAD_STATUSES.has(status)) {
            heldDownloads.delete(held.requestId)
            throw new Error(aiImageDownloadMessages.expired, { cause: error })
          }
          throw new Error(aiImageDownloadMessages.retryFailed, { cause: error })
        }
        // Downloaded but set aside by the store: it saves the picture itself
        // later, so there is nothing left to download.
        if (isKeptPaidImage(error)) held.entries.shift()
        throw paidImageStoreFailure(error)
      } finally {
        if (held.entries.length === 0) heldDownloads.delete(held.requestId)
      }
    }
    const recovered = [...held.recovered]
    if (held.afterStop) await tagChargedAfterStop(held.userId, recovered, held.projectId)
    return recovered
  }

  // The request is already out and paid for, so the stop only releases the
  // caller. The work runs on under its own timeout and stores the picture for
  // the account that paid (the credential was resolved before dispatch), and it
  // never reports to the caller again: after an account switch nothing of it
  // can reach the next account's canvas.
  function detach(
    operation: ActiveImageRequest,
    reason: NonNullable<ActiveImageRequest['cancelReason']>,
  ): AiImageCancelResult {
    operation.detached = true
    operation.cancelReason = reason
    operation.release(new Error('已停止等待'))
    void finishAfterStop(operation)
    return { canceled: true, mayStillComplete: true }
  }

  async function finishAfterStop(operation: ActiveImageRequest): Promise<void> {
    let outcome: AiImageAfterStopOutcome
    try {
      const assets = await operation.handle.promise
      if (operation.userId !== undefined) await tagChargedAfterStop(operation.userId, assets, operation.projectId)
      outcome = { requestId: operation.requestId, stored: assets.length }
    } catch (error) {
      const message = safeUpstreamMessage(error instanceof Error ? error.message : String(error))
      const held = heldDownload(operation.requestId)
      const kept = held !== undefined && held.userId === operation.userId && held.entries.length > 0 ? held : undefined
      if (kept) kept.afterStop = true
      outcome = {
        requestId: operation.requestId,
        error: message,
        ...(kept && operation.cancelReason === 'user' ? { downloadHeld: { senderId: operation.senderId, userId: kept.userId } } : {}),
      }
    }
    try { options.onFinishedAfterStop?.(outcome) } catch { /* logging is best effort */ }
    operation.onSettled()
  }

  function cancelOperation(
    operation: ActiveImageRequest,
    reason: NonNullable<ActiveImageRequest['cancelReason']>,
    message: string,
  ): AiImageCancelResult {
    if (operation.handle.state() === 'settled' || operation.detached) return { canceled: false, mayStillComplete: false }
    if (options.finishDispatchedAfterStop && operation.dispatched) return detach(operation, reason)
    operation.cancelReason = reason
    const result = operation.handle.cancel(new Error(message))
    if (!result.canceled) operation.cancelReason = undefined
    return { canceled: result.canceled, mayStillComplete: result.canceled && operation.dispatched }
  }

  function cancel(senderId: number, requestIdInput: string, expectedUserId?: number): AiImageCancelResult {
    const requestId = requiredRequestId(requestIdInput)
    const operation = active.get(requestKey(senderId, requestId))
    if (!operation || (expectedUserId !== undefined && !ownedBy(operation, expectedUserId))) {
      return { canceled: false, mayStillComplete: false }
    }
    return cancelOperation(operation, 'user', '用户停止生图')
  }

  function cancelSender(senderId: number): number {
    let canceled = 0
    for (const operation of active.values()) {
      if (operation.senderId !== senderId) continue
      if (cancelOperation(operation, 'sender', '窗口已关闭').canceled) canceled += 1
    }
    return canceled
  }

  function cancelUser(userId: number): number {
    let canceled = 0
    for (const operation of active.values()) {
      if (!ownedBy(operation, userId)) continue
      if (cancelOperation(operation, 'account', '账号已切换').canceled) canceled += 1
    }
    return canceled
  }

  function cancelAll(): number {
    let canceled = 0
    for (const operation of active.values()) {
      if (cancelOperation(operation, 'application', '应用正在退出').canceled) canceled += 1
    }
    return canceled
  }

  function shutdown(): number {
    for (const operation of active.values()) operation.cancelReason = 'shutdown'
    return queue.shutdown(new Error('操作队列已关闭'))
  }

  // A request finishing after a stop must not hold up an account switch: it
  // stores for the account that paid whichever account is signed in by then.
  async function whenOwnedWorkIdle(): Promise<void> {
    while (ownedWork.size > 0) await Promise.all([...ownedWork].map((operation) => operation.ownedWorkDone))
  }

  return {
    generate, edit, cancel, cancelSender, cancelUser, cancelAll, shutdown, retryDownload, hasHeldDownload,
    whenIdle: () => options.finishDispatchedAfterStop ? whenOwnedWorkIdle() : queue.whenIdle(),
    // 还有图没收完，含停止以后接着收的那几张（它们不在 active、ownedWork 里，只在队列里跑）：
    // 这时重启，已经扣了费的图就收不回来了（D10）。
    hasPendingWork: () => {
      const { active: running, queued } = queue.snapshot()
      return running + queued > 0
    },
  }
}

export type AiImageService = ReturnType<typeof createAiImageService>
