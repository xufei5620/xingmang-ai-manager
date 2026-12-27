import { describe, expect, it } from 'vitest'
import { createEnergyDetector } from './energy-detector'
import { joinAudio, speechSampleRate } from './engine'
import { createPhraseCutter } from './phrase-cutter'

const frameSamples = 512
const framesPerSecond = speechSampleRate / frameSamples

/** 每次跑都一样的随机数，换个种子就是另一段声音。 */
function createRandom(seed: number): () => number {
  let state = seed
  return () => {
    state = (state + 0x6d2b79f5) | 0
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state)
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4_294_967_296
  }
}

function gaussian(random: () => number): number {
  return Math.sqrt(-2 * Math.log(random() || 1e-9)) * Math.cos(2 * Math.PI * random())
}

function scaleTo(audio: Float32Array, level: number): Float32Array {
  let energy = 0
  let voiced = 0
  for (const sample of audio) {
    energy += sample * sample
    if (sample !== 0) voiced += 1
  }
  const factor = level / Math.sqrt(energy / voiced)
  return audio.map((sample) => sample * factor)
}

/** 不停的噪声。cutoff 越低越闷：风扇、空调大多在几百赫兹以下。 */
function noise(seconds: number, level: number, cutoff: number, random: () => number): Float32Array {
  const keep = Math.exp(-2 * Math.PI * cutoff / speechSampleRate)
  let value = 0
  return scaleTo(Float32Array.from({ length: Math.round(seconds * speechSampleRate) }, () => {
    value = keep * value + (1 - keep) * gaussian(random)
    return value
  }), level)
}

function mix(...layers: Float32Array[]): Float32Array {
  const audio = new Float32Array(Math.max(...layers.map((layer) => layer.length)))
  for (const layer of layers) for (let index = 0; index < layer.length; index += 1) audio[index] += layer[index]
  return audio
}

interface SpeechShape {
  /** 每个字中间响、两头轻，两头是中间的几成。 */
  readonly dip: number
  /** 隔几个字停一下，停多少秒。 */
  readonly wordsApart: number
  readonly gapSeconds: number
  readonly breathEverySeconds: number
  /** 越大，每个字里响的那一下越短。缺省是 1。 */
  readonly sharpness?: number
}

/** 像说话那样起落的声音：一秒四五个字，词和词之间有一点空，隔几秒换一口气。 */
function speech(seconds: number, level: number, shape: SpeechShape, random: () => number): Float32Array {
  const audio = new Float32Array(Math.round(seconds * speechSampleRate))
  let nextBreath = shape.breathEverySeconds
  let index = 0
  for (let word = 1; index < audio.length; word += 1) {
    const length = Math.round((0.17 + 0.08 * random()) * speechSampleRate)
    const pitch = 110 + 60 * random()
    for (let step = 0; step < length && index < audio.length; step += 1, index += 1) {
      const phase = 2 * Math.PI * pitch * index / speechSampleRate
      const envelope = shape.dip + (1 - shape.dip) * Math.sin(Math.PI * step / length) ** (shape.sharpness ?? 1)
      audio[index] = envelope * (Math.sin(phase) + 0.5 * Math.sin(2 * phase) + 0.3 * gaussian(random))
    }
    if (word % shape.wordsApart === 0) index += Math.round(shape.gapSeconds * (0.7 + 0.6 * random()) * speechSampleRate)
    if (index / speechSampleRate > nextBreath) {
      index += Math.round((0.25 + 0.15 * random()) * speechSampleRate)
      nextBreath += shape.breathEverySeconds
    }
  }
  return scaleTo(audio, level)
}

/** 敲键盘：一下约 20 毫秒，很快就没了。release 是松手那一声有按下去的几成响。 */
function typing(seconds: number, level: number, keysPerSecond: number, random: () => number, release = 0): Float32Array {
  const audio = new Float32Array(Math.round(seconds * speechSampleRate))
  for (let at = 0; at < seconds; at += (0.6 + 0.8 * random()) / keysPerSecond) {
    for (const [delay, loudness] of release > 0 ? [[0, level], [0.06 + 0.05 * random(), level * release]] : [[0, level]]) {
      const start = Math.round((at + delay) * speechSampleRate)
      for (let step = 0; step < 0.02 * speechSampleRate && start + step < audio.length; step += 1) {
        audio[start + step] += gaussian(random) * Math.exp(-step / (0.006 * speechSampleRate)) * loudness
      }
    }
  }
  return audio
}

/** 单说一个字，中间弱下去一下。 */
function fadingWord(seconds: number, fadeSeconds: number, peak: number, random: () => number): Float32Array {
  const pitch = 120 + 60 * random()
  return Float32Array.from({ length: Math.round(seconds * speechSampleRate) }, (_value, index) => {
    const at = index / speechSampleRate
    const phase = 2 * Math.PI * pitch * at
    const envelope = Math.min(1, at / seconds / 0.12, (1 - at / seconds) / 0.25)
    const faded = Math.abs(at - seconds / 2) < fadeSeconds / 2 ? 0.02 : 1
    return peak / 2 * envelope * faded * (Math.sin(phase) + 0.6 * Math.sin(2 * phase) + 0.35 * Math.sin(3 * phase))
  })
}

/** 像录音窗口那样一小块一小块地送。 */
async function judge(audio: Float32Array): Promise<number[]> {
  const detector = createEnergyDetector()
  const judged: number[] = []
  for (let offset = 0; offset < audio.length; offset += speechSampleRate / 10) {
    judged.push(...await detector.feed(audio.slice(offset, offset + speechSampleRate / 10)))
  }
  judged.push(...await detector.flush())
  detector.close()
  return judged
}

function between(judged: readonly number[], from: number, to: number): readonly number[] {
  return judged.slice(Math.round(from * framesPerSecond), Math.round(to * framesPerSecond))
}

function speechShare(judged: readonly number[]): number {
  return judged.reduce((sum, value) => sum + value, 0) / judged.length
}

/** 最长多久没听到人。听写就是照这个决定要不要自动停。 */
function longestUnheard(judged: readonly number[]): number {
  let longest = 0
  let run = 0
  for (const value of judged) {
    run = value >= 0.5 ? 0 : run + 1
    longest = Math.max(longest, run)
  }
  return longest / framesPerSecond
}

/** 切成句子以后，一共有多少秒送去识别。 */
function recognizedSeconds(audio: Float32Array, judged: readonly number[]): number {
  const cutter = createPhraseCutter({ sampleRate: speechSampleRate, frameSamples })
  let samples = 0
  judged.forEach((probability, index) => {
    for (const phrase of cutter.push(audio.subarray(index * frameSamples, (index + 1) * frameSamples), probability)) samples += phrase.length
  })
  return (samples + (cutter.flush()?.length ?? 0)) / speechSampleRate
}

const seeds = [1, 7, 42]
const softShapes: ReadonlyArray<readonly [string, SpeechShape]> = [
  ['with little between the words', { dip: 0.6, wordsApart: 8, gapSeconds: 0.06, breathEverySeconds: 8 }],
  ['with hardly a breath', { dip: 0.5, wordsApart: 9, gapSeconds: 0.06, breathEverySeconds: 12 }],
  ['with ordinary gaps', { dip: 0.35, wordsApart: 5, gapSeconds: 0.09, breathEverySeconds: 4 }],
]
const roomLevel = 0.0015

describe('energy detector', () => {
  it.each(softShapes)('still hears someone who keeps speaking softly for over a minute, %s', async (_name, shape) => {
    for (const seed of seeds) {
      const random = createRandom(seed)
      const audio = mix(speech(75, 0.012, shape, random), noise(75, roomLevel, 800, random))
      const judged = await judge(audio)
      // 前几秒底噪还在往下找，不算。
      expect(speechShare(between(judged, 5, 30))).toBeGreaterThan(0.75)
      expect(speechShare(between(judged, 30, 75))).toBeGreaterThan(0.75)
      expect(longestUnheard(between(judged, 5, 75))).toBeLessThan(1)
      expect(recognizedSeconds(audio, judged)).toBeGreaterThan(70)
    }
  })

  it.each([
    ['a fan', 400, 0],
    ['a low rumble', 120, 0],
    ['a hiss', 3000, 0],
    ['a fan that swells and fades', 400, 0.25],
  ])('takes %s for the room within a few seconds of it starting, and keeps doing so', async (_name, cutoff, swell) => {
    for (const seed of seeds) {
      const random = createRandom(seed)
      const fan = noise(58, 0.02, cutoff, random)
        .map((sample, index) => sample * (1 + swell * Math.sin(2 * Math.PI * index / speechSampleRate / 3)))
      const audio = joinAudio([noise(2, roomLevel, 800, random), fan])
      const judged = await judge(audio)
      expect(between(judged, 7.5, 60).filter((value) => value >= 0.5)).toEqual([])
      expect(recognizedSeconds(audio, judged)).toBeLessThan(8)
    }
  })

  it('takes a noise that was there from the start for the room as well', async () => {
    const judged = await judge(noise(40, 0.03, 400, createRandom(3)))
    expect(between(judged, 5, 40).filter((value) => value >= 0.5)).toEqual([])
  })

  it('does not take typing for a voice', async () => {
    for (const seed of seeds) {
      const random = createRandom(seed)
      const audio = mix(typing(45, 0.1, 6, random), noise(45, roomLevel, 800, random))
      const judged = await judge(audio)
      expect(speechShare(judged)).toBeLessThan(0.02)
      expect(recognizedSeconds(audio, judged)).toBeLessThan(3)
    }
  })

  it.each([
    ['2.5 times', 2.5, 10, 0.1],
    ['5 times', 5, 20, 0.05],
  ])('hears words that are only loud for a frame or two, spoken at %s the level of the room', async (_name, times, sharpness, dip) => {
    // 每个字只有约 0.05 秒冒出来，两头都埋在底噪里。
    const shape: SpeechShape = { dip, sharpness, wordsApart: 5, gapSeconds: 0.09, breathEverySeconds: 4 }
    for (const seed of seeds) {
      const random = createRandom(seed)
      const audio = joinAudio([noise(6, 0.01, 400, random), mix(speech(30, 0.01 * times, shape, random), noise(30, 0.01, 400, random))])
      const judged = await judge(audio)
      expect(longestUnheard(between(judged, 6, 36))).toBeLessThan(1.5)
      expect(recognizedSeconds(audio, judged)).toBeGreaterThan(27)
    }
  })

  it('does not take the typing that follows for the voice that just stopped', async () => {
    for (const seed of seeds) {
      const random = createRandom(seed)
      const said = speech(10, 0.03, softShapes[2][1], random)
      const audio = mix(joinAudio([said, typing(30, 0.1, 6, random, 0.5)]), noise(40, roomLevel, 800, random))
      const judged = await judge(audio)
      expect(speechShare(between(judged, 1, 10))).toBeGreaterThan(0.75)
      expect(speechShare(between(judged, 10.6, 40))).toBeLessThan(0.02)
      expect(recognizedSeconds(audio, judged)).toBeLessThan(13)
    }
  })

  it('hears a voice over a fan, and a soft one again once the fan is off', async () => {
    const random = createRandom(11)
    const shape = softShapes[2][1]
    const audio = joinAudio([
      noise(10, 0.01, 400, random),
      mix(speech(30, 0.06, shape, random), noise(30, 0.01, 400, random)),
      noise(1, roomLevel, 800, random),
      mix(speech(20, 0.012, shape, random), noise(20, roomLevel, 800, random)),
    ])
    const judged = await judge(audio)
    expect(between(judged, 6, 10).filter((value) => value >= 0.5)).toEqual([])
    expect(speechShare(between(judged, 10, 40))).toBeGreaterThan(0.75)
    expect(speechShare(between(judged, 42, 61))).toBeGreaterThan(0.75)
  })

  it.each([
    [0.05, 0.2],
    [0.1, 0.26],
  ])('keeps a single soft word that fades for %d seconds in the middle, however long the silence after it', async (fadeSeconds, wordSeconds) => {
    for (let seed = 1; seed <= 24; seed += 1) {
      const random = createRandom(seed)
      const word = fadingWord(wordSeconds + 0.07 * random(), fadeSeconds, 0.04, random)
      const audio = mix(
        joinAudio([new Float32Array(Math.round((1.5 + 0.1 * random()) * speechSampleRate)), word, new Float32Array(21 * speechSampleRate)]),
        noise(23, roomLevel, 800, random),
      )
      const judged = await judge(audio)
      const kept = recognizedSeconds(audio, judged)
      expect(kept, `seed ${seed}`).toBeGreaterThan(wordSeconds)
      expect(kept).toBeLessThan(2)
    }
  })

  it('hears the beginning of a word early enough for the phrase to include it', async () => {
    const random = createRandom(5)
    const audio = joinAudio([
      noise(2, roomLevel, 800, random),
      mix(speech(3, 0.05, softShapes[2][1], random), noise(3, roomLevel, 800, random)),
    ])
    const first = (await judge(audio)).findIndex((value) => value >= 0.5)
    // 切句时开口前会多留 0.35 秒，晚这一点不会丢掉第一个字的声母。
    expect(first / framesPerSecond).toBeLessThan(2.2)
  })
})
