import { afterEach, describe, expect, it, vi } from 'vitest'
import { edgesCrossedByStroke, type Point } from './cut-gesture'
import { trackCutStroke } from './cut-stroke'

function fixture() {
  const listeners = new Map<string, (event: unknown) => void>()
  const frames = new Map<number, () => void>()
  let frameId = 0, current = true
  const draw = vi.fn(), finish = vi.fn<(stroke: readonly Point[]) => void>(), ended = vi.fn()
  vi.stubGlobal('window', {
    addEventListener: (name: string, listener: (event: unknown) => void) => listeners.set(name, listener),
    removeEventListener: (name: string, listener: (event: unknown) => void) => {
      if (listeners.get(name) === listener) listeners.delete(name)
    },
    requestAnimationFrame: (callback: () => void) => { frames.set(++frameId, callback); return frameId },
    cancelAnimationFrame: (id: number) => frames.delete(id),
  })
  const point = (x: number, y: number, pointerId = 7) => ({ clientX: x, clientY: y, pointerId })
  const cancel = trackCutStroke(point(0, 0), {
    current: () => current,
    toFlow: ({ x, y }) => ({ x: x / 2, y: y / 2 }),
    draw, finish, ended,
  })
  function send(name: string, x = 0, y = 0, id = 7) { listeners.get(name)?.(point(x, y, id)) }
  function paint() { for (const [id, callback] of frames) { frames.delete(id); callback() } }
  return { draw, finish, ended, frames, listeners, cancel, send, paint, expire: () => { current = false } }
}

afterEach(() => vi.unstubAllGlobals())

describe('pointer-owned cut stroke', () => {
  it('draws at most once per frame and hits edges using every turn and the release point', () => {
    const f = fixture()
    f.send('pointermove', 4, 8); f.send('pointermove', 8, 0)
    expect(f.draw).not.toHaveBeenCalled()
    expect(f.frames.size).toBe(1)
    f.paint()
    expect(f.draw).toHaveBeenCalledExactlyOnceWith('M0 0 L2 4 L4 0')
    f.send('pointermove', 12, 0); f.send('pointerup', 16, 8)
    expect(f.finish).toHaveBeenCalledOnce()
    const stroke = f.finish.mock.calls[0][0]
    expect(stroke).toEqual([{ x: 0, y: 0 }, { x: 2, y: 4 }, { x: 4, y: 0 }, { x: 6, y: 0 }, { x: 8, y: 4 }])
    expect(edgesCrossedByStroke(stroke, [0, 6].map((x) => ({
      id: String(x), source: 'a', target: 'b', sourcePoint: { x, y: 2 }, targetPoint: { x: x + 2, y: 2 },
    })))).toEqual(['0', '6'])
    expect(f.frames.size).toBe(0)
    expect(f.listeners.size).toBe(0)
    expect(f.ended).toHaveBeenCalledOnce()
  })

  it('ignores movement, cancellation and release from other pointers', () => {
    const f = fixture()
    for (const type of ['pointermove', 'pointerup', 'pointercancel', 'lostpointercapture']) f.send(type, 5, 4, 42)
    expect(f.frames.size).toBe(0)
    expect(f.ended).not.toHaveBeenCalled()
    f.send('pointerup', 4, 2)
    expect(f.finish).toHaveBeenCalledExactlyOnceWith([{ x: 0, y: 0 }, { x: 2, y: 1 }])
  })

  it('appends only new points between frames and retains coalesced samples', () => {
    const f = fixture()
    f.send('pointermove', 2, 2); f.paint()
    f.listeners.get('pointermove')!({
      pointerId: 7, clientX: 6, clientY: 4,
      getCoalescedEvents: () => [{ clientX: 4, clientY: 0 }, { clientX: 6, clientY: 4 }],
    })
    f.paint()
    expect(f.draw.mock.calls).toEqual([['M0 0 L1 1'], ['M0 0 L1 1 L2 0 L3 2']])
    f.send('pointerup', 6, 4)
    expect(f.finish.mock.calls[0][0]).toHaveLength(4)
  })

  it('invalidates an already scheduled preview when the project changes before paint', () => {
    const f = fixture()
    f.send('pointermove', 2, 2); f.expire(); f.paint()
    expect(f.draw).not.toHaveBeenCalled()
    expect(f.finish).not.toHaveBeenCalled()
    expect(f.listeners.size).toBe(0)
    expect(f.ended).toHaveBeenCalledOnce()
  })

  it.each(['pointercancel', 'blur', 'lostpointercapture', 'cleanup', 'project switch'])('discards a pending frame and leaves no listeners on %s', (reason) => {
    const f = fixture()
    f.send('pointermove', 4, 4); f.paint()
    f.send('pointermove', 6, 8)
    if (reason === 'cleanup') f.cancel()
    else if (reason === 'project switch') { f.expire(); f.send('pointerup', 8, 8) }
    else f.send(reason)
    expect(f.frames.size).toBe(0)
    expect(f.listeners.size).toBe(0)
    f.send('pointermove', 10, 12); f.send('pointerup', 10, 12); f.paint(); f.cancel()
    expect(f.draw).toHaveBeenCalledOnce()
    expect(f.finish).not.toHaveBeenCalled()
    expect(f.ended).toHaveBeenCalledOnce()
  })

  it('does not turn a stationary Ctrl-click into a zero-length cut', () => {
    const f = fixture()
    f.send('pointerup', 0, 0)
    expect(f.finish).not.toHaveBeenCalled()
    expect(f.ended).toHaveBeenCalledOnce()
  })
})
