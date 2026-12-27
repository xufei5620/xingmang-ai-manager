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

/** 操作条说话用的引号和分隔的点，连同看着跟它们一样的。换上去的也是一个字号宽。 */
const barMarks: ReadonlyArray<readonly [marks: RegExp, instead: string]> = [
  [/(?<=[a-z])\u2019(?=[a-z])/gi, "'"],
  [/[\u201c\u201e\u201f\u301d]/g, '「'], [/[\u201d\u301e\u301f]/g, '」'],
  [/[\u2018\u201a\u201b]/g, '『'], [/\u2019/g, '』'],
  [/[\u00b7\u2022\u2027\u2219\u22c5\u30fb\uff65]/g, '-'],
]

/** 从窗口里读来的字，给客户看之前先过这里：“”‘’和“·”是操作条自己说话用的，别人的字不能用，客户才分得清哪些是谁说的。 */
export function replaceBarMarks(value: string): string {
  return barMarks.reduce((text, [marks, instead]) => text.replace(marks, instead), value)
}

/** 汉字、字母、常用标点：最宽一个字号。控制符不算在内，显示以前都换成了空格，自己画出来有多宽说不准。 */
const plainWidth = /[\u0020-\u007e\u00a0-\u017f\u2010-\u2027\u3000-\u3029\u3030-\u30ff\u3400-\u9fff\uac00-\ud7a3\uff01-\uffe6]/u
/** 箭头、对勾、单位、表情：最宽两个字号。 */
const doubleWidth = /[\u2030-\u205e\u2100-\u27bf\u3200-\u33ff\p{Extended_Pictographic}]/u

/**
 * 这段字最宽能占几个字号。一个一个都按最宽的算，算得下就一定看得全；没量过的文字当作放不下。
 * 这几段范围在 operation-bar.browser.test.ts 里一个字一个字真量过。
 */
export function measureScreenText(value: string): number {
  return [...value].reduce((sum, character) => sum + (plainWidth.test(character) ? 1 : doubleWidth.test(character) ? 2 : Infinity), 0)
}

/** 从窗口里读来的一小段，给客户看。 */
export function displayWindowText(value: string, maximum: number): string {
  return displayScreenText(replaceBarMarks(value), maximum)
}

/** 给客户看的一小段：一行、没有看不见的字符、太长就截。 */
export function displayScreenText(value: string, maximum: number): string {
  const clean = value.replace(invisible, '').replace(controlCharacters, ' ').replace(/\s+/g, ' ').trim()
  const characters = [...clean]
  return characters.length <= maximum ? clean : `${characters.slice(0, maximum - 1).join('')}…`
}
