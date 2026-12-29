import type { OrderPaymentMethod } from '../orders/orders-view'
import type { RecordsFailure } from '../records/RecordParts'
import { formatMoney, type Currency } from '../records/money'

export type AmountChoice = number | 'custom'

export interface TopupMethod {
  id: string
  label: string
  mark: OrderPaymentMethod
  minimum: number
  /** 收多少、什么币种、到账多少都要到付款页才说得准，页面上的报价不是它的。 */
  pricedOnPage?: boolean
}

/** 实付只能等报价。到账和其中的赠送按充值规则算，不用等实付，也不能从实付倒推。 */
export type TopupQuote = { bonus?: number | null; payableUnknown?: boolean } & (
  | { status: 'loading'; credited?: number | null }
  | (RecordsFailure & { credited?: number | null; previous?: number })
  | { status: 'ready'; payable: number; credited: number | null; checking?: boolean }
)

const mostCustomDigits = 5

/** 只去掉不是数字的东西。小数点、多出来的位数都原样留着：悄悄改掉，8.5 就成了 85。 */
export function cleanCustomAmount(text: string): string {
  return text.replace(/[。．]/g, '.').replace(/[^\d.]/g, '').replace(/^0+(?=\d)/, '').slice(0, 12)
}

/** 填的数为什么不能用；能用或者还没填就是 null。 */
export function findCustomAmountProblem(choice: AmountChoice | null, customText: string): string | null {
  if (choice !== 'custom' || customText === '') return null
  if (!/^\d+$/.test(customText)) return '只能填整数'
  return customText.length > mostCustomDigits ? '金额过大' : null
}

/** 没选、没填、填得不对都是 null。 */
export function resolveTopupAmount(choice: AmountChoice | null, customText: string): number | null {
  if (findCustomAmountProblem(choice, customText) !== null) return null
  const amount = choice === 'custom' ? Number(customText) : choice
  return amount !== null && Number.isSafeInteger(amount) && amount > 0 ? amount : null
}

export function formatTidyMoney(value: number, currency: Currency): string {
  return formatMoney(value, currency, Number.isInteger(value) ? 0 : 2)
}

function describePrice(quote: TopupQuote): string | null {
  if (quote.status === 'ready') return `${quote.checking ? '上次报价' : '支付'} ${formatTidyMoney(quote.payable, 'CNY')}`
  if (quote.status === 'failed' && quote.previous !== undefined) return `上次报价 ${formatTidyMoney(quote.previous, 'CNY')}`
  return null
}

/** 付多少、到账多少。到账算不准就不写，不拿估的数给客户看。 */
export function describeTopupResult(quote: TopupQuote, creditedCurrency: Currency): string | null {
  if (quote.status !== 'ready' || quote.payableUnknown || quote.credited === null) return null
  return `${describePrice(quote)}，到账 ${formatTidyMoney(quote.credited, creditedCurrency)}`
}

/** 一个档位读出来的话：付多少、到账多少、送多少。应付还没读到时先不说，说不准的照实说。 */
export function describeTier(label: string, quote: TopupQuote | undefined, creditedCurrency: Currency): string {
  if (!quote) return label
  if (quote.payableUnknown) return `${label}，以付款页为准`
  const { credited, bonus } = quote
  return [
    describePrice(quote) ?? (credited == null ? label : null),
    credited == null ? null : `到账 ${formatTidyMoney(credited, creditedCurrency)}`,
    bonus == null ? null : `送 ${formatTidyMoney(bonus, creditedCurrency)}`,
  ].filter((part) => part !== null).join('，')
}

export type TopupStep =
  | { kind: 'enter-amount'; label: string }
  | { kind: 'blocked'; label: string }
  | { kind: 'working'; label: string }
  | { kind: 'retry-quote'; label: string }
  | { kind: 'pay'; label: string }

export interface TopupStepInput {
  amount: number | null
  /** 自己填的数用不了的原因。 */
  problem: string | null
  minimum: number
  method: TopupMethod | null
  quote: TopupQuote
  paying: boolean
  currency: Currency
}

/** 历史账号有些档位只能试算，真正的币种和金额要到付款页才知道。 */
export function resolveTopupStep({ amount, problem, minimum, method, quote, paying, currency }: TopupStepInput): TopupStep {
  if (paying) return { kind: 'working', label: '正在下单' }
  if (problem !== null) return { kind: 'blocked', label: problem }
  if (amount === null) return { kind: 'enter-amount', label: '请输入金额' }
  const least = Math.max(minimum, method?.minimum ?? 0)
  if (amount < least) return { kind: 'blocked', label: `最低充值 ${quote.payableUnknown ? least : formatTidyMoney(least, currency)}` }
  if (!method) return { kind: 'blocked', label: '请选择支付方式' }
  if (quote.status === 'loading') return { kind: 'working', label: '正在获取金额' }
  if (quote.status === 'failed') return { kind: 'retry-quote', label: '重新获取金额' }
  return { kind: 'pay', label: quote.payableUnknown ? '去付款页确认' : `立即支付 ${formatTidyMoney(quote.payable, 'CNY')}` }
}
