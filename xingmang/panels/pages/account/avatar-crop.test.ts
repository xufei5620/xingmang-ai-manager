import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { clampCrop, findAvatarFileProblem, initialCrop, moveCrop, placeCrop, zoomCrop } from './avatar-crop'

const wide = { width: 1100, height: 733 }

describe('avatar crop', () => {
  it('lets a wide photo move sideways but not up or down until it is enlarged', () => {
    expect(moveCrop(wide, initialCrop, 0, .3)).toEqual(initialCrop)
    expect(moveCrop(wide, initialCrop, .1, 0).x).toBeCloseTo(.1)
    expect(moveCrop(wide, { ...initialCrop, zoom: 2 }, 0, .3).y).toBeCloseTo(.3)
  })

  it('pulls the photo back in when it is made smaller again', () => {
    const corner = moveCrop(wide, { ...initialCrop, zoom: 3 }, 9, 9)
    expect(zoomCrop(wide, corner, 1).y).toBe(0)
  })

  it('never leaves an empty edge, whatever the photo and the drag, with random inputs', () => {
    const side = fc.integer({ min: 1, max: 20_000 })
    const number = fc.double({ min: -50, max: 50 })
    fc.assert(fc.property(side, side, number, number, number, (width, height, zoom, x, y) => {
      const image = { width, height }
      const placed = placeCrop(image, clampCrop(image, { zoom, x, y }), 100)
      expect(placed.left - placed.width / 2).toBeLessThanOrEqual(1e-6)
      expect(placed.left + placed.width / 2).toBeGreaterThanOrEqual(100 - 1e-6)
      expect(placed.top - placed.height / 2).toBeLessThanOrEqual(1e-6)
      expect(placed.top + placed.height / 2).toBeGreaterThanOrEqual(100 - 1e-6)
    }))
  })
})

describe('avatar file', () => {
  it('says why a file cannot be used', () => {
    expect(findAvatarFileProblem({ name: 'a.jpg', type: 'image/jpeg', size: 10 })).toBeUndefined()
    expect(findAvatarFileProblem({ name: 'a.HEIC', type: '', size: 10 })).toBe('不支持该格式，请使用 JPG 或 PNG 图片')
    expect(findAvatarFileProblem({ name: 'a.svg', type: 'image/svg+xml', size: 10 })).toBe('不支持该格式，请使用 JPG 或 PNG 图片')
    expect(findAvatarFileProblem({ name: 'a.pdf', type: 'application/pdf', size: 10 })).toBe('请选择图片文件')
    expect(findAvatarFileProblem({ name: 'a.png', type: 'image/png', size: 0 })).toBe('图片是空文件，没有内容，请更换图片')
    expect(findAvatarFileProblem({ name: 'a.png', type: 'image/png', size: 21 * 1024 * 1024 })).toBe('图片超过 20 MB，请更换图片')
  })
})
