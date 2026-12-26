import { useEffect, useRef, useState } from 'react'
import type { AutomationOverview, AutomationTaskDraft } from '../../../core/automation-contract'
import { createSampleActions, everythingAvailable, sampleNow, deletingOverview, sampleOverview, skippedOverview, waitingAnswerOverview } from '../../fixtures/automations'
import { sampleCounts } from '../../fixtures/shell'
import type { DesktopPlatform } from '../../app/types'
import { createBlankDraft } from '../../pages/automations/automation-state'
import { AutomationsPage } from '../../pages/automations/AutomationsPage'
import { definePreviewPage, type PreviewContext } from '../preview-page'

interface AutomationsPreviewData {
  overview: AutomationOverview
  initialDraft?: AutomationTaskDraft
  /** 界面稿里没有「选择文件夹」和 Windows 上那句提醒，跟它比的画面不带。 */
  folders?: boolean
  platform?: DesktopPlatform
  scrolledToEnd?: boolean
}

function AutomationsPreview({ data, context }: { data: AutomationsPreviewData; context: PreviewContext }) {
  const [overview, setOverview] = useState(data.overview)
  // 界面稿里没有这一张：网址后面加 &damaged 看任务文件坏了的样子。
  const [damaged, setDamaged] = useState(() => new URLSearchParams(window.location.search).has('damaged'))
  const [unfinished, setUnfinished] = useState<AutomationTaskDraft | null>(null)
  const latest = useRef(data.overview)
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
      overview={damaged ? null : overview}
      loadError={damaged ? { text: '自动任务读取失败，原有内容未修改。', damaged } : undefined}
      now={sampleNow}
      available={everythingAvailable}
      actions={actions}
      unfinished={unfinished}
      initialDraft={data.initialDraft}
      folders={data.folders}
      platform={data.platform}
      onUnfinishedChange={setUnfinished}
      onReload={() => setDamaged(false)}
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
  data: { overview: deletingOverview, folders: true, platform: 'windows' },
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
