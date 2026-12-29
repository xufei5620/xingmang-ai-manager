import { describe, expect, it, vi } from 'vitest'
import type { CompanionDetail, CompanionDomainEvent, CompanionDomainService, CompanionDraft } from '../../../core/companion-contract'
import { allowedDraft, newsSetupBot, overview, reviewDraft, salesDoneBot, tidyBot } from '../../fixtures/bots'
import type { ToastMessage } from '../../ui/Toast'
import { createBotsController } from './bots-controller'

const ok = <TData>(data: TData) => ({ ok: true as const, data })
const refused = (code: string, customerMessage: string) => ({ ok: false as const, error: { code, customerMessage, retryable: false } })
const settle = () => new Promise((resolve) => { setTimeout(resolve, 0) })

function setUp(methods: Partial<Record<keyof CompanionDomainService, (input: never) => unknown>>, draft: CompanionDraft | null = null, companions = overview.companions) {
  const calls: [string, Record<string, unknown>][] = []
  const toasts: ToastMessage[] = []
  let emit: (event: CompanionDomainEvent) => void = () => undefined
  let id = 0
  const service = new Proxy({}, {
    get: (_, name: keyof CompanionDomainService) => (input: never) => {
      if (name === 'subscribe') {
        emit = input as typeof emit
        return () => undefined
      }
      if (name === 'getOverview') return Promise.resolve(ok({ ...overview, companions, draft }))
      calls.push([name, input])
      return Promise.resolve(methods[name]?.(input))
    },
  }) as CompanionDomainService
  const controller = createBotsController({ service: () => service, newId: () => `id-${id += 1}`, showToast: (toast) => { toasts.push(toast) }, onOpenMail: vi.fn(), onRecharge: vi.fn(), onChangeStartAtLogin: vi.fn() })
  controller.connect()
  const names = () => calls.map(([name]) => name)
  return { controller, actions: controller.actions, calls, names, toasts, emit: (event: CompanionDomainEvent) => emit(event) }
}

async function openBot(bot: CompanionDetail, methods: Parameters<typeof setUp>[0]) {
  const setup = setUp({ getCompanion: () => ok(bot), ...methods })
  await setup.actions.onOpenBot(bot.companionId)
  setup.calls.length = 0
  return setup
}

async function openDraft(draft: CompanionDraft, methods: Parameters<typeof setUp>[0]) {
  const setup = setUp({ describeDraft: () => ok(draft), ...methods })
  await setup.actions.onDescribe('核对销售表')
  setup.calls.length = 0
  return setup
}

function shownBot(controller: ReturnType<typeof setUp>['controller']): CompanionDetail {
  const { view } = controller.getState()
  if (view.page !== 'detail') throw new Error('expected a bot')
  return view.bot
}

describe('createBotsController', () => {
  it('saves the edit first and tries with the new revision', async () => {
    const { actions, calls } = await openDraft({ ...allowedDraft, revision: 4 }, {
      updateDraft: ({ name }: { name: string }) => ok({ ...allowedDraft, name, revision: 5 }),
      tryDraft: () => ok({ ...allowedDraft, phase: 'trying', revision: 6 }),
    })
    void actions.onChangeDraft({ name: '新名字' })
    await actions.onTryDraft()
    expect(calls).toMatchObject([['updateDraft', { revision: 4, name: '新名字' }], ['tryDraft', { revision: 5 }]])
  })

  it('keeps every file that was clicked while the first click is still being saved', async () => {
    const file = (fileId: string) => ({ ...allowedDraft.files[0]!, fileId, selected: false })
    let draft = { ...allowedDraft, revision: 4, files: [file('a'), file('b')] }
    const { actions, calls, controller } = await openDraft(draft, {
      async updateDraft({ selectedFileIds }: { selectedFileIds: readonly string[] }) {
        await settle()
        draft = { ...draft, revision: draft.revision + 1, files: draft.files.map((entry) => ({ ...entry, selected: selectedFileIds.includes(entry.fileId) })) }
        return ok(draft)
      },
    })
    // 跟页面一样：照眼前勾着的，加上刚点的这一个。
    const select = (fileId: string) => {
      const { view } = controller.getState()
      const shown = view.page === 'create' && view.draft ? view.draft.files.filter(({ selected }) => selected).map((entry) => entry.fileId) : []
      return actions.onChangeDraft({ selectedFileIds: [...shown, fileId] })
    }
    await Promise.all([select('a'), select('b')])
    expect(calls).toMatchObject([['updateDraft', { selectedFileIds: ['a'] }], ['updateDraft', { selectedFileIds: ['a', 'b'] }]])
  })

  it('does not try, enable or confirm after an edit was refused', async () => {
    const draft = await openDraft({ ...reviewDraft, revision: 4 }, { updateDraft: () => refused('INVALID_INPUT', '名称太长') })
    void draft.actions.onChangeDraft({ name: 'x' })
    expect(await draft.actions.onEnableDraft()).toBe(false)
    expect(draft.names()).toEqual(['updateDraft'])
    expect(draft.toasts).toEqual([{ text: '名称太长' }])

    const tidy = await openBot(tidyBot, { updateTidyPlan: () => refused('INVALID_INPUT', '已有同名的文件夹') })
    const renamed = tidy.actions.onRenameTidyFolder('tidy', 'images', '文档')
    const confirmed = tidy.actions.onConfirmTidy('tidy')
    expect(await renamed).toBe(false)
    expect(await confirmed).toBe(false)
    expect(tidy.names()).toEqual(['updateTidyPlan'])
  })

  it('starts paid work once however often it is clicked', async () => {
    let answer: (value: unknown) => void = () => undefined
    const { actions, calls } = await openBot(salesDoneBot, { runNow: () => new Promise((resolve) => { answer = resolve }) })
    const clicks = [actions.onRun('sales'), actions.onRun('sales'), actions.onRun('sales')]
    await settle()
    answer(ok(salesDoneBot))
    expect(await Promise.all(clicks)).toEqual([true, true, true])
    expect(calls).toHaveLength(1)
  })

  it('keeps the same number only while it is unsure whether the request arrived', async () => {
    const replies: (() => unknown)[] = [
      () => Promise.reject(new Error('gone')),
      () => refused('OPERATION_FAILED', '请重试'),
      () => refused('INSUFFICIENT_BALANCE', '余额不足'),
      () => ok(salesDoneBot),
      () => ok(salesDoneBot),
    ]
    const { actions, calls } = await openBot(salesDoneBot, { runNow: () => replies.shift()?.() })
    for (let click = 0; click < 5; click += 1) await actions.onRun('sales')
    expect(calls.map(([, { clientRequestId }]) => clientRequestId)).toEqual(['id-1', 'id-1', 'id-1', 'id-2', 'id-3'])
  })

  it('counts every quick click on the time and on the topics', async () => {
    const sales = await openBot(salesDoneBot, { updateSettings: ({ schedule }: { schedule: CompanionDetail['schedule'] }) => ok({ ...salesDoneBot, schedule }) })
    const minutes = ['22:00', '22:30', '23:00']
    const saves = minutes.map((time) => {
      const saved = sales.actions.onChangeSettings('sales', { schedule: { ...shownBot(sales.controller).schedule, time } })
      expect(shownBot(sales.controller).schedule.time).toBe(time)
      return saved
    })
    await Promise.all(saves)
    expect(shownBot(sales.controller).schedule.time).toBe('23:00')

    const news = await openBot({ ...newsSetupBot, news: { ...newsSetupBot.news!, topics: [] } }, { updateNewsSettings: ({ topics }: { topics: string[] }) => ok({ ...newsSetupBot, news: { ...newsSetupBot.news!, topics } }) })
    const added = ['陶艺', '茶具'].map((topic) => news.actions.onChangeNews('news', { topics: [...shownBot(news.controller).news!.topics, topic] }))
    await Promise.all(added)
    expect(news.calls.at(-1)?.[1]).toMatchObject({ topics: ['陶艺', '茶具'] })
  })

  it('shows the stored value again when a change was refused', async () => {
    const { controller, actions } = await openBot(salesDoneBot, { updateSettings: () => refused('AI_UNAVAILABLE', '所选 AI 暂不可用') })
    await actions.onChangeSettings('sales', { ai: 'grok' })
    expect(shownBot(controller).ai).toBe(salesDoneBot.ai)
  })

  it('puts a deleted memory back', async () => {
    const [memory] = salesDoneBot.memories
    const { actions, calls, toasts } = await openBot(salesDoneBot, { removeMemory: () => ok(salesDoneBot), saveMemory: () => ok(salesDoneBot) })
    await actions.onRemoveMemory('sales', memory!.memoryId)
    expect(toasts[0]?.actionLabel).toBe('撤销')
    toasts[0]?.onAction?.()
    await settle()
    expect(calls.at(-1)).toEqual(['saveMemory', { companionId: 'sales', text: memory!.text }])
  })

  it('never saves a waiting edit of a discarded draft into the next one', async () => {
    let answer: (reply: unknown) => void = () => undefined
    const first = { ...allowedDraft, draftId: 'first', revision: 4 }
    const second = { ...allowedDraft, draftId: 'second', revision: 1, description: '第二份' }
    const { actions, calls, controller } = await openDraft(first, {
      updateDraft: () => new Promise((resolve) => { answer = resolve }),
      discardDraft: () => ok(null),
      describeDraft: ({ request }: { request: string }) => ok(request === '第二份' ? second : first),
    })
    void actions.onChangeDraft({ name: '一' })
    const waiting = actions.onChangeDraft({ description: '第一份的任务' })
    await actions.onDiscardDraft()
    await actions.onDescribe('第二份')
    expect(controller.getState().view).toMatchObject({ page: 'create', draft: { draftId: 'second', description: '第二份' } })
    answer(ok({ ...first, revision: 5 }))
    expect(await waiting).toBe(false)
    expect(calls.filter(([name]) => name === 'updateDraft')).toHaveLength(1)
    expect(controller.getState().view).toMatchObject({ draft: { draftId: 'second', description: '第二份' } })
  })

  it('picks up the running trial when the page opens again, and forgets it once discarded', async () => {
    const trying: CompanionDraft = { ...allowedDraft, phase: 'trying' }
    const { controller, actions, emit, calls } = setUp({ stopDraft: () => ok({ ...allowedDraft, revision: trying.revision + 1 }), discardDraft: () => ok(null) }, trying)
    await settle()
    expect(controller.getState().view).toMatchObject({ page: 'create', draft: { draftId: trying.draftId, phase: 'trying' } })
    expect(await actions.onStopDraft()).toBe(true)
    expect(calls).toMatchObject([['stopDraft', { draftId: trying.draftId }]])
    await actions.onDiscardDraft()
    emit({ type: 'overview-changed', sessionRevision: 1, overview: { ...overview, draft: trying } })
    actions.onCreate()
    expect(controller.getState().view).toMatchObject({ page: 'create', draft: null })
  })

  it('shows an unfinished draft right away only when there is no other way to reach it', async () => {
    const first = setUp({}, allowedDraft, [])
    await settle()
    expect(first.controller.getState().view).toMatchObject({ page: 'create', draft: { draftId: allowedDraft.draftId } })
    first.actions.onOpenOverview()
    expect(first.controller.getState().view).toMatchObject({ page: 'create', draft: { draftId: allowedDraft.draftId } })
    const later = setUp({}, allowedDraft)
    await settle()
    expect(later.controller.getState().view).toEqual({ page: 'overview' })
    later.actions.onCreate()
    expect(later.controller.getState().view).toMatchObject({ page: 'create', draft: { draftId: allowedDraft.draftId } })
  })

  it('comes back to the same draft, and starts over with the same words after stopping', async () => {
    const writing: CompanionDraft = { ...allowedDraft, phase: 'writing', revision: 1 }
    const { controller, actions, emit } = await openDraft(writing, { discardDraft: () => ok(null) })
    actions.onOpenOverview()
    emit({ type: 'draft-changed', sessionRevision: 1, draft: { ...writing, phase: 'configuring', revision: 2 } })
    emit({ type: 'draft-changed', sessionRevision: 1, draft: writing })
    expect(controller.getState().view.page).toBe('overview')
    actions.onCreate()
    expect(controller.getState().view).toMatchObject({ page: 'create', draft: { phase: 'configuring' } })
    await actions.onDiscardDraft()
    expect(controller.getState().view).toEqual({ page: 'create', draft: null, request: writing.request })
  })

  it('follows the only generation when the same request is reopened through the overview', async () => {
    const writing = { ...allowedDraft, phase: 'writing' as const, revision: 1 }
    const { controller, actions, emit, names } = setUp({ describeDraft: () => ok(writing) })
    await settle()
    actions.onCreate()
    const first = actions.onDescribe(writing.request)
    actions.onOpenOverview()
    actions.onCreate()
    await first
    expect(controller.getState().view).toMatchObject({ page: 'create', draft: writing })
    emit({ type: 'draft-changed', sessionRevision: 1, draft: { ...allowedDraft, revision: 2 } })
    expect(controller.getState().view).toMatchObject({ page: 'create', draft: { phase: 'configuring', revision: 2 } })
    expect(names()).toEqual(['describeDraft'])
  })

  it('keeps a possible charge visible after returning to the empty bot list', async () => {
    const failureMessage = '没有收到 AI 的回复，本次可能已经扣费'
    const failed = { ...allowedDraft, phase: 'failed' as const, failedAt: 'writing' as const, failureMessage }
    const { controller, actions } = setUp({ describeDraft: () => ok(failed) }, null, [])
    await settle()
    const first = actions.onDescribe(failed.request)
    actions.onOpenOverview()
    await first
    expect(controller.getState().view).toMatchObject({ page: 'create', draft: { phase: 'failed', failureMessage } })
  })

  it('does not replace a later result with the initial writing reply', async () => {
    const writing = { ...allowedDraft, phase: 'writing' as const, revision: 1 }
    const { controller, actions, emit } = setUp({ describeDraft: () => ok(writing) })
    await settle()
    actions.onCreate()
    const first = actions.onDescribe(writing.request)
    actions.onOpenOverview()
    actions.onCreate()
    emit({ type: 'draft-changed', sessionRevision: 1, draft: { ...allowedDraft, revision: 2 } })
    emit({ type: 'draft-changed', sessionRevision: 1, draft: writing })
    await first
    expect(controller.getState().view).toMatchObject({ page: 'create', draft: { phase: 'configuring', revision: 2 } })
  })

  it('keeps the result available without pulling the customer away from another bot', async () => {
    const { controller, actions, emit } = setUp({ describeDraft: () => ok(allowedDraft), getCompanion: () => ok(salesDoneBot) })
    await settle()
    actions.onCreate()
    const first = actions.onDescribe(allowedDraft.request)
    await actions.onOpenBot(salesDoneBot.companionId)
    await first
    emit({ type: 'draft-changed', sessionRevision: 1, draft: { ...allowedDraft, revision: 2 } })
    expect(shownBot(controller).companionId).toBe(salesDoneBot.companionId)
    actions.onCreate()
    expect(controller.getState().view).toMatchObject({ page: 'create', draft: { revision: 2 } })
  })

  it('keeps a reopened editor separate from a late generation and its failure', async () => {
    const writing = { ...allowedDraft, phase: 'writing' as const, revision: 1 }
    const { controller, actions, emit, toasts } = setUp({ describeDraft: () => ok(writing) })
    await settle()
    actions.onCreate()
    const first = actions.onDescribe('原来每天汇总')
    actions.onOpenOverview()
    actions.onCreate()
    actions.onEditRequest?.()
    await first
    expect(controller.getState().view).toEqual({ page: 'create', draft: null })
    const failed = { ...writing, phase: 'failed' as const, failedAt: 'writing' as const, revision: 2, failureMessage: '没有收到 AI 的回复，本次可能已经扣费' }
    emit({ type: 'draft-changed', sessionRevision: 1, draft: failed })
    emit({ type: 'draft-changed', sessionRevision: 1, draft: failed })
    expect(controller.getState().view).toEqual({ page: 'create', draft: null })
    expect(toasts.map(({ text }) => text)).toEqual([expect.stringContaining('本次可能已经扣费')])
  })

  it('reports a canceled handover even when it finishes before the reply and never replaces a new input', async () => {
    const writing = { ...allowedDraft, phase: 'writing' as const, revision: 1 }
    const { actions, controller, emit, toasts } = setUp({ describeDraft: () => ok(writing) })
    await settle()
    actions.onCreate()
    const first = actions.onDescribe(writing.request)
    actions.onOpenOverview()
    actions.onCreate()
    actions.onEditRequest?.()
    const failureMessage = '任务描述已更改，已取消生成配置，未发送请求。请确认后再生成。'
    emit({ type: 'draft-changed', sessionRevision: 1, draft: { ...writing, phase: 'failed', failedAt: 'writing', failureMessage, revision: 2 } })
    await first
    expect(controller.getState().view).toEqual({ page: 'create', draft: null })
    expect(toasts.map(({ text }) => text)).toEqual([expect.stringMatching(/已取消生成配置.*未发送/)])
  })

  it('reports an earlier successful generation without taking over the new input', async () => {
    const { actions, controller, toasts, names } = setUp({ describeDraft: () => ok(allowedDraft) })
    await settle()
    actions.onCreate()
    const first = actions.onDescribe(allowedDraft.request)
    actions.onOpenOverview()
    actions.onCreate()
    actions.onEditRequest?.()
    await first
    expect(controller.getState().view).toEqual({ page: 'create', draft: null })
    expect(toasts.map(({ text }) => text)).toEqual([expect.stringMatching(/已发送.*已生成配置/)])
    actions.onOpenOverview()
    actions.onCreate()
    expect(controller.getState().view).toMatchObject({ page: 'create', draft: allowedDraft })
    expect(names()).toEqual(['describeDraft'])
  })

  it('picks up a missed outcome from the same draft on renewal, once', async () => {
    const writing = { ...allowedDraft, phase: 'writing' as const, revision: 1 }
    const { controller, actions, emit, toasts } = setUp({ describeDraft: () => ok(writing) })
    await settle()
    actions.onCreate()
    const first = actions.onDescribe(writing.request)
    actions.onOpenOverview()
    actions.onCreate()
    actions.onEditRequest?.()
    await first
    expect(controller.getState().describing).toBe(true)
    const saved = { ...allowedDraft, revision: 2 }
    emit({ type: 'overview-changed', sessionRevision: 2, overview: { ...overview, draft: { ...saved, draftId: 'another' } } })
    expect(toasts).toEqual([])
    emit({ type: 'overview-changed', sessionRevision: 2, overview: { ...overview, draft: saved } })
    expect(controller.getState().describing).toBe(false)
    emit({ type: 'draft-changed', sessionRevision: 2, draft: saved })
    expect(toasts).toHaveLength(1)
    expect(controller.getState().view).toEqual({ page: 'create', draft: null })
  })

  it('lets the editor read a newer request instead of restoring the discarded one', async () => {
    const { controller, actions } = await openDraft(allowedDraft, { discardDraft: () => ok({ useSavedRequest: true }) })
    await actions.onDiscardDraft()
    expect(controller.getState().view).toEqual({ page: 'create', draft: null })
  })

  it('does not jump back to a bot opened before another one', async () => {
    const waiting = new Map<string, (value: unknown) => void>()
    const { controller, actions } = setUp({ getCompanion: ({ companionId }: { companionId: string }) => new Promise((resolve) => { waiting.set(companionId, resolve) }) })
    void actions.onOpenBot('news')
    void actions.onOpenBot('sales')
    waiting.get('sales')?.(ok(salesDoneBot))
    await settle()
    waiting.get('news')?.(ok(newsSetupBot))
    await settle()
    expect(shownBot(controller).companionId).toBe('sales')
  })
})
