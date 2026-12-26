import type { ChatErrorCode } from '../ui-bridge/core/chat-contract'
import type { UiPlatformId } from '../ui-bridge/core/common'
import { uiErr } from '../ui-bridge/core/common'
import type { SpeechModelFailure } from './model-store'
import type { RecognizerFailure } from './recognizer-process'
import type { RecorderFailure } from './recorder-protocol'

/** 听写里给客户看的话都在这里。不出现英文错误原文、路径和技术词；原因记在运行日志里。 */

export const speechNotices = {
  needsDownload: '第一次用要先下载语音包。识别在这台电脑上做，录音不会传出去。',
  downloading: '正在下载语音包。',
  downloadCancelled: '下载已取消，下次接着下。',
  noPermission: '没有麦克风权限，在系统设置里打开后再试。',
  ready: '可以开始说话。',
  listening: '正在听。',
  unplugged: '麦克风断开了，已停止听写。',
  tooLong: '单次最多说 5 分钟，已自动停下。',
  silent: '30 秒没听到说话，已自动停下。',
  neverHeard: '没听到声音，看看麦克风是不是关了静音，或者换一个麦克风。',
  hidden: '星芒收起来了，听写已停下。',
  modelDamaged: '语音包损坏，请重新下载。',
} as const

export const speechErrors = {
  notOpen: uiErr<ChatErrorCode>('VOICE_INPUT_UNAVAILABLE', '语音输入还没开放。'),
  signedOut: uiErr<ChatErrorCode>('UNAUTHENTICATED', '请先登录。', { actionHint: 'sign-in' }),
  accountSwitched: uiErr<ChatErrorCode>('ACCOUNT_SWITCHED', '账号已切换，请再试一次。', { retryable: true, actionHint: 'retry' }),
  invalidInput: uiErr<ChatErrorCode>('INVALID_INPUT', '语音输入没有启动，请再试一次。'),
  notDownloaded: uiErr<ChatErrorCode>('VOICE_MODEL_NOT_DOWNLOADED', '还没下载语音包，先下载再说话。'),
  modelDamaged: uiErr<ChatErrorCode>('VOICE_MODEL_NOT_DOWNLOADED', speechNotices.modelDamaged),
  downloading: uiErr<ChatErrorCode>('VOICE_MODEL_DOWNLOADING', '语音包还在下载，下完再说话。'),
  noPermission: uiErr<ChatErrorCode>('MICROPHONE_PERMISSION_DENIED', speechNotices.noPermission),
  alreadyListening: uiErr<ChatErrorCode>('VOICE_ALREADY_LISTENING', '已经在听了。'),
  notListening: uiErr<ChatErrorCode>('VOICE_NOT_LISTENING', '现在没有在听写。'),
  settingsNotOpened: uiErr<ChatErrorCode>('VOICE_INPUT_UNAVAILABLE', '系统设置没有打开，请自己到系统设置的隐私里允许星芒使用麦克风。'),
}

export function unavailable(message: string) {
  return uiErr<ChatErrorCode>('VOICE_INPUT_UNAVAILABLE', message, { retryable: true, actionHint: 'retry' })
}

export function describeRecorderFailure(reason: RecorderFailure): string {
  switch (reason) {
    case 'permission': return speechNotices.noPermission
    case 'no-device': return '没找到麦克风，插上麦克风或耳机后再试。'
    case 'busy': return '麦克风打不开，可能被别的软件占着，关掉它再试。'
    case 'unavailable': return '麦克风没打开，请再试一次。'
  }
}

/** heard：前面已经出过字，字留在输入框里。 */
export function describeRecognizerFailure(reason: RecognizerFailure, heard: boolean): string {
  if (reason === 'model-damaged') return speechNotices.modelDamaged
  if (reason === 'engine') return '语音识别没启动，重启星芒再试。'
  return heard ? '识别中断了，前面的字已留在输入框里。' : '识别中断了，请再说一次。'
}

export function describeModelFailure(reason: SpeechModelFailure): string {
  switch (reason) {
    case 'cancelled': return speechNotices.downloadCancelled
    case 'network': return '网络断了，语音包没下完，下次接着下。'
    case 'denied': return '账号没有余额，或者余额暂时读不到，语音包没有下载。'
    case 'missing': return '语音包暂时下载不了，请稍后再试。'
    case 'disk': return '磁盘满了，语音包没下完，清理后接着下。'
    case 'damaged': return '下载的语音包不完整，请重新下载。'
    case 'storage': return '语音包存不进这台电脑，请重启电脑后再试。'
  }
}

export function describeSettingsOpened(platform: UiPlatformId): string {
  return platform === 'linux'
    ? '请到系统设置的声音里，看看麦克风有没有打开。'
    : '已打开系统设置，允许星芒使用麦克风后再试。'
}
