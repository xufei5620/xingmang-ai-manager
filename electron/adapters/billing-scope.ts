import type { AccountWorkGate } from '../account-work-gate'
import { BillingRejection, buildUnidentifiedOrderMessage } from '../billing-rejection'
import { NewApiAuthenticationError, NewApiNetworkError, NewApiSessionChangedError } from '../new-api-client'
import type { NewApiBalance } from '../new-api-client'
import type { PaymentWindowTerminalEvent } from '../payment-window'
import { RealmAccountError } from '../realm-account'
import type { RelayBackendClient } from '../relay-backend'
import { uiPageNames } from '../ui-page-names'
import type { toUiSubscriptionSelf } from './billing-subscriptions'

export type BillingSite = 'xm' | 'api'
export interface BillingLease {
  readonly siteId: BillingSite
  readonly userId: number
  readonly sessionRevision: number
}
type BillingEvent =
  | { type: 'payment-window-terminal'; sessionRevision: number; event: PaymentWindowTerminalEvent }
  | { type: 'balance-changed'; sessionRevision: number; balance: NewApiBalance & { siteId: BillingSite } }
  | { type: 'subscription-changed'; sessionRevision: number; subscription: ReturnType<typeof toUiSubscriptionSelf> }
  | { type: 'usage-changed'; sessionRevision: number; scope: string }
  | { type: 'account-scope-reset'; sessionRevision: number; lease: BillingLease | null }

const messages = {
  UNAUTHENTICATED: '请先登录。',
  ACCOUNT_SWITCHED: '账号已变化，请在原账号中核对操作结果。',
  INVALID_INPUT: '请检查填写的内容。',
  UNSUPPORTED: '当前账号暂不支持这项操作。',
  PAYMENT_METHOD_UNAVAILABLE: '这种付款方式暂不可用，请换一种。',
  PAYMENT_WINDOW_REJECTED: '无法打开付款页面，请先查看订单状态。',
  INVOICE_PORTAL_UNAVAILABLE: '开票中心暂时打不开。',
  INSUFFICIENT_BALANCE: '余额不足，请先充值。',
  PLAN_NOT_FOUND: '找不到这个套餐，请刷新套餐列表。',
  REDEMPTION_INVALID: '充值码没有生效，请核对是否输错、已使用或已过期。',
  AFFILIATE_TRANSFER_REJECTED: '返利未转入，请核对可转余额。',
  BACKEND_GUARD_BLOCKED: '上一笔操作还在处理，请稍后查看结果。',
  NETWORK_ERROR: '暂时连不上服务，请恢复连接后核对结果。',
  SERVER_ERROR: '暂时无法确认结果，请先查看账户记录。',
}
type Code = keyof typeof messages
interface Failure {
  ok: false
  error: { code: Code; customerMessage: string; retryable: boolean; historyReview?: string }
}
type Result<T> =
  | { ok: true; data: T }
  | Failure

class BillingError extends Error {
  constructor(readonly code: Code, message = messages[code], readonly retryable = false, readonly historyReview?: string) { super(message) }
}
export function rejectBilling(code: Code): never { throw new BillingError(code) }
export function rejectChangedPlan(): never {
  throw new BillingError('BACKEND_GUARD_BLOCKED', '请刷新套餐列表，核对金额和权益后再确认购买。')
}
export function rejectChangedTopup(): never {
  throw new BillingError('BACKEND_GUARD_BLOCKED', '充值信息已变化，请核对后重新付款。')
}

export function rejectChangedPayment(): never {
  throw new BillingError('BACKEND_GUARD_BLOCKED', '上一笔付款状态已变化，请先查看那一单。')
}
export function rejectUnconfirmedPrice(saved: boolean): never {
  throw new BillingError('BACKEND_GUARD_BLOCKED', saved
    ? '订单已保留，请先核对实付金额。'
    : '未收到订单号，无法核对实付金额。请先查看订单，避免重复付款。')
}
export function rejectUnidentifiedOrder(): never {
  throw new BillingError('PAYMENT_WINDOW_REJECTED', buildUnidentifiedOrderMessage('订单发票'))
}
export function rejectUnfinishedPayment(): never {
  throw new BillingError('BACKEND_GUARD_BLOCKED', '上一笔付款还没有结果，请先查看那一单。')
}
export function rejectPaymentRead(): never {
  throw new BillingError('BACKEND_GUARD_BLOCKED', '付款记录读取失败，请稍后重试。若仍无法读取，请更新软件或联系客服。', true)
}
export function rejectUnreviewedHistory(id: string): never {
  throw new BillingError('BACKEND_GUARD_BLOCKED', `本机付款记录有损坏，原件已保留。请先到「${uiPageNames().orders}」核对是否有已付款但未到账的订单。`, false, id)
}
export function rejectUnknownPayment(): never {
  throw new BillingError('PAYMENT_WINDOW_REJECTED', '暂时查不清这笔订单的状态，未打开付款窗口。请稍后重新查询。')
}
export function rejectReopen(): never {
  throw new BillingError('PAYMENT_WINDOW_REJECTED', '这一单不能继续付款，请在订单里查看。')
}

export function mapBillingError(cause: unknown): Code {
  if (cause instanceof BillingRejection) return cause.code
  if (cause instanceof BillingError) return cause.code
  if (cause instanceof NewApiSessionChangedError) return 'ACCOUNT_SWITCHED'
  if (cause instanceof NewApiAuthenticationError) return 'UNAUTHENTICATED'
  if (cause instanceof NewApiNetworkError) return 'NETWORK_ERROR'
  if (cause instanceof RealmAccountError) {
    switch (cause.code) {
      case 'STALE': case 'BUSY': return 'ACCOUNT_SWITCHED'
      case 'UNAUTHORIZED': case 'SIGNED_OUT': return 'UNAUTHENTICATED'
      case 'NETWORK': case 'UNAVAILABLE': case 'TIMEOUT': return 'NETWORK_ERROR'
      case 'UNSUPPORTED': case 'DISABLED': return 'UNSUPPORTED'
      case 'INVALID': return 'INVALID_INPUT'
    }
  }
  return 'SERVER_ERROR'
}

export function toBillingFailure(cause: unknown, readOnly = false): Failure {
  const code = mapBillingError(cause)
  const customerMessage = cause instanceof BillingError && cause.code === code ? cause.message : messages[code]
  const retryable = readOnly && (code === 'NETWORK_ERROR' || (cause instanceof BillingError && cause.retryable))
  const historyReview = cause instanceof BillingError && cause.historyReview
  return { ok: false, error: { code, customerMessage, retryable, ...(historyReview && { historyReview }) } }
}

export function parseBilling<T>(read: () => T): T {
  try { return read() } catch { return rejectBilling('INVALID_INPUT') }
}

export function createBillingScope(
  client: Pick<RelayBackendClient, 'getActiveSiteId' | 'getSessionState' | 'getSessionRevision'>,
  assertReady: () => void,
  accountWork: Pick<AccountWorkGate, 'run'>,
) {
  const listeners = new Set<(event: BillingEvent) => void>()
  let disposed = false
  function site(): BillingSite {
    const id = client.getActiveSiteId?.()
    if (id === 'solov') return 'xm'
    if (id === 'solov-api') return 'api'
    return rejectBilling('UNSUPPORTED')
  }
  function revision(): number {
    const revision = client.getSessionRevision?.()
    if (revision === undefined || !Number.isSafeInteger(revision) || revision < 0) return rejectBilling('ACCOUNT_SWITCHED')
    return revision
  }
  function current(): BillingLease | null {
    const state = client.getSessionState()
    const userId = state.authenticated && state.account?.userId
    return userId && Number.isSafeInteger(userId) && userId > 0
      ? { siteId: site(), userId, sessionRevision: revision() }
      : null
  }
  function active(lease: BillingLease): boolean {
    try {
      assertReady()
      const now = current()
      return !disposed && !!now && now.siteId === lease.siteId && now.userId === lease.userId
        && now.sessionRevision === lease.sessionRevision
    } catch { return false }
  }
  function check(lease: BillingLease) {
    if (!active(lease)) rejectBilling('ACCOUNT_SWITCHED')
  }

  // 由宿主在切号、登录、退出时通知。监听器也可能同步触发切号。
  function emit(lease: BillingLease | null, event: BillingEvent) {
    for (const listener of [...listeners]) {
      if (disposed || (lease && !active(lease)) || revision() !== event.sessionRevision) break
      if (!listeners.has(listener)) continue
      try { listener(structuredClone(event)) } catch { /* 观察者不能改变已提交的结果。 */ }
    }
  }
  function reset() {
    const lease = current()
    // 账号服务在 busy 解除前就通知了变更。重置事件只核对当前版本。
    emit(null, { type: 'account-scope-reset', sessionRevision: revision(), lease })
  }
  function subscribe(listener: (event: BillingEvent) => void) {
    if (!disposed) listeners.add(listener)
    return () => { listeners.delete(listener) }
  }

  async function run<T>(work: (lease: BillingLease) => Promise<T>, readOnly = false): Promise<Result<T>> {
    let lease: BillingLease | null = null
    try {
      assertReady()
      lease = current()
      if (!lease || disposed) return rejectBilling('UNAUTHENTICATED')
      const captured = lease
      const data = await accountWork.run(() => work(captured))
      check(lease)
      return { ok: true, data }
    } catch (cause) {
      if (lease && !active(lease)) return toBillingFailure(new BillingError('ACCOUNT_SWITCHED'), readOnly)
      return toBillingFailure(cause, readOnly)
    }
  }

  return { site, run, emit, reset, current, revision, check, active, subscribe, dispose() { disposed = true; listeners.clear() } }
}
