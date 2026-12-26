import { AppLayout } from '../../app/AppLayout'
import { BotColumn } from './BotColumn'
import { BotCreate } from './BotCreate'
import { BotDetail } from './BotDetail'
import { BotOverview, BotWelcome } from './BotOverview'
import type { BotsPageProps } from './types'
import './bots.css'

export function BotsPage({ view, overview, mail, now, newCompanionId, voiceButton, back, actions }: BotsPageProps) {
  const empty = overview.companions.length === 0 && mail === null
  const column = (
    <BotColumn
      bots={overview.companions}
      mail={mail}
      activeId={view.page === 'detail' ? view.bot.companionId : null}
      onOpenOverview={actions.onOpenOverview}
      onOpenBot={actions.onOpenBot}
      onOpenMail={actions.onOpenMail}
    />
  )
  return (
    <div className="bots-page">
      <AppLayout appId="bots" back={back} column={column}>
        <div className="bots-body">
          {view.page === 'overview' && (empty
            ? <BotWelcome voiceButton={voiceButton} actions={actions} />
            : <BotOverview overview={overview} mail={mail} now={now} newCompanionId={newCompanionId} actions={actions} />)}
          {view.page === 'create' && <BotCreate draft={view.draft} suggestedKinds={overview.suggestedKinds} voiceButton={voiceButton} actions={actions} />}
          {view.page === 'detail' && <BotDetail key={view.bot.companionId} bot={view.bot} startsAtLogin={overview.runsWithoutOpening} now={now} actions={actions} />}
        </div>
      </AppLayout>
    </div>
  )
}
