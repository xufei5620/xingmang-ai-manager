import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { createFileLocks } from './file-locks'

describe('teamwork file locks', () => {
  it('only frees the last pending reservation and preserves approved writes with random inputs', () => {
    fc.assert(fc.property(fc.uniqueArray(fc.string(), { minLength: 2, maxLength: 8 }), (ids) => {
      const locks = createFileLocks()
      locks.acquire('甲', ['已写入'])
      locks.acquire('乙', ['别的任务'], ids[0])
      for (const id of ids) locks.acquire('甲', ['已写入', '原件', '副本'], id)
      locks.acquire('甲', ['副本'])
      for (const [index, id] of ids.entries()) {
        const last = index === ids.length - 1
        expect(locks.cancelReservation('甲', id)).toBe(last)
        expect(locks.holderOf('原件')).toBe(last ? null : '甲')
        expect(locks.holderOf('已写入')).toBe('甲')
        expect(locks.holderOf('副本')).toBe('甲')
        expect(locks.holderOf('别的任务')).toBe('乙')
      }
    }))
  })

  it('forgets a released blocker while still detecting a cycle on the remaining file', () => {
    const locks = createFileLocks()
    locks.acquire('甲', ['1'])
    locks.acquire('乙', ['2'], '审批')
    locks.acquire('丙', ['3'])
    expect(locks.wait('甲', () => locks.blockersOf('甲', ['2', '3']), '两份文件')).toBe(true)
    locks.cancelReservation('乙', '审批')
    expect(locks.wait('乙', ['甲'])).toBe(true)
    expect(locks.wait('丙', ['甲'])).toBe(false)
    locks.stopWaiting('甲', '两份文件')
    expect(locks.wait('丙', ['甲'])).toBe(true)
  })
})
