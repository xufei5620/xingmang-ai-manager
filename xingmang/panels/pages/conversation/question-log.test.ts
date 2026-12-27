import { describe, expect, it } from 'vitest'
import type { ChatMessageRecord, ChatQuestionRecord } from '../../../core/chat-contract'
import { mergeQuestionRecords, type QuestionLogEntry } from './question-log'
import { buildTurn, groupTurns } from './transcript'

function message(messageId: string, turnId: string, role: ChatMessageRecord['role'], change: Partial<ChatMessageRecord> = {}): ChatMessageRecord {
  return { messageId, turnId, role, content: messageId, createdAt: '2026-12-26T00:00:00.000Z', status: 'completed', ...change }
}

function asked(requestId: string, turnId: string, state: ChatQuestionRecord['state'], items: ChatQuestionRecord['items']): ChatMessageRecord {
  return message(`q-${requestId}`, turnId, 'system', { content: '', question: { requestId, state, items } })
}

describe('question records read back after a restart', () => {
  it('puts them where they were asked and never shows a private answer', () => {
    const messages = [
      message('u1', 't1', 'user'), message('a1', 't1', 'assistant'),
      asked('r1', 't1', 'answered', [{ question: '哪种格式', selected: ['表格'], freeText: '带公式' }, { question: '密码', selected: [], secretFilled: true }]),
      message('a2', 't1', 'assistant'),
    ]
    const [entry] = mergeQuestionRecords(messages)
    expect(entry).toMatchObject({ afterMessageId: 'a1', result: { kind: 'answered', entries: [{ answer: '表格、带公式' }, { answer: '已填写', secret: true }] } })
    const turn = buildTurn(groupTurns(messages)[0]!, { active: false, questions: mergeQuestionRecords(messages) })
    expect(turn.items.map(({ type }) => type)).toEqual(['text', 'question', 'text'])
  })

  it('lets the customer answer late only in the latest turn', () => {
    const messages = [asked('r1', 't1', 'expired', [{ question: '甲', selected: [] }]), message('u2', 't2', 'user'), asked('r2', 't2', 'expired', [{ question: '乙', selected: [] }])]
    const entries = mergeQuestionRecords(messages)
    expect(entries.map(({ settled }) => settled)).toEqual([true, undefined])
    expect(entries[1]?.questions[0]).toMatchObject({ options: [], allowFreeText: true })
  })

  it('prefers what was noted since the app was opened, so nothing shows twice', () => {
    const noted: QuestionLogEntry = { requestId: 'r1', turnId: 't1', questions: [], result: { kind: 'answered', entries: [] } }
    expect(mergeQuestionRecords([asked('r1', 't1', 'answered', [])], [noted])).toEqual([noted])
  })
})
