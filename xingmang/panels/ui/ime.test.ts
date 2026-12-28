import { describe, expect, it } from 'vitest'
import { isImeComposing } from './ime'

describe('isImeComposing', () => {
  it('recognizes composition even when only the IME processing code is available', () => {
    expect(isImeComposing({ isComposing: true, keyCode: 27 })).toBe(true)
    expect(isImeComposing({ isComposing: false, keyCode: 229 })).toBe(true)
  })

  it('leaves ordinary Escape and Enter to the editor', () => {
    expect(isImeComposing({ isComposing: false, keyCode: 27 })).toBe(false)
    expect(isImeComposing({ isComposing: false, keyCode: 13 })).toBe(false)
  })
})
