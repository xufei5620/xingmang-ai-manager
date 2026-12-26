import { changeSession, fixSampleIssue, openSupport, summarizeDiagnosis, useSupportSession, type SupportSession } from '../../fixtures/support-session'
import { SupportDialogSample } from '../../fixtures/SupportDialogSample'
import { helpArticles, helpCategories } from '../../pages/help/help-content'
import { HelpArticlePage } from '../../pages/help/HelpArticlePage'
import { definePreviewPage, type PreviewContext } from '../preview-page'

function HelpArticlePreview({ initial, context }: { initial: Partial<SupportSession>; context: PreviewContext }) {
  const { goTo, notify } = context
  const session = useSupportSession(initial)
  return (
    <>
      <HelpArticlePage
        back={{ label: '帮助与客服', onBack: () => goTo('help') }}
        sessionRevision={0}
        categories={helpCategories}
        articles={helpArticles}
        articleId={session.articleId}
        diagnosis={summarizeDiagnosis(session)}
        solvedArticleIds={session.solved}
        onOpenArticle={(articleId) => changeSession(() => ({ articleId }))}
        onOpenTarget={(target) => goTo(target === 'new-conversation' ? 'home' : target)}
        onOpenDiagnosis={() => goTo('diagnosis')}
        onFixIssue={fixSampleIssue}
        onMarkSolved={(id) => {
          changeSession(({ solved }) => ({ solved: [...solved, id] }))
          return { ok: true }
        }}
        onContactSupport={openSupport}
        onNotify={notify}
      />
      <SupportDialogSample session={session} notify={notify} />
    </>
  )
}

export default definePreviewPage<Partial<SupportSession>>({
  id: 'help-article',
  place: 'main',
  data: {},
  scenarios: { 帮助与客服3_解决步骤: { data: { articleId: 'api-key' } } },
  draw: (initial, context) => <HelpArticlePreview initial={initial} context={context} />,
})
