import type { CompanionSummary } from '../../../core/companion-contract'
import { ColumnEntry, ColumnHeading } from '../../app/AppLayout'
import { PendingTag, StatusMark } from '../../ui/marks'
import { BirdTile } from './BotParts'
import { resolveMark, resolvePose, resolveTag, resolveTone } from './bot-state'
import type { MailBot } from './types'

interface BotColumnProps {
  bots: ReadonlyArray<CompanionSummary>
  memoryRetryIds?: ReadonlySet<string>
  mail: MailBot | null
  /** 正在看的是哪一个，全部 Bot 和新建时是 null。 */
  activeId: string | null
  onOpenOverview(): void
  onOpenBot(companionId: string): void
  onOpenMail(): void
}

function BotMark({ bot }: { bot: CompanionSummary }) {
  const tag = resolveTag(bot)
  const mark = resolveMark(resolveTone(bot))
  if (tag !== null) return <PendingTag>{tag}</PendingTag>
  return mark ? <StatusMark status={mark} label={bot.statusLabel} /> : null
}

export function BotColumn({ bots, memoryRetryIds, mail, activeId, onOpenOverview, onOpenBot, onOpenMail }: BotColumnProps) {
  const mailMark = mail && resolveMark(mail.tone)
  return (
    <>
      <ColumnEntry icon="layout-grid" label="全部 Bot" selected={activeId === null} onOpen={onOpenOverview} />
      {(bots.length > 0 || mail) && <ColumnHeading>我的 Bot</ColumnHeading>}
      {mail && <ColumnEntry className="bots-entry" media={<BirdTile avatar="mail" pose={resolvePose(mail.tone)} />} label={mail.name} title={mail.name} trailing={mailMark && <StatusMark status={mailMark} label={mail.statusLabel} />} onOpen={onOpenMail} />}
      {bots.map((bot) => (
        <ColumnEntry
          key={bot.companionId}
          className="bots-entry"
          media={<BirdTile avatar={bot.avatar} pose={resolvePose(resolveTone(bot))} />}
          label={bot.name}
          title={bot.name}
          selected={bot.companionId === activeId}
          trailing={(
            <>
              <BotMark bot={bot} />
              {memoryRetryIds?.has(bot.companionId) && <span className="bots-memory-warning">记忆未恢复</span>}
            </>
          )}
          onOpen={() => onOpenBot(bot.companionId)}
        />
      ))}
    </>
  )
}
