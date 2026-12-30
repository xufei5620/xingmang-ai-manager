import { describe, expect, it } from 'vitest'
import type { ChatQuestionItem } from '../../../core/chat-contract'
import { buildAnswer, chooseOption, createQuestionState, describeNote, findNextQuestion, keepBotProgress, skipQuestion, typeAnswer } from './question-state'

const single: ChatQuestionItem = { id: 'a', question: '是否计入销售额？', multiSelect: false, allowFreeText: true, options: [{ label: '不计入' }, { label: '计入', recommended: true }] }
const multiple: ChatQuestionItem = { id: 'b', question: '包含哪些？', multiSelect: true, allowFreeText: true, options: [{ label: '甲' }, { label: '乙' }] }

describe('question answers', () => {
  it('keeps only the non-private answers and meaningful progress across visits', () => {
    const secret = { ...single, secretInput: true }
    const ordinary = typeAnswer(chooseOption(createQuestionState(), multiple, '乙'), multiple, '补充')
    const state = { ...typeAnswer(ordinary, secret, '不应保留'), index: 1, remember: true, note: '不能记' }
    expect(keepBotProgress(state, [secret, multiple])).toEqual({ ...ordinary, index: 1 })
    expect(keepBotProgress({ ...state, index: 0 }, [secret])).toBeUndefined()
    expect(keepBotProgress(typeAnswer(createQuestionState(), single, ''), [single])).toBeUndefined()
    expect(keepBotProgress({ ...createQuestionState(), index: 1 }, [single, multiple])).toBeUndefined()
    const remember = { ...createQuestionState(), remember: true }
    expect(keepBotProgress(remember, [single])).toEqual(remember)
  })

  it('reports an unanswered question instead of choosing the recommended option', () => {
    expect(buildAnswer(createQuestionState(), { questions: [single] })).toEqual({ answers: {}, unanswered: true })
    expect(buildAnswer(skipQuestion(chooseOption(createQuestionState(), single, '计入'), single), { questions: [single] })).toEqual({ answers: {}, unanswered: true })
  })

  it('never sends both an option and typed text for a single choice', () => {
    const typed = typeAnswer(chooseOption(createQuestionState(), single, '计入'), single, ' 按月算 ')
    expect(buildAnswer(typed, { questions: [single] })).toEqual({ answers: {}, freeTextAnswers: { a: '按月算' } })
    expect(buildAnswer(chooseOption(typed, single, '不计入'), { questions: [single] })).toEqual({ answers: { a: ['不计入'] } })
  })

  it('keeps several options in the order they are listed', () => {
    const state = chooseOption(chooseOption(createQuestionState(), multiple, '乙'), multiple, '甲')
    expect(buildAnswer(state, { questions: [multiple] })).toEqual({ answers: { b: ['甲', '乙'] } })
  })

  it('remembers only after the switch is on, with the sentence the customer saw', () => {
    const chosen = chooseOption(createQuestionState(), single, '不计入')
    expect(buildAnswer(chosen, { questions: [single] })).not.toHaveProperty('remember')
    const remembering = { ...chosen, remember: true }
    expect(describeNote(remembering, single)).toBe('是否计入销售额：不计入')
    expect(buildAnswer({ ...remembering, note: '调货不算销售' }, { questions: [single] }).remember).toBe('调货不算销售')
  })

  it('drops an edited sentence when the answer changes', () => {
    const edited = { ...chooseOption(createQuestionState(), single, '不计入'), remember: true, note: '旧的' }
    expect(describeNote(chooseOption(edited, single, '计入'), single)).toBe('是否计入销售额：计入')
  })

  it('does not write a secret into memory', () => {
    const secret: ChatQuestionItem = { ...single, options: [], secretInput: true }
    const state = { ...typeAnswer(createQuestionState(), secret, 'hidden'), remember: true }
    expect(buildAnswer(state, { questions: [secret] })).not.toHaveProperty('remember')
  })

  it('goes to the next question that is neither answered nor skipped', () => {
    expect(findNextQuestion(createQuestionState(), [single, multiple])).toBe(1)
    expect(findNextQuestion(skipQuestion(createQuestionState(), multiple), [single, multiple])).toBeNull()
    expect(findNextQuestion(createQuestionState(), [single])).toBeNull()
  })
})
