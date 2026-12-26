/**
 * 录音窗口里的那一页。内容写死在代码里，由窗口自己的分区直接给，不走网络，也不从磁盘读。
 * 页面本身什么都不做，开麦、收声都在 recorder-preload.ts。
 */

/** `.invalid` 是保留的后缀，就算拦截没生效也解析不出地址。要 https 是因为只有安全来源才给用麦克风。 */
export const recorderOrigin = 'https://speech.invalid'
export const recorderPageUrl = `${recorderOrigin}/recorder.html`
export const recorderWorkletUrl = `${recorderOrigin}/recorder-worklet.js`

export const recorderContentSecurityPolicy = "default-src 'none'; script-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'"

/** 攒够 0.1 秒发一次。收到任意消息就把剩下不满一块的也发出来，再回一个 null 表示发完了。 */
const workletSource = `class SpeechRecorder extends AudioWorkletProcessor {
  constructor() {
    super()
    this.block = new Float32Array(1600)
    this.used = 0
    this.port.onmessage = () => {
      if (this.used > 0) this.port.postMessage(this.block.slice(0, this.used))
      this.used = 0
      this.port.postMessage(null)
    }
  }
  process(inputs) {
    const input = inputs[0] && inputs[0][0]
    if (!input) return true
    for (let offset = 0; offset < input.length;) {
      const count = Math.min(input.length - offset, this.block.length - this.used)
      this.block.set(input.subarray(offset, offset + count), this.used)
      this.used += count
      offset += count
      if (this.used === this.block.length) {
        this.port.postMessage(this.block.slice())
        this.used = 0
      }
    }
    return true
  }
}
registerProcessor('speech-recorder', SpeechRecorder)
`

const recorderFiles: Readonly<Record<string, readonly [string, string]>> = {
  [recorderPageUrl]: ['text/html; charset=utf-8', '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>语音听写</title></head><body></body></html>'],
  [recorderWorkletUrl]: ['text/javascript; charset=utf-8', workletSource],
}

export function isRecorderFile(url: string): boolean {
  return Object.hasOwn(recorderFiles, url)
}

export function serveRecorderFile(url: string): Response {
  const file = isRecorderFile(url) ? recorderFiles[url] : null
  if (!file) return new Response(null, { status: 404 })
  return new Response(file[1], {
    headers: {
      'content-type': file[0],
      'content-security-policy': recorderContentSecurityPolicy,
      'x-content-type-options': 'nosniff',
      'cache-control': 'no-store',
    },
  })
}
