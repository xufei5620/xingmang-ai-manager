import { useContext, useState } from 'react'
import { settingTarget } from '../../app/settings-search-context'
import type { InvoiceOverview, InvoiceProfile, InvoiceRequest } from '../../../core/invoice-contract'
import { billingToday, buildInvoiceOverview, buildTodayInvoice, issuedInvoices, ordersEarliest, sampleOrders } from '../../fixtures/billing'
import { InvoiceEmailDialog, InvoiceProfileDialog, InvoiceProfilesDialog, InvoiceRequestDialog } from '../../pages/settings/invoices/InvoiceDialogs'
import { canUseSpecialInvoice } from '../../pages/settings/invoices/invoice-view'
import { createInvoiceDraft, createRepeatDraft, createReplacementDraft, findProfile, settleInvoiceType, type InvoiceDraft } from '../../pages/settings/invoices/invoice-draft'
import { InvoicesPage } from '../../pages/settings/invoices/InvoicesPage'
import { createProfileDraft, type InvoiceProfileDraft } from '../../pages/settings/invoices/profile-draft'
import { OrdersPage } from '../../pages/settings/orders/OrdersPage'
import { defaultOrdersFilter, filterOrders, summarizeOrders, type OrderRecord, type OrdersFilter } from '../../pages/settings/orders/orders-view'
import { definePreviewPage, type PreviewContext } from '../preview-page'
import { monday } from '../sample-scenes'

export const sampleEmail = buildInvoiceOverview().defaults.email ?? ''

export type InvoiceStep =
  | { kind: 'request' }
  | { kind: 'profiles' }
  | { kind: 'email' }
  | { kind: 'profile'; draft: InvoiceProfileDraft; from: 'request' | 'profiles' | 'settings' }

export interface BillingLook {
  tab?: 'orders' | 'invoices'
  expandedOrderId?: string
  ordersFilter?: OrdersFilter
  loading?: 'loading' | 'failed' | 'none'
  requests?: ReadonlyArray<InvoiceRequest>
  expandedRequestId?: string
  overview?: Partial<InvoiceOverview>
  /** 一打开就在的弹窗。 */
  step?: InvoiceStep
  draft?(overview: InvoiceOverview): InvoiceDraft
}

/** 订单和发票是同一页的两半，从哪边打开都能切过去。 */
export function BillingPreview({ look, context }: { look: BillingLook; context: PreviewContext }) {
  const search = useContext(settingTarget)
  const [tab, setTab] = useState(search?.tab === 'invoices' ? 'invoices' : look.tab ?? 'orders')
  const [ordersFilter, setOrdersFilter] = useState(look.ordersFilter ?? defaultOrdersFilter)
  const [expandedOrderId, setExpandedOrderId] = useState(look.expandedOrderId ?? null)
  const [phase, setPhase] = useState(look.loading)
  const [requests, setRequests] = useState(look.requests ?? issuedInvoices)
  const [expandedRequestId, setExpandedRequestId] = useState(look.expandedRequestId ?? null)
  const [overview, setOverview] = useState(() => buildInvoiceOverview(look.requests, look.overview))
  const [step, setStep] = useState(look.step ?? null)
  const [draft, setDraft] = useState(() => look.draft?.(overview) ?? createInvoiceDraft(overview))
  const failing = phase === 'loading' || phase === 'failed' ? { status: phase } as const : null

  const ordersWithInvoices = sampleOrders.map((order) => {
    const state = overview.orders.find(({ orderRef }) => orderRef === order.id)?.state
    return { ...order, invoice: state === undefined || state === 'unavailable' ? 'none' as const : state === 'available' ? 'available' as const : 'issued' as const }
  })
  const orders = filterOrders(ordersWithInvoices, ordersFilter, billingToday)
  const firstOrder = (ordersFilter.page - 1) * ordersFilter.pageSize

  function replaceRequests(next: ReadonlyArray<InvoiceRequest>) {
    setRequests(next)
    setOverview((current) => ({ ...buildInvoiceOverview(next), capabilities: current.capabilities, profiles: current.profiles, defaults: current.defaults }))
  }

  function openDraft(next: InvoiceDraft) {
    setDraft(next)
    setStep({ kind: 'request' })
  }

  function openOrderInvoice(order: OrderRecord) {
    if (order.invoice === 'available') return openDraft(createInvoiceDraft(overview, order.id))
    setExpandedRequestId(requests.find(({ orderRefs }) => orderRefs.includes(order.id))?.id ?? null)
    setTab('invoices')
  }

  function requireDetails(profile: InvoiceProfile | null, from: 'request' | 'settings') {
    if (profile) setStep({ kind: 'profile', from, draft: createProfileDraft(sampleEmail, profile, overview.capabilities.specialRequiredFields) })
  }

  function chooseProfile(profile: InvoiceProfile) {
    const type = profile.kind === 'personal' ? 'ordinary' : draft.type
    setDraft({ ...draft, profileId: profile.id, type })
    if (type === 'special' && !canUseSpecialInvoice(profile, overview.capabilities.specialRequiredFields)) requireDetails(profile, 'request')
  }

  function submit() {
    const profile = findProfile(overview.profiles, draft.profileId)
    const created: InvoiceRequest = {
      ...buildTodayInvoice(overview, {}),
      id: `new-${requests.length}`,
      title: profile?.title ?? '',
      taxId: profile?.taxId ?? '',
      email: draft.email,
      type: draft.type,
      orderRefs: draft.selectedRefs,
      amountMinor: draft.orders.filter(({ orderRef }) => draft.selectedRefs.includes(orderRef)).reduce((sum, { amountMinor }) => sum + amountMinor, 0),
    }
    const { purpose } = draft
    replaceRequests([created, ...requests.map((request) => purpose.kind === 'reissue' && request.id === purpose.requestId ? { ...request, reissueRequested: true } : request)])
    setExpandedRequestId(created.id)
    setStep(null)
    setTab('invoices')
    context.notify({ text: '申请已提交，等待审核' })
  }

  function leaveProfile() {
    if (step?.kind !== 'profile') return
    if (step.from === 'request') setDraft({ ...draft, type: settleInvoiceType(draft.type, findProfile(overview.profiles, draft.profileId), overview) })
    setStep(step.from === 'settings' ? null : { kind: step.from })
  }

  function saveProfile() {
    if (step?.kind !== 'profile') return
    const { id, kind, title, taxId, address, phone, bankName, bankAccount } = step.draft
    const previous = findProfile(overview.profiles, id)
    const saved: InvoiceProfile = { id: id ?? `profile-${overview.profiles.length}`, kind, title: title.trim(), taxId: kind === 'business' ? taxId : '', email: previous?.email ?? overview.defaults.email ?? '', address, phone, bankName, bankAccount, revision: (previous?.revision ?? 0) + 1 }
    const profiles = previous ? overview.profiles.map((profile) => profile.id === id ? saved : profile) : [...overview.profiles, saved]
    setOverview({ ...overview, profiles, defaults: { ...overview.defaults, profileId: overview.defaults.profileId ?? saved.id, type: step.from === 'settings' ? 'special' : overview.defaults.type } })
    if (step.from === 'request') setDraft({ ...draft, profileId: saved.id })
    setStep(step.from === 'settings' ? null : { kind: step.from })
    context.notify({ text: '抬头已保存' })
  }

  const defaultProfile = findProfile(overview.profiles, overview.defaults.profileId)
  return (
    <>
      {tab === 'orders'
        ? (
            <OrdersPage
              data={failing ?? { status: 'ready', orders: orders.slice(firstOrder, firstOrder + ordersFilter.pageSize), total: orders.length, summary: summarizeOrders(orders), hasAny: phase !== 'none' }}
              filter={ordersFilter}
              today={billingToday}
              earliest={ordersEarliest}
              expandedId={expandedOrderId}
              onExpand={setExpandedOrderId}
              onFilterChange={setOrdersFilter}
              onShowInvoices={() => setTab('invoices')}
              onRecharge={() => context.goTo('recharge')}
              onContinuePayment={() => context.notYet()}
              onOpenInvoice={openOrderInvoice}
              onContactSupport={() => context.notYet()}
              onCopy={() => context.notify({ text: '已复制' })}
              onExport={() => context.notify({ text: '已导出到“下载”文件夹', actionLabel: '打开' })}
              onRetry={() => setPhase(undefined)}
            />
          )
        : (
            <InvoicesPage
              data={failing ?? { status: 'ready', overview: phase === 'none' ? { ...overview, orders: [] } : overview, requests: phase === 'none' ? [] : requests, hasMore: false }}
              today={billingToday}
              expandedId={expandedRequestId}
              busyRequestId={null}
              loadingMore={false}
              onExpand={setExpandedRequestId}
              onShowOrders={() => setTab('orders')}
              onCreate={() => openDraft(createInvoiceDraft(overview))}
              onManageProfiles={() => setStep({ kind: 'profiles' })}
              onChangeType={(type) => type === 'special' && !canUseSpecialInvoice(defaultProfile, overview.capabilities.specialRequiredFields)
                ? requireDetails(defaultProfile, 'settings')
                : setOverview({ ...overview, defaults: { ...overview.defaults, type } })}
              onChangeEmail={() => setStep({ kind: 'email' })}
              onDownload={() => context.notify({ text: '发票已保存到“下载”', actionLabel: '打开' })}
              onSendToEmail={(request) => context.notify({ text: `已发送至 ${request.email}` })}
              onWithdraw={(request) => { replaceRequests(requests.map((other) => other.id === request.id ? { ...other, status: 'withdrawn' } : other)); context.notify({ text: '已撤回' }) }}
              onResubmit={(request) => openDraft(createReplacementDraft(overview, request, 'resubmit'))}
              onReissue={(request) => openDraft(createReplacementDraft(overview, request, 'reissue'))}
              onRepeat={(request) => openDraft(createRepeatDraft(overview, request))}
              onCopy={() => context.notify({ text: '已复制' })}
              onLoadMore={() => undefined}
              onRetry={() => setPhase(undefined)}
            />
          )}
      {step?.kind === 'request' && (
        <InvoiceRequestDialog
          draft={draft}
          overview={overview}
          today={billingToday}
          submitting={false}
          error={null}
          outcomeUnknown={false}
          onShowRequests={() => { setStep(null); setTab('invoices') }}
          onChange={setDraft}
          onChooseSpecial={() => {
            const profile = findProfile(overview.profiles, draft.profileId)
            setDraft({ ...draft, type: 'special' })
            if (!canUseSpecialInvoice(profile, overview.capabilities.specialRequiredFields)) requireDetails(profile, 'request')
          }}
          onChooseProfile={chooseProfile}
          onAddProfile={() => setStep({ kind: 'profile', from: 'request', draft: createProfileDraft(sampleEmail) })}
          onSubmit={submit}
          onClose={() => setStep(null)}
        />
      )}
      {step?.kind === 'profiles' && (
        <InvoiceProfilesDialog
          overview={overview}
          onMakeDefault={(profile) => setOverview({ ...overview, defaults: { ...overview.defaults, profileId: profile.id, type: settleInvoiceType(overview.defaults.type, profile, overview) } })}
          onEdit={(profile) => setStep({ kind: 'profile', from: 'profiles', draft: createProfileDraft(sampleEmail, profile) })}
          onAdd={() => setStep({ kind: 'profile', from: 'profiles', draft: createProfileDraft(sampleEmail) })}
          onClose={() => setStep(null)}
        />
      )}
      {step?.kind === 'profile' && (
        <InvoiceProfileDialog
          draft={step.draft}
          canRemove={overview.capabilities.supportsProfileRemoval && overview.profiles.length > 1}
          saving={false}
          error={null}
          onChange={(next) => setStep({ ...step, draft: next })}
          onSave={saveProfile}
          onRemove={() => { setOverview({ ...overview, profiles: overview.profiles.filter(({ id }) => id !== step.draft.id) }); setStep({ kind: 'profiles' }); context.notify({ text: '抬头已删除' }) }}
          onCancel={leaveProfile}
        />
      )}
      {step?.kind === 'email' && (
        <InvoiceEmailDialog
          email={overview.defaults.email ?? ''}
          onSave={(email) => { setOverview({ ...overview, defaults: { ...overview.defaults, email } }); setStep(null); context.notify({ text: '接收邮箱已更改' }) }}
          onClose={() => setStep(null)}
        />
      )}
    </>
  )
}

const [, paidOrder, , , , planOrder] = sampleOrders

export default definePreviewPage<BillingLook>({
  id: 'orders',
  place: 'settings',
  data: {},
  scenarios: {
    设置_订单发票_1订单: { scene: monday },
    设置_订单发票_2订单详情: { scene: monday, data: { expandedOrderId: paidOrder?.id } },
    设置_订单发票_3按状态筛选: { scene: monday, open: '状态' },
    设置_订单发票_深色: { theme: 'dark', scene: { ...monday, time: 'night' }, data: { expandedOrderId: planOrder?.id } },
    // 稿子里它排在发票那一组，画的是订单页。
    发票14_订单里开发票: { scene: monday, data: { expandedOrderId: paidOrder?.id } },
  },
  draw: (look, context) => <BillingPreview look={look} context={context} />,
})
