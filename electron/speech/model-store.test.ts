import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DesktopBucketAccessDeniedError, desktopPackageBucketOrigin, fetchDesktopBucketResource, setDesktopBucketObjectAccess, validateDesktopBucketUrl } from '../desktop-package-bucket'
import { speechModelBucketDirectory, speechModelFiles, speechModelUrl, type SpeechModelFile } from './model-files'
import { createSpeechModelStore, SpeechModelError, type SpeechModelStoreOptions } from './model-store'

const contents = [Buffer.from('small detector'), Buffer.from('a much larger voice model '.repeat(40))]
const files: readonly SpeechModelFile[] = contents.map((content, index) => ({
  name: ['detector.gguf', 'voice.gguf'][index],
  bytes: content.length,
  sha256: createHash('sha256').update(content).digest('hex'),
}))
const directories: string[] = []

afterEach(async () => {
  setDesktopBucketObjectAccess(null)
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
    directory, files, bucketDirectory: 'xingmang/offline/speech/1', fetch: vi.fn(), request,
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
    const second = createSpeechModelStore({ directory: first.directory, files, bucketDirectory: 'xingmang/offline/speech/1', fetch: vi.fn(), request: again.request })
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
    // 给完这一块就一直开着，跟真的连接一样：不去取消它，它自己不会断。
    const { request, requests } = bucket(() => new Response(new ReadableStream<Uint8Array>({
      start(controller) { controller.enqueue(new Uint8Array(contents[0].length + (reason === 'damaged' ? 1 : 0))) },
      cancel: closed,
    }), { status: 200 }))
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
    expect(requests).toHaveLength(1)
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
    const { store } = await setup(request, { stallMs: 20 })
    await store.download(never(), () => undefined)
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

  it('asks nobody while the address is still open', async () => {
    const { request, requests } = bucket()
    const { store } = await setup(request, { bucketDirectory: null })
    await expect(store.download(never(), () => undefined)).rejects.toBeInstanceOf(SpeechModelError)
    expect(requests).toEqual([])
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

  it('is accepted by the bucket allow-list as soon as it is set', () => {
    if (speechModelBucketDirectory === null) return
    for (const file of speechModelFiles) {
      expect(validateDesktopBucketUrl(speechModelUrl(file, speechModelBucketDirectory)).href).toBe(speechModelUrl(file, speechModelBucketDirectory))
    }
  })

  it('goes through the bucket reader, which refuses an address outside the list', async () => {
    setDesktopBucketObjectAccess(async () => true)
    const send = vi.fn()
    await expect(fetchDesktopBucketResource(speechModelUrl(speechModelFiles[0], '../elsewhere'), {}, send)).rejects.toThrow()
    expect(send).not.toHaveBeenCalled()
  })
})
