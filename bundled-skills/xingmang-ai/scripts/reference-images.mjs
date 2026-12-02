// 改图用的参考图，上传前在本机先处理一遍：太大的缩小，缩不了的按上游的三道限制先查，另外看着上传，
// 60 秒还没传完就中断。画图工具（mcp-server.mjs）和技能脚本（generate.mjs）共用，都是带了参考图才读这个文件；
// 读不到时它们照旧原样上传，只保留单张 20MB 的上限。
//
// 缩小在 reference-shrink.mjs 里做，这里一张图起一个 Node 进程去跑它（为什么单开进程写在那个文件开头）。
// 进程到点还没交结果就停掉，那张图按缩不了算。这个文件自己不读 reference-shrink.mjs（只把它的位置交给新进程），
// 所以那一份、解码器或做预览的那份缺了，进程起来就退，图按缩不了算，下面的检查和看护照旧。

import { AsyncLocalStorage } from 'node:async_hooks'
import { Buffer } from 'node:buffer'
import { spawn } from 'node:child_process'
import diagnosticsChannel from 'node:diagnostics_channel'
import { fileURLToPath } from 'node:url'

// 改图的清晰度本来就封顶在 2K，比它大的参考图只是白传；输出是 4K 时放宽到 4096。
export const REFERENCE_MAX_SIDE = 2048
export const REFERENCE_MAX_SIDE_4K = 4096
// 上游对参考图的三道限制（2026-11-26 实测：单张 24.69MB 通过、24.90MB 被拒；单张超过 6000 万像素传完才被拒；
// 合计 48MB 通过，57MB 被主力上游拒收后改由订阅账号出图，慢一倍而且不按要求的尺寸出）。本机留了余量，换上游时要重测。
export const UPLOAD_MAX_IMAGE_BYTES = 20 * 1024 * 1024
export const UPLOAD_MAX_IMAGE_PIXELS = 60_000_000
export const UPLOAD_MAX_TOTAL_BYTES = 45 * 1024 * 1024
// 读进来准备缩小的原图最大多少（一张 9000x9000 的照片约 30～45MB）。再大的不读。
export const SOURCE_MAX_IMAGE_BYTES = 64 * 1024 * 1024
export const UPLOAD_LIMIT_MS = 60_000
export const UPLOAD_STALLED_MESSAGE = '参考图上传太慢，已中断。尚未开始生成，未产生扣费；请检查网络后重试。'
export const REFERENCE_SHRUNK_NOTE = '参考图已缩小后上传。'
// 缩一张图最多等这么久（2400 万像素的照片在一般的电脑上一两秒）。到点还没好就停掉那个进程，按缩不了算。
export const SHRINK_LIMIT_MS = 30_000
// 缩图进程 JS 堆的上限。图像数据不算在堆里，这个数只管解码器的小对象。
const SHRINK_CHILD_HEAP_MB = 1024
// 超过这个体积的不透明图转成 JPEG；缩小以后的 PNG 超过它也转。
export const CONVERT_ABOVE_BYTES = 4 * 1024 * 1024
// 起进程时带的参数，reference-shrink.mjs 靠它认出「这是来缩图的」。
export const SHRINK_CHILD_FLAG = '--shrink-reference'
// 进程之间一次交接最多这么大：原图最大 64MB，加上一点说明。
export const SHRINK_MESSAGE_MAX_BYTES = 72 * 1024 * 1024
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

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
 * 这张图值不值得去缩：最长边超过 maxSide，或者体积超过约 4MB。dimensions 是 { width, height }，读不出来就不缩。
 */
export function shrinkWorthTrying(byteLength, dimensions, maxSide) {
  if (!dimensions || !(dimensions.width > 0) || !(dimensions.height > 0)) return false
  return Math.max(dimensions.width, dimensions.height) > maxSide || byteLength > CONVERT_ABOVE_BYTES
}

// 进程之间交接的格式，两个方向一样：4 字节的说明长度、JSON 写的说明、后面跟图的字节。
export function packShrinkMessage(header, bytes) {
  const text = Buffer.from(JSON.stringify(header), 'utf8')
  const length = Buffer.alloc(4)
  length.writeUInt32BE(text.length)
  return bytes ? [length, text, bytes] : [length, text]
}

export function unpackShrinkMessage(message) {
  if (message.length < 4) return null
  const length = message.readUInt32BE(0)
  if (length > message.length - 4) return null
  try {
    const header = JSON.parse(message.toString('utf8', 4, 4 + length))
    if (typeof header !== 'object' || header === null || Array.isArray(header)) return null
    return { header, bytes: message.subarray(4 + length) }
  } catch {
    return null
  }
}

// 缩图进程用不着知道密钥文件在哪，也不该被外面的 NODE_OPTIONS 改变行为（它跑的是第三方的解码器）。
export function shrinkChildEnvironment() {
  const env = {}
  for (const [key, value] of Object.entries(process.env)) {
    if (key.toUpperCase().startsWith('XINGMANG_IMAGE_') || key.toUpperCase() === 'NODE_OPTIONS') continue
    env[key] = value
  }
  return env
}

// 缩图进程交回来的东西当外来数据看：格式只能是这两种，字节的开头要对得上。
function readShrinkReply(message) {
  const reply = unpackShrinkMessage(message)
  if (!reply || reply.header.shrunk !== true) return null
  const { mimeType, name } = reply.header
  const { bytes } = reply
  if (typeof name !== 'string' || !name || bytes.length < 8) return null
  if (mimeType === 'image/jpeg' && bytes[0] === 0xff && bytes[1] === 0xd8) return { bytes, mimeType, name }
  if (mimeType === 'image/png' && bytes.subarray(0, 8).equals(PNG_SIGNATURE)) return { bytes, mimeType, name }
  return null
}

/**
 * 起一个 Node 进程缩一张图。返回换好的 { bytes, mimeType, name }；不用换、缩不了、进程起不来、超时，都返回 null。
 */
function shrinkInChild(image, maxSide, facts, limitMs) {
  return new Promise((resolve) => {
    let child = null
    let timer = null
    let settled = false
    const chunks = []
    let received = 0
    function stop() {
      try {
        child?.kill()
      } catch {
        // 已经结束了。
      }
    }
    function finish(value) {
      if (settled) return
      settled = true
      clearTimeout(timer)
      process.removeListener('exit', stop)
      stop()
      resolve(value)
    }
    try {
      child = spawn(
        process.execPath,
        [`--max-old-space-size=${SHRINK_CHILD_HEAP_MB}`, fileURLToPath(new URL('./reference-shrink.mjs', import.meta.url)), SHRINK_CHILD_FLAG],
        { stdio: ['pipe', 'pipe', 'ignore'], env: shrinkChildEnvironment(), windowsHide: true },
      )
    } catch {
      resolve(null)
      return
    }
    // 画图工具自己先退出时把它一起带走，不留一个没人收的进程。
    process.once('exit', stop)
    timer = setTimeout(() => finish(null), limitMs)
    child.once('error', () => finish(null))
    child.stdout.on('data', (chunk) => {
      received += chunk.length
      if (received > SHRINK_MESSAGE_MAX_BYTES) {
        finish(null)
        return
      }
      chunks.push(chunk)
    })
    child.once('close', (code) => finish(code === 0 ? readShrinkReply(Buffer.concat(chunks)) : null))
    // 进程提前结束时往它的输入里写会报错，结果由上面的 close 定。
    child.stdin.on('error', () => {})
    for (const part of packShrinkMessage({ mimeType: image.mimeType, name: image.name, maxSide, facts })) child.stdin.write(part)
    child.stdin.end(image.bytes)
  })
}

// 一次只起一个缩图进程。画图工具可以几张图同时画，各带几张大参考图时，几个进程各占几百 MB，内存紧的电脑会被拖住。
let lastTurn = Promise.resolve()

function settled() {}

/**
 * 排队做：前一个做完（不管成败）下一个才开始。返回这一个自己的结果。
 */
export function inTurn(task) {
  const result = lastTurn.then(task)
  lastTurn = result.then(settled, settled)
  return result
}

/**
 * 把这次要传的参考图准备好。返回 { images, shrunk, problem }：images 是实际要传的那几份，shrunk 是缩小了几张；
 * problem 不为空时不要发请求，把它原样交给客户。
 *
 * options.maxSide 是最长边的上限；options.probe 是调用方读宽高（dimensions）和 JPEG 拍摄方向（orientation）的两个函数，
 * 两个脚本各有一份，这里不再抄第三份；options.shrink 为 false 时不缩小、只查限制（验收和排查时用）；
 * options.shrinkLimitMs 是缩一张图最多等多久，不给就是 SHRINK_LIMIT_MS。
 */
export async function prepareReferenceImages(sources, options) {
  const images = []
  let shrunk = 0
  for (const source of sources) {
    let smaller = null
    if (options.shrink !== false) {
      const dimensions = options.probe.dimensions(source.bytes)
      if (shrinkWorthTrying(source.bytes.length, dimensions, options.maxSide)) {
        const facts = {
          dimensions: { width: dimensions.width, height: dimensions.height },
          orientation: source.mimeType === 'image/jpeg' ? options.probe.orientation(source.bytes) : 1,
          mustReplace: source.bytes.length > UPLOAD_MAX_IMAGE_BYTES || dimensions.width * dimensions.height > UPLOAD_MAX_IMAGE_PIXELS,
        }
        // 等的时间从轮到它、进程起来那一刻算，排队的时候不算。
        smaller = await inTurn(() => shrinkInChild(source, options.maxSide, facts, options.shrinkLimitMs ?? SHRINK_LIMIT_MS))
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
