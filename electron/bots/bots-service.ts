import { randomUUID } from 'node:crypto'
import path from 'node:path'
import type { UnattendedRateLimiter } from '../automations/unattended-rate-limiter'
import { localSlot } from '../automations/schedule'
import type { TaskSchedulerOptions } from '../automations/scheduler'
import type { RealmAccountOwner } from '../realm-account'
import { resolveRelocatedPath } from '../relocated-folders'
import { UnattendedModelError, type ModelFamilyOption, type UnattendedModelClient } from '../unattended-model/client'
import { modelFamilies, modelFamilyName } from '../unattended-model/families'
import { BotRequestError, BotStepError } from './bot-errors'
import { cleanLine, invalid, readFamily, readFields, readId, readIds, readLine, readRevision, readSchedule, readSwitch } from './bot-input'
import { type StoredBot, type StoredCustomResult, type StoredNewsResult, type StoredSite, type StoredTidy } from './bot-schema'
import { createBotSession, removalDeadline, type BotSession, type LiveBot, type PendingBotSave } from './bot-session'
import { isRequestText, type BotStore } from './bot-store'
import { buildDetail, buildDraft, buildSummary, findNewFiles, isSetUp, listRecentRuns, resolveState, type ViewContext } from './bot-view'
import { COMPANION_LIMITS, type ChatQuestionItem, type CompanionAvatar, type CompanionDetail, type CompanionDomainEvent, type CompanionDomainService, type CompanionDraft, type CompanionErrorCode, type CompanionOverview, type CompanionResultBlock, type CompanionSourceFile, type UiAccountLease, type UiResult } from './contract'
import { appendAnswer, createCustomEngine, createDescribeEngine } from './custom-engine'
import { createNewsEngine } from './news-engine'
import { buildPrintPage, describeOutputFailure, ensureOutputFolder, hasUnsavedOutput, isFolderThere, isSavedOutput, missingOutputDetail, missingOutputReason, OutputRootMissingError, saveOutput } from './outputs'
import { createRequestDrafts } from './request-draft'
import { listSourceFiles } from './source-files'
import { createTidyEngine, isEmptyTidyChoice } from './tidy-engine'
import { countTidyFiles, inspectTidyFolderIdentity, isRealFolder, listTidyFiles, normalizeFolderName, requireTidyShortcut, resolveTidyFolder, tidyLimits, type FolderGuardContext, type TidyFileCount } from './tidy-folder'
import { isSameSite, maximumLinkLength, parseSiteAddress, type WebReader } from './web-reader'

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
  /** 系统的“下载”“桌面”在哪里，找不到返回 null。每次用到都会再问。 */
  readonly findPlace: (place: 'downloads' | 'desktop') => string | null
  readonly isElevated: () => boolean
  /** 系统的选文件夹窗口，取消返回 null。`reason` 写在窗口上，告诉客户为什么要选。 */
  readonly chooseFolder: (reason?: string) => Promise<string | null>
  readonly openPath: (target: string) => Promise<void>
  /** 用系统浏览器打开。只会收到客户自己加的网站上的文章地址。 */
  readonly openExternal: (url: string) => Promise<void>
  /** 弹系统的打印窗口。给的是一整页，没有脚本，也不引外面的东西。 */
  readonly printHtml: (html: string) => Promise<void>
  /** 系统的“文档”文件夹在哪里，Bot 写出的文件放在它里面。找不到返回 null，每次用到都会再问。 */
  readonly findDocuments: () => string | null
  readonly web: WebReader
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
  /** 恢复联网就核对到点的任务。刚睡醒时还要等网络稳定。 */
  wake(): void
  resumed(): void
  /** 正在用 AI 的、正在搬动文件的、还没存上的各几个，退出前告诉客户。 */
  activeWork(): { readonly asking: number; readonly moving: number; readonly unsaved: number }
  /** 准备退出，还不一定退得成：在做的停下、放好，谁来叫都不重新打开。听账号和消息的先留着。可以连着叫。 */
  suspend(): Promise<void>
  /** 没退成：按现在登录的是谁重新读出来，告诉页面一声。停下的那次不自动再问 AI。 */
  reopen(): Promise<void>
  dispose(): Promise<void>
}

const presets = {
  tidy: { name: '文件整理', avatar: 'tidy', description: '按文件名把文件夹里的文件分类，确认后才移动' },
  news: { name: '每日资讯', avatar: 'news', description: '每天从您添加的网站挑选相关内容' },
} as const

const placeNames = { downloads: '下载', desktop: '桌面' } as const
const shortcuts = ['downloads', 'desktop'] as const

const defaultFamily = 'deepseek'
const refusedForMs = 10 * 60_000
const draftAvatars = ['owl', 'crane', 'pink'] as const
const avatars: readonly CompanionAvatar[] = ['owl', 'crane', 'pink', 'mail', 'news', 'tidy']

type Fields = ReturnType<typeof readFields>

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

function newsPreferenceText(title: string): string {
  return `减少此类内容：${title}`.slice(0, COMPANION_LIMITS.maxMemoryLength)
}

export function createBotsService(options: BotsServiceOptions): BotsService {
  const { store, model, folders } = options
  const now = options.now ?? (() => new Date())
  const isEnabled = options.isEnabled ?? (() => true)
  const listeners = new Set<(event: CompanionDomainEvent) => void>()
  const undoTokens = new Map<string, { key: string; botId: string; removedAt: string }>()
  // 登录失效再回来，存档读出的资讯是新对象。撤销仍在，只按 Bot、资讯和记忆的编号认，不留原文。
  const removedDefaults = new Map<string, Map<string, string>>()
  let defaultsOwner: string | null = null
  /** 当前账号另选的目录，换人或重开后不能替客户沿用。 */
  let otherOutputRoot: string | null = null
  const openingOutputs = new WeakMap<StoredCustomResult['outputs'][number], Promise<void>>()
  const requests = createRequestDrafts(store)
  // 服务商刚说过用不了的那一家。它还列在能选的里面，新建时先避开，不让客户再撞一次。
  const refusedAt = new Map<ModelFamilyOption['family'], number>()
  const answering: Pick<UnattendedModelClient, 'complete'> = {
    async complete(input) {
      try {
        const answer = await model.complete(input)
        refusedAt.delete(input.family)
        return answer
      } catch (error) {
        if (error instanceof UnattendedModelError && error.reason === 'unavailable') refusedAt.set(input.family, now().getTime())
        throw error
      }
    },
  }
  const generation = requests.guardGeneration(createDescribeEngine(), answering)
  const engines = {
    tidy: createTidyEngine({ folders, isElevated: options.isElevated, now: () => now().getTime(), onCount }),
    news: createNewsEngine({ web: options.web, now }),
    custom: createCustomEngine({ folders, web: options.web, now, save: (bot, fileName, blocks) => inOutputRoot((root) => saveOutput(root, bot.name, fileName, blocks)) }),
    describe: generation.engine,
  }
  /** 每个 Bot 的文件夹里最近一次看到有什么。只有名字和大小，不存盘。 */
  const scans = new Map<string, { folder: NonNullable<StoredBot['folder']>; files: readonly CompanionSourceFile[] | null }>()
  /** 建草稿时还没有编号可记，先在这里认重复点的那一下。 */
  const describing = new Map<string, Promise<string>>()
  let current: { readonly key: string; readonly owner: RealmAccountOwner; lease: UiAccountLease; readonly session: BotSession; readonly ready: Promise<void> } | null = null
  const waitingOptions = modelFamilies.map((family) => ({ family, displayName: modelFamilyName(family), available: false, unavailableReason: '正在读取' }))
  let aiOptions: readonly ModelFamilyOption[] = waitingOptions
  let readingOptions: { readonly readers: Set<string>; readonly done: Promise<void> } | null = null
  let tidyPlaces: CompanionDetail['tidyPlaces'] = shortcuts.map((place) => ({ place, fileCount: null }))
  let placesRevision = 0
  let lastCount: { folderId: string; count: TidyFileCount | null } | null = null
  /** 刚选好的那个目录，编号要等存下来才有，先按位置记着。 */
  let chosenCount: { path: string; count: TidyFileCount } | null = null
  let disposed = false
  let suspended = false
  let held: { key: string; answers: Map<string, PendingBotSave> } | null = null
  /** 没退成、还是同一个人时接着用。草稿本身在盘上，配置页不会重新走选 AI 那一步，选项要一起带回来。 */
  let keptOptions: { readonly key: string; readonly options: readonly ModelFamilyOption[] } | null = null
  /** 前面几次收尾都做完了才算完。整理文件要等手上这一个搬好，不能两份一起动。 */
  let closing: Promise<unknown> = Promise.resolve()

  function emit(event: CompanionDomainEvent): void {
    for (const listener of listeners) {
      try { listener(event) } catch (error) { onError(error) }
    }
  }

  function onError(error: unknown): void {
    options.log({ level: 'error', message: `Bot 出现问题：${describeError(error)}` })
  }

  function accountKey(account: BotAccount): string {
    return `${account.owner.realmId}:${account.owner.userId}`
  }

  /** 换账号不作废，只有原账号在删除后一分钟内能用。 */
  function pruneUndoTokens(): void {
    const time = now().getTime()
    for (const [token, { removedAt }] of undoTokens) {
      if (time >= removalDeadline(removedAt)) undoTokens.delete(token)
    }
  }

  /** 人换了就换一套，换之前那一套马上停。同一个人重新登录、续期只更新代次，正在等的回答照样等。 */
  function sync(): typeof current {
    const signedIn = disposed ? null : options.currentAccount()
    if (held && (!signedIn || accountKey(signedIn) !== held.key)) held = null
    const account = suspended ? null : signedIn
    const key = account && accountKey(account)
    if (current && account && current.key === key) {
      current.lease = account.lease
      return current
    }
    current?.session.dispose()
    aiOptions = waitingOptions
    readingOptions = null
    otherOutputRoot = null
    placesRevision += 1
    lastCount = null
    chosenCount = null
    tidyPlaces = shortcuts.map((place) => ({ place, fileCount: null }))
    pruneUndoTokens()
    scans.clear()
    describing.clear()
    if (!account || key === null) {
      current = null
      return null
    }
    if (defaultsOwner !== key) {
      removedDefaults.clear()
      defaultsOwner = key
    }
    const { lease, owner } = account
    if (keptOptions?.key === key) aiOptions = keptOptions.options
    keptOptions = null
    const session = createBotSession({
      owner, store, model: generation.model, limiter: options.limiter, engines, isEnabled, now, onError,
      ...(options.timers ? { timers: options.timers } : {}),
      isCurrent() {
        const latest = options.currentAccount()
        return !disposed && latest !== null && accountKey(latest) === key
      },
      onChange: (botId) => announce(session, botId),
      onReadIssues(unreadable, newerVersion) {
        options.log({ level: 'warn', message: `Bot 存档无法读取 ${unreadable} 份，来自更高版本 ${newerVersion} 份` })
      },
    })
    current = { key: key!, owner, lease, session, ready: session.load(held?.answers) }
    void current.ready.then(() => {
      if (current?.session === session) held = null
    }, onError)
    return current
  }

  async function open(): Promise<{ session: BotSession; lease: UiAccountLease; owner: RealmAccountOwner }> {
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

  function contextOf({ bot, restoredQuestion, pendingSave }: LiveBot): ViewContext {
    return {
      pendingSave: pendingSave?.notice,
      ...folders, now: now(), aiOptions, tidyPlaces, files: scannedFiles(bot), sessionRevision: current?.lease.sessionRevision ?? 0,
      questionRestored: bot.question !== null && bot.question.requestId === restoredQuestion,
    }
  }

  function detailOf(live: LiveBot): CompanionDetail {
    const detail = buildDetail(live.bot, live.activity, contextOf(live))
    if (detail.kind === 'custom' && detail.folder?.allowed) {
      const listing = currentScan(live.bot)
      return { ...detail, fileScan: !listing ? 'pending' : listing.files === null ? 'failed' : 'ready' }
    }
    if (detail.kind !== 'tidy') return detail
    const measured = lastCount && lastCount.folderId === detail.folder?.folderId ? lastCount : null
    const chosen = chosenCount && chosenCount.path === live.bot.folder?.path ? chosenCount : null
    const count = measured ? measured.count?.count ?? null : live.bot.preset?.tidyFileCount ?? null
    const recent = (measured ?? chosen)?.count?.recent ?? 0
    // 旧版本把选空目录记作完成一次任务，现在只在当前目录旁显示最近核实的数量。
    return { ...detail, tidyFileCount: count, ...(count === 0 && recent > 0 && { tidyRecentCount: recent }), currentRun: isEmptyTidyChoice(detail.currentRun) ? null : detail.currentRun }
  }

  function draftOf(live: LiveBot): CompanionDraft {
    const draft = buildDraft(live.bot, live.activity, contextOf(live))
    // 只避开刚失败的这一家，两家都用不了时客户会在它们之间来回换。
    const next = draft.stopReason === 'ai-unavailable' ? answeringFamilies().find((family) => family !== draft.ai) : undefined
    return next ? { ...draft, nextAi: next } : draft
  }

  function currentScan({ botId, folder }: StoredBot) {
    const listing = scans.get(botId)
    // 重新开启权限时目录编号不变，但上一次授权期间看到的文件不能再用。
    return folder?.allowed && listing?.folder === folder ? listing : undefined
  }

  function scannedFiles(bot: StoredBot): readonly CompanionSourceFile[] {
    return currentScan(bot)?.files ?? []
  }

  /** 文件编号由名字算出。迟到的旧目录名单不能用于新目录，即便两边文件同名。 */
  async function scan({ botId, kind, folder, source }: StoredBot): Promise<void> {
    if (kind !== 'custom' || !folder?.allowed) return
    const opened = current
    const files = await listSourceFiles(folder.path, folders, new Set(source?.selected)).catch(() => null)
    if (opened === current && opened?.session.peek(botId)?.bot.folder === folder) scans.set(botId, { folder, files })
  }

  function listedBots(session: BotSession): readonly LiveBot[] {
    return session.list().filter(({ bot }) => bot.kind === 'custom' || bot.preset !== undefined)
  }

  function overviewOf(session: BotSession, lease: UiAccountLease): CompanionOverview {
    const live = listedBots(session)
    const companions = live.map((entry) => buildSummary(entry.bot, entry.activity, contextOf(entry)))
    const draft = session.drafts().at(-1)
    const kinds = new Set(live.map(({ bot }) => bot.kind))
    return {
      sessionRevision: lease.sessionRevision, companions, ...session.readIssues,
      needsCustomerCount: companions.filter(({ needsCustomer }) => needsCustomer).length,
      // 手选空目录只在原处提示。取最近 20 条之前排除，免得反复选择挤掉真正的任务消息。
      recentRuns: listRecentRuns(live.map(({ bot }) => bot.kind !== 'tidy' ? bot : {
        ...bot,
        last: isEmptyTidyChoice(bot.last) ? null : bot.last,
        history: bot.history.filter((run) => !isEmptyTidyChoice(run)),
      })),
      suggestedKinds: ['mail', ...(['news', 'tidy'] as const).filter((kind) => !kinds.has(kind))],
      runsWithoutOpening: options.startsWithComputer(),
      draft: draft ? draftOf(draft) : null,
    }
  }

  function announce(session: BotSession, botId: string): void {
    if (current?.session !== session) return
    const { sessionRevision } = current.lease
    const live = session.peek(botId)
    // 界面可能已离开，仍由主程序在配置写好后收掉原稿。接单、失败、停止都不算成功。
    if (live?.bot.draft?.phase === 'configuring') {
      void requests.configured(current.owner, botId, live.bot.draft.request).catch(onError)
    }
    if (listeners.size === 0) return
    if (live?.bot.draft) {
      emit({ type: 'draft-changed', sessionRevision, draft: draftOf(live) })
      return
    }
    if (live && live.bot.removedAt === null) emit({ type: 'companion-changed', sessionRevision, detail: detailOf(live) })
    // 搬动的进度一秒好几次，总览不用跟着变。
    if (!live?.activity?.processed) emit({ type: 'overview-changed', sessionRevision, overview: overviewOf(session, current.lease) })
  }

  async function close(): Promise<void> {
    const session = current?.session
    current = null
    session?.dispose()
    closing = Promise.all([closing, session?.idle(), requests.idle()])
    await closing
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
  function act(input: unknown, work: (session: BotSession, botId: string, fields: Fields) => Promise<unknown>) {
    return reply(async () => {
      const fields = readFields(input)
      const botId = readId(fields, 'companionId')
      const { session } = await open()
      findBot(session, botId)
      await work(session, botId, fields)
      return detailOf(session.find(botId))
    })
  }

  /** 草稿和启用了的各走各的方法，拿错编号当作不存在。 */
  function findBot(session: BotSession, botId: string): LiveBot {
    const live = session.find(botId)
    if (live.bot.draft) throw new BotRequestError('COMPANION_NOT_FOUND', '这个 Bot 已不存在')
    return live
  }

  function findDraft(session: BotSession, draftId: string): LiveBot {
    const live = session.find(draftId)
    if (!live.bot.draft) throw new BotRequestError('REQUEST_NOT_FOUND', '这份配置已经启用或取消')
    return live
  }

  function actDraft(input: unknown, work: (session: BotSession, draftId: string, fields: Fields) => Promise<unknown>) {
    return reply(async () => {
      const fields = readFields(input)
      const draftId = readId(fields, 'draftId')
      const { session } = await open()
      findDraft(session, draftId)
      await work(session, draftId, fields)
      return draftOf(session.find(draftId))
    })
  }

  /** 只改眼前这一版；正在生成、试运行时不改。 */
  function requireDraft(bot: StoredBot, revision: number): NonNullable<StoredBot['draft']> {
    const { draft } = bot
    if (!draft || draft.revision !== revision) throw new BotRequestError('STALE_REVISION', '配置已更新，请重新查看')
    if (draft.phase === 'writing' || draft.phase === 'trying') throw new BotRequestError('ALREADY_RUNNING', '正在运行，请稍后再试')
    return draft
  }

  function addSite(sites: readonly StoredSite[], value: unknown): readonly StoredSite[] {
    const url = typeof value === 'string' ? parseSiteAddress(value) : null
    if (!url) throw new BotRequestError('SITE_NOT_ALLOWED', '请输入网站地址，例如 example.com')
    if (sites.some((site) => site.url === url.href)) return sites
    if (sites.length >= COMPANION_LIMITS.maxSites) throw new BotRequestError('LIMIT_REACHED', `最多添加 ${COMPANION_LIMITS.maxSites} 个网站`)
    return [...sites, { siteId: randomUUID(), name: url.hostname.replace(/^www\./, ''), url: url.href }]
  }

  function changeSites(sites: readonly StoredSite[], fields: Fields): readonly StoredSite[] {
    const removed = fields.removeSiteId === undefined ? null : readId(fields, 'removeSiteId')
    const left = sites.filter(({ siteId }) => siteId !== removed)
    return fields.addSite === undefined ? left : addSite(left, fields.addSite)
  }

  function addMemory(bot: StoredBot, text: string, memoryId: string = randomUUID()): StoredBot {
    if (bot.memories.length >= COMPANION_LIMITS.maxMemories) throw new BotRequestError('MEMORY_FULL', `已记满 ${COMPANION_LIMITS.maxMemories} 条`)
    return { ...bot, memories: [...bot.memories, { memoryId, text }] }
  }

  function rememberNewsRemoval(session: BotSession, botId: string, result: StoredNewsResult, memoryId: string, text: string): void {
    // 重试可能一直留着。按现有 Bot 和每个 Bot 当前这批资讯限量，不用定时清掉还能重试的编号。
    for (const id of removedDefaults.keys()) if (!session.peek(id)) removedDefaults.delete(id)
    const previous = removedDefaults.get(botId)
    const removed = new Map<string, string>()
    for (const { itemId, reducedBy, title } of result.items) {
      if (!reducedBy) continue
      const wasDefault = reducedBy === memoryId ? text === newsPreferenceText(title) : previous?.get(itemId) === reducedBy
      if (wasDefault) removed.set(itemId, reducedBy)
    }
    removedDefaults.set(botId, removed)
  }

  function requireRoom(session: BotSession): void {
    if (listedBots(session).length >= COMPANION_LIMITS.maxCompanions) throw new BotRequestError('LIMIT_REACHED', `最多添加 ${COMPANION_LIMITS.maxCompanions} 个 Bot`)
  }

  function listOutputRoots(): readonly string[] {
    return [options.findDocuments(), otherOutputRoot].filter((root): root is string => root !== null)
  }

  /** 依次试“文档”和客户另选的位置。文件夹还在却没做成的是别的原因，照实往外报，不换地方。 */
  async function inOutputRoot<T>(work: (root: string) => T | Promise<T>): Promise<T> {
    for (const root of listOutputRoots()) {
      try {
        return await work(root)
      } catch (error) {
        if (isFolderThere(root)) throw error
      }
    }
    throw new OutputRootMissingError()
  }

  /** 选中的编号换成名字。编号对不上的、读不了的一律不收。 */
  function readSelection(list: readonly CompanionSourceFile[], fileIds: readonly string[]): readonly string[] {
    const files = new Map(list.map((file) => [file.fileId, file]))
    return fileIds.map((fileId) => {
      const file = files.get(fileId)
      if (!file || file.unsupportedReason !== null) throw invalid('有的文件已不能读取，请重新选择')
      return file.name
    })
  }

  /** 先用原生窗口换目录，再单独勾文件。同名文件不能沿用上次的授权。 */
  async function changeSource(session: BotSession, botId: string, fields: Fields): Promise<void> {
    const live = session.find(botId)
    const { bot } = live
    if (bot.kind !== 'custom' || !bot.folder || !bot.source) throw invalid()
    if (live.activity || live.selecting || bot.run || bot.question) throw invalid('请先处理当前任务')
    if (hasUnsavedOutput(bot)) throw invalid('请先保存上次生成的表格')
    const choosing = 'chooseFolder' in fields
    const folder = bot.folder
    if (choosing) {
      if (fields.chooseFolder !== true || Object.keys(fields).length !== 2) throw invalid()
    } else if (!folder.allowed || readId(fields, 'folderId') !== folder.folderId || Object.keys(fields).length !== 3) {
      throw invalid('文件夹已变化，请重新选择')
    }
    const ids = choosing ? [] : readIds(fields.selectedFileIds, COMPANION_LIMITS.maxSourceFiles)
    if (!choosing && !ids.length) throw invalid('请至少选择一个文件')
    live.selecting = true
    try {
      const chosen = choosing ? await options.chooseFolder('更换后请重新勾选要发送给 AI 的文件') : folder.path
      if (chosen === null) return
      session.find(botId)
      const target = resolveTidyFolder(chosen, folders)
      const files = await listSourceFiles(target, folders)
      const nextFolder = choosing ? { folderId: randomUUID(), path: target, allowed: true } : folder
      const selected = readSelection(files, ids)
      await session.update(botId, (latest) => {
        if (latest.removedAt || latest.folder !== folder || latest.source !== bot.source || latest.run || latest.question || live.activity) {
          throw invalid('任务已变化，请重新选择文件')
        }
        return {
          ...latest, folder: nextFolder, source: { selected, known: files.map(({ name }) => name) },
          after: choosing ? null : localSlot(now()), before: null,
          ...(latest.stopReason === 'folder-unavailable' && { stopReason: null, stopDetail: null, failures: null }),
        }
      })
      session.find(botId)
      scans.set(botId, { folder: nextFolder, files })
    } finally {
      live.selecting = false
    }
  }

  function savedPath(target: string | null): string | null {
    return target !== null && listOutputRoots().some((root) => isSavedOutput(root, target)) ? target : null
  }

  /** 多点几次也只选一次位置、只写一份。 */
  async function openResultFile(session: BotSession, { bot }: LiveBot, fileId: string): Promise<void> {
    const result = bot.result?.kind === 'custom' ? bot.result : null
    const output = result?.outputs.find((candidate) => candidate.fileId === fileId)
    if (!result || !output) throw new BotRequestError('REQUEST_NOT_FOUND', '没有可以打开的文件')
    const pending = openingOutputs.get(output)
    if (pending) return pending
    const opening = openWorkbook(session, bot, result, output)
    openingOutputs.set(output, opening)
    try { await opening } finally { openingOutputs.delete(output) }
  }

  /** 试运行、写入失败或文件被移走时，按这次结果重建，不重读资料、不再问 AI。 */
  async function openWorkbook(session: BotSession, bot: StoredBot, result: StoredCustomResult, output: StoredCustomResult['outputs'][number]): Promise<void> {
    const saved = savedPath(output.path)
    if (saved !== null) return options.openPath(saved)
    function checkResult(): void {
      const latest = session.find(bot.botId).bot
      if (latest.result !== result || !!latest.draft !== !!bot.draft) throw new BotRequestError('REQUEST_NOT_FOUND', '结果已更新，请重新打开')
    }
    function save(root: string): Promise<string> {
      checkResult()
      return saveOutput(root, bot.name, output.name, result.blocks)
    }
    async function chooseAndSave(reason: string): Promise<string> {
      checkResult()
      const chosen = await options.chooseFolder(`${reason}，请选择其他保存位置`)
      checkResult()
      if (chosen === null) {
        if (reason === missingOutputReason) throw new BotRequestError('FOLDER_UNAVAILABLE', new OutputRootMissingError().message)
        throw new BotRequestError('OPERATION_FAILED', '文件未保存，可重新选择保存位置')
      }
      const file = await save(chosen).catch((error: unknown) => {
        throw new BotRequestError('OPERATION_FAILED', `${describeOutputFailure(error)}，请选择其他位置`)
      })
      checkResult()
      otherOutputRoot = chosen
      return file
    }
    // 缺少“文档”时先看看硬盘有没有接回来。已经写过却没写成时，直接让客户选位置。
    const detail = hasUnsavedOutput(bot) ? bot.stopDetail ?? missingOutputDetail : null
    const written = detail && detail !== missingOutputDetail
      ? await chooseAndSave(detail)
      : await inOutputRoot(save).catch((error: unknown) => chooseAndSave(describeOutputFailure(error)))
    await session.update(bot.botId, (latest) => {
      checkResult()
      const outputs = result.outputs.map((candidate) => candidate === output ? { ...candidate, path: written } : candidate)
      const next = { ...latest, result: { ...result, outputs } }
      if (!detail || outputs.some(({ path }) => path === null)) return next
      const suffix = `（${detail}）`
      const { last } = latest
      // 等客户保存期间错过的时间点不补跑。
      return {
        ...next, stopDetail: null,
        last: last?.summary.endsWith(suffix) ? { ...last, summary: last.summary.slice(0, -suffix.length) } : last,
        ...(latest.after !== null && { after: localSlot(now()), before: null }),
      }
    })
    session.find(bot.botId)
    if (!savedPath(written)) throw new BotRequestError('FOLDER_UNAVAILABLE', '文件已移动或无法打开，请重新打开表格')
    await options.openPath(written)
  }

  async function printBlocks(title: string, blocks: readonly CompanionResultBlock[] | null): Promise<void> {
    if (!blocks) throw new BotRequestError('REQUEST_NOT_FOUND', '没有可以打印的内容')
    const page = buildPrintPage(title, blocks)
    // 打印窗口一次只装得下这么多，再多就是一片空白。
    if (Buffer.byteLength(page) > 1_400_000) throw new BotRequestError('OPERATION_FAILED', '内容太多，无法打印，请减少后再试')
    await options.printHtml(page)
  }

  async function readOptions(): Promise<readonly ModelFamilyOption[]> {
    try {
      return await model.listOptions()
    } catch {
      return waitingOptions.map((option) => ({ ...option, unavailableReason: '暂时无法读取' }))
    }
  }

  function ownsLookup(session: BotSession): boolean {
    const account = options.currentAccount()
    return current?.session === session && account !== null && accountKey(account) === current.key
  }

  /** 详情先显示本机内容。读模型期间切换、反复打开的 Bot 共用同一份结果，各自只补一次。 */
  async function refreshOptions(session: BotSession, botId?: string): Promise<void> {
    // 草稿原文可能排队写了很久。旧会话既不能发起查询，也不能加入新会话正在读的那一份。
    if (!ownsLookup(session)) throw new BotRequestError('ACCOUNT_SWITCHED', '账号刚刚切换，请重试')
    if (!readingOptions) {
      const readers = new Set<string>()
      const done = readOptions().then((options) => {
        if (current?.session !== session) return
        readingOptions = null
        if (!ownsLookup(session)) return
        aiOptions = options
        for (const id of readers) {
          const live = session.peek(id)
          if (current?.session !== session) return
          if (live && !live.bot.draft && live.bot.removedAt === null) {
            // 等待期间可能改过设置，不能把点开那一刻的旧详情送回去。
            emit({ type: 'companion-changed', sessionRevision: current.lease.sessionRevision, detail: detailOf(live) })
          }
        }
      })
      readingOptions = { readers, done }
    }
    if (botId) readingOptions.readers.add(botId)
    return readingOptions.done
  }

  function onCount(bot: StoredBot, count: TidyFileCount): void {
    if (!bot.folder || current?.session.peek(bot.botId)?.bot.folder?.folderId !== bot.folder.folderId) return
    lastCount = { folderId: bot.folder.folderId, count }
    updateShortcut(bot.folder.path, count.count)
  }

  function updateShortcut(folder: string, count: number, chosen?: 'downloads' | 'desktop' | 'other'): void {
    placesRevision += 1
    tidyPlaces = tidyPlaces.map((entry) => {
      if (folders.platform === 'darwin') return chosen === entry.place ? { ...entry, fileCount: count } : entry
      const shortcut = options.findPlace(entry.place)
      return shortcut !== null && resolveRelocatedPath(shortcut) === folder ? { ...entry, fileCount: count } : entry
    })
  }

  async function refreshPlaces(bot?: StoredBot): Promise<void> {
    // macOS 枚举这两个位置就会弹授权框。只有亲自选择或运行时才读，拒绝后仍留两个入口。
    if (folders.platform === 'darwin') return
    const revision = ++placesRevision
    const time = now().getTime()
    const selected = bot?.folder
    // 从快捷入口选过的目录只数一次，卡片和提示必须看到同一份结果。读不出来也不能说是空的。
    const counts = new Map<string, Promise<TidyFileCount | null>>()
    function count(folder: string | null) {
      if (folder === null) return null
      // 实际路径只用来认出同一个目录，读取时原路径仍要过整理目录的全部检查。
      const key = resolveRelocatedPath(folder)
      const result = counts.get(key) ?? countTidyFiles(folder, folders, time)
      counts.set(key, result)
      return result
    }
    const [places, selectedCount] = await Promise.all([
      Promise.all(shortcuts.map(async (place) => ({ place, fileCount: (await count(options.findPlace(place)))?.count ?? null }))),
      selected?.allowed && !options.isElevated() ? count(selected.path) : null,
    ])
    if (revision !== placesRevision) return
    tidyPlaces = places
    lastCount = selected ? { folderId: selected.folderId, count: selectedCount } : null
  }

  /** 新建时先用能用的那一家，省得一上来就要改。 */
  async function pickFamily(session: BotSession): Promise<StoredBot['ai']> {
    await refreshOptions(session)
    if (!ownsLookup(session)) throw new BotRequestError('ACCOUNT_SWITCHED', '账号刚刚切换，请重试')
    // 都刚说过用不了时照旧从头选，不能一家都不剩。
    const answered = answeringFamilies()
    const choices = answered.length > 0 ? answered : aiOptions.filter(({ available }) => available).map(({ family }) => family)
    return choices.includes(defaultFamily) ? defaultFamily : choices[0] ?? defaultFamily
  }

  /** 能选、刚才也没说用不了的几家。 */
  function answeringFamilies(): StoredBot['ai'][] {
    const time = now().getTime()
    return aiOptions.filter(({ family, available }) => {
      const age = time - (refusedAt.get(family) ?? -Infinity)
      return available && (age < 0 || age >= refusedForMs)
    }).map(({ family }) => family)
  }

  function requireTidy({ bot }: Pick<LiveBot, 'bot'>, planId: string): StoredTidy {
    if (bot.tidy?.planId !== planId) throw new BotRequestError('STALE_REVISION', '整理方案已更新，请重新查看')
    return bot.tidy
  }

  function requireMovable(): void {
    if (options.isElevated()) throw new BotRequestError('FOLDER_NOT_ALLOWED', '请不要用管理员身份打开星芒，再使用文件整理')
  }

  function newBot(kind: StoredBot['kind'], ai: StoredBot['ai'], look: Pick<StoredBot, 'name' | 'avatar' | 'description'>): StoredBot {
    const current = now()
    return {
      version: 1, botId: randomUUID(), kind, ...look, ai,
      schedule: kind === 'tidy' ? { frequency: 'weekly', weekday: (current.getDay() || 7) as 1 | 2 | 3 | 4 | 5 | 6 | 7, time: '09:00' } : { frequency: 'daily', time: '08:00' },
      after: null, before: null, paused: false, stopReason: null, stopDetail: null, failures: null, folder: null, memories: [],
      run: null, last: null, history: [], tidy: null, undo: [], source: null, webAllowed: kind === 'news', sites: [],
      news: kind === 'news' ? { topics: [], pushed: [] } : null, question: null, result: null, draft: null, requests: [], removedAt: null,
    }
  }

  function getOverview(): Promise<UiResult<CompanionOverview, CompanionErrorCode>> {
    return reply(async () => {
      const { session, lease } = await open()
      const drafts = session.drafts()
      const draft = drafts.at(-1)?.bot.draft
      // 恢复草稿不会经过生成配置时的选型。只在能选 AI 的页面补读列表，不替客户试运行。
      const choosing = draft?.phase === 'configuring' || draft?.phase === 'failed'
      await Promise.all([
        ...[...session.list(), ...drafts].map(({ bot }) => scan(bot)),
        choosing ? refreshOptions(session) : null,
      ])
      if (current?.session !== session) throw new BotRequestError('ACCOUNT_SWITCHED', '账号刚刚切换，请重试')
      return overviewOf(session, lease)
    })
  }

  const stopWatching = options.onAccountChanged(() => {
    const before = current
    const after = sync()
    if (before === after) return
    // 每个账号能用哪几家不一样，上一个人撞过的不算到下一个人头上。
    refusedAt.clear()
    // 换了人，旧的那份马上作废，不等下一次有人来问。
    emit({ type: 'account-scope-reset', sessionRevision: after?.lease.sessionRevision ?? 0, lease: after?.lease ?? null })
  })

  return {
    wake() {
      current?.session.wake()
    },
    resumed() {
      current?.session.resumed()
    },
    activeWork() {
      const bots = current ? [...current.session.list(), ...current.session.drafts()] : []
      return {
        asking: bots.filter(({ activity }) => activity?.step === 'running').length,
        moving: bots.filter(({ activity }) => activity?.step === 'moving' || activity?.step === 'restoring').length,
        unsaved: bots.filter(({ pendingSave }) => pendingSave).length,
      }
    },
    async start() {
      await sync()?.ready.catch(() => undefined)
    },
    suspend() {
      if (current) {
        // 更新没装上时这份登录还在。只暂留没有写成的回答，不把整套会话带到下一次。
        const answers = new Map<string, PendingBotSave>()
        for (const live of current.session.list()) {
          if (live.pendingSave) answers.set(live.bot.botId, live.pendingSave)
        }
        if (answers.size) held = { key: current.key, answers }
      }
      suspended = true
      // 不看草稿读回来没有：连着停两次，第二次手上的名单可能还是空的。
      if (current) keptOptions = { key: current.key, options: aiOptions }
      return close()
    },
    async reopen() {
      suspended = false
      const overview = await getOverview()
      // 没登录的、没读出来的不说：页面还照原来的样子，下次点开再读。
      if (overview.ok) emit({ type: 'overview-changed', sessionRevision: overview.data.sessionRevision, overview: overview.data })
    },
    dispose() {
      disposed = true
      held = null
      undoTokens.clear()
      removedDefaults.clear()
      stopWatching()
      return close()
    },

    getOverview,
    getRequestDraft: () => reply(async () => {
      const opened = sync()
      if (!opened) throw new BotRequestError('UNAUTHENTICATED', '请先登录')
      const text = await requests.read(opened.owner)
      if (opened !== current) throw new BotRequestError('ACCOUNT_SWITCHED', '账号刚刚切换，请重试')
      return text
    }),
    saveRequestDraft: (input) => reply(async () => {
      const { text } = readFields(input)
      if (!isRequestText(text)) throw invalid()
      const opened = sync()
      if (!opened) throw new BotRequestError('UNAUTHENTICATED', '请先登录')
      await requests.save(opened.owner, text)
      return null
    }),
    getCompanion: (input) => act(input, async (session, botId) => {
      const { bot } = session.find(botId)
      const showPlaces = bot.kind === 'tidy' && !bot.tidy && !bot.run
      void refreshOptions(session, botId).catch(onError)
      await Promise.all([showPlaces ? refreshPlaces(bot) : null, scan(bot)])
    }),

    addPreset: (input) => reply(async () => {
      const { kind } = readFields(input)
      if (kind !== 'tidy' && kind !== 'news') throw invalid()
      const { session } = await open()
      const ai = await pickFamily(session)
      const findPreset = () => session.list().find(({ bot }) => bot.kind === kind)
      if (kind === 'tidy') await refreshPlaces(findPreset()?.bot)
      const existing = findPreset()
      if (existing) return detailOf(existing)
      requireRoom(session)
      const bot = newBot(kind, ai, presets[kind])
      return detailOf(session.preview(bot))
    }),

    describeDraft: (input) => reply(async () => {
      const fields = readFields(input)
      const requestId = readId(fields, 'clientRequestId')
      const request = readLine(fields, 'request', COMPANION_LIMITS.maxRequestLength, '要做的事')
      const chosen = fields.ai === undefined ? null : readFamily(fields.ai)
      const atClick = requests.revision()
      const { session, owner } = await open()
      const known = describing.get(requestId)
      if (known) return draftOf(findDraft(session, await known))
      // 连点两下、换个按钮再点，都不多花一次钱：上一份还在写就先等它。
      if (describing.has('') || session.drafts().some(({ bot }) => bot.draft!.phase === 'writing')) throw new BotRequestError('ALREADY_RUNNING', '正在生成配置，请稍候')
      requireRoom(session)
      const creating = (async () => {
        const original = await requests.prepare(owner, request, atClick)
        const picked = await pickFamily(session)
        const ai = chosen ?? picked
        // 读可用型号时可以回到新建页改写，连清空也算一次新输入。
        requests.assertCurrent(atClick)
        const drafts = session.drafts()
        const bot: StoredBot = {
          ...newBot('custom', ai, { name: '新的 Bot', avatar: draftAvatars[session.list().length % draftAvatars.length]!, description: request }),
          draft: { revision: 1, phase: 'writing', request, needsFolder: false, failedAt: null, failureMessage: null },
        }
        await session.create(bot)
        try {
          requests.assertCurrent(atClick)
          // 没启用的旧草稿不留。
          for (const old of drafts) await session.discard(old.bot.botId).catch(onError)
          requests.assertCurrent(atClick)
        } catch (error) {
          // 已写入但还没开始，不能留下一个永远显示「正在生成」的配置。
          await session.discard(bot.botId).catch(onError)
          throw error
        }
        requests.submitted(bot.botId, atClick, original)
        await session.start(bot.botId, requestId, 'describe')
        return bot.botId
      })()
      describing.set(requestId, creating)
      describing.set('', creating)
      try {
        return draftOf(session.find(await creating))
      } catch (error) {
        describing.delete(requestId)
        throw error
      } finally {
        describing.delete('')
      }
    }),
    updateDraft: (input) => actDraft(input, async (session, draftId, fields) => {
      const revision = readRevision(fields)
      const name = fields.name === undefined ? null : readLine(fields, 'name', COMPANION_LIMITS.maxNameLength, '名称')
      const description = fields.description === undefined ? null : readLine(fields, 'description', COMPANION_LIMITS.maxDescriptionLength, '任务')
      const avatar = fields.avatar === undefined ? null : avatars.find((candidate) => candidate === fields.avatar)
      if (avatar === undefined) throw invalid()
      const schedule = fields.schedule === undefined ? null : readSchedule(fields.schedule)
      const ai = fields.ai === undefined ? null : readFamily(fields.ai)
      const allowed = fields.folderAllowed === undefined ? null : readSwitch(fields.folderAllowed)
      const webAllowed = fields.webAllowed === undefined ? null : readSwitch(fields.webAllowed)
      const selected = fields.selectedFileIds === undefined ? null : readSelection(scannedFiles(session.find(draftId).bot), readIds(fields.selectedFileIds, COMPANION_LIMITS.maxSourceFiles))
      await session.update(draftId, (bot) => ({
        ...bot,
        ...(name !== null && { name }), ...(description !== null && { description }), ...(avatar && { avatar }), ...(schedule && { schedule }), ...(ai && { ai }),
        ...(allowed !== null && bot.folder && { folder: { ...bot.folder, allowed } }),
        ...(webAllowed !== null && { webAllowed }),
        ...(selected && { source: { selected, known: bot.source?.known ?? selected } }),
        sites: changeSites(bot.sites, fields),
        draft: { ...requireDraft(bot, revision), revision: revision + 1 },
      }))
      await scan(session.find(draftId).bot)
    }),
    chooseDraftFolder: (input) => actDraft(input, async (session, draftId, fields) => {
      const revision = readRevision(fields)
      requireDraft(session.find(draftId).bot, revision)
      const chosen = await options.chooseFolder()
      if (chosen === null) return
      const target = resolveTidyFolder(chosen, folders)
      const files = await listSourceFiles(target, folders)
      await session.update(draftId, (bot) => ({
        ...bot, folder: { folderId: randomUUID(), path: target, allowed: true }, source: { selected: [], known: files.map(({ name }) => name) },
        draft: { ...requireDraft(bot, revision), revision: revision + 1 },
      }))
      scans.set(draftId, { folder: session.find(draftId).bot.folder!, files })
    }),
    tryDraft: (input) => actDraft(input, async (session, draftId, fields) => {
      const requestId = readId(fields, 'clientRequestId')
      const revision = readRevision(fields)
      const feedback = fields.feedback === undefined ? null : readLine(fields, 'feedback', COMPANION_LIMITS.maxMemoryLength, '修改意见')
      const { bot } = session.find(draftId)
      if (!bot.requests.some(({ id }) => id === requestId)) {
        const { needsFolder } = requireDraft(bot, revision)
        if (needsFolder && !bot.folder?.allowed) throw invalid('请先授权文件夹')
        if (needsFolder && !bot.source?.selected.length) throw invalid('请选择文件')
        if (bot.webAllowed && bot.sites.length === 0) throw invalid('请添加网站')
      }
      await session.start(draftId, requestId, 'try', {
        change: (latest) => ({
          ...(feedback === null ? latest : addMemory(latest, feedback)),
          draft: { ...requireDraft(latest, revision), revision: revision + 1, phase: 'trying', failedAt: null, failureMessage: null },
        }),
      })
    }),
    enableDraft: (input) => reply(async () => {
      const fields = readFields(input)
      const draftId = readId(fields, 'draftId')
      const revision = readRevision(fields)
      const { session } = await open()
      const { bot } = session.find(draftId)
      // 点了两下，第二下来的时候已经启用了。
      if (bot.draft) {
        await session.update(draftId, (latest) => {
          if (requireDraft(latest, revision).phase !== 'reviewing' || !latest.result) throw invalid('请先试运行')
          // 重新生成失败时，客户仍可启用上一次的结果。那次试运行的暂停原因不能带过去。
          return { ...latest, draft: null, stopReason: null, stopDetail: null, requests: [], after: localSlot(now()), before: null }
        })
      }
      await scan(session.find(draftId).bot)
      return detailOf(session.find(draftId))
    }),
    openDraftOutput: (input) => reply(async () => {
      const fields = readFields(input)
      const { session } = await open()
      await openResultFile(session, findDraft(session, readId(fields, 'draftId')), readId(fields, 'fileId'))
      return null
    }),
    printDraft: (input) => reply(async () => {
      const { session } = await open()
      const { bot } = findDraft(session, readId(readFields(input), 'draftId'))
      await printBlocks(bot.name, bot.result?.kind === 'custom' ? bot.result.blocks : null)
      return null
    }),
    stopDraft: (input) => actDraft(input, async (session, draftId) => {
      if (session.find(draftId).bot.draft!.phase === 'writing') throw invalid()
      await session.stopDraft(draftId)
    }),
    discardDraft: (input) => reply(async () => {
      const draftId = readId(readFields(input), 'draftId')
      const { session, owner } = await open()
      const draft = findDraft(session, draftId).bot.draft!
      // 「重新描述」必须先存好原话再丢配置。
      await requests.restore(owner, draftId, draft.request, draft.phase === 'writing')
      await session.discard(draftId)
      scans.delete(draftId)
      return requests.discarded(draftId) ? { useSavedRequest: true as const } : null
    }),

    updateSettings: (input) => act(input, async (session, botId, fields) => {
      if ('chooseFolder' in fields || 'folderId' in fields || 'selectedFileIds' in fields) {
        return changeSource(session, botId, fields)
      }
      const schedule = fields.schedule === undefined ? null : readSchedule(fields.schedule)
      const automatic = fields.scheduleEnabled === undefined ? null : readSwitch(fields.scheduleEnabled)
      if (automatic && session.find(botId).selecting) throw invalid('请先确认要整理的文件夹')
      const ai = fields.ai === undefined ? null : readFamily(fields.ai)
      const allowed = fields.folderAllowed === undefined ? null : readSwitch(fields.folderAllowed)
      const webAllowed = fields.webAllowed === undefined ? null : readSwitch(fields.webAllowed)
      const changesWeb = webAllowed !== null || fields.addSite !== undefined || fields.removeSiteId !== undefined
      if (changesWeb && session.find(botId).bot.kind !== 'custom') throw invalid()
      await session.update(botId, (bot) => {
        if (automatic !== null && bot.kind === 'custom') throw invalid()
        const next = {
          ...bot,
          ...(webAllowed !== null && { webAllowed }), sites: changeSites(bot.sites, fields),
          ...(schedule && { schedule }), ...(ai && { ai }),
          ...(automatic !== null && bot.preset?.scheduleNeedsConfirmation && { preset: { tidyFileCount: bot.preset.tidyFileCount } }),
          ...(allowed !== null && bot.folder && { folder: { ...bot.folder, allowed } }),
        }
        if (automatic && (!bot.preset || !isSetUp(next))) throw invalid('请先完成设置，再开启自动运行')
        if (automatic === false || !isSetUp(next)) return { ...next, after: null, before: null }
        if (automatic && bot.after === null) {
          // 以本地日历为准。即使今天还没到设定时间，也只从明天开始。
          const endOfDay = new Date(now().getTime())
          endOfDay.setHours(23, 59, 0, 0)
          return { ...next, after: localSlot(endOfDay), before: null }
        }
        if (!schedule || bot.after === null) return next
        const current = localSlot(now())
        return { ...next, after: bot.kind !== 'custom' && bot.after > current ? bot.after : current, before: null }
      })
      if (allowed) {
        const { bot } = session.find(botId)
        if (bot.kind === 'custom' && bot.folder?.allowed) {
          await scan(bot)
          if (session.find(botId).bot.folder === bot.folder) announce(session, botId)
        }
      }
    }),
    updateNewsSettings: (input) => act(input, async (session, botId, fields) => {
      if (session.find(botId).bot.kind !== 'news' || fields.recommendedSourcesEnabled === true) throw invalid()
      let topics: readonly string[] | null = null
      if (fields.topics !== undefined) {
        if (!Array.isArray(fields.topics) || fields.topics.length > COMPANION_LIMITS.maxTopics) throw invalid(`最多添加 ${COMPANION_LIMITS.maxTopics} 个主题`)
        topics = [...new Set(fields.topics.map((topic) => readLine({ topic }, 'topic', COMPANION_LIMITS.maxTopicLength, '主题')))]
      }
      await session.update(botId, (bot) => {
        const next = { ...bot, sites: changeSites(bot.sites, fields), ...(topics && { news: { ...bot.news!, topics } }) }
        if (!isSetUp(next)) return { ...next, after: null, before: null }
        if (bot.preset) return next
        requireRoom(session)
        return { ...next, preset: { tidyFileCount: null } }
      })
    }),

    chooseTidyFolder: (input) => act(input, async (session, botId, fields) => {
      const requestId = readId(fields, 'clientRequestId')
      const { place } = fields
      if (place !== 'downloads' && place !== 'desktop' && place !== 'other') throw invalid()
      const { bot } = session.find(botId)
      if (bot.kind !== 'tidy') throw invalid()
      requireMovable()
      await session.selectFolder(botId, requestId, `folder:${place}`, async () => {
        const chosen = place === 'other' ? await options.chooseFolder() : requireTidyShortcut(options.findPlace(place), placeNames[place], folders)
        if (chosen === null) return null
        session.find(botId)
        const target = resolveTidyFolder(chosen, folders)
        const identity = inspectTidyFolderIdentity(target)
        const { files, remaining, recent } = await listTidyFiles(target, folders, now().getTime())
        if (!session.find(botId).bot.preset) requireRoom(session)
        if (identity !== null && identity !== inspectTidyFolderIdentity(target)) throw invalid('文件夹有变化，请重新选择')
        const count = files.length + remaining
        // 重选原目录时编号不变，不能再用上次打开详情时的数量。
        lastCount = null
        chosenCount = { path: target, count: { count, recent } }
        updateShortcut(target, count, place)
        return { path: target, count, identity }
      })
    }),

    runNow: (input) => act(input, async (session, botId, fields) => {
      const requestId = readId(fields, 'clientRequestId')
      const { bot } = session.find(botId)
      if (resolveState(bot, null) === 'setup-required') throw invalid('请先完成设置')
      if (bot.paused) throw invalid('请先恢复运行')
      await session.start(botId, requestId, 'run')
    }),
    continueRun: (input) => act(input, async (session, botId, fields) => {
      if ('saveAnswerId' in fields) {
        if ('clientRequestId' in fields) throw invalid()
        return session.saveAnswer(botId, readId(fields, 'saveAnswerId'))
      }
      const requestId = readId(fields, 'clientRequestId')
      const { bot } = session.find(botId)
      if (bot.question && bot.stopReason !== null) {
        await session.reopenQuestion(botId)
        return
      }
      if (bot.stopReason === null && !bot.requests.some(({ id }) => id === requestId)) throw invalid('没有可以继续的任务')
      await session.start(botId, requestId, 'continue', { resume: true })
    }),
    stopRun: (input) => act(input, (session, botId) => session.stop(botId)),
    pause: (input) => act(input, (session, botId) => session.pause(botId)),
    resume: (input) => act(input, (session, botId) => session.resume(botId)),
    remove: (input) => reply(async () => {
      const botId = readId(readFields(input), 'companionId')
      const opened = await open()
      findBot(opened.session, botId)
      const removedAt = await opened.session.remove(botId)
      const undoToken = randomUUID()
      pruneUndoTokens()
      undoTokens.set(undoToken, { key: accountKey(opened), botId, removedAt })
      return { undoToken }
    }),
    undoRemove: (input) => reply(async () => {
      const undoToken = readId(readFields(input), 'undoToken')
      const opened = await open()
      pruneUndoTokens()
      const removal = undoTokens.get(undoToken)
      if (!removal || removal.key !== accountKey(opened)) throw new BotRequestError('REQUEST_NOT_FOUND', '已无法撤销')
      await opened.session.undoRemove(removal.botId, removal.removedAt)
      undoTokens.delete(undoToken)
      return detailOf(opened.session.find(removal.botId))
    }),

    answerQuestion: (input) => act(input, async (session, botId, fields) => {
      const requestId = readId(fields, 'clientRequestId')
      const questionId = readId(fields, 'requestId')
      const remember = fields.remember === undefined ? null : readLine(fields, 'remember', COMPANION_LIMITS.maxMemoryLength, '记忆')
      const { bot } = session.find(botId)
      if (!bot.requests.some(({ id }) => id === requestId) && bot.question?.requestId !== questionId) throw new BotRequestError('REQUEST_NOT_FOUND', '这个问题已经处理过了')
      await session.start(botId, requestId, `answer:${questionId}`, {
        resume: true,
        change(latest) {
          if (latest.question?.requestId !== questionId) return latest
          const answered = appendAnswer(latest, readAnswer(latest.question.items[0]!, fields))
          return remember === null ? answered : addMemory(answered, remember)
        },
      })
    }),
    decideNewFiles: (input) => act(input, async (session, botId, fields) => {
      const { decision } = fields
      if (decision !== 'allow' && decision !== 'ignore') throw invalid()
      await scan(session.find(botId).bot)
      const scanned = session.find(botId).bot
      const fresh = new Map(findNewFiles(scanned, scannedFiles(scanned)).map((file) => [file.fileId, file.name]))
      const names = readIds(fields.fileIds, tidyLimits.files).flatMap((fileId) => fresh.get(fileId) ?? [])
      await session.update(botId, (bot) => {
        if (!bot.source || bot.folder !== scanned.folder) throw invalid()
        if (hasUnsavedOutput(bot)) throw invalid('请先保存上次生成的表格，再确认新文件')
        const selected = decision === 'allow' ? [...new Set([...bot.source.selected, ...names])] : bot.source.selected
        if (selected.length > COMPANION_LIMITS.maxSourceFiles) throw new BotRequestError('LIMIT_REACHED', `一次最多读取 ${COMPANION_LIMITS.maxSourceFiles} 个文件`)
        return { ...bot, source: { selected, known: [...new Set([...bot.source.known, ...names])] } }
      })
    }),

    saveMemory: (input) => act(input, async (session, botId, fields) => {
      const text = readLine(fields, 'text', COMPANION_LIMITS.maxMemoryLength, '记忆')
      const memoryId = fields.memoryId === undefined ? null : readId(fields, 'memoryId')
      const restoreId = fields.restoreId === undefined ? null : readId(fields, 'restoreId')
      if (memoryId !== null && restoreId !== null) throw invalid()
      await session.update(botId, (bot) => {
        if (restoreId !== null) {
          // 资讯用原编号认“减少此类内容”。写成后回话丢了，再试也不能多一条或覆盖后来的编辑。
          return bot.memories.some((memory) => memory.memoryId === restoreId) ? bot : addMemory(bot, text, restoreId)
        }
        if (memoryId !== null) {
          if (!bot.memories.some((memory) => memory.memoryId === memoryId)) throw new BotRequestError('REQUEST_NOT_FOUND', '这条记忆已删除')
          return { ...bot, memories: bot.memories.map((memory) => memory.memoryId === memoryId ? { memoryId, text } : memory) }
        }
        return addMemory(bot, text)
      })
    }),
    removeMemory: (input) => act(input, async (session, botId, fields) => {
      const memoryId = readId(fields, 'memoryId')
      await session.update(botId, (bot) => {
        const memory = bot.memories.find((entry) => entry.memoryId === memoryId)
        if (!memory) return bot
        if (bot.result?.kind === 'news') rememberNewsRemoval(session, botId, bot.result, memoryId, memory.text)
        return { ...bot, memories: bot.memories.filter((entry) => entry.memoryId !== memoryId) }
      })
    }),
    setNewsItemReduced: (input) => act(input, async (session, botId, fields) => {
      const itemId = readId(fields, 'itemId')
      const reduced = readSwitch(fields.reduced)
      await session.update(botId, (bot) => {
        const { result } = bot
        const item = result?.kind === 'news' ? result.items.find((candidate) => candidate.itemId === itemId) : undefined
        if (result?.kind !== 'news' || !item) throw new BotRequestError('REQUEST_NOT_FOUND', '这条资讯已更新')
        const known = bot.memories.some(({ memoryId }) => memoryId === item.reducedBy)
        if (known === reduced) return bot
        // 客户改写过的原编号留给撤销或重试，否则重新标记的默认文字会被误认成已恢复。
        const wasDefault = removedDefaults.get(botId)?.get(itemId) === item.reducedBy
        const memoryId = item.reducedBy && (!reduced || wasDefault) ? item.reducedBy : randomUUID()
        const changed = reduced
          ? addMemory(bot, newsPreferenceText(item.title), memoryId)
          : { ...bot, memories: bot.memories.filter((memory) => memory.memoryId !== item.reducedBy) }
        return { ...changed, result: { ...result, items: result.items.map((candidate) => candidate === item ? { ...item, reducedBy: reduced ? memoryId : null } : candidate) } }
      })
    }),
    openNewsSource: (input) => reply(async () => {
      const fields = readFields(input)
      const { session } = await open()
      const { bot } = findBot(session, readId(fields, 'companionId'))
      const itemId = readId(fields, 'itemId')
      const url = bot.result?.kind === 'news' ? bot.result.items.find((item) => item.itemId === itemId)?.url : undefined
      if (url === undefined) throw new BotRequestError('REQUEST_NOT_FOUND', '这条资讯已更新')
      // 地址是程序读网页时记下的。再核对一遍它确实在客户自己加的网站上。
      const target = parseSiteAddress(url, maximumLinkLength)
      if (!target || !bot.sites.some((site) => isSameSite(new URL(site.url), target))) throw new BotRequestError('SITE_NOT_ALLOWED', '这个网站已不在来源中')
      await options.openExternal(target.href)
      return null
    }),

    updateTidyPlan: (input) => act(input, async (session, botId, fields) => {
      const planId = readId(fields, 'planId')
      const revision = readRevision(fields)
      await session.update(botId, (bot) => {
        const tidy = requireTidy({ bot }, planId)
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
      if ('saveRevision' in fields) {
        await session.saveTidyResult(botId, tidy.planId, readRevision({ revision: fields.saveRevision }))
        return
      }
      if (tidy.phase !== 'moved' || tidy.notMoved.length === 0) throw invalid('没有要继续整理的文件')
      requireMovable()
      resolveTidyFolder(tidy.root, folders)
      await session.startMoves(botId)
    }),
    restoreTidyPlan: (input) => act(input, async (session, botId, fields) => {
      const planId = readId(fields, 'planId')
      const past = session.find(botId).bot.undo.find((candidate) => candidate.planId === planId)
      if (past) {
        requireMovable()
        resolveTidyFolder(past.journal.root, folders)
        session.startPastRestore(botId, planId)
        return
      }
      const tidy = requireTidy(session.find(botId), planId)
      if (!tidy.journal || (tidy.phase !== 'moved' && !(tidy.phase === 'restored' && tidy.notRestored.length > 0))) throw invalid('没有要还原的文件')
      requireMovable()
      resolveTidyFolder(tidy.root, folders)
      await session.startRestore(botId)
    }),

    openOutput: (input) => reply(async () => {
      const fields = readFields(input)
      const { session } = await open()
      const live = findBot(session, readId(fields, 'companionId'))
      if (fields.fileId === undefined) {
        const saved = live.bot.result?.kind === 'custom' ? savedPath(live.bot.result.outputs[0]?.path ?? null) : null
        const folder = saved !== null ? path.dirname(saved) : await inOutputRoot((root) => ensureOutputFolder(root, live.bot.name)).catch((error: unknown) => {
          if (error instanceof OutputRootMissingError) throw new BotRequestError('FOLDER_UNAVAILABLE', error.message)
          throw new BotRequestError('OPERATION_FAILED', '无法打开输出文件夹')
        })
        findBot(session, live.bot.botId)
        await options.openPath(folder)
      } else await openResultFile(session, live, readId(fields, 'fileId'))
      return null
    }),
    openTidyFolder: (input) => reply(async () => {
      const fields = readFields(input)
      const { session } = await open()
      const { bot } = findBot(session, readId(fields, 'companionId'))
      const root = bot.folder?.path
      if (root === undefined) throw new BotRequestError('FOLDER_UNAVAILABLE', '请先选择文件夹')
      let target = resolveTidyFolder(root, folders)
      if (fields.folderId !== undefined) {
        const folderId = readId(fields, 'folderId')
        const folder = bot.tidy?.folders.find((candidate) => candidate.folderId === folderId)
        if (!folder || bot.tidy?.root !== root) throw new BotRequestError('FOLDER_UNAVAILABLE', '找不到这个文件夹')
        target = path.join(target, folder.name)
        // 整理以后客户可能把它换成了链接或文件，那样打开的就是别的东西。
        if (!isRealFolder(target)) throw new BotRequestError('FOLDER_UNAVAILABLE', '找不到这个文件夹')
        target = resolveTidyFolder(target, folders)
      }
      if (!isRealFolder(target)) throw new BotRequestError('FOLDER_UNAVAILABLE', '找不到这个文件夹')
      await options.openPath(target)
      return null
    }),
    printResult: (input) => reply(async () => {
      const fields = readFields(input)
      const { session } = await open()
      const { bot } = findBot(session, readId(fields, 'companionId'))
      await printBlocks(bot.name, bot.result?.kind === 'custom' && bot.last?.runId === readId(fields, 'runId') ? bot.result.blocks : null)
      return null
    }),

    subscribe(listener) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
  }
}

/** 客户的回答拼成一句话交给 AI。没选也没写就照实说没有回答，不替客户挑。 */
export function readAnswer({ id, question, options }: ChatQuestionItem, fields: Fields): string {
  const chosen = isRecord(fields.answers) && Object.hasOwn(fields.answers, id) ? fields.answers[id] : []
  const written = isRecord(fields.freeTextAnswers) && Object.hasOwn(fields.freeTextAnswers, id) ? fields.freeTextAnswers[id] : undefined
  if (!Array.isArray(chosen) || chosen.length > 1 || !chosen.every((label) => options.some((option) => option.label === label))) throw invalid('请重新选择')
  if (written !== undefined && (typeof written !== 'string' || written.length > 500)) throw invalid('回答最多 500 个字')
  const parts = [...chosen as readonly string[], ...(typeof written === 'string' ? [cleanLine(written)] : [])].filter((part) => part !== '')
  if (fields.unanswered === true) return `客户没有回答“${question}”。请按最稳妥的理解做完，并在文字里写明这一处没有得到回答。`
  if (parts.length === 0) throw invalid('请先回答')
  return `关于“${question}”，客户的回答是：${parts.join('；')}`
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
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
