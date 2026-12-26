import type { ChatInteractiveResponseInput } from '../../../core/chat-contract'
import { ProviderLogo } from '../../ui/ProviderLogo'
import { ApprovalCard, PlanCard } from '../conversation/ApprovalCard'
import { QuestionCard } from '../conversation/QuestionCard'
import { logoOf, type PendingPrompt } from './group-chat-state'

interface MemberPromptProps {
  prompt: PendingPrompt
  busy?: boolean
  onRespond(response: ChatInteractiveResponseInput): void
  onStop(): void
}

/** 几家同时在问时一次处理一个。换了一家或者换了一条要换 key，防误点的半秒才会重新算。 */
export function MemberPrompt({ prompt: { member, position, total }, busy, onRespond, onStop }: MemberPromptProps) {
  const { pendingRequest: request, displayName, providerId } = member
  if (!request) return null
  const logo = logoOf(providerId)
  const { conversationId, requestId } = request
  return (
    <div className="group-chat-prompt" role="region" aria-label={`${displayName} 待确认`}>
      <div className="group-chat-prompt-owner">{logo && <ProviderLogo name={logo} size={17} />}<b className="xm-spacer">{displayName}</b>{total > 1 && <small>{position} / {total}</small>}</div>
      {request.kind === 'permission' && (
        <ApprovalCard
          // 认不出是哪一家时没有图标可画，不能拿别家的顶替。
          approval={logo ? request.approval : { ...request.approval, subagent: undefined }}
          providerName={displayName}
          providerLogo={logo ?? 'claude-code'}
          busy={busy}
          onStop={onStop}
          onDeny={() => onRespond({ kind: 'permission', conversationId, requestId, decision: 'deny' })}
          onAllow={() => onRespond({ kind: 'permission', conversationId, requestId, decision: 'allow-once' })}
        />
      )}
      {request.kind === 'plan' && (
        <PlanCard
          busy={busy}
          onStop={onStop}
          onRefine={() => onRespond({ kind: 'plan', conversationId, requestId, decision: 'continue-refining' })}
          onExecute={() => onRespond({ kind: 'plan', conversationId, requestId, decision: 'start-execution' })}
        />
      )}
      {request.kind === 'question' && (
        <QuestionCard
          questions={request.questions}
          providerName={displayName}
          busy={busy}
          onStop={onStop}
          onSubmit={(response) => onRespond({ kind: 'question', conversationId, requestId, ...response })}
        />
      )}
    </div>
  )
}
