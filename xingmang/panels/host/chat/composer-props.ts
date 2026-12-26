import type { ComposerProps } from '../../pages/home/Composer'
import type { ChatContextUsage } from '../../../core/index'

function doNothing() {}

type UnfinishedProps = Pick<ComposerProps,
  | 'attachments' | 'skills' | 'chosenSkillIds' | 'desktopControl' | 'teamworkEnabled' | 'voice'
  | 'onRemoveAttachment' | 'onSkillToggle' | 'onDesktopControl' | 'onInspiration' | 'onTeamworkChange'
  | 'onVoiceDownload' | 'onVoiceCancelDownload' | 'onVoiceStart' | 'onVoiceFinish' | 'onMicrophoneSettings'>

/** 还没接的几样：入口都不显示，所以这些动作不会被点到。接好一样，就从这里拿走一样。 */
export const unfinishedComposerProps: UnfinishedProps = {
  attachments: [],
  skills: [],
  chosenSkillIds: [],
  desktopControl: 'off',
  teamworkEnabled: false,
  voice: { status: 'ready' },
  onRemoveAttachment: doNothing,
  onSkillToggle: doNothing,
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
