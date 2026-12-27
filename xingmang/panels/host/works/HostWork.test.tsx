import { describe, expect, it, vi } from 'vitest'
import type { WorksDomainEvent } from '../../../core/works-contract'
import { runWork, tellAboutPage, tellOnce, watchWorkView, type WorkSlot } from './HostWork'

const place = { bounds: { x: 88, y: 66, width: 900, height: 600 }, visible: true }

function createSlot() {
  let current = place
  let change: () => void = () => undefined
  const stop = vi.fn()
  const slot: WorkSlot = { measure: () => current, watch: (onChange) => { change = onChange; return stop } }
  return { slot, stop, move(next: typeof place) { current = next; change() }, nudge: () => change() }
}

function createApi() {
  return {
    openWork: vi.fn(async () => ({ ok: true as const, data: { opening: true as const } })),
    placeWork: vi.fn(async () => ({ ok: true as const, data: { placed: true } })),
    closeWork: vi.fn(async () => ({ ok: true as const, data: { closed: true as const } })),
  }
}

describe('host work', () => {
  it('opens at the measured place and reports only real moves', () => {
    const api = createApi()
    const { slot, move, nudge, stop } = createSlot()
    const states = vi.fn()
    const { leave } = runWork(() => api, 'page-1', slot, states)
    expect(api.openWork).toHaveBeenCalledExactlyOnceWith({ workId: 'page-1', ...place })
    nudge()
    expect(api.placeWork).not.toHaveBeenCalled()
    move({ ...place, visible: false })
    expect(api.placeWork).toHaveBeenCalledExactlyOnceWith({ ...place, visible: false })
    leave()
    expect(stop).toHaveBeenCalledOnce()
    expect(api.closeWork).toHaveBeenCalledOnce()
    move(place)
    expect(api.placeWork).toHaveBeenCalledTimes(1)
    expect(states.mock.calls).toEqual([[{ status: 'opening' }]])
  })

  it('uses the newest session without reopening the work', () => {
    const before = createApi()
    const after = createApi()
    let api = before
    const { slot, move } = createSlot()
    const { leave } = runWork(() => api, 'page-1', slot, vi.fn())
    api = after
    move({ ...place, visible: false })
    leave()
    expect(before.placeWork).not.toHaveBeenCalled()
    expect(before.closeWork).not.toHaveBeenCalled()
    expect(after.placeWork).toHaveBeenCalledOnce()
    expect(after.closeWork).toHaveBeenCalledOnce()
  })

  it('asks whether the work is still there after the session was renewed, and opens it again when it is not', async () => {
    const api = createApi()
    const { slot, move } = createSlot()
    const run = runWork(() => api, 'page-1', slot, vi.fn())
    const gone = vi.fn()
    await run.check(gone)
    expect(api.placeWork).toHaveBeenLastCalledWith(place)
    expect(gone).not.toHaveBeenCalled()
    // 问的那一次已经把位置说过了，同一个位置不再说。
    move(place)
    expect(api.placeWork).toHaveBeenCalledTimes(1)

    api.placeWork.mockResolvedValue({ ok: true, data: { placed: false } })
    await run.check(gone)
    expect(gone).toHaveBeenCalledOnce()
    // 问不到就当还在：不能因为问不到把开着的作品关掉重开。
    api.placeWork.mockRejectedValueOnce(new Error('EPIPE'))
    await run.check(gone)
    api.placeWork.mockResolvedValueOnce({ ok: false, error: { customerMessage: '操作未能完成' } } as never)
    await run.check(gone)
    const late = run.check(gone)
    run.leave()
    await late
    expect(gone).toHaveBeenCalledOnce()
  })

  it('says why it did not open, never the raw error, and nothing after leaving', async () => {
    const api = createApi()
    api.openWork.mockResolvedValueOnce({ ok: false, error: { customerMessage: '这个作品已经不在了' } } as never)
    const states = vi.fn()
    runWork(() => api, 'page-1', createSlot().slot, states)
    await vi.waitFor(() => expect(states).toHaveBeenLastCalledWith({ status: 'failed', message: '这个作品已经不在了' }))
    api.openWork.mockRejectedValue(new Error('EPERM'))
    runWork(() => api, 'page-1', createSlot().slot, states)
    await vi.waitFor(() => expect(states).toHaveBeenLastCalledWith({ status: 'failed', message: '作品没有打开，请重新打开' }))
    states.mockClear()
    runWork(() => api, 'page-1', createSlot().slot, states).leave()
    await Promise.resolve()
    await Promise.resolve()
    expect(states.mock.calls).toEqual([[{ status: 'opening' }]])
  })

  it('listens only to its own work', () => {
    let listener: (event: WorksDomainEvent) => void = () => undefined
    const unsubscribe = vi.fn()
    const states = vi.fn()
    const shortcuts = vi.fn()
    const stop = watchWorkView({ subscribe: (next) => { listener = next; return unsubscribe } }, 'page-1', states, shortcuts)
    listener({ type: 'changed', sessionRevision: 1 })
    listener({ type: 'view', workId: 'page-2', state: 'open', sessionRevision: 1 })
    listener({ type: 'shortcut', workId: 'page-2', shortcut: 'settings', sessionRevision: 1 })
    expect([states.mock.calls, shortcuts.mock.calls]).toEqual([[], []])
    listener({ type: 'shortcut', workId: 'page-1', shortcut: 'settings', sessionRevision: 1 })
    expect(shortcuts.mock.calls).toEqual([['settings']])
    expect(states).not.toHaveBeenCalled()
    listener({ type: 'view', workId: 'page-1', state: 'open', sessionRevision: 1 })
    listener({ type: 'view', workId: 'page-1', state: 'failed', message: '没有打开', sessionRevision: 1 })
    expect(states.mock.calls).toEqual([[{ status: 'open' }], [{ status: 'failed', message: '没有打开' }]])
    stop()
    listener({ type: 'view', workId: 'page-1', state: 'open', sessionRevision: 1 })
    listener({ type: 'shortcut', workId: 'page-1', shortcut: 'back', sessionRevision: 1 })
    expect([states.mock.calls.length, shortcuts.mock.calls.length]).toEqual([2, 1])
    expect(unsubscribe).toHaveBeenCalledOnce()
  })

  it('says first why part of a page is missing, and where the content is kept the next time', () => {
    let listener: (event: WorksDomainEvent) => void = () => undefined
    const states = vi.fn()
    watchWorkView({ subscribe: (next) => { listener = next; return () => undefined } }, 'page-9', states, vi.fn())
    listener({ type: 'view', workId: 'page-9', state: 'open', wantsInternet: true, sessionRevision: 1 })
    expect(states).toHaveBeenLastCalledWith({ status: 'open', wantsInternet: true })

    const showToast = vi.fn()
    for (let opening = 0; opening < 4; opening += 1) tellAboutPage('page-9', true, showToast)
    tellAboutPage('page-10', false, showToast)
    expect(showToast.mock.calls.map(([{ text }]) => text)).toEqual([
      '网页里引用了网上的内容，在这里不会显示',
      '填写的内容只保存在这台电脑上，移除作品时一起删除',
      '填写的内容只保存在这台电脑上，移除作品时一起删除',
    ])
  })

  it('says where the content is kept once for each work', () => {
    const tell = vi.fn()
    for (const id of ['page-1', 'page-1', 'page-2', 'page-1']) tellOnce(id, () => tell(id))
    expect(tell.mock.calls).toEqual([['page-1'], ['page-2']])
  })
})
