import type { AgentEvent, AgentFailureKind, AgentOpenInput, AgentPort, AgentProvider, AgentRequestedAction, AgentSendResult } from './agent-port'
import type { ChatQuestionItem } from '../ui-bridge/core/chat-contract'

export type FakePurpose = 'plan' | 'work' | 'review' | 'message' | 'summary'

export interface FakeTurn {
  readonly providerId: string
  readonly sessionId: string
  readonly roundId: string
  readonly prompt: string
  readonly purpose: FakePurpose
  readonly blockId: string
  /** 交结果：按这一轮的编号写好那一段，结束这一轮。 */
  finish(value: unknown, before?: string): void
  finishRaw(text: string): void
  fail(failure: AgentFailureKind, hasProgress: boolean): void
  say(text: string): void
  /** 问一句，等答复。停掉以后永远等不到。 */
  request(action: AgentRequestedAction, incomplete?: boolean): Promise<{ readonly allow: boolean; readonly reason: string | null; readonly done: () => void }>
  ask(questions: ReadonlyArray<ChatQuestionItem>): Promise<{ readonly answers: unknown; readonly freeTextAnswers: unknown; readonly skipped: boolean }>
}

export type FakeBehavior = (turn: FakeTurn) => Promise<void> | void

function readPurpose(prompt: string): FakePurpose {
  if (prompt.startsWith('请把下面这件事拆成')) return 'plan'
  if (prompt.startsWith('请检查')) return 'review'
  if (prompt.startsWith('任务正在进行')) return 'message'
  if (prompt.startsWith('几项任务都结束了')) return 'summary'
  return 'work'
}

/** 三家假的：每一轮怎么做由测试给，发了几轮、开了几个对话都记着。 */
export function createFakeAgents(providers: ReadonlyArray<AgentProvider>, behave: FakeBehavior) {
  const listeners = new Set<(event: AgentEvent) => void>()
  const sessions = new Map<string, { providerId: string; access: AgentOpenInput['access']; roundId: string | null }>()
  const lost = new Set<string>()
  const approvals = new Map<string, (answer: { allow: boolean; reason: string | null }) => void>()
  const questions = new Map<string, (answer: { answers: unknown; freeTextAnswers: unknown; skipped: boolean }) => void>()
  const turns: FakeTurn[] = []
  const opens: AgentOpenInput[] = []
  const stops: string[] = []
  const closes: string[] = []
  const control = {
    providers: [...providers],
    behave,
    toolCloses: true,
    send: null as null | (() => Promise<AgentSendResult> | AgentSendResult | null),
    open: null as null | (() => AgentFailureKind | null),
  }
  let counter = 0

  function emit(event: AgentEvent): void {
    for (const listener of listeners) listener(event)
  }

  function createTurn(sessionId: string, roundId: string, prompt: string): FakeTurn {
    const providerId = sessions.get(sessionId)?.providerId ?? ''
    const blockId = /\[\[XM-([0-9a-f]+)/.exec(prompt)?.[1] ?? ''
    return {
      providerId,
      sessionId,
      roundId,
      prompt,
      purpose: readPurpose(prompt),
      blockId,
      finish: (value, before = '好的。') => emit({ type: 'round-completed', sessionId, roundId, text: `${before}\n[[XM-${blockId}\n${JSON.stringify(value)}\nXM-${blockId}]]`, toolClosed: control.toolCloses }),
      finishRaw: (text) => emit({ type: 'round-completed', sessionId, roundId, text, toolClosed: control.toolCloses }),
      fail: (failure, hasProgress) => emit({ type: 'round-failed', sessionId, roundId, failure, hasProgress, toolClosed: control.toolCloses }),
      say: (delta) => emit({ type: 'text', sessionId, roundId, delta }),
      request: (action, incomplete = false) => new Promise((resolve) => {
        const approvalId = `approval-${counter += 1}`
        approvals.set(approvalId, (answer) => resolve({ ...answer, done: () => emit({ type: 'action-finished', sessionId, roundId, approvalId }) }))
        emit({ type: 'approval-requested', sessionId, roundId, approvalId, action, incomplete })
      }),
      ask: (items) => new Promise((resolve) => {
        const questionId = `question-${counter += 1}`
        questions.set(questionId, resolve)
        emit({ type: 'question-requested', sessionId, roundId, questionId, questions: items })
      }),
    }
  }

  const port: AgentPort = {
    listProviders: async () => control.providers,
    async openSession(input) {
      opens.push(input)
      const failure = control.open?.()
      if (failure) return { ok: false, failure }
      if (input.sessionId !== null && !lost.has(input.sessionId)) {
        sessions.set(input.sessionId, { providerId: input.providerId, access: input.access, roundId: null })
        return { ok: true, sessionId: input.sessionId, resumed: true }
      }
      const sessionId = `session-${counter += 1}`
      sessions.set(sessionId, { providerId: input.providerId, access: input.access, roundId: null })
      return { ok: true, sessionId, resumed: false }
    },
    async send({ sessionId, roundId, text }) {
      const answer = await control.send?.()
      const session = sessions.get(sessionId)
      if (!session) throw new Error('no session')
      const turn = createTurn(sessionId, roundId, text)
      if (answer?.outcome !== 'not-sent') turns.push(turn)
      if (answer) return answer
      session.roundId = roundId
      setImmediate(() => void control.behave(turn))
      return { outcome: 'accepted' }
    },
    async stop({ sessionId }) {
      stops.push(sessionId)
      return { toolClosed: control.toolCloses }
    },
    async respondApproval({ approvalId, allow, reason }) {
      const answer = approvals.get(approvalId)
      if (!answer) return false
      approvals.delete(approvalId)
      answer({ allow, reason: reason ?? null })
      return true
    },
    async respondQuestion({ questionId, answers, freeTextAnswers, skipped }) {
      const answer = questions.get(questionId)
      if (!answer) return false
      questions.delete(questionId)
      answer({ answers, freeTextAnswers, skipped })
      return true
    },
    async closeSession({ sessionId }) {
      closes.push(sessionId)
    },
    subscribe(listener) {
      listeners.add(listener)
      return () => void listeners.delete(listener)
    },
  }

  return { port, control, turns, opens, stops, closes, lost, emit }
}
