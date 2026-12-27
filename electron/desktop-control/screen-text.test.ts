import { describe, expect, it } from 'vitest'
import { displayFullText, displayScreenText, measureScreenText } from './screen-text'

describe('the room text takes on screen', () => {
  // The widths are measured for real on Windows only, see operation-bar.browser.test.ts.
  it('counts no control character as something that fits, and none of them is ever shown', () => {
    const controls = Array.from({ length: 0xa0 }, (_item, code) => String.fromCharCode(code)).filter((character) => /\p{Cc}/u.test(character))
    expect(controls).toHaveLength(65)
    for (const character of controls) {
      const code = character.charCodeAt(0).toString(16)
      expect(measureScreenText(character), code).toBe(Infinity)
      expect(displayScreenText(`删${character}除`, Infinity), code).toBe('删 除')
      if (character !== '\n') expect(displayFullText(`删${character}除`), code).toBe('删 除')
    }
    expect(measureScreenText('删除 A1')).toBe(5)
  })
})
