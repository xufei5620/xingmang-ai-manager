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
/** 连着响这么多帧（约 0.1 秒）才算开口，敲一下键盘没这么长。切句时开口前会多留一段，晚这一点不丢字。 */
const onsetFrames = 3
/** 开口以后这么久之内，响一帧就接着算：小声时断断续续，不用每次从头数。 */
const holdFrames = Math.round(0.6 * speechSampleRate / frameSamples)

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
  let loudFrames = 0
  let holding = 0

  function score(frame: Float32Array): number {
    let energy = 0
    for (const sample of frame) energy += sample * sample
    const level = Math.sqrt(energy / frame.length)
    recent.push(level)
    if (recent.length > steadyFrames) recent.shift()
    if (level < floor) floor += (level - floor) * floorFall
    else if (level < floor * speechRatio) floor += (level - floor) * floorRise
    else floor = Math.max(floor, steadyLevel(recent) ?? 0)
    floor = Math.min(loudestFloor, Math.max(quietestFloor, floor))

    loudFrames = level >= floor * speechRatio ? loudFrames + 1 : 0
    if (loudFrames >= onsetFrames) holding = holdFrames
    else if (holding > 0) holding -= 1
    return loudFrames > 0 && holding > 0 ? 1 : 0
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
