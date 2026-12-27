import type { ChatConversationDetail, ChatDomainEvent, ChatMessageRecord, ChatQuestionItem, ChatQuestionPromptRequest, ChatQuestionRecord } from '../../../core/chat-contract'
import { buildRecordEntries, type QuestionRecordEntry, type QuestionResponse } from './question-draft'

/** 问过客户的每一次提问，和它的下场。这次打开以后问的由打开对话的那一层记着，选项都还在；更早的从对话记录里读，见 mergeQuestionRecords。 */
export interface QuestionLogEntry {
  requestId: string
  turnId: string
  questions: ReadonlyArray<ChatQuestionItem>
  /** 排在哪条消息后面。没有就排在这一轮最前面。 */
  afterMessageId?: string
  result:
    | { kind: 'answered' | 'skipped'; entries: ReadonlyArray<QuestionRecordEntry> }
    /** 没等到回答这一轮就停了。 */
    | { kind: 'unanswered'; byCustomer: boolean }
  /** 已经补答过，不再给“补充回答”“回答并继续”。 */
  settled?: boolean
}

function lastMessageId({ messages }: ChatConversationDetail, turnId: string): string | undefined {
  return messages.filter((message) => message.turnId === turnId && !message.question).at(-1)?.messageId
}

function append(log: ReadonlyArray<QuestionLogEntry>, entry: QuestionLogEntry): ReadonlyArray<QuestionLogEntry> {
  return [...log.filter(({ requestId }) => requestId !== entry.requestId), entry]
}

/** 主程序收下了回答时用。 */
export function logQuestionResponse(log: ReadonlyArray<QuestionLogEntry>, detail: ChatConversationDetail, { requestId, turnId, questions }: ChatQuestionPromptRequest, response: QuestionResponse): ReadonlyArray<QuestionLogEntry> {
  return append(log, { requestId, turnId, questions, afterMessageId: lastMessageId(detail, turnId), result: { kind: response.unanswered ? 'skipped' : 'answered', entries: buildRecordEntries(questions, response) } })
}

/** 每条事件都过一遍，`detail` 是改之前的那一份：这一轮停的时候还有提问没答，就记下来。 */
export function logQuestionEvent(log: ReadonlyArray<QuestionLogEntry>, detail: ChatConversationDetail, event: ChatDomainEvent): ReadonlyArray<QuestionLogEntry> {
  if (event.type !== 'turn-stopped' && event.type !== 'turn-failed') return log
  const request = detail.pendingRequest
  if (request?.kind !== 'question' || request.turnId !== event.turnId || event.conversationId !== detail.conversationId) return log
  const byCustomer = event.type === 'turn-stopped' && event.reason === 'user-stopped'
  return append(log, { requestId: request.requestId, turnId: request.turnId, questions: request.questions, afterMessageId: lastMessageId(detail, request.turnId), result: { kind: 'unanswered', byCustomer } })
}

export function settleQuestion(log: ReadonlyArray<QuestionLogEntry>, requestId: string): ReadonlyArray<QuestionLogEntry> {
  return log.map((entry) => entry.requestId === requestId ? { ...entry, settled: true } : entry)
}

function readRecord({ requestId, state, items }: ChatQuestionRecord, turnId: string, afterMessageId: string | undefined, settled: boolean): QuestionLogEntry {
  return {
    requestId,
    turnId,
    // 记录里没有当时的选项，补答时只能自己写。
    questions: items.map(({ question, header, secretFilled }, index) => ({ id: String(index), question, header, options: [], multiSelect: false, allowFreeText: true, ...(secretFilled === undefined ? {} : { secretInput: true }) })),
    ...(afterMessageId === undefined ? {} : { afterMessageId }),
    result: state === 'expired' ? { kind: 'unanswered', byCustomer: false } : {
      kind: state === 'answered' ? 'answered' : 'skipped',
      entries: items.map(({ question, header, selected, freeText, secretFilled }) => {
        const answer = secretFilled === undefined ? [...selected, ...(freeText ? [freeText] : [])].join('、') : secretFilled ? '已填写' : ''
        return { question, header, answer: answer === '' ? undefined : answer, ...(secretFilled === undefined ? {} : { secret: true }) }
      }),
    },
    ...(settled ? { settled: true } : {}),
  }
}

/** 把对话记录里的提问跟这次打开以后记着的合到一起。两边都有的用记着的那一份：选项全，也知道补没补答过。 */
export function mergeQuestionRecords(messages: ReadonlyArray<ChatMessageRecord>, log: ReadonlyArray<QuestionLogEntry> = []): ReadonlyArray<QuestionLogEntry> {
  if (!messages.some(({ question }) => question)) return log
  const known = new Set(log.map(({ requestId }) => requestId))
  const lastTurnId = messages.at(-1)?.turnId
  const previous = new Map<string, string>()
  const recorded: QuestionLogEntry[] = []
  for (const { messageId, turnId, question } of messages) {
    // 后面又说过别的话了，就不再叫客户补答。
    if (question && !known.has(question.requestId)) recorded.push(readRecord(question, turnId, previous.get(turnId), turnId !== lastTurnId))
    if (!question) previous.set(turnId, messageId)
  }
  return [...recorded, ...log]
}
