import { isRecord, isStringArray } from '../input-guards'
import { redactSecretPatterns } from '../redaction-patterns'
import { readSafeUtf8FileSync } from '../safe-local-data'
import { CHAT_FILE_CHANGE_SCAN_LIMITS, type ChatApprovalFileItem } from '../ui-bridge/core/chat-contract'

export type ApprovalPreview = Pick<ChatApprovalFileItem, 'previewDiff' | 'previewDiffTruncated'>

const { maxDiffPreviewBytes, maxDiffPreviewLines } = CHAT_FILE_CHANGE_SCAN_LIMITS
const context = 3

function lines(text: string): string[] {
  const all = text.replace(/\r\n?/g, '\n').split('\n')
  if (all[all.length - 1] === '') all.pop()
  return all
}

function marked(text: string, mark: '+' | '-'): string[] {
  return lines(text).map(line => mark + line)
}

// Only the span between the first and the last difference. It may show more
// than the smallest possible change, but never less than the real one.
function replacement(before: string, after: string): string[] {
  const old = lines(before)
  const next = lines(after)
  let start = 0
  while (start < old.length && start < next.length && old[start] === next[start]) start++
  let same = 0
  while (same < old.length - start && same < next.length - start
    && old[old.length - 1 - same] === next[next.length - 1 - same]) same++
  return [
    ...old.slice(Math.max(0, start - context), start).map(line => ' ' + line),
    ...old.slice(start, old.length - same).map(line => '-' + line),
    ...next.slice(start, next.length - same).map(line => '+' + line),
    ...old.slice(old.length - same, old.length - same + context).map(line => ' ' + line),
  ]
}

function current(target: string): string | null {
  try {
    return readSafeUtf8FileSync(target, '申请修改的文件', maxDiffPreviewBytes)
  } catch {
    // Too large, not text, or no longer there: the list of files still counts.
    return null
  }
}

// Read only a verified project file, under the same bound as other previews.
// Zero denotes insertion at the beginning. Never guess an index from an ID.
function notebookCell(target: string, id: string | undefined) {
  const text = current(target)
  // The bounded UTF-8 reader uses a replacement character for undecodable bytes.
  // A lossy read cannot establish which original text the customer would remove.
  if (text === null || text.includes('\ufffd')) return null
  let notebook: unknown
  try {
    notebook = JSON.parse(text)
  } catch {
    return null
  }
  if (!isRecord(notebook) || !Array.isArray(notebook.cells)) return null
  const ids = new Set<string>()
  let selected: { position: number; source: string } | null = null
  for (const [index, cell] of notebook.cells.entries()) {
    if (!isRecord(cell) || typeof cell.id !== 'string' || !cell.id.trim() || ids.has(cell.id)) return null
    ids.add(cell.id)
    const source = cell.source
    if (typeof source !== 'string' && !isStringArray(source)) return null
    if (cell.id === id) selected = { position: index + 1, source: typeof source === 'string' ? source : source.join('') }
  }
  return id === undefined ? { position: 0, source: '' } : selected
}

function safePreviewText(text: string): string {
  return redactSecretPatterns(text).replace(/[\0-\x08\x0b-\x1f\x7f-\x9f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g, '\ufffd')
}

/** One budget for the whole card, so that a patch of many files stays readable. */
export function createApprovalPreviews() {
  let bytes: number = maxDiffPreviewBytes
  let left: number = maxDiffPreviewLines

  function publish(all: string[], incomplete = false): ApprovalPreview | null {
    // What cannot be seen on screen must not pass for something harmless.
    const safe = safePreviewText(all.join('\n')).split('\n')
    const shown: string[] = []
    for (const line of safe) {
      const size = Buffer.byteLength(line) + 1
      if (left < 1 || size > bytes) break
      shown.push(line)
      bytes -= size
      left--
    }
    if (!all.length) return null
    const truncated = incomplete || shown.length < safe.length
    return { previewDiff: shown.join('\n').replaceAll('[REDACTED]', '（已隐藏）'), ...(truncated ? { previewDiffTruncated: true } : {}) }
  }

  function write(content: string, target: string): ApprovalPreview | null {
    const before = current(target)
    return before === null ? publish(marked(content, '+')) : publish(replacement(before, content))
  }

  return {
    /** Codex gives the full contents of an added or deleted file, and a diff for any other. */
    patch(type: unknown, diff: unknown, target: string): ApprovalPreview | null {
      if (typeof diff !== 'string') return null
      if (type === 'add') return write(diff, target)
      return publish(type === 'delete' ? marked(diff, '-') : lines(diff))
    },
    notebook(target: string, id: string | undefined, source: string, mode: 'insert' | 'replace' | 'delete') {
      const cell = notebookCell(target, id)
      if (!cell) return null
      if (mode === 'insert') {
        const purpose = cell.position ? `在第 ${cell.position} 格后插入一格` : '在笔记本开头插入一格'
        const where = cell.position ? [' ' + purpose] : []
        return { purpose, preview: publish([...where, ...marked(source, '+')]) }
      }
      // Never send outputs, metadata or neighbouring cells to the renderer.
      // Redact before shortening either line, so a long first line cannot hide the second.
      const title = `${mode === 'delete' ? '删除' : '替换'}第 ${cell.position} 格`
      const old = lines(cell.source)
      const excerpt = safePreviewText(old.slice(0, 2).join('\n')).replaceAll('[REDACTED]', '（已隐藏）').split('\n')
      const summary = excerpt.map(line => line.length > 80 ? line.slice(0, 80) + '…' : line.trim() || '（空行）')
      const purpose = `${title}「${summary.join(' ⏎ ')}」`
      const added = mode === 'replace' ? marked(source, '+') : []
      return { purpose, preview: publish([' ' + title, ...excerpt.map(line => '-' + line), ...added], old.length > 2) }
    },
    edit(args: Record<string, unknown>, writes: boolean, target: string): ApprovalPreview | null {
      const { content, old_string: before, new_string: after } = args
      if (writes) return typeof content === 'string' ? write(content, target) : null
      if (typeof before !== 'string' || typeof after !== 'string') return null
      if (args.replace_all !== true) return publish(replacement(before, after))
      // One place would look harmless while the same words change all over the file.
      const whole = current(target)?.replace(/\r\n?/g, '\n')
      const old = before.replace(/\r\n?/g, '\n')
      if (!old || !whole?.includes(old)) return publish(replacement(before, after), true)
      return publish(replacement(whole, whole.replaceAll(old, () => after)))
    },
  }
}
