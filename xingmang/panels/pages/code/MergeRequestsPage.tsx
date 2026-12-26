import { PageHeader } from '../../app/PageHeader'
import { classNames } from '../../ui/class-names'
import { Button } from '../../ui/controls'
import { Icon } from '../../ui/Icon'
import { ScrollArea } from '../../ui/ScrollArea'
import { ChangesPanel } from './ChangesPanel'
import { findTool } from './code-view'
import { CodeLayout, type CodeFrameProps } from './CodeColumn'
import { ToolMark } from './ToolMark'
import type { MergeRequest } from './types'

export interface MergeRequestsPageProps extends CodeFrameProps {
  requests: ReadonlyArray<MergeRequest>
  selectedId?: string
  onSelect(requestId: string): void
  onMerge(requestId: string): void
  onReload(): void
  onRevert(requestId: string, fileId: string): void
  onViewedChange(requestId: string, fileId: string, viewed: boolean): void
}

const states = {
  checking: { label: '正在检查', icon: 'loader-circle', tone: 'running' },
  ready: { label: '检查通过', icon: 'circle-check', tone: 'done' },
  failed: { label: '检查未通过', icon: 'triangle-alert', tone: 'failed' },
} as const

export function MergeRequestsPage(props: MergeRequestsPageProps) {
  const { requests, tools } = props
  const selected = requests.find(({ id }) => id === props.selectedId) ?? requests[0]
  return (
    <CodeLayout {...props} section="merge-requests">
      <PageHeader title="合并请求" />
      {!selected ? <div className="code-page"><div className="code-page-empty"><b>暂无合并请求</b></div></div> : (
        <div className="code-merge">
          <div className="code-merge-list"><ScrollArea>
            {requests.map(({ id, title, projectName, toolId, state }) => {
              const { label, icon, tone } = states[state]
              return (
                <button key={id} type="button" aria-current={id === selected.id || undefined} onClick={() => props.onSelect(id)}>
                  <span className="head"><ToolMark logo={findTool(tools, toolId).logo} size={34} /><span className="text"><b>{title}</b><small>{projectName}</small></span></span>
                  <span className={classNames('code-state', tone)}><Icon name={icon} size={16} />{label}</span>
                </button>
              )
            })}
          </ScrollArea></div>
          <section className="code-merge-detail" aria-label={selected.title}>
            <header>
              <b>{selected.title}</b>
              {selected.state === 'ready' ? <Button variant="primary" onClick={() => props.onMerge(selected.id)}><Icon name="git-merge" size={16} />合并</Button> : <Button disabled>{selected.state === 'checking' ? '等待检查完成' : '检查未通过'}</Button>}
            </header>
            <div><ChangesPanel key={selected.id} state={{ status: 'ready', files: selected.files }} onReload={props.onReload} onRevert={(fileId) => props.onRevert(selected.id, fileId)} onViewedChange={(fileId, viewed) => props.onViewedChange(selected.id, fileId, viewed)} /></div>
          </section>
        </div>
      )}
    </CodeLayout>
  )
}
