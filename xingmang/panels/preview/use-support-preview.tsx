import { useEffect, useState, type ReactNode } from 'react'
import { diagnosisFixed, diagnosisHealthy, diagnosisIssues, diagnosisOptional, diagnosisOrder, helpServicesNormal, helpServicesSlowImage, logEntries, logSources, supportAccountLines, supportQrSample, supportReportSample, supportScreenshotSample } from '../fixtures/help'
import { DiagnosisPage } from '../pages/diagnosis/DiagnosisPage'
import type { DiagnosisRun } from '../pages/diagnosis/types'
import { helpArticles, helpCategories } from '../pages/help/help-content'
import { HelpArticlePage } from '../pages/help/HelpArticlePage'
import { HelpPage } from '../pages/help/HelpPage'
import { buildSupportDraft } from '../pages/help/support-message'
import { SupportDialog } from '../pages/help/SupportDialog'
import type { DiagnosisSummary, HelpTarget, HelpView, SupportDraft, SupportRequest } from '../pages/help/types'
import { LogsPage } from '../pages/logs/LogsPage'
import type { HostActionSuccess } from '../pages/shared/host-action'
import type { ToastMessage } from '../ui/Toast'
import type { SupportScenario } from './scenarios-help'

interface SupportPreviewOptions {
  scenario?: SupportScenario
  activeId: string
  onNavigate(id: string): void
  onNotify(toast: ToastMessage): void
}

const total = diagnosisOrder.length
const done: HostActionSuccess = { ok: true }

function finishLater(milliseconds: number, finish: () => void): Promise<HostActionSuccess> {
  return new Promise((resolve) => {
    window.setTimeout(() => {
      finish()
      resolve(done)
    }, milliseconds)
  })
}

function runningAt(completed: number): DiagnosisRun {
  return { status: 'running', completed, total, currentName: diagnosisOrder[Math.min(completed, total - 1)] ?? '' }
}

/** 帮助、步骤、检测修复、日志和联系客服弹窗的示例动作，隔一小会儿就成功。 */
export function useSupportPreview({ scenario, activeId, onNavigate, onNotify }: SupportPreviewOptions): { page: ReactNode; dialog: ReactNode } {
  const [view, setView] = useState<HelpView>({ query: scenario?.query ?? '', categoryId: null })
  const [articleId, setArticleId] = useState(scenario?.articleId ?? 'tool-install')
  const [solved, setSolved] = useState<ReadonlyArray<string>>([])
  const [issues, setIssues] = useState(scenario?.allFixed ? [] : diagnosisIssues)
  const [fixed, setFixed] = useState(scenario?.allFixed ? diagnosisFixed : [])
  const [optional, setOptional] = useState(diagnosisOptional)
  const [run, setRun] = useState<DiagnosisRun>(scenario?.runningAt === undefined ? { status: 'done', total, finishedLabel: '刚刚' } : runningAt(scenario.runningAt))
  const [ticking, setTicking] = useState(false)
  const [draft, setDraft] = useState<SupportDraft>(scenario?.draft ?? buildSupportDraft({ topic: 'problem', text: '' }))
  const [draftKept, setDraftKept] = useState(false)
  const [supportOpen, setSupportOpen] = useState(scenario?.draft !== undefined)

  useEffect(() => {
    if (!ticking || run.status !== 'running') return undefined
    const next = run.completed + 1
    const timer = window.setTimeout(() => {
      setRun(next >= total ? { status: 'done', total, finishedLabel: '刚刚' } : runningAt(next))
      if (next >= total) setTicking(false)
    }, 150)
    return () => window.clearTimeout(timer)
  }, [run, ticking])

  function start() {
    setRun(runningAt(0))
    setTicking(true)
    return done
  }

  function fixIssue(issueId: string) {
    return finishLater(900, () => {
      setIssues((current) => current.filter(({ id }) => id !== issueId))
      setFixed((current) => [...current.filter(({ id }) => id !== issueId), ...diagnosisFixed.filter(({ id }) => id === issueId)])
    })
  }

  function undoFix(issueId: string) {
    return finishLater(400, () => {
      setFixed((current) => current.filter(({ id }) => id !== issueId))
      setIssues((current) => diagnosisIssues.filter(({ id }) => id === issueId || current.some((issue) => issue.id === id)))
    })
  }

  function install(itemId: string) {
    setOptional((current) => current.map((item) => item.id === itemId ? { ...item, status: { kind: 'installing', percent: 40 } } : item))
    return finishLater(1500, () => setOptional((current) => current.map((item) => item.id === itemId ? { ...item, status: { kind: 'installed' } } : item)))
  }

  function contactSupport(request: SupportRequest) {
    // 上次写到一半的还留着，这次又没带新内容，就接着上次的写。
    if (!draftKept || request.text) setDraft(buildSupportDraft(request))
    setSupportOpen(true)
  }

  function openArticle(id: string) {
    setArticleId(id)
    onNavigate('help-article')
  }

  function openTarget(target: HelpTarget) {
    if (target === 'diagnosis') onNavigate('diagnosis')
    else if (target === 'new-conversation') onNavigate('home')
    else if (target === 'history' || target === 'agents') onNavigate(target)
    else onNotify({ text: '这一步还没做' })
  }

  const notYet = () => onNotify({ text: '这一步还没做' })
  const diagnosis: DiagnosisSummary = run.status === 'done' || run.status === 'stopped' ? { status: 'done', issues, fixed } : { status: 'running' }
  const backToHelp = { label: '帮助与客服', onBack: () => onNavigate('help') }

  function renderPage(): ReactNode {
    if (activeId === 'help') {
      return (
        <HelpPage
          back={{ label: '首页', onBack: () => onNavigate('home') }}
          sessionRevision={0}
          categories={helpCategories}
          articles={helpArticles}
          view={view}
          diagnosis={diagnosis}
          services={{ status: 'ready', data: scenario?.imageServiceSlow ? helpServicesSlowImage : helpServicesNormal }}
          supportQrUrl={supportQrSample}
          onViewChange={(change) => setView((current) => ({ ...current, ...change }))}
          onOpenDiagnosis={() => onNavigate('diagnosis')}
          onStartDiagnosis={() => {
            start()
            onNavigate('diagnosis')
          }}
          onFixIssue={fixIssue}
          onReloadServices={notYet}
          onOpenArticle={openArticle}
          onContactSupport={contactSupport}
          onOpenSupportInBrowser={() => done}
          onOpenLogs={() => onNavigate('logs')}
          onOpenTerms={notYet}
          onOpenPrivacy={notYet}
          onOpenReleaseNotes={notYet}
          onNotify={onNotify}
        />
      )
    }
    if (activeId === 'help-article') {
      return (
        <HelpArticlePage
          back={backToHelp}
          sessionRevision={0}
          categories={helpCategories}
          articles={helpArticles}
          articleId={articleId}
          diagnosis={diagnosis}
          solvedArticleIds={solved}
          onOpenArticle={setArticleId}
          onOpenTarget={openTarget}
          onOpenDiagnosis={() => onNavigate('diagnosis')}
          onFixIssue={fixIssue}
          onMarkSolved={(id) => {
            setSolved((current) => [...current, id])
            return done
          }}
          onContactSupport={contactSupport}
          onNotify={onNotify}
        />
      )
    }
    if (activeId === 'diagnosis') {
      return (
        <DiagnosisPage
          back={backToHelp}
          sessionRevision={0}
          run={run}
          issues={issues}
          fixed={fixed}
          optional={optional}
          healthy={diagnosisHealthy}
          onStart={start}
          onStop={() => {
            setTicking(false)
            setRun((current) => current.status === 'running' ? { status: 'stopped', completed: current.completed, total } : current)
            return done
          }}
          onFix={fixIssue}
          onUndo={undoFix}
          onInstall={install}
          onOpenLogs={() => onNavigate('logs')}
          onContactSupport={() => contactSupport({ topic: 'problem', text: '检测修复后仍有问题' })}
          onNotify={onNotify}
        />
      )
    }
    if (activeId === 'logs') {
      return (
        <LogsPage
          back={backToHelp}
          sessionRevision={0}
          sources={logSources}
          entries={{ status: 'ready', data: logEntries }}
          onReload={notYet}
          onOpenFolder={() => done}
          onExport={(ids) => ({ ok: true, count: ids.length, folderLabel: '下载' })}
          onOpenExported={() => done}
          onCopy={() => done}
          onNotify={onNotify}
        />
      )
    }
    return undefined
  }

  const dialog = supportOpen && (
    <SupportDialog
      sessionRevision={0}
      draft={draft}
      report={{ status: 'ready', data: supportReportSample }}
      accountLines={supportAccountLines}
      qrUrl={supportQrSample}
      onDraftChange={(change) => setDraft((current) => ({ ...current, ...change }))}
      onCaptureScreenshot={() => ({ ok: true, screenshot: supportScreenshotSample })}
      onCopyMessage={() => ({ ok: true, screenshotIncluded: true })}
      onCopyAccount={() => done}
      onOpenConversation={() => done}
      onClose={(unsent) => {
        setSupportOpen(false)
        setDraftKept(unsent)
        if (unsent) onNotify({ text: '内容已保留', actionLabel: '继续编辑', onAction: () => setSupportOpen(true) })
      }}
      onNotify={onNotify}
    />
  )
  return { page: renderPage(), dialog }
}
