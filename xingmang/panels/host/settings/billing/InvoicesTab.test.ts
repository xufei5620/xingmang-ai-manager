import { describe, expect, it } from 'vitest'
import { buildInvoiceOverview } from '../../../fixtures/billing'
import { createInvoiceDraft, toggleOrders } from '../../../pages/settings/invoices/invoice-draft'
import { createProfileDraft } from '../../../pages/settings/invoices/profile-draft'
import { unsavedInvoiceLabel } from './InvoicesTab'

const overview = buildInvoiceOverview()
const request = createInvoiceDraft(overview)
const profile = createProfileDraft(request.email, overview.profiles[0])

describe('unsaved invoice edits', () => {
  it('keeps a changed request protected inside the profile editor and releases it on close', () => {
    const changed = { ...request, email: 'writing' }
    const editor = { kind: 'profile', from: 'request', opened: profile, draft: profile } as const
    expect(unsavedInvoiceLabel({ kind: 'request' }, changed, request)).toBe('开票申请')
    expect(unsavedInvoiceLabel(editor, changed, request)).toBe('开票申请')
    expect(unsavedInvoiceLabel({ ...editor, draft: { ...profile, title: '新抬头' } }, changed, request)).toBe('发票抬头')
    expect(unsavedInvoiceLabel({ ...editor, from: 'profiles' }, changed, request)).toBeNull()
    expect(unsavedInvoiceLabel(null, changed, request)).toBeNull()
  })

  it('checks what will be submitted, ignoring expanded months and the order of the same selection', () => {
    const check = (draft: typeof request) => unsavedInvoiceLabel({ kind: 'request' }, draft, request)
    expect(check({ ...request, openMonth: '2026-12' })).toBeNull()
    const refs = request.selectedRefs.slice(0, 1)
    const changed = toggleOrders(request, refs)
    expect(check(changed)).toBe('开票申请')
    expect(check(toggleOrders(changed, refs))).toBeNull()
    expect(check({ ...request, type: 'special' })).toBe('开票申请')
    expect(check({ ...request, profileId: null })).toBe('开票申请')
    expect(check({ ...request, email: '' })).toBe('开票申请')
  })

  it('protects partial profile fields and unrecognized pasted text, ignoring focus and expanded details', () => {
    const check = (draft: typeof profile) => unsavedInvoiceLabel({ kind: 'profile', from: 'profiles', opened: profile, draft }, null, null)
    expect(check({ ...profile, showDetails: true, taxIdChecked: true })).toBeNull()
    for (const field of ['pasted', 'title', 'taxId', 'address', 'phone', 'bankName', 'bankAccount', 'email']) {
      expect(check({ ...profile, [field]: '写了一半' })).toBe('发票抬头')
    }
    expect(check({ ...profile, kind: 'personal' })).toBe('发票抬头')
    expect(check({ ...profile })).toBeNull()
  })
})
