import { inspectAiImage } from '../ai-asset-store'
import type { MiniMaxVideoMode, MiniMaxVideoResolution } from '../ai-chat-protocol'
import type { AiOperationStartedObserver } from '../ai-operation-lifecycle'
import { AiVideoModerationRefusal, AiVideoTaskFailed, VideoPollRejected, createAiVideoService, type AiVideoAssetWriter, type RecoveryVideoFetch } from '../ai-video-service'
import { AI_VIDEO_TASK_VERSION } from '../ai-video-task-store'
import type { ChatCredentialCoordinator } from '../chat-credential-coordinator'
import { GenerationNotSubmitted, GenerationTaskFailed, type GenerationSendContext } from '../generation-desk'
import type { GenerationContent } from '../generation-results'
import { CanvasFailure } from './canvas-failure'
import { buildRefusedOutcome, sourceId, type CanvasPictureOutcome } from './canvas-picture-sender'
import type { CanvasVideoModel, CanvasVideoRatio } from './canvas-video-models'
import { describeUnsentVideo, describeVideoRefusal } from './canvas-video-wording'

export class CanvasVideoRejected extends GenerationTaskFailed {}

export interface CanvasVideoRequest {
  readonly userId: number
  readonly model: Pick<CanvasVideoModel, 'id' | 'group' | 'providerId'>
  readonly prompt: string
  readonly seconds: number
  readonly ratio: CanvasVideoRatio
  readonly resolution?: MiniMaxVideoResolution
  /** 首帧、尾帧，按顺序。空的就是照文字做。 */
  readonly frames: readonly Buffer[]
}

/** 服务端收下的那一单：谁的、哪个分组的密钥查得到、任务号。 */
export interface CanvasVideoTask {
  readonly userId: number
  readonly group: string
  readonly taskId: string
}

export interface CanvasVideoSender {
  /** 只发一次，服务端收下就回来，不等它做完。没发出去抛 `GenerationNotSubmitted`；发了没有准信抛别的错。 */
  send(request: CanvasVideoRequest, context: GenerationSendContext): Promise<CanvasPictureOutcome>
  /** 等它做完再边下边写。只查、只取，绝不再发；服务端说没做成抛 `GenerationTaskFailed`。 */
  collect(task: CanvasVideoTask, signal: AbortSignal, assertCurrent: () => void): Promise<GenerationContent[]>
}

export interface CanvasVideoSenderOptions {
  readonly baseUrl: string
  readonly credentials: Pick<ChatCredentialCoordinator, 'resolveCredential'>
  readonly fetchImpl: typeof fetch
  /** 只读这台电脑上已经有的密钥，没有就是没有，不去要新的。 */
  readonly readKey: (userId: number, group: string) => Promise<string | undefined>
  /** Grok 把首帧写进请求正文里，太大的先缩一缩。 */
  readonly prepareReference?: (bytes: Buffer) => Buffer
  readonly onRequestStarted?: AiOperationStartedObserver
  /** 测试里换快一点的钟和假的域名解析。 */
  readonly timing?: Pick<Parameters<typeof createAiVideoService>[0], 'pollIntervalMs' | 'maximumPollIntervalMs' | 'maximumWaitMs' | 'maximumPollOutageMs' | 'dnsLookup'>
}

const senderId = 1
const pollRefused = '服务端不让查这段视频了，可能是取它的密钥停用了，也可能是它的记录过期了。请到用量明细核对，不要急着重做；需要时联系客服。'
const keyNotKept = '取回视频要用的密钥没能存到这台电脑上，这次没有提交，也没有扣费。请看一下系统盘是不是满了，腾出地方再试。'
const grokSizes: Readonly<Record<CanvasVideoRatio, { readonly width: number; readonly height: number }>> = {
  '16:9': { width: 1280, height: 720 }, '9:16': { width: 720, height: 1280 }, '1:1': { width: 1024, height: 1024 },
}
const frameModes: readonly MiniMaxVideoMode[] = ['t2va', 'i2va', 'fl2va']

/** 服务端已经收下。借这个停住，不在这里等它做完。 */
class Accepted extends Error {}

function unused(): never {
  throw new Error('画布生成视频用不到这一步')
}

const unusedAssets: Pick<AiVideoAssetWriter, 'storeMp4' | 'readImageDataUri'> = { storeMp4: async () => unused(), readImageDataUri: async () => unused() }

/**
 * 发、查、下都照旧走 ai-video-service.ts：拼请求、认服务端回的话、隔多久查一次、怎么核对下载都在那边。
 * 这里只换掉它记任务和存盘的那一半：任务号记在 generation-desk 的扣费记录里，作品由它存。
 */
export function createCanvasVideoSender(options: CanvasVideoSenderOptions): CanvasVideoSender {
  const shared = { baseUrl: options.baseUrl, fetchImpl: options.fetchImpl, credentials: options.credentials, ...options.timing }

  /**
   * 片子要过几分钟才取得回来，那时只认这台电脑上存着的密钥。密钥没存住（系统盘满了、文件被占着）就先别提交：
   * 交出去钱扣了，片子却再也取不回来。
   */
  async function resolveKeptCredential(...given: Parameters<ChatCredentialCoordinator['resolveCredential']>) {
    const credential = await options.credentials.resolveCredential(...given)
    const kept = await options.readKey(credential.userId, credential.group).catch(() => undefined)
    if (kept !== credential.apiKey) throw new CanvasFailure('WRITE_FAILED', keyNotKept)
    return credential
  }

  async function send(request: CanvasVideoRequest, context: GenerationSendContext): Promise<CanvasPictureOutcome> {
    const { model, ratio } = request
    const frames = new Map(request.frames.map((bytes, index) => [sourceId(bytes, index), bytes]))
    function readFrame(assetId: string): { readonly bytes: Buffer; readonly mimeType: string } {
      const original = frames.get(assetId)
      if (!original) throw new Error('没有找到要用的图片')
      const bytes = model.providerId === 'grok' ? options.prepareReference?.(original) ?? original : original
      return { bytes, mimeType: inspectAiImage(bytes).mimeType }
    }
    /** 交出去之前写上，服务端明确说没收才擦掉：还写着就是说不准。 */
    let unclear = false
    let dispatched = false
    let accepted = false
    const service = createAiVideoService({
      ...shared, credentials: { resolveCredential: resolveKeptCredential }, afterTakeover: true, onRequestStarted: options.onRequestStarted,
      tasks: {
        markUnconfirmed: async () => {
          const earlier = unclear
          unclear = true
          return earlier
        },
        findUnconfirmed: async (_userId, requestId) => unclear ? { requestId, submittedAt: new Date().toISOString() } : null,
        clearUnconfirmed: async () => { unclear = false },
        reserve: async () => context.requestId,
        async commitReservation(_reservation, { taskId }) {
          accepted = true
          await context.note({ taskId })
        },
        releaseReservation: async () => undefined,
        list: async () => [], remove: async () => undefined, finish: async () => undefined, findFinished: async () => null,
      },
      assets: {
        ...unusedAssets,
        async readImageDataUri(_userId, assetId) {
          const { bytes, mimeType } = readFrame(assetId)
          return `data:${mimeType};base64,${bytes.toString('base64')}`
        },
        async readOwned(_userId, assetId) {
          const { bytes, mimeType } = readFrame(assetId)
          return { asset: { mimeType }, bytes }
        },
      },
    })
    const notes: Promise<void>[] = []
    const stop = (): void => { void service.cancel(senderId, context.requestId) }
    context.signal.addEventListener('abort', stop, { once: true })
    const assetIds = [...frames.keys()]
    try {
      await service.generate(senderId, {
        requestId: context.requestId, group: model.group, model: model.id, prompt: request.prompt, seconds: String(request.seconds), expectedUserId: request.userId,
        ...(model.providerId === 'grok'
          ? { ...grokSizes[ratio], ...(assetIds.length ? { imageAssetId: assetIds[0] } : {}) }
          : { mode: frameModes[assetIds.length], resolution: request.resolution, aspectRatio: ratio, imageAssetIds: assetIds }),
      }, {
        onStage(stage) {
          if (accepted && stage === 'processing') throw new Accepted()
        },
        onRelayDispatch(sent) { dispatched = sent },
        onRelayAnswer(gatewayRequestId) {
          if (gatewayRequestId) notes.push(context.note({ gatewayRequestId }).catch(() => undefined))
        },
      })
      return unused()
    } catch (error) {
      if (accepted) return { reply: { kind: 'task' } }
      const message = error instanceof Error ? error.message : String(error)
      if (!dispatched) throw new GenerationNotSubmitted(error instanceof CanvasFailure ? message : describeUnsentVideo(message))
      if (unclear) throw error
      const { reply, failure } = buildRefusedOutcome(error)
      const kind = error instanceof AiVideoModerationRefusal ? 'rejected' : failure.kind
      return { reply, failure: { kind, message: describeVideoRefusal(message, kind === 'rejected' ? '请改一下描述或首尾帧再生成。' : undefined) } }
    } finally {
      context.signal.removeEventListener('abort', stop)
      await Promise.all(notes)
    }
  }

  // 查和取全站共用这一份：同时最多两个在查或在下，别的排队，见它里面的 paidQueue。
  let take: RecoveryVideoFetch = () => Promise.reject(new Error('视频取回还没有准备好'))
  createAiVideoService({
    ...shared,
    async readRecoveryKey(userId, group) {
      const key = await options.readKey(userId, group)
      if (!key?.trim()) throw new CanvasFailure('READ_FAILED', '这台电脑上没有取回这段视频要用的密钥。请到用量明细核对，不要急着重做。')
      return key
    },
    registerRecoveryFetch: (fetch) => { take = fetch },
    tasks: {
      list: async () => [], reserve: async () => unused(), commitReservation: async () => unused(), releaseReservation: async () => undefined,
      remove: async () => undefined, finish: async () => undefined, findFinished: async () => null, markUnconfirmed: async () => unused(),
      clearUnconfirmed: async () => undefined, findUnconfirmed: async () => null,
    },
    assets: unusedAssets,
  })

  async function collect(task: CanvasVideoTask, signal: AbortSignal, assertCurrent: () => void): Promise<GenerationContent[]> {
    type Write = (chunk: Buffer) => Promise<void>
    let markReady!: () => void
    let deliver!: (write: Write) => void
    const ready = new Promise<void>((resolve) => { markReady = resolve })
    const writer = new Promise<Write>((resolve) => { deliver = resolve })
    const film = take({
      version: AI_VIDEO_TASK_VERSION, userId: task.userId, taskId: task.taskId, group: task.group, model: '', requestId: task.taskId, createdAt: '',
    }, signal, assertCurrent, async (chunk) => (await writer)(chunk), async () => {
      markReady()
      // 要写到哪里准备好了才开始下：等它做完的那几分钟，盘上不留半个文件，也不占查询的名额。
      await writer
    }).catch((error: unknown) => {
      if (error instanceof AiVideoModerationRefusal) throw new CanvasVideoRejected('请改一下描述或首尾帧再生成。')
      // 服务端明确不让查，再等也等不来，不能说成「还在做」。
      if (error instanceof VideoPollRejected) throw new CanvasFailure('READ_FAILED', pollRefused)
      throw error instanceof AiVideoTaskFailed ? new GenerationTaskFailed(error.message) : error
    })
    // 停下以后没有人再等它。
    film.catch(() => undefined)
    await Promise.race([ready, film])
    return [{
      stream(write) {
        deliver(write)
        return film
      },
    }]
  }

  return { send, collect }
}
