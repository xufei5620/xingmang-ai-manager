import { describe, expect, it } from 'vitest'
import { dragCrop, fitCrop, type CropHandle } from './crop'

const image = { width: 412, height: 618 }
const box = { x: 46, y: 180, width: 320, height: 320 }

describe('crop box', () => {
  it('keeps the chosen ratio and stays inside the picture', () => {
    for (const ratio of [1, .75, .5625, 4 / 3, 16 / 9]) {
      const fitted = fitCrop(box, ratio, image)
      expect(fitted.width / fitted.height).toBeCloseTo(ratio)
      expect(fitted.x).toBeGreaterThanOrEqual(0)
      expect(fitted.y + fitted.height).toBeLessThanOrEqual(image.height)
    }
    expect(fitCrop(box, undefined, image)).toBe(box)
  })

  it('cannot be dragged out of the picture from any corner', () => {
    for (const handle of ['nw', 'ne', 'sw', 'se'] satisfies CropHandle[]) {
      for (const offset of [{ x: 999, y: 999 }, { x: -999, y: -999 }]) {
        const dragged = dragCrop(box, handle, offset, 1, image)
        expect(dragged.x).toBeGreaterThanOrEqual(0)
        expect(dragged.y).toBeGreaterThanOrEqual(0)
        expect(dragged.x + dragged.width).toBeLessThanOrEqual(image.width + .001)
        expect(dragged.y + dragged.height).toBeLessThanOrEqual(image.height + .001)
        expect(dragged.width).toBeCloseTo(dragged.height)
      }
    }
  })

  it('moves without changing size', () => {
    expect(dragCrop(box, null, { x: -999, y: 10 }, 1, image)).toEqual({ ...box, x: 0, y: 190 })
  })
})
