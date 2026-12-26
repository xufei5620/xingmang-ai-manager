import type { CompanionDetail, CompanionNewsResult } from '../../../core/companion-contract'
import { useRef, useState, type KeyboardEvent } from 'react'
import { classNames } from '../../ui/class-names'
import { Button, IconButton, Switch } from '../../ui/controls'
import { Icon } from '../../ui/Icon'
import type { ToastMessage } from '../../ui/Toast'
import { SettingRow, SiteRows, Skeleton } from './BotParts'
import { addTopic, formatClock, limits } from './bot-state'
import type { ActionResult, BotsActions, NewsChange } from './types'

const weekdays = ['星期日', '星期一', '星期二', '星期三', '星期四', '星期五', '星期六']

function Masthead({ date, note, working }: { date: Date; note?: string; working?: boolean }) {
  return (
    <div className="bots-masthead">
      <strong>{date.getDate()}</strong>
      <div>
        <b>{date.getMonth() + 1} 月，{weekdays[date.getDay()]}</b>
        {working && <span className="bots-working">检索中</span>}
        {note && <span><Icon name="power" size={14} />{note}</span>}
      </div>
    </div>
  )
}

export function NewsWorking({ now }: { now: Date }) {
  return <div className="bots-card bots-news"><Masthead date={now} working /><Skeleton lines={7} /></div>
}

interface NewsPaperProps {
  bot: CompanionDetail
  result: CompanionNewsResult
  actions: BotsActions
}

/** 每日资讯：像一张小报，每条都能看到原文里的那一句。 */
export function NewsPaper({ bot, result, actions }: NewsPaperProps) {
  const { currentRun, companionId } = bot
  const late = currentRun?.outcome === 'completed-late' && currentRun.startedAt ? `${formatClock(new Date(currentRun.startedAt))} 补充生成` : undefined
  return (
    <div className="bots-card bots-news">
      <Masthead date={new Date(`${result.date}T00:00:00`)} note={late} />
      {result.items.length === 0 && <p className="bots-empty">今天没有找到相关资讯</p>}
      <div className="bots-news-grid">
        {result.items.map((item, index) => (
          <article key={item.itemId} className={classNames(index === 0 && 'lead', item.reduced && 'reduced')}>
            <small>{item.topic}</small>
            <h2>{item.title}</h2>
            <p>{item.summary}</p>
            <div>
              <button type="button" className="bots-source" title={`原文摘录：${item.quote}`} onClick={() => actions.onOpenNewsSource(companionId, item.itemId)}>{item.sourceName}<Icon name="arrow-up-right" size={14} /></button>
              <span className="xm-spacer" />
              <IconButton icon="thumbs-down" iconSize={15} label="减少此类内容" aria-pressed={item.reduced} onClick={() => actions.onReduceNews(companionId, item.itemId, !item.reduced)} />
            </div>
          </article>
        ))}
      </div>
    </div>
  )
}

interface NewsSettingsProps {
  news: NonNullable<CompanionDetail['news']>
  onChange(change: NewsChange): ActionResult
  onNotify(message: ToastMessage): void
}

export function NewsSettings({ news, onChange, onNotify }: NewsSettingsProps) {
  const [topic, setTopic] = useState('')
  const input = useRef<HTMLInputElement>(null)
  const { topics, sites, recommendedSources } = news
  function commitTopic() {
    const next = addTopic(topics, topic)
    if (next !== topics) onChange({ topics: next })
    else if (topics.length >= limits.maxTopics && topic.trim()) onNotify({ text: `最多添加 ${limits.maxTopics} 个主题` })
    setTopic('')
  }
  function handleKeys(event: KeyboardEvent<HTMLInputElement>) {
    if (event.nativeEvent.isComposing) return
    if (event.key === 'Enter') {
      event.preventDefault()
      commitTopic()
    } else if (event.key === 'Backspace' && !event.repeat && topic === '' && topics.length > 0) onChange({ topics: topics.slice(0, -1) })
  }
  return (
    <>
      <h2 className="bots-heading first">关注主题</h2>
      <div className="bots-card bots-topics">
        {topics.map((name) => (
          <span key={name} className="bots-pill">
            {name}
            <button type="button" title="移除" aria-label={`移除 ${name}`} onClick={() => {
              onChange({ topics: topics.filter((other) => other !== name) })
              input.current?.focus()
            }}><Icon name="x" size={13} /></button>
          </span>
        ))}
        <input ref={input} autoComplete="off" maxLength={limits.maxTopicLength} aria-label="添加主题" placeholder={topics.length > 0 ? '添加主题' : '例如：陶艺'} value={topic} onChange={(event) => setTopic(event.target.value)} onKeyDown={handleKeys} onBlur={commitTopic} />
      </div>
      <h2 className="bots-heading">资讯来源</h2>
      <div className="bots-card bots-settings">
        {recommendedSources.available && (
          <SettingRow icon="rss" title="推荐来源">
            <Switch checked={recommendedSources.enabled} label="使用推荐来源" onChange={(recommendedSourcesEnabled) => onChange({ recommendedSourcesEnabled })} />
          </SettingRow>
        )}
        <SiteRows sites={sites} onAdd={(addSite) => onChange({ addSite })} onRemove={(removeSiteId) => onChange({ removeSiteId })} onNotify={onNotify} />
      </div>
    </>
  )
}
