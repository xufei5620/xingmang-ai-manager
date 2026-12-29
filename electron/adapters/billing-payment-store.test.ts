import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import fc from 'fast-check'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createBillingPaymentStore, maximumStoredPayments, type StoredPayment } from './billing-payment-store'

const owner = { siteId: 'xm', userId: 3 } as const
const payment: StoredPayment = {
  tradeNo: 'order-1', kind: 'topup', methodType: 'alipay', methodName: '支付宝', payable: null, topupAmount: 10,
  creditedUsd: 10, planId: null, planTitle: null, createdAt: '2026-12-26T10:00:00.000Z', expiresAt: null, acknowledged: false,
}
const receipt = { ...payment, receipt: 'success' } as const
const missingMethod = { ...receipt, methodName: undefined }

function saved(...payments: unknown[]): string {
  return JSON.stringify({ version: 1, payments })
}

function longOrders(size: number, item: (index: number) => StoredPayment) {
  const orders = Array.from({ length: maximumStoredPayments }, (_, i) => ({
    ...item(i), tradeNo: '单'.repeat(183) + i, methodName: '付'.repeat(80), planTitle: '包'.repeat(200),
  }))
  const extra = size - Buffer.byteLength(saved(...orders) + '\n')
  orders[0].tradeNo += '单'.repeat(Math.floor(extra / 3)) + 'x'.repeat(extra % 3)
  return orders
}

describe('billing payment history recovery', () => {
  let directory: string
  let file: string
  beforeEach(() => {
    directory = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'xingmang-payment-store-'))
    file = path.join(directory, 'xm-3.json')
  })
  afterEach(() => { fs.rmSync(directory, { recursive: true, force: true }) })

  it.each([
    ['truncated JSON', saved(receipt).slice(0, -1)],
    ['an unknown version', JSON.stringify({ version: 2, payments: [receipt] })],
    ['a malformed envelope', JSON.stringify({ version: 1, payments: receipt })],
    ['an unexpected empty list', saved()],
    ['a missing payment method', saved(missingMethod)],
    ['a damaged receipt beside a valid order', saved(missingMethod, { ...payment, tradeNo: 'order-2' })],
    ['an oversized file', saved(receipt).padEnd(32 * 1024 + 1)],
  ])('keeps %s intact and retries the same account after repair', async (_reason, original) => {
    const store = createBillingPaymentStore(directory)
    fs.writeFileSync(file, original)
    await expect(store.read(owner)).rejects.toThrow(/付款确认记录.*重试/)
    expect(fs.readFileSync(file, 'utf8')).toBe(original)
    fs.writeFileSync(file, saved(receipt))
    expect(await store.read(owner)).toEqual([receipt])
  })

  it('does not replace or clear a file that has become unreadable', async () => {
    const store = createBillingPaymentStore(directory)
    const original = saved(receipt).slice(0, -1)
    fs.writeFileSync(file, original)
    await expect(store.write(owner, [payment])).rejects.toThrow(/重试/)
    await expect(store.write(owner, [])).rejects.toThrow(/重试/)
    expect(fs.readFileSync(file, 'utf8')).toBe(original)
  })

  it('salvages known orders, keeps the original bytes and never confirms another account or a later incident', async () => {
    const store = createBillingPaymentStore(directory)
    const damaged = saved(missingMethod, receipt)
    const review = vi.fn()
    fs.writeFileSync(file, damaged)
    expect(await store.read(owner, review)).toEqual([receipt])
    expect(review).toHaveBeenCalledWith(expect.any(String), 'entry')
    const id = review.mock.calls[0][0]
    await store.write(owner, [])
    const restarted = createBillingPaymentStore(directory)
    expect(await restarted.read(owner, review)).toEqual([])
    expect(review).toHaveBeenLastCalledWith(id, undefined)
    await expect(restarted.confirmHistory({ ...owner, siteId: 'api' }, id)).rejects.toThrow()
    await restarted.confirmHistory(owner, id)
    const second = JSON.stringify({ version: 2, payments: [payment] })
    fs.writeFileSync(file, second)
    expect(await restarted.read(owner, review)).toEqual([payment])
    expect(review).toHaveBeenLastCalledWith(expect.any(String), 'version')
    await expect(restarted.confirmHistory(owner, id)).rejects.toThrow()
    await restarted.confirmHistory(owner, review.mock.lastCall![0])
    expect(await restarted.read(owner)).toEqual([payment])
    expect(fs.readdirSync(directory).filter(name => name !== path.basename(file))
      .map(name => fs.readFileSync(path.join(directory, name), 'utf8')).sort()).toEqual([damaged, second].sort())
  })

  it('never treats an unsafe file or a refused rename as recoverable', async () => {
    const store = createBillingPaymentStore(directory)
    const review = vi.fn()
    fs.mkdirSync(file)
    await expect(store.read(owner, review)).rejects.toThrow(/重试/)
    fs.rmdirSync(file)
    fs.writeFileSync(file, 'private-content')
    const rename = vi.spyOn(fs.promises, 'rename').mockRejectedValueOnce(new Error('private-path'))
    try {
      await expect(store.read(owner, review)).rejects.toThrow(/重试/)
      expect(rename).toHaveBeenCalled()
      expect(review).not.toHaveBeenCalled()
      expect(fs.readFileSync(file, 'utf8')).toBe('private-content')
    } finally {
      rename.mockRestore()
    }
    expect(await store.read(owner, review)).toEqual([])
    expect(review).toHaveBeenCalledWith(expect.any(String), 'content')
  })

  it('finishes an interrupted recovery before any read can treat a missing file as empty', async () => {
    const original = saved(receipt, null)
    fs.writeFileSync(file, original)
    const store = createBillingPaymentStore(directory)
    const review = vi.fn()
    const move = fs.promises.rename
    const rename = vi.spyOn(fs.promises, 'rename').mockImplementationOnce(move).mockRejectedValueOnce(new Error('no space'))
    try {
      await expect(store.read(owner, review)).rejects.toThrow(/重试/)
      expect(review).not.toHaveBeenCalled()
      await expect(store.write(owner, [payment])).rejects.toThrow()
    } finally {
      rename.mockRestore()
    }
    expect(await createBillingPaymentStore(directory).read(owner, review)).toEqual([receipt])
    expect(review).toHaveBeenCalledTimes(1)
    expect(fs.readdirSync(directory).some(name => fs.readFileSync(path.join(directory, name), 'utf8') === original)).toBe(true)
  })

  it('recovers only complete records before a truncated final order, even with braces in quoted text', async () => {
    const known = { ...receipt, methodName: '支付 }, " \\ {' }
    const partial = saved(known, payment).slice(0, -12)
    fs.writeFileSync(file, partial)
    const review = vi.fn()
    expect(await createBillingPaymentStore(directory).read(owner, review)).toEqual([known])
    expect(review).toHaveBeenCalledWith(expect.any(String), 'content')
  })

  it('keeps a complete receipt before a broken order full of quoted braces and nested objects', async () => {
    const fake = { ...receipt, tradeNo: 'not-an-order' }
    const partial = saved(receipt, {
      methodName: '支付 " \\ },{' + '}'.repeat(70), nested: [fake], unfinished: '末笔',
    })
    const original = Buffer.from(partial).subarray(0, -5) // 截在末笔中文名的多字节字符里。
    fs.writeFileSync(file, original)
    const review = vi.fn()
    expect(await createBillingPaymentStore(directory).read(owner, review)).toEqual([receipt])
    expect(review).toHaveBeenCalledWith(expect.any(String), 'content')
  })

  it('stops at the first broken separator without taking a nested receipt from the tail', async () => {
    const prefix = saved(null, receipt).slice(0, -2)
    const fake = { ...receipt, tradeNo: 'not-an-order' }
    fs.writeFileSync(file, prefix + 'oops' + saved(fake))
    const review = vi.fn()
    expect(await createBillingPaymentStore(directory).read(owner, review)).toEqual([receipt])
    expect(review).toHaveBeenCalledWith(expect.any(String), 'content')
  })

  it('keeps unread receipts and unacknowledged orders ahead of more recent dismissed orders', async () => {
    const quote = { ...payment, tradeNo: 'price', confirmation: { quoted: null } }
    const dismissed = Array.from({ length: maximumStoredPayments }, (_, i) => ({
      ...payment, tradeNo: 'dismissed-' + i, acknowledged: true,
    }))
    const original = saved(receipt, quote, ...dismissed, missingMethod)
    fs.writeFileSync(file, original)
    const review = vi.fn()
    const expected = [receipt, quote, ...dismissed.slice(2)]
    expect(await createBillingPaymentStore(directory).read(owner, review)).toEqual(expected)
    expect(review).toHaveBeenCalledWith(expect.any(String), 'entry')
    const restarted = createBillingPaymentStore(directory)
    await restarted.confirmHistory(owner, review.mock.calls[0][0])
    expect(await restarted.read(owner)).toEqual(expected)
    await restarted.write(owner, [receipt, ...dismissed])
    expect(await restarted.read(owner)).toEqual([receipt, ...dismissed.slice(1)])
  })

  it('protects earlier unread receipts even if no newer order has been dismissed', async () => {
    const pending = Array.from({ length: maximumStoredPayments }, (_, i) => ({ ...payment, tradeNo: 'pending-' + i }))
    fs.writeFileSync(file, saved(receipt, ...pending))
    const review = vi.fn()
    expect(await createBillingPaymentStore(directory).read(owner, review)).toEqual([receipt, ...pending.slice(1)])
    expect(review).toHaveBeenCalledWith(expect.any(String), 'entry')
  })

  it.each([32_713, 32_714, 32_728, 32_768])('recovers a truncated %i-byte history and keeps all unread receipts through review', async size => {
    const orders = longOrders(size, () => receipt)
    const store = createBillingPaymentStore(directory)
    await store.write(owner, orders)
    expect(fs.statSync(file).size).toBe(size)
    const original = fs.readFileSync(file).subarray(0, -3)
    fs.writeFileSync(file, original)
    const review = vi.fn()
    expect(await store.read(owner, review)).toEqual(orders)
    expect(review).toHaveBeenCalledWith(expect.any(String), 'content')
    const id = review.mock.calls[0][0]
    expect(fs.statSync(file).size).toBeLessThanOrEqual(32 * 1024)
    const restarted = createBillingPaymentStore(directory)
    expect(await restarted.read(owner, review)).toEqual(orders)
    expect(review).toHaveBeenLastCalledWith(id, undefined)
    await restarted.confirmHistory(owner, id)
    expect(await createBillingPaymentStore(directory).read(owner)).toEqual(orders)
    expect(fs.existsSync(file + '.recovering')).toBe(false)
    const copies = fs.readdirSync(directory).filter(name => name.startsWith('xm-3.json.damaged-'))
    expect(copies).toHaveLength(1)
    expect(fs.readFileSync(path.join(directory, copies[0]))).toEqual(original)
  })

  it('resumes an interrupted full-size recovery and makes space for review before returning any orders', async () => {
    const orders = longOrders(32_768, i => i === 0 ? receipt : i === 1 ? payment : { ...receipt, acknowledged: true })
    await createBillingPaymentStore(directory).write(owner, orders)
    fs.truncateSync(file, 32_765)
    fs.renameSync(file, file + '.recovering')
    const review = vi.fn()
    const kept = await createBillingPaymentStore(directory).read(owner, review)
    expect(kept).toEqual([orders[0], orders[1], ...orders.slice(3)])
    expect(fs.statSync(file).size).toBeLessThanOrEqual(32 * 1024)
    const restarted = createBillingPaymentStore(directory)
    expect(await restarted.read(owner)).toEqual(kept)
    await restarted.confirmHistory(owner, review.mock.calls[0][0])
    expect(await restarted.read(owner)).toEqual(kept)
  })

  it('waits for a failed final rename and will not replace an earlier recovery file', async () => {
    const pending = file + '.recovering'
    fs.writeFileSync(pending, 'earlier')
    fs.writeFileSync(file, 'newer')
    const store = createBillingPaymentStore(directory)
    const review = vi.fn()
    await expect(store.read(owner, review)).rejects.toThrow(/重试/)
    expect(fs.readFileSync(file, 'utf8')).toBe('newer')
    expect(fs.readFileSync(pending, 'utf8')).toBe('earlier')
    fs.renameSync(pending, file + '.previous')
    const move = fs.promises.rename
    const rename = vi.spyOn(fs.promises, 'rename').mockImplementationOnce(move).mockImplementationOnce(move)
      .mockRejectedValueOnce(new Error('busy'))
    try {
      await expect(store.read(owner, review)).rejects.toThrow(/重试/)
      expect(review).not.toHaveBeenCalled()
      expect(fs.readFileSync(pending, 'utf8')).toBe('newer')
    } finally {
      rename.mockRestore()
    }
    expect(await createBillingPaymentStore(directory).read(owner, review)).toEqual([])
    expect(review).toHaveBeenCalledTimes(1)
    expect(fs.readFileSync(file + '.previous', 'utf8')).toBe('earlier')
  })

  it('never replaces the previous history with a file too large to read', async () => {
    const store = createBillingPaymentStore(directory)
    const original = saved(receipt)
    fs.writeFileSync(file, original)
    const large = Array.from({ length: maximumStoredPayments }, (_, i) => ({
      ...payment, tradeNo: '单'.repeat(250) + i, methodName: '付'.repeat(80), planTitle: '包'.repeat(200),
    }))
    await expect(store.write(owner, large)).rejects.toThrow(/上限/)
    expect(fs.readFileSync(file, 'utf8')).toBe(original)
    fs.writeFileSync(file, original.slice(0, -1))
    const review = vi.fn()
    expect(await store.read(owner, review)).toEqual([receipt])
    await expect(store.write(owner, large)).rejects.toThrow(/上限/)
    expect(await store.read(owner)).toEqual([receipt])
  })

  it('rejects invalid UTF-8 even inside an otherwise valid order number', async () => {
    const original = Buffer.from(saved(receipt))
    original[original.indexOf('order-1')] = 0xff
    fs.writeFileSync(file, original)
    await expect(createBillingPaymentStore(directory).read(owner)).rejects.toThrow(/重试/)
    expect(fs.readFileSync(file)).toEqual(original)
  })

  it('distinguishes a missing file from an inaccessible account directory', async () => {
    const root = path.join(directory, 'payments')
    const store = createBillingPaymentStore(root)
    expect(await store.read(owner)).toEqual([])
    fs.writeFileSync(root, 'not a directory')
    await expect(store.read(owner)).rejects.toThrow(/重试/)
  })

  it('accepts legacy records and keeps the existing storage limit', async () => {
    const store = createBillingPaymentStore(directory)
    const { acknowledged: _acknowledged, ...earlier } = payment
    fs.writeFileSync(file, saved(earlier))
    expect(await store.read(owner)).toEqual([payment])
    const orders = Array.from({ length: maximumStoredPayments + 1 }, (_, i) => ({ ...payment, tradeNo: String(i) }))
    await store.write(owner, orders)
    expect(await store.read(owner)).toEqual(orders.slice(1))
  })

  it('never reads a truncated receipt as empty history with random inputs', async () => {
    const store = createBillingPaymentStore(directory)
    const bytes = Buffer.from(saved(receipt))
    await fc.assert(fc.asyncProperty(fc.integer({ min: 0, max: bytes.length - 1 }), async length => {
      const prefix = bytes.subarray(0, length)
      fs.writeFileSync(file, prefix)
      await expect(store.read(owner)).rejects.toThrow(/重试/)
      expect(fs.readFileSync(file)).toEqual(prefix)
    }), { numRuns: 20 })
  })
})
