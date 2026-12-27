import type { UsageBillingSource, UsageConversation, UsageOutcome, UsageRequest } from '../../../../core/usage-contract'
import { classNames } from '../../../ui/class-names'
import { Button } from '../../../ui/controls'
import { Icon } from '../../../ui/Icon'
import { describeRecentDay, toLocalDay, toLocalTime, type Day } from '../records/calendar'
import { formatCount, type Currency } from '../records/money'
import { CopyableText, Facts, RecordRow } from '../records/RecordParts'
import { UsageMark, describeUsageSource } from './UsageSource'
import {
  describeBillingSources,
  describeConversationVolume,
  describeDuration,
  describeEffort,
  describeRequestVolume,
  describeSeconds,
  describeUsageCharge,
  describeUsageTitle,
} from './usage-view'

function UsageTitle({ text, faint, outcome }: { text: string; faint: boolean; outcome: UsageOutcome }) {
  return (
    <span className="title">
      {faint ? <span className="usage-other">{text}</span> : text}
      {outcome === 'refunded' && <em className="usage-tag">退款</em>}
      {outcome === 'failed' && <em className="usage-tag failed">失败</em>}
    </span>
  )
}

function tokens(count: number | null): string | null {
  return count === null ? null : `${formatCount(count)} tokens`
}

function AmountCell({ amount, billing, currency, digits }: { amount: number; billing: ReadonlyArray<UsageBillingSource>; currency: Currency; digits?: number }) {
  return <b className={classNames('amount', amount < 0 && 'back')}>{describeUsageCharge(amount, billing, currency, digits)}</b>
}

interface ConversationRowProps {
  conversation: UsageConversation
  currency: Currency
  /** 概览里的“最近使用”：不展开，点了到使用记录里看；不是今天的写日期。 */
  recentTo?: Day
  expanded: boolean
  onToggle(): void
  onOpenConversation(id: string): void
  onShowRequests(id: string): void
}

export function UsageConversationRow({ conversation, currency, recentTo, expanded, onToggle, onOpenConversation, onShowRequests }: ConversationRowProps) {
  const { origin, title, keyName, lastUsedAt, sourceId, models, billing, outcome, amount, imageCount, inputTokens, cachedTokens, durationMs, conversationId } = conversation
  const day = toLocalDay(lastUsedAt)
  const cacheShare = inputTokens && cachedTokens !== null ? `${Math.round(cachedTokens / inputTokens * 100)}%` : null
  return (
    <RecordRow
      expanded={expanded}
      opensElsewhere={recentTo !== undefined}
      onToggle={onToggle}
      summary={(
        <>
          <span className="faint">{recentTo !== undefined && day !== recentTo ? describeRecentDay(day, recentTo) : toLocalTime(lastUsedAt)}</span>
          <UsageTitle {...describeUsageTitle({ origin, sourceId, title, keyName })} outcome={outcome} />
          <span className="marked"><UsageMark sourceId={sourceId} /><span>{describeUsageSource(sourceId)}</span></span>
          <span className="faint">{describeConversationVolume(conversation)}</span>
          <span>{describeBillingSources(billing, outcome)}</span>
          <AmountCell amount={amount} billing={billing} currency={currency} />
        </>
      )}
      details={(
        <>
          <Facts
            items={[
              ['模型', models.join('、')],
              ...(imageCount === null
                ? [['输入', tokens(inputTokens)], ['输出', tokens(conversation.outputTokens)], ['缓存命中', cacheShare]] as const
                : [['生成图片', outcome === 'completed' ? `${imageCount} 张` : null]] as const),
              ['用时', durationMs === null ? null : describeDuration(durationMs)],
              ['密钥', origin === 'conversation' ? null : keyName],
            ]}
          />
          <div className="rec-actions">
            {origin === 'conversation' && conversation.canOpen && <Button onClick={() => onOpenConversation(conversationId)}><Icon name="message-circle" size={16} />打开对话</Button>}
            <Button onClick={() => onShowRequests(conversationId)}><Icon name="list" size={16} />查看请求</Button>
          </div>
        </>
      )}
    />
  )
}

interface RequestRowProps {
  request: UsageRequest
  currency: Currency
  recentTo?: Day
  expanded: boolean
  onToggle(): void
  onCopy(text: string): void
}

export function UsageRequestRow({ request, currency, recentTo, expanded, onToggle, onCopy }: RequestRowProps) {
  const { origin, conversationTitle, keyName, occurredAt, sourceId, model, billing, outcome, amount, imageCount, requestId, reasoningEffort, firstResponseMs, durationMs } = request
  const day = toLocalDay(occurredAt)
  const isText = imageCount === null
  return (
    <RecordRow
      expanded={expanded}
      opensElsewhere={recentTo !== undefined}
      onToggle={onToggle}
      summary={(
        <>
          <span className="faint">{recentTo !== undefined && day !== recentTo ? describeRecentDay(day, recentTo) : toLocalTime(occurredAt, true)}</span>
          <UsageTitle {...describeUsageTitle({ origin, sourceId, title: conversationTitle, keyName })} outcome={outcome} />
          <span className="marked"><UsageMark sourceId={sourceId} /><span>{model}</span></span>
          <span className="faint">{describeRequestVolume(request)}</span>
          <span>{describeBillingSources([billing], outcome)}</span>
          <AmountCell amount={amount} billing={[billing]} currency={currency} digits={4} />
        </>
      )}
      details={(
        <Facts
          items={[
            ['输入', isText ? tokens(request.inputTokens) : null],
            ['输出', isText ? tokens(request.outputTokens) : null],
            ['缓存命中', isText ? tokens(request.cachedTokens) : null],
            ['生成图片', isText || outcome !== 'completed' ? null : `${imageCount} 张`],
            ['首字用时', isText && firstResponseMs !== null ? describeSeconds(firstResponseMs) : null],
            ['总用时', durationMs === null ? null : describeSeconds(durationMs)],
            ['思考强度', isText && reasoningEffort ? describeEffort(reasoningEffort) : null],
            ['请求编号', requestId ? <CopyableText text={requestId} onCopy={onCopy} /> : null],
          ]}
        />
      )}
    />
  )
}
