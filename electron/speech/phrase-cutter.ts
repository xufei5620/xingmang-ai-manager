/**
 * 按停顿把一直在来的声音切成一句一句。选用的识别模型不是流式的，只能整段识别，
 * 切成句子才能边说边出字，也免得越说越慢。
 *
 * 切法参考了 Orca 的 vendor/orca/src/main/speech/stt-vad-pause-segmenter.ts 和
 * stt-offline-audio-chunker.ts（MIT，Copyright (c) 2026 Lovecast Inc.）：人声和安静各一条门槛、
 * 开口前留一小段、太长的在最安静的地方断开。代码是在这里重写的。
 */

import { joinAudio } from './engine'

/** 到这个把握才算开口。 */
const speechProbability = 0.5
/** 开了口以后，低过这个才算安静：两条门槛分开，气声和尾音不会把一句话切碎。 */
const quietProbability = 0.35
/** 停这么久算一句说完。再短会切在词中间，再长字就出得慢。 */
const pauseSeconds = 0.6
/** 开口前多留一点，第一个字的声母轻，检测器往往慢半拍。 */
const leadInSeconds = 0.35
/** 人声不到这么多，先不单独识别，等后面真说话了一起算。 */
const minimumSpeechSeconds = 0.25
/** 一直没等到后面的话时：连着响够这么久的是单说了一个字，留着；隔几秒响一下、凑起来才够的是碰桌子，丢掉。 */
const shortestWordSeconds = 0.16
/** 一个字中间会弱下去一下，小声说的尤其是。断开不超过这么多帧（约 0.06 秒）还算连着响。 */
const dipFrames = 2
/** 留着的只要人声前后各这么多。中间那一大段安静一起送去识别，会凭空冒出字来。 */
const aroundWordSeconds = 0.5
/** 一口气说得再长也到这里断开，不让一次识别越拖越久。 */
const maximumPhraseSeconds = 20
/** 太长要断开时，在最后这么多里找最安静的地方。 */
const quietSearchSeconds = 4
const quietWindowSeconds = 0.1

export interface PhraseCutterOptions {
  readonly sampleRate: number
  readonly frameSamples: number
}

/** 不算安静的一帧。 */
interface HeardFrame {
  /** 到这一句的哪里为止。断开时要知道它落在断口的哪一边。 */
  readonly end: number
  /** 有把握是人声；没有的是气声、尾音。 */
  readonly speech: boolean
}

interface SpokenAudio {
  readonly audio: Float32Array
  readonly heard: readonly HeardFrame[]
}

export interface PhraseCutter {
  /** 喂一帧声音和它是人声的把握，返回到这一帧为止说完的句子。 */
  push(frame: Float32Array, probability: number): Float32Array[]
  /** 正在说、还没说完的那一句；没在说，或者还不够单独识别，就是 null。 */
  current(): Float32Array | null
  /** 不再有声音了，把没说完的那一句交出来。 */
  flush(): Float32Array | null
}

/** 在末尾那一段里找最安静的位置，断在那里最不容易把一个字切成两半。 */
export function findQuietCut(audio: Float32Array, sampleRate: number): number {
  const window = Math.max(1, Math.round(quietWindowSeconds * sampleRate))
  const step = Math.max(1, Math.floor(window / 2))
  let cut = audio.length
  let lowest = Infinity
  for (let start = Math.max(0, audio.length - Math.round(quietSearchSeconds * sampleRate)); start + window <= audio.length; start += step) {
    let energy = 0
    for (let index = start; index < start + window; index += 1) energy += audio[index] * audio[index]
    if (energy < lowest) {
      lowest = energy
      cut = start + step
    }
  }
  // 至少拿走一个采样点，不然断开以后剩下的还是原来那么长，永远断不完。
  return Math.max(1, cut)
}

export function createPhraseCutter({ sampleRate, frameSamples }: PhraseCutterOptions): PhraseCutter {
  const pauseFrames = Math.ceil(pauseSeconds * sampleRate / frameSamples)
  const minimumSpeechFrames = Math.ceil(minimumSpeechSeconds * sampleRate / frameSamples)
  const shortestWordFrames = Math.ceil(shortestWordSeconds * sampleRate / frameSamples)
  const aroundWordSamples = Math.round(aroundWordSeconds * sampleRate)
  const leadInFrames = Math.ceil(leadInSeconds * sampleRate / frameSamples)
  const maximumPhraseSamples = Math.round(maximumPhraseSeconds * sampleRate)

  let speaking = false
  let phrase: Float32Array[] = []
  let phraseSamples = 0
  let heard: HeardFrame[] = []
  /** 前半句已经送去识别了，这是接着的后半句：人声再少也是真话，不当碰桌子。 */
  let continued = false
  let quietFrames = 0
  let leadIn: Float32Array[] = []
  /** 单说了一两个字，后面好久没有声音：留在手里，放到下一句前面，停下时也交出去。 */
  let waitingWord: SpokenAudio | null = null

  function take(): Float32Array | null {
    const audio = phrase.length > 0 ? joinAudio(phrase) : null
    phrase = []
    phraseSamples = 0
    return audio
  }

  function append(frame: Float32Array): void {
    phrase.push(frame)
    phraseSamples += frame.length
  }

  function isSpeech(frames: readonly HeardFrame[]): boolean {
    return continued || frames.filter((frame) => frame.speech).length >= minimumSpeechFrames
  }

  /** 只要连着响够一个字的那几段。 */
  function wordsIn(frames: readonly HeardFrame[]): HeardFrame[] {
    const words: HeardFrame[] = []
    let run: HeardFrame[] = []
    for (const [index, frame] of frames.entries()) {
      run.push(frame)
      if ((frames[index + 1]?.end ?? Infinity) - frame.end <= (dipFrames + 1) * frameSamples) continue
      if (run.length >= shortestWordFrames) words.push(...run)
      run = []
    }
    return words
  }

  /** 从头开始一句。手里留着的那个字放在最前面，跟这一句一起算。 */
  function startPhrase(): void {
    heard = []
    if (!waitingWord) return
    append(waitingWord.audio)
    heard = [...waitingWord.heard]
    waitingWord = null
  }

  /** 只留人声前后的一小段，再长也就几秒。 */
  function keepWords(audio: Float32Array, frames: readonly HeardFrame[]): SpokenAudio {
    const parts: Float32Array[] = []
    const kept: HeardFrame[] = []
    let keptSamples = 0
    let until = 0
    for (const { end, speech } of frames) {
      if (speech) {
        const from = Math.max(until, end - frameSamples - aroundWordSamples)
        until = Math.min(audio.length, end + aroundWordSamples)
        parts.push(audio.slice(from, until))
        keptSamples += until - from
      } else if (end > until) continue
      kept.push({ end: keptSamples - (until - end), speech })
    }
    return { audio: joinAudio(parts), heard: kept }
  }

  /** 太长了，在最安静的地方断开。返回前半句；前半句里没说够一句的不交，近乎无声的一大段送去识别会凭空冒出字来。 */
  function split(audio: Float32Array): Float32Array[] {
    const cut = findQuietCut(audio, sampleRate)
    const earlier = heard.filter((frame) => frame.end <= cut)
    const later = heard.filter((frame) => frame.end > cut)
    const spoken = isSpeech(earlier)
    const words = spoken ? [] : wordsIn(earlier)
    if (words.length > 0) waitingWord = keepWords(audio.subarray(0, cut), words)
    continued = spoken
    if (later.some((frame) => frame.speech)) {
      startPhrase()
      const moved = phraseSamples - cut
      heard.push(...later.map(({ end, speech }) => ({ end: end + moved, speech })))
      append(audio.slice(cut))
    } else {
      // 断口后面没人说话：回到没在说，只留末尾一小段，下一个字可能正好从这里开始。
      speaking = false
      for (let start = Math.max(cut, audio.length - leadInFrames * frameSamples); start < audio.length; start += frameSamples) {
        leadIn.push(audio.slice(start, start + frameSamples))
      }
    }
    return spoken ? [audio.slice(0, cut)] : []
  }

  return {
    push(frame, probability) {
      if (frame.length === 0) return []
      // 调用方的缓冲区会接着用，留在手里的都要是自己的一份。
      const kept = frame.slice()
      if (!speaking) {
        if (probability < speechProbability) {
          leadIn.push(kept)
          if (leadIn.length > leadInFrames) leadIn.shift()
          return []
        }
        speaking = true
        continued = false
        quietFrames = 0
        startPhrase()
        for (const held of leadIn) append(held)
        leadIn = []
      }
      append(kept)
      if (probability >= quietProbability) heard.push({ end: phraseSamples, speech: probability >= speechProbability })
      quietFrames = probability < quietProbability ? quietFrames + 1 : 0
      if (quietFrames >= pauseFrames && isSpeech(heard)) {
        speaking = false
        const finished = take()
        return finished ? [finished] : []
      }
      if (phraseSamples < maximumPhraseSamples) return []
      const audio = take()
      return audio ? split(audio) : []
    },
    current() {
      if (!speaking || !isSpeech(heard) || phrase.length === 0) return null
      // 合成一段留着：说得越久帧越多，下一次就不用从头再拼。
      const audio = joinAudio(phrase)
      phrase = [audio]
      return audio
    },
    flush() {
      const rest = speaking ? take() : waitingWord?.audio ?? null
      speaking = false
      waitingWord = null
      phrase = []
      phraseSamples = 0
      leadIn = []
      return rest
    },
  }
}
