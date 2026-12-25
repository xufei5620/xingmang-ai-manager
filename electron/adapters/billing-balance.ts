import type { NewApiBalance } from '../new-api-client'
import { createBillingRefreshClock } from './billing-refresh-clock'
import { mapBillingError, rejectBilling, type BillingLease, type createBillingScope } from './billing-scope'

type BalanceSnapshot = NewApiBalance & { siteId: BillingLease['siteId'] }
type Flight = { lease: BillingLease; repeat: boolean; repeatOnError: boolean; result: Promise<BalanceSnapshot> }
type ReadRepeat = boolean | 'on-error'
export type BillingReadObservers = {
  onBalanceRead?(lease: BillingLease, balance: BalanceSnapshot): void
  onBalanceError?(lease: BillingLease, network: boolean): void
}

function projectBalance(lease: BillingLease, raw: NewApiBalance): BalanceSnapshot {
  return { siteId: lease.siteId, quota: raw.quota, usedQuota: raw.usedQuota, quotaPerUnit: raw.quotaPerUnit,
    quotaDisplayType: raw.quotaDisplayType, usdExchangeRate: raw.usdExchangeRate, displayAmount: raw.displayAmount }
}

// 一次主进程启动只交给一个宿主。界面监听器的增减不影响后台刷新。
export function createBillingBalance(
  scope: ReturnType<typeof createBillingScope>,
  getBalance: () => Promise<NewApiBalance>,
  observers: BillingReadObservers,
) {
  let flight: Flight | undefined
  let lastBalance: string | undefined
  let started = false
  let suspended = false
  let disposed = false
  const clock = createBillingRefreshClock(async reason => {
    const requested = scope.current()
    if (!requested || disposed || suspended || !scope.active(requested)) return
    const repeat: ReadRepeat = reason === 'activity' ? true : reason === 'online' ? 'on-error' : false
    await scope.run(() => read(requested, repeat), true)
  })

  function bind() {
    const lease = !disposed && started && !suspended ? scope.current() : null
    clock.bind(lease && scope.active(lease) ? JSON.stringify([lease.siteId, lease.userId, lease.sessionRevision]) : null)
  }

  function check(current: Flight) {
    if (current !== flight || (started && suspended)) rejectBilling('ACCOUNT_SWITCHED')
    scope.check(current.lease)
  }

  async function drain(current: Flight): Promise<BalanceSnapshot> {
    const { lease } = current
    try {
      // 付款等操作完成时，旧请求可能还没有返回。即使它失败也要补读，
      // 但不重新执行付款，也不把付款前的数据通知给界面。
      for (;;) {
        check(current)
        current.repeat = false
        current.repeatOnError = false
        let data: BalanceSnapshot
        try {
          data = projectBalance(lease, await getBalance())
        } catch (error) {
          check(current)
          if (current.repeat || current.repeatOnError) continue
          clock.onRead(false)
          try { observers.onBalanceError?.({ ...lease }, mapBillingError(error) === 'NETWORK_ERROR') } catch { /* 观察者不修改结果。 */ }
          if (current.repeat || current.repeatOnError) continue
          throw error
        }
        check(current)
        if (current.repeat) continue
        clock.onRead(true)
        try { observers.onBalanceRead?.({ ...lease }, { ...data }) } catch { /* 观察者不修改结果。 */ }
        check(current)
        if (current.repeat) continue
        const signature = JSON.stringify(data)
        if (signature !== lastBalance) {
          lastBalance = signature
          scope.emit(lease, { type: 'balance-changed', sessionRevision: lease.sessionRevision, balance: data })
        }
        check(current)
        if (!current.repeat) return data
      }
    } finally {
      if (flight === current) flight = undefined
    }
  }

  async function read(lease: BillingLease, repeat: ReadRepeat = false): Promise<BalanceSnapshot> {
    scope.check(lease)
    // 仅挂起付款窗口时，仍由账号工作门禁决定能否手动读取。
    if (started && suspended) rejectBilling('ACCOUNT_SWITCHED')
    if (flight && scope.active(flight.lease)) {
      if (repeat === true) flight.repeat = true
      else if (repeat === 'on-error') flight.repeatOnError = true
      return { ...await flight.result }
    }
    // 在发请求前就登记同一份 Promise，允许读取方同步触发其他订阅者。
    let start!: () => void
    const result = new Promise<BalanceSnapshot>((resolve, reject) => {
      start = () => { void drain(current).then(resolve, reject) }
    })
    const current: Flight = { lease, repeat: false, repeatOnError: false, result }
    flight = current
    start()
    return { ...await current.result }
  }

  function reset() {
    flight = undefined
    lastBalance = undefined
    clock.bind(null)
  }
  return {
    read, reset, bind,
    startBalanceRefresh() { started = true; bind() },
    setForeground: clock.setForeground,
    onOnline: clock.onOnline,
    onAccountUsageChanged(event: { scope: string }) {
      if (!started || disposed || suspended) return
      const lease = scope.current()
      if (!lease || !scope.active(lease)) return
      const realm = lease.siteId === 'xm' ? 'xm-account' : 'api-account'
      if (event.scope === `${realm}:${lease.userId}`) clock.onUsage()
    },
    suspend() { suspended = true; flight = undefined; bind() },
    resume() { suspended = false; bind() },
    dispose() { disposed = true; flight = undefined; clock.dispose() },
  }
}
