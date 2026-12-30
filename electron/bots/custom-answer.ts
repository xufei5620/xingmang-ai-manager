import { cleanLine } from './bot-input'
import { BotStepError } from './bot-errors'
import { botLimits } from './bot-schema'
import type { ChatQuestionItem, CompanionResultBlock } from './contract'
import { calculate, calculateGroups, formatAmount, selectRows, TableError, toNumber, type Calculation, type Condition, type DataTable } from './tables'
import { parseJsonAnswer } from './tidy-classify'

export interface CustomResult {
  readonly type: 'done'
  readonly summary: string
  readonly blocks: readonly CompanionResultBlock[]
  readonly fileName: string | null
}

export type CustomAnswer = CustomResult
  | { readonly type: 'ask'; readonly question: ChatQuestionItem }
  | { readonly type: 'cannot'; readonly reason: string }

const step = '生成结果'
const limits = { blocks: 12, text: 2_000, label: 60, columns: 12, rows: 200, exercises: 100, bars: 8, parts: 6, options: 6 } as const

type Fields = Readonly<Record<string, unknown>>

function isRecord(value: unknown): value is Fields {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function unreadable(): BotStepError {
  return new BotStepError('other', step, 'AI 的回复无法识别')
}

function readText(value: unknown, maximum: number): string {
  if (typeof value !== 'string') throw unreadable()
  const text = cleanLine(value)
  if (text === '' || text.length > maximum) throw unreadable()
  return text
}

function readList(value: unknown, maximum: number): readonly unknown[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > maximum) throw unreadable()
  return value
}

const operators = { is: 'is', not: 'not', contains: 'contains', excludes: 'excludes', '>': 'gt', '>=': 'gte', '<': 'lt', '<=': 'lte' } as const

function readWhere(value: unknown): readonly Condition[] {
  if (value === undefined || value === null) return []
  if (!Array.isArray(value) || value.length > 10) throw unreadable()
  return value.map((entry) => {
    if (!isRecord(entry)) throw unreadable()
    const operator = operators[entry.op as keyof typeof operators]
    if (operator === undefined || (typeof entry.value !== 'string' && typeof entry.value !== 'number')) throw unreadable()
    return { column: readText(entry.column, 200), operator, value: cleanLine(String(entry.value)) }
  })
}

function readTables(fields: Fields): readonly number[] {
  const numbers = fields.tables ?? [fields.table]
  if (!Array.isArray(numbers) || numbers.length === 0 || numbers.length > 100 || !numbers.every((number) => Number.isInteger(number) && number >= 1)) throw unreadable()
  return [...new Set(numbers as number[])]
}

function readCalculation(value: unknown): Calculation {
  if (!isRecord(value)) throw unreadable()
  const { op } = value
  if (op !== 'sum' && op !== 'count' && op !== 'average' && op !== 'max' && op !== 'min') throw unreadable()
  return {
    tables: readTables(value), operation: op, where: readWhere(value.where),
    column: op === 'count' ? null : readText(value.column, 200),
    format: value.format === 'money' && op !== 'count' ? 'money' : 'number',
  }
}

/** 这几个词里的数字是名字的一部分，不是算出来的数。 */
function hasOwnNumber(text: string, known: readonly string[]): boolean {
  let rest = text.normalize('NFKC')
  for (const word of known) rest = rest.replaceAll(word.normalize('NFKC'), '')
  rest = rest.replace(/\d{4}-\d{2}-\d{2}|\d+\s*[年月日号]/g, '')
  return /\d/.test(rest)
}

/**
 * 有表格时，结果里的数一律由程序照 AI 写的算法在完整的表上算。AI 只看过前几十行，
 * 它自己写的数不可信，写了就不用那一格。
 */
export function parseCustomAnswer(answer: string, tables: readonly DataTable[]): CustomAnswer {
  const value = parseJsonAnswer(answer)
  if (!isRecord(value)) throw unreadable()
  const known = tables.flatMap(({ name, columns }) => [name, ...columns])

  function compute(calculation: unknown): { text: string; value: number } {
    const parsed = readCalculation(calculation)
    const amount = calculate(tables, parsed)
    return { text: formatAmount(amount, parsed.format), value: toNumber(amount) }
  }

  /** 文字里要用数，写成 {{0}}，对着 numbers 里的第几个。 */
  function fill(text: unknown, numbers: unknown, templateLimit: number, storedLimit: number): string | null {
    const template = readText(text, templateLimit)
    const amounts = numbers === undefined || numbers === null || (Array.isArray(numbers) && numbers.length === 0) ? [] : readList(numbers, 20).map((entry) => compute(entry).text)
    if (tables.length > 0 && hasOwnNumber(template.replace(/\{\{\d+\}\}/g, ''), known)) return null
    const filled = template.replace(/\{\{(\d+)\}\}/g, (_, index: string) => {
      const amount = amounts[Number(index)]
      if (amount === undefined) throw unreadable()
      return amount
    })
    // 合计和千位分隔符可能比占位符长。写存档前就按展开后的长度报错。
    if (filled.length > storedLimit) throw new BotStepError('other', step, `AI 回复中的文字超过 ${storedLimit} 字`)
    return filled
  }

  /** 表格里没有的数，比如练习题的标题，AI 可以直接写。 */
  function readValue(entry: unknown): string {
    if (isRecord(entry)) return compute(entry).text
    if (tables.length > 0) throw unreadable()
    return readText(entry, limits.label)
  }

  function readBlock(block: unknown): CompanionResultBlock | null {
    if (!isRecord(block)) throw unreadable()
    switch (block.type) {
      case 'title': return { type: 'title', title: readText(block.title, limits.label), value: block.value === undefined || block.value === null ? null : readValue(block.value) }
      case 'headline': return {
        type: 'headline', label: readText(block.label, limits.label), value: readValue(block.value),
        parts: block.parts === undefined || (Array.isArray(block.parts) && block.parts.length === 0) ? [] : readList(block.parts, limits.parts).map((part) => {
          if (!isRecord(part)) throw unreadable()
          return { label: readText(part.label, limits.label), value: readValue(part.value) }
        }),
      }
      case 'bars': {
        const calculation = readCalculation(block)
        const items = calculateGroups(tables, calculation, readText(block.by, 200), limits.bars).map(({ label, value: amount }) => ({ label, value: Math.max(0, toNumber(amount)), text: formatAmount(amount, calculation.format) }))
        return items.length === 0 ? null : { type: 'bars', items }
      }
      case 'table': {
        const columns = readList(block.columns, limits.columns).map((column) => readText(column, 200))
        if (block.rows !== undefined) {
          if (tables.length > 0) throw unreadable()
          return { type: 'table', columns, rows: readList(block.rows, limits.rows).map((row) => {
            const cells = readList(row, limits.columns).map((cell) => cell === '' ? '' : readText(typeof cell === 'number' ? String(cell) : cell, 200))
            if (cells.length !== columns.length) throw unreadable()
            return cells
          }) }
        }
        const rows = selectRows(tables, readTables(block), readWhere(block.where))
        if (rows.length === 0) return null
        if (rows.length > limits.rows) throw new BotStepError('other', step, `结果超过 ${limits.rows} 行，请缩小范围`)
        return { type: 'table', columns, rows: rows.map(({ table, cells }) => columns.map((column) => {
          const index = table.columns.indexOf(column)
          if (index < 0) throw new TableError(`“${table.name}”中没有“${column}”这一列`)
          return cells[index]!
        })) }
      }
      case 'exercises': return { type: 'exercises', items: readList(block.items, limits.exercises).map((item) => readText(item, 200)) }
      case 'text': {
        const text = fill(block.text, block.numbers, limits.text, botLimits.resultText)
        return text === null ? null : { type: 'text', text }
      }
      default: throw unreadable()
    }
  }

  try {
    if (value.type === 'cannot') return { type: 'cannot', reason: readText(value.reason, 120) }
    if (value.type === 'ask') {
      const question = readText(value.question, 120)
      // 帮客户填密码的事不做，也不给填的地方。
      if (/密码|口令|密钥|验证码|身份证号|银行卡号|password|api.?key/i.test(question)) throw new BotStepError('other', step, 'AI 要求提供密码一类的内容，已停止')
      const options = readList(value.options, limits.options).map((option, index) => {
        if (!isRecord(option)) throw unreadable()
        const description = option.description === undefined || option.description === null ? null : fill(option.description, option.numbers, 100, botLimits.optionDescription)
        return { label: readText(option.label, 30), ...(description === null ? {} : { description }), ...(index === 0 && option.recommended === true ? { recommended: true as const } : {}) }
      })
      if (options.length < 2 || new Set(options.map(({ label }) => label)).size !== options.length) throw unreadable()
      return { type: 'ask', question: { id: 'question', question, multiSelect: false, allowFreeText: true, options } }
    }
    if (value.type !== 'done') throw unreadable()
    const blocks = readList(value.blocks, limits.blocks).map(readBlock).filter((block) => block !== null)
    if (blocks.length === 0) throw new BotStepError('other', step, '没有得到可用的结果')
    const headline = blocks.find((block) => block.type === 'headline' || block.type === 'title')
    return {
      type: 'done', blocks,
      summary: headline?.type === 'headline' ? headline.value : headline?.type === 'title' ? [headline.title, headline.value].filter(Boolean).join('，') : '已完成',
      fileName: value.file === undefined || value.file === null ? null : readText(value.file, 40),
    }
  } catch (error) {
    if (error instanceof TableError) throw new BotStepError('other', '计算', error.message)
    throw error
  }
}
