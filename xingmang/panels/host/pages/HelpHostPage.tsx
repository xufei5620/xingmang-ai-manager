import { useEffect, useRef, useState } from 'react'
import type { AccountKind } from '../../../core/account-contract'
import type { DiagnosticsCheckState, DiagnosticsDomainService } from '../../../core/diagnostics-contract'
import { DiagnosisPage } from '../../pages/diagnosis/DiagnosisPage'
import { helpArticles, helpCategories } from '../../pages/help/help-content'
import { HelpArticlePage } from '../../pages/help/HelpArticlePage'
import { HelpPage } from '../../pages/help/HelpPage'
import { SupportDialog } from '../../pages/help/SupportDialog'
import type { HelpServiceStatus, HelpView } from '../../pages/help/types'
import { LogsPage } from '../../pages/logs/LogsPage'
import type { LogEntry } from '../../pages/logs/types'
import type { HostActionResult } from '../../pages/shared/host-action'
import type { LoadState } from '../../pages/shared/load-state'
import { readResult } from '../../pages/shared/read-result'
import { Dialog } from '../../ui/Dialog'
import { readXingmangUiBridge, type UiDomainApi } from '../bridge'
import { useOpenActions } from '../open-actions'
import { diagnosisRequest, settingsRequest } from '../page-request'
import { defineHostPage, type HostPageProps } from './define'
import {
  articlesForOpenFeatures, createActionWaiter, failureOf, logSources, pageOfTarget, presentLogs, presentRun, presentServices,
  runHostAction, summarizeCheck,
} from './help-model'
import { readSupportReport, useSupportDraft } from './support-draft'

declare module '../bridge' {
  interface UiDomainApis { readonly diagnostics: UiDomainApi<DiagnosticsDomainService> }
}

type HelpScreen =
  | { readonly id: 'home' }
  | { readonly id: 'article'; readonly articleId: string }
  | { readonly id: 'diagnosis' }
  | { readonly id: 'logs' }

const emptyCheck: DiagnosticsCheckState = { revision: -1, run: { status: 'idle' }, issues: [], fixed: [], optional: [], healthy: [] }
const loading = { status: 'loading' } as const
const homeScreen: HelpScreen = { id: 'home' }

/** 设置和帮助只共用这张日志页。主进程负责脱敏、复制和导出，界面只交回条目编号。 */
export function HostLogsPage({ domains: { diagnostics }, back, showToast }: Pick<HostPageProps<'diagnostics'>, 'domains' | 'back' | 'showToast'>) {
  const [logs, setLogs] = useState<LoadState<ReadonlyArray<LogEntry>>>(loading)
  const [logsAttempt, setLogsAttempt] = useState(0)
  const exportId = useRef<string | null>(null)

  useEffect(() => {
    let current = true
    setLogs(loading)
    // 严格模式会立即卸载再挂一次，等本轮挂载确定后只读一次。
    queueMicrotask(async () => {
      if (!current) return
      const result = await readResult(() => diagnostics.listLogs(), '日志读取失败')
      if (current) setLogs(result.ok ? { status: 'ready', data: presentLogs(result.data, new Date()) } : { status: 'failed', message: result.error.customerMessage })
    })
    return () => { current = false }
  }, [diagnostics, logsAttempt])

  return (
    <LogsPage
      back={back}
      sessionRevision={0}
      sources={logSources}
      entries={logs}
      onReload={() => setLogsAttempt((attempt) => attempt + 1)}
      onOpenFolder={() => runHostAction(diagnostics.openLogFolder())}
      onExport={async (entryIds) => {
        const result = await diagnostics.exportLogs({ entryIds })
        if (!result.ok) return failureOf(result)
        exportId.current = result.data.exportId
        return { ok: true, count: result.data.count, folderLabel: result.data.folderLabel }
      }}
      onOpenExported={() => exportId.current === null ? { ok: false } : runHostAction(diagnostics.revealExport({ exportId: exportId.current }))}
      onCopy={(_text, entryId) => runHostAction(diagnostics.copyLog({ entryId }))}
      onNotify={showToast}
    />
  )
}

/** 帮助、解决步骤、检测修复、运行日志是一页里的四屏：来回走时草稿和检测结果都还在。 */
function HelpHostPage(props: HostPageProps<'diagnostics'>) {
  const { domains, openFeatures, showToast, navigate } = props
  const { diagnostics } = domains
  const openWebsite = useOpenActions(diagnostics)
  const [trail, setTrail] = useState<readonly HelpScreen[]>([homeScreen])
  const [view, setView] = useState<HelpView>({ query: '', categoryId: null })
  const [check, setCheck] = useState(emptyCheck)
  const resetRevision = useRef(emptyCheck.revision)
  const [services, setServices] = useState<LoadState<HelpServiceStatus>>(loading)
  const [servicesAttempt, setServicesAttempt] = useState(0)
  const [solved, setSolved] = useState<ReadonlyArray<string>>([])
  const [contact, setContact] = useState<{ readonly lines: ReadonlyArray<string>; readonly qrUrl?: string }>({ lines: [] })
  const support = useSupportDraft(props)
  const supportOpen = support.draft !== null
  const openSupport = support.open
  const [reportAttempt, setReportAttempt] = useState(0)
  const [report, setReport] = useState<LoadState<string>>(loading)
  const [waiter] = useState(createActionWaiter)
  const reportId = useRef<string | null>(null)
  const screen = trail.at(-1) ?? homeScreen
  const previous = trail.at(-2)
  const [account, setAccount] = useState<{ source: typeof diagnostics; kind: AccountKind }>()
  const articles = articlesForOpenFeatures(helpArticles, openFeatures, account?.source === diagnostics ? account.kind : undefined)

  useEffect(() => {
    let current = true
    function accept(next: DiagnosticsCheckState) {
      if (!current) return
      // 清空检测结果和结束修复可能紧接着到，不能等页面重新渲染才知道这一轮已失效。
      if (next.run.status === 'idle') resetRevision.current = Math.max(resetRevision.current, next.revision)
      setCheck((known) => next.revision > known.revision ? next : known)
    }
    const unsubscribe = diagnostics.subscribe((event) => {
      if (event.type === 'check-changed') accept(event.state)
      else waiter.settle(event)
    })
    // 只取本机登录快照的账号类型。换了登录代次就丢弃旧回话，读不到仍能离线看帮助。
    void readXingmangUiBridge()?.account.getSession().then((result) => {
      if (current && result.ok) setAccount({ source: diagnostics, kind: result.data.capabilities.accountKind })
    }).catch(() => undefined)
    void diagnostics.getCheckState().then((result) => { if (result.ok) accept(result.data) }).catch(() => undefined)
    void diagnostics.getSupportContact().then((result) => {
      if (current && result.ok) setContact({ lines: result.data.accountLines, ...(result.data.qrDataUrl ? { qrUrl: result.data.qrDataUrl } : {}) })
    }).catch(() => undefined)
    return () => {
      current = false
      unsubscribe()
    }
  }, [diagnostics, waiter])

  useEffect(() => {
    let current = true
    let reading = false
    let recovered = false
    let retryIfFailed = false
    async function read() {
      reading = true
      setServices(loading)
      const result = await readResult(() => diagnostics.getServiceStatus())
      if (!current) return
      reading = false
      // 主进程会复用还没结束的查询。断网那次晚回来时，等它失败才补读。
      const retry = retryIfFailed && !result.ok
      retryIfFailed = false
      if (retry) return void read()
      setServices(result.ok ? { status: 'ready', data: presentServices(result.data, new Date()) } : { status: 'failed' })
    }
    function offline() {
      recovered = false
      retryIfFailed = false
    }
    function online() {
      if (recovered) return
      recovered = true
      if (reading) retryIfFailed = true
      else void read()
    }
    window.addEventListener('offline', offline)
    window.addEventListener('online', online)
    void read()
    return () => {
      current = false
      window.removeEventListener('offline', offline)
      window.removeEventListener('online', online)
    }
  }, [diagnostics, servicesAttempt])

  // 从消息里点进来的直接看检测结果；这一页本来就开着时也要换过去。
  useEffect(() => {
    function openRequested(): void {
      if (!diagnosisRequest.take()) return
      // 就在帮助页点通知时不会卸载页面，按客服窗口自己的关闭流程保留这次的文字和截图。
      if (supportOpen || support.opening) void support.close()
      setTrail([homeScreen, { id: 'diagnosis' }])
    }
    openRequested()
    return diagnosisRequest.watch(openRequested)
  }, [supportOpen, support.opening])

  useEffect(() => {
    if (!supportOpen) return undefined
    let current = true
    const checked = support.draft?.screenshot
    setReport(loading)
    reportId.current = null
    void readSupportReport(diagnostics, checked).then((result) => {
      if (!current) return
      if (result.ok) {
        reportId.current = result.data.reportId
        if (props.signedIn && result.data.screenshotAvailable === false) support.forgetMissingScreenshot(checked)
      }
      setReport(result.ok ? { status: 'ready', data: result.data.report } : { status: 'failed', message: result.error.customerMessage })
    }).catch(() => { if (current) setReport({ status: 'failed' }) })
    return () => { current = false }
  }, [diagnostics, supportOpen, reportAttempt, props.signedIn])

  function open(next: HelpScreen) {
    setTrail((current) => [...current, next])
  }

  function back(label: string) {
    return { label, onBack: () => setTrail((current) => current.length > 1 ? current.slice(0, -1) : current) }
  }

  function backLabel(): string {
    if (previous?.id === 'diagnosis') return '检测修复'
    if (previous?.id === 'article') return '解决步骤'
    return '帮助与客服'
  }

  function startCheck(): Promise<HostActionResult> {
    return runHostAction(diagnostics.startCheck())
  }

  function fixIssue(issueId: string): Promise<HostActionResult> {
    return waiter.start(diagnostics.fixIssue({ issueId }))
  }

  function openLogs() {
    open({ id: 'logs' })
  }

  function openPolicy(link: 'terms' | 'privacy') {
    void openWebsite(link, () => diagnostics.openLink({ link }), (text) => showToast({ text }), '网页未能打开，请重试')
  }

  const summary = summarizeCheck(check)
  let page
  if (screen.id === 'article') {
    page = (
      <HelpArticlePage
        back={back(backLabel())}
        sessionRevision={0}
        categories={helpCategories}
        articles={articles}
        articleId={screen.articleId}
        diagnosis={summary}
        solvedArticleIds={solved}
        onOpenArticle={(articleId) => setTrail((current) => [...current.slice(0, -1), { id: 'article', articleId }])}
        onOpenTarget={(target) => {
          if (target === 'diagnosis') return open({ id: 'diagnosis' })
          const id = pageOfTarget(target, openFeatures)
          if (id === 'settings' && target === 'network-settings') settingsRequest.ask('network')
          if (id) navigate(id)
        }}
        onOpenDiagnosis={() => open({ id: 'diagnosis' })}
        onFixIssue={fixIssue}
        onMarkSolved={(articleId) => {
          setSolved((current) => [...current, articleId])
          return { ok: true }
        }}
        onContactSupport={openSupport}
        onNotify={showToast}
      />
    )
  } else if (screen.id === 'diagnosis') {
    page = (
      <DiagnosisPage
        back={back(backLabel())}
        sessionRevision={0}
        run={presentRun(check.run, new Date())}
        issues={check.issues}
        fixed={check.fixed}
        optional={check.optional}
        healthy={check.healthy}
        onStart={startCheck}
        onStop={() => runHostAction(diagnostics.stopCheck())}
        onFix={fixIssue}
        isCheckCurrent={() => check.revision > resetRevision.current}
        onUndo={(issueId) => waiter.start(diagnostics.undoFix({ issueId }))}
        onInstall={(itemId) => waiter.start(diagnostics.installOptional({ itemId }))}
        onOpenLogs={openLogs}
        onExportBundle={async () => {
          const result = await diagnostics.exportBundle()
          if (!result.ok) return failureOf(result)
          const { exportId, folderLabel } = result.data
          return { ok: true, folderLabel, openFolder: () => runHostAction(diagnostics.revealExport({ exportId })) }
        }}
        onContactSupport={() => openSupport({ topic: 'problem', text: check.run.status === 'done' && check.fixed.length > 0 ? '检测修复后仍有问题' : '' })}
        onNotify={showToast}
      />
    )
  } else if (screen.id === 'logs') {
    page = <HostLogsPage domains={domains} back={back(backLabel())} showToast={showToast} />
  } else {
    page = (
      <HelpPage
        sessionRevision={0}
        categories={helpCategories}
        articles={articles}
        view={view}
        diagnosis={summary}
        services={services}
        supportQrUrl={contact.qrUrl}
        onViewChange={(change) => setView((current) => ({ ...current, ...change }))}
        onOpenDiagnosis={() => open({ id: 'diagnosis' })}
        onStartDiagnosis={() => {
          open({ id: 'diagnosis' })
          void startCheck().then((result) => { if (!result.ok) showToast({ text: result.message ?? '没能开始检测，请重试' }) }).catch(() => showToast({ text: '没能开始检测，请重试' }))
        }}
        onFixIssue={fixIssue}
        onReloadServices={() => setServicesAttempt((attempt) => attempt + 1)}
        onOpenArticle={(articleId) => open({ id: 'article', articleId })}
        onContactSupport={openSupport}
        onOpenSupportInBrowser={() => runHostAction(diagnostics.openLink({ link: 'support' }))}
        onOpenLogs={openLogs}
        onOpenTerms={() => openPolicy('terms')}
        onOpenPrivacy={() => openPolicy('privacy')}
        onNotify={showToast}
      />
    )
  }

  return (
    <>
      {page}
      {support.opening && (
        <Dialog label="正在读取草稿" width={360} onClose={support.close}>
          <div className="support-main" role="status">正在读取草稿…</div>
          <button type="button" className="support-close" aria-label="关闭" onClick={support.close}>×</button>
        </Dialog>
      )}
      {support.draft && (
        <SupportDialog
          sessionRevision={0}
          draft={support.draft}
          report={report}
          accountLines={contact.lines}
          {...(contact.qrUrl ? { qrUrl: contact.qrUrl } : {})}
          onDraftChange={support.change}
          onReloadReport={() => setReportAttempt((attempt) => attempt + 1)}
          onCaptureScreenshot={async (pasted) => {
            const result = pasted ? await diagnostics.attachSupportScreenshot({ bytes: pasted }) : await diagnostics.captureWindow()
            return result.ok ? { ok: true, screenshot: { id: result.data.screenshotId, url: result.data.dataUrl } } : failureOf(result)
          }}
          onCopyMessage={async (message) => {
            const result = await diagnostics.copySupportMessage({
              topic: message.topic,
              text: message.text,
              reportId: message.report === null ? null : reportId.current,
              screenshotId: message.screenshotId,
            })
            return result.ok ? { ok: true, ...result.data } : failureOf(result)
          }}
          onCopyAccount={(text) => runHostAction(diagnostics.copyText({ text }))}
          onOpenConversation={() => runHostAction(diagnostics.openLink({ link: 'support' }))}
          onClose={support.close}
          onSent={support.sent}
          onNotify={showToast}
        />
      )}
    </>
  )
}

export const helpPage = defineHostPage({ id: 'help', requires: ['diagnostics'], worksSignedOut: true, Page: HelpHostPage })
