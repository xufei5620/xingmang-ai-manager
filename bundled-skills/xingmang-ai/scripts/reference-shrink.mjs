// 把一张参考图换成更小的一份（见 reference-images.mjs）：解开、按区域平均缩小、照拍摄方向摆正、带上色彩配置、重新编码。
// 这个文件有两种用法：reference-images.mjs 一张图起一个 Node 进程来跑它（图从标准输入进来，结果从标准输出回去）；
// 用例直接调 shrinkReferenceImage。两个进程怎么交接、哪些图值得缩，定在 reference-images.mjs 里，这里只管读：
// 那个文件不反过来读这一份，所以这一份或它用到的文件缺了，参考图只是不缩小，上传前的检查和看护照旧。
//
// JPEG 由随文件夹带的开源库 jpeg-js 0.4.4 的解码器解（jpeg-js-decoder.cjs，原样没改，许可在 jpeg-js-LICENSE.txt）；
// PNG 的解压是 Node 自带的 zlib，行的还原和两种格式的编码在 image-preview.mjs 里。
//
// 为什么单开进程：解一张 2400 万像素的照片要几百 MB 内存、一两秒。放在画图工具自己的进程里（哪怕是工作线程），
// 用完的内存系统收不回去，画图工具会一直占着；单开的进程一结束就全还了，卡住了也能直接停掉。

import { Buffer } from 'node:buffer'
import { realpathSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { inflateSync } from 'node:zlib'
import { encodeJpeg, encodePng, readPngRows, transformForJpeg } from './image-preview.mjs'
import {
  CONVERT_ABOVE_BYTES,
  SHRINK_CHILD_FLAG,
  SHRINK_MESSAGE_MAX_BYTES,
  packShrinkMessage,
  shrinkWorthTrying,
  unpackShrinkMessage,
} from './reference-images.mjs'

const JPEG_QUALITY = 90
// PNG 是一行一行解的，多大的图都只占一张结果图的内存，这里只挡明显不对的尺寸。
const PNG_MAX_SOURCE_PIXELS = 200_000_000
// JPEG 交给库整张解。库自己记着要用多少内存，超过这个数就不解（用的是它的默认值）：4:2:0 的照片大约到 3700 万像素，
// 4:4:4 的到 2400 万像素，进程实际占用约是这个数的 1.7 倍。再大的照片按缩不了算，照旧原样上传或者提示客户自己缩小。
const JPEG_MEMORY_BUDGET_MB = 512
const JPEG_MAX_MEGAPIXELS = 100
const ICC_MAX_BYTES = 4 * 1024 * 1024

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

// JPEG 的帧头：哪一种编码、位深、宽高、每个分量横竖各采样几倍。只走到帧头为止，不碰图像数据。
function jpegFrame(bytes) {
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
    // C0～CF 里除了 C4（哈夫曼表）、C8、CC（算术编码表）都是帧头。
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      if (length < 8) return null
      const count = bytes[offset + 9]
      if (length < 8 + count * 3) return null
      const sampling = []
      for (let index = 0; index < count; index += 1) {
        const factors = bytes[offset + 11 + index * 3]
        sampling.push({ h: factors >> 4, v: factors & 15 })
      }
      return {
        kind: marker - 0xc0,
        precision: bytes[offset + 4],
        height: bytes.readUInt16BE(offset + 5),
        width: bytes.readUInt16BE(offset + 7),
        sampling,
      }
    }
    offset += 2 + length
  }
  return null
}

// 库解这张图一共要记多少字节的账（跟它自己的记法一致：每个 8x8 的块 256 字节的系数加 64 字节的像素，
// 再加按分量摆开的一份和最后交出来的 RGB）。先算一遍，明摆着超的就不让它白解几秒再报超。
function jpegMemoryNeeded(frame) {
  const maxH = Math.max(...frame.sampling.map((entry) => entry.h))
  const maxV = Math.max(...frame.sampling.map((entry) => entry.v))
  const mcusPerLine = Math.ceil(frame.width / 8 / maxH)
  const mcusPerColumn = Math.ceil(frame.height / 8 / maxV)
  let blocks = 0
  for (const { h, v } of frame.sampling) blocks += mcusPerLine * h * mcusPerColumn * v
  return blocks * 320 + frame.width * frame.height * (frame.sampling.length + 3)
}

// 扫描 SOS 之前的 Adobe APP14 段，取出色彩变换码：3 分量里 0 表示原始 RGB、1 表示 YCbCr。
// jpeg-js 0.4.4 把 transformCode === 0 当成了假值，未传 colorTransform 时仍按 YCbCr 解码导致 RGB JPEG 偏色；
// 这里读出后显式传 colorTransform: false 即可绕开该上游缺陷，不改动原版解码库。
function jpegAdobeTransformCode(bytes) {
  let code = null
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
    if (marker === 0xee && length >= 14 && bytes.toString('latin1', offset + 4, offset + 10) === 'Adobe\0') {
      code = bytes[offset + 15]
    }
    offset += 2 + length
  }
  return code
}

let jpegDecoder = null

/**
 * 用 jpeg-js 解一张 JPEG，返回 { width, height, data }，data 每像素 3 字节（RGB）。解不了就抛错。
 *
 * 只把库解出来颜色靠得住的交给它：8 位、基线或渐进式、灰度或三个分量。四个分量的（CMYK）库会不看色彩配置直接换算，
 * 颜色会偏，所以不解；文件有损坏时库的宽容模式会补出一张图来，这里关掉，坏文件一律按解不了算。
 */
export function decodeJpegRgb(bytes) {
  const frame = jpegFrame(bytes)
  if (!frame || frame.kind > 2 || frame.precision !== 8 || (frame.sampling.length !== 1 && frame.sampling.length !== 3)) {
    throw new Error('unsupported JPEG')
  }
  if (!(frame.width > 0) || !(frame.height > 0) || frame.sampling.some(({ h, v }) => h < 1 || h > 4 || v < 1 || v > 4)) {
    throw new Error('unsupported JPEG')
  }
  if (jpegMemoryNeeded(frame) > JPEG_MEMORY_BUDGET_MB * 1024 * 1024) throw new Error('JPEG too large to decode')
  const adobeTransform = frame.sampling.length === 3 ? jpegAdobeTransformCode(bytes) : null
  jpegDecoder ??= createRequire(import.meta.url)('./jpeg-js-decoder.cjs')
  const decoded = jpegDecoder(bytes, {
    useTArray: true,
    formatAsRGBA: false,
    tolerantDecoding: false,
    maxResolutionInMP: JPEG_MAX_MEGAPIXELS,
    maxMemoryUsageInMB: JPEG_MEMORY_BUDGET_MB,
    ...(adobeTransform === 0 ? { colorTransform: false } : {}),
  })
  if (decoded.width !== frame.width || decoded.height !== frame.height || decoded.data.length !== frame.width * frame.height * 3) {
    throw new Error('unexpected JPEG size')
  }
  return { width: decoded.width, height: decoded.height, data: decoded.data }
}

/**
 * 解开一张图并缩到最长边不超过 maxSide。返回 { width, height, rgba, transparent, scaled }；格式不认识、
 * 解不了、太大，返回 null（JPEG 解不了时抛错，调用方一样按缩不了算）。
 */
async function decodeScaled(image, maxSide, orientation) {
  if (image.mimeType === 'image/png') {
    let scaler = null
    function onHeader({ width, height }) {
      if (!(width > 0) || !(height > 0) || width * height > PNG_MAX_SOURCE_PIXELS) return false
      scaler = createRowScaler(width, height, maxSide)
      return true
    }
    const complete = await readPngRows(image.bytes, onHeader, (y, pixels) => scaler.addRow(y, pixels, 4))
    return complete ? { ...scaler.finish(), scaled: scaler.scaled } : null
  }
  if (image.mimeType !== 'image/jpeg') return null
  const { width, height, data } = decodeJpegRgb(image.bytes)
  const scaler = createRowScaler(width, height, maxSide)
  const stride = width * 3
  for (let y = 0; y < height; y += 1) scaler.addRow(y, data.subarray(y * stride, (y + 1) * stride), 3)
  const turned = orientRgba(scaler.finish(), orientation)
  return { ...turned, scaled: scaler.scaled }
}

/**
 * 一张参考图上传前换成更小的一份：最长边超过 maxSide 的等比缩小；超过约 4MB 的不透明图转成 JPEG；
 * 透明底的保持 PNG。返回换好的 { bytes, mimeType, name }；不用换、换不了、换了也不见小，返回 null。
 *
 * facts 是调用方先读好的三件事：dimensions（宽高）、orientation（JPEG 的拍摄方向，1～8）、
 * mustReplace（原图自己就过不了上游的限制，换出来更大也要换）。
 */
export async function shrinkReferenceImage(image, maxSide, facts) {
  const dimensions = facts?.dimensions
  if (!shrinkWorthTrying(image.bytes.length, dimensions, maxSide)) return null
  const decoded = await decodeScaled(image, maxSide, facts.orientation)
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
  if (bytes.length >= image.bytes.length && !facts.mustReplace) return null
  const name = mimeType === image.mimeType ? image.name : replaceExtension(image.name, '.jpg')
  return { bytes, mimeType, name }
}

async function writeStreamChunks(stream, parts) {
  for (const part of parts) {
    if (part.length === 0) continue
    if (!stream.write(part)) {
      await new Promise((resolve, reject) => {
        const onDrain = () => { cleanup(); resolve() }
        const onError = (error) => { cleanup(); reject(error) }
        const onClose = () => { cleanup(); resolve() }
        function cleanup() {
          stream.off('drain', onDrain)
          stream.off('error', onError)
          stream.off('close', onClose)
        }
        stream.once('drain', onDrain)
        stream.once('error', onError)
        stream.once('close', onClose)
      })
    }
  }
}

// 当缩图进程用：从标准输入收一张图，缩好了从标准输出交回去，缩不了交回一句「没缩」，然后就结束。
async function runShrinkChild() {
  let reply = packShrinkMessage({ shrunk: false })
  try {
    const chunks = []
    let size = 0
    for await (const chunk of process.stdin) {
      size += chunk.length
      if (size > SHRINK_MESSAGE_MAX_BYTES) throw new Error('too large')
      chunks.push(chunk)
    }
    const job = unpackShrinkMessage(Buffer.concat(chunks))
    const { mimeType, name, maxSide, facts } = job?.header ?? {}
    if (typeof mimeType !== 'string' || typeof name !== 'string' || !(maxSide > 0) || typeof facts !== 'object' || facts === null) {
      throw new Error('bad job')
    }
    const result = await shrinkReferenceImage({ bytes: job.bytes, mimeType, name }, maxSide, facts)
    if (result) reply = packShrinkMessage({ shrunk: true, mimeType: result.mimeType, name: result.name }, result.bytes)
  } catch {
    // 解不了、内存不够都按缩不了算。
  }
  // 不调 process.exit，并等待管道背压排空：几 MB 的结果不会被截断。
  try {
    await writeStreamChunks(process.stdout, reply)
  } catch {
    // 父进程已关闭管道（超时取消等），正常退出即可。
  }
}

/**
 * 核对入口路径是不是本脚本：先用 realpathSync.native 穿透目录联接（如用户目录搬到其他盘），
 * Windows 上忽略盘符与路径大小写差异。
 */
export function isSameScriptEntry(
  entryPath,
  moduleUrl,
  platform = process.platform,
  resolveRealPath = realpathSync.native ?? realpathSync,
) {
  if (typeof entryPath !== 'string' || !entryPath) return false
  const windows = platform === 'win32'
  const modulePath = fileURLToPath(moduleUrl, { windows })
  const normalize = (value) => (windows ? value.toLowerCase() : value)
  const resolve = windows ? path.win32.resolve : path.posix.resolve
  try {
    return normalize(resolveRealPath(entryPath)) === normalize(resolveRealPath(modulePath))
  } catch {
    return normalize(resolve(entryPath)) === normalize(resolve(modulePath))
  }
}

// 只有被直接当成入口、并且带着那个参数起起来的，才是缩图进程；被别的脚本 import 进去的不是。
function startedAsShrinkChild() {
  return process.argv[2] === SHRINK_CHILD_FLAG && isSameScriptEntry(process.argv[1], import.meta.url)
}

if (startedAsShrinkChild()) await runShrinkChild()
