import { useCallback, useEffect, useRef, useState } from 'react'
import type { UiResult } from '../../../../core/common'
import { uiOk } from '../result'
import type { InvoiceDefaults, InvoiceOverview, InvoiceProfile, InvoiceRequest, InvoiceSaveProfileInput, InvoiceSubmitInput } from '../../../../core/invoice-contract'
import { InvoiceEmailDialog, InvoiceProfileDialog, InvoiceProfilesDialog, InvoiceRequestDialog } from '../../../pages/settings/invoices/InvoiceDialogs'
import { InvoicesPage, type InvoicesData } from '../../../pages/settings/invoices/InvoicesPage'
import { checkInvoiceDraft, createInvoiceDraft, createRepeatDraft, createReplacementDraft, findProfile, settleInvoiceType, type InvoiceDraft } from '../../../pages/settings/invoices/invoice-draft'
import { canUseSpecialInvoice, isValidEmail, listAvailableOrders } from '../../../pages/settings/invoices/invoice-view'
import { createProfileDraft, type InvoiceProfileDraft } from '../../../pages/settings/invoices/profile-draft'
import type { Day } from '../../../pages/settings/records/calendar'
import { useUnsavedText } from '../../../pages/shared/unsaved-text'
import type { ToastMessage } from '../../../ui/Toast'
import type { UiDomainApis } from '../../bridge'
import { settle, useLoaded, type Loaded } from '../use-loaded'
import { copyText } from './copy'
import type {} from './domains'
import { createOperationIds, isOutcomeUnknown } from './operation-ids'

type InvoiceApi = UiDomainApis['invoice']

type InvoiceStep =
  | { readonly kind: 'request' }
  | { readonly kind: 'profiles' }
  | { readonly kind: 'email' }
  | { readonly kind: 'profile'; readonly draft: InvoiceProfileDraft; readonly opened: InvoiceProfileDraft; readonly from: 'request' | 'profiles' | 'settings' }

const profileFields = ['kind', 'title', 'taxId', 'address', 'phone', 'bankName', 'bankAccount', 'email', 'pasted'] as const

/** 补抬头时申请弹窗暂时卸载，申请里的修改还在。只比较客户填的内容，展开月份、查看详情和校验税号都不算修改。 */
export function unsavedInvoiceLabel(step: InvoiceStep | null, draft: InvoiceDraft | null, opened: InvoiceDraft | null): string | null {
  if (step?.kind === 'profile' && profileFields.some((field) => step.draft[field] !== step.opened[field])) return '发票抬头'
  const inRequest = step?.kind === 'request' || (step?.kind === 'profile' && step.from === 'request')
  if (!inRequest || !draft || !opened) return null
  if (draft.email !== opened.email || draft.profileId !== opened.profileId || draft.type !== opened.type) return '开票申请'
  if (draft.selectedRefs === opened.selectedRefs) return null
  const selected = new Set(draft.selectedRefs)
  return selected.size !== opened.selectedRefs.length || opened.selectedRefs.some((ref) => !selected.has(ref)) ? '开票申请' : null
}

export interface InvoicesTabProps {
  readonly invoice: InvoiceApi
  /** 可开票的订单、抬头和默认设置。订单页也要用，所以由外面读。 */
  readonly overview: Loaded<InvoiceOverview>
  readonly overviewFailure?: string
  readonly today: Day
  /** 从哪一笔订单点“开发票”过来的。 */
  readonly startOrderRef: string | null
  /** 从哪一笔订单点“查看发票”过来的。 */
  readonly showOrderRef: string | null
  refreshOverview(): Promise<InvoiceOverview | null>
  retryOverview(): void
  onShowOrders(): void
  showToast(message: ToastMessage): void
}

/** 把界面上填的换成接口要的。个人抬头不带税号和开户资料，免得把上一次填企业时的也存进去。 */
export function buildProfileInput(draft: InvoiceProfileDraft, previous: InvoiceProfile | null): Omit<InvoiceSaveProfileInput, 'clientRequestId'> {
  const { kind, title, taxId, address, phone, bankName, bankAccount } = draft
  return {
    ...(previous ? { profileId: previous.id, expectedRevision: previous.revision } : {}),
    kind,
    title: title.trim(),
    email: draft.email.trim(),
    ...(kind === 'business' ? { taxId, address: address.trim(), phone: phone.trim(), bankName: bankName.trim(), bankAccount: bankAccount.trim() } : {}),
  }
}

/** 重新读过以后，把申请单对到新的那份上：已经开不了的订单去掉，填的别的都留着。 */
export function rebaseInvoiceDraft(draft: InvoiceDraft, overview: InvoiceOverview): InvoiceDraft {
  const orders = draft.purpose.kind === 'new'
    ? listAvailableOrders(overview.orders)
    : overview.orders.filter(({ orderRef }) => draft.orders.some((order) => order.orderRef === orderRef))
  const refs = new Set(orders.map(({ orderRef }) => orderRef))
  const profile = findProfile(overview.profiles, draft.profileId)
  return {
    ...draft,
    orders: orders.length > 0 || draft.purpose.kind === 'new' ? orders : draft.orders,
    selectedRefs: draft.purpose.kind === 'new' ? draft.selectedRefs.filter((ref) => refs.has(ref)) : draft.selectedRefs,
    profileId: profile?.id ?? null,
    type: settleInvoiceType(draft.type, profile, overview),
  }
}

interface RequestList {
  readonly requests: readonly InvoiceRequest[]
  readonly nextCursor: string | null
}

export function InvoicesTab({ invoice, overview: loadedOverview, overviewFailure, today, startOrderRef, showOrderRef, refreshOverview, retryOverview, onShowOrders, showToast }: InvoicesTabProps) {
  const overview = loadedOverview.status === 'ready' ? loadedOverview.value : null
  const loadRequests = useCallback(async (): Promise<UiResult<RequestList, string>> => {
    const result = await invoice.listRequests()
    return result.ok ? uiOk({ requests: result.data.requests, nextCursor: result.data.nextCursor }) : result
  }, [invoice])
  const { data: firstPage, refresh: refreshRequests, refreshFailure, retry: retryRequests } = useLoaded(loadRequests, { retryOnReconnect: true })
  const [older, setOlder] = useState<RequestList | null>(null)
  const [next, setNext] = useState<{ first: RequestList; cursor: string } | null>(null)
  // 游标只对当时的第一页有效。换过第一页，不能把之前挂起的结果拼上去，也不能联网再追旧游标。
  const active = !!next && firstPage.status === 'ready' && firstPage.value === next.first && !refreshFailure
  const readMore = useCallback(async () => next ? invoice.listRequests({ cursor: next.cursor }) : uiOk(null), [invoice, next])
  const { data: more, retry: retryMore } = useLoaded(readMore, { enabled: active, retryOnReconnect: true })
  const loadingMore = active && more.status !== 'failed'
  const moreFailure = active && more.status === 'failed' ? more.message : undefined
  useEffect(() => {
    setNext(null)
    setOlder(null)
  }, [firstPage])
  useEffect(() => {
    if (!active || more.status !== 'ready' || !more.value) return
    const page = more.value
    setOlder((shown) => ({ requests: [...shown?.requests ?? [], ...page.requests], nextCursor: page.nextCursor }))
    setNext(null)
  }, [active, more])

  const [expandedId, setExpandedId] = useState<string | null>(null)
  const [busyRequestId, setBusyRequestId] = useState<string | null>(null)
  const [step, setStep] = useState<InvoiceStep | null>(null)
  const [draft, setDraft] = useState<InvoiceDraft | null>(null)
  const [openedDraft, setOpenedDraft] = useState<InvoiceDraft | null>(null)
  const unsaved = unsavedInvoiceLabel(step, draft, openedDraft)
  useUnsavedText(unsaved ?? '', unsaved !== null)
  const [submitting, setSubmitting] = useState(false)
  const submissionPending = useRef(false)
  const [submitError, setSubmitError] = useState<string | null>(null)
  const [outcomeUnknown, setOutcomeUnknown] = useState(false)
  const [savingProfile, setSavingProfile] = useState(false)
  const [profileError, setProfileError] = useState<string | null>(null)
  const [operations] = useState(() => createOperationIds())
  const draftEmail = draft?.email.trim() ?? ''
  const knownEmail = overview?.defaults.email || (isValidEmail(draftEmail) ? draftEmail : '')

  useEffect(() => invoice.subscribe((event) => {
    if (event.type !== 'invoices-changed') return
    refreshRequests()
    void refreshOverview()
  }), [invoice, refreshRequests, refreshOverview])

  function openDraft(next: InvoiceDraft) {
    setOpenedDraft(next)
    setDraft(next)
    setSubmitError(null)
    setOutcomeUnknown(false)
    setStep({ kind: 'request' })
  }

  const started = useRef(false)
  useEffect(() => {
    if (started.current || !overview || startOrderRef === null) return
    started.current = true
    openDraft(createInvoiceDraft(overview, startOrderRef))
  }, [overview, startOrderRef])
  /** 已经替客户找过的那一笔。找到、翻完、没读到都算找过，之后不再替客户展开。 */
  const shownOrder = useRef<string | null>(null)
  useEffect(() => {
    if (showOrderRef === null || shownOrder.current === showOrderRef || firstPage.status !== 'ready' || loadingMore || moreFailure || refreshFailure) return
    const request = [...firstPage.value.requests, ...older?.requests ?? []].find(({ orderRefs }) => orderRefs.includes(showOrderRef))
    if (request) setExpandedId(request.id)
    if (request || (older ?? firstPage.value).nextCursor === null) shownOrder.current = showOrderRef
    // 开得早的不在第一页，接着往后翻。
    else loadMore()
  }, [firstPage, older, loadingMore, moreFailure, refreshFailure, showOrderRef])

  function report(message: string) {
    showToast({ text: message })
  }

  async function updateDefaults(change: Partial<InvoiceDefaults>, done?: string) {
    const result = await settle(() => invoice.updateDefaults(change))
    if (!result.ok) return report(result.error.customerMessage)
    await refreshOverview()
    if (done) report(done)
  }

  function editProfile(from: 'request' | 'profiles' | 'settings', next: InvoiceProfileDraft) {
    setProfileError(null)
    setStep({ kind: 'profile', from, draft: next, opened: next })
  }

  function requireDetails(profile: InvoiceProfile | null, from: 'request' | 'settings') {
    if (profile && overview) editProfile(from, createProfileDraft(knownEmail, profile, overview.capabilities.specialRequiredFields))
  }

  async function submit() {
    if (!draft || !overview || submitting || submissionPending.current || outcomeUnknown) return
    const profile = findProfile(overview.profiles, draft.profileId)
    const check = checkInvoiceDraft(draft, overview)
    if (!profile || !check.canSubmit) return
    const content: Omit<InvoiceSubmitInput, 'clientRequestId'> = {
      purpose: draft.purpose,
      profileId: profile.id,
      expectedProfileRevision: profile.revision,
      email: draft.email.trim(),
      type: draft.type,
      orderRefs: draft.selectedRefs,
      expectedAmountMinor: check.totalMinor,
    }
    // 抬头的版本会因为存邮箱变掉，它不算“内容改过”。
    const { expectedProfileRevision: _revision, ...identity } = content
    submissionPending.current = true
    setSubmitting(true)
    setSubmitError(null)
    const result = await settle(() => invoice.submitRequest({ ...content, clientRequestId: operations.idFor(identity) }))
    submissionPending.current = false
    setSubmitting(false)
    if (result.ok) {
      operations.settle(identity)
      setStep(null)
      setDraft(null)
      setExpandedId(result.data.id)
      report('申请已提交，等待审核')
    } else if (result.error.code === 'RESULT_UNKNOWN' || result.error.code === 'UNEXPECTED') {
      setOutcomeUnknown(true)
    } else {
      if (!isOutcomeUnknown(result.error.code)) operations.settle(identity)
      setSubmitError(result.error.customerMessage)
    }
    refreshRequests()
    // 没提交成也可能已经把邮箱存进了抬头，不重新读，下一次会对不上版本。
    const latest = await refreshOverview()
    if (!result.ok && latest) setDraft((current) => current && rebaseInvoiceDraft(current, latest))
  }

  async function saveProfile() {
    if (step?.kind !== 'profile' || !overview || savingProfile) return
    const { from, draft: edited } = step
    const previous = findProfile(overview.profiles, edited.id)
    const content = buildProfileInput(edited, previous)
    setSavingProfile(true)
    setProfileError(null)
    const result = await settle(() => invoice.saveProfile({ ...content, clientRequestId: operations.idFor(content) }))
    if (!result.ok) {
      setSavingProfile(false)
      if (!isOutcomeUnknown(result.error.code)) operations.settle(content)
      setProfileError(result.error.customerMessage)
      if (result.error.code === 'CONFLICT') void refreshOverview()
      return
    }
    operations.settle(content)
    const saved = result.data
    if (from === 'settings') await settle(() => invoice.updateDefaults({ profileId: saved.id, type: 'special' }))
    else if (overview.defaults.profileId === null) await settle(() => invoice.updateDefaults({ profileId: saved.id }))
    const latest = await refreshOverview()
    setSavingProfile(false)
    if (from === 'request' && latest) {
      setDraft((current) => current && { ...current, profileId: saved.id, type: settleInvoiceType(current.type, findProfile(latest.profiles, saved.id), latest), email: current.email || saved.email })
    }
    setStep(from === 'settings' ? null : { kind: from })
    report('抬头已保存')
  }

  async function removeProfile() {
    if (step?.kind !== 'profile' || !overview || savingProfile) return
    const profile = findProfile(overview.profiles, step.draft.id)
    if (!profile) return
    setSavingProfile(true)
    const result = await settle(() => invoice.removeProfile({ profileId: profile.id, expectedRevision: profile.revision }))
    setSavingProfile(false)
    if (!result.ok) return setProfileError(result.error.customerMessage)
    await refreshOverview()
    setStep({ kind: 'profiles' })
    report('抬头已删除')
  }

  function leaveProfile() {
    if (step?.kind !== 'profile' || savingProfile) return
    if (step.from === 'request' && overview) {
      setDraft((current) => current && { ...current, type: settleInvoiceType(current.type, findProfile(overview.profiles, current.profileId), overview) })
    }
    setStep(step.from === 'settings' ? null : { kind: step.from })
  }

  async function actOnRequest<T>(request: InvoiceRequest, call: () => Promise<UiResult<T, string>>, describe: (value: T) => string | null) {
    if (busyRequestId !== null) return
    setBusyRequestId(request.id)
    const result = await settle(call)
    setBusyRequestId(null)
    const message = result.ok ? describe(result.data) : result.error.customerMessage
    if (message) report(message)
    return result
  }

  async function withdraw(request: InvoiceRequest) {
    const content = { withdraw: request.id, revision: request.revision }
    const result = await actOnRequest(request, () => invoice.withdrawRequest({ clientRequestId: operations.idFor(content), requestId: request.id, expectedRevision: request.revision }), () => '已撤回')
    if (!result) return
    if (result.ok || !isOutcomeUnknown(result.error.code)) operations.settle(content)
    refreshRequests()
    void refreshOverview()
  }

  function loadMore() {
    if (firstPage.status !== 'ready' || loadingMore) return
    if (moreFailure) return retryMore()
    const cursor = (older ?? firstPage.value).nextCursor
    if (cursor) setNext({ first: firstPage.value, cursor })
  }

  const defaultProfile = overview ? findProfile(overview.profiles, overview.defaults.profileId) : null
  const failure = overviewFailure || refreshFailure
  const data: InvoicesData = failure ? { status: 'failed', message: failure }
    : overview && firstPage.status === 'ready'
    ? { status: 'ready', overview, requests: [...firstPage.value.requests, ...older?.requests ?? []], hasMore: (older ?? firstPage.value).nextCursor !== null }
    : loadedOverview.status === 'failed' ? loadedOverview : firstPage.status === 'failed' ? firstPage : { status: 'loading' }

  return (
    <>
      <InvoicesPage
        data={data}
        today={today}
        expandedId={expandedId}
        busyRequestId={busyRequestId}
        loadingMore={loadingMore}
        moreFailure={moreFailure}
        onExpand={setExpandedId}
        onShowOrders={onShowOrders}
        onCreate={() => overview && openDraft(createInvoiceDraft(overview))}
        onManageProfiles={() => setStep({ kind: 'profiles' })}
        onChangeType={(type) => {
          if (!overview) return
          if (type !== 'special' || canUseSpecialInvoice(defaultProfile, overview.capabilities.specialRequiredFields)) return void updateDefaults({ type })
          requireDetails(defaultProfile, 'settings')
        }}
        onChangeEmail={() => setStep({ kind: 'email' })}
        onDownload={(request) => void actOnRequest(request, () => invoice.saveDocument({ requestId: request.id }), (saved) => (saved.saved ? `已保存 ${saved.fileName}` : null))}
        onSendToEmail={(request) => void actOnRequest(request, () => invoice.sendDocument({ requestId: request.id }), ({ sentTo }) => `已发送至 ${sentTo}`)}
        onWithdraw={(request) => void withdraw(request)}
        onResubmit={(request) => overview && openDraft(createReplacementDraft(overview, request, 'resubmit'))}
        onReissue={(request) => overview && openDraft(createReplacementDraft(overview, request, 'reissue'))}
        onRepeat={(request) => overview && openDraft(createRepeatDraft(overview, request))}
        onCopy={(text) => copyText(text, showToast)}
        onLoadMore={loadMore}
        onRetry={() => {
          retryOverview()
          if (firstPage.status === 'failed') retryRequests()
          else if (refreshFailure) void refreshRequests()
        }}
      />
      {overview && draft && step?.kind === 'request' && (
        <InvoiceRequestDialog
          draft={draft}
          overview={overview}
          today={today}
          submitting={submitting}
          error={submitError}
          outcomeUnknown={outcomeUnknown}
          onChange={setDraft}
          onChooseSpecial={() => {
            const profile = findProfile(overview.profiles, draft.profileId)
            setDraft({ ...draft, type: 'special' })
            if (!canUseSpecialInvoice(profile, overview.capabilities.specialRequiredFields)) requireDetails(profile, 'request')
          }}
          onChooseProfile={(profile) => {
            const type = profile.kind === 'personal' ? 'ordinary' : draft.type
            setDraft({ ...draft, profileId: profile.id, type, email: draft.email || profile.email })
            if (type === 'special' && !canUseSpecialInvoice(profile, overview.capabilities.specialRequiredFields)) requireDetails(profile, 'request')
          }}
          onAddProfile={() => editProfile('request', createProfileDraft(knownEmail))}
          onSubmit={() => void submit()}
          onShowRequests={() => { setStep(null); refreshRequests() }}
          onClose={() => { if (!submissionPending.current) setStep(null) }}
        />
      )}
      {overview && step?.kind === 'profiles' && (
        <InvoiceProfilesDialog
          overview={overview}
          onMakeDefault={(profile) => void updateDefaults({ profileId: profile.id, type: settleInvoiceType(overview.defaults.type, profile, overview) })}
          onEdit={(profile) => editProfile('profiles', createProfileDraft(knownEmail, profile))}
          onAdd={() => editProfile('profiles', createProfileDraft(knownEmail))}
          onClose={() => setStep(null)}
        />
      )}
      {overview && step?.kind === 'profile' && (
        <InvoiceProfileDialog
          draft={step.draft}
          canRemove={overview.capabilities.supportsProfileRemoval && overview.profiles.length > 1}
          saving={savingProfile}
          error={profileError}
          onChange={(next) => setStep({ ...step, draft: next })}
          onSave={() => void saveProfile()}
          onRemove={() => void removeProfile()}
          onCancel={leaveProfile}
        />
      )}
      {overview && step?.kind === 'email' && (
        <InvoiceEmailDialog
          email={overview.defaults.email ?? ''}
          onSave={(email) => { setStep(null); void updateDefaults({ email }, '接收邮箱已更改') }}
          onClose={() => setStep(null)}
        />
      )}
    </>
  )
}
