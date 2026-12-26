export interface DiffRow {
  kind: 'context' | 'added' | 'removed' | 'gap'
  /** 改完以后的行号；删掉的那行是原来的行号。 */
  line: number | null
  text: string
}

const hunkHeader = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/

/** 把统一格式的改动文字拆成一行一行。没有“@@”的当作从第一行开始。 */
export function parseDiff(diffText: string): ReadonlyArray<DiffRow> {
  const rows: DiffRow[] = []
  let oldLine = 1
  let newLine = 1
  let insideHunk = false
  const lines = diffText.replaceAll('\r\n', '\n').split('\n')
  if (lines.at(-1) === '') lines.pop()
  for (const line of lines) {
    const header = hunkHeader.exec(line)
    if (header) {
      if (rows.length > 0) rows.push({ kind: 'gap', line: null, text: '' })
      oldLine = Number(header[1])
      newLine = Number(header[2])
      insideHunk = true
    } else if (!insideHunk && /^(?:diff |index |--- |\+\+\+ |new file |deleted file |similarity |rename )/.test(line)) {
      continue
    } else if (line.startsWith('\\')) {
      continue
    } else if (line.startsWith('+')) {
      rows.push({ kind: 'added', line: newLine, text: line.slice(1) })
      newLine += 1
    } else if (line.startsWith('-')) {
      rows.push({ kind: 'removed', line: oldLine, text: line.slice(1) })
      oldLine += 1
    } else {
      rows.push({ kind: 'context', line: newLine, text: line.startsWith(' ') ? line.slice(1) : line })
      oldLine += 1
      newLine += 1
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
