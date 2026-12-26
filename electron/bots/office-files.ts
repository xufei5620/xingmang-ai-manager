import zlib from 'node:zlib'
import { readSkillArchiveEntries, readSkillArchiveEntryData } from '../skill-archive'
import { readAttribute, readMarkup } from './markup'
import { TableLimitError, tableLimits } from './tables'

/** 一张表原样读出来的格子，空格子是空字符串。 */
export interface Sheet {
  readonly name: string
  readonly rows: readonly (readonly string[])[]
}

/** 表格软件自己只许写到 255 个字。 */
const maximumFormatLength = 255

class OfficeFileError extends Error {}
/** 有公式没带结果，客户自己打开保存一次就好，要单独说清楚。 */
export class FormulaResultMissingError extends OfficeFileError {}

function openPackage(data: Buffer): (name: string) => string | null {
  const entries = new Map(readSkillArchiveEntries(data).filter(({ directory }) => !directory).map((entry) => [entry.path.toLowerCase(), entry]))
  return (name) => {
    const entry = entries.get(name.toLowerCase())
    return entry ? readSkillArchiveEntryData(data, entry, data.length).toString('utf8') : null
  }
}

function resolveTarget(base: string, target: string): string {
  if (target.startsWith('/')) return target.slice(1)
  const parts = base.split('/').slice(0, -1)
  for (const part of target.split('/')) {
    if (part === '..') parts.pop()
    else if (part !== '.') parts.push(part)
  }
  return parts.join('/')
}

function readSharedStrings(xml: string | null): string[] {
  const strings: string[] = []
  let current = ''
  let inText = false
  let inPhonetic = false
  for (const token of readMarkup(xml ?? '')) {
    if (token.type === 'open' && token.name === 'si') {
      current = ''
      if (token.closed) strings.push('')
    } else if (token.type === 'open' && token.name === 't') inText = !token.closed
    else if (token.type === 'open' && token.name === 'rph') inPhonetic = !token.closed
    else if (token.type === 'close' && token.name === 't') inText = false
    else if (token.type === 'close' && token.name === 'rph') inPhonetic = false
    else if (token.type === 'close' && token.name === 'si') strings.push(current)
    else if (token.type === 'text' && inText && !inPhonetic) current += token.text
  }
  return strings
}

type DateKind = 'date' | 'time' | null

function classifyFormat(id: number, code: string | undefined): DateKind {
  if (code === undefined) return (id >= 14 && id <= 17) || id === 22 || (id >= 27 && id <= 31) || (id >= 50 && id <= 58) ? 'date' : (id >= 18 && id <= 21) || (id >= 45 && id <= 47) ? 'time' : null
  const plain = code.slice(0, maximumFormatLength).replace(/"[^"]*"|\\.|\[[^\]]*\]/g, '')
  if (/[yd]/i.test(plain)) return 'date'
  return /[hs]/i.test(plain) ? 'time' : /m/i.test(plain) ? 'date' : null
}

/** 日期在表格里存的是天数，只有看格式才知道它是日期。 */
function readDateStyles(xml: string | null): DateKind[] {
  const codes = new Map<number, string>()
  const styles: DateKind[] = []
  let inCells = false
  for (const token of readMarkup(xml ?? '')) {
    if (token.type === 'close') {
      if (token.name === 'cellxfs') inCells = false
    } else if (token.type === 'open') {
      if (token.name === 'numfmt') codes.set(Number(readAttribute(token.attributes, 'numfmtid')), readAttribute(token.attributes, 'formatcode') ?? '')
      else if (token.name === 'cellxfs') inCells = !token.closed
      else if (token.name === 'xf' && inCells) {
        const id = Number(readAttribute(token.attributes, 'numfmtid') ?? 0)
        styles.push(classifyFormat(id, codes.get(id)))
      }
    }
  }
  return styles
}

function formatSerial(value: number, kind: 'date' | 'time', from1904: boolean): string {
  const moment = new Date(Math.round((value - (from1904 ? 24_107 : 25_569)) * 86_400) * 1000)
  if (Number.isNaN(moment.getTime())) return String(value)
  const iso = moment.toISOString()
  if (kind === 'time' && value < 1) return iso.slice(11, 16)
  return value % 1 === 0 ? iso.slice(0, 10) : `${iso.slice(0, 10)} ${iso.slice(11, 16)}`
}

/** “BC12” 是第 54 列、第 11 行，都从 0 数。 */
function readReference(reference: string): { column: number; row: number } | null {
  const match = /^\$?([A-Z]{1,3})\$?(\d{1,7})$/.exec(reference)
  if (!match) return null
  let column = 0
  for (const letter of match[1]!) column = column * 26 + letter.charCodeAt(0) - 64
  return { column: column - 1, row: Number(match[2]) - 1 }
}

function readSheet(name: string, xml: string, strings: readonly string[], styles: readonly DateKind[], from1904: boolean): Sheet {
  const rows: string[][] = []
  const merges: string[] = []
  let cells = 0
  let rowIndex = -1
  let columnIndex = -1
  let kind = ''
  let style = 0
  let value = ''
  let formula = false
  let hasValue = false
  let reading = false
  function store(): void {
    // 有些软件导出的公式不带结果。当成空格子，合计会悄悄少算。
    // 有的软件连空的结果也写上，只有写明是文字的才真是算出来为空。
    if (formula && (!hasValue || (value === '' && kind !== 'str'))) throw new FormulaResultMissingError('公式没有保存结果')
    if (value === '') return
    if (rowIndex >= tableLimits.rows) throw new TableLimitError('rows')
    if (columnIndex >= tableLimits.columns) throw new TableLimitError('columns')
    // 前面空着的格子也要占地方，一起算。
    cells += Math.max(1, columnIndex + 1 - (rows[rowIndex]?.length ?? 0))
    if (cells > tableLimits.cells) throw new TableLimitError('cells')
    let text = value
    if (kind === 's') text = strings[Number(value)] ?? ''
    else if (kind === 'b') text = value === '1' ? '是' : '否'
    else if (kind === '' || kind === 'n') {
      const number = Number(value)
      const date = styles[style] ?? null
      // 表格里存的 0.1+0.2 是 0.30000000000000004，表格软件自己也只显示 15 位。
      if (Number.isFinite(number)) text = date ? formatSerial(number, date, from1904) : String(Number(number.toPrecision(15)))
    }
    if (text.length > tableLimits.cellLength) throw new TableLimitError('cellLength')
    while (rows.length <= rowIndex) rows.push([])
    const row = rows[rowIndex]!
    while (row.length < columnIndex) row.push('')
    row[columnIndex] = text.trim()
  }
  for (const token of readMarkup(xml)) {
    if (token.type === 'open') {
      if (token.name === 'row') {
        rowIndex = Number(readAttribute(token.attributes, 'r') ?? rowIndex + 2) - 1
        columnIndex = -1
      } else if (token.name === 'c') {
        const place = readReference(readAttribute(token.attributes, 'r') ?? '')
        columnIndex = place?.column ?? columnIndex + 1
        if (place) rowIndex = place.row
        kind = readAttribute(token.attributes, 't') ?? ''
        style = Number(readAttribute(token.attributes, 's') ?? 0)
        value = ''
        formula = false
        hasValue = false
      } else if (token.name === 'f') formula = true
      else if (token.name === 'v' || token.name === 't') {
        reading = !token.closed
        hasValue = true
      }
      else if (token.name === 'mergecell') merges.push(readAttribute(token.attributes, 'ref') ?? '')
    } else if (token.type === 'close') {
      if (token.name === 'v' || token.name === 't') reading = false
      else if (token.name === 'c') store()
    } else if (reading) value += token.text
  }
  let merged = 0
  for (const merge of merges) {
    merged += fillMerge(rows, merge)
    if (merged > tableLimits.cells) throw new TableLimitError('cells')
  }
  return { name, rows }
}

/** 竖着合并的“分类”这类文字，每一行都算有。数字不补，补了会重复算。返回看过多少行。 */
function fillMerge(rows: string[][], merge: string): number {
  const [first = '', last = ''] = merge.split(':')
  const start = readReference(first)
  const end = readReference(last)
  if (!start || !end || start.column !== end.column || start.column >= tableLimits.columns) return 0
  const text = rows[start.row]?.[start.column] ?? ''
  if (text === '' || /^[\d.,¥￥%()\-\s]+$/.test(text)) return 0
  for (let index = start.row + 1; index <= end.row && index < rows.length; index += 1) {
    const row = rows[index]!
    if (row.length === 0) continue
    while (row.length <= start.column) row.push('')
    row[start.column] = text
  }
  return Math.max(0, Math.min(end.row, rows.length) - start.row)
}

/** 只取格子里存着的值：不算公式、不跑宏、不读外部链接。 */
export function readWorkbook(data: Buffer): readonly Sheet[] {
  const read = openPackage(data)
  const workbook = read('xl/workbook.xml')
  const relations = new Map<string, string>()
  for (const token of readMarkup(read('xl/_rels/workbook.xml.rels') ?? '')) {
    if (token.type === 'open' && token.name === 'relationship' && readAttribute(token.attributes, 'targetmode')?.toLowerCase() !== 'external') {
      relations.set(readAttribute(token.attributes, 'id') ?? '', resolveTarget('xl/workbook.xml', readAttribute(token.attributes, 'target') ?? ''))
    }
  }
  if (workbook === null) throw new OfficeFileError('不是表格')
  const strings = readSharedStrings(read('xl/sharedStrings.xml'))
  const styles = readDateStyles(read('xl/styles.xml'))
  const sheets: Sheet[] = []
  let from1904 = false
  for (const token of readMarkup(workbook)) {
    if (token.type !== 'open') continue
    if (token.name === 'workbookpr') from1904 = ['1', 'true'].includes(readAttribute(token.attributes, 'date1904') ?? '')
    if (token.name !== 'sheet') continue
    // 客户自己藏起来的表不读。
    if ((readAttribute(token.attributes, 'state') ?? 'visible') !== 'visible') continue
    // 只读前面几张的话，合计会悄悄少算。
    if (sheets.length >= tableLimits.sheets) throw new TableLimitError('sheets')
    const xml = read(relations.get(readAttribute(token.attributes, 'r:id') ?? '') ?? '')
    if (xml !== null) sheets.push(readSheet(readAttribute(token.attributes, 'name') ?? '', xml, strings, styles, from1904))
  }
  return sheets
}

export function readWordText(data: Buffer): string {
  const xml = openPackage(data)('word/document.xml')
  if (xml === null) throw new OfficeFileError('不是 Word 文档')
  let text = ''
  let reading = false
  for (const token of readMarkup(xml)) {
    if (token.type === 'text') {
      if (reading) text += token.text
    } else if (token.name === 't') reading = token.type === 'open' && !token.closed
    else if (token.type === 'open' && token.name === 'tab') text += '\t'
    else if (token.type === 'open' && token.name === 'br') text += '\n'
    else if (token.type === 'close' && token.name === 'p') text += '\n'
  }
  return text.replace(/\n{3,}/g, '\n\n').trim()
}

function escapeXml(text: string): string {
  return text.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/g, '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
}

export function buildZip(files: Readonly<Record<string, string>>): Buffer {
  const parts: Buffer[] = []
  const directory: Buffer[] = []
  let offset = 0
  for (const [name, content] of Object.entries(files)) {
    const nameBytes = Buffer.from(name)
    const data = Buffer.from(content)
    const packed = zlib.deflateRawSync(data)
    const header = Buffer.alloc(30)
    header.writeUInt32LE(0x04034b50, 0)
    header.writeUInt16LE(20, 4)
    header.writeUInt16LE(0x0800, 6)
    header.writeUInt16LE(8, 8)
    header.writeUInt32LE(0x00210000, 10)
    header.writeUInt32LE(zlib.crc32(data), 14)
    header.writeUInt32LE(packed.length, 18)
    header.writeUInt32LE(data.length, 22)
    header.writeUInt16LE(nameBytes.length, 26)
    const entry = Buffer.alloc(46)
    entry.writeUInt32LE(0x02014b50, 0)
    entry.writeUInt16LE(20, 4)
    header.copy(entry, 6, 4, 30)
    entry.writeUInt32LE(offset, 42)
    parts.push(header, nameBytes, packed)
    directory.push(entry, nameBytes)
    offset += header.length + nameBytes.length + packed.length
  }
  const listing = Buffer.concat(directory)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0)
  end.writeUInt16LE(Object.keys(files).length, 8)
  end.writeUInt16LE(Object.keys(files).length, 10)
  end.writeUInt32LE(listing.length, 12)
  end.writeUInt32LE(offset, 16)
  return Buffer.concat([...parts, listing, end])
}

const xmlHeader = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n'
const officeNamespace = 'http://schemas.openxmlformats.org'

/** 格子一律当文字或数字写，以 = 开头的也只是文字，不会被当成公式。 */
export function buildWorkbook(sheetName: string, rows: readonly (readonly (string | number)[])[]): Buffer {
  const body = rows.map((row) => `<row>${row.map((cell) => typeof cell === 'number'
    ? `<c><v>${cell}</v></c>`
    : `<c t="inlineStr"><is><t xml:space="preserve">${escapeXml(cell)}</t></is></c>`).join('')}</row>`).join('')
  const name = escapeXml(sheetName.replace(/[\\/?*[\]:']/g, ' ').trim().slice(0, 31) || '结果')
  return buildZip({
    '[Content_Types].xml': `${xmlHeader}<Types xmlns="${officeNamespace}/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>`,
    '_rels/.rels': `${xmlHeader}<Relationships xmlns="${officeNamespace}/package/2006/relationships"><Relationship Id="rId1" Type="${officeNamespace}/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>`,
    'xl/workbook.xml': `${xmlHeader}<workbook xmlns="${officeNamespace}/spreadsheetml/2006/main" xmlns:r="${officeNamespace}/officeDocument/2006/relationships"><sheets><sheet name="${name}" sheetId="1" r:id="rId1"/></sheets></workbook>`,
    'xl/_rels/workbook.xml.rels': `${xmlHeader}<Relationships xmlns="${officeNamespace}/package/2006/relationships"><Relationship Id="rId1" Type="${officeNamespace}/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>`,
    'xl/worksheets/sheet1.xml': `${xmlHeader}<worksheet xmlns="${officeNamespace}/spreadsheetml/2006/main"><sheetData>${body}</sheetData></worksheet>`,
  })
}
