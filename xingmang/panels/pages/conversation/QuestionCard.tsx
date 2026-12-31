import { useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react'
import type { ChatQuestionItem } from '../../../core/chat-contract'
import { classNames } from '../../ui/class-names'
import { Button, IconButton } from '../../ui/controls'
import { Icon } from '../../ui/Icon'
import { createQuestionDraftStore, type QuestionDraftId } from '../shared/question-drafts'
import { PromptOwner, usePromptGuard, type PromptOwnerProps } from './prompt'
import { acceptsText, answerOf, buildQuestionResponse, chooseOption, findNextQuestion, isAnswered, keepQuestionProgress, skipQuestion, writeText, type QuestionAnswers, type QuestionResponse } from './question-draft'
import './question.css'

export interface QuestionCardProps {
  /** 来自哪一页、哪个对象、哪次请求。预览不填。 */
  draftId?: QuestionDraftId
  questions: ReadonlyArray<ChatQuestionItem>
  /** 答案会交给谁，保密内容下面要写明。 */
  providerName: string
  /** 几个 AI 一起干活时，是谁问的。 */
  owner?: PromptOwnerProps
  /** late 是跳过或过期以后补答的，会当一条新消息发出去。 */
  mode?: 'waiting' | 'late'
  /** 停下来过、答完要接着跑的，按钮写“回答并继续”。 */
  resumes?: boolean
  busy?: boolean
  stopping?: boolean
  /** 按钮左边再放一样东西，例如 Bot 的“以后按此处理”。 */
  children?: ReactNode
  initialAnswers?: QuestionAnswers
  initialIndex?: number
  onSubmit(response: QuestionResponse): void
  onStop(): void
  /** 只有 late 时用。 */
  onCancel?(): void
}

const advanceMilliseconds = 260
const { useQuestionDraft } = createQuestionDraftStore(keepQuestionProgress)

/**
 * AI 停下来问的问题，占的是输入框的位置。什么都不替客户选；没答的如实说没答。
 * 一次提问一张，换一条提问时要换 key。
 */
export function QuestionCard({ draftId, questions, providerName, owner, mode = 'waiting', resumes, busy: submitting, stopping, children, initialAnswers = {}, initialIndex = 0, onSubmit, onStop, onCancel }: QuestionCardProps) {
  const busy = submitting || stopping
  const [{ answers, index }, change, discard] = useQuestionDraft(draftId, questions, { answers: initialAnswers, index: initialIndex })
  const [revealed, setRevealed] = useState(false)
  const advance = useRef<number | undefined>(undefined)
  const { card, isReady } = usePromptGuard()
  const shownIndex = useRef(index)
  const titleId = useId()
  const question = questions[index]

  useEffect(() => () => window.clearTimeout(advance.current), [draftId?.key])

  // 换到下一题时原来那个按钮没了，光标接到新一题的第一项上，键盘才能接着用。
  useLayoutEffect(() => {
    if (shownIndex.current === index) return
    shownIndex.current = index
    const active = document.activeElement
    if (active === document.body || card.current?.contains(active)) card.current?.querySelector<HTMLElement>('.question-option, .question-field input')?.focus({ preventScroll: true })
  }, [card, index])

  if (!question) return null
  const { options, multiSelect, secretInput } = question
  const { selected, text } = answerOf(answers, question)
  const answered = isAnswered(answers, question)
  const next = findNextQuestion(questions, answers, index)
  const textChosen = text.trim() !== '' && (multiSelect || selected.length === 0)

  function show(target: number, current = answers) {
    if (busy) return
    window.clearTimeout(advance.current)
    setRevealed(false)
    change({ index: target, answers: current })
  }

  function finish(current: QuestionAnswers) {
    const following = findNextQuestion(questions, current, index)
    if (following !== undefined) return show(following, current)
    // 补答会作为新消息交给输入框。正在等回答的题要等主程序收下再清，失败了还可以改。
    if (mode === 'late') discard()
    onSubmit(buildQuestionResponse(questions, current))
  }

  function abandon() {
    window.clearTimeout(advance.current)
    // 停止可能失败，等待答清单确认原题消失再清稿。只有取消补答是本地直接放弃。
    if (mode === 'late') {
      discard()
      onCancel?.()
    } else onStop()
  }

  function choose(option: number) {
    if (busy || !question) return
    const updated = chooseOption(answers, question, option)
    change({ index, answers: updated })
    window.clearTimeout(advance.current)
    const following = findNextQuestion(questions, updated, index)
    // 单选选完自动到下一题；最后一题要客户自己点提交。
    if (!multiSelect && isAnswered(updated, question) && following !== undefined) advance.current = window.setTimeout(() => show(following, updated), advanceMilliseconds)
  }

  function write(value: string) {
    if (busy || !question) return
    window.clearTimeout(advance.current)
    change({ index, answers: writeText(answers, question, value) })
  }

  function submit() {
    if (!busy && answered && isReady()) finish(answers)
  }

  function skip() {
    if (busy || !question || !isReady()) return
    finish(skipQuestion(answers, question))
  }

  function onKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    const { target, key, nativeEvent } = event
    // 光标刚落在卡片本身时不算：客户可能还在接着打刚才那句话。
    if (target === card.current || !(target instanceof HTMLElement) || nativeEvent.isComposing || event.ctrlKey || event.metaKey || event.altKey) return
    const rows = [...card.current?.querySelectorAll<HTMLElement>('.question-option') ?? []]
    const typing = target instanceof HTMLInputElement
    if (key === 'Enter' && (typing || (target.matches('.question-option') && (multiSelect || target.getAttribute('aria-checked') === 'true')))) {
      event.preventDefault()
      submit()
    } else if (!typing && /^[1-9]$/.test(key) && Number(key) <= options.length) {
      event.preventDefault()
      rows[Number(key) - 1]?.focus()
      choose(Number(key) - 1)
    } else if (key === 'ArrowDown' || key === 'ArrowUp') {
      const from = rows.findIndex((row) => row.contains(target))
      if (from < 0) return
      event.preventDefault()
      const row = rows[(from + (key === 'ArrowDown' ? 1 : -1) + rows.length) % rows.length]
      ;(row?.querySelector('input') ?? row)?.focus()
    }
  }

  const submitLabel = next !== undefined ? '下一题' : submitting && !stopping ? '正在提交' : mode === 'late' ? '发送' : resumes ? '回答并继续' : '提交'
  const inputProps = { value: text, autoComplete: 'off', maxLength: 2_000, readOnly: busy, onChange: (event: { target: { value: string } }) => write(event.target.value) }
  return (
    <div ref={card} className="conversation-prompt question" role="group" aria-labelledby={titleId} tabIndex={-1} onKeyDown={onKeyDown}>
      {owner && <PromptOwner {...owner} />}
      {questions.length > 1 && (
        <div className="question-steps">
          {questions.map((item, position) => {
            const done = isAnswered(answers, item)
            return <button key={item.id} type="button" className={classNames(done && 'done')} aria-current={position === index ? 'step' : undefined} title={item.question} onClick={() => show(position)}><i>{done ? <Icon name="check" size={12} /> : position + 1}</i><span>{item.header ?? `第 ${position + 1} 题`}</span></button>
          })}
        </div>
      )}
      <div className="question-title"><b id={titleId}>{question.question}</b>{multiSelect && <span>可多选</span>}</div>
      {options.length > 0 ? (
        <div className="question-options" role={multiSelect ? 'group' : 'radiogroup'} aria-labelledby={titleId}>
          {options.map(({ label, description, recommended }, position) => {
            const checked = selected.includes(position)
            return (
              <button key={position} type="button" className="question-option" role={multiSelect ? 'checkbox' : 'radio'} aria-checked={checked} onClick={() => choose(position)}>
                <span className={classNames('question-mark', multiSelect && 'square')}>{checked ? <Icon name="check" size={14} /> : position + 1}</span>
                <span className="xm-spacer"><b>{label}{recommended && <em>推荐</em>}</b>{description && <small>{description}</small>}</span>
              </button>
            )
          })}
          {acceptsText(question) && (
            <label className={classNames('question-option', textChosen && 'chosen')}>
              <span className={classNames('question-mark', multiSelect && 'square')}><Icon name={textChosen ? 'check' : 'pencil'} size={textChosen ? 14 : 13} /></span>
              <input {...inputProps} type={secretInput ? 'password' : 'text'} aria-label="其他答案" placeholder="其他答案" />
            </label>
          )}
        </div>
      ) : (
        <>
          <div className="question-field">
            {secretInput && <Icon name="key-round" size={18} />}
            <input {...inputProps} type={secretInput && !revealed ? 'password' : 'text'} aria-labelledby={titleId} placeholder="请输入" spellCheck={!secretInput} />
            {secretInput && <IconButton icon={revealed ? 'eye-off' : 'eye'} label={revealed ? '隐藏' : '显示'} onClick={() => setRevealed(!revealed)} />}
          </div>
          {secretInput && <div className="question-secret">将发送给 {providerName}，对话中不显示</div>}
        </>
      )}
      <div className="conversation-prompt-actions">
        {mode === 'late' ? <Button variant="quiet" onClick={abandon}>取消</Button> : <Button variant="quiet" disabled={stopping} onClick={abandon}><i className="conversation-stop-mark" />{stopping ? '正在停止' : '停止'}</Button>}
        <span className="xm-spacer" />
        {children}
        {mode === 'waiting' && !question.required && <Button variant="quiet" disabled={stopping} aria-disabled={submitting || undefined} onClick={skip}>跳过</Button>}
        <Button variant="primary" disabled={!answered || stopping} aria-disabled={submitting || undefined} onClick={submit}>{submitLabel}</Button>
      </div>
    </div>
  )
}
