import { describe, expect, it } from 'vitest'
import { resolvePlacement } from './placement'

describe('native service panel placement', () => {
  const area = { width: 1280, height: 800 }
  const rect = { x: 50.4, y: 38.4, width: 1120, height: 762 }
  it('converts CSS units at non-default zoom, clipping to the current content area', () => {
    expect(resolvePlacement(rect, area, 1.25)).toEqual({ x: 63, y: 48, width: 1217, height: 752 })
    expect(resolvePlacement(rect, { width: 43, height: 600 }, 1)).toBeNull()
  })
  it('hides on invalid size, bogus messages, detached views or a non-finite zoom', () => {
    for (const value of [null, false, [], {}, { ...rect, x: -1 }, { ...rect, width: Infinity },
      { ...rect, y: '1' }, { ...rect, host: 'elsewhere' }, { ...rect, height: 0 }]) {
      expect(resolvePlacement(value, area, 1)).toBeNull()
    }
    expect(resolvePlacement(rect, area, NaN)).toBeNull()
  })
})
