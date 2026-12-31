import { AppLayout } from '../../app/AppLayout'
import { BotColumn } from './BotColumn'
import { BotCreate } from './BotCreate'
import { BotDetail } from './BotDetail'
import { BotOverview, BotWelcome, presetKinds } from './BotOverview'
import type { BotsPageProps } from './types'
import './bots.css'

export function BotsPage({ view, overview, memoryRetryIds, mail, mailOpen = true, now, newCompanionId, voiceButton, back, actions, requestDraft, describing }: BotsPageProps) {
  const empty = overview.companions.length === 0 && mail === null && !overview.unreadable && !overview.newerVersion
  const joined = view.page === 'detail' && (view.bot.kind === 'custom' || overview.companions.some(({ companionId }) => companionId === view.bot.companionId))
  const column = (
    <BotColumn
      bots={overview.companions}
      memoryRetryIds={memoryRetryIds}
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
            ? <BotWelcome kinds={mailOpen ? presetKinds : presetKinds.filter((kind) => kind !== 'mail')} voiceButton={voiceButton} actions={actions} requestDraft={requestDraft} describing={describing} draft={view.draft} />
            : <BotOverview overview={overview} mail={mail} now={now} newCompanionId={newCompanionId} actions={actions} />)}
          {view.page === 'create' && <BotCreate draft={view.draft} request={view.request} suggestedKinds={overview.suggestedKinds} voiceButton={voiceButton} actions={actions} requestDraft={requestDraft} describing={describing} />}
          {view.page === 'detail' && <BotDetail key={view.bot.companionId} bot={view.bot} joined={joined} startsAtLogin={overview.runsWithoutOpening} now={now} actions={actions} />}
        </div>
      </AppLayout>
    </div>
  )
}
