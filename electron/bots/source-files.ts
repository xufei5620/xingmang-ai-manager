import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { DirectoryEntryLimitError, readDirectoryEntries } from '../bounded-directory'
import { readBoundedFile } from '../bounded-file'
import { BotStepError } from './bot-errors'
import { COMPANION_LIMITS, type CompanionSourceFile } from './contract'
import { FormulaResultMissingError, readWordText, readWorkbook } from './office-files'
import { buildTable, parseDelimited, tableLimits, TableLimitError, type DataTable } from './tables'
import { isPlainFileName, readHiddenNames, resolveTidyFolder, tidyLimits, type FolderGuardContext } from './tidy-folder'

export const sourceLimits = { fileBytes: 10 * 1024 * 1024, totalBytes: 30 * 1024 * 1024, listed: 200, textLength: 80_000, tableLetters: 5 * 1024 * 1024 } as const

/** 按扩展名分的读法，没写在这里的不读。 */
const readers: Readonly<Record<string, 'table' | 'workbook' | 'word' | 'text'>> = { '.csv': 'table', '.tsv': 'table', '.xlsx': 'workbook', '.docx': 'word', '.txt': 'text', '.md': 'text', '.json': 'text' }

export type SourceContent =
  | { readonly kind: 'tables'; readonly name: string; readonly tables: readonly DataTable[] }
  | { readonly kind: 'text'; readonly name: string; readonly text: string }

/** 编号由名字算出来，同一个文件夹里每次都一样，换了内容还是它。 */
export function sourceFileId(name: string): string {
  return createHash('sha256').update(name).digest('hex').slice(0, 24)
}

function describeUnsupported(extension: string, size: number): string | null {
  if (!(extension in readers)) return extension === '.xls' || extension === '.doc' ? '请先另存为新版格式' : '暂不支持'
  return size > sourceLimits.fileBytes ? '超过 10 MB' : null
}

/** 只看这一层有哪些文件，不打开。勾过的排最前，再是能读的。 */
export async function listSourceFiles(folder: string, context: FolderGuardContext, selected: ReadonlySet<string> = new Set()): Promise<readonly CompanionSourceFile[]> {
  const resolved = resolveTidyFolder(folder, context)
  let entries: fs.Dirent[]
  try {
    entries = await readDirectoryEntries(resolved, tidyLimits.entries, '文件夹')
  } catch (error) {
    if (error instanceof DirectoryEntryLimitError) throw new BotStepError('folder-not-allowed', '读取文件夹', '文件夹里的文件太多，请选择小一些的文件夹')
    throw new BotStepError('folder-unavailable', '读取文件夹', '无法读取这个文件夹')
  }
  const hidden = await readHiddenNames(resolved, context)
  const files = await Promise.all(entries.filter((entry) => entry.isFile() && !hidden.has(entry.name) && isPlainFileName(entry.name) && !entry.name.startsWith('.') && !entry.name.startsWith('~$')).map(async ({ name }): Promise<CompanionSourceFile | null> => {
    const stats = await fs.promises.lstat(path.join(resolved, name)).catch(() => null)
    if (!stats?.isFile() || stats.nlink !== 1) return null
    return { fileId: sourceFileId(name), name, sizeBytes: stats.size, selected: selected.has(name), unsupportedReason: describeUnsupported(path.extname(name).toLowerCase(), stats.size) }
  }))
  return files.filter((file) => file !== null)
    .sort((first, second) => Number(second.selected) - Number(first.selected) || Number(first.unsupportedReason !== null) - Number(second.unsupportedReason !== null) || first.name.localeCompare(second.name, 'zh-CN'))
}

function decodeText(data: Buffer): string {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(data)
  } catch {
    return new TextDecoder('gb18030', { fatal: true }).decode(data)
  }
}

function parseSource(name: string, data: Buffer): SourceContent {
  const tablesOf = (sheets: readonly (DataTable | null)[]) => sheets.filter((table) => table !== null)
  switch (readers[path.extname(name).toLowerCase()]) {
    case 'workbook': {
      const sheets = readWorkbook(data)
      return { kind: 'tables', name, tables: tablesOf(sheets.map((sheet) => buildTable(sheets.length > 1 ? `${name} › ${sheet.name}` : name, sheet.rows))) }
    }
    case 'table': return { kind: 'tables', name, tables: tablesOf([buildTable(name, parseDelimited(decodeText(data)))]) }
    case 'word': return { kind: 'text', name, text: readWordText(data) }
    default: return { kind: 'text', name, text: decodeText(data) }
  }
}

/** 只读客户勾过的那几个。少一个都算没读成，不拿剩下的凑数。 */
export async function readSourceFiles(folder: string, context: FolderGuardContext, names: readonly string[], signal: AbortSignal, onProgress: (count: number) => void): Promise<readonly SourceContent[]> {
  const step = '读取文件'
  const resolved = resolveTidyFolder(folder, context)
  if (names.length > COMPANION_LIMITS.maxSourceFiles) throw new BotStepError('other', step, `一次最多读取 ${COMPANION_LIMITS.maxSourceFiles} 个文件`)
  const contents: SourceContent[] = []
  let total = 0
  let tables = 0
  let cells = 0
  let letters = 0
  for (const name of names) {
    signal.throwIfAborted()
    let data: Buffer
    try {
      data = await readBoundedFile(path.join(resolved, name), sourceLimits.fileBytes, '文件')
    } catch {
      const stats = await fs.promises.lstat(path.join(resolved, name)).catch(() => null)
      throw new BotStepError('other', step, !stats ? `找不到“${name}”` : stats.size > sourceLimits.fileBytes ? `“${name}”超过 10 MB` : `无法读取“${name}”，可能正在使用`)
    }
    total += data.length
    if (total > sourceLimits.totalBytes) throw new BotStepError('other', step, '文件合计超过 30 MB，请减少文件')
    try {
      const content = parseSource(name, data)
      if (content.kind === 'tables') {
        tables += content.tables.length
        for (const { columns, rows } of content.tables) {
          cells += columns.length * rows.length
          for (const row of rows) for (const cell of row.cells) letters += cell.length
        }
      }
      contents.push(content)
    } catch (error) {
      if (error instanceof TableLimitError) throw new BotStepError('other', step, `“${name}”${error.message}`)
      if (error instanceof FormulaResultMissingError) throw new BotStepError('other', step, `“${name}”中有公式没有保存结果，请用表格软件打开并保存后重试`)
      throw new BotStepError('other', step, data.length === 0 ? `“${name}”是空文件，没有内容` : `无法读取“${name}”，文件可能已损坏或设有密码`)
    }
    if (tables > tableLimits.sheets) throw new BotStepError('other', step, '工作表合计超过 100 个，请减少文件')
    if (cells > tableLimits.cells || letters > sourceLimits.tableLetters) throw new BotStepError('other', step, '表格太大，请减少文件')
    onProgress(contents.length)
  }
  return contents
}
