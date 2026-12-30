import type { AccountDomainService } from '../../../core/account-contract'
import { readResult } from '../../pages/shared/read-result'
import type { ChatSessionState } from '../chat/chat-session'

type ConversationWork = Pick<ChatSessionState, 'list' | 'conversations'> & Partial<Pick<ChatSessionState, 'creating'>>

/** 正在答、等客户点头的对话有几段。列表和打开着的那一份谁先收到消息说不准，有一份说在答就算。 */
export function countRunningConversations({ list, conversations, creating }: ConversationWork): number {
  const running = new Set(list.items.filter(({ activeTurnId }) => activeTurnId !== null).map(({ conversationId }) => conversationId))
  for (const [id, { detail, outgoing }] of Object.entries(conversations)) {
    if ((detail && detail.activeTurnId !== null) || outgoing?.status.kind === 'sending') running.add(id)
  }
  return running.size + (creating ? 1 : 0)
}

export interface AccountTasks {
  readonly runningTaskCount: number
  readonly runningTaskWarning?: string
  readonly draftWarning?: string
}

export interface LocalAccountWork {
  readonly starting: number
  readonly draftWarning?: string
}

export const taskReadFailure = '暂时无法确认哪些任务正在进行，请稍后重试。'

function listWork(work: ReadonlyArray<{ readonly label: string; readonly count: number }>): string {
  return work.map(({ label, count }) => `${label} ${count} 项`).join('、')
}

/** 做好了还没存进素材文件夹的，退出登录、换账号以后还留着，别的账号留下的不用说。退出星芒那一问由主进程说。 */
function describeUnsavedWorks(work: ReadonlyArray<{ readonly count: number; readonly keepsRunning?: number; readonly unsaved?: true }>, action: string): string {
  const count = work.reduce((total, { count, keepsRunning = 0, unsaved }) => total + (unsaved ? count - keepsRunning : 0), 0)
  return count > 0 ? `有 ${count} 件生成好的作品还没存进素材文件夹。${action}后先留着，重新登录这个账号会自动接着存；退出星芒 AI 就没了，重新生成会再扣费。` : ''
}

/** 主进程只数已开始的轮次。等它答复后再查刚点发送的，不能让空清单放过仍在创建的对话。 */
export async function readAccountTasks(account: Pick<AccountDomainService, 'getSession'>, action: '退出登录' | '切换账号', conversationCount: number, readLocal?: () => LocalAccountWork): Promise<AccountTasks | null> {
  const result = await readResult(() => account.getSession())
  if (!result.ok) return null
  const { starting = 0, draftWarning: unwritten } = readLocal?.() ?? {}
  const reported = result.data.runningWork
  if (!reported) return { runningTaskCount: Math.max(conversationCount, starting), draftWarning: unwritten }
  const draftWarning = [unwritten, describeUnsavedWorks(reported, action)].filter(Boolean).join('') || undefined
  const work = reported.filter(({ unsaved }) => !unsaved)
  // 装到一半的工具不跟着账号停。只剩这种时什么都不会断，不用拦着问。
  const stopping = work.flatMap(({ count, keepsRunning = 0, ...task }) => (count > keepsRunning ? [{ ...task, count: count - keepsRunning }] : []))
  if (starting > 0) stopping.push({ label: '消息发送', count: starting, mayCost: true })
  const runningTaskCount = stopping.reduce((total, { count }) => total + count, 0)
  if (!runningTaskCount) return { runningTaskCount, draftWarning }
  const cost = stopping.some(({ mayCost }) => mayCost) ? '正在进行的任务可能已扣费。' : ''
  const kept = listWork(work.flatMap(({ label, keepsRunning = 0 }) => (keepsRunning > 0 ? [{ label, count: keepsRunning }] : [])))
  return { runningTaskCount, draftWarning, runningTaskWarning: `${listWork(stopping)}还在进行，${action}后将停止。${cost}${kept && `${kept}会继续，不受影响。`}` }
}
