import { describe, expect, it, vi } from 'vitest'
import type { CompanionDetail, CompanionDomainEvent, CompanionDomainService, CompanionDraft } from '../../../core/companion-contract'
import { allowedDraft, newsSetupBot, overview, reviewDraft, salesDoneBot, salesNewFilesBot, tidyBot } from '../../fixtures/bots'
import type { ToastMessage } from '../../ui/Toast'
import { createBotsController } from './bots-controller'
import { createMemoryUndo } from './memory-undo'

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
  let active = service
  let owner = new AbortController()
  const showToast = (toast: ToastMessage) => { toasts.push(toast) }
  let memory = createMemoryUndo(owner.signal, () => active, showToast)
  const renew = (overrides: Partial<CompanionDomainService> = {}) => {
    active = new Proxy(service, { get: (target, name: keyof CompanionDomainService) => overrides[name] ?? target[name] })
    memory.recheck()
  }
  const switchAccount = () => {
    owner.abort()
    owner = new AbortController()
    memory = createMemoryUndo(owner.signal, () => active, showToast)
    renew()
  }
  const createPage = () => createBotsController({ service: () => active, memory: () => memory, newId: () => `id-${id += 1}`, showToast, onOpenMail: vi.fn(), onRecharge: vi.fn(), onChangeStartAtLogin: vi.fn() })
  const controller = createPage()
  const leave = controller.connect()
  const names = () => calls.map(([name]) => name)
  return { controller, actions: controller.actions, calls, names, toasts, renew, switchAccount, createPage, leave, emit: (event: CompanionDomainEvent) => emit(event) }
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
  it('sends only the displayed save ID and merges simultaneous save clicks', async () => {
    const { companionId } = tidyBot
    const { actions, calls } = await openBot({ ...tidyBot, state: 'save-pending', waiting: { id: 'save-1', since: null } }, {
      continueRun: () => ok(tidyBot),
    })
    await Promise.all([actions.onContinue(companionId, 'save-1'), actions.onContinue(companionId, 'save-1')])
    expect(calls).toEqual([['continueRun', { companionId, saveAnswerId: 'save-1' }]])
  })

  it('limits the decision to the files shown at the click even when the next listing arrives first', async () => {
    const { companionId, newFiles } = salesNewFilesBot
    const shown = { ...salesNewFilesBot, newFiles: newFiles.slice(0, 1) }
    const { actions, calls, emit } = await openBot(shown, { decideNewFiles: () => ok(salesDoneBot) })
    const decision = actions.onDecideNewFiles(shown, 'allow')
    emit({ type: 'companion-changed', sessionRevision: 1, detail: salesNewFilesBot })
    await decision
    expect(calls).toEqual([['decideNewFiles', { companionId, fileIds: [newFiles[0]!.fileId], decision: 'allow' }]])
  })

  it('opens one custom picker and never replays a run or the old selection against its replacement', async () => {
    const id = salesDoneBot.companionId
    const folder = { folderId: 'new', displayName: '新销售表', allowed: true }
    const files = salesDoneBot.files.map((file) => ({ ...file, selected: false }))
    const replacement = { ...salesDoneBot, folder, files }
    const { actions, calls, controller } = await openBot(salesDoneBot, {
      updateSettings: async () => { await settle(); return ok(replacement) },
      runNow: () => ok(salesDoneBot),
      continueRun: () => ok(salesDoneBot),
    })
    await Promise.all([
      actions.onChangeSettings(id, { chooseFolder: true }),
      actions.onChangeSettings(id, { chooseFolder: true }),
      actions.onChangeSettings(id, { folderId: salesDoneBot.folder!.folderId, selectedFileIds: [files[0]!.fileId] }),
      actions.onRun(id),
      actions.onContinue(id),
    ])
    expect(calls).toEqual([['updateSettings', { companionId: id, chooseFolder: true }]])
    expect(shownBot(controller)).toEqual(replacement)
    expect(await actions.onChangeSettings(id, { folderId: salesDoneBot.folder!.folderId, selectedFileIds: [files[0]!.fileId] })).toBe(false)
    await actions.onChangeSettings(id, { folderId: folder.folderId, selectedFileIds: [files[1]!.fileId] })
    expect(calls[1]).toEqual(['updateSettings', { companionId: id, folderId: 'new', selectedFileIds: [files[1]!.fileId] }])
  })

  it('never queues paid work for a folder the customer has not seen yet', async () => {
    const { actions, names } = await openBot(tidyBot, {
      chooseTidyFolder: async () => { await settle(); return ok({ ...tidyBot, folder: { folderId: 'next', displayName: '新文件夹', allowed: true } }) },
      runNow: () => ok(tidyBot),
      updateSettings: () => ok(tidyBot),
    })
    const id = tidyBot.companionId
    await Promise.all([actions.onChooseTidyFolder(id, 'other'), actions.onRun(id), actions.onChangeSettings(id, { scheduleEnabled: true })])
    expect(names()).toEqual(['chooseTidyFolder'])
    await actions.onRun(id)
    expect(names()).toEqual(['chooseTidyFolder', 'runNow'])
  })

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

  it.each(['add', 'edit'])('checks a lost memory %s reply without an event or a second write', async (mode) => {
    const first = salesDoneBot.memories[0]!
    const text = mode === 'add' ? first.text : '只核对本月发票'
    const memoryId = mode === 'edit' ? first.memoryId : undefined
    let stored = salesDoneBot
    const { actions, controller, names, toasts } = await openBot(stored, {
      getCompanion: () => ok(stored),
      saveMemory(input: { restoreId?: string }) {
        stored = { ...stored, memories: memoryId
          ? stored.memories.map((m) => m.memoryId === memoryId ? { ...m, text } : m)
          : [...stored.memories, { memoryId: input.restoreId ?? 'generated', text }] }
        if (memoryId) return refused('OPERATION_FAILED', '回执丢失')
        throw new Error('reply lost after commit')
      },
    })
    expect(await actions.onSaveMemory('sales', text, memoryId)).toBe(true)
    expect(names()).toEqual(['saveMemory', 'getCompanion'])
    expect(shownBot(controller).memories).toEqual(stored.memories)
    expect(stored.memories.filter((m) => m.text === text)).toHaveLength(memoryId ? 1 : 2)
    expect(toasts).toEqual([])
  })

  it('does not mistake a pre-existing identical memory for a confirmed addition', async () => {
    const { actions, names, toasts } = await openBot(salesDoneBot, {
      saveMemory: () => refused('UNAVAILABLE', '回执丢失'),
    })
    expect(await actions.onSaveMemory('sales', salesDoneBot.memories[0]!.text)).toBe(false)
    expect(names()).toEqual(['saveMemory', 'getCompanion'])
    expect(toasts.map(({ text }) => text)).toEqual(['这条记忆还没存上，请再保存一次。'])
  })

  it('uses the same id if a lost addition becomes visible only after the first read', async () => {
    let stored = salesDoneBot
    let delayed = true
    const { actions, calls } = await openBot(stored, {
      getCompanion: () => ok(delayed ? salesDoneBot : stored),
      saveMemory({ restoreId, text }: { restoreId: string; text: string }) {
        if (!stored.memories.some((entry) => entry.memoryId === restoreId)) {
          stored = { ...stored, memories: [...stored.memories, { memoryId: restoreId, text }] }
        }
        return delayed ? refused('UNAVAILABLE', '没有回音') : ok(stored)
      },
    })
    const text = '每周一汇总'
    expect(await actions.onSaveMemory('sales', text)).toBe(false)
    delayed = false
    expect(await actions.onSaveMemory('sales', text)).toBe(true)
    expect(stored.memories.filter((m) => m.text === text)).toHaveLength(1)
    // 成功以后重新手写同样的字算另一条。
    expect(await actions.onSaveMemory('sales', text)).toBe(true)
    expect(stored.memories.filter((m) => m.text === text)).toHaveLength(2)
    expect(calls.filter(([name]) => name === 'saveMemory').map(([, input]) => input.restoreId)).toEqual(['id-1', 'id-1', 'id-2'])
  })

  it('does not replace a later edit with a late successful save reply', async () => {
    const [first] = salesDoneBot.memories
    const changed = (text: string) => ({ ...salesDoneBot, memories: [{ ...first!, text }] })
    let release!: () => void
    const held = new Promise<void>((resolve) => { release = resolve })
    const { actions, controller, emit } = await openBot(salesDoneBot, {
      async saveMemory() {
        await held
        return ok(changed('第一份'))
      },
    })
    const saved = actions.onSaveMemory('sales', '第一份', first!.memoryId)
    await settle()
    emit({ type: 'companion-changed', sessionRevision: 1, detail: changed('第一份') })
    emit({ type: 'companion-changed', sessionRevision: 1, detail: changed('后来改写的') })
    release()
    expect(await saved).toBe(true)
    expect(shownBot(controller).memories[0]!.text).toBe('后来改写的')
  })

  it('only reads on retry after a lost write and read, and stops checking when the owner changes', async () => {
    let stored = salesDoneBot
    let blocked = false
    const { actions, controller, names, switchAccount } = await openBot(stored, {
      getCompanion: () => blocked ? refused('UNAVAILABLE', '稍后再试') : ok(stored),
      saveMemory({ restoreId, text }: { restoreId: string; text: string }) {
        stored = { ...stored, memories: [...stored.memories, { memoryId: restoreId, text }] }
        blocked = true
        throw new Error('lost reply')
      },
    })
    const check = await actions.onSaveMemory('sales', '只写一遍')
    if (typeof check !== 'object') throw new Error('expected a read-only check')
    expect(await check.recheck()).toEqual(expect.objectContaining({ recheck: expect.any(Function) }))
    blocked = false
    expect(await check.recheck()).toBe(true)
    expect(shownBot(controller).memories.filter(({ text }) => text === '只写一遍')).toHaveLength(1)
    const other = await actions.onSaveMemory('sales', '不能写给别人')
    if (typeof other !== 'object') throw new Error('expected another check')
    switchAccount()
    expect(await other.recheck()).toBe(false)
    expect(names()).toEqual(['saveMemory', 'getCompanion', 'getCompanion', 'getCompanion', 'saveMemory', 'getCompanion'])
  })

  it('puts a deleted memory back', async () => {
    const [memory] = salesDoneBot.memories
    const { actions, calls, toasts } = await openBot(salesDoneBot, { removeMemory: () => ok(salesDoneBot), saveMemory: () => ok(salesDoneBot) })
    await actions.onRemoveMemory('sales', memory!.memoryId)
    expect(toasts[0]?.actionLabel).toBe('撤销')
    toasts[0]?.onAction?.()
    await settle()
    expect(calls.at(-1)).toEqual(['saveMemory', { companionId: 'sales', restoreId: memory!.memoryId, text: memory!.text }])
  })

  it('restores both queued memory deletions once, even when undo is clicked twice', async () => {
    const { actions, calls, toasts } = await openBot(salesDoneBot, {
      removeMemory: () => ok(salesDoneBot), saveMemory: () => ok(salesDoneBot),
    })
    await Promise.all(salesDoneBot.memories.map(({ memoryId }) => actions.onRemoveMemory('sales', memoryId)))
    const undo = toasts.at(-1)
    expect(undo?.text).toContain('2 条记忆')
    expect(undo?.actionGroup).toBeDefined()
    expect(undo?.actionGroup).toBe(toasts.at(-2)?.actionGroup)
    undo?.onAction?.()
    undo?.onAction?.()
    await settle()
    expect(calls.filter(([name]) => name === 'saveMemory')).toEqual(salesDoneBot.memories.map(({ memoryId, text }) => ['saveMemory', { companionId: 'sales', restoreId: memoryId, text }]))
  })

  it('does not restore a refused deletion or a memory already put back', async () => {
    const [first, second] = salesDoneBot.memories
    let refuse = true
    const { actions, calls, toasts } = await openBot(salesDoneBot, {
      removeMemory: () => refuse ? refused('UNAVAILABLE', '删除失败') : ok(salesDoneBot),
      saveMemory: () => ok(salesDoneBot),
    })
    await actions.onRemoveMemory('sales', first!.memoryId)
    refuse = false
    await actions.onRemoveMemory('sales', second!.memoryId)
    toasts.at(-1)?.onAction?.()
    await settle()
    await actions.onRemoveMemory('sales', first!.memoryId)
    toasts.at(-1)?.onAction?.()
    await settle()
    expect(calls.filter(([name]) => name === 'saveMemory').map(([, { text }]) => text)).toEqual([second!.text, first!.text])
  })

  it('restores each memory to its own bot after a quick switch', async () => {
    const other = { ...salesDoneBot, companionId: 'other' }
    const { actions, calls, toasts } = await openBot(salesDoneBot, {
      getCompanion: ({ companionId }: { companionId: string }) => ok(companionId === 'sales' ? salesDoneBot : other),
      removeMemory: () => ok(salesDoneBot), saveMemory: () => ok(salesDoneBot),
    })
    const memory = salesDoneBot.memories[0]!
    await actions.onRemoveMemory('sales', memory.memoryId)
    await actions.onOpenBot('other')
    await actions.onRemoveMemory('other', memory.memoryId)
    toasts.at(-1)?.onAction?.()
    await settle()
    expect(calls.filter(([name]) => name === 'saveMemory').map(([, { companionId }]) => companionId)).toEqual(['sales', 'other'])
  })

  it('starts a fresh undo after the previous deletion notice has expired', async () => {
    vi.useFakeTimers()
    try {
      const { actions, calls, toasts } = await openBot(salesDoneBot, {
        removeMemory: () => ok(salesDoneBot), saveMemory: () => ok(salesDoneBot),
      })
      const [first, second] = salesDoneBot.memories
      await actions.onRemoveMemory('sales', first!.memoryId)
      await vi.advanceTimersByTimeAsync(5000)
      await actions.onRemoveMemory('sales', second!.memoryId)
      toasts.at(-1)?.onAction?.()
      await vi.runAllTimersAsync()
      expect(calls.filter(([name]) => name === 'saveMemory').map(([, { text }]) => text)).toEqual([second!.text])
    } finally {
      vi.useRealTimers()
    }
  })

  it('keeps the first undo when the next click is prompt but its reply is late', async () => {
    vi.useFakeTimers()
    try {
      const [first, second] = salesDoneBot.memories
      const { actions, calls, toasts } = await openBot(salesDoneBot, {
        async removeMemory({ memoryId }: { memoryId: string }) {
          if (memoryId === second!.memoryId) await new Promise((resolve) => setTimeout(resolve, 6000))
          return ok(salesDoneBot)
        },
        saveMemory: () => ok(salesDoneBot),
      })
      await actions.onRemoveMemory('sales', first!.memoryId)
      await vi.advanceTimersByTimeAsync(600)
      const pending = actions.onRemoveMemory('sales', second!.memoryId)
      await vi.advanceTimersByTimeAsync(6100)
      await pending
      toasts.at(-1)?.onAction?.()
      await vi.runAllTimersAsync()
      expect(calls.filter(([name]) => name === 'saveMemory').map(([, { text }]) => text)).toEqual([first!.text, second!.text])
    } finally {
      vi.useRealTimers()
    }
  })

  it('restores both memories once through the renewed service for the same account', async () => {
    const [first, second] = salesDoneBot.memories
    const { actions, calls, toasts, renew } = await openBot(salesDoneBot, { removeMemory: () => ok(salesDoneBot) })
    await actions.onRemoveMemory('sales', first!.memoryId)
    renew()
    await actions.onRemoveMemory('sales', second!.memoryId)
    const saveMemory = vi.fn(async () => ok(salesDoneBot))
    renew({ saveMemory })
    const undo = toasts.at(-1)
    expect(undo?.text).toContain('2 条记忆')
    undo?.onAction?.()
    undo?.onAction?.()
    await settle()
    expect(saveMemory.mock.calls).toHaveLength(2)
    expect(calls.map(([name]) => name)).toEqual(['removeMemory', 'removeMemory'])
  })

  it('keeps a deletion that settles after renewal but drops one from another account', async () => {
    for (const sameOwner of [true, false]) {
      let finish!: () => void
      const pending = new Promise<void>((resolve) => { finish = resolve })
      const { actions, renew, switchAccount, toasts, names } = await openBot(salesDoneBot, {
        removeMemory: async () => { await pending; return ok(salesDoneBot) }, saveMemory: () => ok(salesDoneBot),
      })
      const removal = actions.onRemoveMemory('sales', salesDoneBot.memories[0]!.memoryId)
      await settle()
      expect(names()).toEqual(['removeMemory'])
      if (sameOwner) renew()
      else switchAccount()
      finish()
      await removal
      expect(toasts).toHaveLength(sameOwner ? 1 : 0)
      toasts.at(-1)?.onAction?.()
      await settle()
      expect(names().filter((name) => name === 'saveMemory')).toHaveLength(sameOwner ? 1 : 0)
    }
  })

  it('offers undo only for the deletion confirmed by id after an interrupted login', async () => {
    const [first, second] = salesDoneBot.memories
    const bot = { ...salesDoneBot, memories: [first!, { ...second!, text: first!.text }] }
    let stored = bot
    const { actions, toasts, calls, renew } = await openBot(bot, {
      getCompanion: () => ok(stored),
      removeMemory: ({ memoryId }: { memoryId: string }) => {
        if (memoryId === first!.memoryId) stored = { ...bot, memories: [bot.memories[1]!] }
        renew()
        return refused('ACCOUNT_SWITCHED', '请核对操作结果')
      },
      saveMemory: () => ok(bot),
    })
    await actions.onRemoveMemory('sales', first!.memoryId)
    await actions.onRemoveMemory('sales', second!.memoryId)
    expect(toasts.map(({ text }) => text)).toEqual(['已删除记忆'])
    toasts[0]!.onAction!()
    await settle()
    expect(calls.filter(([name]) => name === 'saveMemory').map(([, input]) => input.restoreId)).toEqual([first!.memoryId])
  })

  it('checks interrupted restores by id and leaves only the missing item for retry', async () => {
    const [first, second] = salesDoneBot.memories
    let stored = salesDoneBot
    const { actions, toasts, controller, renew, calls } = await openBot(stored, {
      getCompanion: () => ok(stored),
      removeMemory: ({ memoryId }: { memoryId: string }) => {
        stored = { ...stored, memories: stored.memories.filter((item) => item.memoryId !== memoryId) }
        return ok(stored)
      },
      saveMemory: ({ restoreId }: { restoreId: string }) => {
        if (restoreId === first!.memoryId) stored = { ...stored, memories: [first!] }
        renew()
        return refused('ACCOUNT_SWITCHED', '请核对操作结果')
      },
    })
    await Promise.all(salesDoneBot.memories.map(({ memoryId }) => actions.onRemoveMemory('sales', memoryId)))
    toasts.at(-1)!.onAction!()
    await settle()
    expect(controller.getState().memoryRetries.map((entry) => entry.memoryId)).toEqual([second!.memoryId])
    expect(shownBot(controller).memories).toEqual([first])
    expect(calls.filter(([name]) => name === 'saveMemory')).toHaveLength(2)
  })

  it('invalidates an old retry once the stored memory is seen, even if edited and deleted again', async () => {
    const first = salesDoneBot.memories[0]!
    const empty = { ...salesDoneBot, memories: [] }
    const edited = { ...salesDoneBot, memories: [{ ...first, text: '后来修改过的内容' }] }
    const { controller, actions, toasts, calls, emit } = await openBot(salesDoneBot, {
      removeMemory: () => ok(empty),
      saveMemory: ({ text }: { text: string }) => text === first.text ? refused('UNAVAILABLE', '写入失败') : ok(edited),
    })
    await actions.onRemoveMemory('sales', first.memoryId)
    toasts.at(-1)!.onAction!()
    await settle()
    const stale = controller.getState().memoryRetries[0]!
    emit({ type: 'companion-changed', sessionRevision: 1, detail: salesDoneBot })
    expect(controller.getState().memoryRetries).toEqual([])
    await actions.onSaveMemory('sales', edited.memories[0]!.text, first.memoryId)
    await actions.onRemoveMemory('sales', first.memoryId)
    expect(await stale.retry()).toBe(false)
    toasts.at(-1)!.onAction!()
    await settle()
    expect(calls.filter(([name, input]) => name === 'saveMemory' && input.restoreId).map(([, input]) => input.text))
      .toEqual([first.text, edited.memories[0]!.text])
  })

  it('checks both ids when the original login returns only after the whole batch was rejected', async () => {
    const [first, second] = salesDoneBot.memories
    let switching = false
    let stored = salesDoneBot
    const changed = refused('ACCOUNT_SWITCHED', '请核对操作结果')
    const { actions, calls, toasts, controller, renew } = await openBot(stored, {
      getCompanion: () => switching ? changed : ok(stored),
      removeMemory: ({ memoryId }: { memoryId: string }) => {
        stored = { ...stored, memories: stored.memories.filter((item) => item.memoryId !== memoryId) }
        return ok(stored)
      },
      saveMemory: ({ restoreId }: { restoreId: string }) => {
        if (restoreId === first!.memoryId) stored = { ...stored, memories: [first!] }
        switching = true
        return changed
      },
    })
    await Promise.all(salesDoneBot.memories.map(({ memoryId }) => actions.onRemoveMemory('sales', memoryId)))
    toasts.at(-1)!.onAction!()
    await settle()
    expect(controller.getState().memoryRetries).toEqual([])
    switching = false
    calls.length = 0
    renew()
    await settle()
    expect(calls).toEqual([['getCompanion', { companionId: 'sales' }]])
    expect(controller.getState().memoryRetries.map((entry) => entry.memoryId)).toEqual([second!.memoryId])
    expect(shownBot(controller).memories).toEqual([first])
  })

  it('does not repeat a retry while the current sign-in cannot confirm its result', async () => {
    let switching = false
    const changed = refused('ACCOUNT_SWITCHED', '请核对操作结果')
    const { actions, calls, toasts, controller, renew } = await openBot(salesDoneBot, {
      getCompanion: () => switching ? changed : ok(salesDoneBot),
      removeMemory: () => ok({ ...salesDoneBot, memories: [] }),
      saveMemory: () => switching ? changed : refused('UNAVAILABLE', '写入失败'),
    })
    await actions.onRemoveMemory('sales', salesDoneBot.memories[0]!.memoryId)
    toasts.at(-1)!.onAction!()
    await settle()
    switching = true
    const retry = controller.getState().memoryRetries[0]!.retry
    await Promise.all([retry(), retry()])
    expect(calls.filter(([name]) => name === 'saveMemory')).toHaveLength(2)
    expect(controller.getState().memoryRetries).toEqual([])
    switching = false
    renew()
    await settle()
    expect(controller.getState().memoryRetries).toEqual([])
    expect(await retry()).toBe(false)
    expect(calls.filter(([name]) => name === 'saveMemory')).toHaveLength(2)
  })

  it('restores only the latest text if a memory comes back and is deleted again during one undo window', async () => {
    const original = salesDoneBot.memories[0]!
    const edited = { ...original, text: '最新的内容' }
    const { actions, calls, toasts, emit } = await openBot(salesDoneBot, {
      removeMemory: () => ok({ ...salesDoneBot, memories: [] }),
      saveMemory: () => ok({ ...salesDoneBot, memories: [edited] }),
    })
    await actions.onRemoveMemory('sales', original.memoryId)
    emit({ type: 'companion-changed', sessionRevision: 1, detail: { ...salesDoneBot, memories: [edited] } })
    await actions.onRemoveMemory('sales', edited.memoryId)
    toasts.at(-1)!.onAction!()
    await settle()
    expect(calls.filter(([name]) => name === 'saveMemory').map(([, input]) => input.text)).toEqual([edited.text])
  })

  it('identifies the failed memory and retries only that one even after another renewal', async () => {
    const [first, second] = salesDoneBot.memories
    let failure = true
    const { actions, calls, toasts, renew, controller } = await openBot(salesDoneBot, {
      removeMemory: () => ok(salesDoneBot),
      saveMemory: ({ text }: { text: string }) => text === second!.text && failure ? refused('UNAVAILABLE', '没有完成，请稍后再试') : ok(salesDoneBot),
    })
    await Promise.all(salesDoneBot.memories.map(({ memoryId }) => actions.onRemoveMemory('sales', memoryId)))
    const undo = toasts.at(-1)
    undo?.onAction?.()
    await settle()
    const { memoryRetries } = controller.getState()
    expect(memoryRetries).toMatchObject([{ companionId: 'sales', memoryId: second!.memoryId, text: second!.text }])
    expect(JSON.stringify(toasts)).not.toContain(second!.text)
    failure = false
    renew()
    const retry = memoryRetries[0]!.retry
    await Promise.all([retry(), retry()])
    await retry()
    undo?.onAction?.()
    await settle()
    expect(calls.filter(([name]) => name === 'saveMemory').map(([, { text }]) => text)).toEqual([first!.text, second!.text, second!.text])
    expect(controller.getState().memoryRetries).toEqual([])
  })

  it('keeps a newer edit after returning to the bot while an earlier undo reply is held', async () => {
    const [first, second] = salesDoneBot.memories
    let stored = salesDoneBot
    let release!: () => void
    const held = new Promise<void>((resolve) => { release = resolve })
    const { actions, toasts, createPage, leave } = await openBot(stored, {
      getCompanion: () => ok(stored),
      removeMemory: ({ memoryId }: { memoryId: string }) => {
        stored = { ...stored, memories: stored.memories.filter((entry) => entry.memoryId !== memoryId) }
        return ok(stored)
      },
      saveMemory: async ({ memoryId, restoreId, text }: { memoryId?: string; restoreId?: string; text: string }) => {
        stored = { ...stored, memories: restoreId
          ? [...stored.memories, { memoryId: restoreId, text }]
          : stored.memories.map((entry) => entry.memoryId === memoryId ? { ...entry, text } : entry) }
        const reply = ok(stored)
        if (restoreId === first!.memoryId) await held
        return reply
      },
    })
    await actions.onRemoveMemory('sales', first!.memoryId)
    await actions.onRemoveMemory('sales', second!.memoryId)
    toasts.at(-1)!.onAction!()
    await settle()
    expect(stored.memories).toEqual([first])
    leave()
    const page = createPage()
    const disconnect = page.connect()
    await page.actions.onOpenBot('sales')
    const edit = { ...first!, text: '只看电脑新品' }
    await page.actions.onSaveMemory('sales', edit.text, edit.memoryId)
    const seen: string[] = []
    page.subscribe(() => {
      for (const memory of shownBot(page).memories) if (memory.memoryId === edit.memoryId) seen.push(memory.text)
    })
    release()
    await settle()
    expect(seen).not.toContain(first!.text)
    expect(shownBot(page).memories).toEqual([edit, second])
    await page.actions.onRemoveMemory('sales', edit.memoryId)
    toasts.at(-1)!.onAction!()
    await settle()
    expect(stored.memories).toEqual([second, edit])
    disconnect()
  })

  it('drops queued restores and late errors if the owner changes during undo', async () => {
    let finish!: () => void
    const writing = new Promise<void>((resolve) => { finish = resolve })
    const { actions, calls, toasts, switchAccount, controller } = await openBot(salesDoneBot, {
      removeMemory: () => ok(salesDoneBot),
      saveMemory: async () => { await writing; return refused('UNAVAILABLE', '保存失败') },
    })
    await Promise.all(salesDoneBot.memories.map(({ memoryId }) => actions.onRemoveMemory('sales', memoryId)))
    const undo = toasts.at(-1)!
    undo.onAction!()
    await settle()
    expect(calls.filter(([name]) => name === 'saveMemory')).toHaveLength(1)
    switchAccount()
    finish()
    await settle()
    expect(undo.signal?.aborted).toBe(true)
    expect(calls.filter(([name]) => name === 'saveMemory')).toHaveLength(1)
    expect(toasts.at(-1)).toBe(undo)
    expect(controller.getState().memoryRetries).toEqual([])
  })

  it('keeps failure rows on their original bot and refuses a retry after switching accounts', async () => {
    const other = { ...salesDoneBot, companionId: 'other' }
    const { actions, calls, toasts, controller, switchAccount } = await openBot(salesDoneBot, {
      getCompanion: ({ companionId }: { companionId: string }) => ok(companionId === 'sales' ? salesDoneBot : other),
      removeMemory: () => ok({ ...salesDoneBot, memories: [] }),
      saveMemory: () => refused('UNAVAILABLE', '写入失败'),
    })
    await actions.onRemoveMemory('sales', salesDoneBot.memories[0]!.memoryId)
    toasts.at(-1)!.onAction!()
    await settle()
    const failed = controller.getState().memoryRetries[0]!
    expect(shownBot(controller)).toMatchObject({ memoryRetries: [failed] })
    await actions.onOpenBot('other')
    expect(shownBot(controller)).not.toHaveProperty('memoryRetries')
    const error = toasts.at(-1)!
    switchAccount()
    expect(error.signal?.aborted).toBe(true)
    expect(await failed.retry()).toBe(false)
    expect(calls.filter(([name]) => name === 'saveMemory')).toHaveLength(1)
  })

  it('ignores old undo buttons and timers after an account switch', async () => {
    vi.useFakeTimers()
    try {
      const [first, second] = salesDoneBot.memories
      const { actions, calls, toasts, switchAccount } = await openBot(salesDoneBot, {
        removeMemory: () => ok(salesDoneBot), saveMemory: () => ok(salesDoneBot),
      })
      await actions.onRemoveMemory('sales', first!.memoryId)
      await vi.advanceTimersByTimeAsync(3000)
      switchAccount()
      toasts.at(-1)?.onAction?.()
      await actions.onRemoveMemory('sales', second!.memoryId)
      await vi.advanceTimersByTimeAsync(2000)
      await actions.onRemoveMemory('sales', first!.memoryId)
      toasts.at(-1)?.onAction?.()
      await vi.runAllTimersAsync()
      expect(calls.filter(([name]) => name === 'saveMemory').map(([, { text }]) => text)).toEqual([second!.text, first!.text])
    } finally {
      vi.useRealTimers()
    }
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

  it('updates the open draft when the same revision gains an available AI after reconnecting', async () => {
    const unavailable = { ...allowedDraft, aiOptions: allowedDraft.aiOptions.map((option) => ({ ...option, available: false })) }
    const { controller, emit, calls } = setUp({}, unavailable, [])
    await settle()
    expect(controller.getState().view).toMatchObject({ page: 'create', draft: unavailable })
    emit({ type: 'overview-changed', sessionRevision: 2, overview: { ...overview, companions: [], draft: allowedDraft } })
    expect(controller.getState().view).toMatchObject({ page: 'create', draft: allowedDraft })
    expect(calls).toEqual([])
  })

  it('opens on an unfinished draft when there is no Bot yet, and still goes to the list when asked', async () => {
    const first = setUp({}, allowedDraft, [])
    await settle()
    expect(first.controller.getState().view).toMatchObject({ page: 'create', draft: { draftId: allowedDraft.draftId } })
    first.actions.onOpenOverview()
    await settle()
    expect(first.controller.getState().view).toMatchObject({ page: 'overview', draft: { draftId: allowedDraft.draftId } })
    const revision = allowedDraft.revision + 1
    first.emit({ type: 'draft-changed', sessionRevision: 1, draft: { ...allowedDraft, name: '喝水提醒', revision } })
    expect(first.controller.getState().view).toMatchObject({ page: 'overview', draft: { name: '喝水提醒', revision } })
    first.actions.onCreate()
    expect(first.controller.getState().view).toMatchObject({ page: 'create', draft: { name: '喝水提醒', revision } })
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

  it('goes on from the box on the empty list, also when the list was clicked again meanwhile', async () => {
    const { controller, actions } = setUp({ describeDraft: () => ok(allowedDraft) }, null, [])
    await settle()
    const first = actions.onDescribe(allowedDraft.request)
    actions.onOpenOverview()
    await first
    expect(controller.getState().view).toMatchObject({ page: 'create', draft: { draftId: allowedDraft.draftId } })
  })

  it('leaves the customer on the list when the description arrives after they went back', async () => {
    const { controller, actions } = setUp({ describeDraft: () => ok(allowedDraft) }, null, [])
    await settle()
    actions.onCreate()
    const first = actions.onDescribe(allowedDraft.request)
    actions.onOpenOverview()
    await first
    expect(controller.getState().view).toMatchObject({ page: 'overview', draft: { draftId: allowedDraft.draftId } })
  })

  it('goes back to the list from a failed description, and sends the other AI as a new request', async () => {
    const failed = { ...allowedDraft, phase: 'failed' as const, failedAt: 'writing' as const, stopReason: 'ai-unavailable' as const, failureMessage: '这个模型暂时用不了，换一个模型试试' }
    const asked: { clientRequestId: string; ai?: string }[] = []
    const { controller, actions } = setUp({ describeDraft: (input) => { asked.push(input); return ok(failed) } }, null, [])
    await settle()
    await actions.onDescribe(failed.request)
    expect(controller.getState().view).toMatchObject({ page: 'create', draft: { phase: 'failed' } })
    actions.onOpenOverview()
    await settle()
    expect(controller.getState().view).toEqual({ page: 'overview' })
    actions.onOpenOverview()
    expect(controller.getState().view).toEqual({ page: 'overview' })
    await actions.onDescribe(failed.request, 'gpt')
    expect(asked.map(({ ai }) => ai)).toEqual([undefined, 'gpt'])
    expect(asked[1]!.clientRequestId).not.toBe(asked[0]!.clientRequestId)
    expect(controller.getState().view).toMatchObject({ page: 'create', draft: { phase: 'failed' } })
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

  it('keeps the model list when its event beats the reply for the open Bot', async () => {
    let finish!: (result: unknown) => void
    const { controller, actions, emit, names } = setUp({
      getCompanion: () => new Promise((resolve) => { finish = resolve }),
    })
    const opening = actions.onOpenBot(salesDoneBot.companionId)
    emit({ type: 'companion-changed', sessionRevision: 1, detail: salesDoneBot })
    emit({ type: 'companion-changed', sessionRevision: 1, detail: { ...newsSetupBot, aiOptions: [] } })
    finish(ok({ ...salesDoneBot, aiOptions: [] }))
    await opening
    expect(shownBot(controller)).toEqual(salesDoneBot)
    expect(names()).toEqual(['getCompanion'])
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
