import { afterEach, describe, expect, it, vi } from 'vitest'
import { attachRendererDelivery, deliverToMainRenderer, detachRendererDelivery, requestUiPage, type RendererDelivery } from './renderer-delivery-bridge'

const attached: RendererDelivery[] = []
afterEach(() => {
  for (const sink of attached.splice(0)) detachRendererDelivery(sink)
})

function attach(sink: RendererDelivery) {
  attached.push(sink)
  attachRendererDelivery(sink)
}

describe('renderer delivery bridge', () => {
  it('reports a stale click and a change during restore without opening either page', () => {
    const held: (() => void)[] = []
    const hold = (_key: string, send: () => void) => { held.push(send) }
    const open = vi.fn()
    const mismatch = vi.fn()
    attached.push(hold)
    attachRendererDelivery(hold, open, mismatch)
    let current = false
    requestUiPage('mail', () => current)
    current = true
    held.shift()?.()
    expect(mismatch).toHaveBeenCalledExactlyOnceWith()
    requestUiPage('automations', () => current)
    current = false
    held.shift()?.()
    expect(mismatch).toHaveBeenCalledTimes(2)
    expect(open).not.toHaveBeenCalled()
  })

  it('drops a notification held for an old window after replacement', () => {
    const held: (() => void)[] = []
    const hold = (_key: string, send: () => void) => { held.push(send) }
    const previous = vi.fn()
    const next = vi.fn()
    attached.push(hold)
    attachRendererDelivery(hold, previous)
    requestUiPage('mail')
    expect(held).toHaveLength(1)
    attachRendererDelivery(hold, next)
    held[0]()
    expect(previous).not.toHaveBeenCalled()
    expect(next).not.toHaveBeenCalled()
  })

  it('sends straight away when nothing is attached', () => {
    const send = vi.fn()
    deliverToMainRenderer('onNavigate', send)
    expect(send).toHaveBeenCalledOnce()
  })

  it('hands deliveries to the attached sink instead', () => {
    const sink = vi.fn()
    attach(sink)
    const send = vi.fn()
    deliverToMainRenderer('onNavigate', send)
    expect(send).not.toHaveBeenCalled()
    expect(sink).toHaveBeenCalledWith('onNavigate', send)
  })

  it('lets only the current sink detach itself', () => {
    const previous = vi.fn()
    const current = vi.fn()
    attach(previous)
    attach(current)
    detachRendererDelivery(previous)
    deliverToMainRenderer('onNavigate', vi.fn())
    expect(current).toHaveBeenCalledOnce()
    expect(previous).not.toHaveBeenCalled()
  })
})
