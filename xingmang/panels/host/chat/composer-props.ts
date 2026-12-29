import type { ComposerProps } from '../../pages/home/Composer'
import type { ComposerProvider } from '../../pages/home/types'
import type { ChatContextUsage } from '../../../core/index'
import type { ChatSession, ChatSessionState } from './chat-session'

function doNothing() {}

type UnfinishedProps = Pick<ComposerProps,
  | 'desktopControl' | 'teamworkEnabled' | 'voice'
  | 'onDesktopControl' | 'onInspiration' | 'onTeamworkChange'
  | 'onVoiceDownload' | 'onVoiceCancelDownload' | 'onVoiceStart' | 'onVoiceFinish' | 'onMicrophoneSettings'>

/** 还没接的几样：入口都不显示，所以这些动作不会被点到。接好一样，就从这里拿走一样。 */
export const unfinishedComposerProps: UnfinishedProps = {
  desktopControl: 'off',
  teamworkEnabled: false,
  voice: { status: 'ready' },
  onDesktopControl: doNothing,
  onInspiration: doNothing,
  onTeamworkChange: doNothing,
  onVoiceDownload: doNothing,
  onVoiceCancelDownload: doNothing,
  onVoiceStart: doNothing,
  onVoiceFinish: doNothing,
  onMicrophoneSettings: doNothing,
}

export function usedPercentOf(usage: ChatContextUsage | undefined): number | null {
  return usage?.status === 'known' ? Math.min(100, Math.max(0, Math.round(usage.percentage))) : null
}

/** 整份清单有回话，不代表选中的这家也读到了模型。重读只取清单，不接着发送。 */
export function modelReadStatus({ catalog, catalogFailure }: ChatSessionState, provider: ComposerProvider, chat: ChatSession) {
  if (catalog === 'loading') return { block: '正在读取可用的 AI' }
  const block = catalog === 'failed' ? catalogFailure || '暂时无法读取模型，请稍后重试。'
    : provider.installable ? undefined : provider.modelReadFailure ?? provider.modelRestriction
  return { block, reload: block ? chat.reloadCatalog : undefined }
}
