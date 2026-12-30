import type { ChatPermissionMode } from '../ui-bridge/core/chat-contract'
import type { ProjectFolder } from '../task-rollback/file-state'
import type { UiSiteId } from '../ui-bridge/core/common'
import type { AgentFailureKind, AgentProvider } from './agent-port'
import type { TeamworkDecisionKind, TeamworkEntry, TeamworkReviewRound, TeamworkTaskStatus } from '../ui-bridge/core/teamwork-contract'
import type { PlannedTask } from './plan'

export interface TeamworkOwner {
  readonly siteId: UiSiteId
  readonly userId: number
}

export type RoundPurpose =
  | 'plan'
  | 'message'
  | 'summary'
  | 'work'
  | 'continue'
  | 'rework'
  | 'note'
  | 'review'
  | 'extra-review'

/** 每一轮先记下编号和用途，写盘成功了才发；一个编号只发一次。 */
export interface StoredRound {
  readonly roundId: string
  readonly purpose: RoundPurpose
  readonly taskId: string | null
  readonly providerId: string
  readonly blockId: string
  /** 单独再找一家检查时，对应退回那边的检查编号。 */
  readonly reviewId: string | null
  sessionId: string | null
  /** 以交给工具时的扣费方式为准，客户后来换了来源也不改变这一次的提示。 */
  billingSource?: AgentProvider['billingSource']
  /** prepared 还没发；sending 正在发，断在这里就是说不准；accepted 对方收下了。 */
  state: 'prepared' | 'sending' | 'accepted' | 'completed' | 'failed' | 'stopped' | 'unconfirmed'
  /** 开始发送后，只有明确的未发回执能排除扣费。旧记录没有回执。 */
  requestSent?: boolean
  coordinatorRejected?: boolean
  readonly createdAt: string
}

export interface StoredTask {
  readonly plan: PlannedTask
  removed: boolean
  providerId: string
  suggestedProviderId: string
  reviewerProviderId: string | null
  stage: number
  blockedBy: ReadonlyArray<string>
  status: TeamworkTaskStatus
  phase: 'work' | 'review'
  /** 客户点「开始」那一刻看到的、属于这一项的文件。 */
  consented: ReadonlyArray<string>
  sessionId: string | null
  /** 下一次点「继续」要发的那一种；做过事的一律是 continue。 */
  next: Extract<RoundPurpose, 'work' | 'continue' | 'rework' | 'note'>
  automaticReworks: number
  returnReason: string | null
  stepsDone: number
  reviews: TeamworkReviewRound[]
  resultSummary: string | null
  resultText?: string
  /** 中断前的正文草稿，未标记时保留最后一次工具调用后的段落。只交给续写者，不当成定稿。 */
  partialText?: string
  notes: string[]
  noteWaiting: boolean
  /** 前几条补充已经带给做的人、而且那一轮做完了。 */
  notesDone?: number
  /** 客户点了「忽略补充并采用」的是第几条。原话留在记录里，以后不再当成要求交出去。 */
  ignoredNotes?: number[]
  /** 主进程自己看到它改过的，不靠 AI 说。 */
  changed: string[]
  /** 从本次要求开始计，继续、退回和检查沿用。changed 是整组历史，不能拿来回答这次改了什么。 */
  execution?: {
    changed: string[]
    deleted?: string[]
    denied: string[]
    reviewDenied?: string[]
    uncertain: boolean
    /** 追问只交给其他项时，原记录仍在本项可查，不再进入这一次的总结。 */
    previous?: boolean
  }
  lastText: string
  /** 这条对话已经收到的前几项成品是哪一稿。前面改过稿，接着做时要再交一次。 */
  earlierSeen?: string
  contextOmitted: boolean
  unchecked: boolean
  interruption: {
    readonly kind: AgentFailureKind | 'app-restarted'
    readonly hasProgress: boolean
    readonly unconfirmed: boolean
    /** 一点进展都没有，请求却发出去了，或说不准有没有发出去。再来一遍可能再扣一次。旧记录没有。 */
    readonly mayHaveCharged?: true
  } | null
  decision: { readonly kind: TeamworkDecisionKind; readonly customerMessage: string } | null
}

export interface StoredTeamwork {
  readonly schemaVersion: 1
  readonly teamworkId: string
  readonly conversationId: string
  readonly projectId: string
  readonly owner: TeamworkOwner
  readonly folder: ProjectFolder
  readonly folderName: string
  readonly permissionMode: ChatPermissionMode
  /** 第一次改选后，仍用创建时的设置核对迟到的同一请求。 */
  initialCoordinator?: Readonly<Pick<StoredTeamwork, 'coordinatorProviderId' | 'modelId' | 'reasoningEffort'>>
  coordinatorProviderId: string
  /** 客户给主 AI 选的，没写就按它自己的默认。 */
  modelId?: string
  reasoningEffort?: string
  readonly request: string
  title: string
  revision: number
  status: 'planning' | 'plan-failed' | 'awaiting-start' | 'running' | 'stopped' | 'summarizing' | 'completed'
  planProblem: string | null
  reviewEnabled: boolean
  /** 自己的网断了、余额不够：受影响的几家都先不发，等客户点。 */
  hold: Extract<AgentFailureKind, 'local-network-offline' | 'insufficient-balance'> | null
  coordinatorSessionId: string | null
  providers: ReadonlyArray<AgentProvider>
  tasks: StoredTask[]
  rounds: StoredRound[]
  /** 客户没再点之前，最多还能自动开几轮。 */
  allowance: number
  requestIds: string[]
  entries: TeamworkEntry[]
  summary: string[]
  primaryTaskId: string | null
  updatedAt: string
}

export const finishedStatuses: ReadonlySet<TeamworkTaskStatus> = new Set(['completed', 'skipped'])
export const stuckStatuses: ReadonlySet<TeamworkTaskStatus> = new Set(['interrupted', 'needs-decision', 'stopped'])

export function activeTasks(team: StoredTeamwork): ReadonlyArray<StoredTask> {
  return team.tasks.filter(({ removed }) => !removed)
}

export function failedPlan(team: StoredTeamwork): StoredRound | undefined {
  return team.status === 'plan-failed' ? team.rounds.filter(({ purpose }) => purpose === 'plan').at(-1) : undefined
}

/** 换主 AI 后旧的拒绝仍有效，只有同一家成功列出清单才解除。旧存档也保留了各轮的主 AI。 */
export function rejectedCoordinatorIds(team: StoredTeamwork): string[] {
  const rejected = new Set<string>()
  for (const round of team.rounds) {
    if (round.purpose !== 'plan') continue
    if (round.coordinatorRejected) rejected.add(round.providerId)
    else if (round.state === 'completed') rejected.delete(round.providerId)
  }
  return [...rejected]
}

/** 主 AI 正在列清单、写总结，或者正在回客户的话。 */
export function isCoordinatorBusy(team: StoredTeamwork): boolean {
  return team.rounds.some(({ taskId, purpose, state }) => taskId === null && purpose !== 'extra-review' && (state === 'prepared' || state === 'sending' || state === 'accepted'))
}

/** 重开软件时没做完的一律停着等客户点，不发任何请求；发到一半的那一轮记成说不准。 */
export function settleAfterRestart(team: StoredTeamwork): boolean {
  let changed = false
  const sent = new Map<string | null, boolean>()
  for (const round of team.rounds) {
    if (round.state !== 'prepared' && round.state !== 'sending' && round.state !== 'accepted') continue
    sent.set(round.taskId, round.state !== 'prepared')
    round.state = round.state === 'prepared' ? 'stopped' : 'unconfirmed'
    changed = true
  }
  for (const task of team.tasks) {
    if (task.removed || finishedStatuses.has(task.status) || task.status === 'waiting' || stuckStatuses.has(task.status)) continue
    // 只有还在开工具的那一轮能确认没发，之前已经动过的也要接着做。
    const dispatched = sent.get(task.plan.taskId)
    const hasProgress = dispatched !== false || task.next === 'continue'
    if (hasProgress && task.phase === 'work') task.next = 'continue'
    task.interruption = { kind: 'app-restarted', hasProgress, unconfirmed: dispatched === true }
    task.status = 'stopped'
    changed = true
  }
  if (team.status === 'planning') {
    team.status = 'plan-failed'
    team.planProblem = '软件已退出过，任务清单没有生成完。'
    changed = true
  } else if (team.status === 'running' || team.status === 'summarizing') {
    team.status = 'stopped'
    changed = true
  }
  return changed
}
