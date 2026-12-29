import { randomBytes } from 'node:crypto'

const maximumBlockLength = 64 * 1024
export const maximumResultLength = 12_000
export const stepMarkPattern = /\[XM步骤 (\d)\](?:[ \t]*\n)?/g

/** 每一轮一个，只用一次。读回答时靠它认出是不是这一轮写的。 */
export function createBlockId(): string {
  return randomBytes(6).toString('hex')
}

export function openingMark(blockId: string): string {
  return `[[XM-${blockId}`
}

export function closingMark(blockId: string): string {
  return `XM-${blockId}]]`
}

export function describeBlockFormat(blockId: string, example: string): string {
  return [
    '在回答的最后写一段，格式如下。首尾两行照抄，中间是一个 JSON 对象；整个回答里只写一次，也不要解释它：',
    openingMark(blockId),
    example,
    closingMark(blockId),
  ].join('\n')
}

/**
 * Reads the one block this round was asked for. A block carrying another round's id, a second
 * copy of the marks (an answer that quotes the instructions, or a file that planted them) or
 * anything that is not a plain object all read as "nothing": the caller then asks the customer
 * instead of guessing which copy was meant.
 */
export function readAnswerBlock(answer: string, blockId: string): Readonly<Record<string, unknown>> | null {
  const opening = openingMark(blockId)
  const closing = closingMark(blockId)
  const start = answer.indexOf(opening)
  const end = answer.indexOf(closing)
  if (start < 0 || end < start) return null
  if (answer.indexOf(blockId, start + opening.length) !== end + closing.indexOf(blockId)) return null
  if (answer.indexOf(blockId) !== start + opening.indexOf(blockId) || answer.indexOf(blockId, end + closing.length) >= 0) return null
  let body = answer.slice(start + opening.length, end).trim()
  if (body.length > maximumBlockLength) return null
  const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/.exec(body)
  if (fenced) body = fenced[1]
  try {
    const value: unknown = JSON.parse(body)
    return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : null
  } catch {
    return null
  }
}

/** 段落以外的那些话。 */
export function stripAnswerBlock(answer: string, blockId: string): string {
  const start = answer.indexOf(openingMark(blockId))
  if (start < 0) return answer.trim()
  const closing = closingMark(blockId)
  const end = answer.indexOf(closing, start)
  return `${answer.slice(0, start)}${end < 0 ? '' : answer.slice(end + closing.length)}`.trim()
}

/** 两条消息之间补一个换行；同一条消息里的片段绝不补字。 */
function joinMessages(first: string, next: string): string {
  if (!first || !next || /[\r\n]$/.test(first) || /^[\r\n]/.test(next)) return first + next
  return first + '\n' + next
}

/**
 * 聊天结束事件只带最后一条消息。分工另存此前连续交来的文字，不拼工具之前的进度，
 * 也不把最后一条的流式副本再拼一次。这里保留开头，和续做用的末尾 24,000 字分开。
 */
export function createResultStream() {
  const limit = 2 * maximumResultLength
  let previous = ''
  let current = ''
  let id: string | undefined
  return {
    append(messageId: string, delta: string, afterTool = false) {
      if (afterTool) {
        previous = ''
        current = ''
      } else if (messageId !== id) {
        previous = joinMessages(previous, current).slice(0, limit)
        current = ''
      }
      id = messageId
      current += delta.slice(0, limit - current.length)
    },
    beforeLast() {
      return previous
    },
  }
}

/** 只留本轮的回答正文。末尾的约定段即使没写完或写了两遍，也不能转交给下一家。 */
export function readResultText(answer: string, blockId: string, previous = ''): string {
  const messages = joinMessages(previous, answer)
  const end = messages.indexOf(openingMark(blockId))
  const body = end < 0 ? answer : messages.slice(0, end)
  const start = /^[ \t]*\[XM正文\][ \t]*$/m.exec(body)
  const text = (start ? body.slice(start.index + start[0].length) : body)
    .replace(/\r\n?|\u2028|\u2029/g, '\n')
    .replace(/(?![\n\t])[\p{Cc}\p{Bidi_Control}]/gu, '')
    .replace(stepMarkPattern, '')
    .replace(/^(?:[ \t]*\n)+/, '')
    .trimEnd()
  if (text.length <= maximumResultLength) return text
  const notice = '\n\n（正文过长，已截断）'
  const limit = maximumResultLength - notice.length
  const cut = /[\uD800-\uDBFF]/.test(text[limit - 1]) ? limit - 1 : limit
  return text.slice(0, cut) + notice
}

/** AI 写的字要上屏、要写进下一轮：去掉控制字符和改变文字方向的字符，压成一行，限长。 */
export function cleanLine(value: unknown, maximumLength: number): string {
  if (typeof value !== 'string') return ''
  const line = value.replace(/[\p{Cc}\p{Cf}\u2028\u2029]+/gu, ' ').replace(/\s+/g, ' ').trim()
  const characters = [...line]
  return characters.length > maximumLength ? `${characters.slice(0, maximumLength - 1).join('')}…` : line
}

export function cleanLines(value: unknown, maximumCount: number, maximumLength: number): string[] {
  if (!Array.isArray(value)) return []
  return value.slice(0, maximumCount).map((item) => cleanLine(item, maximumLength)).filter(Boolean)
}
