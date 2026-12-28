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
import type { BotsActions, BotsView, DraftChange, MemoryRetry, NewsChange, SettingsChange } from './types'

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
  readonly view: BotsView
  readonly loadFailed: string | null
  readonly newCompanionId: string | null
  readonly memoryRetries: readonly MemoryRetry[]
}

export interface BotsControllerOptions {
  /** 同一个人续期后会换一份，所以每次现取。 */
  service(): BotsApi
  memoryScope(): AbortSignal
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

type RemovedMemory = Pick<MemoryRetry, 'companionId' | 'memoryId' | 'text'>

interface MemoryUndo {
  scope: AbortSignal
  items: RemovedMemory[]
  pending: number
  timer?: ReturnType<typeof setTimeout>
}

// 跟 Toast 普通显示的时长一致。鼠标停在提示上时，过了合并期仍能点原来的撤销。
const memoryUndoGroupMs = 4200

/** Bot 页面的数据和动作。画面只管画，先后、重试、撤销都在这里。 */
export function createBotsController(options: BotsControllerOptions): BotsController {
  const { newId, showToast } = options
  const listeners = new Set<() => void>()
  let server: BotsState = { overview: null, view: { page: 'overview' }, loadFailed: null, newCompanionId: null, memoryRetries: [] }
  let state = server
  /** 点了还没存完的几样，先照客户点的显示，快点几下每一下都算数。 */
  const draftEdits: { readonly draftId: string; readonly change: ShownDraftChange }[] = []
  const botEdits: { readonly companionId: string; readonly change: ShownBotChange }[] = []
  /** 同一个 Bot 的保存和动作一件一件来，后面的总是带着最新的版本号。 */
  const lanes = new Map<string, Promise<boolean>>()
  const running = new Map<string, Promise<boolean>>()
  const attempts = new Map<string, string>()
  let memoryUndo: MemoryUndo | undefined
  let visit = 0
  /** 离开新建那一页再回来，还是原来那张。 */
  let kept: CompanionDraft | null = null
  /** 只在刚打开这一页时向主进程要一次，之后以这里的为准，晚到的总览不会把放弃的那份带回来。 */
  let draftKnown = false

  function applyEdits(): BotsState {
    const { view } = server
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
    if (server.view.page === 'detail' && server.view.bot.companionId === bot.companionId) commit({ view: { page: 'detail', bot } })
  }

  function showDraft(draft: CompanionDraft): void {
    // 晚到的旧一版不盖住新的。
    if (kept?.draftId !== draft.draftId || draft.revision < kept.revision) return
    kept = draft
    if (server.view.page === 'create') commit({ view: { page: 'create', draft } })
  }

  function openDetail(bot: CompanionDetail, isNew = false): void {
    visit += 1
    commit({ view: { page: 'detail', bot }, ...(isNew && { newCompanionId: bot.companionId }) })
  }

  async function openBot(companionId: string): Promise<boolean> {
    const current = visit += 1
    const { ok } = await call(() => options.service().getCompanion({ companionId }), (bot) => { if (visit === current) openDetail(bot) })
    return ok
  }

  function refreshView(): void {
    if (server.view.page === 'detail') void openBot(server.view.bot.companionId)
  }

  /** 一个 Bot 都没有时，首页没有「新建」可点，新建到一半的那份就直接放在眼前。 */
  function homeView(overview: CompanionOverview | null): BotsState['view'] {
    return kept && overview?.companions.length === 0 ? { page: 'create', draft: kept } : { page: 'overview' }
  }

  function showOverview(overview: CompanionOverview): void {
    const reopened = !draftKnown
    if (reopened) kept = overview.draft ?? null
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

  async function removeMemory(companionId: string, memoryId: string): Promise<boolean> {
    const scope = options.memoryScope()
    const text = currentBot(companionId)?.memories.find((memory) => memory.memoryId === memoryId)?.text
    // 按点击时刻合并。第二条已经点了，哪怕写盘慢到第一条提示消失，仍然要能撤销两条。
    clearTimeout(memoryUndo?.timer)
    if (memoryUndo?.scope !== scope) memoryUndo = { scope, items: [], pending: 0 }
    const group = memoryUndo
    group.pending += 1
    const ok = await editBot(companionId, {}, () => options.service().removeMemory({ companionId, memoryId }), scope)
    group.pending -= 1
    if (memoryUndo !== group || scope.aborted) return ok
    if (group.pending === 0) group.timer = setTimeout(() => { memoryUndo = undefined }, memoryUndoGroupMs)
    if (ok && text !== undefined) {
      group.items.push({ companionId, memoryId, text })
      offerMemoryUndo(group)
    }
    return ok
  }

  function offerMemoryUndo(group: MemoryUndo) {
    // 带按钮的提示会替换前一条。把这一轮成功删除的记忆都交给最后一个按钮。
    const { items, scope } = group
    const botCount = new Set(items.map(({ companionId }) => companionId)).size
    showToast({
      text: items.length === 1 ? '已删除记忆' : botCount === 1 ? `已删除 ${items.length} 条记忆` : `已从 ${botCount} 个 Bot 删除 ${items.length} 条记忆`,
      actionLabel: '撤销',
      signal: scope,
      onAction() {
        if (group.items !== items || scope.aborted) return
        // 先取走整批，重复点不会写两遍。还在等回话的删除会得到自己的撤销按钮。
        group.items = []
        for (const item of items) void restoreMemory(item, scope)
      },
    })
  }

  async function restoreMemory(item: RemovedMemory, scope: AbortSignal): Promise<boolean> {
    const { companionId, memoryId, text } = item
    const ok = await editBot(companionId, {}, () => options.service().saveMemory({ companionId, restoreId: memoryId, text }), scope)
    if (scope.aborted) return false
    // 仅失败项留在原 Bot 里，提示过期或另一条记忆恢复成功都不影响它。
    const remaining = server.memoryRetries.filter((entry) => entry.companionId !== companionId || entry.memoryId !== memoryId)
    if (!ok) {
      const entry: MemoryRetry = {
        ...item,
        retry: () => once(`${companionId}:restore:${memoryId}`, () => {
          if (scope.aborted || !server.memoryRetries.includes(entry)) return Promise.resolve(false)
          return restoreMemory(item, scope)
        }),
      }
      remaining.push(entry)
    }
    if (!ok || remaining.length !== server.memoryRetries.length) commit({ memoryRetries: remaining })
    return ok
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
      commit({ view: homeView(server.overview) })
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

    onDescribe: (request) => once('describe', async () => {
      return pay(`describe:${request}`, (clientRequestId) => options.service().describeDraft({ request, clientRequestId }), (draft) => {
        kept = draft
        draftKnown = true
        // 首次打开那一页也能直接描述；这时已经去看别的 Bot 的，不拉回来。
        if (server.view.page !== 'detail') commit({ view: { page: 'create', draft } })
      })
    }),
    onDiscardDraft: () => once('draft:cancel', async () => {
      const draft = currentDraft()
      if (!draft) return false
      const { ok } = await call(() => options.service().discardDraft({ draftId: draft.draftId }))
      if (!ok) return false
      kept = null
      if (server.view.page === 'create') commit({ view: { page: 'create', draft: null, request: draft.request } })
      return true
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
    onContinue: (companionId) => payForBot(companionId, 'continue', (input) => options.service().continueRun(input)),
    onAnswer: (companionId, requestId, answer) => payForBot(companionId, `answer:${requestId}`, (input) => options.service().answerQuestion({ ...input, requestId, ...answer })),
    onChooseTidyFolder: (companionId, place) => payForBot(companionId, `folder:${place}`, (input) => options.service().chooseTidyFolder({ ...input, place })),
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
      const { schedule, ai } = change
      return editBot(companionId, { ...(schedule && { schedule }), ...(ai && { ai }) }, () => options.service().updateSettings({ companionId, ...change }))
    },
    onChangeNews: (companionId, change: NewsChange) => editBot(companionId, change.topics ? { topics: change.topics } : {}, () => options.service().updateNewsSettings({ companionId, ...change })),
    onSaveMemory: (companionId, text, memoryId) => editBot(companionId, {}, () => options.service().saveMemory({ companionId, text, ...(memoryId !== undefined && { memoryId }) })),
    onRemoveMemory: (companionId, memoryId) => once(`${companionId}:memory:${memoryId}`, () => removeMemory(companionId, memoryId)),
    onDecideNewFiles: (companionId, decision) => onBot(companionId, 'files', async () => {
      const files = currentBot(companionId)?.newFiles ?? server.overview?.companions.find((bot) => bot.companionId === companionId)?.newFiles ?? []
      return (await call(() => options.service().decideNewFiles({ companionId, fileIds: files.map(({ fileId }) => fileId), decision }), showBot)).ok
    }),
    onOpenOutput: (companionId, fileId) => once(`${companionId}:open`, async () => (await call(() => options.service().openOutput({ companionId, ...(fileId !== undefined && { fileId }) }))).ok),
    onPrint: (companionId, runId) => once(`${companionId}:print`, async () => (await call(() => options.service().printResult({ companionId, runId }))).ok),
    onReduceNews: (companionId, itemId, reduced) => editBot(companionId, {}, () => options.service().setNewsItemReduced({ companionId, itemId, reduced })),
    onOpenNewsSource: (companionId, itemId) => once(`${companionId}:source:${itemId}`, async () => (await call(() => options.service().openNewsSource({ companionId, itemId }))).ok),

    onMoveTidyFile: (companionId, fileId, targetFolderId) => editPlan(companionId, { moveFile: { fileId, targetFolderId } }),
    onRenameTidyFolder: (companionId, folderId, name) => editPlan(companionId, { renameFolder: { folderId, name } }),
    onConfirmTidy: (companionId) => onPlan(companionId, 'confirm', ({ planId, revision }) => options.service().confirmTidyPlan({ companionId, planId, revision })),
    onContinueTidy: (companionId) => onPlan(companionId, 'continue-tidy', ({ planId }) => options.service().continueTidyPlan({ companionId, planId })),
    onRestoreTidy: (companionId, runId) => runId === undefined
      ? onPlan(companionId, 'restore', ({ planId }) => options.service().restoreTidyPlan({ companionId, planId }))
      : onBot(companionId, 'restore', async () => (await call(() => options.service().restoreTidyPlan({ companionId, planId: runId }), showBot)).ok),
    onOpenTidyFolder: (companionId, folderId) => once(`${companionId}:folder`, async () => (await call(() => options.service().openTidyFolder({ companionId, ...(folderId !== undefined && { folderId }) }))).ok),
  }

  function handle(event: CompanionDomainEvent): void {
    if (event.type === 'overview-changed') showOverview(event.overview)
    else if (event.type === 'companion-changed') showBot(event.detail)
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
      const unsubscribe = options.service().subscribe(handle)
      void loadOverview()
      refreshView()
      return unsubscribe
    },
  }
}
