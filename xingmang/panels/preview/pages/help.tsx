import { helpServicesNormal, helpServicesMaintenance, supportKeyRequest, supportPaymentRequest, supportQrSample, supportScreenshotSample } from '../../fixtures/help'
import { changeSession, fixSampleIssue, openSupport, startDiagnosis, summarizeDiagnosis, useSupportSession, type SupportSession } from '../../fixtures/support-session'
import { SupportDialogSample } from '../../fixtures/SupportDialogSample'
import { helpArticles, helpCategories } from '../../pages/help/help-content'
import { HelpPage } from '../../pages/help/HelpPage'
import { definePreviewPage, type PreviewContext } from '../preview-page'

function HelpPreview({ initial, context }: { initial: Partial<SupportSession>; context: PreviewContext }) {
  const { goTo, notify, notYet } = context
  const session = useSupportSession(initial)
  return (
    <>
      <HelpPage
        back={context.back}
        sessionRevision={0}
        categories={helpCategories}
        articles={helpArticles}
        view={session.view}
        diagnosis={summarizeDiagnosis(session)}
        services={{ status: 'ready', data: session.serviceMaintenance ? helpServicesMaintenance : helpServicesNormal }}
        supportQrUrl={supportQrSample}
        onViewChange={(change) => changeSession(({ view }) => ({ view: { ...view, ...change } }))}
        onOpenDiagnosis={() => goTo('diagnosis')}
        onStartDiagnosis={() => {
          startDiagnosis()
          goTo('diagnosis')
        }}
        onFixIssue={fixSampleIssue}
        onReloadServices={notYet}
        onOpenArticle={(articleId) => {
          changeSession(() => ({ articleId }))
          goTo('help-article')
        }}
        onContactSupport={openSupport}
        onOpenSupportInBrowser={() => ({ ok: true })}
        onOpenLogs={() => goTo('logs')}
        onOpenTerms={notYet}
        onOpenPrivacy={notYet}
        onOpenReleaseNotes={notYet}
        onNotify={notify}
      />
      <SupportDialogSample session={session} notify={notify} />
    </>
  )
}

export default definePreviewPage<Partial<SupportSession>>({
  id: 'help',
  place: 'main',
  overHero: true,
  data: {},
  scenarios: {
    帮助与客服1_首页: {},
    帮助与客服2_搜索问题: { data: { view: { query: '连不上网', categoryId: null } } },
    帮助与客服4_服务异常: { data: { serviceMaintenance: true } },
    帮助与客服5_联系客服: { data: { supportOpen: true, draft: { ...supportPaymentRequest, includeReport: true } } },
    帮助与客服5_联系客服_诊断报告: { data: { supportOpen: true, draft: { ...supportKeyRequest, includeReport: true, screenshot: supportScreenshotSample } }, open: '预览' },
    帮助与客服5_联系客服_已复制: { data: { supportOpen: true, draft: { ...supportPaymentRequest, includeReport: true } }, open: '复制并联系客服' },
    帮助与客服_深色: { theme: 'dark' },
  },
  draw: (initial, context) => <HelpPreview initial={initial} context={context} />,
})
