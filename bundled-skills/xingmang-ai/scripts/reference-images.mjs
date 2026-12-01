// 改图用的参考图，上传前在本机先处理一遍：太大的缩小，缩不了的按上游的三道限制先查，另外看着上传，
// 60 秒还没传完就中断。画图工具（mcp-server.mjs）和技能脚本（generate.mjs）共用，都是带了参考图才读这个文件；
// 读不到时它们照旧原样上传，只保留单张 20MB 的上限。
//
// 只用 Node 自带的模块：JPEG 由 jpeg-decode.mjs 解，PNG 的解码和两种格式的编码在 image-preview.mjs 里。

import { AsyncLocalStorage } from 'node:async_hooks'
import { Buffer } from 'node:buffer'
import diagnosticsChannel from 'node:diagnostics_channel'
import { inflateSync } from 'node:zlib'
import { encodeJpeg, encodePng, readPngRows, transformForJpeg } from './image-preview.mjs'
import { decodeJpegRows } from './jpeg-decode.mjs'

// 改图的清晰度本来就封顶在 2K，比它大的参考图只是白传；输出是 4K 时放宽到 4096。
export const REFERENCE_MAX_SIDE = 2048
export const REFERENCE_MAX_SIDE_4K = 4096
// 超过这个体积的不透明图转成 JPEG；缩小以后的 PNG 超过它也转。
const CONVERT_ABOVE_BYTES = 4 * 1024 * 1024
const JPEG_QUALITY = 90
// 上游对参考图的三道限制（2026-11-26 实测：单张 24.69MB 通过、24.90MB 被拒；单张超过 6000 万像素传完才被拒；
// 合计 48MB 通过，57MB 被主力上游拒收后改由订阅账号出图，慢一倍而且不按要求的尺寸出）。本机留了余量，换上游时要重测。
export const UPLOAD_MAX_IMAGE_BYTES = 20 * 1024 * 1024
export const UPLOAD_MAX_IMAGE_PIXELS = 60_000_000
export const UPLOAD_MAX_TOTAL_BYTES = 45 * 1024 * 1024
// 读进来准备缩小的原图最大多少（一张 9000x9000 的照片约 30～45MB）。再大的不读。
export const SOURCE_MAX_IMAGE_BYTES = 64 * 1024 * 1024
// 解得动的最大像素数：JPEG 解码要把整张图的系数放在内存里，2 亿像素约 600MB。
const SHRINK_MAX_SOURCE_PIXELS = 200_000_000
const ICC_MAX_BYTES = 4 * 1024 * 1024
export const UPLOAD_LIMIT_MS = 60_000
export const UPLOAD_STALLED_MESSAGE = '参考图上传太慢，已中断。尚未开始生成，未产生扣费；请检查网络后重试。'
export const REFERENCE_SHRUNK_NOTE = '参考图已缩小后上传。'

/**
 * 按区域平均缩小。源图从上到下一行一行地进来，只留着正在累加的那一行，所以多大的原图都只占一张结果图的内存。
 * 颜色先乘上不透明度再累加，半透明边缘旁边的全透明像素不会把颜色带脏（与 image-preview.mjs 做预览是同一个算法）。
 */
function createRowScaler(sourceWidth, sourceHeight, maxSide) {
  const scale = Math.min(1, maxSide / Math.max(sourceWidth, sourceHeight))
  const width = Math.max(1, Math.round(sourceWidth * scale))
  const height = Math.max(1, Math.round(sourceHeight * scale))
  const columns = new Int32Array(sourceWidth)
  for (let x = 0; x < sourceWidth; x += 1) columns[x] = Math.min(width - 1, Math.floor((x * width) / sourceWidth))
  const rgba = Buffer.alloc(width * height * 4)
  const sums = new Float64Array(width * 4)
  const counts = new Uint32Array(width)
  let pendingRow = -1
  let transparent = false

  function flush() {
    if (pendingRow < 0) return
    const rowBase = pendingRow * width * 4
    for (let column = 0; column < width; column += 1) {
      const base = column * 4
      const alphaSum = sums[base + 3]
      if (alphaSum > 0) {
        rgba[rowBase + base] = Math.round(sums[base] / alphaSum)
        rgba[rowBase + base + 1] = Math.round(sums[base + 1] / alphaSum)
        rgba[rowBase + base + 2] = Math.round(sums[base + 2] / alphaSum)
        rgba[rowBase + base + 3] = Math.round(alphaSum / (counts[column] || 1))
      }
    }
    sums.fill(0)
    counts.fill(0)
  }

  return {
    width,
    height,
    scaled: width !== sourceWidth || height !== sourceHeight,
    // channels 是 3（JPEG 解出来的 RGB）或 4（PNG 解出来的 RGBA）。
    addRow(y, row, channels) {
      const target = Math.min(height - 1, Math.floor((y * height) / sourceHeight))
      if (target !== pendingRow) {
        flush()
        pendingRow = target
      }
      for (let x = 0, at = 0; x < sourceWidth; x += 1, at += channels) {
        const column = columns[x]
        const base = column * 4
        const alpha = channels === 4 ? row[at + 3] : 255
        sums[base] += row[at] * alpha
        sums[base + 1] += row[at + 1] * alpha
        sums[base + 2] += row[at + 2] * alpha
        sums[base + 3] += alpha
        counts[column] += 1
        if (alpha < 255) transparent = true
      }
    },
    finish() {
      flush()
      pendingRow = -1
      return { width, height, rgba, transparent }
    },
  }
}

/**
 * 照 Exif 的拍摄方向（2～8）把像素摆正。重新编码以后 Exif 不带过去，不摆正的话手机竖拍的照片会变成横躺着的。
 */
function orientRgba(image, orientation) {
  if (!(orientation >= 2 && orientation <= 8)) return image
  const { width, height, rgba } = image
  const turned = orientation >= 5
  const outWidth = turned ? height : width
  const outHeight = turned ? width : height
  const out = Buffer.alloc(rgba.length)
  for (let dy = 0; dy < outHeight; dy += 1) {
    for (let dx = 0; dx < outWidth; dx += 1) {
      let sx
      let sy
      if (orientation === 2) {
        sx = width - 1 - dx
        sy = dy
      } else if (orientation === 3) {
        sx = width - 1 - dx
        sy = height - 1 - dy
      } else if (orientation === 4) {
        sx = dx
        sy = height - 1 - dy
      } else if (orientation === 5) {
        sx = dy
        sy = dx
      } else if (orientation === 6) {
        sx = dy
        sy = height - 1 - dx
      } else if (orientation === 7) {
        sx = width - 1 - dy
        sy = height - 1 - dx
      } else {
        sx = width - 1 - dy
        sy = dx
      }
      out.writeUInt32LE(rgba.readUInt32LE((sy * width + sx) * 4), (dy * outWidth + dx) * 4)
    }
  }
  return { ...image, width: outWidth, height: outHeight, rgba: out }
}

// 色彩配置原样带过去：手机照片和 Mac 截图多是 Display P3，丢了它上游按 sRGB 看，改出来的图颜色会发灰。
// JPEG 里它在 SOS 之前的 APP2 段，开头是 "ICC_PROFILE\0"，大的配置会分成几段。
function jpegIccSegments(bytes) {
  const segments = []
  let total = 0
  let offset = 2
  while (offset + 4 <= bytes.length && bytes[offset] === 0xff) {
    const marker = bytes[offset + 1]
    if (marker === 0xff) {
      offset += 1
      continue
    }
    if (marker === 0xda || marker === 0xd9) break
    const length = bytes.readUInt16BE(offset + 2)
    if (length < 2 || offset + 2 + length > bytes.length) break
    if (marker === 0xe2 && length >= 16 && bytes.toString('latin1', offset + 4, offset + 16) === 'ICC_PROFILE\0') {
      total += length + 2
      if (total > ICC_MAX_BYTES) return []
      segments.push(bytes.subarray(offset, offset + 2 + length))
    }
    offset += 2 + length
  }
  return segments
}

// PNG 里它是 IDAT 之前的 iCCP 块：名字、一个 0、压缩方式（只有 0），后面是 zlib 压过的配置。
function pngIccChunk(bytes) {
  let offset = 8
  while (offset + 12 <= bytes.length) {
    const length = bytes.readUInt32BE(offset)
    const type = bytes.toString('latin1', offset + 4, offset + 8)
    const end = offset + 12 + length
    if (end > bytes.length || type === 'IDAT' || type === 'IEND') return null
    if (type === 'iCCP') return length <= ICC_MAX_BYTES ? bytes.subarray(offset, end) : null
    offset = end
  }
  return null
}

function iccProfileFromPngChunk(chunk) {
  const data = chunk.subarray(8, chunk.length - 4)
  const nameEnd = data.indexOf(0)
  if (nameEnd < 1 || nameEnd > 79 || data[nameEnd + 1] !== 0) return null
  try {
    return inflateSync(data.subarray(nameEnd + 2), { maxOutputLength: ICC_MAX_BYTES })
  } catch {
    return null
  }
}

// 一段 APP2 最多放 65519 字节的配置，前面是标识、这是第几段、一共几段。
function iccSegmentsFromProfile(profile) {
  const perSegment = 65_519
  const count = Math.ceil(profile.length / perSegment)
  if (count < 1 || count > 255) return []
  const segments = []
  for (let index = 0; index < count; index += 1) {
    const part = profile.subarray(index * perSegment, (index + 1) * perSegment)
    const header = Buffer.alloc(18)
    header[0] = 0xff
    header[1] = 0xe2
    header.writeUInt16BE(part.length + 16, 2)
    header.write('ICC_PROFILE\0', 4, 'latin1')
    header[16] = index + 1
    header[17] = count
    segments.push(header, part)
  }
  return segments
}

// 编出来的 JPEG 开头是 SOI 加一段 JFIF（APP0），色彩配置接在它后面。
function withJpegIcc(jpeg, segments) {
  if (segments.length === 0 || jpeg.length < 6 || jpeg[2] !== 0xff || jpeg[3] !== 0xe0) return jpeg
  const at = 4 + jpeg.readUInt16BE(4)
  return Buffer.concat([jpeg.subarray(0, at), ...segments, jpeg.subarray(at)])
}

// 编出来的 PNG 是签名加 IHDR（共 33 字节）再接图像数据，iCCP 要放在两者之间。
function withPngIcc(png, chunk) {
  if (!chunk || png.length < 33) return png
  return Buffer.concat([png.subarray(0, 33), chunk, png.subarray(33)])
}

function replaceExtension(name, extension) {
  return `${name.replace(/\.[^./\\]*$/, '')}${extension}`
}

/**
 * 解开一张图并缩到最长边不超过 maxSide。返回 { width, height, rgba, transparent, scaled }；格式不认识、
 * 解不了、太大，返回 null。
 */
async function decodeScaled(image, maxSide, probe) {
  let scaler = null
  function onHeader({ width, height }) {
    if (!(width > 0) || !(height > 0) || width * height > SHRINK_MAX_SOURCE_PIXELS) return false
    scaler = createRowScaler(width, height, maxSide)
    return true
  }
  if (image.mimeType === 'image/png') {
    const complete = await readPngRows(image.bytes, onHeader, (y, pixels) => scaler.addRow(y, pixels, 4))
    return complete ? { ...scaler.finish(), scaled: scaler.scaled } : null
  }
  if (image.mimeType !== 'image/jpeg') return null
  decodeJpegRows(image.bytes, (header) => {
    if (!onHeader(header)) throw new Error('too large')
  }, (y, row) => scaler.addRow(y, row, 3))
  const turned = orientRgba(scaler.finish(), probe.orientation(image.bytes))
  return { ...turned, scaled: scaler.scaled }
}

/**
 * 一张参考图上传前换成更小的一份：最长边超过 maxSide 的等比缩小；超过约 4MB 的不透明图转成 JPEG；
 * 透明底的保持 PNG。返回换好的 { bytes, mimeType, name }；不用换、换不了、换了也不见小，返回 null。
 */
export async function shrinkReferenceImage(image, maxSide, probe) {
  const dimensions = probe.dimensions(image.bytes)
  if (!dimensions || !(dimensions.width > 0) || !(dimensions.height > 0)) return null
  const tooLong = Math.max(dimensions.width, dimensions.height) > maxSide
  if (!tooLong && image.bytes.length <= CONVERT_ABOVE_BYTES) return null
  const decoded = await decodeScaled(image, maxSide, probe)
  if (!decoded) return null

  const fromPng = image.mimeType === 'image/png'
  let bytes = null
  let mimeType = 'image/jpeg'
  if (fromPng && (decoded.transparent || decoded.scaled)) {
    // 透明底的不缩小边长就没什么可省的：JPEG 没有透明，PNG 再压一遍也差不多大。
    if (!decoded.scaled) return null
    const png = withPngIcc(await encodePng(decoded.rgba, decoded.width, decoded.height), pngIccChunk(image.bytes))
    if (decoded.transparent || png.length <= CONVERT_ABOVE_BYTES) {
      bytes = png
      mimeType = 'image/png'
    }
  }
  if (!bytes) {
    const chunk = fromPng ? pngIccChunk(image.bytes) : null
    const profile = chunk ? iccProfileFromPngChunk(chunk) : null
    const segments = fromPng ? (profile ? iccSegmentsFromProfile(profile) : []) : jpegIccSegments(image.bytes)
    bytes = withJpegIcc(encodeJpeg(transformForJpeg(decoded.rgba, decoded.width, decoded.height), JPEG_QUALITY), segments)
  }
  // 换了反而更大的（原图本来就压得很狠）不换，除非原图自己就过不了上游的限制。
  const mustReplace = image.bytes.length > UPLOAD_MAX_IMAGE_BYTES
    || dimensions.width * dimensions.height > UPLOAD_MAX_IMAGE_PIXELS
  if (bytes.length >= image.bytes.length && !mustReplace) return null
  const name = mimeType === image.mimeType ? image.name : replaceExtension(image.name, '.jpg')
  return { bytes, mimeType, name }
}

function megabytes(bytes) {
  return (Math.ceil((bytes / (1024 * 1024)) * 10) / 10).toFixed(1)
}

/**
 * 这几份要传的参考图过不过得了上游的三道限制。过得了返回空串；过不了返回给客户看的那句话，写明是哪一道、超了多少。
 */
export function uploadLimitProblem(images, probe) {
  const notCharged = '尚未开始生成，未产生扣费。'
  for (const image of images) {
    const size = image.bytes.length
    if (size > UPLOAD_MAX_IMAGE_BYTES) {
      return `参考图「${image.name}」为 ${megabytes(size)}MB，超过单张 20MB 的上限 ${megabytes(size - UPLOAD_MAX_IMAGE_BYTES)}MB，且无法自动缩小。${notCharged}请将图片缩小或另存为 JPEG 后重试。`
    }
    const dimensions = probe.dimensions(image.bytes)
    const pixels = dimensions ? dimensions.width * dimensions.height : 0
    if (pixels > UPLOAD_MAX_IMAGE_PIXELS) {
      const over = Math.ceil((pixels - UPLOAD_MAX_IMAGE_PIXELS) / 10_000)
      return `参考图「${image.name}」为 ${dimensions.width}x${dimensions.height}（约 ${Math.round(pixels / 10_000)} 万像素），超过单张 6000 万像素的上限 ${over} 万像素，且无法自动缩小。${notCharged}请将图片缩小后重试。`
    }
  }
  const total = images.reduce((sum, image) => sum + image.bytes.length, 0)
  if (total > UPLOAD_MAX_TOTAL_BYTES) {
    return `${images.length} 张参考图合计 ${megabytes(total)}MB，超过合计 45MB 的上限 ${megabytes(total - UPLOAD_MAX_TOTAL_BYTES)}MB。${notCharged}请减少参考图的张数，或将图片缩小后重试。`
  }
  return ''
}

/**
 * 把这次要传的参考图准备好。返回 { images, shrunk, problem }：images 是实际要传的那几份，shrunk 是缩小了几张；
 * problem 不为空时不要发请求，把它原样交给客户。
 *
 * options.maxSide 是最长边的上限；options.probe 是调用方读宽高（dimensions）和 JPEG 拍摄方向（orientation）的两个函数，
 * 两个脚本各有一份，这里不再抄第三份；options.shrink 为 false 时不缩小、只查限制（验收和排查时用）。
 */
export async function prepareReferenceImages(sources, options) {
  const images = []
  let shrunk = 0
  for (const source of sources) {
    let smaller = null
    if (options.shrink !== false) {
      try {
        smaller = await shrinkReferenceImage(source, options.maxSide, options.probe)
      } catch {
        // 解不了、内存不够都按缩不了算，下面照样查限制。
        smaller = null
      }
    }
    if (smaller) shrunk += 1
    images.push(smaller ?? source)
  }
  return { images, shrunk, problem: uploadLimitProblem(images, options.probe) }
}

// 请求体什么时候发完，Node 自带的 fetch 不直接告诉调用方，只在诊断频道里发布：建请求、请求头发出去、请求体发完各一条。
// 建请求那一条是在调用 fetch 的那条异步链上发布的，靠它把请求对象和这一次看护对上；后两条按请求对象找回来。
// 哪个版本的 Node 没有这些频道，计时就不会开始，等同没有这道看护，照旧等到总超时。
const uploads = new AsyncLocalStorage()
const owners = new WeakMap()
let subscribed = false

function ownerOf(message) {
  const request = message?.request
  return request && typeof request === 'object' ? owners.get(request) : undefined
}

function subscribeOnce() {
  if (subscribed) return
  subscribed = true
  try {
    diagnosticsChannel.subscribe('undici:request:create', (message) => {
      const watch = uploads.getStore()
      const request = message?.request
      // 走代理时先发给代理的 CONNECT 不是这次上传。
      if (watch && request && typeof request === 'object' && request.method !== 'CONNECT') owners.set(request, watch)
    })
    diagnosticsChannel.subscribe('undici:client:sendHeaders', (message) => ownerOf(message)?.begin())
    diagnosticsChannel.subscribe('undici:request:bodySent', (message) => ownerOf(message)?.finish())
  } catch {
    // 订阅不上不影响出图。
  }
}

/**
 * 看着一次带参考图的请求：请求头发出去以后 limitMs 内请求体还没发完，就调 onStall（调用方在里面中止请求），
 * 此后 stalled() 为 true。用法：`await watch.run(() => fetch(...))`，不管成败最后调 `watch.stop()`。
 */
export function createUploadWatch(onStall, limitMs = UPLOAD_LIMIT_MS) {
  subscribeOnce()
  let timer = null
  let finished = false
  let stalled = false
  const watch = {
    begin() {
      if (timer || finished) return
      timer = setTimeout(() => {
        if (finished) return
        stalled = true
        onStall()
      }, limitMs)
    },
    finish() {
      finished = true
      clearTimeout(timer)
    },
  }
  return {
    run(send) {
      return uploads.run(watch, send)
    },
    stalled() {
      return stalled
    },
    stop() {
      watch.finish()
    },
  }
}
