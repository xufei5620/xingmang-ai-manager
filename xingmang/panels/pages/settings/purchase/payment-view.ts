import type { OrderPaymentMethod } from '../orders/orders-view'
import { formatMoney, type Currency } from '../records/money'

/**
 * waiting：支付窗口开着。
 * confirming：窗口关了，正在查这一单付没付成；关窗口不等于没付。
 * crediting：站点说钱已经收到，正在入账。不能再付一次。
 * unconfirmed：查了一段时间还没结果，要客户自己再查。
 * review：站点入账没成，分不清钱收没收到，要客服核对。
 * expired：过了支付时间，站点说这一单没付成。
 */
export type PaymentStage = 'waiting' | 'confirming' | 'crediting' | 'unconfirmed' | 'review' | 'success' | 'failed' | 'expired'

export interface PaymentRecord {
  stage: PaymentStage
  method: OrderPaymentMethod
  /** 付款方式的名字，照站点返回的写。 */
  methodLabel: string
  /** 实付和币种要一起读到，缺一就以付款页为准。 */
  payable: number | null
  payableCurrency: Currency | null
  /** 有报价就核对差额，没有报价表示上一笔刚有了新结果。 */
  confirmation?: { quoted: { amount: number; currency: Currency | null } | null }
  tradeNo: string | null
  purpose:
    | {
        kind: 'topup'
        /** 到账多少。没读到是 null。 */
        credited: number | null
        /** 到账里有多少是送的。没有送、没读到都不给。 */
        bonus?: number
        currency: Currency
        /** 到账后重新读到的余额。还没读到是 null，不自己加。 */
        newBalance: number | null
      }
    | { kind: 'subscription'; planTitle: string; quotaLabel: string; quota: string; endsLabel: string | null }
}

export interface PaymentText {
  title: string
  description: string
}

function describeBonus(currency: Currency, bonus = 0): string {
  return bonus > 0 ? `，含赠送 ${formatMoney(bonus, currency)}` : ''
}

/** 到账多少、其中送了多少。 */
export function describeCredited(credited: number, currency: Currency, bonus = 0): string {
  return `${formatMoney(credited, currency)}${describeBonus(currency, bonus)}`
}

export function describeExpectedCredit({ stage, payable, payableCurrency, purpose }: PaymentRecord): string | null {
  if (stage !== 'waiting' || payable === null || payableCurrency === null || purpose.kind !== 'topup' || purpose.credited === null) return null
  return `预计到账 ${describeCredited(purpose.credited, purpose.currency, purpose.bonus)}`
}

export function describePayable({ method, payable, payableCurrency }: PaymentRecord): string {
  if (payable === null || payableCurrency === null) return method === 'balance' ? '—' : '以付款页为准'
  return formatMoney(payable, payableCurrency)
}

export function describeConfirmation({ confirmation, payable, payableCurrency }: PaymentRecord): PaymentText {
  const quoted = confirmation?.quoted
  if (!quoted) return { title: '请确认是否继续支付', description: '上一笔付款有了新结果。新订单已保留，请核对后再支付。' }
  const title = '应付金额已变化'
  if (!quoted.currency) return { title, description: '暂时无法核对原报价，请在付款页确认金额和币种。' }
  const original = `原报价 ${formatMoney(quoted.amount, quoted.currency)}`
  if (payable === null || !payableCurrency) return { title, description: `${original}，请在付款页确认金额和币种。` }
  if (payableCurrency !== quoted.currency && payable === quoted.amount) {
    const currency = payableCurrency === 'CNY' ? '人民币' : '美元'
    return { title: `本单按${currency}收取 ${formatMoney(payable, payableCurrency)}`, description: `${original}，请核对后再支付。` }
  }
  if (quoted.currency !== payableCurrency) return { title, description: `${original}，币种已变，请核对后再支付。` }
  // 两个金额先各自取到分，差额和客户眼前的两个数一致。
  const cents = Math.round(payable * 100) - Math.round(quoted.amount * 100)
  const difference = cents === 0 ? '请核对后再支付' : `${cents > 0 ? '多付' : '少付'} ${formatMoney(Math.abs(cents) / 100, payableCurrency)}`
  return { title, description: `${original}，${difference}。` }
}

/** 只有站点明确说没付成，才写失败、才给“重新支付”，不然客户会多付一次。 */
export function canPayAgain(stage: PaymentStage): boolean {
  return stage === 'failed' || stage === 'expired'
}

export function describePayment({ stage, method, methodLabel, purpose, confirmation }: PaymentRecord): PaymentText {
  const arrival = purpose.kind === 'topup' ? '确认后余额将自动更新' : '确认后订阅将自动开通'
  switch (stage) {
    case 'waiting': return { title: `等待${methodLabel}付款`, description: '请在支付窗口中完成付款' }
    case 'confirming': return { title: '正在确认', description: `支付窗口已关闭。如已付款，${arrival}` }
    case 'crediting': return { title: '已收到付款', description: `正在入账，${purpose.kind === 'topup' ? '完成后余额将自动更新' : '完成后订阅将自动开通'}，请勿重复支付` }
    case 'review': return method === 'balance' ? { title: '暂未确认开通', description: '余额可能已经扣除，请核对订阅和余额，不要重复购买' } : { title: '暂未确认到账', description: '如已付款，请联系客服核对，不要重复支付' }
    case 'unconfirmed': {
      if (!confirmation) return { title: '暂未确认到账', description: `如已付款，${arrival}` }
      const { quoted } = confirmation
      const original = quoted?.currency ? `原报价 ${formatMoney(quoted.amount, quoted.currency)}。` : ''
      return { title: '尚未打开支付窗口', description: `${original}请先核对订单状态，再决定是否另行支付。` }
    }
    case 'failed': return { title: '支付失败', description: '如已扣款，请先联系客服，不要重复支付' }
    case 'expired': return { title: '支付已超时', description: '如已扣款，请先联系客服，不要重复支付' }
    case 'success': {
      if (purpose.kind === 'subscription') return { title: `${purpose.planTitle} 已开通`, description: purpose.endsLabel ?? '' }
      const { credited, currency, bonus, newBalance } = purpose
      const title = '充值成功'
      if (newBalance === null) {
        const gift = credited === null ? '' : describeBonus(currency, bonus)
        return { title, description: gift ? `已到账${gift}。余额正在更新` : '已到账，余额正在更新' }
      }
      return { title, description: credited === null ? '余额已更新' : `已到账 ${describeCredited(credited, currency, bonus)}` }
    }
  }
}

/** 上一笔的钱可能已经收到，客户又点了付款。说清楚再付会怎样，由客户定。 */
export function describePayTwice({ stage, method }: Pick<PaymentRecord, 'stage' | 'method'>): PaymentText {
  if (method === 'balance') return { title: '上一次购买未收到结果', description: '余额可能已经扣除。再次付款将另外扣款' }
  return {
    title: stage === 'crediting' ? '上一笔付款已收到' : '上一笔付款待核对',
    description: stage === 'crediting' ? '正在入账。再次付款将另外扣款' : '钱款可能已经收到。再次付款将另外扣款',
  }
}

/** 等付款时关掉弹窗以后的那句提示。站点没说这一单什么时候失效就不写时间。 */
export function describeKeptOrder(minutesLeft: number | null): string {
  return minutesLeft === null || minutesLeft < 1 ? '订单已保留' : `订单已保留，${Math.floor(minutesLeft)} 分钟内有效`
}
