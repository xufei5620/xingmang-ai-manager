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
      if (totalRequested <= maxChunkBytes) {
        const chunk = await host.readMediaRange({ mediaType, assetId, start, end })
        return chunk.bytes
      }
      const combined = new Uint8Array(totalRequested)
      let offset = 0
      while (offset < totalRequested) {
        const chunkStart = start + offset
        const chunkEnd = Math.min(end, chunkStart + maxChunkBytes)
        const result = await host.readMediaRange({ mediaType, assetId, start: chunkStart, end: chunkEnd })
        combined.set(result.bytes, offset)
        offset += result.bytes.byteLength
        if (result.bytes.byteLength === 0) break
      }
      return offset === totalRequested ? combined : combined.subarray(0, offset)
    },
  }
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) {
    throw new Error('已取消导出')
  }
}

/**
 * Runs a full atomic streaming local export session over the Contract 2 host
 * bridge (`beginLocalExport` -> chunked `writeLocalExportChunk` ->
 * `finishLocalExport`). Any error or abort unconditionally invokes
 * `abortLocalExport` so no orphan temp files survive.
 */
export async function runCanvasLocalStreamingExport(
  options: CanvasLocalStreamingExportOptions,
): Promise<CanvasGeneratedVideoAsset> {
  const capabilities = options.capabilities ?? canvasCapabilities()
  const host = assertLocalExportBridge(options.bridge, capabilities)
  throwIfAborted(options.signal)

  options.onProgress?.({ stage: 'preparing', writtenBytes: 0 })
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

  const writer: CanvasLocalStreamingExportWriter = {
    sessionId: session.sessionId,
    maximumBytes: session.maximumBytes,
    maximumChunkBytes: chunkLimit,
    async writeChunk(position, bytes) {
      throwIfAborted(options.signal)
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
        throwIfAborted(options.signal)
        const sliceEnd = Math.min(bytes.byteLength, localOffset + chunkLimit)
        const slice = bytes.subarray(localOffset, sliceEnd)
        const receipt = await host.writeLocalExportChunk({
          sessionId: session.sessionId,
          position: position + localOffset,
          bytes: slice,
        })
        latestTotal = receipt.totalBytes
        totalWritten = latestTotal
        localOffset += slice.byteLength
        options.onProgress?.({ stage: 'writing', writtenBytes: latestTotal })
      }
      return { writtenBytes: bytes.byteLength, totalBytes: latestTotal }
    },
  }

  try {
    await options.produce(writer)
    throwIfAborted(options.signal)
    options.onProgress?.({ stage: 'finalizing', writtenBytes: totalWritten })
    const asset = await host.finishLocalExport(session.sessionId)
    finished = true
    return asset
  } catch (error) {
    await abortSafely()
    throw error
  }
}
