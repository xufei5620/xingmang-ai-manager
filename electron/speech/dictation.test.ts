import { afterEach, describe, expect, it, vi } from 'vitest'
import { createDictation, SpeechStalledError, type Dictation } from './dictation'
import { createEnergyDetector } from './energy-detector'
import { joinAudio, speechSampleRate, type SpeechDetector } from './engine'
import { createFakeEngine, silence, tone, toneText, type FakeEngineOptions } from './fake-engine.test-support'
import { maximumTranscriptLength } from './spoken-text'

function setup(engineOptions: FakeEngineOptions = {}, stallMs?: number) {
  const engine = createFakeEngine(engineOptions)
  const texts: string[] = []
  const failures: unknown[] = []
  let heard = 0
  const dictation = createDictation({
    engine,
    stallMs,
    onText: (text) => texts.push(text),
    onSpeech: () => { heard += 1 },
    onFailure: (error) => failures.push(error),
  })
  return { engine, dictation, texts, failures, heard: () => heard }
}

/** 像录音窗口那样 0.1 秒一块地送，每块之间让识别那边先跑。 */
async function speak(dictation: Dictation, ...parts: Float32Array[]): Promise<void> {
  const block = speechSampleRate / 10
  for (const part of parts) {
    for (let offset = 0; offset < part.length; offset += block) {
      dictation.feed(part.slice(offset, offset + block))
      await new Promise((resolve) => setImmediate(resolve))
    }
  }
}

/** 有声音就当有人说话，杂音也算：检测模型认错的时候就是这样。 */
function hearsEverything(): SpeechDetector {
  const frameSamples = 512
  let held: Float32Array = new Float32Array(0)
  return {
    frameSamples,
    async feed(samples) {
      const audio = joinAudio([held, samples])
      const judged: number[] = []
      let offset = 0
      for (; offset + frameSamples <= audio.length; offset += frameSamples) {
        judged.push(audio.subarray(offset, offset + frameSamples).some((sample) => Math.abs(sample) > 0.01) ? 1 : 0)
      }
      held = audio.slice(offset)
      return judged
    },
    flush: async () => [],
    close: () => undefined,
  }
}

/** 假识别器听不出是什么的声音。 */
const din = 1000

afterEach(() => vi.useRealTimers())

describe('dictation', () => {
  it('shows text while the customer is still speaking', async () => {
    const f = setup()
    await speak(f.dictation, silence(0.5), tone(200, 1.5))
    expect(f.texts).toEqual(['你好'])
    await speak(f.dictation, tone(400, 1.5))
    expect(f.texts.at(-1)).toBe('你好星芒')
    expect(f.heard()).toBeGreaterThan(0)
  })

  it('keeps finished phrases and returns the whole text at the end', async () => {
    const f = setup()
    await speak(f.dictation, silence(0.5), tone(200, 1), silence(1), tone(400, 1), silence(1), tone(600, 1))
    await expect(f.dictation.finish()).resolves.toBe('你好星芒开始')
    expect(f.engine.openDetectors()).toBe(0)
  })

  it('returns an empty text when nobody spoke, without asking the recognizer', async () => {
    const f = setup()
    await speak(f.dictation, silence(3))
    await expect(f.dictation.finish()).resolves.toBe('')
    expect(f.engine.decodedSeconds).toEqual([])
    expect(f.heard()).toBe(0)
  })

  it('recognizes the pauses of one span again together, so a pause does not end a sentence', async () => {
    const f = setup({ transcribe: (audio) => audio.length > 3 * speechSampleRate ? '帮我看看今天的单子。' : '帮我。' })
    await speak(f.dictation, silence(0.5), tone(200, 1), silence(1), tone(400, 1), silence(1))
    expect(f.texts.at(-1)).toBe('帮我。帮我。')
    await expect(f.dictation.finish()).resolves.toBe('帮我看看今天的单子。')
  })

  it('keeps the words the customer already saw when the last pass comes back empty', async () => {
    let calls = 0
    const f = setup({ transcribe: () => { calls += 1; return calls === 1 ? '你好' : '' } })
    await speak(f.dictation, silence(0.5), tone(200, 1.2))
    expect(f.texts).toEqual(['你好'])
    await expect(f.dictation.finish()).resolves.toBe('你好')
  })

  it('keeps the words of a phrase when recognizing it once more after the pause comes back empty', async () => {
    let answers = ['你好']
    const f = setup({ transcribe: () => answers.shift() ?? '' })
    await speak(f.dictation, silence(0.5), tone(200, 1.2))
    expect(f.texts).toEqual(['你好'])
    await speak(f.dictation, silence(1))
    // 停顿以后真的又识别过一遍，而且是空的。
    expect(f.engine.decodedSeconds.length).toBeGreaterThan(1)
    expect(f.texts).toEqual(['你好'])

    answers = ['星芒']
    await speak(f.dictation, tone(400, 1.2), silence(1))
    expect(f.texts).toEqual(['你好', '你好星芒'])
    await expect(f.dictation.finish()).resolves.toBe('你好星芒')
  })

  it('lets a phrase recognized once more after the pause correct what it showed', async () => {
    const answers = ['你号', '你好']
    const f = setup({ transcribe: () => answers.shift() ?? '你好' })
    await speak(f.dictation, silence(0.5), tone(200, 1.2), silence(1))
    expect(f.texts).toEqual(['你号', '你好'])
    await expect(f.dictation.finish()).resolves.toBe('你好')
  })

  it('writes words once when a long stretch of noise before them is cut off', async () => {
    const f = setup({ openDetector: hearsEverything })
    await speak(f.dictation, silence(0.5), tone(din, 16.5, 0.2), tone(200, 5), tone(400, 5))
    // 满 20 秒断开过一次，前半截只有杂音，识别出来是空的。
    expect(f.engine.decodedSeconds.some((length) => length > 16 && length < 17.5)).toBe(true)
    expect(f.texts).toEqual(['你好', '你好星芒'])
    await expect(f.dictation.finish()).resolves.toBe('你好星芒')
  })

  it('does not take words off the screen for a moment when a long phrase is cut and ends in a full stop', async () => {
    const f = setup({ openDetector: hearsEverything, transcribe: (audio) => {
      const text = toneText(audio)
      return text && `${text}。`
    } })
    await speak(f.dictation, silence(0.5), tone(200, 17), silence(0.3), tone(400, 8))
    expect(f.texts).toEqual(['你好。', '你好星芒。', '你好。星芒。'])
  })

  it('keeps the words before a cut and does not repeat the ones after it when the first half comes back empty', async () => {
    // 只有前半句时，一长就识别不出来。
    const f = setup({ openDetector: hearsEverything, transcribe: (audio) => {
      const text = toneText(audio)
      return text === '你好' && audio.length > 15 * speechSampleRate ? '' : text
    } })
    await speak(f.dictation, silence(0.5), tone(200, 17), silence(0.3), tone(400, 8))
    expect(f.texts).toEqual(['你好', '你好星芒'])
    await expect(f.dictation.finish()).resolves.toBe('你好星芒')
  })

  it('keeps the words of a long phrase that ended right where it was cut', async () => {
    let quiet = false
    const f = setup({ openDetector: hearsEverything, transcribe: (audio) => quiet ? '' : toneText(audio) })
    await speak(f.dictation, silence(0.5), tone(200, 19.2), silence(0.4))
    quiet = true
    await speak(f.dictation, silence(2))
    expect(f.engine.decodedSeconds.at(-1)).toBeLessThan(20)
    expect(f.texts).toEqual(['你好'])
    await expect(f.dictation.finish()).resolves.toBe('你好')
  })

  it('goes on showing words after the silence in front of them was thrown away', async () => {
    const f = setup({ openDetector: hearsEverything })
    await speak(f.dictation, tone(din, 0.1), silence(18.5), tone(200, 2), tone(400, 3))
    expect(f.texts).toEqual(['你好', '你好星芒'])
  })

  it('keeps a single short word through a long silence', async () => {
    const f = setup()
    await speak(f.dictation, silence(0.5), tone(200, 0.2), silence(25))
    await expect(f.dictation.finish()).resolves.toBe('你好')
  })

  it('falls back to loudness when the speech detector breaks halfway, and loses nothing', async () => {
    let feeds = 0
    const broken = (): SpeechDetector => ({
      ...createEnergyDetector(),
      async feed(samples) {
        feeds += 1
        if (feeds > 12) throw new Error('detector gone')
        return Array.from({ length: Math.floor(samples.length / 512) }, () => 1)
      },
    })
    const f = setup({ openDetector: broken })
    await speak(f.dictation, silence(0.3), tone(200, 2), silence(1), tone(400, 1))
    await expect(f.dictation.finish()).resolves.toContain('你好')
    expect(f.failures).toEqual([])
  })

  it('reports a recognizer error once and refuses more work', async () => {
    const f = setup({ transcribe: () => { throw new Error('native failure') } })
    await speak(f.dictation, silence(0.5), tone(200, 2), silence(1), tone(400, 2))
    expect(f.failures).toHaveLength(1)
    await expect(f.dictation.finish()).rejects.toThrow()
    expect(f.engine.openDetectors()).toBe(0)
  })

  it('gives up on a recognizer that never answers', async () => {
    const f = setup({ transcribe: () => new Promise<string>(() => undefined) }, 20)
    await speak(f.dictation, silence(0.5), tone(200, 1.5))
    await vi.waitFor(() => expect(f.failures[0]).toBeInstanceOf(SpeechStalledError))
  })

  it('rejects the finish instead of hanging when the last pass stalls', async () => {
    let calls = 0
    const f = setup({ transcribe: () => { calls += 1; return calls === 1 ? '你好' : new Promise<string>(() => undefined) } }, 20)
    await speak(f.dictation, silence(0.5), tone(200, 1.2))
    await expect(f.dictation.finish()).rejects.toBeInstanceOf(SpeechStalledError)
    expect(f.failures).toEqual([])
  })

  it('throws a running result away after cancel', async () => {
    let answer: (text: string) => void = () => undefined
    const seen: AbortSignal[] = []
    const f = setup({ transcribe: (_audio, signal) => { seen.push(signal); return new Promise<string>((resolve) => { answer = resolve }) } })
    await speak(f.dictation, silence(0.5), tone(200, 1.5))
    f.dictation.cancel()
    answer('不该出现')
    await new Promise((resolve) => setTimeout(resolve, 5))
    expect(f.texts).toEqual([])
    expect(f.failures).toEqual([])
    expect(seen[0].aborted).toBe(true)
  })

  it('previews less often on a slow computer', async () => {
    let clock = 0
    const engine = createFakeEngine({ transcribe: () => { clock += 1000; return '慢' } })
    const dictation = createDictation({ engine, now: () => clock, onText: () => undefined, onSpeech: () => undefined, onFailure: () => undefined })
    await speak(dictation, silence(0.5), tone(200, 6))
    dictation.cancel()
    expect(engine.decodedSeconds.length).toBeLessThanOrEqual(2)
  })

  it('stops when audio piles up faster than it can be recognized', () => {
    const f = setup({ transcribe: () => new Promise<string>(() => undefined) })
    for (let index = 0; index < 14; index += 1) f.dictation.feed(tone(200, 10))
    expect(f.failures[0]).toBeInstanceOf(SpeechStalledError)
  })

  it('keeps the text bounded whatever the recognizer returns', async () => {
    const f = setup({ transcribe: () => '字'.repeat(maximumTranscriptLength) })
    await speak(f.dictation, silence(0.5), tone(200, 1), silence(1), tone(400, 1), silence(1))
    expect((await f.dictation.finish()).length).toBeLessThanOrEqual(maximumTranscriptLength)
    expect(f.texts.every((text) => text.length <= maximumTranscriptLength)).toBe(true)
  })
})
