import { createHash, randomUUID } from 'node:crypto'
import type fs from 'node:fs'
import path from 'node:path'
import { inspectAiImage } from '../ai-asset-store'
import { inspectMp4Video, inspectMp4VideoMetadataFromHandle, readVideoRange, type AiVideoOwnedRangeRead } from '../ai-video-asset-store'
import type { ByteRange } from '../byte-range'
import { hasExactKeys, isArrayOf, isBoundedText, isIntegerBetween, isOneOf, isUnique } from '../cloud-config/shape'
import { assetRelativePath, type GenerationKey } from '../generation-records'
import { discardGenerationStash, publishGenerationResult, stashGenerationResult } from '../generation-results'
import { readRecoveryFile, withRecoveryFile } from '../recovery-files'
import { isRecoveryUuid, parseStrictJson } from '../recovery-inbox-v1'
import { objectIndex, type RecoveryRoot } from '../recovery-media-root'
import type { CanvasAssetOrigin, CanvasAssetPage, CanvasAssetSummary } from '../ui-bridge/core/canvas-contract'
import { isCanvasTimestamp } from './canvas-document'
import { CanvasFailure, canvasMessages } from './canvas-failure'
import type { CanvasFolder } from './canvas-folder'
import { readKeptJson, writeKeptJson, type KeptJsonFormat } from './kept-json-file'

export const maximumPictureBytes = 64 * 1024 * 1024
export const maximumVideoBytes = 512 * 1024 * 1024
/** 清单只记最近这么多张。再早的图还在文件夹里，用着它的画布照样显示。 */
export const maximumListed = 5_000
const origins = ['generated', 'edited', 'local', 'imported'] as const
const extensions = ['png', 'jpg', 'webp'] as const
const maximumModelName = 120
const maximumListedSide = 100_000

export interface StoredAsset {
  readonly assetId: string
  readonly title: string
  readonly origin: CanvasAssetOrigin
  readonly modelName: string | null
  readonly width: number
  readonly height: number
  readonly createdAt: string
  readonly removedAt: string | null
  /** 图片不写，跟有视频以前存下的一样。 */
  readonly kind?: 'video'
  readonly durationSeconds?: number
}

interface StoredLibrary {
  /** 里面有视频时写 2：旧版本不认得视频，会说「请先更新」，不会当成坏的挪走。 */
  readonly version: 1 | 2
  /** 新的在前面。 */
  readonly assets: readonly StoredAsset[]
}

export interface CanvasPicture {
  readonly assetId: string
  readonly bytes: Buffer
  readonly sha256: string
  readonly mimeType: 'image/png' | 'image/jpeg' | 'image/webp'
  readonly extension: string
  readonly width: number
  readonly height: number
}

export interface CanvasVideo {
  readonly assetId: string
  readonly kind: 'video'
  readonly width: number
  readonly height: number
  readonly durationSeconds?: number
}

export type NewAsset = Pick<StoredAsset, 'title' | 'origin'> & { readonly modelName?: string }

function isStoredAsset(value: unknown): value is StoredAsset {
  return hasExactKeys(value, ['assetId', 'title', 'origin', 'modelName', 'width', 'height', 'createdAt', 'removedAt'], ['kind', 'durationSeconds'])
    && isRecoveryUuid(value.assetId) && isBoundedText(value.title, 1, 120) && isOneOf(value.origin, origins)
    && (value.modelName === null || isBoundedText(value.modelName, 1, maximumModelName))
    && isIntegerBetween(value.width, 1, maximumListedSide) && isIntegerBetween(value.height, 1, maximumListedSide)
    && isCanvasTimestamp(value.createdAt) && (value.removedAt === null || isCanvasTimestamp(value.removedAt))
    && (value.kind === undefined || value.kind === 'video')
    && (value.durationSeconds === undefined || (value.kind === 'video' && isDuration(value.durationSeconds)))
}

function isDuration(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 && value <= 24 * 60 * 60
}

/** 量不出比例时跟视频一样显示成方的。原图还要按真实像素数检查能否解码，只有清单限制边长。 */
function assetSize(width: unknown, height: unknown, maximum: number) {
  return isIntegerBetween(width, 1, maximum) && isIntegerBetween(height, 1, maximum) ? { width, height } : { width: 1, height: 1 }
}

function listedModelName(name: string | null | undefined): string | null {
  return name ? [...name].slice(0, maximumModelName).join('') : null
}

function isStoredLibrary(value: unknown): value is StoredLibrary {
  return hasExactKeys(value, ['version', 'assets']) && (value.version === 1 || value.version === 2)
    && isArrayOf(value.assets, 0, maximumListed, isStoredAsset) && isUnique(value.assets.map(({ assetId }) => assetId))
}

export const libraryFormat: KeptJsonFormat<StoredLibrary> = {
  label: '图片清单',
  maximumBytes: 8 * 1024 * 1024,
  read(text) {
    let value: unknown
    try { value = JSON.parse(text) } catch { return { state: 'damaged' } }
    if (typeof value === 'object' && value !== null && 'version' in value && isIntegerBetween(value.version, 3, Number.MAX_SAFE_INTEGER)) {
      return { state: 'newer-version' }
    }
    return isStoredLibrary(value) ? { state: 'ready', value } : { state: 'damaged' }
  },
  recoverMetadata(text) {
    let value: unknown
    try { value = JSON.parse(text) } catch { return null }
    if (!hasExactKeys(value, ['version', 'assets']) || !Array.isArray(value.assets) || value.assets.length > maximumListed) return null
    // 旧版会直接写图头里的无符号宽高（量不出时写 0）和生成记录里最长 256 字的模型名。
    // 只修这三项，不能借机跳过编号、字段白名单、移走时间或去重检查。
    const assets = value.assets.map((item: unknown) => {
      if (!item || typeof item !== 'object' || !('width' in item) || !('height' in item) || !('modelName' in item)
        || !isIntegerBetween(item.width, 0, 0xffffffff) || !isIntegerBetween(item.height, 0, 0xffffffff)
        || !(item.modelName === null || isBoundedText(item.modelName, 0, 256))) return item
      return { ...item, ...assetSize(item.width, item.height, maximumListedSide), modelName: listedModelName(item.modelName) }
    })
    const recovered = { ...value, assets }
    return isStoredLibrary(recovered) ? recovered : null
  },
}

/** 标题给客户在素材里认图用：取描述的开头，一行，太长的截掉。 */
export function buildAssetTitle(text: string, fallback: string): string {
  const line = [...text.replace(/[\x00-\x1f\x7f]+/g, ' ').replace(/\s+/g, ' ').trim()]
  return line.length ? line.slice(0, 40).join('') : fallback
}

function summarize({ assetId, kind, title, origin, modelName, width, height, createdAt, durationSeconds }: StoredAsset): CanvasAssetSummary {
  return { assetId, kind: kind ?? 'image', title, origin, ...(modelName ? { modelName } : {}), width, height, createdAt, ...(durationSeconds ? { durationSeconds } : {}) }
}

interface LocatedObject {
  readonly relativePath: string
  readonly bytes: number
  readonly sha256: string
  /** 清单里写着文件留在以前那个文件夹：换到新盘以后旧盘接了回来，只把编号记了过来，图和视频没有搬。 */
  readonly kept: 'here' | 'earlier'
}

const imageObject = { limit: maximumPictureBytes, name: /^assets\/v1\/([a-f0-9-]{36})\/[a-f0-9-]{36}\.(png|jpg|webp)$/ }
const videoObject = { limit: maximumVideoBytes, name: /^assets\/v1\/([a-f0-9-]{36})\/[a-f0-9-]{36}\.(mp4)$/ }

/**
 * 一张图放在哪、多大、指纹是什么，都记在素材文件夹自己的清单里（objects/v1）。只认画布这边的位置。
 * 这个文件夹从来没记过它的回 `unknown`；记过、但是删了或者对不上的回 null。
 */
async function locate(root: RecoveryRoot, folder: CanvasFolder, assetId: string, kind = imageObject): Promise<LocatedObject | 'unknown' | null> {
  if (!isRecoveryUuid(assetId)) return null
  const raw = await readRecoveryFile(path.join(objectIndex(root.directory), assetId.slice(0, 2), assetId + '.json'), 64 * 1024)
  if (!raw) return 'unknown'
  const row = parseStrictJson(raw, 64 * 1024)
  if (typeof row !== 'object' || row === null || !('relativePath' in row) || typeof row.relativePath !== 'string'
    || !('objectId' in row) || row.objectId !== assetId || !('siteId' in row) || row.siteId !== folder.owner.siteId
    || !('userId' in row) || row.userId !== folder.owner.userId || !('deleted' in row) || row.deleted !== false
    || !('bytes' in row) || !isIntegerBetween(row.bytes, 1, kind.limit)
    || !('sha256' in row) || typeof row.sha256 !== 'string') return null
  const parts = kind.name.exec(row.relativePath)
  if (!parts || !isRecoveryUuid(parts[1]) || assetRelativePath(parts[1], assetId, parts[2]) !== row.relativePath) return null
  const { rootId: from } = 'source' in row && typeof row.source === 'object' && row.source !== null && 'rootId' in row.source ? row.source : { rootId: null }
  return { relativePath: row.relativePath, bytes: row.bytes, sha256: row.sha256, kept: isRecoveryUuid(from) && from !== root.rootId ? 'earlier' : 'here' }
}

export function createCanvasLibrary(options: { now?(): number } = {}) {
  const now = options.now ?? Date.now

  function filePath(root: RecoveryRoot): string {
    return path.join(root.directory, 'projects', 'v1', 'library.json')
  }

  async function load(root: RecoveryRoot, purpose: 'list' | 'update' | 'describe' = 'list'): Promise<StoredLibrary> {
    const kept = await readKeptJson(filePath(root), libraryFormat)
    if (kept.state === 'ready') return kept.value
    // 只剩新版备份时，列清单仍要说读不出来。登记新图会先保留备份，按编号取原图则不依赖清单里的标题。
    if (kept.state === 'newer-version' && (purpose === 'list' || !kept.fromBackup)) {
      throw new CanvasFailure('NEWER_VERSION', '图片清单是用更新的版本存的，请先更新星芒。')
    }
    // 清单只是目录，图都还在、画布也认得。坏了就从空的重新记，坏的那份改名留着（kept-json-file.ts）。
    return { version: 1, assets: [] }
  }

  async function update(folder: CanvasFolder, change: (assets: readonly StoredAsset[]) => readonly StoredAsset[]): Promise<void> {
    await folder.change(async (root) => {
      const { assets } = await load(root, 'update')
      const next = change(assets)
      if (next === assets) return
      // 装不下时先丢已经移走的，再丢最早的。
      const kept = next.length <= maximumListed ? next : next.filter(({ removedAt }) => !removedAt).slice(0, maximumListed)
      const version = kept.some(({ kind }) => kind === 'video') ? 2 : 1
      await writeKeptJson(filePath(root), { version, assets: kept }, libraryFormat, folder.assertCurrent)
    })
  }

  async function readFrom(root: RecoveryRoot, folder: CanvasFolder, assetId: string, assertCurrent: () => void): Promise<CanvasPicture | 'unknown' | null> {
    const located = await locate(root, folder, assetId)
    if (located === null || located === 'unknown') return located
    const bytes = await readRecoveryFile(path.join(root.directory, located.relativePath), maximumPictureBytes)
    assertCurrent()
    // 普通搬家会把文件一起带来，这里有就用这里的；没有才回原来那边找。
    if (!bytes && located.kept === 'earlier') return 'unknown'
    if (!bytes || bytes.length !== located.bytes || createHash('sha256').update(bytes).digest('hex') !== located.sha256) return null
    const { mimeType, extension, width, height } = inspectAiImage(bytes)
    return { assetId, bytes, sha256: located.sha256, mimeType, extension, ...assetSize(width, height, Number.MAX_SAFE_INTEGER) }
  }

  /** 原来的硬盘找不到、换过文件夹以后，画布还在手上，图和视频留在原来那边。接回来了就从那边读，没接上要说清在哪。 */
  async function lookBack<T extends object>(
    folder: CanvasFolder, look: (root: RecoveryRoot, assertCurrent: () => void) => Promise<T | 'unknown' | null>, elsewhere: string, missing: string,
  ): Promise<T> {
    const { roots, absent } = await folder.earlier()
    let unreadable = absent
    for (const { root, assertCurrent } of roots) {
      try {
        assertCurrent()
        const found = await look(root, assertCurrent)
        if (found !== null && found !== 'unknown') return found
      } catch {
        // 读到一半又拔了：跟没接上一样。
        folder.assertCurrent()
        unreadable = true
      }
    }
    throw unreadable ? new CanvasFailure('PICTURE_ELSEWHERE', elsewhere) : new CanvasFailure('NOT_FOUND', missing)
  }

  async function read(folder: CanvasFolder, assetId: string): Promise<CanvasPicture> {
    const found = await folder.read((root) => readFrom(root, folder, assetId, folder.assertCurrent))
    // 现在的文件夹里记过、又删掉的，不去以前那边翻出来。
    if (found === null) throw new CanvasFailure('NOT_FOUND', canvasMessages.assetMissing)
    if (found !== 'unknown') return found
    return lookBack(folder, (root, assertCurrent) => readFrom(root, folder, assetId, assertCurrent), canvasMessages.pictureElsewhere, canvasMessages.assetMissing)
  }

  type UseVideo<T> = (handle: fs.promises.FileHandle, bytes: number, filePath: string) => Promise<T>

  async function openVideoIn<T>(root: RecoveryRoot, folder: CanvasFolder, assetId: string, use: UseVideo<T>, assertCurrent: () => void): Promise<{ readonly value: T } | 'unknown' | null> {
    const located = await locate(root, folder, assetId, videoObject)
    if (located === null || located === 'unknown') return located
    const filePath = path.join(root.directory, located.relativePath)
    let present = false
    const result = await withRecoveryFile(filePath, maximumVideoBytes, async (handle, bytes) => {
      present = true
      const { bytesRead, buffer } = await handle.read(Buffer.alloc(16), 0, 16, 0)
      assertCurrent()
      if (bytes !== located.bytes || bytesRead !== 16) return null
      inspectMp4Video(buffer)
      return { value: await use(handle, bytes, filePath) }
    })
    assertCurrent()
    return !present && located.kept === 'earlier' ? 'unknown' : result
  }

  /** 视频可能有几百 MB，不整段读进来：打开核对过的那个文件，要哪段读哪段。不是 MP4、不是清单上那个大小的都不给。 */
  async function openVideo<T>(folder: CanvasFolder, assetId: string, use: UseVideo<T>): Promise<T> {
    const found = await folder.read((root) => openVideoIn(root, folder, assetId, use, folder.assertCurrent))
    if (found === null) throw new CanvasFailure('NOT_FOUND', canvasMessages.videoMissing)
    if (found !== 'unknown') return found.value
    // 片子打开以后才出的错（例如导出时那边的硬盘满了）照原样报，不说成片子在别的硬盘上。
    const failures: unknown[] = []
    async function guarded(...given: Parameters<UseVideo<T>>): Promise<T> {
      try {
        return await use(...given)
      } catch (error) {
        failures.push(error)
        throw error
      }
    }
    try {
      const { value } = await lookBack(folder, (root, assertCurrent) => openVideoIn(root, folder, assetId, guarded, assertCurrent), canvasMessages.videoElsewhere, canvasMessages.videoMissing)
      return value
    } catch (error) {
      throw failures.length > 0 ? failures[0] : error
    }
  }

  /** 播放用：只读要的那一段，几百 MB 的片子也不整段读进来。 */
  function readRange(folder: CanvasFolder, assetId: string, select: (totalBytes: number) => ByteRange | null): Promise<AiVideoOwnedRangeRead> {
    return openVideo(folder, assetId, (handle, bytes) => readVideoRange(handle, bytes, select))
  }

  /** 量不出宽高的照样收：片子是付过钱的，只是清单上显示成方的。 */
  function measureVideo(folder: CanvasFolder, assetId: string): Promise<CanvasVideo> {
    return openVideo(folder, assetId, async (handle, bytes) => {
      const { width, height, durationSeconds } = await inspectMp4VideoMetadataFromHandle(handle, bytes)
      return { assetId, kind: 'video', width: width ?? 1, height: height ?? 1, ...(isDuration(durationSeconds) ? { durationSeconds } : {}) }
    })
  }

  /** 已经在素材文件夹里的（生成好的）记进清单。重复记不会变成两条。 */
  async function register(folder: CanvasFolder, asset: Pick<CanvasPicture, 'assetId' | 'width' | 'height'> | CanvasVideo, details: NewAsset): Promise<CanvasAssetSummary> {
    const video = 'kind' in asset ? asset : null
    const entry: StoredAsset = {
      assetId: asset.assetId, title: buildAssetTitle(details.title, video ? '视频' : '图片'), origin: details.origin, modelName: listedModelName(details.modelName),
      ...assetSize(asset.width, asset.height, maximumListedSide), createdAt: new Date(now()).toISOString(), removedAt: null,
      ...(video ? { kind: 'video', ...(isDuration(video.durationSeconds) ? { durationSeconds: video.durationSeconds } : {}) } : {}),
    }
    await update(folder, (assets) => assets.some(({ assetId }) => assetId === entry.assetId) ? assets : [entry, ...assets])
    return summarize(entry)
  }

  /** 客户自己的图、本机处理出来的图：跟生成的图走同一条路存，先写旁边、核对过再放进去。 */
  async function add(folder: CanvasFolder, projectId: string, bytes: Buffer, details: NewAsset): Promise<CanvasAssetSummary> {
    if (bytes.length > maximumPictureBytes) throw new CanvasFailure('PICTURE_UNSUPPORTED', canvasMessages.pictureTooLarge)
    let size: { readonly width?: number; readonly height?: number; readonly extension: string }
    try { size = inspectAiImage(bytes) } catch { throw new CanvasFailure('PICTURE_UNSUPPORTED', canvasMessages.pictureUnsupported) }
    if (!size.width || !size.height || !isOneOf(size.extension, extensions)) {
      throw new CanvasFailure('PICTURE_UNSUPPORTED', canvasMessages.pictureUnsupported)
    }
    const key: GenerationKey = { projectId, requestId: randomUUID() }
    const assetId = await folder.change(async (root) => {
      const stashed = await stashGenerationResult(root, key, bytes, folder.assertCurrent)
      const session = { owner: folder.owner, userData: folder.userData, assertCurrent: folder.assertCurrent }
      const published = await publishGenerationResult(session, root, key, stashed)
      try { discardGenerationStash(session, root, key, stashed) } catch { folder.assertCurrent() }
      return published.objectId
    })
    return register(folder, { assetId, width: size.width, height: size.height }, details)
  }

  return {
    read, register, add, openVideo, readVideoRange: readRange, measureVideo,
    async list(folder: CanvasFolder, cursor: string | undefined, limit: number): Promise<CanvasAssetPage> {
      const { assets } = await folder.read(load)
      // 按整份清单数位置：翻页中间刚好把上一页最后那张移走了，也接着往下，不从头再来。
      const after = cursor === undefined ? -1 : assets.findIndex(({ assetId }) => assetId === cursor)
      if (cursor !== undefined && after < 0) return { assets: [] }
      const rest = assets.slice(after + 1).filter(({ removedAt }) => !removedAt)
      const page = rest.slice(0, limit)
      return { assets: page.map(summarize), ...(rest.length > limit ? { nextCursor: page.at(-1)!.assetId } : {}) }
    },
    async describe(folder: CanvasFolder, assetId: string): Promise<CanvasAssetSummary | null> {
      const found = (await folder.read((root) => load(root, 'describe'))).assets.find((asset) => asset.assetId === assetId)
      return found ? summarize(found) : null
    },
    setRemoved: (folder: CanvasFolder, assetId: string, removed: boolean) => update(folder, (assets) => {
      if (!assets.some((asset) => asset.assetId === assetId)) throw new CanvasFailure('NOT_FOUND', canvasMessages.assetMissing)
      return assets.map((asset) => asset.assetId === assetId ? { ...asset, removedAt: removed ? new Date(now()).toISOString() : null } : asset)
    }),
  }
}

export type CanvasLibrary = ReturnType<typeof createCanvasLibrary>
