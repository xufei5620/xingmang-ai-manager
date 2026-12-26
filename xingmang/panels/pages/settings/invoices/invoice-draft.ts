import type { InvoiceOrder, InvoiceOverview, InvoiceProfile, InvoiceRequest, InvoiceSubmitPurpose, InvoiceType } from '../../../../core/invoice-contract'
import { toLocalDay } from '../records/calendar'
import { canUseSpecialInvoice, isValidEmail, listAvailableOrders, sumOrders } from './invoice-view'

/** 申请单上填的内容，没提交之前只在界面里。 */
export interface InvoiceDraft {
  purpose: InvoiceSubmitPurpose
  /** 退回来修改时，财务写的原因。 */
  reason: string | null
  /** 重开的是专用发票，要提醒对方可能已经抵扣。 */
  replacesSpecial: boolean
  orders: ReadonlyArray<InvoiceOrder>
  selectedRefs: ReadonlyArray<string>
  profileId: string | null
  type: InvoiceType
  email: string
  openMonth: string | null
}

/** 开票服务一次最多收这么多笔，多了整张都不收。 */
export const maximumInvoiceOrders = 100

export function findProfile(profiles: ReadonlyArray<InvoiceProfile>, id: string | null): InvoiceProfile | null {
  return profiles.find((profile) => profile.id === id) ?? null
}

/** 默认的专用发票在资料不齐时改回普通发票；画面上写的就是这个结果，不是提交时才改。 */
export function settleInvoiceType(type: InvoiceType, profile: InvoiceProfile | null, { capabilities }: InvoiceOverview): InvoiceType {
  return type === 'special' && capabilities.types.includes('special') && canUseSpecialInvoice(profile, capabilities.specialRequiredFields) ? 'special' : 'ordinary'
}

export function createInvoiceDraft(overview: InvoiceOverview, onlyOrderRef?: string): InvoiceDraft {
  const orders = listAvailableOrders(overview.orders)
  const chosen = orders.find(({ orderRef }) => orderRef === onlyOrderRef)
  const profile = findProfile(overview.profiles, overview.defaults.profileId)
  return {
    purpose: { kind: 'new' },
    reason: null,
    replacesSpecial: false,
    orders,
    selectedRefs: (chosen ? [chosen] : orders.slice(0, maximumInvoiceOrders)).map(({ orderRef }) => orderRef),
    profileId: profile?.id ?? null,
    type: settleInvoiceType(overview.defaults.type, profile, overview),
    email: overview.defaults.email ?? profile?.email ?? '',
    openMonth: chosen ? toLocalDay(chosen.occurredAt).slice(0, 7) : null,
  }
}

/**
 * 原来那张发票开给谁。税号改过的按名称找，同名不止一个就不猜。
 * 找不到留空让客户选，不拿默认抬头顶上，不然发票会开给别人。
 */
export function findRequestProfile(profiles: ReadonlyArray<InvoiceProfile>, { title, taxId }: Pick<InvoiceRequest, 'title' | 'taxId'>): InvoiceProfile | null {
  const exact = profiles.find((profile) => profile.title === title && profile.taxId === taxId)
  if (exact) return exact
  const named = profiles.filter((profile) => profile.title === title)
  return named.length === 1 ? named[0] ?? null : null
}

/** 撤回、未通过、作废以后再申请：原来那几笔还能开的先勾上，一笔都不能开就跟新开一样。 */
export function createRepeatDraft(overview: InvoiceOverview, request: InvoiceRequest): InvoiceDraft {
  const draft = createInvoiceDraft(overview)
  const again = draft.orders.map(({ orderRef }) => orderRef).filter((ref) => request.orderRefs.includes(ref))
  const profile = findRequestProfile(overview.profiles, request)
  return { ...draft, selectedRefs: again.length > 0 ? again : draft.selectedRefs, profileId: profile?.id ?? null, email: request.email, type: settleInvoiceType(request.type ?? 'ordinary', profile, overview) }
}

/** 修改和重开都是同一批订单，不能增减。 */
export function createReplacementDraft(overview: InvoiceOverview, request: InvoiceRequest, kind: 'resubmit' | 'reissue'): InvoiceDraft {
  const profile = findRequestProfile(overview.profiles, request)
  return {
    purpose: { kind, requestId: request.id },
    reason: kind === 'resubmit' ? request.reason : null,
    replacesSpecial: kind === 'reissue' && request.type === 'special',
    orders: overview.orders.filter(({ orderRef }) => request.orderRefs.includes(orderRef)).sort((left, right) => right.occurredAt.localeCompare(left.occurredAt)),
    selectedRefs: request.orderRefs,
    profileId: profile?.id ?? null,
    type: settleInvoiceType(request.type ?? 'ordinary', profile, overview),
    email: request.email,
    openMonth: null,
  }
}

export function toggleOrders(draft: InvoiceDraft, refs: ReadonlyArray<string>): InvoiceDraft {
  const allSelected = refs.every((ref) => draft.selectedRefs.includes(ref))
  const others = draft.selectedRefs.filter((ref) => !refs.includes(ref))
  return { ...draft, selectedRefs: allSelected ? others : [...others, ...refs] }
}

export interface InvoiceDraftCheck {
  totalMinor: number
  /** 离最低金额还差多少，够了就是 0。 */
  shortByMinor: number
  tooManyOrders: boolean
  emailValid: boolean
  /** 改过的邮箱会一起存进抬头，要提前告诉客户。 */
  updatesProfileEmail: boolean
  canSubmit: boolean
}

export function checkInvoiceDraft(draft: InvoiceDraft, overview: InvoiceOverview): InvoiceDraftCheck {
  const selected = draft.orders.filter(({ orderRef }) => draft.selectedRefs.includes(orderRef))
  const profile = findProfile(overview.profiles, draft.profileId)
  const totalMinor = sumOrders(selected)
  const shortByMinor = draft.purpose.kind === 'new' ? Math.max(0, overview.minimumMinor - totalMinor) : 0
  const emailValid = isValidEmail(draft.email.trim())
  return {
    totalMinor,
    shortByMinor,
    tooManyOrders: selected.length > maximumInvoiceOrders,
    emailValid,
    updatesProfileEmail: emailValid && profile !== null && profile.email !== draft.email.trim(),
    canSubmit: selected.length > 0 && selected.length <= maximumInvoiceOrders && shortByMinor === 0 && profile !== null && emailValid && settleInvoiceType(draft.type, profile, overview) === draft.type,
  }
}
