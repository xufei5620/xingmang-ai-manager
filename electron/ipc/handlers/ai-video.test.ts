import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { WebContents } from 'electron'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AiAudioAssetStore } from '../../ai-audio-asset-store'
import { AiVideoAssetStore, MAXIMUM_VIDEO_STREAM_CHUNK_BYTES } from '../../ai-video-asset-store'
import {
  aiVideoStreamingChannels,
  createAiVideoStreamingHandlers,
  maximumActiveExportSessionsPerSender,
  registerAiVideoStreamingHandlers,
} from './ai-video'

const roots: string[] = []

afterEach(() => {
  vi.restoreAllMocks()
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true })
})

function box(type: string, payload: Buffer): Buffer {
  const header = Buffer.alloc(8)
  header.writeUInt32BE(header.length + payload.length, 0)
  header.write(type, 4, 4, 'ascii')
  return Buffer.concat([header, payload])
}

function sampleMp4(durationMs = 4_200): Buffer {
  const movieHeader = Buffer.alloc(20)
  movieHeader.writeUInt32BE(1_000, 12)
  movieHeader.writeUInt32BE(durationMs, 16)
  const trackHeader = Buffer.alloc(84)
  trackHeader.writeUInt32BE(1_280 * 65_536, 76)
  trackHeader.writeUInt32BE(720 * 65_536, 80)
  const handler = Buffer.alloc(12)
  handler.write('vide', 8, 4, 'ascii')
  return Buffer.concat([
    box('ftyp', Buffer.from('isom\0\0\0\0isom', 'binary')),
    box('mdat', Buffer.from('video-frame-bytes-0123456789abcdef')),
    box('moov', Buffer.concat([
      box('mvhd', movieHeader),
      box('trak', Buffer.concat([box('tkhd', trackHeader), box('mdia', box('hdlr', handler))])),
    ])),
  ])
}

function sampleWav(): Buffer {
  const sampleRate = 8_000
  const dataBytes = sampleRate * 2
  const bytes = Buffer.alloc(44 + dataBytes)
  bytes.write('RIFF', 0, 4, 'ascii')
  bytes.writeUInt32LE(bytes.length - 8, 4)
  bytes.write('WAVE', 8, 4, 'ascii')
  bytes.write('fmt ', 12, 4, 'ascii')
  bytes.writeUInt32LE(16, 16)
  bytes.writeUInt16LE(1, 20)
  bytes.writeUInt16LE(1, 22)
  bytes.writeUInt32LE(sampleRate, 24)
  bytes.writeUInt32LE(sampleRate * 2, 28)
  bytes.writeUInt16LE(2, 32)
  bytes.writeUInt16LE(16, 34)
  bytes.write('data', 36, 4, 'ascii')
  bytes.writeUInt32LE(dataBytes, 40)
  return bytes
}

function fakeSender(id: number): { sender: WebContents; destroy: () => void; emit: (event: string) => void } {
  const emitter = new EventEmitter()
  let destroyed = false
  const sender = Object.assign(emitter, {
    id,
    isDestroyed: () => destroyed,
  }) as unknown as WebContents
  return {
    sender,
    destroy: () => {
      destroyed = true
      emitter.emit('destroyed')
    },
    emit: (event) => {
      emitter.emit(event)
    },
  }
}

function listAllFiles(directory: string): string[] {
  if (!fs.existsSync(directory)) return []
  const result: string[] = []
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const full = path.join(directory, entry.name)
    if (entry.isDirectory()) result.push(...listAllFiles(full))
    else result.push(full)
  }
  return result
}

describe('ai-video streaming IPC handlers', () => {
  it('registers all 6 streaming channels through registerAiVideoStreamingHandlers', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-ipc-video-reg-'))
    roots.push(root)
    const videoStore = new AiVideoAssetStore({ outputRoot: path.join(root, 'videos') })
    const audioStore = new AiAudioAssetStore({ outputRoot: path.join(root, 'audio') })
    const registered: string[] = []
    registerAiVideoStreamingHandlers((channel) => { registered.push(channel) }, {
      currentUserId: () => 7,
      videoAssets: () => videoStore,
      videoStoreOf: async () => videoStore,
      audioAssets: () => audioStore,
    })
    expect(registered).toEqual([
      aiVideoStreamingChannels.readClipRange,
      aiVideoStreamingChannels.readMusicRange,
      aiVideoStreamingChannels.beginExport,
      aiVideoStreamingChannels.writeExportChunk,
      aiVideoStreamingChannels.finishExport,
      aiVideoStreamingChannels.abortExport,
    ])
  })

  it('streams owned video and audio byte ranges, supports project stores and re-verifies account switches', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-ipc-video-range-'))
    roots.push(root)
    const globalVideos = new AiVideoAssetStore({ outputRoot: path.join(root, 'global-videos') })
    const projectVideos = new AiVideoAssetStore({ outputRoot: path.join(root, 'project-videos') })
    const audioStore = new AiAudioAssetStore({ outputRoot: path.join(root, 'audio') })
    const wavPath = path.join(root, 'bgm.wav')
    const wavBytes = sampleWav()
    fs.writeFileSync(wavPath, wavBytes)

    const globalClipBytes = sampleMp4(4_200)
    const projectClipBytes = sampleMp4(7_500)
    const globalClip = await globalVideos.storeComposed(7, globalClipBytes)
    const projectClip = await projectVideos.storeComposed(7, projectClipBytes)
    const music = await audioStore.storeLocalFile(7, wavPath)

    let activeUserId: number | null = 7
    let switchDuringLocate = false
    const handlers = createAiVideoStreamingHandlers({
      currentUserId: () => {
        if (!activeUserId) throw new Error('请先登录星芒账号')
        return activeUserId
      },
      videoAssets: () => globalVideos,
      videoStoreOf: async (_userId, assetId) => {
        if (switchDuringLocate) activeUserId = 8
        return assetId === projectClip.assetId ? projectVideos : globalVideos
      },
      audioAssets: () => audioStore,
    })
    const { sender } = fakeSender(101)

    // Probe-only & ranged video reads across global and canvas-project stores.
    await expect(handlers.readClipRange({ sender }, { assetId: globalClip.assetId })).resolves.toEqual({
      totalBytes: globalClipBytes.length,
      mimeType: 'video/mp4',
      bytes: Buffer.alloc(0),
    })
    await expect(handlers.readClipRange({ sender }, { assetId: globalClip.assetId, start: 4, end: 20 })).resolves.toEqual({
      totalBytes: globalClipBytes.length,
      mimeType: 'video/mp4',
      bytes: globalClipBytes.subarray(4, 20),
    })
    await expect(handlers.readClipRange({ sender }, { assetId: projectClip.assetId, start: 0, end: 16 })).resolves.toEqual({
      totalBytes: projectClipBytes.length,
      mimeType: 'video/mp4',
      bytes: projectClipBytes.subarray(0, 16),
    })

    // Audio probe & range reads.
    await expect(handlers.readMusicRange({ sender }, { assetId: music.assetId })).resolves.toEqual({
      totalBytes: wavBytes.length,
      mimeType: 'audio/wav',
      bytes: Buffer.alloc(0),
    })
    await expect(handlers.readMusicRange({ sender }, { assetId: music.assetId, start: 16, end: 64 })).resolves.toEqual({
      totalBytes: wavBytes.length,
      mimeType: 'audio/wav',
      bytes: wavBytes.subarray(16, 64),
    })

    // Out-of-bounds range is rejected.
    await expect(handlers.readClipRange({ sender }, { assetId: globalClip.assetId, start: 0, end: globalClipBytes.length + 1 }))
      .rejects.toThrow('读取视频失败，请重试')
    await expect(handlers.readMusicRange({ sender }, { assetId: music.assetId, start: wavBytes.length, end: wavBytes.length + 1 }))
      .rejects.toThrow('读取音频失败，请重试')

    // Mid-flight account switch during store resolution is blocked immediately.
    switchDuringLocate = true
    await expect(handlers.readClipRange({ sender }, { assetId: globalClip.assetId, start: 0, end: 16 }))
      .rejects.toThrow('账号已切换')
    switchDuringLocate = false
    // Now user 8 cannot read user 7's clips or music.
    await expect(handlers.readClipRange({ sender }, { assetId: globalClip.assetId })).rejects.toThrow('该视频已不在本机')
    await expect(handlers.readMusicRange({ sender }, { assetId: music.assetId })).rejects.toThrow('该音频已不在本机')
  })

  it('completes streaming export atomically, enforces max 2 concurrent sessions per sender and isolates senders', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-ipc-video-export-'))
    roots.push(root)
    const videoStore = new AiVideoAssetStore({ outputRoot: path.join(root, 'videos') })
    const audioStore = new AiAudioAssetStore({ outputRoot: path.join(root, 'audio') })
    const handlers = createAiVideoStreamingHandlers({
      currentUserId: () => 7,
      videoAssets: () => videoStore,
      videoStoreOf: async () => videoStore,
      audioAssets: () => audioStore,
    })
    const senderA = fakeSender(1)
    const senderB = fakeSender(2)

    // Concurrently starting 3 exports on the same sender caps cleanly at 2.
    const [first, second, third] = await Promise.allSettled([
      handlers.beginExport({ sender: senderA.sender }),
      handlers.beginExport({ sender: senderA.sender }),
      handlers.beginExport({ sender: senderA.sender }),
    ])
    const fulfilled = [first, second, third].filter((item) => item.status === 'fulfilled')
    const rejected = [first, second, third].filter((item) => item.status === 'rejected')
    expect(fulfilled).toHaveLength(maximumActiveExportSessionsPerSender)
    expect(rejected).toHaveLength(1)
    expect((rejected[0] as PromiseRejectedResult).reason).toMatchObject({ message: expect.stringContaining('过多') })
    expect(handlers.activeSessionCount(1)).toBe(2)

    const session1 = (fulfilled[0] as PromiseFulfilledResult<Awaited<ReturnType<typeof handlers.beginExport>>>).value
    const session2 = (fulfilled[1] as PromiseFulfilledResult<Awaited<ReturnType<typeof handlers.beginExport>>>).value
    expect(session1.maximumChunkBytes).toBe(MAXIMUM_VIDEO_STREAM_CHUNK_BYTES)

    // Another window cannot write, finish or abort senderA's session.
    const film = sampleMp4(5_600)
    await expect(handlers.writeExportChunk({ sender: senderB.sender }, { sessionId: session1.sessionId, position: 0, bytes: film }))
      .rejects.toThrow('本次合成已结束，请重新合成')
    await expect(handlers.finishExport({ sender: senderB.sender }, session1.sessionId)).rejects.toThrow('本次合成已结束，请重新合成')
    await expect(handlers.abortExport({ sender: senderB.sender }, session1.sessionId)).resolves.toEqual({ aborted: false })
    expect(handlers.activeSessionCount(1)).toBe(2)

    // Write session1 in two chunks and finish cleanly.
    const split = 32
    await expect(handlers.writeExportChunk({ sender: senderA.sender }, {
      sessionId: session1.sessionId,
      position: 0,
      bytes: film.subarray(0, split),
    })).resolves.toEqual({ writtenBytes: split, totalBytes: split })
    await expect(handlers.writeExportChunk({ sender: senderA.sender }, {
      sessionId: session1.sessionId,
      position: split,
      bytes: film.subarray(split),
    })).resolves.toEqual({ writtenBytes: film.length - split, totalBytes: film.length })

    const clip = await handlers.finishExport({ sender: senderA.sender }, session1.sessionId)
    expect(clip).toMatchObject({
      width: 1280,
      height: 720,
      durationSeconds: 5.6,
      thumbnailUrl: expect.stringContaining(clip.assetId),
    })
    await expect(videoStore.readOwned(7, clip.assetId)).resolves.toMatchObject({ bytes: film })

    // Abort session2 idempotently; no temp files left behind, and slots are freed.
    await expect(handlers.abortExport({ sender: senderA.sender }, session2.sessionId)).resolves.toEqual({ aborted: true })
    await expect(handlers.abortExport({ sender: senderA.sender }, session2.sessionId)).resolves.toEqual({ aborted: false })
    expect(handlers.activeSessionCount(1)).toBe(0)
    expect(listAllFiles(path.join(root, 'videos', 'user-7')).map((file) => path.basename(file))).toEqual([`xingmang-${clip.assetId}.mp4`])
  })

  it('aborts and deletes temporary files automatically on account switch or sender destruction', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-ipc-video-cleanup-'))
    roots.push(root)
    const videoStore = new AiVideoAssetStore({ outputRoot: path.join(root, 'videos') })
    const audioStore = new AiAudioAssetStore({ outputRoot: path.join(root, 'audio') })
    let userId: number | null = 7
    const handlers = createAiVideoStreamingHandlers({
      currentUserId: () => {
        if (!userId) throw new Error('请先登录星芒账号')
        return userId
      },
      videoAssets: () => videoStore,
      videoStoreOf: async () => videoStore,
      audioAssets: () => audioStore,
    })

    // 1. Account switch during writeExportChunk aborts & deletes temp file.
    const sender1 = fakeSender(11)
    const s1 = await handlers.beginExport({ sender: sender1.sender })
    await handlers.writeExportChunk({ sender: sender1.sender }, { sessionId: s1.sessionId, position: 0, bytes: Buffer.from('0123456789abcdef') })
    userId = 8
    await expect(handlers.writeExportChunk({ sender: sender1.sender }, { sessionId: s1.sessionId, position: 16, bytes: Buffer.from('more') }))
      .rejects.toThrow('账号已切换')
    expect(handlers.activeSessionCount(11)).toBe(0)
    expect(listAllFiles(path.join(root, 'videos', 'user-7'))).toEqual([])

    // 2. Account switch right before finishExport aborts & deletes temp file.
    userId = 7
    const s2 = await handlers.beginExport({ sender: sender1.sender })
    await handlers.writeExportChunk({ sender: sender1.sender }, { sessionId: s2.sessionId, position: 0, bytes: sampleMp4() })
    userId = null
    await expect(handlers.finishExport({ sender: sender1.sender }, s2.sessionId)).rejects.toThrow('账号已切换')
    expect(handlers.activeSessionCount(11)).toBe(0)
    expect(listAllFiles(path.join(root, 'videos', 'user-7'))).toEqual([])

    // 3. Sender destruction aborts all active sessions for that window and removes temp files.
    userId = 7
    const sender2 = fakeSender(22)
    const a = await handlers.beginExport({ sender: sender2.sender })
    const b = await handlers.beginExport({ sender: sender2.sender })
    await handlers.writeExportChunk({ sender: sender2.sender }, { sessionId: a.sessionId, position: 0, bytes: Buffer.from('partial-a-012345') })
    await handlers.writeExportChunk({ sender: sender2.sender }, { sessionId: b.sessionId, position: 0, bytes: Buffer.from('partial-b-012345') })
    expect(handlers.activeSessionCount(22)).toBe(2)

    sender2.destroy()
    // Give the async cleanup handler a tick to finish unlinking temp files.
    await vi.waitFor(() => {
      expect(handlers.activeSessionCount(22)).toBe(0)
      expect(listAllFiles(path.join(root, 'videos', 'user-7'))).toEqual([])
    })
  })

  // 合成到一半界面崩了自动重载、或客户点「重新加载」：窗口还是那个，新页面已经不知道这几次导出了。
  // 不收掉的话，漏两次后这个窗口再合成就一直报「同时进行的视频导出任务过多」，只能重启星芒。
  it.each(['did-navigate', 'render-process-gone'])('aborts the sessions a page left behind on %s and lets the new page export again', async (event) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-ipc-video-reload-'))
    roots.push(root)
    const videoStore = new AiVideoAssetStore({ outputRoot: path.join(root, 'videos') })
    const audioStore = new AiAudioAssetStore({ outputRoot: path.join(root, 'audio') })
    const handlers = createAiVideoStreamingHandlers({
      currentUserId: () => 7,
      videoAssets: () => videoStore,
      videoStoreOf: async () => videoStore,
      audioAssets: () => audioStore,
    })
    const page = fakeSender(33)
    const other = fakeSender(44)
    const kept = await handlers.beginExport({ sender: other.sender })
    for (let index = 0; index < maximumActiveExportSessionsPerSender; index += 1) {
      const started = await handlers.beginExport({ sender: page.sender })
      await handlers.writeExportChunk({ sender: page.sender }, { sessionId: started.sessionId, position: 0, bytes: Buffer.from('partial-012345') })
    }
    await expect(handlers.beginExport({ sender: page.sender })).rejects.toThrow('同时进行的视频导出任务过多')

    // The sessions are dropped before the cleanup awaits anything, so the count is checked right away.
    page.emit(event)
    expect(handlers.activeSessionCount(33)).toBe(0)
    expect(handlers.activeSessionCount(44)).toBe(1)
    const again = await handlers.beginExport({ sender: page.sender })
    expect(handlers.activeSessionCount(33)).toBe(1)
    await handlers.abortExport({ sender: page.sender }, again.sessionId)
    await handlers.abortExport({ sender: other.sender }, kept.sessionId)
    // The left-behind temp files are unlinked in the background; give a slow Windows runner room (R16).
    await vi.waitFor(() => expect(listAllFiles(path.join(root, 'videos', 'user-7'))).toEqual([]), { timeout: 10_000 })
  })
})
