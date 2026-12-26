import type { InvoiceProfile, InvoiceRequest, InvoiceRequestStatus } from '../../../core/invoice-contract'
import { buildInvoiceOverview, buildTodayInvoice, issuedInvoices, sampleOrders, sampleProfiles } from '../../fixtures/billing'
import { createInvoiceDraft, createReplacementDraft } from '../../pages/settings/invoices/invoice-draft'
import { applyPastedText, createProfileDraft } from '../../pages/settings/invoices/profile-draft'
import { definePreviewPage } from '../preview-page'
import { monday } from '../sample-scenes'
import { BillingPreview, type BillingLook, type InvoiceStep, sampleEmail } from './orders'

const newestInvoice = issuedInvoices[0]
const [, , wechatOrder] = sampleOrders
const ordinaryOnly = { capabilities: { ...buildInvoiceOverview().capabilities, types: ['ordinary'] as const } }
const completeProfile: InvoiceProfile = { id: 'studio', kind: 'business', title: '青禾陶艺工作室（示例）', taxId: '91360200MA0000000X', email: 'alex@example.com', address: '江西省景德镇市示例路 8 号', phone: '0798-1234567', bankName: '示例银行景德镇支行', bankAccount: '6222000000000000', revision: 2 }
const pastedText = '名称：青禾陶艺工作室（示例）\n税号：91360200MA0000000X\n地址、电话：江西省景德镇市示例路 8 号 0798-1234567\n开户行及账号：示例银行景德镇支行 6222 0000 0000 0000'
const requestStep: InvoiceStep = { kind: 'request' }
const newProfileStep: InvoiceStep = { kind: 'profile', from: 'profiles', draft: createProfileDraft(sampleEmail) }

function redInvoices(): ReadonlyArray<InvoiceRequest> {
  if (!newestInvoice) return issuedInvoices
  const replacement: InvoiceRequest = { ...newestInvoice, id: 'replacement', createdAt: new Date(new Date(newestInvoice.createdAt).getTime() + 3 * 864e5).toISOString(), invoiceNumber: '26362026100800004790' }
  return [replacement, { ...newestInvoice, status: 'credit-noted' }, ...issuedInvoices.slice(1)]
}

/** 只剩一笔能开、不到最低金额。 */
function nearlyAllInvoiced(): ReadonlyArray<InvoiceRequest> {
  const available = buildInvoiceOverview().orders.filter(({ state }) => state === 'available')
  const spare = available.filter((_, index) => index !== 1).map(({ orderRef }) => orderRef)
  return issuedInvoices.map((invoice, index) => index === issuedInvoices.length - 1 ? { ...invoice, orderRefs: [...invoice.orderRefs, ...spare] } : invoice)
}

function light(data: BillingLook) {
  return { scene: monday, data }
}

function night(data: BillingLook) {
  return { theme: 'dark', scene: { ...monday, time: 'night' }, data } as const
}

function today(status: InvoiceRequestStatus, change: Partial<InvoiceRequest> = {}) {
  const request = buildTodayInvoice(buildInvoiceOverview(), { status, ...change })
  return light({ requests: [request, ...issuedInvoices], expandedRequestId: request.id })
}

export default definePreviewPage<BillingLook>({
  id: 'invoices',
  place: 'settings',
  highlightId: 'orders',
  data: {},
  scenarios: {
    发票01_发票页: light({}),
    发票02_申请单: light({ step: requestStep }),
    发票03_展开某月订单: light({ step: requestStep, draft: (overview) => {
      const draft = createInvoiceDraft(overview)
      return { ...draft, openMonth: '2026-12', selectedRefs: draft.selectedRefs.filter((ref) => !ref.startsWith('XM202610')) }
    } }),
    发票04_选择抬头: { ...light({ step: requestStep }), open: '发票抬头' },
    发票05_抬头管理: light({ step: { kind: 'profiles' } }),
    发票06_新增抬头: light({ step: newProfileStep }),
    发票07_粘贴自动填写: light({ step: { ...newProfileStep, draft: applyPastedText(createProfileDraft(sampleEmail), pastedText) } }),
    发票08_税号有误: light({ step: { ...newProfileStep, draft: { ...createProfileDraft(sampleEmail), title: '青禾陶艺工作室（示例）', taxId: '91360200MA000000X', taxIdChecked: true } } }),
    发票09_待审核: today('pending-review'),
    发票10_已开具: light({ expandedRequestId: newestInvoice?.id }),
    发票11_未通过: today('rejected', { reason: '开票信息不完整' }),
    发票12_申请重开: light({ step: requestStep, draft: (overview) => newestInvoice ? createReplacementDraft(overview, newestInvoice, 'reissue') : createInvoiceDraft(overview) }),
    发票13_暂无记录: light({ loading: 'none' }),
    发票16_需修改: today('needs-changes', { reason: '税号与企业名称不一致' }),
    发票18_已红冲: light({ requests: redInvoices(), expandedRequestId: newestInvoice?.id }),
    发票19_未满最低金额: light({ requests: nearlyAllInvoiced() }),
    发票20_申请单_未满最低金额: light({ step: requestStep, draft: (overview) => createInvoiceDraft(overview, wechatOrder?.id) }),
    发票21_申请单_专用发票: light({ overview: { profiles: [completeProfile, ...sampleProfiles.slice(1)] }, step: requestStep, draft: (overview) => ({ ...createInvoiceDraft(overview), type: 'special' }) }),
    发票22_补充开票信息: { ...light({ step: requestStep }), open: '专用发票' },
    发票23_仅支持普通发票: light({ overview: ordinaryOnly }),
    发票24_申请单_仅支持普通发票: light({ overview: ordinaryOnly, step: requestStep }),
    发票_深色1_发票页: night({ expandedRequestId: newestInvoice?.id }),
    发票_深色2_申请单: night({ step: requestStep, draft: (overview) => ({ ...createInvoiceDraft(overview), openMonth: '2026-12' }) }),
    发票_深色3_新增抬头: night({ step: newProfileStep }),
  },
  draw: (look, context) => <BillingPreview look={{ tab: 'invoices', ...look }} context={context} />,
})
