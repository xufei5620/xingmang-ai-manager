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

function marked(text: string, mark: '+' | '-' | ' '): string[] {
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

/** One budget for the whole card, so that a patch of many files stays readable. */
export function createApprovalPreviews() {
  let bytes: number = maxDiffPreviewBytes
  let left: number = maxDiffPreviewLines

  function publish(all: string[], incomplete = false): ApprovalPreview | null {
    // What cannot be seen on screen must not pass for something harmless.
    const safe = redactSecretPatterns(all.join('\n'))
      .replace(/[\0-\x08\x0b-\x1f\x7f-\x9f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g, '\ufffd').split('\n')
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
    // The tool gives only the new cell. Never compare it with the entire
    // notebook or present a replacement as a complete, additions-only diff.
    notebook(source: string, mode: 'insert' | 'replace' | 'delete'): ApprovalPreview | null {
      return mode === 'delete' ? null : publish(marked(source, mode === 'insert' ? '+' : ' '))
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
