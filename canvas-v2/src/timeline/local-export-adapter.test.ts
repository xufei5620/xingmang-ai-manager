import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { fullCanvasCapabilities } from '../host-capabilities.test-fixture'
import { resolveCanvasCapabilities, v2EquivalentCapabilities } from '../host-capabilities'
import {
  CANVAS_LOCAL_EXPORT_UNAVAILABLE_MESSAGE,
  canUseCanvasLocalExport,
  createHostMediaRangeReader,
  runCanvasLocalStreamingExport,
  type CanvasLocalExportHostBridge,
} from './local-export-adapter'

const validAssetId = 'M'.repeat(43)
const localComposeEnabledProfile = resolveCanvasCapabilities({
  ...fullCanvasCapabilities,
  host: 'desktop',
  features: {
    ...fullCanvasCapabilities.features,
    timelineDock: true,
    localCompose: true,
  },
})

function createMockBridge(sourceBytes: Uint8Array) {
  const writtenChunks: Array<{ position: number; bytes: Uint8Array }> = []
  const abortedSessions: string[] = []
  let totalBytes = 0
  const readMediaRange = vi.fn<NonNullable<CanvasLocalExportHostBridge['readMediaRange']>>(async ({ start, end }) => {
    if (start === undefined && end === undefined) {
      return { totalBytes: sourceBytes.byteLength, mimeType: 'video/mp4', bytes: new Uint8Array(0) }
    }
    const slice = sourceBytes.subarray(start ?? 0, end ?? sourceBytes.byteLength)
    return { totalBytes: sourceBytes.byteLength, mimeType: 'video/mp4', bytes: new Uint8Array(slice) }
  })
  const beginLocalExport = vi.fn<NonNullable<CanvasLocalExportHostBridge['beginLocalExport']>>(async () => ({
    sessionId: '11111111-1111-4111-8111-111111111111',
    maximumBytes: 512 * 1024 * 1024,
    maximumChunkBytes: 4 * 1024 * 1024,
  }))
  const writeLocalExportChunk = vi.fn<NonNullable<CanvasLocalExportHostBridge['writeLocalExportChunk']>>(async ({ position, bytes }) => {
    writtenChunks.push({ position, bytes: new Uint8Array(bytes) })
    totalBytes = Math.max(totalBytes, position + bytes.byteLength)
    return { writtenBytes: bytes.byteLength, totalBytes }
  })
  const finishLocalExport = vi.fn<NonNullable<CanvasLocalExportHostBridge['finishLocalExport']>>(async () => ({
    assetId: 'X'.repeat(43),
    localUrl: `xingmang-asset://video/${'X'.repeat(43)}`,
    mimeType: 'video/mp4' as const,
    fileName: 'composed.mp4',
    taskId: 'local-export',
    durationSeconds: 12,
  }))
  const abortLocalExport = vi.fn<NonNullable<CanvasLocalExportHostBridge['abortLocalExport']>>(async (sessionId) => {
    abortedSessions.push(sessionId)
    return { aborted: true }
  })
  const bridge = {
    readMediaRange,
    beginLocalExport,
    writeLocalExportChunk,
    finishLocalExport,
    abortLocalExport,
  }
  return { bridge, writtenChunks, abortedSessions }
}

describe('local-export-adapter (Contract 2 zero-network streaming bridge)', () => {
  it('returns clear Chinese error when host lacks localCompose capability or bridge methods', async () => {
    const { bridge } = createMockBridge(new Uint8Array(16))
    expect(canUseCanvasLocalExport(bridge, v2EquivalentCapabilities)).toBe(false)
    expect(canUseCanvasLocalExport({}, localComposeEnabledProfile)).toBe(false)
    expect(canUseCanvasLocalExport(bridge, localComposeEnabledProfile)).toBe(true)

    expect(() => createHostMediaRangeReader('video', validAssetId, {
      bridge,
      capabilities: v2EquivalentCapabilities,
    })).toThrow(CANVAS_LOCAL_EXPORT_UNAVAILABLE_MESSAGE)

    await expect(runCanvasLocalStreamingExport({
      bridge: {},
      capabilities: localComposeEnabledProfile,
      produce: async () => undefined,
    })).rejects.toThrow(CANVAS_LOCAL_EXPORT_UNAVAILABLE_MESSAGE)
  })

  it('reads ranged media via chunked host calls and validates assetId shape', async () => {
    const payload = new Uint8Array(200 * 1024)
    for (let i = 0; i < payload.length; i += 1) payload[i] = i % 251
    const { bridge } = createMockBridge(payload)

    expect(() => createHostMediaRangeReader('video', '../bad', {
      bridge,
      capabilities: localComposeEnabledProfile,
    })).toThrow('素材标识格式无效')

    const reader = createHostMediaRangeReader('video', validAssetId, {
      bridge,
      capabilities: localComposeEnabledProfile,
      maxChunkBytes: 64 * 1024,
    })
    expect(await reader.getSize()).toBe(payload.byteLength)
    expect(await reader.getMimeType()).toBe('video/mp4')

    // Request larger than 64 KB is transparently split into multiple ranged IPC calls.
    const read = await reader.read(10, 150 * 1024 + 10)
    expect(read.byteLength).toBe(150 * 1024)
    expect(read[0]).toBe(payload[10])
    expect(read[read.length - 1]).toBe(payload[150 * 1024 + 9])
    expect(bridge.readMediaRange).toHaveBeenCalledTimes(4) // 1 probe + 3 ranged chunks
  })

  it('streams positioned chunks within maximumChunkBytes and aborts cleanly on errors or cancellation', async () => {
    const { bridge, writtenChunks, abortedSessions } = createMockBridge(new Uint8Array(0))
    bridge.beginLocalExport.mockResolvedValueOnce({
      sessionId: '22222222-2222-4222-8222-222222222222',
      maximumBytes: 1024,
      maximumChunkBytes: 4,
    })
    const stages: string[] = []
    const exported = await runCanvasLocalStreamingExport({
      bridge,
      capabilities: localComposeEnabledProfile,
      onProgress: (progress) => stages.push(progress.stage),
      produce: async (writer) => {
        await writer.writeChunk(0, new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]))
      },
    })

    expect(exported.assetId).toBe('X'.repeat(43))
    expect(writtenChunks.map((chunk) => ({ pos: chunk.position, len: chunk.bytes.byteLength }))).toEqual([
      { pos: 0, len: 4 },
      { pos: 4, len: 4 },
      { pos: 8, len: 2 },
    ])
    expect(stages[0]).toBe('preparing')
    expect(stages.at(-1)).toBe('finalizing')
    expect(abortedSessions).toEqual([])

    // Error inside producer always invokes abortLocalExport and rethrows the original error.
    await expect(runCanvasLocalStreamingExport({
      bridge,
      capabilities: localComposeEnabledProfile,
      produce: async () => { throw new Error('编码失败') },
    })).rejects.toThrow('编码失败')
    expect(abortedSessions).toEqual(['11111111-1111-4111-8111-111111111111'])

    // AbortSignal cancellation also aborts the session cleanly.
    const controller = new AbortController()
    await expect(runCanvasLocalStreamingExport({
      bridge,
      capabilities: localComposeEnabledProfile,
      signal: controller.signal,
      produce: async (writer) => {
        await writer.writeChunk(0, new Uint8Array([1, 2]))
        controller.abort()
        await writer.writeChunk(2, new Uint8Array([3, 4]))
      },
    })).rejects.toThrow('已取消本机导出')
    expect(abortedSessions).toHaveLength(2)
  })

  it('keeps the entire timeline directory free of direct network primitives (I15)', () => {
    const timelineDir = path.resolve(__dirname)
    const files = fs.readdirSync(timelineDir).filter((name) => name.endsWith('.ts') && !name.endsWith('.test.ts'))
    expect(files.length).toBeGreaterThanOrEqual(4)
    for (const name of files) {
      const source = fs.readFileSync(path.join(timelineDir, name), 'utf8')
      expect(source, name).not.toMatch(/\bfetch\s*\(/)
      expect(source, name).not.toMatch(/\bXMLHttpRequest\b/)
      expect(source, name).not.toMatch(/\bWebSocket\b/)
      expect(source, name).not.toMatch(/\/api\//)
    }
  })
})
