import type { SpeechEngineRequest } from './engine'
import { maximumTranscriptLength } from './spoken-text'

/**
 * 主进程和识别进程之间说的话。声音不走这里：录音窗口拿着另一条通道直接发给识别进程，
 * 主进程只经手文字和“开始、停、不要了”。
 */

/** 识别进程加载前要自己再核一遍的文件。 */
export interface RecognizerFile {
  readonly path: string
  readonly bytes: number
  readonly sha256: string
}

export type RecognizerRequest =
  | { readonly type: 'load', readonly engine: SpeechEngineRequest, readonly files: readonly RecognizerFile[] }
  /** 随这条带一个端口，录音窗口的声音从那里来。 */
  | { readonly type: 'open', readonly streamId: string }
  | { readonly type: 'finish', readonly streamId: string }
  | { readonly type: 'cancel', readonly streamId: string }

/** model-damaged：文件跟表里的对不上，要重新下载；engine：识别库自己起不来。 */
export type RecognizerLoadFailure = 'model-damaged' | 'engine'

export type RecognizerMessage =
  /** 每隔一会儿一次。停了说明整个进程卡死了，等不到别的消息。 */
  | { readonly type: 'beat' }
  | { readonly type: 'loaded' }
  | { readonly type: 'load-failed', readonly reason: RecognizerLoadFailure, readonly detail: string }
  | { readonly type: 'speech', readonly streamId: string }
  | { readonly type: 'text', readonly streamId: string, readonly text: string }
  | { readonly type: 'finished', readonly streamId: string, readonly text: string }
  | { readonly type: 'failed', readonly streamId: string, readonly detail: string }
  /** 不要了的那一次已经丢干净，可以开始下一次。 */
  | { readonly type: 'cancelled', readonly streamId: string }

/** 录音窗口发给识别进程的。 */
export type SpeechAudioMessage =
  | { readonly type: 'audio', readonly samples: Float32Array }
  | { readonly type: 'end' }

const maximumDetailLength = 500
/** 录音窗口每 0.1 秒发一块。远超过这个的不是它发的。 */
const maximumAudioBlock = 16_000

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function shortText(value: unknown): string {
  return typeof value === 'string' ? value.slice(0, maximumDetailLength) : ''
}

/**
 * 识别进程里跑着第三方的本机代码。它发回来的一样当外来数据核对，认不出的丢掉。
 */
export function parseRecognizerMessage(value: unknown): RecognizerMessage | null {
  if (!isPlainObject(value)) return null
  if (value.type === 'beat' || value.type === 'loaded') return { type: value.type }
  if (value.type === 'load-failed') {
    return { type: 'load-failed', reason: value.reason === 'model-damaged' ? 'model-damaged' : 'engine', detail: shortText(value.detail) }
  }
  const { streamId } = value
  if (typeof streamId !== 'string' || !streamId || streamId.length > 64) return null
  if (value.type === 'speech' || value.type === 'cancelled') return { type: value.type, streamId }
  if (value.type === 'failed') return { type: 'failed', streamId, detail: shortText(value.detail) }
  if (value.type !== 'text' && value.type !== 'finished') return null
  if (typeof value.text !== 'string' || value.text.length > maximumTranscriptLength) return null
  return { type: value.type, streamId, text: value.text }
}

export function parseSpeechAudio(value: unknown): SpeechAudioMessage | null {
  if (!isPlainObject(value)) return null
  if (value.type === 'end') return { type: 'end' }
  if (value.type !== 'audio' || !(value.samples instanceof Float32Array)) return null
  if (value.samples.length === 0 || value.samples.length > maximumAudioBlock) return null
  return { type: 'audio', samples: value.samples }
}
