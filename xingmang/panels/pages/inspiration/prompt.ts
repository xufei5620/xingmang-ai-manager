export type PromptPart =
  | { kind: 'text'; text: string }
  /** `before`、`after` 是紧贴着的引号和逗号，跟空格子放在一行里，不拆到两行。 */
  | { kind: 'slot'; index: number; value: string; before: string; after: string }

const slotPattern = /(“?)\[([^\]]*)\](”，?|)/g

export function readPrompt(prompt: string): ReadonlyArray<PromptPart> {
  const parts: PromptPart[] = []
  let read = 0
  let index = 0
  for (const match of prompt.matchAll(slotPattern)) {
    // 只有一边的引号不算包住，留在原来的文字里。
    const quoted = match[1] !== '' && match[3] !== ''
    const start = match.index + (quoted ? 0 : match[1].length)
    if (start > read) parts.push({ kind: 'text', text: prompt.slice(read, start) })
    parts.push({ kind: 'slot', index, value: match[2], before: quoted ? match[1] : '', after: quoted ? match[3] : '' })
    index += 1
    read = match.index + match[0].length - (quoted ? 0 : match[3].length)
  }
  if (read < prompt.length) parts.push({ kind: 'text', text: prompt.slice(read) })
  return parts
}

/** 客户清空了的格子用原来的词，不发一句缺了词的话。 */
export function fillPrompt(prompt: string, values: Readonly<Record<number, string>>): string {
  return readPrompt(prompt).map((part) => {
    if (part.kind === 'text') return part.text
    return `${part.before}${values[part.index]?.trim() || part.value}${part.after}`
  }).join('')
}

/** 格子跟着字数变宽。汉字和字母宽度不一样，按界面稿的数估。 */
export function slotWidth(value: string): number {
  return [...value].reduce((width, letter) => width + (/[\x20-\x7e]/.test(letter) ? 10 : 18.5), 0) + 20
}
