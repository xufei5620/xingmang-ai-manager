import { useSyncExternalStore } from 'react'
import { buildSupportDraft } from '../pages/help/support-message'
import type { DiagnosisFixedItem, DiagnosisIssue, DiagnosisOptionalItem, DiagnosisRun } from '../pages/diagnosis/types'
import type { DiagnosisSummary, HelpView, SupportDraft, SupportRequest } from '../pages/help/types'
import type { HostActionSuccess } from '../pages/shared/host-action'
import { diagnosisFixed, diagnosisIssues, diagnosisOptional, diagnosisOrder } from './help'

// 帮助、解决步骤、检测修复、运行日志几页共用的一份示例状态：在它们之间来回走，修过的、写到一半的都还在，
// 跟正式界面里状态放在主程序那一层一样。只给离线预览用。
export interface SupportSession {
  readonly view: HelpView
  readonly articleId: string
  readonly solved: ReadonlyArray<string>
  readonly issues: ReadonlyArray<DiagnosisIssue>
  readonly fixed: ReadonlyArray<DiagnosisFixedItem>
  readonly optional: ReadonlyArray<DiagnosisOptionalItem>
  readonly run: DiagnosisRun
  readonly serviceMaintenance: boolean
  readonly draft: SupportDraft
  readonly draftKept: boolean
  readonly supportOpen: boolean
}

const total = diagnosisOrder.length
const done: HostActionSuccess = { ok: true }
const finished: DiagnosisRun = { status: 'done', total, finishedLabel: '刚刚' }

export function runningAt(completed: number): DiagnosisRun {
  return { status: 'running', completed, total, currentName: diagnosisOrder[Math.min(completed, total - 1)] ?? '' }
}

export const allFixedSession = { issues: [], fixed: diagnosisFixed } satisfies Partial<SupportSession>

const usual: SupportSession = {
  view: { query: '', categoryId: null },
  articleId: 'tool-install',
  solved: [],
  issues: diagnosisIssues,
  fixed: [],
  optional: diagnosisOptional,
  run: finished,
  serviceMaintenance: false,
  draft: buildSupportDraft({ topic: 'problem', text: '' }),
  draftKept: false,
  supportOpen: false,
}

let session: SupportSession = usual
let opened = false
let ticker: number | undefined
const listeners = new Set<() => void>()

export function changeSession(change: (current: SupportSession) => Partial<SupportSession>): void {
  session = { ...session, ...change(session) }
  for (const listener of listeners) listener()
}

function subscribe(listener: () => void) {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

/** 画面指定的样子只在整页刚打开时用一次，之后来回走都接着原来的。 */
export function useSupportSession(initial: Partial<SupportSession>): SupportSession {
  if (!opened) {
    opened = true
    session = { ...usual, ...initial }
  }
  return useSyncExternalStore(subscribe, () => session)
}

function finishLater(milliseconds: number, change: (current: SupportSession) => Partial<SupportSession>): Promise<HostActionSuccess> {
  return new Promise((resolve) => {
    window.setTimeout(() => {
      changeSession(change)
      resolve(done)
    }, milliseconds)
  })
}

export function startDiagnosis(): HostActionSuccess {
  window.clearInterval(ticker)
  changeSession(() => ({ run: runningAt(0) }))
  ticker = window.setInterval(() => {
    const { run } = session
    const next = run.status === 'running' ? run.completed + 1 : total
    if (next >= total) window.clearInterval(ticker)
    if (run.status === 'running') changeSession(() => ({ run: next >= total ? finished : runningAt(next) }))
  }, 150)
  return done
}

export function stopDiagnosis(): HostActionSuccess {
  window.clearInterval(ticker)
  changeSession(({ run }) => run.status === 'running' ? { run: { status: 'stopped', completed: run.completed, total } } : {})
  return done
}

export function fixSampleIssue(issueId: string): Promise<HostActionSuccess> {
  return finishLater(900, ({ issues, fixed }) => ({
    issues: issues.filter(({ id }) => id !== issueId),
    fixed: [...fixed.filter(({ id }) => id !== issueId), ...diagnosisFixed.filter(({ id }) => id === issueId)],
  }))
}

export function undoSampleFix(issueId: string): Promise<HostActionSuccess> {
  return finishLater(400, ({ issues, fixed }) => ({
    fixed: fixed.filter(({ id }) => id !== issueId),
    issues: diagnosisIssues.filter(({ id }) => id === issueId || issues.some((issue) => issue.id === id)),
  }))
}

export function installSampleTool(itemId: string): Promise<HostActionSuccess> {
  function withStatus(status: DiagnosisOptionalItem['status']) {
    return ({ optional }: SupportSession) => ({ optional: optional.map((item) => item.id === itemId ? { ...item, status } : item) })
  }
  changeSession(withStatus({ kind: 'installing', percent: 40 }))
  return finishLater(1500, withStatus({ kind: 'installed' }))
}

/** 上次写到一半的还留着，这次又没带新内容，就接着上次的写。 */
export function openSupport(request: SupportRequest): void {
  changeSession(({ draft, draftKept }) => ({ draft: !draftKept || request.text ? buildSupportDraft(request) : draft, supportOpen: true }))
}

export function summarizeDiagnosis({ run, issues, fixed }: SupportSession): DiagnosisSummary {
  return run.status === 'done' || run.status === 'stopped' ? { status: 'done', issues, fixed } : { status: 'running' }
}
