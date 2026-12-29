import { memo, useMemo, useState } from 'react'
import type { ChatMessageRecord } from '../../../core/chat-contract'
import { Button, Segmented, type SegmentedOption } from '../../ui/controls'
import { Icon } from '../../ui/Icon'
import { ScrollArea } from '../../ui/ScrollArea'
import { ChangeRow, type FileChangesProps } from './FileChanges'
import type { QuestionLogEntry } from './question-log'
import { buildTurn, sameMessages, type TurnGroup } from './transcript'
import { Item, type TranscriptActions } from './TranscriptView'
import type { CollectedChanges } from './work-panel'

type PanelTab = 'files' | 'process'

interface WorkPanelProps extends Pick<FileChangesProps, 'diffs' | 'isSystemOpenable'> {
  turns: ReadonlyArray<TurnGroup>
  changes: CollectedChanges
  activeTurnId?: string
  questionsByTurn: ReadonlyMap<string, ReadonlyArray<QuestionLogEntry>>
  actions: TranscriptActions
  /** 更早的内容读到哪一步。都读完了不给。 */
  earlier?: 'idle' | 'loading' | 'failed'
  earlierMessage?: string
  onLoadEarlier?(): void
}

const tabs: ReadonlyArray<SegmentedOption<PanelTab>> = [{ value: 'files', label: '文件' }, { value: 'process', label: '过程' }]

interface TurnProcessProps {
  turnId: string
  messages: ReadonlyArray<ChatMessageRecord>
  active: boolean
  questions?: ReadonlyArray<QuestionLogEntry>
  actions: TranscriptActions
}

function TurnSteps({ turnId, messages, active, questions, actions }: TurnProcessProps) {
  const { user, process, items } = useMemo(() => buildTurn({ turnId, messages }, { active, questions }), [active, messages, questions, turnId])
  // 问过什么、说过什么在左边看，这里只列做了哪些事。
  const steps = [...process, ...items].filter(({ type }) => type !== 'text' && type !== 'question')
  if (steps.length === 0) return null
  return (
    <section className="conversation-panel-turn">
      {user && <b title={user.content}>{user.content}</b>}
      {steps.map((item) => <Item key={item.key} item={item} actions={actions} />)}
    </section>
  )
}

/** 出字时前面几轮都没变，不跟着重画。 */
const TurnProcess = memo(TurnSteps, (previous, next) => previous.turnId === next.turnId && previous.active === next.active && previous.questions === next.questions && previous.actions === next.actions && sameMessages(previous.messages, next.messages))

/** 对话右边那一块：整段对话改过的文件，和每一轮做了什么。 */
export function WorkPanel({ turns, changes, activeTurnId, questionsByTurn, actions, earlier, earlierMessage, onLoadEarlier, ...rest }: WorkPanelProps) {
  const [tab, setTab] = useState<PanelTab>('files')
  return (
    <aside className="conversation-panel" aria-label="文件和过程">
      <header>
        <Segmented<PanelTab> label="文件和过程" options={tabs} value={tab} onChange={setTab} />
        <span className="xm-spacer" />
        {actions.onOpenFolder && <Button onClick={actions.onOpenFolder}><Icon name="folder-open" size={16} />打开文件夹</Button>}
      </header>
      <div className="conversation-panel-body">
        <ScrollArea key={tab}>
          <div className="conversation-panel-list">
            {tab === 'files'
              ? <>{changes.items.map((item) => <ChangeRow key={item.changeId} item={item} {...rest} {...actions} />)}{!changes.complete && <div className="conversation-file note">可能还有其他改动</div>}</>
              : turns.map(({ turnId, messages }) => <TurnProcess key={turnId} turnId={turnId} messages={messages} active={turnId === activeTurnId} questions={questionsByTurn.get(turnId)} actions={actions} />)}
            {earlier && <div className="conversation-file note" role="status">
              <span>{earlier === 'loading' ? '正在读取较早的内容' : earlierMessage ?? '较早的内容未显示'}</span>
              <span className="xm-spacer" />
              {earlier !== 'loading' && onLoadEarlier && <Button small onClick={onLoadEarlier}>{earlier === 'failed' ? '重新读取' : '读取'}</Button>}
            </div>}
          </div>
        </ScrollArea>
      </div>
    </aside>
  )
}
