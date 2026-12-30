import type { AccountDomainService, AccountSessionSnapshot } from '../../../core/account-contract'
import type { TaskWarning } from '../../pages/account/use-task-confirmation'
import { readResult } from '../../pages/shared/read-result'
import type { ChatSessionState } from '../chat/chat-session'

export { taskReadFailure } from '../../pages/account/use-task-confirmation'

/** 正在答、等客户点头的对话有几段。列表和打开着的那一份谁先收到消息说不准，有一份说在答就算。 */
export function countRunningConversations({ list, conversations }: Pick<ChatSessionState, 'list' | 'conversations'>): number {
  const running = new Set(list.items.filter(({ activeTurnId }) => activeTurnId !== null).map(({ conversationId }) => conversationId))
  for (const [id, { detail }] of Object.entries(conversations)) if (detail && detail.activeTurnId !== null) running.add(id)
  return running.size
}

export interface AccountTasks extends TaskWarning {
  recheckTasks(): Promise<TaskWarning | null>
}

function listWork(work: ReadonlyArray<{ readonly label: string; readonly count: number }>): string {
  return work.map(({ label, count }) => `${label} ${count} 项`).join('、')
}

export async function readAccountTasks(account: Pick<AccountDomainService, 'getSession'>, action: '退出登录' | '切换账号', conversationCount: number): Promise<AccountTasks | null> {
  const result = await readResult(() => account.getSession())
  if (!result.ok) return null
  const { sessionRevision, lease } = result.data
  return {
    ...describeTasks(result.data, action, conversationCount),
    async recheckTasks() {
      const next = await readResult(() => account.getSession())
      if (!next.ok || next.data.sessionRevision !== sessionRevision ||
        next.data.lease?.siteId !== lease?.siteId || next.data.lease?.userId !== lease?.userId) return null
      return describeTasks(next.data, action, conversationCount)
    },
  }
}

/** 切页后隐藏的任务仍在主进程里。空清单表示已经结束，只有旧宿主才退回到对话列表。 */
function describeTasks(session: AccountSessionSnapshot, action: '退出登录' | '切换账号', conversationCount: number): TaskWarning {
  const work = session.runningWork
  if (!work) return { runningTaskCount: conversationCount }
  // 已交给系统继续装的不用拦。消息可能已经送达，不能承诺换账号就能撤回。
  const affected = work.flatMap(({ count, keepsRunning = 0, ...task }) => (count > keepsRunning ? [{ ...task, count: count - keepsRunning }] : []))
  const pending = session.unconfirmedMessageCount ?? 0
  const runningTaskCount = affected.reduce((total, { count }) => total + count, pending)
  if (!runningTaskCount) return { runningTaskCount }
  const messages = pending ? `有 ${pending} 条消息可能已经发出，请先查看对话，避免重复发送。` : ''
  const installing = listWork(affected.filter(task => task.mayStop))
  const stopping = listWork(affected.filter(task => !task.mayStop))
  const cost = affected.some(({ mayCost }) => mayCost) ? '正在进行的任务可能已扣费。' : ''
  const kept = listWork(work.flatMap(({ label, keepsRunning = 0 }) => (keepsRunning > 0 ? [{ label, count: keepsRunning }] : [])))
  const runningTaskWarning = [
    messages,
    installing && `${installing}还在进行，${action}可能会中断安装。`,
    stopping && `${stopping}还在进行，${action}后将停止。`,
    cost,
    kept && `${kept}会继续，不受影响。`,
  ].join('')
  return { runningTaskCount, runningTaskWarning }
}
