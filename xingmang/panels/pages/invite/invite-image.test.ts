import { describe, expect, it } from 'vitest'
import { sampleQr } from '../../fixtures/invite'
import { backgroundPicture, coverPlacement, defaultInviteText, inviteBackgrounds, inviteTextLimit, qrPath } from './invite-image'

describe('invite picture', () => {
  it('draws every dark module exactly once', () => {
    const drawn = new Set<string>()
    for (const [, x, y, width] of qrPath(sampleQr).matchAll(/M(\d+) (\d+)h(\d+)v1h-\d+z/g)) {
      for (let offset = 0; offset < Number(width); offset += 1) {
        const key = `${Number(x) + offset},${y}`
        expect(drawn.has(key)).toBe(false)
        drawn.add(key)
      }
    }
    expect(drawn.size).toBe([...sampleQr.modules].filter((module) => module === '1').length)
  })

  it('covers the whole card and slides along the longer side', () => {
    const wide = coverPlacement({ width: 1000, height: 500 }, { width: 100, height: 100 }, 92)
    expect(wide).toMatchObject({ y: 0, width: 200, height: 100 })
    expect(wide.x).toBeCloseTo(-92)
    const tall = coverPlacement({ width: 100, height: 400 }, { width: 100, height: 100 }, 50)
    expect(tall).toEqual({ x: 0, y: -150, width: 100, height: 400 })
  })

  it('keeps the default words within the limit and gives each background its own focus', () => {
    expect(defaultInviteText.length).toBeLessThanOrEqual(inviteTextLimit)
    expect(new Set(inviteBackgrounds.map(({ id }) => id)).size).toBe(7)
    expect(backgroundPicture({ kind: 'scene', id: 'balloons' }).focusPercent).toBe(30)
    expect(backgroundPicture({ kind: 'custom', url: 'blob:x' })).toEqual({ url: 'blob:x', focusPercent: 50 })
  })
})
