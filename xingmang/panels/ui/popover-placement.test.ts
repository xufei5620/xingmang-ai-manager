import { describe, expect, it } from 'vitest'
import { placePopover } from './popover-placement'
import { fitCount } from './use-fit-count'

const root = { width: 1440, height: 900 }

describe('popover placement', () => {
  it('opens below the button and lines up with it', () => {
    expect(placePopover({ root, anchor: { left: 428, top: 294, bottom: 330 }, size: { width: 288, height: 214 } })).toEqual({ left: 424, top: 340 })
  })

  it('stays inside the right boundary', () => {
    expect(placePopover({ root, anchor: { left: 1100, top: 294, bottom: 330 }, boundaryRight: 1254, size: { width: 316, height: 130 } })).toEqual({ left: 938, top: 340 })
  })

  it('opens upwards only when there is more room above', () => {
    expect(placePopover({ root, anchor: { left: 400, top: 800, bottom: 836 }, size: { width: 288, height: 214 } })).toEqual({ left: 396, bottom: 108 })
    expect(placePopover({ root: { width: 960, height: 300 }, anchor: { left: 400, top: 100, bottom: 136 }, size: { width: 288, height: 400 } })).toEqual({ left: 396, top: 146 })
  })

  it('never starts left of the window', () => {
    expect(placePopover({ root: { width: 300, height: 900 }, anchor: { left: 200, top: 10, bottom: 40 }, size: { width: 400, height: 100 } }).left).toBe(12)
  })
})

describe('cards per row', () => {
  it('matches the design at 1440 and changes with the width', () => {
    expect([836, 1036, 1148, 1628].map((width) => fitCount(width, 200, 16, 6))).toEqual([3, 4, 5, 6])
    expect(fitCount(0, 200, 16, 6)).toBe(1)
  })
})
