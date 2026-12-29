import { describe, expect, it } from 'vitest'
import { invoiceDomain } from './invoice'
import { paymentsDomain } from './payments'
import { usageDomain } from './usage'

type Read = (value: unknown) => unknown
const { check, reopen, acknowledge } = paymentsDomain.methods as unknown as Record<string, { input: Read }>
const { listRequests: listUsage, exportRecords } = usageDomain.methods as unknown as Record<string, { input: Read }>
const { listRequests, saveProfile, removeProfile, updateDefaults, submitRequest, withdrawRequest, saveDocument } = invoiceDomain.methods as unknown as Record<string, { input: Read }>

const span = { from: '2026-12-01', to: '2026-12-26' }
const submission = {
  purpose: { kind: 'new' }, clientRequestId: 'a-1', profileId: 'p1', expectedProfileRevision: 1, email: 'demo@example.com',
  type: 'ordinary', orderRefs: ['o-1'], expectedAmountMinor: 1800,
}
const profile = { clientRequestId: 'a-1', kind: 'business', title: '示例工作室', taxId: '91360200MA0000000X', email: 'demo@example.com' }

const accepted: ReadonlyArray<readonly [string, { input: Read }, Record<string, unknown>]> = [
  ['payments.check', check, { tradeNo: 'USR1' }],
  ['payments.reopen', reopen, { tradeNo: 'USR1' }],
  ['payments.reopen', reopen, { tradeNo: 'USR1', confirm: true }],
  ['payments.acknowledge', acknowledge, { tradeNo: 'USR1', stage: 'confirming', statusRevision: 3 }],
  ['payments.acknowledge', acknowledge, { historyReview: '865e799b-b4b9-4d31-924f-e31d13fb912b' }],
  ['usage.listRequests', listUsage, { span, page: 1, pageSize: 20 }],
  ['usage.exportRecords', exportRecords, { span, billing: 'balance' }],
  ['invoice.saveProfile', saveProfile, profile],
  ['invoice.removeProfile', removeProfile, { profileId: 'p1', expectedRevision: 1 }],
  ['invoice.updateDefaults', updateDefaults, { profileId: null, type: 'special' }],
  ['invoice.submitRequest', submitRequest, submission],
  ['invoice.withdrawRequest', withdrawRequest, { clientRequestId: 'a-1', requestId: 'r1', expectedRevision: 1 }],
  ['invoice.saveDocument', saveDocument, { requestId: 'r1' }],
]

describe('billing domain inputs', () => {
  it.each(accepted)('%s passes the expected fields and refuses an extra one', (_name, method, input) => {
    expect(method.input(input)).toEqual(input)
    expect(() => method.input({ ...input, path: '/tmp/anything' })).toThrow()
    for (const value of [null, 'text', [], 1]) expect(() => method.input(value)).toThrow()
  })

  it.each([
    ['a missing order number', check, {}],
    ['an acknowledgement without the observed state', acknowledge, { tradeNo: 'USR1' }],
    ['a malformed history review', acknowledge, { historyReview: 'bad' }],
    ['a mixed history and receipt confirmation', acknowledge, { historyReview: '865e799b-b4b9-4d31-924f-e31d13fb912b', tradeNo: 'USR1', stage: 'review', statusRevision: 1 }],
    ['an unknown payment stage', acknowledge, { tradeNo: 'USR1', stage: 'paid', statusRevision: 2 }],
    ['a negative payment revision', acknowledge, { tradeNo: 'USR1', stage: 'success', statusRevision: -1 }],
    ['implicit price confirmation', reopen, { tradeNo: 'USR1', confirm: 'yes' }],
    ['an order number with a line break', check, { tradeNo: 'USR\n1' }],
    ['an order number that is too long', check, { tradeNo: 'a'.repeat(256) }],
    ['a date that is not a date', listUsage, { span: { from: 'today', to: '2026-12-26' }, page: 1, pageSize: 20 }],
    ['an unknown charge source', listUsage, { span, billing: 'credit', page: 1, pageSize: 20 }],
    ['page zero', listUsage, { span, page: 0, pageSize: 20 }],
    ['an unknown invoice type', submitRequest, { ...submission, type: 'red' }],
    ['a new invoice that points at an old one', submitRequest, { ...submission, purpose: { kind: 'new', requestId: 'r1' } }],
    ['a reissue without the original', submitRequest, { ...submission, purpose: { kind: 'reissue' } }],
    ['an amount that is not whole cents', submitRequest, { ...submission, expectedAmountMinor: 18.5 }],
    ['an operation id with other characters', submitRequest, { ...submission, clientRequestId: '../a' }],
    ['a title with a line break', saveProfile, { ...profile, title: 'a\nb' }],
    ['a revision that never existed', removeProfile, { profileId: 'p1', expectedRevision: 0 }],
  ])('refuses %s', (_name, method, input) => {
    expect(() => method.input(input)).toThrow()
  })

  it('lets the invoice list be read without a position', () => {
    expect(listRequests.input(undefined)).toBeUndefined()
    expect(listRequests.input({ cursor: 'next' })).toEqual({ cursor: 'next' })
    expect(() => listRequests.input({ cursor: 1 })).toThrow()
  })

  it('never writes the result of a method that carries customer details into the log', () => {
    for (const name of ['saveProfile', 'updateDefaults', 'submitRequest', 'sendDocument'] as const) expect(invoiceDomain.methods[name].log).toBe('secret')
  })
})
