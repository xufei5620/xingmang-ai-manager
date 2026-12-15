import { resolveCanvasAssetDisplayUrl } from '../asset-display-url'
import type { PersistedWorkflowSequence } from '../model'
import { parsePersistedWorkflowSequence } from '../persistence/timeline-schema'
import type { CanvasGeneratedVideoAsset, CanvasHostBridge } from '../host'
import { canvasCapabilities, type CanvasCapabilityProfile } from '../host-capabilities'

export const CANVAS_LOCAL_EXPORT_UNAVAILABLE_MESSAGE = '当前版本暂不支持在画布中导出成片，请更新到最新版本后使用。'
export const MAXIMUM_CANVAS_LOCAL_CHUNK_BYTES = 4 * 1024 * 1024

const stableAssetIdPattern = /^[A-Za-z0-9_-]{43}$/

export type CanvasLocalExportHostBridge = Pick<
  CanvasHostBridge,
  'readMediaRange' | 'beginLocalExport' | 'writeLocalExportChunk' | 'finishLocalExport' | 'abortLocalExport'
>

export interface CanvasHostMediaRangeReader {
  readonly mediaType: 'video' | 'audio'
  readonly assetId: string
  getSize(): Promise<number>
  getMimeType(): Promise<string>
  read(start: number, end: number): Promise<Uint8Array>
}

export interface CanvasLocalStreamingExportProgress {
  stage: 'preparing' | 'writing' | 'finalizing'
  writtenBytes: number
  totalBytes?: number
}

export interface CanvasLocalStreamingExportWriter {
  readonly sessionId: string
  readonly maximumBytes: number
  readonly maximumChunkBytes: number
  writeChunk(position: number, bytes: Uint8Array): Promise<{ writtenBytes: number; totalBytes: number }>
}

export interface CanvasLocalStreamingExportOptions {
  bridge?: CanvasLocalExportHostBridge
  capabilities?: CanvasCapabilityProfile
  signal?: AbortSignal
  isCurrent?: () => boolean
  onProgress?: (progress: CanvasLocalStreamingExportProgress) => void
  /**
   * Producer callback (e.g. mediabunny StreamTarget writer) that feeds
   * arbitrary positioned byte chunks into the atomic desktop export session.
   */
  produce: (writer: CanvasLocalStreamingExportWriter) => Promise<void>
}

function resolveBridge(bridge?: CanvasLocalExportHostBridge): CanvasLocalExportHostBridge | undefined {
  if (bridge) return bridge
  return typeof window === 'undefined' ? undefined : window.xingmangCanvasHost
}

export function canUseCanvasLocalExport(
  bridge?: CanvasLocalExportHostBridge,
  capabilities: CanvasCapabilityProfile = canvasCapabilities(),
): boolean {
  if (!capabilities.features.localCompose) return false
  const resolved = resolveBridge(bridge)
  if (!resolved) return false
  return typeof resolved.readMediaRange === 'function'
    && typeof resolved.beginLocalExport === 'function'
    && typeof resolved.writeLocalExportChunk === 'function'
    && typeof resolved.finishLocalExport === 'function'
    && typeof resolved.abortLocalExport === 'function'
}

function assertLocalExportBridge(
  bridge: CanvasLocalExportHostBridge | undefined,
  capabilities: CanvasCapabilityProfile,
): Required<CanvasLocalExportHostBridge> {
  if (!canUseCanvasLocalExport(bridge, capabilities)) {
    throw new Error(CANVAS_LOCAL_EXPORT_UNAVAILABLE_MESSAGE)
  }
  return resolveBridge(bridge) as Required<CanvasLocalExportHostBridge>
}

function assertValidAssetId(assetId: string): void {
  if (typeof assetId !== 'string' || !stableAssetIdPattern.test(assetId)) {
    throw new Error('素材无法读取，请重新添加')
  }
}

/**
 * Wraps the narrow `canvas-host:read-media-range` bridge method as a
 * random-access byte reader suitable for streaming muxers (mediabunny
 * CustomSource). Never invokes network APIs and never accepts filesystem paths.
 */
export function createHostMediaRangeReader(
  mediaType: 'video' | 'audio',
  assetId: string,
  options: {
    bridge?: CanvasLocalExportHostBridge
    capabilities?: CanvasCapabilityProfile
    maxChunkBytes?: number
  } = {},
): CanvasHostMediaRangeReader {
  assertValidAssetId(assetId)
  const capabilities = options.capabilities ?? canvasCapabilities()
  const host = assertLocalExportBridge(options.bridge, capabilities)
  const maxChunkBytes = Math.max(
    64 * 1024,
    Math.min(MAXIMUM_CANVAS_LOCAL_CHUNK_BYTES, Math.floor(options.maxChunkBytes ?? MAXIMUM_CANVAS_LOCAL_CHUNK_BYTES)),
  )

  let cachedProbe: Promise<{ totalBytes: number; mimeType: string }> | null = null

  function probeMetadata(): Promise<{ totalBytes: number; mimeType: string }> {
    cachedProbe ??= host.readMediaRange({ mediaType, assetId }).then((result) => ({
      totalBytes: result.totalBytes,
      mimeType: result.mimeType,
    }))
    return cachedProbe
  }

  return {
    mediaType,
    assetId,
    async getSize() {
      const meta = await probeMetadata()
      return meta.totalBytes
    },
    async getMimeType() {
      const meta = await probeMetadata()
      return meta.mimeType
    },
    async read(start, end) {
      if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end < start) {
        throw new Error('读取素材失败，请重试')
      }
      const totalRequested = end - start
      if (totalRequested === 0) return new Uint8Array(0)
      const metadata = await probeMetadata()
      if (!Number.isSafeInteger(metadata.totalBytes) || metadata.totalBytes < end) throw new Error('素材大小异常，请核对原片')
      async function readChunk(offset: number, limit: number) {
        const chunk = await host.readMediaRange({ mediaType, assetId, start: offset, end: limit })
        if (chunk.totalBytes !== metadata.totalBytes || chunk.mimeType !== metadata.mimeType
          || !ArrayBuffer.isView(chunk.bytes) || chunk.bytes.byteLength !== limit - offset || chunk.bytes.length !== limit - offset) {
          throw new Error('素材读取不完整，未能保存')
        }
        return chunk.bytes
      }
      if (totalRequested <= maxChunkBytes) return readChunk(start, end)
      const combined = new Uint8Array(totalRequested)
      for (let offset = start; offset < end; offset += maxChunkBytes) {
        combined.set(await readChunk(offset, Math.min(end, offset + maxChunkBytes)), offset - start)
      }
      return combined
    },
  }
}

function checkExport({ signal, isCurrent }: Pick<CanvasLocalStreamingExportOptions, 'signal' | 'isCurrent'>): void {
  if (signal?.aborted) throw new Error('已取消导出')
  if (isCurrent && !isCurrent()) throw new Error('当前工程或剪辑已变化，请重新导出')
}

/**
 * Runs a full atomic streaming local export session over the existing host
 * bridge (`beginLocalExport` -> chunked `writeLocalExportChunk` ->
 * `finishLocalExport`). Abort an uncommitted session on error or cancellation.
 * Once finish is in flight, only its rejection can trigger cleanup.
 */
export async function runCanvasLocalStreamingExport(
  options: CanvasLocalStreamingExportOptions,
): Promise<CanvasGeneratedVideoAsset> {
  const capabilities = options.capabilities ?? canvasCapabilities()
  const host = assertLocalExportBridge(options.bridge, capabilities)
  checkExport(options)

  options.onProgress?.({ stage: 'preparing', writtenBytes: 0 })
  checkExport(options)
  const session = await host.beginLocalExport()
  const chunkLimit = Math.max(
    1,
    Math.min(MAXIMUM_CANVAS_LOCAL_CHUNK_BYTES, Math.floor(session.maximumChunkBytes || MAXIMUM_CANVAS_LOCAL_CHUNK_BYTES)),
  )
  let totalWritten = 0
  let finished = false

  async function abortSafely(): Promise<void> {
    if (finished) return
    finished = true
    try {
      await host.abortLocalExport(session.sessionId)
    } catch {
      // Never mask the original export error with a cleanup exception.
    }
  }

  // A decoder or range read can stall. Release the host session on cancellation
  // immediately, and never race an abort against an already submitted finish.
  let aborting: Promise<void> | undefined
  function cancel() {
    aborting ??= abortSafely()
  }
  options.signal?.addEventListener('abort', cancel, { once: true })

  const writer: CanvasLocalStreamingExportWriter = {
    sessionId: session.sessionId,
    maximumBytes: session.maximumBytes,
    maximumChunkBytes: chunkLimit,
    async writeChunk(position, bytes) {
      checkExport(options)
      if (!Number.isSafeInteger(position) || position < 0) {
        throw new Error('导出失败，请重试')
      }
      if (bytes.byteLength === 0) {
        return { writtenBytes: 0, totalBytes: totalWritten }
      }
      if (position + bytes.byteLength > session.maximumBytes) {
        throw new Error('成片超过可保存的大小上限，请减少镜头或缩短时长后重试')
      }
      let localOffset = 0
      let latestTotal = totalWritten
      while (localOffset < bytes.byteLength) {
        checkExport(options)
        const sliceEnd = Math.min(bytes.byteLength, localOffset + chunkLimit)
        const slice = bytes.subarray(localOffset, sliceEnd)
        const receipt = await host.writeLocalExportChunk({
          sessionId: session.sessionId,
          position: position + localOffset,
          bytes: slice,
        })
        if (receipt.writtenBytes !== slice.byteLength || receipt.totalBytes !== Math.max(totalWritten, position + sliceEnd)) {
          throw new Error('素材写入不完整，已停止保存')
        }
        latestTotal = receipt.totalBytes
        totalWritten = latestTotal
        localOffset += slice.byteLength
        options.onProgress?.({ stage: 'writing', writtenBytes: latestTotal })
      }
      return { writtenBytes: bytes.byteLength, totalBytes: latestTotal }
    },
  }

  try {
    if (!session.sessionId || !Number.isSafeInteger(session.maximumBytes) || session.maximumBytes < 1
      || !Number.isSafeInteger(session.maximumChunkBytes) || session.maximumChunkBytes < 1) throw new Error('保存未能开始，请重试')
    checkExport(options)
    await options.produce(writer)
    checkExport(options)
    if (totalWritten === 0) throw new Error('未写入有效的视频内容')
    options.onProgress?.({ stage: 'finalizing', writtenBytes: totalWritten })
    checkExport(options)
    options.signal?.removeEventListener('abort', cancel)
    const asset = await host.finishLocalExport(session.sessionId)
    finished = true
    if (!asset || !stableAssetIdPattern.test(asset.assetId) || asset.mimeType !== 'video/mp4') {
      throw new Error('保存结果未确认，请先在作品库中核对')
    }
    return asset
  } catch (error) {
    cancel()
    await aborting
    throw error
  } finally {
    options.signal?.removeEventListener('abort', cancel)
  }
}

export type TimelineExportPlan =
  | { kind: 'original'; assetId: string; durationSeconds: number }
  | { kind: 'blocked'; message: string }

const originalOnlyMessage = '画布只能保存单段未剪辑的原片；剪辑后的成片请到创作页「视频」导出。'

export function planTimelineExport(sequence: PersistedWorkflowSequence): TimelineExportPlan {
  // An edited sequence cannot be saved even once every shot has footage, so
  // that reason comes before a missing shot: the dock shows it beside a greyed
  // button, and naming a missing shot first would send people to fill it in
  // for nothing.
  const clip = sequence.clips[0]
  if (sequence.clips.length !== 1 || clip.mediaKind !== 'video' || sequence.subtitles?.length || sequence.audioClips?.length
    || clip.startSeconds !== 0 || clip.trimInSeconds !== 0 || clip.trimOutSeconds !== clip.durationSeconds
    || (clip.sourceDurationSeconds !== undefined && clip.sourceDurationSeconds !== clip.durationSeconds)
    || clip.muted || (clip.gain ?? 1) !== 1 || clip.unconfirmed || clip.unrecorded
    || (clip.transitionOut && (clip.transitionOut.kind !== 'cut' || clip.transitionOut.durationSeconds !== 0))) {
    return { kind: 'blocked', message: originalOnlyMessage }
  }
  if (!clip.assetId || !stableAssetIdPattern.test(clip.assetId)) {
    return { kind: 'blocked', message: '第 1 个镜头缺少可用素材，请先在时间轴选择已有镜次，或回到源节点核对结果。' }
  }
  if (!parsePersistedWorkflowSequence(sequence)) return { kind: 'blocked', message: originalOnlyMessage }
  return { kind: 'original', assetId: clip.assetId, durationSeconds: clip.durationSeconds }
}

/**
 * Whether a byte-for-byte copy holds the footage the slot selects. The pool
 * stores measured lengths rounded to 0.01 s, while a generated MP4 often runs
 * 5.0417 s (121 frames at 24 per second); a fixed 0.001 s check refused every
 * such clip. Within half a frame the copy has exactly the selected frames, and
 * half a frame (at most 60 per second) is wider than that rounding.
 */
export function originalDurationMatchesSlot(actualSeconds: number, slotSeconds: number, fps: number): boolean {
  if (!Number.isFinite(actualSeconds) || actualSeconds <= 0 || !Number.isFinite(slotSeconds) || slotSeconds <= 0) return false
  const rate = Number.isFinite(fps) && fps > 0 ? fps : 30
  return Math.abs(actualSeconds - slotSeconds) <= 0.5 / rate
}

// Slot lengths may be estimated, so the stored duration alone cannot prove
// that a byte-for-byte copy will contain exactly the selected footage.
function verifyOriginalDuration(assetId: string, seconds: number, fps: number, signal?: AbortSignal): Promise<void> {
  const source = `xingmang-asset://video/${assetId}`
  const url = resolveCanvasAssetDisplayUrl(source)
  if (!url || (url !== source && !url.startsWith('blob:'))) throw new Error('无法核对已有视频，请检查源节点')
  const video = document.createElement('video')
  return new Promise((resolve, reject) => {
    const timer = setTimeout(failed, 10_000)
    function finish(message?: string) {
      clearTimeout(timer)
      video.removeEventListener('loadedmetadata', ready)
      video.removeEventListener('error', failed)
      signal?.removeEventListener('abort', cancel)
      video.removeAttribute('src')
      video.load()
      if (message) reject(new Error(message))
      else resolve()
    }
    function failed() { finish('无法核对原片时长，请检查已有视频') }
    function cancel() { finish('已取消导出') }
    function ready() {
      const duration = video.duration
      if (!video.videoWidth || !video.videoHeight || !Number.isFinite(duration) || duration <= 0) failed()
      else if (!originalDurationMatchesSlot(duration, seconds, fps)) finish('时间槽与原片时长不同，请在创作页「视频」中剪辑后导出。')
      else finish()
    }
    signal?.addEventListener('abort', cancel, { once: true })
    video.addEventListener('loadedmetadata', ready)
    video.addEventListener('error', failed)
    video.preload = 'metadata'
    video.muted = true
    video.src = url
  })
}

/** This is an original-file copy, never a render of a timeline. */
export async function saveTimelineOriginal(
  sequence: PersistedWorkflowSequence,
  options: Omit<CanvasLocalStreamingExportOptions, 'produce'>,
): Promise<CanvasGeneratedVideoAsset> {
  const plan = planTimelineExport(sequence)
  if (plan.kind === 'blocked') throw new Error(plan.message)
  checkExport(options)
  const reader = createHostMediaRangeReader('video', plan.assetId, options)
  const size = await reader.getSize()
  if (!Number.isSafeInteger(size) || size <= 0 || await reader.getMimeType() !== 'video/mp4') {
    throw new Error('仅能保存有效的 MP4 原片，请核对已有视频')
  }
  checkExport(options)
  await verifyOriginalDuration(plan.assetId, plan.durationSeconds, sequence.fps, options.signal)
  return runCanvasLocalStreamingExport({
    ...options,
    onProgress: (progress) => options.onProgress?.({ ...progress, totalBytes: size }),
    async produce(writer) {
      if (size > writer.maximumBytes) throw new Error('原片超过作品库可保存的大小上限')
      const step = Math.min(2 * 1024 * 1024, writer.maximumChunkBytes)
      for (let start = 0; start < size; start += step) {
        checkExport(options)
        const bytes = await reader.read(start, Math.min(size, start + step))
        await writer.writeChunk(start, bytes)
      }
    },
  })
}
