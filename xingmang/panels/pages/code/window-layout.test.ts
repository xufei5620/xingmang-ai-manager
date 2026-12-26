import { describe, expect, it } from 'vitest'
import { clampPanelWidth, countVisibleSlots, layoutWindows } from './window-layout'

const area = { width: 1136, height: 806 }

function overlaps(boxes: ReadonlyArray<{ left: number; top: number; width: number; height: number }>): boolean {
  return boxes.some((first, index) => boxes.slice(index + 1).some((second) => (
    first.left < second.left + second.width && second.left < first.left + first.width
    && first.top < second.top + second.height && second.top < first.top + first.height
  )))
}

describe('layoutWindows', () => {
  it('fills the area with one window, halves it for two, and keeps the first one large for three', () => {
    expect(layoutWindows({ ...area, windowIds: ['a'] }).boxes.a).toEqual({ left: 0, top: 0, ...area })
    const two = layoutWindows({ ...area, windowIds: ['a', 'b'] }).boxes
    expect(two.a.width).toBe(two.b.width)
    expect(two.a.height).toBe(area.height)
    const three = layoutWindows({ ...area, windowIds: ['a', 'b', 'c'] }).boxes
    expect(three.a.height).toBe(area.height)
    expect(three.b.height).toBe(three.c.height)
    expect(three.b.height).toBeLessThan(area.height / 2)
  })

  it('never lets two things cover each other and never leaves the area, whatever the size', () => {
    for (const width of [320, 700, 779, 780, 1136, 1700]) {
      for (const height of [300, 499, 500, 806]) {
        for (const count of [1, 2, 3, 4, 5, 9]) {
          for (const panel of [undefined, { full: false }, { full: false, width: 5000 }]) {
            const windowIds = Array.from({ length: count }, (_, index) => `w${index}`)
            const layout = layoutWindows({ width, height, windowIds, panel })
            if (layout.panelCovers) continue
            const boxes = [...windowIds.map((id) => layout.boxes[id]), ...(layout.panel ? [layout.panel] : [])]
            const name = `${width}x${height} ${count} ${JSON.stringify(panel)}`
            expect(boxes.every(Boolean), name).toBe(true)
            expect(overlaps(boxes), name).toBe(false)
            for (const box of boxes) {
              expect(box.left, name).toBeGreaterThanOrEqual(0)
              expect(box.width, name).toBeGreaterThan(0)
              expect(Math.round(box.left + box.width), name).toBeLessThanOrEqual(width)
              expect(Math.round(box.top + box.height), name).toBeLessThanOrEqual(height)
            }
          }
        }
      }
    }
  })

  it('folds what does not fit instead of dropping it', () => {
    const layout = layoutWindows({ ...area, windowIds: ['a', 'b', 'c', 'd', 'e', 'f'] })
    expect(layout.visibleIds).toEqual(['a', 'b', 'c', 'd'])
    expect(layout.foldedIds).toEqual(['e', 'f'])
  })

  it('shows only the maximized window and folds the others, and ignores a maximized window that is gone', () => {
    const layout = layoutWindows({ ...area, windowIds: ['a', 'b'], maximizedId: 'b' })
    expect(layout.visibleIds).toEqual(['b'])
    expect(layout.foldedIds).toEqual(['a'])
    expect(layoutWindows({ ...area, windowIds: ['a', 'b'], maximizedId: 'gone' }).visibleIds).toEqual(['a', 'b'])
  })

  it('lets the panel cover everything once there is no room left for a window beside it', () => {
    const narrow = layoutWindows({ width: 700, height: 460, windowIds: ['a'], panel: { full: false } })
    expect(narrow.panelCovers).toBe(true)
    expect(narrow.divider).toBeUndefined()
    expect(layoutWindows({ ...area, windowIds: ['a'], panel: { full: true } }).panel).toEqual({ left: 0, top: 0, ...area })
  })
})

describe('panel width and window count', () => {
  it('keeps the panel wide enough to read and leaves room for one window', () => {
    expect(clampPanelWidth(10, 1136)).toBe(360)
    expect(clampPanelWidth(5000, 1136)).toBe(726)
    expect(clampPanelWidth(500, 1136)).toBe(500)
  })

  it('counts how many windows fit', () => {
    expect(countVisibleSlots(1136, 806)).toBe(4)
    expect(countVisibleSlots(1136, 499)).toBe(2)
    expect(countVisibleSlots(600, 806)).toBe(2)
    expect(countVisibleSlots(600, 400)).toBe(1)
  })
})
