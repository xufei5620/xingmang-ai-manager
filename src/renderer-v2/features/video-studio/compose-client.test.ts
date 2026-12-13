import { describe, expect, it } from 'vitest'
import {
  composeInVideoStudioWorker,
  composeStreamInVideoStudioWorker,
  type VideoStudioStreamWorkerPort,
  type VideoStudioWorkerListener,
  type VideoStudioWorkerPort,
} from './compose-client'
import type {
  VideoStudioComposeProgress,
  VideoStudioComposeRequest,
  VideoStudioStreamComposeRequest,
  VideoStudioWorkerInboundMessage,
  VideoStudioWorkerMessage,
  VideoStudioWorkerStartMessage,
} from './compose-protocol'
import { createVideoStudioWorkerHandler, type VideoStudioWorkerHandlerDeps } from './compose-worker'
import { VideoStudioError } from './errors'

function fakeWorker(options: { failStart?: boolean } = {}) {
  const state: { message?: VideoStudioWorkerMessage, transfer?: Transferable[], listener?: VideoStudioWorkerListener, terminated: number } = { terminated: 0 }
  const port: VideoStudioWorkerPort = {
    start(message, transfer, listener) {
      if (options.failStart) throw new DOMException('detached', 'DataCloneError')
      state.message = message
      state.transfer = transfer
      state.listener = listener
    },
    terminate() { state.terminated += 1 },
  }
  return { port, state }
}

function request(): VideoStudioComposeRequest {
  return { clips: [{ data: new ArrayBuffer(4) }, { data: new ArrayBuffer(8), caption: '字幕' }], options: { aspect: '16:9', resolution: 480, fit: 'contain', frameRate: 25 } }
}

const result = { data: new ArrayBuffer(16), mimeType: 'video/mp4', videoCodec: 'avc', audioCodec: null, width: 854, height: 480, duration: 2 }

describe('video studio compose client', () => {
  it('hands the clip bytes to the worker and resolves with its result', async () => {
    const { port, state } = fakeWorker()
    const progress: VideoStudioComposeProgress[] = []
    const input = request()
    const pending = composeInVideoStudioWorker(input, { createWorker: () => port, onProgress: (value) => progress.push(value) })
    expect(state.message).toEqual({ kind: 'compose', request: input })
    expect(state.transfer).toEqual(input.clips.map((clip) => clip.data))
    state.listener?.message({ kind: 'progress', progress: { stage: 'rendering', ratio: 0.5 } })
    state.listener?.message({ kind: 'done', result })
    await expect(pending).resolves.toEqual(result)
    expect(progress).toEqual([{ stage: 'rendering', ratio: 0.5 }])
    expect(state.terminated).toBe(1)
    state.listener?.message({ kind: 'progress', progress: { stage: 'finishing', ratio: 1 } })
    expect(progress).toHaveLength(1)
  })

  it('passes the worker failure message through', async () => {
    const { port, state } = fakeWorker()
    const pending = composeInVideoStudioWorker(request(), { createWorker: () => port })
    state.listener?.message({ kind: 'failed', message: '第 2 段片段中无画面', detail: 'Error: no track' })
    await expect(pending).rejects.toThrow('第 2 段片段中无画面')
    expect(state.terminated).toBe(1)
  })

  it('fails on a reply it cannot read or a worker that dies', async () => {
    const unreadable = fakeWorker()
    const first = composeInVideoStudioWorker(request(), { createWorker: () => unreadable.port })
    unreadable.state.listener?.message({ kind: 'done', result: { ...result, data: null } })
    await expect(first).rejects.toThrow('合成时出现问题，请重试')

    const dying = fakeWorker()
    const second = composeInVideoStudioWorker(request(), { createWorker: () => dying.port })
    dying.state.listener?.error()
    await expect(second).rejects.toThrow('合成时出现问题，请重试')
    expect(dying.state.terminated).toBe(1)
  })

  it('closes the worker straight away when cancelled', async () => {
    const { port, state } = fakeWorker()
    const controller = new AbortController()
    const pending = composeInVideoStudioWorker(request(), { createWorker: () => port, signal: controller.signal })
    controller.abort()
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
    expect(state.terminated).toBe(1)
    state.listener?.message({ kind: 'done', result })
    expect(state.terminated).toBe(1)
  })

  it('never starts a worker for a request that was already cancelled', async () => {
    let created = 0
    const controller = new AbortController()
    controller.abort()
    await expect(composeInVideoStudioWorker(request(), { signal: controller.signal, createWorker: () => { created += 1; return fakeWorker().port } }))
      .rejects.toMatchObject({ name: 'AbortError' })
    expect(created).toBe(0)
  })

  it('reports clip bytes that cannot be handed over', async () => {
    const { port, state } = fakeWorker({ failStart: true })
    await expect(composeInVideoStudioWorker(request(), { createWorker: () => port })).rejects.toThrow('合成时出现问题，请重试')
    expect(state.terminated).toBe(1)
  })

  it('streams chunks between client and worker handler with Transferable ArrayBuffers and terminates on abort', async () => {
    const transfersToWorker: Transferable[][] = []
    const transfersFromWorker: Transferable[][] = []
    let terminated = 0

    function createPairedPort(deps: VideoStudioWorkerHandlerDeps): VideoStudioStreamWorkerPort {
      let listener: VideoStudioWorkerListener | null = null
      let closed = false
      const workerHandle = createVideoStudioWorkerHandler((reply, transfer = []) => {
        if (closed) return
        transfersFromWorker.push(transfer)
        queueMicrotask(() => {
          if (!closed) listener?.message(reply)
        })
      }, deps)
      return {
        start(message: VideoStudioWorkerStartMessage, transfer, nextListener) {
          listener = nextListener
          transfersToWorker.push(transfer)
          queueMicrotask(() => {
            if (!closed) workerHandle(message)
          })
        },
        post(message: VideoStudioWorkerInboundMessage, transfer = []) {
          if (closed) return
          transfersToWorker.push(transfer)
          queueMicrotask(() => {
            if (!closed) workerHandle(message)
          })
        },
        terminate() {
          closed = true
          terminated += 1
        },
      }
    }

    const written: Array<{ position: number, bytes: Uint8Array }> = []
    const streamRequest: VideoStudioStreamComposeRequest = {
      clips: [{ sourceId: 'clip-0' }],
      options: { aspect: '16:9', resolution: 480, fit: 'contain', frameRate: 25 },
    }
    const progress: VideoStudioComposeProgress[] = []

    const streamResult = await composeStreamInVideoStudioWorker(streamRequest, {
      async getSize(sourceId) {
        expect(sourceId).toBe('clip-0')
        return 1024
      },
      async readChunk(_sourceId, start, end) {
        const bytes = new Uint8Array(end - start)
        bytes.fill(0x5a)
        return bytes
      },
      async writeChunk(position, data) {
        written.push({ position, bytes: data.slice() })
      },
    }, {
      onProgress: (value) => progress.push(value),
      createWorker: () => createPairedPort({
        async composeStream(input, hooks) {
          hooks.onProgress?.({ stage: 'reading', ratio: 0.05 })
          const size = await input.clips[0].source.getSize()
          expect(size).toBe(1024)
          const slice = await input.clips[0].source.read(0, 256)
          expect(slice.byteLength).toBe(256)
          expect(slice[0]).toBe(0x5a)
          hooks.onProgress?.({ stage: 'rendering', ratio: 0.5 })
          const outChunk = new Uint8Array(128)
          outChunk.fill(0x33)
          await input.sink.write(0, outChunk)
          await input.sink.write(128, outChunk)
          hooks.onProgress?.({ stage: 'finishing', ratio: 1 })
          return {
            mimeType: 'video/mp4',
            container: 'mp4',
            videoCodec: 'avc',
            audioCodec: 'aac',
            width: 854,
            height: 480,
            duration: 2,
            totalBytesWritten: 256,
          }
        },
      }),
    })

    expect(streamResult).toMatchObject({ container: 'mp4', totalBytesWritten: 256 })
    expect(written.map((entry) => [entry.position, entry.bytes.byteLength])).toEqual([[0, 128], [128, 128]])
    expect(progress.map((entry) => entry.stage)).toEqual(['reading', 'rendering', 'finishing'])
    // Both read-chunk-result (main -> worker) and write-chunk (worker -> main) carry Transferable ArrayBuffers.
    expect(transfersToWorker.some((list) => list.length === 1 && list[0] instanceof ArrayBuffer)).toBe(true)
    expect(transfersFromWorker.some((list) => list.length === 1 && list[0] instanceof ArrayBuffer)).toBe(true)
    expect(terminated).toBe(1)

    // VideoStudioError from io propagates cleanly back to the caller, while raw internal errors are redacted.
    await expect(composeStreamInVideoStudioWorker(streamRequest, {
      async getSize() { throw new VideoStudioError('磁盘读取被拒绝') },
      async readChunk() { return new Uint8Array(1) },
      async writeChunk() {},
    }, {
      createWorker: () => createPairedPort({
        async composeStream(input) {
          await input.clips[0].source.getSize()
          return {
            mimeType: 'video/mp4',
            container: 'mp4',
            videoCodec: 'avc',
            audioCodec: null,
            width: 854,
            height: 480,
            duration: 1,
            totalBytesWritten: 0,
          }
        },
      }),
    })).rejects.toThrow('磁盘读取被拒绝')

    await expect(composeStreamInVideoStudioWorker(streamRequest, {
      async getSize() { throw new Error('EIO: /secret/disk/path') },
      async readChunk() { return new Uint8Array(1) },
      async writeChunk() {},
    }, {
      createWorker: () => createPairedPort({
        async composeStream(input) {
          await input.clips[0].source.getSize()
          return {
            mimeType: 'video/mp4',
            container: 'mp4',
            videoCodec: 'avc',
            audioCodec: null,
            width: 854,
            height: 480,
            duration: 1,
            totalBytesWritten: 0,
          }
        },
      }),
    })).rejects.toThrow('视频合成出错，请更换部分片段或降低清晰度后重试')

    // Abort signal terminates worker immediately.
    const controller = new AbortController()
    let releaseRead: () => void = () => {}
    const pendingAbort = composeStreamInVideoStudioWorker(streamRequest, {
      async getSize() {
        await new Promise<void>((resolve) => { releaseRead = resolve })
        return 1024
      },
      async readChunk() { return new Uint8Array(16) },
      async writeChunk() {},
    }, {
      signal: controller.signal,
      createWorker: () => createPairedPort({
        async composeStream(input) {
          await input.clips[0].source.getSize()
          return {
            mimeType: 'video/mp4',
            container: 'mp4',
            videoCodec: 'avc',
            audioCodec: null,
            width: 854,
            height: 480,
            duration: 1,
            totalBytesWritten: 0,
          }
        },
      }),
    })
    controller.abort()
    await expect(pendingAbort).rejects.toMatchObject({ name: 'AbortError' })
    releaseRead()
  })
})
