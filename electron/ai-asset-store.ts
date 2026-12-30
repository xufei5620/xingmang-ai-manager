import fs from 'node:fs'
import path from 'node:path'
import { createHash, randomBytes as nodeRandomBytes } from 'node:crypto'
import { lookup as nodeLookup } from 'node:dns/promises'
import https from 'node:https'
import { BlockList, isIP, type LookupFunction } from 'node:net'
import { Readable } from 'node:stream'
import {
  assertNoReparseComponents,
  assertSafeDataFile,
  ensureSafeDataDirectory,
  removeSafeDataFile,
  writeAtomicSafeBinaryFile,
} from './safe-local-data'
import { sameLocalPathIdentity } from './path-identity'
import { resolveRelocatedPath } from './relocated-folders'
import { scopedLocalAssetId } from './content-addressed-asset'
import { indexOwnedAssetFiles, type AiAssetIndexEntry } from './ai-asset-index'
import { OwnedAssetLocator } from './ai-asset-locator'
import { assetPublicationDirectory, resumeAssetPublication, storeAssetBytes, type AssetPublicationWarning } from './ai-asset-publication'
import { missingAiAssetMessages } from './ai-asset-missing'
import { readBoundedResponseBytes } from './bounded-response'
import { describeInsufficientDiskSpace, paidGenerationMinimumFreeBytes, readDiskSpace, type DiskSpaceReading } from './disk-space'
import { fetchWithRedirectAllowlist } from './redirect-allowlist-fetch'

export const DEFAULT_MAXIMUM_IMAGE_BYTES = 64 * 1024 * 1024
const MAXIMUM_VIDEO_INPUT_IMAGE_BYTES = 8 * 1024 * 1024
const DEFAULT_DOWNLOAD_TIMEOUT_MS = 120_000
// 中转回的是临时链接时，链接给出来那一刻图可能还没放好：11-25 一位客户的改图，链接到手约 2 秒去下就失败了，
// 同一个人几分钟前同样的链接都下成功了（服务端查的渠道 75）。图已经扣过费，再下一次不花钱，所以隔一会儿再试，
// 整个过程仍算在 downloadTimeoutMs 里，不会比原来等得更久。
const DEFAULT_DOWNLOAD_RETRY_DELAYS_MS: readonly number[] = [2_000, 5_000, 10_000, 20_000]
const MAXIMUM_DOWNLOAD_RETRIES = 8
// 链接可能还没生效（404、403）、对方一时忙（408、425、429、5xx）：过一会儿再要多半就有了。别的状态码是对方说清楚了不给，再要也一样。
const RETRYABLE_DOWNLOAD_STATUSES = new Set([403, 404, 408, 425, 429])
const MAXIMUM_REMOTE_URL_LENGTH = 4_096
const MAXIMUM_REDIRECTS = 3
const MAXIMUM_REVISED_PROMPT_LENGTH = 40_000
const ASSET_ID_PATTERN = /^[A-Za-z0-9_-]{43}$/
const DATE_DIRECTORY_PATTERN = /^\d{4}-\d{2}-\d{2}$/
const FILE_LABEL = 'AI 图片资产'
const MISSING_ASSET_MESSAGE = missingAiAssetMessages.image
// 另存出去的是用户自己的文件，不是本程序的私有数据：权限位照原来 writeFile 在常见 umask
// 下的结果给 0o644，不用原子写默认的 0o600。
const SAVED_COPY_FILE_MODE = 0o644
const PROXY_AWARE_IMAGE_HOSTS = new Set(['imgen.x.ai'])
const AI_ASSET_DOWNLOAD_ERROR_CODE = 'AI_IMAGE_DOWNLOAD_FAILED'
const PNG_END_CHUNK = Buffer.from('0000000049454e44ae426082', 'hex')
// 图片已经校验过、往保存位置写的那一步没成：只有这一种值得把字节暂存下来（见 keepUnsaved）。
const AI_ASSET_WRITE_FAILED_ERROR_CODE = 'AI_IMAGE_WRITE_FAILED'
/** 生成前试写失败时挂在错误上的 code，与「已生成但保存失败」那类扣过费的错误区分开。 */
export const AI_OUTPUT_UNWRITABLE_ERROR_CODE = 'AI_OUTPUT_UNWRITABLE'
/** 付过钱的图已在盘上，等原件完成保存或从暂存补存，生图那边据此提示不要重复生成。 */
export const AI_IMAGE_KEPT_UNSAVED_ERROR_CODE = 'AI_IMAGE_KEPT_UNSAVED'
/**
 * 同上，但暂存文件夹也写不进、只留在内存里：一退出就没了，生图那边要多说一句「先别退出」
 * （11-18 复核 A02，总单 #61）。
 */
export const AI_IMAGE_KEPT_IN_MEMORY_ERROR_CODE = 'AI_IMAGE_KEPT_IN_MEMORY'
const DEFAULT_UNWRITABLE_GUIDANCE = '请联系客服协助处理。'

const blockedIpv4Addresses = new BlockList()
for (const [address, prefix] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
] as const) blockedIpv4Addresses.addSubnet(address, prefix, 'ipv4')
const blockedIpv6Addresses = new BlockList()
for (const [address, prefix] of [
  ['::', 128],
  ['::1', 128],
  ['::ffff:0:0', 96],
  ['100::', 64],
  ['2001:db8::', 32],
  ['fc00::', 7],
  ['fe80::', 10],
  ['ff00::', 8],
] as const) blockedIpv6Addresses.addSubnet(address, prefix, 'ipv6')

export interface AiStoredAsset {
  assetId: string
  localUrl: string
  mimeType: 'image/png' | 'image/jpeg' | 'image/webp'
  width?: number
  height?: number
  fileName: string
  revisedPrompt?: string
}

export interface AiAssetMetadata {
  revisedPrompt?: string
}

export interface AiRemoteDownloadOptions {
  /**
   * false：只要一次，失败就交回。客户点「重新下载」时用：出图那一轮已经隔 2、5、10、20 秒再要过了，
   * 这时再回 404 多半是链接过期了，不该让客户再白等 37 秒。缺省照旧自动再要。
   */
  retry?: boolean
}

export interface AiOwnedAssetRead {
  asset: AiStoredAsset
  bytes: Buffer
}

export interface AiAssetListQuery {
  offset?: number
  limit?: number
  mediaType?: 'all' | 'image'
  search?: string
}

export interface AiAssetListPage {
  items: Array<AiStoredAsset & { createdAt: string; mediaType: 'image'; thumbnailUrl: string }>
  offset: number
  limit: number
  total: number
  hasMore: boolean
}

export interface AiAssetContextMenuItem {
  id: 'copy' | 'save-as' | 'reveal-in-folder'
  label: string
  run(): Promise<void>
}

export interface AiAssetNativeOperations {
  copyImage(bytes: Buffer, mimeType: AiStoredAsset['mimeType']): void | Promise<void>
  selectSavePath(suggestedFileName: string): Promise<string | null>
  revealInFolder(filePath: string): void | Promise<void>
  showContextMenu(items: readonly AiAssetContextMenuItem[]): void | Promise<void>
}

export type AiAssetDnsLookup = (hostname: string) => Promise<readonly string[]>
export type AiAssetFetch = (
  input: string,
  init: RequestInit,
  resolvedAddresses: readonly string[],
) => Promise<Response>
export type AiAssetProxyFetch = (input: string, init: RequestInit) => Promise<Response>
/** 暂存收在哪：disk = 软件自己的数据文件夹（重开还在），memory = 只在内存里（退出就没了）。 */
export type AiImageKeptPlace = 'disk' | 'memory'

/** The existing two-argument handoff forwards this view unchanged, including from project stores. */
export type UnsavedImageBytes = Buffer & { readonly publishedAssetId?: string }

export interface AiAssetStoreOptions {
  outputRoot: string
  /** Private main-process journal directory for isolated store fixtures. */
  publicationDirectory?: string
  onPublicationRecordUnavailable?: AssetPublicationWarning
  fetchImpl?: AiAssetFetch
  trustedProxyFetchImpl?: AiAssetProxyFetch
  dnsLookup?: AiAssetDnsLookup
  nativeOperations?: Partial<AiAssetNativeOperations>
  now?: () => Date
  randomBytes?: (size: number) => Buffer
  maximumImageBytes?: number
  downloadTimeoutMs?: number
  /** 下载一次没成、还能再试时，第几次重试前等多久；用完或总时长到了就不再试。测试里换成很短的。 */
  downloadRetryDelaysMs?: readonly number[]
  /**
   * 保存位置写不进时「下一步怎么办」那半句。「文档」下的全局保存位置和画布项目自己的
   * 文件夹，用户能做的事不一样，只有宿主知道这个 store 落在哪。
   */
  unwritableGuidance?: string
  /** 量保存位置所在盘还剩多少；测试里换成假的。读不到返回 null，照常放行（同 disk-space.ts）。 */
  readDiskSpace?: (target: string) => Promise<DiskSpaceReading | null>
  /**
   * 付过钱的图（生图回来的 base64 和下载下来的图）存不进保存位置时，把字节交给它先暂存，
   * 腾出空间后再补存（深查 S-1，ai-unsaved-image-stash.ts）。只管扣过费的那两条路：本机导入的
   * 原文件还在客户手里，不用替它留一份。回 'disk' 表示收在盘上，抛出去的错误换成
   * AI_IMAGE_KEPT_UNSAVED_ERROR_CODE；回 'memory' 表示只留在内存里，换成 AI_IMAGE_KEPT_IN_MEMORY_ERROR_CODE；
   * 回 null 或它自己出错，照旧是写不进去那个错误。
   */
  keepUnsaved?: (userId: number, bytes: UnsavedImageBytes) => Promise<AiImageKeptPlace | null>
}

interface OwnedAssetRecord {
  userId: number
  filePath: string
  asset: AiStoredAsset
}

interface ImageInspection {
  mimeType: AiStoredAsset['mimeType']
  extension: 'png' | 'jpg' | 'webp'
  width?: number
  height?: number
}

/**
 * Prove that a directory accepts a new file right now by creating and removing
 * one. Permission bits and ACL inspection cannot answer this on their own:
 * Windows virtualization, inherited deny entries, read-only media and a full
 * disk all pass a metadata check and still refuse the write. The probe name is
 * random and opened with O_EXCL, so a pre-planted file or symlink at that name
 * makes the probe fail instead of being followed (AGENTS.md I8).
 */
async function probeDirectoryWritable(
  directory: string,
  label: string,
  randomBytes: (size: number) => Buffer = nodeRandomBytes,
): Promise<void> {
  ensureSafeDataDirectory(directory, label)
  const probePath = path.join(directory, `.write-check-${randomBytes(16).toString('hex')}.tmp`)
  let created = false
  try {
    const handle = await fs.promises.open(probePath, 'wx', 0o600)
    created = true
    try {
      await handle.writeFile('ok')
    } finally {
      await handle.close()
    }
  } finally {
    if (created) await fs.promises.rm(probePath, { force: true }).catch(() => undefined)
  }
}

function assertUserId(userId: number): void {
  if (!Number.isInteger(userId) || userId <= 0) throw new Error('AI 图片账号标识格式错误')
}

function assertAssetId(assetId: string): void {
  if (!ASSET_ID_PATTERN.test(assetId)) throw new Error('AI 图片资产标识无效')
}

function normalizeRevisedPrompt(meta: AiAssetMetadata | undefined): string | undefined {
  const value = meta?.revisedPrompt
  if (value === undefined || value === '') return undefined
  if (typeof value !== 'string' || value.length > MAXIMUM_REVISED_PROMPT_LENGTH || value.includes('\0')) {
    throw new Error('AI 图片修订提示词格式错误')
  }
  return value
}

function dateDirectoryName(date: Date): string {
  if (Number.isNaN(date.getTime())) throw new Error('AI 图片保存日期无效')
  const year = String(date.getFullYear()).padStart(4, '0')
  const month = String(date.getMonth() + 1).padStart(2, '0')
  const day = String(date.getDate()).padStart(2, '0')
  return `${year}-${month}-${day}`
}

function pathIsWithin(parent: string, candidate: string): boolean {
  const relative = path.relative(path.resolve(parent), path.resolve(candidate))
  return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative))
}

function publicAsset(assetId: string, inspection: ImageInspection, revisedPrompt?: string): AiStoredAsset {
  const fileName = `xingmang-${assetId}.${inspection.extension}`
  return {
    assetId,
    localUrl: `xingmang-asset://image/${assetId}`,
    mimeType: inspection.mimeType,
    ...(inspection.width ? { width: inspection.width } : {}),
    ...(inspection.height ? { height: inspection.height } : {}),
    fileName,
    ...(revisedPrompt ? { revisedPrompt } : {}),
  }
}

function pngInspection(bytes: Buffer): ImageInspection | null {
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  if (bytes.length < 24 || !bytes.subarray(0, 8).equals(signature) || bytes.toString('ascii', 12, 16) !== 'IHDR') return null
  const width = bytes.readUInt32BE(16)
  const height = bytes.readUInt32BE(20)
  return { mimeType: 'image/png', extension: 'png', ...(width && height ? { width, height } : {}) }
}

function jpegDimensions(bytes: Buffer): { width: number; height: number } | null {
  let offset = 2
  while (offset + 3 < bytes.length) {
    if (bytes[offset] !== 0xff) {
      offset += 1
      continue
    }
    // The last FF in a run introduces the marker. All earlier ones are fill.
    while (offset < bytes.length && bytes[offset] === 0xff) offset += 1
    if (offset >= bytes.length) break
    const marker = bytes[offset++]
    if (marker === 0xd8 || marker === 0xd9 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue
    if (offset + 2 > bytes.length) break
    const length = bytes.readUInt16BE(offset)
    if (length < 2 || offset + length > bytes.length) break
    const isStartOfFrame = (marker >= 0xc0 && marker <= 0xc3)
      || (marker >= 0xc5 && marker <= 0xc7)
      || (marker >= 0xc9 && marker <= 0xcb)
      || (marker >= 0xcd && marker <= 0xcf)
    if (isStartOfFrame && length >= 7) {
      const height = bytes.readUInt16BE(offset + 3)
      const width = bytes.readUInt16BE(offset + 5)
      return width && height ? { width, height } : null
    }
    offset += length
  }
  return null
}

function jpegInspection(bytes: Buffer): ImageInspection | null {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8 || bytes[bytes.length - 2] !== 0xff || bytes[bytes.length - 1] !== 0xd9) return null
  const dimensions = jpegDimensions(bytes)
  return { mimeType: 'image/jpeg', extension: 'jpg', ...(dimensions ?? {}) }
}

function webpDimensions(bytes: Buffer): { width: number; height: number } | null {
  const end = Math.min(bytes.length, bytes.readUInt32LE(4) + 8)
  let offset = 12
  while (offset + 8 <= end) {
    const chunk = bytes.toString('latin1', offset, offset + 4)
    const size = bytes.readUInt32LE(offset + 4)
    const data = offset + 8
    if (data + size > end) return null
    if (chunk === 'VP8X' && size >= 10) {
      return { width: 1 + bytes.readUIntLE(data + 4, 3), height: 1 + bytes.readUIntLE(data + 7, 3) }
    }
    if (chunk === 'VP8 ' && size >= 10 && bytes[data + 3] === 0x9d && bytes[data + 4] === 0x01 && bytes[data + 5] === 0x2a) {
      return { width: bytes.readUInt16LE(data + 6) & 0x3fff, height: bytes.readUInt16LE(data + 8) & 0x3fff }
    }
    if (chunk === 'VP8L' && size >= 5 && bytes[data] === 0x2f) {
      const dimensions = bytes.readUInt32LE(data + 1)
      return { width: 1 + (dimensions & 0x3fff), height: 1 + ((dimensions >>> 14) & 0x3fff) }
    }
    // RIFF pads an odd chunk to the next even byte, outside the declared size.
    offset = data + size + (size % 2)
  }
  return null
}

function webpInspection(bytes: Buffer): ImageInspection | null {
  if (bytes.length < 20 || bytes.toString('ascii', 0, 4) !== 'RIFF' || bytes.toString('ascii', 8, 12) !== 'WEBP') return null
  const dimensions = webpDimensions(bytes)
  return { mimeType: 'image/webp', extension: 'webp', ...(dimensions ?? {}) }
}

function normalizeDeclaredMime(value: string | null | undefined): string | null {
  const mime = value?.split(';', 1)[0].trim().toLowerCase()
  return mime || null
}

export function inspectAiImage(bytes: Buffer, declaredMime?: string | null): ImageInspection {
  const inspection = pngInspection(bytes) ?? jpegInspection(bytes) ?? webpInspection(bytes)
  if (!inspection) throw new Error('图片内容无效，仅支持 PNG、JPEG 或 WebP')
  const normalizedMime = normalizeDeclaredMime(declaredMime)
  if (
    normalizedMime
    && normalizedMime !== 'application/octet-stream'
    && normalizedMime !== inspection.mimeType
    && !(normalizedMime === 'image/jpg' && inspection.mimeType === 'image/jpeg')
  ) {
    throw new Error('图片响应 MIME 与实际内容不一致')
  }
  return inspection
}

// Local assets and reference previews can be inspected from headers alone.
// The paid link, however, is released after delivery. Check its end first,
// even when the server gives no Content-Length. JPEG already requires EOI.
export function assertCompleteImageDownload(bytes: Buffer, declaredMime: string | null): void {
  const { mimeType } = inspectAiImage(bytes, declaredMime)
  if (mimeType === 'image/png' && !bytes.subarray(-PNG_END_CHUNK.length).equals(PNG_END_CHUNK)) {
    throw new Error('图片下载内容不完整')
  }
  if (mimeType === 'image/webp' && bytes.readUInt32LE(4) + 8 > bytes.length) {
    throw new Error('图片下载内容不完整')
  }
}

function decodedBase64Size(value: string): number {
  if (!value || value.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(value)) {
    throw new Error('图片 base64 数据格式错误')
  }
  const padding = value.endsWith('==') ? 2 : value.endsWith('=') ? 1 : 0
  return (value.length / 4) * 3 - padding
}

export function parseBase64Image(value: string, maximumBytes: number): { bytes: Buffer; declaredMime: string | null } {
  let payload = value
  let declaredMime: string | null = null
  if (value.startsWith('data:')) {
    const match = value.match(/^data:([^;,]+);base64,([A-Za-z0-9+/]*={0,2})$/)
    if (!match) throw new Error('图片 data URL 格式错误')
    declaredMime = normalizeDeclaredMime(match[1])
    if (!['image/png', 'image/jpeg', 'image/jpg', 'image/webp'].includes(declaredMime ?? '')) {
      throw new Error('图片 data URL 类型不受支持')
    }
    payload = match[2]
  }
  if (decodedBase64Size(payload) > maximumBytes) throw new Error('单张图片超过 64 MB 安全上限')
  const bytes = Buffer.from(payload, 'base64')
  if (bytes.length === 0 || bytes.length > maximumBytes) throw new Error('单张图片超过 64 MB 安全上限')
  return { bytes, declaredMime }
}

function normalizeIpAddress(address: string): { address: string; family: 'ipv4' | 'ipv6' } | null {
  const withoutZone = address.split('%', 1)[0]
  const version = isIP(withoutZone)
  if (version === 4) return { address: withoutZone, family: 'ipv4' }
  if (version === 6) return { address: withoutZone, family: 'ipv6' }
  return null
}

export function isPublicAiAssetAddress(address: string): boolean {
  const parsed = normalizeIpAddress(address)
  if (!parsed) return false
  return parsed.family === 'ipv4'
    ? !blockedIpv4Addresses.check(parsed.address, 'ipv4')
    : !blockedIpv6Addresses.check(parsed.address, 'ipv6')
}

export function validateAiAssetRemoteUrl(value: string): URL {
  if (typeof value !== 'string' || value.length === 0 || value.length > MAXIMUM_REMOTE_URL_LENGTH) {
    throw new Error('图片远程地址格式错误')
  }
  let parsed: URL
  try {
    parsed = new URL(value)
  } catch {
    throw new Error('图片远程地址格式错误')
  }
  if (
    parsed.protocol !== 'https:'
    || parsed.username !== ''
    || parsed.password !== ''
    || parsed.hostname === ''
    || parsed.hash !== ''
    || parsed.hostname.toLowerCase() === 'localhost'
    || parsed.hostname.toLowerCase().endsWith('.localhost')
  ) {
    throw new Error('图片远程地址必须是公开且不含凭据的 HTTPS 地址')
  }
  return parsed
}

/** 下载失败最后交出去的错误上带的东西：试了几次、链接在哪个域名、底层的网络错误码。只进日志，不上屏。 */
export interface AiAssetDownloadFailureDetail {
  attempts: number
  host?: string
  networkCode?: string
  /** 最后一次对方回的状态码；连不上、超时这类没有。「重新下载」靠它认链接是不是已经失效（404、410）。 */
  httpStatus?: number
}

// Failures marked here may clear up on their own; everything else is final.
// A WeakSet keeps the mark off the error objects themselves, some of which
// (an abort reason, a fetch error) are not ours to reshape.
const retryableDownloadFailures = new WeakSet<object>()

function retryableDownloadFailure(error: unknown): Error {
  const failure = error instanceof Error ? error : new Error(String(error))
  retryableDownloadFailures.add(failure)
  return failure
}

function isRetryableDownloadFailure(error: unknown): boolean {
  return typeof error === 'object' && error !== null && retryableDownloadFailures.has(error)
}

function remoteHostOf(url: string): string | undefined {
  try {
    return new URL(url).hostname.toLowerCase() || undefined
  } catch {
    return undefined
  }
}

function downloadFailure(error: unknown, url: string, attempts: number): Error {
  const failure = new Error(error instanceof Error ? error.message : '图片下载失败')
  const host = remoteHostOf(url)
  const code = error && typeof error === 'object' ? (error as { code?: unknown }).code : undefined
  const networkCode = typeof code === 'string' && /^[A-Z][A-Z0-9_]{1,63}$/.test(code) ? code : undefined
  const status = error && typeof error === 'object' ? (error as { httpStatus?: unknown }).httpStatus : undefined
  const httpStatus = typeof status === 'number' && Number.isSafeInteger(status) && status >= 100 && status <= 599 ? status : undefined
  const detail: AiAssetDownloadFailureDetail = {
    attempts,
    ...(host ? { host } : {}),
    ...(networkCode ? { networkCode } : {}),
    ...(httpStatus ? { httpStatus } : {}),
  }
  return Object.assign(failure, { code: AI_ASSET_DOWNLOAD_ERROR_CODE, ...detail })
}

/** 生图那边记日志时取：不是下载失败返回 null。 */
export function describeAiAssetDownloadFailure(error: unknown): AiAssetDownloadFailureDetail | null {
  if (!error || typeof error !== 'object' || (error as { code?: unknown }).code !== AI_ASSET_DOWNLOAD_ERROR_CODE) return null
  const { attempts, host, networkCode, httpStatus } = error as { attempts?: unknown; host?: unknown; networkCode?: unknown; httpStatus?: unknown }
  return {
    attempts: typeof attempts === 'number' && Number.isSafeInteger(attempts) && attempts > 0 ? attempts : 1,
    ...(typeof host === 'string' ? { host } : {}),
    ...(typeof networkCode === 'string' ? { networkCode } : {}),
    ...(typeof httpStatus === 'number' ? { httpStatus } : {}),
  }
}

function waitBeforeDownloadRetry(delayMs: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, delayMs)
    timer.unref?.()
  })
}

async function defaultDnsLookup(hostname: string): Promise<readonly string[]> {
  const literal = hostname.startsWith('[') && hostname.endsWith(']') ? hostname.slice(1, -1) : hostname
  if (isIP(literal)) return [literal]
  return (await nodeLookup(hostname, { all: true, verbatim: true })).map((entry) => entry.address)
}

async function assertPublicRemoteHost(url: URL, dnsLookup: AiAssetDnsLookup): Promise<readonly string[]> {
  let addresses: readonly string[]
  try {
    addresses = await dnsLookup(url.hostname)
  } catch (error) {
    // 解析不出来多半是一时的（断网一下、DNS 慢）；解析到私网是另一回事，下面照拒不重试。
    throw retryableDownloadFailure(error)
  }
  if (!addresses.length || addresses.some((address) => !isPublicAiAssetAddress(address))) {
    throw new Error('图片远程地址解析到私网、回环或保留地址')
  }
  return addresses
}

async function defaultPinnedAiAssetFetch(
  input: string,
  init: RequestInit,
  resolvedAddresses: readonly string[],
): Promise<Response> {
  const candidates = resolvedAddresses
    .map(normalizeIpAddress)
    .filter((entry): entry is NonNullable<ReturnType<typeof normalizeIpAddress>> => Boolean(entry))
  if (!candidates.length) throw new Error('图片远程地址没有可用的公网解析结果')
  const lookup: LookupFunction = (_hostname, lookupOptions, callback) => {
    const requestedFamily = Number(lookupOptions.family || 0)
    const eligible = requestedFamily === 4 || requestedFamily === 6
      ? candidates.filter((entry) => entry.family === `ipv${requestedFamily}`)
      : candidates
    const selected = eligible[0]
    if (!selected) {
      callback(Object.assign(new Error('图片远程地址没有匹配的公网解析结果'), { code: 'ENOTFOUND' }), '', 0)
      return
    }
    const family = selected.family === 'ipv4' ? 4 : 6
    if (lookupOptions.all) callback(null, eligible.map((entry) => ({
      address: entry.address,
      family: entry.family === 'ipv4' ? 4 : 6,
    })))
    else callback(null, selected.address, family)
  }

  return new Promise<Response>((resolve, reject) => {
    const request = https.request(input, {
      method: init.method ?? 'GET',
      headers: Object.fromEntries(new Headers(init.headers).entries()),
      signal: init.signal ?? undefined,
      agent: false,
      lookup,
    }, (response) => {
      const headers = new Headers()
      for (const [name, value] of Object.entries(response.headers)) {
        if (Array.isArray(value)) value.forEach((entry) => headers.append(name, entry))
        else if (value !== undefined) headers.set(name, String(value))
      }
      resolve(new Response(Readable.toWeb(response) as ReadableStream<Uint8Array>, {
        status: response.statusCode ?? 500,
        statusText: response.statusMessage,
        headers,
      }))
    })
    request.once('error', reject)
    request.end()
  })
}

/**
 * The fetch the redirect helper calls for every hop, choosing per hop by that hop's own host
 * so a redirect can neither escape the DNS pin nor borrow the proxy-aware path.
 */
function imageHopFetch(
  fetchImpl: AiAssetFetch,
  trustedProxyFetchImpl: AiAssetProxyFetch,
  dnsLookup: AiAssetDnsLookup,
): typeof globalThis.fetch {
  return async (input, init = {}) => {
    const hop = new URL(input instanceof Request ? input.url : input)
    // imgen.x.ai is the xAI API's observed result host. Let Electron's
    // proxy-aware network stack resolve this exact HTTPS host so Fake-IP
    // proxies work regardless of their virtual address range. Every other
    // host remains DNS-pinned and private-address-blocked.
    if (PROXY_AWARE_IMAGE_HOSTS.has(hop.hostname.toLowerCase())) {
      return trustedProxyFetchImpl(hop.href, init).catch((error: unknown) => { throw retryableDownloadFailure(error) })
    }
    const addresses = await assertPublicRemoteHost(hop, dnsLookup)
    return fetchImpl(hop.href, init, addresses).catch((error: unknown) => { throw retryableDownloadFailure(error) })
  }
}

async function fetchRemoteImage(
  sourceUrl: string,
  fetchImpl: AiAssetFetch,
  trustedProxyFetchImpl: AiAssetProxyFetch,
  dnsLookup: AiAssetDnsLookup,
  maximumBytes: number,
  timeoutMs: number,
): Promise<{ bytes: Buffer; declaredMime: string | null }> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  timer.unref?.()
  try {
    const response = await fetchWithRedirectAllowlist(sourceUrl, {
      method: 'GET',
      headers: { Accept: 'image/png,image/jpeg,image/webp' },
      signal: controller.signal,
    }, imageHopFetch(fetchImpl, trustedProxyFetchImpl, dnsLookup), {
      label: '图片下载',
      maximumRedirects: MAXIMUM_REDIRECTS,
      validate: validateAiAssetRemoteUrl,
      messages: {
        loop: '图片下载发生循环重定向',
        bypass: '图片下载绕过了受限重定向策略',
      },
    })
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined)
      const failure = Object.assign(new Error(`图片下载失败，服务返回 ${response.status}`), { httpStatus: response.status })
      throw RETRYABLE_DOWNLOAD_STATUSES.has(response.status) || response.status >= 500 ? retryableDownloadFailure(failure) : failure
    }
    const contentType = normalizeDeclaredMime(response.headers.get('content-type'))
    if (contentType && !['image/png', 'image/jpeg', 'image/jpg', 'image/webp', 'application/octet-stream'].includes(contentType)) {
      await response.body?.cancel().catch(() => undefined)
      throw new Error('图片下载响应类型不受支持')
    }
    const oversize = new Error('单张图片超过 64 MB 安全上限')
    let bytes: Buffer
    try {
      bytes = await readBoundedResponseBytes(response, maximumBytes, '图片下载', {
        oversizeError: () => oversize,
        guard: { signal: controller.signal },
        requireNonEmpty: { missingBodyMessage: '图片下载响应没有内容', emptyMessage: '图片下载响应为空' },
      })
      assertCompleteImageDownload(bytes, contentType)
    } catch (error) {
      // 临时链接可能先回半张图、空内容或错误页。只重试下载，不再发起生成。太大是图本身的事，再要也一样大。
      throw error === oversize ? error : retryableDownloadFailure(error)
    }
    return { bytes, declaredMime: contentType }
  } catch (error) {
    if (controller.signal.aborted) throw retryableDownloadFailure(new Error('图片下载超时'))
    throw error
  } finally {
    clearTimeout(timer)
  }
}

export async function readBoundedOwnedFile(requestedPath: string, maximumBytes: number, directoryAlreadyChecked = false): Promise<Buffer> {
  // 「文档」被搬到别的盘时按实际位置核对，否则 realpath 与原路径永远对不上（relocated-folders.ts）。
  const filePath = resolveRelocatedPath(requestedPath)
  if (!directoryAlreadyChecked) assertNoReparseComponents(filePath, FILE_LABEL)
  const handle = await fs.promises.open(filePath, 'r')
  try {
    const before = await handle.stat({ bigint: true })
    if (!before.isFile() || before.nlink !== 1n || before.size <= 0n || before.size > BigInt(maximumBytes)) {
      throw new Error('AI 图片资产文件无效或超过安全上限')
    }
    const current = await fs.promises.lstat(filePath, { bigint: true })
    const canonical = await fs.promises.realpath(filePath)
    if (!current.isFile() || current.isSymbolicLink() || current.nlink !== 1n || current.dev !== before.dev || current.ino !== before.ino
      || !sameLocalPathIdentity(canonical, filePath)) {
      throw new Error('AI 图片资产文件在读取前发生变化')
    }
    const bytes = await handle.readFile()
    const after = await handle.stat({ bigint: true })
    if (after.size !== before.size || after.mtimeNs !== before.mtimeNs || after.ctimeNs !== before.ctimeNs) {
      throw new Error('AI 图片资产文件在读取过程中发生变化')
    }
    return bytes
  } finally {
    await handle.close()
  }
}

export class AiAssetStore {
  private readonly outputRoot: string
  private readonly publicationDirectory?: string
  private readonly onPublicationRecordUnavailable?: AssetPublicationWarning
  private readonly fetchImpl: AiAssetFetch
  private readonly trustedProxyFetchImpl: AiAssetProxyFetch
  private readonly dnsLookup: AiAssetDnsLookup
  private readonly nativeOperations: Partial<AiAssetNativeOperations>
  private readonly now: () => Date
  private readonly randomBytes: (size: number) => Buffer
  private readonly maximumImageBytes: number
  private readonly downloadTimeoutMs: number
  private readonly downloadRetryDelaysMs: readonly number[]
  private readonly unwritableGuidance: string
  private readonly readDiskSpace: (target: string) => Promise<DiskSpaceReading | null>
  private readonly keepUnsaved: AiAssetStoreOptions['keepUnsaved']
  private readonly records = new Map<string, OwnedAssetRecord>()
  private readonly locator: OwnedAssetLocator

  constructor(options: AiAssetStoreOptions) {
    this.outputRoot = path.resolve(options.outputRoot)
    this.publicationDirectory = assetPublicationDirectory(options.publicationDirectory)
    this.onPublicationRecordUnavailable = options.onPublicationRecordUnavailable
    this.fetchImpl = options.fetchImpl ?? defaultPinnedAiAssetFetch
    this.trustedProxyFetchImpl = options.trustedProxyFetchImpl ?? ((input, init) => fetch(input, init))
    this.dnsLookup = options.dnsLookup ?? defaultDnsLookup
    this.nativeOperations = options.nativeOperations ?? {}
    this.now = options.now ?? (() => new Date())
    this.randomBytes = options.randomBytes ?? nodeRandomBytes
    this.maximumImageBytes = options.maximumImageBytes ?? DEFAULT_MAXIMUM_IMAGE_BYTES
    this.downloadTimeoutMs = options.downloadTimeoutMs ?? DEFAULT_DOWNLOAD_TIMEOUT_MS
    this.downloadRetryDelaysMs = [...(options.downloadRetryDelaysMs ?? DEFAULT_DOWNLOAD_RETRY_DELAYS_MS)]
    this.unwritableGuidance = options.unwritableGuidance ?? DEFAULT_UNWRITABLE_GUIDANCE
    this.readDiskSpace = options.readDiskSpace ?? ((target) => readDiskSpace(target))
    this.keepUnsaved = options.keepUnsaved
    this.locator = new OwnedAssetLocator({ outputRoot: this.outputRoot, extensions: ['png', 'jpg', 'webp'], label: FILE_LABEL })
    if (!Number.isInteger(this.maximumImageBytes) || this.maximumImageBytes < 1 || this.maximumImageBytes > DEFAULT_MAXIMUM_IMAGE_BYTES) {
      throw new Error('AI 图片大小上限配置无效')
    }
    if (!Number.isInteger(this.downloadTimeoutMs) || this.downloadTimeoutMs < 1 || this.downloadTimeoutMs > 10 * 60_000) {
      throw new Error('AI 图片下载超时配置无效')
    }
    if (this.downloadRetryDelaysMs.length > MAXIMUM_DOWNLOAD_RETRIES
      || this.downloadRetryDelaysMs.some((delay) => !Number.isInteger(delay) || delay < 0 || delay > 10 * 60_000)) {
      throw new Error('AI 图片下载重试配置无效')
    }
  }

  /**
   * Create the user-visible image directory during application startup.
   * Persistence still performs the same checks immediately before writing so
   * a directory replaced after startup cannot weaken the path safety boundary.
   */
  ensureOutputDirectory(): void {
    try {
      ensureSafeDataDirectory(this.outputRoot, FILE_LABEL)
    } catch {
      throw new Error('AI 作品保存位置创建失败，请稍后重试；如持续失败，请联系客服')
    }
  }

  /**
   * Called before a paid generation request is sent. Images and videos of an
   * account land in the same `user-<id>` directory, so one probe there covers
   * both; without a user id (startup, diagnostics) the output root is probed.
   * The error is phrased for the person who was about to pay: nothing has been
   * charged yet, and what to do next depends on where this store lives.
   *
   * With a user id this is the gate in front of a payment, so it also measures
   * the free space first: a disk with a few megabytes left passes the probe and
   * then cannot hold the paid result (D38). Measuring only reads, and an
   * unreadable number lets the request through, as the install check does.
   */
  async assertWritable(userId?: number): Promise<void> {
    let directory = this.outputRoot
    if (userId !== undefined) {
      assertUserId(userId)
      directory = path.join(this.outputRoot, `user-${userId}`)
      // 先量空间再试写：盘一点不剩时试写也会失败，那句说的是「写不进去、找客服」，不如直接说盘满了、清哪块盘。
      // 字沿用装工具前查盘那句（「C 盘空间不足，只剩……，请先清理 C 盘再试」），不另起新字。
      const shortfall = describeInsufficientDiskSpace(await this.readDiskSpace(directory), paidGenerationMinimumFreeBytes)
      if (shortfall) throw new Error(shortfall)
    }
    try {
      ensureSafeDataDirectory(this.outputRoot, FILE_LABEL)
      await probeDirectoryWritable(directory, FILE_LABEL, this.randomBytes)
    } catch (cause) {
      const error = new Error(`保存位置无法写入，本次未扣费。${this.unwritableGuidance}`, { cause })
      Object.assign(error, { code: AI_OUTPUT_UNWRITABLE_ERROR_CODE })
      throw error
    }
  }

  async storeBase64(userId: number, value: string, meta?: AiAssetMetadata): Promise<AiStoredAsset> {
    assertUserId(userId)
    if (typeof value !== 'string') throw new Error('图片 base64 数据格式错误')
    const source = parseBase64Image(value, this.maximumImageBytes)
    return this.persistPaid(userId, source.bytes, source.declaredMime, meta)
  }

  async storeRemoteUrl(userId: number, url: string, meta?: AiAssetMetadata, downloadOptions: AiRemoteDownloadOptions = {}): Promise<AiStoredAsset> {
    assertUserId(userId)
    const source = await this.downloadRemoteImage(url, downloadOptions)
    return this.persistPaid(userId, source.bytes, source.declaredMime, meta)
  }

  /**
   * The picture behind `url` is already paid for, so a failure that may be
   * momentary (the link not live yet, a dropped connection, a busy server) is
   * worth another GET after a pause. Every attempt shares the one download
   * deadline, so retrying never makes the customer wait longer than a single
   * attempt could, and failures the server or our own checks state plainly
   * (a private address, an unsupported type, an oversized picture) end at once.
   */
  private async downloadRemoteImage(url: string, options: AiRemoteDownloadOptions): Promise<Awaited<ReturnType<typeof fetchRemoteImage>>> {
    const deadline = Date.now() + this.downloadTimeoutMs
    for (let attempt = 1; ; attempt += 1) {
      try {
        return await fetchRemoteImage(
          url,
          this.fetchImpl,
          this.trustedProxyFetchImpl,
          this.dnsLookup,
          this.maximumImageBytes,
          Math.max(1, deadline - Date.now()),
        )
      } catch (error) {
        const delay = options.retry === false ? undefined : this.downloadRetryDelaysMs[attempt - 1]
        if (!isRetryableDownloadFailure(error) || delay === undefined || Date.now() + delay >= deadline) {
          throw downloadFailure(error, url, attempt)
        }
        await waitBeforeDownloadRetry(delay)
      }
    }
  }

  /** 只下载、核对，不入库：1.0 的扣费生成由 generation-desk.ts 自己存。 */
  async downloadPaidImage(url: string): Promise<Buffer> {
    return (await this.downloadRemoteImage(url, {})).bytes
  }

  async storeLocalFile(userId: number, filePath: string): Promise<AiStoredAsset> {
    assertUserId(userId)
    if (typeof filePath !== 'string' || !path.isAbsolute(filePath) || filePath.includes('\0')) {
      throw new Error('本地图片路径无效')
    }
    const bytes = await readBoundedOwnedFile(filePath, this.maximumImageBytes)
    return this.persist(userId, bytes, null, { preferredAssetId: scopedLocalAssetId(this.outputRoot, userId, bytes) })
  }

  /**
   * Reads a file the user chose in a native open dialog, under the same
   * reparse, single-link and stable-size checks storeLocalFile applies.
   */
  async readLocalFile(filePath: string, maximumBytes: number): Promise<Buffer> {
    if (typeof filePath !== 'string' || !path.isAbsolute(filePath) || filePath.includes('\0')) {
      throw new Error('本地图片路径无效')
    }
    if (!Number.isSafeInteger(maximumBytes) || maximumBytes < 1 || maximumBytes > this.maximumImageBytes) {
      throw new Error('本地图片大小上限无效')
    }
    return readBoundedOwnedFile(filePath, maximumBytes)
  }

  /** Imported project assets need fresh ids: on rollback the importer removes every id it received. */
  async storeProjectImage(userId: number, bytes: Buffer, declaredMime: string): Promise<AiStoredAsset> {
    assertUserId(userId)
    if (!Buffer.isBuffer(bytes) || bytes.length === 0) throw new Error('图片内容无效')
    return this.persist(userId, bytes, declaredMime)
  }

  /** Stores bytes the main process prepared itself, content-addressed like storeLocalFile. */
  async storeLocalBytes(userId: number, bytes: Buffer): Promise<AiStoredAsset> {
    assertUserId(userId)
    if (!Buffer.isBuffer(bytes) || bytes.length === 0) throw new Error('图片内容无效')
    return this.persist(userId, bytes, null, { preferredAssetId: scopedLocalAssetId(this.outputRoot, userId, bytes) })
  }

  async restorePublishedImage(userId: number, bytes: Buffer, assetId: string, check?: () => void): Promise<AiStoredAsset> {
    assertUserId(userId)
    assertAssetId(assetId)
    check?.()
    try {
      const original = await this.readOwned(userId, assetId)
      if (original.bytes.equals(bytes)) return original.asset
    } catch (error) {
      // A sharing violation is not evidence that the original is lost. Leave
      // the stash intact so the next attempt rejoins the same publication.
      const code = (error as NodeJS.ErrnoException).code
      if (code && code !== 'ENOENT') throw error
    }
    // A missing/invalid receipt gives us no authority over the old names.
    // The stash's id is a lookup hint, never a write destination. Bind the
    // independent fallback to this generation as well as the scoped bytes.
    check?.()
    const fallback = createHash('sha256').update('xingmang-restored-image-v1\0')
      .update(assetId).update(scopedLocalAssetId(this.outputRoot, userId, bytes)).digest('base64url')
    return this.persist(userId, bytes, null, { preferredAssetId: fallback, check })
  }

  async readOwned(userId: number, assetId: string): Promise<AiOwnedAssetRead> {
    const record = await this.resolveOwned(userId, assetId)
    const bytes = await this.readRecordedFile(assetId, record.filePath)
    const inspection = inspectAiImage(bytes, record.asset.mimeType)
    return {
      asset: {
        ...record.asset,
        mimeType: inspection.mimeType,
        ...(inspection.width ? { width: inspection.width } : {}),
        ...(inspection.height ? { height: inspection.height } : {}),
      },
      bytes,
    }
  }

  /**
   * Resolves the absolute path of an owned image after the same ownership and
   * reparse checks `readOwned` performs, for callers that must hand a path to
   * the OS rather than buffer the file. The path stays in the main process.
   */
  async resolveOwnedFilePath(userId: number, assetId: string): Promise<string> {
    const record = await this.resolveOwned(userId, assetId)
    if (!assertSafeDataFile(record.filePath, FILE_LABEL)) throw new Error(MISSING_ASSET_MESSAGE)
    return record.filePath
  }

  /**
   * Drops the cached location of an asset. Called once its bytes are gone, so a
   * cached record cannot answer for a file that no longer exists.
   */
  forgetOwned(assetId: string): void {
    this.records.delete(assetId)
    this.locator.forget(assetId)
  }

  async readImageDataUri(userId: number, assetId: string): Promise<string> {
    const owned = await this.readOwned(userId, assetId)
    if (owned.bytes.byteLength > MAXIMUM_VIDEO_INPUT_IMAGE_BYTES) {
      throw new Error('视频参考图片超过 8 MB 安全上限，请压缩后重试')
    }
    return `data:${owned.asset.mimeType};base64,${owned.bytes.toString('base64')}`
  }

  async listOwnedIndex(userId: number): Promise<AiAssetIndexEntry[]> {
    assertUserId(userId)
    return indexOwnedAssetFiles({
      accountRoot: path.join(this.outputRoot, `user-${userId}`),
      mediaType: 'image',
      filePattern: /^xingmang-([A-Za-z0-9_-]{43})\.(png|jpg|webp)$/,
      label: FILE_LABEL,
      resumeLinkedFile: filePath => resumeAssetPublication(
        { userId, filePath, publicationDirectory: this.publicationDirectory }, this.maximumImageBytes,
      ),
      onFile: (assetId, filePath) => this.locator.remember(userId, assetId, filePath),
    })
  }

  async listOwned(userId: number, maximum = 200): Promise<Array<AiStoredAsset & { createdAt: string }>> {
    assertUserId(userId)
    if (!Number.isSafeInteger(maximum) || maximum < 1 || maximum > 500) throw new Error('AI 图片列表数量无效')
    const accountRoot = path.join(this.outputRoot, `user-${userId}`)
    let dateEntries: fs.Dirent[]
    try {
      assertNoReparseComponents(accountRoot, FILE_LABEL)
      dateEntries = await fs.promises.readdir(accountRoot, { withFileTypes: true })
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
      throw new Error('无法读取 AI 图片资产目录')
    }
    if (dateEntries.length > 4_096) throw new Error('AI 图片资产目录条目过多')
    const result: Array<AiStoredAsset & { createdAt: string }> = []
    const seenContent = new Map<string, number>()
    for (const dateEntry of dateEntries.sort((left, right) => right.name.localeCompare(left.name))) {
      if (result.length >= maximum) break
      if (!DATE_DIRECTORY_PATTERN.test(dateEntry.name)) continue
      if (dateEntry.isSymbolicLink()) throw new Error('AI 图片资产目录不能经过符号链接或目录联接')
      if (!dateEntry.isDirectory()) continue
      const directory = path.join(accountRoot, dateEntry.name)
      assertNoReparseComponents(directory, FILE_LABEL)
      const files = await fs.promises.readdir(directory, { withFileTypes: true })
      if (files.length > 4_096) throw new Error('AI 图片资产目录条目过多')
      const candidates = files.sort((left, right) => right.name.localeCompare(left.name)).flatMap((entry) => {
        const match = entry.name.match(/^xingmang-([A-Za-z0-9_-]{43})\.(png|jpg|webp)$/)
        return match && entry.isFile() && !entry.isSymbolicLink()
          ? [{ entry, assetId: match[1], extension: match[2] }]
          : []
      })
      // Four concurrent reads keep the worst-case memory bounded at 256 MB
      // while avoiding 500 fully-serial filesystem round trips after restart.
      for (let offset = 0; offset < candidates.length && result.length < maximum; offset += 4) {
        const batch = await Promise.all(candidates.slice(offset, offset + 4).map(async (candidate) => {
          try {
            const filePath = path.join(directory, candidate.entry.name)
            await resumeAssetPublication({ userId, filePath, publicationDirectory: this.publicationDirectory }, this.maximumImageBytes)
            const bytes = await readBoundedOwnedFile(filePath, this.maximumImageBytes, true)
            const inspection = inspectAiImage(bytes)
            if (inspection.extension !== candidate.extension) throw new Error('AI 图片扩展名与内容不一致')
            const asset = publicAsset(candidate.assetId, inspection)
            this.cacheRecord(candidate.assetId, { userId, filePath, asset })
            const stat = await fs.promises.lstat(filePath)
            return {
              asset: { ...asset, createdAt: stat.birthtime.toISOString() },
              canonicalAssetId: scopedLocalAssetId(this.outputRoot, userId, bytes),
            }
          } catch {
            // A missing or malformed file is omitted instead of producing a broken preview.
            return null
          }
        }))
        for (const entry of batch) {
          if (!entry) continue
          const existingIndex = seenContent.get(entry.canonicalAssetId)
          if (existingIndex !== undefined) {
            if (entry.asset.assetId === entry.canonicalAssetId) result[existingIndex] = entry.asset
            continue
          }
          seenContent.set(entry.canonicalAssetId, result.length)
          result.push(entry.asset)
          if (result.length >= maximum) break
        }
      }
    }
    return result
  }

  async listOwnedPage(userId: number, query: AiAssetListQuery = {}): Promise<AiAssetListPage> {
    assertUserId(userId)
    const offset = query.offset ?? 0
    const limit = query.limit ?? 24
    const mediaType = query.mediaType ?? 'all'
    const search = query.search?.trim() ?? ''
    if (!Number.isSafeInteger(offset) || offset < 0 || offset > 500) throw new Error('AI 图片分页位置无效')
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new Error('AI 图片分页数量无效')
    if (mediaType !== 'all' && mediaType !== 'image') throw new Error('AI 图片媒体类型无效')
    if (search.length > 128 || /[\x00-\x1F\x7F]/.test(search)) throw new Error('AI 图片搜索内容无效')

    const normalizedSearch = search.toLocaleLowerCase('zh-CN')
    const candidates = (await this.listOwned(userId, 500))
      .map((asset) => ({ ...asset, mediaType: 'image' as const, thumbnailUrl: asset.localUrl }))
      .filter((asset) => mediaType === 'all' || asset.mediaType === mediaType)
      .filter((asset) => !normalizedSearch || [asset.fileName, asset.assetId, asset.revisedPrompt ?? '']
        .some((value) => value.toLocaleLowerCase('zh-CN').includes(normalizedSearch)))
      .sort((left, right) => right.createdAt.localeCompare(left.createdAt) || right.assetId.localeCompare(left.assetId))
    const items = candidates.slice(offset, offset + limit)
    return {
      items,
      offset,
      limit,
      total: candidates.length,
      hasMore: offset + items.length < candidates.length,
    }
  }

  async removeOwned(userId: number, assetId: string): Promise<void> {
    const record = await this.resolveOwned(userId, assetId)
    await readBoundedOwnedFile(record.filePath, this.maximumImageBytes)
    await removeSafeDataFile(record.filePath, FILE_LABEL)
    if (this.records.get(assetId) === record) this.records.delete(assetId)
    this.locator.forget(assetId)
  }

  async copy(userId: number, assetId: string, authorize?: () => void | Promise<void>): Promise<void> {
    if (!this.nativeOperations.copyImage) throw new Error('当前环境不支持复制图片')
    const owned = await this.readOwned(userId, assetId)
    await authorize?.()
    await this.nativeOperations.copyImage(owned.bytes, owned.asset.mimeType)
  }

  async saveAs(userId: number, assetId: string, authorize?: () => void | Promise<void>): Promise<boolean> {
    if (!this.nativeOperations.selectSavePath) throw new Error('当前环境不支持图片另存为')
    const owned = await this.readOwned(userId, assetId)
    const target = await this.nativeOperations.selectSavePath(owned.asset.fileName)
    if (!target) return false
    await authorize?.()
    if (!path.isAbsolute(target) || target.includes('\0')) throw new Error('图片另存地址无效')
    try {
      await writeAtomicSafeBinaryFile(target, owned.bytes, '图片另存文件', { mode: SAVED_COPY_FILE_MODE })
    } catch (error) {
      throw new Error('图片另存失败，请检查目标目录写入权限', { cause: error })
    }
    return true
  }

  async revealInFolder(userId: number, assetId: string, authorize?: () => void | Promise<void>): Promise<void> {
    if (!this.nativeOperations.revealInFolder) throw new Error('当前环境不支持在文件夹中定位')
    const record = await this.resolveOwned(userId, assetId)
    await readBoundedOwnedFile(record.filePath, this.maximumImageBytes)
    await authorize?.()
    await this.nativeOperations.revealInFolder(record.filePath)
  }

  async contextMenu(
    userId: number,
    assetId: string,
    authorize?: () => void | Promise<void>,
  ): Promise<void> {
    if (!this.nativeOperations.showContextMenu) throw new Error('当前环境不支持图片右键菜单')
    await this.resolveOwned(userId, assetId)
    await this.nativeOperations.showContextMenu([
      { id: 'copy', label: '复制图片', run: () => this.copy(userId, assetId, authorize) },
      {
        id: 'save-as',
        label: '图片另存为',
        run: async () => { await this.saveAs(userId, assetId, authorize) },
      },
      {
        id: 'reveal-in-folder',
        label: '在文件夹中显示',
        run: () => this.revealInFolder(userId, assetId, authorize),
      },
    ])
  }

  /**
   * Paid images have random ids. If the published original can already be
   * recovered, importing the stash by content would create a second id.
   * Keep the fallback for every other write failure, including a missing
   * receipt or an unverified pair. Invalid image bytes are never stashed.
   */
  private async persistPaid(
    userId: number,
    bytes: Buffer,
    declaredMime: string | null,
    meta?: AiAssetMetadata,
  ): Promise<AiStoredAsset> {
    let cleanupPending = false
    let publishedAssetId: string | undefined
    try {
      return await this.persist(userId, bytes, declaredMime, {
        meta, onPublished: id => { publishedAssetId = id }, onCleanupPending: () => { cleanupPending = true },
      })
    } catch (error) {
      if ((error as { code?: unknown }).code === AI_ASSET_WRITE_FAILED_ERROR_CODE) {
        const pending = publishedAssetId ? Object.assign(bytes.subarray(), { publishedAssetId }) : bytes
        const kept = cleanupPending ? 'disk' : await this.keepUnsaved?.(userId, pending).catch(() => null)
        if (kept === 'disk') Object.assign(error as Error, { code: AI_IMAGE_KEPT_UNSAVED_ERROR_CODE })
        if (kept === 'memory') Object.assign(error as Error, { code: AI_IMAGE_KEPT_IN_MEMORY_ERROR_CODE })
      }
      throw error
    }
  }

  private async persist(
    userId: number,
    bytes: Buffer,
    declaredMime: string | null,
    options: {
      meta?: AiAssetMetadata
      preferredAssetId?: string
      check?: () => void
      onPublished?: (id: string) => void
      onCleanupPending?: () => void
    } = {},
  ): Promise<AiStoredAsset> {
    const { meta, preferredAssetId, onCleanupPending } = options
    if (bytes.length > this.maximumImageBytes) throw new Error('单张图片超过 64 MB 安全上限')
    const inspection = inspectAiImage(bytes, declaredMime)
    const revisedPrompt = normalizeRevisedPrompt(meta)
    const assetId = preferredAssetId ?? this.randomBytes(32).toString('base64url')
    assertAssetId(assetId)
    const asset = publicAsset(assetId, inspection, revisedPrompt)
    if (preferredAssetId) {
      const existing = await this.readMatchingContent(userId, assetId, bytes)
      if (existing) return existing
      options.check?.()
    }
    const accountRoot = path.join(this.outputRoot, `user-${userId}`)
    const directory = path.join(accountRoot, dateDirectoryName(this.now()))
    const filePath = path.join(directory, asset.fileName)
    if (!pathIsWithin(this.outputRoot, filePath) || !pathIsWithin(accountRoot, filePath)) {
      throw new Error('AI 图片输出路径越界')
    }
    const temporaryPath = path.join(directory, `.${asset.fileName}.${this.randomBytes(16).toString('hex')}.tmp`)
    try {
      ensureSafeDataDirectory(this.outputRoot, FILE_LABEL)
      ensureSafeDataDirectory(accountRoot, FILE_LABEL)
      ensureSafeDataDirectory(directory, FILE_LABEL)
      await storeAssetBytes({
        userId, filePath, temporaryPath, publicationDirectory: this.publicationDirectory,
        onPublished: () => options.onPublished?.(assetId),
        onPublicationRecordUnavailable: this.onPublicationRecordUnavailable, onCleanupPending,
      }, bytes)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST' && preferredAssetId) {
        const existing = await this.readMatchingContent(userId, assetId, bytes)
        if (existing) return existing
        throw new Error('AI 图片内容摘要冲突')
      }
      if ((error as NodeJS.ErrnoException).code === 'EEXIST' && fs.existsSync(filePath)) {
        throw new Error('AI 图片资产标识冲突，请重试')
      }
      // 原因挂在 cause 上，日志里才看得到 ENOSPC、EPERM 这些（深查 S-1）；界面照旧只说这一句。
      const failure = new Error('作品未能存入保存位置，请稍后重试；如持续失败，请联系客服', { cause: error })
      throw Object.assign(failure, { code: AI_ASSET_WRITE_FAILED_ERROR_CODE })
    }
    this.cacheRecord(assetId, { userId, filePath, asset })
    return { ...asset }
  }

  private cacheRecord(assetId: string, record: OwnedAssetRecord): void {
    this.records.set(assetId, record)
    this.locator.remember(record.userId, assetId, record.filePath)
  }

  /**
   * Reads a located file under the full checks. A file that vanished after it
   * was located (removed outside the app) reads as a missing asset, not as a
   * raw file-system error carrying its path, and is not remembered any more.
   */
  private async readRecordedFile(assetId: string, filePath: string): Promise<Buffer> {
    try {
      return await readBoundedOwnedFile(filePath, this.maximumImageBytes)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      if (this.records.get(assetId)?.filePath === filePath) this.records.delete(assetId)
      this.locator.forget(assetId)
      throw new Error(MISSING_ASSET_MESSAGE)
    }
  }

  private async readMatchingContent(userId: number, assetId: string, bytes: Buffer): Promise<AiStoredAsset | null> {
    try {
      const existing = await this.readOwned(userId, assetId)
      if (!existing.bytes.equals(bytes)) throw new Error('AI 图片内容摘要冲突')
      return existing.asset
    } catch (error) {
      if (error instanceof Error && error.message === MISSING_ASSET_MESSAGE) return null
      throw error
    }
  }

  private async resolveOwned(userId: number, assetId: string): Promise<OwnedAssetRecord> {
    assertUserId(userId)
    assertAssetId(assetId)
    const known = this.records.get(assetId)
    if (known) {
      if (known.userId !== userId) throw new Error('无权访问该 AI 图片资产')
      if (!pathIsWithin(path.join(this.outputRoot, `user-${userId}`), known.filePath)) {
        throw new Error('AI 图片资产路径越界')
      }
    }
    // Where the file is comes from the locator (remembered, or one pass over
    // the date folders newest first); what it is still comes from reading it
    // under the full checks below.
    const filePath = await this.locator.locate(userId, assetId)
    if (!filePath) {
      if (known && this.records.get(assetId) === known) this.records.delete(assetId)
      throw new Error(MISSING_ASSET_MESSAGE)
    }
    await resumeAssetPublication({ userId, filePath, publicationDirectory: this.publicationDirectory }, this.maximumImageBytes)
    if (known && known.filePath === filePath) return known
    const bytes = await this.readRecordedFile(assetId, filePath)
    const inspection = inspectAiImage(bytes)
    if (inspection.extension !== path.extname(filePath).slice(1)) throw new Error('AI 图片扩展名与内容不一致')
    const record: OwnedAssetRecord = { userId, filePath, asset: publicAsset(assetId, inspection) }
    this.cacheRecord(assetId, record)
    return record
  }
}
