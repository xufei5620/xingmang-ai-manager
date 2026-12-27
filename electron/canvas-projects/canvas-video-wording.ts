import { matchRelayQuotaFailureMessage } from '../relay-quota-failure'
import { customerReason, outputMessages } from './canvas-turns'

const accountChanged = '登录账号变了，请重新生成。'
const frameTooLarge = '首帧或尾帧的图片太大了，请换一张小一点的再生成。'
const modelGone = '这个模型现在用不了，请换一个再试。'
const notAccepted = '这一段没有被接受，请换一下时长、比例或首尾帧再生成。'

/** 服务端拒绝以后的话。ai-video-service.ts 跟老画布共用，那几句是照老画布的页面写的，这里认出来再换。 */
const refusals: readonly (readonly [RegExp, (...parts: string[]) => string])[] = [
  [/^MiniMax 视频渠道协议配置错误/, () => '这个模型现在生成不了视频，请换一个模型，或联系客服。'],
  [/^视频参考素材超过接口大小限制/, () => frameTooLarge],
  [/^视频参数或参考素材不合法：(.+)$/s, (_all, detail) => plain(`这一段没有被接受：${detail}`, notAccepted)],
  [/^视频参数或参考素材不合法/, () => notAccepted],
  [/^视频并发已满或资源正在冷却(?:，请等待 (\d+) 秒)?/, (_all, seconds) => `现在生成视频的人太多，请${seconds ? `等 ${seconds} 秒` : '稍后'}再试。`],
]

/** 还没发出去就停下的话。 */
const unsent: readonly (readonly [RegExp, string])[] = [
  [/^当前分组「.*」不提供模型|^当前账号不可使用分组|^当前模型不是可用的视频模型|^AI聊天分组格式错误/, modelGone],
  [/^登录账号已变化|^账号已切换/, accountChanged],
  [/^AI聊天分组密钥在初始化期间发生变更/, '密钥刚刚换过，请重新生成。'],
  [/^未能查询该聊天密钥的当前额度/, '没有查到密钥还剩多少额度，请稍后再试。'],
  [/^MiniMax (?:单个参考图片超过接口大小限制|参考素材合计超过)/, frameTooLarge],
]

/** 夹着英文代号的，像 upstream_error、ref2va、minimax-h3-base，客户看不懂；Wi-Fi、MP4、MiniMax 照常。 */
const codeWord = /[A-Za-z]\w*_\w|[A-Za-z][\w-]*\d[\w-]*[A-Za-z]|[A-Za-z]+-[\w-]*\d|\[/

function plain(message: string, fallback: string): string {
  const text = message.replace(/\s*[（(]request id:[^)）]*[)）]/gi, '')
  return codeWord.test(text) ? fallback : customerReason(text, fallback)
}

/**
 * 只换给客户看的字。余额不足、没通过审核、扣没扣费都要先拿原话判断，判断完了才来这里。
 * 额度那几句别的地方要按原话认，一个字都不换。
 */
export function describeVideoRefusal(message: string, fallback: string = outputMessages.failed): string {
  if (matchRelayQuotaFailureMessage(message)) return message
  for (const [pattern, say] of refusals) {
    const found = pattern.exec(message)
    if (found) return say(...found)
  }
  return plain(message, fallback)
}

export function describeUnsentVideo(message: string): string {
  if (matchRelayQuotaFailureMessage(message)) return message
  return unsent.find(([pattern]) => pattern.test(message))?.[1] ?? plain(message, outputMessages.neverSent)
}
