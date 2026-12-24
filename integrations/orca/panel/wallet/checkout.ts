import type { AccountTopupInfo, AccountTopupOrdersPage, AccountTopupOrdersQuery, AccountTopupPaymentResult } from '../../../../electron/ipc-contract'
import { sameTopupInfo } from '../../../../src/renderer-v2/features/account/topup-tier'
import { stripIpcErrorPrefix } from '../../../../src/renderer-v2/ipc-error-prefix'
import { buildWalletQuote, pageSize, sameWallet, type WalletApi, type WalletQuote } from './state'

type Review =
  | { kind: 'cancelled' }
  | { kind: 'unavailable'; info: AccountTopupInfo }
  | { kind: 'accountChanged' }
  | { kind: 'review' | 'confirmed'; info: AccountTopupInfo; quote: WalletQuote }

export async function reviewWalletQuote(
  api: WalletApi, scope: string, amount: number, paymentMethod: string, seen: WalletQuote | null, current: () => boolean,
): Promise<Review> {
  const [info, price] = await Promise.all([
    api.getAccountTopupInfo(),
    api.quoteAccountTopupAmount({ amount }),
  ])
  if (!current()) return { kind: 'cancelled' }
  const quote = buildWalletQuote(info, price, amount, paymentMethod)
  if (!quote) return { kind: 'unavailable', info }
  if (!sameTopupInfo(seen, quote)) return { kind: 'review', info, quote }
  // 站点也要相同，两个站点可能恰好有同一个用户编号。
  const session = await api.getAccountSession()
  if (!current()) return { kind: 'cancelled' }
  if (!sameWallet(session, scope)) return { kind: 'accountChanged' }
  return { kind: 'confirmed', info, quote }
}

export interface WalletAttempt {
  state: 'opening' | 'opened' | 'unknown' | 'rejected'
  quote: WalletQuote
  tradeNo: string | null
  message?: string
}

function openedAttempt(quote: WalletQuote, result: AccountTopupPaymentResult): WalletAttempt {
  // 支付地址、表单和二维码都由主进程处理。这里只接收已打开窗口和可选的订单号。
  if (result?.opened === true && typeof result.tradeNo === 'string' && result.tradeNo.trim() && result.tradeNo.length <= 255) {
    return { state: 'opened', quote, tradeNo: result.tradeNo }
  }
  return { state: 'unknown', quote, tradeNo: null }
}

function failedAttempt(quote: WalletQuote, error: unknown): WalletAttempt {
  const reason = stripIpcErrorPrefix(error instanceof Error ? error.message : typeof error === 'string' ? error : '')
  // 仅识别主进程明确拒绝的几类。超时、切号、响应损坏都可能发生在订单写入之后。
  const known = [
    '离线演示无法下单，也不会扣款。',
    '该付款方式已暂停使用，请更换其他付款方式。',
    '支付通道暂时异常，未产生扣款，请联系客服。',
    '支付页面打开失败，请稍后重试。本次未产生扣款，「我的订单」中新增的订单无需处理。',
  ]
  return known.includes(reason)
    ? { state: 'rejected', quote, tradeNo: null, message: reason }
    : { state: 'unknown', quote, tradeNo: null }
}

export function orderQuery(attempt: WalletAttempt | undefined, page: number, search: string): AccountTopupOrdersQuery {
  // 主进程的订单号最长 255 个字符，搜索词上限只有 128。长单号读列表、仍按原始值全等匹配。
  const keyword = attempt ? attempt.tradeNo : search.trim()
  return { page, pageSize, ...(keyword && keyword.length <= 128 ? { keyword } : {}) }
}

export function matchingOrder(attempt: WalletAttempt, orders?: AccountTopupOrdersPage) {
  if (!attempt.tradeNo) return undefined
  return orders?.orders.find((order) => order.tradeNo === attempt.tradeNo)
}

// 只在当前渲染进程保留未处理的下单结果。切页、换账号再切回时仍先查原单，
// 不把支付请求生命周期绑在一次组件挂载上，也不持久化账号或支付资料。
export function createWalletPayments() {
  const attempts = new Map<string, WalletAttempt>()
  const listeners = new Set<() => void>()
  function publish() {
    for (const notify of listeners) notify()
  }
  return {
    subscribe(notify: () => void) {
      listeners.add(notify)
      return () => { listeners.delete(notify) }
    },
    get(scope: string) {
      return attempts.get(scope)
    },
    async submit(api: Pick<WalletApi, 'createAccountTopupPayment'>, scope: string, quote: WalletQuote) {
      if (attempts.has(scope)) return
      attempts.set(scope, { state: 'opening', quote, tradeNo: null })
      publish()
      let result: WalletAttempt
      try {
        const response = await api.createAccountTopupPayment({ amount: quote.amount, paymentMethod: quote.paymentMethod })
        result = openedAttempt(quote, response)
      } catch (error) {
        result = failedAttempt(quote, error)
      }
      attempts.set(scope, result)
      publish()
    },
    dismiss(scope: string, attempt: WalletAttempt) {
      if (attempt.state === 'opening' || attempts.get(scope) !== attempt) return
      attempts.delete(scope)
      publish()
    },
  }
}
