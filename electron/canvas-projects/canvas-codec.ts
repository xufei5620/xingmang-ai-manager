import type { NativeImage } from 'electron'
import { inspectAiImage } from '../ai-asset-store'
import { fromPremultipliedBgra } from './canvas-pixels'
import type { CanvasCodec } from './canvas-service'

/** 整张解开要占 4 倍像素数的内存，再大就不解了。 */
const maximumDecodedPixels = 64 * 1024 * 1024

export interface NativeImageFactory {
  createFromBuffer(bytes: Buffer): Pick<NativeImage, 'isEmpty' | 'getSize' | 'resize' | 'toBitmap' | 'toPNG' | 'toJPEG'>
}

/** 主进程里解图用 Chromium 自带的解码器，认 PNG 和 JPG；别的格式回 null，由调用的地方说清楚。 */
export function createCanvasCodec(factory: NativeImageFactory): CanvasCodec {
  function open(bytes: Buffer) {
    try {
      const { width, height } = inspectAiImage(bytes)
      if (width && height && width * height > maximumDecodedPixels) return null
      const image = factory.createFromBuffer(bytes)
      return image.isEmpty() ? null : image
    } catch {
      return null
    }
  }
  return {
    decode(bytes) {
      const image = open(bytes)
      if (!image) return null
      const { width, height } = image.getSize()
      const bitmap = image.toBitmap()
      return bitmap.length === width * height * 4 ? fromPremultipliedBgra(width, height, bitmap) : null
    },
    shrink(bytes, edge) {
      const image = open(bytes)
      if (!image) return null
      const { width, height } = image.getSize()
      const scale = Math.min(1, edge / Math.max(width, height))
      const resized = scale === 1 ? image : image.resize({
        width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)), quality: 'good',
      })
      // 抠过图的有透明，存成 JPG 会变黑底；没有透明的用 JPG，小得多。
      if (inspectAiImage(bytes).mimeType === 'image/jpeg') return { mimeType: 'image/jpeg', bytes: resized.toJPEG(86) }
      const bitmap = resized.toBitmap()
      for (let index = 3; index < bitmap.length; index += 4) if (bitmap[index] !== 255) return { mimeType: 'image/png', bytes: resized.toPNG() }
      return { mimeType: 'image/jpeg', bytes: resized.toJPEG(86) }
    },
  }
}
