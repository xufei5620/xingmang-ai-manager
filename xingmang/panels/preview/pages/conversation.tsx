import { conversationScenarios, openedConversation, type ConversationScenario } from '../../fixtures/conversation'
import { ConversationPreview } from '../../fixtures/ConversationPreview'
import { sidebarAccount } from '../../fixtures/shell'
import { definePreviewPage } from '../preview-page'

export default definePreviewPage<ConversationScenario>({
  id: 'conversation',
  place: 'main',
  // 左边没有“一段对话”这一项，亮的是它所在的历史对话。
  highlightId: 'history',
  data: openedConversation,
  scenarios: Object.fromEntries(Object.entries(conversationScenarios).map(([name, scenario]) => {
    const { theme, open, balance } = scenario
    return [name, { theme, open, account: balance ? { ...sidebarAccount, balance: balance.text, balanceLow: balance.low } : undefined, data: scenario }]
  })),
  draw: (scenario, { openFeatures, back, notify }) => <ConversationPreview scenario={scenario} openFeatures={openFeatures} back={back} onNotify={notify} />,
})
