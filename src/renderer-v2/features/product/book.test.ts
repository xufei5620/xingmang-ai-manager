import { describe, expect, it, vi } from 'vitest'
import type { AiChatHistoryWrite } from '../../../../electron/ipc-contract'
import { parseProductBook } from '../../../../electron/product-project'
import { createProduct } from './model'
import { productWriter } from './useProductBook'

function snapshot(name: string) {
  const item = { ...createProduct(), name }
  return { version: 1 as const, items: [item], current: item.id }
}
const session = { scope: 'xm-account:7', revision: 4 }
describe('product file writer', () => {
  it('serializes writes, waits for the latest edit and stores no session in the index', async () => {
    let finish!: () => void
    const first = new Promise<void>(resolve => { finish = resolve })
    const writeHistory = vi.fn(async (_input: AiChatHistoryWrite) => {}).mockReturnValueOnce(first)
    const writer = productWriter({ writeHistory }, session, vi.fn())
    const saving = writer.save(snapshot('first'))
    void writer.save(snapshot('middle'))
    const last = snapshot('last')
    void writer.save(last)
    expect(writeHistory).toHaveBeenCalledTimes(1)
    finish()
    expect(await saving).toBe(true)
    expect(writeHistory).toHaveBeenCalledTimes(2)
    const input = writeHistory.mock.calls[1][0]
    expect(input.scope).toBe('product:v1:xm-account:7')
    expect(input.productSession).toEqual(session)
    expect(parseProductBook(input.index)).toEqual(last)
    expect(input.index).not.toContain(session.scope)
    expect(input.put).toEqual([])
  })
  it('includes a last change queued while the previous save settles', async () => {
    const writeHistory = vi.fn(async (_input: AiChatHistoryWrite) => {})
    const latest = snapshot('updated')
    let queued = false
    const writer = productWriter({ writeHistory }, session, state => {
      if (state === 'saved' && !queued) {
        queued = true
        queueMicrotask(() => { void writer.save(latest) })
      }
    })
    expect(await writer.save(snapshot('initial'))).toBe(true)
    expect(writeHistory).toHaveBeenCalledTimes(2)
    expect(parseProductBook(writeHistory.mock.calls[1][0].index)).toEqual(latest)
  })
  it('does not claim success on disk failure or send further saves after revocation', async () => {
    const writeHistory = vi.fn(async () => {}).mockRejectedValueOnce(new Error('full'))
    const writer = productWriter({ writeHistory }, session, vi.fn())
    expect(await writer.save(snapshot('lost'))).toBe(false)
    expect(await writer.flush()).toBe(true)
    expect(await writer.save(snapshot('file:///bad'))).toBe(false)
    writer.revoke()
    expect(await writer.save(snapshot('after'))).toBe(false)
    expect(writeHistory).toHaveBeenCalledTimes(2)
  })
})
