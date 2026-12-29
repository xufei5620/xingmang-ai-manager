import { inflateSync } from 'node:zlib'
import { describe, expect, it } from 'vitest'
import { inspectAiImage } from '../ai-asset-store'
import {
  cropPixels, encodeMaskPng, encodePng, extendPixels, fromPremultipliedBgra, normalizeCrop, planExtension, rasterizeMask, removePlainBackground,
  type CanvasPixels,
} from './canvas-pixels'

type Color = readonly [number, number, number, number]

function paint(width: number, height: number, color: (x: number, y: number) => Color): CanvasPixels {
  const rgba = new Uint8Array(width * height * 4)
  for (let y = 0; y < height; y += 1) for (let x = 0; x < width; x += 1) rgba.set(color(x, y), (y * width + x) * 4)
  return { width, height, rgba }
}

function at(pixels: CanvasPixels, x: number, y: number): number[] {
  return [...pixels.rgba.subarray((y * pixels.width + x) * 4, (y * pixels.width + x) * 4 + 4)]
}

function rows(selected: Uint8Array, width: number): string[] {
  return Array.from({ length: selected.length / width }, (_, y) => [...selected.subarray(y * width, (y + 1) * width)].join(''))
}

describe('canvas pixels', () => {
  it('writes a PNG with the right size', async () => {
    expect(inspectAiImage(await encodePng(paint(7, 5, () => [1, 2, 3, 4])))).toMatchObject({ mimeType: 'image/png', width: 7, height: 5 })
  })

  it('undoes the premultiplied order that Electron hands out', () => {
    expect([...fromPremultipliedBgra(1, 1, Uint8Array.from([50, 25, 100, 128])).rgba]).toEqual([199, 50, 100, 128])
  })

  it('keeps a crop inside the picture and refuses an empty one', () => {
    expect(normalizeCrop({ x: -5, y: 2.4, width: 20, height: 100 }, 10, 10)).toEqual({ x: 0, y: 2, width: 10, height: 8 })
    expect(normalizeCrop({ x: 20, y: 0, width: 5, height: 5 }, 10, 10)).toBeNull()
    const cropped = cropPixels(paint(4, 4, (x, y) => [x, y, 0, 255]), { x: 1, y: 2, width: 2, height: 2 })
    expect([at(cropped, 0, 0), at(cropped, 1, 1)]).toEqual([[1, 2, 0, 255], [2, 3, 0, 255]])
  })

  it('fills a lasso, paints with the brush and erases in the order it was drawn', async () => {
    const lasso = { tool: 'lasso', width: 0.1, points: [[0.25, 0.25], [0.75, 0.25], [0.75, 0.75], [0.25, 0.75]] } as const
    expect(rows(await rasterizeMask([lasso], 4, 4), 4)).toEqual(['0000', '0110', '0110', '0000'])
    const eraser = { tool: 'eraser', width: 0.25, points: [[0.375, 0.375]] } as const
    expect(rows(await rasterizeMask([lasso, eraser], 4, 4), 4)).toEqual(['0000', '0010', '0110', '0000'])
    const brush = { tool: 'brush', width: 0.25, points: [[0, 0.625], [1, 0.625]] } as const
    expect(rows(await rasterizeMask([eraser, brush], 4, 4), 4)).toEqual(['0000', '0000', '1111', '0000'])
  })

  it('counts a loop that crosses itself as selected, like the picture on screen', async () => {
    const twice = { tool: 'lasso', width: 0, points: [[0, 0], [1, 0], [1, 1], [0, 1], [0, 0], [1, 0], [1, 1], [0, 1]] } as const
    expect(rows(await rasterizeMask([twice], 3, 2), 3)).toEqual(['111', '111'])
  })

  it('refuses a mask for a huge picture before taking any memory for it', async () => {
    // 不直接 expect 那份结果：真画出来的话有几千万个点，光把它印出来就能撑爆。
    const outcome = await rasterizeMask([], 9_000, 9_000).then(() => 'painted', (error: unknown) => error)
    expect(outcome).toMatchObject({ code: 'PICTURE_UNSUPPORTED', message: '这张图片的尺寸太大了，请换一张小一点的。' })
  })

  it('makes only the selected part of the mask see-through', async () => {
    const mask = await encodeMaskPng(Uint8Array.from([1, 0]), 2, 1)
    expect(inspectAiImage(mask)).toMatchObject({ width: 2, height: 1 })
    const chunks: Buffer[] = []
    for (let offset = 8; offset < mask.length;) {
      const length = mask.readUInt32BE(offset)
      if (mask.toString('ascii', offset + 4, offset + 8) === 'IDAT') chunks.push(mask.subarray(offset + 8, offset + 8 + length))
      offset += length + 12
    }
    // 一行未过滤的 RGBA8，首字节是过滤方式，后面每四个字节的最后一个是透明度。
    expect([mask[24], mask[25]]).toEqual([8, 6])
    const row = inflateSync(Buffer.concat(chunks))
    expect(row[0]).toBe(0)
    expect([row[4], row[8]]).toEqual([0, 255])
  })

  it('widens to the next shape a model accepts', () => {
    expect(planExtension(1000, 1000, ['right'])).toEqual({ ratio: '4:3', width: 1333, height: 1000, offset: 0 })
    expect(planExtension(1000, 1000, ['left'])).toMatchObject({ offset: 333 })
    expect(planExtension(1000, 1000, ['left', 'right'])).toEqual({ ratio: '3:2', width: 1500, height: 1000, offset: 250 })
    expect(planExtension(2100, 900, ['left'])).toBeNull()
    expect(planExtension(1000, 1000, [])).toBeNull()
  })

  it('puts the original where it was and marks what is new', () => {
    const source = paint(2, 1, (x) => x ? [9, 9, 9, 255] : [5, 5, 5, 255])
    const { pixels, added } = extendPixels(source, { ratio: '3:2', width: 5, height: 1, offset: 2 })
    expect([0, 1, 2, 3, 4].map((x) => at(pixels, x, 0)[0])).toEqual([5, 5, 5, 9, 9])
    expect([...added]).toEqual([1, 1, 0, 0, 1])
  })

  it('cuts out a subject from a plain background and keeps the same colour inside it', async () => {
    const picture = paint(40, 40, (x, y) => {
      const inside = x >= 10 && x < 30 && y >= 10 && y < 30
      const hole = x >= 18 && x < 22 && y >= 18 && y < 22
      return inside && !hole ? [200, 30, 30, 255] : [250, 250, 250, 255]
    })
    const cut = await removePlainBackground(picture)
    expect(at(cut!, 0, 0)[3]).toBe(0)
    expect(at(cut!, 20, 12)).toEqual([200, 30, 30, 255])
    expect(at(cut!, 20, 20)).toEqual([250, 250, 250, 255])
  })

  it('refuses a busy background and an empty picture instead of handing out a bad cutout', async () => {
    expect(await removePlainBackground(paint(40, 40, (x, y) => [(x * 37 + y * 91) % 256, (x * 53) % 256, (y * 71) % 256, 255]))).toBeNull()
    expect(await removePlainBackground(paint(40, 40, () => [250, 250, 250, 255]))).toBeNull()
  })
})
