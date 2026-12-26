import { historyEntries } from '../../fixtures/history'
import { HistoryPreview } from '../../fixtures/HistoryPreview'
import { firstReleaseFeatures } from '../../fixtures/open-features'
import type { HistoryState } from '../../pages/history/HistoryPage'
import { definePreviewPage } from '../preview-page'

const asking: HistoryState = {
  status: 'ready',
  entries: historyEntries.map((entry) => entry.id === 'sales' ? { ...entry, status: { kind: 'waiting', label: '待回答', answer: true } } : entry),
}

export default definePreviewPage<HistoryState | undefined>({
  id: 'history',
  place: 'main',
  data: undefined,
  scenarios: {
    历史对话: { data: undefined },
    历史对话_更多操作: { data: undefined, open: '每日销售报表，更多' },
    历史对话_重命名: { data: undefined, open: ['每日销售报表，更多', '重命名'] },
    先开放2_历史对话: { data: undefined, openFeatures: firstReleaseFeatures },
    AI提问14_历史对话待回答: { data: asking, counts: { history: 1, automations: 3, bots: 3 } },
  },
  draw: (state, { goTo, notify, notYet }) => <HistoryPreview initial={state} onOpen={() => goTo('conversation')} onNewConversation={notYet} onNotify={notify} />,
})
