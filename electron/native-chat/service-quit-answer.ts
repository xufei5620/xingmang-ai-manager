import path from 'node:path'
import { isRecord } from '../input-guards'
import { redactSecretPatterns } from '../redaction-patterns'
import {
  assertSafeDataFile, ensureSafeDataDirectory, findReparseComponent, readSafeUtf8File, removeSafeDataFile, writeAtomicSafeUtf8File,
} from '../safe-local-data'
import type { ChatMessageRecord } from '../ui-bridge/core/chat-contract'
import type { UiAccountLease } from '../ui-bridge/core/common'
import { validId } from './service-scope'

// Never put an answer in the bounded index: a long reply could prevent the
// final receipt from being committed. Keep only already displayed prose.
export interface QuitAnswer {
  turnId: string
  /** Only for an acknowledged send. The full receipt can age out before the answer does. */
  requestFingerprint?: string
  nativeTurnDigest?: string
  question: string
  startedAt: string
  endedAt: string
  text: string
}

const label = '未写完的回答'
// One full stream lane even with JSON control character escaping, plus metadata.
const maximumBytes = 25 * 1024 * 1024
const maximumAnswers = 20

function parseAnswer(value: unknown): QuitAnswer[] {
  if (!isRecord(value)) return []
  const { turnId, question, startedAt, endedAt, text, requestFingerprint, nativeTurnDigest } = value
  if (!validId(turnId) || typeof question !== 'string' || !/^[a-f0-9]{64}$/.test(question)
    || (requestFingerprint !== undefined && (typeof requestFingerprint !== 'string' || !/^[a-f0-9]{12}$/.test(requestFingerprint)))
    || (nativeTurnDigest !== undefined && (typeof nativeTurnDigest !== 'string' || !/^[a-f0-9]{64}$/.test(nativeTurnDigest)))
    || typeof startedAt !== 'string' || typeof endedAt !== 'string'
    || !Number.isFinite(Date.parse(startedAt)) || !Number.isFinite(Date.parse(endedAt))
    || typeof text !== 'string' || !text.trim()) return []
  return [{ turnId, question, startedAt, endedAt, text: redactSecretPatterns(text), requestFingerprint, nativeTurnDigest }]
}

export function createQuitAnswers(directory: (lease: UiAccountLease) => string) {
  function locate(lease: UiAccountLease, id: string): string {
    if (!validId(id) || id.endsWith('.')) throw new Error('对话编号无效')
    const file = path.join(directory(lease), 'quit-answers', id + '.json')
    if (findReparseComponent(file)) throw new Error('无法安全读取未写完的回答')
    return file
  }

  async function read(lease: UiAccountLease, id: string): Promise<QuitAnswer[]> {
    const content = await readSafeUtf8File(locate(lease, id), label, maximumBytes)
    if (!content) return []
    let data: unknown
    try { data = JSON.parse(content) } catch { return [] }
    if (!isRecord(data) || data.version !== 1 || !Array.isArray(data.answers)) return []
    return data.answers.slice(-maximumAnswers).flatMap(parseAnswer)
  }

  return {
    read: (lease: UiAccountLease, id: string) => read(lease, id).catch(() => []),
    async save(lease: UiAccountLease, id: string, answer: QuitAnswer) {
      const previous = await read(lease, id)
      const answers: QuitAnswer[] = []
      let remaining = maximumBytes - 64
      for (const entry of [answer, ...previous.reverse()]) {
        if (answers.length === maximumAnswers) break
        if (entry !== answer && entry.turnId === answer.turnId) continue
        remaining -= Buffer.byteLength(JSON.stringify(entry)) + 1
        if (remaining < 0) break
        answers.push(entry)
      }
      if (!answers.length) throw new Error('未写完的回答过长')
      const file = locate(lease, id)
      ensureSafeDataDirectory(path.dirname(file), label)
      await writeAtomicSafeUtf8File(file, JSON.stringify({ version: 1, answers: answers.reverse() }), label)
    },
    async remove(lease: UiAccountLease, ids: readonly string[]) {
      for (const id of ids) {
        const file = locate(lease, id)
        if (assertSafeDataFile(file, label)) await removeSafeDataFile(file, label)
      }
    },
  }
}

export type QuitAnswers = ReturnType<typeof createQuitAnswers>

/** Only fill a proven gap. Never replace a longer answer or rewrite steps from the tool. */
export function restoreQuitText(messages: ChatMessageRecord[], turnId: string, answer: QuitAnswer): void {
  // The history can preserve multiple non-contiguous paragraphs separated
  // by actions. Verify all of them in order before filling any one gap.
  const { text } = answer
  const parts: { index: number; content: string }[] = []
  let cursor = 0
  let end = -1
  for (const [index, message] of messages.entries()) {
    if (message.turnId !== turnId) continue
    end = index
    if (message.role !== 'assistant' || message.activity) continue
    const offset = text.indexOf(message.content, cursor)
    if (offset === -1) return
    const next = offset + message.content.length
    parts.push({ index, content: text.slice(cursor, next) })
    cursor = next
  }
  if (end === -1) return
  const stopped = { status: 'stopped', stopReason: 'user-stopped', hasProgress: true, requestSent: true } as const
  const last = parts.at(-1)
  if (!last) {
    const tail = messages[end]
    const beforeEnd = tail.role === 'system' && (tail.failure || tail.stopReason)
    messages.splice(beforeEnd ? end : end + 1, 0, {
      turnId, messageId: answer.turnId + '-quit', createdAt: answer.endedAt, content: text, role: 'assistant', ...stopped,
    })
    return
  }
  last.content += text.slice(cursor)
  for (const { index, content } of parts) {
    const message = messages[index]
    if (message.content === content) continue
    messages[index] = { ...message, content, ...(index === end && message.status === 'completed' && stopped) }
  }
}
