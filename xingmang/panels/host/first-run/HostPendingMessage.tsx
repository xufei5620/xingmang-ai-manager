import { useCallback, useLayoutEffect, useState, useSyncExternalStore } from 'react'
import type { OpenFeatures } from '../../app/features'
import type { DesktopPlatform } from '../../app/types'
import { ConversationComposer } from '../../pages/conversation/ConversationComposer'
import { ConversationFrame, type ConversationHeader } from '../../pages/conversation/ConversationFrame'
import { PendingConversation } from '../../pages/first-run/PendingConversation'
import { PendingEditTracker } from '../../pages/first-run/PendingMessage'
import { readPendingMessage } from '../../pages/first-run/pending-send'
import { deriveTitle, type ChatSession, type ChatSessionState } from '../chat/chat-session'
import { unfinishedComposerProps } from '../chat/composer-props'
import { describeMissingProvider, emptyChoice, toSelection } from '../chat/provider-options'
import { trackPendingDraft } from '../page-drafts'
import type { FirstRunHome } from './use-first-run'

interface HostPendingMessageProps {
  readonly accountScope: object
  readonly home: FirstRunHome
  readonly chat: ChatSession
  readonly state: ChatSessionState
  readonly platform: DesktopPlatform
  readonly openFeatures: OpenFeatures
  readonly header: Pick<ConversationHeader, 'back' | 'media'>
  onRecharge(): void
  onOpenConversation(id: string): void
}

/** 装好之前就点了发送的那一条，看起来就是一段对话。真的发出去以后换成那条对话。 */
export function HostPendingMessage({ accountScope, home, chat, state, platform, openFeatures, header, onRecharge, onOpenConversation }: HostPendingMessageProps) {
  const [appending, setAppending] = useState(false)
  const { control, snapshot: { pendingSend } } = home
  const text = useSyncExternalStore(control.subscribeAddition, control.readAddition, control.readAddition)
  const message = readPendingMessage(pendingSend, [])
  const track = useCallback(() => trackPendingDraft(accountScope), [accountScope])
  const hasAddition = Boolean(message && text.trim())
  useLayoutEffect(() => hasAddition ? track() : undefined, [hasAddition, track])
  if (!message || !pendingSend.draft) return null
  const { providerId, folderId } = pendingSend.draft
  const provider = state.providers.find(({ id }) => id === providerId) ?? describeMissingProvider(providerId)
  const conversationId = pendingSend.dispatchedConversationId
  const retrySetup = pendingSend.phase === 'paused-on-install-failed' && home.install.status === 'failed' && home.install.configuration

  let sendBlockedBy: string | undefined
  if (text.trim()) {
    if (!pendingSend.canEdit) sendBlockedBy = '这条消息现在不能补充'
    else if (message.failure === 'balance') sendBlockedBy = home.balance?.state === 'recharged'
      ? '点上方的「发送」，一起发送补充要求'
      : '充值后点上方的「发送」，一起发送补充要求'
    else if (message.failure) sendBlockedBy = '点上方的「重新发送」，一起发送补充要求'
  }

  async function submit(action: (addition: string) => Promise<boolean>) {
    if (appending) return
    setAppending(true)
    const accepted = await action(text)
    setAppending(false)
    if (accepted) control.clearAddition(pendingSend.pendingSendId, text)
  }

  return (
    <ConversationFrame
      header={{ ...header, title: deriveTitle(message.text) ?? '新对话' }}
      footer={(
        <ConversationComposer
          {...unfinishedComposerProps}
          skills={[]}
          chosenSkillIds={[]}
          skillMenu={{ status: 'unavailable', message: `${provider.name} 就绪后才能使用技能`, onOpen: () => undefined, onReload: () => undefined }}
          onSkillToggle={() => undefined}
          openFeatures={openFeatures}
          text={text}
          attachments={[]}
          onRemoveAttachment={() => undefined}
          placeholder="补充要求"
          provider={provider}
          selection={toSelection(provider, state.choices[providerId] ?? emptyChoice, null)}
          sendsWhenReady
          running={false}
          sendBlockedBy={sendBlockedBy}
          folders={state.folders}
          folderId={folderId}
          onTextChange={control.setAddition}
          onSelectionChange={(change) => {
            chat.changeHomeSelection(change, providerId)
            void control.changeOptions(change.permissionId !== undefined)
          }}
          onSend={() => void submit(control.append)}
          onStop={() => undefined}
          onBrowseFolder={() => undefined}
        />
      )}
    >
      <PendingEditTracker value={track}><PendingConversation
        platform={platform}
        target={{ id: provider.id, name: provider.name, logo: provider.logo }}
        install={home.install}
        installActions={retrySetup ? { ...home.actions, onInstall: async () => { await control.retrySetupWithAddition(text) } } : home.actions}
        hasAddition={hasAddition}
        message={message}
        editing={pendingSend.phase === 'editing'}
        sending={pendingSend.phase === 'auto-dispatching'}
        balance={home.balance}
        onRecharge={onRecharge}
        onViewConversation={conversationId === null ? undefined : () => onOpenConversation(conversationId)}
        onSend={() => submit(control.resend)}
        onRecheck={control.recheck}
        onEdit={control.edit}
        onSaveEdit={control.saveEdit}
        onCancelEdit={() => control.cancelEdit(text)}
        onWithdraw={() => control.withdraw(text)}
      /></PendingEditTracker>
    </ConversationFrame>
  )
}
