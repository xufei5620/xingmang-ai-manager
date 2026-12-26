import type { InviteSummary, TransferRequest } from './types'

/** 只舍不入：多写一分，客户照着填就会超过可用返利。 */
function floorToCents(amount: number): number {
  return Math.floor(Math.round(amount * 1e6) / 1e4) / 100
}

/** 账号里的钱一律是美元，跟余额、充值页（accountCurrency）一样。人民币只用在客户付出去的钱上。 */
export const accountMoneySign = '$'

function formatAccountMoney(amount: number): string {
  return `${accountMoneySign}${amount.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
}

export function formatReward(amount: number): string {
  return formatAccountMoney(floorToCents(amount))
}

export function wholeAmountText(availableReward: number): string {
  return floorToCents(availableReward).toFixed(2)
}

/** 不到一分的零头显示出来是 $0.00，没有可转的，按钮不能亮着。 */
export function canTransfer({ availableReward }: Pick<InviteSummary, 'availableReward'>): boolean {
  return floorToCents(availableReward) > 0
}

export function transferButtonLabel({ availableReward, totalReward }: Pick<InviteSummary, 'availableReward' | 'totalReward'>): string {
  if (canTransfer({ availableReward })) return '转入余额'
  return totalReward > 0 ? '已全部转入' : '暂无返利'
}

/** 金额不对时给一句话，对的时候给要发出去的内容。 */
export function readTransfer(text: string, { availableReward, transferAllOnly }: Pick<InviteSummary, 'availableReward' | 'transferAllOnly'>): TransferRequest | string {
  if (transferAllOnly) return { kind: 'all' }
  const trimmed = text.trim()
  const amount = /^\d+(?:\.\d{1,2})?$/.test(trimmed) ? Number(trimmed) : 0
  if (!(amount > 0)) return /^\d+\.\d{3,}$/.test(trimmed) ? '最多填写两位小数' : '请输入金额'
  if (trimmed === wholeAmountText(availableReward) || amount === floorToCents(availableReward)) return { kind: 'all' }
  return amount > availableReward ? '不能超过可用返利' : { kind: 'amount', amount }
}

/** 余额还没读到、金额不对，都不猜。 */
export function balanceAfterTransfer(text: string, summary: Pick<InviteSummary, 'availableReward' | 'transferAllOnly'>, balance: number | null): string {
  const request = readTransfer(text, summary)
  if (balance === null || typeof request === 'string') return '—'
  return formatAccountMoney(balance + (request.kind === 'all' ? floorToCents(summary.availableReward) : request.amount))
}
