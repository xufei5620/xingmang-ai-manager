/** 一次听写最多留这么多字。单次有时长上限，正常说话离它很远，只拦识别器失控。 */
export const maximumTranscriptLength = 20_000

// 中文、日文的字和全角标点前后不加空格，英文单词之间要加。
const unspacedCharacter = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\u3000-\u303f\uff00-\uffef]/u
const closingPunctuation = /[,.;:!?%)\]}”’…]/u
const openingPunctuation = /[([{“‘]/u
const punctuationOrSpace = /[\p{P}\s]/u

/** 识别器吐出来的字先收拾干净：它的内部标记、控制字符都不能进客户的输入框。 */
export function cleanRecognizedText(text: string): string {
  return text
    .replace(/<\|[^|>]{0,40}\|>/g, '')
    .replace(/[\p{Cc}\p{Cf}]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

/** 把两段识别出来的字接成一段。 */
export function joinSpokenText(before: string, next: string): string {
  if (!before || !next) return before || next
  const last = Array.from(before.slice(-2)).at(-1) ?? ''
  const first = Array.from(next.slice(0, 2))[0] ?? ''
  const together = unspacedCharacter.test(last) || unspacedCharacter.test(first)
    || closingPunctuation.test(first) || openingPunctuation.test(last)
  return `${before}${together ? '' : ' '}${next}`
}

/**
 * `whole` 里接在 `before` 后面的字，对不上就是空的。比的时候不看标点：同一段声音多听几个字再识别，
 * 句号会变成逗号，或者挪到别处。前半句自己以标点结尾时，这个标点就是停在这里的那一个，不用再写一遍；
 * 没带标点的，后面的是小数点、负号、百分号，要留着。
 */
export function textAfter(whole: string, before: string): string {
  const characters = Array.from(whole)
  let index = 0
  function skipPunctuation(): void {
    while (index < characters.length && punctuationOrSpace.test(characters[index])) index += 1
  }
  for (const character of before) {
    if (punctuationOrSpace.test(character)) continue
    skipPunctuation()
    if (characters[index] !== character) return ''
    index += 1
  }
  if (punctuationOrSpace.test(before.slice(-1))) skipPunctuation()
  return characters.slice(index).join('').trimStart()
}

export function limitTranscript(text: string): string {
  if (text.length <= maximumTranscriptLength) return text
  // 不从一个字的中间截断（补充平面的汉字占两个编码单元）。
  return text.slice(0, maximumTranscriptLength).replace(/[\uD800-\uDBFF]$/, '')
}
