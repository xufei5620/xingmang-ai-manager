import { describe, expect, it } from 'vitest'
import { appxInstallReason, installReasonCodes, installStepCodes } from './install-failure-codes'

describe('shared install failure codes', () => {
  it.each([
    [0x80073cf4, 'disk'], [0x80070070, 'disk'], [0x80073d02, 'busy'],
    [0x80070005, 'perm'], [0x80073d28, 'perm'], [740, 'perm'], [2225, 'perm'],
    [0x80073d01, 'blk'], [0x800706d9, 'blk'], [0x80073cfd, 'os'],
    [0x80080206, 'hash'], [0x80073d04, 'hash'], [13, 'hash'], [0x80073d1c, 'time'],
    [0x80073cf8, 'cancel'], [0x800704c7, 'cancel'], [1223, 'cancel'],
    [1603, 'unk'], [0x80073cf9, 'unk'], [0x80073cf6, 'unk'], [undefined, 'unk'],
  ] as const)('maps Appx result %s to existing reason %s', (code, expected) => {
    expect(installReasonCodes[appxInstallReason(code)]).toBe(expected)
  })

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
