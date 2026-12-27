import { describe, expect, it } from 'vitest'
import { speechSampleRate } from './engine'
import { silence, tone } from './fake-engine.test-support'
import { createPhraseCutter, findQuietCut } from './phrase-cutter'

const frameSamples = 512
const frameSeconds = frameSamples / speechSampleRate

function cutter() {
  return createPhraseCutter({ sampleRate: speechSampleRate, frameSamples })
}

function push(target: ReturnType<typeof cutter>, seconds: number, probability: number, level = 0.3): Float32Array[] {
  const finished: Float32Array[] = []
  for (let elapsed = 0; elapsed < seconds; elapsed += frameSeconds) {
    finished.push(...target.push(new Float32Array(frameSamples).fill(level), probability))
  }
  return finished
}

function seconds(audio: Float32Array): number {
  return audio.length / speechSampleRate
}

describe('speech phrase cutter', () => {
  it('keeps a phrase open through short gaps and ends it at a pause', () => {
    const target = cutter()
    expect(push(target, 1, 0.9)).toEqual([])
    expect(push(target, 0.3, 0.1)).toEqual([])
    expect(push(target, 1, 0.9)).toEqual([])
    const finished = push(target, 0.8, 0.1)
    expect(finished).toHaveLength(1)
    expect(seconds(finished[0])).toBeGreaterThan(2.8)
    expect(seconds(finished[0])).toBeLessThan(3.1)
    expect(target.current()).toBeNull()
  })

  it('does not end a phrase on a probability between the two thresholds', () => {
    const target = cutter()
    push(target, 1, 0.9)
    expect(push(target, 2, 0.42)).toEqual([])
    expect(target.current()).not.toBeNull()
  })

  it('keeps a little audio from before the first word and drops the rest of the silence', () => {
    const target = cutter()
    push(target, 10, 0.1, 0.01)
    push(target, 1, 0.9)
    const [phrase] = push(target, 0.8, 0.1)
    expect(seconds(phrase)).toBeGreaterThan(1.8)
    expect(seconds(phrase)).toBeLessThan(2.2)
    expect(phrase[0]).toBeCloseTo(0.01)
  })

  it('holds a click until real speech follows it', () => {
    const target = cutter()
    target.push(new Float32Array(frameSamples).fill(0.9), 0.9)
    expect(push(target, 1.5, 0.05)).toEqual([])
    expect(target.current()).toBeNull()
    push(target, 1, 0.9)
    expect(push(target, 0.8, 0.05)).toHaveLength(1)
  })

  it('drops a click that nobody spoke after instead of recognizing twenty silent seconds', () => {
    const target = cutter()
    push(target, 0.1, 0.9, 0.9)
    expect(push(target, 45, 0.05, 0.001)).toEqual([])
    expect(target.current()).toBeNull()
    expect(target.flush()).toBeNull()
  })

  it.each([[4, 1], [7, 2], [10, 3]])('does not add scattered clicks up to a word: every %d seconds %d frames', (every, frames) => {
    const target = cutter()
    for (let elapsed = 0; elapsed < 300; elapsed += every) {
      const click = Array.from({ length: frames }, () => target.push(new Float32Array(frameSamples).fill(0.9), 0.7)).flat()
      expect([...click, ...push(target, every - frames * frameSeconds, 0.05, 0.001)]).toEqual([])
    }
    // 最后那一下以后又静了 20 秒，手里什么也没留。
    expect(push(target, 21, 0.05, 0.001)).toEqual([])
    expect(target.flush()).toBeNull()
  })

  it('keeps the word and not the scattered clicks around it', () => {
    const target = cutter()
    const click = () => target.push(new Float32Array(frameSamples).fill(0.9), 0.7)
    click()
    push(target, 5, 0.05, 0.001)
    push(target, 0.16, 0.9, 0.3)
    push(target, 5, 0.05, 0.001)
    click()
    expect(push(target, 25, 0.05, 0.001)).toEqual([])
    const rest = target.flush()
    expect(rest?.filter((sample) => sample > 0.2 && sample < 0.4)).toHaveLength(5 * frameSamples)
    expect(rest?.some((sample) => sample > 0.8)).toBe(false)
  })

  it('keeps a single short word however long nobody says anything after it, without the silence', () => {
    for (const wait of [1, 19, 25, 65]) {
      const target = cutter()
      push(target, 2, 0.05, 0.001)
      push(target, 0.16, 0.9, 0.3)
      expect(push(target, wait, 0.05, 0.001)).toEqual([])
      const rest = target.flush()
      expect(rest?.filter((sample) => sample > 0.2)).toHaveLength(5 * frameSamples)
      if (wait > 20) expect(seconds(rest!)).toBeLessThan(1.5)
      expect(target.flush()).toBeNull()
    }
  })

  it.each([[2, 1, 3], [4, 1, 4], [4, 2, 4], [1, 2, 4]])('keeps a word that fades for a moment in the middle: %d frames, %d quiet, %d more', (first, quiet, second) => {
    const target = cutter()
    push(target, 2, 0.05, 0.001)
    // 后两帧是没把握的尾音，按音量判断时就是这样。
    const heard = (frames: number) => Array.from({ length: frames }, (_value, index) =>
      target.push(new Float32Array(frameSamples).fill(0.3), frames > 3 && index > 1 ? 0.4 : 0.9)).flat()
    expect([...heard(first), ...push(target, quiet * frameSeconds, 0.05, 0.001), ...heard(second)]).toEqual([])
    expect(push(target, 25, 0.05, 0.001)).toEqual([])
    const rest = target.flush()
    expect(rest?.filter((sample) => sample > 0.2)).toHaveLength((first + second) * frameSamples)
    expect(seconds(rest!)).toBeLessThan(1.5)
  })

  it('puts a short word that was waiting in front of what is said next', () => {
    const target = cutter()
    push(target, 0.16, 0.9, 0.3)
    push(target, 25, 0.05, 0.001)
    push(target, 0.16, 0.9, 0.5)
    // 两个字合起来就够一句了，不用再等停下来。
    const [phrase] = push(target, 1, 0.05, 0.001)
    expect(seconds(phrase)).toBeLessThan(3)
    const words = [...phrase].filter((sample) => sample > 0.2)
    expect(words).toHaveLength(10 * frameSamples)
    expect(words[0]).toBeCloseTo(0.3)
    expect(words.at(-1)).toBeCloseTo(0.5)
    expect(target.flush()).toBeNull()
  })

  it('keeps a short word when the phrase is split just after somebody goes on speaking', () => {
    const target = cutter()
    push(target, 0.16, 0.9, 0.3)
    push(target, 18.5, 0.05, 0.001)
    push(target, 3, 0.9, 0.5)
    const [phrase] = push(target, 0.8, 0.05, 0.001)
    expect(phrase.filter((sample) => sample > 0.2)).toHaveLength((5 + Math.ceil(3 / frameSeconds)) * frameSamples)
    expect(seconds(phrase)).toBeLessThan(9)
  })

  it('keeps the first word when it begins just as the silence after a click is dropped', () => {
    const target = cutter()
    push(target, 0.1, 0.9, 0.9)
    push(target, 19.7, 0.05, 0.001)
    push(target, 1, 0.9, 0.3)
    const [phrase] = push(target, 0.8, 0.05, 0.001)
    // 前面那一大段安静没跟着来，一秒的话一帧不少。
    expect(seconds(phrase)).toBeLessThan(6)
    expect(phrase.filter((sample) => sample > 0.2)).toHaveLength(Math.ceil(1 / frameSeconds) * frameSamples)
    expect(phrase.some((sample) => sample > 0.8)).toBe(false)
  })

  it('does not recognize the silence left over when a long phrase is split after its last word', () => {
    const target = cutter()
    expect(push(target, 19.7, 0.9)).toEqual([])
    const finished = push(target, 3, 0.05, 0.001)
    expect(finished).toHaveLength(1)
    expect(seconds(finished[0])).toBeGreaterThan(19.6)
    expect(target.flush()).toBeNull()
  })

  it('still recognizes a last short word that fell behind the split', () => {
    const target = cutter()
    push(target, 19.6, 0.9)
    push(target, 0.2, 0.9, 0.001)
    expect(push(target, 0.2, 0.9)).toHaveLength(1)
    const [tail] = push(target, 1, 0.05, 0.001)
    expect(tail.some((sample) => sample > 0.2)).toBe(true)
  })

  it('splits a very long phrase at its quietest point and keeps every sample', () => {
    const target = cutter()
    const finished = [...push(target, 17, 0.9), ...push(target, 0.3, 0.9, 0.001), ...push(target, 3, 0.9)]
    expect(finished).toHaveLength(1)
    expect(seconds(finished[0])).toBeGreaterThan(16.9)
    expect(seconds(finished[0])).toBeLessThan(17.5)
    const rest = target.flush()
    expect(rest).not.toBeNull()
    expect(seconds(finished[0]) + seconds(rest!)).toBeCloseTo(Math.ceil(17 / frameSeconds) * frameSeconds
      + Math.ceil(0.3 / frameSeconds) * frameSeconds + Math.ceil(3 / frameSeconds) * frameSeconds, 1)
  })

  it('gives back an unfinished phrase once and nothing when nobody spoke', () => {
    const target = cutter()
    push(target, 1, 0.1)
    expect(target.flush()).toBeNull()
    push(target, 0.5, 0.9)
    expect(target.flush()).not.toBeNull()
    expect(target.flush()).toBeNull()
  })

  it('never reuses the caller buffer', () => {
    const target = cutter()
    const frame = new Float32Array(frameSamples).fill(0.5)
    for (let index = 0; index < 20; index += 1) target.push(frame, 0.9)
    frame.fill(0)
    expect(target.current()?.every((sample) => sample === 0.5)).toBe(true)
  })

  it('finds the quiet spot and always takes at least one sample', () => {
    const audio = new Float32Array([...tone(400, 2), ...silence(0.5), ...tone(400, 1)])
    const cut = findQuietCut(audio, speechSampleRate) / speechSampleRate
    expect(cut).toBeGreaterThan(2)
    expect(cut).toBeLessThan(2.5)
    expect(findQuietCut(new Float32Array(1), speechSampleRate)).toBe(1)
  })
})
