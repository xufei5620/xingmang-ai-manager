import type { ReactNode } from 'react'
import { WorkPage, type WorkPageProps } from '../../pages/works/WorkPage'
import { definePreviewPage } from '../preview-page'
import { LedgerSample } from '../works/LedgerSample'
import { SignupSample } from '../works/SignupSample'

type WorksPreviewData = Pick<WorkPageProps, 'title' | 'icon' | 'background'> & { sample: ReactNode }

const ledger: WorksPreviewData = { title: '记账小工具', icon: 'wallet', background: '#f3ebdd', sample: <LedgerSample /> }
const signup: WorksPreviewData = { title: '活动报名表', icon: 'clipboard-list', background: '#e9e8f3', sample: <SignupSample /> }

export default definePreviewPage<WorksPreviewData>({
  id: 'work',
  place: 'main',
  insideApp: true,
  data: ledger,
  scenarios: {
    应用6_我的作品_记账: {},
    应用6_我的作品_报名表: { data: signup },
  },
  draw: ({ sample, ...work }, context) => (
    <WorkPage {...work} back={{ ...context.back, label: '应用中心' }} state={{ status: 'open' }} onContinue={() => context.goTo('conversation')} onReload={context.notYet}>
      {sample}
    </WorkPage>
  ),
})
