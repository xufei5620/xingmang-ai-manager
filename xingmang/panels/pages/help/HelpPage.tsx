import { useRef } from 'react'
import emptyBird from '../../assets/illustrations/empty-bird.png'
import paperPlanes from '../../assets/scenes/paper-planes.webp'
import { BackButton } from '../../ui/BackButton'
import { classNames } from '../../ui/class-names'
import { Button, IconButton, Segmented, type SegmentedOption } from '../../ui/controls'
import { Icon } from '../../ui/Icon'
import { ScrollArea } from '../../ui/ScrollArea'
import { WorkingLabel } from '../shared/PageStatus'
import { useHostActions } from '../shared/use-host-actions'
import { findArticles, findLocalIssue } from './help-search'
import { LocalIssueCard, useIssueFix } from './LocalIssueCard'
import type { DiagnosisSummary, HelpPageProps, HelpService } from './types'
import './help.css'

const serviceNotes: Readonly<Record<HelpService['state'], string | null>> = { normal: null, slow: '响应较慢', maintenance: '维护中' }

function describeSummary(diagnosis: DiagnosisSummary): { readonly text: string; readonly tone: 'warning' | 'good' | 'plain'; readonly button: string } {
  if (diagnosis.status !== 'done') {
    if (diagnosis.status === 'running') return { text: '正在检测', tone: 'plain', button: '查看进度' }
    return diagnosis.status === 'idle' ? { text: '尚未检测', tone: 'plain', button: '开始检测' } : { text: '检测未完成', tone: 'warning', button: '重新检测' }
  }
  const count = diagnosis.issues.length
  return count > 0 ? { text: `${count} 项需要处理`, tone: 'warning', button: '查看并修复' } : { text: '未发现问题', tone: 'good', button: '重新检测' }
}

function DiagnosisCard({ diagnosis, onOpenDiagnosis, onStartDiagnosis }: Pick<HelpPageProps, 'diagnosis' | 'onOpenDiagnosis' | 'onStartDiagnosis'>) {
  const summary = describeSummary(diagnosis)
  const onlyOpen = diagnosis.status === 'running' || (diagnosis.status === 'done' && diagnosis.issues.length > 0)
  return (
    <section className="page-card help-card">
      <h2><span className="help-card-icon"><Icon name="scan-search" size={22} /></span>检测修复</h2>
      <p className={summary.tone}>{summary.text}</p>
      <Button variant="primary" onClick={onlyOpen ? onOpenDiagnosis : onStartDiagnosis}>{summary.button}</Button>
    </section>
  )
}

function ServiceCard({ services, onReloadServices }: Pick<HelpPageProps, 'services' | 'onReloadServices'>) {
  function renderBody() {
    if (services.status === 'loading') return <div className="help-services-state"><WorkingLabel>正在读取</WorkingLabel></div>
    if (services.status === 'failed') return <div className="help-services-state">{services.message ?? '服务状态读取失败'}<Button small onClick={onReloadServices}>重新读取</Button></div>
    const { services: list, updatedLabel, note } = services.data
    if (note !== undefined) return <><div className="help-services-state">{note}</div>{updatedLabel !== undefined && <small>{`更新于 ${updatedLabel}`}</small>}</>
    const allNormal = list.every(({ state }) => state === 'normal')
    return (
      <>
        <ul>
          {list.map(({ id, label, state }) => <li key={id}><i className={state} />{label}{serviceNotes[state] !== null && <em>{serviceNotes[state]}</em>}</li>)}
        </ul>
        {allNormal ? <small>全部正常</small> : updatedLabel !== undefined && <small>{`更新于 ${updatedLabel}`}</small>}
      </>
    )
  }
  return (
    <section className="page-card help-card">
      <h2><span className="help-card-icon"><Icon name="server" size={21} /></span>服务状态</h2>
      {renderBody()}
    </section>
  )
}

export function HelpPage(props: HelpPageProps) {
  const { view, onViewChange, onNotify, categories, onOpenSupportInBrowser } = props
  const actions = useHostActions(props.sessionRevision)
  const { fix, isFixing } = useIssueFix(props)
  const searchInput = useRef<HTMLInputElement>(null)
  const searching = view.query.trim() !== ''
  const found = findArticles(props, view)
  const localIssue = findLocalIssue(props.diagnosis, view.query)
  const categoryOptions: ReadonlyArray<SegmentedOption<string>> = [{ value: '', label: '全部' }, ...categories.map(({ id, label }) => ({ value: id, label }))]
  const links = [
    { label: '运行日志', open: props.onOpenLogs },
    { label: '用户协议', open: props.onOpenTerms },
    { label: '隐私政策', open: props.onOpenPrivacy },
    { label: '更新内容', open: props.onOpenReleaseNotes },
  ].filter(({ open }) => open !== undefined)

  function clearSearch() {
    onViewChange({ query: '' })
    searchInput.current?.focus()
  }

  async function openInBrowser(open: NonNullable<HelpPageProps['onOpenSupportInBrowser']>) {
    const result = await actions.run('browser', open, '没能打开浏览器，请用微信扫码联系')
    if (result) onNotify({ text: result.ok ? '已在浏览器中打开' : result.message })
  }

  return (
    <div className="page-surface help-page">
      <ScrollArea>
        <div className="help-hero" style={{ backgroundImage: `linear-gradient(#0a2c6533, #0a2c6500 60%), url("${paperPlanes}")` }} />
        {props.back && <div className="help-back"><BackButton {...props.back} /></div>}
        <h1 className="help-title">帮助与客服</h1>
        <label className="help-search">
          <Icon name="search" size={20} />
          <input ref={searchInput} aria-label="搜索问题" placeholder="描述遇到的问题" value={view.query} onChange={(event) => onViewChange({ query: event.target.value })} />
          {view.query && <IconButton icon="x" iconSize={17} label="清空" onClick={clearSearch} />}
        </label>

        <div className={classNames('help-content', searching && 'searching')}>
          <div className="help-cards">
            <DiagnosisCard diagnosis={props.diagnosis} onOpenDiagnosis={props.onOpenDiagnosis} onStartDiagnosis={props.onStartDiagnosis} />
            <ServiceCard services={props.services} onReloadServices={props.onReloadServices} />
            <section className="page-card help-card contact">
              <div>
                <h2><span className="help-card-icon"><Icon name="headset" size={21} /></span>联系客服</h2>
                <div className="help-contact-actions">
                  <Button onClick={() => props.onContactSupport({ topic: 'problem', text: '' })}>提交问题</Button>
                  {onOpenSupportInBrowser && <Button variant="quiet" disabled={actions.isBusy('browser')} onClick={() => void openInBrowser(onOpenSupportInBrowser)}>在浏览器中打开<Icon name="arrow-up-right" size={15} /></Button>}
                </div>
              </div>
              {props.supportQrUrl !== undefined && <div className="help-qr"><img src={props.supportQrUrl} alt="客服二维码" /><span>微信扫码</span></div>}
            </section>
          </div>

          <div className="help-results">
            {localIssue && <LocalIssueCard issue={localIssue} fixing={isFixing(localIssue.id)} onFix={() => void fix(localIssue)} onOpenDiagnosis={props.onOpenDiagnosis} />}
            <div className={classNames('help-results-heading', localIssue && 'after-issue')}>
              <h2>{searching ? '相关问题' : '常见问题'}</h2>
              {!searching && <Segmented label="问题分类" options={categoryOptions} value={view.categoryId ?? ''} onChange={(id) => onViewChange({ categoryId: id || null })} />}
            </div>
            {found.length > 0 ? (
              <ul className="help-articles">
                {found.map((article) => (
                  <li key={article.id}>
                    <button type="button" className="page-card" onClick={() => props.onOpenArticle(article.id)}>
                      <span className="help-article-icon"><Icon name={categories.find(({ id }) => id === article.categoryId)?.icon ?? 'life-buoy'} size={18} /></span>
                      <b className="xm-nowrap">{article.title}</b>
                      <Icon name="chevron-right" size={16} />
                    </button>
                  </li>
                ))}
              </ul>
            ) : (
              <div className="page-card help-nothing" role="status">
                <img src={emptyBird} height={104} alt="" />
                <b>没有找到相关问题</b>
                <Button onClick={() => props.onContactSupport({ topic: 'problem', text: view.query.trim() })}><Icon name="headset" size={16} />联系客服</Button>
              </div>
            )}
          </div>

          {links.length > 0 && (
            <div className="page-links help-links">
              {links.map(({ label, open }, index) => <span key={label}>{index > 0 && <i className="page-rule" />}<Button variant="quiet" onClick={open}>{label}</Button></span>)}
            </div>
          )}
        </div>
      </ScrollArea>
    </div>
  )
}
