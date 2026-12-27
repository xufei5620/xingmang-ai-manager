import { describe, expect, it } from 'vitest'
import { installReasonCodes, installStepCodes } from './install-failure-codes'

describe('shared install failure codes', () => {
  it('keeps the six stages and twelve reasons distinct and safe for a single URL token', () => {
    for (const [table, size] of [[installStepCodes, 6], [installReasonCodes, 12]] as const) {
      const values = Object.values(table)
      expect(values).toHaveLength(size)
      expect(new Set(values).size).toBe(size)
      for (const code of values) expect(code).toMatch(/^[a-z]{2,6}$/)
    }
    expect(installReasonCodes.cancelled).toBe('cancel')
    expect(installReasonCodes.unknown).toBe('unk')
  })
})
