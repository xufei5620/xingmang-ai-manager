import { renderToStaticMarkup } from 'react-dom/server'
import fc from 'fast-check'
import { describe, expect, it, vi } from 'vitest'
import type { ChatConversationDetail, ChatMessageRecord, ChatQuestionItem, ChatQuestionPromptRequest } from '../../../core/chat-contract'
import type { CompanionDomainEvent } from '../../../core/companion-contract'
import type { UiResult } from '../../../core/common'
import { emptyOverview, overview } from '../../fixtures/bots'
import { askQuestions, questionScenarios } from '../../fixtures/questions'
import { buildConversationFixture } from '../../fixtures/conversation'
import { createQuestionDraftStore, hasQuestionDraft, questionDraftId, reconcileConversationQuestions, subscribeQuestionDrafts, watchQuestionOwners } from '../shared/question-drafts'
import { buildRecordEntries, buildQuestionResponse, canAnswerLater, chooseOption, findNextQuestion, keepQuestionProgress, skipQuestion, writeLateAnswer, writeText, type QuestionAnswers } from './question-draft'
import { logQuestionEvent, logQuestionResponse, mergeQuestionRecords, settleQuestion } from './question-log'
import { QuestionCard } from './QuestionCard'
import { QuestionRecord } from './QuestionRecord'
import { buildTurn, splitAtRecords } from './transcript'
import { TurnView } from './TranscriptView'

const single: ChatQuestionItem = { id: 'format', header: '格式', question: '使用哪种格式？', multiSelect: false, allowFreeText: true, options: [{ label: 'Word', recommended: true }, { label: 'PDF' }] }
const multiple: ChatQuestionItem = { id: 'content', header: '内容', question: '包含哪些内容？', multiSelect: true, allowFreeText: true, options: [{ label: '日期' }, { label: '值班' }] }
const secret: ChatQuestionItem = { id: 'key', question: '请输入密钥', multiSelect: false, secretInput: true, options: [] }
const questions = [single, multiple, secret]

describe('question draft', () => {
  it('keeps the current step and skips but drops private fields and cleared answers', () => {
    const ordinary = skipQuestion(writeText(chooseOption({}, multiple, 1), multiple, '补充'), single)
    const answers = writeText(ordinary, secret, '不能留下')
    expect(keepQuestionProgress({ answers, index: 2 }, questions)).toEqual({ answers: ordinary, index: 2 })
    expect(keepQuestionProgress({ answers, index: 0 }, [secret])).toBeUndefined()
    expect(keepQuestionProgress({ answers: writeText({}, multiple, ''), index: 0 }, questions)).toBeUndefined()
    expect(keepQuestionProgress({ answers: writeText({}, multiple, ''), index: 1 }, questions)).toBeUndefined()
    expect(keepQuestionProgress({ answers: writeText({}, secret, '不保留'), index: 2 }, questions)).toBeUndefined()
  })

  it('never sends both a choice and written text for a single-choice question', () => {
    const chosen = chooseOption({}, single, 1)
    expect(buildQuestionResponse([single], writeText(chosen, single, '网页'))).toEqual({ answers: {}, freeTextAnswers: { format: '网页' } })
    expect(buildQuestionResponse([single], chooseOption(writeText({}, single, '网页'), single, 0))).toEqual({ answers: { format: ['Word'] } })
  })

  it('keeps a choice when the text next to it is cleared, and undoes a choice on the second click', () => {
    const chosen = chooseOption({}, single, 1)
    expect(writeText(chosen, single, ' ').format?.selected).toEqual([1])
    expect(buildQuestionResponse([single], chooseOption(chosen, single, 1))).toEqual({ answers: {}, unanswered: true })
  })

  it('leaves skipped questions out instead of answering for the customer', () => {
    const answers = skipQuestion(chooseOption(chooseOption({}, multiple, 1), multiple, 0), single)
    const response = buildQuestionResponse([single, multiple], answers)
    expect(response).toEqual({ answers: { content: ['日期', '值班'] } })
    expect(buildRecordEntries([single, multiple], response).map(({ answer }) => answer)).toEqual([undefined, '日期、值班'])
  })

  it('walks through the open questions once and stops when each is answered or skipped', () => {
    expect(findNextQuestion(questions, {}, 2)).toBe(0)
    const first = chooseOption({}, single, 0)
    expect(findNextQuestion(questions, first, 0)).toBe(1)
    const second = skipQuestion(first, multiple)
    expect(findNextQuestion(questions, second, 1)).toBe(2)
    expect(findNextQuestion(questions, second, 2)).toBeUndefined()
  })

  it('does not offer to answer later when the answer would be kept in the conversation', () => {
    expect(canAnswerLater([single])).toBe(true)
    expect(canAnswerLater(questions)).toBe(false)
  })
})

describe('question draft with random inputs', () => {
  const action = fc.record({ question: fc.integer({ min: 0, max: 2 }), kind: fc.constantFrom('choose', 'write', 'skip'), option: fc.integer({ min: 0, max: 1 }), text: fc.string() })

  it('never puts a secret into the record or a late message, and never reports an answer nobody gave', () => {
    fc.assert(fc.property(fc.array(action), fc.string({ minLength: 1 }).filter((text) => text.trim() !== ''), (actions, typed) => {
      const key = `sk-${typed.trim()}-end`
      let answers: QuestionAnswers = {}
      for (const { question: index, kind, option, text } of actions) {
        const question = questions[index]
        if (!question) continue
        if (kind === 'skip') answers = skipQuestion(answers, question)
        else if (kind === 'write') answers = writeText(answers, question, text)
        else if (question.options.length > 0) answers = chooseOption(answers, question, option)
      }
      answers = writeText(answers, secret, key)
      expect(keepQuestionProgress({ answers, index: 2 }, questions)?.answers ?? {}).not.toHaveProperty(secret.id)
      const response = buildQuestionResponse(questions, answers)
      expect(response.freeTextAnswers?.key).toBe(key)
      expect(JSON.stringify(buildRecordEntries(questions, response))).not.toContain(key)
      expect(writeLateAnswer(questions, response)).not.toContain(key)
      for (const question of questions) {
        const labels = response.answers[question.id]
        expect(labels === undefined || labels.length > 0).toBe(true)
        if (!question.multiSelect) expect(labels !== undefined && response.freeTextAnswers?.[question.id] !== undefined).toBe(false)
      }
    }))
  })
})

const user: ChatMessageRecord = { messageId: 'user', turnId: 'turn-1', role: 'user', content: '写通知', createdAt: '2025-12-26T06:00:00.000Z', status: 'completed' }
const reply: ChatMessageRecord = { ...user, messageId: 'reply', role: 'assistant', content: '先确认格式。' }
const request: ChatQuestionPromptRequest = { kind: 'question', requestId: 'request-1', conversationId: 'conversation-orders', turnId: 'turn-1', sessionRevision: 1, questions: [single], createdAt: user.createdAt }

describe('question drafts within a login', () => {
  const { conversationId, turnId, requestId } = request
  const id = questionDraftId('conversation', conversationId, turnId, requestId)
  const written = { answers: writeText({}, single, '通知'), index: 0 }

  it('keeps a late answer until a fresh conversation confirms that the turn changed', () => {
    const scope = {}
    const store = createQuestionDraftStore(keepQuestionProgress)
    const late = questionDraftId('late', conversationId, turnId, requestId)
    const reports: boolean[] = []
    const stop = subscribeQuestionDrafts(scope, () => reports.push(hasQuestionDraft(scope)))
    store.write(scope, late, written, [single])
    const current = { conversationId, pendingRequest: null, messages: [user, reply] }
    const next = { ...current, messages: [...current.messages, { ...user, messageId: 'next', turnId: 'turn-2' }] }
    reconcileConversationQuestions(scope, {})
    reconcileConversationQuestions(scope, { [conversationId]: { detail: current } })
    reconcileConversationQuestions(scope, { [conversationId]: { detail: next, detailStale: true } })
    reconcileConversationQuestions(scope, { [conversationId]: { detail: { ...next, conversationId: 'other' } } })
    expect(store.read(scope, late)).toEqual(written)
    expect(reports).toEqual([true])
    reconcileConversationQuestions(scope, { [conversationId]: { detail: next } })
    expect(store.read(scope, late)).toBeUndefined()
    expect(reports).toEqual([true, false])
    stop()
  })

  function watchBots(scope: object) {
    const listeners = new Set<(event: CompanionDomainEvent) => void>()
    const getOverview = vi.fn(async (): Promise<UiResult<typeof overview>> => ({ ok: true, data: { ...overview, sessionRevision: 2 } }))
    const bots = {
      getOverview,
      subscribe(listener: (event: CompanionDomainEvent) => void) {
        listeners.add(listener)
        return () => { listeners.delete(listener) }
      },
    }
    const stop = watchQuestionOwners(scope, 2, { chat: { subscribe: () => () => undefined }, bots })
    function publish(snapshot: typeof overview, sessionRevision = 2) {
      for (const listener of listeners) listener({ type: 'overview-changed', sessionRevision, overview: { ...snapshot, sessionRevision } })
    }
    return { getOverview, publish, stop, listeners }
  }

  it.each(['renewal', 'aborted quit'])('keeps the next bot answer during partial recovery after %s until removal is confirmed', async (reason) => {
    const scope = {}
    const store = createQuestionDraftStore(keepQuestionProgress)
    const bot = questionDraftId('bot', 'sales', conversationId, turnId, requestId)
    const busy: boolean[] = []
    const unsubscribe = subscribeQuestionDrafts(scope, () => busy.push(hasQuestionDraft(scope)))
    store.write(scope, bot, written, [single])
    const { getOverview, publish, stop } = watchBots(scope)
    const first = { ...overview, companions: overview.companions.filter(({ companionId }) => companionId === 'news') }
    if (reason === 'aborted quit') publish(overview)
    publish(first)
    expect(store.read(scope, bot)).toEqual(written)
    await Promise.resolve()
    expect(store.read(scope, bot)).toEqual(written)
    expect(busy).toEqual([true])
    publish(overview)
    getOverview.mockResolvedValueOnce({ ok: true, data: { ...first, sessionRevision: 2 } })
    publish(first)
    await Promise.resolve()
    expect(store.read(scope, bot)).toBeUndefined()
    expect(busy).toEqual([true, false])
    stop()
    unsubscribe()
  })

  it('ignores failed, outdated and superseded checks for missing bots', async () => {
    const scope = {}
    const store = createQuestionDraftStore(keepQuestionProgress)
    const bot = questionDraftId('bot', 'sales', conversationId, turnId, requestId)
    store.write(scope, bot, written, [single])
    const { getOverview, publish, stop } = watchBots(scope)
    const removed = { ok: true as const, data: { ...emptyOverview, sessionRevision: 2 } }
    getOverview.mockRejectedValueOnce(new Error('unavailable'))
    publish(emptyOverview)
    await Promise.resolve()
    expect(store.read(scope, bot)).toEqual(written)
    getOverview.mockResolvedValueOnce({ ok: true, data: emptyOverview })
    publish(emptyOverview)
    await Promise.resolve()
    expect(store.read(scope, bot)).toEqual(written)
    getOverview.mockResolvedValueOnce(removed)
    publish(emptyOverview)
    publish(overview)
    await Promise.resolve()
    expect(store.read(scope, bot)).toEqual(written)
    getOverview.mockResolvedValueOnce(removed)
    publish(emptyOverview)
    const edited = { answers: writeText({}, single, '后来又写了几句'), index: 0 }
    store.write(scope, bot, edited, [single])
    await Promise.resolve()
    expect(store.read(scope, bot)).toEqual(edited)
    getOverview.mockResolvedValueOnce(removed)
    publish(emptyOverview)
    stop()
    await Promise.resolve()
    expect(store.read(scope, bot)).toEqual(edited)
  })

  it('keeps a carried bot draft until the renewed session can distinguish removal from a failed read', async () => {
    const scope = {}
    const store = createQuestionDraftStore(keepQuestionProgress)
    const bot = questionDraftId('bot', 'sales', conversationId, turnId, requestId)
    const group = questionDraftId('group', 'sales', turnId, requestId)
    for (const key of [bot, group]) store.write(scope, key, written, [single])
    const { getOverview, publish, stop, listeners } = watchBots(scope)
    getOverview.mockResolvedValue({ ok: true, data: { ...emptyOverview, sessionRevision: 2, unreadable: 1 } })
    publish(emptyOverview, 1)
    publish({ ...emptyOverview, unreadable: 1 })
    await Promise.resolve()
    expect(store.read(scope, bot)).toEqual(written)
    publish({ ...overview, unreadable: 1 })
    expect(store.read(scope, bot)).toEqual(written)
    publish({ ...emptyOverview, unreadable: 1 })
    await Promise.resolve()
    expect(store.read(scope, bot)).toBeUndefined()
    expect(store.read(scope, group)).toEqual(written)
    stop()
    expect(listeners.size).toBe(0)
  })

  it('drops a resolved question while away without clearing a stale, loading or unrelated conversation', () => {
    const scope = {}
    const store = createQuestionDraftStore(keepQuestionProgress)
    const statuses: boolean[] = []
    const unsubscribe = subscribeQuestionDrafts(scope, () => statuses.push(hasQuestionDraft(scope)))
    store.write(scope, id, written, [single])
    expect(store.read({}, id)).toBeUndefined()
    const closed = { conversationId, pendingRequest: null }
    reconcileConversationQuestions(scope, {})
    reconcileConversationQuestions(scope, { [conversationId]: {} })
    reconcileConversationQuestions(scope, { [conversationId]: { detail: closed, detailStale: true } })
    reconcileConversationQuestions(scope, { [conversationId]: { detail: { ...closed, conversationId: 'other' } } })
    reconcileConversationQuestions(scope, { [conversationId]: { detail: { conversationId, pendingRequest: { ...request } } } })
    expect(store.read(scope, id)).toEqual(written)
    expect(statuses).toEqual([true])
    reconcileConversationQuestions(scope, { [conversationId]: { detail: closed } })
    expect(store.read(scope, id)).toBeUndefined()
    expect(statuses).toEqual([true, false])
    unsubscribe()
    store.write(scope, id, written, [single])
    expect(statuses).toEqual([true, false])
  })

  it('retires a superseded turn without touching another source or object using the same request id', () => {
    const scope = {}
    const store = createQuestionDraftStore(keepQuestionProgress)
    const group = questionDraftId('group', conversationId, turnId, requestId)
    const other = questionDraftId('conversation', 'second', turnId, requestId)
    for (const key of [id, group, other]) store.write(scope, key, written, [single])
    const pendingRequest = { ...request, turnId: 'new-turn' }
    reconcileConversationQuestions(scope, { [conversationId]: { detail: { conversationId, pendingRequest } } })
    expect(store.read(scope, id)).toBeUndefined()
    expect(store.read(scope, other)).toEqual(written)
    expect(store.read(scope, group)).toEqual(written)
    expect(hasQuestionDraft(scope)).toBe(true)
    for (const key of [group, other]) store.write(scope, key, { answers: {}, index: 0 }, [single])
    expect(hasQuestionDraft(scope)).toBe(false)
  })
})

function conversation(change: Partial<ChatConversationDetail> = {}): ChatConversationDetail {
  const { state } = buildConversationFixture({ detail: { messages: [user, reply], ...askQuestions([single]), pendingRequest: request, ...change } })
  if (state.status !== 'ready') throw new Error('fixture')
  return state.detail
}

describe('question log', () => {
  it('keeps the stop reason and the relevant action beside an expired question', () => {
    function render(reason: 'app-restarted' | 'network-disconnected' | 'user-stopped', hasProgress: boolean) {
      const messages: ChatMessageRecord[] = [user, {
        ...user, messageId: 'note', role: 'system', content: '',
        question: { requestId: 'ask', state: 'expired', items: [{ question: single.question, selected: [] }] },
      }, { ...reply, content: '', status: 'stopped', stopReason: reason, hasProgress, requestSent: true }]
      const actions = {
        onCopy: vi.fn(), onOpenLink: vi.fn(), onRequestDiff: vi.fn(), onOpenFile: vi.fn(),
        onRevealFile: vi.fn(), onNoticeAction: vi.fn(), onReopenQuestion: vi.fn(),
      }
      return renderToStaticMarkup(<TurnView turnId={user.turnId} messages={messages} active={false} latest
        providerName="Codex" providerLogo="openai" questions={mergeQuestionRecords(messages)}
        actions={actions} diffs={{}} isSystemOpenable={() => false} />)
    }
    const restarted = render('app-restarted', true)
    expect(restarted).toContain('回答并继续')
    expect(restarted).toContain('回答已中断')
    expect(restarted).toContain('>继续<')
    expect(restarted).not.toContain('重试')
    const disconnected = render('network-disconnected', false)
    expect(disconnected).toContain('网络连接已断开')
    expect(disconnected).toContain('重试可能再次扣费')
    expect(disconnected).toContain('>重试<')
    expect(render('user-stopped', true)).not.toContain('>继续<')
  })

  it('remembers an answer after the reply it came from, and splits the transcript there', () => {
    const log = logQuestionResponse([], conversation(), request, { answers: { format: ['PDF'] } })
    expect(log[0]).toMatchObject({ afterMessageId: 'reply', result: { kind: 'answered', entries: [{ answer: 'PDF' }] } })
    const later: ChatMessageRecord = { ...reply, messageId: 'later', content: '已完成。' }
    const { items, process } = buildTurn({ turnId: 'turn-1', messages: [user, reply, later] }, { active: false, questions: log })
    expect(process).toEqual([])
    expect(splitAtRecords(items).map((part) => [part.items.map(({ key }) => key), part.record?.requestId])).toEqual([[['reply'], 'request-1'], [['later'], undefined]])
  })

  it('records a question left open when the turn ends, but not one from another turn or conversation', () => {
    const stopped = { type: 'turn-stopped', sessionRevision: 1, conversationId: 'conversation-orders', turnId: 'turn-1', reason: 'user-stopped', hasProgress: true } as const
    expect(logQuestionEvent([], conversation(), stopped)[0]?.result).toEqual({ kind: 'unanswered', byCustomer: true })
    expect(logQuestionEvent([], conversation(), { ...stopped, turnId: 'turn-0' })).toEqual([])
    expect(logQuestionEvent([], conversation(), { ...stopped, conversationId: 'other' })).toEqual([])
    expect(logQuestionEvent([], conversation({ pendingRequest: null }), stopped)).toEqual([])
  })

  it('stops offering to answer once that has been done', () => {
    const [entry] = settleQuestion(logQuestionResponse([], conversation(), request, { answers: {}, unanswered: true }), 'request-1')
    expect(entry?.settled).toBe(true)
  })

  it('keeps a question whose place in the transcript is not loaded', () => {
    const [entry] = logQuestionResponse([], conversation(), request, { answers: { format: ['PDF'] } })
    if (!entry) throw new Error('missing')
    const { items } = buildTurn({ turnId: 'turn-1', messages: [reply] }, { active: false, questions: [{ ...entry, afterMessageId: 'gone' }] })
    expect(items.map(({ type }) => type)).toEqual(['question', 'text'])
  })
})

describe('question card', () => {
  const card = (items: ReadonlyArray<ChatQuestionItem>) => renderToStaticMarkup(<QuestionCard questions={items} providerName="Codex" onSubmit={vi.fn()} onStop={vi.fn()} />)

  it('selects nothing in advance, not even the recommended option', () => {
    const html = card([single])
    expect(html).toContain('推荐')
    expect(html).not.toContain('aria-checked="true"')
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>提交/)
  })

  it('offers no way to skip a required question', () => {
    expect(card([single])).toContain('跳过')
    const html = card([{ ...single, required: true }])
    expect(html).not.toContain('跳过')
    expect(html).toContain('停止')
  })

  it('keeps submission feedback on an answer being sent', () => {
    const html = renderToStaticMarkup(<QuestionCard questions={[single]} providerName="Codex" initialAnswers={chooseOption({}, single, 1)} busy onSubmit={vi.fn()} onStop={vi.fn()} />)
    expect(html).toMatch(/<button[^>]*aria-disabled="true"[^>]*>正在提交</)
    expect(html).not.toContain('正在停止')
  })

  it('prevents submitting a selected answer when a stop overtakes submission', () => {
    const html = renderToStaticMarkup(<QuestionCard questions={[single]} providerName="Codex" initialAnswers={chooseOption({}, single, 1)} busy stopping resumes onSubmit={vi.fn()} onStop={vi.fn()} />)
    expect(html).toMatch(/<button[^>]* disabled=""[^>]*>回答并继续</)
    expect(html).toContain('正在停止')
    expect(html).not.toContain('正在提交')
  })

  it('masks a secret and says who receives it', () => {
    const html = card([secret])
    expect(html).toContain('type="password"')
    expect(html).toContain('将发送给 Codex，对话中不显示')
  })

  it('shows only the first question when everything was skipped', () => {
    const html = renderToStaticMarkup(<QuestionRecord entries={[{ question: '甲' }, { question: '乙' }]} />)
    expect(html.match(/已跳过/g)).toHaveLength(1)
  })

  it('has a fixture for every question screen drawn on this page', () => {
    expect(Object.keys(questionScenarios)).toHaveLength(11)
  })
})
