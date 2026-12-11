import { composeVideoStudio, composeVideoStudioStream, type VideoStudioByteSink, type VideoStudioByteSource, type VideoStudioComposeHooks } from './compose'
import {
  parseVideoStudioWorkerRpcResponse,
  parseVideoStudioWorkerStartMessage,
  type VideoStudioComposeRequest,
  type VideoStudioComposeResult,
  type VideoStudioStreamComposeRequest,
  type VideoStudioStreamComposeResult,
  type VideoStudioWorkerReply,
  type VideoStudioWorkerRpcResponse,
} from './compose-protocol'
import { describeVideoStudioFailure, VideoStudioError, videoStudioFailureDetail } from './errors'

export type VideoStudioWorkerPostMessage = (message: VideoStudioWorkerReply, transfer?: Transferable[]) => void

export interface VideoStudioWorkerHandlerDeps {
  compose?(request: VideoStudioComposeRequest, hooks: VideoStudioComposeHooks): Promise<VideoStudioComposeResult>
  composeStream?(
    input: Parameters<typeof composeVideoStudioStream>[0],
    hooks: VideoStudioComposeHooks,
  ): Promise<VideoStudioStreamComposeResult>
}

interface PendingRpc {
  resolve(response: VideoStudioWorkerRpcResponse): void
  reject(error: Error): void
}

function toTransferableBuffer(bytes: Uint8Array): ArrayBuffer {
  if (bytes.buffer instanceof ArrayBuffer && bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength) {
    return bytes.buffer
  }
  const copy = new Uint8Array(bytes.byteLength)
  copy.set(bytes)
  return copy.buffer
}

/**
 * 创建后台合成线程消息处理器：
 * - 完整保留旧 `compose`（整包 ArrayBuffer）路径；
 * - 新增 `compose-stream` 零拷贝分片 RPC 路径：按需发 `read-size` / `read-chunk` 从主线程拉片，
 *   通过 `write-chunk`（附带 Transferable ArrayBuffer）背压流式写回，全程不在 Worker 内囤积整段素材或成片。
 */
export function createVideoStudioWorkerHandler(
  postMessage: VideoStudioWorkerPostMessage,
  deps: VideoStudioWorkerHandlerDeps = {},
): (value: unknown) => void {
  let started = false
  let nextRequestId = 1
  const pendingRpc = new Map<number, PendingRpc>()
  const runCompose = deps.compose ?? composeVideoStudio
  const runComposeStream = deps.composeStream ?? composeVideoStudioStream

  function reply(message: VideoStudioWorkerReply, transfer: Transferable[] = []): void {
    postMessage(message, transfer)
  }

  function callRpc(message: VideoStudioWorkerReply, transfer: Transferable[] = []): Promise<VideoStudioWorkerRpcResponse> {
    if (message.kind !== 'read-size' && message.kind !== 'read-chunk' && message.kind !== 'write-chunk') {
      return Promise.reject(new VideoStudioError('无效的流式合成请求'))
    }
    const requestId = message.requestId
    return new Promise((resolve, reject) => {
      pendingRpc.set(requestId, { resolve, reject })
      try {
        reply(message, transfer)
      } catch (error) {
        pendingRpc.delete(requestId)
        reject(error instanceof Error ? error : new VideoStudioError(describeVideoStudioFailure(error)))
      }
    })
  }

  function rejectAllPendingRpc(message: string): void {
    for (const [id, pending] of pendingRpc) {
      pendingRpc.delete(id)
      pending.reject(new VideoStudioError(message))
    }
  }

  function createRpcByteSource(sourceId: string, knownSize?: number): VideoStudioByteSource {
    return {
      async getSize() {
        if (knownSize !== undefined) return knownSize
        const requestId = nextRequestId
        nextRequestId += 1
        const response = await callRpc({ kind: 'read-size', requestId, sourceId })
        if (response.kind === 'rpc-error') throw new VideoStudioError(response.message)
        if (response.kind !== 'read-size-result') throw new VideoStudioError('读取媒体大小失败，请重试')
        return response.byteLength
      },
      async read(start, end) {
        const requestId = nextRequestId
        nextRequestId += 1
        const response = await callRpc({ kind: 'read-chunk', requestId, sourceId, start, end })
        if (response.kind === 'rpc-error') throw new VideoStudioError(response.message)
        if (response.kind !== 'read-chunk-result') throw new VideoStudioError('读取媒体分片失败，请重试')
        return new Uint8Array(response.data)
      },
    }
  }

  function createRpcByteSink(): VideoStudioByteSink {
    return {
      async write(position, data) {
        const requestId = nextRequestId
        nextRequestId += 1
        const buffer = toTransferableBuffer(data)
        const response = await callRpc({ kind: 'write-chunk', requestId, position, data: buffer }, [buffer])
        if (response.kind === 'rpc-error') throw new VideoStudioError(response.message)
        if (response.kind !== 'write-chunk-ok') throw new VideoStudioError('写入成片分片失败，请重试')
      },
    }
  }

  async function runStream(request: VideoStudioStreamComposeRequest): Promise<void> {
    const result = await runComposeStream({
      clips: request.clips.map((clip) => ({
        source: createRpcByteSource(clip.sourceId, clip.byteLength),
        trimStart: clip.trimStart,
        trimEnd: clip.trimEnd,
        caption: clip.caption,
      })),
      options: request.options,
      sink: createRpcByteSink(),
      ...(request.music ? { music: { source: createRpcByteSource(request.music.sourceId, request.music.byteLength), gain: request.music.gain } } : {}),
      ...(request.clipGain === undefined ? {} : { clipGain: request.clipGain }),
      encoding: request.encoding,
      maxReadCacheBytes: request.maxReadCacheBytes,
      chunkBytes: request.chunkBytes,
    }, {
      onProgress(progress) {
        reply({ kind: 'progress', progress })
      },
    })
    reply({ kind: 'done-stream', result })
  }

  async function startJob(value: unknown): Promise<void> {
    try {
      if (started) throw new VideoStudioError('合成任务正在进行中')
      started = true
      const message = parseVideoStudioWorkerStartMessage(value)
      if (message.kind === 'compose') {
        const result = await runCompose(message.request, {
          onProgress(progress) {
            reply({ kind: 'progress', progress })
          },
        })
        reply({ kind: 'done', result }, [result.data])
        return
      }
      await runStream(message.request)
    } catch (error) {
      rejectAllPendingRpc(describeVideoStudioFailure(error))
      reply({ kind: 'failed', message: describeVideoStudioFailure(error), detail: videoStudioFailureDetail(error) })
    }
  }

  return function handleMessage(value: unknown): void {
    const rpc = parseVideoStudioWorkerRpcResponse(value)
    if (rpc) {
      const pending = pendingRpc.get(rpc.requestId)
      if (!pending) return
      pendingRpc.delete(rpc.requestId)
      pending.resolve(rpc)
      return
    }
    void startJob(value)
  }
}

// 一个后台线程只拼一次：页面每次导出新开一个，拼完或取消就整个关掉，内存马上还回去。
if (typeof self !== 'undefined' && typeof self.addEventListener === 'function' && typeof self.postMessage === 'function') {
  const onMessage = createVideoStudioWorkerHandler((message, transfer = []) => {
    self.postMessage(message, { transfer })
  })
  self.addEventListener('message', (event: MessageEvent) => {
    onMessage(event.data)
  })
}
