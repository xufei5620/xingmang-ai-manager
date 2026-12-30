import type { AgentFailureKind, AgentProvider } from './agent-port'
import { cleanLine } from './answer-block'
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
import type { CommandOriginalsKept } from '../task-rollback'
import { activeTasks, failedPlan, finishedStatuses, isCoordinatorBusy, rejectedCoordinatorIds, stuckStatuses, type StoredRound, type StoredTask, type StoredTeamwork } from './state'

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
  'tool-not-configured': '这个 AI 工具未完成配置，请检查当前账号是否已开通此工具、密钥是否可用。',
  'subscription-limit': '订阅额度暂不可用，请检查订阅或调整扣费顺序。',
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

export function describeInterruption(kind: AgentFailureKind | 'app-restarted', unconfirmed: boolean, mayHaveCharged = false): string {
  if (unconfirmed && mayHaveCharged) return kind === 'insufficient-balance'
    ? '余额不足，未能确认上一次的结果，可能已扣费，没有自动重新发送。请先核对用量，充值后再继续。'
    : '未能确认上一次的结果，可能已扣费，没有自动重新发送。请核对用量后继续。'
  if (unconfirmed && kind !== 'local-network-offline') return '未能确认上一次的结果，没有自动重新发送。请查看后继续。'
  return interruptionMessages[kind]
}

export function describePlanFailure(kind: AgentFailureKind, unconfirmed: boolean, fromBalance = true): string {
  if (unconfirmed) return '未能确认上一次的发送结果。'
  if (kind === 'insufficient-balance') return fromBalance ? '余额不足，请充值后重新生成任务清单。' : '所选 AI 的余额不足，请检查扣费顺序后重新生成任务清单。'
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

export function findArtifact(task: StoredTask): TeamworkArtifact | null {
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

/** 检查和执行可能分属两家。旧记录没单独记来源或值无法识别时，沿用保存的名单。 */
export function usesBalance(team: StoredTeamwork, round: Pick<StoredRound, 'providerId' | 'billingSource'>): boolean {
  if (round.billingSource === 'xingmang-account') return true
  if (round.billingSource === 'official-account' || round.billingSource === 'customer-own-credential') return false
  return team.providers.some((provider) => provider.providerId === round.providerId && provider.billingSource === 'xingmang-account')
}

function buildInterruption(team: StoredTeamwork, task: StoredTask): TeamworkInterruption | null {
  if (!task.interruption) return null
  const { kind, hasProgress, unconfirmed, mayHaveCharged } = task.interruption
  const providerId = task.phase === 'review' ? task.reviewerProviderId ?? task.providerId : task.providerId
  const round = unconfirmed || mayHaveCharged || kind === 'insufficient-balance' ? team.rounds.filter((item) => item.taskId === task.plan.taskId).at(-1) : undefined
  // 因余额不足直接等着、没开下一轮时，不能用上一轮执行者的扣费方式替检查者作判断。
  const fromBalance = usesBalance(team, round?.providerId === providerId && (round.state === 'failed' || round.state === 'unconfirmed') ? round : { providerId })
  const allowTopup = kind === 'insufficient-balance' && fromBalance
  const uncertainCharge = unconfirmed && round?.state === 'unconfirmed' && fromBalance
  const reason = kind === 'insufficient-balance' && !allowTopup && !unconfirmed
    ? '所选 AI 的余额不足，请检查扣费顺序或换一个 AI。'
    : describeInterruption(kind, unconfirmed, uncertainCharge)
  // 跟首页对话的停止卡片同一句。
  const customerMessage = mayHaveCharged && fromBalance ? `${reason.replace(/。$/, '')}。重试可能再次扣费。` : reason
  const switchChoices = team.providers
    .filter((provider) => canWork(provider) && provider.providerId !== providerId)
    .filter((provider) => task.phase === 'work' || provider.providerId !== task.providerId)
    .filter((provider) => kind !== 'local-network-offline' && ((!allowTopup && team.hold !== 'insufficient-balance') || provider.billingSource !== 'xingmang-account'))
    .map((provider) => buildChoice(team, provider))
  const warnOnRetry = uncertainCharge || (mayHaveCharged && fromBalance)
  return { kind, customerMessage, hasProgress, allowTopup, switchChoices, ...(warnOnRetry ? { mayHaveCharged: true } : {}) }
}

/** 只提取简单查看命令的文件名用于说明，不保存命令，也不据此决定权限。 */
/** 命令会改到什么事先说不准。跑以前留得下原样的才说能撤销，留不下的照实写。 */
export function describeCommandApproval(originals: CommandOriginalsKept, forReview: boolean): Pick<TeamworkApproval, 'detail' | 'canUndo'> {
  const purpose = forReview ? '用于查看文件内容。' : ''
  const { complete, kept, missing } = originals
  if (!complete) return { canUndo: false, detail: `${purpose}文件夹里的文件太多，没能先保存原文件。这条命令改动的文件无法撤销。` }
  if (missing.length === 0) return { canUndo: true, detail: `${purpose}命令对项目文件的修改可以撤销。安装的组件、Git 记录和文件夹以外的影响无法撤销。` }
  if (kept === 0) return { canUndo: false, detail: `${purpose}没能先保存原文件。这条命令改动的文件无法撤销。` }
  const names = missing.slice(0, 3).map((name) => `「${cleanLine(name, 60)}」`).join('、')
  return { canUndo: true, detail: `${purpose}命令修改的文件大多可以撤销。${names}${missing.length > 3 ? `等 ${missing.length} 个文件` : ''}没能先保存原文件，改动后无法撤销。` }
}

/** 客户看着那张卡点的同意，只算到卡上写的为止。 */
export function losesOriginals(shown: CommandOriginalsKept, now: CommandOriginalsKept): boolean {
  if (!shown.complete || shown.kept === 0 && shown.missing.length > 0) return false
  if (!now.complete) return true
  const known = new Set(shown.missing)
  return now.missing.some((name) => !known.has(name))
}

export function describeDenial(approval: TeamworkApproval): string {
  if (approval.command !== null) {
    const name = /^(?:type|cat|Get-Content)\s+(?:-(?:Literal)?Path\s+)?["']?(?:\.[\\/])?([\p{L}\p{N}_-][\p{L}\p{N}._-]{0,100}\.\w{1,10})["']?$/iu.exec(approval.command.trim())?.[1]
    return name ? `您未同意运行命令，未用这条命令检查「${name}」。` : '您未同意运行命令，已跳过这一步。'
  }
  const action = approval.kind === 'delete' ? '删除' : '修改'
  return approval.fileNames.length ? `未同意${action}「${cleanLine(approval.fileNames.join('、'), 160)}」。` : '有一项操作未获同意，已跳过。'
}

function describeFiles(action: string, names: readonly string[]): string {
  if (!names.length) return ''
  const files = names.slice(0, 6).map((file) => `「${cleanLine(file, 100)}」`).join('、')
  return `${action}${files}${names.length > 6 ? `等 ${names.length} 个文件` : ''}。`
}

function describeExecution(task: StoredTask): string | undefined {
  const record = task.execution
  if (!record) return undefined
  const { changed, deleted = [], uncertain } = record
  const denied = [...record.denied, ...record.reviewDenied ?? []]
  if (!denied.length) return undefined
  const files = describeFiles('已改动', changed) + describeFiles('已删除', deleted)
  const outcome = files || (uncertain ? '' : '没有修改文件。')
  return (record.previous ? '此前' : '本次') + outcome + (uncertain ? '部分文件改动未能核实。' : '') + denied.join('')
}

/** 自由文本不能可靠地拆成每一项的结论。有拒绝时先列核实的改动，其余各项仍保留各自的摘要。 */
export function buildTeamSummary(team: StoredTeamwork, summary: readonly string[]): string[] {
  const notices: string[] = []
  const results: string[] = []
  for (const task of activeTasks(team)) {
    if (task.execution?.previous) continue
    const notice = describeExecution(task)
    if (notice) notices.push(`文件记录显示，「${task.plan.title}」${notice}`)
    else results.push(`${task.plan.title}：${task.status === 'skipped' ? '已跳过' : task.resultSummary ?? '已完成'}`)
  }
  return notices.length === 0 && summary.length > 0 ? [...summary] : [...notices, ...results]
}

function buildTask(team: StoredTeamwork, task: StoredTask): TeamworkTask {
  const artifact = findArtifact(task)
  const ready = task.status === 'completed' || (task.phase === 'review' && task.status !== 'skipped')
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
    artifact,
    resultSummary: task.resultSummary,
    resultText: ready && !artifact?.exists ? task.resultText : undefined,
    executionNotice: describeExecution(task),
    customerNote: task.notes.at(-1) ?? null,
    hasPendingNote: task.noteWaiting,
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

export function primaryTaskId(team: StoredTeamwork): string | null {
  return team.primaryTaskId ?? [...activeTasks(team)].reverse().find(({ status }) => finishedStatuses.has(status))?.plan.taskId ?? null
}

export function buildSnapshot(team: StoredTeamwork, open: OpenRequests): TeamworkSnapshot {
  const tasks: TeamworkTask[] = []
  const entries = [...team.entries]
  for (const task of activeTasks(team)) {
    const view = buildTask(team, task)
    tasks.push(view)
    // 整组停止时界面收起了每项的处理卡。点继续之前也要看得见提醒，恢复后随卡片更新，不写进对话历史。
    if (team.status === 'stopped' && view.interruption && (task.interruption?.unconfirmed || task.interruption?.mayHaveCharged || view.interruption.allowTopup)) {
      entries.push({ entryId: `interruption-${view.taskId}`, kind: 'notice', icon: 'kept', text: `「${view.title}」${view.interruption.customerMessage}` })
    }
  }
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
    tasks,
    removedTasks: beforeStart ? team.tasks.filter(({ removed }) => removed).map(({ plan }) => ({ taskId: plan.taskId, title: plan.title })) : [],
    consentedFiles: listConsentedFiles(team),
    startBlockedReason: team.status === 'awaiting-start' || team.status === 'plan-failed' ? findStartBlock(team) : null,
    approvals: open.approvals,
    questions: open.questions,
    entries,
    summary: team.summary,
    primaryTaskId: primaryTaskId(team),
    updatedAt: team.updatedAt,
  })
}
