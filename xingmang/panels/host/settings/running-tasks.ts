import type { AccountDomainService } from '../../../core/account-contract'
import { readResult } from '../../pages/shared/read-result'
import type { ChatSessionState } from '../chat/chat-session'

/** 正在答、等客户点头的对话有几段。列表和打开着的那一份谁先收到消息说不准，有一份说在答就算。 */
export function countRunningConversations({ list, conversations }: Pick<ChatSessionState, 'list' | 'conversations'>): number {
  const running = new Set(list.items.filter(({ activeTurnId }) => activeTurnId !== null).map(({ conversationId }) => conversationId))
  for (const [id, { detail }] of Object.entries(conversations)) if (detail && detail.activeTurnId !== null) running.add(id)
  return running.size
}

export interface AccountTasks {
  readonly runningTaskCount: number
  readonly runningTaskWarning?: string
}

export const taskReadFailure = '暂时无法确认哪些任务正在进行，请稍后重试。'

/** 切页后隐藏的任务仍在主进程里。空清单表示已经结束，只有旧宿主才退回到对话列表。 */
export async function readAccountTasks(account: Pick<AccountDomainService, 'getSession'>, action: '退出登录' | '切换账号', conversationCount: number): Promise<AccountTasks | null> {
  const result = await readResult(() => account.getSession())
  if (!result.ok) return null
  const work = result.data.runningWork
  if (!work) return { runningTaskCount: conversationCount }
  const runningTaskCount = work.reduce((total, task) => total + task.count, 0)
  if (!runningTaskCount) return { runningTaskCount }
  const names = work.map(({ label, count }) => `${label} ${count} 项`).join('、')
  const cost = work.some(({ mayCost }) => mayCost) ? '正在进行的任务可能已扣费。' : ''
  return { runningTaskCount, runningTaskWarning: `${names}还在进行，${action}后将停止。${cost}` }
}
