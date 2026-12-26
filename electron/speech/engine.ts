/**
 * 识别器的接口。真的那一层只在 transcribe-engine.ts，换一个识别库只改那一个文件；
 * 用例用 fake-engine.test-support.ts，不要真模型也能把停顿、出字、收尾都走一遍。
 *
 * 识别器只在单独的识别进程里建（recognizer-worker.ts），主进程和界面都不加载它。
 */

/** 从录音窗口到识别器都用这一个采样率，单声道，-1 到 1 的浮点数。 */
export const speechSampleRate = 16_000

/** 判断每一小段是不是人在说话。 */
export interface SpeechDetector {
  /** 一个把握对应多少个采样点。 */
  readonly frameSamples: number
  /** 够一帧就给一个 0 到 1 的把握；不够一帧的它自己留着，等下一次。 */
  feed(samples: Float32Array): Promise<readonly number[]>
  /** 说完了：最后不满一帧的也给一个把握。 */
  flush(): Promise<readonly number[]>
  close(): void
}

export interface SpeechEngine {
  /** 把一段声音转成文字。signal 触发以后不管抛错还是返回空字都行，调用方不再要它的结果。 */
  transcribe(audio: Float32Array, signal: AbortSignal): Promise<string>
  /** 每次听写各用一个，互不影响。 */
  openDetector(): SpeechDetector
  dispose(): void
}

export interface SpeechEngineRequest {
  /** 装着识别库的 node_modules。只由主进程按安装位置算出来。 */
  readonly modulesDirectory: string
  readonly modelPath: string
  readonly detectorPath: string
}

export type SpeechEngineLoader = (request: SpeechEngineRequest) => Promise<SpeechEngine>

export function joinAudio(parts: readonly Float32Array[]): Float32Array {
  if (parts.length === 1) return parts[0]
  const joined = new Float32Array(parts.reduce((total, part) => total + part.length, 0))
  let offset = 0
  for (const part of parts) {
    joined.set(part, offset)
    offset += part.length
  }
  return joined
}
