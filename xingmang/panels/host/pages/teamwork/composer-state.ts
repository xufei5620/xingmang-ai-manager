import type { TeamworkSnapshot } from '../../../../core/teamwork-contract'
import { describeMissingProvider } from '../../chat/provider-options'
import type { TeamworkComposerProps } from './TeamworkComposer'

const stoppableStatuses: ReadonlySet<TeamworkSnapshot['status']> = new Set(['planning', 'running', 'awaiting-customer', 'summarizing'])

export function describeComposer({ status, coordinatorBusy, coordinatorProviderId, providers }: TeamworkSnapshot): Pick<TeamworkComposerProps, 'prompt' | 'blockedBy' | 'canStop'> {
  const name = providers.find(({ providerId }) => providerId === coordinatorProviderId)?.displayName ?? describeMissingProvider(coordinatorProviderId).name
  const prompt = status === 'awaiting-start' ? '调整清单' : `向 ${name} 发送消息`
  const canStop = stoppableStatuses.has(status) || coordinatorBusy === true
  if (status === 'stopped') return { prompt, canStop, blockedBy: '任务已停止，请先继续任务' }
  if (status === 'planning' || status === 'summarizing' || coordinatorBusy) return { prompt, canStop, blockedBy: `${name} 正在处理，请稍后发送` }
  return { prompt, canStop }
}
