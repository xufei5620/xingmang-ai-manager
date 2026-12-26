import type { CompanionDetail, CompanionRunRecord } from '../../../core/companion-contract'
import { useState } from 'react'
import { classNames } from '../../ui/class-names'
import { Button } from '../../ui/controls'
import { Icon } from '../../ui/Icon'
import { PendingTag } from '../../ui/marks'
import { ScrollArea } from '../../ui/ScrollArea'
import { AiMenu, Bird, Notice, Skeleton } from './BotParts'
import { BotSettingsCard, ScheduleCard } from './BotSettingsCard'
import { formatDate, formatWeekday, readRunDate, resolveHeaderActions, resolveNotice, type NoticeAction } from './bot-state'
import { NewsPaper, NewsSettings, NewsWorking } from './NewsBoard'
import { QuestionCard } from './QuestionCard'
import { ResultCard } from './ResultCard'
import { TidyBoard, TidyStart } from './TidyBoard'
import type { BotsActions } from './types'

interface BotDetailProps {
  bot: CompanionDetail
  now: Date
  actions: BotsActions
}

function DetailHeader({ bot, actions }: Omit<BotDetailProps, 'now'>) {
  const { run, pause, resume } = resolveHeaderActions(bot)
  return (
    <header className="bots-header">
      <h1 title={bot.name}>{bot.name}</h1>
      <span className="xm-spacer" />
      {run && <Button onClick={() => actions.onRun(bot.companionId)}><Icon name="refresh-cw" size={16} />立即运行</Button>}
      {pause && <Button title="暂停 Bot" onClick={() => actions.onPause(bot.companionId)}><Icon name="pause" size={16} />暂停</Button>}
      {resume && <Button variant="primary" onClick={() => actions.onResume(bot.companionId)}><Icon name="play" size={16} />恢复运行</Button>}
    </header>
  )
}

function NoticeButton({ action, primary, bot, actions, onAddSource }: { action: NoticeAction; primary: boolean; bot: CompanionDetail; actions: BotsActions; onAddSource(): void }) {
  const variant = primary ? 'primary' as const : 'plain' as const
  const { companionId } = bot
  switch (action) {
    case 'continue': return <Button variant={variant} onClick={() => actions.onContinue(companionId)}>继续</Button>
    case 'stop': return <Button variant={variant} onClick={() => actions.onStop(companionId)}>停止任务</Button>
    case 'recharge': return <Button variant={variant} onClick={actions.onRecharge}>充值</Button>
    case 'change-ai': return <AiMenu ai={bot.ai} options={bot.aiOptions} buttonLabel="更换 AI" onChange={(ai) => actions.onChangeSettings(companionId, { ai })} />
    case 'allow-files': return <Button variant={variant} onClick={() => actions.onDecideNewFiles(companionId, 'allow')}>允许</Button>
    case 'ignore-files': return <Button variant={variant} onClick={() => actions.onDecideNewFiles(companionId, 'ignore')}>忽略</Button>
    case 'add-source': return <Button variant={variant} onClick={onAddSource}>添加来源</Button>
  }
}

function describeRun(run: CompanionRunRecord | null): string {
  const date = readRunDate(run)
  return date ? `${formatDate(date)} ${formatWeekday(date)}` : ''
}

function CustomBody({ bot, actions }: Omit<BotDetailProps, 'now'>) {
  const { question, currentRun, result, history, companionId, state } = bot
  const working = state === 'running' || state === 'queued'
  const skipped = state === 'running' && history[0]?.outcome === 'skipped-still-running'
  const stopped = state === 'stopped' && question !== null
  const stuck = bot.stopReason !== null && bot.stopReason !== 'customer'
  return (
    <>
      {question && !stopped && state !== 'paused' && (
        <>
          <h2 className="bots-question-day">{describeRun(currentRun)}<PendingTag>待回答</PendingTag></h2>
          <QuestionCard key={question.requestId} request={question} restored={bot.questionRestored} onAnswer={(answer) => actions.onAnswer(companionId, answer)} onStop={() => actions.onStop(companionId)} />
        </>
      )}
      {stopped && (
        <div className="bots-stopped">
          <span className="bots-grow"><b>已停止</b><small>{question.questions.length > 1 ? `${question.questions.length} 个问题未回答` : question.questions[0]?.question}</small></span>
          <Button onClick={() => actions.onContinue(companionId)}>回答并继续</Button>
        </div>
      )}
      {working && !skipped && (
        <div className="bots-card bots-result">
          <span className="bots-working">{state === 'queued' ? '排队中' : bot.progress?.currentLabel ?? '进行中'}</span>
          <Skeleton lines={4} />
        </div>
      )}
      {!working && !question && !stuck && result?.kind === 'custom' && <ResultCard result={result} onOpenOutput={(fileId) => actions.onOpenOutput(companionId, fileId)} onPrint={() => actions.onPrint(companionId)} />}
      {history.length > 0 && (
        <>
          <h2 className="bots-heading">历史结果</h2>
          <div className="bots-card bots-rows">
            {history.map((run) => (
              <button key={run.runId} type="button" className="bots-run" onClick={() => actions.onOpenOutput(companionId)}>
                <span className="bots-run-time wide">{describeRun(run)}</span>
                <span className={classNames('bots-grow', !run.outcome.startsWith('completed') && 'faint')}>{run.summary}</span>
              </button>
            ))}
          </div>
        </>
      )}
    </>
  )
}

function NewsBody({ bot, now, settingsOpen, onSettings, actions }: BotDetailProps & { settingsOpen: boolean; onSettings(open: boolean): void }) {
  if (settingsOpen && bot.news) {
    return (
      <>
        <Button variant="quiet" className="bots-return" onClick={() => onSettings(false)}><Icon name="chevron-left" size={16} />返回</Button>
        <NewsSettings news={bot.news} onChange={(change) => actions.onChangeNews(bot.companionId, change)} onNotify={actions.onNotify} />
      </>
    )
  }
  if (bot.state === 'running' || bot.state === 'queued') return <NewsWorking now={now} />
  return (
    <>
      {bot.result?.kind === 'news' && <NewsPaper bot={bot} result={bot.result} actions={actions} />}
      <div className="bots-news-settings"><Button onClick={() => onSettings(true)}><Icon name="sliders-horizontal" size={16} />主题与来源</Button></div>
    </>
  )
}

interface SideProps {
  bot: CompanionDetail
  startsAtLogin: boolean
  actions: BotsActions
}

/** 每日资讯还没设置主题时，右边是第一份的时间和生成按钮。 */
function NewsStart({ bot, startsAtLogin, actions }: SideProps) {
  const { news } = bot
  if (!news) return null
  const ready = news.topics.length > 0 && (news.sites.length > 0 || (news.recommendedSources.available && news.recommendedSources.enabled))
  return (
    <>
      <div className="bots-portrait tall" data-bird={bot.avatar}><Bird avatar={bot.avatar} pose="rest" scale={1.6} /></div>
      <ScheduleCard bot={bot} startsAtLogin={startsAtLogin} onChange={(change) => actions.onChangeSettings(bot.companionId, change)} onStartAtLoginChange={actions.onChangeStartAtLogin} />
      <Button variant="primary" className="bots-first-run" disabled={!ready} onClick={() => actions.onRun(bot.companionId)}>生成首份资讯</Button>
    </>
  )
}

export function BotDetail({ bot, startsAtLogin, now, actions }: BotDetailProps & { startsAtLogin: boolean }) {
  const [settingsOpen, setSettingsOpen] = useState(false)
  const notice = resolveNotice(bot)
  const { result, state, news } = bot
  const plan = result?.kind === 'tidy' ? result : null
  const setup = state === 'setup-required'
  if (bot.kind === 'tidy' && plan === null) return <><DetailHeader bot={bot} actions={actions} /><div className="bots-under-header"><TidyStart bot={bot} actions={actions} /></div></>
  return (
    <>
      <DetailHeader bot={bot} actions={actions} />
      <div className="bots-under-header">
        <div className="bots-columns">
          <div className="bots-main-column">
            <ScrollArea>
              <div className="bots-main-content">
                {notice && !(settingsOpen && bot.kind === 'news') && (
                  <Notice tone={notice.tone} icon={notice.icon} title={notice.title} detail={notice.detail}>
                    {notice.actions.length > 0 && notice.actions.map((action, index) => <NoticeButton key={action} action={action} primary={notice.primary && index === 0} bot={bot} actions={actions} onAddSource={() => setSettingsOpen(true)} />)}
                  </Notice>
                )}
                {bot.kind === 'custom' && <CustomBody bot={bot} actions={actions} />}
                {bot.kind === 'news' && (setup && news
                  ? <NewsSettings news={news} onChange={(change) => actions.onChangeNews(bot.companionId, change)} onNotify={actions.onNotify} />
                  : <NewsBody bot={bot} now={now} settingsOpen={settingsOpen} onSettings={setSettingsOpen} actions={actions} />)}
                {plan && <TidyBoard bot={bot} plan={plan} actions={actions} />}
              </div>
            </ScrollArea>
          </div>
          <div className="bots-side-column">
            <ScrollArea>
              <div className="bots-side-content">{setup && bot.kind === 'news' ? <NewsStart bot={bot} startsAtLogin={startsAtLogin} actions={actions} /> : <BotSettingsCard bot={bot} startsAtLogin={startsAtLogin} actions={actions} />}</div>
            </ScrollArea>
          </div>
        </div>
      </div>
    </>
  )
}
