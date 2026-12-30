import { useState, type ReactNode } from 'react'
import craneFlying from '../../assets/bots/yz_crane_fly.webp'
import craneHolding from '../../assets/bots/yz_crane_hold.webp'
import craneResting from '../../assets/bots/yz_crane_rest.webp'
import { PageHeader } from '../../app/PageHeader'
import { classNames } from '../../ui/class-names'
import { Button } from '../../ui/controls'
import { Icon } from '../../ui/Icon'
import { ScrollArea } from '../../ui/ScrollArea'
import { WorkingLabel } from '../shared/PageStatus'
import { useHostActions } from '../shared/use-host-actions'
import { describeDiagnosis, describeFixes, runningPercent } from './diagnosis-summary'
import type { DiagnosisExport, DiagnosisIssue, DiagnosisOptionalItem, DiagnosisPageProps } from './types'
import './diagnosis.css'

function Section({ title, children }: { readonly title: string; readonly children: ReactNode }) {
  return (
    <section aria-label={title}>
      <h2 className="diagnosis-heading">{title}</h2>
      <ul className="page-card diagnosis-list">{children}</ul>
    </section>
  )
}

function OptionalStatus({ item, starting, onInstall }: { readonly item: DiagnosisOptionalItem; readonly starting: boolean; onInstall(): void }) {
  const { status } = item
  if (status.kind === 'installed') return <span className="diagnosis-note">已安装</span>
  if (status.kind === 'installing' && status.percent !== null) {
    const percent = Math.round(status.percent)
    return (
      <>
        <span className="diagnosis-progress" role="progressbar" aria-label={`${item.name} 安装进度`} aria-valuenow={percent} aria-valuemin={0} aria-valuemax={100}>
          <i style={{ width: `${percent}%` }} />
        </span>
        <span className="diagnosis-percent">{percent}%</span>
      </>
    )
  }
  if (starting || status.kind === 'installing') return <WorkingLabel>正在安装</WorkingLabel>
  return <><span className="diagnosis-note">未安装</span><Button aria-label={`安装 ${item.name}`} onClick={onInstall}>安装</Button></>
}

function DiagnosisFooter({ onOpenLogs, onExportBundle, onContactSupport }: Pick<DiagnosisPageProps, 'onOpenLogs' | 'onExportBundle' | 'onContactSupport'>) {
  const actions = useHostActions()
  const [saved, setSaved] = useState<DiagnosisExport | null>(null)
  const [failure, setFailure] = useState<string | null>(null)

  async function exportBundle() {
    if (!onExportBundle) return
    setSaved(null)
    setFailure(null)
    const result = await actions.run('bundle', onExportBundle, '诊断包生成失败，请重试')
    if (result?.ok) setSaved(result)
    else if (result) setFailure(result.message)
  }

  async function openFolder(bundle: DiagnosisExport) {
    setFailure(null)
    const result = await actions.run('open', bundle.openFolder, '没能打开文件夹，请到“下载”文件夹查看')
    if (result && !result.ok) setFailure(result.message)
  }

  return (
    <footer className="diagnosis-footer">
      {saved && (
        <div className="diagnosis-saved" role="status">
          诊断包已保存到“{saved.folderLabel}”文件夹
          <Button disabled={actions.isBusy('open')} onClick={() => void openFolder(saved)}>{actions.isBusy('open') ? '正在打开' : '打开文件夹'}</Button>
        </div>
      )}
      {failure && <p className="page-failure" role="alert">{failure}</p>}
      <div className="page-links">
        {onOpenLogs && <Button variant="quiet" onClick={onOpenLogs}>运行日志</Button>}
        {onOpenLogs && onExportBundle && <i className="page-rule" />}
        {onExportBundle && (
          <Button variant="quiet" aria-live="polite" disabled={actions.anyBusy} onClick={() => void exportBundle()}>
            {actions.isBusy('bundle') ? '正在导出' : '导出诊断包'}
          </Button>
        )}
        {(onOpenLogs || onExportBundle) && onContactSupport && <i className="page-rule" />}
        {onContactSupport && <Button variant="quiet" onClick={onContactSupport}>联系客服</Button>}
      </div>
    </footer>
  )
}

export function DiagnosisPage(props: DiagnosisPageProps) {
  const { run, issues, fixed, optional, healthy, onNotify } = props
  const actions = useHostActions(props.sessionRevision)
  const [fixingId, setFixingId] = useState<string | null>(null)
  const [failures, setFailures] = useState<Readonly<Record<string, string>>>({})
  const [showHealthy, setShowHealthy] = useState(false)
  const running = run.status === 'running'
  const checked = run.status === 'done' || run.status === 'stopped'
  const fixing = actions.isBusy('fix')
  const fixable = issues.filter((issue) => issue.fixable)
  const headline = describeDiagnosis(run, issues.length)
  const percent = running ? runningPercent(run.completed, run.total) : 0

  async function start() {
    setFailures({})
    const result = await actions.run('start', () => props.onStart(), '没能开始检测，请重试')
    if (result && !result.ok) onNotify({ text: result.message })
  }

  async function stop() {
    const result = await actions.run('stop', () => props.onStop(), '没能停止检测，请重试')
    if (result && !result.ok) onNotify({ text: result.message })
  }

  /** 一项一项修。中途离开这一页，剩下的就不再接着修，免得客户看不见的时候还在改配置。 */
  async function fix(targets: ReadonlyArray<DiagnosisIssue>) {
    const failedIds = new Set<string>()
    let interrupted = false
    const finished = await actions.run('fix', async () => {
      for (const issue of targets) {
        setFixingId(issue.id)
        const result = await actions.run(`fix:${issue.id}`, () => props.onFix(issue.id), '修复失败，请重试或联系客服')
        if (!result || props.isCheckCurrent?.() === false) {
          // 登录过期会清空问题行，错误需要单独提示，也不能再修旧清单里的下一项。
          if (result && !result.ok) onNotify({ text: result.message })
          interrupted = true
          break
        }
        if (!result.ok) failedIds.add(issue.id)
        const failure = result.ok ? {} : { [issue.id]: result.message }
        setFailures(({ [issue.id]: _previous, ...others }) => ({ ...others, ...failure }))
      }
      return { ok: true }
    }, '')
    setFixingId(null)
    const summary = finished && !interrupted ? describeFixes(issues, targets, failedIds) : null
    if (summary !== null) onNotify({ text: summary })
  }

  async function undo(id: string) {
    const result = await actions.run(`undo:${id}`, () => props.onUndo(id), '没能撤销，请重试')
    if (result) onNotify({ text: result.ok ? '已撤销' : result.message })
  }

  async function install(item: DiagnosisOptionalItem) {
    const result = await actions.run(`install:${item.id}`, () => props.onInstall(item.id), `${item.name} 安装失败，请重试`)
    if (result) onNotify({ text: result.ok ? `${item.name} 已安装` : result.message })
  }

  return (
    <div className="page-surface diagnosis-page">
      <PageHeader title="检测修复" back={props.back} />
      <div className="diagnosis-body">
        <ScrollArea>
          <div className="diagnosis-content">
            <div className={classNames('page-card diagnosis-summary', running && 'running')}>
              {running ? (
                <div className="diagnosis-track"><img src={craneFlying} alt="" style={{ left: `${percent.toFixed(1)}%` }} /></div>
              ) : <div className="diagnosis-crane"><img src={checked && issues.length === 0 ? craneResting : craneHolding} alt="" /></div>}
              <div className="diagnosis-headline" role="status"><h1>{headline.title}</h1><p>{headline.detail}</p></div>
              {running ? <Button disabled={actions.isBusy('stop')} onClick={() => void stop()}>{actions.isBusy('stop') ? '正在停止' : '停止'}</Button> : (
                <>
                  <Button variant={run.status === 'idle' ? 'primary' : 'plain'} disabled={fixing || actions.isBusy('start')} onClick={() => void start()}>
                    {run.status === 'idle' ? '开始检测' : '重新检测'}
                  </Button>
                  {checked && fixable.length > 0 && <Button variant="primary" disabled={fixing} onClick={() => void fix(fixable)}>全部修复</Button>}
                </>
              )}
              {running && run.total > 0 && <div className="diagnosis-bar" role="progressbar" aria-label="检测进度" aria-valuenow={run.completed} aria-valuemin={0} aria-valuemax={run.total}><i style={{ width: `${percent}%` }} /></div>}
            </div>

            {(running || checked) && issues.length > 0 && (
              <Section title="需要处理">
                {issues.map((issue) => (
                  <li key={issue.id} className="issue">
                    <Icon name="circle-alert" size={21} className="diagnosis-warning" />
                    <div>
                      <b>{issue.title}</b>
                      <small>{issue.remedy}</small>
                      {failures[issue.id] !== undefined && fixingId !== issue.id && <small className="page-failure" role="alert">{failures[issue.id]}</small>}
                    </div>
                    {fixingId === issue.id
                      ? <WorkingLabel>正在修复</WorkingLabel>
                      : !running && issue.fixable && <Button disabled={fixing} aria-label={`修复：${issue.title}`} onClick={() => void fix([issue])}>{failures[issue.id] === undefined ? '修复' : '重试'}</Button>}
                  </li>
                ))}
              </Section>
            )}

            {checked && fixed.length > 0 && (
              <Section title="已修复">
                {fixed.map((item) => (
                  <li key={item.id}>
                    <Icon name="circle-check" size={20} className="diagnosis-good" />
                    <span className="diagnosis-name">{item.label}</span>
                    {actions.isBusy(`undo:${item.id}`)
                      ? <WorkingLabel>正在撤销</WorkingLabel>
                      : item.undoable && <Button variant="quiet" disabled={fixing} aria-label={`撤销：${item.label}`} onClick={() => void undo(item.id)}>撤销</Button>}
                  </li>
                ))}
              </Section>
            )}

            {checked && optional.length > 0 && (
              <Section title="可选">
                {optional.map((item) => {
                  const installed = item.status.kind === 'installed'
                  return (
                    <li key={item.id}>
                      <Icon name={installed ? 'circle-check' : 'circle'} size={20} className={installed ? 'diagnosis-good' : 'diagnosis-idle'} />
                      <span className="diagnosis-name">{item.name}</span>
                      <OptionalStatus item={item} starting={actions.isBusy(`install:${item.id}`)} onInstall={() => void install(item)} />
                    </li>
                  )
                })}
              </Section>
            )}

            {checked && healthy.length > 0 && (
              <>
                <button type="button" className="page-card diagnosis-healthy" aria-expanded={showHealthy} onClick={() => setShowHealthy((shown) => !shown)}>
                  <Icon name="circle-check" size={20} className="diagnosis-good" />
                  <b>{healthy.length} 项正常</b>
                  <Icon name="chevron-down" size={18} className="diagnosis-chevron" />
                </button>
                {showHealthy && (
                  <ul className="page-card diagnosis-list compact" aria-label="正常的项目">
                    {healthy.map((item) => <li key={item.id}><span className="diagnosis-name">{item.name}</span><span className="diagnosis-note">{item.detail}</span></li>)}
                  </ul>
                )}
              </>
            )}
          </div>
        </ScrollArea>
        {!running && (props.onOpenLogs || props.onExportBundle || props.onContactSupport) && (
          <DiagnosisFooter key={props.sessionRevision} onOpenLogs={props.onOpenLogs} onExportBundle={props.onExportBundle} onContactSupport={props.onContactSupport} />
        )}
      </div>
    </div>
  )
}
