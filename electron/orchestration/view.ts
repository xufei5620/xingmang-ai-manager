import type { AgentFailureKind, AgentProvider } from './agent-port'
import { CHAT_CONVERSATION_IN_USE_MESSAGE, CHAT_MODEL_UNAVAILABLE_MESSAGE } from '../ui-bridge/core/chat-contract'
import type {
  TeamworkApproval,
  TeamworkArtifact,
  TeamworkArtifactKind,
  TeamworkInterruption,
  TeamworkProviderChoice,
  TeamworkQuestion,
  TeamworkSnapshot,
  TeamworkTask,
  TeamworkTaskStatus,
  TeamworkTaskStep,
} from '../ui-bridge/core/teamwork-contract'
import { activeTasks, failedPlan, finishedStatuses, isCoordinatorBusy, rejectedCoordinatorIds, stuckStatuses, type StoredTask, type StoredTeamwork } from './state'

const statusLabels: Readonly<Record<TeamworkTaskStatus, string>> = {
  waiting: '等待中',
  running: '进行中',
  'awaiting-approval': '待确认',
  'awaiting-answer': '待回答',
  checking: '检查中',
  reworking: '修改中',
  interrupted: '已中断',
  'needs-decision': '待处理',
  stopped: '已停止',
  skipped: '已跳过',
  completed: '已完成',
}

const interruptionMessages: Readonly<Record<AgentFailureKind | 'app-restarted', string>> = {
  'local-network-offline': '网络已断开，请检查网络后继续。',
  'service-unreachable': '暂时连接不上，可稍后再试或换一个 AI。',
  'service-busy': '当前使用的人较多，可稍后再试或换一个 AI。',
  'conversation-in-use': CHAT_CONVERSATION_IN_USE_MESSAGE,
  'insufficient-balance': '余额不足，请充值后继续。',
  'no-available-account': '暂时没有可用的服务，可稍后再试或换一个 AI。',
  'model-unavailable': CHAT_MODEL_UNAVAILABLE_MESSAGE,
  'tool-not-installed': '未安装这个 AI 工具，请先安装或换一个 AI。',
  'tool-not-configured': '这个 AI 工具未完成配置，请先配置或换一个 AI。',
  'subscription-limit': '订阅额度暂不可用，请检查订阅或调整扣费方式。',
  'chat-allowance-limit': '对话密钥的额度不足，请在设置里检查 API Key 的限额。',
  'response-failed': '回答中断，可稍后再试或换一个 AI。',
  'tool-exited': '程序意外退出，未完成的部分需要继续。',
  'app-restarted': '软件已退出过，未完成的部分需要继续。',
  'unknown-error': '任务中断，未完成的部分需要继续。',
}

const extensionKinds: ReadonlyArray<readonly [TeamworkArtifactKind, RegExp]> = [
  ['spreadsheet', /\.(?:xlsx?|xlsm|csv|tsv|et|numbers)$/i],
  ['document', /\.(?:docx?|pdf|md|txt|rtf|wps|pages|pptx?)$/i],
  ['web-page', /\.html?$/i],
  ['image', /\.(?:png|jpe?g|gif|webp|svg|bmp|heic)$/i],
]

export function describeInterruption(kind: AgentFailureKind | 'app-restarted', unconfirmed: boolean): string {
  if (unconfirmed && kind !== 'local-network-offline') return '未能确认上一次的结果，没有自动重新发送。请查看后继续。'
  return interruptionMessages[kind]
}

export function describePlanFailure(kind: AgentFailureKind, unconfirmed: boolean): string {
  if (unconfirmed) return '未能确认上一次的发送结果。'
  if (kind === 'insufficient-balance') return '余额不足，请充值后重新生成任务清单。'
  if (kind === 'local-network-offline') return '网络已断开，请检查网络后重新生成任务清单。'
  if (kind === 'unknown-error') return '没有生成任务清单，未返回具体原因。'
  return interruptionMessages[kind]
}

export function canWork(provider: AgentProvider): boolean {
  return provider.available && provider.asksBeforeWriting
}

function buildChoice(team: StoredTeamwork, provider: AgentProvider): TeamworkProviderChoice {
  return {
    providerId: provider.providerId,
    displayName: provider.displayName,
    isCoordinator: provider.providerId === team.coordinatorProviderId,
    recommended: false,
    available: provider.available,
    canWork: canWork(provider),
    canReview: canWork(provider),
    unavailableLabel: provider.available ? provider.asksBeforeWriting ? null : '仅限主 AI' : provider.unavailableLabel ?? '暂不可用',
    billingSource: provider.billingSource,
  }
}

function findArtifact(task: StoredTask): TeamworkArtifact | null {
  const planned = task.plan.writes.find(({ relative }) => task.changed.includes(relative))?.relative
  const location = planned ?? task.changed[0] ?? task.plan.writes[0]?.relative
  if (!location) return null
  const displayName = location.split('/').at(-1) ?? location
  return {
    fileChangeId: null,
    displayName,
    location,
    kind: extensionKinds.find(([, pattern]) => pattern.test(displayName))?.[0] ?? 'file',
    exists: task.changed.includes(location),
  }
}

function buildSteps(task: StoredTask): ReadonlyArray<TeamworkTaskStep> {
  const finished = task.status === 'completed' || task.phase === 'review'
  const current: TeamworkTaskStep['status'] = task.status === 'interrupted' ? 'failed'
    : task.status === 'running' || task.status === 'reworking' ? 'running'
      : task.status === 'awaiting-approval' || task.status === 'awaiting-answer' || task.status === 'needs-decision' ? 'awaiting-customer' : 'waiting'
  return task.plan.steps.map((title, index) => ({
    stepId: String(index + 1),
    title,
    status: finished || index < task.stepsDone ? 'completed' : index === task.stepsDone ? current : 'waiting',
  }))
}

function buildInterruption(team: StoredTeamwork, task: StoredTask): TeamworkInterruption | null {
  if (!task.interruption) return null
  const { kind, hasProgress, unconfirmed } = task.interruption
  const switchChoices = team.providers
    .filter((provider) => canWork(provider) && provider.providerId !== (task.phase === 'review' ? task.reviewerProviderId : task.providerId))
    .filter((provider) => task.phase === 'work' || provider.providerId !== task.providerId)
    .filter((provider) => kind !== 'local-network-offline' && (kind !== 'insufficient-balance' || provider.billingSource !== 'xingmang-account'))
    .map((provider) => buildChoice(team, provider))
  return { kind, customerMessage: describeInterruption(kind, unconfirmed), hasProgress, allowTopup: kind === 'insufficient-balance', switchChoices }
}

function buildTask(team: StoredTeamwork, task: StoredTask): TeamworkTask {
  return {
    taskId: task.plan.taskId,
    title: task.plan.title,
    stage: task.stage,
    providerId: task.providerId,
    suggestedProviderId: task.suggestedProviderId,
    reviewerProviderId: team.reviewEnabled ? task.reviewerProviderId : null,
    status: task.status,
    statusLabel: statusLabels[task.status],
    phase: task.phase,
    steps: buildSteps(task),
    artifact: findArtifact(task),
    resultSummary: task.resultSummary,
    customerNote: task.notes.at(-1) ?? null,
    reviews: task.reviews,
    interruption: buildInterruption(team, task),
    decision: task.decision,
    contextOmitted: task.contextOmitted,
    uncheckedNotice: task.unchecked ? '文件太多，没有逐个核对' : null,
  }
}

export function findStartBlock(team: StoredTeamwork): string | null {
  if (team.planProblem) return team.planProblem
  const tasks = activeTasks(team)
  if (tasks.length === 0) return '请至少保留一项任务。'
  for (const task of tasks) {
    const provider = team.providers.find(({ providerId }) => providerId === task.providerId)
    if (!provider || !canWork(provider)) return `「${task.plan.title}」选择的 AI 暂不可用，请更换。`
  }
  return null
}

/** 点「开始」就算同意写入的那几个：每一项自己写明的文件，去掉重复的。 */
export function listConsentedFiles(team: StoredTeamwork): TeamworkSnapshot['consentedFiles'] {
  const files = new Map(activeTasks(team).flatMap(({ plan }) => plan.writes.map(({ key, relative, exists }) => [key, { location: relative, change: exists ? 'modify' : 'create' } as const] as const)))
  return [...files.values()]
}

export interface OpenRequests {
  readonly approvals: ReadonlyArray<TeamworkApproval>
  readonly questions: ReadonlyArray<TeamworkQuestion>
}

/** 记录里只有 running，停没停着等客户是照每一项算出来的。 */
export function resolveTeamStatus(team: StoredTeamwork, open: OpenRequests): TeamworkSnapshot['status'] {
  const waitsForCustomer = open.approvals.length > 0 || open.questions.length > 0 || activeTasks(team).some(({ status }) => stuckStatuses.has(status))
  return team.status === 'running' && waitsForCustomer ? 'awaiting-customer' : team.status
}

export function buildSnapshot(team: StoredTeamwork, open: OpenRequests): TeamworkSnapshot {
  const tasks = activeTasks(team)
  const failed = failedPlan(team)
  const beforeStart = team.status === 'planning' || team.status === 'plan-failed' || team.status === 'awaiting-start'
  return structuredClone({
    teamworkId: team.teamworkId,
    conversationId: team.conversationId,
    owner: team.owner,
    revision: team.revision,
    title: team.title,
    request: team.request,
    folderName: team.folderName,
    status: resolveTeamStatus(team, open),
    coordinatorBusy: isCoordinatorBusy(team),
    coordinatorProviderId: team.coordinatorProviderId,
    rejectedCoordinatorIds: rejectedCoordinatorIds(team),
    ...(failed ? { coordinatorRejected: failed.coordinatorRejected === true, planMayHaveCharged: failed.requestSent ?? failed.sessionId !== null } : {}),
    permissionMode: team.permissionMode,
    reviewEnabled: team.reviewEnabled,
    reviewAvailable: team.providers.filter(canWork).length > 1,
    providers: team.providers.map((provider) => buildChoice(team, provider)),
    // 开始以前去掉的还留着，客户可以加回来。
    tasks: tasks.map((task) => buildTask(team, task)),
    removedTasks: beforeStart ? team.tasks.filter(({ removed }) => removed).map(({ plan }) => ({ taskId: plan.taskId, title: plan.title })) : [],
    consentedFiles: listConsentedFiles(team),
    startBlockedReason: team.status === 'awaiting-start' || team.status === 'plan-failed' ? findStartBlock(team) : null,
    approvals: open.approvals,
    questions: open.questions,
    entries: team.entries,
    summary: team.summary,
    primaryTaskId: team.primaryTaskId ?? [...tasks].reverse().find(({ status }) => finishedStatuses.has(status))?.plan.taskId ?? null,
    updatedAt: team.updatedAt,
  })
}
