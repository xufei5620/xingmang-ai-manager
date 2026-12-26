import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { speechSampleRate, type SpeechDetector, type SpeechEngine, type SpeechEngineRequest } from './engine'

/**
 * 真识别器：transcribe-cpp（MIT）加 SenseVoiceSmall 模型。只在识别进程里加载。
 *
 * 用到的接口照 Orca 的 vendor/orca/src/main/speech/stt-transcribe-cpp-recognizer.ts（MIT）核过，
 * 这里只写用得着的那几样，不等装了依赖才能编译。
 */

interface TranscribeSession {
  run(audio: Float32Array, options: { timestamps: 'none', signal?: AbortSignal }): Promise<{ text: string }>
  dispose?(): void
}

interface DetectorSession {
  streamFeed(audio: Float32Array): Promise<{ probs: readonly number[] }>
  streamFlush(): Promise<{ probs: readonly number[] }>
  dispose(): void
}

interface TranscribeModel {
  readonly capabilities: { readonly nativeSampleRate?: number }
  readonly vadInfo: { readonly sampleRate: number, readonly frameSamples: number }
  createSession(options: { nThreads: number }): TranscribeSession
  createVadSession(options: { nThreads: number }): DetectorSession
  dispose(): void
}

interface TranscribeLibrary {
  initialize(): Promise<void>
  readonly TranscribeModel: { load(file: string, options: { backend: 'cpu' }): Promise<TranscribeModel> }
}

/** 超过 8 个线程反而更慢，逻辑核的一半接近真正的大核数。 */
export function recognizerThreads(logicalProcessors: number): number {
  return Math.min(logicalProcessors, 8, Math.max(4, Math.floor(logicalProcessors / 2)))
}

function isTranscribeLibrary(value: unknown): value is TranscribeLibrary {
  const library = value as Partial<TranscribeLibrary> | null
  return typeof library?.initialize === 'function' && typeof library.TranscribeModel?.load === 'function'
}

/**
 * 识别库是只有 ESM 的包，主进程编译出来的是 CommonJS；Electron 自带的 Node 能直接 require 这种包。
 * 地址只由软件自己的安装位置拼出来，不按包名去各级目录里找。
 */
function requireLibrary(entry: string): unknown {
  return createRequire(entry)(entry)
}

export interface TranscribeEngineParts {
  readonly requireLibrary?: (entry: string) => unknown
  readonly logicalProcessors?: number
}

export async function loadTranscribeEngine(request: SpeechEngineRequest, parts: TranscribeEngineParts = {}): Promise<SpeechEngine> {
  const library = (parts.requireLibrary ?? requireLibrary)(path.join(request.modulesDirectory, 'transcribe-cpp', 'dist', 'index.js'))
  if (!isTranscribeLibrary(library)) throw new Error('识别库的接口对不上')
  await library.initialize()
  // 一律用处理器算。这个模型在普通电脑上已经比说话快很多，显卡驱动各家不同，出错、卡死的多半在那里；
  // 也因此安装包里不用带显卡那份几十兆的库。
  const backend = { backend: 'cpu' } as const
  const model = await library.TranscribeModel.load(request.modelPath, backend)
  let detectorModel: TranscribeModel | null = null
  try {
    detectorModel = await library.TranscribeModel.load(request.detectorPath, backend)
    if ((model.capabilities.nativeSampleRate || speechSampleRate) !== speechSampleRate || detectorModel.vadInfo.sampleRate !== speechSampleRate) {
      throw new Error('模型要的采样率不是 16000')
    }
    return createEngine(model, detectorModel, recognizerThreads(parts.logicalProcessors ?? os.availableParallelism()))
  } catch (error) {
    detectorModel?.dispose()
    model.dispose()
    throw error
  }
}

function createEngine(model: TranscribeModel, detectorModel: TranscribeModel, nThreads: number): SpeechEngine {
  const session = model.createSession({ nThreads })
  let last: Promise<unknown> = Promise.resolve()

  /**
   * 对本机库的调用一个做完再做下一个。上一次听写取消时识别可能还没停下，新的一次不能同时进去；
   * 收掉检测器也要排在它自己的调用后面，不然是在用着的时候把内存放掉。
   */
  function exclusive<T>(task: () => Promise<T> | T): Promise<T> {
    const run = last.then(task)
    last = run.catch(() => undefined)
    return run
  }

  return {
    transcribe: (audio, signal) => exclusive(async () => {
      if (signal.aborted) return ''
      return (await session.run(audio, { timestamps: 'none', signal })).text
    }),
    openDetector(): SpeechDetector {
      const detector = detectorModel.createVadSession({ nThreads: 1 })
      return {
        frameSamples: detectorModel.vadInfo.frameSamples,
        feed: (samples) => exclusive(async () => (await detector.streamFeed(samples)).probs),
        flush: () => exclusive(async () => (await detector.streamFlush()).probs),
        close: () => { void exclusive(() => detector.dispose()).catch(() => undefined) },
      }
    },
    dispose() {
      void exclusive(() => {
        session.dispose?.()
        detectorModel.dispose()
        model.dispose()
      }).catch(() => undefined)
    },
  }
}
