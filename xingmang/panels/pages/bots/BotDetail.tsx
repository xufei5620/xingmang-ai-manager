import type { CompanionDetail, CompanionRunRecord } from '../../../core/companion-contract'
import { useEffect, useRef, useState, type ReactNode } from 'react'
import { classNames } from '../../ui/class-names'
import { Button } from '../../ui/controls'
import { isRepeatedClick } from '../../ui/deliberate-click'
import { Icon } from '../../ui/Icon'
import { PendingTag } from '../../ui/marks'
import { ScrollArea } from '../../ui/ScrollArea'
import { ActionButton, usePending } from './ActionButton'
import { AiMenu, Notice, Skeleton } from './BotParts'
import { BotSettingsCard, ChangeFolderButton } from './BotSettingsCard'
import { describeOlderResult, formatDate, formatWeekday, readRunDate, resolveHeaderActions, resolveNotice, resolvePresetSchedule, type NoticeAction } from './bot-state'
import { NewsPaper, NewsSettings, NewsWorking } from './NewsBoard'
import { QuestionCard } from './QuestionCard'
import { useQuestionDraftKeys } from '../shared/question-drafts'
import { ResultCard } from './ResultCard'
import { TidyBoard, TidyStart } from './TidyBoard'
import type { ActionResult, BotsActions } from './types'

interface BotDetailProps {
  bot: CompanionDetail
  now: Date
  actions: BotsActions
}

interface HeaderButtonProps {
  replaces: boolean
  settlingTitle: string
  title?: string
  primary?: boolean
  children: ReactNode
  onAction(): ActionResult
}

/** 恢复顶替暂停，立即运行与停止互换。两下都报单击时也挡住第二下，键盘和刚打开的 Bot 照常响应。 */
function HeaderButton({ replaces, settlingTitle, title, primary, children, onAction }: HeaderButtonProps) {
  const [pending, run] = usePending()
  // 只看按钮刚出现时顶替了谁，点击旁边的按钮不能打断计时。
  const [replaced] = useState(replaces)
  const [readyAt, setReadyAt] = useState(replaced ? Infinity : -Infinity)
  const pressedWhileSettling = useRef(false)
  useEffect(() => {
    if (!replaced) return
    // 和 useDeliberateClick 一样，画出来再等半秒。外观和鼠标共用一个时间点，卡住时排队的点击也按点下的时间算。
    let timer: number | undefined
    let frame = requestAnimationFrame(() => {
      frame = requestAnimationFrame(() => {
        timer = window.setTimeout(() => setReadyAt(performance.now()), 500)
      })
    })
    return () => {
      cancelAnimationFrame(frame)
      window.clearTimeout(timer)
    }
  }, [replaced])
  const settling = readyAt === Infinity
  return (
    <Button
      variant={primary ? 'primary' : 'plain'}
      className={settling ? 'settling' : undefined}
      title={settling ? settlingTitle : title}
      disabled={pending}
      aria-busy={pending || undefined}
      onPointerDown={(event) => {
        // click 的时间是松手时。按住期间即使按钮亮起，这一次也不能生效。
        if (event.isPrimary && event.button === 0) pressedWhileSettling.current = event.timeStamp < readyAt
      }}
      onClick={(event) => {
        if (replaced && event.detail !== 0 && (pressedWhileSettling.current || isRepeatedClick(event) || event.timeStamp < readyAt)) return
        run(onAction)
      }}
    >{children}</Button>
  )
}

function DetailHeader({ bot, actions }: Omit<BotDetailProps, 'now'>) {
  const { run, pause, resume } = resolveHeaderActions(bot)
  const working = bot.state === 'running' || bot.state === 'queued'
  // 现成的 Bot 自动运行默认关着，没有计划可暂停。
  const planned = bot.kind === 'custom' || resolvePresetSchedule(bot).enabled
  const [lastAction, setLastAction] = useState<'pause' | 'stop' | 'run' | 'resume' | null>(null)
  function choose(action: 'pause' | 'stop' | 'run' | 'resume'): ActionResult {
    setLastAction(action)
    switch (action) {
      case 'pause': return actions.onPause(bot.companionId)
      case 'stop': return actions.onStop(bot.companionId)
      case 'run': return actions.onRun(bot.companionId)
      case 'resume': return actions.onResume(bot.companionId)
    }
  }
  return (
    <header className="bots-header">
      <h1 title={bot.name}>{bot.name}</h1>
      <span className="xm-spacer" />
      {run && bot.kind === 'custom' && <HeaderButton replaces={lastAction === 'stop'} settlingTitle="刚刚停止，稍后可点击运行" onAction={() => choose('run')}><Icon name="refresh-cw" size={16} />立即运行</HeaderButton>}
      {working && <HeaderButton replaces={lastAction === 'run'} settlingTitle="刚刚开始，稍后可点击停止" title="停止本次运行" onAction={() => choose('stop')}><i className="bots-stop-mark" />停止</HeaderButton>}
      {/* 暂停和恢复文字等宽，免得「停止」挪到客户刚点的地方。 */}
      {pause && planned && <ActionButton title={working ? '暂停 Bot 的自动运行，本次继续' : '暂停 Bot 的自动运行'} onAction={() => choose('pause')}><Icon name="pause" size={16} />暂停计划</ActionButton>}
      {resume && <HeaderButton primary replaces={lastAction === 'pause'} settlingTitle="刚刚暂停，稍后可点击恢复" title="恢复 Bot 的自动运行" onAction={() => choose('resume')}><Icon name="play" size={16} />恢复运行</HeaderButton>}
    </header>
  )
}

function NoticeButton({ action, primary, bot, actions, onAddSource }: { action: NoticeAction; primary: boolean; bot: CompanionDetail; actions: BotsActions; onAddSource(): void }) {
  const variant = primary ? 'primary' as const : 'plain' as const
  const { companionId } = bot
  switch (action) {
    case 'continue': return <ActionButton variant={variant} onAction={() => actions.onContinue(companionId)}>继续</ActionButton>
    case 'stop': return <ActionButton variant={variant} onAction={() => actions.onStop(companionId)}>停止任务</ActionButton>
    case 'abandon': return <ActionButton variant={variant} onAction={() => actions.onStop(companionId)}>放弃本次</ActionButton>
    case 'recharge': return <Button variant={variant} onClick={actions.onRecharge}>充值</Button>
    case 'change-ai': return <AiMenu ai={bot.ai} options={bot.aiOptions} buttonLabel="更换 AI" onChange={(ai) => actions.onChangeSettings(companionId, { ai })} />
    case 'change-folder': return <ChangeFolderButton bot={bot} actions={actions} variant={variant} />
    case 'allow-files': return <ActionButton variant={variant} onAction={() => actions.onDecideNewFiles(bot, 'allow')}>允许</ActionButton>
    case 'ignore-files': return <ActionButton variant={variant} onAction={() => actions.onDecideNewFiles(bot, 'ignore')}>忽略</ActionButton>
    case 'add-source': return <Button variant={variant} onClick={onAddSource}>添加来源</Button>
  }
}

function describeRun(run: CompanionRunRecord | null): string {
  const date = readRunDate(run)
  return date ? `${formatDate(date)} ${formatWeekday(date)}` : ''
}

/** 以前每一次做了什么。做出来的文件都在输出文件夹里；文件整理搬动过的，还能从这里放回去。 */
function History({ runs, onRestore }: { runs: ReadonlyArray<CompanionRunRecord>; onRestore?(runId: string): unknown }) {
  return (
    <div className="bots-card bots-rows">
      {runs.map((run) => (
        <div key={run.runId} className="bots-run">
          <span className="bots-run-time wide">{describeRun(run)}</span>
          <span className={classNames('bots-grow', !run.outcome.startsWith('completed') && 'faint')}>{run.summary}</span>
          {run.restorable && onRestore && <ActionButton variant="quiet" aria-label={`还原 ${describeRun(run)}`} onAction={() => onRestore(run.runId)}>还原</ActionButton>}
        </div>
      ))}
    </div>
  )
}

function CustomBody({ bot, now, actions }: BotDetailProps) {
  const { question, currentRun, result, history, companionId, state } = bot
  const working = state === 'running' || state === 'queued'
  const skipped = state === 'running' && history[0]?.outcome === 'skipped-still-running'
  const stopped = state === 'stopped' && question !== null
  // 排队和运行时主程序暂时隐藏问题，写入失败还会回到原题。提交成功由题卡自己清稿。
  const questionOwner = working && !question ? undefined : companionId
  const [draftId] = useQuestionDraftKeys('bot', questionOwner, question && !stopped ? [[question.conversationId, question.turnId, question.requestId]] : [])
  const older = describeOlderResult(bot, now)
  const stuck = bot.stopReason !== null && bot.stopReason !== 'customer'
  return (
    <>
      {question && !stopped && state !== 'paused' && (
        <>
          <h2 className="bots-question-day">{describeRun(currentRun)}<PendingTag>待回答</PendingTag></h2>
          <QuestionCard key={question.requestId} draftId={draftId} request={question} restored={bot.questionRestored} onAnswer={(answer) => actions.onAnswer(companionId, question.requestId, answer)} onStop={() => actions.onStop(companionId)} />
        </>
      )}
      {stopped && (
        <div className="bots-stopped">
          <span className="bots-grow"><b>已停止</b><small>{question.questions.length > 1 ? `${question.questions.length} 个问题未回答` : question.questions[0]?.question}</small></span>
          <ActionButton onAction={() => actions.onContinue(companionId)}>回答并继续</ActionButton>
        </div>
      )}
      {working && !skipped && (
        <div className="bots-card bots-result">
          <span className="bots-working">{state === 'queued' ? '排队中' : bot.progress?.currentLabel ?? '进行中'}</span>
          <Skeleton lines={4} />
        </div>
      )}
      {!working && !question && !stuck && result?.kind === 'custom' && (
        <>
          {older !== null && <h2 className="bots-heading">{older}</h2>}
          <ResultCard result={result} onOpenOutput={(fileId) => actions.onOpenOutput(companionId, fileId)} onPrint={() => currentRun ? actions.onPrint(companionId, currentRun.runId) : undefined} />
        </>
      )}
      {history.length > 0 && (
        <>
          <h2 className="bots-heading">历史结果</h2>
          <History runs={history} />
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
  const older = describeOlderResult(bot, now)
  return (
    <>
      {bot.result?.kind === 'news' && older !== null && <h2 className="bots-heading">{older}</h2>}
      {bot.result?.kind === 'news' && <NewsPaper bot={bot} result={bot.result} actions={actions} />}
      <div className="bots-news-settings"><Button onClick={() => onSettings(true)}><Icon name="sliders-horizontal" size={16} />主题与来源</Button></div>
    </>
  )
}

export function BotDetail({ bot, joined, startsAtLogin, now, actions }: BotDetailProps & { joined: boolean; startsAtLogin: boolean }) {
  const [settingsOpen, setSettingsOpen] = useState(false)
  // 保存之前不能让改设置、换文件夹或重跑覆盖这一份回答。
  if (bot.state === 'save-pending') {
    const saveAnswerId = bot.waiting?.id
    return (
      <>
        <DetailHeader bot={bot} actions={actions} />
        <div className="bots-under-header">
          <div className="bots-columns">
            <div className="bots-main-column">
              <ScrollArea>
                <div className="bots-main-content">
                  <Notice tone="failed" icon="triangle-alert" title={bot.attentionText ?? bot.statusLabel}
                    detail="重新保存不会再次扣费。回答暂时保存在内存里，保存前请不要退出星芒、退出登录或切换账号。">
                    {saveAnswerId && <ActionButton variant="primary" onAction={() => actions.onContinue(bot.companionId, saveAnswerId)}>重新保存</ActionButton>}
                  </Notice>
                </div>
              </ScrollArea>
            </div>
          </div>
        </div>
      </>
    )
  }
  const notice = resolveNotice(bot)
  const { result, state, news } = bot
  const plan = result?.kind === 'tidy' ? result : null
  const setup = state === 'setup-required'
  // 主题和网站刚填齐时，状态已经是 idle，留在原处等客户点第一份。
  const firstNews = bot.kind === 'news' && !result && !bot.currentRun && (setup || state === 'idle')
  const past = bot.kind === 'tidy' ? bot.history.filter(({ restorable }) => restorable) : []
  const showNotice = !(settingsOpen && bot.kind === 'news')
  const working = state === 'running' || state === 'queued'
  // 跳过下次时，本次的停止入口仍在标题栏。
  const noticeActions = notice?.actions.filter((action) => action !== 'stop' || !working)
  const noticeCard = showNotice && (notice ? (
    <Notice tone={notice.tone} icon={notice.icon} title={notice.title} detail={notice.detail}>
      {noticeActions && noticeActions.length > 0 && noticeActions.map((action, index) => <NoticeButton key={action} action={action} primary={notice.primary && index === 0} bot={bot} actions={actions} onAddSource={() => setSettingsOpen(true)} />)}
    </Notice>
  ) : (bot.schedulePaused || state === 'paused') && (
    <Notice tone="soft" icon="pause" title={state === 'paused' ? bot.statusLabel : '自动运行已暂停'} detail={working ? '本次会继续，如需结束请点「停止」。' : null} />
  ))
  const history = past.length > 0 && (
    <>
      <h2 className="bots-heading">整理记录</h2>
      <History runs={past} onRestore={(runId) => actions.onRestoreTidy(bot.companionId, runId)} />
    </>
  )
  return (
    <>
      <DetailHeader bot={bot} actions={actions} />
      <div className="bots-under-header">
        <div className="bots-columns">
          <div className="bots-main-column">
            <ScrollArea>
              <div className="bots-main-content">
                {noticeCard}
                {bot.kind === 'custom' && <CustomBody bot={bot} now={now} actions={actions} />}
                {bot.kind === 'news' && ((setup || firstNews) && news
                  ? <NewsSettings news={news} onChange={(change) => actions.onChangeNews(bot.companionId, change)} onNotify={actions.onNotify} />
                  : <NewsBody bot={bot} now={now} settingsOpen={settingsOpen} onSettings={setSettingsOpen} actions={actions} />)}
                {bot.kind === 'tidy' && !plan && <TidyStart bot={bot} actions={actions} />}
                {plan && <TidyBoard bot={bot} plan={plan} actions={actions} />}
                {plan?.phase !== 'moving' && plan?.phase !== 'restoring' && plan?.phase !== 'save-pending' && history}
              </div>
            </ScrollArea>
          </div>
          <div className="bots-side-column">
            <ScrollArea flashOnOverflow>
              <div className="bots-side-content">
                <BotSettingsCard bot={bot} joined={joined} firstNews={firstNews} startsAtLogin={startsAtLogin} actions={actions} />
              </div>
            </ScrollArea>
          </div>
        </div>
      </div>
    </>
  )
}
