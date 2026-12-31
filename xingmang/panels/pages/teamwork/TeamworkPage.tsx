import { useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { classNames } from '../../ui/class-names'
import { PageHeader } from '../../app/PageHeader'
import type { BackTarget } from '../../ui/BackButton'
import { Button, IconButton, MenuRow, SettlingButton } from '../../ui/controls'
import { Icon } from '../../ui/Icon'
import { Popover, PopoverCard } from '../../ui/Popover'
import { ProviderLogo } from '../../ui/ProviderLogo'
import { readReducedMotion } from '../../ui/reduced-motion'
import { ScrollArea } from '../../ui/ScrollArea'
import { useSubmitOnceShown } from '../../ui/use-submit-once'
import { EmptyResult, FileChangeList, ResultInFolder } from './FileChanges'
import { PlanCard, type PlanActions } from './PlanCard'
import { PlanFailureCard, type PlanRetryActions } from './PlanFailureCard'
import { TaskDetail, type TaskActions } from './TaskDetail'
import { describeProgress, findPrimaryTask, findProvider, isTaskWorking } from './task-state'
import { TeamworkGraph } from './TeamworkGraph'
import { ChangeActions, CompletedSummary, CoordinatorRow, CustomerBubble, RequestCard, TeamworkEntries, TraceRow, type LogActions } from './TeamworkLog'
import { findTextResult, TextResult } from './TextResult'
import type { Teamwork, TeamworkTab } from './types'
import './teamwork.css'

export interface TeamworkPageProps extends PlanActions, PlanRetryActions, TaskActions, Omit<LogActions, 'onOpenTask'> {
  teamwork: Teamwork
  /** 没有手动选过时，纯文字交付直接展示正文。 */
  tab?: TeamworkTab
  selectedTaskId?: string
  /** 输入框的位置。要客户批准或回答时，由外面换成批准卡片、提问卡片。 */
  composer: ReactNode
  /** 成果的预览，由外面按文件种类画。 */
  result?: ReactNode
  back: BackTarget
  onNewConversation(): void
  onTabChange(tab: TeamworkTab): void
  onSelectTask(taskId: string | undefined): void
  onOpenChange(changeId: string): void
  onResume(): void
  resumeMayCharge?: boolean
  onRetrySave?(): void
  retryingSave?: boolean
  /** 另一份清单不能沿用这里还没确认的选择。 */
  planAttempt?: string
  /** 没给的不显示。 */
  onOpenInTool?(): void
  onContinueInTerminal?(): void
}

const tabs: ReadonlyArray<{ id: TeamworkTab; label: string }> = [{ id: 'graph', label: '分工' }, { id: 'result', label: '结果' }, { id: 'files', label: '文件' }]

function SaveNotice({ teamwork, onRetrySave, retryingSave }: Pick<TeamworkPageProps, 'teamwork' | 'onRetrySave' | 'retryingSave'>) {
  const guard = useSubmitOnceShown({ submitting: retryingSave, place: teamwork.phase })
  return (
    <section className="teamwork-save-notice" aria-label="分工进度未保存">
      <div className="teamwork-fill" role="alert">
        <b>分工进度未保存</b>
        <p>未保存的内容只在本次运行中保留，退出星芒会丢失。请清理磁盘空间后重试。</p>
        {teamwork.phase === 'running' && <p>已暂停分派新任务。保存后会继续分派尚未发出的任务。</p>}
      </div>
      {onRetrySave && <SettlingButton guard={guard} variant="primary" disabled={retryingSave} onSubmit={onRetrySave}>{retryingSave ? '正在保存' : '重新保存'}</SettlingButton>}
    </section>
  )
}

function MoreMenu({ teamwork, onOpenInTool, onContinueInTerminal, onOpenFolder }: Pick<TeamworkPageProps, 'teamwork' | 'onOpenInTool' | 'onContinueInTerminal' | 'onOpenFolder'>) {
  const [open, setOpen] = useState(false)
  const anchor = useRef<HTMLButtonElement>(null)
  const coordinator = findProvider(teamwork.providers, teamwork.coordinatorId)

  function act(action: () => void) {
    setOpen(false)
    action()
  }

  return (
    <>
      <IconButton ref={anchor} icon="ellipsis" iconSize={19} label="更多" aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen(true)} />
      {open && (
        <Popover compact anchor={anchor} width={250} label="更多" onClose={() => setOpen(false)}>
          <PopoverCard>
            {onOpenInTool && coordinator && <button type="button" role="menuitem" className="xm-menu-row" onClick={() => act(onOpenInTool)}><ProviderLogo name={coordinator.logo} size={17} /><span className="xm-nowrap">在 {coordinator.name} 中打开</span></button>}
            {onContinueInTerminal && <MenuRow icon="terminal" label="在命令行中继续" onSelect={() => act(onContinueInTerminal)} />}
            <MenuRow icon="folder-open" label="打开文件夹" onSelect={() => act(onOpenFolder)} />
          </PopoverCard>
        </Popover>
      )}
    </>
  )
}

/** 新内容来了跟到最下面；客户自己往上翻着看时不动。 */
function useStickToBottom(content: unknown) {
  const view = useRef<HTMLDivElement>(null)
  const following = useRef(true)

  useLayoutEffect(() => {
    const element = view.current
    if (!element) return undefined
    function remember() {
      if (element) following.current = element.scrollHeight - element.scrollTop - element.clientHeight < 48
    }
    function follow() {
      if (element && following.current) element.scrollTop = element.scrollHeight
    }
    follow()
    element.addEventListener('scroll', remember, { passive: true })
    const observer = new ResizeObserver(follow)
    observer.observe(element)
    if (element.firstElementChild) observer.observe(element.firstElementChild)
    return () => {
      element.removeEventListener('scroll', remember)
      observer.disconnect()
    }
  }, [content])
  return view
}

export function TeamworkPage(props: TeamworkPageProps) {
  const { teamwork, onTabChange } = props
  const page = useRef<HTMLDivElement>(null)
  const planRows = useRef<ReadonlyMap<string, DOMRect>>(new Map())
  const coordinator = findProvider(teamwork.providers, teamwork.coordinatorId)
  const planned = teamwork.phase !== 'planning' && teamwork.phase !== 'plan-failed' && teamwork.phase !== 'awaiting-start'
  const view = useStickToBottom(planned)
  const progress = teamwork.savePending && !teamwork.tasks.some(isTaskWorking) ? null : describeProgress(teamwork)
  const selected = teamwork.tasks.find(({ id }) => id === props.selectedTaskId)
  const finished = teamwork.phase === 'completed'
  const showSummary = finished && !teamwork.savePending
  const saveNotice = teamwork.savePending && <SaveNotice {...props} />
  const count = teamwork.tasks.filter(({ status }) => status !== 'skipped').length
  const primary = findPrimaryTask(teamwork)
  const delivery = findTextResult(teamwork, primary, Boolean(props.result))
  const tab = props.tab === 'result' && !finished ? 'graph' : props.tab ?? (delivery && !selected ? 'result' : 'graph')
  // 重开时任务是停止的，结果页还打不开，先在撤销入口旁提醒。
  const commandNotice = teamwork.interruptedCommandNotice && (
    <div className="teamwork-execution-notice teamwork-text" role="status">{teamwork.interruptedCommandNotice}。</div>
  )

  // 点「开始」以后，清单里的每一行飞到分工图上自己的位置。清单还在时每次都记下各行在哪。
  useLayoutEffect(() => {
    const root = page.current
    if (!root) return
    if (!planned) {
      planRows.current = new Map([...root.querySelectorAll<HTMLElement>('.teamwork-plan-task')].map((row) => [row.dataset['taskId'] ?? '', row.getBoundingClientRect()]))
      return
    }
    const rows = planRows.current
    planRows.current = new Map()
    if (rows.size === 0 || readReducedMotion(root)) return
    root.querySelectorAll<HTMLElement>('.teamwork-node').forEach((node, index) => {
      const from = rows.get(node.dataset['taskId'] ?? '')
      if (!from) return
      const to = node.getBoundingClientRect()
      node.animate(
        [{ transform: `translate(${from.left - to.left}px, ${from.top - to.top}px) scale(.8)`, opacity: .2 }, { opacity: 1, offset: .3 }, { transform: 'none', opacity: 1 }],
        { duration: 620, delay: index * 55, easing: 'cubic-bezier(.3, .7, .2, 1)', fill: 'backwards' },
      )
    })
  })

  function openTask(taskId: string) {
    onTabChange('graph')
    props.onSelectTask(taskId)
  }

  const header = (
    <PageHeader title={teamwork.title} back={props.back}>
      <IconButton icon="square-pen" label="新建对话" onClick={props.onNewConversation} />
      {!teamwork.savePending && teamwork.phase === 'stopped' && (
        <>
          {props.resumeMayCharge && <span className="teamwork-resume-warning">重试可能再次扣费</span>}
          <Button variant="primary" onClick={props.onResume}><Icon name="play" size={15} />继续</Button>
        </>
      )}
      {planned && <MoreMenu {...props} onContinueInTerminal={teamwork.savePending ? undefined : props.onContinueInTerminal} />}
    </PageHeader>
  )

  if (!planned) {
    const plan = teamwork.phase === 'plan-failed' ? <PlanFailureCard key={props.planAttempt} {...props} />
      : teamwork.phase === 'awaiting-start' ? <PlanCard {...props} /> : null
    return (
      <div className="teamwork planning" ref={page}>
        {header}
        <div className="teamwork-conversation">
          <div className="teamwork-log">
            <ScrollArea viewRef={view}>
              <div className="teamwork-log-content">
                <CustomerBubble>{teamwork.request}</CustomerBubble>
                <CoordinatorRow provider={coordinator}>
                  {teamwork.phase === 'planning' && !teamwork.savePending && <span className="teamwork-thinking" role="status">正在拆分任务</span>}
                  {teamwork.phase === 'awaiting-start' && <TraceRow icon="folder-open" text={`已查看 ${teamwork.folderLabel}`} detail={teamwork.folderContents} />}
                  {teamwork.savePending && plan ? <fieldset className="teamwork-unsaved-plan" disabled>{plan}</fieldset> : plan}
                </CoordinatorRow>
                <TeamworkEntries teamwork={teamwork} onOpenTask={openTask} />
              </div>
            </ScrollArea>
          </div>
          {saveNotice}
          {props.composer}
        </div>
      </div>
    )
  }

  const status = showSummary || progress !== null || teamwork.requests.length > 0 || teamwork.phase === 'stopped'
  return (
    <div className="teamwork working" ref={page}>
      {header}
      <div className="teamwork-conversation">
        <div className="teamwork-log">
          <ScrollArea viewRef={view}>
            <div className="teamwork-log-content">
              <CustomerBubble>{teamwork.request}</CustomerBubble>
              <CoordinatorRow provider={coordinator}><TraceRow icon="list-checks" text={`已确认 ${count} 项任务`} onOpen={() => { onTabChange('graph'); props.onSelectTask(undefined) }} /></CoordinatorRow>
              <TeamworkEntries teamwork={teamwork} onOpenTask={openTask} />
              {status && (
                <CoordinatorRow provider={coordinator}>
                  {tab !== 'result' && (finished || teamwork.phase === 'stopped') && commandNotice}
                  {showSummary && <CompletedSummary {...props} onOpenTask={openTask} textResult={delivery && { text: delivery.task.resultText, missing: delivery.missing, onOpen: () => onTabChange('result') }} />}
                  {teamwork.requests.map((request) => <RequestCard key={request.id} request={request} provider={findProvider(teamwork.providers, request.providerId)} onRespond={props.onRespond} />)}
                  {progress !== null && <span className="teamwork-thinking" role="status">{progress}</span>}
                  {teamwork.phase === 'stopped' && (
                    <>
                      <span className="teamwork-stopped">已停止</span>
                      <ChangeActions teamwork={teamwork} onUndo={props.onUndo} onRestore={props.onRestore} />
                    </>
                  )}
                </CoordinatorRow>
              )}
            </div>
          </ScrollArea>
        </div>
        {props.composer}
      </div>
      <section className="teamwork-panel" aria-label="分工详情">
        <header>
          <span className="xm-segmented" role="radiogroup" aria-label="查看内容">
            {tabs.map(({ id, label }) => {
              const unavailable = id === 'result' && !finished
              return <button key={id} type="button" role="radio" aria-checked={tab === id} disabled={unavailable} title={unavailable ? '完成后可查看' : undefined} onClick={() => { onTabChange(id); props.onSelectTask(undefined) }}>{label}</button>
            })}
          </span>
          <span className="xm-spacer" />
          <Button onClick={props.onOpenFolder}><Icon name="folder-open" size={16} />打开文件夹</Button>
        </header>
        <div className={classNames('teamwork-panel-body', tab)}>
          {tab === 'files' && <FileChangeList changes={teamwork.changes} providers={teamwork.providers} onOpen={props.onOpenChange} />}
          {tab === 'result' && (
            <ScrollArea>
              {commandNotice}
              {primary?.artifact?.undone ? <EmptyResult label="已撤销本次修改" />
                : delivery?.missing ? <EmptyResult label={delivery.missing} />
                  : delivery ? <TextResult key={delivery.task.id} task={delivery.task} title={delivery.task.title} onCopyResult={props.onCopyResult} />
                    : props.result ?? <ResultInFolder onOpenFolder={props.onOpenFolder} />}
            </ScrollArea>
          )}
          {tab === 'graph' && (selected
            ? <TaskDetail key={selected.id} {...props} task={selected} switchProviderIds={teamwork.savePending ? [] : props.switchProviderIds} onReviewAgain={teamwork.savePending ? undefined : props.onReviewAgain} onBack={() => props.onSelectTask(undefined)} />
            : <TeamworkGraph {...teamwork} finished={finished} result={delivery && { title: delivery.task.title, icon: 'file-text', detail: delivery.missing ?? delivery.task.executionNotice ?? '查看原文' }} onOpenTask={openTask} onOpenResult={() => onTabChange('result')} />)}
        </div>
        {saveNotice}
      </section>
    </div>
  )
}
