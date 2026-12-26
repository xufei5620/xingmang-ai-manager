import { diagnosisHealthy } from '../../fixtures/help'
import { allFixedSession, fixSampleIssue, installSampleTool, openSupport, runningAt, startDiagnosis, stopDiagnosis, undoSampleFix, useSupportSession, type SupportSession } from '../../fixtures/support-session'
import { SupportDialogSample } from '../../fixtures/SupportDialogSample'
import { DiagnosisPage } from '../../pages/diagnosis/DiagnosisPage'
import { definePreviewPage, type PreviewContext } from '../preview-page'

function DiagnosisPreview({ initial, context }: { initial: Partial<SupportSession>; context: PreviewContext }) {
  const { goTo, notify } = context
  const session = useSupportSession(initial)
  return (
    <>
      <DiagnosisPage
        back={{ label: '帮助与客服', onBack: () => goTo('help') }}
        sessionRevision={0}
        run={session.run}
        issues={session.issues}
        fixed={session.fixed}
        optional={session.optional}
        healthy={diagnosisHealthy}
        onStart={startDiagnosis}
        onStop={stopDiagnosis}
        onFix={fixSampleIssue}
        onUndo={undoSampleFix}
        onInstall={installSampleTool}
        onOpenLogs={() => goTo('logs')}
        onContactSupport={() => openSupport({ topic: 'problem', text: '检测修复后仍有问题' })}
        onNotify={notify}
      />
      <SupportDialogSample session={session} notify={notify} />
    </>
  )
}

export default definePreviewPage<Partial<SupportSession>>({
  id: 'diagnosis',
  place: 'main',
  data: {},
  scenarios: {
    检测修复1_检测中: { data: { run: runningAt(9) } },
    检测修复2_需要处理: {},
    检测修复3_已修复: { data: allFixedSession },
    检测修复_深色: { theme: 'dark' },
  },
  draw: (initial, context) => <DiagnosisPreview initial={initial} context={context} />,
})
