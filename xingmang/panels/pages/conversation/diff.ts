export interface DiffRow {
  kind: 'context' | 'added' | 'removed' | 'gap'
  /** 改完以后的行号；删掉的那行是原来的行号。仅有片段时没有行号。 */
  line: number | null
  text: string
}

const hunkHeader = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/
const fileHeaders = /^--- (?:\/dev\/null|a\/[^\n]+)\n\+\+\+ (?:\/dev\/null|b\/[^\n]+)(?:\n|$)/

function lineNumber(value: number | null): number | null {
  return value !== null && value > 0 && Number.isSafeInteger(value) ? value : null
}

/** 有的工具只给替换前后的片段，不能由片段推断它在文件里的位置。 */
export function parseDiff(diffText: string, isNewFile = false): ReadonlyArray<DiffRow> {
  const rows: DiffRow[] = []
  let oldLine: number | null = null
  let newLine: number | null = isNewFile ? 1 : null
  let insideHunk = false
  // 没有块头时，只去掉开头能认出的那对文件头。“--- ”和“+++ ”也可能正是替换的两行。
  const lines = diffText.replaceAll('\r\n', '\n').replace(fileHeaders, '').split('\n')
  if (lines.at(-1) === '') lines.pop()
  const hasHunks = lines.some((line) => hunkHeader.test(line))
  for (const line of lines) {
    const header = hunkHeader.exec(line)
    if (header) {
      if (rows.length > 0) rows.push({ kind: 'gap', line: null, text: '' })
      oldLine = Number(header[1])
      newLine = Number(header[2])
      insideHunk = true
    } else if (hasHunks && !insideHunk && /^(?:diff |index |--- |\+\+\+ |new file |deleted file |similarity |rename )/.test(line)) {
      continue
    } else if (line.startsWith('\\')) {
      continue
    } else if (line.startsWith('+')) {
      rows.push({ kind: 'added', line: lineNumber(newLine), text: line.slice(1) })
      if (newLine !== null) newLine += 1
    } else if (line.startsWith('-')) {
      rows.push({ kind: 'removed', line: lineNumber(oldLine), text: line.slice(1) })
      if (oldLine !== null) oldLine += 1
    } else {
      rows.push({ kind: 'context', line: lineNumber(newLine), text: line.startsWith(' ') ? line.slice(1) : line })
      if (oldLine !== null) oldLine += 1
      if (newLine !== null) newLine += 1
    }
  }
  return rows
}

export function countDiffLines(diffText: string): { added: number; removed: number; isNewFile: boolean } {
  const rows = parseDiff(diffText)
  return {
    added: rows.filter(({ kind }) => kind === 'added').length,
    removed: rows.filter(({ kind }) => kind === 'removed').length,
    isNewFile: /^--- \/dev\/null$/m.test(diffText.replaceAll('\r\n', '\n')) || /^new file mode /m.test(diffText),
  }
}
