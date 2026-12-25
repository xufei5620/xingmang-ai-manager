/** 没读到的余额写成“—”。写成 ¥0 会让客户以为钱没了，还会跟着提醒去充值。 */
export function formatBalance(balance: string | null): string {
  return balance === null ? '—' : `¥${balance}`
}
