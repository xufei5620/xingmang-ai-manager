// 本假后端只给界面看样子用：清单、进度和批准都是写好的，真实的派活规矩以 electron/orchestration 为准。
import { uiErr, uiOk, type UiAccountLease, type UiResult } from '../common'
import type {
  TeamworkFollowUpDraft,
  TeamworkStartDraft,
  TeamworkUiService,
  TeamworkErrorCode,
  TeamworkEvent,
  TeamworkProviderChoice,
  TeamworkSnapshot,
  TeamworkTask,
} from '../teamwork-contract'

export interface MockTeamworkOptions {
  readonly getLease: () => UiAccountLease | null
  readonly now?: () => Date
}

const providers: readonly TeamworkProviderChoice[] = [
  { providerId: 'claude', displayName: 'Claude Code', isCoordinator: true, recommended: false, available: true, canWork: true, canReview: true, unavailableLabel: null, billingSource: 'xingmang-account' },
  { providerId: 'deepseek', displayName: 'DeepSeek', isCoordinator: false, recommended: false, available: true, canWork: true, canReview: true, unavailableLabel: null, billingSource: 'xingmang-account' },
]

function createTask(taskId: string, title: string, stage: number, providerId: string, reviewerProviderId: string, fileName: string): TeamworkTask {
  return {
    taskId,
    title,
    stage,
    providerId,
    suggestedProviderId: providerId,
    reviewerProviderId,
    status: 'waiting',
    statusLabel: '等待中',
    phase: 'work',
    steps: [{ stepId: '1', title: '读取资料', status: 'waiting' }, { stepId: '2', title: '撰写', status: 'waiting' }],
    artifact: { fileChangeId: null, displayName: fileName, location: fileName, kind: 'document', exists: false },
    resultSummary: null,
    customerNote: null,
    reviews: [],
    interruption: null,
    decision: null,
    contextOmitted: false,
    uncheckedNotice: null,
  }
}

export function createMockTeamworkService(options: MockTeamworkOptions): TeamworkUiService {
  const now = options.now ?? (() => new Date())
  const listeners = new Set<(event: TeamworkEvent) => void>()
  const teams = new Map<string, TeamworkSnapshot>()
  const drafts = new Map<string, Map<string, TeamworkFollowUpDraft>>()
  const startDrafts = new Map<string, TeamworkStartDraft>()

  function change(teamworkId: string, next: Partial<TeamworkSnapshot>): UiResult<TeamworkSnapshot, TeamworkErrorCode> {
    const lease = options.getLease()
    if (!lease) return uiErr('UNAUTHENTICATED', '请先登录。', { actionHint: 'sign-in' })
    const current = teams.get(teamworkId)
    if (!current || current.owner.siteId !== lease.siteId || current.owner.userId !== lease.userId) return uiErr('TEAMWORK_NOT_FOUND', '没有找到这组任务。')
    const snapshot = { ...current, ...next, revision: current.revision + 1, updatedAt: now().toISOString() }
    teams.set(teamworkId, snapshot)
    for (const listener of listeners) listener({ type: 'teamwork-updated', sessionRevision: lease.sessionRevision, snapshot })
    return uiOk(snapshot)
  }

  function changeTasks(teamworkId: string, edit: (task: TeamworkTask) => TeamworkTask, next: Partial<TeamworkSnapshot> = {}): UiResult<TeamworkSnapshot, TeamworkErrorCode> {
    return change(teamworkId, { ...next, tasks: (teams.get(teamworkId)?.tasks ?? []).map(edit) })
  }

  return {
    async readStartDraft() {
      const lease = options.getLease()
      if (!lease) return uiErr('UNAUTHENTICATED', '请先登录。')
      return uiOk(startDrafts.get(`${lease.siteId}-${lease.userId}`) ?? null)
    },
    async saveStartDraft({ folderId, ...draft }) {
      const lease = options.getLease()
      if (!lease) return uiErr('UNAUTHENTICATED', '请先登录。')
      const owner = `${lease.siteId}-${lease.userId}`
      if (draft.text) startDrafts.set(owner, { ...draft, folder: folderId === null ? null : { folderId, name: '工作文件夹' } })
      else startDrafts.delete(owner)
      return uiOk(null)
    },
    async listFollowUpDrafts() {
      const lease = options.getLease()
      if (!lease) return uiErr('UNAUTHENTICATED', '请先登录。')
      return uiOk([...(drafts.get(`${lease.siteId}-${lease.userId}`)?.values() ?? [])])
    },
    async saveFollowUpDraft(input) {
      const lease = options.getLease()
      if (!lease) return uiErr('UNAUTHENTICATED', '请先登录。')
      const owner = `${lease.siteId}-${lease.userId}`
      const own = drafts.get(owner) ?? new Map<string, TeamworkFollowUpDraft>()
      if (input.text) own.set(input.conversationId, input)
      else own.delete(input.conversationId)
      drafts.set(owner, own)
      return uiOk(null)
    },
    async create(input) {
      const lease = options.getLease()
      if (!lease) return uiErr('UNAUTHENTICATED', '请先登录。', { actionHint: 'sign-in' })
      const existing = [...teams.values()].find(({ conversationId }) => conversationId === input.conversationId)
      if (existing) return uiOk(existing)
      const teamworkId = `teamwork-${teams.size + 1}`
      teams.set(teamworkId, {
        teamworkId,
        conversationId: input.conversationId,
        owner: { siteId: lease.siteId, userId: lease.userId },
        revision: 0,
        title: '每周经营周报',
        request: input.text,
        folderName: '经营数据',
        status: 'awaiting-start',
        coordinatorProviderId: input.coordinatorProviderId,
        permissionMode: input.permissionMode,
        reviewEnabled: true,
        reviewAvailable: true,
        providers,
        tasks: [createTask('t1', '汇总订单和退款', 1, 'deepseek', 'claude', '订单汇总.docx'), createTask('t2', '撰写经营周报', 2, 'claude', 'deepseek', '经营周报.docx')],
        removedTasks: [],
        consentedFiles: [{ location: '订单汇总.docx', change: 'create' }, { location: '经营周报.docx', change: 'create' }],
        startBlockedReason: null,
        approvals: [],
        questions: [],
        entries: [],
        summary: [],
        primaryTaskId: 't2',
        updatedAt: now().toISOString(),
      })
      return change(teamworkId, {})
    },
    async list() {
      return uiOk([...teams.values()].map(({ teamworkId, conversationId, title, status, coordinatorProviderId, folderName, updatedAt }) => ({ teamworkId, conversationId, title, status, coordinatorProviderId, folderName, updatedAt })))
    },
    showInFolder: async () => uiOk(null),
    getResultPicture: async () => uiOk(null),
    regeneratePlan: async ({ teamworkId }) => change(teamworkId, { status: 'awaiting-start' }),
    async getByConversation({ conversationId }) {
      const lease = options.getLease()
      if (!lease) return uiErr('UNAUTHENTICATED', '请先登录。', { actionHint: 'sign-in' })
      return uiOk([...teams.values()].find((team) => team.conversationId === conversationId && team.owner.siteId === lease.siteId && team.owner.userId === lease.userId) ?? null)
    },
    async changePlan(input) {
      if (teams.get(input.teamworkId)?.revision !== input.revision) return uiErr('STALE_REVISION', '任务清单已更新，请查看后重试。', { retryable: true })
      return changeTasks(input.teamworkId, (task) => ({ ...task, providerId: input.providerByTaskId?.[task.taskId] ?? task.providerId }), input.reviewEnabled === undefined ? {} : { reviewEnabled: input.reviewEnabled })
    },
    async start(input) {
      if (teams.get(input.teamworkId)?.revision !== input.revision) return uiErr('STALE_REVISION', '任务清单已更新，请查看后重试。', { retryable: true })
      return changeTasks(input.teamworkId, (task) => task.stage === 1 ? { ...task, status: 'running', statusLabel: '进行中' } : task, { status: 'running' })
    },
    async sendMessage(input) {
      const entries = teams.get(input.teamworkId)?.entries ?? []
      const result = change(input.teamworkId, { entries: [...entries, { entryId: input.clientRequestId, kind: 'customer-message', text: input.text }] })
      if (result.ok) {
        const { owner, conversationId } = result.data
        const own = drafts.get(`${owner.siteId}-${owner.userId}`)
        if (own?.get(conversationId)?.clientRequestId === input.clientRequestId) own.delete(conversationId)
      }
      return result
    },
    respondApproval: async (input) => change(input.teamworkId, { approvals: teams.get(input.teamworkId)?.approvals.filter(({ approvalId }) => approvalId !== input.approvalId) ?? [] }),
    respondQuestion: async (input) => change(input.teamworkId, { questions: teams.get(input.teamworkId)?.questions.filter(({ questionId }) => questionId !== input.questionId) ?? [] }),
    actOnTask: async (input) => changeTasks(input.teamworkId, (task) => task.taskId === input.taskId && input.action.kind === 'skip' ? { ...task, status: 'skipped', statusLabel: '已跳过' } : task),
    stop: async ({ teamworkId }) => changeTasks(teamworkId, (task) => task.status === 'running' ? { ...task, status: 'stopped', statusLabel: '已停止' } : task, { status: 'stopped' }),
    resume: async ({ teamworkId }) => changeTasks(teamworkId, (task) => task.status === 'stopped' ? { ...task, status: 'running', statusLabel: '进行中' } : task, { status: 'running' }),
    subscribe(listener) {
      listeners.add(listener)
      return () => void listeners.delete(listener)
    },
  }
}
