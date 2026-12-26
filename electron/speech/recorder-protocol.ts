/**
 * 主进程和录音窗口之间说的话，走一条随窗口建的专用端口，不占 IPC 通道。
 * 通道名在 recorder-preload.ts 里另写了一份：预加载脚本在沙箱里，不能引本地的运行时模块。
 */
export const recorderChannel = 'xingmang-speech:record'

export type RecorderCommand = { readonly type: 'stop' }

export type RecorderReport =
  | { readonly type: 'started' }
  /** 开麦失败。error 是浏览器给的错误名，不直接给客户看。 */
  | { readonly type: 'failed', readonly error: string }
  /** 录着录着设备没了：拔了耳机，或者在系统设置里关了权限。 */
  | { readonly type: 'lost' }
  /** 麦克风已经放开，最后一块声音也已经发给识别进程。 */
  | { readonly type: 'released' }

export type RecorderFailure = 'permission' | 'no-device' | 'busy' | 'unavailable'

export function parseRecorderReport(value: unknown): RecorderReport | null {
  if (typeof value !== 'object' || value === null) return null
  const { type, error } = value as { type?: unknown, error?: unknown }
  if (type === 'started' || type === 'lost' || type === 'released') return { type }
  if (type === 'failed') return { type, error: typeof error === 'string' ? error.slice(0, 64) : '' }
  return null
}

export function classifyMicrophoneError(name: string): RecorderFailure {
  if (name === 'NotAllowedError' || name === 'SecurityError') return 'permission'
  if (name === 'NotFoundError' || name === 'OverconstrainedError') return 'no-device'
  // 设备在，但打不开：多半是别的软件独占着。
  if (name === 'NotReadableError' || name === 'AbortError') return 'busy'
  return 'unavailable'
}
