import type { ChatQuestionItem, ChatQuestionPromptRequest } from '../../../core/chat-contract'
import { limits } from './bot-state'

export interface QuestionState {
  readonly index: number
  /** 按题号存选中的选项文字。 */
  readonly chosen: Readonly<Record<string, ReadonlyArray<string>>>
  readonly typed: Readonly<Record<string, string>>
  readonly skipped: ReadonlyArray<string>
  readonly remember: boolean
  /** 客户改过的那句话。换了答案就作废，重新拼。 */
  readonly note: string | null
}

export interface QuestionAnswer {
  readonly answers: Readonly<Record<string, ReadonlyArray<string>>>
  readonly freeTextAnswers?: Readonly<Record<string, string>>
  readonly unanswered?: boolean
  readonly remember?: string
}

export function createQuestionState(): QuestionState {
  return { index: 0, chosen: {}, typed: {}, skipped: [], remember: false, note: null }
}

/** 切走时只带走普通题的进度。“以后按此处理”和改过的记忆也只属于一道非保密题。 */
export function keepBotProgress(state: QuestionState, questions: readonly ChatQuestionItem[]): QuestionState | undefined {
  const allowed = new Set(questions.filter(item => !item.secretInput).map(item => item.id))
  const chosen = Object.fromEntries(Object.entries(state.chosen).filter(([id, labels]) => allowed.has(id) && labels.length))
  const typed = Object.fromEntries(Object.entries(state.typed).filter(([id, text]) => allowed.has(id) && text))
  const skipped = state.skipped.filter(id => allowed.has(id))
  const remember = state.remember && questions.length === 1 && allowed.size === 1
  if (!remember && !skipped.length && !Object.keys(chosen).length && !Object.keys(typed).length) return undefined
  return { index: state.index, chosen, typed, skipped, remember, note: remember ? state.note : null }
}

function without<TValue>(record: Readonly<Record<string, TValue>>, key: string): Readonly<Record<string, TValue>> {
  return Object.fromEntries(Object.entries(record).filter(([name]) => name !== key))
}

export function chooseOption(state: QuestionState, item: ChatQuestionItem, label: string): QuestionState {
  const current = state.chosen[item.id] ?? []
  const removing = current.includes(label)
  const next = item.multiSelect
    ? item.options.map((option) => option.label).filter((name) => name === label ? !removing : current.includes(name))
    : removing ? [] : [label]
  return {
    ...state,
    chosen: next.length > 0 ? { ...state.chosen, [item.id]: next } : without(state.chosen, item.id),
    typed: item.multiSelect ? state.typed : without(state.typed, item.id),
    skipped: state.skipped.filter((id) => id !== item.id),
    note: null,
  }
}

export function typeAnswer(state: QuestionState, item: ChatQuestionItem, text: string): QuestionState {
  return {
    ...state,
    typed: { ...state.typed, [item.id]: text },
    // 单选题写了别的答案，就不再算选中的那一项。
    chosen: item.multiSelect || text.trim() === '' ? state.chosen : without(state.chosen, item.id),
    skipped: state.skipped.filter((id) => id !== item.id),
    note: null,
  }
}

export function hasAnswer(state: QuestionState, item: ChatQuestionItem): boolean {
  return (state.chosen[item.id]?.length ?? 0) > 0 || Boolean(state.typed[item.id]?.trim())
}

function readAnswer(state: QuestionState, item: ChatQuestionItem): string {
  const typed = state.typed[item.id]?.trim()
  return [...(state.chosen[item.id] ?? []), ...(typed ? [typed] : [])].join('、')
}

/** 要记下的那句话由题目和答案拼成，不叫 AI 另写。私密的内容不记。 */
export function describeNote(state: QuestionState, item: ChatQuestionItem): string {
  if (state.note !== null) return state.note
  if (item.secretInput || !hasAnswer(state, item)) return ''
  return `${item.question.replace(/[？?]\s*$/, '')}：${readAnswer(state, item)}`.slice(0, limits.maxMemoryLength)
}

/** 还有没答也没跳过的题就返回它的位置，没有了返回 null。 */
export function findNextQuestion(state: QuestionState, questions: ReadonlyArray<ChatQuestionItem>): number | null {
  for (let step = 1; step < questions.length; step += 1) {
    const index = (state.index + step) % questions.length
    const item = questions[index]
    if (item && !hasAnswer(state, item) && !state.skipped.includes(item.id)) return index
  }
  return null
}

export function skipQuestion(state: QuestionState, item: ChatQuestionItem): QuestionState {
  return { ...state, chosen: without(state.chosen, item.id), typed: without(state.typed, item.id), skipped: [...state.skipped.filter((id) => id !== item.id), item.id], note: null }
}

/** 没答的不写进去，也不替客户选。 */
export function buildAnswer(state: QuestionState, request: Pick<ChatQuestionPromptRequest, 'questions'>): QuestionAnswer {
  const answered = request.questions.filter((item) => hasAnswer(state, item))
  if (answered.length === 0) return { answers: {}, unanswered: true }
  const answers = Object.fromEntries(answered.flatMap((item) => state.chosen[item.id]?.length ? [[item.id, state.chosen[item.id] ?? []]] : []))
  const typed = Object.fromEntries(answered.flatMap((item) => state.typed[item.id]?.trim() ? [[item.id, (state.typed[item.id] ?? '').trim()]] : []))
  const [only] = request.questions
  const note = state.remember && only && request.questions.length === 1 ? describeNote(state, only).trim() : ''
  return { answers, ...(Object.keys(typed).length > 0 && { freeTextAnswers: typed }), ...(note !== '' && { remember: note }) }
}
