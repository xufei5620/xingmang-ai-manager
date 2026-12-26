import path from 'node:path'
import { isRecord } from '../input-guards'
import { redactSecretPatterns } from '../redaction-patterns'
import {
  assertSafeDataFile, ensureSafeDataDirectory, findReparseComponent, readSafeUtf8File, removeSafeDataFile, writeAtomicSafeUtf8File,
} from '../safe-local-data'
import {
  CHAT_QUESTION_RECORD_STATES, type ChatInteractiveResponseInput, type ChatMessageRecord, type ChatQuestionPromptRequest,
  type ChatQuestionRecord, type ChatQuestionRecordItem, type ChatQuestionRecordState,
} from '../ui-bridge/core/chat-contract'
import type { UiAccountLease } from '../ui-bridge/core/common'
import { validId } from './service-scope'

// The tools do not keep what the customer was asked in a form that we could
// read back. Each conversation has a small file of its own: the index has a
// size limit, and losing one of these costs nobody anything but the note.

const label = '对话提问记录'
const maximumBytes = 1024 * 1024
const maximumNotes = 200
const maximumText = 2_000

export interface NativeChatQuestionLog {
  read(lease: UiAccountLease, conversationId: string): Promise<ChatMessageRecord[]>
  append(lease: UiAccountLease, conversationId: string, note: ChatMessageRecord): Promise<void>
  remove(lease: UiAccountLease, conversationIds: readonly string[]): Promise<void>
}

type Answer = Extract<ChatInteractiveResponseInput, { kind: 'question' }>

function short(text: string): string {
  return redactSecretPatterns(text).slice(0, maximumText)
}

/** The answer to a private question is not recorded anywhere, only that there was one. */
export function buildQuestionNote(
  request: ChatQuestionPromptRequest, answer: Answer | null, messageId: string, state?: ChatQuestionRecordState,
): ChatMessageRecord {
  const items = request.questions.map((question): ChatQuestionRecordItem => {
    const selected = answer && Object.hasOwn(answer.answers, question.id) ? answer.answers[question.id] : []
    const text = answer?.freeTextAnswers && Object.hasOwn(answer.freeTextAnswers, question.id) ? answer.freeTextAnswers[question.id].trim() : ''
    const shown = { question: short(question.question), ...(question.header ? { header: short(question.header) } : {}) }
    if (question.secretInput) return { ...shown, selected: [], secretFilled: !!text || selected.length > 0 }
    return { ...shown, selected: selected.map(short), ...(text ? { freeText: short(text) } : {}) }
  })
  const answered = items.some(item => item.selected.length || item.freeText || item.secretFilled)
  return {
    messageId, turnId: request.turnId, role: 'system', content: '', createdAt: request.createdAt, status: 'completed',
    question: { requestId: request.requestId, state: state ?? (answered ? 'answered' : 'unanswered'), items },
  }
}

function string(value: unknown, maximum = 256): value is string {
  return typeof value === 'string' && value.length <= maximum
}

function parseItem(value: unknown): ChatQuestionRecordItem | null {
  if (!isRecord(value) || !string(value.question, maximumText) || !Array.isArray(value.selected) || value.selected.length > 64
    || !value.selected.every(label => string(label, maximumText))) return null
  const { question, header, selected, freeText, secretFilled } = value
  return {
    question, selected: [...selected],
    ...(string(header, maximumText) ? { header } : {}), ...(string(freeText, maximumText) ? { freeText } : {}),
    ...(typeof secretFilled === 'boolean' ? { secretFilled } : {}),
  }
}

function parseNote(value: unknown): ChatMessageRecord | null {
  if (!isRecord(value) || !string(value.messageId) || !string(value.turnId) || !string(value.createdAt, 32)
    || !Number.isFinite(Date.parse(value.createdAt)) || !string(value.requestId) || !Array.isArray(value.items) || value.items.length > 32) return null
  const state = CHAT_QUESTION_RECORD_STATES.find(known => known === value.state)
  const items = value.items.map(parseItem)
  if (!state || !items.every(item => item !== null)) return null
  const question: ChatQuestionRecord = { requestId: value.requestId, state, items }
  return { messageId: value.messageId, turnId: value.turnId, role: 'system', content: '', createdAt: value.createdAt, status: 'completed', question }
}

function parse(content: string | null): ChatMessageRecord[] {
  if (content === null) return []
  try {
    const value: unknown = JSON.parse(content)
    if (!isRecord(value) || value.version !== 1 || !Array.isArray(value.notes)) return []
    return value.notes.slice(-maximumNotes).map(parseNote).filter(note => note !== null)
  } catch {
    return []
  }
}

export function createNativeChatQuestionLog(root: string): NativeChatQuestionLog {
  let queue: Promise<unknown> = Promise.resolve()

  function locate({ siteId, userId }: UiAccountLease, conversationId: string): string {
    if (!validId(conversationId) || /[. ]$/.test(conversationId)) throw new Error('invalid conversation')
    return path.join(root, 'native-chat', 'v1', siteId, 'user-' + userId, 'questions', conversationId + '.json')
  }

  function enqueue<T>(work: () => Promise<T>): Promise<T> {
    const result = queue.then(work)
    queue = result.then(() => undefined, () => undefined)
    return result
  }

  async function load(file: string): Promise<ChatMessageRecord[]> {
    if (findReparseComponent(file)) return []
    return parse(await readSafeUtf8File(file, label, maximumBytes))
  }

  return {
    read: (lease, id) => enqueue(() => load(locate(lease, id))).catch(() => []),
    append: (lease, id, note) => enqueue(async () => {
      const file = locate(lease, id)
      const notes = [...await load(file), note].slice(-maximumNotes)
      if (findReparseComponent(file)) return
      ensureSafeDataDirectory(path.dirname(file), label)
      const saved = notes.map(({ messageId, turnId, createdAt, question }) => ({ messageId, turnId, createdAt, ...question }))
      while (saved.length > 1 && Buffer.byteLength(JSON.stringify(saved)) > maximumBytes - 64) saved.shift()
      await writeAtomicSafeUtf8File(file, JSON.stringify({ version: 1, notes: saved }) + '\n', label)
    }),
    remove: (lease, ids) => enqueue(async () => {
      for (const id of ids) {
        const file = locate(lease, id)
        if (!findReparseComponent(file) && assertSafeDataFile(file, label)) await removeSafeDataFile(file, label)
      }
    }),
  }
}
