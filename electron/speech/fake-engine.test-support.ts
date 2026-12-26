import { createEnergyDetector } from './energy-detector'
import { speechSampleRate, type SpeechDetector, type SpeechEngine } from './engine'

export interface FakeEngine extends SpeechEngine {
  /** 每次识别拿到的声音各有多少秒。 */
  readonly decodedSeconds: number[]
  readonly openDetectors: () => number
  disposed: boolean
}

export interface FakeEngineOptions {
  /** 按这段声音给字。缺省是把听到的音高一个个报出来，见 toneText。 */
  readonly transcribe?: (audio: Float32Array, signal: AbortSignal) => Promise<string> | string
  readonly openDetector?: () => SpeechDetector
}

const toneNames: ReadonlyArray<readonly [number, string]> = [[200, '你好'], [400, '星芒'], [600, '开始'], [800, '整理']]

/** 一段固定音高的声音，当成客户说了一个词。 */
export function tone(frequency: number, seconds: number, level = 0.3): Float32Array {
  return Float32Array.from({ length: Math.round(seconds * speechSampleRate) }, (_value, index) =>
    Math.sin(2 * Math.PI * frequency * index / speechSampleRate) * level)
}

export function silence(seconds: number): Float32Array {
  return new Float32Array(Math.round(seconds * speechSampleRate))
}

/** 假识别器认得几个固定音高：按过零次数算频率，连着两小段都是才算，挨着的同一个词只报一次。 */
export function toneText(audio: Float32Array): string {
  const block = 800
  const words: string[] = []
  let previous = ''
  let last = ''
  for (let start = 0; start + block <= audio.length; start += block) {
    const part = audio.subarray(start, start + block)
    let crossings = 0
    let peak = 0
    for (let index = 1; index < part.length; index += 1) {
      peak = Math.max(peak, Math.abs(part[index]))
      if ((part[index - 1] < 0) !== (part[index] < 0)) crossings += 1
    }
    const frequency = crossings / 2 / (block / speechSampleRate)
    const word = peak < 0.05 ? '' : toneNames.find(([known]) => Math.abs(known - frequency) < 45)?.[1] ?? ''
    if (word === previous && word !== last) {
      if (word) words.push(word)
      last = word
    }
    previous = word
  }
  return words.join('')
}

/** 不用真模型的识别器。用例和真开录音窗口的那次检查都用它，不会打进软件包。 */
export function createFakeEngine(options: FakeEngineOptions = {}): FakeEngine {
  const decodedSeconds: number[] = []
  let detectors = 0
  return {
    decodedSeconds,
    openDetectors: () => detectors,
    disposed: false,
    async transcribe(audio, signal) {
      decodedSeconds.push(audio.length / speechSampleRate)
      return (options.transcribe ?? toneText)(audio, signal)
    },
    openDetector() {
      detectors += 1
      const detector = (options.openDetector ?? createEnergyDetector)()
      return {
        ...detector,
        close() {
          detectors -= 1
          detector.close()
        },
      }
    },
    dispose() {
      this.disposed = true
    },
  }
}
