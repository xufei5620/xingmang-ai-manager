import type { ChatQuestionItem } from '../../../core/chat-contract'

/** 客户在一题上填到哪了。选项按次序号记，两个选项同名也分得清。 */
export interface QuestionAnswer {
  selected: ReadonlyArray<number>
  text: string
  skipped?: boolean
}

export type QuestionAnswers = Readonly<Record<string, QuestionAnswer>>

interface QuestionProgress {
  answers: QuestionAnswers
  index: number
}

/** 保密题只在眼前的卡片上填写，换页后需要重填。同一组里别的答案和进度照常留下。 */
export function keepQuestionProgress({ answers, index }: QuestionProgress, questions: readonly ChatQuestionItem[]): QuestionProgress | undefined {
  const kept = questions.flatMap(({ id, secretInput }) => {
    const answer = answers[id]
    return !secretInput && answer && (answer.selected.length || answer.text || answer.skipped) ? [[id, answer] as const] : []
  })
  return kept.length ? { index, answers: Object.fromEntries(kept) } : undefined
}

export interface QuestionResponse {
  answers: Readonly<Record<string, ReadonlyArray<string>>>
  freeTextAnswers?: Readonly<Record<string, string>>
  /** 一题都没答。 */
  unanswered?: true
}

const emptyAnswer: QuestionAnswer = { selected: [], text: '' }

export function answerOf(answers: QuestionAnswers, question: ChatQuestionItem): QuestionAnswer {
  return answers[question.id] ?? emptyAnswer
}

/** 没有选项的题只能自己写。 */
export function acceptsText({ options, allowFreeText }: ChatQuestionItem): boolean {
  return options.length === 0 || allowFreeText === true
}

export function isAnswered(answers: QuestionAnswers, question: ChatQuestionItem): boolean {
  const { selected, text } = answerOf(answers, question)
  return selected.length > 0 || (acceptsText(question) && text.trim() !== '')
}

export function chooseOption(answers: QuestionAnswers, question: ChatQuestionItem, option: number): QuestionAnswers {
  const { selected, text } = answerOf(answers, question)
  const chosen = selected.includes(option)
  const next = question.multiSelect
    ? { selected: chosen ? selected.filter((index) => index !== option) : [...selected, option].sort((left, right) => left - right), text }
    : { selected: chosen ? [] : [option], text: '' }
  return { ...answers, [question.id]: next }
}

/** 单选题自己写了就不能再算选了哪个，两样一起交上去工具分不清。 */
export function writeText(answers: QuestionAnswers, question: ChatQuestionItem, text: string): QuestionAnswers {
  const { selected } = answerOf(answers, question)
  return { ...answers, [question.id]: { selected: question.multiSelect || text.trim() === '' ? selected : [], text } }
}

export function skipQuestion(answers: QuestionAnswers, question: ChatQuestionItem): QuestionAnswers {
  return { ...answers, [question.id]: { ...emptyAnswer, skipped: true } }
}

/** 从眼前这一题往后找还没处理的，找完一圈都没有就是可以交了。 */
export function findNextQuestion(questions: ReadonlyArray<ChatQuestionItem>, answers: QuestionAnswers, current: number): number | undefined {
  for (let step = 1; step < questions.length; step += 1) {
    const index = (current + step) % questions.length
    const question = questions[index]
    if (question && !isAnswered(answers, question) && !answers[question.id]?.skipped) return index
  }
  return undefined
}

/** 没答的题留空，由主程序如实告诉工具“没有回答”，不替客户选推荐的那个。 */
export function buildQuestionResponse(questions: ReadonlyArray<ChatQuestionItem>, answers: QuestionAnswers): QuestionResponse {
  const selected: [string, ReadonlyArray<string>][] = []
  const texts: [string, string][] = []
  for (const question of questions) {
    const answer = answerOf(answers, question)
    const labels = answer.selected.flatMap((index) => question.options[index]?.label ?? [])
    if (labels.length > 0) selected.push([question.id, labels])
    if (acceptsText(question) && answer.text.trim() !== '' && (question.multiSelect || labels.length === 0)) texts.push([question.id, answer.text.trim()])
  }
  if (selected.length === 0 && texts.length === 0) return { answers: {}, unanswered: true }
  return { answers: Object.fromEntries(selected), ...(texts.length > 0 ? { freeTextAnswers: Object.fromEntries(texts) } : {}) }
}

export interface QuestionRecordEntry {
  question: string
  /** 多题时每题的简称。 */
  header?: string
  /** 没有就是跳过了。保密的那一题这里只会是“已填写”，内容不留。 */
  answer?: string
  secret?: boolean
}

/** 答完以后留在对话里的样子。 */
export function buildRecordEntries(questions: ReadonlyArray<ChatQuestionItem>, { answers, freeTextAnswers }: QuestionResponse): ReadonlyArray<QuestionRecordEntry> {
  return questions.map(({ id, question, header, secretInput }) => {
    const parts = [...answers[id] ?? [], ...freeTextAnswers?.[id] !== undefined ? [freeTextAnswers[id]] : []]
    const answer = parts.length === 0 ? undefined : secretInput ? '已填写' : parts.join('、')
    return { question, header, answer, ...(secretInput ? { secret: true } : {}) }
  })
}

/** 过后再答的只能当一条新消息发出去，那条消息会留在对话里，所以带保密内容的题不能走这条路。 */
export function canAnswerLater(questions: ReadonlyArray<ChatQuestionItem>): boolean {
  return questions.length > 0 && !questions.some(({ secretInput }) => secretInput)
}

/** 过后再答时发出去的那句话。没答的不写。 */
export function writeLateAnswer(questions: ReadonlyArray<ChatQuestionItem>, response: QuestionResponse): string {
  return buildRecordEntries(questions.filter(({ secretInput }) => !secretInput), response)
    .flatMap(({ question, answer }) => answer === undefined ? [] : [`${question.replace(/[？?]\s*$/, '')}：${answer}`])
    .join('\n')
}
