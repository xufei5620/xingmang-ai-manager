import { useLayoutEffect, useRef, useState } from 'react'
import type { AccountPaymentWindowTerminalEvent as Receipt } from '../../../../electron/ipc-contract'
import { accountScope } from '../../account-context'
import type { V2Bridge } from '../../types'
import type { PaymentKind } from './recharge'

export interface PendingPayment {
  tradeNo: string | null
  kind: PaymentKind
  expiresAt: string | null
  amount: string
  detail: string
  method: string
  planName: string | null
  group?: string
}

type Result = Receipt & Pick<PendingPayment, 'kind' | 'planName'>
type Settlement = (order: PendingPayment, event: Receipt) => void

// 订单属于按站点和账号挂载的个人中心。只有尚未返回单号的那次开窗需要缓冲。
// 关窗后主进程可能再发一次结果，即使另一张订单正在创建，也必须先按单号认领。
export function usePaymentOrders(api: V2Bridge, scope: string, settle: Settlement) {
  const [payment, setPayment] = useState<PendingPayment | null>(null)
  const [results, setResults] = useState<Result[]>([])
  const active = useRef<PendingPayment | null>(null)
  const confirming = useRef(new Map<string, { order: PendingPayment; reported: boolean }>())
  const opening = useRef<Map<string | null, Receipt> | null>(null)
  const onSettle = useRef(settle)
  useLayoutEffect(() => { onSettle.current = settle }, [settle])

  function receive(event: Receipt) {
    const { tradeNo, status } = event
    if (!tradeNo && status === 'success') return
    const current = active.current
    const pending = tradeNo ? confirming.current.get(tradeNo) : undefined
    const order = pending?.order ?? (current?.tradeNo === tradeNo ? current : null)
    if (!order) {
      const earlier = opening.current?.get(tradeNo)
      if (!earlier || (earlier.status === 'closed' && earlier.confirming && status !== 'closed')) {
        opening.current?.set(tradeNo, event)
      }
      return
    }
    if (pending?.reported && status === 'closed') return
    if (!pending) {
      active.current = null
      setPayment(null)
    }
    if (tradeNo) {
      if (status === 'closed' && event.confirming) confirming.current.set(tradeNo, { order, reported: true })
      else confirming.current.delete(tradeNo)
    }
    const result = { ...event, kind: order.kind, planName: order.planName }
    setResults(list => [result, ...list.filter(row => row.tradeNo !== tradeNo)])
    onSettle.current(order, event)
  }

  // 一次性事件不能跟着余额和订阅的重渲染反复退订、重订。
  useLayoutEffect(() => {
    let valid = true
    const stop = api.onAccountPaymentWindowTerminal(event => { if (valid) receive(event) })
    const stopSession = api.onAccountSessionChanged(next => {
      if (!next.authenticated || accountScope(next) !== scope) valid = false
    })
    return () => { valid = false; stop(); stopSession() }
  }, [api, scope])

  async function open(create: () => Promise<PendingPayment>, current: () => boolean) {
    const early = new Map<string | null, Receipt>()
    opening.current = early
    // results 是本次点击时看到的提示。核价期间才到的回执、开窗失败时的提示都要保留。
    const seen = new Set(results.filter(row => !row.confirming))
    try {
      const order = await create()
      if (!current()) return
      active.current = order
      setPayment(order)
      // 主进程打开新窗口后不再轮询旧单。保留仍在途的回执归属，旧提示改为到订单中核对。
      setResults(list => list.filter(row => !seen.has(row)).map(row => row.confirming ? { ...row, confirming: false } : row))
      const event = early.get(order.tradeNo)
      if (event) receive(event)
    } finally {
      if (opening.current === early) opening.current = null
    }
  }

  async function close() {
    const order = active.current
    await api.closeAccountPaymentWindow()
    // 有单号时，主进程通知与 close 的 IPC 返回顺序不固定。窗口已关，仍要接收该单的确认。
    if (!order || order !== active.current) return
    if (order.tradeNo) confirming.current.set(order.tradeNo, { order, reported: false })
    active.current = null
    setPayment(null)
  }

  return { payment, results, open, close, dismiss: (row: Result) => setResults(list => list.filter(item => item !== row)) }
}
