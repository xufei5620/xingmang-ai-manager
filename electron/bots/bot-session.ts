import { randomUUID } from 'node:crypto'
import { awakeCheckIntervalMs, createAwakeClock } from '../awake-deadline'
import { localSlot, type SlotMark } from '../automations/schedule'
import { createTaskScheduler, type DueTask, type DueTaskOutcome, type TaskSchedulerOptions } from '../automations/scheduler'
import type { UnattendedRateLimiter } from '../automations/unattended-rate-limiter'
import { matchNetworkFailureMessage } from '../network-failure'
import type { RealmAccountOwner } from '../realm-account'
import { relayQuotaFailureMessages } from '../relay-quota-failure'
import { CHAT_MODEL_UNAVAILABLE_MESSAGE } from '../ui-bridge/core/chat-contract'
import { UnattendedModelError, type UnattendedModelClient } from '../unattended-model/client'
import type { BotEngine, EngineContext, FinishedRun } from './bot-engine'
import { BotRequestError, BotStepError } from './bot-errors'
import { invalid } from './bot-input'
import { archiveTidy, botLimits, hasUnsettledTidy, pushHistory, subscriptionStopDetail, type StoredBot, type StoredDraft, type StoredRun, type StoredTidy } from './bot-schema'
import { BotRecordError, type BotStore } from './bot-store'
import { describeTidy, isSetUp, type BotActivity } from './bot-view'
import type { CompanionKind, CompanionRunOutcome, CompanionRunRecord, CompanionStopReason } from './contract'
import { rewindAnswer } from './custom-engine'
import { hasUnsavedOutput } from './outputs'
import { createClaimMark, locateMove, restoreMoves, runMoves, type MoveJournal } from './tidy-moves'

export interface BotSessionOptions {
  readonly owner: RealmAccountOwner
  /** 还是不是开始时的那个账号、那一次登录。 */
  readonly isCurrent: () => boolean
  readonly store: BotStore
  readonly model: Pick<UnattendedModelClient, 'complete'>
  readonly limiter: UnattendedRateLimiter
  readonly engines: Readonly<Partial<Record<CompanionKind | 'describe', BotEngine>>>
  readonly isEnabled: () => boolean
  readonly now: () => Date
  readonly timers?: Pick<TaskSchedulerOptions, 'setTimer' | 'startDelay'>
  readonly onReadIssues: (unreadable: number, newerVersion: number) => void
  readonly onChange: (botId: string) => void
  readonly onError: (error: unknown) => void
}

/** 仅在本次登录内保留，不能把未能写入的内容交给界面或日志。 */
export interface PendingBotSave {
  readonly notice: { readonly id: string; readonly message: string }
  readonly snapshot: StoredBot
  readonly stage: 'answer' | 'result'
  readonly previous: Pick<StoredRun, 'runId' | 'startedAt' | 'phase'>
}

export interface LiveBot {
  bot: StoredBot
  activity: BotActivity | null
  selecting: boolean
  pendingSave?: PendingBotSave
  /** 重新打开软件以后还没答的那个问题。 */
  readonly restoredQuestion: string | null
}

interface ActiveWork {
  readonly controller: AbortController
  readonly kind: 'run' | 'files'
  tooLong: boolean
  done: Promise<void>
}

interface Entry extends LiveBot {
  active: ActiveWork | null
  /** 文件已经停下，收尾没写成。不能丢掉最后新建的目录和逐个文件的真实结果。 */
  pendingTidy?: StoredTidy
  queue: Promise<unknown>
  cancelRemoval?: () => void
  readonly requests: Map<string, string>
  armed: string | null
}

class DueChangedError extends Error {}

function saveMessage(error: unknown): string {
  const code = error && typeof error === 'object' && 'code' in error ? error.code : null
  return code === 'ENOSPC' || code === 'EDQUOT'
    ? '空间不够，回答还没存下，清出空间后点「重新保存」'
    : '回答还没存下，请检查磁盘空间和写入权限后点「重新保存」'
}

function requireSaved(entry: Entry): void {
  if (entry.pendingSave) throw new BotRequestError('OPERATION_FAILED', entry.pendingSave.notice.message)
}

const maximumRunMs = 60 * 60_000
const undoMs = 60_000
const progressEveryMs = 100

export function removalDeadline(removedAt: string): number {
  return Date.parse(removedAt) + undoMs
}

function restorePreset(bot: StoredBot): StoredBot {
  if (bot.kind === 'custom') return bot
  // 文件数只说明清点时的情况。Mac 重开不预读目录，不能把上次的零当成现在仍然为空。
  if (bot.preset) return bot.preset.tidyFileCount === null ? bot : { ...bot, preset: { ...bot.preset, tidyFileCount: null } }

  // 旧版填主题、选目录都会写 after，甚至会自动跑过。只有客户改设置才会改变默认时间或频率。
  // 整理默认选创建当天的星期几，存档里没有创建日期，不能只凭星期几推断。
  const { frequency, time } = bot.schedule
  const changed = bot.kind === 'news' ? frequency !== 'daily' || time !== '08:00' : frequency !== 'weekly' || time !== '09:00'
  const scheduled = bot.after !== null && isSetUp(bot)
  if (scheduled && changed) return { ...bot, preset: { tidyFileCount: null } }
  const joined = isSetUp(bot) || bot.last || bot.run || bot.history.length > 0
  return {
    ...bot, after: null, before: null,
    ...(joined && { preset: { tidyFileCount: null, ...(scheduled && { scheduleNeedsConfirmation: true }) } }),
  }
}

function startTimer(callback: () => void, delayMs: number): () => void {
  const timer = setTimeout(callback, delayMs)
  timer.unref()
  return () => clearTimeout(timer)
}

/** 说停就停，不等那一头反应过来。 */
function untilAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    function onAbort(): void {
      reject(signal.reason)
    }
    if (signal.aborted) onAbort()
    signal.addEventListener('abort', onAbort, { once: true })
    work.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort))
  })
}

function isFinished(value: object): value is FinishedRun {
  return 'outcome' in value
}

/** 这里只处理确定没发出或被明确拒绝的请求。摘要会进历史和通知，只用认得出的本地提示。 */
function describeRequestFailure(error: UnattendedModelError): string {
  if (error.reason === 'signed-out') return '请求未发出，请重新登录后重试'
  if (error.reason === 'canceled') return '请求已取消，如需继续请重新运行'
  if (error.message === relayQuotaFailureMessages.keyLimit) {
    const stage = error.kind === 'rejected' ? 'AI 服务未接受请求' : '请求未发出'
    return `${stage}。${relayQuotaFailureMessages.keyLimit}`
  }
  const network = matchNetworkFailureMessage(error.message)
  if (network) return network
  if (error.kind === 'rejected') return 'AI 服务未接受请求，请稍后重试'
  switch (error.message) {
    case '暂时无法连接 AI 服务，请稍后重试':
    case '无法连接 AI 服务，请检查网络后重试':
      return '未能连接 AI 服务，请检查网络后重试'
    case '无法准备所选分组，请检查登录状态和密钥':
      return '请求未发出，请检查登录状态后重试'
    case '无法保存运行记录，本次未发送':
      return '运行记录未能保存，请检查磁盘空间后重试'
    case '材料过长，请减少':
      return '请求未发出，请减少材料后重试'
    default:
      return '请求未发出，请稍后重试'
  }
}

/** 客户还没处理完眼前这一份，到点了也先不跑。 */
function describeWaiting({ tidy, question, stopReason }: StoredBot): string | null {
  if (question && stopReason === null) return '未运行，上次待回答'
  if (hasUnsettledTidy(tidy)) return '未运行，上次整理记录待保存'
  return tidy?.phase === 'awaiting-confirmation' || (tidy?.phase === 'moved' && tidy.notMoved.length > 0) ? '未运行，上次待确认' : null
}

function settleInterruptedMoves(tidy: StoredTidy): StoredTidy {
  const { journal } = tidy
  if (!journal) return { ...tidy, phase: 'awaiting-confirmation' }
  const reason = '上次中断，未处理'
  const places = journal.moves.map((move) => ({ fileId: move.fileId, name: move.name, place: locateMove(journal, move) }))
  if (tidy.phase === 'moving') return { ...tidy, phase: 'moved', notMoved: places.filter(({ place }) => place !== 'moved').map(({ fileId, name }) => ({ fileId, name, reason })) }
  const neverMoved = new Set(tidy.notMoved.map(({ fileId }) => fileId))
  return { ...tidy, phase: 'restored', notRestored: places.filter(({ fileId, place }) => place !== 'home' && !neverMoved.has(fileId)).map(({ fileId, name }) => ({ fileId, name, reason })) }
}

/** 草稿这一次没做成。上一次试出来的还在，就还能看、还能启用。 */
function failDraft(bot: StoredBot, draft: StoredDraft, message: string): StoredBot {
  const failedAt = draft.phase === 'writing' ? 'writing' : 'trying'
  const phase = failedAt === 'trying' && bot.result ? 'reviewing' : 'failed'
  return { ...bot, run: null, last: phase === 'reviewing' ? bot.last : null, failures: null, draft: { ...draft, revision: draft.revision + 1, phase, failedAt, failureMessage: message.slice(0, 200) } }
}

function describeRun(bot: StoredBot, run: StoredRun, outcome: CompanionRunOutcome, summary: string): CompanionRunRecord {
  return { runId: run.runId, companionId: bot.botId, outcome: run.late && outcome === 'completed' ? 'completed-late' : outcome, scheduledFor: run.scheduledFor, startedAt: run.startedAt, summary: summary.slice(0, 200) }
}

interface RunFailure {
  stopReason: CompanionStopReason | null
  step: string
  summary: string
  detail?: string
}

function failedRun(bot: StoredBot, { stopReason, step, summary, detail }: RunFailure): StoredBot {
  const count = bot.failures?.step === step ? bot.failures.count + 1 : 1
  const reason = stopReason ?? (count >= 3 ? 'failed-repeatedly' : null)
  const run = bot.run!
  if (bot.draft) {
    const message = stopReason !== 'result-unknown' ? summary
      : detail ? `${detail}还没收到 AI 的回复，重试可能再次扣费` : `${summary}，本次可能已经扣费`
    return failDraft({ ...bot, stopReason, stopDetail: detail ?? null }, bot.draft, message)
  }
  const rewound = stopReason === null ? rewindAnswer(bot) : null
  if (rewound) return { ...rewound, stopDetail: `${step}：${summary}`.slice(0, 200), last: describeRun(bot, run, 'failed', summary) }
  // 额度恢复后点继续，仍用上次确认过的材料。
  const keepsRun = reason === 'insufficient-balance' || reason === 'subscription-limit'
    || reason === 'ai-unavailable' || reason === 'result-unknown' || reason === 'ran-too-long'
  return {
    ...bot, stopReason: reason, stopDetail: stopReason === null ? `${step}：${summary}`.slice(0, 200) : detail ?? null,
    failures: stopReason === null ? { step, count } : bot.failures,
    last: describeRun(bot, run, 'failed', summary),
    run: keepsRun ? run : null, question: null,
  }
}

/** 一个账号登录期间的全部 Bot。退出或换账号就整个作废，晚到的结果不写。 */
export function createBotSession(options: BotSessionOptions) {
  const { owner, store, engines, now, onChange, onError } = options
  const entries = new Map<string, Entry>()
  const setTimer = options.timers?.setTimer ?? startTimer
  // 注入的定时器跟随调度器的钟。实际运行用单调时钟，调系统日期不影响运行时限。
  const monotonicNow = options.timers?.setTimer ? () => now().getTime() : () => performance.now()
  let resumedAt = -Infinity
  const cleanups = new Set<() => void>()
  let disposed = false
  let readIssues: { unreadable: number; newerVersion: number } | undefined
  const scheduler = createTaskScheduler({ ...options.timers, now, onDue: claimDue, onClockCorrected, onError })

  function isCurrent(): boolean {
    return !disposed && options.isCurrent()
  }

  function assertCurrent(): void {
    if (!isCurrent()) throw new BotRequestError('ACCOUNT_SWITCHED', '账号刚刚切换，请重试')
  }

  function find(botId: string): Entry {
    assertCurrent()
    const entry = entries.get(botId)
    if (!entry || entry.bot.removedAt !== null) throw new BotRequestError('COMPANION_NOT_FOUND', '这个 Bot 已不存在')
    return entry
  }

  function arm(entry: Entry): void {
    const { bot } = entry
    const wanted = bot.after !== null && bot.removedAt === null && !bot.draft && !bot.paused && isSetUp(bot)
      && !entry.pendingSave && !hasUnsavedOutput(bot) && !hasUnsettledTidy(bot.tidy) && (bot.stopReason === null || bot.stopReason === 'customer')
    const next = wanted ? JSON.stringify([bot.schedule, bot.after, bot.before]) : null
    if (next === entry.armed) return
    entry.armed = next
    if (next === null) scheduler.cancel(bot.botId)
    else scheduler.arm(bot.botId, { schedule: bot.schedule, after: bot.after!, ...(bot.before === null ? {} : { before: bot.before }) })
  }

  async function onClockCorrected(botId: string, { after, before }: SlotMark): Promise<void> {
    const entry = entries.get(botId)
    if (entry) {
      const armed = entry.armed
      await update(entry, (bot) => !armed || entry.armed !== armed ? bot : { ...bot, after, before: before ?? null })
    }
  }

  /** 当天暂停再恢复、撤销删除，也不能把首次自动运行提前到今天。 */
  function rearmed(bot: StoredBot): Pick<StoredBot, 'after' | 'before'> {
    if (bot.after === null) return { after: null, before: null }
    const current = localSlot(now())
    return { after: bot.kind !== 'custom' && bot.after > current ? bot.after : current, before: null }
  }

  function enqueue(entry: Entry, work: () => Promise<void>): Promise<void> {
    const next = entry.queue.catch(() => undefined).then(work)
    entry.queue = next
    return next
  }

  /** 同一个 Bot 的改动一个接一个，重新保存也不能越过正在写的那一笔。 */
  function queueWrite(entry: Entry, write: () => Promise<void>): Promise<void> {
    return enqueue(entry, () => {
      assertCurrent()
      return write()
    })
  }

  /** 写成了才更新当前记录。付费回答和处理好的结果都不能被下一笔覆盖。 */
  async function update(entry: Entry, change: (bot: StoredBot) => StoredBot, stage?: PendingBotSave['stage']): Promise<void> {
    // 重存时点过的旧操作即使排到重存成功以后，也不再改这份记录。
    requireSaved(entry)
    return queueWrite(entry, async () => {
      requireSaved(entry)
      const bot = change(entry.bot)
      if (bot === entry.bot) return
      try {
        await store.save(owner, bot, isCurrent)
      } catch (error) {
        if (error instanceof BotRecordError) throw error
        if (stage && !bot.draft && entry.bot.run && isCurrent() && entry.active?.kind === 'run') {
          const { runId, startedAt, phase } = entry.bot.run
          entry.pendingSave = {
            notice: { id: randomUUID(), message: saveMessage(error) }, snapshot: bot, stage,
            previous: { runId, startedAt, phase },
          }
          arm(entry)
        }
        throw error
      }
      entry.bot = bot
      if (disposed) return
      arm(entry)
      onChange(bot.botId)
    })
  }

  /** 重新登录也只剩原来那一分钟。撤销可能正在写盘，排到这一笔才核对是否该删。 */
  function scheduleRemoval(entry: Entry, removedAt: string): Promise<void> | void {
    const { botId } = entry.bot
    function expire(): Promise<void> {
      return enqueue(entry, async () => {
        if (!isCurrent() || entries.get(botId) !== entry || entry.cancelRemoval !== cancel || entry.bot.removedAt !== removedAt) return
        entry.cancelRemoval = undefined
        await store.remove(owner, botId).catch(onError)
        entries.delete(botId)
      })
    }
    const left = removalDeadline(removedAt) - now().getTime()
    const cancel = left > 0 ? setTimer(expire, Math.min(left, undoMs)) : undefined
    entry.cancelRemoval = cancel
    if (!cancel) return expire()
  }

  function show(entry: Entry, activity: BotActivity | null): void {
    entry.activity = activity
    if (!disposed) onChange(entry.bot.botId)
  }

  function noteRequest(entry: Entry, requestId: string, action: string): boolean {
    const known = entry.requests.get(requestId)
    if (known !== undefined && known !== action) throw invalid()
    entry.requests.set(requestId, action)
    return known !== undefined
  }

  function savedRequests(entry: Entry): StoredBot['requests'] {
    return [...entry.requests].slice(-botLimits.requests).map(([id, action]) => ({ id, action }))
  }

  function begin(entry: Entry, kind: ActiveWork['kind'], activity: BotActivity): ActiveWork {
    assertCurrent()
    requireSaved(entry)
    if (entry.active) throw new BotRequestError('ALREADY_RUNNING', '正在运行，请稍后再试')
    const active: ActiveWork = { controller: new AbortController(), kind, tooLong: false, done: Promise.resolve() }
    entry.active = active
    show(entry, activity)
    return active
  }

  function end(entry: Entry, active: ActiveWork): void {
    if (entry.active !== active) return
    entry.active = null
    show(entry, null)
  }

  function engineOf(bot: StoredBot): BotEngine | undefined {
    return engines[bot.draft?.phase === 'writing' ? 'describe' : bot.kind]
  }

  interface StartOptions {
    readonly due?: DueTask
    /** 从停下的那一次接着做，材料用冻结的那份。 */
    readonly resume?: boolean
    readonly change?: (bot: StoredBot) => StoredBot
  }

  /** 领号写进硬盘就返回，后面的接着跑。 */
  async function startRun(entry: Entry, { due, resume = false, change = (bot) => bot }: StartOptions = {}): Promise<void> {
    if (hasUnsettledTidy(entry.bot.tidy)) throw invalid('请先保存上次的文件整理记录')
    if (hasUnsavedOutput(entry.bot)) throw invalid('请先保存上次生成的表格，再运行')
    if (entry.selecting) throw invalid('请先确认文件夹')
    if (entry.bot.kind === 'custom' && !isSetUp(entry.bot)) throw invalid('请先选择要读取的文件')
    if (!options.isEnabled()) throw new BotRequestError('FEATURE_OFF', 'Bot 暂时不能运行，请稍后再试')
    const engine = engineOf(change(entry.bot))
    if (!engine) throw new BotRequestError('FEATURE_OFF', '这个 Bot 暂时不能运行')
    const armed = entry.bot
    const active = begin(entry, 'run', { step: 'running', processed: 0, progress: null })
    try {
      await update(entry, (previous) => {
        if (active.controller.signal.aborted) throw invalid('已停止')
        const waiting = due && (previous.schedule !== armed.schedule || previous.after !== armed.after || previous.paused || describeWaiting(previous) !== null)
        // 到点那一刻客户刚好改了时间、点了暂停，以客户的为准。
        if (waiting) throw new DueChangedError()
        const bot = change(resume ? previous : archiveTidy(previous))
        const kept = resume ? bot.run : null
        const startedAt = now().toISOString()
        const run: StoredRun = kept
          ? { ...kept, startedAt, ai: bot.ai, phase: kept.answer === null ? 'claimed' : 'answered' }
          : { runId: randomUUID(), trigger: due ? 'schedule' : 'customer', scheduledFor: due?.scheduledFor.toISOString() ?? null, late: due?.late ?? false, startedAt, phase: 'claimed', ai: bot.ai, frozen: null, answer: null, model: null }
        return {
          ...bot, run, last: null, history: bot.last && !bot.draft ? pushHistory(bot, bot.last, now().getTime()) : bot.history,
          question: kept ? bot.question : null, stopReason: null, stopDetail: null, failures: resume ? null : bot.failures, requests: savedRequests(entry),
          ...(due ? { after: due.slot } : resume ? rearmed(bot) : null),
        }
      })
    } catch (error) {
      end(entry, active)
      throw error
    }
    active.done = execute(entry, active, engine)
  }

  function limitRun(active: ActiveWork): () => void {
    const { signal } = active.controller
    if (signal.aborted) return () => undefined
    let sampledAt = monotonicNow()
    const clock = createAwakeClock({ now: () => sampledAt })
    let previous = 0
    let remaining = maximumRunMs
    let cancel = setTimer(check, awakeCheckIntervalMs)
    signal.addEventListener('abort', stop, { once: true })

    function check(): void {
      if (signal.aborted) return
      const resumed = resumedAt > sampledAt
      sampledAt = monotonicNow()
      const { awakeMs, woke } = clock.read()
      // 到期回调可能比唤醒通知先到。睡眠那一拍不能扣掉公共时钟补的十五秒，
      // 否则只剩几秒的 Bot 刚醒就会被叫停，后面的定时也会一起停下。
      if (!woke) remaining -= resumed ? sampledAt - resumedAt : awakeMs - previous
      previous = awakeMs
      if (remaining > 0) {
        cancel = setTimer(check, Math.min(awakeCheckIntervalMs, Math.ceil(remaining)))
        return
      }
      active.tooLong = true
      active.controller.abort()
    }

    function stop(): void {
      cancel()
      signal.removeEventListener('abort', stop)
    }
    return stop
  }

  async function execute(entry: Entry, active: ActiveWork, engine: BotEngine): Promise<void> {
    const { signal } = active.controller
    const cancelTimer = limitRun(active)

    /** 停下以后还在排队的写入一律不算。 */
    function advance(change: Partial<StoredRun>): Promise<void> {
      return update(entry, (bot) => {
        signal.throwIfAborted()
        return { ...bot, run: { ...bot.run!, ...change } }
      }, change.phase === 'answered' ? 'answer' : undefined)
    }
    function settle({ outcome, summary, changes, keepsRun = false }: FinishedRun): Promise<void> {
      return update(entry, (bot) => {
        signal.throwIfAborted()
        return { ...bot, ...changes, last: bot.draft?.phase === 'writing' ? null : describeRun(bot, bot.run!, outcome, summary), run: keepsRun ? bot.run : null, failures: null }
      }, entry.bot.run?.answer != null ? 'result' : undefined)
    }
    const context: EngineContext = {
      signal,
      report(progress) {
        if (entry.active === active) show(entry, { step: 'running', processed: 0, progress })
      },
    }

    let handedOver = false
    try {
      if (entry.bot.run!.answer === null) {
        if (entry.bot.run!.frozen === null) {
          const prepared = await engine.prepare(entry.bot, context)
          signal.throwIfAborted()
          if (isFinished(prepared)) {
            await settle(prepared)
            return
          }
          await advance({ frozen: prepared })
        }
        if (entry.bot.run!.trigger === 'schedule') {
          const shown = entry.activity?.progress ?? null
          await options.limiter.acquire({ signal, onQueued: () => show(entry, { step: 'queued', processed: 0, progress: null }) })
          signal.throwIfAborted()
          show(entry, { step: 'running', processed: 0, progress: shown })
        }
        const answer = await untilAborted(options.model.complete({
          family: entry.bot.run!.ai,
          messages: entry.bot.run!.frozen!.messages,
          signal,
          async onHandedOver({ model }) {
            await update(entry, (bot) => {
              signal.throwIfAborted()
              return { ...bot, question: null, run: { ...bot.run!, phase: 'handed-over', model } }
            })
            handedOver = true
          },
        }), signal)
        signal.throwIfAborted()
        // 花了钱换来的回复先存好再看，看的时候断电也不用再问一遍。
        await advance({ answer, phase: 'answered' })
      }
      const run = entry.bot.run!
      await settle(await engine.finish(entry.bot, { ...run, answer: run.answer! }, context))
    } catch (error) {
      // 客户停下的、换了账号的，由那一头写。
      if (isCurrent() && entry.active === active) {
        if (entry.pendingSave) onError(error)
        else await recordFailure(entry, active, error, handedOver).catch(onError)
      }
    } finally {
      cancelTimer()
      end(entry, active)
    }
  }

  /** 只认本次登录里眼前的这一份。结果已生成时直接存结果，避免再次生成文件。 */
  function saveAnswer(botId: string, saveAnswerId: string): Promise<void> {
    const entry = find(botId)
    return queueWrite(entry, async () => {
      const pending = entry.pendingSave
      if (!pending || pending.notice.id !== saveAnswerId || entry.active) throw invalid('这份回答已不在等待保存，请查看当前结果')
      const { snapshot } = pending
      let stage = pending.stage
      // 等清理空间期间错过的自动任务不补跑，免得刚点完保存就又发一次。
      let bot: StoredBot = { ...snapshot, ...rearmed(snapshot) }
      const engine = engineOf(bot)
      if (stage === 'answer' && (!engine || bot.run?.answer == null)) throw invalid()
      try {
        await store.save(owner, bot, isCurrent)
      } catch (error) {
        assertCurrent()
        if (!(error instanceof BotRecordError)) {
          onError(error)
          throw new BotRequestError('OPERATION_FAILED', saveMessage(error))
        }
        // 第一次可能在加密时就失败，补存时才知道超限。只保存失败记录，不再处理这份回答。
        bot = failedRun({ ...entry.bot, ...rearmed(entry.bot) }, recordRejection(error))
        stage = 'result'
        entry.pendingSave = { ...pending, stage, snapshot: bot }
        await store.save(owner, bot, isCurrent)
      }
      assertCurrent()
      entry.bot = bot
      delete entry.pendingSave
      arm(entry)
      if (stage === 'answer' && engine) {
        const active = begin(entry, 'run', { step: 'running', processed: 0, progress: null })
        active.done = execute(entry, active, engine)
      } else {
        onChange(botId)
      }
    })
  }

  function recordRejection(error: BotRecordError): RunFailure {
    return { stopReason: null, step: '保存结果', summary: error.message }
  }

  function classifyFailure(active: ActiveWork, error: unknown, handedOver: boolean, run: StoredRun | null): RunFailure {
    if (error instanceof BotRecordError) return recordRejection(error)
    // 只在等待回复时可能重复扣费。回复已存好、处理结果时超时，继续会直接用原回复。
    if (active.tooLong && handedOver && run?.answer === null) {
      return { stopReason: 'result-unknown', step: '等待 AI 回复', summary: '没有收到 AI 的回复', detail: '运行满 1 小时' }
    }
    if (active.tooLong) return { stopReason: 'ran-too-long', step: '运行', summary: '运行满 1 小时' }
    if (error instanceof UnattendedModelError) {
      if (error.kind === 'unknown') return { stopReason: 'result-unknown', step: '等待 AI 回复', summary: '没有收到 AI 的回复' }
      if (error.reason === 'insufficient-balance') return { stopReason: 'insufficient-balance', step: '请求 AI', summary: '余额不足' }
      if (error.reason === 'subscription-limit') {
        return { stopReason: 'subscription-limit', step: '请求 AI', summary: '订阅额度暂不可用', detail: subscriptionStopDetail }
      }
      if (error.reason === 'unavailable') return { stopReason: 'ai-unavailable', step: '请求 AI', summary: CHAT_MODEL_UNAVAILABLE_MESSAGE }
      return { stopReason: null, step: '请求 AI', summary: describeRequestFailure(error) }
    }
    if (error instanceof BotStepError) return { stopReason: error.reason === 'folder-unavailable' ? 'folder-unavailable' : null, step: error.step, summary: error.message }
    onError(error)
    return handedOver
      ? { stopReason: 'result-unknown', step: '等待 AI 回复', summary: '没有收到 AI 的回复' }
      : { stopReason: null, step: '运行', summary: '运行时出现问题' }
  }

  function recordFailure(entry: Entry, active: ActiveWork, error: unknown, handedOver: boolean): Promise<void> {
    const failure = classifyFailure(active, error, handedOver, entry.bot.run)
    return update(entry, (bot) => failedRun(bot, failure))
  }

  /** 马上停。整理到一半的等手上这一个文件搬完，把数字报准。 */
  async function halt(entry: Entry): Promise<void> {
    const { active } = entry
    if (!active) return
    active.controller.abort()
    if (active.kind === 'files') await active.done
    else end(entry, active)
  }

  function endRun(bot: StoredBot, summary: string): StoredBot {
    const asking = rewindAnswer(bot) ?? bot
    // 问到一半停下的，问题留着，客户随时能回来答。
    if (asking.question) return { ...asking, stopReason: 'customer', stopDetail: null, last: describeRun(bot, asking.run!, 'stopped', summary) }
    return bot.run ? { ...bot, run: null, last: describeRun(bot, bot.run, 'stopped', summary) } : bot
  }

  /** 已经停在那里等客户的，不改停下的原因：恢复以后还能接着做，也不会当成又停了一次。 */
  function endUnlessStopped(bot: StoredBot): StoredBot {
    return bot.stopReason === null || bot.stopReason === 'customer' ? endRun(bot, '已停止') : bot
  }

  async function claimDue(due: DueTask): Promise<DueTaskOutcome> {
    const entry = entries.get(due.taskId)
    if (!entry || !isCurrent()) return 'retry'
    if (entry.selecting || !entry.armed) return 'retry'
    // 打开软件时错过的昨天不再扣费。只推进这个预设的记录，不影响自建 Bot 和自动任务。
    if (entry.bot.kind !== 'custom' && due.slot.slice(0, 10) < localSlot(now()).slice(0, 10)) {
      const { armed } = entry
      await update(entry, (bot) => entry.armed === armed ? { ...bot, after: due.slot } : bot)
      return 'claimed'
    }
    const waiting = describeWaiting(entry.bot)
    if (entry.active || waiting !== null) {
      const { schedule, after } = entry.bot
      const [outcome, summary] = entry.active ? ['skipped-still-running', '上次任务未完成，已跳过'] as const : ['skipped-awaiting-customer', waiting!] as const
      await update(entry, (bot) => bot.paused || bot.schedule !== schedule || bot.after !== after ? bot : ({
        ...bot, after: due.slot,
        history: pushHistory(bot, { runId: randomUUID(), companionId: bot.botId, outcome, scheduledFor: due.scheduledFor.toISOString(), startedAt: null, summary }, now().getTime()),
      }))
      return 'claimed'
    }
    if (!options.isEnabled()) return 'retry'
    try {
      await startRun(entry, { due })
    } catch (error) {
      if (error instanceof DueChangedError) return 'retry'
      throw error
    }
    return 'claimed'
  }

  type FileWork = (journal: MoveJournal, signal: AbortSignal, onProgress: (processed: number) => void) => Promise<Partial<StoredTidy>>

  /** 同一份方案可以分几次继续、还原。旧的保存按钮不能替下一次操作收尾。 */
  async function saveTidyResult(entry: Entry, retry?: { planId: string; revision: number }): Promise<void> {
    await update(entry, (bot) => {
      const plan = bot.tidy
      if (!hasUnsettledTidy(plan) || (retry && (entry.active || plan.planId !== retry.planId || plan.revision !== retry.revision))) {
        throw new BotRequestError('STALE_REVISION', '整理记录已更新，请重新查看')
      }
      // 断电后核对一次位置即可。补存时即使文件已被挪走，也只写回核对过的那份结果。
      entry.pendingTidy ??= settleInterruptedMoves(plan)
      const tidy = entry.pendingTidy
      return {
        ...bot, tidy, last: bot.last && { ...bot.last, summary: describeTidy(tidy) },
        // 等待保存时错过的定时不能在点「重新保存」时补跑。
        ...(retry && rearmed(bot)),
      }
    })
    entry.pendingTidy = undefined
  }

  /** 搬动和还原共用：先写好要搬什么，再动文件，最后写结果。 */
  async function startFiles(entry: Entry, step: 'moving' | 'restoring', prepare: (tidy: StoredTidy) => StoredTidy, work: FileWork): Promise<void> {
    const active = begin(entry, 'files', { step, processed: 0, progress: null })
    try {
      await update(entry, (bot) => {
        const tidy = prepare(bot.tidy!)
        return { ...bot, tidy: { ...tidy, revision: tidy.revision + 1 } }
      })
    } catch (error) {
      end(entry, active)
      throw error
    }
    let shownAt = 0
    function onProgress(processed: number): void {
      const time = now().getTime()
      if (time - shownAt < progressEveryMs) entry.activity = { step, processed, progress: null }
      else {
        shownAt = time
        show(entry, { step, processed, progress: null })
      }
    }
    active.done = (async () => {
      try {
        const changes = await work(entry.bot.tidy!.journal!, active.controller.signal, onProgress)
        entry.pendingTidy = { ...entry.bot.tidy!, ...changes }
        await saveTidyResult(entry)
      } catch (error) {
        onError(error)
        // 临时写不了就再试一次。仍写不成时保留原清单，结束进度后显示「待保存」。
        if (isCurrent()) await saveTidyResult(entry).catch(onError)
      } finally {
        end(entry, active)
      }
    })()
  }

  function startMoves(entry: Entry): Promise<void> {
    return startFiles(entry, 'moving', (tidy) => {
      const names = new Map(tidy.folders.map(({ folderId, name }) => [folderId, name]))
      const journal: MoveJournal = tidy.journal ?? {
        root: tidy.root, startedAt: now().getTime(), claimMark: createClaimMark(), createdFolders: [],
        moves: tidy.files.flatMap(({ fileId, name, identity, targetFolderId }) => {
          const folderName = targetFolderId === null ? undefined : names.get(targetFolderId)
          return folderName === undefined ? [] : [{ fileId, name, identity, folderName, targetName: name, reserved: false }]
        }),
      }
      return { ...tidy, phase: 'moving', journal, notMoved: [] }
    }, async (journal, signal, onProgress) => {
      const report = await runMoves(journal, {
        signal, onProgress,
        save: (next) => update(entry, (bot) => ({ ...bot, tidy: { ...bot.tidy!, journal: next } })),
      })
      return { phase: 'moved', journal: report.journal, notMoved: report.problems }
    })
  }

  function startRestore(entry: Entry): Promise<void> {
    return startFiles(entry, 'restoring', (tidy) => ({ ...tidy, phase: 'restoring', notRestored: [] }), async (journal, signal, onProgress) => {
      // 本来就没搬成的，不算没还原。
      const neverMoved = new Set(entry.bot.tidy!.notMoved.map(({ fileId }) => fileId))
      const { problems } = await restoreMoves(journal, { signal, onProgress })
      return { phase: 'restored', notRestored: problems.filter(({ fileId }) => !neverMoved.has(fileId)) }
    })
  }

  /** 还原更早的那一次。眼前的方案不动。 */
  function startPastRestore(entry: Entry, planId: string): void {
    if (hasUnsettledTidy(entry.bot.tidy)) throw invalid('请先保存当前的文件整理记录')
    const { journal, neverMoved } = entry.bot.undo.find((past) => past.planId === planId)!
    const active = begin(entry, 'files', { step: 'restoring', processed: 0, progress: null })
    active.done = (async () => {
      try {
        const { problems } = await restoreMoves(journal, { signal: active.controller.signal, onProgress: () => undefined })
        const left = problems.filter(({ fileId }) => !neverMoved.includes(fileId)).length
        const restored = `已还原 ${journal.moves.length - neverMoved.length - left} 个文件`
        const summary = left > 0 ? `${restored}，${left} 个未还原` : restored
        await update(entry, (bot) => ({
          ...bot, undo: left > 0 ? bot.undo : bot.undo.filter((past) => past.planId !== planId),
          history: bot.history.map((record) => record.runId === planId ? { ...record, summary } : record),
        }))
      } catch (error) {
        onError(error)
      } finally {
        end(entry, active)
      }
    })()
  }

  function add(bot: StoredBot, restoredQuestion: string | null = null): Entry {
    const entry: Entry = { bot, activity: null, restoredQuestion, active: null, selecting: false, queue: Promise.resolve(), armed: null, requests: new Map(bot.requests.map(({ id, action }) => [id, action])) }
    entries.set(bot.botId, entry)
    return entry
  }

  /** 上次没走完的：没交出去的算中断，交出去的停下等客户，收到回复的接着看完。都不会再发请求。 */
  async function recover(entry: Entry): Promise<void> {
    const { tidy } = entry.bot
    if (hasUnsettledTidy(tidy)) await saveTidyResult(entry, tidy)
    if (rewindAnswer(entry.bot)) await update(entry, (bot) => rewindAnswer(bot) ?? bot)
    const { run, stopReason, question, draft } = entry.bot
    // 草稿建好了、还没来得及去问 AI 就停下：不写明没做成，会一直显示正在生成，也不让再生成。
    if (!run && draft?.phase === 'writing') await update(entry, (bot) => failDraft(bot, draft, '运行中断'))
    if (!run || stopReason !== null || question) return
    const engine = engineOf(entry.bot)
    // execute 在没有回复正文时会重新请求。恢复草稿只能处理已经存下来的回复。
    if (draft && (run.phase !== 'answered' || run.answer === null || !engine)) {
      const message = run.phase === 'claimed' ? '运行中断' : '没有收到 AI 的回复，本次可能已经扣费'
      await update(entry, (bot) => failDraft(bot, draft, message))
    } else if (run.phase === 'answered' && engine) {
      const active = begin(entry, 'run', { step: 'running', processed: 0, progress: null })
      active.done = execute(entry, active, engine)
    } else {
      await update(entry, (bot) => run.phase === 'handed-over'
        ? { ...bot, stopReason: 'result-unknown', last: describeRun(bot, run, 'failed', '没有收到 AI 的回复') }
        : { ...bot, run: null, last: describeRun(bot, run, 'failed', '运行中断') })
    }
  }

  return {
    async load(held?: ReadonlyMap<string, PendingBotSave>): Promise<void> {
      const { bots, unreadable, newerVersion } = await store.load(owner)
      if (!isCurrent()) return
      if (unreadable || newerVersion) {
        readIssues = { unreadable, newerVersion }
        options.onReadIssues(unreadable, newerVersion)
      }
      for (const bot of bots) {
        if (!isCurrent()) return
        // 草稿里的配置和试运行结果可能已付费。和已启用的 Bot 一样，按所属账号恢复。
        if (bot.removedAt !== null) {
          await scheduleRemoval(add(restorePreset(bot), bot.question?.requestId ?? null), bot.removedAt)
          continue
        }
        const entry = add(restorePreset(bot), bot.question?.requestId ?? null)
        // 重启更新没有退成时，只接回同一轮、同一步的回答。若写入已完成，以盘上的为准。
        const pending = held?.get(bot.botId)
        if (pending && bot.run && pending.previous.runId === bot.run.runId
          && pending.previous.startedAt === bot.run.startedAt && pending.previous.phase === bot.run.phase) {
          entry.pendingSave = pending
        } else {
          await recover(entry).catch(onError)
        }
        if (!disposed) arm(entry)
      }
    },
    get readIssues() { return readIssues },
    wake: (): void => scheduler.wake(),
    resumed(): void {
      resumedAt = monotonicNow()
      scheduler.resumed()
    },
    list: (): readonly LiveBot[] => [...entries.values()].filter(({ bot }) => bot.removedAt === null && !bot.draft),
    drafts: (): readonly LiveBot[] => [...entries.values()].filter(({ bot }) => bot.draft !== null),
    peek: (botId: string): LiveBot | undefined => entries.get(botId),
    find: (botId: string): LiveBot => find(botId),
    preview(bot: StoredBot): LiveBot {
      assertCurrent()
      return add(bot)
    },
    /** 选择期间不排队运行。延迟回来的选择不能覆盖正在搬动的方案或已删除的 Bot。 */
    async selectFolder(botId: string, requestId: string, action: string, select: () => Promise<{ path: string; count: number; identity: string | null } | null>): Promise<void> {
      const entry = find(botId)
      requireSaved(entry)
      if (entry.active || entry.selecting) throw new BotRequestError('ALREADY_RUNNING', '正在处理，请稍后再试')
      if (hasUnsettledTidy(entry.bot.tidy)) throw invalid('请先保存上次的文件整理记录')
      if (noteRequest(entry, requestId, action)) return
      entry.selecting = true
      try {
        const selected = await select()
        if (!selected) return
        await update(entry, (previous) => {
          find(botId)
          if (entry.active || hasUnsettledTidy(previous.tidy) || previous.tidy?.phase === 'awaiting-confirmation') throw invalid('请先处理当前的整理方案')
          const preset = { tidyFileCount: selected.count, ...(selected.identity !== null && { tidyFolderIdentity: selected.identity }) }
          if (previous.folder?.allowed && previous.folder.path === selected.path && selected.identity !== null && previous.preset?.tidyFolderIdentity === selected.identity) {
            return { ...previous, preset, requests: savedRequests(entry) }
          }
          const bot = archiveTidy(previous)
          return {
            ...bot, preset,
            folder: { folderId: randomUUID(), path: selected.path, allowed: true },
            // 原来同意的是上一个目录。保留时间偏好，换了目录重新确认。
            after: null, before: null, run: null, tidy: null, failures: null, stopReason: null, stopDetail: null,
            history: bot.last ? pushHistory(bot, bot.last, now().getTime()) : bot.history, last: null,
            requests: savedRequests(entry),
          }
        })
      } finally {
        entry.selecting = false
        if (!entry.bot.requests.some(({ id }) => id === requestId)) entry.requests.delete(requestId)
      }
    },
    async create(bot: StoredBot): Promise<void> {
      assertCurrent()
      await store.save(owner, bot, isCurrent)
      assertCurrent()
      arm(add(bot))
      onChange(bot.botId)
    },
    update: (botId: string, change: (bot: StoredBot) => StoredBot) => update(find(botId), change),
    saveAnswer,
    /** 同一个编号来过就什么都不做，返回 false。 */
    async start(botId: string, requestId: string, action: string, startOptions: Omit<StartOptions, 'due'> = {}): Promise<boolean> {
      const entry = find(botId)
      if (noteRequest(entry, requestId, action)) return false
      try {
        await startRun(entry, startOptions)
        return true
      } catch (error) {
        // 没开始就不占编号，客户再点一次还能用。
        entry.requests.delete(requestId)
        throw error
      }
    },
    async stop(botId: string): Promise<void> {
      const entry = find(botId)
      await halt(entry)
      await update(entry, (bot) => {
        if (!bot.run) return bot
        const ended = endRun(bot, '已停止')
        return ended.question ? ended : { ...ended, stopReason: null, stopDetail: null }
      })
    },
    /** 停下试运行。配置留着，上一次试出来的还在就回到那一份。 */
    async stopDraft(botId: string): Promise<void> {
      const entry = find(botId)
      await halt(entry)
      await update(entry, (bot) => bot.draft?.phase === 'trying'
        ? { ...bot, run: null, draft: { ...bot.draft, revision: bot.draft.revision + 1, phase: bot.result ? 'reviewing' : 'configuring', failedAt: null, failureMessage: null } }
        : bot)
    },
    /** 只撤掉下次定时。已经领到的这一次连同排队、提问和文件操作都由「停止」单独处理。 */
    pause: (botId: string) => update(find(botId), (bot) => ({ ...bot, paused: true })),
    resume: (botId: string) => update(find(botId), (bot) => ({ ...bot, paused: false, ...rearmed(bot) })),
    /** 停在问题上的，把问题重新摆出来，不请求模型。 */
    reopenQuestion: (botId: string) => update(find(botId), (bot) => bot.question && bot.run
      ? { ...bot, stopReason: null, stopDetail: null, last: describeRun(bot, bot.run, 'awaiting-answer', '待回答') }
      : bot),
    startMoves: (botId: string) => startMoves(find(botId)),
    saveTidyResult: (botId: string, planId: string, revision: number) => saveTidyResult(find(botId), { planId, revision }),
    startRestore: (botId: string) => startRestore(find(botId)),
    startPastRestore: (botId: string, planId: string) => startPastRestore(find(botId), planId),
    /** 不要的草稿，马上停、马上删，没有撤销。 */
    async discard(botId: string): Promise<void> {
      const entry = find(botId)
      await halt(entry)
      entries.delete(botId)
      await entry.queue.catch(() => undefined)
      await store.remove(owner, botId)
    },
    async remove(botId: string): Promise<string> {
      const entry = find(botId)
      await halt(entry)
      await update(entry, (bot) => {
        find(botId)
        return { ...endUnlessStopped(bot), removedAt: now().toISOString() }
      })
      assertCurrent()
      const removedAt = entry.bot.removedAt!
      await scheduleRemoval(entry, removedAt)
      return removedAt
    },
    async undoRemove(botId: string, removedAt: string): Promise<void> {
      assertCurrent()
      const entry = entries.get(botId)
      if (!entry) throw new BotRequestError('REQUEST_NOT_FOUND', '已无法撤销')
      await update(entry, (bot) => {
        if (entries.get(botId) !== entry || bot.removedAt !== removedAt || now().getTime() >= removalDeadline(removedAt)) {
          throw new BotRequestError('REQUEST_NOT_FOUND', '已无法撤销')
        }
        return { ...bot, removedAt: null, ...rearmed(bot) }
      })
      entry.cancelRemoval?.()
      entry.cancelRemoval = undefined
    },
    /** 退出、换账号、关软件：马上停，之后什么都不写。 */
    dispose(): void {
      if (disposed) return
      disposed = true
      scheduler.dispose()
      for (const entry of entries.values()) {
        delete entry.pendingSave
        entry.cancelRemoval?.()
        entry.active?.controller.abort()
      }
    },
    /** 等手上的活放下。只给退出软件和用例用。 */
    async idle(): Promise<void> {
      await Promise.all([...entries.values()].map(async (entry) => {
        // 正在等回复的不用等：已经叫停，回来也不算。
        if (entry.active?.kind === 'files') await entry.active.done
        await entry.queue.catch(() => undefined)
      }))
    },
  }
}

export type BotSession = ReturnType<typeof createBotSession>
