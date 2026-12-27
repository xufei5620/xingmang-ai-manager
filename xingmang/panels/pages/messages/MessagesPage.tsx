import { useState } from 'react'
import { MessageIcon } from '../../app/MessagesPanel'
import { PageHeader } from '../../app/PageHeader'
import type { BackTarget } from '../../ui/BackButton'
import { classNames } from '../../ui/class-names'
import { Button, Segmented, type SegmentedOption } from '../../ui/controls'
import { Icon } from '../../ui/Icon'
import { ScrollArea } from '../../ui/ScrollArea'
import { PageEmpty, PageStatus } from '../shared/PageStatus'
import { groupMessages, type MessageCategory, type MessageEntry, type MessageFilter } from './message-list'
import './message-center.css'

export type MessagesState =
  | { status: 'loading' }
  | { status: 'failed' }
  | { status: 'ready'; entries: ReadonlyArray<MessageEntry> }

export interface MessagesPageProps {
  state: MessagesState
  back?: BackTarget
  /** 现在有来源的几类。不给就全部显示。 */
  categories?: ReadonlyArray<MessageCategory>
  /** 打开这条消息说的那件事，同时算已读。 */
  onOpen(id: string): void
  onReadAll(): void
  onReload(): void
  /** 设置里的通知那一页没开放时不给。 */
  onNotificationSettings?(): void
  /** 只有截图比对时才给，平时用电脑的时间。 */
  now?(): Date
}

const filters: ReadonlyArray<SegmentedOption<MessageFilter>> = [
  { value: 'all', label: '全部' },
  { value: 'waiting', label: '待确认' },
  { value: 'task', label: '任务' },
  { value: 'billing', label: '账单' },
  { value: 'announcement', label: '公告' },
]

export function MessagesPage({ state, back, categories, onOpen, onReadAll, onReload, onNotificationSettings, now = () => new Date() }: MessagesPageProps) {
  const [chosen, setFilter] = useState<MessageFilter>('all')
  const options = filters.filter(({ value }) => value === 'all' || !categories || categories.includes(value))
  const filter = options.some(({ value }) => value === chosen) ? chosen : 'all'
  const entries = state.status === 'ready' ? state.entries : []
  const groups = groupMessages(entries, filter, now())

  return (
    <div className="message-center">
      <PageHeader title="消息中心" back={back}>
        {onNotificationSettings && <Button variant="quiet" onClick={onNotificationSettings}><Icon name="settings-2" size={16} />通知设置</Button>}
        <Button disabled={!entries.some(({ unread }) => unread)} onClick={onReadAll}>全部标为已读</Button>
      </PageHeader>
      <div className="message-center-filters"><Segmented<MessageFilter> label="分类" options={options} value={filter} onChange={setFilter} /></div>
      <div className="message-center-body">
        <ScrollArea>
          {state.status !== 'ready'
            ? <PageStatus loading="正在读取消息" failure={state.status === 'failed' ? '消息读取失败' : undefined} onRetry={onReload} />
            : (
                <div className="message-center-list">
                  {groups.length === 0 && <div className="message-center-empty"><PageEmpty title="暂无消息" imageHeight={150} /></div>}
                  {groups.map(({ dayLabel, rows }) => (
                    <section key={dayLabel} aria-label={dayLabel}>
                      <h2>{dayLabel}</h2>
                      {rows.map(({ entry, timeLabel }) => (
                        <button key={entry.id} type="button" className={classNames('message-center-row', entry.unread && 'unread')} onClick={() => onOpen(entry.id)}>
                          {entry.unread && <i role="img" aria-label="未读" />}
                          <MessageIcon message={entry} large />
                          <span className="xm-spacer"><b>{entry.title}</b><small>{entry.detail}</small></span>
                          <time dateTime={entry.at}>{timeLabel}</time>
                          <Icon name="chevron-right" size={16} />
                        </button>
                      ))}
                    </section>
                  ))}
                </div>
              )}
        </ScrollArea>
      </div>
    </div>
  )
}
