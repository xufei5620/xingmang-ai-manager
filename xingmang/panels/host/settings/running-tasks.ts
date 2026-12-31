import type { AccountDomainService, AccountSessionSnapshot } from '../../../core/account-contract'
import type { TaskWarning } from '../../pages/account/use-task-confirmation'
import { readResult } from '../../pages/shared/read-result'
import type { ChatSessionState } from '../chat/chat-session'

export { taskReadFailure } from '../../pages/account/use-task-confirmation'

type ConversationWork = Pick<ChatSessionState, 'list' | 'conversations'> & Partial<Pick<ChatSessionState, 'creating'>>

/** 正在答、等客户点头的对话有几段。列表和打开着的那一份谁先收到消息说不准，有一份说在答就算。 */
export function countRunningConversations({ list, conversations, creating }: ConversationWork): number {
  const running = new Set(list.items.filter(({ activeTurnId }) => activeTurnId !== null).map(({ conversationId }) => conversationId))
  for (const [id, { detail, outgoing }] of Object.entries(conversations)) {
    if ((detail && detail.activeTurnId !== null) || outgoing?.status.kind === 'sending') running.add(id)
  }
  return running.size + (creating ? 1 : 0)
}

export interface AccountTasks extends TaskWarning {
  recheckTasks(): Promise<TaskWarning | null>
}

export interface LocalAccountWork {
  readonly starting: number
  readonly draftWarning?: string
}

function listWork(work: ReadonlyArray<{ readonly label: string; readonly count: number }>): string {
  return work.map(({ label, count }) => `${label} ${count} 项`).join('、')
}

/** 做好了还没存进素材文件夹的，退出登录、换账号以后还留着，别的账号留下的不用说。退出星芒那一问由主进程说。 */
function describeUnsavedWorks(work: ReadonlyArray<{ readonly count: number; readonly keepsRunning?: number; readonly unsaved?: true }>, action: string): string {
  const count = work.reduce((total, { count, keepsRunning = 0, unsaved }) => total + (unsaved ? count - keepsRunning : 0), 0)
  return count > 0 ? `有 ${count} 件生成好的作品还没存进素材文件夹。${action}后先留着，重新登录这个账号会自动接着存；退出星芒 AI 就没了，重新生成会再扣费。` : ''
}

/** 等主进程答复后再查本地的草稿和正在创建的对话，确认时也按这个次序重读。 */
export async function readAccountTasks(account: Pick<AccountDomainService, 'getSession'>, action: '退出登录' | '切换账号', conversationCount: number, readLocal?: () => LocalAccountWork): Promise<AccountTasks | null> {
  const result = await readResult(() => account.getSession())
  if (!result.ok) return null
  const { sessionRevision, lease } = result.data
  return {
    ...describeTasks(result.data, action, conversationCount, readLocal?.()),
    async recheckTasks() {
      const next = await readResult(() => account.getSession())
      if (!next.ok || next.data.sessionRevision !== sessionRevision ||
        next.data.lease?.siteId !== lease?.siteId || next.data.lease?.userId !== lease?.userId) return null
      return describeTasks(next.data, action, conversationCount, readLocal?.())
    },
  }
}

/** 切页后隐藏的任务仍在主进程里。空清单表示已经结束，只有旧宿主才退回到对话列表。 */
function describeTasks(session: AccountSessionSnapshot, action: '退出登录' | '切换账号', conversationCount: number, local?: LocalAccountWork): TaskWarning {
  const { starting = 0, draftWarning: unwritten } = local ?? {}
  const reported = session.runningWork
  if (!reported) return { runningTaskCount: Math.max(conversationCount, starting), draftWarning: unwritten }
  const draftWarning = [unwritten, describeUnsavedWorks(reported, action)].filter(Boolean).join('') || undefined
  const work = reported.filter(({ unsaved }) => !unsaved)
  // 已交给系统继续装的不用拦。消息可能已经送达，不能承诺换账号就能撤回。
  const affected = work.flatMap(({ count, keepsRunning = 0, ...task }) => (count > keepsRunning ? [{ ...task, count: count - keepsRunning }] : []))
  if (starting > 0) affected.push({ label: '消息发送', count: starting, mayCost: true })
  const pending = session.unconfirmedMessageCount ?? 0
  const runningTaskCount = affected.reduce((total, { count }) => total + count, pending)
  if (!runningTaskCount) return { runningTaskCount, draftWarning }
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
  return { runningTaskCount, runningTaskWarning, draftWarning }
}
