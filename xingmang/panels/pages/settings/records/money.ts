export type Currency = 'CNY' | 'USD'

const currencySigns: Readonly<Record<Currency, string>> = { CNY: '¥', USD: '$' }

export function formatCount(value: number): string {
  return String(Math.round(value)).replace(/\B(?=(\d{3})+$)/g, ',')
}

export function formatMoney(value: number, currency: Currency, digits = 2): string {
  const [whole = '0', fraction] = Math.abs(value).toFixed(digits).split('.')
  const text = `${currencySigns[currency]}${formatCount(Number(whole))}${fraction === undefined ? '' : `.${fraction}`}`
  return value < 0 && /[1-9]/.test(text) ? `-${text}` : text
}

/** 不到一分的用量写“< $0.01”：写成 0.00 像没扣钱。 */
export function formatSpent(value: number, currency: Currency, digits = 2): string {
  const least = 10 ** -digits
  return value > 0 && value < least / 2 ? `< ${formatMoney(least, currency, digits)}` : formatMoney(value, currency, digits)
}

/** 发票的金额用“分”算，加起来不会差一分。 */
export function formatFen(value: number): string {
  return formatMoney(value / 100, 'CNY')
}
