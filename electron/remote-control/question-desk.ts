import type { HostedChatResult, HostedQuestion, HostedQuestionRequest } from './hosted-chat-port'
import { phoneMessages } from './messages'

export interface QuestionDeskOptions {
  say(text: string): Promise<boolean>
  respond(requestId: string, answers: Readonly<Record<string, readonly string[]>>, freeTextAnswers: Readonly<Record<string, string>>): Promise<HostedChatResult<unknown>>
  notifies(): boolean
  isViewOnly(): boolean
}

/** AI 反过来问客户的那几题，一次问一题。要填密码的不在手机上问：聊天平台会留下记录。 */
export interface QuestionDesk {
  open(request: HostedQuestionRequest): void
  requestClosed(requestId: string): boolean
  isWaiting(): boolean
  /** 正等着在手机上回答。 */
  takesAnswer(): boolean
  answer(text: string): Promise<void>
  show(): Promise<void>
  /** 这一轮在停：先不问了，停着的时候来的也先记着。 */
  hold(): void
  /** 没停成，这一轮还在做：从第一题重新问。 */
  restore(): void
  clear(): void
}

export type ParsedAnswer =
  | { readonly kind: 'options'; readonly labels: readonly string[] }
  | { readonly kind: 'text'; readonly text: string }

export function canAnswerOnPhone(request: HostedQuestionRequest): boolean {
  return request.questions.length > 0 && request.questions.every((question) =>
    !question.secretInput && (question.options.length > 0 || question.allowFreeText === true))
}

export function questionText(question: HostedQuestion, index: number, total: number): string {
  const { options } = question
  const hints = [
    ...(options.length > 0 ? [question.multiSelect ? '回复数字选择，可以选多个，例如「1 3」' : '回复数字选择'] : []),
    ...(question.allowFreeText ? [options.length > 0 ? '也可以直接回复文字' : '请直接回复文字'] : []),
  ]
  return [
    total > 1 ? `AI 想问您（第 ${index + 1} 题，共 ${total} 题）：` : 'AI 想问您：',
    question.question,
    ...options.map(({ label, description }, at) => `${at + 1}. ${label}${description ? `：${description}` : ''}`),
    `${hints.join('，')}。`,
  ].join('\n')
}

/** 认不出选的是哪个就回 null，不替客户猜。 */
export function parseAnswer(question: HostedQuestion, input: string): ParsedAnswer | null {
  const text = input.trim()
  const { options } = question
  if (options.length > 0) {
    const digits = text.replace(/[０-９]/g, (digit) => String.fromCharCode(digit.charCodeAt(0) - 0xfee0))
    if (/^\d{1,2}(?:[\s,，、]+\d{1,2})*$/.test(digits)) {
      const chosen = [...new Set(digits.split(/[\s,，、]+/).map(Number))]
      const labels = chosen.flatMap((number) => options[number - 1]?.label ?? [])
      if (labels.length === chosen.length && (question.multiSelect || labels.length === 1)) return { kind: 'options', labels }
      return null
    }
    const exact = options.find(({ label }) => label === text)
    if (exact) return { kind: 'options', labels: [exact.label] }
  }
  return question.allowFreeText && text ? { kind: 'text', text: text.slice(0, 2000) } : null
}

export function createQuestionDesk(options: QuestionDeskOptions): QuestionDesk {
  let current: { readonly request: HostedQuestionRequest; readonly onPhone: boolean; index: number; shown: boolean; submitting: boolean } | null = null
  let answers: Record<string, readonly string[]> = {}
  let texts: Record<string, string> = {}
  let held: HostedQuestionRequest | null = null
  let isHeld = false

  async function show(): Promise<void> {
    const asked = current
    if (!asked) return
    if (!asked.onPhone || options.isViewOnly()) {
      await options.say(phoneMessages.questionOnComputer)
      return
    }
    const { questions } = asked.request
    if (await options.say(questionText(questions[asked.index], asked.index, questions.length))) asked.shown = true
  }

  function open(request: HostedQuestionRequest): void {
    if (isHeld) {
      held = request
      return
    }
    answers = {}
    texts = {}
    current = { request, onPhone: canAnswerOnPhone(request), index: 0, shown: false, submitting: false }
    if (options.notifies()) void show()
  }

  return {
    open,
    requestClosed(requestId) {
      if (held?.requestId === requestId) {
        held = null
        return true
      }
      if (current?.request.requestId !== requestId) return false
      if (!current.submitting) current = null
      return true
    },
    isWaiting: () => current !== null,
    takesAnswer: () => Boolean(current?.shown && current.onPhone && !current.submitting && !options.isViewOnly()),
    async answer(text) {
      const asked = current
      if (!asked) return
      const { questions, requestId } = asked.request
      const question = questions[asked.index]
      const parsed = parseAnswer(question, text)
      if (!parsed) {
        await options.say(phoneMessages.answerNotAnOption)
        return
      }
      if (parsed.kind === 'options') answers[question.id] = parsed.labels
      else texts[question.id] = parsed.text
      if (asked.index + 1 < questions.length) {
        asked.index += 1
        await show()
        return
      }
      asked.submitting = true
      const result = await options.respond(requestId, answers, texts).catch(() => null)
      if (current === asked) current = null
      if (!result?.ok) await options.say(phoneMessages.answerNotApplied)
    },
    show,
    hold() {
      isHeld = true
      // 答案正在交的不再问第二遍。
      if (current && !current.submitting) held = current.request
      current = null
    },
    restore() {
      isHeld = false
      const waiting = held
      held = null
      if (waiting) open(waiting)
    },
    clear() {
      held = null
      current = null
    },
  }
}
