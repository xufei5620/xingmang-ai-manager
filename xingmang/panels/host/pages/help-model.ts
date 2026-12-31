import type { AccountKind } from '../../../core/account-contract'
import type { DiagnosticsCheckRun, DiagnosticsCheckState, DiagnosticsDomainEvent, DiagnosticsErrorCode, DiagnosticsLogEntry, DiagnosticsServiceStatus } from '../../../core/diagnostics-contract'
import type { UiResult } from '../../../core/common'
import { isPageOpen, type OpenFeatures, type SidebarPageId } from '../../app/features'
import type { DiagnosisRun } from '../../pages/diagnosis/types'
import { helpKeywordsForAccount, helpStepsForAccount } from '../../pages/help/help-content'
import type { DiagnosisSummary, HelpArticle, HelpServiceStatus, HelpTarget } from '../../pages/help/types'
import type { LogEntry, LogSource } from '../../pages/logs/types'
import type { HostActionFailure, HostActionResult } from '../../pages/shared/host-action'
import type { UiDomainBaseErrorCode } from '../bridge'

// 帮助那几页跟主进程之间的换算。没有界面，单独测。

type DomainResult<TData> = UiResult<TData, DiagnosticsErrorCode | UiDomainBaseErrorCode>

export function failureOf(result: { readonly error: { readonly customerMessage: string } }): HostActionFailure {
  return { ok: false, message: result.error.customerMessage }
}

export async function runHostAction(work: Promise<DomainResult<unknown>>): Promise<HostActionResult> {
  const result = await work
  return result.ok ? { ok: true } : failureOf(result)
}

type SettledEvent = Extract<DiagnosticsDomainEvent, { readonly type: 'action-settled' }>

export interface ActionWaiter {
  settle(event: SettledEvent): void
  /** 主进程先回编号，做完再发结果。结果有可能比编号先到，先到的留着。 */
  start(work: Promise<DomainResult<{ readonly actionId: string }>>): Promise<HostActionResult>
}

const earlyLimit = 32

function toHostResult({ ok, canceled, customerMessage }: SettledEvent): HostActionResult {
  if (ok) return { ok: true }
  return { ok: false, ...(canceled ? { canceled } : {}), ...(customerMessage ? { message: customerMessage } : {}) }
}

export function createActionWaiter(): ActionWaiter {
  const early = new Map<string, SettledEvent>()
  const waiting = new Map<string, (result: HostActionResult) => void>()
  return {
    settle(event) {
      const resolve = waiting.get(event.actionId)
      if (resolve) {
        waiting.delete(event.actionId)
        resolve(toHostResult(event))
        return
      }
      early.set(event.actionId, event)
      if (early.size > earlyLimit) early.delete(early.keys().next().value!)
    },
    async start(work) {
      const started = await work
      if (!started.ok) return failureOf(started)
      const { actionId } = started.data
      const settled = early.get(actionId)
      if (settled) {
        early.delete(actionId)
        return toHostResult(settled)
      }
      return new Promise((resolve) => { waiting.set(actionId, resolve) })
    },
  }
}

function clock(at: Date): string {
  return `${String(at.getHours()).padStart(2, '0')}:${String(at.getMinutes()).padStart(2, '0')}`
}

/** 今天的只写几点几分，更早的带上月日。 */
export function timeLabel(iso: string, now: Date): string {
  const at = new Date(iso)
  if (Number.isNaN(at.getTime())) return ''
  return at.toDateString() === now.toDateString() ? clock(at) : `${at.getMonth() + 1}月${at.getDate()}日 ${clock(at)}`
}

export function presentRun(run: DiagnosticsCheckRun, now: Date): DiagnosisRun {
  if (run.status !== 'done') return run
  const recent = now.getTime() - new Date(run.finishedAt).getTime() < 60_000
  return { status: 'done', total: run.total, finishedLabel: recent ? '刚刚' : timeLabel(run.finishedAt, now) }
}

export function summarizeCheck(state: Pick<DiagnosticsCheckState, 'run' | 'issues' | 'fixed'>): DiagnosisSummary {
  const { run, issues, fixed } = state
  if (run.status === 'done') return { status: 'done', issues, fixed }
  // 中途停下来的只查了一部分，不能写成“没有发现问题”。
  return { status: run.status === 'stopped' ? 'idle' : run.status }
}

export const logSources: ReadonlyArray<LogSource> = [
  { id: 'tools', label: 'AI 工具' },
  { id: 'chat', label: '对话' },
  { id: 'network', label: '网络' },
  { id: 'account', label: '账号' },
  { id: 'install', label: '安装与更新' },
]

export function presentLogs(entries: readonly DiagnosticsLogEntry[], now: Date): LogEntry[] {
  return entries.map(({ at, ...entry }) => ({ ...entry, timeLabel: timeLabel(at, now) }))
}

/** 维护通知里的截止时间是忘了关时兜底用的，不是预计恢复的时间，所以不写“预计几点恢复”。 */
export function presentServices({ maintenance, checkedAt }: DiagnosticsServiceStatus, now: Date): HelpServiceStatus {
  return { maintenance, updatedLabel: timeLabel(checkedAt, now) }
}

// 检测和客服在帮助页内打开，其他按钮都要有一个可以导航的页面。
const targetPages: Readonly<Record<Exclude<HelpTarget, 'diagnosis' | 'support'>, SidebarPageId>> = {
  canvas: 'canvas',
  apps: 'apps',
  agents: 'agents',
  'network-settings': 'settings',
  updates: 'updates',
  orders: 'orders',
  usage: 'usage',
  recharge: 'recharge',
  subscription: 'subscription',
  history: 'history',
  'new-conversation': 'home',
}

export function pageOfTarget(target: HelpTarget, openFeatures: OpenFeatures): SidebarPageId | null {
  if (target === 'diagnosis' || target === 'support') return null
  const page = targetPages[target]
  return isPageOpen(page, openFeatures) ? page : null
}

/** 去不了的按钮不给，步骤的字照样留着。 */
export function articlesForOpenFeatures(articles: ReadonlyArray<HelpArticle>, openFeatures: OpenFeatures, kind?: AccountKind): HelpArticle[] {
  return articles.map((article) => ({
    ...article,
    keywords: helpKeywordsForAccount(article, kind),
    steps: helpStepsForAccount(article, kind).map(({ action, ...step }) => (
      action && (action.target === 'diagnosis' || action.target === 'support' || pageOfTarget(action.target, openFeatures)) ? { ...step, action } : step
    )),
  }))
}
