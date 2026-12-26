import { useEffect, useRef, useState } from 'react'
import type { AutomationOverview, AutomationTaskDraft } from '../../../core/automation-contract'
import { createSampleActions, everythingAvailable, sampleNow, sampleOverview, skippedOverview, waitingAnswerOverview } from '../../fixtures/automations'
import { sampleCounts } from '../../fixtures/shell'
import { createBlankDraft } from '../../pages/automations/automation-state'
import { AutomationsPage } from '../../pages/automations/AutomationsPage'
import { definePreviewPage, type PreviewContext } from '../preview-page'

interface AutomationsPreviewData {
  overview: AutomationOverview
  initialDraft?: AutomationTaskDraft
  /** 界面稿里没有「选择文件夹」，跟它比的画面不带。 */
  folders?: boolean
  scrolledToEnd?: boolean
}

function AutomationsPreview({ data, context }: { data: AutomationsPreviewData; context: PreviewContext }) {
  const [overview, setOverview] = useState(data.overview)
  const [unfinished, setUnfinished] = useState<AutomationTaskDraft | null>(null)
  const latest = useRef(overview)
  const [actions] = useState(() => createSampleActions(() => latest.current, (next) => {
    latest.current = next
    setOverview(next)
  }))
  useEffect(() => {
    const view = data.scrolledToEnd ? document.querySelector('.automations .xm-scroll-view') : null
    if (view) view.scrollTop = view.scrollHeight
  }, [data.scrolledToEnd])
  return (
    <AutomationsPage
      overview={overview}
      now={sampleNow}
      available={everythingAvailable}
      actions={actions}
      unfinished={unfinished}
      initialDraft={data.initialDraft}
      folders={data.folders}
      onUnfinishedChange={setUnfinished}
      onReload={context.notYet}
      onOpenConversation={() => context.goTo('conversation')}
      onAddPlugin={() => context.goTo('skills')}
      onNotify={context.notify}
    />
  )
}

const counts = sampleCounts
/** 有一个任务在等客户回答的那两张，左侧栏多一件。 */
const waitingCounts = { ...sampleCounts, automations: 3 }

export default definePreviewPage<AutomationsPreviewData>({
  id: 'automations',
  place: 'main',
  data: { overview: { ...sampleOverview, launchAtLogin: false }, folders: true },
  scenarios: {
    自动任务: { counts, data: { overview: sampleOverview } },
    自动任务_新建任务: { counts, open: '每日单词', data: { overview: sampleOverview } },
    自动任务_新建任务_填写中: { counts, data: { overview: sampleOverview, initialDraft: { ...createBlankDraft(sampleOverview), content: '每天整理订单' } } },
    自动任务_待回答: { counts: waitingCounts, data: { overview: waitingAnswerOverview } },
    自动任务_本次未运行: { counts: waitingCounts, data: { overview: skippedOverview, scrolledToEnd: true } },
    停下4_自动任务记录: { counts, data: { overview: sampleOverview, scrolledToEnd: true } },
  },
  draw: (data, context) => <AutomationsPreview data={data} context={context} />,
})
