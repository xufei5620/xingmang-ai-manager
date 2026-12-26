import { botsNow } from '../../fixtures/bots'
import { botsScenarios, type BotsScenario } from '../../fixtures/bots-scenarios'
import { sampleCounts } from '../../fixtures/shell'
import { BotsPage } from '../../pages/bots/BotsPage'
import type { BotsActions } from '../../pages/bots/types'
import { IconButton } from '../../ui/controls'
import { definePreviewPage, type PreviewContext } from '../preview-page'

/** 示例数据不会变，点了只提示一句。 */
function createPreviewActions({ notify, notYet }: PreviewContext): BotsActions {
  return new Proxy({} as BotsActions, {
    get: (_, name) => name === 'onNotify' ? (text: string) => notify({ text }) : notYet,
  })
}

const usual = botsScenarios.应用7_Bot_全部Bot
if (!usual) throw new Error('缺少平时那一份 Bot 示例数据')

export default definePreviewPage<BotsScenario>({
  id: 'bots',
  place: 'main',
  data: usual,
  scenarios: Object.fromEntries(Object.entries(botsScenarios).map(([name, scenario]) => {
    const { theme, open, toast, overview, mail } = scenario
    const waiting = overview.companions.filter(({ needsCustomer }) => needsCustomer).length + (mail?.attentionText ? 1 : 0)
    return [name, { theme, open, toast, counts: { ...sampleCounts, bots: waiting }, data: scenario }]
  })),
  draw: ({ view, overview, mail }, context) => (
    <BotsPage
      view={view}
      overview={overview}
      mail={mail}
      now={botsNow}
      back={context.back}
      voiceButton={context.openFeatures.has('voice') && <IconButton icon="mic" iconSize={19} label="语音输入" onClick={context.notYet} />}
      actions={createPreviewActions(context)}
    />
  ),
})
