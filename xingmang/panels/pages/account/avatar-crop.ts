/** 图片放在方框里：缩放 1 是短边正好填满，x、y 是图片中心离方框中心多远，单位是方框的边长。 */
export interface AvatarCrop {
  zoom: number
  x: number
  y: number
}

export interface ImageSize {
  width: number
  height: number
}

export const initialCrop: AvatarCrop = { zoom: 1, x: 0, y: 0 }
const minimumZoom = 1
const maximumZoom = 3

function clamp(value: number, minimum: number, maximum: number): number {
  return Math.max(minimum, Math.min(maximum, value))
}

function coverSize({ width, height }: ImageSize): ImageSize {
  if (!(width > 0) || !(height > 0)) return { width: 1, height: 1 }
  const short = Math.min(width, height)
  return { width: width / short, height: height / short }
}

/** 拖到哪、缩到多小，方框里都不露空。 */
export function clampCrop(image: ImageSize, crop: AvatarCrop): AvatarCrop {
  const zoom = clamp(Number.isFinite(crop.zoom) ? crop.zoom : minimumZoom, minimumZoom, maximumZoom)
  const cover = coverSize(image)
  const maximumX = Math.max(0, (cover.width * zoom - 1) / 2)
  const maximumY = Math.max(0, (cover.height * zoom - 1) / 2)
  // 加 0 是把 -0 变成 0。
  return {
    zoom,
    x: clamp(Number.isFinite(crop.x) ? crop.x : 0, -maximumX, maximumX) + 0,
    y: clamp(Number.isFinite(crop.y) ? crop.y : 0, -maximumY, maximumY) + 0,
  }
}

export function moveCrop(image: ImageSize, crop: AvatarCrop, deltaX: number, deltaY: number): AvatarCrop {
  return clampCrop(image, { ...crop, x: crop.x + deltaX, y: crop.y + deltaY })
}

export function zoomCrop(image: ImageSize, crop: AvatarCrop, zoom: number): AvatarCrop {
  return clampCrop(image, { ...crop, zoom })
}

/** 画在边长 `size` 的方框里时，图片多大、中心在哪。 */
export function placeCrop(image: ImageSize, crop: AvatarCrop, size: number): { width: number; height: number; left: number; top: number } {
  const cover = coverSize(image)
  return {
    width: cover.width * size * crop.zoom,
    height: cover.height * size * crop.zoom,
    left: size / 2 + crop.x * size,
    top: size / 2 + crop.y * size,
  }
}

const acceptedTypes = new Set(['image/jpeg', 'image/png', 'image/webp'])
export const acceptedAvatarTypes = [...acceptedTypes].join(',')
const maximumBytes = 20 * 1024 * 1024

/** 这里只为了早点告诉客户；能不能用由主进程按文件内容再认一遍。 */
export function findAvatarFileProblem(file: { name: string; type: string; size: number }): string | undefined {
  if (!acceptedTypes.has(file.type)) {
    const picture = file.type.startsWith('image/') || /\.(?:heic|heif)$/i.test(file.name)
    return picture ? '不支持该格式，请使用 JPG 或 PNG 图片' : '请选择图片文件'
  }
  if (file.size === 0) return '图片是空文件，没有内容，请更换图片'
  return file.size > maximumBytes ? '图片超过 20 MB，请更换图片' : undefined
}
