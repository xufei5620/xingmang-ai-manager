import { describe, expect, it } from 'vitest'
import { findHeldFront, joinHeldFront } from './ComposerText'

describe('words that arrive in front of a word being composed', () => {
  it('are held until the word is finished, and are in what is handed on all along', () => {
    expect(findHeldFront('上次没发的\n写ni', '写ni')).toBe('上次没发的\n')
    expect(joinHeldFront('上次没发的\n', '写ni hao')).toBe('上次没发的\n写ni hao')
    // 一打拼音就接上来的，框里那时还是空的，没有换行可以照着留。
    expect(findHeldFront('上次没发的', '')).toBe('上次没发的')
    expect(joinHeldFront('上次没发的', 'n')).toBe('上次没发的\nn')
  })

  it('are nothing special when no word is being composed or the text was replaced', () => {
    expect(findHeldFront('上次没发的\n写', null)).toBe('')
    expect(findHeldFront('换成了别的', '写ni')).toBe('')
    expect(joinHeldFront('', '写')).toBe('写')
  })
})
