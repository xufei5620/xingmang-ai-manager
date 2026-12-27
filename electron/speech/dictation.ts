/**
 * 一次听写：声音进来，字边说边出。
 *
 * 模型每次只能整段识别，所以分三层：正在说的半句隔一会儿就重新识别一遍（字会变）；停顿一到，这一句
 * 定下来；攒够一段再把这几句连起来识别一次，免得一句话中间停了一下就被多加一个句号。反复识别这个
 * 办法参考了 Orca 的 vendor/orca/src/main/speech/stt-live-decode.ts 和 stt-transcribe-cpp-recognizer.ts
 *（MIT，Copyright (c) 2026 Lovecast Inc.），代码是在这里重写的。
 *
 * 声音只在内存里，识别完就丢，不写进任何文件。
 */

import { createEnergyDetector } from './energy-detector'
import { joinAudio, speechSampleRate, type SpeechDetector, type SpeechEngine } from './engine'
import { createPhraseCutter } from './phrase-cutter'
import { cleanRecognizedText, joinSpokenText, limitTranscript } from './spoken-text'

/** 正在说的那半句，至少多出这么多声音才再识别一遍。 */
const previewSeconds = 0.8
/** 识别一遍花的时间乘这个数，是下一遍之前至少要多出来的声音：慢的电脑少出几次字，不会越积越多。 */
const previewBackoff = 3
/** 几句连起来识别，最多这么长。 */
const spanSeconds = 24
/** 一段声音识别这么久还没回来，当识别器卡住了。 */
export const decodeStallMs = 25_000
/** 来不及处理的声音最多攒这么多，再多说明识别器跟不上了。 */
const maximumWaitingSeconds = 120

export class SpeechStalledError extends Error {
  constructor() {
    super('识别一段声音超时')
    this.name = 'SpeechStalledError'
  }
}

export interface DictationOptions {
  readonly engine: SpeechEngine
  /** 从开头到现在的全部文字，后面几个字还可能变。 */
  onText(text: string): void
  /** 听到人声。没人说话要自动停，靠它计时。 */
  onSpeech(): void
  /** 识别出错，这一次听写到此为止。已经给过的字由调用方留着。 */
  onFailure(error: unknown): void
  readonly now?: () => number
  readonly stallMs?: number
}

export interface Dictation {
  feed(samples: Float32Array): void
  /** 不再有声音了：把剩下的识别完，给出全部文字。 */
  finish(): Promise<string>
  /** 不要了：没识别的丢掉，正在识别的结果也不要。 */
  cancel(): void
}

/** 正在说的那半句，识别过一次的结果。 */
interface Preview {
  readonly text: string
  /** 识别到这半句的哪里为止。 */
  readonly samples: number
}

interface SpokenPhrase {
  readonly audio: Float32Array
  readonly text: string
  /** 整句识别过了。停下时剩的最后半句没有，它的字是说到一半时识别的，要连着整段再来一遍。 */
  readonly settled: boolean
}

export function createDictation(options: DictationOptions): Dictation {
  const { engine } = options
  const now = options.now ?? (() => performance.now())
  const abort = new AbortController()

  let detector: SpeechDetector = engine.openDetector()
  let cutter = createPhraseCutter({ sampleRate: speechSampleRate, frameSamples: detector.frameSamples })
  let detectorReplaced = false

  /** 刚到、还没处理的声音。 */
  let waiting: Float32Array[] = []
  let waitingSamples = 0
  /** 给过检测器、还没等到把握的那一小截。 */
  let unscored: Float32Array = new Float32Array(0)

  let committed = ''
  let span: SpokenPhrase[] = []
  let spanSamples = 0
  /** 正在说的那半句每次识别出来的字，只留有字的。最后一个就是客户现在看见的。 */
  let previews: Preview[] = []
  let previewedSamples = 0
  let previewStep = Math.round(previewSeconds * speechSampleRate)
  let reported = ''

  let ending = false
  let closed = false
  let working: Promise<void> | null = null
  let settle: { resolve(text: string): void, reject(error: unknown): void } | null = null

  function release(): void {
    closed = true
    waiting = []
    waitingSamples = 0
    unscored = new Float32Array(0)
    span = []
    detector.close()
  }

  function fail(error: unknown): void {
    if (closed) return
    abort.abort(error)
    release()
    const pending = settle
    settle = null
    if (pending) pending.reject(error)
    else options.onFailure(error)
  }

  async function decode(audio: Float32Array): Promise<string> {
    const startedAt = now()
    let timer: ReturnType<typeof setTimeout> | undefined
    const stalled = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new SpeechStalledError()), options.stallMs ?? decodeStallMs)
    })
    try {
      const text = await Promise.race([engine.transcribe(audio, abort.signal), stalled])
      const wait = (now() - startedAt) / 1000 * previewBackoff
      previewStep = Math.round(Math.max(previewSeconds, wait) * speechSampleRate)
      return cleanRecognizedText(text)
    } finally {
      clearTimeout(timer)
    }
  }

  function previewText(): string {
    return previews.at(-1)?.text ?? ''
  }

  function report(): void {
    if (closed) return
    const text = limitTranscript([...span.map((phrase) => phrase.text), previewText()].reduce(joinSpokenText, committed))
    if (text === reported) return
    reported = text
    options.onText(text)
  }

  async function commitSpan(): Promise<void> {
    if (span.length === 0) return
    const phrases = span
    const separate = phrases.map((phrase) => phrase.text).reduce(joinSpokenText, '')
    const together = phrases.length === 1 && phrases[0].settled
      ? separate
      : await decode(joinAudio(phrases.map((phrase) => phrase.audio)))
    if (closed) return
    // 连起来识别反而什么都没出来时，留着客户已经看见的那些字。
    committed = limitTranscript(joinSpokenText(committed, together || separate))
    span = []
    spanSamples = 0
  }

  /** continues：说得太长断开的，后面那半句还接着说。 */
  async function addPhrase(audio: Float32Array, continues: boolean): Promise<void> {
    if (spanSamples + audio.length > spanSeconds * speechSampleRate) await commitSpan()
    if (closed) return
    const decoded = await decode(audio)
    if (closed) return
    const shown = previewText()
    // 识别到断口后面去了的那几次，多出来的字是后半句的，算在前半句里会出两遍。
    const seen = continues ? previews.filter((preview) => preview.samples <= audio.length).at(-1)?.text ?? '' : shown
    // 停顿以后再识别一遍，反而什么都没出来时，留着客户已经看见的那几个字。
    const text = decoded || seen
    span.push({ audio, text, settled: true })
    spanSamples += audio.length
    const later = continues && shown.startsWith(text) ? shown.slice(text.length) : ''
    previews = later ? [{ text: later, samples: previewedSamples - audio.length }] : []
    previewedSamples = 0
    report()
  }

  async function route(probabilities: readonly number[]): Promise<void> {
    const phrases: Array<{ readonly audio: Float32Array; readonly continues: boolean }> = []
    let heard = false
    let offset = 0
    for (const probability of probabilities) {
      const end = Math.min(unscored.length, offset + detector.frameSamples)
      if (end === offset) break
      for (const audio of cutter.push(unscored.subarray(offset, end), probability)) {
        phrases.push({ audio, continues: cutter.current() !== null })
      }
      heard ||= probability >= 0.5
      offset = end
    }
    unscored = unscored.slice(offset)
    if (heard) options.onSpeech()
    for (const { audio, continues } of phrases) {
      if (closed) return
      await addPhrase(audio, continues)
    }
  }

  /** 检测模型出错只换一次。换上去的按音量判断，不会再出错。 */
  function replaceDetector(error: unknown): Float32Array {
    if (detectorReplaced) throw error
    detectorReplaced = true
    const current = cutter.flush()
    const held = current ? joinAudio([current, unscored]) : unscored
    detector.close()
    detector = createEnergyDetector()
    cutter = createPhraseCutter({ sampleRate: speechSampleRate, frameSamples: detector.frameSamples })
    unscored = new Float32Array(0)
    return held
  }

  async function hear(samples: Float32Array): Promise<void> {
    unscored = unscored.length > 0 ? joinAudio([unscored, samples]) : samples
    let probabilities: readonly number[]
    try {
      probabilities = await detector.feed(samples)
    } catch (error) {
      if (closed) return
      await hear(replaceDetector(error))
      return
    }
    if (!closed) await route(probabilities)
  }

  async function previewOpenPhrase(): Promise<boolean> {
    const open = cutter.current()
    // 开头那一大段没人说话，丢掉了：剩下的比上次识别时还短，从头数。
    if (open && open.length < previewedSamples) previewedSamples = 0
    if (!open || open.length - previewedSamples < previewStep) return false
    previewedSamples = open.length
    const text = await decode(open)
    if (closed) return false
    if (text) previews.push({ text, samples: open.length })
    report()
    return true
  }

  async function finishRemaining(): Promise<string> {
    let probabilities: readonly number[] = []
    try {
      probabilities = await detector.flush()
    } catch (error) {
      if (closed) return committed
      const held = replaceDetector(error)
      await hear(held)
      probabilities = await detector.flush()
    }
    if (closed) return committed
    await route(probabilities)
    if (closed) return committed
    const rest = cutter.flush()
    if (rest) {
      if (spanSamples + rest.length > spanSeconds * speechSampleRate) await commitSpan()
      if (closed) return committed
      span.push({ audio: rest, text: previewText(), settled: false })
    }
    previews = []
    await commitSpan()
    return committed
  }

  async function work(): Promise<void> {
    while (!closed) {
      if (waiting.length > 0) {
        const samples = joinAudio(waiting)
        waiting = []
        waitingSamples = 0
        await hear(samples)
      } else if (ending) {
        const text = await finishRemaining()
        if (closed) return
        release()
        const pending = settle
        settle = null
        pending?.resolve(limitTranscript(text))
      } else if (!await previewOpenPhrase()) {
        return
      }
    }
  }

  function start(): void {
    if (working || closed) return
    working = work().catch(fail).finally(() => {
      working = null
      // 收尾那一刻刚好又来了声音，或者刚说要停。
      if (!closed && (waiting.length > 0 || (ending && settle))) start()
    })
  }

  return {
    feed(samples) {
      if (closed || ending || samples.length === 0) return
      waitingSamples += samples.length
      if (waitingSamples > maximumWaitingSeconds * speechSampleRate) {
        fail(new SpeechStalledError())
        return
      }
      waiting.push(samples)
      start()
    },
    finish() {
      if (closed || ending) return Promise.reject(new Error('这次听写已经结束'))
      ending = true
      return new Promise<string>((resolve, reject) => {
        settle = { resolve, reject }
        start()
      })
    },
    cancel() {
      if (closed) return
      abort.abort(new Error('听写已取消'))
      release()
      const pending = settle
      settle = null
      pending?.reject(new Error('听写已取消'))
    },
  }
}
