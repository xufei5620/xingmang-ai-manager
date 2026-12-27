import { speechSampleRate, type SpeechDetector } from './engine'

/**
 * 只看音量的人声判断。检测模型半路出错时换上它接着听，客户说到一半的话不至于全丢；
 * 准头不如模型，但停顿照样分得出来。底噪跟着环境慢慢变，安静的房间和吵的办公室用同一套。
 */

const frameSamples = 512
/**
 * 一帧有多响不直接用平均值：把最近约 0.1 秒切成每 4 毫秒一小段，从轻到重排，取靠前三分之一那一段。
 * 说话在这点时间里大半都有声；敲一下键盘再响，也只占其中一两成，排不到这里。所以小声说话不用
 * 连着响多久才算，敲键盘也混不进来。
 */
const partSamples = 64
const spanParts = 3 * frameSamples / partSamples
const partRank = 0.35
/**
 * 声音要先占满大半个 0.1 秒才排得到，开头会晚认约两帧。停下以后的两帧补上，不然单说一个字显得比
 * 实际短，会被当成碰桌子。补的这两帧只说“像是还有声”，切句时不当成说够了一句的凭据。
 */
const lateFrames = 2
const lateProbability = 0.4
/** 比底噪响这么多倍才算有人说话。 */
const speechRatio = 2.2
const quietestFloor = 0.001
const loudestFloor = 0.05
/** 底噪降得快、升得慢，而且只跟着没人说话的那些声音升：说得再久也不会把说话声当成底噪。 */
const floorFall = 0.3
const floorRise = 0.004
/**
 * 光靠上面那条，风扇一开就一直比底噪响，会一直被当成有人在说话。人说话再小声、再连着，几秒里也有
 * 换字换气的空当；风扇、空调没有。所以连着这么久从没落下去过的，就是新的底噪。
 */
const steadyFrames = Math.round(4 * speechSampleRate / frameSamples)
/**
 * 最静的那一小段（约 0.1 秒）还有平均的这么多，就算没落下去过。拿合成的声音量过：说话多在一半以下，
 * 风扇在八成以上，忽大忽小的也有六七成。偶尔把连着说的话认错了也不要紧，下一个空当一到底噪就落回来。
 */
const steadyRatio = 0.6
const quietestSpan = 3

/** 这几秒里一直响着、没有空当，返回它最静时有多响；中间落下去过就是 null。 */
function steadyLevel(levels: readonly number[]): number | null {
  if (levels.length < steadyFrames) return null
  let total = 0
  let span = 0
  let quietest = Infinity
  levels.forEach((level, index) => {
    total += level
    span += level
    if (index >= quietestSpan) span -= levels[index - quietestSpan]
    if (index >= quietestSpan - 1) quietest = Math.min(quietest, span / quietestSpan)
  })
  return quietest > total / levels.length * steadyRatio ? quietest : null
}

export function createEnergyDetector(): SpeechDetector {
  let held: Float32Array = new Float32Array(0)
  let floor = quietestFloor * 2
  /** 最近几秒每一帧有多响。 */
  const recent: number[] = []
  /** 最近约 0.1 秒里每一小段有多响。 */
  const parts: number[] = []
  let late = 0

  function score(frame: Float32Array): number {
    for (let start = 0; start < frame.length; start += partSamples) {
      const part = frame.subarray(start, start + partSamples)
      let energy = 0
      for (const sample of part) energy += sample * sample
      parts.push(Math.sqrt(energy / part.length))
      if (parts.length > spanParts) parts.shift()
    }
    const level = [...parts].sort((a, b) => a - b)[Math.floor(parts.length * partRank)]
    recent.push(level)
    if (recent.length > steadyFrames) recent.shift()
    if (level < floor) floor += (level - floor) * floorFall
    else if (level < floor * speechRatio) floor += (level - floor) * floorRise
    else floor = Math.max(floor, steadyLevel(recent) ?? 0)
    floor = Math.min(loudestFloor, Math.max(quietestFloor, floor))
    if (level >= floor * speechRatio) {
      late = lateFrames
      return 1
    }
    if (late === 0) return 0
    late -= 1
    return lateProbability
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
