// 改图用的参考图，上传前按上游的限制先查一遍，另外看着上传，60 秒还没传完就中断。画图工具（mcp-server.mjs）和
// 技能脚本（generate.mjs）共用，都是带了参考图才读这个文件；读不到时它们照旧上传，只保留读文件时那道单张 20MB。
//
// 这里不解码图片：宽高由调用方从文件头读出来（两个脚本各有一份 readImageDimensions），图片的字节原样上传。

import { AsyncLocalStorage } from 'node:async_hooks'
import diagnosticsChannel from 'node:diagnostics_channel'

// 上游对参考图的三道限制（2026-11-26 实测：单张 24.69MB 通过、24.90MB 被拒；单张超过 6000 万像素传完才被拒；
// 合计 48MB 通过，57MB 被主力上游拒收后改由订阅账号出图，慢一倍而且不按要求的尺寸出）。本机留了余量，换上游时要重测。
// 单张 20MB 那一道在两个脚本读文件的地方（超过的不读进来），这里查另外两道。
export const UPLOAD_MAX_IMAGE_PIXELS = 60_000_000
export const UPLOAD_MAX_TOTAL_BYTES = 45 * 1024 * 1024
export const UPLOAD_LIMIT_MS = 60_000
export const UPLOAD_STALLED_MESSAGE = '参考图上传太慢，已中断。尚未开始生成，未产生扣费；请检查网络后重试。'

function megabytes(bytes) {
  return (Math.ceil((bytes / (1024 * 1024)) * 10) / 10).toFixed(1)
}

/**
 * 这几张要传的参考图过不过得了上游的像素和合计体积两道限制。过得了返回空串；过不了返回给客户看的那句话，
 * 写明是哪一道、超了多少。dimensionsOf 是调用方读宽高的函数，读不出宽高的那一张不按像素拦。
 */
export function uploadLimitProblem(images, dimensionsOf) {
  const notCharged = '尚未开始生成，未产生扣费。'
  for (const image of images) {
    const dimensions = dimensionsOf(image.bytes)
    const pixels = dimensions ? dimensions.width * dimensions.height : 0
    if (pixels > UPLOAD_MAX_IMAGE_PIXELS) {
      const over = Math.ceil((pixels - UPLOAD_MAX_IMAGE_PIXELS) / 10_000)
      return `参考图「${image.name}」为 ${dimensions.width}x${dimensions.height}（约 ${Math.round(pixels / 10_000)} 万像素），超过单张 6000 万像素的上限 ${over} 万像素。${notCharged}请将图片缩小后重试。`
    }
  }
  const total = images.reduce((sum, image) => sum + image.bytes.length, 0)
  if (total > UPLOAD_MAX_TOTAL_BYTES) {
    return `${images.length} 张参考图合计 ${megabytes(total)}MB，超过合计 45MB 的上限 ${megabytes(total - UPLOAD_MAX_TOTAL_BYTES)}MB。${notCharged}请减少参考图的张数，或将图片缩小后重试。`
  }
  return ''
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
