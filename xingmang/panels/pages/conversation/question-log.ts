import type { ChatConversationDetail, ChatDomainEvent, ChatQuestionItem, ChatQuestionPromptRequest } from '../../../core/chat-contract'
import { buildRecordEntries, type QuestionRecordEntry, type QuestionResponse } from './question-draft'

/** 问过客户的每一次提问，和它的下场。对话记录里没有这一样，由打开对话的那一层记着。 */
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
  return messages.filter((message) => message.turnId === turnId).at(-1)?.messageId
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
