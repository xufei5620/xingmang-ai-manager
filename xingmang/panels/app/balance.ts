/**
 * 账号余额按美元记，写法跟经典界面的 dollars() 一样：带千分位、两位小数，欠费把负号写在 $ 前面。
 * 没读到的写成“—”。写成 $0 会让客户以为钱没了，还会跟着提醒去充值。
 */
export function formatBalance(balance: string | null): string {
  const amount = balance === null || balance.trim() === '' ? Number.NaN : Number(balance)
  if (!Number.isFinite(amount)) return '—'
  const text = Math.abs(amount).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
  return amount < 0 && text !== '0.00' ? `-$${text}` : `$${text}`
}
