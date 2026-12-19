import path from 'node:path'
import fs from 'node:fs'
import { randomBytes as nodeRandomBytes } from 'node:crypto'
import { assertNoReparseComponents, ensureSafeDataDirectory, removeSafeDataFile, writeAtomicSafeBinaryFile } from './safe-local-data'
import { sameLocalPathIdentity } from './path-identity'
import { resolveRelocatedPath } from './relocated-folders'
import { scopedLocalAssetId } from './content-addressed-asset'
import { inspectIsoBmffMediaMetadata, inspectWaveDurationSeconds, readIsoBmffMetadataBoxes } from './media-container-metadata'
import { indexOwnedAssetFiles, type AiAssetIndexEntry } from './ai-asset-index'
import { OwnedAssetLocator } from './ai-asset-locator'
import { missingAiAssetMessages } from './ai-asset-missing'
import type { ByteRange } from './byte-range'

const FILE_LABEL = 'AI 音频资产'
const MISSING_ASSET_MESSAGE = missingAiAssetMessages.audio
// 另存出去的是用户自己的文件，不是本程序的私有数据：权限位照原来 writeFile 在常见 umask
// 下的结果给 0o644，不用原子写默认的 0o600。
const SAVED_COPY_FILE_MODE = 0o644
export const DEFAULT_MAXIMUM_AUDIO_BYTES = 128 * 1024 * 1024
const ASSET_ID_PATTERN = /^[A-Za-z0-9_-]{43}$/
const DATE_DIRECTORY_PATTERN = /^\d{4}-\d{2}-\d{2}$/

export type AiAudioMimeType = 'audio/mpeg' | 'audio/wav' | 'audio/ogg' | 'audio/mp4'

export interface AiStoredAudioAsset {
  assetId: string
  localUrl: string
  mimeType: AiAudioMimeType
  fileName: string
  durationSeconds?: number
}

export interface AiStoredAudioAssetListItem extends AiStoredAudioAsset {
  createdAt: string
  mediaType: 'audio'
  thumbnailUrl: string
}

export interface AiAudioOwnedAssetRead {
  asset: AiStoredAudioAsset
  bytes: Buffer
}

export interface AiAudioOwnedRangeRead {
  asset: { mimeType: AiAudioMimeType }
  /** Size of the whole verified file. */
  totalBytes: number
  /** Only the bytes the caller selected; empty when it selected none. */
  bytes: Buffer
}

export interface AiAudioAssetStoreOptions {
  outputRoot: string
  now?: () => Date
  randomBytes?: (size: number) => Buffer
  maximumAudioBytes?: number
  nativeOperations?: {
    selectSavePath(suggestedFileName: string): Promise<string | null>
    revealInFolder(filePath: string): void | Promise<void>
    showContextMenu(items: ReadonlyArray<{ id: string; label: string; run(): Promise<void> }>): void | Promise<void>
  }
}

function assertUserId(value: number): void {
  if (!Number.isSafeInteger(value) || value <= 0) throw new Error('AI 音频账号标识格式错误')
}

function assertAssetId(value: string): void {
  if (typeof value !== 'string' || !ASSET_ID_PATTERN.test(value)) throw new Error('AI 音频资产标识无效')
}

function dateDirectoryName(date: Date): string {
  if (Number.isNaN(date.getTime())) throw new Error('AI 音频保存日期无效')
  return [date.getFullYear(), date.getMonth() + 1, date.getDate()]
    .map((value, index) => String(value).padStart(index === 0 ? 4 : 2, '0'))
    .join('-')
}

function pathIsWithin(parent: string, candidate: string): boolean {
  const relative = path.relative(path.resolve(parent), path.resolve(candidate))
  return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative))
}

export function inspectAudio(bytes: Buffer, declaredMime?: string | null): { mimeType: AiAudioMimeType; extension: 'mp3' | 'wav' | 'ogg' | 'm4a' } {
  const mime = declaredMime?.split(';', 1)[0].trim().toLowerCase()
  if (bytes.length >= 12 && bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WAVE') {
    if (mime && mime !== 'audio/wav' && mime !== 'audio/x-wav' && mime !== 'application/octet-stream') throw new Error('音频 MIME 与实际内容不一致')
    return { mimeType: 'audio/wav', extension: 'wav' }
  }
  if (bytes.length >= 4 && bytes.toString('ascii', 0, 4) === 'OggS') {
    if (mime && mime !== 'audio/ogg' && mime !== 'application/ogg' && mime !== 'application/octet-stream') throw new Error('音频 MIME 与实际内容不一致')
    return { mimeType: 'audio/ogg', extension: 'ogg' }
  }
  if (bytes.length >= 12 && bytes.toString('ascii', 4, 8) === 'ftyp') {
    if (mime && !['audio/mp4', 'audio/x-m4a', 'video/mp4', 'application/octet-stream'].includes(mime)) throw new Error('音频 MIME 与实际内容不一致')
    return { mimeType: 'audio/mp4', extension: 'm4a' }
  }
  const isId3 = bytes.length >= 3 && bytes.toString('ascii', 0, 3) === 'ID3'
  const isMp3Frame = bytes.length >= 2 && bytes[0] === 0xff && (bytes[1] & 0xe0) === 0xe0
  if (isId3 || isMp3Frame) {
    if (mime && !['audio/mpeg', 'audio/mp3', 'application/octet-stream'].includes(mime)) throw new Error('音频 MIME 与实际内容不一致')
    return { mimeType: 'audio/mpeg', extension: 'mp3' }
  }
  throw new Error('音频内容无效，仅支持 MP3、WAV、OGG、M4A')
}

export function inspectAudioMetadata(
  bytes: Buffer,
  mimeTypeInput?: AiAudioMimeType,
): Pick<AiStoredAudioAsset, 'durationSeconds'> {
  const mimeType = mimeTypeInput ?? inspectAudio(bytes).mimeType
  const container = mimeType === 'audio/mp4' ? inspectIsoBmffMediaMetadata(bytes) : undefined
  const durationSeconds = mimeType === 'audio/wav'
    ? inspectWaveDurationSeconds(bytes)
    : container?.audioDurationSeconds ?? container?.durationSeconds
  return durationSeconds ? { durationSeconds } : {}
}

/**
 * Opens an owned audio file and runs `read` on the handle only after the handle and
 * the path are proven to be the same single-link regular file, inside the size bound;
 * the read is rejected if the file changed while it ran. Whole-file and ranged reads
 * share this so a ranged read never skips a check.
 */
async function withVerifiedAudio<T>(
  requestedPath: string,
  maximumBytes: number,
  read: (handle: fs.promises.FileHandle, size: number) => Promise<T>,
): Promise<T> {
  // 「文档」被搬到别的盘时按实际位置核对，否则 realpath 与原路径永远对不上（relocated-folders.ts）。
  const filePath = resolveRelocatedPath(requestedPath)
  assertNoReparseComponents(filePath, FILE_LABEL)
  const handle = await fs.promises.open(filePath, 'r')
  try {
    const before = await handle.stat({ bigint: true })
    if (!before.isFile() || before.nlink !== 1n || before.size <= 0n || before.size > BigInt(maximumBytes)) {
      throw new Error('AI 音频资产文件无效或超过安全上限')
    }
    const current = await fs.promises.lstat(filePath, { bigint: true })
    const canonical = await fs.promises.realpath(filePath)
    if (!current.isFile() || current.isSymbolicLink() || current.nlink !== 1n
      || current.dev !== before.dev || current.ino !== before.ino || !sameLocalPathIdentity(canonical, filePath)) {
      throw new Error('AI 音频资产文件在读取前发生变化')
    }
    const result = await read(handle, Number(before.size))
    const after = await handle.stat({ bigint: true })
    if (after.size !== before.size || after.mtimeNs !== before.mtimeNs || after.ctimeNs !== before.ctimeNs) {
      throw new Error('AI 音频资产文件在读取过程中发生变化')
    }
    return result
  } finally {
    await handle.close()
  }
}

async function readBoundedAudio(requestedPath: string, maximumBytes: number): Promise<Buffer> {
  return withVerifiedAudio(requestedPath, maximumBytes, (handle) => handle.readFile())
}

/** Reads exactly `length` bytes at `position`; a short read means the file changed under us. */
async function readExactly(handle: fs.promises.FileHandle, position: number, length: number): Promise<Buffer> {
  const buffer = Buffer.alloc(length)
  let filled = 0
  while (filled < length) {
    const { bytesRead } = await handle.read(buffer, filled, length - filled, position + filled)
    if (bytesRead === 0) throw new Error('AI 音频资产文件在读取过程中发生变化')
    filled += bytesRead
  }
  return buffer
}

/**
 * The ranged counterpart of readBoundedAudio: the same ownership/reparse/nlink/TOCTOU
 * checks, magic-header inspection on the opening bytes, then only the selected slice.
 */
async function readBoundedAudioRange(
  requestedPath: string,
  maximumBytes: number,
  select: (totalBytes: number) => ByteRange | null,
): Promise<{ mimeType: AiAudioMimeType; totalBytes: number; bytes: Buffer }> {
  return withVerifiedAudio(requestedPath, maximumBytes, async (handle, totalBytes) => {
    const header = await readExactly(handle, 0, Math.min(12, totalBytes))
    const inspection = inspectAudio(header)
    const range = select(totalBytes)
    if (range && (!Number.isSafeInteger(range.start) || !Number.isSafeInteger(range.end) || range.start < 0 || range.end < range.start || range.end >= totalBytes)) {
      throw new Error('AI 音频资产读取范围无效')
    }
    return {
      mimeType: inspection.mimeType,
      totalBytes,
      bytes: range ? await readExactly(handle, range.start, range.end - range.start + 1) : Buffer.alloc(0),
    }
  })
}

export class AiAudioAssetStore {
  private readonly outputRoot: string
  private readonly now: () => Date
  private readonly randomBytes: (size: number) => Buffer
  private readonly maximumAudioBytes: number
  private readonly nativeOperations: AiAudioAssetStoreOptions['nativeOperations']
  private readonly locator: OwnedAssetLocator

  constructor(options: AiAudioAssetStoreOptions) {
    this.outputRoot = path.resolve(options.outputRoot)
    this.locator = new OwnedAssetLocator({ outputRoot: this.outputRoot, extensions: ['mp3', 'wav', 'ogg', 'm4a'], label: FILE_LABEL })
    this.now = options.now ?? (() => new Date())
    this.randomBytes = options.randomBytes ?? nodeRandomBytes
    this.maximumAudioBytes = options.maximumAudioBytes ?? DEFAULT_MAXIMUM_AUDIO_BYTES
    this.nativeOperations = options.nativeOperations
    if (!Number.isSafeInteger(this.maximumAudioBytes) || this.maximumAudioBytes < 1 || this.maximumAudioBytes > DEFAULT_MAXIMUM_AUDIO_BYTES) throw new Error('AI 音频大小上限配置无效')
  }

  async storeLocalFile(userId: number, sourcePath: string): Promise<AiStoredAudioAsset> {
    assertUserId(userId)
    if (!path.isAbsolute(sourcePath) || sourcePath.includes('\0')) throw new Error('本地音频路径无效')
    const bytes = await readBoundedAudio(sourcePath, this.maximumAudioBytes)
    const inspection = inspectAudio(bytes)
    return this.storeBytes(userId, bytes, inspection, scopedLocalAssetId(this.outputRoot, userId, bytes))
  }

  private async storeBytes(userId: number, bytes: Buffer, inspection: ReturnType<typeof inspectAudio>, preferredAssetId?: string): Promise<AiStoredAudioAsset> {
    const assetId = preferredAssetId ?? this.randomBytes(32).toString('base64url')
    assertAssetId(assetId)
    if (preferredAssetId) {
      const existing = await this.readMatchingContent(userId, assetId, bytes)
      if (existing) return existing
    }
    const fileName = `xingmang-${assetId}.${inspection.extension}`
    const accountRoot = path.join(this.outputRoot, `user-${userId}`)
    const directory = path.join(accountRoot, dateDirectoryName(this.now()))
    const filePath = path.join(directory, fileName)
    if (!pathIsWithin(this.outputRoot, filePath) || !pathIsWithin(accountRoot, filePath)) throw new Error('AI 音频输出路径越界')
    const temporaryPath = path.join(directory, `.${fileName}.${this.randomBytes(16).toString('hex')}.tmp`)
    let linked = false
    try {
      ensureSafeDataDirectory(this.outputRoot, FILE_LABEL)
      ensureSafeDataDirectory(accountRoot, FILE_LABEL)
      ensureSafeDataDirectory(directory, FILE_LABEL)
      const handle = await fs.promises.open(temporaryPath, 'wx', 0o600)
      try { await handle.writeFile(bytes); await handle.sync() } finally { await handle.close() }
      await fs.promises.link(temporaryPath, filePath)
      linked = true
      await fs.promises.rm(temporaryPath)
    } catch (error) {
      await fs.promises.rm(temporaryPath, { force: true }).catch(() => undefined)
      if (linked) await fs.promises.rm(filePath, { force: true }).catch(() => undefined)
      if ((error as NodeJS.ErrnoException).code === 'EEXIST' && preferredAssetId) {
        const existing = await this.readMatchingContent(userId, assetId, bytes)
        if (existing) return existing
        throw new Error('AI 音频内容摘要冲突')
      }
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new Error('AI 音频资产标识冲突，请重试')
      throw new Error('作品未能存入保存位置，请稍后重试；如持续失败，请联系客服', { cause: error })
    }
    this.locator.remember(userId, assetId, filePath)
    return {
      assetId,
      localUrl: `xingmang-asset://audio/${assetId}`,
      mimeType: inspection.mimeType,
      fileName,
      ...inspectAudioMetadata(bytes, inspection.mimeType),
    }
  }

  private async readMatchingContent(userId: number, assetId: string, bytes: Buffer): Promise<AiStoredAudioAsset | null> {
    try {
      const existing = await this.readOwned(userId, assetId)
      if (!existing.bytes.equals(bytes)) throw new Error('AI 音频内容摘要冲突')
      return existing.asset
    } catch (error) {
      if (error instanceof Error && error.message === MISSING_ASSET_MESSAGE) return null
      throw error
    }
  }

  async readOwnedMetadata(userId: number, assetId: string): Promise<AiStoredAudioAsset> {
    assertUserId(userId)
    assertAssetId(assetId)
    const filePath = await this.locateOwned(userId, assetId)
    try {
      return await withVerifiedAudio(filePath, this.maximumAudioBytes, async (handle, totalBytes) => {
        const { mimeType } = inspectAudio(await readExactly(handle, 0, Math.min(16, totalBytes)))
        const asset = { assetId, localUrl: `xingmang-asset://audio/${assetId}`, mimeType, fileName: path.basename(filePath) }
        if (mimeType === 'audio/mp4') {
          const boxes = await readIsoBmffMetadataBoxes(totalBytes, (offset, size) => readExactly(handle, offset, size))
          return boxes ? { ...asset, ...inspectAudioMetadata(Buffer.concat([boxes.ftyp, boxes.moov]), mimeType) } : asset
        }
        if (mimeType === 'audio/wav') {
          const prefix = await readExactly(handle, 0, Math.min(totalBytes, 64 * 1024))
          const durationSeconds = inspectWaveDurationSeconds(prefix, totalBytes)
          if (durationSeconds) return { ...asset, durationSeconds }
          // Unusual chunk order or a long ancillary chunk can put a required header outside the prefix.
          if (prefix.length < totalBytes) return { ...asset, ...inspectAudioMetadata(await handle.readFile(), mimeType) }
        }
        return asset
      })
    } catch (error) {
      throw this.missingIfGone(assetId, error)
    }
  }

  async readOwned(userId: number, assetId: string): Promise<AiAudioOwnedAssetRead> {
    assertUserId(userId)
    assertAssetId(assetId)
    const filePath = await this.locateOwned(userId, assetId)
    let bytes: Buffer
    try {
      bytes = await readBoundedAudio(filePath, this.maximumAudioBytes)
    } catch (error) {
      throw this.missingIfGone(assetId, error)
    }
    const inspection = inspectAudio(bytes)
    return {
      asset: {
        assetId,
        localUrl: `xingmang-asset://audio/${assetId}`,
        mimeType: inspection.mimeType,
        fileName: path.basename(filePath),
        ...inspectAudioMetadata(bytes, inspection.mimeType),
      },
      bytes,
    }
  }

  /**
   * Reads just the byte range `select` picks once the verified size is known,
   * for streaming synthesis and media playback without buffering the whole file.
   * Ownership, reparse, single-link, magic-byte and TOCTOU checks match `readOwned`.
   */
  async readOwnedRange(
    userId: number,
    assetId: string,
    select: (totalBytes: number) => ByteRange | null,
  ): Promise<AiAudioOwnedRangeRead> {
    assertUserId(userId)
    assertAssetId(assetId)
    const filePath = await this.locateOwned(userId, assetId)
    try {
      const { mimeType, totalBytes, bytes } = await readBoundedAudioRange(filePath, this.maximumAudioBytes, select)
      return { asset: { mimeType }, totalBytes, bytes }
    } catch (error) {
      throw this.missingIfGone(assetId, error)
    }
  }

  /**
   * Resolves the absolute path of an owned audio file after the same ownership
   * and reparse checks `readOwned` performs, for callers that must hand a path
   * to the OS rather than buffer the file. The path stays in the main process.
   */
  async resolveOwnedFilePath(userId: number, assetId: string): Promise<string> {
    assertUserId(userId)
    assertAssetId(assetId)
    const filePath = await this.locateOwned(userId, assetId)
    let stats: fs.Stats
    try {
      assertNoReparseComponents(path.dirname(filePath), FILE_LABEL)
      stats = await fs.promises.lstat(filePath)
    } catch (error) {
      throw this.missingIfGone(assetId, error)
    }
    if (!stats.isFile() || stats.isSymbolicLink() || stats.nlink !== 1) {
      throw new Error('AI 音频资产必须是单链接普通文件')
    }
    // Same final check as the video store: callers hand this path to the OS
    // (trash, reveal, canvas import), and the trash does not read the file first.
    let canonical: string
    try {
      canonical = await fs.promises.realpath(filePath)
    } catch (error) {
      throw this.missingIfGone(assetId, error)
    }
    if (!sameLocalPathIdentity(canonical, resolveRelocatedPath(filePath))) {
      throw new Error(`${FILE_LABEL}不能经过符号链接或目录联接`)
    }
    return filePath
  }

  /** Where the file is; every caller still runs the full file checks on it. */
  private async locateOwned(userId: number, assetId: string): Promise<string> {
    const filePath = await this.locator.locate(userId, assetId)
    if (!filePath) throw new Error(MISSING_ASSET_MESSAGE)
    return filePath
  }

  /** A located file that vanished before it was opened is a missing asset, not a raw file-system error. */
  private missingIfGone(assetId: string, error: unknown): unknown {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return error
    this.locator.forget(assetId)
    return new Error(MISSING_ASSET_MESSAGE)
  }

  async removeOwned(userId: number, assetId: string): Promise<void> {
    const filePath = await this.resolveOwnedFilePath(userId, assetId)
    await readBoundedAudio(filePath, this.maximumAudioBytes)
    await removeSafeDataFile(filePath, FILE_LABEL)
    this.locator.forget(assetId)
  }

  async listOwnedIndex(userId: number): Promise<AiAssetIndexEntry[]> {
    assertUserId(userId)
    return indexOwnedAssetFiles({
      accountRoot: path.join(this.outputRoot, `user-${userId}`),
      mediaType: 'audio',
      filePattern: /^xingmang-([A-Za-z0-9_-]{43})\.(mp3|wav|ogg|m4a)$/,
      label: FILE_LABEL,
      onFile: (assetId, filePath) => this.locator.remember(userId, assetId, filePath),
    })
  }

  async listOwned(userId: number, maximum = 500): Promise<AiStoredAudioAssetListItem[]> {
    assertUserId(userId)
    if (!Number.isSafeInteger(maximum) || maximum < 1 || maximum > 500) throw new Error('AI 音频列表数量无效')
    const accountRoot = path.join(this.outputRoot, `user-${userId}`)
    let entries: fs.Dirent[]
    try {
      assertNoReparseComponents(accountRoot, FILE_LABEL)
      entries = await fs.promises.readdir(accountRoot, { withFileTypes: true })
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
      throw new Error('无法读取 AI 音频资产目录')
    }
    if (entries.length > 4_096) throw new Error('AI 音频资产目录条目过多')
    const results: AiStoredAudioAssetListItem[] = []
    const seenContent = new Map<string, number>()
    for (const entry of entries.sort((left, right) => right.name.localeCompare(left.name))) {
      if (!entry.isDirectory() || entry.isSymbolicLink() || !DATE_DIRECTORY_PATTERN.test(entry.name)) continue
      const directory = path.join(accountRoot, entry.name)
      assertNoReparseComponents(directory, FILE_LABEL)
      const files = await fs.promises.readdir(directory, { withFileTypes: true })
      if (files.length > 4_096) throw new Error('AI 音频资产目录条目过多')
      for (const file of files.sort((left, right) => right.name.localeCompare(left.name))) {
        const match = file.name.match(/^xingmang-([A-Za-z0-9_-]{43})\.(mp3|wav|ogg|m4a)$/)
        if (!match || !file.isFile() || file.isSymbolicLink()) continue
        try {
          const filePath = path.join(directory, file.name)
          const bytes = await readBoundedAudio(filePath, this.maximumAudioBytes)
          const inspection = inspectAudio(bytes)
          const mediaMetadata = inspectAudioMetadata(bytes, inspection.mimeType)
          const canonicalAssetId = scopedLocalAssetId(this.outputRoot, userId, bytes)
          const stat = await fs.promises.lstat(filePath)
          const listedAsset = {
            assetId: match[1],
            localUrl: `xingmang-asset://audio/${match[1]}`,
            mimeType: inspection.mimeType,
            fileName: file.name,
            createdAt: stat.birthtime.toISOString(),
            mediaType: 'audio' as const,
            thumbnailUrl: `xingmang-asset://audio/${match[1]}`,
            ...mediaMetadata,
          }
          const existingIndex = seenContent.get(canonicalAssetId)
          if (existingIndex !== undefined) {
            if (listedAsset.assetId === canonicalAssetId) results[existingIndex] = listedAsset
            continue
          }
          seenContent.set(canonicalAssetId, results.length)
          results.push(listedAsset)
          if (results.length >= maximum) return results
        } catch { /* Damaged files stay hidden. */ }
      }
    }
    return results
  }

  async saveAs(userId: number, assetId: string, authorize?: () => void | Promise<void>): Promise<boolean> {
    if (!this.nativeOperations) throw new Error('当前环境不支持音频另存为')
    const owned = await this.readOwned(userId, assetId)
    const target = await this.nativeOperations.selectSavePath(owned.asset.fileName)
    if (!target) return false
    await authorize?.()
    if (!path.isAbsolute(target) || target.includes('\0')) throw new Error('音频另存地址无效')
    await writeAtomicSafeBinaryFile(target, owned.bytes, '音频另存文件', { mode: SAVED_COPY_FILE_MODE })
      .catch((error: unknown) => { throw new Error('音频另存失败，请检查目标目录写入权限', { cause: error }) })
    return true
  }

  async revealInFolder(userId: number, assetId: string, authorize?: () => void | Promise<void>): Promise<void> {
    if (!this.nativeOperations) throw new Error('当前环境不支持在文件夹中定位')
    await this.readOwnedMetadata(userId, assetId)
    // The path handed to the OS gets the same checks as every other one,
    // instead of a second pass over the date folders with a synchronous
    // exists check in each.
    const filePath = await this.resolveOwnedFilePath(userId, assetId)
    await authorize?.()
    await this.nativeOperations.revealInFolder(filePath)
  }

  async contextMenu(userId: number, assetId: string, authorize?: () => void | Promise<void>): Promise<void> {
    if (!this.nativeOperations) throw new Error('当前环境不支持音频右键菜单')
    await this.readOwnedMetadata(userId, assetId)
    await this.nativeOperations.showContextMenu([
      { id: 'save-as', label: '音频另存为', run: async () => { await this.saveAs(userId, assetId, authorize) } },
      { id: 'reveal-in-folder', label: '在文件夹中显示', run: () => this.revealInFolder(userId, assetId, authorize) },
    ])
  }
}
