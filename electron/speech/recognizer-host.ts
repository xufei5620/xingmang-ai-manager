import { createHash } from 'node:crypto'
import fs from 'node:fs'
import { createDictation, type Dictation } from './dictation'
import type { SpeechEngine, SpeechEngineLoader } from './engine'
import { parseSpeechAudio, type RecognizerFile, type RecognizerLoadFailure, type RecognizerMessage, type RecognizerRequest } from './recognizer-protocol'

/**
 * 识别进程里的那一半：加载模型，收录音窗口直接送来的声音，把文字告诉主进程。
 * 一次只听一段。不碰网络，不写文件，也不记客户说了什么。
 */

export interface RecognizerAudioPort {
  on(event: 'message', listener: (event: { data: unknown }) => void): unknown
  on(event: 'close', listener: () => void): unknown
  start(): void
  close(): void
}

export interface RecognizerHostPort {
  postMessage(message: RecognizerMessage): void
  on(event: 'message', listener: (event: { data: unknown, ports: readonly RecognizerAudioPort[] }) => void): unknown
}

export interface RecognizerHostOptions {
  readonly loadEngine: SpeechEngineLoader
  readonly beatMs?: number
  /** 主进程说停以后，录音窗口最后几块声音可能还在路上，最多等这么久。 */
  readonly audioEndMs?: number
}

export const recognizerBeatMs = 2_000
const defaultAudioEndMs = 1_500

class ModelDamagedError extends Error {}

async function assertFile(file: RecognizerFile): Promise<void> {
  const handle = await fs.promises.open(file.path, 'r').catch((error: unknown) => {
    throw new ModelDamagedError(`语音包文件打不开：${(error as NodeJS.ErrnoException).code ?? '未知'}`)
  })
  try {
    const stats = await handle.stat()
    if (!stats.isFile() || stats.nlink !== 1 || stats.size !== file.bytes) throw new ModelDamagedError('语音包文件大小不对')
    const hash = createHash('sha256')
    for await (const chunk of handle.createReadStream({ autoClose: false, highWaterMark: 1024 * 1024, end: file.bytes - 1 })) hash.update(chunk as Buffer)
    if (hash.digest('hex') !== file.sha256) throw new ModelDamagedError('语音包文件校验值不对')
  } finally {
    await handle.close()
  }
}

function describe(error: unknown): string {
  return error instanceof Error ? `${error.name}: ${error.message}` : String(error)
}

export function serveRecognizer(port: RecognizerHostPort, options: RecognizerHostOptions): () => void {
  let loading: Promise<SpeechEngine | null> | null = null
  let active: { streamId: string, finishing: boolean, stop(): void, finish(): void } | null = null

  const beat = setInterval(() => port.postMessage({ type: 'beat' }), options.beatMs ?? recognizerBeatMs)

  async function load(request: Extract<RecognizerRequest, { type: 'load' }>): Promise<SpeechEngine | null> {
    try {
      // 模型放在客户自己能改的文件夹里，由本机代码解析。下载时核过一次不够，每次加载前再核一遍，
      // 换过的、坏掉的文件到不了解析那一步。
      for (const file of request.files) await assertFile(file)
      const engine = await options.loadEngine(request.engine)
      port.postMessage({ type: 'loaded' })
      return engine
    } catch (error) {
      const reason: RecognizerLoadFailure = error instanceof ModelDamagedError ? 'model-damaged' : 'engine'
      port.postMessage({ type: 'load-failed', reason, detail: describe(error) })
      return null
    }
  }

  function open(streamId: string, audio: RecognizerAudioPort): void {
    active?.stop()
    let dictation: Dictation | null = null
    let held: Float32Array[] = []
    let ended = false
    let over = false
    let onAudioEnd: (() => void) | null = null
    let endTimer: ReturnType<typeof setTimeout> | undefined

    function close(): void {
      over = true
      held = []
      clearTimeout(endTimer)
      audio.close()
      if (active === stream) active = null
    }

    function fail(error: unknown): void {
      if (over) return
      close()
      port.postMessage({ type: 'failed', streamId, detail: describe(error) })
    }

    function endAudio(): void {
      ended = true
      onAudioEnd?.()
    }

    async function settle(): Promise<void> {
      const engine = await loading
      if (over) return
      if (!engine || !dictation) {
        fail(new Error('识别器没有准备好'))
        return
      }
      const text = await dictation.finish()
      if (over) return
      close()
      port.postMessage({ type: 'finished', streamId, text })
    }

    const stream = {
      streamId,
      finishing: false,
      stop() {
        if (over) return
        dictation?.cancel()
        close()
      },
      finish() {
        if (over || stream.finishing) return
        stream.finishing = true
        const proceed = () => {
          clearTimeout(endTimer)
          onAudioEnd = null
          void settle().catch(fail)
        }
        if (ended) proceed()
        else {
          onAudioEnd = proceed
          endTimer = setTimeout(proceed, options.audioEndMs ?? defaultAudioEndMs)
        }
      },
    }
    active = stream

    audio.on('message', ({ data }) => {
      if (over) return
      const message = parseSpeechAudio(data)
      if (message?.type === 'end') endAudio()
      if (message?.type !== 'audio') return
      if (dictation) dictation.feed(message.samples)
      // 模型还在加载，先攒着。总时长由主进程管。
      else held.push(message.samples)
    })
    audio.on('close', endAudio)
    audio.start()

    void (loading ?? Promise.resolve(null)).then((engine) => {
      if (over || !engine) return
      dictation = createDictation({
        engine,
        onText: (text) => port.postMessage({ type: 'text', streamId, text }),
        onSpeech: () => port.postMessage({ type: 'speech', streamId }),
        onFailure: fail,
      })
      const early = held
      held = []
      for (const samples of early) dictation.feed(samples)
    }).catch(fail)
  }

  port.on('message', ({ data, ports }) => {
    const request = data as RecognizerRequest
    if (request.type === 'load') {
      loading ??= load(request)
    } else if (request.type === 'open') {
      if (ports[0]) open(request.streamId, ports[0])
    } else if (request.type === 'finish') {
      if (active?.streamId === request.streamId) active.finish()
    } else if (request.type === 'cancel') {
      if (active?.streamId === request.streamId) active.stop()
      port.postMessage({ type: 'cancelled', streamId: request.streamId })
    }
  })

  return () => {
    clearInterval(beat)
    active?.stop()
    void loading?.then((engine) => engine?.dispose())
  }
}
