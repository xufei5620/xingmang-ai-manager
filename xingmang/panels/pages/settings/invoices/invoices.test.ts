import { describe, expect, it } from 'vitest'
import { buildInvoiceOverview, issuedInvoices, sampleProfiles } from '../../../fixtures/billing'
import { checkInvoiceDraft, createInvoiceDraft, createReplacementDraft, createRepeatDraft, settleInvoiceType, toggleOrders } from './invoice-draft'
import { groupOrdersByMonth, isValidEmail } from './invoice-view'
import { applyPastedText, canSaveProfile, createProfileDraft, findTaxIdProblem, recognizeInvoiceText } from './profile-draft'

const overview = buildInvoiceOverview()
const issued = issuedInvoices[0]

describe('invoice draft', () => {
  it('starts with every available order and can start from just one', () => {
    const draft = createInvoiceDraft(overview)
    expect(draft.selectedRefs).toEqual(draft.orders.map(({ orderRef }) => orderRef))
    expect(draft.orders.every(({ state }) => state === 'available')).toBe(true)
    const [first] = draft.orders
    expect(first && createInvoiceDraft(overview, first.orderRef).selectedRefs).toEqual([first?.orderRef])
  })

  it('refuses to submit below the minimum, without a title, or without an email', () => {
    const draft = createInvoiceDraft(overview)
    expect(checkInvoiceDraft(draft, overview).canSubmit).toBe(true)
    const { totalMinor } = checkInvoiceDraft(draft, overview)
    const strict = { ...overview, minimumMinor: totalMinor + 1 }
    expect(checkInvoiceDraft(draft, strict)).toMatchObject({ shortByMinor: 1, canSubmit: false })
    expect(checkInvoiceDraft({ ...draft, profileId: null }, overview).canSubmit).toBe(false)
    expect(checkInvoiceDraft({ ...draft, email: 'nobody' }, overview).canSubmit).toBe(false)
    expect(checkInvoiceDraft({ ...draft, selectedRefs: [] }, overview).canSubmit).toBe(false)
  })

  it('says beforehand that a changed email is saved to the title', () => {
    const draft = createInvoiceDraft(overview)
    expect(checkInvoiceDraft(draft, overview).updatesProfileEmail).toBe(false)
    expect(checkInvoiceDraft({ ...draft, email: 'new@example.com' }, overview).updatesProfileEmail).toBe(true)
  })

  it('selects and clears a whole month', () => {
    const draft = createInvoiceDraft(overview)
    const refs = draft.selectedRefs.slice(0, 2)
    const cleared = toggleOrders(draft, refs)
    expect(cleared.selectedRefs).not.toEqual(expect.arrayContaining([...refs]))
    expect(new Set(toggleOrders(cleared, refs).selectedRefs)).toEqual(new Set(draft.selectedRefs))
  })

  it('keeps the same orders when replacing an invoice', () => {
    if (!issued) throw new Error('missing sample')
    const draft = createReplacementDraft(overview, issued, 'reissue')
    expect(draft.selectedRefs).toEqual(issued.orderRefs)
    expect(draft.purpose).toEqual({ kind: 'reissue', requestId: issued.id })
    expect(createRepeatDraft(overview, issued).purpose).toEqual({ kind: 'new' })
  })

  it('never swaps the title of an earlier invoice for the default one', () => {
    if (!issued) throw new Error('missing sample')
    const [first] = sampleProfiles
    if (!first) throw new Error('missing sample')
    const other = { ...first, id: 'other', title: '乙公司', taxId: '91360200MA1111111X' }
    const both = { ...overview, profiles: [first, other], defaults: { ...overview.defaults, profileId: first.id } }
    const request = { ...issued, title: '乙公司', taxId: other.taxId }
    expect(createRepeatDraft(both, request).profileId).toBe('other')
    expect(createReplacementDraft(both, request, 'resubmit').profileId).toBe('other')
    // The customer fixed the tax number before submitting again.
    expect(createReplacementDraft(both, { ...request, taxId: '91360200MA2222222X' }, 'resubmit').profileId).toBe('other')
    for (const draft of [createRepeatDraft(both, { ...request, title: '丙公司' }), createReplacementDraft(both, { ...request, title: '丙公司' }, 'reissue')]) {
      expect(draft.profileId).toBeNull()
      expect(checkInvoiceDraft(draft, both).canSubmit).toBe(false)
    }
  })

  it('never gives a special invoice to a personal title', () => {
    const personal = sampleProfiles.find(({ kind }) => kind === 'personal') ?? null
    expect(settleInvoiceType('special', personal, overview)).toBe('ordinary')
    expect(settleInvoiceType('special', null, overview)).toBe('ordinary')
  })
})

describe('invoice title', () => {
  it('recognizes a pasted block and leaves the rest alone', () => {
    const draft = { ...createProfileDraft('demo@example.com'), address: '原来的地址' }
    const next = applyPastedText(draft, '名称：青禾陶艺工作室\n税号：91360200MA0000000X\n开户行：示例银行  账号：6222 0000 0000 0000')
    expect(next).toMatchObject({ title: '青禾陶艺工作室', taxId: '91360200MA0000000X', address: '原来的地址', bankAccount: '6222000000000000' })
    expect(canSaveProfile(next)).toBe(true)
  })

  it.each([
    ['银行账号：622200000000000000\n税号：91360200MA0000000X', '91360200MA0000000X'],
    ['开户行及账号：示例银行 622200000000000\n纳税人识别号：9136 0200 MA00 0000 0X 地址：示例路', '91360200MA0000000X'],
    ['统一社会信用代码（税号） 91360200MA0000000X', '91360200MA0000000X'],
    ['青禾陶艺工作室\n91360200MA0000000X', '91360200MA0000000X'],
    ['银行账号：622200000000000000', ''],
    ['622200000000000000', ''],
  ])('takes the tax number and not the bank account from %j', (text, taxId) => {
    expect(applyPastedText(createProfileDraft('demo@example.com'), text).taxId).toBe(taxId)
  })

  it('splits a line that has nothing between its details', () => {
    expect(recognizeInvoiceText('名称：示例科技有限公司税号：91360200MA0000000X地址：示例市示例路1号电话：0790-6666666开户行：工商银行账号：6222000011112222')).toEqual({
      title: '示例科技有限公司', taxId: '91360200MA0000000X', address: '示例市示例路1号', phone: '0790-6666666', bankName: '工商银行', bankAccount: '6222000011112222',
    })
  })

  it('keeps the phone out of the address when a bank follows on the same line', () => {
    expect(recognizeInvoiceText('名称：示例科技有限公司 税号：91360200MA0000000X 地址、电话：示例市示例路1号 0790-6666666 开户行及账号：工商银行 6222000011112222')).toMatchObject({
      address: '示例市示例路1号', phone: '0790-6666666', bankName: '工商银行', bankAccount: '6222000011112222',
    })
  })

  it('splits details that were pasted as one line', () => {
    const draft = applyPastedText(createProfileDraft('demo@example.com'), '名称：示例工作室 税号：91360200MA0000000X 地址：示例路 1 号 电话：0798-1234567 开户行：示例银行 账号：622200000000000000')
    expect(draft).toMatchObject({ title: '示例工作室', taxId: '91360200MA0000000X', address: '示例路 1 号', phone: '0798-1234567', bankName: '示例银行', bankAccount: '622200000000000000' })
  })

  it('never offers to submit more orders than the service takes at once', () => {
    const [sample] = overview.orders.filter(({ state }) => state === 'available')
    if (!sample) throw new Error('missing sample')
    const orders = Array.from({ length: 101 }, (_, index) => ({ ...sample, orderRef: `many-${index}` }))
    const many = { ...overview, orders }
    const draft = createInvoiceDraft(many)
    expect(draft.selectedRefs).toHaveLength(100)
    expect(checkInvoiceDraft(draft, many)).toMatchObject({ canSubmit: true, tooManyOrders: false })
    const all = { ...draft, selectedRefs: orders.map(({ orderRef }) => orderRef) }
    expect(checkInvoiceDraft(all, many)).toMatchObject({ canSubmit: false, tooManyOrders: true })
    const request = issued
    if (!request) throw new Error('missing sample')
    const lastRef = draft.orders.at(-1)?.orderRef ?? ''
    expect(createRepeatDraft(many, { ...request, orderRefs: [lastRef] }).selectedRefs).toEqual([lastRef])
  })

  it('asks for an email only when there is none to use', () => {
    const [first] = sampleProfiles
    if (!first) throw new Error('missing sample')
    expect(createProfileDraft('demo@example.com').asksEmail).toBe(false)
    const draft = { ...createProfileDraft('', { ...first, email: '' }) }
    expect(draft.asksEmail).toBe(true)
    expect(canSaveProfile(draft)).toBe(false)
    expect(canSaveProfile({ ...draft, email: 'demo@example.com' })).toBe(true)
  })

  it('checks the tax number and required details', () => {
    expect(findTaxIdProblem('91360200MA0000000X')).toBeNull()
    expect(findTaxIdProblem('9136')).toContain('当前 4 位')
    expect(findTaxIdProblem('9136-')).toContain('仅含')
    const business = createProfileDraft('', sampleProfiles[0])
    expect(canSaveProfile(business)).toBe(true)
    expect(canSaveProfile({ ...business, requiredFields: ['phone'] })).toBe(false)
    expect(canSaveProfile({ ...business, taxId: '' })).toBe(false)
    expect(canSaveProfile({ ...business, kind: 'personal', taxId: '' })).toBe(true)
    expect(isValidEmail('a@b.c')).toBe(true)
  })

  it('groups orders by month, newest first, with the year only when it differs', () => {
    const months = groupOrdersByMonth(overview.orders, '2027-01-03')
    expect(months.map(({ key }) => key)).toEqual([...months.map(({ key }) => key)].sort().reverse())
    expect(months[0]?.label).toBe('2026 年 12 月')
  })
})
