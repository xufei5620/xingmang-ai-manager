import { useRef, useState, type ReactNode } from 'react'
import { classNames } from '../../ui/class-names'
import { Button } from '../../ui/controls'
import { Icon } from '../../ui/Icon'
import { collectFilledValues, describeBlockedApp, describeProgress, describeStopped } from './operation-state'
import { OperatedAppIcon } from './OperatedAppIcon'
import type { BlockedAppKind, MissingRow, OperatedApp, OperationProgress } from './types'
import { useSettledClick } from './use-settled-click'
import './desktop-control.css'

function NoticeCard({ app, title, detail, blocked, children }: { app: OperatedApp; title: string; detail: string; blocked?: boolean; children: ReactNode }) {
  return (
    <section className={classNames('desktop-notice', blocked && 'blocked')} aria-label={title}>
      <div className="desktop-notice-head">
        <OperatedAppIcon app={app} size={44} />
        <div><b>{title}</b><p>{detail}</p></div>
      </div>
      <div className="desktop-notice-actions">{children}</div>
    </section>
  )
}

interface DesktopRequestCardProps {
  /** 换了一次请求就要换，半秒里的点击按它重新算。 */
  requestId: string
  app: OperatedApp
  /** 要做什么，一句话。 */
  task: string
  onAllowOnce(): void
  onAllowAlways(): void
  onRefuse(): void
}

export function DesktopRequestCard({ requestId, app, task, onAllowOnce, onAllowAlways, onRefuse }: DesktopRequestCardProps) {
  const settled = useSettledClick(requestId)
  return (
    <NoticeCard app={app} title={`允许操作“${app.name}”？`} detail={`${task}操作时会占用鼠标和键盘。`}>
      <Button variant="primary" onClick={settled(onAllowOnce)}>允许本次</Button>
      <Button onClick={settled(onAllowAlways)}>始终允许</Button>
      <Button variant="quiet" onClick={onRefuse}>不允许</Button>
    </NoticeCard>
  )
}

interface BlockedAppCardProps {
  app: OperatedApp
  kind: BlockedAppKind
  /** 例如“继续录入”。 */
  continueLabel: string
  onContinue(): void
}

export function BlockedAppCard({ app, kind, continueLabel, onContinue }: BlockedAppCardProps) {
  return (
    <NoticeCard blocked app={app} title={`无法操作“${app.name}”`} detail={describeBlockedApp(kind)}>
      <Button onClick={onContinue}>{continueLabel}</Button>
    </NoticeCard>
  )
}

interface OperationStatusCardProps {
  app: OperatedApp
  status: 'running' | 'paused' | 'confirming'
  progress?: OperationProgress
  /** 对话在前面时，回到正在操作的那个窗口。 */
  onShowDesktop(): void
}

const statusTitles = { paused: '已暂停', confirming: '待确认提交' } as const

export function OperationStatusCard({ app, status, progress, onShowDesktop }: OperationStatusCardProps) {
  return (
    <div className="desktop-status" role="status">
      <OperatedAppIcon app={app} size={40} />
      <span><b>{status === 'running' ? `正在操作${app.name}` : statusTitles[status]}</b>{progress && <small>{describeProgress(progress)}</small>}</span>
      <Button onClick={onShowDesktop}><Icon name="monitor" size={16} />查看桌面</Button>
    </div>
  )
}

export function OperationStopped({ progress, onResume }: { progress?: OperationProgress; onResume(): void }) {
  const { text, resume } = describeStopped(progress)
  return (
    <>
      <p className="desktop-reply">{text}</p>
      <div><Button variant="primary" onClick={onResume}>{resume}</Button></div>
    </>
  )
}

/** 客户不允许操作以后，AI 改成交一个文件。点了由主进程打开它所在的文件夹。 */
export function GeneratedFileRow({ name, note, onReveal }: { name: string; note?: string; onReveal(): void }) {
  return (
    <button type="button" className="desktop-generated-file" title="在文件夹中显示" onClick={onReveal}>
      <Icon name="file-spreadsheet" size={16} /><span className="xm-nowrap">已生成 {name}</span>{note && <span className="xm-number faint">{note}</span>}<Icon name="chevron-right" size={15} />
    </button>
  )
}

interface MissingValuesFormProps {
  rows: ReadonlyArray<MissingRow>
  submitLabel: string
  onSubmit(values: Readonly<Record<string, string>>): void
  /** 一项都没填就点了按钮。 */
  onNothingFilled(field: string): void
}

export function MissingValuesForm({ rows, submitLabel, onSubmit, onNothingFilled }: MissingValuesFormProps) {
  const [values, setValues] = useState<Readonly<Record<string, string>>>({})
  const firstInput = useRef<HTMLInputElement>(null)
  const missing = rows.filter(({ filled }) => !filled)
  const [first] = missing

  function submit() {
    const filled = collectFilledValues(rows, values)
    if (Object.keys(filled).length > 0) onSubmit(filled)
    else if (first) {
      firstInput.current?.focus()
      onNothingFilled(first.field)
    }
  }

  return (
    <>
      <div className="desktop-missing">
        {rows.map((row) => (
          <div key={row.id}>
            <span className="position">{row.position}</span>
            <span className="description">{row.description}</span>
            {row.filled
              ? <span className="filled"><Icon name="check" size={16} />已补录</span>
              : (
                <input
                  ref={row === first ? firstInput : undefined}
                  value={values[row.id] ?? ''}
                  placeholder={row.field}
                  aria-label={`${row.position}${row.field}`}
                  onChange={({ target }) => setValues((current) => ({ ...current, [row.id]: target.value }))}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter' && !event.nativeEvent.isComposing) submit()
                  }}
                />
              )}
          </div>
        ))}
      </div>
      {missing.length > 0 && <div><Button variant="primary" onClick={submit}>{submitLabel}</Button></div>}
    </>
  )
}
