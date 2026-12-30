import type { KeyboardEvent, MouseEvent } from 'react'
import { PageHeader } from '../../app/PageHeader'
import { classNames } from '../../ui/class-names'
import { Button, SettlingButton } from '../../ui/controls'
import { Icon } from '../../ui/Icon'
import { ScrollArea } from '../../ui/ScrollArea'
import { useSubmitOnceSettled, type SubmitOnceShown } from '../../ui/use-submit-once'
import { resumeAction } from '../conversation/stop-notice'
import { findTool } from './code-view'
import { CodeLayout, type CodeFrameProps } from './CodeColumn'
import { ToolMark } from './ToolMark'
import type { CodeTool, RunningWork } from './types'

export interface RunningPageProps extends CodeFrameProps {
  works: ReadonlyArray<RunningWork>
  onOpenWork(work: RunningWork): void
  onStop(work: RunningWork): void
  /** 做过事的接着做，什么都没做的重来一次。 */
  onContinue(work: RunningWork): void
  /** 允许要在对话里看全了再点，这里只能拒绝。 */
  onDeny(work: RunningWork): void
}

/** 整张卡片能点开，里面还有自己的按钮，所以不能用 button 包着。 */
function openable(onOpen: () => void) {
  return {
    role: 'button',
    tabIndex: 0,
    onClick: (event: MouseEvent<HTMLElement>) => { if (!(event.target as HTMLElement).closest('button')) onOpen() },
    onKeyDown: (event: KeyboardEvent<HTMLElement>) => {
      if (event.target !== event.currentTarget || event.key !== 'Enter' && event.key !== ' ') return
      event.preventDefault()
      onOpen()
    },
  } as const
}

/** 旧任务只保存了说明和进度。这几种提示只用来收起按钮，能否发送仍要重新读对话，按错误码核对。 */
function reviewReason({ state, detail }: RunningWork): boolean {
  return state === 'failed' && !!detail && /^(?:对话密钥[的（]|订阅的|订阅额度|没有生效的订阅|这个模型暂时用不了)/.test(detail)
}

function RunningCard({ work, tools, onOpen, guard, onStop, onContinue }: { work: RunningWork; tools: ReadonlyArray<CodeTool>; guard: SubmitOnceShown; onOpen(): void; onStop(): void; onContinue(): void }) {
  const { title, projectName, state, detail, progress, toolId, hasProgress } = work
  const running = state === 'running'
  const review = reviewReason(work)
  const action = review ? '查看原因' : hasProgress === undefined ? '查看对话' : resumeAction(hasProgress) === 'continue' ? '继续' : '重试'
  return (
    <article className={classNames('code-running-card', state)} aria-label={title} {...openable(onOpen)}>
      <div className="title"><ToolMark logo={findTool(tools, toolId).logo} size={42} /><span className="text"><b>{title}</b>{projectName !== title && <small>{projectName}</small>}</span></div>
      <div className={classNames('track', running && progress === undefined && 'unknown')}><i style={progress === undefined ? undefined : { width: `${Math.max(4, progress * 100)}%` }} /></div>
      <div className="state">
        <span>{detail ?? (running ? '进行中' : '已停止')}</span>
        {running ? <Button className="stop" onClick={onStop}>停止</Button> : <SettlingButton guard={guard} onSubmit={review || hasProgress === undefined ? onOpen : onContinue}>{action}</SettlingButton>}
      </div>
    </article>
  )
}

/** 所有项目里的 AI 放在一起看，等客户处理的排最前。 */
export function RunningPage(props: RunningPageProps) {
  const { works, tools } = props
  const approvals = works.filter(({ state }) => state === 'approval')
  const active = [...works.filter(({ state }) => state === 'running'), ...works.filter(({ state }) => state === 'failed' || state === 'stopped')]
  const done = works.filter(({ state }) => state === 'done')
  // 点「停止」时，同一个位置会换成「继续」；前面那张做完走了，后面那张也会挪过来。连点的第二下落在上面就又花一次钱。
  const guard = useSubmitOnceSettled([...approvals, ...active].map(work => `${work.id}:${work.state}:${reviewReason(work) ? 'review' : work.hasProgress}`).join(' '))
  return (
    <CodeLayout {...props} section="running">
      <PageHeader title="正在运行"><Button onClick={() => props.onOpenSection('tools')}><Icon name="plus" size={17} />新建窗口</Button></PageHeader>
      <div className="code-page"><ScrollArea><div className="code-running">
        {works.length === 0 && <div className="code-page-empty"><b>暂无运行中的任务</b></div>}
        {approvals.length > 0 && <h2>待确认</h2>}
        {approvals.map((work) => {
          const { name, logo } = findTool(tools, work.toolId)
          const title = `${name} ${work.approval?.runsCommand ? '请求运行命令' : '等待确认'}`
          return (
            <article key={work.id} className="code-approval" aria-label={title} {...openable(() => props.onOpenWork(work))}>
              <ToolMark logo={logo} size={46} /><span className="text"><b>{title}</b><small>{work.projectName}</small></span>
              <Button onClick={() => props.onDeny(work)}>拒绝</Button><Button variant="primary" onClick={() => props.onOpenWork(work)}>查看</Button>
            </article>
          )
        })}
        {active.length > 0 && <><h2>进行中</h2><div className="code-running-cards">{active.map((work) => <RunningCard key={work.id} work={work} tools={tools} guard={guard} onOpen={() => props.onOpenWork(work)} onStop={() => props.onStop(work)} onContinue={() => props.onContinue(work)} />)}</div></>}
        {done.length > 0 && (
          <>
            <h2>已完成</h2>
            <div className="code-list">{done.map((work) => <button key={work.id} type="button" className="code-done" onClick={() => props.onOpenWork(work)}><ToolMark logo={findTool(tools, work.toolId).logo} size={34} /><b>{work.title}</b><span>{work.projectName}</span><time>{work.timeLabel}</time></button>)}</div>
          </>
        )}
      </div></ScrollArea></div>
    </CodeLayout>
  )
}
