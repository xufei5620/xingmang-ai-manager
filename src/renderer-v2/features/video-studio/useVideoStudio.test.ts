import { describe, expect, it, vi } from 'vitest'
import { missingAiAssetMessages } from '../../../../electron/ai-asset-missing'
import type { AiAssetRangeReadInput, AiVideoClip } from '../../../../electron/ipc-contract'
import { createVideoStudioProject, type VideoStudioProject } from './project'
import {
  canUseVideoStudioStreamCompose,
  runVideoStudioCompose,
  settleShot,
  videoStudioErrorMessage,
  type VideoStudioComposeRunOptions,
  type VideoStudioComposeState,
} from './useVideoStudio'
import { videoStudioAbortError } from './errors'

const clipAssetA = 'a'.repeat(43)
const clipAssetB = 'b'.repeat(43)
const musicAsset = 'm'.repeat(43)
const exportedAsset = 'e'.repeat(43)

function makeClip(assetId: string): AiVideoClip {
  return {
    assetId,
    thumbnailUrl: `xingmang-asset://thumb/v2/video/${assetId}`,
    width: 1280,
    height: 720,
    durationSeconds: 3,
  }
}

function makeProject(withMusic = false): VideoStudioProject {
  const base = createVideoStudioProject()
  return {
    ...base,
    shots: [
      { id: 'shot-1', prompt: '雨夜街头', caption: '第一幕', status: 'done', clip: makeClip(clipAssetA), trimStart: 0.5 },
      { id: 'shot-2', prompt: '阳光窗台', caption: '第二幕', status: 'done', clip: makeClip(clipAssetB), trimEnd: 0.25 },
    ],
    ...(withMusic ? { music: { assetId: musicAsset, name: '晴天配乐', durationSeconds: 30, clipSound: 'quiet' as const } } : {}),
  }
}

function makeStreamBridge(files: ReadonlyMap<string, Uint8Array>, maximumChunkBytes = 64 * 1024) {
  const writtenChunks: Array<{ sessionId: string, position: number, bytes: Uint8Array }> = []
  const abortedSessions: string[] = []
  const finishedSessions: string[] = []
  const readRanges: AiAssetRangeReadInput[] = []
  const readMusicRanges: AiAssetRangeReadInput[] = []
  const readAiVideoClip = vi.fn(async (assetId: string) => {
    const file = files.get(assetId)
    if (!file) throw new Error(missingAiAssetMessages.video)
    return file.slice()
  })
  const readVideoStudioMusic = vi.fn(async (assetId: string) => {
    const file = files.get(assetId)
    if (!file) throw new Error(missingAiAssetMessages.audio)
    return file.slice()
  })
  const storeVideoStudioExport = vi.fn(async () => makeClip(exportedAsset))

  const readFrom = (input: AiAssetRangeReadInput, missingMessage: string, log: AiAssetRangeReadInput[]) => {
    log.push(input)
    const file = files.get(input.assetId)
    if (!file) throw new Error(missingMessage)
    if (input.start === undefined || input.end === undefined) {
      return { totalBytes: file.byteLength, mimeType: 'video/mp4', bytes: new Uint8Array(0) }
    }
    return { totalBytes: file.byteLength, mimeType: 'video/mp4', bytes: file.slice(input.start, input.end) }
  }

  const bridge: VideoStudioComposeRunOptions['bridge'] = {
    readAiVideoClip,
    readVideoStudioMusic,
    storeVideoStudioExport,
    readAiVideoClipRange: vi.fn(async (input) => readFrom(input, missingAiAssetMessages.video, readRanges)),
    readVideoStudioMusicRange: vi.fn(async (input) => readFrom(input, missingAiAssetMessages.audio, readMusicRanges)),
    beginVideoStudioExport: vi.fn(async () => ({ sessionId: 'stream-session-1', maximumBytes: 512 * 1024 * 1024, maximumChunkBytes })),
    writeVideoStudioExportChunk: vi.fn(async (input) => {
      writtenChunks.push({ sessionId: input.sessionId, position: input.position, bytes: input.bytes.slice() })
      return { writtenBytes: input.bytes.byteLength, totalBytes: input.position + input.bytes.byteLength }
    }),
    finishVideoStudioExport: vi.fn(async (sessionId) => {
      finishedSessions.push(sessionId)
      return makeClip(exportedAsset)
    }),
    abortVideoStudioExport: vi.fn(async (sessionId) => {
      abortedSessions.push(sessionId)
      return { aborted: true }
    }),
  }

  return { bridge, writtenChunks, abortedSessions, finishedSessions, readRanges, readMusicRanges, readAiVideoClip, readVideoStudioMusic, storeVideoStudioExport }
}

describe('video studio recovery', () => {
  it('retains the original id and Chinese recovery notice even when the earlier submission is unconfirmed', () => {
    const shot = { id: 'a', prompt: '橘猫', caption: '', status: 'generating' as const, requestId: 'old' }
    for (const text of ['这笔作品待核对，已保留原记录。请勿重新提交，以免重复扣费。', '正在找回这笔作品，请稍后查看。无须重新提交。']) {
      const message = videoStudioErrorMessage(new Error(text))
      expect(settleShot(shot, message)).toMatchObject({ requestId: 'old', status: 'failed', error: text })
      expect(settleShot({ ...shot, unconfirmed: true }, message)).toMatchObject({ requestId: 'old', unconfirmed: true, status: 'failed', error: text })
    }
    expect(settleShot({ ...shot, unconfirmed: true })).toMatchObject({ requestId: 'old', unconfirmed: true, status: 'failed' })
  })
})

describe('useVideoStudio streaming compose wiring (Phase 3 -> Phase 4)', () => {
  it('auto-detects streaming compose capability with and without background music', () => {
    const full = makeStreamBridge(new Map()).bridge
    expect(canUseVideoStudioStreamCompose(full, false)).toBe(true)
    expect(canUseVideoStudioStreamCompose(full, true)).toBe(true)

    const { readVideoStudioMusicRange: _dropMusic, ...videoOnly } = full
    expect(canUseVideoStudioStreamCompose(videoOnly, false)).toBe(true)
    expect(canUseVideoStudioStreamCompose(videoOnly, true)).toBe(false)

    expect(canUseVideoStudioStreamCompose({}, false)).toBe(false)
  })

  it('uses zero-copy range reads, chunked writes, and finishVideoStudioExport without whole-buffer IPC reads', async () => {
    const clipDataA = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8])
    const clipDataB = new Uint8Array([10, 20, 30, 40, 50, 60])
    const musicData = new Uint8Array([99, 98, 97, 96])
    const files = new Map<string, Uint8Array>([
      [clipAssetA, clipDataA],
      [clipAssetB, clipDataB],
      [musicAsset, musicData],
    ])
    const harness = makeStreamBridge(files, 64 * 1024)
    const phases: VideoStudioComposeState[] = []
    const controller = new AbortController()

    const result = await runVideoStudioCompose({
      bridge: harness.bridge,
      project: makeProject(true),
      captions: ['第一幕', '第二幕'],
      signal: controller.signal,
      onState: (state) => phases.push(state),
      composeStream: async (request, io, options) => {
        expect(request.clips).toEqual([
          { sourceId: 'clip:0', byteLength: 8, caption: '第一幕', trimStart: 0.5 },
          { sourceId: 'clip:1', byteLength: 6, caption: '第二幕', trimEnd: 0.25 },
        ])
        expect(request.music).toEqual({ sourceId: 'music:0', byteLength: 4, gain: 0.7 })
        expect(await io.getSize('clip:0')).toBe(8)
        expect(Array.from(await io.readChunk('clip:0', 2, 6))).toEqual([3, 4, 5, 6])
        expect(Array.from(await io.readChunk('music:0', 1, 4))).toEqual([98, 97, 96])
        options.onProgress?.({ stage: 'rendering', ratio: 0.5 })
        // 写入大于 64 KB 的块，核验分片写自动按 maximumChunkBytes 切分落盘。
        const output = new Uint8Array(70 * 1024)
        output.fill(7)
        await io.writeChunk(0, output)
        return {
          mimeType: 'video/mp4',
          container: 'mp4',
          videoCodec: 'avc',
          audioCodec: 'aac',
          width: 720,
          height: 1280,
          duration: 5.25,
          totalBytesWritten: output.byteLength,
        }
      },
    })

    expect(result.streaming).toBe(true)
    expect(result.stored.assetId).toBe(exportedAsset)
    expect(result.audioCodec).toBe('aac')
    expect(harness.readAiVideoClip).not.toHaveBeenCalled()
    expect(harness.readVideoStudioMusic).not.toHaveBeenCalled()
    expect(harness.storeVideoStudioExport).not.toHaveBeenCalled()
    expect(harness.finishedSessions).toEqual(['stream-session-1'])
    expect(harness.abortedSessions).toEqual([])
    expect(harness.writtenChunks).toHaveLength(2)
    expect(harness.writtenChunks[0].position).toBe(0)
    expect(harness.writtenChunks[0].bytes.byteLength).toBe(64 * 1024)
    expect(harness.writtenChunks[1].position).toBe(64 * 1024)
    expect(harness.writtenChunks[1].bytes.byteLength).toBe(6 * 1024)
    expect(phases.map((item) => item.phase)).toEqual(['reading', 'reading', 'composing', 'storing'])
  })

  it('aborts the streaming export session cleanly on cancel and never finishes or leaks temp sessions', async () => {
    const files = new Map<string, Uint8Array>([
      [clipAssetA, new Uint8Array([1, 2, 3, 4])],
      [clipAssetB, new Uint8Array([5, 6, 7, 8])],
    ])
    const harness = makeStreamBridge(files)
    const controller = new AbortController()

    await expect(runVideoStudioCompose({
      bridge: harness.bridge,
      project: makeProject(false),
      captions: ['', ''],
      signal: controller.signal,
      onState: () => undefined,
      composeStream: async (_request, _io, options) => {
        controller.abort()
        if (options.signal?.aborted) throw videoStudioAbortError()
        throw new Error('should have aborted')
      },
    })).rejects.toMatchObject({ name: 'AbortError' })

    expect(harness.finishedSessions).toEqual([])
    expect(harness.abortedSessions).toEqual(['stream-session-1'])
  })

  it('aborts the streaming export session when the worker fails mid-compose', async () => {
    const files = new Map<string, Uint8Array>([
      [clipAssetA, new Uint8Array([1, 2, 3, 4])],
      [clipAssetB, new Uint8Array([5, 6, 7, 8])],
    ])
    const harness = makeStreamBridge(files)

    await expect(runVideoStudioCompose({
      bridge: harness.bridge,
      project: makeProject(false),
      captions: ['', ''],
      signal: new AbortController().signal,
      onState: () => undefined,
      composeStream: async () => {
        throw new Error('合成失败测试')
      },
    })).rejects.toThrow('合成失败测试')

    expect(harness.finishedSessions).toEqual([])
    expect(harness.abortedSessions).toEqual(['stream-session-1'])
  })

  it('falls back seamlessly to legacy in-memory compose when streaming IPC methods are absent or options.compose is provided', async () => {
    const clipDataA = new Uint8Array([1, 2, 3, 4])
    const clipDataB = new Uint8Array([5, 6, 7, 8])
    const files = new Map<string, Uint8Array>([
      [clipAssetA, clipDataA],
      [clipAssetB, clipDataB],
    ])
    const legacyCompose = vi.fn(async () => ({
      data: new Uint8Array([9, 9, 9]).buffer,
      mimeType: 'video/mp4',
      videoCodec: 'avc' as const,
      audioCodec: null,
      width: 720,
      height: 1280,
      duration: 6,
    }))
    const legacyBridge: VideoStudioComposeRunOptions['bridge'] = {
      readAiVideoClip: vi.fn(async (assetId) => files.get(assetId)!.slice()),
      readVideoStudioMusic: vi.fn(async () => new Uint8Array(0)),
      storeVideoStudioExport: vi.fn(async () => makeClip(exportedAsset)),
    }

    const result = await runVideoStudioCompose({
      bridge: legacyBridge,
      project: makeProject(false),
      captions: ['第一幕', '第二幕'],
      signal: new AbortController().signal,
      onState: () => undefined,
      compose: legacyCompose,
    })

    expect(result.streaming).toBe(false)
    expect(result.stored.assetId).toBe(exportedAsset)
    expect(legacyCompose).toHaveBeenCalledTimes(1)
    expect(legacyBridge.readAiVideoClip).toHaveBeenCalledTimes(2)
    expect(legacyBridge.storeVideoStudioExport).toHaveBeenCalledTimes(1)
  })
})
