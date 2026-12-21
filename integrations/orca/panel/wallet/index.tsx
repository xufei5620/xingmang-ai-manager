import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { ArrowUpRight, ChevronLeft, ChevronRight, RefreshCw, Search } from 'lucide-react'
import type { AccountBalance, AccountSessionState, AccountTopupOrdersPage } from '../../../../electron/ipc-contract'
import { accountScope, accountSiteId, accountSupports } from '../../../../src/renderer-v2/account-context'
import { formatClockTime } from '../../../../src/renderer-v2/calendar-time'
import { paymentMethodLabel } from '../../../../src/renderer-v2/features/account/payment-method-label'
import { usageNumber } from '../../../../src/renderer-v2/features/account/usage-detail-view'
import { orderStates } from '../../../../src/renderer-v2/registry/business'
import { createWalletPayments, matchingOrder, orderQuery, type WalletAttempt } from './checkout'
import { buildUsageQuery, orderMoney, orderTitle, pageSize, quotaCost, usageRow, walletDollars, type UsageDays, type WalletApi } from './state'
import { Topup } from './Topup'
import { useWalletRead } from './use-wallet-read'
import './wallet.css'
import './integrated.css'

export { AccountStrip } from './AccountStrip'
export type { WalletApi } from './state'

interface WalletProps {
  api: WalletApi
  session: AccountSessionState
}

const payments = createWalletPayments()

interface RechargeProps extends WalletProps {
  onBalanceChanged: () => void
}

export function RechargePanel(props: RechargeProps) {
  const { session } = props
  if (!session.authenticated || !session.account || session.restoring) return (
    <div className="xm-wallet xm-recharge" role="status">{session.restoring ? '正在恢复账号…' : '登录后可充值。'}</div>
  )
  return <RechargeWorkspace key={accountScope(session)} {...props} />
}

function RechargeWorkspace({ api, session, onBalanceChanged }: RechargeProps) {
  const { scope, attempt, balance, username, billing } = useWallet(api, session)
  const refreshBalance = useCallback(() => {
    balance.reload()
    onBalanceChanged()
  }, [balance.reload, onBalanceChanged])
  return (
    <div className="xm-wallet xm-recharge">
      <section className="xm-wallet-row xm-wallet-summary" aria-label="账户余额">
        <div>
          <div className="xm-wallet-balance-label">可用余额</div>
          <strong className="xm-wallet-amount" aria-live="polite">{walletDollars(balance.data?.displayAmount)}</strong>
          {balance.failed && <p role="alert" className="xm-wallet-warning">余额读取失败，请重试。</p>}
        </div>
        <button type="button" className="xm-wallet-quiet" disabled={balance.loading} onClick={refreshBalance}>
          <RefreshCw size={15} aria-hidden="true" />{balance.loading ? '正在读取…' : balance.failed ? '重试' : '刷新余额'}
        </button>
      </section>
      {!billing && <p role="status">当前账号暂不支持在客户端充值。</p>}
      {billing && !attempt && (
        <Topup api={api} scope={scope} account={username} submit={(quote) => void payments.submit(api, scope, quote)} />
      )}
      {billing && (
        <Orders key={attempt?.state ?? 'history'} api={api} session={session} attempt={attempt}
          refreshBalance={refreshBalance} />
      )}
    </div>
  )
}

export function WalletPanel({ api, session }: WalletProps) {
  if (!session.authenticated || !session.account) return (
    <div className="xm-wallet" role="status">{session.restoring ? '正在恢复账号…' : '登录后可查看余额和用量。'}</div>
  )
  return <WalletWorkspace key={accountScope(session)} api={api} session={session} />
}

function useWallet(api: WalletApi, session: AccountSessionState) {
  const scope = accountScope(session)
  const attempt = useSyncExternalStore(payments.subscribe, () => payments.get(scope), () => undefined)
  const billing = accountSupports(session, 'supportsBilling')
  const balance = useWalletRead(useCallback(() => api.getAccountBalance(), [api]))
  const username = session.account?.username || `账号 ${session.account?.userId}`
  return { scope, attempt, billing, balance, username }
}

function WalletWorkspace({ api, session }: WalletProps) {
  const { scope, attempt, balance, username, billing } = useWallet(api, session)
  const usage = accountSupports(session, 'supportsUsage')
  const [topup, setTopup] = useState(false)
  const [tab, setTab] = useState<'usage' | 'orders'>(usage && !attempt ? 'usage' : 'orders')
  const orders = billing && (!usage || tab === 'orders')
  return (
    <div className="xm-wallet">
      <section className="xm-wallet-row xm-wallet-summary" aria-label="账户余额">
        <div>
          <div className="xm-wallet-balance-label">
            可用余额
            <button type="button" aria-label="刷新余额" className="xm-wallet-quiet"
              onClick={balance.reload} disabled={balance.loading}><RefreshCw size={14} aria-hidden="true" /></button>
          </div>
          <strong className="xm-wallet-amount" aria-live="polite">{walletDollars(balance.data?.displayAmount)}</strong>
          {balance.failed && <p role="alert" className="xm-wallet-warning">余额读取失败，请刷新。</p>}
          {balance.loading && <small role="status">正在读取余额…</small>}
        </div>
        {billing && !attempt && !topup && (
          <button type="button" className="xm-wallet-primary" onClick={() => setTopup(true)}>
            余额充值<ArrowUpRight size={16} aria-hidden="true" />
          </button>
        )}
        {billing && attempt && !orders && <button type="button" onClick={() => setTab('orders')}>查看本次订单</button>}
      </section>
      {billing && !attempt && topup && (
        <Topup api={api} scope={scope} account={username} cancel={() => setTopup(false)}
          submit={(quote) => {
            void payments.submit(api, scope, quote)
            setTopup(false)
            setTab('orders')
          }} />
      )}
      {billing && usage && (
        <div className="xm-wallet-tabs" role="group" aria-label="账单类型">
          <button type="button" aria-pressed={!orders} onClick={() => setTab('usage')}>用量明细</button>
          <button type="button" aria-pressed={orders} onClick={() => setTab('orders')}>我的订单</button>
        </div>
      )}
      {usage && !orders && <Usage api={api} session={session} balance={balance.data} />}
      {billing && (orders || attempt) && (
        <div hidden={!orders}>
          <Orders key={attempt?.state ?? 'history'} api={api} session={session} attempt={attempt}
            refreshBalance={balance.reload} />
        </div>
      )}
      {!usage && !billing && <p>当前账号暂不支持在客户端查看明细和充值。</p>}
    </div>
  )
}

function Time({ value }: { value: string }) {
  const time = Date.parse(value)
  if (!Number.isFinite(time)) return <>—</>
  return <time dateTime={value} title={new Date(time).toLocaleString('zh-CN', { hour12: false })}>{formatClockTime(time, Date.now())}</time>
}

function Pagination({ page, total, change }: { page: number; total: number; change: (page: number) => void }) {
  const pages = Math.max(1, Math.ceil(total / pageSize))
  if (page === 1 && pages === 1) return null
  return (
    <div className="xm-wallet-actions xm-wallet-pages">
      <button type="button" aria-label="上一页" onClick={() => change(page - 1)} disabled={page === 1}><ChevronLeft size={15} aria-hidden="true" /></button>
      <span>{page} / {pages}</span>
      <button type="button" aria-label="下一页" onClick={() => change(page + 1)} disabled={page >= pages}><ChevronRight size={15} aria-hidden="true" /></button>
    </div>
  )
}

function Usage({ api, session, balance }: WalletProps & { balance?: AccountBalance }) {
  const [days, setDays] = useState<UsageDays>(7)
  const [page, setPage] = useState(1)
  const usage = useWalletRead(useCallback(() => api.getAccountUsage(buildUsageQuery(session, days, page)), [api, session, days, page]))
  return (
    <section className="xm-wallet-records" aria-label="用量明细">
      <div className="xm-wallet-row">
        <div className="xm-wallet-totals">
          <span>本期花费 <strong>{quotaCost(usage.data?.stats.quota, balance)}</strong></span>
          <small>{usage.data ? `共 ${usageNumber(usage.data.total)} 条记录` : ''}</small>
        </div>
        <div className="xm-wallet-actions">
          <select value={days} aria-label="用量统计时间" onChange={(event) => {
            const next = Number(event.target.value)
            if (next === 1 || next === 7 || next === 30) { setDays(next); setPage(1) }
          }}>
            <option value="1">今天</option>
            <option value="7">近 7 天</option>
            <option value="30">近 30 天</option>
          </select>
          <button type="button" disabled={usage.loading} onClick={usage.reload} aria-label="刷新用量"><RefreshCw size={14} aria-hidden="true" /></button>
        </div>
      </div>
      {usage.loading && <p role="status">正在读取用量…</p>}
      {usage.failed && <p role="alert">无法读取用量。<button type="button" onClick={usage.reload}>重试</button></p>}
      {usage.data && (
        <>
          {usage.data.records.length ? (
            <ul className="xm-wallet-list">
              {usage.data.records.map((row) => {
                const { cost, status } = usageRow(row, balance)
                return (
                  <li key={row.id}>
                    <div><strong>{row.modelName || status}</strong><small><Time value={row.createdAt} /></small></div>
                    <div className="xm-wallet-counts">
                      {(row.type === 2 || row.type === 5) && <small>输入 {usageNumber(row.promptTokens)} · 输出 {usageNumber(row.completionTokens)}</small>}
                      {row.tokenName && <small>{row.tokenName}</small>}
                    </div>
                    <div className="xm-wallet-end"><strong>{cost}</strong><small className={row.type === 5 ? 'xm-wallet-warning' : undefined}>{status}</small></div>
                  </li>
                )
              })}
            </ul>
          ) : <p>这段时间没有用量记录。</p>}
          <Pagination page={page} total={usage.data.total} change={setPage} />
        </>
      )}
    </section>
  )
}

interface OrdersProps extends WalletProps {
  attempt?: WalletAttempt
  refreshBalance: () => void
}

function Orders({ api, session, attempt, refreshBalance }: OrdersProps) {
  const [page, setPage] = useState(1)
  const [search, setSearch] = useState('')
  const [keyword, setKeyword] = useState('')
  const historical = accountSiteId(session) === 'solov-api'
  const orders = useWalletRead(useCallback(async () => {
    if (attempt?.state === 'opening') return null
    return api.getAccountTopupOrders(orderQuery(attempt, page, keyword))
  }, [api, attempt, page, keyword]))
  const scope = accountScope(session)
  const tradeNo = attempt?.tradeNo
  useEffect(() => {
    if (!tradeNo || !api.onAccountPaymentWindowTerminal) return
    // 回执只触发只读查单，关窗、付款页提示、其他订单的事件都不能直接判为到账。
    return api.onAccountPaymentWindowTerminal((event) => {
      if (event.tradeNo === tradeNo) orders.reload()
    })
  }, [api, tradeNo, orders.reload])
  if (attempt?.state === 'opening') return <p role="status">正在创建订单并打开支付窗口…</p>
  return (
    <section className="xm-wallet-records" aria-label="我的订单">
      {attempt && <Receipt attempt={attempt} orders={orders.data ?? undefined} refreshBalance={refreshBalance}
        dismiss={() => payments.dismiss(scope, attempt)} />}
      <div className="xm-wallet-row">
        <h3>{attempt?.tradeNo ? '本次订单' : '我的订单'}</h3>
        <form className="xm-wallet-actions" onSubmit={(event) => {
          event.preventDefault()
          if (keyword === search.trim() && page === 1) orders.reload()
          else { setKeyword(search.trim()); setPage(1) }
        }}>
          {!attempt && (
            <>
              <input type="search" aria-label="订单号" maxLength={128} placeholder="搜索订单号" value={search} onChange={(event) => {
                const text = event.currentTarget.value
                setSearch(text)
                if (!text) { setKeyword(''); setPage(1) }
              }} />
              <button type="submit" disabled={orders.loading} aria-label="搜索订单"><Search size={15} aria-hidden="true" /></button>
            </>
          )}
          <button type="button" disabled={orders.loading} onClick={orders.reload}>
            <RefreshCw size={14} aria-hidden="true" />{attempt ? '查询支付结果' : '刷新'}
          </button>
        </form>
      </div>
      {orders.loading && <p role="status">正在查询订单…</p>}
      {orders.failed && <p role="alert">订单查询失败。{attempt && '请先核对支付结果，不要重复付款。'}<button type="button" onClick={orders.reload}>重新查询</button></p>}
      {orders.data && (
        <>
          {orders.data.orders.length ? (
            <ul className="xm-wallet-list">
              {orders.data.orders.map((order) => (
                <li key={order.id}>
                  <div><strong>{orderTitle(order, historical)}</strong><small><Time value={order.createdAt} /></small></div>
                  <div className="xm-wallet-counts">
                    <small>{paymentMethodLabel({ name: '', type: order.paymentMethod })}</small>
                    <small className="xm-wallet-trade">{order.tradeNo}</small>
                  </div>
                  <div className="xm-wallet-end">
                    <strong>{orderMoney(order)}</strong>
                    <small className={order.status === 'failed' ? 'xm-wallet-warning' : undefined}>{orderStates[order.status]?.label ?? '待确认'}</small>
                  </div>
                </li>
              ))}
            </ul>
          ) : <p>{attempt ? '暂未查到订单，请稍后再查。' : keyword ? '未找到该订单。' : '暂无订单。'}</p>}
          <Pagination page={page} total={orders.data.total} change={setPage} />
        </>
      )}
    </section>
  )
}

function Receipt({ attempt, orders, refreshBalance, dismiss }: {
  attempt: WalletAttempt
  orders?: AccountTopupOrdersPage
  refreshBalance: () => void
  dismiss: () => void
}) {
  const [reviewed, setReviewed] = useState<AccountTopupOrdersPage>()
  const checked = Boolean(orders && reviewed === orders)
  const refreshed = useRef(false)
  const status = matchingOrder(attempt, orders)?.status
  const confirmed = status === 'success' || status === 'failed' || status === 'expired'
  const rejected = attempt.state === 'rejected'
  useEffect(() => {
    if (status === 'success' && !refreshed.current) {
      refreshed.current = true
      refreshBalance()
    }
  }, [status, refreshBalance])
  return (
    <div className="xm-wallet-box xm-wallet-receipt">
      <h3 role="status">
        {rejected ? '支付未能开始' : confirmed ? orderStates[status].label : status === 'pending' ? '等待支付结果' : '充值结果待确认'}
      </h3>
      <p>{attempt.quote.methodLabel} · 预计实付 {attempt.quote.paid} · 预计到账 {attempt.quote.credited}</p>
      {attempt.tradeNo && <p className="xm-wallet-trade">订单号 {attempt.tradeNo}</p>}
      {rejected ? <p>{attempt.message}</p> : !confirmed && (
        <>
          <p>{attempt.tradeNo ? '付款后请查询支付结果。' : '未收到可核对的订单号，请查看最近订单和支付记录。'}已付款请勿重复支付。</p>
          {orders && <label className="xm-wallet-check">
            <input type="checkbox" checked={checked} onChange={(event) => setReviewed(event.currentTarget.checked ? orders : undefined)} />
            我已核对订单和支付记录，确认可以结束本次查询
          </label>}
        </>
      )}
      <button type="button" disabled={!rejected && !confirmed && !(orders && checked)} onClick={dismiss}>
        {confirmed || rejected ? '返回账单' : '结束本次查询'}
      </button>
    </div>
  )
}
