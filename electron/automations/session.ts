import { randomUUID } from 'node:crypto'
import type { RealmAccountOwner } from '../realm-account'
import type {
  AutomationConversationEvent, AutomationConversationPort, AutomationHostPort, AutomationNotice, AutomationSendResult,
} from './conversation-port'
import {
  CONTINUE_TEXT, failRun, interruptRun, isActive, isAwaiting, isBusy, markUnconfirmed, needsCustomer, rememberedLine,
  replaceRun, replaceTask, resolveResume, resolveSkipReason, settleRestored, summarizeAnswer, toRunView, toTaskView,
} from './run-state'
import { correctMark, isAutomationSchedule, localSlot, type SlotMark } from './schedule'
import { createTaskScheduler, type DueTask, type DueTaskOutcome, type TaskScheduler } from './scheduler'
import { AutomationStoreError } from './account-file'
import { isStoredRun, isStoredTask, pruneRuns, type AutomationState, type AutomationStore, type StoredRun, type StoredTask } from './store'
import {
  AUTOMATION_LIMITS,
  type AutomationErrorCode, type AutomationFailureReason, type AutomationFolder, type AutomationRunView,
  type AutomationTaskDraft, type AutomationTaskView,
} from '../ui-bridge/core/automation-contract'
import type { UnattendedRateLimiter } from './unattended-rate-limiter'
import type { UiAccountLease } from '../ui-bridge/core/common'

export class AutomationError extends Error {
  constructor(readonly code: AutomationErrorCode, message: string) {
    super(message)
  }
}

export interface AutomationEnvironment {
  readonly store: AutomationStore
  readonly conversations: AutomationConversationPort
  readonly host: AutomationHostPort
  readonly limiter: UnattendedRateLimiter
  readonly now: () => Date
  readonly setTimer: (callback: () => void, delayMs: number) => () => void
  readonly startDelay?: (taskId: string) => number
  /** 只收种类和报错，不收任务名、内容和文件夹。 */
  readonly onError: (error: unknown) => void
}

/** 一个账号的自动任务。换账号就关掉这一份，另开一份。 */
export interface AutomationSession {
  readonly owner: RealmAccountOwner
  /** 同一个人续期：正在跑的不停，以后的调用用新的登录代次。 */
  renew(lease: UiAccountLease): void
  getLease(): UiAccountLease
  /** 读完、核对完上次没跑完的，才算好。上次没读出来的，再叫就再读一次；读不出来报错，不当作空的。 */
  ready(): Promise<void>
  /** 客户自己点的「重新开始」：确定打不开的挪到一边，从空的开始。 */
  startOver(): Promise<void>
  /** 客户打开页面时叫：重新打开软件以后才回答的，对话那边不来报，要自己去问。 */
  refresh(): Promise<void>
  getState(): AutomationState
  /** 这次打开时任务文件是坏的，用的是再上一次保存的。 */
  wasRestored(): boolean
  createTask(draft: AutomationTaskDraft): Promise<AutomationTaskView>
  updateTask(taskId: string, revision: number, draft: AutomationTaskDraft): Promise<AutomationTaskView>
  setEnabled(taskId: string, enabled: boolean): Promise<AutomationTaskView>
  removeTask(taskId: string): Promise<null>
  restoreTask(taskId: string): Promise<AutomationTaskView>
  tryTask(clientRequestId: string, taskId: string | null, draft: AutomationTaskDraft): Promise<AutomationRunView>
  continueRun(clientRequestId: string, runId: string): Promise<AutomationRunView>
  stopRun(runId: string): Promise<AutomationRunView>
  declineRequest(runId: string, requestId: string): Promise<AutomationRunView>
  rememberAnswer(runId: string, text: string): Promise<AutomationTaskView>
  forgetAnswer(runId: string, text: string): Promise<AutomationTaskView>
  /** 唤醒、网络恢复以后可以叫一下。 */
  wake(): void
  resumed(): void
  close(reason: 'app-restarted' | 'account-switched' | 'account-expired', transitionSettled?: Promise<void>): Promise<void>
}

type TurnEndEvent = Extract<AutomationConversationEvent, { type: 'stopped' | 'failed' }>
type TurnReceipt = TurnEndEvent | Extract<AutomationConversationEvent, { type: 'completed' }>

interface Flight {
  readonly controller: AbortController
  /** 不受 60 秒 12 次限制：客户自己点的。 */
  readonly requestedByCustomer: boolean
  readonly folderKey: string
  /** 占着一个位置。停下来等客户时让出来。 */
  occupying: boolean
  /** 上一次的工具没确认关掉，客户就点了「继续」。这次没发出去的话，它还开着。 */
  toolLeft: boolean
  /** 已经交出去、还没有结果的那一次。 */
  sent: Promise<AutomationSendResult> | null
  /** 交出去的结果。没有结果就先报了「没做成」的，要等它来了才知道钱有没有可能已经扣。 */
  outcome: AutomationSendResult['outcome'] | 'pending' | 'timed-out'
  earlyEnd: TurnEndEvent | null
  /** 这一次里客户已经处理过一项。 */
  attended: boolean
  activeMs: number
  activeSince: number | null
  cancelTimer: (() => void) | null
}

const MAX_CONCURRENT_RUNS = 2
const MAX_ACTIVE_MS = 3_600_000
const STOP_TIMEOUT_MS = 20_000
const OPEN_TIMEOUT_MS = 60_000
/** AI 工具冷启动会慢，给得宽一些；到时还没回应按「不知道发没发出去」算。 */
const SEND_TIMEOUT_MS = 3 * 60_000
const READ_ANSWER_TIMEOUT_MS = 3_000
const RELOAD_DELAY_MS = 60_000
const NEXT_REMINDER_MS = 30_000
const REQUEST_ID_PATTERN = /^[a-zA-Z0-9-]{1,64}$/

export function normalizeTitle(title: string, content: string): string {
  return title.trim() || Array.from(content.trim().split(/\r?\n/)[0]).slice(0, 8).join('')
}

function isShortId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 200
}

function assertRequestId(clientRequestId: string): void {
  if (!REQUEST_ID_PATTERN.test(clientRequestId)) throw new AutomationError('INVALID_INPUT', '操作已失效，请重试。')
}

function buildCompletedState(
  state: AutomationState, run: StoredRun, text: string, costLabel: string | null, endedAt: string,
): AutomationState {
  return replaceTask(replaceRun(state, run.runId, (item) => ({
    ...item, status: 'completed', summary: item.askedSecret ? '' : summarizeAnswer(text), hasProgress: true, pendingRequestId: null,
    costLabel: costLabel ?? item.costLabel, endedAt,
  })), run.trigger === 'trial' ? null : run.taskId, (task) => ({ ...task, failures: 0 }))
}

function assertDraft(draft: AutomationTaskDraft): void {
  if (!draft.content.trim()) throw new AutomationError('INVALID_INPUT', '请输入任务内容。')
  if (draft.content.length > AUTOMATION_LIMITS.contentLength) {
    throw new AutomationError('INVALID_INPUT', `任务内容最多 ${AUTOMATION_LIMITS.contentLength} 字。`)
  }
  if (draft.title.trim().length > AUTOMATION_LIMITS.titleLength) {
    throw new AutomationError('INVALID_INPUT', `任务名称最多 ${AUTOMATION_LIMITS.titleLength} 字。`)
  }
  if (!isAutomationSchedule(draft.schedule)) throw new AutomationError('INVALID_INPUT', '执行时间不正确。')
  if (typeof draft.notifyOnCompletion !== 'boolean' || (draft.templateId !== null && !isShortId(draft.templateId))) {
    throw new AutomationError('INVALID_INPUT', '任务设置不正确，请重新填写。')
  }
  if (!isShortId(draft.providerId)) throw new AutomationError('INVALID_INPUT', '请选择使用的 AI。')
}

export function createAutomationSession(
  environment: AutomationEnvironment,
  owner: RealmAccountOwner,
  // 只在登录、续期时记下，到点时不去读当前登录：那时可能已经换了人。
  initialLease: UiAccountLease,
  onChange: () => void,
  onExpirySaved?: () => void,
): AutomationSession {
  const { store, conversations, host, limiter, now, setTimer } = environment
  const signedInAt = localSlot(now())
  let state: AutomationState = { tasks: [], runs: [] }
  let chain: Promise<unknown> = Promise.resolve()
  let closing = false
  let closed = false
  let lease = initialLease
  const flights = new Map<string, Flight>()
  const waiting: string[] = []
  const removed = new Map<string, { readonly task: StoredTask; readonly index: number }>()
  const scheduler: TaskScheduler = createTaskScheduler({
    now, setTimer, startDelay: environment.startDelay, onDue: claimDue, onClockCorrected: saveMark, onError: environment.onError,
  })

  function isoNow(): string {
    return now().toISOString()
  }

  function assertOpen(): void {
    if (closed) throw new AutomationError('ACCOUNT_SWITCHED', '账号刚刚切换，请重试。')
  }

  /** 所有改动排成一条队，一件写完盘再做下一件。 */
  function enqueue<T>(work: () => Promise<T>): Promise<T> {
    const next = chain.then(work)
    chain = next.catch(() => undefined)
    return next
  }

  /** 写进硬盘才算数。领号、发送、改任务都走这里：写不进去就不能往下做。 */
  async function save(next: AutomationState): Promise<void> {
    if (next === state) return
    const pruned = { ...next, runs: pruneRuns(next.runs, now()) }
    // 读的时候一条不合格，整份都不认。先用同一把尺子量过再写，不能把原来的任务一起搭进去。
    if (!pruned.tasks.every(isStoredTask) || !pruned.runs.every(isStoredRun)) {
      throw new AutomationError('INVALID_INPUT', '内容不正确，请重新填写。')
    }
    await store.write(owner, pruned)
    state = pruned
    // record 写不进去也会在内存里继续。直到这份进度真的写成，换回账号仍要跳过过期时段。
    onExpirySaved?.()
    onExpirySaved = undefined
    onChange()
  }

  /** 停用、删除：文件以后坏了、用上一份恢复时，也不能让它们又跑起来。这一步没做成不影响客户这次操作。 */
  async function saveHalted(next: AutomationState): Promise<void> {
    await save(next)
    await store.refreshPrevious(owner).catch(environment.onError)
  }

  /** 已经发生的事（做完了、停了）：写盘失败也要记住，下一次保存会一起写进去。 */
  async function record(next: AutomationState): Promise<void> {
    try {
      await save(next)
    } catch (error) {
      environment.onError(error)
      // 不合格的留在内存里，以后每一次保存都会失败。
      if (error instanceof AutomationError) return
      state = next
      onChange()
    }
  }

  function findTask(taskId: string): StoredTask {
    const task = state.tasks.find((item) => item.taskId === taskId)
    if (!task) throw new AutomationError('TASK_NOT_FOUND', '任务找不到了。')
    return task
  }

  function findRun(runId: string): StoredRun {
    const run = state.runs.find((item) => item.runId === runId)
    if (!run) throw new AutomationError('RUN_NOT_FOUND', '这条记录找不到了。')
    return run
  }

  function viewTask(taskId: string): AutomationTaskView {
    return toTaskView(findTask(taskId), state, now())
  }

  function viewRun(runId: string): AutomationRunView {
    return toRunView(findRun(runId))
  }

  function notify(run: StoredRun, kind: AutomationNotice['kind'], body: string, requestId?: string): void {
    if (closing) return
    try {
      // 接着做以后又停下来，是另一件事，要再提醒。
      const key = [run.runId, run.requestIds.length, kind, requestId ?? ''].join(':')
      host.notify({ key, kind, title: run.title, body, conversationId: run.conversationId })
    } catch (error) {
      environment.onError(error)
    }
  }

  /**
   * 一项只提醒一次，不写内容：里面可能有客户不想出现在屏幕角上的东西。
   * 客户刚处理完一项，下一项往往马上就来（Windows 上 Codex 每条命令都要确认）：人就在跟前，
   * 半分钟还没处理再提醒。每项都弹的话，十条命令就把别的任务的通知也挤掉了。
   */
  function remindCustomer(run: StoredRun, kind: 'answer' | 'confirmation', requestId: string, flight: Flight | undefined): void {
    function remind(): void {
      if (kind === 'answer') notify(run, 'awaiting-answer', '有问题需要回答', requestId)
      else notify(run, 'awaiting-confirmation', '有操作需要确认', requestId)
    }
    if (flight?.attended) flight.cancelTimer = setTimer(remind, NEXT_REMINDER_MS)
    else remind()
  }

  function notifyFailure(runId: string): void {
    const run = state.runs.find((item) => item.runId === runId)
    if (!run) return
    if (run.pauseReason === 'ran-too-long') notify(run, 'paused', '已经运行 1 小时，先停下了')
    else if (run.pauseReason === 'failed-repeatedly') notify(run, 'paused', '连着 3 次没做成，先停下了')
    else notify(run, 'failed', run.failureReason === 'insufficient-balance' ? '余额不足，未完成' : '未完成')
  }

  function buildRun(input: {
    readonly task: StoredTask | null
    readonly title: string
    readonly content: string
    readonly providerId: string
    readonly folder: AutomationFolder | null
    readonly notifyOnCompletion: boolean
    readonly trigger: StoredRun['trigger']
    readonly requestId: string
    readonly scheduledFor: string | null
  }): StoredRun {
    return {
      runId: randomUUID(),
      taskId: input.task?.taskId ?? null,
      title: input.title,
      content: input.content,
      providerId: input.providerId,
      folderId: input.folder?.folderId ?? null,
      folderName: input.folder?.displayName ?? null,
      notifyOnCompletion: input.notifyOnCompletion,
      trigger: input.trigger,
      status: 'queued',
      failureReason: null,
      pauseReason: null,
      skipReason: null,
      summary: '',
      scheduledFor: input.scheduledFor,
      startedAt: isoNow(),
      endedAt: null,
      conversationId: null,
      requestIds: [input.requestId],
      sentCount: 0,
      hasProgress: false,
      pendingRequestId: null,
      canRemember: false,
      costLabel: null,
    }
  }

  function claimDue(due: DueTask): Promise<DueTaskOutcome> {
    return enqueue(async () => {
      const task = state.tasks.find((item) => item.taskId === due.taskId)
      if (closing || !task?.enabled) return 'claimed'
      // 到点那一刻客户刚好在保存：定时器手里可能还是旧的。领过的、时间已经改掉的都不再跑。
      if (due.slot <= task.after || JSON.stringify(due.schedule) !== JSON.stringify(task.schedule)) return 'claimed'
      await settleAnswered((run) => run.taskId === task.taskId)
      const skipReason = resolveSkipReason(state, task.taskId)
      const queued = buildRun({
        ...task, task, trigger: due.late ? 'catch-up' : 'schedule', requestId: randomUUID(),
        scheduledFor: due.scheduledFor.toISOString(),
      })
      const run: StoredRun = skipReason
        ? { ...queued, status: 'skipped', skipReason, requestIds: [], endedAt: queued.startedAt }
        : queued
      try {
        // 时间点和这条记录一起写盘：要么都在，要么都不在，不会漏跑也不会跑两次。
        await save(replaceTask({ ...state, runs: [run, ...state.runs] }, task.taskId, (item) => ({ ...item, after: due.slot })))
      } catch (error) {
        environment.onError(error)
        return 'retry'
      }
      if (!skipReason) launch(run, false)
      return 'claimed'
    })
  }

  function saveMark(taskId: string, mark: SlotMark): Promise<void> {
    return enqueue(async () => {
      const task = state.tasks.find((item) => item.taskId === taskId)
      // 客户刚改过时间或重新启用的，以那时存的为准。
      if (closed || !task || correctMark(task, now()) === task) return
      await record(replaceTask(state, taskId, (item) => ({ ...item, after: mark.after, before: mark.before })))
    })
  }

  function addFlight(run: StoredRun, requestedByCustomer: boolean): Flight {
    const flight: Flight = {
      controller: new AbortController(),
      requestedByCustomer,
      folderKey: run.folderId ?? '',
      occupying: false,
      toolLeft: false,
      sent: null,
      outcome: 'pending',
      earlyEnd: null,
      attended: false,
      activeMs: 0,
      activeSince: null,
      cancelTimer: null,
    }
    flights.set(run.runId, flight)
    return flight
  }

  /** AI 又在做了：占住位置、接着计时。拦不住它，只能让还没开始的等着，免得又多一个改同一个文件夹。 */
  function resumeFlight(run: StoredRun, startedByCustomer: boolean): Flight {
    const known = flights.get(run.runId)
    // 重新打开软件以后手上没有这一条，补一条。
    const flight = known ?? addFlight(run, true)
    // 客户自己发的那一轮确实已经在跑，不用再等发送的结果。
    if (startedByCustomer || !known) flight.outcome = 'accepted'
    flight.occupying = true
    startClock(run.runId, flight)
    return flight
  }

  function launch(run: StoredRun, requestedByCustomer: boolean): void {
    if (closing) return
    const held = flights.get(run.runId)
    const flight = addFlight(run, requestedByCustomer)
    if (held) {
      // 位置接着用，不能让给别的任务：对话那边要先把旧的工具关掉，关不掉就不发。
      stopClock(held)
      flight.occupying = true
      flight.toolLeft = true
      void start(run.runId, flight).catch(environment.onError)
      return
    }
    if (requestedByCustomer) waiting.unshift(run.runId)
    else waiting.push(run.runId)
    pump()
  }

  /** 最多两个一起跑；同一个文件夹一次一个，免得互相改对方的文件。 */
  function pump(): void {
    const occupied = [...flights.values()].filter((flight) => flight.occupying)
    for (const runId of [...waiting]) {
      if (closing || occupied.length >= MAX_CONCURRENT_RUNS) return
      const flight = flights.get(runId)
      if (flight && occupied.some((other) => other.folderKey === flight.folderKey)) continue
      waiting.splice(waiting.indexOf(runId), 1)
      if (!flight) continue
      flight.occupying = true
      occupied.push(flight)
      void start(runId, flight).catch(environment.onError)
    }
  }

  function stopClock(flight: Flight): void {
    flight.cancelTimer?.()
    flight.cancelTimer = null
    if (flight.activeSince !== null) flight.activeMs += performance.now() - flight.activeSince
    flight.activeSince = null
  }

  /** 只算真的在跑的时间，等客户回答的不算。 */
  function startClock(runId: string, flight: Flight): void {
    if (flight.activeSince !== null) return
    flight.cancelTimer?.()
    flight.activeSince = performance.now()
    flight.cancelTimer = setTimer(() => void pauseLongRun(runId).catch(environment.onError), Math.max(1, MAX_ACTIVE_MS - flight.activeMs))
  }

  function land(runId: string): void {
    const flight = flights.get(runId)
    if (!flight) return
    if (flight.toolLeft) {
      flight.toolLeft = false
      holdPlace(runId, flight)
      return
    }
    stopClock(flight)
    flights.delete(runId)
    pump()
  }

  /**
   * 没确认停下的，AI 可能还在做：位置和文件夹先不让出去，等它报结束，最多再占 1 小时。
   * 不然另一个任务会同时改同一个文件夹。
   */
  function holdPlace(runId: string, flight: Flight | undefined): void {
    if (!flight) return
    stopClock(flight)
    flight.occupying = true
    flight.cancelTimer = setTimer(() => land(runId), MAX_ACTIVE_MS)
  }

  function pauseLongRun(runId: string): Promise<void> {
    return enqueue(async () => {
      const run = state.runs.find((item) => item.runId === runId)
      if (closed || run?.status !== 'running') return
      if (!await stopRunning(run)) {
        notify(findRun(runId), 'failed', '结果未确认，请查看')
        return
      }
      await record(replaceRun(state, runId, (item) => ({
        ...item, status: 'paused', pauseReason: 'ran-too-long', hasProgress: true, endedAt: isoNow(),
      })))
      land(runId)
      notifyFailure(runId)
    })
  }

  /** 对话那边一直不回应时不能永远等下去。晚到的失败已经没人等，只记下来。 */
  async function withDeadline<T, TLate>(work: Promise<T>, delayMs: number, late: TLate): Promise<T | TLate> {
    let cancelTimer = () => {}
    const timeout = new Promise<TLate>((resolve) => { cancelTimer = setTimer(() => resolve(late), delayMs) })
    try {
      return await Promise.race([work, timeout])
    } finally {
      cancelTimer()
    }
  }

  /** 停止在队里等着做，对话那边没有回应也不能把后面的全堵住。返回有没有确认停下。 */
  async function stopConversation(conversationId: string | null): Promise<boolean> {
    if (!conversationId) return true
    try {
      return await withDeadline(conversations.stop({ lease, conversationId }).then(result => result !== 'unconfirmed'), STOP_TIMEOUT_MS, false)
    } catch (error) {
      environment.onError(error)
      return false
    }
  }

  /** 停下一次还没结束的。没确认停下的，AI 可能还在做、还在扣费：记「结果未确认」，不给重试，晚到的结果照常收。 */
  async function stopRunning(run: StoredRun): Promise<boolean> {
    const { runId } = run
    const flight = flights.get(runId)
    flight?.controller.abort()
    const index = waiting.indexOf(runId)
    if (index >= 0) waiting.splice(index, 1)
    // 还没交出去的，没有什么要停。
    if (run.status === 'queued') return true
    // 正交到一半：先叫停，让它早点有结果；有了结果再停一次，不然叫停时它还没开始，后来反而自己跑起来。
    if (flight?.sent) void stopConversation(run.conversationId)
    const sent = flight?.sent ? await withDeadline(flight.sent, STOP_TIMEOUT_MS, null) : undefined
    if (sent?.outcome === 'not-sent') {
      state = replaceRun(state, runId, (item) => ({ ...item, sentCount: item.sentCount - 1 }))
      return true
    }
    if (sent !== null && await stopConversation(run.conversationId)) return true
    await record(replaceRun(state, runId, (item) => ({
      ...item, status: 'unconfirmed', hasProgress: true, pendingRequestId: null, endedAt: isoNow(),
    })))
    holdPlace(runId, flight)
    return false
  }

  async function finishFailed(runId: string, reason: AutomationFailureReason): Promise<void> {
    await record(failRun(state, runId, reason, isoNow()))
    land(runId)
    notifyFailure(runId)
  }

  async function start(runId: string, flight: Flight): Promise<void> {
    const { signal } = flight.controller
    const queued = findRun(runId)
    let { conversationId, folderName } = queued
    if (!conversationId) {
      const opening = conversations.open({ lease, title: queued.title, providerId: queued.providerId, folderId: queued.folderId })
      const opened = await withDeadline(opening, OPEN_TIMEOUT_MS, { ok: false as const, reason: 'other' as const })
        .catch((error: unknown) => {
          environment.onError(error)
          return { ok: false as const, reason: 'other' as const }
        })
      if (!opened.ok) {
        return enqueue(async () => {
          if (!closed && !signal.aborted) await finishFailed(runId, opened.reason)
        })
      }
      conversationId = opened.conversationId
      folderName = opened.folderName ?? folderName
    }
    if (!flight.requestedByCustomer) {
      try {
        await limiter.acquire({ signal })
      } catch {
        return
      }
    }
    if (closed || signal.aborted) return
    // 重新打开软件、重新登录以后，要先把原来的对话接上，可能要等一会儿。这时还没记成「已经交出去」：
    // 客户点停止、停用、删除，换账号、准备退出，都停在这里，接上了也不发。
    const reconnecting = conversations.reconnect({ lease, conversationId, folderId: queued.folderId })
    const reconnected = await withDeadline(reconnecting, OPEN_TIMEOUT_MS, { ok: false as const, reason: 'other' as const })
      .catch((error: unknown) => {
        environment.onError(error)
        return { ok: false as const, reason: 'other' as const }
      })
    if (!reconnected.ok) {
      return enqueue(async () => {
        if (!closed && !signal.aborted) await finishFailed(runId, reconnected.reason)
      })
    }
    // 先记下编号、写进硬盘，再交出去。写不进去就不发。
    const requestId = await enqueue(async () => {
      if (closed || signal.aborted || findRun(runId).status !== 'queued') return null
      try {
        await save(replaceRun(state, runId, (run) => ({
          ...run, status: 'sending', conversationId, folderName, sentCount: run.sentCount + 1,
        })))
      } catch (error) {
        environment.onError(error)
        await finishFailed(runId, 'other')
        return null
      }
      if (signal.aborted) {
        // 写盘这会儿开始退出或换账号的：确定没交出去，改回来，不然会记成「结果未确认」。
        state = replaceRun(state, runId, (run) => ({ ...run, status: 'queued', sentCount: run.sentCount - 1 }))
        return null
      }
      return findRun(runId).requestIds.at(-1) ?? null
    })
    if (!requestId) return
    // 关掉以后就不再写盘，也不能再发。
    if (closed || signal.aborted) return
    const sending = conversations.send({
      lease, conversationId, clientRequestId: requestId, text: queued.hasProgress ? CONTINUE_TEXT : queued.content,
    }).catch((error: unknown) => {
      environment.onError(error)
      return { outcome: 'unknown' as const }
    })
    flight.sent = sending
    const sent = await withDeadline(sending, SEND_TIMEOUT_MS, { outcome: 'timed-out' as const })
    flight.outcome = sent.outcome
    flight.sent = null
    if (sent.outcome !== 'not-sent') flight.toolLeft = false
    if (signal.aborted) {
      // 停的那边会等它有结果再停。等不及、已经记了「结果未确认」的，到这里才停得下来；
      // 又重新开始过的不归这一次管，不能把新的停掉。
      if (sent.outcome !== 'not-sent' && (closed || flights.get(runId) === flight)) await stopConversation(conversationId)
      return
    }
    await enqueue(async () => {
      const { status } = findRun(runId)
      // 事件比发送的结果先到，做完了、停在那里等客户的，已经记好了，不要改回去。
      if (closed || (status !== 'sending' && status !== 'running')) return
      if (sent.outcome === 'accepted') {
        if (status === 'sending') {
          await record(replaceRun(state, runId, (run) => ({ ...run, status: 'running' })))
          startClock(runId, flight)
        }
        if (flight.earlyEnd) await applyEvent(flight.earlyEnd)
        return
      }
      // 发送迟迟没有回应，可是 AI 已经开始做了，等它做完就行。
      if (sent.outcome === 'timed-out' && status === 'running' && !flight.earlyEnd) return
      if (sent.outcome === 'not-sent') {
        state = replaceRun(state, runId, (run) => ({ ...run, sentCount: run.sentCount - 1 }))
        await finishFailed(runId, sent.reason)
        return
      }
      await finishUnconfirmed(runId, sent.outcome === 'timed-out' || flight.earlyEnd?.stillOpen === true)
    })
  }

  async function finishUnconfirmed(runId: string, stillOpen: boolean): Promise<void> {
    await record(markUnconfirmed(state, runId, isoNow()))
    if (stillOpen) holdPlace(runId, flights.get(runId))
    else land(runId)
    if (findRun(runId).status === 'paused') notifyFailure(runId)
    else notify(findRun(runId), 'failed', '结果未确认，请查看')
  }

  async function finishCompleted(run: StoredRun, text: string, costLabel: string | null, stillOpen = false): Promise<void> {
    await record(buildCompletedState(state, run, text, costLabel, isoNow()))
    if (stillOpen) holdPlace(run.runId, flights.get(run.runId))
    else land(run.runId)
  }

  /**
   * 重新打开软件以后还在等客户回答的，客户是在对话里另发一条，对话那边只报自动任务自己发的。
   * 不去问一句，这个任务会一直写着「待回答」，到点也不再运行。
   */
  async function settleAnswered(match: (run: StoredRun) => boolean): Promise<void> {
    for (const run of state.runs.filter((item) => item.status === 'awaiting-answer' && item.pendingRequestId === null && match(item))) {
      if (closing || run.conversationId === null) continue
      const text = await withDeadline(conversations.readNewAnswer({ lease, conversationId: run.conversationId }), READ_ANSWER_TIMEOUT_MS, null)
        .catch((error: unknown) => {
          environment.onError(error)
          return null
        })
      if (text !== null && !closed) await finishCompleted(run, text, null)
    }
  }

  /** 客户在对话里自己接着聊，只认这个任务最近的那一次，不把很久以前的又变成进行中。 */
  function canRejoin(run: StoredRun): boolean {
    if (run.status !== 'unconfirmed' && !isAwaiting(run) && resolveResume(run) === null) return false
    return state.runs.find((item) => item.taskId === run.taskId && item.status !== 'skipped')?.runId === run.runId
  }

  async function applyEvent(event: AutomationConversationEvent): Promise<void> {
    const run = state.runs.find((item) => item.conversationId === event.conversationId)
    if (closed || !run) return
    const { runId } = run
    const flight = flights.get(runId)
    const inTurn = run.status === 'sending' || run.status === 'running' || isAwaiting(run) || run.status === 'unconfirmed'
    switch (event.type) {
      case 'turn-started':
        if (run.status === 'sending') {
          await record(replaceRun(state, runId, (item) => ({ ...item, status: 'running' })))
          if (flight) startClock(runId, flight)
        } else if (event.clientRequestId === null && canRejoin(run)) {
          await record(replaceTask(replaceRun(state, runId, (item) => ({
            ...item, status: 'running', failureReason: null, pauseReason: null, pendingRequestId: null, endedAt: null,
          })), run.trigger === 'trial' ? null : run.taskId, (task) => ({ ...task, failures: 0 })))
          resumeFlight(run, true)
        }
        return
      case 'progress':
        if (inTurn && !run.hasProgress) await record(replaceRun(state, runId, (item) => ({ ...item, hasProgress: true })))
        return
      case 'waiting':
        if (!inTurn || run.pendingRequestId === event.requestId) return
        const askedSecret = run.askedSecret === true || (event.kind === 'answer' && !event.canRemember)
        await record(replaceRun(state, runId, (item) => ({
          ...item,
          status: event.kind === 'answer' ? 'awaiting-answer' : 'awaiting-confirmation',
          pendingRequestId: event.requestId,
          pendingChange: event.change ?? null,
          declineOnly: event.declineOnly ?? false,
          // 界面传来的那句话对不上是哪一题的答案，问过保密的以后都不给记。
          canRemember: event.kind === 'answer' && !askedSecret,
          askedSecret,
          hasProgress: true,
          endedAt: null,
        })))
        if (flight) {
          stopClock(flight)
          flight.occupying = false
          pump()
        }
        remindCustomer(run, event.kind, event.requestId, flight)
        return
      case 'resolved':
        if (!isAwaiting(run)) return
        await record(replaceRun(state, runId, (item) => ({ ...item, status: 'running', pendingRequestId: null })))
        resumeFlight(run, false).attended = true
        return
      case 'completed':
        if (!inTurn) return
        await finishCompleted(run, event.text, event.costLabel ?? null, event.stillOpen)
        // 不把回答的内容放进通知：锁屏、投屏时别人也看得到。
        if (run.notifyOnCompletion) notify(run, 'completed', '已完成')
        return
      case 'stopped':
      case 'failed':
        if (inTurn) await finishTurn(run, event)
    }
  }

  async function finishTurn(run: StoredRun, event: TurnEndEvent): Promise<void> {
    const { runId } = run
    const flight = flights.get(runId)
    if (flight && flight.outcome !== 'accepted' && (run.status === 'sending' || run.status === 'running')) {
      // 发送的结果还没轮到记。说不准发没发出去的也会先报一声「没做成」，照那个写就会给「重试」，再扣一次。
      flight.earlyEnd = event
      if (flight.outcome !== 'timed-out') return
    }
    if (event.stillOpen || flight?.outcome === 'timed-out') {
      if (event.type === 'failed') await finishUnconfirmed(runId, event.stillOpen === true)
      else {
        await record(replaceRun(state, runId, (item) => ({
          ...item, status: 'unconfirmed', hasProgress: true, pendingRequestId: null, endedAt: isoNow(),
        })))
        if (event.stillOpen) holdPlace(runId, flight)
        else land(runId)
      }
      return
    }
    if (event.hasProgress) state = replaceRun(state, runId, (item) => ({ ...item, hasProgress: true }))
    if (event.type === 'failed') await finishFailed(runId, event.reason)
    else {
      await record(replaceRun(state, runId, (item) => ({ ...item, status: 'stopped', pendingRequestId: null, endedAt: isoNow() })))
      land(runId)
    }
  }

  async function haltRun(run: StoredRun): Promise<void> {
    if (run.status === 'paused') {
      // 早就停下了，只是还等着客户处理。
      await record(replaceRun(state, run.runId, (item) => ({ ...item, status: 'stopped', pauseReason: null })))
      return
    }
    // 先停再记：停的时候对话那边会报一声「已停止」，跟这里记的是同一件事。
    if (!await stopRunning(run)) return
    await record(replaceRun(state, run.runId, (item) => ({ ...item, status: 'stopped', pendingRequestId: null, endedAt: isoNow() })))
    land(run.runId)
  }

  async function haltTask(taskId: string, match: (run: StoredRun) => boolean): Promise<void> {
    for (const run of state.runs.filter((item) => item.taskId === taskId && match(item))) await haltRun(run)
  }

  async function resolveDraftFolder(folderId: string | null, current: AutomationFolder | null): Promise<AutomationFolder | null> {
    if (folderId === null) return null
    if (current?.folderId === folderId) return current
    const folder = await host.resolveFolder(lease, folderId)
    if (!folder) throw new AutomationError('INVALID_INPUT', '文件夹找不到了，请重新选择。')
    return folder
  }

  function armTask(task: StoredTask): void {
    if (task.enabled && !closed) scheduler.arm(task.taskId, { schedule: task.schedule, after: task.after, before: task.before })
    else scheduler.cancel(task.taskId)
  }

  let loading: Promise<void> | null = null
  let loadFailures = 0
  let restored = false
  let newer = false
  let cancelReload = () => {}

  async function load(startOver: boolean): Promise<void> {
    const loaded = await store.read(owner).catch((error: unknown) => {
      if (startOver && error instanceof AutomationStoreError && error.code === 'STORAGE_DAMAGED') return null
      throw error
    })
    if (closed) return
    if (!loaded) {
      // 存成了才算重新开始。
      await saveHalted({ tasks: [], runs: [] })
      return
    }
    const endedAt = isoNow()
    const { tasks, runs } = loaded.restored ? settleRestored(loaded, now()) : loaded
    // 过期期间错过的时间点不补发。和清掉标记一起保存，原来已经领过的时间点不能往回拨。
    await record({
      tasks: onExpirySaved || loaded.skipCatchUp
        ? tasks.map((task) => task.enabled && task.after < signedInAt ? { ...task, after: signedInAt } : task)
        : tasks,
      runs: runs.map((run) => interruptRun(run, 'app-restarted', endedAt)),
    })
    if (loaded.restored && !restored) {
      restored = true
      announceFile('restored', '任务文件损坏，已恢复上一次保存的内容')
    }
    for (const task of state.tasks) armTask(task)
  }

  /** 读失败的（比如正被别的软件占着）过一会儿再读，客户打开页面时也再读一次。读到以前不许写，免得把原来的冲掉。 */
  function ready(startOver = false): Promise<void> {
    if (loading) return loading
    cancelReload()
    const own = enqueue(() => load(startOver))
    loading = own
    own.catch((error: unknown) => {
      loading = null
      if (closing) return
      environment.onError(error)
      loadFailures += 1
      // 新版本写的，更新以前再读多少次也一样：马上说一次，不再每分钟读。
      if (error instanceof AutomationStoreError && error.code === 'STORAGE_NEWER') {
        if (!newer) announceFile('load', '任务由新版本保存，更新星芒 AI 后才会运行')
        newer = true
        return
      }
      // 头一次多半自己会好，第二次还不行才打扰客户，只提醒一次。
      if (loadFailures === 2) announceFile('load', '任务读取失败，暂时不会运行')
      cancelReload = setTimer(() => void ready().catch(() => undefined), RELOAD_DELAY_MS)
    })
    return own
  }

  function announceFile(step: 'load' | 'restored', body: string): void {
    try {
      host.notify({ key: `${step}:${owner.realmId}:${owner.userId}`, kind: 'failed', title: '自动任务', body, conversationId: null })
    } catch (error) {
      environment.onError(error)
    }
  }

  void ready().catch(() => undefined)

  async function startOver(): Promise<void> {
    // 正在自动重读的先等它读完。那一次读得出来，就用不着重新开始。
    await loading?.catch(() => undefined)
    await ready(true)
  }

  /** 改动前先等读完；读失败的一律报那个错，不能在空的上面保存，把原来的冲掉。 */
  async function mutate<T>(work: () => Promise<T>): Promise<T> {
    await ready()
    return enqueue(async () => {
      assertOpen()
      return work()
    })
  }

  const closingReceipts = new Map<string, TurnReceipt>()
  const waitingForReceipt = new Map<string, () => void>()

  async function stopForAccountChange(
    conversationId: string, flight: Flight, expired: boolean, transitionSettled?: Promise<void>,
  ): Promise<boolean> {
    if (!closingReceipts.has(conversationId)) {
      // 换人和过期都会先让原登录失效。停止请求被拒时仍要收原来那一轮的回执，
      // 对话可能已经答完，只是在等工具关掉。两边合用原来的停止时限。
      const stopping = new Promise<boolean>(resolve => {
        waitingForReceipt.set(conversationId, () => resolve(false))
        void conversations.stop({ lease, conversationId }).then(result => {
          if (!expired && result !== 'unconfirmed') resolve(true)
        }).catch(environment.onError)
      })
      // 主动切换结束时对话已经收尾。没收到回执也不能再挡着下一个账号。
      const settled = transitionSettled ? Promise.race([stopping, transitionSettled]) : stopping
      if (await withDeadline(settled, STOP_TIMEOUT_MS, false)) return true
    }
    const receipt = closingReceipts.get(conversationId)
    return receipt?.type === 'stopped' && !receipt.stillOpen && flight.outcome === 'accepted'
  }

  const unsubscribe = conversations.subscribe((event) => {
    // 收尾本身就在写盘队列里等。回执得直接交给它，不能排在它后面。
    if (closing) {
      if (event.type === 'completed' || event.type === 'failed' || event.type === 'stopped') {
        closingReceipts.set(event.conversationId, event)
        waitingForReceipt.get(event.conversationId)?.()
      }
      return
    }
    void enqueue(() => applyEvent(event)).catch(environment.onError)
  })

  return {
    owner,
    getLease: () => lease,
    renew: (next) => { lease = next },
    ready: () => ready(),
    startOver,
    refresh: () => enqueue(() => settleAnswered(() => true)),
    getState: () => state,
    wasRestored: () => restored,
    createTask: (draft) => mutate(async () => {
      assertDraft(draft)
      if (state.tasks.length >= AUTOMATION_LIMITS.tasks) {
        throw new AutomationError('LIMIT_REACHED', `最多创建 ${AUTOMATION_LIMITS.tasks} 个自动任务。`)
      }
      const task: StoredTask = {
        taskId: randomUUID(),
        revision: 1,
        templateId: draft.templateId,
        title: normalizeTitle(draft.title, draft.content),
        content: draft.content.trim(),
        schedule: draft.schedule,
        enabled: true,
        providerId: draft.providerId,
        folder: await resolveDraftFolder(draft.folderId, null),
        notifyOnCompletion: draft.notifyOnCompletion,
        after: localSlot(now()),
        failures: 0,
      }
      await save({ ...state, tasks: [...state.tasks, task] })
      armTask(task)
      return viewTask(task.taskId)
    }),
    updateTask: (taskId, revision, draft) => mutate(async () => {
      assertDraft(draft)
      const task = findTask(taskId)
      if (task.revision !== revision) throw new AutomationError('STALE_REVISION', '任务内容刚刚变了，请重新打开后修改。')
      const rescheduled = JSON.stringify(task.schedule) !== JSON.stringify(draft.schedule)
      const next: StoredTask = {
        ...task,
        revision: revision + 1,
        title: normalizeTitle(draft.title, draft.content),
        content: draft.content.trim(),
        schedule: draft.schedule,
        providerId: draft.providerId,
        folder: await resolveDraftFolder(draft.folderId, task.folder),
        notifyOnCompletion: draft.notifyOnCompletion,
        ...(rescheduled ? { after: localSlot(now()), before: undefined } : {}),
      }
      await save(replaceTask(state, taskId, () => next))
      armTask(next)
      return viewTask(taskId)
    }),
    setEnabled: (taskId, enabled) => mutate(async () => {
      const task = findTask(taskId)
      if (task.enabled !== enabled) {
        const next: StoredTask = { ...task, enabled, revision: task.revision + 1, after: localSlot(now()), before: undefined, failures: 0 }
        // 重新启用就是不再等那一次了，不然它还挡着，到点又不跑。
        await (enabled ? save : saveHalted)({
          ...replaceTask(state, taskId, () => next),
          runs: state.runs.map((run) => (enabled && run.taskId === taskId && run.status === 'paused'
            ? { ...run, status: 'stopped', pauseReason: null } : run)),
        })
        armTask(next)
        if (!enabled) await haltTask(taskId, isBusy)
      }
      return viewTask(taskId)
    }),
    removeTask: (taskId) => mutate(async () => {
      const task = findTask(taskId)
      const index = state.tasks.indexOf(task)
      await saveHalted({ ...state, tasks: state.tasks.filter((item) => item !== task) })
      scheduler.cancel(taskId)
      removed.set(taskId, { task, index })
      await haltTask(taskId, (run) => isActive(run) || run.status === 'paused')
      return null
    }),
    restoreTask: (taskId) => mutate(async () => {
      const entry = removed.get(taskId)
      if (!entry) throw new AutomationError('TASK_NOT_FOUND', '任务找不到了。')
      const task = { ...entry.task, after: localSlot(now()), before: undefined }
      const tasks = [...state.tasks]
      tasks.splice(entry.index, 0, task)
      await save({ ...state, tasks })
      removed.delete(taskId)
      armTask(task)
      return viewTask(taskId)
    }),
    tryTask: (clientRequestId, taskId, draft) => mutate(async () => {
      assertRequestId(clientRequestId)
      const known = state.runs.find((run) => run.requestIds.includes(clientRequestId))
      if (known) return toRunView(known)
      assertDraft(draft)
      const task = taskId === null ? null : findTask(taskId)
      if (state.runs.some((run) => run.taskId === taskId && isActive(run))) {
        throw new AutomationError('ALREADY_RUNNING', '上一次还没结束，请稍后再试。')
      }
      const run = buildRun({
        task,
        title: normalizeTitle(draft.title, draft.content),
        content: draft.content.trim(),
        providerId: draft.providerId,
        folder: await resolveDraftFolder(draft.folderId, task?.folder ?? null),
        notifyOnCompletion: draft.notifyOnCompletion,
        trigger: 'trial',
        requestId: clientRequestId,
        scheduledFor: null,
      })
      await save({ ...state, runs: [run, ...state.runs] })
      launch(run, true)
      return viewRun(run.runId)
    }),
    continueRun: (clientRequestId, runId) => mutate(async () => {
      assertRequestId(clientRequestId)
      const run = findRun(runId)
      if (run.requestIds.includes(clientRequestId)) return toRunView(run)
      if (state.runs.some((item) => item.requestIds.includes(clientRequestId))) {
        throw new AutomationError('INVALID_INPUT', '操作已失效，请重试。')
      }
      if (resolveResume(run) === null) throw new AutomationError('NOT_RESUMABLE', '这一次不能继续，请进入对话查看。')
      if (state.runs.some((item) => item !== run && item.taskId === run.taskId && isActive(item))) {
        throw new AutomationError('ALREADY_RUNNING', '这个任务正在运行。')
      }
      await save(replaceTask(replaceRun(state, runId, (item) => ({
        ...item, status: 'queued', failureReason: null, pauseReason: null, endedAt: null,
        requestIds: [...item.requestIds, clientRequestId],
      })), run.taskId, (task) => ({ ...task, failures: 0 })))
      launch(findRun(runId), true)
      return viewRun(runId)
    }),
    stopRun: (runId) => mutate(async () => {
      const run = findRun(runId)
      if (isActive(run) || run.status === 'paused') await haltRun(run)
      return viewRun(runId)
    }),
    async declineRequest(runId, requestId) {
      const conversationId = await mutate(async () => {
        const run = findRun(runId)
        return run.status === 'awaiting-confirmation' && run.pendingRequestId === requestId ? run.conversationId : null
      })
      // 不在队里等：对话那边不回应时，不能把后面的和换账号一起堵住。
      const declined = conversationId !== null
        && await withDeadline(conversations.decline({ lease, conversationId, requestId }), STOP_TIMEOUT_MS, null)
      if (declined === null) throw new AutomationError('OPERATION_FAILED', '没有收到回应，请进入对话处理。')
      if (!declined) throw new AutomationError('REQUEST_EXPIRED', '这一项已经处理过了。')
      return mutate(async () => viewRun(runId))
    },
    rememberAnswer: (runId, text) => mutate(async () => {
      const run = findRun(runId)
      const line = rememberedLine(text)
      if (!run.canRemember || !run.taskId || !line) throw new AutomationError('INVALID_INPUT', '这一项不能写入任务内容。')
      const task = findTask(run.taskId)
      if (task.content.endsWith(line)) return viewTask(task.taskId)
      if (task.content.length + line.length > AUTOMATION_LIMITS.contentLength) {
        throw new AutomationError('LIMIT_REACHED', '任务内容已满，请先精简。')
      }
      await save(replaceTask(state, task.taskId, (item) => ({ ...item, content: item.content + line, revision: item.revision + 1 })))
      return viewTask(task.taskId)
    }),
    forgetAnswer: (runId, text) => mutate(async () => {
      const task = findTask(findRun(runId).taskId ?? '')
      const line = rememberedLine(text)
      if (!line || !task.content.endsWith(line)) throw new AutomationError('STALE_REVISION', '任务内容已经修改，请手动删除。')
      await save(replaceTask(state, task.taskId, (item) => ({ ...item, content: item.content.slice(0, -line.length), revision: item.revision + 1 })))
      return viewTask(task.taskId)
    }),
    wake: () => scheduler.wake(),
    resumed: () => scheduler.resumed(),
    async close(cause, transitionSettled) {
      if (closing) return
      // 立即挡住新的发送，已在队列里的回执仍要记完，免得把已完成的任务当成可以重试。
      closing = true
      scheduler.dispose()
      cancelReload()
      for (const flight of flights.values()) {
        flight.controller.abort()
        stopClock(flight)
      }
      waiting.length = 0
      await enqueue(async () => {
        closed = true
        for (const flight of flights.values()) stopClock(flight)
        const active = state.runs.filter(isActive)
        const stopped = new Set<string>()
        await Promise.all(active.map(async (run) => {
          const { conversationId, runId } = run
          const flight = flights.get(runId)
          const confirmed = cause !== 'app-restarted' && conversationId && run.status !== 'queued' && flight
            ? await stopForAccountChange(conversationId, flight, cause === 'account-expired', transitionSettled)
            : await stopConversation(conversationId)
          if (confirmed) stopped.add(runId)
        }))
        unsubscribe()
        const endedAt = isoNow()
        // 跟其余收尾状态一次写盘，沿用平时的摘要和保密规则。
        let settled = state
        for (const run of active) {
          if (!run.conversationId || run.status === 'queued') continue
          const receipt = closingReceipts.get(run.conversationId)
          if (receipt?.type === 'completed') settled = buildCompletedState(settled, run, receipt.text, receipt.costLabel ?? null, endedAt)
        }
        closingReceipts.clear()
        waitingForReceipt.clear()
        // 确认停下的写「已停止」，没等到回应的才写「结果未确认」。
        const skipCatchUp = cause === 'account-expired' && state.tasks.some((task) => task.enabled)
        const reason = cause === 'account-expired' ? 'account-switched' : cause
        if (active.length > 0 || skipCatchUp) {
          await record({
            ...settled,
            ...(skipCatchUp ? { skipCatchUp } : {}),
            runs: settled.runs.map((run) => {
              if (run.status === 'running' && stopped.has(run.runId)) {
                return { ...run, status: 'stopped', failureReason: reason, hasProgress: true, endedAt }
              }
              // 批准跟着进程失效，但仅凭批准消失还不能说工具已经关掉。
              if (cause !== 'app-restarted' && run.status === 'awaiting-confirmation' && !stopped.has(run.runId)) {
                return { ...run, status: 'unconfirmed', hasProgress: true, pendingRequestId: null, endedAt }
              }
              return interruptRun(run, reason, endedAt)
            }),
          })
        }
        flights.clear()
      })
    },
  }
}

export function countAttention(state: AutomationState): number {
  return state.runs.filter(needsCustomer).length
}

export function countBusy(state: AutomationState): number {
  return state.runs.filter(isBusy).length
}
