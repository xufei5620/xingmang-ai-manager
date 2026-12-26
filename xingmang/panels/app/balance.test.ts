import { describe, expect, it } from 'vitest'
import { formatBalance } from './balance'

describe('formatBalance', () => {
  it('writes the account balance in dollars, the unit it is kept in', () => {
    expect(formatBalance('128.50')).toBe('$128.50')
    expect(formatBalance('23456.7')).toBe('$23,456.70')
    expect(formatBalance('0.00')).toBe('$0.00')
  })

  it('puts the sign of a debt before the currency and never writes a negative zero', () => {
    expect(formatBalance('-0.03')).toBe('-$0.03')
    expect(formatBalance('-0.001')).toBe('$0.00')
  })

  it('never turns a balance it could not read into zero', () => {
    expect(formatBalance(null)).toBe('—')
    expect(formatBalance('')).toBe('—')
    expect(formatBalance('NaN')).toBe('—')
  })
})
