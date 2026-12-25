// 主窗口业务通道的处理器：视频剪辑页出视频片段、写分镜、存成片。
// 片段和成片都放进全局作品库，和对话里出的图片同一处。界面只拿编号、缩略图、宽高和时长；
// 文件路径不出主进程，打开、另存都由这边按编号找文件。
import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { BrowserWindow, dialog, type IpcMainInvokeEvent, type OpenDialogOptions, type WebContents } from 'electron'
import { assetThumbnailUrl } from '../../asset-thumbnail'
import { BoundedOperationQueue } from '../../bounded-operation-queue'
import { raceAbort } from '../../bounded-response'
import { CanvasGenerationAdmission } from '../../canvas-generation-admission'
import { AiAnswerCutOffError } from '../../ai-answer-cut-off'
import type { AiAudioAssetStore } from '../../ai-audio-asset-store'
import type { AiOperationProgressStage } from '../../ai-operation-progress'
import type { AiStoredVideoAsset, AiVideoAssetStore, AiVideoComposedWriteSession } from '../../ai-video-asset-store'
import type { AiVideoProgressObserver } from '../../ai-video-service'
import {
  ipcEventChannels,
  type AiAssetRangeReadResult,
  type AiVideoClip,
  type AiVideoProgressEvent,
  type VideoStudioAbortExportResult,
  type VideoStudioBeginExportResult,
  type VideoStudioMusic,
  type VideoStudioWriteExportChunkResult,
} from '../../ipc-contract'
import { videoStudioOffMessage } from '../../remote-features'
import { buildVideoStudioPlanMessages, parseVideoStudioPlanJson, videoStudioMusicUnreadableMessage, videoStudioPlanTooLongMessage } from '../../video-studio-plan'
import { parseVideoStudioProjectsScope, parseVideoStudioProjectsWrite } from '../../video-studio-project-store'
import { requiredString } from '../parsers/common'
import {
  parseAiAudioAssetId,
  parseAiAudioRangeReadInput,
  parseAiVideoAssetId,
  parseAiVideoGenerateInput,
  parseAiVideoRangeReadInput,
  parseVideoSaveName,
  parseVideoStudioExportBytes,
  parseVideoStudioExportSessionId,
  parseVideoStudioPlanInput,
  parseVideoStudioWriteExportChunkInput,
  type AiAssetRangeReadInput,
} from '../parsers/ai-video'
import type { IpcHandlerContext } from './context'

// 分镜要有点变化：同一句想法再写一次，或者第一次没按格式答、再问一次时，回答不该一模一样。
const planTemperature = 0.7
// 读片段、存成片一次搬一整段视频（最多 512 MB）。页面本来就一段一段读、拼完才存一次，主进程这边再按窗口排成
// 一队、一次只搬一段：页面出错或被投毒时连发，也撑不爆主进程内存。排队的再多就直接拒，正常用碰不到。
const maximumQueuedClipTransfers = 12
// 主进程没记下那一单时，页面替它记的那一笔几时落盘（见 createAiVideoProgressForwarder）。页面收到消息到写进
// localStorage 只要几毫秒，留够余量，又远短于 Chromium 自己攒着不落盘的那几秒。
const unrecordedFlushDelayMs = 500

// 写进作品库失败（磁盘满、没权限）时音频库那句原话照说；别的（格式不认、太大、读的时候文件变了）对客户来说
// 都是「这首歌用不了」，换成页面上同一句。
const musicStorageFailure = '作品未能存入保存位置'

/** 单个窗口允许同时开启的流式导出会话上限，防止页面异常/投毒无限占用临时文件句柄。 */
export const maximumActiveExportSessionsPerSender = 2
// 分片流读单片 ≤ 4 MB，按窗口限制并发 8 路（峰值 ≤ 32 MB），兼顾多片段按需拉片吞吐与内存防洪。
const maximumConcurrentRangeReadsPerSender = 8
const maximumQueuedRangeReadsPerSender = 64

/** 6 条流式媒体读写 IPC 通道名（供底座 D 统一登记进 ipc-contract / preload / ipc-channel-policy 并注册）。 */
export const aiVideoStreamingChannels = {
  readClipRange: 'video:read-clip-range',
  readMusicRange: 'video-studio:read-music-range',
  beginExport: 'video-studio:begin-export',
  writeExportChunk: 'video-studio:write-export-chunk',
  finishExport: 'video-studio:finish-export',
  abortExport: 'video-studio:abort-export',
} as const

export type AiVideoStreamingChannel = (typeof aiVideoStreamingChannels)[keyof typeof aiVideoStreamingChannels]

export type {
  AiAssetRangeReadResult,
  VideoStudioAbortExportResult,
  VideoStudioBeginExportResult,
  VideoStudioWriteExportChunkResult,
}

export type AiVideoStreamingVideoStore = Pick<AiVideoAssetStore, 'readOwnedRange' | 'beginComposedWrite'>
export type AiVideoStreamingAudioStore = Pick<AiAudioAssetStore, 'readOwnedRange'>

export interface AiVideoStreamingHandlerDeps {
  currentUserId: () => number
  videoAssets: () => AiVideoStreamingVideoStore
  videoStoreOf: (userId: number, assetId: string) => Promise<Pick<AiVideoAssetStore, 'readOwnedRange'>>
  audioAssets: () => AiVideoStreamingAudioStore
  observeSender?: (sender: WebContents) => void
  onExportFinished?: (clip: AiVideoClip) => void
  randomSessionId?: () => string
}

export interface AiVideoStreamingHandlerSet {
  readClipRange: (event: Pick<IpcMainInvokeEvent, 'sender'>, input: unknown) => Promise<AiAssetRangeReadResult>
  readMusicRange: (event: Pick<IpcMainInvokeEvent, 'sender'>, input: unknown) => Promise<AiAssetRangeReadResult>
  beginExport: (event: Pick<IpcMainInvokeEvent, 'sender'>) => Promise<VideoStudioBeginExportResult>
  writeExportChunk: (event: Pick<IpcMainInvokeEvent, 'sender'>, input: unknown) => Promise<VideoStudioWriteExportChunkResult>
  finishExport: (event: Pick<IpcMainInvokeEvent, 'sender'>, sessionId: unknown) => Promise<AiVideoClip>
  abortExport: (event: Pick<IpcMainInvokeEvent, 'sender'>, sessionId: unknown) => Promise<VideoStudioAbortExportResult>
  cleanupSender: (senderId: number) => Promise<void>
  activeSessionCount: (senderId?: number) => number
}

export type AiVideoStreamingRegistrar = (
  channel: AiVideoStreamingChannel,
  handler: (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown,
) => void

interface ActiveExportSession {
  sessionId: string
  senderId: number
  userId: number
  session: AiVideoComposedWriteSession
}

function selectClosedRange(
  parsed: AiAssetRangeReadInput,
  totalBytes: number,
  label: string,
): { start: number; end: number } | null {
  if (parsed.start === undefined || parsed.end === undefined) return null
  if (parsed.start >= totalBytes || parsed.end > totalBytes) {
    throw new Error(`读取${label}失败，请重试`)
  }
  return { start: parsed.start, end: parsed.end - 1 }
}

function currentUserIdOrNull(currentUserId: () => number): number | null {
  try {
    return currentUserId()
  } catch {
    return null
  }
}

/**
 * 构造 6 条受控流式媒体 IPC 处理器：
 * - 每片流读进入与落盘前均二次复核 currentUserId()，换号立即拦截；
 * - 单窗口限制最多 2 个并发活跃导出会话（含并发创建占位计数），跨窗口 sessionId 严格隔离；
 * - 发送者销毁或中途换号/登出自动 abort() 关联导出会话并清理临时文件。
 */
export function createAiVideoStreamingHandlers(deps: AiVideoStreamingHandlerDeps): AiVideoStreamingHandlerSet {
  const sessions = new Map<string, ActiveExportSession>()
  const pendingBegins = new Map<number, number>()
  const rangeQueues = new Map<number, BoundedOperationQueue>()
  const observedSenders = new WeakSet<WebContents>()
  const nextSessionId = deps.randomSessionId ?? randomUUID

  const cleanupSender = async (senderId: number): Promise<void> => {
    rangeQueues.get(senderId)?.shutdown()
    rangeQueues.delete(senderId)
    const owned: ActiveExportSession[] = []
    for (const [sessionId, entry] of sessions) {
      if (entry.senderId === senderId) {
        sessions.delete(sessionId)
        owned.push(entry)
      }
    }
    await Promise.all(owned.map((entry) => entry.session.abort().catch(() => undefined)))
  }

  const observeSender = (sender: WebContents): void => {
    deps.observeSender?.(sender)
    if (observedSenders.has(sender)) return
    observedSenders.add(sender)
    sender.once('destroyed', () => {
      void cleanupSender(sender.id)
    })
    // A reload (the crash recovery in main.ts, or the person's own) keeps the
    // same WebContents but replaces the page that was feeding these sessions,
    // so nothing will ever finish or abort them. Without this they stay
    // counted against maximumActiveExportSessionsPerSender with their temp
    // files on disk, and two leaks lock the window out of exporting until the
    // app restarts. did-navigate fires only once a new main-frame document has
    // committed (same as the canvas window's abortLocalExportsForSender), so a
    // same-document route change never cuts off a running export. Only the
    // export writes are cleared here: the paid generation jobs tracked in
    // registerAiVideoHandlers stay alive across a reload on purpose, the new
    // page picks them back up.
    sender.on('did-navigate', () => {
      void cleanupSender(sender.id)
    })
    sender.on('render-process-gone', () => {
      void cleanupSender(sender.id)
    })
  }

  const runRangeRead = <T>(sender: WebContents, operation: () => Promise<T>): Promise<T> => {
    observeSender(sender)
    let queue = rangeQueues.get(sender.id)
    if (!queue) {
      queue = new BoundedOperationQueue({
        maxActive: maximumConcurrentRangeReadsPerSender,
        maxQueued: maximumQueuedRangeReadsPerSender,
      })
      rangeQueues.set(sender.id, queue)
    }
    return queue.enqueue(operation).promise
  }

  const activeCountForSender = (senderId: number): number => {
    let count = pendingBegins.get(senderId) ?? 0
    for (const entry of sessions.values()) {
      if (entry.senderId === senderId) count += 1
    }
    return count
  }

  const getOwnedSession = (senderId: number, sessionId: string): ActiveExportSession => {
    const entry = sessions.get(sessionId)
    if (!entry || entry.senderId !== senderId) throw new Error('本次合成已结束，请重新合成')
    return entry
  }

  const readClipRange: AiVideoStreamingHandlerSet['readClipRange'] = async (event, input) => {
    const parsed = parseAiVideoRangeReadInput(input)
    deps.videoAssets()
    const expectedUserId = deps.currentUserId()
    return runRangeRead(event.sender, async () => {
      const userId = deps.currentUserId()
      if (userId !== expectedUserId) throw new Error('账号已切换，请重新读取视频')
      const store = await deps.videoStoreOf(userId, parsed.assetId)
      if (deps.currentUserId() !== expectedUserId) throw new Error('账号已切换，请重新读取视频')
      const result = await store.readOwnedRange(expectedUserId, parsed.assetId, (totalBytes) => selectClosedRange(parsed, totalBytes, '视频'))
      return { totalBytes: result.totalBytes, mimeType: result.asset.mimeType, bytes: result.bytes }
    })
  }

  const readMusicRange: AiVideoStreamingHandlerSet['readMusicRange'] = async (event, input) => {
    const parsed = parseAiAudioRangeReadInput(input)
    const store = deps.audioAssets()
    const expectedUserId = deps.currentUserId()
    return runRangeRead(event.sender, async () => {
      const userId = deps.currentUserId()
      if (userId !== expectedUserId) throw new Error('账号已切换，请重新读取音频')
      const result = await store.readOwnedRange(expectedUserId, parsed.assetId, (totalBytes) => selectClosedRange(parsed, totalBytes, '音频'))
      return { totalBytes: result.totalBytes, mimeType: result.asset.mimeType, bytes: result.bytes }
    })
  }

  const beginExport: AiVideoStreamingHandlerSet['beginExport'] = async (event) => {
    const store = deps.videoAssets()
    const userId = deps.currentUserId()
    observeSender(event.sender)
    if (activeCountForSender(event.sender.id) >= maximumActiveExportSessionsPerSender) {
      throw new Error('同时进行的视频导出任务过多，请等待完成后重试')
    }
    pendingBegins.set(event.sender.id, (pendingBegins.get(event.sender.id) ?? 0) + 1)
    let session: AiVideoComposedWriteSession
    try {
      session = await store.beginComposedWrite(userId)
    } finally {
      const remaining = (pendingBegins.get(event.sender.id) ?? 1) - 1
      if (remaining <= 0) pendingBegins.delete(event.sender.id)
      else pendingBegins.set(event.sender.id, remaining)
    }
    if (event.sender.isDestroyed() || currentUserIdOrNull(deps.currentUserId) !== userId) {
      await session.abort().catch(() => undefined)
      throw new Error('账号已切换或窗口已关闭，请重新导出视频')
    }
    const sessionId = nextSessionId()
    sessions.set(sessionId, { sessionId, senderId: event.sender.id, userId, session })
    return {
      sessionId,
      maximumBytes: session.maximumBytes,
      maximumChunkBytes: session.maximumChunkBytes,
    }
  }

  const writeExportChunk: AiVideoStreamingHandlerSet['writeExportChunk'] = async (event, input) => {
    const parsed = parseVideoStudioWriteExportChunkInput(input)
    const active = getOwnedSession(event.sender.id, parsed.sessionId)
    if (currentUserIdOrNull(deps.currentUserId) !== active.userId) {
      sessions.delete(parsed.sessionId)
      await active.session.abort().catch(() => undefined)
      throw new Error('账号已切换，请重新导出视频')
    }
    try {
      return await active.session.writeChunk(parsed.position, parsed.bytes)
    } catch (error) {
      sessions.delete(parsed.sessionId)
      await active.session.abort().catch(() => undefined)
      throw error
    }
  }

  const finishExport: AiVideoStreamingHandlerSet['finishExport'] = async (event, sessionId) => {
    const id = parseVideoStudioExportSessionId(sessionId)
    const active = getOwnedSession(event.sender.id, id)
    sessions.delete(id)
    if (currentUserIdOrNull(deps.currentUserId) !== active.userId) {
      await active.session.abort().catch(() => undefined)
      throw new Error('账号已切换，请重新导出视频')
    }
    const asset = await active.session.finish()
    const clip = toAiVideoClip(asset)
    try {
      deps.onExportFinished?.(clip)
    } catch {
      // 通知失败不得中断已原子落盘的成片结果。
    }
    return clip
  }

  const abortExport: AiVideoStreamingHandlerSet['abortExport'] = async (event, sessionId) => {
    const id = parseVideoStudioExportSessionId(sessionId)
    const active = sessions.get(id)
    if (!active || active.senderId !== event.sender.id) return { aborted: false }
    sessions.delete(id)
    await active.session.abort()
    return { aborted: true }
  }

  return {
    readClipRange,
    readMusicRange,
    beginExport,
    writeExportChunk,
    finishExport,
    abortExport,
    cleanupSender,
    activeSessionCount(senderId?: number) {
      if (senderId === undefined) return sessions.size
      let count = 0
      for (const entry of sessions.values()) {
        if (entry.senderId === senderId) count += 1
      }
      return count
    },
  }
}

/** 将 6 条流式媒体处理器批量挂载到信任注册器（底座 D 扩展 ipc-contract 后直接调用即可）。 */
export function registerAiVideoStreamingHandlers(
  register: AiVideoStreamingRegistrar,
  deps: AiVideoStreamingHandlerDeps,
): AiVideoStreamingHandlerSet {
  const streaming = createAiVideoStreamingHandlers(deps)
  register(aiVideoStreamingChannels.readClipRange, (event, input) => streaming.readClipRange(event, input))
  register(aiVideoStreamingChannels.readMusicRange, (event, input) => streaming.readMusicRange(event, input))
  register(aiVideoStreamingChannels.beginExport, (event) => streaming.beginExport(event))
  register(aiVideoStreamingChannels.writeExportChunk, (event, input) => streaming.writeExportChunk(event, input))
  register(aiVideoStreamingChannels.finishExport, (event, sessionId) => streaming.finishExport(event, sessionId))
  register(aiVideoStreamingChannels.abortExport, (event, sessionId) => streaming.abortExport(event, sessionId))
  return streaming
}

/** 页面上显示的歌名：文件名去掉扩展名，控制字符和连着的空白并成一个空格，太长截断。 */
export function videoStudioMusicName(filePath: string): string {
  const base = cleanMusicName(path.basename(filePath))
  const stem = base.includes('.') ? cleanMusicName(base.slice(0, base.lastIndexOf('.'))) : base
  return stem || base
}

function cleanMusicName(text: string): string {
  return text.replace(/[\x00-\x1F\x7F\s]+/g, ' ').trim().slice(0, 80).trim()
}

export function toAiVideoClip(asset: Pick<AiStoredVideoAsset, 'assetId' | 'width' | 'height' | 'durationSeconds'>): AiVideoClip {
  return {
    assetId: asset.assetId,
    thumbnailUrl: assetThumbnailUrl(asset.assetId, 'video'),
    ...(asset.width ? { width: asset.width } : {}),
    ...(asset.height ? { height: asset.height } : {}),
    ...(asset.durationSeconds ? { durationSeconds: asset.durationSeconds } : {}),
  }
}

/**
 * 视频剪辑页先把这一镜的请求号写进 localStorage，再发 video:generate。Chromium 写 localStorage 会攒几秒才落盘，
 * 这几秒里强退、断电或蓝屏，重开后这一镜就找不回已经付了钱的那一单，显示「还没生成」（0.2.24 深查 KR-4）。
 * 交给服务端之前先让这个窗口的网页存储落盘。只是尽力：拿不到会话（窗口刚关）也照旧提交，和以前一样。
 */
export function flushPageStorage(sender: WebContents): void {
  try {
    sender.session.flushStorageData()
  } catch {
    // 落不了盘不拦这一单：页面的请求号已经写进去了，只是少了「立刻落盘」这一层保险。
  }
}

function sendProgress(sender: WebContents, event: AiVideoProgressEvent): void {
  if (!sender.isDestroyed()) sender.send(ipcEventChannels.onAiVideoProgress, event)
}

export function createAiVideoProgressForwarder(sender: WebContents, requestId: string): AiVideoProgressObserver {
  let stage: AiOperationProgressStage = 'processing'
  return {
    onStage(next) {
      stage = next
      sendProgress(sender, { requestId, stage })
    },
    onSubmissionUnrecorded() {
      sendProgress(sender, { requestId, stage, unrecorded: true })
      // 页面收到就同步写进 localStorage，可 Chromium 要攒几秒才落盘；主进程这时已经记不下了，这几秒里强退，
      // 重开以后两边都查不到这一单。过一会儿再让它落一次盘（同 flushPageStorage，只是尽力）。
      const timer = setTimeout(() => {
        if (!sender.isDestroyed()) flushPageStorage(sender)
      }, unrecordedFlushDelayMs)
      timer.unref?.()
    },
    onProgress(update) {
      sendProgress(sender, {
        requestId,
        stage,
        ...(update.value === undefined ? {} : { value: Math.round(update.value) }),
        ...(update.health === 'delayed' ? { delayed: true } : {}),
      })
    },
  }
}

interface VideoRequest {
  userId: number
  revision: number | undefined
  controller: AbortController
  handedOff: boolean
}

export function createVideoStudioRequests() {
  // 分镜和片段共用停止通道。片段交给视频服务后仍占着请求号，免得重发的那次挡住原来的停止请求。
  const requests = new Map<string, VideoRequest>()
  function cancelPending(userId?: number): void {
    for (const [key, request] of requests) {
      if (request.handedOff || (userId !== undefined && request.userId !== userId)) continue
      // 先释放请求号。旧请求的 finally 只清自己的记录，不影响新账号重用同一个编号。
      requests.delete(key)
      request.controller.abort()
    }
  }
  return { requests, cancelPending }
}

export function registerAiVideoHandlers(ctx: IpcHandlerContext, studio: ReturnType<typeof createVideoStudioRequests>): void {
  const { options, registerTrustedHandler, accountService, externalShell } = ctx
  const { requests } = studio
  // 页面自己最多同时出三段（useVideoStudio.ts）；主进程照画布那套（canvas-window.ts）按窗口再兜一层，
  // 页面出错或被投毒时不能借这条通道连发付费视频。正常用碰不到这两个上限。
  const generation = new CanvasGenerationAdmission()
  const transfers = new Map<number, BoundedOperationQueue>()
  const observedSenders = new WeakSet<WebContents>()
  const observeSender = (sender: WebContents): void => {
    if (observedSenders.has(sender)) return
    observedSenders.add(sender)
    sender.once('destroyed', () => {
      options.videoService?.cancelSender(sender.id)
      for (const [key, request] of requests) {
        if (!key.startsWith(`${sender.id}:`)) continue
        requests.delete(key)
        if (!request.handedOff) request.controller.abort()
      }
      generation.releaseOwner(sender.id)
      transfers.get(sender.id)?.shutdown()
      transfers.delete(sender.id)
    })
  }
  const transferClip = <T>(sender: WebContents, operation: () => Promise<T>): Promise<T> => {
    observeSender(sender)
    let queue = transfers.get(sender.id)
    if (!queue) {
      queue = new BoundedOperationQueue({ maxActive: 1, maxQueued: maximumQueuedClipTransfers })
      transfers.set(sender.id, queue)
    }
    return queue.enqueue(operation).promise
  }
  const currentUserId = (): number => {
    const session = accountService.getSessionState()
    const userId = session.authenticated ? session.account?.userId : undefined
    if (!userId) throw new Error('请先登录账号')
    return userId
  }
  const videoAssets = () => {
    if (!options.videoAssets) throw new Error('视频作品库未就绪')
    return options.videoAssets
  }
  // 这段视频在哪个库里（融合第 5 步）：视频里出的片段、拼的成片都在 AI 作品文件夹；从作品库拿来的片段可能是
  // 画布项目文件夹里的。只有读（读片段、打开、另存）才这样找，存成片还是只存进 AI 作品文件夹。
  // 两处都没有时还是问 AI 作品文件夹，报的还是它原来那句话。
  const videoStoreOf = async (userId: number, assetId: string) => {
    const global = videoAssets()
    return options.accountAssets ? (await options.accountAssets.holderOf(userId, 'video', assetId)).videos : global
  }
  const audioAssets = () => {
    if (!options.audioAssets) throw new Error('音频作品库未就绪')
    return options.audioAssets
  }

  const assertCurrent = (request: VideoRequest): void => {
    const { controller, userId, revision } = request
    controller.signal.throwIfAborted()
    // 即使退出后又登录了同一账号，旧请求也不能再取凭据或发起第二次计费。
    if (currentUserIdOrNull(currentUserId) === userId && accountService.getSessionRevision?.() === revision) return
    controller.abort()
    controller.signal.throwIfAborted()
  }
  const runRequest = async <T>(
    sender: WebContents, requestId: string, kind: 'plan' | 'clip', run: (request: VideoRequest) => Promise<T>,
  ): Promise<T> => {
    const userId = currentUserId()
    const key = `${sender.id}:${requestId}`
    if (requests.has(key)) throw new Error(kind === 'plan' ? '该分镜正在生成，请等待完成' : '该视频请求正在处理中')
    const stopped = kind === 'plan' ? '已停止生成分镜' : '已取消视频请求'
    if (sender.isDestroyed()) throw new Error(stopped)
    observeSender(sender)
    const request: VideoRequest = {
      userId, revision: accountService.getSessionRevision?.(), controller: new AbortController(), handedOff: false,
    }
    const { signal } = request.controller
    requests.set(key, request)
    try {
      // 只拦新交出去的；接回上次没等到的（video:resume）照旧，那一段已经扣过钱。
      const checking = options.remoteFeatures?.assertOn('video-studio', videoStudioOffMessage)
      await (checking && raceAbort(checking, signal))
      assertCurrent(request)
      return await run(request)
    } catch (error) {
      if (signal.aborted) throw new Error(stopped)
      throw error
    } finally {
      if (requests.get(key) === request) requests.delete(key)
    }
  }

  registerTrustedHandler('video-studio:plan', async (event, input: unknown) => {
    const chatService = options.chatService
    if (!chatService) throw new Error('AI聊天服务未就绪')
    const parsed = parseVideoStudioPlanInput(input)
    return runRequest(event.sender, parsed.requestId, 'plan', async (request) => {
      const { userId, controller } = request
      const { system, user } = buildVideoStudioPlanMessages(parsed)
      const ask = () => chatService.completeOnce({
        expectedUserId: userId,
        group: parsed.group,
        model: parsed.model,
        messages: [{ role: 'system', content: system }, { role: 'user', content: user }],
        parameters: { temperature: planTemperature },
        signal: controller.signal,
      })
      try {
        // 只有模型答了、但答出来读不懂时才再问一次（同画布的剧本解析）。请求本身失败
        // （断网、超时、余额不足）再发一次只会多扣一次钱，结果还是一样。
        const first = await ask()
        try {
          return parseVideoStudioPlanJson(first, parsed)
        } catch (error) {
          if (controller.signal.aborted) throw error
        }
        assertCurrent(request)
        return parseVideoStudioPlanJson(await ask(), parsed)
      } catch (error) {
        // 分镜写到一半被截断，再问一次多半照样截断，还多扣一次钱；不重发，直接说清怎么改（D10）。
        if (error instanceof AiAnswerCutOffError && error.cutOff === 'length') throw new Error(videoStudioPlanTooLongMessage)
        throw error
      }
    })
  })

  registerTrustedHandler('video:generate', async (event, input: unknown) => {
    const videoService = options.videoService
    if (!videoService) throw new Error('视频服务未就绪')
    const parsed = parseAiVideoGenerateInput(input)
    return runRequest(event.sender, parsed.requestId, 'clip', async (request) => {
      flushPageStorage(event.sender)
      // 这一镜的请求号现在跟着分镜存在主进程的文件里（video-studio:write-projects，页面在发这一单之前先发那一次保存）：
      // 等它写完再交给服务端，强退、断电以后重开才找得回已经付了钱的这一单（同上面 flushPageStorage 防的那件事）。
      // 保存自己失败了不拦这一单（idle 不会抛），页面那边另有「存不下这份分镜」的提示。
      const saving = options.videoStudioProjects?.idle()
      await (saving && raceAbort(saving, request.controller.signal))
      assertCurrent(request)
      const asset = await generation.run(event.sender.id, () => {
        assertCurrent(request)
        request.handedOff = true
        return videoService.generate(
          event.sender.id,
          { ...parsed, expectedUserId: request.userId },
          createAiVideoProgressForwarder(event.sender, parsed.requestId),
        )
      })
      return toAiVideoClip(asset)
    })
  })

  // 视频剪辑页重开时接回上次没等到的片段（关了软件、刷新了页面）。只按请求号查这个账号自己的任务记录，
  // 不收模型、分组这些：找到的那一单怎么查、扣的哪份钱，都按当初提交时记下的来。
  registerTrustedHandler('video:resume', async (event, requestId: unknown) => {
    const videoService = options.videoService
    if (!videoService) throw new Error('视频服务未就绪')
    const id = requiredString(requestId, '视频请求标识', 160)
    const userId = currentUserId()
    observeSender(event.sender)
    const asset = await videoService.resumeRequest(event.sender.id, userId, id, createAiVideoProgressForwarder(event.sender, id))
    return asset ? toAiVideoClip(asset) : null
  })

  registerTrustedHandler('video:cancel', (event, requestId: unknown) => {
    const id = requiredString(requestId, '视频请求标识', 160)
    const userId = currentUserIdOrNull(currentUserId)
    if (userId === null) return { canceled: false, mayStillComplete: false }
    const request = requests.get(`${event.sender.id}:${id}`)
    if (request && (request.userId !== userId || request.controller.signal.aborted)) return { canceled: false, mayStillComplete: false }
    if (request && !request.handedOff) {
      request.controller.abort()
      return { canceled: true, mayStillComplete: false }
    }
    return options.videoService?.cancel(event.sender.id, id, userId) ?? { canceled: false, mayStillComplete: false }
  })

  registerTrustedHandler('video:read-clip', async (event, assetId: unknown) => {
    const id = parseAiVideoAssetId(assetId)
    videoAssets()
    currentUserId()
    // 排到了再认一次账号：排队时换了号，不能把前一个号的片段读给新号的页面。
    return transferClip(event.sender, async () => {
      const userId = currentUserId()
      return (await (await videoStoreOf(userId, id)).readOwned(userId, id)).bytes
    })
  })

  registerTrustedHandler('video-studio:store-export', async (event, bytes: unknown) => {
    const parsed = parseVideoStudioExportBytes(bytes)
    const store = videoAssets()
    // 存进拼它的那个账号：排队时换了号，也不能存进新号的作品库。
    const userId = currentUserId()
    return transferClip(event.sender, async () => {
      const clip = toAiVideoClip(await store.storeComposed(userId, parsed))
      options.notifyAiAssetsChanged?.({ mediaType: 'video', reason: 'created', assetId: clip.assetId })
      return clip
    })
  })

  // 配乐：歌的路径来自系统对话框，不来自渲染层（I5）；存进作品库时照音频库那套检查（单链接普通文件、大小上限、
  // 按内容认格式）。存进打开对话框时的那个账号：中途换了号，页面整页重挂，这一回不会被用上。
  registerTrustedHandler('video-studio:pick-music', async (event): Promise<VideoStudioMusic | null> => {
    const store = audioAssets()
    const userId = currentUserId()
    const parentWindow = BrowserWindow.fromWebContents(event.sender) ?? undefined
    const dialogOptions: OpenDialogOptions = {
      title: '从电脑里选一首歌当背景音乐',
      properties: ['openFile'],
      filters: [{ name: '音乐', extensions: ['mp3', 'm4a', 'wav', 'ogg'] }],
    }
    const result = parentWindow ? await dialog.showOpenDialog(parentWindow, dialogOptions) : await dialog.showOpenDialog(dialogOptions)
    const filePath = result.canceled ? undefined : result.filePaths[0]
    if (!filePath) return null
    let asset
    try {
      asset = await store.storeLocalFile(userId, filePath)
    } catch (error) {
      if (error instanceof Error && error.message.startsWith(musicStorageFailure)) throw error
      throw new Error(videoStudioMusicUnreadableMessage)
    }
    options.notifyAiAssetsChanged?.({ mediaType: 'audio', reason: 'imported', assetId: asset.assetId })
    return { assetId: asset.assetId, name: videoStudioMusicName(filePath), ...(asset.durationSeconds ? { durationSeconds: asset.durationSeconds } : {}) }
  })

  registerTrustedHandler('video-studio:read-music', async (event, assetId: unknown) => {
    const id = parseAiAudioAssetId(assetId)
    const store = audioAssets()
    currentUserId()
    // 跟读片段同一队：歌也可能上百兆，排到了再认一次账号。
    return transferClip(event.sender, async () => (await store.readOwned(currentUserId(), id)).bytes)
  })

  // 6 条受控分片流读与原子流写成片通道（Phase 3 底座 B + D 总装）：突破整包 IPC 内存墙。
  registerAiVideoStreamingHandlers(registerTrustedHandler, {
    currentUserId,
    videoAssets: () => {
      const store = videoAssets()
      if (!store.readOwnedRange || !store.beginComposedWrite) throw new Error('视频作品库未就绪')
      return {
        readOwnedRange: store.readOwnedRange.bind(store),
        beginComposedWrite: store.beginComposedWrite.bind(store),
      }
    },
    videoStoreOf: async (userId, assetId) => {
      const store = await videoStoreOf(userId, assetId)
      if (!store.readOwnedRange) throw new Error('视频作品库未就绪')
      return { readOwnedRange: store.readOwnedRange.bind(store) }
    },
    audioAssets: () => {
      const store = audioAssets()
      if (!store.readOwnedRange) throw new Error('音频作品库未就绪')
      return { readOwnedRange: store.readOwnedRange.bind(store) }
    },
    observeSender,
    onExportFinished: (clip) => {
      options.notifyAiAssetsChanged?.({ mediaType: 'video', reason: 'created', assetId: clip.assetId })
    },
  })

  // 视频的分镜一条一个文件（总单 #79）。同聊天记录那两条：不等账号（换账号途中，上一个账号最后那一次保存还要落下去），
  // 归属由页面带的 scope 定，只经它的哈希当目录名；里面写什么主进程不看，大小和个数在 store 里卡。
  registerTrustedHandler('video-studio:read-projects', (_event, scope: unknown) => {
    if (!options.videoStudioProjects) throw new Error('视频草稿存储未就绪')
    return options.videoStudioProjects.read(parseVideoStudioProjectsScope(scope))
  })
  registerTrustedHandler('video-studio:write-projects', (_event, input: unknown) => {
    if (!options.videoStudioProjects) throw new Error('视频草稿存储未就绪')
    return options.videoStudioProjects.write(parseVideoStudioProjectsWrite(input))
  })

  // 交给系统按 .mp4 的默认程序打开（Windows 上经资源管理器转交，不从本进程直接起，system-shell.ts）。
  // 路径由作品库按编号找到，只会是这个账号自己作品目录里的 xingmang-<编号>.mp4。
  registerTrustedHandler('video:open', async (_event, assetId: unknown) => {
    const userId = currentUserId()
    const id = parseAiVideoAssetId(assetId)
    const filePath = await (await videoStoreOf(userId, id)).resolveOwnedFilePath(userId, id)
    await externalShell.openPath(filePath)
  })

  registerTrustedHandler('video:save-as', async (_event, assetId: unknown, suggestedName: unknown) => {
    const userId = currentUserId()
    const id = parseAiVideoAssetId(assetId)
    const fileName = parseVideoSaveName(suggestedName)
    const saved = await (await videoStoreOf(userId, id)).saveAs(userId, id, () => {
      if (currentUserId() !== userId) throw new Error('账号已切换，请重新另存')
    }, fileName)
    return { saved }
  })
}
