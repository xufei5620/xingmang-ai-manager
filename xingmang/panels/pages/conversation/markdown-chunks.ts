import { findLastIndex } from './find-last'

const fencePattern = /^ {0,3}(`{3,}|~{3,})(.*)\r?$/
const listPattern = /^ {0,3}(?:[-+*]|\d{1,9}[.)])(?:\s|$)/
const labelStartPattern = /^ {0,3}\[(?!\])/

/** 看完这一行以后还开着哪个代码块：没开着是空的，开着就是开头那串反引号或波浪线。 */
function trackFence(fence: string, line: string): string {
  const marker = fencePattern.exec(line)
  if (!marker) return fence
  const [, run = '', rest = ''] = marker
  if (fence === '') return run.startsWith('~') || !rest.includes('`') ? run : ''
  return run.startsWith(fence) && rest.trim() === '' ? '' : fence
}

/**
 * 按空行切成几段，出字时只有最后一段要重新排版，长回答才不会越写越卡。
 * 只在切开也不会变样的地方切：代码块里面、列表中间、缩进的续行都不切；有“引用链接”定义的整篇不切。
 */
export function splitMarkdown(text: string): ReadonlyArray<string> {
  const chunks: string[] = []
  let current: string[] = []
  let fence = ''
  let inLabel = false
  let blank = false
  let hasList = false
  for (const line of text.split('\n')) {
    const insideFence = fence !== ''
    if (!insideFence && line.trim() === '') {
      blank = true
      inLabel = false
      current.push(line)
      continue
    }
    // 引用标签可以跨行，但代码里的 [1]: 只是示例，不影响其他段落。
    inLabel = !insideFence && (inLabel || labelStartPattern.test(line))
    if (inLabel) {
      const end = line.indexOf(']')
      if (end >= 0 && line[end + 1] === ':') return [text]
      inLabel = end < 0
    }
    if (!insideFence && blank) {
      const continues = /^\s/.test(line) || (listPattern.test(line) && hasList)
      if (!continues && current.some((candidate) => candidate.trim() !== '')) {
        chunks.push(current.join('\n'))
        current = []
        hasList = false
      }
    }
    blank = false
    current.push(line)
    if (!insideFence && listPattern.test(line)) hasList = true
    fence = trackFence(fence, line)
  }
  if (current.some((line) => line.trim() !== '')) chunks.push(current.join('\n'))
  return chunks
}

function countCells(row: string): number {
  return row.trim().replace(/^\|/, '').replace(/\|$/, '').split(/(?<!\\)\|/).length
}

/** 还没写完的最后几行先补成完整的样子，不让客户看见光秃秃的反引号和竖线。只补给人看的，不改原文。 */
export function closeUnfinished(text: string): string {
  // 刚换到新的一行、还没写字时，看的仍是上一行：表头写完换行的那一刻不能退回一行竖线。
  const lines = text.replace(/\n$/, '').split('\n')
  const last = lines.at(-1) ?? ''
  // 代码块里的竖线是代码，不补成表格；只有一两个反引号的，多半是结尾那串还没写完，照样先不显示。
  const insideFence = lines.slice(0, -1).reduce(trackFence, '') !== ''
  if ((insideFence ? /^\s*(?:`{1,2}|~{1,2})\s*$/ : /^\s*(?:`{1,2}|~{1,2}|\|)\s*$/).test(last)) return lines.length > 1 ? closeUnfinished(lines.slice(0, -1).join('\n')) : ''
  if (!last.trim().startsWith('|') || insideFence) return text
  const start = findLastIndex(lines, (line) => !line.trim().startsWith('|')) + 1
  const rows = lines.slice(start)
  const [header = ''] = rows
  const divider = `|${' --- |'.repeat(countCells(header))}`
  if (rows.length === 1) return [...lines, divider].join('\n')
  if (rows.length === 2 && /^[\s|:-]+$/.test(last) && countCells(last) <= countCells(header)) {
    const complete = countCells(last) === countCells(header) && last.trim().replace(/^\||\|$/g, '').split('|').every((cell) => /^\s*:?-+:?\s*$/.test(cell))
    return complete ? text : [...lines.slice(0, -1), divider].join('\n')
  }
  return text
}
