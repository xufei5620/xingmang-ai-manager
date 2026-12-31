import type {
  CompanionDetail,
  CompanionDomainEvent,
  CompanionDomainService,
  CompanionDraft,
  CompanionOverview,
  CompanionSchedule,
} from '../../../core/companion-contract'
import type { UiResult } from '../../../core/common'
import type { ToastMessage } from '../../ui/Toast'
import type { MemoryUndo } from './memory-undo'
import type { BotsActions, BotsView, DraftChange, MemoryRetry, MemorySaveResult, NewsChange, SettingsChange } from './types'

type Reply<TData> = Promise<{ readonly ok: true; readonly data: TData } | { readonly ok: false; readonly error: { readonly code: string; readonly customerMessage: string } }>

/** 契约里的错误码以外，公用部分还会回几种，所以这里不限定错误码。 */
export type BotsApi = {
  readonly [TName in keyof CompanionDomainService]: CompanionDomainService[TName] extends (...input: infer TInput) => Promise<UiResult<infer TData, string>>
    ? (...input: TInput) => Reply<TData>
    : CompanionDomainService[TName]
}

export interface BotsState {
  /** 第一次读到之前是 null。 */
  readonly overview: CompanionOverview | null
  readonly describing: boolean
  readonly view: BotsView
  readonly loadFailed: string | null
  readonly newCompanionId: string | null
  readonly memoryRetries: readonly MemoryRetry[]
}

export interface BotsControllerOptions {
  /** 同一个人续期后会换一份，所以每次现取。 */
  service(): BotsApi
  memory(): MemoryUndo
  newId(): string
  showToast(message: ToastMessage): void
  onOpenMail(): void
  onRecharge(): void
  onChangeStartAtLogin(enabled: boolean): void
}

export interface BotsController {
  readonly actions: BotsActions
  getState(): BotsState
  subscribe(listener: () => void): () => void
  /** 开始收事件、读第一份。返回停止的函数。 */
  connect(): () => void
  reload(): void
}

type ShownDraftChange = Partial<Pick<CompanionDraft, 'name' | 'avatar' | 'description' | 'schedule' | 'ai'>> & { readonly selectedFileIds?: readonly string[] }
function applyDraftEdit(draft: CompanionDraft, { selectedFileIds, ...change }: ShownDraftChange): CompanionDraft {
  return { ...draft, ...change, ...(selectedFileIds && { files: draft.files.map((file) => ({ ...file, selected: selectedFileIds.includes(file.fileId) })) }) }
}

type ShownBotChange = { readonly schedule?: CompanionSchedule; readonly ai?: CompanionDetail['ai']; readonly topics?: readonly string[] }

/** 说不准到底收没收到时才沿用原来的编号；明确被拒绝的，下一次点就是新的一次。 */
const unsureCodes = new Set(['OPERATION_FAILED', 'UNAVAILABLE'])
const failedToReach = '暂时无法完成，请重试'

// 回执丢失时先核对。桥接函数可能在返回 Promise 之前就中断。
async function memoryReply(request: () => Reply<CompanionDetail>) {
  try {
    return await request()
  } catch {
    return null
  }
}

/** 编辑沿用旧编号，还得核对主进程按 bot-input.cleanLine 存下的文字。 */
function storedMemoryText(text: string): string {
  return text.normalize('NFC').replace(/[\u0000-\u001f\u007f\u200b-\u200f\u2028-\u202e\u2066-\u2069\ufeff]/g, ' ').replace(/\s+/g, ' ').trim()
}

/** Bot 页面的数据和动作。画面只管画，先后、重试、撤销都在这里。 */
export function createBotsController(options: BotsControllerOptions): BotsController {
  const { newId, showToast } = options
  const listeners = new Set<() => void>()
  let server: BotsState = { overview: null, view: { page: 'overview' }, loadFailed: null, newCompanionId: null, memoryRetries: [], describing: false }
  let state = server
  /** 点了还没存完的几样，先照客户点的显示，快点几下每一下都算数。 */
  const draftEdits: { readonly draftId: string; readonly change: ShownDraftChange }[] = []
  const botEdits: { readonly companionId: string; readonly change: ShownBotChange }[] = []
  /** 同一个 Bot 的保存和动作一件一件来，后面的总是带着最新的版本号。 */
  const lanes = new Map<string, Promise<boolean>>()
  const running = new Map<string, Promise<boolean>>()
  const attempts = new Map<string, string>()
  // 只保留这页最后一次没核实的新增。读回时写入可能还在路上，重试也只能补同一条。
  let addition: { companionId: string; text: string; id: string; scope: AbortSignal } | undefined
  let visit = 0
  let opening: { readonly companionId: string; aiOptions?: CompanionDetail['aiOptions'] } | null = null
  /** 离开新建那一页再回来，还是原来那张。 */
  let kept: CompanionDraft | null = null
  // 一次只生成一份。离开再回来不算改过，清空后打回原句也算改过。
  let generation: { edited: boolean; early?: CompanionDraft; draftId?: string } | null = null
  /** 只在刚打开这一页时向主进程要一次，之后以这里的为准，晚到的总览不会把放弃的那份带回来。 */
  let draftKnown = false

  /** 一个 Bot 都没有时，列表上没有「新建」可点，新建到一半的那份要摆在上面。没生成成的只剩一句话，原话还在输入框里。 */
  function unfinishedDraft(): CompanionDraft | null {
    if (server.overview?.companions.length !== 0 || !kept) return null
    return kept.phase === 'failed' && kept.failedAt === 'writing' ? null : kept
  }

  function applyEdits(): BotsState {
    const { view } = server
    if (view.page === 'overview') {
      const draft = unfinishedDraft()
      return draft ? { ...server, view: { page: 'overview', draft } } : server
    }
    if (view.page === 'create' && view.draft) {
      const { draft } = view
      const edits = draftEdits.filter(({ draftId }) => draftId === draft.draftId)
      return edits.length === 0 ? server : { ...server, view: { ...view, draft: edits.reduce((shown, { change }) => applyDraftEdit(shown, change), draft) } }
    }
    if (view.page !== 'detail') return server
    let { bot } = view
    const memoryRetries = server.memoryRetries.filter((item) => item.companionId === bot.companionId)
    if (memoryRetries.length) bot = { ...bot, memoryRetries }
    for (const { companionId, change: { topics, ...rest } } of botEdits) {
      if (companionId === bot.companionId) bot = { ...bot, ...rest, ...(topics && bot.news && { news: { ...bot.news, topics } }) }
    }
    return bot === view.bot ? server : { ...server, view: { page: 'detail', bot } }
  }

  function commit(next: Partial<BotsState> = {}): void {
    server = { ...server, ...next }
    state = applyEdits()
    for (const listener of [...listeners]) listener()
  }

  async function call<TData>(request: () => Reply<TData>, accept?: (data: TData) => void, scope?: AbortSignal): Promise<{ readonly ok: boolean; readonly unsure: boolean }> {
    if (scope?.aborted) return { ok: false, unsure: false }
    let reply: Awaited<Reply<TData>>
    try {
      reply = await request()
    } catch {
      if (!scope?.aborted) showToast({ text: failedToReach, signal: scope })
      return { ok: false, unsure: true }
    }
    if (scope?.aborted) return { ok: false, unsure: false }
    if (reply.ok) {
      accept?.(reply.data)
      return { ok: true, unsure: false }
    }
    // 换了账号，整页会重来，不用再说一句。
    if (reply.error.code !== 'ACCOUNT_SWITCHED') showToast({ text: reply.error.customerMessage, signal: scope })
    if (reply.error.code === 'STALE_REVISION') refreshView()
    return { ok: false, unsure: unsureCodes.has(reply.error.code) }
  }

  /** 排在同一个对象前面几件的后面。前面的没成，后面的就不做了。 */
  function enqueue(lane: string, work: () => Promise<boolean>, needsPrevious: boolean): Promise<boolean> {
    const previous = lanes.get(lane) ?? Promise.resolve(true)
    const next = previous.then((ok) => ok || !needsPrevious ? work() : false)
    // 几处改动里有一处没存上，后面的动作就都不做：客户眼前的跟存下的不是一回事。
    const settled = Promise.all([previous, next]).then((results) => results.every(Boolean))
    lanes.set(lane, settled)
    void settled.then(() => { if (lanes.get(lane) === settled) lanes.delete(lane) })
    return next
  }

  /** 同一个动作还没回来，再点就等同一次。 */
  function once(key: string, start: () => Promise<boolean>): Promise<boolean> {
    const active = running.get(key)
    if (active) return active
    const next = start().finally(() => { running.delete(key) })
    running.set(key, next)
    return next
  }

  async function pay<TData>(key: string, request: (clientRequestId: string) => Reply<TData>, accept: (data: TData) => void): Promise<boolean> {
    const clientRequestId = attempts.get(key) ?? newId()
    attempts.set(key, clientRequestId)
    const { ok, unsure } = await call(() => request(clientRequestId), accept)
    if (!unsure) attempts.delete(key)
    return ok
  }

  function showBot(bot: CompanionDetail): void {
    options.memory().observe(bot)
    if (server.view.page === 'detail' && server.view.bot.companionId === bot.companionId) commit({ view: { page: 'detail', bot } })
  }

  function reportPrevious(draft: CompanionDraft): void {
    if (draft.phase === 'writing') return
    generation = null
    // 已生成的配置仍能从「新建 Bot」打开。失败只报一次，不能把原话带回正在写的新稿。
    if (draft.phase === 'configuring') {
      kept = draft
      showToast({ text: '上一条描述已发送，已生成配置。' })
    } else {
      showToast({ text: `上一条描述未生成配置。${draft.failureMessage ?? '请先核对用量。'}`, important: true })
    }
    commit({ describing: false })
  }

  function showDraft(draft: CompanionDraft): void {
    if (generation?.draftId === draft.draftId) {
      reportPrevious(draft)
      return
    }
    // 生成回执带回编号前，完成事件可能已经到了。只在回执确认是同一份后才采纳。
    if (generation && !generation.draftId && kept?.draftId !== draft.draftId) {
      if (!generation.early || draft.revision > generation.early.revision) generation.early = draft
      return
    }
    // 晚到的旧一版不盖住新的。
    if (kept?.draftId !== draft.draftId || draft.revision < kept.revision) return
    kept = draft
    // 新打开的输入框可能已写了下一句，上一份的进度只更新它自己的配置页。
    if (server.view.page === 'create' && server.view.draft?.draftId === draft.draftId) commit({ view: { ...server.view, draft } })
    else if (server.view.page === 'overview') commit()
  }

  function openDetail(bot: CompanionDetail, isNew = false): void {
    options.memory().observe(bot)
    visit += 1
    commit({ view: { page: 'detail', bot }, ...(isNew && { newCompanionId: bot.companionId }) })
  }

  async function openBot(companionId: string): Promise<boolean> {
    const current = visit += 1
    const request: NonNullable<typeof opening> = { companionId }
    opening = request
    const { ok } = await call(() => options.service().getCompanion({ companionId }), (bot) => {
      if (visit !== current) return
      openDetail(request.aiOptions ? { ...bot, aiOptions: request.aiOptions } : bot)
    })
    if (opening === request) opening = null
    return ok
  }

  function refreshView(): void {
    if (server.view.page === 'detail') void openBot(server.view.bot.companionId)
  }

  /** 刚打开这一页时，一个 Bot 都没有就直接接着新建到一半的那份。客户自己点「全部 Bot」的，照他说的看列表。 */
  function homeView(overview: CompanionOverview): BotsState['view'] {
    return kept && overview.companions.length === 0 ? { page: 'create', draft: kept } : { page: 'overview' }
  }

  function showOverview(overview: CompanionOverview): void {
    const reopened = !draftKnown
    if (reopened) kept = overview.draft ?? null
    // 续期可能错过进度，可选的 AI 也会变。showDraft 只收正在等的或手上这一份，放弃的不接回。
    else if (overview.draft) showDraft(overview.draft)
    draftKnown = true
    // AI 还在写、还在试运行的，回来就直接看到，能停。
    const running = kept?.phase === 'writing' || kept?.phase === 'trying'
    const view = !reopened || server.view.page !== 'overview' ? server.view : running ? { page: 'create' as const, draft: kept } : homeView(overview)
    commit({ overview, loadFailed: null, view })
  }

  function loadOverview(): Promise<unknown> {
    return options.service().getOverview().then(
      (reply) => {
        if (reply.ok) showOverview(reply.data)
        else if (server.overview === null) commit({ loadFailed: reply.error.customerMessage })
      },
      () => { if (server.overview === null) commit({ loadFailed: failedToReach }) },
    )
  }

  function currentDraft(): CompanionDraft | null {
    return server.view.page === 'create' ? server.view.draft : null
  }

  function currentBot(companionId: string): CompanionDetail | null {
    return server.view.page === 'detail' && server.view.bot.companionId === companionId ? server.view.bot : null
  }

  function onDraft(key: string, work: (draft: CompanionDraft) => Promise<boolean>): Promise<boolean> {
    const { draftId } = currentDraft() ?? {}
    if (draftId === undefined) return Promise.resolve(false)
    return once(`draft:${key}`, () => enqueue('draft', () => {
      const draft = currentDraft()
      return draft?.draftId === draftId ? work(draft) : Promise.resolve(false)
    }, true))
  }

  function onBot(companionId: string, key: string, work: () => Promise<boolean>): Promise<boolean> {
    return once(`${companionId}:${key}`, () => enqueue(companionId, work, true))
  }

  function payForBot(companionId: string, key: string, request: (target: { readonly companionId: string; readonly clientRequestId: string }) => Reply<CompanionDetail>): Promise<boolean> {
    if (running.has(`${companionId}:choose-folder`)) return Promise.resolve(false)
    return onBot(companionId, key, () => pay(`${companionId}:${key}`, (clientRequestId) => request({ companionId, clientRequestId }), showBot))
  }

  /** 停止、暂停要马上做，不排在别的后面。 */
  function urgent(companionId: string, key: string, request: () => Reply<CompanionDetail>): Promise<boolean> {
    return once(`${companionId}:${key}`, async () => (await call(request, showBot)).ok)
  }

  function editBot(companionId: string, change: ShownBotChange, request: () => Reply<CompanionDetail>, scope?: AbortSignal): Promise<boolean> {
    const edit = { companionId, change }
    botEdits.push(edit)
    commit()
    return enqueue(companionId, async () => {
      const { ok } = await call(request, (bot) => {
        botEdits.splice(botEdits.indexOf(edit), 1)
        showBot(bot)
      }, scope)
      return ok
    }, false).finally(() => {
      const index = botEdits.indexOf(edit)
      if (index >= 0) botEdits.splice(index, 1)
      commit()
    })
  }

  async function saveMemory(companionId: string, text: string, memoryId?: string): Promise<MemorySaveResult> {
    const { scope } = options.memory()
    // 同文记忆可以有好几条。新增也先取一个独立编号，回执丢了只认这一次。
    const retryId = addition?.scope === scope && addition.companionId === companionId && addition.text === text ? addition.id : undefined
    const id = memoryId ?? retryId ?? newId()
    const input = memoryId === undefined ? { companionId, text, restoreId: id } : { companionId, text, memoryId }
    async function recheck(): Promise<MemorySaveResult> {
      if (scope.aborted) return false
      const service = options.service()
      const before = currentBot(companionId)
      const reply = await memoryReply(() => service.getCompanion({ companionId }))
      if (scope.aborted) return false
      if (service !== options.service() || !reply?.ok || reply.data.companionId !== companionId) return { recheck }
      // 核对时收到更新事件或重新打开了这一页，不把晚到的整份详情盖回去。
      if (before && before === currentBot(companionId)) showBot(reply.data)
      const stored = reply.data.memories.find((entry) => entry.memoryId === id)
      if (stored && (memoryId === undefined || stored.text === storedMemoryText(text))) {
        if (addition?.id === id) addition = undefined
        return true
      }
      showToast({ text: '这条记忆还没存上，请再保存一次。', signal: scope })
      return false
    }

    let result: MemorySaveResult = false
    await enqueue(companionId, async () => {
      if (scope.aborted) return false
      const service = options.service()
      const before = currentBot(companionId)
      const reply = await memoryReply(() => service.saveMemory(input))
      if (scope.aborted) return false
      if (reply?.ok && service === options.service()) {
        if (before && before === currentBot(companionId)) showBot(reply.data)
        if (memoryId === undefined) addition = undefined
        result = true
      } else if (!reply || reply.ok || reply.error.code === 'ACCOUNT_SWITCHED' || unsureCodes.has(reply.error.code)) {
        if (memoryId === undefined) addition = { companionId, text, id, scope }
        result = await recheck()
      } else {
        showToast({ text: reply.error.customerMessage, signal: scope })
      }
      return result === true
    }, false)
    return result
  }

  function removeMemory(companionId: string, memoryId: string): Promise<boolean> {
    const bot = currentBot(companionId)
    const text = bot?.memories.find((memory) => memory.memoryId === memoryId)?.text
    if (!bot || text === undefined) return Promise.resolve(false)
    return options.memory().remove({ companionId, companionName: bot.name, memoryId, text }, enqueue)
  }

  function editPlan(companionId: string, change: Pick<Parameters<CompanionDomainService['updateTidyPlan']>[0], 'moveFile' | 'renameFolder'>): Promise<boolean> {
    return enqueue(companionId, async () => {
      const plan = currentBot(companionId)?.result
      if (plan?.kind !== 'tidy') return false
      return (await call(() => options.service().updateTidyPlan({ companionId, planId: plan.planId, revision: plan.revision, ...change }), showBot)).ok
    }, false)
  }

  function onPlan(companionId: string, key: string, request: (plan: { readonly planId: string; readonly revision: number }) => Reply<CompanionDetail>): Promise<boolean> {
    return onBot(companionId, key, async () => {
      const plan = currentBot(companionId)?.result
      if (plan?.kind !== 'tidy') return false
      return (await call(() => request(plan), showBot)).ok
    })
  }

  async function addPreset(kind: 'news' | 'tidy'): Promise<boolean> {
    return (await call(() => options.service().addPreset({ kind }), (bot) => openDetail(bot, true))).ok
  }

  const actions: BotsActions = {
    onOpenOverview() {
      visit += 1
      commit({ view: { page: 'overview' } })
      void loadOverview()
    },
    onOpenBot: openBot,
    onOpenMail: options.onOpenMail,
    onCreate() {
      visit += 1
      commit({ view: { page: 'create', draft: kept } })
    },
    onAddSuggested: (kind) => kind === 'mail' ? options.onOpenMail() : once('add', () => addPreset(kind)),
    onChangeStartAtLogin: options.onChangeStartAtLogin,
    onRecharge: options.onRecharge,
    onNotify: showToast,

    onEditRequest() {
      if (generation) generation.edited = true
    },
    onDescribe: (request, ai) => once('describe', async () => {
      if (generation) return false
      const from = visit
      const begunOnList = server.view.page === 'overview'
      generation = { edited: false }
      commit({ describing: true })
      const ok = await pay(`describe:${ai ?? ''}:${request}`, (clientRequestId) => options.service().describeDraft({ request, clientRequestId, ...(ai && { ai }) }), (reply) => {
        if (!generation) return
        const { early, edited } = generation
        const draft = early?.draftId === reply.draftId && early.revision > reply.revision ? early : reply
        draftKnown = true
        if (edited) {
          kept = null
          generation.draftId = draft.draftId
          reportPrevious(draft)
          return
        }
        generation = null
        kept = draft
        // 从新建页回了列表的就留在那里，列表上有「继续新建」。没写成的那份列表上看不到，带过去说清原因。
        // 一个 Bot 都没有时就是在列表这页写的，再点一次「全部 Bot」哪也没去，写好了照样接着往下走。
        const waiting = server.overview?.companions.length === 0 && (begunOnList || !unfinishedDraft())
        const editing = server.view.page === 'create' || (server.view.page === 'overview' && (visit === from || waiting))
        commit({ describing: false, ...(editing && { view: { page: 'create', draft, request } }) })
      })
      if (!ok) {
        generation = null
        commit({ describing: false })
      }
      return ok
    }),
    onDiscardDraft: () => once('draft:cancel', async () => {
      const draft = currentDraft()
      if (!draft) return false
      const { ok } = await call(() => options.service().discardDraft({ draftId: draft.draftId }), (result) => {
        if (kept?.draftId !== draft.draftId) return
        kept = null
        if (server.view.page === 'create') commit({ view: { page: 'create', draft: null, ...(!result?.useSavedRequest && { request: draft.request }) } })
      })
      return ok
    }),
    onChangeDraft(change: DraftChange) {
      const { draftId } = currentDraft() ?? {}
      if (draftId === undefined) return Promise.resolve(false)
      const { name, avatar, description, schedule, ai, selectedFileIds } = change
      const edit = { draftId, change: { ...(name !== undefined && { name }), ...(avatar && { avatar }), ...(description !== undefined && { description }), ...(schedule && { schedule }), ...(ai && { ai }), ...(selectedFileIds && { selectedFileIds }) } }
      draftEdits.push(edit)
      commit()
      return enqueue('draft', async () => {
        // 排队的时候可能已经放弃这份、另建了一份，不能改到新的那份上。去看别的页面不影响保存。
        if (kept?.draftId !== draftId) return false
        const { revision } = kept
        const { ok } = await call(() => options.service().updateDraft({ draftId, revision, ...change }), (next) => {
          draftEdits.splice(draftEdits.indexOf(edit), 1)
          showDraft(next)
        })
        return ok
      }, false).finally(() => {
        const index = draftEdits.indexOf(edit)
        if (index >= 0) draftEdits.splice(index, 1)
        commit()
      })
    },
    onChooseDraftFolder: () => onDraft('folder', async ({ draftId, revision }) => (await call(() => options.service().chooseDraftFolder({ draftId, revision }), showDraft)).ok),
    onTryDraft: (feedback) => onDraft('try', ({ draftId, revision }) => pay(
      `draft:${draftId}:${feedback ?? ''}`,
      (clientRequestId) => options.service().tryDraft({ draftId, revision, clientRequestId, ...(feedback !== undefined && { feedback }) }),
      showDraft,
    )),
    onStopDraft: () => once('draft:stop', async () => {
      const draft = currentDraft()
      return draft !== null && (await call(() => options.service().stopDraft({ draftId: draft.draftId }), showDraft)).ok
    }),
    onEnableDraft: () => onDraft('enable', async ({ draftId, revision }) => (await call(() => options.service().enableDraft({ draftId, revision }), (bot) => {
      kept = null
      openDetail(bot, true)
    })).ok),
    onOpenDraftOutput: (fileId) => onDraft('open', async ({ draftId }) => (await call(() => options.service().openDraftOutput({ draftId, fileId }))).ok),
    onPrintDraft: () => onDraft('print', async ({ draftId }) => (await call(() => options.service().printDraft({ draftId }))).ok),

    onRun: (companionId) => payForBot(companionId, 'run', (input) => options.service().runNow(input)),
    onContinue: (companionId, saveAnswerId) => saveAnswerId === undefined
      ? payForBot(companionId, 'continue', (input) => options.service().continueRun(input))
      : onBot(companionId, `save:${saveAnswerId}`, async () => (await call(() => options.service().continueRun({ companionId, saveAnswerId }), showBot)).ok),
    onAnswer: (companionId, requestId, answer) => payForBot(companionId, `answer:${requestId}`, (input) => options.service().answerQuestion({ ...input, requestId, ...answer })),
    onChooseTidyFolder: (companionId, place) => onBot(companionId, 'choose-folder', async () =>
      (await call(() => options.service().chooseTidyFolder({ companionId, place, clientRequestId: newId() }), showBot)).ok),
    onStop: (companionId) => urgent(companionId, 'stop', () => options.service().stopRun({ companionId })),
    onPause: (companionId) => urgent(companionId, 'pause', () => options.service().pause({ companionId })),
    onResume: (companionId) => urgent(companionId, 'resume', () => options.service().resume({ companionId })),
    onRemove: (companionId) => once(`${companionId}:remove`, async () => {
      const name = currentBot(companionId)?.name ?? 'Bot'
      const { ok } = await call(() => options.service().remove({ companionId }), ({ undoToken }) => {
        if (currentBot(companionId)) actions.onOpenOverview()
        showToast({
          text: `已删除 ${name}`,
          actionLabel: '撤销',
          onAction: () => void call(() => options.service().undoRemove({ undoToken }), (bot) => openDetail(bot)),
        })
      })
      return ok
    }),
    onChangeSettings(companionId, change: SettingsChange) {
      if (change.chooseFolder) return onBot(companionId, 'choose-folder', async () =>
        (await call(() => options.service().updateSettings({ companionId, chooseFolder: true }), showBot)).ok)
      if ((change.scheduleEnabled || change.folderAllowed !== undefined || change.selectedFileIds) && running.has(`${companionId}:choose-folder`)) return Promise.resolve(false)
      if (change.selectedFileIds && currentBot(companionId)?.folder?.folderId !== change.folderId) return Promise.resolve(false)
      const { schedule, ai } = change
      return editBot(companionId, { ...(schedule && { schedule }), ...(ai && { ai }) }, () => options.service().updateSettings({ companionId, ...change }))
    },
    onChangeNews: (companionId, change: NewsChange) => editBot(companionId, change.topics ? { topics: change.topics } : {}, () => options.service().updateNewsSettings({ companionId, ...change })),
    onSaveMemory: saveMemory,
    onRemoveMemory: (companionId, memoryId) => once(`${companionId}:memory:${memoryId}`, () => removeMemory(companionId, memoryId)),
    // 排队期间名单可能变长。只处理客户点按钮时看到的那一份。
    onDecideNewFiles: ({ companionId, newFiles }, decision) => onBot(companionId, 'files', async () => {
      return (await call(() => options.service().decideNewFiles({ companionId, fileIds: newFiles.map(({ fileId }) => fileId), decision }), showBot)).ok
    }),
    onOpenOutput: (companionId, fileId) => once(`${companionId}:open`, async () => (await call(() => options.service().openOutput({ companionId, ...(fileId !== undefined && { fileId }) }))).ok),
    onPrint: (companionId, runId) => once(`${companionId}:print`, async () => (await call(() => options.service().printResult({ companionId, runId }))).ok),
    onReduceNews: (companionId, itemId, reduced) => editBot(companionId, {}, () => options.service().setNewsItemReduced({ companionId, itemId, reduced })),
    onOpenNewsSource: (companionId, itemId) => once(`${companionId}:source:${itemId}`, async () => (await call(() => options.service().openNewsSource({ companionId, itemId }))).ok),

    onMoveTidyFile: (companionId, fileId, targetFolderId) => editPlan(companionId, { moveFile: { fileId, targetFolderId } }),
    onRenameTidyFolder: (companionId, folderId, name) => editPlan(companionId, { renameFolder: { folderId, name } }),
    onConfirmTidy: (companionId) => onPlan(companionId, 'confirm', ({ planId, revision }) => options.service().confirmTidyPlan({ companionId, planId, revision })),
    onContinueTidy: (companionId, save) => onPlan(companionId, 'continue-tidy', ({ planId }) =>
      options.service().continueTidyPlan({ companionId, planId, ...save })),
    onRestoreTidy: (companionId, runId) => runId === undefined
      ? onPlan(companionId, 'restore', ({ planId }) => options.service().restoreTidyPlan({ companionId, planId }))
      : onBot(companionId, 'restore', async () => (await call(() => options.service().restoreTidyPlan({ companionId, planId: runId }), showBot)).ok),
    onOpenTidyFolder: (companionId, folderId) => once(`${companionId}:folder`, async () => (await call(() => options.service().openTidyFolder({ companionId, ...(folderId !== undefined && { folderId }) }))).ok),
  }

  function handle(event: CompanionDomainEvent): void {
    if (event.type === 'overview-changed') showOverview(event.overview)
    else if (event.type === 'companion-changed') {
      // 模型名单与本地详情走不同的回信，只接本次点开的这一份。
      if (opening?.companionId === event.detail.companionId) opening.aiOptions = event.detail.aiOptions
      showBot(event.detail)
    }
    else if (event.type === 'draft-changed') showDraft(event.draft)
  }

  return {
    actions,
    getState: () => state,
    subscribe(listener) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    reload: () => void loadOverview(),
    connect() {
      const stopMemory = options.memory().subscribe((memoryRetries, bot) => {
        const view = bot && currentBot(bot.companionId) ? { page: 'detail' as const, bot } : server.view
        commit({ memoryRetries, view })
      })
      const unsubscribe = options.service().subscribe(handle)
      void loadOverview()
      refreshView()
      return () => {
        stopMemory()
        unsubscribe()
      }
    },
  }
}
