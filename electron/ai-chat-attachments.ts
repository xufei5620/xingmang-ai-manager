import { AI_CHAT_LIMITS } from './ai-chat-protocol'
import { inspectAiImage, type AiOwnedAssetRead, type AiStoredAsset } from './ai-asset-store'

// 聊天里附带的图片只从两处来：系统的选文件框和剪贴板（截图，或在文件夹里复制的图片文件），
// 都在主进程里拿，渲染层给不出任何路径或字节（I15 同一思路：渲染层只拿到存好之后的引用）。
export const CHAT_ATTACHMENT_LIMITS = {
  // 原图读进内存前的上限。手机照片、4K 截图都在这之内。
  sourceBytes: 20 * 1024 * 1024,
  // 存下来、发出去的每一张都不超过这个数。
  storedBytes: 2 * 1024 * 1024,
  // 长边超过这个数就缩小。各家看图模型收到更大的图也会自己缩，发大了只是更慢更贵。
  maxEdge: 2048,
  // 出图带参考图、走对话接口发出去的（Gemini）：参考图可以是作品库里 4K 的成图，原图上限跟改图接口那份一样放到 64 MB；
  // 发出去的照样按上面两条缩，Gemini 收到大图也会自己缩，发大了只是更慢。
  referenceSourceBytes: 64 * 1024 * 1024,
} as const

/** 商品原图不能为适配对话接口而重编码，否则可能丢失方向、透明度和权属标记。只检查头部。 */
export function productReferenceNeedsOriginal(bytes: Buffer): boolean {
  const { width, height } = inspectAiImage(bytes)
  if (!width || !height || width * height > 32_000_000) throw new Error('商品图片尺寸无法读取或超过 3200 万像素，请更换原图')
  return bytes.length > CHAT_ATTACHMENT_LIMITS.storedBytes || Math.max(width, height) > CHAT_ATTACHMENT_LIMITS.maxEdge
}

export interface ChatImageCodecImage {
  width: number
  height: number
  png(): Buffer
  jpeg(quality: number): Buffer
}

/** Electron's nativeImage in production; a fake in tests. Returns null for bytes it cannot decode. */
export interface ChatImageCodec {
  decode(bytes: Buffer, maxEdge: number): ChatImageCodecImage | null
}

export interface ChatAttachmentStore {
  readLocalFile(filePath: string, maximumBytes: number): Promise<Buffer>
  storeLocalBytes(userId: number, bytes: Buffer): Promise<AiStoredAsset>
  readOwned(userId: number, assetId: string): Promise<AiOwnedAssetRead>
}

export interface ChatAttachmentServiceOptions {
  store: ChatAttachmentStore
  codec: ChatImageCodec
  /** Opens the native picker and returns absolute paths, or an empty list when canceled. */
  pickFiles(): Promise<string[]>
  /** The clipboard's image as PNG bytes, or null when it holds no image. */
  readClipboardImage(): Promise<Buffer | null>
  /** Absolute paths of files copied in a file manager, or an empty list; never throws. */
  readClipboardFiles(): Promise<string[]>
}

export interface ChatAttachmentService {
  pick(userId: number, remaining: number, authorizeOriginal?: () => void): Promise<AiStoredAsset[]>
  paste(userId: number, remaining: number): Promise<AiStoredAsset[]>
  readDataUri(userId: number, assetId: string): Promise<string>
}

const tooLargeMessage = `图片过大，压缩后仍超过 ${CHAT_ATTACHMENT_LIMITS.storedBytes / 1024 / 1024} MB，请缩小截图范围后重试`

/**
 * Keeps an image that is already small enough byte-for-byte, and otherwise
 * shrinks it: PNG first so screenshots of text stay sharp, then JPEG at
 * falling quality. Throws a message the user can act on when nothing fits.
 */
export function prepareChatImage(bytes: Buffer, codec: ChatImageCodec, sourceBytes: number = CHAT_ATTACHMENT_LIMITS.sourceBytes): Buffer {
  const { storedBytes, maxEdge } = CHAT_ATTACHMENT_LIMITS
  if (bytes.length > sourceBytes) {
    throw new Error(`图片过大，单张不能超过 ${sourceBytes / 1024 / 1024} MB`)
  }
  let inspection: ReturnType<typeof inspectAiImage>
  try {
    inspection = inspectAiImage(bytes)
  } catch {
    throw new Error('该文件不是可用的图片，仅支持 PNG、JPG 和 WebP')
  }
  const longest = Math.max(inspection.width ?? 0, inspection.height ?? 0)
  if (bytes.length <= storedBytes && longest > 0 && longest <= maxEdge) return bytes
  const image = codec.decode(bytes, maxEdge)
  if (!image) {
    // WebP 在部分系统上解不开，只能原样用；原样又太大就只能请用户换一张。
    throw new Error(inspection.mimeType === 'image/webp'
      ? '该图片过大，请转换为 PNG 或 JPG 格式，或缩小截图范围后重试'
      : '该图片无法打开，请更换图片后重试')
  }
  const png = image.png()
  if (png.length > 0 && png.length <= storedBytes) return png
  for (const quality of [85, 70, 55]) {
    const jpeg = image.jpeg(quality)
    if (jpeg.length > 0 && jpeg.length <= storedBytes) return jpeg
  }
  throw new Error(tooLargeMessage)
}

/** 出图的参考图走对话接口发出去之前（Gemini）缩成对话附图那个标准；本来就够小的原样不动。 */
export function prepareImageReference(bytes: Buffer, codec: ChatImageCodec): Buffer {
  return prepareChatImage(bytes, codec, CHAT_ATTACHMENT_LIMITS.referenceSourceBytes)
}

export function createChatAttachmentService(options: ChatAttachmentServiceOptions): ChatAttachmentService {
  function assertRemaining(remaining: number): void {
    if (!Number.isSafeInteger(remaining) || remaining < 1 || remaining > AI_CHAT_LIMITS.imagesPerMessage) {
      throw new Error(`每条消息最多附带 ${AI_CHAT_LIMITS.imagesPerMessage} 张图片`)
    }
  }

  async function storeFiles(userId: number, remaining: number, paths: readonly string[]): Promise<AiStoredAsset[]> {
    if (paths.length > remaining) throw new Error(`该消息还可添加 ${remaining} 张图片，本次选择了 ${paths.length} 张，请减少选择数量`)
    // Everything is read and checked before anything is stored, so one bad
    // file leaves no half-added batch behind.
    const prepared: Buffer[] = []
    for (const filePath of paths) {
      let bytes: Buffer
      try {
        bytes = await options.store.readLocalFile(filePath, CHAT_ATTACHMENT_LIMITS.sourceBytes)
      } catch {
        throw new Error(`有图片无法读取或超过 ${CHAT_ATTACHMENT_LIMITS.sourceBytes / 1024 / 1024} MB，请更换后重试`)
      }
      prepared.push(prepareChatImage(bytes, options.codec))
    }
    // The store is content-addressed, so two copies of one picture under
    // different names come back as the same asset. A message may not carry
    // an image twice (the protocol rejects it), so each asset is returned once.
    const assets: AiStoredAsset[] = []
    for (const bytes of prepared) {
      const asset = await options.store.storeLocalBytes(userId, bytes)
      if (!assets.some((item) => item.assetId === asset.assetId)) assets.push(asset)
    }
    return assets
  }

  async function pick(userId: number, remaining: number, authorizeOriginal?: () => void): Promise<AiStoredAsset[]> {
    assertRemaining(remaining)
    const paths = await options.pickFiles()
    if (!paths.length) return []
    // A product reference is a library original, never an inline chat attachment. Keep
    // its metadata and bytes intact. The edit service still applies its transport bounds.
    if (authorizeOriginal) {
      authorizeOriginal()
      if (remaining !== 1 || paths.length !== 1) throw new Error('每款请选择一张商品原图')
      const bytes = await options.store.readLocalFile(paths[0], CHAT_ATTACHMENT_LIMITS.sourceBytes)
        .catch(() => { throw new Error('商品原图无法读取或超过 20 MB，请检查文件后重试') })
      authorizeOriginal()
      productReferenceNeedsOriginal(bytes)
      return [await options.store.storeLocalBytes(userId, bytes)]
    }
    return storeFiles(userId, remaining, paths)
  }

  // 截图在前：剪贴板里位图和文件都有时照旧用位图，以前贴得进来的一张都不变。
  // 没有位图才看是不是在文件夹里复制了图片文件，跟选文件框选来的走同一套检查（J4）。
  async function paste(userId: number, remaining: number): Promise<AiStoredAsset[]> {
    assertRemaining(remaining)
    const bytes = await options.readClipboardImage()
    if (bytes && bytes.length > 0) return [await options.store.storeLocalBytes(userId, prepareChatImage(bytes, options.codec))]
    const paths = await options.readClipboardFiles()
    if (!paths.length) return []
    return storeFiles(userId, remaining, paths)
  }

  async function readDataUri(userId: number, assetId: string): Promise<string> {
    const owned = await options.store.readOwned(userId, assetId)
    // Ids come from the renderer. Anything in the store larger than what an
    // attachment can be (a 4K generated picture) is not sent as one.
    if (owned.bytes.length > CHAT_ATTACHMENT_LIMITS.storedBytes) throw new Error('image is larger than a chat attachment')
    return `data:${owned.asset.mimeType};base64,${owned.bytes.toString('base64')}`
  }

  return { pick, paste, readDataUri }
}
