import { setImmediate as breathe } from 'node:timers/promises'
import { promisify } from 'node:util'
import { crc32, deflate } from 'node:zlib'
import type { CanvasCropBox, CanvasExtendSide, CanvasMaskStroke } from '../ui-bridge/core/canvas-contract'
import { CanvasFailure, canvasMessages } from './canvas-failure'

const compress = promisify(deflate)
/** 算一会儿就让一让，不然主进程这段时间收不了别的消息，界面像卡住了。 */
const pixelsPerTurn = 1_000_000

/** 整张解开要占 4 倍像素数的内存，再大就不解、不画蒙版了。 */
export const maximumWorkingPixels = 64 * 1024 * 1024

/** 纯色的大图压完只有几 MB，按文件大小拦不住；要按像素在占内存以前拦。 */
export function assertWorkingSize(width: number, height: number, message: string = canvasMessages.pictureTooManyPixels): void {
  if (width * height > maximumWorkingPixels) throw new CanvasFailure('PICTURE_UNSUPPORTED', message)
}

/** 一张解开的图：R G B A，不预乘透明度。 */
export interface CanvasPixels {
  readonly width: number
  readonly height: number
  readonly rgba: Uint8Array
}

function chunk(type: string, data: Buffer): Buffer {
  const name = Buffer.from(type, 'ascii')
  const head = Buffer.alloc(4)
  head.writeUInt32BE(data.length)
  const tail = Buffer.alloc(4)
  tail.writeUInt32BE(crc32(data, crc32(name)))
  return Buffer.concat([head, name, data, tail])
}

export async function encodePng({ width, height, rgba }: CanvasPixels): Promise<Buffer> {
  const stride = width * 4
  const rows = Buffer.allocUnsafe((stride + 1) * height)
  for (let y = 0; y < height; y += 1) {
    rows[y * (stride + 1)] = 0
    rows.set(rgba.subarray(y * stride, (y + 1) * stride), y * (stride + 1) + 1)
  }
  const header = Buffer.alloc(13)
  header.writeUInt32BE(width, 0)
  header.writeUInt32BE(height, 4)
  header[8] = 8
  header[9] = 6
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header), chunk('IDAT', await compress(rows, { level: 6 })), chunk('IEND', Buffer.alloc(0)),
  ])
}

/** nativeImage 给的是 B G R A、预乘过透明度的，换回来。 */
export function fromPremultipliedBgra(width: number, height: number, bgra: Uint8Array): CanvasPixels {
  const rgba = new Uint8Array(width * height * 4)
  for (let index = 0; index < rgba.length; index += 4) {
    const alpha = bgra[index + 3]
    const scale = alpha === 0 || alpha === 255 ? 1 : 255 / alpha
    rgba[index] = Math.min(255, Math.round(bgra[index + 2] * scale))
    rgba[index + 1] = Math.min(255, Math.round(bgra[index + 1] * scale))
    rgba[index + 2] = Math.min(255, Math.round(bgra[index] * scale))
    rgba[index + 3] = alpha
  }
  return { width, height, rgba }
}

/** 裁剪框按原图像素取整，贴着边。框全在图外面、小到没有一个像素，都不算数。 */
export function normalizeCrop(box: CanvasCropBox, width: number, height: number): CanvasCropBox | null {
  const left = Math.max(0, Math.round(box.x))
  const top = Math.max(0, Math.round(box.y))
  const right = Math.min(width, Math.round(box.x + box.width))
  const bottom = Math.min(height, Math.round(box.y + box.height))
  return right > left && bottom > top ? { x: left, y: top, width: right - left, height: bottom - top } : null
}

export function cropPixels(source: CanvasPixels, box: CanvasCropBox): CanvasPixels {
  const rgba = new Uint8Array(box.width * box.height * 4)
  for (let y = 0; y < box.height; y += 1) {
    const start = ((box.y + y) * source.width + box.x) * 4
    rgba.set(source.rgba.subarray(start, start + box.width * 4), y * box.width * 4)
  }
  return { width: box.width, height: box.height, rgba }
}

// ---- 局部重绘的蒙版 ----

const maximumMaskWork = 2_000_000_000

/** 一行一行填多边形，圈自己绕了几圈也算圈住，跟界面上 SVG 填出来的一样。套索圈的、画笔一段的四个角都用它。 */
function fillPolygon(selected: Uint8Array, width: number, height: number, points: readonly (readonly [number, number])[], value: 0 | 1): void {
  let top = Infinity
  let bottom = -Infinity
  for (const [, y] of points) {
    top = Math.min(top, y)
    bottom = Math.max(bottom, y)
  }
  for (let y = Math.max(0, Math.ceil(top - 0.5)); y <= Math.min(height - 1, Math.floor(bottom - 0.5)); y += 1) {
    const middle = y + 0.5
    const crossings: { readonly at: number; readonly turn: 1 | -1 }[] = []
    for (let index = 0; index < points.length; index += 1) {
      const [ax, ay] = points[index]
      const [bx, by] = points[(index + 1) % points.length]
      if ((ay <= middle) !== (by <= middle)) crossings.push({ at: ax + ((middle - ay) * (bx - ax)) / (by - ay), turn: by > ay ? 1 : -1 })
    }
    crossings.sort((left, right) => left.at - right.at)
    let winding = 0
    for (let index = 0; index + 1 < crossings.length; index += 1) {
      winding += crossings[index].turn
      if (!winding) continue
      const start = Math.max(0, Math.ceil(crossings[index].at - 0.5))
      const end = Math.min(width, Math.floor(crossings[index + 1].at - 0.5) + 1)
      if (start < end) selected.fill(value, y * width + start, y * width + end)
    }
  }
}

function fillCircle(selected: Uint8Array, width: number, height: number, x: number, y: number, radius: number, value: 0 | 1): void {
  for (let row = Math.max(0, Math.ceil(y - radius - 0.5)); row <= Math.min(height - 1, Math.floor(y + radius - 0.5)); row += 1) {
    const offset = row + 0.5 - y
    const extent = Math.sqrt(Math.max(0, radius * radius - offset * offset))
    const start = Math.max(0, Math.ceil(x - extent - 0.5))
    const end = Math.min(width, Math.floor(x + extent - 0.5) + 1)
    if (start < end) selected.fill(value, row * width + start, row * width + end)
  }
}

/**
 * 客户涂的地方，跟界面 MaskEditor.tsx 画出来的一样：套索圈住的整块、画笔按粗细、橡皮擦掉，按先后来。
 * 每个像素一个 0 或 1。
 */
export async function rasterizeMask(strokes: readonly CanvasMaskStroke[], width: number, height: number): Promise<Uint8Array> {
  assertWorkingSize(width, height)
  const selected = new Uint8Array(width * height)
  let work = 0
  for (const stroke of strokes) {
    const points = stroke.points.map(([x, y]) => [x * width, y * height] as const)
    if (stroke.tool === 'lasso') {
      if (points.length >= 3) fillPolygon(selected, width, height, points, 1)
      work += points.length * height
    } else {
      const value = stroke.tool === 'brush' ? 1 : 0
      const radius = Math.max(0.5, (stroke.width * width) / 2)
      for (const [index, [x, y]] of points.entries()) {
        fillCircle(selected, width, height, x, y, radius, value)
        const next = points[index + 1]
        if (!next) continue
        const length = Math.hypot(next[0] - x, next[1] - y)
        if (!length) continue
        const nx = (-(next[1] - y) * radius) / length
        const ny = ((next[0] - x) * radius) / length
        fillPolygon(selected, width, height, [[x + nx, y + ny], [next[0] + nx, next[1] + ny], [next[0] - nx, next[1] - ny], [x - nx, y - ny]], value)
      }
      work += points.length * Math.min(height, radius * 2) * Math.min(width, radius * 2)
    }
    if (work > maximumMaskWork) throw new CanvasFailure('PICTURE_UNSUPPORTED', '涂抹得太细了，请少涂几笔再试。')
    await breathe()
  }
  return selected
}

/** 发给模型的蒙版：要改的地方全透明，别处不透明，尺寸跟原图一模一样。 */
export async function encodeMaskPng(selected: Uint8Array, width: number, height: number): Promise<Buffer> {
  const rgba = new Uint8Array(width * height * 4)
  for (let index = 0; index < selected.length; index += 1) rgba[index * 4 + 3] = selected[index] ? 0 : 255
  return encodePng({ width, height, rgba })
}

// ---- 扩图 ----

/** 各家都收的横向比例，从窄到宽。竖图往两边扩，也是往更宽的那一档走。 */
const extendRatios = [
  ['9:16', 9 / 16], ['2:3', 2 / 3], ['3:4', 3 / 4], ['4:5', 4 / 5], ['1:1', 1], ['5:4', 5 / 4], ['4:3', 4 / 3], ['3:2', 3 / 2],
  ['16:9', 16 / 9], ['21:9', 21 / 9],
] as const

export interface ExtendPlan {
  readonly ratio: string
  readonly width: number
  readonly height: number
  /** 原图放在新图里从左边数第几个像素开始。 */
  readonly offset: number
}

/**
 * 扩到哪一档：至少宽出三成（两边都扩时五成），再对上模型收的比例，出来的图才不会被拉变形。
 * 已经够宽、再没有更宽的档，回 null。
 */
export function planExtension(width: number, height: number, sides: readonly CanvasExtendSide[]): ExtendPlan | null {
  const growth = sides.length > 1 ? 1.5 : 1.3
  const target = extendRatios.find(([, value]) => value >= (width / height) * growth)
  if (!target || !sides.length) return null
  const extended = Math.round(height * target[1])
  const added = extended - width
  const offset = sides.length > 1 ? Math.floor(added / 2) : sides[0] === 'left' ? added : 0
  return { ratio: target[0], width: extended, height, offset }
}

/** 新扩出来的地方先拿最靠边那一列铺上：不认蒙版的模型看到的不是一块黑，接缝也好接。 */
export function extendPixels(source: CanvasPixels, plan: ExtendPlan): { readonly pixels: CanvasPixels; readonly added: Uint8Array } {
  const rgba = new Uint8Array(plan.width * plan.height * 4)
  const added = new Uint8Array(plan.width * plan.height).fill(1)
  for (let y = 0; y < plan.height; y += 1) {
    const row = source.rgba.subarray(y * source.width * 4, (y + 1) * source.width * 4)
    const start = y * plan.width
    const left = row.subarray(0, 4)
    const right = row.subarray(row.length - 4)
    for (let x = 0; x < plan.offset; x += 1) rgba.set(left, (start + x) * 4)
    rgba.set(row, (start + plan.offset) * 4)
    for (let x = plan.offset + source.width; x < plan.width; x += 1) rgba.set(right, (start + x) * 4)
    added.fill(0, start + plan.offset, start + plan.offset + source.width)
  }
  return { pixels: { width: plan.width, height: plan.height, rgba }, added }
}

// ---- 本机抠图 ----

const backgroundSpread = 26
const backgroundTolerance = 34
const softEdge = 26

function distance(rgba: Uint8Array, at: number, color: readonly [number, number, number]): number {
  // 眼睛对绿色最敏感、蓝色最不敏感，按这个比重算差多少。
  const red = rgba[at] - color[0]
  const green = rgba[at + 1] - color[1]
  const blue = rgba[at + 2] - color[2]
  return Math.sqrt((red * red * 2 + green * green * 4 + blue * blue * 3) / 9)
}

function median(values: number[]): number {
  values.sort((left, right) => left - right)
  return values[values.length >> 1]
}

/** 四条边上的颜色。边上大多是同一种颜色才算纯色背景，不是就回 null，不硬抠。 */
export function findPlainBackground({ width, height, rgba }: CanvasPixels): readonly [number, number, number] | null {
  const samples: number[] = []
  const step = Math.max(1, Math.floor((width + height) / 512))
  for (let x = 0; x < width; x += step) samples.push(x, (height - 1) * width + x)
  for (let y = 0; y < height; y += step) samples.push(y * width, y * width + width - 1)
  const channel = (offset: number) => median(samples.map((pixel) => rgba[pixel * 4 + offset]))
  const color = [channel(0), channel(1), channel(2)] as const
  const close = samples.filter((pixel) => distance(rgba, pixel * 4, color) <= backgroundSpread).length
  return close >= samples.length * 0.8 ? color : null
}

/**
 * 从四边往里，把跟背景一个颜色、连成一片的地方变透明。主体里面跟背景同色的（白衣服上的白）不连着边，不会被挖掉。
 * 边缘按颜色差多少给半透明，并把混进去的背景色去掉，不留一圈白边。背景不是纯色的回 null。
 */
export async function removePlainBackground(source: CanvasPixels): Promise<CanvasPixels | null> {
  const { width, height } = source
  const color = findPlainBackground(source)
  if (!color) return null
  const total = width * height
  const background = new Uint8Array(total)
  const waiting = new Int32Array(total)
  let head = 0
  let tail = 0
  function visit(pixel: number): void {
    if (background[pixel] || distance(source.rgba, pixel * 4, color!) > backgroundTolerance) return
    background[pixel] = 1
    waiting[tail] = pixel
    tail += 1
  }
  for (let x = 0; x < width; x += 1) {
    visit(x)
    visit((height - 1) * width + x)
  }
  for (let y = 0; y < height; y += 1) {
    visit(y * width)
    visit(y * width + width - 1)
  }
  while (head < tail) {
    const pixel = waiting[head]
    head += 1
    const x = pixel % width
    if (x > 0) visit(pixel - 1)
    if (x < width - 1) visit(pixel + 1)
    if (pixel >= width) visit(pixel - width)
    if (pixel < total - width) visit(pixel + width)
    if (head % pixelsPerTurn === 0) await breathe()
  }
  // 整张都是背景色，或者几乎没碰到背景：抠出来不是空的就是原样，都不交给客户。
  if (tail > total * 0.995 || tail < total * 0.02) return null

  const rgba = Uint8Array.from(source.rgba)
  for (let pixel = 0; pixel < total; pixel += 1) {
    if (pixel % pixelsPerTurn === pixelsPerTurn - 1) await breathe()
    const at = pixel * 4
    if (background[pixel]) {
      rgba[at + 3] = 0
      continue
    }
    const x = pixel % width
    const edge = (x > 0 && background[pixel - 1]) || (x < width - 1 && background[pixel + 1])
      || (pixel >= width && background[pixel - width]) || (pixel < total - width && background[pixel + width])
    if (!edge) continue
    const cover = Math.min(1, Math.max(0.15, (distance(source.rgba, at, color) - backgroundTolerance) / softEdge))
    if (cover === 1) continue
    for (let offset = 0; offset < 3; offset += 1) {
      const pure = (source.rgba[at + offset] - color[offset] * (1 - cover)) / cover
      rgba[at + offset] = Math.min(255, Math.max(0, Math.round(pure)))
    }
    rgba[at + 3] = Math.round(source.rgba[at + 3] * cover)
  }
  return { width, height, rgba }
}
