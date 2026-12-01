// 图片服务只回了一条图片链接、没有图片数据时，按链接把图取回来（优化需求 C3）。画图工具 mcp-server.mjs 和命令行
// 脚本 generate.mjs 都是回包里只有链接时才读这个文件。
//
// 走到这里图已经画好、扣过费，再取一次不花钱。链接给出来那一刻图可能还没放好，过一会儿再取多半就有了，所以取不到
// 隔一会儿再试，整个过程（连同等的时间）不超过 60 秒。最后还是取不回来就交回去，由调用的脚本说明「图片已生成，
// 但下载失败」；这里不重新生成。
//
// The link comes out of the image service's answer, so it is not trusted: https only, no credentials in it, a
// host name rather than an address, every redirect hop checked the same way, 32MB at most, and the bytes have to
// start like a PNG, JPEG or WebP. The account key is never sent to the link. Host names are not resolved and
// checked against private ranges here: behind a fake-IP proxy every name resolves to 198.18.x.x, and a lookup
// that is not pinned to the connection would not hold against rebinding anyway. What bounds a hostile link is
// that nothing but a recognised image is kept and nothing the link answers is shown to anyone.

export const MAX_DOWNLOAD_BYTES = 32 * 1024 * 1024
const DOWNLOAD_DEADLINE_MS = 60_000
const RETRY_DELAYS_MS = [2_000, 5_000, 10_000, 20_000]
// 链接可能还没生效（403、404），对方一时忙（408、425、429、5xx）：过一会儿再取。别的状态码是对方说清楚了不给。
const RETRYABLE_STATUSES = new Set([403, 404, 408, 425, 429])
const MAX_REDIRECTS = 3
const MAX_LINK_LENGTH = 4096

/** 取不回来时抛的错。reason 只给日志看（哪一步、什么状态），不是给客户的话。 */
export class ImageDownloadFailure extends Error {
  constructor(reason, retryable = false) {
    super(reason)
    this.retryable = retryable
    // 试了几次、链接在哪个域名：链接本身带着签名，不记整条。
    this.attempts = 1
    this.host = ''
  }
}

/** 能去取的链接返回 URL，不能取的返回 null。 */
export function parseImageLink(value) {
  if (typeof value !== 'string' || !value || value.length > MAX_LINK_LENGTH) return null
  let parsed
  try {
    parsed = new URL(value)
  } catch {
    return null
  }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password) return null
  const host = parsed.hostname.toLowerCase()
  // URL 已经把 0x7f.1、2130706433 这类写法规整成点分十进制，IPv6 带方括号。
  if (!host || host.startsWith('[') || /^\d+(?:\.\d+){3}$/.test(host)) return null
  if (host === 'localhost' || host.endsWith('.localhost') || !host.includes('.')) return null
  return parsed
}

function isImage(bytes) {
  if (bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return true
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return true
  return bytes.length >= 12 && bytes.subarray(0, 4).toString('latin1') === 'RIFF' && bytes.subarray(8, 12).toString('latin1') === 'WEBP'
}

async function readBounded(response) {
  const declared = Number(response.headers.get('content-length'))
  if (Number.isFinite(declared) && declared > MAX_DOWNLOAD_BYTES) {
    await response.body?.cancel().catch(() => undefined)
    throw new ImageDownloadFailure('超过 32MB')
  }
  if (!response.body) return Buffer.alloc(0)
  const reader = response.body.getReader()
  const chunks = []
  let total = 0
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    total += value.byteLength
    if (total > MAX_DOWNLOAD_BYTES) {
      await reader.cancel().catch(() => undefined)
      throw new ImageDownloadFailure('超过 32MB')
    }
    chunks.push(Buffer.from(value))
  }
  return Buffer.concat(chunks)
}

async function fetchOnce(link, deadline) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), Math.max(1, deadline - Date.now()))
  try {
    let current = link
    for (let hop = 0; ; hop += 1) {
      const response = await fetch(current.href, {
        method: 'GET',
        // Followed by hand, so that every hop goes through parseImageLink.
        redirect: 'manual',
        signal: controller.signal,
        headers: { Accept: 'image/png,image/jpeg,image/webp' },
      })
      if (response.status >= 300 && response.status < 400) {
        await response.body?.cancel().catch(() => undefined)
        const location = response.headers.get('location')
        let next = null
        try {
          next = location && hop < MAX_REDIRECTS ? parseImageLink(new URL(location, current).href) : null
        } catch {
          next = null
        }
        if (!next) throw new ImageDownloadFailure('重定向到了不能取的地址')
        current = next
        continue
      }
      if (!response.ok) {
        await response.body?.cancel().catch(() => undefined)
        throw new ImageDownloadFailure(`HTTP ${response.status}`, RETRYABLE_STATUSES.has(response.status) || response.status >= 500)
      }
      const bytes = await readBounded(response)
      // 内容是空的多半是还没放好，过一会儿再取；有内容却不是图片，再取也一样。
      if (bytes.length === 0) throw new ImageDownloadFailure('内容是空的', true)
      if (!isImage(bytes)) throw new ImageDownloadFailure('内容不是 PNG、JPEG 或 WebP')
      return bytes
    }
  } catch (error) {
    if (error instanceof ImageDownloadFailure) throw error
    // 连不上、读到一半断了、超时：过一会儿再取。
    throw new ImageDownloadFailure(controller.signal.aborted ? '超时' : '连接失败', true)
  } finally {
    clearTimeout(timer)
  }
}

function wait(delayMs) {
  return new Promise((resolve) => setTimeout(resolve, delayMs))
}

/** 按链接取图，返回图片的字节。取不回来抛 ImageDownloadFailure。 */
export async function downloadImageLink(value) {
  const link = parseImageLink(value)
  if (!link) throw new ImageDownloadFailure('链接不是公开的 https 域名地址')
  const deadline = Date.now() + DOWNLOAD_DEADLINE_MS
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await fetchOnce(link, deadline)
    } catch (error) {
      const failure = error instanceof ImageDownloadFailure ? error : new ImageDownloadFailure('连接失败')
      const delay = RETRY_DELAYS_MS[attempt - 1]
      if (!failure.retryable || delay === undefined || Date.now() + delay >= deadline) {
        failure.attempts = attempt
        failure.host = link.hostname
        throw failure
      }
      await wait(delay)
    }
  }
}
