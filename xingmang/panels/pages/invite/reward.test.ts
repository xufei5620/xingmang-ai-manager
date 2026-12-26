import { describe, expect, it } from 'vitest'
import { balanceAfterTransfer, canTransfer, formatReward, readTransfer, transferButtonLabel, wholeAmountText } from './reward'

const xingmang = { availableReward: 12, transferAllOnly: false }

describe('invite reward amounts', () => {
  it('never shows more than what is really there', () => {
    expect(formatReward(12)).toBe('¥12.00')
    expect(formatReward(1.999)).toBe('¥1.99')
    expect(formatReward(0.1 + 0.2)).toBe('¥0.30')
    expect(wholeAmountText(36.4567)).toBe('36.45')
  })

  it('does not offer a transfer for less than one cent', () => {
    expect(canTransfer({ availableReward: 0.004 })).toBe(false)
    expect(transferButtonLabel({ availableReward: 0.004, totalReward: 3 })).toBe('已全部转入')
    expect(transferButtonLabel({ availableReward: 0.01, totalReward: 3 })).toBe('转入余额')
    expect(transferButtonLabel({ availableReward: 0, totalReward: 0 })).toBe('暂无返利')
  })

  it('treats the full shown amount as "all" so no fraction is left behind', () => {
    expect(readTransfer('12.34', { availableReward: 12.3456, transferAllOnly: false })).toEqual({ kind: 'all' })
    expect(readTransfer('12', xingmang)).toEqual({ kind: 'all' })
  })

  it('accepts a smaller amount and explains the ones it refuses', () => {
    expect(readTransfer(' 5.5 ', xingmang)).toEqual({ kind: 'amount', amount: 5.5 })
    expect(readTransfer('99', xingmang)).toBe('不能超过可用返利')
    expect(readTransfer('1.234', xingmang)).toBe('最多填写两位小数')
    for (const text of ['', '0', '-3', '1e3', 'abc', '１２']) expect(readTransfer(text, xingmang)).toBe('请输入金额')
  })

  it('always sends "all" for accounts that can only move everything', () => {
    expect(readTransfer('3', { availableReward: 12, transferAllOnly: true })).toEqual({ kind: 'all' })
  })

  it('does not guess the balance after a transfer', () => {
    expect(balanceAfterTransfer('12', xingmang, 128.5)).toBe('¥140.50')
    expect(balanceAfterTransfer('2', xingmang, 128.5)).toBe('¥130.50')
    expect(balanceAfterTransfer('99', xingmang, 128.5)).toBe('—')
    expect(balanceAfterTransfer('12', xingmang, null)).toBe('—')
  })
})
