import { speechSampleRate, type SpeechDetector } from './engine'

/**
 * 只看音量的人声判断。检测模型半路出错时换上它接着听，客户说到一半的话不至于全丢；
 * 准头不如模型，但停顿照样分得出来。底噪跟着环境慢慢变，安静的房间和吵的办公室用同一套。
 */

const frameSamples = 512
/** 比底噪响这么多倍才算有人说话。 */
const speechRatio = 3
const quietestFloor = 0.0015
const loudestFloor = 0.05
/** 底噪降得快、升得慢：开空调能跟上，长句子不会被当成底噪。 */
const floorFall = 0.3
const floorRise = 0.004

export function createEnergyDetector(): SpeechDetector {
  let held: Float32Array = new Float32Array(0)
  let floor = quietestFloor * 2

  function score(frame: Float32Array): number {
    let energy = 0
    for (const sample of frame) energy += sample * sample
    const level = Math.sqrt(energy / frame.length)
    floor += (level - floor) * (level < floor ? floorFall : floorRise)
    floor = Math.min(loudestFloor, Math.max(quietestFloor, floor))
    return level >= floor * speechRatio ? 1 : 0
  }

  return {
    frameSamples,
    async feed(samples) {
      const audio = new Float32Array(held.length + samples.length)
      audio.set(held)
      audio.set(samples, held.length)
      const probabilities: number[] = []
      let offset = 0
      for (; offset + frameSamples <= audio.length; offset += frameSamples) {
        probabilities.push(score(audio.subarray(offset, offset + frameSamples)))
      }
      held = audio.slice(offset)
      return probabilities
    },
    async flush() {
      const rest = held
      held = new Float32Array(0)
      return rest.length > 0 ? [score(rest)] : []
    },
    close() {
      held = new Float32Array(0)
    },
  }
}

export const energyDetectorFrameMs = frameSamples / speechSampleRate * 1000
