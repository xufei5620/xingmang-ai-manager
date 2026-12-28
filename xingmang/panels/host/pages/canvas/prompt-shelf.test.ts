import { describe, expect, it, vi } from 'vitest'
import { officialPrompts } from '../../../../../electron/canvas-projects/canvas-prompt-catalog'
import type { CanvasPromptSummary } from '../../../../core/canvas-contract'
import type { ToastMessage } from '../../../ui/Toast'
import type { CanvasApi } from './canvas-mapping'
import { promptCovers } from './prompt-covers'
import { createPromptShelf, namePrompt, type PromptShelfState } from './prompt-shelf'

const cake: CanvasPromptSummary = { promptId: 'food-cream-cake', origin: 'official', category: '食物', title: '奶油蛋糕', text: '草莓', favorite: false }
const mine: CanvasPromptSummary = { promptId: 'own-1', origin: 'mine', category: '我的', title: '橙香', text: '橙香，夏日', favorite: true }
const refused = { ok: false as const, error: { code: 'WRITE_FAILED', customerMessage: '没有存上', retryable: true, actionHint: 'retry' as const } }

function setup() {
  const service = {
    listPrompts: vi.fn(async (): Promise<unknown> => ({ ok: true, data: [mine, cake] })),
    savePrompt: vi.fn(async (input: object): Promise<unknown> => ({ ok: true, data: { ...input, promptId: 'own-2', origin: 'mine', favorite: true } })),
    setPromptFavorite: vi.fn(async (_input: object): Promise<unknown> => ({ ok: true, data: null })),
    deletePrompt: vi.fn(async (_input: object): Promise<unknown> => ({ ok: true, data: null })),
  }
  const toasts: ToastMessage[] = []
  let state: PromptShelfState = { prompts: [] }
  const shelf = createPromptShelf({ api: () => service as unknown as CanvasApi, canUndo: () => true, changed: (next) => { state = next }, notify: (message) => toasts.push(message) })
  return { service, toasts, shelf, read: () => state, favorites: () => state.prompts.filter(({ favorite }) => favorite).map(({ promptId }) => promptId) }
}

describe('prompt shelf', () => {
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

  it('deletes an own prompt and brings it back with undo', async () => {
    const { service, shelf, toasts, favorites } = setup()
    await shelf.load()
    await shelf.setFavorite(mine.promptId, false)
    expect(service.deletePrompt).toHaveBeenCalledWith({ promptId: mine.promptId })
    expect(toasts[0]).toMatchObject({ text: '已从我的收藏删除', actionLabel: '撤销' })
    toasts[0].onAction?.()
    await vi.waitFor(() => expect(favorites()).toEqual(['own-2']))
    expect(service.savePrompt).toHaveBeenCalledWith({ title: '橙香', text: '橙香，夏日', category: '我的' })
  })

  it('undoes deletion after rereading the shelf, in place, with the saved id and heart', async () => {
    const { service, shelf, toasts, read } = setup()
    const first = { ...mine, promptId: 'recent', text: '白色' }
    const last = { ...mine, promptId: 'older', text: '蓝色' }
    service.listPrompts.mockResolvedValueOnce({ ok: true, data: [first, mine, last, cake] })
    await shelf.load()
    await shelf.setFavorite(mine.promptId, false)
    service.listPrompts.mockResolvedValueOnce({ ok: true, data: [first, last, cake] })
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
    await Promise.all([shelf.load(), shelf.setFavorite(mine.promptId, false)])
    expect(service.deletePrompt).toHaveBeenCalledWith({ promptId: mine.promptId })
    toasts[0].onAction?.()
    await vi.waitFor(() => expect(favorites()).toEqual(['own-2']))
    expect(service.savePrompt).toHaveBeenCalledTimes(1)
  })

  it('does not let an old undo move or duplicate the same words saved again', async () => {
    const { service, shelf, toasts, read } = setup()
    await shelf.load()
    await shelf.setFavorite(mine.promptId, false)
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
    await shelf.setFavorite(mine.promptId, false)
    service.listPrompts.mockResolvedValueOnce({ ok: true, data: [cake] })
    await shelf.load()
    service.savePrompt.mockResolvedValueOnce(refused)
    toasts[0].onAction?.()
    await vi.waitFor(() => expect(toasts.at(-1)?.text).toBe('没有存上'))
    expect(read().prompts).toEqual([cake])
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
})
