import type { ChatQuestionPromptRequest } from '../../../core/chat-contract'
import { useId, useRef, type KeyboardEvent } from 'react'
import { classNames } from '../../ui/class-names'
import { Button, Switch } from '../../ui/controls'
import { Icon } from '../../ui/Icon'
import { createQuestionDraftStore, type QuestionDraftId } from '../shared/question-drafts'
import { ActionButton, usePending } from './ActionButton'
import { limits } from './bot-state'
import { buildAnswer, chooseOption, createQuestionState, describeNote, findNextQuestion, hasAnswer, keepBotProgress, skipQuestion, typeAnswer, type QuestionAnswer, type QuestionState } from './question-state'

interface QuestionCardProps {
  draftId?: QuestionDraftId
  request: ChatQuestionPromptRequest
  /** 星芒重新打开以后还没答的，按钮写“回答并继续”。 */
  restored: boolean
  initialState?: QuestionState
  onAnswer(answer: QuestionAnswer): unknown
  onStop(): unknown
}

const { useQuestionDraft } = createQuestionDraftStore(keepBotProgress)

/** 没人看着时 AI 停下来问的那一题。没答就是没答，不替客户选。 */
export function QuestionCard({ draftId, request, restored, initialState, onAnswer, onStop }: QuestionCardProps) {
  const { questions } = request
  const [state, setState, discard] = useQuestionDraft(draftId, questions, initialState ?? createQuestionState())
  const [pending, run] = usePending()
  const titleId = useId()
  const card = useRef<HTMLDivElement>(null)
  const item = questions[state.index]
  if (!item) return null
  const typed = state.typed[item.id] ?? ''
  const chosen = state.chosen[item.id] ?? []
  const answered = hasAnswer(state, item)
  const next = findNextQuestion(state, questions)
  // 几道题一起问的，答案拼不成一句能看明白的话，就不给“以后按此处理”。
  const canRemember = questions.length === 1 && !item.secretInput
  const mark = classNames('bots-question-mark', item.multiSelect && 'square')

  async function finish(result: unknown) {
    if (await result !== false) discard()
  }

  function advance(after: QuestionState) {
    const index = findNextQuestion(after, questions)
    if (index === null) run(() => finish(onAnswer(buildAnswer(after, request))))
    else setState({ ...after, index })
  }

  function submit() {
    if (answered) advance(state)
  }

  /** 数字键选、上下键移动、回车提交。光标进了卡片才管用，正在别处打字时不会误答。 */
  function handleKeys(event: KeyboardEvent<HTMLDivElement>) {
    if (event.nativeEvent.isComposing || event.ctrlKey || event.metaKey || event.altKey || !item) return
    const target = event.target as HTMLElement
    const typing = target.matches('input, textarea')
    if (event.key === 'Enter' && (typing || (target.matches('[role="radio"], [role="checkbox"]') && target.getAttribute('aria-checked') === 'true'))) {
      event.preventDefault()
      submit()
      return
    }
    const choices = [...(card.current?.querySelectorAll<HTMLElement>('.bots-question-option') ?? [])]
    const option = typing ? undefined : item.options[Number(event.key) - 1]
    if (option) {
      event.preventDefault()
      choices[Number(event.key) - 1]?.focus()
      setState(chooseOption(state, item, option.label))
      return
    }
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return
    const index = choices.findIndex((choice) => choice.contains(target))
    if (index < 0) return
    event.preventDefault()
    const moved = choices[(index + (event.key === 'ArrowDown' ? 1 : -1) + choices.length) % choices.length]
    const focusable = moved?.querySelector('input') ?? moved
    focusable?.focus()
  }

  return (
    <div ref={card} className="bots-card bots-question" role="group" aria-labelledby={titleId} onKeyDown={handleKeys}>
      {questions.length > 1 && (
        <div className="bots-question-steps">
          {questions.map((question, index) => (
            <button key={question.id} type="button" className={classNames(hasAnswer(state, question) && 'done')} aria-current={index === state.index ? 'step' : undefined} onClick={() => setState({ ...state, index })}>
              <i>{hasAnswer(state, question) ? <Icon name="check" size={12} /> : index + 1}</i>
              {question.header ?? `第 ${index + 1} 题`}
            </button>
          ))}
        </div>
      )}
      <div className="bots-question-title">
        <b id={titleId}>{item.question}</b>
        {item.multiSelect && <span>可多选</span>}
      </div>
      <div className="bots-question-options" role={item.multiSelect ? 'group' : 'radiogroup'} aria-labelledby={titleId}>
        {item.options.map((option, index) => {
          const selected = chosen.includes(option.label)
          return (
            <button key={option.label} type="button" className={classNames('bots-question-option', selected && 'selected')} role={item.multiSelect ? 'checkbox' : 'radio'} aria-checked={selected} onClick={() => setState(chooseOption(state, item, option.label))}>
              <span className={mark}>{selected ? <Icon name="check" size={14} /> : index + 1}</span>
              <span className="bots-grow">
                <b>{option.label}{option.recommended && <em>推荐</em>}</b>
                {option.description && <small>{option.description}</small>}
              </span>
            </button>
          )
        })}
        {(item.allowFreeText || item.options.length === 0) && (
          <label className={classNames('bots-question-option', typed.trim() !== '' && 'selected')}>
            <span className={mark}><Icon name={typed.trim() ? 'check' : 'pencil'} size={typed.trim() ? 14 : 13} /></span>
            <input className="bots-grow" type={item.secretInput ? 'password' : 'text'} autoComplete="off" aria-label={item.options.length > 0 ? '其他答案' : item.question} placeholder={item.options.length > 0 ? '其他答案' : '请输入'} value={typed} onChange={(event) => setState(typeAnswer(state, item, event.target.value))} />
          </label>
        )}
      </div>
      {canRemember && state.remember && (
        <label className="bots-question-note">
          <span>写入记忆</span>
          <textarea rows={1} maxLength={limits.maxMemoryLength} disabled={!answered} placeholder="选择答案后生成" value={describeNote(state, item)} onChange={(event) => setState({ ...state, note: event.target.value.replace(/\n/g, '') })} />
          {answered && <Icon name="pencil" size={14} />}
        </label>
      )}
      <div className="bots-question-actions">
        <ActionButton variant="quiet" onAction={() => finish(onStop())}><i className="bots-stop-mark" />停止</ActionButton>
        <span className="xm-spacer" />
        {canRemember && (
          <span className="bots-question-remember">
            <Switch checked={state.remember} label="以后按此处理" onChange={(remember) => setState({ ...state, remember, note: null })} />
            以后按此处理
          </span>
        )}
        {!item.required && <Button variant="quiet" disabled={pending} onClick={() => advance(skipQuestion(state, item))}>跳过</Button>}
        <Button variant="primary" disabled={!answered || pending} onClick={submit}>{next !== null ? '下一题' : restored ? '回答并继续' : '提交'}</Button>
      </div>
    </div>
  )
}
