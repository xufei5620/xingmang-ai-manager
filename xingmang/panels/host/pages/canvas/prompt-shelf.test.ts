import { describe, expect, it, vi } from 'vitest'
import { officialPrompts } from '../../../../../electron/canvas-projects/canvas-prompt-catalog'
import type { CanvasPromptSummary } from '../../../../core/canvas-contract'
import { createToastQueue, type ToastMessage } from '../../../ui/Toast'
import type { CanvasApi } from './canvas-mapping'
import { promptCovers } from './prompt-covers'
import { createPromptShelf, namePrompt, type PromptShelfState } from './prompt-shelf'

const cake: CanvasPromptSummary = { promptId: 'food-cream-cake', origin: 'official', category: '食物', title: '奶油蛋糕', text: '草莓', favorite: false }
const mine: CanvasPromptSummary = { promptId: 'own-1', origin: 'mine', category: '我的', title: '橙香', text: '橙香，夏日', favorite: true }
const refused = { ok: false as const, error: { code: 'WRITE_FAILED', customerMessage: '没有存上', retryable: true, actionHint: 'retry' as const } }

function setup() {
  const service = {
    listPrompts: vi.fn(async (): Promise<unknown> => ({ ok: true, data: { prompts: [mine, cake] } })),
    savePrompt: vi.fn(async (input: object): Promise<unknown> => ({ ok: true, data: { ...input, promptId: 'own-2', origin: 'mine', favorite: true } })),
    setPromptFavorite: vi.fn(async (_input: object): Promise<unknown> => ({ ok: true, data: null })),
    deletePrompt: vi.fn(async (_input: object): Promise<unknown> => ({ ok: true, data: null })),
  }
  const toasts: ToastMessage[] = []
  let state: PromptShelfState = { prompts: [] }
  let current = service
  const shelf = createPromptShelf({ api: () => current as unknown as CanvasApi, changed: (next) => { state = next }, notify: (message) => toasts.push(message) })
  return { service, toasts, shelf, reconnect: () => { current = { ...service } }, read: () => state, favorites: () => state.prompts.filter(({ favorite }) => favorite).map(({ promptId }) => promptId) }
}

function canvasVisits() {
  const { service } = setup()
  const api = service as unknown as CanvasApi
  let shown: (ToastMessage & { key: number }) | undefined
  const queue = createToastQueue((message) => { shown = message })
  function visit() {
    let state: PromptShelfState = { prompts: [] }
    const shelf = createPromptShelf({ api: () => api, changed: (next) => { state = next }, notify: queue.show })
    const leave = shelf.connect(api)
    return { shelf, leave, read: () => state.prompts }
  }
  function click() {
    const message = shown!
    queue.dismiss(message.key)
    message.onAction?.()
  }
  return { service, visit, click, queue, toast: () => shown }
}

describe('prompt shelf', () => {
  it('withdraws undo off the canvas and lets the reopened library retry a failed restore', async () => {
    const { service, visit, click, toast } = canvasVisits()
    const first = visit()
    await first.shelf.load()
    await first.shelf.remove(mine.promptId)
    const old = toast()
    expect(old?.actionLabel).toBe('撤销')
    first.leave()
    expect(toast()).toBeUndefined()
    old?.onAction?.()
    service.listPrompts.mockResolvedValue({ ok: true, data: { prompts: [cake] } })
    const back = visit()
    await back.shelf.load()
    expect(service.savePrompt).not.toHaveBeenCalled()
    expect(toast()?.actionLabel).toBe('撤销')
    service.savePrompt.mockResolvedValueOnce(refused)
    click()
    await vi.waitFor(() => expect(toast()).toMatchObject({ text: '没有存上', actionLabel: '重试' }))
    expect(back.read()).toEqual([cake])
    click()
    await vi.waitFor(() => expect(back.read()).toEqual([{ ...mine, promptId: 'own-2' }, cake]))
    expect(service.savePrompt).toHaveBeenCalledTimes(2)
    expect(toast()).toBeUndefined()
    back.leave()
  })

  it.each(['timeout', 'session-expired', 'account-scope-reset'])('forgets hidden undo on %s without dismissing another page’s notice', async (type) => {
    const listeners = new Set<(event: { type: string }) => void>()
    const account = { subscribe(listener: (event: { type: string }) => void) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    } }
    vi.stubGlobal('window', { xingmangUi: { account } })
    vi.useFakeTimers()
    try {
      const { visit, queue, toast, service } = canvasVisits()
      const first = visit()
      await first.shelf.load()
      await first.shelf.remove(mine.promptId)
      first.leave()
      queue.show({ text: '首页消息' })
      if (type === 'timeout') await vi.advanceTimersByTimeAsync(13_000)
      else for (const listener of [...listeners]) listener({ type })
      expect(listeners.size).toBe(0)
      expect(vi.getTimerCount()).toBe(0)
      const back = visit()
      expect(toast()).toMatchObject({ text: '首页消息' })
      expect(service.savePrompt).not.toHaveBeenCalled()
      back.leave()
    } finally {
      vi.useRealTimers()
      vi.unstubAllGlobals()
    }
  })

  it('keeps a failed in-flight undo off the next page and offers retry on return', async () => {
    const { service, visit, click, queue, toast } = canvasVisits()
    const first = visit()
    await first.shelf.load()
    await first.shelf.remove(mine.promptId)
    let refuse: () => void = () => { throw new Error('not saving') }
    service.savePrompt.mockImplementationOnce(() => new Promise((resolve) => {
      refuse = () => { resolve(refused) }
    }))
    click()
    await vi.waitFor(() => expect(service.savePrompt).toHaveBeenCalledOnce())
    first.leave()
    queue.show({ text: '首页消息' })
    refuse()
    service.listPrompts.mockResolvedValue({ ok: true, data: { prompts: [cake] } })
    await first.shelf.load()
    expect(toast()?.text).toBe('首页消息')
    const back = visit()
    await back.shelf.load()
    expect(toast()).toMatchObject({ text: '没有存上', actionLabel: '重试' })
    back.leave()
    expect(toast()).toBeUndefined()
    const again = visit()
    await again.shelf.load()
    click()
    await vi.waitFor(() => expect(again.read()[0]).toEqual({ ...mine, promptId: 'own-2' }))
    expect(service.savePrompt).toHaveBeenCalledTimes(2)
    again.leave()
  })

  it('shows a favorite at once and takes it back when it was not stored', async () => {
    const { service, shelf, toasts, favorites } = setup()
    await shelf.load()
    service.setPromptFavorite.mockResolvedValueOnce(refused)
    const stored = shelf.setFavorite(cake.promptId, true)
    expect(favorites()).toContain(cake.promptId)
    await stored
    expect(favorites()).not.toContain(cake.promptId)
    expect(toasts).toMatchObject([{ text: '没有存上' }])
  })

  it('stores quick clicks one after another, so the last one counts', async () => {
    const { service, shelf, favorites } = setup()
    await shelf.load()
    await Promise.all([shelf.setFavorite(cake.promptId, true), shelf.setFavorite(cake.promptId, false), shelf.setFavorite(cake.promptId, true)])
    expect(service.setPromptFavorite.mock.calls.map(([input]) => input)).toMatchObject([{ favorite: true }, { favorite: false }, { favorite: true }])
    expect(favorites()).toContain(cake.promptId)
  })

  it('never deletes saved words through a favorite change', async () => {
    const { service, shelf, read } = setup()
    await shelf.load()
    await shelf.setFavorite(mine.promptId, false)
    expect(service.deletePrompt).not.toHaveBeenCalled()
    expect(service.setPromptFavorite).not.toHaveBeenCalled()
    expect(read().prompts).toEqual([mine, cake])
  })

  it('deletes only an own prompt and brings it back with undo even after reloading', async () => {
    const { service, shelf, toasts, favorites, read } = setup()
    await shelf.load()
    await shelf.remove(cake.promptId)
    await Promise.all([shelf.remove(mine.promptId), shelf.remove(mine.promptId)])
    expect(service.deletePrompt).toHaveBeenCalledTimes(1)
    expect(service.deletePrompt).toHaveBeenCalledWith({ promptId: mine.promptId })
    expect(read().prompts).toEqual([cake])
    expect(toasts[0]).toMatchObject({ text: '已删除提示词', actionLabel: '撤销' })
    service.listPrompts.mockResolvedValueOnce({ ok: true, data: { prompts: [cake] } })
    await shelf.load()
    toasts[0].onAction?.()
    await vi.waitFor(() => expect(favorites()).toEqual(['own-2']))
    expect(service.savePrompt).toHaveBeenCalledWith({ title: '橙香', text: '橙香，夏日', category: '我的' })
    expect(read().prompts).toEqual([{ ...mine, promptId: 'own-2' }, cake])
  })

  it('keeps saved words in view on a failed deletion and offers a retry on a failed undo', async () => {
    const { service, shelf, toasts, read } = setup()
    await shelf.load()
    service.deletePrompt.mockResolvedValueOnce(refused)
    await shelf.remove(mine.promptId)
    expect(read().prompts).toEqual([mine, cake])
    expect(toasts[0]).toEqual({ text: '没有存上' })
    await shelf.remove(mine.promptId)
    service.savePrompt.mockResolvedValueOnce(refused)
    toasts[1].onAction?.()
    await vi.waitFor(() => expect(toasts[2]).toMatchObject({ text: '没有存上', actionLabel: '重试' }))
    toasts[2].onAction?.()
    await vi.waitFor(() => expect(read().prompts).toEqual([{ ...mine, promptId: 'own-2' }, cake]))
  })

  it('brings back both texts if the second undo notice replaced the first', async () => {
    const { service, shelf, toasts, read } = setup()
    const other = { ...mine, promptId: 'other', title: '长文', text: '夏'.repeat(8000) }
    service.listPrompts.mockResolvedValueOnce({ ok: true, data: { prompts: [mine, other, cake] } })
    service.savePrompt.mockResolvedValueOnce({ ok: true, data: { ...mine, promptId: 'again' } })
    await shelf.load()
    await shelf.remove(mine.promptId)
    const dismissFirst = toasts[0].until?.(vi.fn())
    await shelf.remove(other.promptId)
    dismissFirst?.()
    expect(toasts.at(-1)).toMatchObject({ text: '已删除 2 条提示词', actionLabel: '撤销' })
    toasts.at(-1)?.onAction?.()
    await vi.waitFor(() => expect(read().prompts.map(({ text }) => text)).toEqual([mine.text, other.text, cake.text]))
  })

  it('keeps the original order when a deleted neighbour is still waiting for its own restore', async () => {
    const { service, shelf, toasts, read } = setup()
    const own = ['甲', '乙', '丙', '丁', '戊'].map((text) => ({ ...mine, text, promptId: text }))
    service.listPrompts.mockResolvedValueOnce({ ok: true, data: { prompts: [...own, cake] } })
    await shelf.load()
    for (const index of [2, 1, 3]) {
      await shelf.remove(own[index].promptId)
      service.savePrompt.mockResolvedValueOnce({ ok: true, data: { ...own[index], promptId: 'new-' + own[index].promptId } })
    }
    toasts.at(-1)?.onAction?.()
    await vi.waitFor(() => expect(read().prompts.map(({ promptId }) => promptId)).toEqual(['甲', 'new-乙', 'new-丙', 'new-丁', '戊', cake.promptId]))
    expect(service.savePrompt.mock.calls).toMatchObject([
      [{ text: '丙', afterPromptId: '甲' }],
      [{ text: '乙', afterPromptId: '甲' }],
      [{ text: '丁', afterPromptId: 'new-丙' }],
    ])
  })

  it('combines deletions across visits and retries only the text that was not restored', async () => {
    const { service } = setup()
    const other = { ...mine, promptId: 'other', text: '冬天' }
    const current = service as unknown as CanvasApi
    let shown: (ToastMessage & { key: number }) | undefined
    const queue = createToastQueue((next) => { shown = next })
    function click() {
      const message = shown!
      queue.dismiss(message.key)
      message.onAction?.()
    }
    function visit() {
      return createPromptShelf({ api: () => current, changed: vi.fn(), notify: queue.show })
    }
    service.listPrompts.mockResolvedValueOnce({ ok: true, data: { prompts: [mine, other] } }).mockResolvedValueOnce({ ok: true, data: { prompts: [other] } })
    const first = visit()
    await first.load()
    await first.remove(mine.promptId)
    const back = visit()
    await back.load()
    await back.remove(other.promptId)
    expect(shown?.text).toBe('已删除 2 条提示词')
    service.savePrompt.mockResolvedValueOnce({ ok: true, data: mine }).mockResolvedValueOnce(refused)
    click()
    await vi.waitFor(() => expect(shown?.actionLabel).toBe('重试'))
    click()
    await vi.waitFor(() => expect(service.savePrompt).toHaveBeenCalledTimes(3))
    expect(service.savePrompt.mock.calls).toMatchObject([[{ text: mine.text }], [{ text: other.text, afterPromptId: mine.promptId }], [{ text: other.text, afterPromptId: mine.promptId }]])
  })

  it('never combines deletions from different logins even when the prompt ids match', async () => {
    const first = setup()
    const next = setup()
    next.service.listPrompts.mockResolvedValueOnce({ ok: true, data: { prompts: [{ ...mine, text: '冬天' }] } })
    await first.shelf.load()
    await first.shelf.remove(mine.promptId)
    await next.shelf.load()
    await next.shelf.remove(mine.promptId)
    expect(next.toasts[0].text).toBe('已删除提示词')
    next.toasts[0].onAction?.()
    await next.shelf.load()
    expect(first.service.savePrompt).not.toHaveBeenCalled()
    expect(next.service.savePrompt.mock.calls).toMatchObject([[{ text: '冬天' }]])
  })

  it('does not restore a prompt whose undo notice already expired', async () => {
    const { service, shelf, toasts } = setup()
    const other = { ...mine, promptId: 'other', text: '冬天' }
    service.listPrompts.mockResolvedValueOnce({ ok: true, data: { prompts: [mine, other] } })
    await shelf.load()
    await shelf.remove(mine.promptId)
    const expire = toasts[0].until?.(vi.fn())
    expire?.()
    await shelf.remove(other.promptId)
    toasts[1].onAction?.()
    await vi.waitFor(() => expect(service.savePrompt).toHaveBeenCalled())
    expect(service.savePrompt).toHaveBeenCalledTimes(1)
    expect(service.savePrompt).toHaveBeenCalledWith(expect.objectContaining({ text: other.text }))
  })

  it('does not carry a queued deletion or undo over to a different session', async () => {
    const { service, shelf, toasts, reconnect } = setup()
    await shelf.load()
    const queued = shelf.remove(mine.promptId)
    reconnect()
    await queued
    expect(service.deletePrompt).not.toHaveBeenCalled()
    await shelf.remove(mine.promptId)
    expect(toasts[0].actionLabel).toBe('撤销')
    reconnect()
    toasts[0].onAction?.()
    await shelf.load()
    expect(service.savePrompt).not.toHaveBeenCalled()
  })

  it('keeps an own prompt deleted and undoable when an earlier list arrives during deletion', async () => {
    const { service, shelf, toasts, favorites } = setup()
    await shelf.load()
    let reply: () => void = () => { throw new Error('not reading') }
    service.listPrompts.mockImplementationOnce(() => new Promise((resolve) => {
      reply = () => resolve({ ok: true, data: { prompts: [mine, cake] } })
    }))
    const loading = shelf.load()
    await vi.waitFor(() => expect(service.listPrompts).toHaveBeenCalledTimes(2))
    const removing = shelf.remove(mine.promptId)
    reply()
    await Promise.all([loading, removing])
    expect(service.deletePrompt).toHaveBeenCalledExactlyOnceWith({ promptId: mine.promptId })
    expect(favorites()).toEqual([])
    toasts[0].onAction?.()
    await vi.waitFor(() => expect(favorites()).toEqual(['own-2']))
    expect(service.savePrompt).toHaveBeenCalledExactlyOnceWith({ title: mine.title, text: mine.text, category: mine.category })
  })

  it('does not let a queued reload undo a star and still accepts the next reload', async () => {
    const { service, shelf, favorites } = setup()
    await shelf.load()
    await Promise.all([shelf.load(), shelf.setFavorite(cake.promptId, true)])
    expect(favorites()).toEqual([mine.promptId, cake.promptId])
    service.listPrompts.mockResolvedValueOnce({ ok: true, data: { prompts: [mine] } })
    await shelf.load()
    expect(favorites()).toEqual([mine.promptId])
  })

  it('undoes deletion after rereading the shelf, in place, with the saved id and heart', async () => {
    const { service, shelf, toasts, read } = setup()
    const first = { ...mine, promptId: 'recent', text: '白色' }
    const last = { ...mine, promptId: 'older', text: '蓝色' }
    service.listPrompts.mockResolvedValueOnce({ ok: true, data: { prompts: [first, mine, last, cake] } })
    await shelf.load()
    await shelf.remove(mine.promptId)
    service.listPrompts.mockResolvedValueOnce({ ok: true, data: { prompts: [first, last, cake] } })
    await shelf.load()
    expect(read().prompts).toEqual([first, last, cake])
    const saved = { ...mine, promptId: 'restored' }
    service.savePrompt.mockResolvedValueOnce({ ok: true, data: saved })
    toasts[0].onAction?.()
    toasts[0].onAction?.()
    await vi.waitFor(() => expect(read().prompts).toEqual([first, saved, last, cake]))
    expect(service.savePrompt).toHaveBeenCalledExactlyOnceWith({ title: mine.title, text: mine.text, category: mine.category, afterPromptId: first.promptId })
  })

  it('does not mistake a pending read of the deleted id for a later save when undoing', async () => {
    const { service, shelf, toasts, favorites } = setup()
    await shelf.load()
    await Promise.all([shelf.load(), shelf.remove(mine.promptId)])
    expect(service.deletePrompt).toHaveBeenCalledWith({ promptId: mine.promptId })
    toasts[0].onAction?.()
    await vi.waitFor(() => expect(favorites()).toEqual(['own-2']))
    expect(service.savePrompt).toHaveBeenCalledTimes(1)
  })

  it('does not let an old undo move or duplicate the same words saved again', async () => {
    const { service, shelf, toasts, read } = setup()
    await shelf.load()
    await shelf.remove(mine.promptId)
    const removed = toasts[0]
    await shelf.save(mine.text)
    const before = read().prompts
    removed.onAction?.()
    await shelf.setFavorite(cake.promptId, true)
    expect(service.savePrompt).toHaveBeenCalledTimes(1)
    expect(read().prompts.filter(({ origin }) => origin === 'mine')).toEqual([before[0]])
  })

  it('reports a refused undo after a refresh without adding a phantom favorite', async () => {
    const { service, shelf, toasts, read } = setup()
    await shelf.load()
    await shelf.remove(mine.promptId)
    service.listPrompts.mockResolvedValueOnce({ ok: true, data: { prompts: [cake] } })
    await shelf.load()
    service.savePrompt.mockResolvedValueOnce(refused)
    toasts[0].onAction?.()
    await vi.waitFor(() => expect(toasts.at(-1)?.text).toBe('没有存上'))
    expect(read().prompts).toEqual([cake])
    expect(toasts.at(-1)?.actionLabel).toBe('重试')
    toasts.at(-1)?.onAction?.()
    await vi.waitFor(() => expect(read().prompts).toEqual([{ ...mine, promptId: 'own-2' }, cake]))
    expect(service.savePrompt).toHaveBeenCalledTimes(2)
  })

  it('keeps words from the board under their first line, once, and refuses too many', async () => {
    const { service, shelf, toasts, read } = setup()
    await shelf.load()
    await shelf.save(mine.text)
    await shelf.save('字'.repeat(8_001))
    expect(service.savePrompt).not.toHaveBeenCalled()
    await shelf.save('水彩小镇\n颜料晕开')
    expect(read().prompts[0]).toMatchObject({ title: '水彩小镇', text: '水彩小镇\n颜料晕开' })
    expect(toasts.map(({ text }) => text)).toEqual(['这段文字已经在我的收藏里', '这段文字太长，最多能收藏 8000 字。', '已存进我的收藏'])
    expect(namePrompt('一'.repeat(30))).toBe(`${'一'.repeat(16)}…`)
  })

  it('says the prompts could not be read, and reads them again on demand', async () => {
    const { service, shelf, read } = setup()
    service.listPrompts.mockResolvedValueOnce(refused)
    await shelf.load()
    expect(read()).toEqual({ prompts: [], status: 'failed' })
    await shelf.load()
    expect(read()).toEqual({ prompts: [mine, cake] })
  })

  it('has a picture only for prompts that exist', () => {
    const known = new Set(officialPrompts.map(({ promptId }) => promptId))
    expect(Object.keys(promptCovers).filter((id) => !known.has(id))).toEqual([])
  })

  it.each([
    ['backup', '已从备份读取提示词收藏，可能缺少最近的改动。'],
    ['damaged', '提示词收藏已损坏，没有可用的备份。已保留损坏的文件。'],
  ])('explains %s while showing the available prompts', async (recovery, text) => {
    const { service, shelf, toasts, read } = setup()
    const prompts = recovery === 'backup' ? [mine, cake] : [cake]
    service.listPrompts.mockResolvedValueOnce({ ok: true, data: { prompts, recovery } })
    await shelf.load()
    expect(toasts).toEqual([{ text }])
    expect(read()).toEqual({ prompts })
  })
})
