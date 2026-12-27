import { describe, expect, it, vi } from 'vitest'
import type { WorksDomainEvent } from '../../../core/works-contract'
import { runWork, tellAboutPage, tellOnce, watchWorkView, type WorkPicture, type WorkSlot } from './HostWork'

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
    captureWork: vi.fn(async (): Promise<{ ok: true; data: { picture: string | null } }> => ({ ok: true, data: { picture: null } })),
    closeWork: vi.fn(async () => ({ ok: true as const, data: { closed: true as const } })),
  }
}

describe('host work', () => {
  it('opens at the measured place and reports only real moves', async () => {
    const api = createApi()
    const { slot, move, nudge, stop } = createSlot()
    const states = vi.fn()
    const { leave } = runWork(() => api, 'page-1', slot, states, vi.fn())
    expect(api.openWork).toHaveBeenCalledExactlyOnceWith({ workId: 'page-1', ...place })
    nudge()
    expect(api.placeWork).not.toHaveBeenCalled()
    move({ ...place, visible: false })
    await vi.waitFor(() => expect(api.placeWork).toHaveBeenCalledExactlyOnceWith({ ...place, visible: false }))
    leave()
    expect(stop).toHaveBeenCalledOnce()
    expect(api.closeWork).toHaveBeenCalledOnce()
    move(place)
    expect(api.placeWork).toHaveBeenCalledTimes(1)
    expect(states.mock.calls).toEqual([[{ status: 'opening' }]])
  })

  it('uses the newest session without reopening the work', async () => {
    const before = createApi()
    const after = createApi()
    let api = before
    const { slot, move } = createSlot()
    const { leave } = runWork(() => api, 'page-1', slot, vi.fn(), vi.fn())
    api = after
    move({ ...place, visible: false })
    await vi.waitFor(() => expect(after.placeWork).toHaveBeenCalledOnce())
    leave()
    expect(before.placeWork).not.toHaveBeenCalled()
    expect(before.closeWork).not.toHaveBeenCalled()
    expect(after.closeWork).toHaveBeenCalledOnce()
  })

  it('asks whether the work is still there after the session was renewed, and opens it again when it is not', async () => {
    const api = createApi()
    const { slot, move } = createSlot()
    const run = runWork(() => api, 'page-1', slot, vi.fn(), vi.fn())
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

  describe('stepping aside for a menu', () => {
    const picture = 'data:image/jpeg;base64,AA=='
    const covered = { ...place, visible: false }

    function start() {
      const did: string[] = []
      const api = createApi()
      api.placeWork.mockImplementation((async ({ visible }: typeof place) => { did.push(visible ? '回来' : '让开'); return { ok: true, data: { placed: true } } }) as never)
      let answer: (value: string | null) => void = () => undefined
      api.captureWork.mockImplementation(() => new Promise((resolve) => { did.push('截'); answer = (value) => resolve({ ok: true, data: { picture: value } }) }))
      const slot = createSlot()
      const showPicture = vi.fn(async (next: WorkPicture | null) => { did.push(next ? '垫上' : '收掉') })
      const session = { api }
      const run = runWork(() => session.api, 'page-1', slot.slot, vi.fn(), showPicture)
      return { ...slot, api, did, run, session, showPicture, answer: (value: string | null) => answer(value) }
    }
    const settled = () => new Promise((resolve) => { setTimeout(resolve, 5) })

    it('puts the picture down first, at the size it was taken, and takes it away once the work is back', async () => {
      const { move, answer, did, showPicture } = start()
      move(covered)
      // 菜单里换一层、截的时候窗口变了大小，都不重新截。
      move({ ...covered, bounds: { ...place.bounds, width: 700 } })
      answer(picture)
      await settled()
      expect(did).toEqual(['截', '垫上', '让开'])
      expect(showPicture).toHaveBeenCalledExactlyOnceWith({ src: picture, width: 900, height: 600 })
      // 让开以后窗口变大小只挪位置，不再截：这会儿截不到它。
      move({ ...covered, bounds: { ...place.bounds, width: 500 } })
      move(place)
      await settled()
      expect(did).toEqual(['截', '垫上', '让开', '让开', '回来', '收掉'])
    })

    it('steps aside all the same when there is no picture, or it takes too long', async () => {
      const without = start()
      without.move(covered)
      without.answer(null)
      await settled()
      expect(without.did).toEqual(['截', '让开'])

      const refused = start()
      refused.api.captureWork.mockRejectedValueOnce(new Error('EPIPE'))
      refused.move(covered)
      await settled()
      expect(refused.did).toEqual(['让开'])

      vi.useFakeTimers()
      try {
        const slow = start()
        slow.move(covered)
        await vi.advanceTimersByTimeAsync(199)
        expect(slow.did).toEqual(['截'])
        await vi.advanceTimersByTimeAsync(1)
        expect(slow.did).toEqual(['截', '让开'])
        slow.answer(picture)
        await vi.advanceTimersByTimeAsync(10)
        expect(slow.did).toEqual(['截', '让开'])
      } finally {
        vi.useRealTimers()
      }
    })

    it('does nothing with a picture that comes after the menu closed, the page was left, or the sign-in changed', async () => {
      const closed = start()
      closed.move(covered)
      closed.move(place)
      closed.answer(picture)
      await settled()
      expect(closed.did).toEqual(['截', '收掉'])

      const left = start()
      left.move(covered)
      left.run.leave()
      left.answer(picture)
      await settled()
      expect(left.did).toEqual(['截'])

      // 换了一份登录：之前那一次截到的可能是上一个人的。
      const renewed = start()
      renewed.move(covered)
      renewed.session.api = createApi()
      renewed.answer(picture)
      await settled()
      expect(renewed.showPicture).not.toHaveBeenCalled()
    })

    it('throws the picture away when the session was renewed', async () => {
      const { move, answer, did, run } = start()
      move(covered)
      answer(picture)
      await settled()
      await run.check(vi.fn())
      expect(did).toEqual(['截', '垫上', '让开', '收掉', '让开'])
    })
  })

  it('says why it did not open, never the raw error, and nothing after leaving', async () => {
    const api = createApi()
    api.openWork.mockResolvedValueOnce({ ok: false, error: { customerMessage: '这个作品已经不在了' } } as never)
    const states = vi.fn()
    runWork(() => api, 'page-1', createSlot().slot, states, vi.fn())
    await vi.waitFor(() => expect(states).toHaveBeenLastCalledWith({ status: 'failed', message: '这个作品已经不在了' }))
    api.openWork.mockRejectedValue(new Error('EPERM'))
    runWork(() => api, 'page-1', createSlot().slot, states, vi.fn())
    await vi.waitFor(() => expect(states).toHaveBeenLastCalledWith({ status: 'failed', message: '作品没有打开，请重新打开' }))
    states.mockClear()
    runWork(() => api, 'page-1', createSlot().slot, states, vi.fn()).leave()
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
