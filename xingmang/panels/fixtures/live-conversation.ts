import { useEffect, useRef, useState } from 'react'
import type { ChatConversationDetail, ChatDomainEvent, ChatMessageRecord, ChatPlanDecision } from '../../core/chat-contract'
import { applyChatEvent, createEventBuffer, prependEarlier } from '../pages/conversation/conversation-store'
import type { QuestionResponse } from '../pages/conversation/question-draft'
import { logQuestionEvent, logQuestionResponse, settleQuestion, type QuestionLogEntry } from '../pages/conversation/question-log'
import { findLast } from '../pages/conversation/find-last'

const answerParts = [
  '已按月份整理，**两个月都有下单**的客户共 41 位。\n\n',
  '| 客户 | 11 月 | 12 月 |\n|---|---:|---:|\n| 木南花艺 | ¥5,820 | ¥6,790 |\n| 青山窑 | ¥4,310 | ¥5,560 |\n\n',
  '```python\nfor name, item in sorted(result.items()):\n    print(name, item)\n```\n\n',
  '- 金额使用实付金额\n- 已减去退款金额\n\n',
]
/** 每次交给界面这么多字，跟真的工具一小段一小段地来差不多。 */
const pieceLength = 6
const pieceMilliseconds = 8

/** 提问里写了“长”就回一篇长的，用来看长回答卡不卡。 */
function writeAnswer(question: string): string {
  const repeat = question.includes('长') ? 60 : 1
  return Array.from({ length: repeat }, (_, index) => repeat === 1 ? answerParts.join('') : `## 第 ${index + 1} 节\n\n${answerParts.join('')}`).join('').trimEnd()
}

/** 用定时器扮演工具，把示例对话接着聊下去：走的是真的事件，只是没有真的 AI。只给预览用。 */
export function useLiveConversation(initial: ChatConversationDetail | undefined, initialLog: ReadonlyArray<QuestionLogEntry> = []) {
  const [{ detail, questionLog }, setLive] = useState({ detail: initial, questionLog: initialLog })
  const [sent, setSent] = useState(false)
  const [earlier, setEarlier] = useState<'idle' | 'loading'>('idle')
  const timers = useRef(new Set<number>())
  const turn = useRef(0)
  const [buffer] = useState(() => createEventBuffer((events) => setLive((current) => events.reduce((next, event) => next.detail ? { detail: applyChatEvent(next.detail, event, () => new Date()), questionLog: logQuestionEvent(next.questionLog, next.detail, event) } : next, current))))

  useEffect(() => {
    const running = timers.current
    return () => {
      for (const timer of running) window.clearTimeout(timer)
      running.clear()
      buffer.clear()
    }
  }, [buffer])

  function later(milliseconds: number, run: () => void) {
    const timer = window.setTimeout(() => {
      timers.current.delete(timer)
      run()
    }, milliseconds)
    timers.current.add(timer)
  }

  function halt() {
    for (const timer of timers.current) window.clearTimeout(timer)
    timers.current.clear()
  }

  if (!detail) return { detail, questionLog, sent, earlier, answerQuestion: () => undefined, answerLate: () => undefined, send: () => undefined, stop: () => undefined, decide: () => undefined, decidePlan: () => undefined, loadEarlier: () => undefined }
  const { conversationId, contextUsage, activeTurnId } = detail

  function push(event: ChatDomainEvent) {
    buffer.push(event)
  }

  function stream(turnId: string, question: string) {
    const base = { sessionRevision: 1, conversationId, turnId } as const
    const content = writeAnswer(question)
    const messageId = `${turnId}:answer`
    function next(from: number) {
      if (from < content.length) {
        push({ ...base, type: 'message-delta', messageId, delta: content.slice(from, from + pieceLength) })
        later(pieceMilliseconds, () => next(from + pieceLength))
        return
      }
      push({ ...base, type: 'turn-completed', contextUsage, message: { messageId, turnId, role: 'assistant', content, createdAt: new Date().toISOString(), status: 'completed' } })
    }
    next(0)
  }

  function send(text: string) {
    turn.current += 1
    const turnId = `live-${turn.current}`
    const base = { sessionRevision: 1, conversationId, turnId } as const
    const createdAt = new Date().toISOString()
    const activityId = `${turnId}:thinking`
    const thinking: ChatMessageRecord = { messageId: activityId, turnId, role: 'reasoning', content: '先按月份分开，再找两个月都出现的客户。', createdAt, status: 'streaming', activity: { activityId, sequence: 1, kind: 'thinking', status: 'running' } }
    setSent(true)
    push({ ...base, type: 'turn-started', message: { messageId: `${turnId}:user`, turnId, role: 'user', content: text, createdAt, status: 'completed' } })
    later(200, () => push({ ...base, type: 'tool-activity', message: thinking }))
    later(900, () => {
      push({ ...base, type: 'tool-activity', message: { ...thinking, status: 'completed', activity: { activityId, sequence: 1, kind: 'thinking', status: 'completed', durationMs: 1000 } } })
      stream(turnId, text)
    })
  }

  function stop() {
    if (activeTurnId === null) return
    halt()
    push({ type: 'turn-stopped', sessionRevision: 1, conversationId, turnId: activeTurnId, reason: 'user-stopped', hasProgress: true })
  }

  function decide(requestId: string) {
    push({ type: 'interactive-request-resolved', sessionRevision: 1, conversationId, requestId })
    if (activeTurnId !== null) later(300, () => stream(activeTurnId, ''))
  }

  function answerQuestion(requestId: string, response: QuestionResponse) {
    const request = detail?.pendingRequest
    if (request?.kind !== 'question' || request.requestId !== requestId) return
    setSent(true)
    setLive((current) => current.detail ? { ...current, questionLog: logQuestionResponse(current.questionLog, current.detail, request, response) } : current)
    decide(requestId)
  }

  function answerLate(text: string, requestId: string) {
    setLive((current) => ({ ...current, questionLog: settleQuestion(current.questionLog, requestId) }))
    send(text)
  }

  function decidePlan(requestId: string, decision: ChatPlanDecision) {
    if (decision === 'start-execution') return decide(requestId)
    const request = detail?.pendingRequest
    if (activeTurnId === null || request?.kind !== 'plan') return
    // 接着改计划时这一轮就算答完了，计划留在对话里，等客户再说一句。
    const plan = findLast(detail?.messages ?? [], ({ turnId, role }) => turnId === activeTurnId && role === 'assistant')
    push({ type: 'turn-completed', sessionRevision: 1, conversationId, turnId: activeTurnId, contextUsage, message: { ...(plan ?? { messageId: `${activeTurnId}:plan`, turnId: activeTurnId, role: 'assistant', content: request.planMarkdown, createdAt: request.createdAt }), status: 'completed' } })
  }

  function loadEarlier() {
    if (!detail || earlier === 'loading') return
    setEarlier('loading')
    later(300, () => {
      const messages = Array.from({ length: 8 }, (_, index): ReadonlyArray<ChatMessageRecord> => {
        const turnId = `earlier-${index}`
        const createdAt = new Date(2025, 11, 25, 9, index).toISOString()
        return [
          { messageId: `${turnId}:user`, turnId, role: 'user', content: `较早的第 ${index + 1} 个问题`, createdAt, status: 'completed' },
          { messageId: `${turnId}:answer`, turnId, role: 'assistant', content: writeAnswer(''), createdAt, status: 'completed' },
        ]
      }).flat()
      setLive((current) => current.detail ? { ...current, detail: prependEarlier(current.detail, { ...detail, messages, historyPagination: { hasEarlier: false, nextBeforeMessageId: null } }) } : current)
      setEarlier('idle')
    })
  }

  return { detail, questionLog, sent, earlier, answerQuestion, answerLate, send, stop, decide, decidePlan, loadEarlier }
}
