import { randomUUID } from 'node:crypto'
import path from 'node:path'
import type { UnattendedRateLimiter } from '../automations/unattended-rate-limiter'
import { localSlot } from '../automations/schedule'
import type { TaskSchedulerOptions } from '../automations/scheduler'
import type { RealmAccountOwner } from '../realm-account'
import type { ModelFamilyOption, UnattendedModelClient } from '../unattended-model/client'
import { modelFamilies, modelFamilyName } from '../unattended-model/families'
import { BotRequestError, BotStepError } from './bot-errors'
import { invalid, readFamily, readFields, readId, readLine, readRevision, readSchedule, readSwitch } from './bot-input'
import type { StoredBot, StoredTidy } from './bot-schema'
import { createBotSession, type BotSession, type LiveBot } from './bot-session'
import type { BotStore } from './bot-store'
import { buildDetail, buildSummary, listRecentRuns, resolveState } from './bot-view'
import { COMPANION_LIMITS, type CompanionDetail, type CompanionDomainEvent, type CompanionDomainService, type CompanionErrorCode, type CompanionOverview, type UiAccountLease, type UiResult } from './contract'
import { createTidyEngine } from './tidy-engine'
import { countTidyFiles, listTidyFiles, normalizeFolderName, resolveTidyFolder, tidyLimits, type FolderGuardContext } from './tidy-folder'

export interface BotAccount {
  readonly owner: RealmAccountOwner
  readonly lease: UiAccountLease
}

export interface BotsServiceOptions {
  readonly store: BotStore
  readonly model: UnattendedModelClient
  /** 整个软件共用一个，自动任务也从它这里领。 */
  readonly limiter: UnattendedRateLimiter
  readonly currentAccount: () => BotAccount | null
  /** 登录、退出、换账号都要叫一次。返回取消函数。 */
  readonly onAccountChanged: (listener: () => void) => () => void
  readonly folders: FolderGuardContext
  readonly places: { readonly downloads: string; readonly desktop: string }
  readonly isElevated: () => boolean
  /** 系统的选文件夹窗口，取消返回 null。 */
  readonly chooseFolder: () => Promise<string | null>
  readonly openPath: (target: string) => Promise<void>
  /** “开机自动启动”开着没有。 */
  readonly startsWithComputer: () => boolean
  readonly isEnabled?: () => boolean
  readonly now?: () => Date
  readonly timers?: Pick<TaskSchedulerOptions, 'setTimer' | 'startDelay'>
  readonly log: (event: { readonly level: 'warn' | 'error'; readonly message: string }) => void
}

export interface BotsService extends CompanionDomainService {
  /** 软件打开以后叫一次：把当前账号的 Bot 读出来，定时从这时起算。 */
  start(): Promise<void>
  dispose(): Promise<void>
}

const presets = {
  tidy: { name: '文件整理', avatar: 'tidy', description: '按文件名把文件夹里的文件分类，确认后才移动' },
  news: { name: '每日资讯', avatar: 'news', description: '每天从您添加的网站挑选相关内容' },
} as const

const defaultFamily = 'deepseek'

function toFailure(error: unknown): { readonly ok: false; readonly error: { readonly code: CompanionErrorCode; readonly customerMessage: string; readonly retryable: boolean } } | null {
  if (error instanceof BotRequestError) return { ok: false, error: { code: error.code, customerMessage: error.message, retryable: false } }
  if (!(error instanceof BotStepError)) return null
  return { ok: false, error: { code: error.reason === 'folder-not-allowed' ? 'FOLDER_NOT_ALLOWED' : 'FOLDER_UNAVAILABLE', customerMessage: error.message, retryable: false } }
}

/** 错误只记类别和出错的位置，不记正文：里面可能有文件名。 */
function describeError(error: unknown): string {
  if (!(error instanceof Error)) return 'unknown'
  const code = (error as NodeJS.ErrnoException).code
  return typeof code === 'string' ? `${error.name} ${code}` : error.name
}

export function createBotsService(options: BotsServiceOptions): BotsService {
  const { store, model, folders } = options
  const now = options.now ?? (() => new Date())
  const isEnabled = options.isEnabled ?? (() => true)
  const listeners = new Set<(event: CompanionDomainEvent) => void>()
  const undoTokens = new Map<string, string>()
  const engines = { tidy: createTidyEngine({ folders, isElevated: options.isElevated, now: () => now().getTime() }) }
  let current: { readonly key: string; readonly lease: UiAccountLease; readonly session: BotSession; readonly ready: Promise<void> } | null = null
  let aiOptions: readonly ModelFamilyOption[] = modelFamilies.map((family) => ({ family, displayName: modelFamilyName(family), available: false, unavailableReason: '正在读取' }))
  let tidyPlaces: CompanionDetail['tidyPlaces'] = []
  let disposed = false

  function emit(event: CompanionDomainEvent): void {
    for (const listener of listeners) {
      try { listener(event) } catch (error) { onError(error) }
    }
  }

  function onError(error: unknown): void {
    options.log({ level: 'error', message: `Bot 出现问题：${describeError(error)}` })
  }

  function accountKey(account: BotAccount): string {
    return `${account.owner.realmId}:${account.owner.userId}:${account.lease.sessionRevision}`
  }

  /** 账号对不上就先换，换之前那一个马上停。 */
  function sync(): typeof current {
    const account = disposed ? null : options.currentAccount()
    const key = account && accountKey(account)
    if (current?.key === key) return current
    current?.session.dispose()
    undoTokens.clear()
    if (!account || key === null) {
      current = null
      return null
    }
    const { lease, owner } = account
    const session = createBotSession({
      owner, store, model, limiter: options.limiter, engines, isEnabled, now, onError,
      ...(options.timers ? { timers: options.timers } : {}),
      isCurrent() {
        const latest = options.currentAccount()
        return !disposed && latest !== null && accountKey(latest) === key
      },
      onChange: (botId) => announce(session, lease, botId),
    })
    current = { key: key!, lease, session, ready: session.load() }
    current.ready.catch(onError)
    return current
  }

  async function open(): Promise<{ session: BotSession; lease: UiAccountLease }> {
    const opened = sync()
    if (!opened) throw new BotRequestError('UNAUTHENTICATED', '请先登录')
    try {
      await opened.ready
    } catch (error) {
      // 没读出来的不记着，下次再读。
      if (current === opened) {
        opened.session.dispose()
        current = null
      }
      throw error
    }
    if (current !== opened) throw new BotRequestError('ACCOUNT_SWITCHED', '账号刚刚切换，请重试')
    return opened
  }

  function detailOf({ bot, activity }: LiveBot): CompanionDetail {
    return buildDetail(bot, activity, { ...folders, now: now(), aiOptions, tidyPlaces })
  }

  function overviewOf(session: BotSession, lease: UiAccountLease): CompanionOverview {
    const live = session.list()
    const companions = live.map(({ bot, activity }) => buildSummary(bot, activity))
    const kinds = new Set(live.map(({ bot }) => bot.kind))
    return {
      sessionRevision: lease.sessionRevision, companions,
      needsCustomerCount: companions.filter(({ needsCustomer }) => needsCustomer).length,
      recentRuns: listRecentRuns(live.map(({ bot }) => bot)),
      suggestedKinds: ['mail', ...(['news', 'tidy'] as const).filter((kind) => kind in engines && !kinds.has(kind))],
      runsWithoutOpening: options.startsWithComputer(),
    }
  }

  function announce(session: BotSession, { sessionRevision }: UiAccountLease, botId: string | null): void {
    if (current?.session !== session || listeners.size === 0) return
    const live = session.list().find(({ bot }) => bot.botId === botId)
    if (live) emit({ type: 'companion-changed', sessionRevision, detail: detailOf(live) })
    // 搬动的进度一秒好几次，总览不用跟着变。
    if (!live?.activity?.processed) emit({ type: 'overview-changed', sessionRevision, overview: overviewOf(session, current.lease) })
  }

  async function reply<TData>(work: () => Promise<TData>): Promise<UiResult<TData, CompanionErrorCode>> {
    try {
      return { ok: true, data: await work() }
    } catch (error) {
      const known = toFailure(error)
      if (known) return known
      onError(error)
      return { ok: false, error: { code: 'OPERATION_FAILED', customerMessage: '没有完成，请稍后再试', retryable: true } }
    }
  }

  /** 每个动作都一样：核对输入和账号，做完把最新的样子交回去。 */
  function act(input: unknown, work: (session: BotSession, botId: string, fields: ReturnType<typeof readFields>) => Promise<unknown>) {
    return reply(async () => {
      const fields = readFields(input)
      const botId = readId(fields, 'companionId')
      const { session } = await open()
      session.find(botId)
      await work(session, botId, fields)
      return detailOf(session.find(botId))
    })
  }

  function unavailable(): Promise<{ readonly ok: false; readonly error: { readonly code: CompanionErrorCode; readonly customerMessage: string; readonly retryable: boolean } }> {
    return Promise.resolve({ ok: false, error: { code: 'FEATURE_OFF', customerMessage: '暂未开放', retryable: false } })
  }

  async function refreshOptions(): Promise<void> {
    try {
      aiOptions = await model.listOptions()
    } catch {
      aiOptions = modelFamilies.map((family) => ({ family, displayName: modelFamilyName(family), available: false, unavailableReason: '暂时无法读取' }))
    }
  }

  async function refreshPlaces(): Promise<void> {
    const time = now().getTime()
    tidyPlaces = await Promise.all((['downloads', 'desktop'] as const).map(async (place) => ({ place, fileCount: await countTidyFiles(options.places[place], folders, time) })))
  }

  /** 新建时先用能用的那一家，省得一上来就要改。 */
  async function pickFamily(): Promise<StoredBot['ai']> {
    await refreshOptions()
    return (aiOptions.find(({ family, available }) => family === defaultFamily && available) ?? aiOptions.find(({ available }) => available))?.family ?? defaultFamily
  }

  function requireTidy({ bot }: LiveBot, planId: string): StoredTidy {
    if (bot.tidy?.planId !== planId) throw new BotRequestError('STALE_REVISION', '整理方案已更新，请重新查看')
    return bot.tidy
  }

  function requireMovable(): void {
    if (options.isElevated()) throw new BotRequestError('FOLDER_NOT_ALLOWED', '请不要用管理员身份打开星芒，再使用文件整理')
  }

  function newBot(kind: 'news' | 'tidy', ai: StoredBot['ai']): StoredBot {
    const current = now()
    return {
      version: 1, botId: randomUUID(), kind, ...presets[kind], ai,
      schedule: kind === 'tidy' ? { frequency: 'weekly', weekday: (current.getDay() || 7) as 1 | 2 | 3 | 4 | 5 | 6 | 7, time: '09:00' } : { frequency: 'daily', time: '08:00' },
      after: null, before: null, paused: false, stopReason: null, stopDetail: null, failures: null, folder: null, memories: [],
      run: null, last: null, history: [], tidy: null, requests: [], removedAt: null,
    }
  }

  const stopWatching = options.onAccountChanged(() => {
    const before = current
    const after = sync()
    if (before === after) return
    emit({ type: 'account-scope-reset', sessionRevision: after?.lease.sessionRevision ?? 0, lease: after?.lease ?? null })
  })

  return {
    async start() {
      await sync()?.ready.catch(() => undefined)
    },
    async dispose() {
      if (disposed) return
      disposed = true
      stopWatching()
      const closing = current
      current = null
      closing?.session.dispose()
      await closing?.session.idle()
    },

    getOverview: () => reply(async () => {
      const { session, lease } = await open()
      return overviewOf(session, lease)
    }),
    getCompanion: (input) => act(input, async (session, botId) => {
      const { bot } = session.find(botId)
      await Promise.all([refreshOptions(), bot.kind === 'tidy' && bot.folder === null ? refreshPlaces() : null])
    }),

    addPreset: (input) => reply(async () => {
      const { kind } = readFields(input)
      if (kind !== 'tidy' && kind !== 'news') throw invalid()
      if (!(kind in engines)) throw new BotRequestError('FEATURE_OFF', '暂未开放')
      const { session } = await open()
      const ai = await pickFamily()
      if (kind === 'tidy') await refreshPlaces()
      const existing = session.list().find(({ bot }) => bot.kind === kind)
      if (existing) return detailOf(existing)
      if (session.list().length >= COMPANION_LIMITS.maxCompanions) throw new BotRequestError('LIMIT_REACHED', `最多添加 ${COMPANION_LIMITS.maxCompanions} 个 Bot`)
      const bot = newBot(kind, ai)
      await session.create(bot)
      return detailOf(session.find(bot.botId))
    }),

    describeDraft: unavailable,
    updateDraft: unavailable,
    chooseDraftFolder: unavailable,
    tryDraft: unavailable,
    enableDraft: unavailable,
    openDraftOutput: unavailable,
    printDraft: unavailable,
    discardDraft: unavailable,

    updateSettings: (input) => act(input, async (session, botId, fields) => {
      const schedule = fields.schedule === undefined ? null : readSchedule(fields.schedule)
      const ai = fields.ai === undefined ? null : readFamily(fields.ai)
      const allowed = fields.folderAllowed === undefined ? null : readSwitch(fields.folderAllowed)
      if (fields.webAllowed !== undefined || fields.addSite !== undefined || fields.removeSiteId !== undefined) throw invalid()
      await session.update(botId, (bot) => ({
        ...bot,
        // 改了时间从现在算起，免得刚过去的那一刻马上跑起来。
        ...(schedule && { schedule, after: bot.after === null ? null : localSlot(now()), before: null }),
        ...(ai && { ai }),
        ...(allowed !== null && bot.folder && { folder: { ...bot.folder, allowed } }),
      }))
    }),
    updateNewsSettings: unavailable,

    chooseTidyFolder: (input) => act(input, async (session, botId, fields) => {
      const requestId = readId(fields, 'clientRequestId')
      const { place } = fields
      if (place !== 'downloads' && place !== 'desktop' && place !== 'other') throw invalid()
      const { bot, activity } = session.find(botId)
      if (bot.kind !== 'tidy') throw invalid()
      if (activity) throw new BotRequestError('ALREADY_RUNNING', '正在运行，请稍后再试')
      requireMovable()
      const chosen = place === 'other' ? await options.chooseFolder() : options.places[place]
      if (chosen === null) return
      const target = resolveTidyFolder(chosen, folders)
      await listTidyFiles(target, folders, now().getTime())
      await session.start(botId, requestId, `folder:${place}`, {
        change: (previous) => ({
          ...previous, tidy: null, failures: null,
          folder: { folderId: randomUUID(), path: target, allowed: true },
          // 第一次选好文件夹，定时从这时开始。
          after: previous.after ?? localSlot(now()),
        }),
      })
    }),

    runNow: (input) => act(input, async (session, botId, fields) => {
      const requestId = readId(fields, 'clientRequestId')
      const state = resolveState(session.find(botId).bot, null)
      if (state === 'setup-required') throw invalid('请先完成设置')
      if (state === 'paused') throw invalid('请先恢复运行')
      await session.start(botId, requestId, 'run')
    }),
    continueRun: (input) => act(input, async (session, botId, fields) => {
      const requestId = readId(fields, 'clientRequestId')
      const { bot } = session.find(botId)
      if (bot.stopReason === null && !bot.requests.some(({ id }) => id === requestId)) throw invalid('没有可以继续的任务')
      await session.start(botId, requestId, 'continue', { resume: true, change: (bot) => ({ ...bot, paused: false }) })
    }),
    stopRun: (input) => act(input, (session, botId) => session.stop(botId)),
    pause: (input) => act(input, (session, botId) => session.pause(botId)),
    resume: (input) => act(input, (session, botId) => session.resume(botId)),
    remove: (input) => reply(async () => {
      const botId = readId(readFields(input), 'companionId')
      const { session } = await open()
      await session.remove(botId)
      const undoToken = randomUUID()
      undoTokens.set(undoToken, botId)
      return { undoToken }
    }),
    undoRemove: (input) => reply(async () => {
      const undoToken = readId(readFields(input), 'undoToken')
      const { session } = await open()
      const botId = undoTokens.get(undoToken)
      if (botId === undefined) throw new BotRequestError('REQUEST_NOT_FOUND', '已无法撤销')
      await session.undoRemove(botId)
      undoTokens.delete(undoToken)
      return detailOf(session.find(botId))
    }),

    answerQuestion: unavailable,
    decideNewFiles: unavailable,

    saveMemory: (input) => act(input, async (session, botId, fields) => {
      const text = readLine(fields, 'text', COMPANION_LIMITS.maxMemoryLength, '记忆')
      const memoryId = fields.memoryId === undefined ? null : readId(fields, 'memoryId')
      await session.update(botId, (bot) => {
        if (memoryId !== null) {
          if (!bot.memories.some((memory) => memory.memoryId === memoryId)) throw new BotRequestError('REQUEST_NOT_FOUND', '这条记忆已删除')
          return { ...bot, memories: bot.memories.map((memory) => memory.memoryId === memoryId ? { memoryId, text } : memory) }
        }
        if (bot.memories.length >= COMPANION_LIMITS.maxMemories) throw new BotRequestError('MEMORY_FULL', `已记满 ${COMPANION_LIMITS.maxMemories} 条`)
        return { ...bot, memories: [...bot.memories, { memoryId: randomUUID(), text }] }
      })
    }),
    removeMemory: (input) => act(input, async (session, botId, fields) => {
      const memoryId = readId(fields, 'memoryId')
      await session.update(botId, (bot) => ({ ...bot, memories: bot.memories.filter((memory) => memory.memoryId !== memoryId) }))
    }),
    setNewsItemReduced: unavailable,
    openNewsSource: unavailable,

    updateTidyPlan: (input) => act(input, async (session, botId, fields) => {
      const planId = readId(fields, 'planId')
      const revision = readRevision(fields)
      await session.update(botId, (bot) => {
        const tidy = requireTidy({ bot, activity: null }, planId)
        if (tidy.revision !== revision || tidy.phase !== 'awaiting-confirmation') throw new BotRequestError('STALE_REVISION', '整理方案已更新，请重新查看')
        return { ...bot, tidy: { ...editPlan(tidy, fields), revision: revision + 1 } }
      })
    }),
    confirmTidyPlan: (input) => act(input, async (session, botId, fields) => {
      const tidy = requireTidy(session.find(botId), readId(fields, 'planId'))
      if (tidy.revision !== readRevision(fields) || tidy.phase !== 'awaiting-confirmation') throw new BotRequestError('STALE_REVISION', '整理方案已更新，请重新查看')
      if (tidy.files.every(({ targetFolderId }) => targetFolderId === null)) throw invalid('没有要整理的文件')
      requireMovable()
      resolveTidyFolder(tidy.root, folders)
      await session.startMoves(botId)
    }),
    continueTidyPlan: (input) => act(input, async (session, botId, fields) => {
      const tidy = requireTidy(session.find(botId), readId(fields, 'planId'))
      if (tidy.phase !== 'moved' || tidy.notMoved.length === 0) throw invalid('没有要继续整理的文件')
      requireMovable()
      resolveTidyFolder(tidy.root, folders)
      await session.startMoves(botId)
    }),
    restoreTidyPlan: (input) => act(input, async (session, botId, fields) => {
      const tidy = requireTidy(session.find(botId), readId(fields, 'planId'))
      if (!tidy.journal || (tidy.phase !== 'moved' && !(tidy.phase === 'restored' && tidy.notRestored.length > 0))) throw invalid('没有要还原的文件')
      requireMovable()
      resolveTidyFolder(tidy.root, folders)
      await session.startRestore(botId)
    }),

    openOutput: unavailable,
    openTidyFolder: (input) => reply(async () => {
      const fields = readFields(input)
      const { session } = await open()
      const { bot } = session.find(readId(fields, 'companionId'))
      const root = bot.folder?.path
      if (root === undefined) throw new BotRequestError('FOLDER_UNAVAILABLE', '请先选择文件夹')
      let target = resolveTidyFolder(root, folders)
      if (fields.folderId !== undefined) {
        const folderId = readId(fields, 'folderId')
        const folder = bot.tidy?.folders.find((candidate) => candidate.folderId === folderId)
        if (!folder || bot.tidy?.root !== root) throw new BotRequestError('FOLDER_UNAVAILABLE', '找不到这个文件夹')
        target = resolveTidyFolder(path.join(target, folder.name), folders)
      }
      await options.openPath(target)
      return null
    }),
    printResult: unavailable,

    subscribe(listener) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
  }
}

/** 客户在清单上改的一步：把一个文件挪到别的文件夹，或者给文件夹改名。 */
export function editPlan(tidy: StoredTidy, fields: Readonly<Record<string, unknown>>): StoredTidy {
  if ((fields.moveFile === undefined) === (fields.renameFolder === undefined)) throw invalid()
  if (fields.moveFile !== undefined) {
    const move = readFields(fields.moveFile)
    const fileId = readId(move, 'fileId')
    const targetFolderId = move.targetFolderId === null ? null : readId(move, 'targetFolderId')
    if (!tidy.files.some((file) => file.fileId === fileId) || (targetFolderId !== null && !tidy.folders.some(({ folderId }) => folderId === targetFolderId))) throw invalid()
    return { ...tidy, files: tidy.files.map((file) => file.fileId === fileId ? { ...file, targetFolderId, reason: targetFolderId === null ? '您选择暂不整理' : null } : file) }
  }
  const rename = readFields(fields.renameFolder)
  const folderId = readId(rename, 'folderId')
  const name = typeof rename.name === 'string' ? normalizeFolderName(rename.name) : null
  if (name === null) throw invalid(`文件夹名最多 ${tidyLimits.folderName} 个字，不能含有 / \\ : * ? " < > |`)
  if (!tidy.folders.some((folder) => folder.folderId === folderId)) throw invalid()
  if (tidy.folders.some((folder) => folder.folderId !== folderId && folder.name.toLowerCase() === name.toLowerCase())) throw invalid('已有同名的文件夹')
  return { ...tidy, folders: tidy.folders.map((folder) => folder.folderId === folderId ? { folderId, name } : folder) }
}
