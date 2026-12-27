import type { MailAppState, MailReportSummary } from '../../../core/mail-contract'
import type { BotTone } from './bot-state'
import type { MailBot } from './types'

/** `unknown` 是还没读到，不等于没连邮箱；`failed` 是读不出来。 */
export type MailReading =
  | { readonly kind: 'unknown' }
  | { readonly kind: 'failed' }
  | { readonly kind: 'known'; readonly state: MailAppState }

export interface MailEntry {
  readonly mail: MailBot | null
  /** 要不要请客户去连邮箱。确实知道没连、又能连的时候才请。 */
  readonly offersMail: boolean
}

function createMailBot(tone: BotTone, statusLabel: string, attentionText: string | null, lastRun: MailBot['lastRun'] = null): MailBot {
  return { name: '邮件助手', tone, statusLabel, attentionText, lastRun }
}

function localDate(now: Date): string {
  return [now.getFullYear(), now.getMonth() + 1, now.getDate()].map((part) => String(part).padStart(2, '0')).join('-')
}

function describeLastRun({ status, startedAt, analyzedCount }: MailReportSummary): MailBot['lastRun'] {
  if (startedAt === undefined || status === 'running') return null
  if (status !== 'ready') return { startedAt, summary: '汇报未完成' }
  if (analyzedCount === undefined) return { startedAt, summary: '汇报已完成' }
  return { startedAt, summary: analyzedCount > 0 ? `分析 ${analyzedCount} 封邮件` : '没有需要分析的邮件' }
}

function describeConnected({ mailboxes, enabled, reports, runningReportId, switchedOff = false }: MailAppState, now: Date): MailBot {
  if (!enabled) return switchedOff ? createMailBot('quiet', '已暂时停用', null) : createMailBot('waiting', '尚未开始', '邮箱已连接，尚未开始汇报')
  const latest = reports[0]
  const isToday = latest?.date === localDate(now)
  const lastRun = latest && isToday ? describeLastRun(latest) : null
  if (runningReportId !== null) return createMailBot('running', '正在整理', null, lastRun)
  const pending = latest?.pendingReplyCount ?? 0
  // 没整理完、有邮箱连不上时，封数不全，要一起说出来。
  const problem = mailboxes.some(({ health }) => health !== 'ok') ? '邮箱连接失败' : latest && latest.status !== 'ready' ? '汇报未完成' : null
  if (pending > 0) {
    const text = [`${pending} 封待回复`, ...(problem ? [problem] : [])].join('，')
    return createMailBot('waiting', text, text, lastRun)
  }
  if (switchedOff) return createMailBot('quiet', '已暂时停用', null, lastRun)
  if (problem) return createMailBot('failed', problem, problem, lastRun)
  return createMailBot('quiet', isToday ? '暂无待回复' : '等待下次汇报', null, lastRun)
}

export function resolveMailEntry(reading: MailReading, now: Date): MailEntry {
  if (reading.kind === 'unknown') return { mail: null, offersMail: false }
  if (reading.kind === 'failed') return { mail: createMailBot('failed', '未能读取', '未能读取邮件汇报'), offersMail: false }
  const { state } = reading
  if (state.mailboxes.length === 0) return { mail: null, offersMail: state.switchedOff !== true }
  return { mail: describeConnected(state, now), offersMail: false }
}
