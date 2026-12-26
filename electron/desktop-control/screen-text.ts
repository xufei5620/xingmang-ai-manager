import { toSimplifiedChinese } from './traditional-characters'

/**
 * 从别人的窗口里读来的字、AI 说的话，比对之前和给客户看之前都先过这里。
 */

/** 看不见的、改变文字方向的字符。夹在字中间能让“支付”认不出来，也能让客户看到的跟真的不一样。 */
const invisible = /[\p{Cf}\p{Co}\p{Cn}\u034f\u115f\u1160\u17b4\u17b5\u3164\uffa0]/gu
const controlCharacters = /[\p{Cc}\u2028\u2029]/gu

/** 全角转半角、去掉看不见的字符、繁体转简体、转小写，空白并成一个空格。只用来比对，不给人看。 */
export function normalizeScreenText(value: string): string {
  return toSimplifiedChinese(value.normalize('NFKC')).replace(invisible, '').replace(controlCharacters, ' ').replace(/\s+/g, ' ').trim().toLowerCase()
}

/** 按钮上常把两个字的词隔开写成“确 定”，比对中文词时去掉所有空白。 */
export function compactScreenText(value: string): string {
  return normalizeScreenText(value).replace(/\s/g, '')
}

/** 给客户看的一整段：保留换行，看不见的字符画成方框，客户才知道那里有东西。 */
export function displayFullText(value: string): string {
  return value.replace(/\u200d/g, '').replace(invisible, '□').replace(/[^\P{Cc}\n]|[\u2028\u2029]/gu, ' ')
}

/** 给客户看的一小段：一行、没有看不见的字符、太长就截。 */
export function displayScreenText(value: string, maximum: number): string {
  const clean = value.replace(invisible, '').replace(controlCharacters, ' ').replace(/\s+/g, ' ').trim()
  const characters = [...clean]
  return characters.length <= maximum ? clean : `${characters.slice(0, maximum - 1).join('')}…`
}
