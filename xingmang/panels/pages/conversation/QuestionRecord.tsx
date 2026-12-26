import { Button } from '../../ui/controls'
import { Icon } from '../../ui/Icon'
import type { QuestionRecordEntry } from './question-draft'
import './question.css'

interface QuestionRecordProps {
  entries: ReadonlyArray<QuestionRecordEntry>
  /** 能补答才给。 */
  onSupplement?(): void
  /** 这一轮还没做完，等它停下来才能补。 */
  busy?: boolean
}

/** 答完以后留在对话里的一块，靠右，跟客户自己说的话一样。 */
export function QuestionRecord({ entries, onSupplement, busy }: QuestionRecordProps) {
  const skipped = entries.every(({ answer }) => answer === undefined)
  // 全跳过时只留第一题，免得一连串“已跳过”。
  const shown = skipped ? entries.slice(0, 1) : entries
  const several = shown.length > 1
  return (
    <div className="question-record">
      <dl className={several ? 'several' : undefined}>
        {shown.map(({ question, header, answer, secret }, index) => (
          <div key={index}>
            <dt title={several ? question : undefined}>{several ? header ?? question : question}</dt>
            <dd className={answer === undefined ? 'skipped' : undefined}>{secret && answer !== undefined && <Icon name="lock" size={14} />}{answer ?? '已跳过'}</dd>
          </div>
        ))}
      </dl>
      {onSupplement && <Button variant="quiet" disabled={busy} title={busy ? '本轮结束后可补充' : undefined} onClick={onSupplement}>补充回答</Button>}
    </div>
  )
}

interface UnansweredQuestionProps {
  questions: ReadonlyArray<{ question: string }>
  byCustomer: boolean
  onAnswer?(): void
}

/** 没等到回答就停下来的那次提问。 */
export function UnansweredQuestion({ questions, byCustomer, onAnswer }: UnansweredQuestionProps) {
  return (
    <div className="question-expired" role="status">
      <span className="xm-spacer"><b>{byCustomer ? '已停止' : '提问已过期'}</b><small>{questions.length > 1 ? `${questions.length} 个问题未回答` : questions[0]?.question}</small></span>
      {onAnswer && <Button onClick={onAnswer}>回答并继续</Button>}
    </div>
  )
}
