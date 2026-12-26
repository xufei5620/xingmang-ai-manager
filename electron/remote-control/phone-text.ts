import { redactRemoteText, remoteDisplayPath } from '../codex-remote-text'

export interface PhoneTextOptions {
  /** 一定要遮住的原值，例如渠道自己的密钥。 */
  readonly secrets: readonly string[]
  readonly homeDirectory: string
  readonly platform: NodeJS.Platform
}

const windowsPath = /(?<![A-Za-z0-9])(?:[A-Za-z]:|\\\\[^\\/\s:*?"<>|]+)\\(?:[^\\/:*?"<>|\r\n]+\\)*([^\\/:*?"<>|\s，。；、：！？（）【】《》“”‘’()[\]{}`',;]*)/g
const windowsSlashPath = /(?<![A-Za-z0-9])[A-Za-z]:\/(?!\/)(?:[^\\/:*?"<>|\s]+\/)*([^\\/:*?"<>|\s，。；、：！？（）【】《》“”‘’()[\]{}`',;]*)/g
const posixPath = /(?<![\w/:.~])\/(?:Users|home|root|private|tmp|var|opt|etc|usr|mnt|media|Volumes|Applications|Library)\/(?:[^/\s:*?"<>|]+\/)*([^/\s:*?"<>|，。；、：！？（）【】《》“”‘’()[\]{}`',;]*)/g
const homePath = /(?<![\w/~])~[\\/](?:[^\\/\s:*?"<>|]+[\\/])*([^\\/\s:*?"<>|，。；、：！？（）【】《》“”‘’()[\]{}`',;]*)/g

/**
 * 发到手机的字里只留文件名，不留它在电脑上的完整位置：平台服务器和别人看到手机屏幕，
 * 都不该知道这台电脑里有哪些文件夹。Windows 那种写法在 Mac 上也换，回答里可能提到别的电脑。
 */
export function hideFullPaths(text: string): string {
  let result = text
  for (const pattern of [windowsPath, windowsSlashPath, posixPath, homePath]) {
    result = result.replace(pattern, (_match, name: string) => name || '某个文件夹')
  }
  return result
}

/** 回答、进度、报错：密钥遮住，完整位置换成文件名。 */
export function toPhoneText(text: string, options: PhoneTextOptions): string {
  return hideFullPaths(redactRemoteText(text, options))
}

/**
 * 要客户点头的命令得原文显示，不能替他改短；只有主文件夹写成 ~，意思不变。
 * 里面有要遮住的东西就回 null：遮了就不是原文，不能在手机上批。
 */
export function toApprovalText(text: string, options: PhoneTextOptions): string | null {
  const shown = remoteDisplayPath(text, options.homeDirectory, options.platform)
  return redactRemoteText(text, options) === shown ? shown : null
}

// 看不见、会把字倒过来排、把后面的字挤出屏幕的，都能让客户看到的跟真正要做的不一样。
const deceptiveCharacters = /\r(?!\n)|[\u0000-\u0008\u000b-\u000c\u000e-\u001f\u007f-\u009f\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180e\u200b-\u200f\u2028-\u202e\u2060-\u206f\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff0-\ufffb]|[\u{e0000}-\u{e0fff}]/u
const pushedOutOfSight = /(?:\r?\n[^\S\r\n]*){4,}|[^\S\r\n]{40,}/

export function looksDeceptive(text: string): boolean {
  return deceptiveCharacters.test(text) || pushedOutOfSight.test(text)
}

const link = /\b(?:https?:\/\/|www\.)[^\s，。；、）】》”’]+/gi

/** 余额不够那句是站点写的，可能带着充值网址：聊天里不放付款链接，请客户回电脑上充。 */
export function withoutLinks(text: string): string {
  return text.replace(link, '').replace(/[ \t]{2,}/g, ' ').trim()
}
