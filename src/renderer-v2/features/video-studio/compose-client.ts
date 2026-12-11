import {
  parseVideoStudioWorkerReply,
  type VideoStudioComposeProgress,
  type VideoStudioComposeRequest,
  type VideoStudioComposeResult,
  type VideoStudioStreamComposeRequest,
  type VideoStudioStreamComposeResult,
  type VideoStudioWorkerInboundMessage,
  type VideoStudioWorkerMessage,
  type VideoStudioWorkerStartMessage,
} from './compose-protocol'
import { describeVideoStudioFailure, VideoStudioError, videoStudioAbortError, videoStudioComposeGlitchMessage } from './errors'

export interface VideoStudioWorkerListener {
  message(data: unknown): void
  error(): void
}

/** 后台线程里页面用得到的那两样，测试里换成假的。 */
export interface VideoStudioWorkerPort {
  start(message: VideoStudioWorkerMessage, transfer: Transferable[], listener: VideoStudioWorkerListener): void
  terminate(): void
}

/** 支持双向流式分片 RPC 的后台线程端口。 */
export interface VideoStudioStreamWorkerPort {
  start(message: VideoStudioWorkerStartMessage, transfer: Transferable[], listener: VideoStudioWorkerListener): void
  post(message: VideoStudioWorkerInboundMessage, transfer?: Transferable[]): void
  terminate(): void
}

export interface VideoStudioWorkerComposeOptions {
  signal?: AbortSignal
  onProgress?(progress: VideoStudioComposeProgress): void
  createWorker?(): VideoStudioWorkerPort
}

export interface VideoStudioStreamWorkerComposeOptions {
  signal?: AbortSignal
  onProgress?(progress: VideoStudioComposeProgress): void
  createWorker?(): VideoStudioStreamWorkerPort
}

export interface VideoStudioStreamWorkerIo {
  getSize(sourceId: string): Promise<number>
  readChunk(sourceId: string, start: number, end: number): Promise<Uint8Array>
  writeChunk(position: number, data: Uint8Array): Promise<void>
}

function toTransferableBuffer(bytes: Uint8Array): ArrayBuffer {
  if (bytes.buffer instanceof ArrayBuffer && bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength) {
    return bytes.buffer
  }
  const copy = new Uint8Array(bytes.byteLength)
  copy.set(bytes)
  return copy.buffer
}

export function createVideoStudioWorker(): VideoStudioWorkerPort & VideoStudioStreamWorkerPort {
  const worker = new Worker(new URL('./compose-worker.ts', import.meta.url), { type: 'module', name: 'xingmang-video-compose' })
  return {
    start(message, transfer, listener) {
      worker.onmessage = (event) => listener.message(event.data)
      worker.onerror = () => listener.error()
      worker.onmessageerror = () => listener.error()
      worker.postMessage(message, transfer)
    },
    post(message, transfer = []) {
      worker.postMessage(message, transfer)
    },
    terminate() {
      worker.terminate()
    },
  }
}

/**
 * 在后台线程里拼片，页面不卡。片段的字节会转移给后台线程，调完以后 request 里的
 * ArrayBuffer 就空了；要重拼就重新读一遍片段。取消时直接关掉后台线程，不等它收尾。
 */
export function composeInVideoStudioWorker(request: VideoStudioComposeRequest, options: VideoStudioWorkerComposeOptions = {}): Promise<VideoStudioComposeResult> {
  const { signal } = options
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(videoStudioAbortError())
      return
    }
    const worker = (options.createWorker ?? createVideoStudioWorker)()
    let settled = false
    function settle(finish: () => void) {
      if (settled) return
      settled = true
      signal?.removeEventListener('abort', abort)
      worker.terminate()
      finish()
    }
    function abort() {
      settle(() => reject(videoStudioAbortError()))
    }
    signal?.addEventListener('abort', abort, { once: true })
    const listener: VideoStudioWorkerListener = {
      message(data) {
        if (settled) return
        const reply = parseVideoStudioWorkerReply(data)
        if (!reply) {
          settle(() => reject(new VideoStudioError(videoStudioComposeGlitchMessage)))
          return
        }
        if (reply.kind === 'progress') {
          options.onProgress?.(reply.progress)
          return
        }
        if (reply.kind === 'done') {
          settle(() => resolve(reply.result))
          return
        }
        if (reply.kind === 'failed') {
          settle(() => reject(new VideoStudioError(reply.message)))
          return
        }
        settle(() => reject(new VideoStudioError(videoStudioComposeGlitchMessage)))
      },
      error() {
        settle(() => reject(new VideoStudioError(videoStudioComposeGlitchMessage)))
      },
    }
    try {
      worker.start({ kind: 'compose', request }, [...request.clips.map((clip) => clip.data), ...(request.music ? [request.music.data] : [])], listener)
    } catch {
      settle(() => reject(new VideoStudioError(videoStudioComposeGlitchMessage)))
    }
  })
}

/**
 * 流式后台合成入口：不预先读取整段视频或整首音乐，通过零拷贝分片 RPC（Transferable ArrayBuffer）
 * 按需拉取片段分片并把编码输出分块背压写入主进程受控导出会话。
 */
export function composeStreamInVideoStudioWorker(
  request: VideoStudioStreamComposeRequest,
  io: VideoStudioStreamWorkerIo,
  options: VideoStudioStreamWorkerComposeOptions = {},
): Promise<VideoStudioStreamComposeResult> {
  const { signal } = options
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(videoStudioAbortError())
      return
    }
    const worker = (options.createWorker ?? createVideoStudioWorker)()
    let settled = false
    let writeQueue: Promise<void> = Promise.resolve()

    function settle(finish: () => void) {
      if (settled) return
      settled = true
      signal?.removeEventListener('abort', abort)
      worker.terminate()
      finish()
    }

    function abort() {
      settle(() => reject(videoStudioAbortError()))
    }

    function safePost(message: VideoStudioWorkerInboundMessage, transfer: Transferable[] = []) {
      if (settled) return
      try {
        worker.post(message, transfer)
      } catch {
        settle(() => reject(new VideoStudioError(videoStudioComposeGlitchMessage)))
      }
    }

    async function handleReadSize(requestId: number, sourceId: string) {
      try {
        const byteLength = await io.getSize(sourceId)
        safePost({ kind: 'read-size-result', requestId, byteLength })
      } catch (error) {
        safePost({ kind: 'rpc-error', requestId, message: describeVideoStudioFailure(error) })
      }
    }

    async function handleReadChunk(requestId: number, sourceId: string, start: number, end: number) {
      try {
        const bytes = await io.readChunk(sourceId, start, end)
        if (bytes.byteLength === 0) {
          safePost({ kind: 'rpc-error', requestId, message: '读取到的媒体分片为空' })
          return
        }
        const buffer = toTransferableBuffer(bytes)
        safePost({ kind: 'read-chunk-result', requestId, data: buffer }, [buffer])
      } catch (error) {
        safePost({ kind: 'rpc-error', requestId, message: describeVideoStudioFailure(error) })
      }
    }

    function handleWriteChunk(requestId: number, position: number, data: ArrayBuffer) {
      const next = writeQueue.then(async () => {
        if (settled) return
        try {
          await io.writeChunk(position, new Uint8Array(data))
          safePost({ kind: 'write-chunk-ok', requestId })
        } catch (error) {
          safePost({ kind: 'rpc-error', requestId, message: describeVideoStudioFailure(error) })
        }
      })
      writeQueue = next.catch(() => undefined)
    }

    signal?.addEventListener('abort', abort, { once: true })
    const listener: VideoStudioWorkerListener = {
      message(data) {
        if (settled) return
        const reply = parseVideoStudioWorkerReply(data)
        if (!reply) {
          settle(() => reject(new VideoStudioError(videoStudioComposeGlitchMessage)))
          return
        }
        if (reply.kind === 'progress') {
          options.onProgress?.(reply.progress)
          return
        }
        if (reply.kind === 'read-size') {
          void handleReadSize(reply.requestId, reply.sourceId)
          return
        }
        if (reply.kind === 'read-chunk') {
          void handleReadChunk(reply.requestId, reply.sourceId, reply.start, reply.end)
          return
        }
        if (reply.kind === 'write-chunk') {
          handleWriteChunk(reply.requestId, reply.position, reply.data)
          return
        }
        if (reply.kind === 'done-stream') {
          settle(() => resolve(reply.result))
          return
        }
        if (reply.kind === 'failed') {
          settle(() => reject(new VideoStudioError(reply.message)))
          return
        }
        settle(() => reject(new VideoStudioError(videoStudioComposeGlitchMessage)))
      },
      error() {
        settle(() => reject(new VideoStudioError(videoStudioComposeGlitchMessage)))
      },
    }
    try {
      worker.start({ kind: 'compose-stream', request }, [], listener)
    } catch {
      settle(() => reject(new VideoStudioError(videoStudioComposeGlitchMessage)))
    }
  })
}
