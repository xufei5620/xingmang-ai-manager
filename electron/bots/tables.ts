/** 认出表头以后的一张表。行号从 1 数，跟表格软件左边写的一样，出错时好找。 */
export interface DataTable {
  readonly name: string
  readonly columns: readonly string[]
  readonly rows: readonly { readonly line: number; readonly cells: readonly string[] }[]
}

export type CalcOperation = 'sum' | 'count' | 'average' | 'max' | 'min'
export type ConditionOperator = 'is' | 'not' | 'contains' | 'excludes' | 'gt' | 'gte' | 'lt' | 'lte'

export interface Condition {
  readonly column: string
  readonly operator: ConditionOperator
  readonly value: string
}

export interface Calculation {
  /** 从 1 数的表号。几张表列名一样时一起算。 */
  readonly tables: readonly number[]
  readonly operation: CalcOperation
  readonly column: string | null
  readonly where: readonly Condition[]
  readonly format: 'money' | 'number'
}

export class TableError extends Error {}

/** 表格软件存的和分隔的文字表用同一套上限。 */
export const tableLimits = { rows: 50_000, columns: 200, sheets: 100, cells: 1_000_000, cellLength: 40_000, titleLength: 400 } as const

/** 超过上限。话接在文件名后面给客户看，例如“‘a.csv’超过 5 万行，请拆开”。 */
export class TableLimitError extends Error {
  constructor(limit: 'rows' | 'columns' | 'sheets' | 'cells' | 'cellLength') {
    super({ rows: '超过 5 万行，请拆开', columns: '超过 200 列，请删减', sheets: '超过 100 个工作表，请拆开', cells: '内容太多，请拆开', cellLength: '有一格超过 4 万字，请删减' }[limit])
  }
}

/** 第一行里出现最多的那个。引号里的是内容，不算。 */
function findSeparator(text: string): string {
  const counts = new Map([[',', 0], ['\t', 0], [';', 0]])
  let quoted = false
  for (const character of text) {
    if (character === '"') quoted = !quoted
    else if (character === '\n' && !quoted) break
    else if (!quoted && counts.has(character)) counts.set(character, counts.get(character)! + 1)
  }
  return [...counts].reduce((best, candidate) => candidate[1] > best[1] ? candidate : best)[0]
}

/** 分隔的文字表。引号里的分隔符和换行都算内容。 */
export function parseDelimited(text: string): string[][] {
  const separator = findSeparator(text.slice(0, 10_000))
  const rows: string[][] = []
  let row: string[] = []
  let cell = ''
  let quoted = false
  let cells = 0
  function endCell(): void {
    if (cell.length > tableLimits.cellLength) throw new TableLimitError('cellLength')
    if (row.length >= tableLimits.columns) throw new TableLimitError('columns')
    if ((cells += 1) > tableLimits.cells) throw new TableLimitError('cells')
    row.push(cell.trim())
    cell = ''
  }
  function endRow(): void {
    endCell()
    if (rows.length >= tableLimits.rows) throw new TableLimitError('rows')
    rows.push(row)
    row = []
  }
  for (let index = 0; index < text.length; index += 1) {
    const character = text[index]!
    if (quoted) {
      if (character !== '"') cell += character
      else if (text[index + 1] === '"') {
        cell += '"'
        index += 1
      } else quoted = false
    } else if (character === '"' && cell === '') quoted = true
    else if (character === separator) endCell()
    else if (character === '\n') endRow()
    else if (character !== '\r') cell += character
  }
  if (cell !== '' || row.length > 0) endRow()
  return rows
}

function normalizeCell(cell: string): string {
  const date = /^(\d{4})[-/.年](\d{1,2})[-/.月](\d{1,2})日?(?:\s+(\d{1,2}:\d{2})(?::\d{2})?)?$/.exec(cell)
  if (!date) return cell
  const day = `${date[1]}-${date[2]!.padStart(2, '0')}-${date[3]!.padStart(2, '0')}`
  return date[4] ? `${day} ${date[4].padStart(5, '0')}` : day
}

/** 表头前面常有一两行标题，所以取前十行里填得最满的那几行中最靠上的一行。合计行不算数据。 */
export function buildTable(name: string, source: readonly (readonly string[])[]): DataTable | null {
  const filled = source.map((row) => row.filter((cell) => cell !== '').length)
  const widest = Math.max(0, ...filled.slice(0, 10))
  const header = filled.findIndex((count, index) => index < 10 && count >= Math.max(1, widest * 0.6))
  if (header < 0) return null
  const seen = new Map<string, number>()
  const width = Math.max(...source.slice(header, header + 200).map((row) => row.length))
  const columns = Array.from({ length: width }, (_, index) => {
    const title = (source[header]![index] ?? '').replace(/\s+/g, ' ').trim().slice(0, tableLimits.titleLength) || `第 ${index + 1} 列`
    const count = (seen.get(title) ?? 0) + 1
    seen.set(title, count)
    return count === 1 ? title : `${title}（${count}）`
  })
  // 短的行会补齐到一样宽，所以按补齐以后的量。
  const blank = filled.slice(header + 1).filter((count) => count === 0).length
  if ((source.length - header - 1 - blank) * width > tableLimits.cells) throw new TableLimitError('cells')
  const rows = source.slice(header + 1).flatMap((cells, index) => {
    const first = cells.find((cell) => cell !== '')
    if (first === undefined || /^(?:合计|总计|小计|共计|累计)[:：]?$/.test(first.replace(/\s/g, ''))) return []
    return [{ line: header + index + 2, cells: columns.map((_, column) => normalizeCell(cells[column] ?? '')) }]
  })
  return { name, columns, rows }
}

const scale = 1_000_000n

/** 用整数算钱，免得 0.1+0.2 这种误差。认不出来的返回 null。 */
export function parseAmount(cell: string): bigint | null {
  let text = cell.normalize('NFKC').replace(/[\s,]/g, '').replace(/^(?:RMB|CNY)/i, '').replace(/^([-+]?)[¥$]/, '$1').replace(/^[¥$]/, '')
  const negative = /^\((.+)\)$/.exec(text)
  if (negative) text = `-${negative[1]!.replace(/^[¥$]/, '')}`
  text = text.replace(/(?:元|件|个|只|张|份|次)$/, '')
  const number = /^([-+]?)(\d{1,15})(?:\.(\d{1,15}))?$/.exec(text)
  if (!number) return null
  const fraction = (number[3] ?? '').slice(0, 6).padEnd(6, '0')
  const value = BigInt(number[2]!) * scale + BigInt(fraction)
  return number[1] === '-' ? -value : value
}

function divideRounded(value: bigint, divisor: bigint): bigint {
  const half = divisor / 2n
  return value < 0n ? -((-value + half) / divisor) : (value + half) / divisor
}

export function formatAmount(value: bigint, format: Calculation['format']): string {
  const cents = divideRounded(value, scale / 100n)
  const absolute = cents < 0n ? -cents : cents
  const whole = (absolute / 100n).toString().replace(/\B(?=(\d{3})+$)/g, ',')
  const rest = (absolute % 100n).toString().padStart(2, '0')
  const text = `${whole}${rest === '00' ? '' : `.${format === 'money' ? rest : rest.replace(/0$/, '')}`}`
  return `${cents < 0n ? '-' : ''}${format === 'money' ? '¥' : ''}${text}`
}

export function toNumber(value: bigint): number {
  return Number(divideRounded(value, scale / 100n)) / 100
}

function findColumn(table: DataTable, column: string): number {
  const index = table.columns.indexOf(column)
  if (index < 0) throw new TableError(`“${table.name}”中没有“${column}”这一列`)
  return index
}

function matches(cell: string, { operator, value }: Condition): boolean {
  switch (operator) {
    case 'is': return cell === normalizeCell(value) || (cell.slice(0, 10) === normalizeCell(value) && /^\d{4}-\d{2}-\d{2} /.test(cell))
    case 'not': return !matches(cell, { column: '', operator: 'is', value })
    case 'contains': return cell.includes(value)
    case 'excludes': return !cell.includes(value)
    default: {
      const left = parseAmount(cell)
      const right = parseAmount(value)
      const order = left !== null && right !== null
        ? left < right ? -1 : left > right ? 1 : 0
        : cell === '' ? null : /^\d{4}-/.test(cell) && /^\d{4}-/.test(normalizeCell(value)) ? cell.slice(0, normalizeCell(value).length).localeCompare(normalizeCell(value)) : null
      if (order === null) return false
      return operator === 'gt' ? order > 0 : operator === 'gte' ? order >= 0 : operator === 'lt' ? order < 0 : order <= 0
    }
  }
}

interface SelectedRow {
  readonly table: DataTable
  readonly line: number
  readonly cells: readonly string[]
}

export function selectRows(tables: readonly DataTable[], numbers: readonly number[], where: readonly Condition[]): readonly SelectedRow[] {
  return numbers.flatMap((number) => {
    const table = tables[number - 1]
    if (!table) throw new TableError('AI 选的表不存在')
    const conditions = where.map((condition) => ({ condition, column: findColumn(table, condition.column) }))
    return table.rows.filter(({ cells }) => conditions.every(({ condition, column }) => matches(cells[column]!, condition))).map((row) => ({ table, ...row }))
  })
}

function compute(rows: readonly SelectedRow[], { operation, column }: Calculation): bigint {
  if (operation === 'count' || column === null) return BigInt(rows.length) * scale
  const values = rows.flatMap(({ table, line, cells }) => {
    const cell = cells[findColumn(table, column)]!
    if (cell === '' || cell === '-') return []
    const value = parseAmount(cell)
    if (value === null) throw new TableError(`“${table.name}”第 ${line} 行的“${column}”不是数字`)
    return [value]
  })
  if (values.length === 0) return 0n
  switch (operation) {
    case 'sum': return values.reduce((total, value) => total + value, 0n)
    case 'average': return divideRounded(values.reduce((total, value) => total + value, 0n), BigInt(values.length))
    case 'max': return values.reduce((best, value) => value > best ? value : best)
    case 'min': return values.reduce((best, value) => value < best ? value : best)
  }
}

export function calculate(tables: readonly DataTable[], calculation: Calculation): bigint {
  // 列名写错时，哪怕一行都没选中也要说出来，不能当成 0。
  for (const number of calculation.tables) if (tables[number - 1] && calculation.column !== null) findColumn(tables[number - 1]!, calculation.column)
  return compute(selectRows(tables, calculation.tables, calculation.where), calculation)
}

/** 按某一列分组各算一遍，从大到小。放不下的并进“其他”，总数对得上。 */
export function calculateGroups(tables: readonly DataTable[], calculation: Calculation, by: string, maximum: number): readonly { readonly label: string; readonly value: bigint }[] {
  const groups = new Map<string, SelectedRow[]>()
  for (const row of selectRows(tables, calculation.tables, calculation.where)) {
    const label = row.cells[findColumn(row.table, by)] || '未填写'
    const rows = groups.get(label)
    if (rows) rows.push(row)
    else groups.set(label, [row])
  }
  const sorted = [...groups].map(([label, rows]) => ({ label, rows, value: compute(rows, calculation) })).sort((first, second) => first.value < second.value ? 1 : first.value > second.value ? -1 : 0)
  if (sorted.length <= maximum) return sorted.map(({ label, value }) => ({ label, value }))
  const kept = sorted.slice(0, maximum - 1)
  return [...kept.map(({ label, value }) => ({ label, value })), { label: '其他', value: compute(sorted.slice(maximum - 1).flatMap(({ rows }) => rows), calculation) }]
}
