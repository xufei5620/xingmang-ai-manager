import { useState } from 'react'
import type { SubscriptionBillingPreference } from '../../../../core/billing-contract'
import emptyBird from '../../../assets/illustrations/empty-bird.png'
import { classNames } from '../../../ui/class-names'
import { Button, Segmented } from '../../../ui/controls'
import { Icon } from '../../../ui/Icon'
import { RecentOrders } from '../orders/OrderRow'
import type { OrderRecord } from '../orders/orders-view'
import { MethodPicker, PayPanel, type MethodOption } from '../purchase/PurchaseParts'
import type { Day } from '../records/calendar'
import { formatMoney, type Currency } from '../records/money'
import { ReadNotice, RecordsFailed, RecordsSkeleton, Working, type RecordsFailure } from '../records/RecordParts'
import { SettingsPage } from '../../../app/SettingsDialog'
import { SettingsSubdialog } from '../SettingsSubdialog'
import { SettingsHeading } from '../records/SettingsRows'
import { billingPreferences, describeChargeSource, describeEndDay, describePlanQuota, describeSubscriptionEnd, resolveSubscriptionPhase, type CurrentSubscription, type PlanQuota } from './subscription-view'
import '../records/records.css'
import './subscription.css'

/** 编号是 `balance` 的就是用余额付，其余照站点返回的来。 */
export type PlanPaymentMethod = Pick<MethodOption, 'id' | 'label' | 'mark'>
export const balancePaymentId = 'balance'

export interface PlanOption {
  id: string
  /** 名字照站点返回的写，不自己编等级。 */
  title: string
  price: number
  priceCurrency: Currency
  /** 例如“/ 月”，见 describePlanPeriod。 */
  periodLabel: string
  quota: PlanQuota
  /** 现在买能用到哪天。算不准就传 null，不写日期。 */
  validUntil: Day | null
  /** 对客户来说这次是新买、续订还是换套餐，由取数的那一层按站点的规则定。 */
  purchase: 'buy' | 'renew' | 'switch'
  paymentMethods: ReadonlyArray<PlanPaymentMethod>
}

export type SubscriptionData =
  | { status: 'loading' }
  | RecordsFailure
  | {
      status: 'ready'
      plans: ReadonlyArray<PlanOption>
      subscriptions: ReadonlyArray<CurrentSubscription>
      /** 站点不支持改扣费顺序时是 null，整块不画。 */
      preference: SubscriptionBillingPreference | null
      preferenceStatus?: 'saving' | 'checking' | 'unverified'
      preferenceFailure?: string
      recentOrders: ReadonlyArray<OrderRecord>
    }

export interface SubscriptionPageProps {
  data: SubscriptionData
  today: Day
  /** 额度和余额用的货币。 */
  quotaCurrency: Currency
  /** 没读到余额传 null，写“—”，也不能用余额付。 */
  balance: number | null
  selectedPlanId: string | null
  paymentMethodId: string | null
  /** 正在下单，按钮先不让再点。 */
  paying: boolean
  refreshing?: boolean
  readFailure?: string
  /** 已确认买成，但列表里还没有这次购买。 */
  missingPurchase?: boolean
  onSelectPlan(id: string): void
  onSelectPaymentMethod(id: string): void
  onPreferenceChange(preference: SubscriptionBillingPreference): void
  onPay(plan: PlanOption, methodId: string): void
  onRecharge(): void
  onShowOrders(): void
  onOpenOrder(order: OrderRecord): void
  onContinuePayment(order: OrderRecord): void
  onRetry(): void
}

const purchaseLabels = { buy: '立即支付', renew: '续订', switch: '更换套餐' } as const

function formatPrice({ price, priceCurrency }: Pick<PlanOption, 'price' | 'priceCurrency'>): string {
  return formatMoney(price, priceCurrency, Number.isInteger(price) ? 0 : 2)
}

function SubscriptionCard({ subscription, source, today, currency }: { subscription: CurrentSubscription; source: string | null; today: Day; currency: Currency }) {
  const phase = resolveSubscriptionPhase(subscription, today)
  const { quota, usedAmount, planTitle } = subscription
  const limit = typeof quota.amount === 'number' ? quota.amount : null
  const period = quota.resetPeriod === 'monthly' ? '本月' : ''
  return (
    <div className={classNames('rec-card plan-current', phase)}>
      <span className="plan-mark"><Icon name={phase === 'ended' ? 'calendar-x-2' : 'badge-check'} size={22} /></span>
      <div className="plan-current-name"><b>{planTitle}</b><small>{describeSubscriptionEnd(subscription, phase, today)}</small></div>
      {phase === 'ended'
        ? <span className="plan-current-note">{source}</span>
        : (
            <div className="plan-current-usage">
              <div>
                <span>{phase === 'exhausted' ? `${period}额度已用完${source === null ? '' : `，${source}`}` : usedAmount === null ? '已使用 —' : `${period}已使用 ${formatMoney(usedAmount, currency)}`}</span>
                <small>{quota.amount === 'unlimited' ? '不限量' : limit === null ? '' : `${phase === 'exhausted' ? `${period}额度共` : '共'} ${formatMoney(limit, currency, Number.isInteger(limit) ? 0 : 2)}`}</small>
              </div>
              {limit !== null && limit > 0 && usedAmount !== null && <span className="plan-progress"><i style={{ width: `${Math.min(100, usedAmount / limit * 100)}%` }} /></span>}
            </div>
          )}
    </div>
  )
}

export function SubscriptionPage({ data, today, quotaCurrency, balance, selectedPlanId, paymentMethodId, paying, refreshing, readFailure, missingPurchase, onSelectPlan, onSelectPaymentMethod, onPreferenceChange, onPay, onRecharge, onShowOrders, onOpenOrder, onContinuePayment, onRetry }: SubscriptionPageProps) {
  const [confirming, setConfirming] = useState<{ plan: PlanOption; method: PlanPaymentMethod } | null>(null)
  if (data.status === 'loading') return <SettingsPage section="subscription"><RecordsSkeleton rows={8} /></SettingsPage>
  if (data.status === 'failed') return <SettingsPage section="subscription"><RecordsFailed message={data.message} onRetry={onRetry} /></SettingsPage>
  const { plans, subscriptions, preference, preferenceStatus, preferenceFailure, recentOrders } = data
  const checking = preferenceStatus === 'checking'
  const confirmed = preferenceStatus ? null : preference
  const current = subscriptions.map((subscription) => <SubscriptionCard key={subscription.id} subscription={subscription} source={describeChargeSource(subscription, subscriptions, confirmed, today)} today={today} currency={quotaCurrency} />)
  const chosenPreference = billingPreferences.find(({ value }) => value === preference)
  const settings = (
    <>
      {preference !== null && subscriptions.length > 0 && (
        <>
          <SettingsHeading>扣费顺序</SettingsHeading>
          <div className="rec-card plan-preference">
            <span role="status">
              {checking || preferenceStatus === 'unverified'
                ? <>
                    <span>还没核实，暂显示上次设置。{!checking && preferenceFailure}</span>
                    <Button small disabled={checking} onClick={onRetry}>{checking ? '正在核对' : '重新核对'}</Button>
                  </>
                : preferenceStatus === 'saving' ? '正在保存扣费顺序' : chosenPreference?.description}
            </span>
            <Segmented label="扣费顺序" options={billingPreferences} value={preference} onChange={onPreferenceChange} />
          </div>
        </>
      )}
      <ReadNotice message={readFailure} onRetry={onRetry} />
      <RecentOrders title="订阅记录" orders={recentOrders} today={today} onShowAll={onShowOrders} onOpenOrder={onOpenOrder} onContinuePayment={onContinuePayment} />
    </>
  )
  if (plans.length === 0) {
    return (
      <SettingsPage section="subscription">
        {current}
        <div className="rec-card plan-none"><img src={emptyBird} height={150} alt="" /><b>暂无可购买的套餐</b>{subscriptions.length === 0 && <span>没有套餐也能使用，按用量从余额扣费</span>}<Button onClick={onRecharge}>余额充值</Button></div>
        {settings}
      </SettingsPage>
    )
  }

  const plan = plans.find(({ id }) => id === selectedPlanId) ?? null
  // 价格和余额不是同一种货币时够不够由站点算，这里不换算、不拦。
  const canAfford = plan !== null && balance !== null && (plan.priceCurrency !== quotaCurrency || balance >= plan.price)
  const method = plan?.paymentMethods.find(({ id }) => id === paymentMethodId && (id !== balancePaymentId || canAfford)) ?? null
  const missing = plan !== null && balance !== null && plan.priceCurrency === quotaCurrency && plan.paymentMethods.some(({ id }) => id === balancePaymentId) ? plan.price - balance : 0
  return (
    <SettingsPage section="subscription">
      {current}
      <div className="purchase">
        <div className="rec-card purchase-choices">
          <b id="plan-title">选择套餐</b>
          <div className="plan-list" role="radiogroup" aria-labelledby="plan-title">
            {plans.map(({ id, title, price, priceCurrency, periodLabel, quota }) => (
              <button key={id} type="button" role="radio" aria-checked={id === selectedPlanId} className="plan-option" onClick={() => onSelectPlan(id)}>
                <span>{title}</span>
                <b>{formatPrice({ price, priceCurrency })}{periodLabel && <small>{periodLabel}</small>}</b>
                <em>{describePlanQuota(quota, quotaCurrency)}</em>
              </button>
            ))}
          </div>
          <MethodPicker
            options={((plan ?? plans[0])?.paymentMethods ?? []).map((option) => ({
              ...option,
              ...(option.id === balancePaymentId && {
                note: balance === null ? '—' : formatMoney(balance, quotaCurrency),
                ...(!canAfford && { blockedReason: balance === null ? '余额还没读到' : '余额不足' }),
              }),
            }))}
            value={method?.id ?? null}
            onChange={onSelectPaymentMethod}
          />
          {missing > 0 && <div className="plan-short"><span>余额不足，还差 {formatMoney(Math.ceil(missing * 100) / 100, quotaCurrency)}</span><button type="button" onClick={onRecharge}>去充值</button></div>}
        </div>
        <PayPanel
          title={plan?.title ?? '请选择套餐'}
          value={plan ? formatPrice(plan) : '—'}
          rows={[]}
          result={{ label: '有效期至', value: plan?.validUntil ? describeEndDay(plan.validUntil, today) : '—' }}
          disabled={!plan || !method || paying}
          note={missingPurchase && !paying ? '已购买此套餐，订阅列表暂未更新。' : undefined}
          onPay={() => {
            if (!plan || !method || paying) return
            if (missingPurchase) setConfirming({ plan, method })
            else onPay(plan, method.id)
          }}
        >
          {paying ? <Working label={refreshing ? '正在更新订阅' : '正在下单'} /> : !plan ? '请选择套餐' : !method ? '请选择支付方式' : `${purchaseLabels[plan.purchase]} ${formatPrice(plan)}`}
        </PayPanel>
      </div>
      {missingPurchase && !paying && confirming && confirming.plan === plan && confirming.method === method && (
        <SettingsSubdialog
          label="确认再次付款" width={460} top={206} className="small" onClose={() => setConfirming(null)}
          footer={<>
            <Button onClick={() => { setConfirming(null); onPay(plan, method.id) }}>仍要付款</Button>
            <Button variant="primary" onClick={() => setConfirming(null)}>先不付款</Button>
          </>}
        >
          <h2>要再买一份吗？</h2>
          <p className="settings-lead">上次已用余额购买「{plan.title}」，订阅列表暂未更新。继续将用{method.label}再付 {formatPrice(plan)}。</p>
        </SettingsSubdialog>
      )}
      {settings}
    </SettingsPage>
  )
}
