import { describe, expect, it, vi } from 'vitest'
import type { WorksDomainEvent } from '../../../core/works-contract'
import { runWork, tellOnce, watchWorkView, type WorkSlot } from './HostWork'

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
    const leave = runWork(() => api, 'page-1', slot, states)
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
    const leave = runWork(() => api, 'page-1', slot, vi.fn())
    api = after
    move({ ...place, visible: false })
    leave()
    expect(before.placeWork).not.toHaveBeenCalled()
    expect(before.closeWork).not.toHaveBeenCalled()
    expect(after.placeWork).toHaveBeenCalledOnce()
    expect(after.closeWork).toHaveBeenCalledOnce()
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
    runWork(() => api, 'page-1', createSlot().slot, states)()
    await Promise.resolve()
    await Promise.resolve()
    expect(states.mock.calls).toEqual([[{ status: 'opening' }]])
  })

  it('listens only to its own work', () => {
    let listener: (event: WorksDomainEvent) => void = () => undefined
    const unsubscribe = vi.fn()
    const states = vi.fn()
    const stop = watchWorkView({ subscribe: (next) => { listener = next; return unsubscribe } }, 'page-1', states)
    listener({ type: 'changed', sessionRevision: 1 })
    listener({ type: 'view', workId: 'page-2', state: 'open', sessionRevision: 1 })
    expect(states).not.toHaveBeenCalled()
    listener({ type: 'view', workId: 'page-1', state: 'open', sessionRevision: 1 })
    listener({ type: 'view', workId: 'page-1', state: 'failed', message: '没有打开', sessionRevision: 1 })
    expect(states.mock.calls).toEqual([[{ status: 'open' }], [{ status: 'failed', message: '没有打开' }]])
    stop()
    listener({ type: 'view', workId: 'page-1', state: 'open', sessionRevision: 1 })
    expect(states).toHaveBeenCalledTimes(2)
    expect(unsubscribe).toHaveBeenCalledOnce()
  })

  it('says where the content is kept once for each work', () => {
    const tell = vi.fn()
    for (const id of ['page-1', 'page-1', 'page-2', 'page-1']) tellOnce(id, () => tell(id))
    expect(tell.mock.calls).toEqual([['page-1'], ['page-2']])
  })
})
