import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import type { ChatMessageRecord } from '../../../core/chat-contract'
import { mergeQuestionRecords } from './question-log'
import { TurnView } from './TranscriptView'

function renderStopped(missing: boolean, hasProgress: boolean, question?: 'expired' | 'unanswered') {
  const base = { turnId: 'second', createdAt: '2026-12-30T00:00:00.000Z', status: 'completed' as const }
  const messages: ChatMessageRecord[] = []
  if (!missing) messages.push({ ...base, messageId: 'ask', role: 'user', content: '核对乙的字数' })
  if (question) messages.push({
    ...base, messageId: 'note', role: 'system', content: '',
    question: { requestId: 'q', state: question, items: [{ question: '要计算标点吗？', selected: [] }] },
  })
  messages.push({
    ...base, messageId: 'end', role: 'system', content: '', status: 'stopped', stopReason: 'user-stopped', hasProgress,
    ...(missing && { historyMissing: true }),
  })
  const actions = {
    onCopy: vi.fn(), onOpenLink: vi.fn(), onRequestDiff: vi.fn(), onOpenFile: vi.fn(),
    onRevealFile: vi.fn(), onNoticeAction: vi.fn(), onReopenQuestion: vi.fn(),
  }
  return renderToStaticMarkup(<TurnView turnId={base.turnId} messages={messages} active={false} latest
    providerName="Codex" providerLogo="openai" questions={mergeQuestionRecords(messages)}
    actions={actions} diffs={{}} isSystemOpenable={() => false} />)
}

describe('a manually stopped turn', () => {
  it.each([false, true])('offers no action on a missing turn even with a saved question (progress: %s)', progress => {
    for (const question of [undefined, 'expired', 'unanswered'] as const) {
      const html = renderStopped(true, progress, question)
      expect(html).toContain('已停止')
      expect(html).toContain('未读到本轮记录，请先核对对话内容')
      expect(html).not.toContain('<button')
      if (question) expect(html).toContain('要计算标点吗？')
    }
  })

  it('keeps retry and continue available for the original prompt', () => {
    expect(renderStopped(false, false)).toContain('>重试<')
    expect(renderStopped(false, true)).toContain('>继续<')
  })
})
