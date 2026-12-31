import { createHash } from 'node:crypto'
import { assertCompleteImageDownload, inspectAiImage, parseBase64Image } from '../ai-asset-store'
import type { ImageResolution } from '../ai-chat-protocol'
import type { AiOperationStartedObserver } from '../ai-operation-lifecycle'
import { createAiImageService, type AiImageAssetWriter, type AiImageEditMask, type GeneratedAiAsset } from '../ai-image-service'
import { AiRequestQuotaError } from '../ai-request-quota'
import type { ChatCredentialCoordinator } from '../chat-credential-coordinator'
import { GenerationNotSubmitted, type GenerationReply, type GenerationSendContext } from '../generation-desk'
import { networkAuthenticationMessage } from '../network-failure'
import { maximumPictureBytes } from './canvas-library'

export interface CanvasPictureRequest {
  readonly userId: number
  readonly group: string
  readonly model: string
  readonly prompt: string
  readonly size?: string
  readonly resolution?: ImageResolution
  /** 顺序就是发出去的顺序：第一张是主图。 */
  readonly sources: readonly Buffer[]
  readonly mask?: Omit<AiImageEditMask, 'png'> & { readonly png: Buffer }
}

/** 没做成的是哪一种。`other` 之外的界面各有一张画面。 */
export type CanvasFailureKind = 'rejected' | 'insufficient-balance' | 'other'

export interface CanvasPictureOutcome {
  readonly reply: GenerationReply
  readonly failure?: { readonly kind: CanvasFailureKind; readonly message: string }
}

export interface CanvasPictureSender {
  /** 只发一次。没发出去抛 `GenerationNotSubmitted`；发了没有准信抛别的错。 */
  send(request: CanvasPictureRequest, context: GenerationSendContext): Promise<CanvasPictureOutcome>
  download(url: string): Promise<Buffer>
}

export interface CanvasPictureSenderOptions {
  readonly baseUrl: string
  readonly backend?: 'new-api' | 'sub2api'
  readonly credentials: Pick<ChatCredentialCoordinator, 'resolveCredential'>
  readonly fetchImpl: typeof fetch
  readonly prepareReference?: (bytes: Buffer) => Buffer
  /** 只下载，不存。 */
  readonly download: (url: string) => Promise<Buffer>
  readonly onRequestStarted?: AiOperationStartedObserver
}

const senderId = 1

export function sourceId(bytes: Buffer, index: number): string {
  // 出图服务只认它自己那种 43 位编号；同一张图放两次也要是两个编号。
  return createHash('sha256').update(`${index}:`).update(bytes).digest('base64url')
}

/** 图片和视频共用。提示里出现充值字样，不能证明是本站的钱包拒单。 */
export function buildRefusedOutcome(error: unknown): Required<CanvasPictureOutcome> {
  const message = error instanceof Error ? error.message : String(error)
  const kind = error instanceof AiRequestQuotaError && error.quota === 'balance'
    ? 'insufficient-balance' : message.includes('安全审核') ? 'rejected' : 'other'
  return { reply: { kind: 'failed', reason: message }, failure: { kind, message } }
}

/**
 * 出图、改图照旧走 ai-image-service.ts：选接口、拼请求、认服务端回的话都在那边。这里只换掉「存」那一半，
 * 做好的图留在内存里交回 generation-desk.ts，由它先记账、再存、存不下能补。每次单独建一份，
 * 几张一起出也不会把一张的结果记到另一张上。
 */
export function createCanvasPictureSender(options: CanvasPictureSenderOptions): CanvasPictureSender {
  async function send(request: CanvasPictureRequest, context: GenerationSendContext): Promise<CanvasPictureOutcome> {
    const files: Buffer[] = []
    const sources = new Map(request.sources.map((bytes, index) => [sourceId(bytes, index), bytes]))
    const links: string[] = []
    let dispatched = false
    let status = 0

    function describe(bytes: Buffer, assetId: string): GeneratedAiAsset {
      const { mimeType, extension, width, height } = inspectAiImage(bytes)
      return { assetId, localUrl: '', mimeType, width, height, fileName: `image.${extension}` }
    }
    function receive(bytes: Buffer): GeneratedAiAsset {
      const asset = describe(bytes, sourceId(bytes, files.length + 1))
      files.push(bytes)
      return asset
    }
    function received(): CanvasPictureOutcome {
      if (!links.length) return { reply: { kind: 'content', files } }
      const [url, ...moreUrls] = links
      return { reply: { kind: 'link', url, moreUrls, files } }
    }
    const assets: AiImageAssetWriter = {
      async storeBase64(_userId, value) {
        let image: ReturnType<typeof parseBase64Image>
        try {
          image = parseBase64Image(value, maximumPictureBytes)
          assertCompleteImageDownload(image.bytes, image.declaredMime)
        } catch {
          // 内嵌图没有可重试的下载地址，不能让这一张挡住后面的图和链接。
          return null
        }
        return receive(image.bytes)
      },
      async storeRemoteUrl(_userId, url) {
        return receive(await options.download(url))
      },
      deferRemoteDownload(url) { links.push(url) },
      async readOwned(_userId, assetId) {
        const bytes = sources.get(assetId)
        if (!bytes) throw new Error('没有找到要用的图片')
        return { asset: describe(bytes, assetId), bytes }
      },
    }
    const service = createAiImageService({
      baseUrl: options.baseUrl, backend: options.backend, credentials: options.credentials, assets, prepareReference: options.prepareReference,
      onRequestStarted: options.onRequestStarted,
      fetchImpl: async (input, init) => {
        const response = await options.fetchImpl(input, init)
        status = response.status
        return response
      },
    })
    const notes: Promise<void>[] = []
    const input = {
      requestId: context.requestId, group: request.group, model: request.model, prompt: request.prompt, expectedUserId: request.userId,
      ...(request.size ? { size: request.size } : {}), ...(request.resolution ? { imageResolution: request.resolution } : {}),
    }
    const progress = {
      onStage: () => undefined,
      onRelayDispatch(sent: boolean) { dispatched = sent },
      onRelayAnswer(gatewayRequestId: string | null) {
        if (gatewayRequestId) notes.push(context.note({ gatewayRequestId }))
      },
    }
    const stop = () => { void service.cancel(senderId, context.requestId) }
    context.signal.addEventListener('abort', stop, { once: true })
    try {
      const { mask } = request
      if (sources.size) {
        await service.edit(senderId, {
          ...input, sourceAssetIds: [...sources.keys()],
          ...(mask ? { mask: { width: mask.width, height: mask.height, png: async () => mask.png } } : {}),
        }, progress)
      } else await service.generate(senderId, input, progress)
      return received()
    } catch (error) {
      if (!dispatched) throw new GenerationNotSubmitted(error instanceof Error ? error.message : String(error))
      // 图已经拿到一部分、或者拿到了下载地址：钱已经扣了，先把有的收好。
      if (files.length || links.length) return received()
      // 401、403 也可能只收到一张登录网页，不能把它当作服务端的明确拒单。
      if (error instanceof Error && error.message.startsWith(networkAuthenticationMessage)) throw error
      // 服务端明明白白说了不行。有没有扣费要看用量明细，这里不替它说。
      if (status >= 400 && status < 500) return buildRefusedOutcome(error)
      throw error
    } finally {
      context.signal.removeEventListener('abort', stop)
      await Promise.allSettled(notes)
    }
  }

  return { send, download: options.download }
}
