import { randomUUID } from 'node:crypto'
import type { SpeechEngineRequest } from './engine'
import { recognizerBeatMs } from './recognizer-host'
import { parseRecognizerMessage, type RecognizerFile, type RecognizerLoadFailure, type RecognizerRequest } from './recognizer-protocol'

/**
 * 主进程这一半：需要时起识别进程，看着它，用完放一会儿再收掉。
 *
 * 识别库是第三方的本机代码，崩了、卡住都得收得掉：退出事件管崩溃，心跳管整个进程卡死，
 * 收尾限时管“活着但不出结果”。三种都把进程结束掉，下一次听写起一个新的。
 */

/** utilityProcess 里用得着的那几样。TPort 是 MessagePortMain，用例里换成假的。 */
export interface RecognizerChild<TPort> {
  postMessage(message: RecognizerRequest, transfer?: TPort[]): void
  kill(): boolean
  on(event: 'message', listener: (message: unknown) => void): unknown
  on(event: 'exit', listener: (code: number) => void): unknown
}

export interface RecognizerProcessOptions<TPort> {
  fork(): RecognizerChild<TPort>
  readonly engine: SpeechEngineRequest
  readonly files: readonly RecognizerFile[]
  readonly log: (level: 'info' | 'warn', event: string, message: string, detail?: string) => void
  readonly timing?: Partial<RecognizerTiming>
}

export interface RecognizerTiming {
  /** 用完放这么久没人再用就收掉，模型占着几百兆内存。这段时间里再说话不用重新加载。 */
  readonly idleMs: number
  readonly loadMs: number
  readonly finishMs: number
  readonly cancelMs: number
  readonly beatMs: number
}

const defaultTiming: RecognizerTiming = {
  idleMs: 5 * 60_000,
  loadMs: 60_000,
  finishMs: 40_000,
  cancelMs: 5_000,
  beatMs: recognizerBeatMs,
}

/** 连着这么多次该来的心跳没来，当它卡死。按次数不按钟点：电脑睡一觉醒来不会误判。 */
const missedBeats = 8

export type RecognizerFailure = RecognizerLoadFailure | 'crashed' | 'stalled' | 'failed'

export class RecognizerError extends Error {
  constructor(readonly reason: RecognizerFailure, detail = '') {
    super(detail || reason)
    this.name = 'RecognizerError'
  }
}

export interface RecognizerStreamEvents {
  onReady(): void
  onSpeech(): void
  onText(text: string): void
  /** 出错只会叫一次，之后这一次听写就没了。 */
  onFailure(error: RecognizerError): void
}

export interface RecognizerStream {
  finish(): Promise<string>
  cancel(): void
}

export interface RecognizerProcess<TPort> {
  open(audio: TPort, events: RecognizerStreamEvents): RecognizerStream
  dispose(): void
}

interface OpenStream {
  readonly id: string
  readonly events: RecognizerStreamEvents
  settle: { resolve(text: string): void, reject(error: RecognizerError): void } | null
  timer?: ReturnType<typeof setTimeout>
  cancelled: boolean
}

export function createRecognizerProcess<TPort>(options: RecognizerProcessOptions<TPort>): RecognizerProcess<TPort> {
  const timing = { ...defaultTiming, ...options.timing }
  let current: ReturnType<typeof startSession> | null = null
  let disposed = false

  function startSession() {
    const child = options.fork()
    let stream: OpenStream | null = null
    let loaded = false
    let ended = false
    let missed = 0
    let idleTimer: ReturnType<typeof setTimeout> | undefined
    const loadTimer = setTimeout(() => end(new RecognizerError('stalled', '加载模型超时')), timing.loadMs)
    const beatTimer = setInterval(() => {
      missed += 1
      if (missed >= missedBeats) end(new RecognizerError('stalled', '识别进程没有回应'))
    }, timing.beatMs)

    function release(): OpenStream | null {
      const finished = stream
      stream = null
      clearTimeout(finished?.timer)
      clearTimeout(idleTimer)
      if (!ended) idleTimer = setTimeout(() => end(null), timing.idleMs)
      return finished
    }

    function fail(target: OpenStream | null, error: RecognizerError): void {
      if (!target || target.cancelled) return
      if (target.settle) target.settle.reject(error)
      else target.events.onFailure(error)
    }

    /** error 为空是正常收掉：闲够了，或者软件要退出。 */
    function end(error: RecognizerError | null): void {
      if (ended) return
      ended = true
      clearTimeout(loadTimer)
      clearInterval(beatTimer)
      if (current === session) current = null
      const interrupted = release()
      child.kill()
      if (error) options.log('warn', 'speech.recognizer.stopped', '语音识别进程停了', `${error.reason} ${error.message}`)
      fail(interrupted, error ?? new RecognizerError('failed', '识别进程已收掉'))
    }

    function begin(next: OpenStream, audio: TPort): void {
      clearTimeout(idleTimer)
      stream = next
      child.postMessage({ type: 'open', streamId: next.id }, [audio])
      if (loaded) queueMicrotask(() => { if (stream === next) next.events.onReady() })
    }

    child.on('exit', (code) => end(new RecognizerError('crashed', `退出码 ${code}`)))
    child.on('message', (value) => {
      if (ended) return
      missed = 0
      const message = parseRecognizerMessage(value)
      if (!message || message.type === 'beat') return
      if (message.type === 'loaded') {
        loaded = true
        clearTimeout(loadTimer)
        stream?.events.onReady()
        return
      }
      if (message.type === 'load-failed') {
        end(new RecognizerError(message.reason, message.detail))
        return
      }
      if (stream?.id !== message.streamId) return
      if (message.type === 'cancelled') release()
      else if (message.type === 'finished') release()?.settle?.resolve(message.text)
      // 出过错的本机库里面是什么样说不准，可能还有一次识别卡在里面：整个收掉，下次起新的。
      else if (message.type === 'failed') end(new RecognizerError('failed', message.detail))
      else if (stream.cancelled) return
      else if (message.type === 'speech') stream.events.onSpeech()
      else stream.events.onText(message.text)
    })

    const session = { child, end, begin, stream: () => stream }
    child.postMessage({ type: 'load', engine: options.engine, files: options.files })
    options.log('info', 'speech.recognizer.started', '语音识别进程已启动')
    return session
  }

  return {
    open(audio, events) {
      if (disposed) throw new RecognizerError('failed', '语音识别已经关掉')
      // 上一次还没丢干净：不等它，换一个新进程，免得两次听写的字串在一起。
      if (current?.stream()) current.end(null)
      const session = (current ??= startSession())
      const stream: OpenStream = { id: randomUUID(), events, settle: null, cancelled: false }
      session.begin(stream, audio)
      return {
        finish() {
          if (session.stream() !== stream || stream.settle || stream.cancelled) {
            return Promise.reject(new RecognizerError('failed', '这次听写已经结束'))
          }
          return new Promise<string>((resolve, reject) => {
            stream.settle = { resolve, reject }
            stream.timer = setTimeout(() => session.end(new RecognizerError('stalled', '收尾超时')), timing.finishMs)
            session.child.postMessage({ type: 'finish', streamId: stream.id })
          })
        },
        cancel() {
          if (session.stream() !== stream || stream.cancelled) return
          stream.cancelled = true
          stream.settle?.reject(new RecognizerError('failed', '听写已取消'))
          clearTimeout(stream.timer)
          stream.timer = setTimeout(() => session.end(new RecognizerError('stalled', '取消超时')), timing.cancelMs)
          session.child.postMessage({ type: 'cancel', streamId: stream.id })
        },
      }
    },
    dispose() {
      disposed = true
      current?.end(null)
    },
  }
}
