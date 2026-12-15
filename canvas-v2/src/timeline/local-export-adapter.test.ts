import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import type { PersistedWorkflowSequence } from '../model'
import type { TimelineCodecs } from './composition-codecs'
import { exportTimelineComposition } from './composition-export'
import { buildDirectorStoryboardPlan } from './director-storyboard'
import { resolveTimelineNodeDurationSeconds } from '../components/timeline/canvas-timeline-bridge'
import { fullCanvasCapabilities } from '../host-capabilities.test-fixture'
import { resolveCanvasCapabilities, v2EquivalentCapabilities } from '../host-capabilities'
import {
  CANVAS_LOCAL_EXPORT_UNAVAILABLE_MESSAGE,
  planTimelineExport,
  saveTimelineOriginal,
  canUseCanvasLocalExport,
  createHostMediaRangeReader,
  originalDurationMatchesSlot,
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
  const beginLocalExport = vi.fn<NonNullable<CanvasLocalExportHostBridge['beginLocalExport']>>(async () => {
    totalBytes = 0
    return {
      sessionId: '11111111-1111-4111-8111-111111111111',
      maximumBytes: 512 * 1024 * 1024,
      maximumChunkBytes: 4 * 1024 * 1024,
    }
  })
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

describe('local-export-adapter (zero-network streaming bridge)', () => {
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
    })).toThrow('素材无法读取')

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
    })).rejects.toThrow('已取消导出')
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

function unedited(): PersistedWorkflowSequence {
  return {
    id: 's', name: '原片', aspectRatio: '16:9', fps: 24,
    clips: [{ id: 'c', assetId: validAssetId, mediaKind: 'video', label: '现有视频',
      startSeconds: 0, durationSeconds: 3, trimInSeconds: 0, trimOutSeconds: 3,
      sourceDurationSeconds: 3, transitionOut: { kind: 'cut', durationSeconds: 0 } }],
  }
}

describe('original-only export safety', () => {
  it('rejects every non-identity edit before reading an asset or starting a session', async () => {
    const original = unedited()
    expect(planTimelineExport(original)).toMatchObject({ kind: 'original', assetId: validAssetId })
    const template = buildDirectorStoryboardPlan({ idea: '四个镜头' }).sequence
    for (const clip of template.clips) { clip.assetId = validAssetId; clip.mediaKind = 'video' }
    const source = original.clips[0]
    const complex: PersistedWorkflowSequence[] = [
      template, { ...original, clips: [source, { ...source, id: 'other', startSeconds: 3 }] },
      { ...original, subtitles: template.subtitles }, { ...original, audioClips: template.audioClips },
      ...[
        { startSeconds: 1 }, { trimInSeconds: 0.2 }, { trimOutSeconds: 2 },
        { durationSeconds: 4 }, { sourceDurationSeconds: 4 }, { muted: true }, { gain: 0.5 },
        { unconfirmed: true }, { unrecorded: true }, { assetId: undefined }, { assetId: 'invalid' },
        { mediaKind: 'image' as const }, { transitionOut: { kind: 'dissolve' as const, durationSeconds: 0.2 } },
        { transitionOut: { kind: 'fade-black' as const, durationSeconds: 1 } },
      ].map((change) => ({ ...original, clips: [{ ...source, ...change }] })),
    ]
    const { bridge } = createMockBridge(new Uint8Array(20))
    for (const sequence of complex) {
      expect(planTimelineExport(sequence).kind).toBe('blocked')
      await expect(saveTimelineOriginal(sequence, { bridge, capabilities: localComposeEnabledProfile })).rejects.toThrow()
    }
    expect(bridge.readMediaRange).not.toHaveBeenCalled()
    expect(bridge.beginLocalExport).not.toHaveBeenCalled()
    expect(bridge.finishLocalExport).not.toHaveBeenCalled()
  })

  it('gives the original-only reason before a missing shot, so nobody fills in footage that still cannot be saved', () => {
    const originalOnly = '画布只能保存单段未剪辑的原片；剪辑后的成片请到创作页「视频」导出。'
    const template = buildDirectorStoryboardPlan({ idea: '四个镜头' }).sequence
    expect(template.clips.some((clip) => !clip.assetId)).toBe(true)
    expect(planTimelineExport(template)).toEqual({ kind: 'blocked', message: originalOnly })
    const source = unedited().clips[0]
    expect(planTimelineExport({ ...unedited(), clips: [{ ...source, trimInSeconds: 0.2 }] })).toEqual({ kind: 'blocked', message: originalOnly })
    expect(planTimelineExport({ ...unedited(), clips: [{ ...source, assetId: undefined }] })).toEqual({
      kind: 'blocked', message: '第 1 个镜头缺少可用素材，请先在时间轴选择已有镜次，或回到源节点核对结果。',
    })
  })

  it('accepts a generated clip whose measured length the pool rounded, and still refuses a different clip', () => {
    // 121 frames at 24 per second, as a generated MP4 reports it in its header.
    const measured = 121 / 24
    const slot = resolveTimelineNodeDurationSeconds({ id: 'v', data: { result: { kind: 'video', durationSeconds: measured } } } as never, 'video')
    expect(slot).toBe(5.04)
    expect(originalDurationMatchesSlot(measured, slot, 24)).toBe(true)
    expect(originalDurationMatchesSlot(5.005, 5, 60)).toBe(true)
    expect(originalDurationMatchesSlot(5, 6, 24)).toBe(false)
    expect(originalDurationMatchesSlot(5.03, 5, 24)).toBe(false)
    expect(originalDurationMatchesSlot(5.01, 5, 60)).toBe(false)
    expect(originalDurationMatchesSlot(Number.NaN, 5, 24)).toBe(false)
    expect(originalDurationMatchesSlot(5, 0, 24)).toBe(false)
    expect(originalDurationMatchesSlot(5.01, 5, Number.NaN)).toBe(true)
  })

  it('rejects incomplete and inconsistent ranges', async () => {
    const { bridge } = createMockBridge(new Uint8Array(10))
    const reader = createHostMediaRangeReader('video', validAssetId, { bridge, capabilities: localComposeEnabledProfile })
    expect(await reader.getSize()).toBe(10)
    for (const [totalBytes, size] of [[10, 0], [10, 9], [11, 10], [10, 11]]) {
      bridge.readMediaRange.mockResolvedValueOnce({ totalBytes, mimeType: 'video/mp4', bytes: new Uint8Array(size) })
      await expect(reader.read(0, 10)).rejects.toThrow()
    }
  })

  it('aborts on a short write, an empty stream or a missing receipt', async () => {
    const { bridge } = createMockBridge(new Uint8Array(10))
    const write = () => runCanvasLocalStreamingExport({
      bridge, capabilities: localComposeEnabledProfile,
      produce: async (writer) => { await writer.writeChunk(0, new Uint8Array(10)) },
    })
    bridge.writeLocalExportChunk.mockResolvedValueOnce({ writtenBytes: 8, totalBytes: 8 })
    await expect(write()).rejects.toThrow()
    await expect(runCanvasLocalStreamingExport({ bridge, capabilities: localComposeEnabledProfile, produce: async () => {} })).rejects.toThrow()
    expect(bridge.finishLocalExport).not.toHaveBeenCalled()
    expect(bridge.abortLocalExport).toHaveBeenCalledTimes(2)
    bridge.finishLocalExport.mockResolvedValueOnce({ assetId: '', mimeType: 'video/mp4', fileName: 'bad.mp4', localUrl: '', taskId: 'bad' })
    await expect(write()).rejects.toThrow()
  })
})

it('aborts once while a producer is stalled, and never aborts an accepted finalization', async () => {
  for (const finalizing of [false, true]) {
    const { bridge } = createMockBridge(new Uint8Array(2))
    const controller = new AbortController()
    let release!: () => void
    const stalled = new Promise<void>((resolve) => { release = resolve })
    if (finalizing) {
      const finish = bridge.finishLocalExport.getMockImplementation()!
      bridge.finishLocalExport.mockImplementationOnce(async (id) => {
        await stalled
        return finish(id)
      })
    }
    const pending = runCanvasLocalStreamingExport({
      bridge, signal: controller.signal, capabilities: localComposeEnabledProfile,
      async produce(writer) {
        await writer.writeChunk(0, new Uint8Array([1, 2]))
        if (!finalizing) await stalled
      },
    })
    await vi.waitFor(() => expect(finalizing ? bridge.finishLocalExport : bridge.writeLocalExportChunk).toHaveBeenCalledOnce())
    controller.abort()
    const immediate = bridge.abortLocalExport.mock.calls.length
    release()
    if (finalizing) await expect(pending).resolves.toMatchObject({ mimeType: 'video/mp4' })
    else await expect(pending).rejects.toThrow()
    expect(immediate).toBe(finalizing ? 0 : 1)
    expect(bridge.abortLocalExport).toHaveBeenCalledTimes(finalizing ? 0 : 1)
    expect(bridge.finishLocalExport).toHaveBeenCalledTimes(finalizing ? 1 : 0)
  }
})

it('checks the current scope again between two pieces of one encoded chunk', async () => {
  const { bridge } = createMockBridge(new Uint8Array(2))
  bridge.beginLocalExport.mockResolvedValueOnce({ sessionId: 'a', maximumBytes: 8, maximumChunkBytes: 2 })
  let current = true
  bridge.writeLocalExportChunk.mockImplementationOnce(async () => {
    current = false
    return { writtenBytes: 2, totalBytes: 2 }
  })
  await expect(runCanvasLocalStreamingExport({
    bridge, isCurrent: () => current, capabilities: localComposeEnabledProfile,
    async produce(writer) { await writer.writeChunk(0, new Uint8Array(4)) },
  })).rejects.toThrow(/工程或剪辑/)
  expect(bridge.writeLocalExportChunk).toHaveBeenCalledOnce()
  expect(bridge.abortLocalExport).toHaveBeenCalledOnce()
  expect(bridge.finishLocalExport).not.toHaveBeenCalled()
})

it('fails closed without a desktop bridge or on late metadata from an old scope', async () => {
  const { bridge } = createMockBridge(new Uint8Array(8))
  let current = true
  const loadCodecs = vi.fn(async (): Promise<TimelineCodecs> => ({
    async inspect(source) {
      expect(Object.keys(source).sort()).toEqual(['getSize', 'kind', 'read'])
      expect(await source.getSize()).toBe(8)
      await expect(source.read(0, 4 * 1024 * 1024 + 1)).rejects.toThrow(/素材读取异常/)
      current = false
      await expect(source.read(0, 1)).rejects.toThrow(/工程或剪辑/)
      return { duration: 3 }
    },
    frames: vi.fn(), samples: vi.fn(), caption: vi.fn(), prepare: vi.fn(),
  }))
  const options = {
    bridge, isCurrent: () => current, onProgress: vi.fn(), resolution: 720 as const,
    signal: new AbortController().signal, capabilities: localComposeEnabledProfile, loadCodecs,
  }
  await expect(exportTimelineComposition(unedited(), {
    ...options, capabilities: { ...localComposeEnabledProfile, host: 'web' },
  })).rejects.toThrow(/暂不支持在画布中导出成片/)
  await expect(exportTimelineComposition(unedited(), { ...options, bridge: {} })).rejects.toThrow(/暂不支持在画布中导出成片/)
  expect(loadCodecs).not.toHaveBeenCalled()
  await expect(exportTimelineComposition(unedited(), options)).rejects.toThrow(/工程或剪辑/)
  expect(bridge.readMediaRange).toHaveBeenCalledOnce()
  expect(bridge.beginLocalExport).not.toHaveBeenCalled()
})
