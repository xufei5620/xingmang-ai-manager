import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import fc from 'fast-check'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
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

  it('never replaces the previous history with a file too large to read', async () => {
    const store = createBillingPaymentStore(directory)
    const original = saved(receipt)
    fs.writeFileSync(file, original)
    const large = Array.from({ length: maximumStoredPayments }, (_, i) => ({
      ...payment, tradeNo: '单'.repeat(250) + i, methodName: '付'.repeat(80), planTitle: '包'.repeat(200),
    }))
    await expect(store.write(owner, large)).rejects.toThrow(/上限/)
    expect(fs.readFileSync(file, 'utf8')).toBe(original)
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
