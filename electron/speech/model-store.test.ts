import { createHash, randomBytes } from 'node:crypto'
import fs from 'node:fs'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DesktopBucketAccessDeniedByServiceError } from '../desktop-bucket-ticket'
import { DesktopBucketAccessDeniedError, desktopPackageBucketOrigin, setDesktopBucketObjectSigner, validateDesktopBucketUrl } from '../desktop-package-bucket'
import { speechModelFiles, speechModelUrl, type SpeechModelFile } from './model-files'
import { createSpeechModelStore, type SpeechModelStoreOptions } from './model-store'

const contents = [Buffer.from('small detector'), Buffer.from('a much larger voice model '.repeat(40))]
const files: readonly SpeechModelFile[] = contents.map((content, index) => ({
  name: ['detector.gguf', 'voice.gguf'][index],
  bytes: content.length,
  sha256: createHash('sha256').update(content).digest('hex'),
}))
const directories: string[] = []
const servers: Server[] = []

afterEach(async () => {
  vi.useRealTimers()
  setDesktopBucketObjectSigner(null)
  for (const server of servers.splice(0)) {
    server.closeAllConnections()
    server.close()
  }
  for (const directory of directories.splice(0)) await fs.promises.rm(directory, { recursive: true, force: true })
})

type Request = NonNullable<SpeechModelStoreOptions['request']>

/** 照存储桶的样子回：认 Range，不跳转。answer 返回东西就用它的，不返回就正常给。 */
function bucket(answer: (request: { name: string, offset: number, count: number, signal: AbortSignal }) => Response | undefined | Promise<Response | undefined> = () => undefined) {
  const requests: Array<{ url: string, headers: Record<string, string> }> = []
  const request: Request = async (url, init) => {
    const headers = init.headers as Record<string, string>
    requests.push({ url, headers })
    const name = path.posix.basename(new URL(url).pathname)
    const offset = Number(/^bytes=(\d+)-$/.exec(headers.Range ?? '')?.[1] ?? 0)
    return await answer({ name, offset, count: requests.length, signal: init.signal! }) ?? serve(name, offset)
  }
  return { requests, request }
}

function serve(name: string, offset = 0, end?: number): Response {
  const content = contents[files.findIndex((file) => file.name === name)]
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (let start = offset; start < (end ?? content.length); start += 100) {
        controller.enqueue(new Uint8Array(content.subarray(start, Math.min(start + 100, end ?? content.length))))
      }
      controller.close()
    },
  })
  return new Response(body, offset > 0
    ? { status: 206, headers: { 'content-range': `bytes ${offset}-${content.length - 1}/${content.length}` } }
    : { status: 200, headers: { 'content-length': String(content.length) } })
}

async function setup(request: Request, options: Partial<SpeechModelStoreOptions> = {}) {
  const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'xm-speech-model-'))
  directories.push(root)
  const directory = path.join(root, 'speech-models')
  const waits: number[] = []
  const store = createSpeechModelStore({
    directory, files, fetch: vi.fn(), request,
    wait: async (milliseconds, signal) => { waits.push(milliseconds); signal.throwIfAborted() },
    ...options,
  })
  return { store, directory, waits }
}

function partPath(directory: string, file: SpeechModelFile): string {
  return path.join(directory, `${file.name}.${file.sha256.slice(0, 8)}.part`)
}

const never = () => new AbortController().signal

describe('speech model store', () => {
  it('downloads both files, reports the progress of the pair and only then counts as ready', async () => {
    const { request, requests } = bucket()
    const { store, directory } = await setup(request)
    expect(store.isReady()).toBe(false)
    const progress: number[] = []
    await store.download(never(), (transferred) => progress.push(transferred))
    expect(store.isReady()).toBe(true)
    expect(progress.at(-1)).toBe(store.totalBytes)
    expect([...progress].sort((left, right) => left - right)).toEqual(progress)
    expect((await fs.promises.readdir(directory)).sort()).toEqual(['detector.gguf', 'voice.gguf'])
    expect(requests.map(({ url }) => url)).toEqual(files.map((file) => `${desktopPackageBucketOrigin}/xingmang/offline/speech/1/${file.name}`))
    expect(requests[0].headers).toMatchObject({ 'Accept-Encoding': 'identity', 'Cache-Control': 'no-store' })
    expect(requests[0].headers.Range).toBeUndefined()
    await store.download(never(), () => undefined)
    expect(requests).toHaveLength(2)
  })

  it('continues where a dropped connection stopped', async () => {
    const { request, requests } = bucket(({ name, count }) => name === 'voice.gguf' && count === 2 ? serve(name, 0, 300) : undefined)
    const { store, waits } = await setup(request)
    await store.download(never(), () => undefined)
    expect(requests.at(-1)?.headers.Range).toBe('bytes=300-')
    expect(waits).toEqual([1_000])
    expect(store.isReady()).toBe(true)
  })

  it('keeps a cancelled download and continues it after a restart', async () => {
    const abort = new AbortController()
    const { request } = bucket()
    const first = await setup(request)
    await expect(first.store.download(abort.signal, (transferred) => {
      if (transferred > files[0].bytes + 200) abort.abort(new Error('customer cancelled'))
    })).rejects.toMatchObject({ reason: 'cancelled' })
    const { size } = await fs.promises.stat(partPath(first.directory, files[1]))
    expect(size).toBeGreaterThan(200)
    const again = bucket()
    const second = createSpeechModelStore({ directory: first.directory, files, fetch: vi.fn(), request: again.request })
    const progress: number[] = []
    await second.download(never(), (transferred) => progress.push(transferred))
    expect(again.requests.map(({ headers }) => headers.Range)).toEqual([`bytes=${size}-`])
    expect(progress[0]).toBe(files[0].bytes + size)
    expect(second.isReady()).toBe(true)
  })

  it('starts over once when a leftover part turns out to be bad', async () => {
    const { request, requests } = bucket()
    const { store, directory } = await setup(request)
    await fs.promises.mkdir(directory, { recursive: true })
    await fs.promises.writeFile(partPath(directory, files[1]), Buffer.alloc(500, 'x'))
    await store.download(never(), () => undefined)
    expect(requests.slice(1).map(({ headers }) => headers.Range)).toEqual(['bytes=500-', undefined])
    expect(await fs.promises.readFile(path.join(directory, 'voice.gguf'))).toEqual(contents[1])
  })

  it('never accepts a file with the right size and other content', async () => {
    const { request, requests } = bucket(({ name }) => name === 'voice.gguf'
      ? new Response(new Uint8Array(contents[1].length).fill(65), { status: 200 }) : undefined)
    const { store, directory } = await setup(request)
    await expect(store.download(never(), () => undefined)).rejects.toMatchObject({ reason: 'damaged' })
    expect(requests).toHaveLength(3)
    expect(store.isReady()).toBe(false)
    expect((await fs.promises.stat(partPath(directory, files[1]))).size).toBe(0)
  })

  it('stops reading a body that is larger than the file', async () => {
    const { request } = bucket(({ name }) => name === 'voice.gguf'
      ? new Response(new Uint8Array(contents[1].length + 1), { status: 200 }) : undefined)
    const { store } = await setup(request)
    await expect(store.download(never(), () => undefined)).rejects.toMatchObject({ reason: 'damaged' })
  })

  it.each([
    ['the body is larger than the file', 'damaged'], ['the disk is full', 'disk'], ['the customer cancels', 'cancelled'],
  ])('hangs up at once when %s', async (_name, reason) => {
    const closed = vi.fn()
    const abort = new AbortController()
    const connections: AbortSignal[] = []
    // 给完这一块就一直开着，跟真的连接一样：不去断它，它自己不会断。
    const { request } = bucket(({ signal }) => {
      connections.push(signal)
      return new Response(new ReadableStream<Uint8Array>({
        start(controller) { controller.enqueue(new Uint8Array(contents[0].length + (reason === 'damaged' ? 1 : 0))) },
        cancel: closed,
      }), { status: 200 })
    })
    const { store } = await setup(request)
    const open = fs.promises.open
    const spy = vi.spyOn(fs.promises, 'open').mockImplementation(async (...args: Parameters<typeof open>) => {
      const handle = await open(...args)
      if (reason === 'disk') handle.write = (async () => { throw Object.assign(new Error('full'), { code: 'ENOSPC' }) }) as typeof handle.write
      return handle
    })
    try {
      await expect(store.download(abort.signal, (transferred) => {
        if (reason === 'cancelled' && transferred > 0) abort.abort(new Error('customer cancelled'))
      })).rejects.toMatchObject({ reason })
    } finally {
      spy.mockRestore()
    }
    expect(closed).toHaveBeenCalledTimes(1)
    // 光取消正文，Electron 的 net.fetch 不会断开连接。
    expect(connections.map(({ aborted }) => aborted)).toEqual([true])
  })

  it('writes from the start when the server ignores the range', async () => {
    const { request } = bucket(({ name }) => serve(name))
    const { store, directory } = await setup(request)
    await fs.promises.mkdir(directory, { recursive: true })
    await fs.promises.writeFile(partPath(directory, files[1]), contents[1].subarray(0, 300))
    await store.download(never(), () => undefined)
    expect(await fs.promises.readFile(path.join(directory, 'voice.gguf'))).toEqual(contents[1])
  })

  it.each([
    ['a range the server refuses', () => new Response(null, { status: 416 })],
    ['another range than asked for', () => new Response('x', { status: 206, headers: { 'content-range': 'bytes 0-1/2' } })],
    ['a busy server', () => new Response(null, { status: 503 })],
    ['a failed connection', () => { throw new TypeError('fetch failed') }],
  ])('recovers from %s', async (_name, answer) => {
    const { request, requests } = bucket(({ count }) => count === 1 ? answer() : undefined)
    const { store, directory, waits } = await setup(request)
    await fs.promises.mkdir(directory, { recursive: true })
    await fs.promises.writeFile(path.join(directory, files[0].name), contents[0])
    await fs.promises.writeFile(partPath(directory, files[1]), contents[1].subarray(0, 300))
    await store.download(never(), () => undefined)
    expect(requests[0].headers.Range).toBe('bytes=300-')
    expect(waits).toEqual([1_000])
    expect(store.isReady()).toBe(true)
  })

  it.each([
    ['a redirect', () => Response.redirect('https://elsewhere.invalid/voice.gguf', 302), 'missing'],
    ['a missing file', () => new Response(null, { status: 404 }), 'missing'],
    ['a refused account', () => new Response(null, { status: 403 }), 'denied'],
    ['an account without balance', () => { throw new DesktopBucketAccessDeniedError() }, 'denied'],
    ['an account the address service turns away', () => { throw new DesktopBucketAccessDeniedByServiceError('balance-empty') }, 'denied'],
    ['another size', () => new Response('x', { status: 200, headers: { 'content-length': '999999' } }), 'damaged'],
  ])('gives up at once on %s and keeps what it has', async (_name, answer, reason) => {
    const { request, requests } = bucket(answer)
    const { store, directory } = await setup(request)
    await fs.promises.mkdir(directory, { recursive: true })
    await fs.promises.writeFile(partPath(directory, files[0]), contents[0].subarray(0, 5))
    await expect(store.download(never(), () => undefined)).rejects.toMatchObject({ reason })
    expect(requests).toHaveLength(1)
    expect((await fs.promises.stat(partPath(directory, files[0]))).size).toBe(5)
  })

  it('stops after several reconnects without progress', async () => {
    const { request, requests } = bucket(() => { throw new TypeError('offline') })
    const { store, waits } = await setup(request)
    await expect(store.download(never(), () => undefined)).rejects.toMatchObject({ reason: 'network' })
    expect(waits).toEqual([1_000, 2_000, 5_000, 10_000])
    expect(requests).toHaveLength(5)
  })

  it('drops a connection that went quiet and connects again', async () => {
    const closed = vi.fn()
    const { request, requests } = bucket(({ count }) => count === 1 ? new Response(new ReadableStream({ start() { /* 一直不给。 */ }, cancel: closed })) : undefined)
    const { store } = await setup(request)
    // 用假的时钟：真等一小会儿的话，机器一忙，后面好的连接也会被当成没动静。只拨到第一条断开为止。
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const downloading = store.download(never(), () => undefined)
    while (requests.length < 2) {
      await vi.advanceTimersByTimeAsync(60_000)
      await new Promise((resolve) => setImmediate(resolve))
    }
    await downloading
    expect(requests).toHaveLength(3)
    expect(closed).toHaveBeenCalledTimes(1)
  })

  it('stops a request that never answers as soon as the customer cancels', async () => {
    const abort = new AbortController()
    const { request } = bucket(() => new Promise<Response>(() => undefined))
    const { store } = await setup(request)
    const downloading = store.download(abort.signal, () => undefined)
    setTimeout(() => abort.abort(new Error('cancel')), 10)
    await expect(downloading).rejects.toMatchObject({ reason: 'cancelled' })
  })

  it('counts what is already there when it checks the free space', async () => {
    const { request } = bucket()
    let available = 0
    const { store, directory } = await setup(request, {
      readSpace: async () => ({ availableBytes: available, totalBytes: 1e12, measuredPath: 'D:\\data', deviceId: 1 }),
    })
    expect(await store.describeShortage()).toMatch(/^D 盘空间不足，只剩 不足 1 MB，至少需要 100 MB/)
    available = 100 * 1024 ** 2 + files[1].bytes
    expect(await store.describeShortage()).not.toBeNull()
    await fs.promises.mkdir(directory, { recursive: true })
    await fs.promises.writeFile(path.join(directory, files[0].name), contents[0])
    expect(await store.describeShortage()).toBeNull()
  })

  it('names a full disk while writing', async () => {
    const { request } = bucket()
    const { store } = await setup(request)
    const open = fs.promises.open
    const spy = vi.spyOn(fs.promises, 'open').mockImplementation(async (...args: Parameters<typeof open>) => {
      const handle = await open(...args)
      handle.write = (async () => { throw Object.assign(new Error('full'), { code: 'ENOSPC' }) }) as typeof handle.write
      return handle
    })
    try {
      await expect(store.download(never(), () => undefined)).rejects.toMatchObject({ reason: 'disk' })
    } finally {
      spy.mockRestore()
    }
  })

  it('refuses a linked file and never writes through it', async () => {
    const { request } = bucket()
    const { store, directory } = await setup(request)
    await fs.promises.mkdir(directory, { recursive: true })
    const outside = path.join(path.dirname(directory), 'outside.txt')
    await fs.promises.writeFile(outside, 'keep me')
    await fs.promises.link(outside, partPath(directory, files[0]))
    expect(store.isReady()).toBe(false)
    await expect(store.download(never(), () => undefined)).rejects.toMatchObject({ reason: 'storage' })
    expect(await fs.promises.readFile(outside, 'utf8')).toBe('keep me')
  })

  it('goes back to not downloaded after a damaged file was removed', async () => {
    const { request } = bucket()
    const { store } = await setup(request)
    await store.download(never(), () => undefined)
    await store.remove()
    expect(store.isReady()).toBe(false)
  })
})

/**
 * 从头到尾走真的读桶代码和真的网络连接，只是桶换成本机的一个小服务器，不碰外网。
 * 服务器认 Range；locked 时跟改成私有读以后的桶一样，没带有效签名的一律 403。
 */
describe('speech model download over a real connection', () => {
  const mib = 1024 ** 2
  const served = [contents[0], randomBytes(3 * mib)]
  const table: readonly SpeechModelFile[] = files.map((file, index) => ({
    name: file.name, bytes: served[index].length, sha256: createHash('sha256').update(served[index]).digest('hex'),
  }))
  const [detector, voice] = table

  async function localBucket() {
    const state = { mode: 'open' as 'open' | 'half' | 'down', locked: false, signature: 'good' }
    /** status 为 0 是没回话就断了。 */
    const requests: Array<{ range: string | undefined, status: number }> = []
    let held: ServerResponse | null = null
    function answer(request: IncomingMessage, response: ServerResponse): void {
      const url = new URL(request.url ?? '', 'http://127.0.0.1')
      const { range } = request.headers
      const index = table.findIndex((file) => url.pathname === `/xingmang/offline/speech/1/${file.name}`)
      if (state.mode === 'down') {
        requests.push({ range, status: 0 })
        request.socket.destroy()
        return
      }
      if (index < 0 || (state.locked && url.searchParams.get('q-signature') !== state.signature)) {
        const status = index < 0 ? 404 : 403
        requests.push({ range, status })
        response.writeHead(status).end()
        return
      }
      const content = served[index]
      const offset = Number(/^bytes=(\d+)-$/.exec(range ?? '')?.[1] ?? 0)
      const status = offset > 0 ? 206 : 200
      requests.push({ range, status })
      response.writeHead(status, {
        'content-length': content.length - offset,
        ...(offset > 0 ? { 'content-range': `bytes ${offset}-${content.length - 1}/${content.length}` } : {}),
      })
      if (index === 1 && state.mode === 'half') {
        // 给 1 MB 就停在那里，等用例把线掐断。
        held = response
        response.write(content.subarray(offset, offset + mib))
      } else response.end(content.subarray(offset))
    }
    const server = createServer(answer)
    servers.push(server)
    await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve) })
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
    async function send(input: Parameters<typeof fetch>[0], init?: RequestInit): Promise<Response> {
      const response = await fetch(String(input).replace(desktopPackageBucketOrigin, base), init)
      // 跟 Electron 的 net.fetch 一样不报最后的地址，主机换过只有用例知道。
      Object.defineProperty(response, 'url', { value: '' })
      return response
    }
    return { state, requests, send, cut: () => { held?.socket?.destroy() } }
  }

  async function open(send: typeof fetch) {
    const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'xm-speech-model-'))
    directories.push(root)
    const directory = path.join(root, 'speech-models')
    return { directory, start: (list = table) => createSpeechModelStore({ directory, files: list, fetch: send, wait: async () => undefined }) }
  }

  it('continues after the line was cut and after the app was closed offline, and ends with the exact files', async () => {
    const local = await localBucket()
    const { directory, start } = await open(local.send)
    local.state.mode = 'half'
    let cuts = 0
    const first = start()
    await expect(first.download(never(), (transferred) => {
      if (transferred < detector.bytes + (cuts + 1) * mib) return
      // 断一次，自己接上；再断一次，这回连不上了。
      cuts += 1
      if (cuts === 2) local.state.mode = 'down'
      local.cut()
    })).rejects.toMatchObject({ reason: 'network' })
    expect(first.isReady()).toBe(false)
    expect((await fs.promises.stat(partPath(directory, voice))).size).toBe(2 * mib)

    local.state.mode = 'open'
    const progress: number[] = []
    const second = start()
    await second.download(never(), (transferred) => progress.push(transferred))
    expect([progress[0], progress.at(-1)]).toEqual([detector.bytes + 2 * mib, detector.bytes + 3 * mib])
    expect(second.isReady()).toBe(true)
    expect((await fs.promises.readFile(path.join(directory, voice.name))).equals(served[1])).toBe(true)
    expect((await fs.promises.readdir(directory)).sort()).toEqual([detector.name, voice.name])
    expect(local.requests.filter(({ status }) => status !== 0)).toEqual([
      { range: undefined, status: 200 }, { range: undefined, status: 200 },
      { range: `bytes=${mib}-`, status: 206 }, { range: `bytes=${2 * mib}-`, status: 206 },
    ])
  })

  it('never gives its real name to a file with another checksum', async () => {
    const local = await localBucket()
    const { directory, start } = await open(local.send)
    const store = start([detector, { ...voice, sha256: '0'.repeat(64) }])
    await expect(store.download(never(), () => undefined)).rejects.toMatchObject({ reason: 'damaged' })
    expect(store.isReady()).toBe(false)
    expect(await fs.promises.readdir(directory)).not.toContain(voice.name)
  })

  it('still works once the bucket only answers signed addresses, also when a signature runs out halfway', async () => {
    const local = await localBucket()
    Object.assign(local.state, { locked: true, mode: 'half' })
    const asked: Array<[string, boolean]> = []
    setDesktopBucketObjectSigner({
      async signedUrlFor(key, { renew }) {
        asked.push([path.posix.basename(key), renew])
        return `${desktopPackageBucketOrigin}/${key}?q-sign-algorithm=sha1&q-signature=${renew ? 'newer' : 'good'}`
      },
    })
    const { directory, start } = await open(local.send)
    await start().download(never(), (transferred) => {
      if (local.state.mode !== 'half' || transferred < detector.bytes + mib) return
      Object.assign(local.state, { mode: 'open', signature: 'newer' })
      local.cut()
    })
    expect((await fs.promises.readFile(path.join(directory, voice.name))).equals(served[1])).toBe(true)
    expect(asked).toEqual([[detector.name, false], [voice.name, false], [voice.name, false], [voice.name, true]])
    expect(local.requests.map(({ status }) => status)).toEqual([200, 200, 403, 206])
  })

  it('stops at once when the bucket is locked and nobody hands out signed addresses', async () => {
    const local = await localBucket()
    local.state.locked = true
    const { start } = await open(local.send)
    await expect(start().download(never(), () => undefined)).rejects.toMatchObject({ reason: 'denied' })
    expect(local.requests).toHaveLength(1)
  })
})

describe('speech model address', () => {
  it('lists the two published files with full checksums', () => {
    expect(speechModelFiles.map(({ name }) => name)).toEqual(['silero-vad-v6.2-F32.gguf', 'SenseVoiceSmall-Q8_0.gguf'])
    for (const file of speechModelFiles) {
      expect(file.sha256).toMatch(/^[0-9a-f]{64}$/)
      expect(file.bytes).toBeGreaterThan(1024 ** 2)
    }
  })

  it('points at the two published objects, and the bucket reader lets them through', () => {
    const urls = speechModelFiles.map(speechModelUrl)
    expect(urls).toEqual([
      'https://xingmang-downloads-1342302199.cos.ap-shanghai.myqcloud.com/xingmang/offline/speech/1/silero-vad-v6.2-F32.gguf',
      'https://xingmang-downloads-1342302199.cos.ap-shanghai.myqcloud.com/xingmang/offline/speech/1/SenseVoiceSmall-Q8_0.gguf',
    ])
    for (const url of urls) expect(validateDesktopBucketUrl(url).href).toBe(url)
  })
})
