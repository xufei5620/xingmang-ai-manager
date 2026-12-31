import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { readDirectoryEntries } from '../bounded-directory'
import { copyBoundedFileExclusive } from '../bounded-file'
import { CHAT_PERMISSION_MODES, type ChatPermissionMode } from '../ui-bridge/core/chat-contract'
import type { CommandOriginalsKept, TaskChangeRecorder, TaskReviewRunner } from '../task-rollback'
import type { PagePictureMaker } from '../group-chat/page-picture'
import type { TaskRollbackDomainService } from '../ui-bridge/core/task-rollback-contract'
import type { UiAccountLease, UiDomainError, UiResult } from '../ui-bridge/core/common'
import { fileKey, fingerprintFile, openProjectFolder, reopenProjectFolder, resolveFolderFile, sameContent, type FileFingerprint } from '../task-rollback/file-state'
import type { AgentEvent, AgentFailureKind, AgentPort, AgentProvider } from './agent-port'
import { cleanLine, cleanLines, createBlockId, createResultStream, readAnswerBlock, readResultText, stepMarkPattern, stripAnswerBlock } from './answer-block'
import {
  TEAMWORK_LIMITS,
  type TeamworkApproval,
  type TeamworkApprovalChoice,
  type TeamworkDecisionKind,
  type TeamworkDomainService,
  type TeamworkEntry,
  type TeamworkErrorCode,
  type TeamworkEvent,
  type TeamworkListItem,
  type TeamworkQuestion,
  type TeamworkSnapshot,
} from '../ui-bridge/core/teamwork-contract'
import { createFileLocks } from './file-locks'
import { decidePermission, isHiddenPath, type PermissionDecision, type ResolvedFileAction } from './permission'
import { buildSchedule, readPlan, readRouting, readVerdict } from './plan'
import { buildResultPreview, buildTextResultPreview } from './result-preview'
import {
  buildExtraReviewPrompt,
  buildMessagePrompt,
  buildPlanPrompt,
  buildReviewPrompt,
  buildSummaryPrompt,
  buildWorkPrompt,
  digestEarlierResults,
} from './prompts'
import {
  activeTasks,
  failedPlan,
  finishedStatuses,
  isCoordinatorBusy,
  rejectedCoordinatorIds,
  settleAfterRestart,
  stuckStatuses,
  type RoundPurpose,
  type StoredRound,
  type StoredTask,
  type StoredTeamwork,
} from './state'
import { createTeamworkStore, type TeamworkStore } from './store'
import { buildSnapshot, buildTeamSummary, canWork, describeCommandApproval, describeDenial, describeInterruption, describePlanFailure, findArtifact, findStartBlock, losesOriginals, primaryTaskId, resolveTeamStatus, usesBalance, type OpenRequests } from './view'

const unclosedNotice = '未能确认程序已完全停止，继续前请先查看文件。'
const maximumListedFiles = 200
const maximumMessageLength = 20_000
const maximumLiveText = 24_000
const maximumEntries = 1_000
const maximumLargeCopyBytes = 256 * 1024 * 1024 * 1024
const maximumComparisonBytes = 8 * 1024 * 1024
const stopTimeoutMs = 15_000
const closeCheckDelaysMs = [2_000, 10_000, 30_000, 60_000]
/** 占着文件的那一项已经停了，只差确认工具关掉：不用等满平常的十分钟才让客户决定。 */
const unclosedWaitTimeoutMs = 60_000
/** 一项最多：做 1 轮、退回 2 轮、每次做完检查 1 轮。 */
const automaticRoundsPerTask = 2 * (1 + TEAMWORK_LIMITS.maxAutoReworkRounds)

export interface TeamworkProject {
  readonly folder: string
  /** 给客户认的名字，不含上级位置。 */
  readonly displayName: string
}

export interface TeamworkServiceOptions {
  readonly rootDirectory: string
  readonly getLease: () => UiAccountLease | null
  readonly agents: AgentPort
  readonly recorder: TaskChangeRecorder
  /** 界面只给编号，位置由主进程查。 */
  readonly resolveProject: (projectId: string | null) => Promise<TeamworkProject | null>
  /** 在电脑的文件夹窗口里指出来；file 是 null 就打开文件夹本身。都是核对过的完整位置。 */
  readonly showInFolder?: (folder: string, file: string | null) => Promise<void>
  readonly drawResult?: PagePictureMaker['draw']
  readonly readChanges?: TaskRollbackDomainService['getTaskSnapshot']
  readonly now?: () => Date
  readonly fileWaitTimeoutMs?: number
  /** 没确认关掉的工具隔多久再问一次；用完以后照最后一个数一直问。 */
  readonly closeCheckDelaysMs?: ReadonlyArray<number>
  /** 只记编号和种类，不记文件名和内容。 */
  readonly onError?: (event: string, error: unknown) => void
}

export interface TeamworkService {
  readonly domain: TeamworkDomainService
  /** 交给一键退回那边：客户单独再找一家检查时用。 */
  readonly reviewRunner: TaskReviewRunner
  /** 正在花钱的有几组，退出前提醒用。 */
  getActiveCount(): number
  /** 换账号之前、登录过期或续上新的一次以后都调：全部停住、写成「已停止」，停好以后才放新的进来。 */
  handleAccountChange(): Promise<void>
  /** 准备退出：全部停住，新的一轮都不发。还可能退不成，文件占用和订阅都留着；可以连着叫。 */
  suspend(): Promise<void>
  /** 没退成：又能接着用。停下的不自己开始，等客户点。 */
  resume(): void
  /** 真的退出，以后不能再用。 */
  dispose(): Promise<void>
}

interface GrantedChange {
  readonly changeId: string
  readonly relative: string
  readonly before?: FileFingerprint | null
}

interface GrantedAction {
  readonly changes: ReadonlyArray<GrantedChange>
  readonly commandRunId: string | null
}

/** 正在跑的一轮。不写盘，重开软件就没有了。 */
interface LiveRound {
  /** 发这一轮时的那次登录。 */
  readonly lease: UiAccountLease
  readonly teamworkId: string
  readonly round: StoredRound
  readonly sessionId: string
  readonly notesAtSend: number
  /** 发这一轮时，前面几项是哪一稿。 */
  readonly earlierAtSend?: string
  text: string
  readonly resultStream?: ReturnType<typeof createResultStream>
  readonly granted: Map<string, GrantedAction>
  deniedCheck?: string
  /** 对话那边最后说的：工具关掉了没有。还没说的没有这一项。 */
  toolClosed?: boolean
  /** 客户点了停止。停止跟放行排在同一队里，放行正在留原样的那条命令时，不能等排到了才知道。 */
  stopRequested?: boolean
}

/** 叫停了、却没能确认关掉的工具。 */
interface UnclosedTool {
  readonly holder: string
  readonly teamworkId: string
  readonly roundId: string
  readonly lease: UiAccountLease
  /** 告诉过客户没有。 */
  told: boolean
  timer: NodeJS.Timeout | null
}

/** 客户看过提醒、点了同意的那几样，只对这一次请求有效。 */
interface AcceptedRisks {
  /** 按操作和文件分别记住客户看过的版本，一项同意不能代替整批。 */
  readonly noCopy: Readonly<Record<string, string>>
  readonly edits: Readonly<Record<string, string>>
}

const nothingAccepted: AcceptedRisks = { noCopy: {}, edits: {} }

interface PendingApproval {
  readonly live: LiveRound
  readonly portApprovalId: string
  readonly decision: PermissionDecision
  readonly accepted: AcceptedRisks
  /** 问的时候给客户看的是哪一份「撤销得了多少」。已经重新问过一次的不再带。 */
  readonly originals?: CommandOriginalsKept
  readonly view: TeamworkApproval
}

interface PendingQuestion {
  readonly live: LiveRound
  readonly portQuestionId: string
  readonly view: TeamworkQuestion
}

/** 在等别人放开文件的一次写入。 */
interface WaitingWrite {
  readonly live: LiveRound
  readonly blockers: () => ReadonlyArray<string>
  readonly retry: () => Promise<void>
  readonly shorten: (limit: number) => void
  timer: NodeJS.Timeout
}

/** 一轮没做完时知道的事。requestMayHaveGone 只在确认没发出去时为 false；不写的是还没交给工具。 */
interface RoundProgress {
  readonly hasProgress: boolean
  readonly unconfirmed: boolean
  readonly requestMayHaveGone?: boolean
}

interface LaunchInput {
  readonly purpose: RoundPurpose
  readonly task: StoredTask | null
  readonly providerId: string
  readonly sessionId: string | null
  /** 原来的对话接不回来时：新开一个接着做，还是停下来先告诉客户。 */
  readonly whenLost: 'use-new' | 'ask'
  readonly reviewId?: string
  readonly buildText: (blockId: string, fresh: boolean) => string
}

type StopReason = 'stopped-by-customer' | 'app-crash-or-power-loss'
const quitReason: StopReason = 'app-crash-or-power-loss'

type Refusal = { readonly ok: false; readonly error: UiDomainError<TeamworkErrorCode> }

/** 没选文件夹时用的是默认的工作文件夹，它没有编号。 */
const defaultProjectId = 'default'

/** 对话和请求编号相同，内容、文件夹和主 AI 设置也得相同才能复用。 */
function creationKey(
  input: Omit<Parameters<TeamworkDomainService['create']>[0], 'clientRequestId' | 'text'>,
  clientRequestId: string,
  text: string,
  coordinator: StoredTeamwork['initialCoordinator'] = input,
): string {
  return JSON.stringify([
    input.conversationId, clientRequestId, text, input.projectId ?? defaultProjectId,
    coordinator.coordinatorProviderId, coordinator.modelId, coordinator.reasoningEffort, input.permissionMode,
  ])
}

function refuse(code: TeamworkErrorCode, customerMessage: string, options: Pick<UiDomainError, 'actionHint'> & { readonly retryable?: boolean } = {}): Refusal {
  return { ok: false, error: { code, customerMessage, retryable: options.retryable ?? false, ...(options.actionHint ? { actionHint: options.actionHint } : {}) } }
}

class StorageError extends Error {}

function isPermissionMode(value: unknown): value is ChatPermissionMode {
  return CHAT_PERMISSION_MODES.includes(value as ChatPermissionMode)
}

function isIdentifier(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9_.:-]{1,200}$/.test(value)
}

function readCustomerText(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const text = value.trim()
  return text && text.length <= maximumMessageLength ? text : null
}

/** 一次确认管整批文件，不能把其中的删除说成修改，也不能把每一项都说成删除。 */
function groupFileOperations(files: ReadonlyArray<ResolvedFileAction>) {
  const deletions: string[] = []
  const edits: string[] = []
  for (const { file, operation } of files) {
    if (operation === 'delete') deletions.push(file.relative)
    else edits.push(file.relative)
  }
  return { deletions, edits, mixed: deletions.length > 0 && edits.length > 0 }
}

/** 「订单.xlsx」复制成「订单_副本.xlsx」；已经有了就往后数。 */
export function buildCopyName(relative: string, attempt: number): string {
  const { dir, name, ext } = path.posix.parse(relative)
  return path.posix.join(dir, `${name}_副本${attempt > 1 ? attempt : ''}${ext}`)
}

/** 到点还没回来的按 null 算。 */
async function withTimeout<T>(work: Promise<T>, milliseconds: number): Promise<T | null> {
  let timer: NodeJS.Timeout | undefined
  try {
    return await Promise.race([
      work,
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), milliseconds)
        timer.unref()
      }),
    ])
  } catch {
    return null
  } finally {
    clearTimeout(timer)
  }
}

/** 检查重开时会另起一轮。按上次实际检查的来源提示，刷新工具名单不能改掉它，也不能沿用更早一轮的提醒。 */
function withStoppedReviewWarning(team: StoredTeamwork, snapshot: TeamworkSnapshot): TeamworkSnapshot {
  if (snapshot.status !== 'stopped') return snapshot
  const latest = new Map(team.rounds.map((round) => [round.taskId, round]))
  return {
    ...snapshot,
    tasks: snapshot.tasks.map((task) => {
      if (task.status !== 'stopped' || task.phase !== 'review' || task.interruption) return task
      const round = latest.get(task.taskId)
      if (round?.purpose !== 'review' || round.state !== 'stopped' || !round.requestSent || !usesBalance(team, round)) return task
      return {
        ...task,
        interruption: {
          kind: 'unknown-error', hasProgress: true, mayHaveCharged: true, allowTopup: false, switchChoices: [],
          customerMessage: '检查已停止，继续后会重新检查，可能再次扣费。',
        },
      }
    }),
  }
}

export function createTeamworkService(options: TeamworkServiceOptions): TeamworkService {
  const { agents, recorder } = options
  const store: TeamworkStore = createTeamworkStore(options.rootDirectory)
  const now = options.now ?? (() => new Date())
  const locks = createFileLocks()
  /** 按对话记。只在内存里：重开软件以后工具和锁都没了。 */
  const unclosed = new Map<string, UnclosedTool>()
  /** 已经停下、只等工具确认关掉才放文件的那几项。 */
  const leftovers = new Set<string>()
  /** 因为等它们等太久、交给客户决定的那几项。 */
  const blockedByLeftovers = new Map<string, ReadonlyArray<string>>()
  const teams = new Map<string, StoredTeamwork>()
  // 一组写不下不影响别组。只留尚未交给工具的轮次，已经发过的（包括回执不明的）绝不能补发。
  const pendingSaves = new Map<string, Map<StoredRound, LaunchInput>>()
  const loadedOwners = new Map<string, Promise<void>>()
  const queues = new Map<string, Promise<unknown>>()
  const lives = new Map<string, LiveRound>()
  /** 从上面那张表里拿掉了、正在等对话那边回话的。 */
  const stopping = new Map<string, LiveRound>()
  const approvals = new Map<string, PendingApproval>()
  // 撤销比较整组开始时的版本。本次汇报只跟这一项接手时比，不把文件指纹放进分工记录。
  const initialVersions = new WeakMap<StoredTask, Map<string, FileFingerprint | null>>()
  const questions = new Map<string, PendingQuestion>()
  /** 正停着等客户的那几组：是哪一次、在等哪几件。运行到一半的重新打开就算停止，不用存。 */
  const waits = new Map<string, { readonly stopId: string; readonly items: ReadonlySet<string> }>()
  const waitingWrites = new Set<WaitingWrite>()
  const listeners = new Set<(event: TeamworkEvent) => void>()
  /** 这边开过的对话属于哪一组。口子可能跟别的功能共用，不是自己开的一律不碰。 */
  const sessions = new Map<string, { readonly teamworkId: string; readonly lease: UiAccountLease }>()
  /** 客户最近一次点的时候是哪一次登录；后面自动接着开的几轮都算在它头上。 */
  const leases = new Map<string, UiAccountLease>()
  /** 切走再回来会换对话编号。按账号只收一次新建，原封不动重发的才共用结果。 */
  const creating = new Map<string, { readonly request: string; readonly work: ReturnType<TeamworkDomainService['create']> }>()
  /** 正在替上一次登录收尾。没收完就读盘会读到旧的那份。 */
  let leaving: Promise<void> = Promise.resolve()
  /** 正在准备退出。发出去的马上又要停，钱却照扣，所以一轮都不发。 */
  let suspended = false
  let drawing: AbortController | undefined

  function report(event: string, error: unknown): void {
    options.onError?.(event, error)
  }

  /** 一组分工的所有动作排成一条队，一件做完再做下一件，不会两处同时发。 */
  function enqueue<T>(teamworkId: string, work: () => Promise<T>): Promise<T> {
    const previous = queues.get(teamworkId) ?? Promise.resolve()
    const next = previous.then(work, work)
    const settled = next.catch(() => undefined)
    queues.set(teamworkId, settled)
    void settled.then(() => {
      if (queues.get(teamworkId) === settled) queues.delete(teamworkId)
    })
    return next
  }

  function ownerKey(owner: { readonly siteId: string; readonly userId: number }): string {
    return `${owner.siteId}-${owner.userId}`
  }

  async function loadOwner(lease: UiAccountLease): Promise<void> {
    await leaving
    const key = ownerKey(lease)
    let loading = loadedOwners.get(key)
    if (!loading) {
      loading = (async () => {
        for (const team of await store.load({ siteId: lease.siteId, userId: lease.userId })) {
          if (teams.has(team.teamworkId)) continue
          if (settleAfterRestart(team)) await store.save(team)
          teams.set(team.teamworkId, team)
        }
      })()
      loadedOwners.set(key, loading)
      loading.catch(() => loadedOwners.delete(key))
    }
    await loading
  }

  function openRequestsOf(team: StoredTeamwork): OpenRequests {
    const belongs = (live: LiveRound): boolean => live.teamworkId === team.teamworkId
    return {
      approvals: [...approvals.values()].filter(({ live }) => belongs(live)).map(({ view }) => view),
      questions: [...questions.values()].filter(({ live }) => belongs(live)).map(({ view }) => view),
    }
  }

  function snapshotOf(team: StoredTeamwork): TeamworkSnapshot {
    const open = openRequestsOf(team)
    if (!pendingSaves.has(team.teamworkId)) return withStoppedReviewWarning(team, buildSnapshot(team, open))
    // 尚未发出的检查不能算「检查中」。保留原来的阶段，客户仍能打开刚收到的正文。
    const prepared = new Set(team.rounds.filter(({ state }) => state === 'prepared').map(({ taskId }) => taskId))
    const tasks = team.tasks.map((task) => prepared.has(task.plan.taskId)
      ? { ...task, status: 'waiting' as const, reviews: task.reviews.filter(({ verdict }) => verdict !== 'running') }
      : task)
    return { ...buildSnapshot({ ...team, tasks }, open), savePending: true }
  }

  /** 又有新的事要客户处理才换编号：时间变了、几件里处理掉一件，都还是同一次。 */
  function resolveWaiting(team: StoredTeamwork): Pick<TeamworkListItem, 'status' | 'stopId'> {
    const open = openRequestsOf(team)
    const unsaved = pendingSaves.has(team.teamworkId)
    const status = unsaved ? 'awaiting-customer' : resolveTeamStatus(team, open)
    // 停在清单上的重新打开以后还在，编号要跟以前一样，用存着的那一轮。
    if (status === 'awaiting-start' || status === 'plan-failed') return { status, stopId: team.rounds.filter(({ purpose }) => purpose === 'plan').at(-1)?.roundId ?? team.teamworkId }
    // 做完以后点撤销、再找一家检查，都不算又做完一次。
    if (status === 'completed') return { status, stopId: team.rounds.filter(({ purpose }) => purpose !== 'message' && purpose !== 'extra-review').at(-1)?.roundId ?? team.teamworkId }
    if (status !== 'awaiting-customer') {
      waits.delete(team.teamworkId)
      return { status }
    }
    const items = new Set([
      ...(unsaved ? ['save'] : []),
      ...open.approvals.map(({ approvalId }) => approvalId),
      ...open.questions.map(({ questionId }) => questionId),
      ...activeTasks(team).filter((task) => stuckStatuses.has(task.status))
        .map(({ plan: { taskId }, status: stuck }) => `${taskId}:${stuck}:${team.rounds.filter((round) => round.taskId === taskId).length}`),
    ])
    const known = waits.get(team.teamworkId)
    const stopId = known && [...items].every((item) => known.items.has(item)) ? known.stopId : randomUUID()
    waits.set(team.teamworkId, { stopId, items })
    return { status, stopId }
  }

  async function commit(team: StoredTeamwork, mode: 'update' | 'retry' | 'stop' | 'reply' = 'update', onFailure?: () => void): Promise<void> {
    team.revision += 1
    team.updatedAt = now().toISOString()
    if (team.entries.length > maximumEntries) team.entries = team.entries.slice(-maximumEntries)
    let failed = false
    try {
      await store.save(team)
      // 同组的其他回答照样尽量写下，但不能因为一次进度更新写成了就悄悄恢复派发。
      if (mode === 'retry' || mode === 'stop') pendingSaves.delete(team.teamworkId)
    } catch (error) {
      report('teamwork-save-failed', error)
      // 首次建组失败时 create 会撤掉这条记录，不能广播一条以后找不到的分工。
      if (team.revision === 1) throw new StorageError()
      if (!pendingSaves.has(team.teamworkId)) pendingSaves.set(team.teamworkId, new Map())
      onFailure?.()
      failed = true
    }
    // 客户答得快时，两次停下来之间没人来读，要在这里认出来。
    resolveWaiting(team)
    const lease = options.getLease()
    if (lease && ownerKey(lease) === ownerKey(team.owner)) {
      const event: TeamworkEvent = { type: 'teamwork-updated', sessionRevision: lease.sessionRevision, snapshot: snapshotOf(team) }
      for (const listener of listeners) listener(event)
    }
    // 回答、审批和停止已经交给工具了。快照会提示保存失败，不能再让客户重复操作。
    if (failed && mode !== 'reply' && mode !== 'stop') throw new StorageError()
  }

  function addEntry(team: StoredTeamwork, entry: TeamworkEntry extends infer Item ? Item extends { entryId: string } ? Omit<Item, 'entryId'> : never : never): void {
    team.entries.push({ entryId: randomUUID(), ...entry } as TeamworkEntry)
  }

  function providerOf(team: StoredTeamwork, providerId: string): AgentProvider | null {
    return team.providers.find((provider) => provider.providerId === providerId) ?? null
  }

  function taskOf(team: StoredTeamwork, taskId: string | null): StoredTask | null {
    return team.tasks.find(({ plan, removed }) => !removed && plan.taskId === taskId) ?? null
  }

  function holderOf(team: StoredTeamwork, task: StoredTask): string {
    return `${team.teamworkId}/${task.plan.taskId}`
  }

  function lockKey(team: StoredTeamwork, key: string): string {
    // 别的组可能选的是上一级或下一级文件夹，按完整位置认才是同一个文件。
    return fileKey(path.join(team.folder.real, key))
  }

  async function refreshProviders(team: StoredTeamwork): Promise<void> {
    try {
      team.providers = (await agents.listProviders()).map((provider) => ({ ...provider }))
    } catch (error) {
      report('teamwork-providers-failed', error)
      team.providers = team.providers.map((provider) => ({ ...provider, available: false }))
    }
  }

  function chooseReviewer(team: StoredTeamwork, task: StoredTask, index: number): string | null {
    const candidates = team.providers.filter((provider) => canWork(provider) && provider.providerId !== task.providerId)
    return candidates.length > 0 ? candidates[index % candidates.length].providerId : null
  }

  function arrange(team: StoredTeamwork): void {
    const tasks = activeTasks(team)
    const { blockedBy, stages } = buildSchedule(tasks.map(({ plan }) => plan))
    for (const [index, task] of tasks.entries()) {
      task.blockedBy = blockedBy[task.plan.taskId]
      task.stage = stages[task.plan.taskId]
      const reviewer = task.reviewerProviderId === null ? null : providerOf(team, task.reviewerProviderId)
      if (!reviewer || !canWork(reviewer) || reviewer.providerId === task.providerId) task.reviewerProviderId = chooseReviewer(team, task, index)
    }
  }

  function isCurrent(lease: UiAccountLease): boolean {
    const current = options.getLease()
    return current !== null && ownerKey(current) === ownerKey(lease) && current.sessionRevision === lease.sessionRevision
  }

  function closeSession(sessionId: string, lease: UiAccountLease): void {
    sessions.delete(sessionId)
    void agents.closeSession({ lease, sessionId }).catch((error) => report('teamwork-close-failed', error))
  }

  /** 收尾和停下时把开过的都关掉，要接着做时再按编号接回来。 */
  function closeSessions(team: StoredTeamwork): void {
    for (const [sessionId, { teamworkId, lease }] of sessions) {
      if (teamworkId !== team.teamworkId) continue
      // 准备退出时关也没人答。这头先断开的话，工具关没关掉的那一声就再也听不到了。
      if (suspended && unclosed.has(sessionId)) continue
      closeSession(sessionId, lease)
    }
  }

  // ---- 发一轮 ----

  function isHeld(team: StoredTeamwork, providerId: string): boolean {
    if (team.hold === 'local-network-offline') return true
    return team.hold === 'insufficient-balance' && providerOf(team, providerId)?.billingSource === 'xingmang-account'
  }

  function releaseBalanceHold(team: StoredTeamwork, providerId: string): void {
    // 只重试客户点名的扣费来源。换用自己的账号，不能顺带放开等星芒余额的请求。
    if (team.hold === 'insufficient-balance' && isHeld(team, providerId)) team.hold = null
  }

  /**
   * Books the round and only then sends it. Everything that starts a paid round goes through
   * here: the record has to be on disk first, and a round id is handed to a tool at most once.
   */
  async function launch(team: StoredTeamwork, input: LaunchInput, onRefused?: () => void): Promise<void> {
    if (suspended) {
      // 准备退出时排在前面的那一步做完了，又要接着开一轮：到此为止，不能留着一项「进行中」。
      await stopTeam(team, quitReason)
      return
    }
    const round: StoredRound = {
      roundId: randomUUID(),
      purpose: input.purpose,
      taskId: input.task?.plan.taskId ?? null,
      providerId: input.providerId,
      blockId: createBlockId(),
      reviewId: input.reviewId ?? null,
      sessionId: null,
      state: 'prepared',
      createdAt: now().toISOString(),
    }
    if (isHeld(team, input.providerId)) {
      await failRound(team, round, team.hold ?? 'unknown-error', { hasProgress: false, unconfirmed: false })
      return
    }
    if (team.allowance <= 0) {
      if (input.task) {
        // 这次检查没有发出去，不能一直写着「检查中」。
        endRunningReview(input.task)
        await holdForCustomer(team, input.task, 'round-limit', '已达到自动运行的次数上限，请确认后继续。')
      }
      else await failRound(team, round, 'unknown-error', { hasProgress: false, unconfirmed: false })
      return
    }
    team.allowance -= 1
    // 又开工了，文件照平常的规矩占着，不再是停下以后剩的。
    if (input.task) leftovers.delete(holderOf(team, input.task))
    team.rounds.push(round)
    await commit(team, 'update', () => {
      // 追问退回了输入框、另请检查也已报失败，不能借「重新保存」把它们发出去。
      if (onRefused || input.purpose === 'extra-review') {
        team.rounds.pop()
        onRefused?.()
      } else pendingSaves.get(team.teamworkId)?.set(round, input)
    })
    // 同组还在跑的另一项也可能交回正文、接下来要送审。只留原来这一轮。
    const pending = pendingSaves.get(team.teamworkId)
    if (pending) pending.set(round, input)
    else dispatch(team, round, input)
  }

  function dispatch(team: StoredTeamwork, round: StoredRound, input: LaunchInput): void {
    void perform(team, round, input).catch((error) => report('teamwork-round-failed', error))
  }

  async function perform(team: StoredTeamwork, round: StoredRound, input: LaunchInput): Promise<void> {
    const readOnly = round.taskId === null || round.purpose === 'review'
    const lease = leases.get(team.teamworkId)
    if (!lease) throw new Error('分工没有登录信息')
    const opened = await agents.openSession({
      lease,
      providerId: round.providerId,
      folder: team.folder.real,
      sessionId: input.sessionId,
      access: readOnly ? 'read-only' : 'ask-before-writing',
      // 客户只给主 AI 选了型号，别家照自己的默认。
      ...(round.providerId === team.coordinatorProviderId ? { modelId: team.modelId, reasoningEffort: team.reasoningEffort } : {}),
    }).catch((error: unknown) => {
      report('teamwork-open-failed', error)
      return { ok: false, failure: 'tool-exited' } as const
    })
    const sending = await enqueue(team.teamworkId, async () => {
      if (round.state !== 'prepared' || !isCurrent(lease) || suspended) {
        if (opened.ok) closeSession(opened.sessionId, lease)
        // 登录过期或换了人，不一定有谁来通知：整组写成停下，不能留着一项一直「进行中」。
        // 准备退出也一样：停全部那一步可能还排在这一步后面，等它来停就已经发出去了。
        if (round.state === 'prepared') await stopTeam(team, suspended ? quitReason : undefined)
        return null
      }
      // 打开工具时另一项可能刚好没存下。还没发出请求，先放开工具。
      const pending = pendingSaves.get(team.teamworkId)
      if (pending) {
        if (opened.ok) closeSession(opened.sessionId, lease)
        pending.set(round, input)
        return null
      }
      if (!opened.ok) {
        await failRound(team, round, opened.failure, { hasProgress: false, unconfirmed: false })
        return null
      }
      if (team.hold && isHeld(team, round.providerId)) {
        // 等工具打开的时候，别的任务那边断网或者余额用完了：这一轮也不发，等客户点继续。
        closeSession(opened.sessionId, lease)
        await failRound(team, round, team.hold, { hasProgress: false, unconfirmed: false })
        return null
      }
      const fresh = !opened.resumed
      if (fresh && input.sessionId !== null && input.whenLost === 'ask' && input.task) {
        round.state = 'stopped'
        closeSession(opened.sessionId, lease)
        input.task.sessionId = null
        input.task.next = 'continue'
        await holdForCustomer(team, input.task, 'session-lost', '原来的对话已无法接续。继续后将带上已有结果，在新对话中接着完成。')
        return null
      }
      round.sessionId = opened.sessionId
      round.billingSource = providerOf(team, round.providerId)?.billingSource
      sessions.set(opened.sessionId, { teamworkId: team.teamworkId, lease })
      if (round.taskId === null) {
        if (round.purpose !== 'extra-review') team.coordinatorSessionId = opened.sessionId
      } else if (round.purpose !== 'review' && input.task) {
        input.task.sessionId = opened.sessionId
        // 新对话还没答话就断开时，不能沿用上一个对话收到前稿的记录。
        if (fresh) input.task.earlierSeen = undefined
      }
      const built = input.buildText(round.blockId, fresh)
      round.state = 'sending'
      // 如果此刻退出，来不及收到回执，重开时仍要提示客户核对用量。
      if (round.purpose === 'plan') round.requestSent = true
      const resultStream = !readOnly ? createResultStream() : undefined
      lives.set(opened.sessionId, {
        lease, teamworkId: team.teamworkId, round, sessionId: opened.sessionId, text: '', resultStream,
        notesAtSend: input.task?.notes.length ?? 0, granted: new Map(),
        ...input.task && round.purpose !== 'review' ? { earlierAtSend: digestEarlierResults(team, input.task) } : {},
      })
      try {
        await commit(team)
      } catch (error) {
        lives.delete(opened.sessionId)
        round.state = 'failed'
        if (round.purpose === 'plan') round.requestSent = false
        throw error
      }
      // Sending starts inside this queue step. If it started afterwards, a stop that was
      // already waiting would run first and the round would still go out and be paid for.
      // The result is wrapped so that the queue does not wait for the tool to answer.
      return { result: agents.send({ lease, sessionId: opened.sessionId, roundId: round.roundId, text: built }).catch((error: unknown) => {
        report('teamwork-send-failed', error)
        return { outcome: 'unknown' } as const
      }) }
    }).catch(async (error: unknown) => {
      // 没记下账就不发。
      report('teamwork-prepare-failed', error)
      await enqueue(team.teamworkId, () => failRound(team, round, 'unknown-error', { hasProgress: false, unconfirmed: false })).catch(() => undefined)
      return null
    })
    if (sending === null || !opened.ok) return
    const sent = await sending.result
    await enqueue(team.teamworkId, async () => {
      if (round.state !== 'sending') {
        // 失败事件、客户点停止都可能早于最终回执。只更正原来那张失败卡，不重跑失败处理，更不能盖掉下一轮。
        if (sent.outcome === 'accepted' || teams.get(team.teamworkId) !== team || !isCurrent(lease)) return
        if (round.taskId !== null) {
          const task = taskOf(team, round.taskId)
          if (sent.outcome !== 'unknown' || round.state !== 'failed' || task?.status !== 'interrupted' || !task.interruption) return
          if (team.rounds.filter((item) => item.taskId === round.taskId).at(-1) !== round) return
          round.state = 'unconfirmed'
          // 沿用失败原因和充值入口。不能确定没做过时，只允许客户核对后接着做。
          task.interruption = { ...task.interruption, hasProgress: true, unconfirmed: true }
          if (task.phase === 'work') task.next = 'continue'
          await commit(team)
          return
        }
        if (round.purpose !== 'plan' || failedPlan(team) !== round) return
        if (sent.outcome === 'unknown') {
          round.requestSent = true
          round.state = 'unconfirmed'
          team.planProblem = describePlanFailure('unknown-error', true)
        } else {
          if (round.requestSent === false) return
          round.requestSent = false
        }
        await commit(team)
        return
      }
      if (sent.outcome === 'accepted') {
        round.state = 'accepted'
        // 同一个对话要先把上一个工具关掉才收得下新的一轮。
        forgetUnclosed(opened.sessionId)
        await commit(team)
        return
      }
      const live = lives.get(opened.sessionId)
      if (live?.round === round) {
        if (sent.outcome === 'unknown') await stopSession(team, live)
        await retire(team, live)
      }
      if (round.purpose === 'plan') round.requestSent = sent.outcome === 'unknown'
      if (!isCurrent(lease)) {
        const unconfirmed = sent.outcome === 'unknown'
        round.state = unconfirmed ? 'unconfirmed' : 'failed'
        if (unconfirmed && input.task?.phase === 'work') input.task.next = 'continue'
        await stopTeam(team)
        return
      }
      await failRound(team, round, sent.outcome === 'not-sent' ? sent.failure : 'unknown-error', { hasProgress: sent.outcome === 'unknown', unconfirmed: sent.outcome === 'unknown' })
    })
  }

  // ---- 一轮结束 ----

  function versionsOf(task: StoredTask): Map<string, FileFingerprint | null> {
    let versions = initialVersions.get(task)
    if (!versions) {
      versions = new Map()
      initialVersions.set(task, versions)
    }
    return versions
  }

  async function versionBeforeWrite(team: StoredTeamwork, task: StoredTask, target: ResolvedFileAction['file']): Promise<FileFingerprint | null | undefined> {
    const versions = versionsOf(task)
    if (versions.has(target.key)) return versions.get(target.key)
    const record = task.execution
    // 命令先改过，或中途重开过，不能把中间版本冒充这轮的原件。
    if (record && (record.changed.includes(target.relative) || record.deleted?.includes(target.relative))) return undefined
    try {
      const current = resolveFolderFile(reopenProjectFolder(team.folder), target.relative)
      const before = await fingerprintFile(current.absolute, maximumComparisonBytes)
      versions.set(target.key, before)
      return before
    } catch {
      return undefined
    }
  }

  function clearFileResult(task: StoredTask, relative: string): void {
    const record = task.execution
    if (!record) return
    record.changed = record.changed.filter((name) => name !== relative)
    if (record.deleted) record.deleted = record.deleted.filter((name) => name !== relative)
  }

  function noteChange(task: StoredTask, relative: string, deleted = false): void {
    if (!task.changed.includes(relative)) task.changed.push(relative)
    const record = task.execution
    if (!record) return
    if (deleted) {
      record.changed = record.changed.filter((name) => name !== relative)
      record.deleted ??= []
      if (!record.deleted.includes(relative)) record.deleted.push(relative)
    } else {
      if (record.deleted) record.deleted = record.deleted.filter((name) => name !== relative)
      if (!record.changed.includes(relative)) record.changed.push(relative)
    }
  }

  async function recordFileResult(team: StoredTeamwork, task: StoredTask, relative: string, before: FileFingerprint | null | undefined): Promise<void> {
    if (before !== undefined) {
      try {
        const file = resolveFolderFile(reopenProjectFolder(team.folder), relative)
        const after = await fingerprintFile(file.absolute, maximumComparisonBytes)
        // 超过内容核对上限时，仅凭修改时间不能说改过或没改。
        if (!before || !after || before.size !== after.size || (before.sha256 && after.sha256)) {
          if (sameContent(before, after)) clearFileResult(task, relative)
          else noteChange(task, relative, after === null)
          return
        }
      } catch {
        // 文件已无法核对，不能继续沿用上一步的结论。
      }
    }
    clearFileResult(task, relative)
    if (task.execution) task.execution.uncertain = true
  }

  /** 答应过的写入和命令都去磁盘上核对一遍；不听 AI 说改没改。 */
  async function settleAction(team: StoredTeamwork, live: LiveRound, action: GrantedAction): Promise<void> {
    const task = taskOf(team, live.round.taskId)
    for (const change of action.changes) {
      try {
        await recorder.settleWrite(team.teamworkId, change.changeId)
        if (task) await recordFileResult(team, task, change.relative, change.before)
      } catch (error) {
        if (task?.execution) task.execution.uncertain = true
        report('teamwork-settle-failed', error)
      }
    }
    if (action.commandRunId === null || !task) return
    let check
    try {
      check = await recorder.finishCommand(action.commandRunId)
    } catch (error) {
      report('teamwork-command-check-failed', error)
      task.unchecked = true
      if (task.execution) task.execution.uncertain = true
      return
    }
    if (!check.complete) {
      task.unchecked = true
      if (task.execution) task.execution.uncertain = true
      return
    }
    const holder = holderOf(team, task)
    const collided = new Set<string>()
    const versions = versionsOf(task)
    if (check.truncated) task.unchecked = true
    for (const { relative, operation } of check.changed) {
      // 命令扫描只知道名字和操作。只有本轮获准写过、留过指纹的文件，才能再比内容。
      const key = fileKey(relative)
      const before = versions.get(key)
      if (before) await recordFileResult(team, task, relative, before)
      else if (before === null && operation === 'deleted') clearFileResult(task, relative)
      else {
        if (operation === 'created' && !task.execution?.deleted?.includes(relative)) versions.set(key, null)
        noteChange(task, relative, operation === 'deleted')
      }
      const other = locks.holderOf(lockKey(team, resolveKey(team, relative)))
      if (other !== null && other !== holder) collided.add(other)
      else locks.acquire(holder, [lockKey(team, resolveKey(team, relative))])
    }
    for (const relative of check.contested) {
      if (task.execution) task.execution.uncertain = true
      const other = locks.holderOf(lockKey(team, resolveKey(team, relative)))
      if (other !== null && other !== holder) collided.add(other)
    }
    for (const other of collided) {
      const [otherTeamId, otherTaskId] = other.split('/')
      const message = '运行命令时改到了另一项任务正在使用的文件，请查看文件后继续。'
      if (otherTeamId !== team.teamworkId) {
        const otherTeam = teams.get(otherTeamId)
        if (otherTeam) void enqueue(otherTeamId, async () => {
          const otherTask = taskOf(otherTeam, otherTaskId)
          if (otherTask && otherTeam.status === 'running') await haltTask(otherTeam, otherTask, 'file-conflict', message)
        }).catch((error) => report('teamwork-conflict-failed', error))
        continue
      }
      const otherTask = taskOf(team, otherTaskId)
      if (otherTask && !finishedStatuses.has(otherTask.status)) await haltTask(team, otherTask, 'file-conflict', message)
    }
    if (collided.size > 0) await haltTask(team, task, 'file-conflict', '运行命令时改到了另一项任务正在使用的文件，请查看文件后继续。')
  }

  function resolveKey(team: StoredTeamwork, relative: string): string {
    try {
      return resolveFolderFile(team.folder, relative).key
    } catch {
      return relative
    }
  }

  /** 这一轮到此为止：没答的请求作废，答应过的去核对。 */
  async function retire(team: StoredTeamwork, live: LiveRound): Promise<void> {
    if (lives.get(live.sessionId) === live) lives.delete(live.sessionId)
    const task = taskOf(team, live.round.taskId)
    for (const [id, pending] of approvals) {
      if (pending.live !== live) continue
      approvals.delete(id)
      if (task) cancelReservation(holderOf(team, task), pending.portApprovalId)
    }
    for (const [id, pending] of questions) if (pending.live === live) questions.delete(id)
    for (const waiting of waitingWrites) {
      if (waiting.live !== live) continue
      clearTimeout(waiting.timer)
      waitingWrites.delete(waiting)
    }
    if (task && live.round.purpose !== 'review') {
      locks.stopWaiting(holderOf(team, task))
      if (live.text) {
        task.lastText = stripAnswerBlock(live.text, live.round.blockId)
        // 答了话才算收到这一稿。没收下就断的，下次照样再交。
        task.earlierSeen = live.earlierAtSend
      }
      if (live.round.state !== 'completed' && !task.plan.writes.length) {
        task.partialText = live.resultStream?.interrupted(live.round.blockId, task.partialText)
      }
    }
    const actions = [...live.granted.values()]
    live.granted.clear()
    for (const action of actions) await settleAction(team, live, action)
    if (live.round.purpose === 'review' || live.round.purpose === 'extra-review') closeSession(live.sessionId, live.lease)
  }

  function liveRoundsOf(team: StoredTeamwork, taskId?: string): ReadonlyArray<LiveRound> {
    return [...lives.values()].filter(({ teamworkId, round }) => teamworkId === team.teamworkId && (taskId === undefined || round.taskId === taskId))
  }

  async function stopSession(team: StoredTeamwork, live: LiveRound): Promise<void> {
    stopping.set(live.sessionId, live)
    const result = await withTimeout(agents.stop({ lease: live.lease, sessionId: live.sessionId }), stopTimeoutMs)
    stopping.delete(live.sessionId)
    // 没法证明工具关掉了，它就还可能在改文件：照实告诉客户，不说成已经停好。
    // 准备退出时对话已经先停了，叫停一律不答，工具其实是它自己在关。这时说「未能确认」多半是错的，
    // 先只占着文件；等它说了、或者撤回以后问过了，真没关掉再说。
    if (!result?.toolClosed && !live.toolClosed) noteUnclosed(team, live, !suspended || live.toolClosed === false)
  }

  /** 停住一轮。停之前先把它从表里拿掉，晚到的请求一律不认。 */
  async function stopLive(team: StoredTeamwork, live: LiveRound): Promise<void> {
    if (lives.get(live.sessionId) !== live) return
    lives.delete(live.sessionId)
    live.round.state = 'stopped'
    await stopSession(team, live)
    await retire(team, live)
  }

  /** 还没发出去的也算停掉；perform 回来时看到不是 prepared 就不发了。 */
  function cancelPrepared(team: StoredTeamwork, taskId?: string): void {
    for (const round of team.rounds) {
      if (round.state === 'prepared' && (taskId === undefined || round.taskId === taskId)) round.state = 'stopped'
    }
  }

  async function haltTask(team: StoredTeamwork, task: StoredTask, kind: TeamworkDecisionKind, customerMessage: string): Promise<void> {
    cancelPrepared(team, task.plan.taskId)
    const running = liveRoundsOf(team, task.plan.taskId)
    if (task.phase === 'work' && task.sessionId !== null) task.next = 'continue'
    for (const live of running) await stopLive(team, live)
    endRunningReview(task)
    await holdForCustomer(team, task, kind, customerMessage)
  }

  async function holdForCustomer(team: StoredTeamwork, task: StoredTask, kind: TeamworkDecisionKind, customerMessage: string): Promise<void> {
    task.status = 'needs-decision'
    task.interruption = null
    task.decision = { kind, customerMessage }
    releaseTaskFiles(team, task)
    await commit(team)
  }

  function endRunningReview(task: StoredTask): void {
    const review = task.reviews.at(-1)
    if (review?.verdict === 'running') task.reviews[task.reviews.length - 1] = { ...review, verdict: 'failed' }
  }

  function interruptTask(team: StoredTeamwork, task: StoredTask, kind: AgentFailureKind, progress: RoundProgress): void {
    task.status = 'interrupted'
    task.decision = null
    // 之前的轮次改过文件的，这一轮哪怕什么都没做，也不能当成从头开始。
    const hasProgress = progress.hasProgress || task.phase === 'work' && task.next === 'continue'
    if (hasProgress && task.phase === 'work') task.next = 'continue'
    const mayHaveCharged = progress.requestMayHaveGone && !hasProgress && !progress.unconfirmed && kind !== 'insufficient-balance'
    task.interruption = { kind, hasProgress, unconfirmed: progress.unconfirmed, ...(mayHaveCharged ? { mayHaveCharged } : {}) }
    endRunningReview(task)
    releaseTaskFiles(team, task)
  }

  async function failRound(team: StoredTeamwork, round: StoredRound, kind: AgentFailureKind, progress: RoundProgress): Promise<void> {
    round.state = progress.unconfirmed ? 'unconfirmed' : 'failed'
    const task = taskOf(team, round.taskId)
    if (kind === 'insufficient-balance' && usesBalance(team, round)) {
      // 余额只挡住还没发的收费请求。已经交给工具的要等各自的回执和结果，不能替它们判成做过一半。
      if (team.hold !== 'local-network-offline') team.hold = kind
    } else if (kind === 'local-network-offline') {
      team.hold = kind
      for (const live of liveRoundsOf(team)) {
        if (live.round === round) continue
        const other = taskOf(team, live.round.taskId)
        const wasSent = live.round.state === 'accepted'
        await stopLive(team, live)
        if (other) interruptTask(team, other, kind, { hasProgress: true, unconfirmed: false })
        else await finishWithoutCoordinator(team, live.round, kind, wasSent)
      }
    }
    if (task) {
      interruptTask(team, task, kind, progress)
      await commit(team)
      return
    }
    await finishWithoutCoordinator(team, round, kind, progress.unconfirmed || progress.requestMayHaveGone)
  }

  async function finishWithoutCoordinator(team: StoredTeamwork, round: StoredRound, kind: AgentFailureKind, requestMayHaveGone = false): Promise<void> {
    const reason = kind === 'model-unavailable' || kind === 'conversation-in-use' || kind === 'tool-not-configured'
      || kind === 'subscription-limit' || kind === 'chat-allowance-limit' ? describeInterruption(kind, false) : null
    // 追问和单独检查没有「重试」，要客户自己再发一次。发以前先说清上一次可能扣过。
    const charge = requestMayHaveGone && kind !== 'insufficient-balance' && usesBalance(team, round) ? '这次可能已扣费，请先核对用量。' : ''
    const withCharge = (text: string): string => charge ? `${text.replace(/。$/, '')}。${charge}` : text
    // 汇总失败时沿用各项的摘要，把原因另记进对话。
    if (reason && (round.purpose === 'summary' || (round.purpose === 'plan' && kind === 'conversation-in-use'))) addEntry(team, { kind: 'notice', icon: 'kept', text: reason })
    if (round.purpose === 'plan') {
      team.status = 'plan-failed'
      round.coordinatorRejected = kind === 'model-unavailable' || kind === 'no-available-account' || kind === 'insufficient-balance'
        || kind === 'subscription-limit' || kind === 'chat-allowance-limit' || kind === 'tool-not-installed' || kind === 'tool-not-configured'
      team.planProblem = describePlanFailure(kind, round.state === 'unconfirmed', usesBalance(team, round))
    } else if (round.purpose === 'message') {
      const balanceNotice = usesBalance(team, round) ? '余额不足，主 AI 未能回复。请充值后重新发送。' : '主 AI 的余额不足，请检查扣费顺序后重新发送。'
      addEntry(team, { kind: 'notice', icon: 'kept', text: withCharge(kind === 'insufficient-balance' ? balanceNotice
        : kind === 'local-network-offline' ? '网络已断开，主 AI 未能回复。请检查网络后重新发送。' : reason ?? '主 AI 未能回复，请重新发送。') })
      await commit(team)
      await pump(team)
      return
    } else if (round.purpose === 'summary') {
      if (kind === 'insufficient-balance') addEntry(team, { kind: 'notice', icon: 'kept', text: '余额不足，主 AI 未能汇总，已保留各项结果。' })
      await finishTeam(team, [])
      return
    } else if (round.purpose === 'extra-review') {
      await recordExtraReview(team, round, 'failed', kind === 'insufficient-balance' ? '余额不足，检查未完成。请充值后重新检查。' : withCharge(reason ?? '检查没有完成，请稍后重试。'))
    }
    await commit(team)
  }

  /** 主 AI 没写成总结也照样收尾，用各项自己说的那句。 */
  async function finishTeam(team: StoredTeamwork, summary: ReadonlyArray<string>): Promise<void> {
    team.summary = buildTeamSummary(team, summary)
    releaseLocks(team)
    await finishRecord(team, 'completed')
    // 文件记录收完再让读取方看见完成，避免用上一版编号请求刚写好的预览。
    team.status = 'completed'
    closeSessions(team)
    await commit(team)
  }

  async function finishRecord(team: StoredTeamwork, status: 'completed' | 'interrupted', reason?: StopReason): Promise<void> {
    try {
      await recorder.finishTask(team.teamworkId, status, reason)
    } catch (error) {
      report('teamwork-record-finish-failed', error)
    }
  }

  async function recordExtraReview(team: StoredTeamwork, round: StoredRound, verdict: 'passed' | 'needs-changes' | 'failed', reason: string | null): Promise<void> {
    if (!round.reviewId) return
    const provider = providerOf(team, round.providerId)
    await recorder.recordReview(team.teamworkId, {
      reviewId: round.reviewId,
      taskId: team.teamworkId,
      round: team.rounds.filter(({ purpose }) => purpose === 'extra-review').length,
      reviewerProviderId: round.providerId,
      reviewerDisplayName: provider?.displayName ?? '',
      billingSourceKind: provider?.billingSource ?? 'xingmang-account',
      verdict,
      reason,
      issues: [],
      createdAt: round.createdAt,
      completedAt: now().toISOString(),
    })
  }

  // ---- 派活 ----

  async function startWork(team: StoredTeamwork, task: StoredTask, whenLost: LaunchInput['whenLost'] = 'use-new'): Promise<void> {
    const purpose = task.next
    // 能接回对话不代表它收到了原任务，尤其是余额不足和没拿到回执的那一轮。
    const includeAssignment = task.interruption?.kind === 'insufficient-balance' || task.interruption?.unconfirmed === true
    if (purpose !== 'continue') {
      task.partialText = undefined
      task.lastText = ''
    }
    if (purpose === 'work' || purpose === 'note' || (purpose === 'rework' && !task.plan.writes.length && !task.changed.length)) {
      task.execution = { changed: [], denied: [], uncertain: false }
      initialVersions.delete(task)
    }
    task.phase = 'work'
    task.status = purpose === 'rework' ? 'reworking' : 'running'
    task.interruption = null
    task.decision = null
    if (purpose === 'work') task.stepsDone = 0
    await launch(team, {
      purpose,
      task,
      providerId: task.providerId,
      sessionId: task.sessionId,
      whenLost,
      buildText: (blockId, fresh) => {
        const prompt = buildWorkPrompt(team, task, purpose, blockId, fresh, includeAssignment)
        task.contextOmitted = prompt.contextOmitted
        return prompt.text
      },
    })
  }

  async function startReview(team: StoredTeamwork, task: StoredTask): Promise<void> {
    const reviewer = task.reviewerProviderId
    if (!reviewer) {
      await completeTask(team, task)
      return
    }
    task.phase = 'review'
    task.status = 'checking'
    task.interruption = null
    task.decision = null
    task.reviews.push({ reviewId: randomUUID(), round: task.reviews.length + 1, reviewerProviderId: reviewer, verdict: 'running', summary: null })
    await launch(team, {
      purpose: 'review',
      task,
      providerId: reviewer,
      sessionId: null,
      whenLost: 'use-new',
      buildText: (blockId) => buildReviewPrompt(team, task, blockId),
    })
  }

  async function completeTask(team: StoredTeamwork, task: StoredTask): Promise<void> {
    initialVersions.delete(task)
    task.status = 'completed'
    task.phase = 'work'
    task.interruption = null
    task.decision = null
    task.next = 'continue'
    addEntry(team, { kind: 'task-completed', taskId: task.plan.taskId })
    releaseTaskFiles(team, task)
    await commit(team)
    updateProgress(team)
    await pump(team)
  }

  function updateProgress(team: StoredTeamwork): void {
    void recorder.updateProgress(team.teamworkId, activeTasks(team).filter(({ status }) => status === 'completed').length).catch((error) => report('teamwork-progress-failed', error))
  }

  /** 前面几项都结束了的就开工；全部结束就写总结。 */
  async function beginRecord(team: StoredTeamwork): Promise<void> {
    await recorder.beginTask({
      taskId: team.teamworkId,
      projectId: team.projectId,
      conversationId: team.conversationId,
      title: team.title,
      folder: team.folder.real,
      providerId: team.coordinatorProviderId,
      providerName: providerOf(team, team.coordinatorProviderId)?.displayName ?? team.coordinatorProviderId,
      totalSteps: activeTasks(team).length,
    })
  }

  /** 隔了很久再接着做，改动记录可能已经过了保留期：重新记一份，新改的文件照样退得回去。 */
  async function resumeRecord(team: StoredTeamwork): Promise<void> {
    if (!await recorder.resumeTask(team.teamworkId)) await beginRecord(team)
  }

  function isReady(team: StoredTeamwork, task: StoredTask): boolean {
    return task.blockedBy.every((id) => {
      const earlier = team.tasks.find(({ plan }) => plan.taskId === id)
      return !earlier || earlier.removed || finishedStatuses.has(earlier.status)
    })
  }

  async function pump(team: StoredTeamwork): Promise<void> {
    if (team.status !== 'running' || pendingSaves.has(team.teamworkId)) return
    for (const task of activeTasks(team)) {
      if (task.status !== 'waiting') continue
      // 网断了、余额不够时，还没开工的先等着，不用一项项都标成中断。
      if (isReady(team, task) && !isHeld(team, task.providerId)) await startWork(team, task)
    }
    const tasks = activeTasks(team)
    if (!tasks.every(({ status }) => finishedStatuses.has(status))) {
      // 只剩被挡着的：标出来，不然客户没有东西可点。
      if (team.hold === null || tasks.some(({ status }) => !finishedStatuses.has(status) && status !== 'waiting')) return
      for (const task of tasks) if (task.status === 'waiting' && isHeld(team, task.providerId)) interruptTask(team, task, team.hold, { hasProgress: false, unconfirmed: false })
      await commit(team)
      return
    }
    // 主 AI 还在回客户的话，等它说完再写总结；它说完会再走到这里。
    if (isCoordinatorBusy(team)) return
    if (tasks.every(({ status }) => status === 'skipped')) {
      await finishTeam(team, [])
      return
    }
    team.status = 'summarizing'
    await launch(team, {
      purpose: 'summary',
      task: null,
      providerId: team.coordinatorProviderId,
      sessionId: team.coordinatorSessionId,
      whenLost: 'use-new',
      buildText: (blockId) => buildSummaryPrompt(team, blockId),
    })
  }

  function refreshPlannedFiles(team: StoredTeamwork): boolean {
    let changed = false
    team.tasks = team.tasks.map((task) => {
      const writes = task.plan.writes.map((file) => ({ ...file, exists: fs.existsSync(path.join(team.folder.real, file.relative)) }))
      if (writes.every(({ exists }, index) => exists === task.plan.writes[index].exists)) return task
      changed = true
      return { ...task, plan: { ...task.plan, writes } }
    })
    return changed
  }

  /** 说好是新建的，写之前却冒出来一个不是 AI 写的：那是客户自己放进来的，不在同意的范围里。 */
  function consentedNow(team: StoredTeamwork, task: StoredTask): ReadonlySet<string> {
    const written = new Set(team.tasks.flatMap(({ changed }) => changed))
    const appeared = task.plan.writes.filter(({ relative, exists }) => !exists && !written.has(relative) && fs.existsSync(path.join(team.folder.real, relative)))
    return new Set(task.consented.filter((key) => !appeared.some((file) => file.key === key)))
  }

  async function finishPlan(team: StoredTeamwork, answer: string, round: StoredRound): Promise<void> {
    await refreshProviders(team)
    const reading = readPlan(readAnswerBlock(answer, round.blockId), team.folder)
    if (!reading.ok) {
      round.state = 'failed'
      team.status = 'plan-failed'
      team.planProblem = reading.problem
      await commit(team)
      return
    }
    const helpers = team.providers.filter(canWork)
    team.title = reading.plan.title
    team.primaryTaskId = reading.plan.primaryTaskId
    team.planProblem = null
    team.tasks = reading.plan.tasks.map((plan, index): StoredTask => {
      const suggested = helpers.find(({ providerId, displayName }) => providerId === plan.suggestedProviderId || displayName === plan.suggestedProviderId) ?? helpers[index % Math.max(1, helpers.length)]
      const providerId = suggested?.providerId ?? ''
      return {
        plan,
        removed: false,
        providerId,
        suggestedProviderId: providerId,
        reviewerProviderId: null,
        stage: 1,
        blockedBy: [],
        status: 'waiting',
        phase: 'work',
        consented: [],
        sessionId: null,
        next: 'work',
        automaticReworks: 0,
        returnReason: null,
        stepsDone: 0,
        reviews: [],
        resultSummary: null,
        notes: [],
        noteWaiting: false,
        changed: [],
        lastText: '',
        contextOmitted: false,
        unchecked: false,
        interruption: null,
        decision: null,
      }
    })
    arrange(team)
    team.status = 'awaiting-start'
    await commit(team)
  }

  async function finishWork(team: StoredTeamwork, task: StoredTask, answer: string, live: LiveRound): Promise<void> {
    const { blockId } = live.round
    const block = readAnswerBlock(answer, blockId)
    // 文件没写成时仍给客户看原文，但文件任务的对话不能代替文件发给下一家。
    const fileTask = task.plan.writes.length > 0
    const readText = (partial?: string) => live.resultStream?.read(blockId, answer, partial) ?? readResultText(answer, blockId)
    if (!fileTask && task.partialText && !readText()) {
      // 接着做的这一轮只回了说明。半篇草稿不能当成定稿往下交，带去的补充也不算落实。
      await holdForCustomer(team, task, 'text-missing', '没有收到续写的正文，写到一半的草稿已保留。请继续，或换一个 AI。')
      return
    }
    const text = readText(task.partialText)
    task.resultText = fileTask && task.changed.length > 0 ? undefined : text || undefined
    task.resultSummary = cleanLine(block?.summary, 80) || (!fileTask && cleanLine(task.resultText, 80)) || '已完成'
    task.partialText = undefined
    if (!fileTask) task.lastText = ''
    task.stepsDone = task.plan.steps.length
    task.next = 'continue'
    // 只核销这一轮真的带出去且做完的补充。发送后才到的原话还要交给执行方。
    task.noteWaiting = task.notes.length > live.notesAtSend
    task.notesDone = live.notesAtSend
    if (task.noteWaiting) {
      task.next = 'note'
      await startWork(team, task)
      return
    }
    if (team.reviewEnabled && task.reviewerProviderId) await startReview(team, task)
    else await completeTask(team, task)
  }

  async function finishReview(team: StoredTeamwork, task: StoredTask, answer: string, blockId: string, deniedCheck?: string): Promise<void> {
    const reading = readVerdict(readAnswerBlock(answer, blockId))
    const review = task.reviews.at(-1)
    if (review) task.reviews[task.reviews.length - 1] = deniedCheck
      ? { ...review, verdict: 'failed', summary: deniedCheck }
      : { ...review, verdict: reading?.verdict ?? 'unreadable', summary: reading?.summary || null }
    if (deniedCheck) {
      await holdForCustomer(team, task, 'review-denied', deniedCheck + '请直接采用当前结果，或重新检查。')
      return
    }
    if (!reading) {
      // 读不出来不自动重查，免得再花一次钱。
      await holdForCustomer(team, task, 'review-unreadable', '未能读取检查结果。可当作通过，或再检查一次。')
      return
    }
    if (reading.verdict === 'passed') {
      // 重查通过只解除此前检查的提示，写手被拒的操作仍要保留。
      if (!deniedCheck && task.execution) task.execution.reviewDenied = undefined
      if (task.noteWaiting) {
        task.next = 'note'
        await startWork(team, task)
        return
      }
      await completeTask(team, task)
      return
    }
    task.returnReason = reading.summary
    addEntry(team, { kind: 'task-returned', taskId: task.plan.taskId, reason: reading.summary })
    if (task.automaticReworks >= TEAMWORK_LIMITS.maxAutoReworkRounds) {
      await holdForCustomer(team, task, 'rework-limit', `已退回修改 ${TEAMWORK_LIMITS.maxAutoReworkRounds} 次，仍未通过检查：${reading.summary}`)
      return
    }
    task.automaticReworks += 1
    task.next = 'rework'
    await startWork(team, task)
  }

  async function finishMessage(team: StoredTeamwork, answer: string, blockId: string): Promise<void> {
    const reading = readRouting(readAnswerBlock(answer, blockId), activeTasks(team).map(({ plan }) => plan.taskId))
    const text = [...team.entries].reverse().find((entry) => entry.kind === 'customer-message')
    if (!reading) {
      addEntry(team, { kind: 'coordinator-message', text: cleanLine(stripAnswerBlock(answer, blockId), 500) || '未能处理此要求，请换个说法重新发送。' })
      await commit(team)
      await pump(team)
      return
    }
    addEntry(team, { kind: 'coordinator-message', text: reading.reply })
    const reopened: StoredTask[] = []
    for (const taskId of reading.taskIds) {
      const task = taskOf(team, taskId)
      if (!task || text?.kind !== 'customer-message' || task.status === 'skipped') continue
      // 转告的是客户的原话，不是主 AI 改写过的。
      task.notes.push(text.text)
      if (task.status === 'completed') reopened.push(task)
      else if (task.status !== 'waiting') task.noteWaiting = true
    }
    if (reopened.length === 0) {
      await commit(team)
      await pump(team)
      return
    }
    if (team.status === 'completed') {
      await resumeRecord(team)
      for (const task of activeTasks(team)) {
        if (task.execution) task.execution.previous = true
      }
    }
    team.status = 'running'
    team.summary = []
    for (const task of reopened) {
      task.next = 'note'
      task.automaticReworks = 0
      task.phase = 'work'
      task.status = 'waiting'
    }
    // 几项一起重做也照原来的先后，后一项要用前一项的新结果。
    await commit(team)
    await pump(team)
  }

  async function finishRound(team: StoredTeamwork, live: LiveRound, answer: string): Promise<void> {
    const { round } = live
    round.state = 'completed'
    await retire(team, live)
    const task = taskOf(team, round.taskId)
    if (round.purpose === 'plan') await finishPlan(team, answer, round)
    else if (round.purpose === 'message') await finishMessage(team, answer, round.blockId)
    else if (round.purpose === 'summary') await finishTeam(team, cleanLines(readAnswerBlock(answer, round.blockId)?.summary, 3, 400))
    else if (round.purpose === 'extra-review') {
      const reading = readVerdict(readAnswerBlock(answer, round.blockId))
      if (live.deniedCheck && reading?.verdict === 'passed') await recordExtraReview(team, round, 'failed', live.deniedCheck)
      else if (reading) await recordExtraReview(team, round, reading.verdict === 'passed' ? 'passed' : 'needs-changes', reading.summary || null)
      else await recordExtraReview(team, round, 'failed', '未能读取检查结果，请重新检查。')
      await commit(team)
    } else if (!task || task.status === 'needs-decision') await commit(team)
    else if (round.purpose === 'review') await finishReview(team, task, answer, round.blockId, live.deniedCheck)
    else await finishWork(team, task, answer, live)
  }

  // ---- 批准和提问 ----

  async function answerPort(live: LiveRound, approvalId: string, allow: boolean, reason?: string): Promise<boolean | null> {
    try {
      return await agents.respondApproval({ lease: live.lease, sessionId: live.sessionId, approvalId, allow, ...(reason ? { reason } : {}) })
    } catch (error) {
      report('teamwork-approval-failed', error)
      // 工具可能已经收到同意、正在写入，只是回执丢了。只有明确说没收到才能撤回占用。
      return null
    }
  }

  function addApproval(team: StoredTeamwork, live: LiveRound, portApprovalId: string, decision: PermissionDecision, view: Pick<TeamworkApproval, 'kind' | 'title' | 'detail' | 'fileNames' | 'command' | 'canUndo' | 'choices'>, accepted: AcceptedRisks = nothingAccepted, originals?: CommandOriginalsKept): void {
    const task = taskOf(team, live.round.taskId)
    if (!task) return
    const approvalId = randomUUID()
    approvals.set(approvalId, {
      live,
      portApprovalId,
      decision,
      accepted,
      originals,
      view: { approvalId, taskId: task.plan.taskId, providerId: live.round.providerId, ...view },
    })
    task.status = 'awaiting-approval'
  }

  /** 留不下原样不挡客户，只是要在问的时候说清楚。 */
  async function keepOriginals(team: StoredTeamwork): Promise<CommandOriginalsKept> {
    try {
      return await recorder.keepOriginals(team.teamworkId)
    } catch (error) {
      report('teamwork-originals-failed', error)
      return { complete: true, kept: 0, missing: [''] }
    }
  }

  function askAboutCommand(team: StoredTeamwork, live: LiveRound, portApprovalId: string, decision: PermissionDecision, command: string, originals: CommandOriginalsKept, again: boolean): void {
    const { detail, canUndo } = describeCommandApproval(originals, live.round.purpose === 'review')
    addApproval(team, live, portApprovalId, decision, {
      kind: 'command', title: '运行命令', detail: `${again ? '文件夹里的文件刚刚有变化，请重新确认。' : ''}${detail}`,
      fileNames: [], command, canUndo, choices: ['allow-once', 'deny'],
    }, nothingAccepted, again ? undefined : originals)
  }

  function describeWorking(live: LiveRound): StoredTask['status'] {
    if (live.round.purpose === 'review') return 'checking'
    return live.round.purpose === 'rework' ? 'reworking' : 'running'
  }

  /** 还有别的没答就继续等，都答完了才回到「进行中」。 */
  function leaveWaiting(team: StoredTeamwork, live: LiveRound): void {
    const task = taskOf(team, live.round.taskId)
    if (!task || task.status !== 'awaiting-approval' && task.status !== 'awaiting-answer') return
    const pending = [...approvals.values()].some((item) => item.live === live)
    const asked = [...questions.values()].some((item) => item.live === live)
    task.status = pending ? 'awaiting-approval' : asked ? 'awaiting-answer' : describeWorking(live)
  }

  function cancelReservation(holder: string, approvalId: string): void {
    if (locks.cancelReservation(holder, approvalId)) retryWaitingWrites()
  }

  function retryWaitingWrites(): void {
    for (const waiting of waitingWrites) {
      const blockers = waiting.blockers()
      if (blockers.length === 0) void waiting.retry().catch((error) => report('teamwork-wait-failed', error))
      else if (blockers.some((blocker) => leftovers.has(blocker))) {
        // 工具未关的提醒可以提前，但无关任务结束、只放开一部分文件都不能延长原来的等待。
        waiting.shorten(Math.min(options.fileWaitTimeoutMs ?? TEAMWORK_LIMITS.fileWaitTimeoutMs, unclosedWaitTimeoutMs))
      }
    }
  }

  /** 先拿到文件，再留好副本，都成了才答应。 */
  async function grantFiles(team: StoredTeamwork, live: LiveRound, portApprovalId: string, files: ReadonlyArray<ResolvedFileAction>, accepted: AcceptedRisks): Promise<void> {
    const task = taskOf(team, live.round.taskId)
    if (!task) return
    const holder = holderOf(team, task)
    const wanted = files.flatMap(({ file, destination }) => destination ? [file.key, destination.key] : [file.key]).map((key) => lockKey(team, key))
    const blockers = locks.acquire(holder, wanted, portApprovalId)
    if (blockers.length > 0) {
      const blockersNow = () => locks.blockersOf(holder, wanted)
      const haltForConflict = async (cycle: boolean): Promise<void> => {
        const left = blockersNow().filter((blocker) => leftovers.has(blocker))
        if (left.length > 0) blockedByLeftovers.set(holder, left)
        await haltTask(team, task, 'file-conflict', left.length > 0
          ? '另一项任务已停止，但未能确认其程序已关闭，文件可能仍在变化。请查看文件，确认无误后继续。'
          : cycle ? '几项任务互相等待文件，已暂停这一项。请等其他任务完成后查看文件，再决定是否继续。'
            : '要修改的文件正被另一项任务使用，请等那一项完成后继续。')
      }
      if (!locks.wait(holder, blockersNow, portApprovalId)) {
        await answerPort(live, portApprovalId, false, '此文件正被另一项任务使用。')
        await haltForConflict(true)
        return
      }
      const limit = options.fileWaitTimeoutMs ?? TEAMWORK_LIMITS.fileWaitTimeoutMs
      const delay = blockers.some((blocker) => leftovers.has(blocker)) ? Math.min(limit, unclosedWaitTimeoutMs) : limit
      let deadline = Date.now() + delay
      const resume = (expired: boolean) => enqueue(team.teamworkId, async () => {
        if (!waitingWrites.has(waiting) || lives.get(live.sessionId) !== live) return
        // 同时被叫醒的几项可能又抢到了同一个文件。没轮到的保留原来的计时器。
        const blocked = blockersNow().length > 0
        if (blocked && !expired) return
        waitingWrites.delete(waiting)
        clearTimeout(waiting.timer)
        locks.stopWaiting(holder, portApprovalId)
        if (blocked) {
          await answerPort(live, portApprovalId, false, '等待时间过长，此文件仍被另一项任务使用。')
          await haltForConflict(false)
          return
        }
        await grantFiles(team, live, portApprovalId, files, accepted)
        await commit(team)
      })
      const expire = () => void resume(true).catch((error) => report('teamwork-wait-failed', error))
      const waiting: WaitingWrite = {
        live,
        blockers: blockersNow,
        retry: () => resume(false),
        timer: setTimeout(expire, delay).unref(),
        shorten(ms) {
          const earlier = Date.now() + ms
          if (earlier >= deadline) return
          deadline = earlier
          clearTimeout(waiting.timer)
          waiting.timer = setTimeout(expire, ms).unref()
        },
      }
      waitingWrites.add(waiting)
      return
    }
    const provider = providerOf(team, live.round.providerId)
    const changes: GrantedChange[] = []
    for (const { file, operation, destination } of files) {
      const key = `${operation}:${file.key}`
      let prepared = await recorder.prepareWrite({
        taskId: team.teamworkId,
        path: file.relative,
        kind: operation,
        ...(destination ? { destination: destination.relative } : {}),
        providerId: live.round.providerId,
        providerName: provider?.displayName ?? live.round.providerId,
        customerAcceptedNoCopy: accepted.noCopy[key],
        customerAcceptedEdit: accepted.edits[key],
      }).catch((error: unknown) => {
        report('teamwork-backup-failed', error)
        return { ok: false, reason: 'copy-failed', customerMessage: '未能备份文件，请检查电脑剩余空间后重试。' } as const
      })
      if (prepared.ok && !prepared.hasCopy && !accepted.noCopy[key]) {
        await recorder.settleWrite(team.teamworkId, prepared.changeId).catch((error) => report('teamwork-settle-failed', error))
        prepared = { ok: false, reason: 'copy-failed', customerMessage: '未能确认文件备份，已暂停。请检查文件后重试。' }
      }
      if (prepared.ok) {
        const target = destination ?? file
        changes.push({ changeId: prepared.changeId, relative: target.relative, before: await versionBeforeWrite(team, task, target) })
        continue
      }
      for (const { changeId } of changes) await recorder.settleWrite(team.teamworkId, changeId).catch((error) => report('teamwork-settle-failed', error))
      if (prepared.reason === 'too-large' && prepared.currentVersion) {
        const single = files.length === 1 && operation === 'write'
        const { deletions, mixed } = groupFileOperations(files)
        const deleting = deletions.length > 0
        // 不备份的许可只给当前文件的这一版，工具却只能整批接受或拒绝。
        const action = operation === 'delete' ? '删除' : operation === 'move' ? '移动' : '直接修改'
        const detail = files.length > 1
          ? `「${file.relative}」太大，无法备份，${action}后无法撤销。大文件需逐个确认，跳过将取消整批操作。`
          : deleting ? '原文件太大，无法备份，删除后无法撤销。' : prepared.customerMessage
        addApproval(team, live, portApprovalId, { verdict: 'ask', kind: deleting ? 'delete' : 'write', files }, {
          kind: deleting ? 'delete' : 'oversized-file',
          title: mixed ? '删除和修改文件' : deleting ? '删除大文件' : '修改大文件',
          detail,
          fileNames: files.map((item) => item.file.relative),
          command: null,
          canUndo: false,
          choices: single ? ['edit-copy', 'allow-once', 'deny'] : ['allow-once', 'deny'],
        }, { ...accepted, noCopy: { ...accepted.noCopy, [key]: prepared.currentVersion } })
        return
      }
      if ((prepared.reason === 'edited-since' || prepared.reason === 'original-unavailable') && prepared.currentVersion) {
        const { deletions, mixed } = groupFileOperations(files)
        const kind = deletions.length > 0 ? 'delete' : 'write'
        const verb = operation === 'delete' ? '删除' : '修改'
        const missing = prepared.reason === 'original-unavailable'
        const detail = missing ? prepared.customerMessage : operation === 'delete'
          ? 'AI 改过之后，此文件又有新的改动。删除会丢失这些改动，无法撤销。' + (prepared.hasOriginalCopy ? '只能找回最初的原文件。' : '')
          : 'AI 改过之后，此文件又有新的改动。直接修改会覆盖这些改动，无法撤销。'
        addApproval(team, live, portApprovalId, { verdict: 'ask', kind, files }, {
          kind,
          title: mixed ? '删除和修改文件' : verb + (missing ? '没有原始备份的文件' : '有新改动的文件'),
          detail: mixed ? `这次会${verb}「${file.relative}」。${detail}` : detail,
          fileNames: mixed ? files.map((item) => item.file.relative) : [file.relative],
          command: null,
          canUndo: false,
          choices: files.length === 1 && operation === 'write' ? ['edit-copy', 'allow-once', 'deny'] : ['allow-once', 'deny'],
        }, { ...accepted, edits: { ...accepted.edits, [key]: prepared.currentVersion } })
        return
      }
      cancelReservation(holder, portApprovalId)
      await answerPort(live, portApprovalId, false, prepared.customerMessage)
      // 副本没留成就不许写，并把原因和办法告诉客户；别的原因让 AI 自己换个办法。
      if (prepared.reason === 'copy-failed' || prepared.reason === 'task-unavailable') await haltTask(team, task, 'backup-failed', prepared.customerMessage)
      return
    }
    live.granted.set(portApprovalId, { changes, commandRunId: null })
    if (await answerPort(live, portApprovalId, true) !== false) {
      locks.acquire(holder, wanted)
      return
    }
    // 工具已经不等这次回答了：没写，按没发生处理。
    live.granted.delete(portApprovalId)
    await settleAction(team, live, { changes, commandRunId: null })
    cancelReservation(holder, portApprovalId)
  }

  function recordDenial(task: StoredTask, notice: string, replied: boolean | null, review: boolean): void {
    const execution = task.execution ??= { changed: [], denied: [], uncertain: true }
    if (!replied) execution.uncertain = true
    const denied = review ? execution.reviewDenied ??= [] : execution.denied
    if (!denied.includes(notice) && denied.length < 8) denied.push(notice)
  }

  async function handleApproval(team: StoredTeamwork, live: LiveRound, event: Extract<AgentEvent, { type: 'approval-requested' }>): Promise<void> {
    const task = taskOf(team, live.round.taskId)
    const mayChange = task !== null && live.round.purpose !== 'review' && team.status === 'running'
    const decision = decidePermission({
      mayChange,
      mayAskToRead: task !== null && live.round.purpose === 'review' && team.status === 'running' && providerOf(team, live.round.providerId)?.readsByCommand === true,
      mode: team.permissionMode,
      folder: reopenProjectFolder(team.folder),
      consented: task ? consentedNow(team, task) : new Set(),
      action: event.action,
      incomplete: event.incomplete,
    })
    if (decision.verdict === 'deny') {
      const replied = await answerPort(live, event.approvalId, false, decision.reason)
      if (live.round.purpose === 'review' || live.round.purpose === 'extra-review') {
        live.deniedCheck = '系统未执行这一步，未能完整检查。'
        if (task) {
          recordDenial(task, live.deniedCheck, replied, true)
          await commit(team)
        }
      }
      return
    }
    if (decision.verdict === 'allow-after-copy') {
      await grantFiles(team, live, event.approvalId, decision.files, nothingAccepted)
      await commit(team)
      return
    }
    if (decision.verdict === 'ask-deny-only') {
      addApproval(team, live, event.approvalId, decision, {
        kind: 'other',
        title: '内容不完整，无法允许',
        detail: cleanLine(decision.summary, 300) || null,
        fileNames: [],
        command: event.action.kind === 'command' ? event.action.command : null,
        canUndo: false,
        choices: ['deny'],
      })
    } else if (decision.kind === 'command') {
      askAboutCommand(team, live, event.approvalId, decision, decision.command, await keepOriginals(team), false)
    } else if (decision.kind === 'other') {
      addApproval(team, live, event.approvalId, decision, { kind: 'other', title: '其他操作', detail: cleanLine(decision.summary, 300) || null, fileNames: [], command: null, canUndo: false, choices: ['allow-once', 'deny'] })
    } else {
      const names = decision.files.map(({ file }) => file.relative)
      const { mixed } = groupFileOperations(decision.files)
      addApproval(team, live, event.approvalId, decision, {
        kind: decision.kind,
        title: mixed ? '删除和修改文件' : decision.kind === 'delete' ? `删除 ${names.length} 个文件` : `修改 ${names.length} 个文件`,
        detail: '同意后会先检查文件。遇到无法撤销的改动，会停下来提醒您。',
        fileNames: names,
        command: null,
        canUndo: false,
        choices: ['allow-once', 'deny'],
      })
    }
    await commit(team)
  }

  /** 原件不动，由主进程先复制一份，告诉 AI 去改那一份。 */
  async function editCopy(team: StoredTeamwork, task: StoredTask, live: LiveRound, pending: PendingApproval, file: ResolvedFileAction['file']): Promise<void> {
    const folder = reopenProjectFolder(team.folder)
    let copy: ReturnType<typeof resolveFolderFile> | null = null
    for (let attempt = 1; attempt <= 50 && !copy; attempt += 1) {
      const candidate = resolveFolderFile(folder, buildCopyName(file.relative, attempt))
      if (!fs.existsSync(candidate.absolute) && locks.acquire(holderOf(team, task), [lockKey(team, candidate.key)], pending.portApprovalId).length === 0) copy = candidate
    }
    if (!copy) throw new Error('没有可用的副本名')
    const provider = providerOf(team, live.round.providerId)
    const prepared = await recorder.prepareWrite({ taskId: team.teamworkId, path: copy.relative, kind: 'write', providerId: live.round.providerId, providerName: provider?.displayName ?? live.round.providerId })
    if (!prepared.ok) throw new Error(prepared.customerMessage)
    try {
      await copyBoundedFileExclusive(file.absolute, copy.absolute, maximumLargeCopyBytes, '文件')
    } finally {
      await recorder.settleWrite(team.teamworkId, prepared.changeId)
    }
    versionsOf(task).set(copy.key, null)
    noteChange(task, copy.relative)
    task.consented = [...task.consented, copy.key]
    locks.acquire(holderOf(team, task), [lockKey(team, copy.key)])
    cancelReservation(holderOf(team, task), pending.portApprovalId)
    addEntry(team, { kind: 'notice', icon: 'copied', text: `已复制「${file.relative}」，将修改「${copy.relative}」` })
    await answerPort(live, pending.portApprovalId, false, `客户要求不改原文件。已经复制了一份，请改这一份：${copy.relative}`)
  }

  async function applyApproval(team: StoredTeamwork, pending: PendingApproval, choice: TeamworkApprovalChoice): Promise<void> {
    const { live, decision, portApprovalId } = pending
    const task = taskOf(team, live.round.taskId)
    if (!task) return
    const files = decision.verdict === 'ask' && (decision.kind === 'write' || decision.kind === 'delete') ? decision.files : []
    const names = files.map(({ file }) => file.relative)
    if (choice === 'deny') {
      cancelReservation(holderOf(team, task), portApprovalId)
      const replied = await answerPort(live, portApprovalId, false, '客户没有同意这次操作。')
      const { deletions, edits, mixed } = groupFileOperations(files)
      const notice = mixed
        ? describeDenial({ ...pending.view, kind: 'delete', fileNames: deletions }) + describeDenial({ ...pending.view, kind: 'write', fileNames: edits })
        : describeDenial(pending.view)
      recordDenial(task, notice, replied, live.round.purpose === 'review')
      if (live.round.purpose === 'review') live.deniedCheck = '有检查命令未获同意，未能完整检查。'
      if (deletions.length > 0) addEntry(team, { kind: 'notice', icon: 'kept', text: `已保留 ${names.length} 个文件` })
      if (pending.view.kind === 'oversized-file') addEntry(team, { kind: 'notice', icon: 'skipped', text: `已跳过「${names.join('、')}」` })
      return
    }
    if (choice === 'edit-copy') {
      try {
        await editCopy(team, task, live, pending, files[0].file)
      } catch (error) {
        report('teamwork-copy-failed', error)
        cancelReservation(holderOf(team, task), portApprovalId)
        await answerPort(live, portApprovalId, false, '没能复制这个文件，先不要改它。')
        await haltTask(team, task, 'backup-failed', '文件未能复制，请检查电脑剩余空间后继续。')
      }
      return
    }
    if (files.length > 0) {
      await grantFiles(team, live, portApprovalId, files, pending.accepted)
      return
    }
    if (pending.originals && pending.view.command !== null) {
      // 客户可能过了很久才点。那时留的原样已经不够用，就不能照着旧卡片的话去跑。
      const originals = await keepOriginals(team)
      if (losesOriginals(pending.originals, originals)) {
        askAboutCommand(team, live, portApprovalId, decision, pending.view.command, originals, true)
        return
      }
    }
    // 说不清会不会改文件的操作，跟命令一样前后各看一遍文件夹。
    const { providerId } = live.round
    const commandRunId = await recorder.beginCommand(team.teamworkId, { providerId, providerName: providerOf(team, providerId)?.displayName ?? providerId })
    live.granted.set(portApprovalId, { changes: [], commandRunId })
    const allow = !live.stopRequested
    if (await answerPort(live, portApprovalId, allow) === false || !allow) {
      live.granted.delete(portApprovalId)
      await settleAction(team, live, { changes: [], commandRunId })
    }
  }

  // ---- 三家传回来的事 ----

  /** 叫停没有人答的，工具关没关掉以这一轮最后来的这一声为准。 */
  function noteEnding(event: Extract<AgentEvent, { type: 'round-completed' | 'round-failed' }>): void {
    const { sessionId, roundId, toolClosed } = event
    for (const live of [lives.get(sessionId), stopping.get(sessionId)]) {
      if (live?.round.roundId !== roundId) continue
      live.toolClosed = toolClosed
      // 工具没关掉时，「还没看到转发」不能排除它随后发出请求。
      if (live.round.purpose === 'plan' && event.type === 'round-failed' && toolClosed && event.requestSent === false) live.round.requestSent = false
    }
    const entry = unclosed.get(sessionId)
    if (entry?.roundId !== roundId) return
    void enqueue(entry.teamworkId, async () => {
      if (unclosed.get(sessionId) !== entry) return
      if (toolClosed) forgetUnclosed(sessionId)
      else await tellUnclosed(entry)
    }).catch((error) => report('teamwork-close-check-failed', error))
  }

  function receive(event: AgentEvent): void {
    if (event.type === 'round-completed' || event.type === 'round-failed') noteEnding(event)
    const live = lives.get(event.sessionId)
    if (!live || live.round.roundId !== event.roundId) {
      // 已经停掉的一轮还来要权限：一律拒绝，不留着让它等。
      const owned = sessions.get(event.sessionId)
      if (event.type === 'approval-requested' && owned) void agents.respondApproval({ lease: owned.lease, sessionId: event.sessionId, approvalId: event.approvalId, allow: false }).catch(() => undefined)
      return
    }
    const team = teams.get(live.teamworkId)
    if (!team) return
    if (event.type === 'text') {
      live.resultStream?.append(event.messageId ?? event.roundId, event.delta, event.afterTool)
      live.text = (live.text + event.delta).slice(-maximumLiveText)
      // 检查不像执行那样能接着写。收到过回复就能确认已经发出，只留这个事实，不保存半截检查内容。
      if (live.round.purpose === 'review') {
        if (event.delta) live.round.requestSent = true
        return
      }
      const task = taskOf(team, live.round.taskId)
      if (!task) return
      const step = Math.max(0, ...[...live.text.matchAll(stepMarkPattern)].map((match) => Number(match[1]) - 1))
      if (step <= task.stepsDone || step >= task.plan.steps.length) return
      task.stepsDone = step
      void enqueue(team.teamworkId, () => commit(team)).catch((error) => report('teamwork-step-failed', error))
      return
    }
    void enqueue(team.teamworkId, async () => {
      if (lives.get(event.sessionId) !== live) {
        if (event.type === 'approval-requested') await answerPort(live, event.approvalId, false)
        return
      }
      if (event.type === 'approval-requested') await handleApproval(team, live, event)
      else if (event.type === 'question-requested') {
        const task = taskOf(team, live.round.taskId)
        if (!task || live.round.purpose === 'review') {
          await agents.respondQuestion({ lease: live.lease, sessionId: live.sessionId, questionId: event.questionId, answers: {}, freeTextAnswers: {}, skipped: true })
          return
        }
        const questionId = randomUUID()
        questions.set(questionId, { live, portQuestionId: event.questionId, view: { questionId, taskId: task.plan.taskId, providerId: live.round.providerId, questions: event.questions } })
        if (task.status !== 'awaiting-approval') task.status = 'awaiting-answer'
        await commit(team)
      } else if (event.type === 'action-finished') {
        const action = live.granted.get(event.approvalId)
        if (!action) return
        live.granted.delete(event.approvalId)
        await settleAction(team, live, action)
        await commit(team)
      } else if (event.type === 'round-completed' && (event.toolClosed || !mayWrite(live))) await finishRound(team, live, event.text)
      else {
        if (!event.toolClosed && mayWrite(live)) noteUnclosed(team, live, true)
        await retire(team, live)
        const task = taskOf(team, live.round.taskId)
        // 答应过改文件、跑命令的，不管工具怎么说都算做过事。
        const acted = task !== null && live.round.purpose !== 'review' && task.changed.length > 0
        // 说做完了，可是工具没关掉：它还可能在改文件，不能接着检查或者交给下一项。
        const failure = event.type === 'round-completed' ? 'tool-exited' : event.failure
        await failRound(team, live.round, failure, {
          hasProgress: event.type === 'round-completed' || event.hasProgress || acted, unconfirmed: false,
          requestMayHaveGone: event.type === 'round-completed' || event.requestSent !== false,
        })
      }
    }).catch(async (error: unknown) => {
      // 写盘失败已在快照里提示。别替客户拒绝仍有效的审批，也别停掉其余在跑的任务。
      if (error instanceof StorageError) return
      report('teamwork-event-failed', error)
      if (event.type === 'approval-requested') await answerPort(live, event.approvalId, false)
      await enqueue(team.teamworkId, () => stopTeam(team)).catch(() => undefined)
    })
  }

  const unsubscribe = agents.subscribe(receive)

  /** 能改文件的那几轮。只看不改的，工具没关掉也碰不到文件。 */
  function mayWrite(live: LiveRound): boolean {
    return live.round.taskId !== null && live.round.purpose !== 'review'
  }

  // ---- 停 ----

  /**
   * A tool that was told to stop but never confirmed it may still be writing. Its files stay
   * reserved until it is known to be gone, or until the customer has looked and says go on.
   */
  function noteUnclosed(team: StoredTeamwork, live: LiveRound, told: boolean): void {
    if (told) addEntry(team, { kind: 'notice', icon: 'kept', text: unclosedNotice })
    const task = taskOf(team, live.round.taskId)
    if (!task || !mayWrite(live)) return
    forgetUnclosed(live.sessionId)
    const entry: UnclosedTool = { holder: holderOf(team, task), teamworkId: team.teamworkId, roundId: live.round.roundId, lease: live.lease, told, timer: null }
    unclosed.set(live.sessionId, entry)
    recorder.setMayStillWrite(team.teamworkId, true)
    scheduleCloseCheck(live.sessionId, entry, 0)
  }

  async function tellUnclosed(entry: UnclosedTool): Promise<void> {
    const team = teams.get(entry.teamworkId)
    if (entry.told || !team) return
    entry.told = true
    addEntry(team, { kind: 'notice', icon: 'kept', text: unclosedNotice })
    await commit(team)
  }

  /** 以后再也问不到了：还没弄清楚的，照实说。 */
  async function tellAllUnclosed(): Promise<void> {
    await Promise.all([...unclosed.values()].filter(({ told }) => !told)
      .map((entry) => enqueue(entry.teamworkId, () => tellUnclosed(entry)).catch((error) => report('teamwork-close-check-failed', error))))
  }

  function scheduleCloseCheck(sessionId: string, entry: UnclosedTool, attempt: number): void {
    const delays = options.closeCheckDelaysMs ?? closeCheckDelaysMs
    if (entry.timer) clearTimeout(entry.timer)
    entry.timer = setTimeout(() => {
      // 跟这一组的发送排同一条队：同一个对话正在跑新的一轮时，不能把它停掉。
      void enqueue(entry.teamworkId, async () => {
        // 准备退出时对话那边一律不答，问了等于没问。撤回以后 resume 会从头再问。
        if (unclosed.get(sessionId) !== entry || suspended) return
        // 重新登录过的，要用现在这次登录去问，旧的会被拒绝。
        const current = options.getLease()
        const lease = current && ownerKey(current) === ownerKey(entry.lease) ? current : entry.lease
        const busy = lives.has(sessionId)
        const result = busy ? null : await withTimeout(agents.stop({ lease, sessionId }), stopTimeoutMs)
        if (unclosed.get(sessionId) !== entry) return
        if (result?.toolClosed) return forgetUnclosed(sessionId)
        scheduleCloseCheck(sessionId, entry, attempt + 1)
        // 问到一半又准备退出的，这次没答不算数。
        if (!busy && !suspended) await tellUnclosed(entry)
      }).catch((error) => report('teamwork-close-check-failed', error))
    }, delays[Math.min(attempt, delays.length - 1)])
    entry.timer.unref()
  }

  function forgetUnclosed(sessionId: string): void {
    const entry = unclosed.get(sessionId)
    if (!entry) return
    if (entry.timer) clearTimeout(entry.timer)
    unclosed.delete(sessionId)
    if (![...unclosed.values()].some(({ teamworkId }) => teamworkId === entry.teamworkId)) recorder.setMayStillWrite(entry.teamworkId, false)
    if (!leftovers.has(entry.holder)) return
    releaseHolder(entry.holder)
    retryWaitingWrites()
  }

  function releaseHolder(holder: string): void {
    if ([...unclosed.values()].some((entry) => entry.holder === holder) && locks.filesOf(holder).length > 0) {
      locks.stopWaiting(holder)
      leftovers.add(holder)
      return
    }
    leftovers.delete(holder)
    locks.release(holder)
  }

  function releaseTaskFiles(team: StoredTeamwork, task: StoredTask): void {
    releaseHolder(holderOf(team, task))
    retryWaitingWrites()
  }

  /** 客户看过文件、点了继续：不再等那个确认不了的工具。 */
  function giveUpLeftovers(holder: string): void {
    for (const blocker of blockedByLeftovers.get(holder) ?? []) {
      if (!leftovers.has(blocker)) continue
      for (const [sessionId, entry] of [...unclosed]) if (entry.holder === blocker) forgetUnclosed(sessionId)
    }
    blockedByLeftovers.delete(holder)
  }

  function releaseLocks(team: StoredTeamwork): void {
    for (const task of team.tasks) releaseHolder(holderOf(team, task))
    retryWaitingWrites()
  }

  /** 都做完以后客户又问了一句：只停这一句，做完的不动，客户另外要的检查也不停。 */
  async function stopReply(team: StoredTeamwork): Promise<void> {
    for (const round of team.rounds) if (round.purpose === 'message' && round.state === 'prepared') round.state = 'stopped'
    for (const live of liveRoundsOf(team)) if (live.round.purpose === 'message') await stopLive(team, live)
    addEntry(team, { kind: 'notice', icon: 'kept', text: '已停止回复。' })
    await commit(team, 'stop')
  }

  async function stopTeam(team: StoredTeamwork, reason: StopReason = 'stopped-by-customer'): Promise<void> {
    const unsentReviews = team.rounds.filter(({ state, purpose }) => state === 'prepared' && purpose === 'extra-review')
    cancelPrepared(team)
    for (const round of unsentReviews) await recordExtraReview(team, round, 'failed', '检查已停止。').catch((error) => report('teamwork-review-stop-failed', error))
    const running = liveRoundsOf(team)
    // 同时停，不等前一个停好才停下一个。先从表里拿掉，停的过程中再来的请求都不认。
    for (const live of running) {
      lives.delete(live.sessionId)
      live.round.state = 'stopped'
    }
    await Promise.all(running.map((live) => stopSession(team, live)))
    for (const live of running) {
      await retire(team, live)
      if (live.round.purpose === 'extra-review') await recordExtraReview(team, live.round, 'failed', '检查已停止。').catch((error) => report('teamwork-review-stop-failed', error))
    }
    for (const task of activeTasks(team)) {
      if (finishedStatuses.has(task.status) || task.status === 'waiting' || task.status === 'needs-decision' || task.status === 'interrupted') continue
      const sent = running.some(({ round }) => round.taskId === task.plan.taskId)
      if (task.phase === 'work' && sent) task.next = 'continue'
      endRunningReview(task)
      task.status = 'stopped'
      task.interruption = null
    }
    releaseLocks(team)
    closeSessions(team)
    if (team.status === 'planning') {
      team.status = 'plan-failed'
      team.planProblem = '已停止生成任务清单。'
    } else if (team.status === 'running' || team.status === 'summarizing') {
      team.status = 'stopped'
      await finishRecord(team, 'interrupted', reason)
    }
    await commit(team, 'stop')
  }

  /** 从停下来的地方接着做。 */
  async function continueTask(team: StoredTeamwork, task: StoredTask, whenLost: LaunchInput['whenLost']): Promise<void> {
    if (task.phase === 'review') await startReview(team, task)
    else if (isReady(team, task)) await startWork(team, task, whenLost)
    else {
      // 前一项还没做完：回到等待，轮到它时再派。
      task.status = 'waiting'
      task.interruption = null
      task.decision = null
      await commit(team)
    }
  }

  function allowMore(team: StoredTeamwork): void {
    team.allowance = Math.max(0, team.allowance) + automaticRoundsPerTask + 1
  }

  // ---- 给界面用的一头 ----

  async function withTeam(teamworkId: unknown, work: (team: StoredTeamwork, lease: UiAccountLease) => Promise<Refusal | void>, whilePending?: 'reply' | 'stop' | 'retry'): Promise<UiResult<TeamworkSnapshot, TeamworkErrorCode>> {
    const lease = options.getLease()
    if (!lease) return refuse('UNAUTHENTICATED', '请先登录。', { actionHint: 'sign-in' })
    if (!isIdentifier(teamworkId)) return refuse('INVALID_INPUT', '操作未完成，请重试。')
    try {
      await loadOwner(lease)
      const team = teams.get(teamworkId)
      if (!team || ownerKey(team.owner) !== ownerKey(lease)) return refuse('TEAMWORK_NOT_FOUND', '没有找到这组任务。')
      if (whilePending === 'stop' && isCurrent(lease)) for (const live of liveRoundsOf(team)) live.stopRequested = true
      return await enqueue(teamworkId, async () => {
        if (!isCurrent(lease) || teams.get(teamworkId) !== team) return refuse('ACCOUNT_SWITCHED', '账号已切换，请重新打开。')
        if (suspended) return notNow()
        if (!whilePending && pendingSaves.has(teamworkId)) return refuse('STORAGE_FAILED', '分工记录未能保存，请先重新保存。')
        leases.set(teamworkId, lease)
        const refusal = await work(team, lease)
        return refusal ?? { ok: true, data: snapshotOf(team) }
      })
    } catch (error) {
      if (!(error instanceof StorageError)) report('teamwork-operation-failed', error)
      return refuse('STORAGE_FAILED', '记录未能保存，操作没有继续。请检查电脑剩余空间后重试。', { retryable: true, actionHint: 'retry' })
    }
  }

  function stale(): Refusal {
    return refuse('STALE_REVISION', '任务清单已更新，请查看后重试。', { retryable: true })
  }

  function notNow(): Refusal {
    return refuse('ACTION_NOT_ALLOWED', '当前状态不能进行此操作。')
  }

  /** 列清单时不许运行命令，有的工具离了命令看不到文件夹，所以由主进程先列两层名字给它。 */
  async function listFolder(team: StoredTeamwork): Promise<string> {
    const names: string[] = []
    async function visit(relative: string, depth: number): Promise<void> {
      const entries = await readDirectoryEntries(path.join(team.folder.real, relative), 2_000, '文件夹')
      for (const entry of [...entries].sort((left, right) => left.name.localeCompare(right.name))) {
        if (names.length >= maximumListedFiles) return
        const location = relative ? `${relative}/${entry.name}` : entry.name
        if (isHiddenPath(location) || entry.name === 'node_modules') continue
        if (entry.isDirectory()) {
          names.push(`${location}/`)
          if (depth < 2) await visit(location, depth + 1).catch(() => undefined)
        } else if (entry.isFile()) names.push(location)
      }
    }
    try {
      await visit('', 1)
    } catch {
      return ''
    }
    return [...names, ...names.length >= maximumListedFiles ? ['（后面还有，没有列完）'] : []].join('\n')
  }

  async function launchPlan(team: StoredTeamwork, onRefused?: () => void): Promise<void> {
    const { status, planProblem } = team
    team.status = 'planning'
    team.planProblem = null
    team.hold = null
    allowMore(team)
    const contents = await listFolder(team)
    await launch(team, {
      purpose: 'plan',
      task: null,
      providerId: team.coordinatorProviderId,
      sessionId: team.coordinatorSessionId,
      whenLost: 'use-new',
      buildText: (blockId, fresh) => buildPlanPrompt(team, blockId, fresh, contents),
    }, () => {
      team.status = status
      team.planProblem = planProblem
      onRefused?.()
    })
  }

  const domain: TeamworkDomainService = {
    create(input) {
      const lease = options.getLease()
      if (!lease) return Promise.resolve(refuse('UNAUTHENTICATED', '请先登录。', { actionHint: 'sign-in' }))
      const text = readCustomerText(input.text)
      if (!text || !isIdentifier(input.clientRequestId) || !isIdentifier(input.conversationId) || (input.projectId !== null && !isIdentifier(input.projectId)) || !isIdentifier(input.coordinatorProviderId) || !isPermissionMode(input.permissionMode)) {
        return Promise.resolve(refuse('INVALID_INPUT', '操作未完成，请重试。'))
      }
      if (suspended) return Promise.resolve(notNow())
      const key = ownerKey(lease)
      const request = creationKey(input, input.clientRequestId, text)
      const pending = creating.get(key)
      if (pending) {
        if (pending.request === request) return pending.work
        return Promise.resolve(refuse('ACTION_NOT_ALLOWED', '正在创建分工，请稍后再试。', { retryable: true }))
      }
      const work = (async (): Promise<UiResult<TeamworkSnapshot, TeamworkErrorCode>> => {
        try {
          await loadOwner(lease)
          const existing = [...teams.values()].find((team) => ownerKey(team.owner) === ownerKey(lease) && team.conversationId === input.conversationId)
          if (existing) {
            // 后面的编号是追问，不能用来认领第一次新建的结果。
            if (creationKey(existing, existing.requestIds[0], existing.request, existing.initialCoordinator) !== request) return notNow()
            return { ok: true, data: snapshotOf(existing) }
          }
          const project = await options.resolveProject(input.projectId)
          if (!project) return refuse('PROJECT_NOT_FOUND', '没有找到所选文件夹，请重新选择。')
          let folder
          try {
            folder = openProjectFolder(project.folder)
          } catch {
            return refuse('PROJECT_NOT_FOUND', '无法打开所选文件夹，请重新选择。')
          }
          const team: StoredTeamwork = {
            schemaVersion: 1,
            teamworkId: randomUUID(),
            conversationId: input.conversationId,
            projectId: input.projectId ?? defaultProjectId,
            owner: { siteId: lease.siteId, userId: lease.userId },
            folder,
            folderName: project.displayName,
            permissionMode: input.permissionMode,
            coordinatorProviderId: input.coordinatorProviderId,
            ...(input.modelId ? { modelId: input.modelId } : {}),
            ...(input.reasoningEffort ? { reasoningEffort: input.reasoningEffort } : {}),
            request: text,
            title: cleanLine(text, 24),
            revision: 0,
            status: 'planning',
            planProblem: null,
            reviewEnabled: true,
            hold: null,
            coordinatorSessionId: null,
            providers: [],
            tasks: [],
            rounds: [],
            allowance: 0,
            requestIds: [input.clientRequestId],
            entries: [],
            summary: [],
            primaryTaskId: null,
            updatedAt: now().toISOString(),
          }
          await refreshProviders(team)
          if (!providerOf(team, team.coordinatorProviderId)?.available) return refuse('PROVIDER_UNAVAILABLE', '所选 AI 暂不可用，请更换。')
          if (!isCurrent(lease)) return refuse('ACCOUNT_SWITCHED', '账号已切换，请重新打开。')
          // 前面等的时候开始准备退出的：这一组还不在表里，停全部停不到它。
          if (suspended) return notNow()
          teams.set(team.teamworkId, team)
          leases.set(team.teamworkId, lease)
          try {
            await enqueue(team.teamworkId, () => launchPlan(team))
          } catch (error) {
            teams.delete(team.teamworkId)
            waits.delete(team.teamworkId)
            pendingSaves.delete(team.teamworkId)
            throw error
          }
          return { ok: true, data: snapshotOf(team) }
        } catch (error) {
          if (!(error instanceof StorageError)) report('teamwork-create-failed', error)
          return refuse('STORAGE_FAILED', '记录未能保存，没有开始。请检查电脑剩余空间后重试。', { retryable: true, actionHint: 'retry' })
        }
      })().finally(() => creating.delete(key))
      creating.set(key, { request, work })
      return work
    },

    async list() {
      const lease = options.getLease()
      if (!lease) return refuse('UNAUTHENTICATED', '请先登录。', { actionHint: 'sign-in' })
      try {
        await loadOwner(lease)
      } catch (error) {
        report('teamwork-load-failed', error)
        return refuse('STORAGE_FAILED', '记录未能读取，请重试。', { retryable: true, actionHint: 'retry' })
      }
      const items = [...teams.values()].filter(({ owner }) => ownerKey(owner) === ownerKey(lease))
        .map((team) => {
          const { teamworkId, conversationId, title, coordinatorProviderId, folderName, updatedAt } = team
          return {
            teamworkId, conversationId, title, coordinatorProviderId, folderName, updatedAt, ...resolveWaiting(team),
            rejectedCoordinatorIds: rejectedCoordinatorIds(team),
            ...(failedPlan(team)?.coordinatorRejected ? { coordinatorRejected: true } : {}),
          }
        })
      return { ok: true, data: items.sort((left, right) => right.updatedAt.localeCompare(left.updatedAt)) }
    },

    async getByConversation(input) {
      const lease = options.getLease()
      if (!lease) return refuse('UNAUTHENTICATED', '请先登录。', { actionHint: 'sign-in' })
      try {
        await loadOwner(lease)
      } catch (error) {
        report('teamwork-load-failed', error)
        return refuse('STORAGE_FAILED', '记录未能读取，请重试。', { retryable: true, actionHint: 'retry' })
      }
      const team = [...teams.values()].find((item) => ownerKey(item.owner) === ownerKey(lease) && item.conversationId === input.conversationId)
      if (team?.status === 'plan-failed') {
        // 只更新这次读出的选项，不把旧名单写回正在改变的分工，也不让查看操作改变清单版本。
        const revision = team.revision
        const providers = await agents.listProviders().catch(() => [])
        if (!isCurrent(lease) || teams.get(team.teamworkId) !== team) return refuse('ACCOUNT_SWITCHED', '账号已切换，请重新打开。')
        if (team.revision === revision && team.status === 'plan-failed') return { ok: true, data: snapshotOf({ ...team, providers }) }
      }
      return { ok: true, data: team ? snapshotOf(team) : null }
    },

    async getResultPicture({ teamworkId, revision }) {
      const lease = options.getLease()
      if (!lease) return refuse('UNAUTHENTICATED', '请先登录。', { actionHint: 'sign-in' })
      const changedAccount = refuse('ACCOUNT_SWITCHED', '账号已切换，请重新打开。')
      const unavailable = { ok: true, data: null } as const
      const { drawResult, readChanges } = options
      if (!readChanges || suspended) return unavailable
      const controller = new AbortController()
      const { signal } = controller
      try {
        await loadOwner(lease)
        if (!isCurrent(lease)) return changedAccount
        const team = teams.get(teamworkId)
        if (!team || ownerKey(team.owner) !== ownerKey(lease)) return refuse('TEAMWORK_NOT_FOUND', '没有找到这组任务。')
        if (team.revision !== revision) return stale()
        if (team.status !== 'completed' || suspended) return unavailable
        const primary = taskOf(team, primaryTaskId(team))
        if (!primary || primary.status !== 'completed') return unavailable
        const artifact = findArtifact(primary)
        if (!artifact?.exists || (artifact.kind !== 'web-page' && artifact.kind !== 'document')) return unavailable
        const changed = activeTasks(team).filter((task) => task.status === 'completed').flatMap((task) => task.changed)
        // 界面只看当前结果，不把上一次打开的预览缓存给下一次登录或撤销后的版本。
        drawing?.abort()
        drawing = controller
        const current = () => !signal.aborted && !suspended && isCurrent(lease) && teams.get(teamworkId) === team && team.revision === revision
        const project = await options.resolveProject(team.projectId === defaultProjectId ? null : team.projectId)
        if (!current() || !project) return unavailable
        const folder = openProjectFolder(project.folder)
        if (fileKey(folder.real) !== fileKey(team.folder.real)) return unavailable
        const record = await readChanges({ taskId: teamworkId })
        if (!current() || !record.ok) return unavailable
        const data = record.data
        if (data.taskId !== teamworkId || data.taskStatus !== 'completed' || data.conversationId !== team.conversationId
          || data.projectId !== team.projectId || ownerKey(data.owner) !== ownerKey(lease)) return unavailable
        const files = new Set(data.files.filter((file) => file.rollbackStatus !== 'rolled-back' && file.operation !== 'deleted'
          && !file.modifiedByCustomerAfterTask && !file.subsequentAiEdits.length && file.cannotRollbackCode !== 'already-rolled-back'
          && file.cannotRollbackCode !== 'task-still-running').map((file) => file.relativeLocation))
        const available = changed.filter((file) => files.has(file))
        if (artifact.kind === 'document') {
          const text = await buildTextResultPreview(folder, available, signal, artifact.location)
          if (!isCurrent(lease)) return changedAccount
          return current() && text ? { ok: true, data: text } : unavailable
        }
        if (!drawResult) return unavailable
        const request = await buildResultPreview(folder, available, signal, artifact.location)
        if (!current() || !request) return unavailable
        const { bytes, mimeType, width, height } = await drawResult(request)
        if (!isCurrent(lease)) return changedAccount
        if (!current() || !request.isComplete()) return unavailable
        return { ok: true, data: { url: `data:${mimeType};base64,${bytes.toString('base64')}`, width, height } }
      } catch {
        // 预览失败只给打开文件夹的入口，不把文件内容或本地位置带入错误信息。
        return isCurrent(lease) ? unavailable : changedAccount
      } finally {
        if (drawing === controller) drawing = undefined
      }
    },

    async showInFolder(input) {
      const lease = options.getLease()
      if (!lease) return refuse('UNAUTHENTICATED', '请先登录。', { actionHint: 'sign-in' })
      const missing = refuse('FILE_NOT_FOUND', input.location === null ? '没有找到此文件夹' : '没有找到此文件，可能已被移动或删除。')
      try {
        await loadOwner(lease)
        const team = teams.get(input.teamworkId)
        if (!team || ownerKey(team.owner) !== ownerKey(lease)) return refuse('TEAMWORK_NOT_FOUND', '没有找到这组任务。')
        const folder = reopenProjectFolder(team.folder)
        const file = input.location === null ? null : resolveFolderFile(folder, input.location).absolute
        if (file !== null && !fs.existsSync(file)) return missing
        await options.showInFolder?.(folder.real, file)
        return { ok: true, data: null }
      } catch (error) {
        report('teamwork-show-failed', error)
        return missing
      }
    },

    regeneratePlan: (input) => withTeam(input.teamworkId, async (team, lease) => {
      if (team.status !== 'plan-failed') return notNow()
      if (team.revision !== input.revision) return stale()
      const chosen = input.coordinatorProviderId ?? team.coordinatorProviderId
      // 重新核对可用性。名单一时读不到时不覆盖原来的选择，客户稍后仍能重试。
      const providers = await agents.listProviders().catch(() => [])
      if (!isCurrent(lease)) return refuse('ACCOUNT_SWITCHED', '账号已切换，请重新打开。')
      if (suspended) return notNow()
      if (!providers.some(({ providerId, available }) => providerId === chosen && available)) return refuse('PROVIDER_UNAVAILABLE', '所选 AI 暂不可用，请更换。')
      team.providers = providers.map((provider) => ({ ...provider }))
      if (chosen !== team.coordinatorProviderId) {
        // 对话编号、模型和思考强度都属于原来那一家。换人只带客户的要求和项目。
        if (team.coordinatorSessionId && sessions.get(team.coordinatorSessionId)?.teamworkId === team.teamworkId) closeSession(team.coordinatorSessionId, lease)
        team.coordinatorSessionId = null
        const { coordinatorProviderId, modelId, reasoningEffort } = team
        team.initialCoordinator ??= { coordinatorProviderId, modelId, reasoningEffort }
        team.coordinatorProviderId = chosen
        delete team.modelId
        delete team.reasoningEffort
      }
      await launchPlan(team)
    }),

    changePlan: (input) => withTeam(input.teamworkId, async (team) => {
      if (team.status !== 'awaiting-start') return notNow()
      if (team.revision !== input.revision) return stale()
      const known = new Set(team.tasks.map(({ plan }) => plan.taskId))
      const removed = input.removeTaskIds ?? []
      const restored = input.restoreTaskIds ?? []
      const chosen = Object.entries(input.providerByTaskId ?? {})
      if ([...removed, ...restored, ...chosen.map(([taskId]) => taskId)].some((taskId) => !known.has(taskId))) return refuse('TASK_NOT_FOUND', '没有找到这项任务。')
      for (const [, providerId] of chosen) {
        const provider = providerOf(team, providerId)
        if (!provider || !canWork(provider)) return refuse('PROVIDER_UNAVAILABLE', '所选 AI 暂不可用，请更换。')
      }
      for (const task of team.tasks) {
        const { taskId } = task.plan
        if (removed.includes(taskId)) task.removed = true
        if (restored.includes(taskId)) task.removed = false
        const providerId = chosen.find(([id]) => id === taskId)?.[1]
        if (providerId) task.providerId = providerId
      }
      if (input.reviewEnabled !== undefined) team.reviewEnabled = input.reviewEnabled === true
      arrange(team)
      await commit(team)
    }),

    start: (input) => withTeam(input.teamworkId, async (team) => {
      if (team.status !== 'awaiting-start') return notNow()
      if (team.revision !== input.revision) return stale()
      await refreshProviders(team)
      const blocked = findStartBlock(team)
      if (blocked) {
        await commit(team)
        return refuse('PROVIDER_UNAVAILABLE', blocked)
      }
      if (refreshPlannedFiles(team)) {
        // 看清单的时候说是新建，现在已经有了（或者反过来）：客户同意的不是这一份。
        await commit(team)
        return stale()
      }
      const tasks = activeTasks(team)
      const reviewers = tasks.map(({ reviewerProviderId }) => reviewerProviderId)
      arrange(team)
      if (tasks.some(({ reviewerProviderId }, index) => reviewerProviderId !== reviewers[index])) {
        // 负责检查的那一家刚好不能用，换了一家：跟客户看到的不一样，请客户再看一眼。
        await commit(team)
        return stale()
      }
      await beginRecord(team)
      for (const task of tasks) task.consented = task.plan.writes.map(({ key }) => key)
      team.status = 'running'
      team.hold = null
      team.allowance = tasks.length * automaticRoundsPerTask + 1
      await pump(team)
    }),

    sendMessage: (input) => withTeam(input.teamworkId, async (team) => {
      const text = readCustomerText(input.text)
      if (!text || !isIdentifier(input.clientRequestId)) return refuse('INVALID_INPUT', '操作未完成，请重试。')
      if (team.requestIds.includes(input.clientRequestId)) return
      if (team.status === 'stopped') return refuse('ACTION_NOT_ALLOWED', '任务已停止，请先继续任务。')
      if (team.status === 'planning' || team.status === 'summarizing') return refuse('ACTION_NOT_ALLOWED', '主 AI 正在处理，请稍后发送。')
      if (isCoordinatorBusy(team)) return refuse('ACTION_NOT_ALLOWED', '主 AI 正在处理上一条消息，请稍后发送。')
      const { hold, allowance } = team
      const restoreDraft = () => {
        team.requestIds.pop()
        team.entries.pop()
        team.hold = hold
        team.allowance = allowance
      }
      team.requestIds.push(input.clientRequestId)
      addEntry(team, { kind: 'customer-message', text })
      if (team.status === 'awaiting-start' || team.status === 'plan-failed') {
        await launchPlan(team, restoreDraft)
        return
      }
      allowMore(team)
      // 挡着这一句的先放开：客户又发一次，就是要重新试。确实还不行，会再停下来说明原因。
      // 都做完了的也放开，没有别的任务在等它。结果不明的不会记成断网或余额不足，不走这里。
      if (team.status === 'completed' || isHeld(team, team.coordinatorProviderId)) team.hold = null
      await launch(team, {
        purpose: 'message',
        task: null,
        providerId: team.coordinatorProviderId,
        sessionId: team.coordinatorSessionId,
        whenLost: 'use-new',
        buildText: (blockId) => buildMessagePrompt(team, text, blockId),
      }, restoreDraft)
    }),

    respondApproval: (input) => withTeam(input.teamworkId, async (team) => {
      const pending = approvals.get(input.approvalId)
      if (!pending || pending.live.teamworkId !== team.teamworkId || lives.get(pending.live.sessionId) !== pending.live) return refuse('REQUEST_EXPIRED', '此操作已处理或已过期。')
      if (!pending.view.choices.includes(input.choice)) return notNow()
      approvals.delete(input.approvalId)
      await applyApproval(team, pending, input.choice)
      leaveWaiting(team, pending.live)
      await commit(team, 'reply')
    }, 'reply'),

    respondQuestion: (input) => withTeam(input.teamworkId, async (team) => {
      const pending = questions.get(input.questionId)
      if (!pending || pending.live.teamworkId !== team.teamworkId || lives.get(pending.live.sessionId) !== pending.live) return refuse('REQUEST_EXPIRED', '此问题已处理或已过期。')
      const { view, live } = pending
      const answers = input.answers ?? {}
      const freeText = input.freeTextAnswers ?? {}
      const answered = (id: string): boolean => (answers[id]?.length ?? 0) > 0 || Boolean(freeText[id]?.trim())
      if (view.questions.some(({ id, required }) => required && !answered(id))) return refuse('INVALID_INPUT', '请先回答必答的问题。')
      const skipped = input.skipped === true || !view.questions.some(({ id }) => answered(id))
      const accepted = await agents.respondQuestion({ lease: live.lease, sessionId: live.sessionId, questionId: pending.portQuestionId, answers: skipped ? {} : answers, freeTextAnswers: skipped ? {} : freeText, skipped })
      questions.delete(input.questionId)
      if (!accepted) {
        leaveWaiting(team, live)
        await commit(team, 'reply')
        return refuse('REQUEST_EXPIRED', '此问题已处理或已过期。')
      }
      addEntry(team, {
        kind: 'question-answered',
        taskId: view.taskId,
        skipped,
        questions: view.questions,
        // 密码这类答案只交给工具，不写进记录，也不再显示。
        answerLabels: view.questions.map(({ id, secretInput }) => skipped || !answered(id) ? '' : secretInput ? '已填写' : [...answers[id] ?? [], ...freeText[id]?.trim() ? [freeText[id].trim()] : []].join('、')),
      })
      leaveWaiting(team, live)
      await commit(team, 'reply')
    }, 'reply'),

    actOnTask: (input) => withTeam(input.teamworkId, async (team) => {
      const task = taskOf(team, input.taskId)
      if (!task) return refuse('TASK_NOT_FOUND', '没有找到这项任务。')
      if (team.status !== 'running') return team.status === 'stopped' ? refuse('ACTION_NOT_ALLOWED', '任务已停止，请先继续任务。') : notNow()
      const { action } = input
      const stuck = stuckStatuses.has(task.status)
      if (action.kind === 'skip') {
        if (!stuck && task.status !== 'waiting') return notNow()
        task.status = 'skipped'
        task.interruption = null
        task.decision = null
        addEntry(team, { kind: 'notice', icon: 'skipped', text: `已跳过「${task.plan.title}」` })
        releaseHolder(holderOf(team, task))
        allowMore(team)
        await commit(team)
        retryWaitingWrites()
        await pump(team)
        return
      }
      if (!stuck) return notNow()
      await refreshProviders(team)
      if (action.kind === 'accept' || action.kind === 'accept-without-note') {
        if (task.phase !== 'review') return notNow()
        if (team.revision !== input.revision) return stale()
        if (isCoordinatorBusy(team)) return refuse('ACTION_NOT_ALLOWED', '主 AI 正在处理消息，请等它回复后再采用。')
        if (task.noteWaiting && action.kind === 'accept') return refuse('ACTION_NOT_ALLOWED', '还有补充要求未落实，请确认是否忽略后再采用。')
        if (!task.noteWaiting && action.kind === 'accept-without-note') return notNow()
        if (task.noteWaiting) {
          // 说好不再按这几条改，以后追问、重做和检查都不能再带上。
          const from = task.notesDone ?? task.notes.length - 1
          task.ignoredNotes = [...task.ignoredNotes ?? [], ...task.notes.flatMap((_note, index) => index >= from ? [index] : [])]
        }
        task.noteWaiting = false
        const review = task.reviews.at(-1)
        if (review && review.verdict !== 'passed') task.reviews[task.reviews.length - 1] = { ...review, summary: review.summary ?? '由您确认通过' }
        allowMore(team)
        await completeTask(team, task)
        return
      }
      const held = team.hold
      if (action.kind === 'return') {
        const reason = readCustomerText(action.reason)
        if (!reason) return refuse('INVALID_INPUT', '请写明要修改的地方。')
        if (task.phase !== 'review') return notNow()
        task.returnReason = reason
        task.next = 'rework'
        task.automaticReworks = 0
        addEntry(team, { kind: 'task-returned', taskId: task.plan.taskId, reason: cleanLine(reason, 200) })
        releaseBalanceHold(team, task.providerId)
        allowMore(team)
        await startWork(team, task)
      } else if (action.kind === 'review-again') {
        const provider = providerOf(team, action.providerId)
        if (task.phase !== 'review') return notNow()
        if (!provider || !canWork(provider) || provider.providerId === task.providerId) return refuse('REVIEWER_UNAVAILABLE', '所选 AI 暂时无法检查，请更换。')
        task.reviewerProviderId = provider.providerId
        releaseBalanceHold(team, provider.providerId)
        if (!isHeld(team, provider.providerId)) allowMore(team)
        await startReview(team, task)
      } else if (action.kind === 'switch-provider') {
        const provider = providerOf(team, action.providerId)
        if (task.phase !== 'work' || action.providerId === task.providerId) return notNow()
        if (!provider || !canWork(provider)) return refuse('PROVIDER_UNAVAILABLE', '所选 AI 暂不可用，请更换。')
        const previous = providerOf(team, task.providerId)
        task.providerId = provider.providerId
        task.sessionId = null
        arrange(team)
        addEntry(team, { kind: 'notice', icon: 'switched', text: `「${task.plan.title}」已由 ${previous?.displayName ?? '原来的 AI'} 换成 ${provider.displayName}` })
        releaseBalanceHold(team, provider.providerId)
        allowMore(team)
        giveUpLeftovers(holderOf(team, task))
        await continueTask(team, task, 'use-new')
      } else {
        // 客户点了继续，之前因为断网、余额不足停着的全部放开重新试。
        const lost = task.decision?.kind === 'session-lost'
        giveUpLeftovers(holderOf(team, task))
        team.hold = null
        allowMore(team)
        await continueTask(team, task, lost ? 'use-new' : 'ask')
      }
      if (held && !team.hold) await pump(team)
    }),

    stop: (input) => withTeam(input.teamworkId, async (team) => {
      if (team.status === 'completed' && isCoordinatorBusy(team)) {
        await stopReply(team)
        return
      }
      if (team.status !== 'running' && team.status !== 'planning' && team.status !== 'summarizing') return notNow()
      await stopTeam(team)
    }, 'stop'),

    resume: (input) => withTeam(input.teamworkId, async (team, lease) => {
      // 停下又继续后仍可能再停。只有客户看过的那一版可以重新派发。
      if (team.revision !== input.revision) return stale()
      if (input.retrySave) {
        const pending = pendingSaves.get(team.teamworkId)
        if (!pending) return stale()
        await commit(team, 'retry')
        if (suspended || !isCurrent(lease)) return
        // 只恢复明确还没发过的轮次。已经停下的、中断的、等充值的都仍由客户决定。
        for (const [round, launchInput] of pending) {
          if (round.state === 'prepared') dispatch(team, round, launchInput)
        }
        if (team.status === 'running') updateProgress(team)
        await pump(team)
        return
      }
      if (team.status !== 'stopped' && team.status !== 'running') return notNow()
      const wasStopped = team.status === 'stopped'
      const waiting = activeTasks(team).filter(({ status }) => status === 'stopped' || status === 'interrupted')
      if (!wasStopped && waiting.length === 0) return notNow()
      await refreshProviders(team)
      if (wasStopped) await resumeRecord(team)
      team.status = 'running'
      team.hold = null
      for (const task of waiting) {
        allowMore(team)
        await continueTask(team, task, 'ask')
      }
      await pump(team)
      await commit(team)
    }, input.retrySave ? 'retry' : undefined),

    subscribe(listener) {
      listeners.add(listener)
      return () => void listeners.delete(listener)
    },
  }

  const reviewRunner: TaskReviewRunner = {
    async listReviewers(taskId) {
      const team = teams.get(taskId)
      if (!team) return []
      await refreshProviders(team)
      return team.providers.map((provider) => ({
        providerId: provider.providerId,
        displayName: provider.displayName,
        billingSourceKind: provider.billingSource,
        available: canWork(provider),
        unavailableReason: canWork(provider) ? null : provider.unavailableLabel ?? '暂不可用',
      }))
    },
    async start(input) {
      const team = teams.get(input.taskId)
      const provider = team ? providerOf(team, input.providerId) : null
      if (!team || !provider || !canWork(provider) || team.status !== 'completed' && team.status !== 'stopped') throw new Error('现在不能检查')
      await enqueue(team.teamworkId, async () => {
        const lease = options.getLease()
        if (!lease || ownerKey(lease) !== ownerKey(team.owner)) throw new Error('账号已切换')
        if (suspended || pendingSaves.has(team.teamworkId)) throw new Error('现在不能检查')
        leases.set(team.teamworkId, lease)
        allowMore(team)
        team.hold = null
        await launch(team, {
          purpose: 'extra-review',
          task: null,
          providerId: input.providerId,
          sessionId: null,
          whenLost: 'use-new',
          reviewId: input.reviewId,
          buildText: (blockId) => buildExtraReviewPrompt(team, input.focusNote, blockId),
        })
      })
    },
    async stop(reviewId) {
      for (const team of teams.values()) {
        const round = team.rounds.find((item) => item.reviewId === reviewId)
        if (!round) continue
        await enqueue(team.teamworkId, async () => {
          if (round.state === 'prepared') round.state = 'stopped'
          const live = round.sessionId === null ? undefined : lives.get(round.sessionId)
          if (live?.round === round) await stopLive(team, live)
          await commit(team)
        })
      }
    },
  }

  /** 停住的事要排队等，正在留原文件的那条命令这时就得知道不能再放行。 */
  function refuseLateCommands(): void {
    for (const live of lives.values()) live.stopRequested = true
  }

  async function stopEverything(reason: StopReason): Promise<void> {
    refuseLateCommands()
    await Promise.all([...teams.values()].map((team) => enqueue(team.teamworkId, async () => {
      const busy = team.rounds.some(({ state }) => state === 'prepared') || team.status === 'running' || team.status === 'planning' || team.status === 'summarizing' || liveRoundsOf(team).length > 0
      if (busy) await stopTeam(team, reason)
      else if (pendingSaves.has(team.teamworkId)) await commit(team, 'stop')
    }).catch((error) => report('teamwork-stop-failed', error))))
    // 停止期间收到的最终回执可能排在停止本身后面。只等已经入队的更正落盘，不等工具再回话。
    await Promise.all([...teams.values()].filter((team) => team.status === 'plan-failed').map((team) => queues.get(team.teamworkId)))
  }

  return {
    domain,
    reviewRunner,
    getActiveCount: () => new Set([...lives.values()].map(({ teamworkId }) => teamworkId)).size,
    async handleAccountChange() {
      drawing?.abort()
      refuseLateCommands()
      leaving = leaving.then(async () => {
        await stopEverything('stopped-by-customer')
        await tellAllUnclosed()
        teams.clear()
        pendingSaves.clear()
        leases.clear()
        loadedOwners.clear()
      })
      await leaving
      const lease = options.getLease()
      const event: TeamworkEvent = { type: 'account-scope-reset', sessionRevision: lease?.sessionRevision ?? 0, lease }
      for (const listener of listeners) listener(event)
    },
    suspend() {
      suspended = true
      drawing?.abort()
      return stopEverything(quitReason)
    },
    resume() {
      suspended = false
      // 停着的时候一次都没问。现在从头问，关掉了的就把文件放开。
      for (const [sessionId, entry] of unclosed) scheduleCloseCheck(sessionId, entry, 0)
    },
    async dispose() {
      suspended = true
      drawing?.abort()
      await stopEverything(quitReason)
      await tellAllUnclosed()
      for (const sessionId of [...unclosed.keys()]) forgetUnclosed(sessionId)
      unsubscribe()
      listeners.clear()
    },
  }
}
