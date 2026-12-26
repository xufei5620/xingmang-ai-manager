import type { CropBox } from './types'

export interface CropRatio {
  id: string
  label: string
  detail: string
  /** 宽比高；自由裁剪没有。 */
  value?: number
}

export const cropRatios: ReadonlyArray<CropRatio> = [
  { id: 'free', label: '自由', detail: '任意比例' },
  { id: '1:1', label: '1:1', detail: '商品主图', value: 1 },
  { id: '3:4', label: '3:4', detail: '小红书', value: .75 },
  { id: '9:16', label: '9:16', detail: '抖音', value: .5625 },
  { id: '4:3', label: '4:3', detail: '详情图', value: 4 / 3 },
  { id: '16:9', label: '16:9', detail: '横幅', value: 16 / 9 },
]

export type CropHandle = 'nw' | 'ne' | 'sw' | 'se'

interface Size {
  width: number
  height: number
}

const margin = 12
const smallest = 60

function clamp(value: number, low: number, high: number): number {
  return Math.max(low, Math.min(high, value))
}

/** 换比例时框的中间不动，碰到图片边就往里收。坐标是屏幕上那张图的像素。 */
export function fitCrop(box: CropBox, ratio: number | undefined, image: Size): CropBox {
  if (!ratio) return box
  const width = Math.min(image.width - margin * 2, (image.height - margin * 2) * ratio)
  const height = width / ratio
  return {
    x: clamp(box.x + box.width / 2 - width / 2, 0, image.width - width),
    y: clamp(box.y + box.height / 2 - height / 2, 0, image.height - height),
    width,
    height,
  }
}

export function dragCrop(box: CropBox, handle: CropHandle | null, offset: { x: number; y: number }, ratio: number | undefined, image: Size): CropBox {
  if (!handle) return { ...box, x: clamp(box.x + offset.x, 0, image.width - box.width), y: clamp(box.y + offset.y, 0, image.height - box.height) }
  const left = handle.endsWith('w')
  const top = handle.startsWith('n')
  const fixedX = left ? box.x + box.width : box.x
  const fixedY = top ? box.y + box.height : box.y
  const roomX = left ? fixedX : image.width - fixedX
  const roomY = top ? fixedY : image.height - fixedY
  let width = Math.max(Math.min(smallest, roomX), Math.min(roomX, box.width + (left ? -offset.x : offset.x)))
  let height = Math.max(Math.min(smallest, roomY), Math.min(roomY, box.height + (top ? -offset.y : offset.y)))
  if (ratio) {
    width = Math.min(width, roomY * ratio)
    height = width / ratio
  }
  return { x: left ? fixedX - width : fixedX, y: top ? fixedY - height : fixedY, width, height }
}
