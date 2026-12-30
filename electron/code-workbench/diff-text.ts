import { CODE_WORKBENCH_LIMITS as limits, type CodeWorkbenchDiffLine } from '../ui-bridge/core/code-workbench-contract'

export interface FileDiff {
  readonly added: number
  readonly removed: number
  readonly lines: readonly CodeWorkbenchDiffLine[]
  readonly truncated: boolean
  readonly binary: boolean
}

export interface DiffEntry {
  readonly name: string
  readonly kind: 'added' | 'modified' | 'deleted'
}

/** 一行几万个字的压缩文件会把界面拖住，看改动用不着那么长。 */
const maxLineLength = 1_000
const hunkHeader = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/

function clip(text: string): string {
  const line = text.endsWith('\r') ? text.slice(0, -1) : text
  return line.length > maxLineLength ? `${line.slice(0, maxLineLength)}…` : line
}

/** 一个文件的那一段。行数照实数，超过上限的只是不给内容。 */
export function parseFileDiff(section: string): FileDiff {
  const lines: CodeWorkbenchDiffLine[] = []
  let added = 0
  let removed = 0
  let binary = false
  let before = 0
  let after = 0
  let inHunk = false
  let hunkStart = false
  function push(kind: CodeWorkbenchDiffLine['kind'], number: number, text: string): void {
    if (lines.length < limits.maxLinesPerFile) lines.push({ kind, number, text: clip(text), ...(hunkStart ? { hunkStart: true as const } : {}) })
    hunkStart = false
  }
  let total = 0
  for (const line of section.split('\n')) {
    const header = hunkHeader.exec(line)
    if (header) {
      before = Number(header[1])
      after = Number(header[2])
      hunkStart = total > 0
      inHunk = true
      continue
    }
    // 文件换成了链接（或反过来）是先删后加两段，第二段开头的 --- 和 +++ 不是内容。
    if (line.startsWith('diff --git ')) inHunk = false
    if (!inHunk) {
      if (line.startsWith('Binary files ')) binary = true
      continue
    }
    const mark = line[0]
    if (mark === '+') {
      added += 1
      push('added', after, line.slice(1))
      after += 1
    } else if (mark === '-') {
      removed += 1
      push('removed', before, line.slice(1))
      before += 1
    } else if (mark === ' ') {
      push('context', after, line.slice(1))
      before += 1
      after += 1
    } else {
      // 「文件末尾没有换行」那一句，和最后多出来的空行。
      continue
    }
    total += 1
  }
  return { added, removed, lines, binary, truncated: total > lines.length }
}

const kinds: Readonly<Record<string, DiffEntry['kind']>> = { A: 'added', D: 'deleted', M: 'modified', T: 'modified' }
const escapes: Readonly<Record<string, string>> = { a: '\x07', b: '\b', t: '\t', n: '\n', v: '\v', f: '\f', r: '\r', '"': '"', '\\': '\\' }

/** 名字里有引号、反斜杠、制表符时，Git 会加上引号并转义；中文不转。 */
export function unquoteName(name: string): string {
  if (!name.startsWith('"') || !name.endsWith('"') || name.length < 2) return name
  return name.slice(1, -1).replace(/\\(?:([0-7]{3})|(.))/g, (_, octal?: string, letter?: string) => (
    octal === undefined ? escapes[letter ?? ''] ?? '' : String.fromCharCode(Number.parseInt(octal, 8))
  ))
}

/**
 * `git diff --patch-with-raw` 的输出：前面一行一个的清单，空一行，后面是普通的补丁。文件名只从清单里拿。
 * 段数跟清单对不上时 section 是 null：宁可不给内容，不把一个文件的改动算到另一个头上。
 */
export function splitPatch(output: string): ReadonlyArray<DiffEntry & { readonly section: string | null }> {
  const entries: Array<DiffEntry & { readonly count: number }> = []
  let position = 0
  while (output[position] === ':') {
    const lineEnd = output.indexOf('\n', position)
    const line = output.slice(position, lineEnd < 0 ? undefined : lineEnd)
    const [head, ...name] = line.split('\t')
    const status = head.split(' ').at(-1)?.[0] ?? ''
    const kind = kinds[status]
    // 有冲突还没解决的（U）另有一条普通的记录，这一条没有补丁。换了类型的（T）是先删后加两段。
    if (kind) entries.push({ name: unquoteName(name.join('\t')), kind, count: status === 'T' ? 2 : 1 })
    if (lineEnd < 0) break
    position = lineEnd + 1
  }
  const sections = output.slice(position).split(/^(?=diff --git )/m).filter((section) => section.startsWith('diff --git '))
  const complete = sections.length === entries.reduce((total, { count }) => total + count, 0)
  let next = 0
  return entries.map(({ name, kind, count }) => {
    const section = complete ? sections.slice(next, next + count).join('') : null
    next += count
    return { name, kind, section }
  })
}

/** 只要清单时用的 `git diff --raw`。 */
export function parseNames(output: string): readonly DiffEntry[] {
  return splitPatch(output).map(({ name, kind }) => ({ name, kind }))
}

/** 新文件在版本记录里还没有，整份都算加上去的。 */
export function describeNewFile(text: string): FileDiff {
  const body = text.endsWith('\n') ? text.slice(0, -1) : text
  const rows = text === '' ? [] : body.split('\n')
  return {
    added: rows.length, removed: 0, binary: false, truncated: rows.length > limits.maxLinesPerFile,
    lines: rows.slice(0, limits.maxLinesPerFile).map((line, index) => ({ kind: 'added', number: index + 1, text: clip(line) })),
  }
}
