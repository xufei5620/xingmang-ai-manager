import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { InstallationQueue, resolveInstallationQueueClaims } from './installation-queue'
import {
  buildResumeHeaders,
  createDownloadDeadline,
  downloadCeilingMs,
  downloadStallTimeoutMs,
  downloadWithResume,
  DownloadStalledError,
  isExpectedContentRange,
  type ResumableDownloadOptions,
} from './download-retry'

const temporaryDirectories: string[] = []

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) fs.rmSync(directory, { recursive: true, force: true })
})

function temporaryTarget(): string {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-download-retry-'))
  temporaryDirectories.push(directory)
  return path.join(directory, 'package.bin')
}

function packageBytes(size = 64 * 1024): Buffer {
  const bytes = Buffer.alloc(size)
  for (let index = 0; index < size; index += 1) bytes[index] = (index * 31) % 251
  return bytes
}

/** A body that hands out `bytes` in 4 KB chunks and then either ends or breaks. */
function streamOf(bytes: Buffer, breakWith?: unknown): ReadableStream<Uint8Array> {
  let offset = 0
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (offset >= bytes.byteLength) {
        if (breakWith === undefined) controller.close()
        else controller.error(breakWith)
        return
      }
      const end = Math.min(bytes.byteLength, offset + 4096)
      controller.enqueue(new Uint8Array(bytes.subarray(offset, end)))
      offset = end
    },
  })
}

function neverEndingStream(prefix: Buffer): ReadableStream<Uint8Array> {
  let sent = false
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (sent) return new Promise<void>(() => undefined)
      sent = true
      controller.enqueue(new Uint8Array(prefix))
      return undefined
    },
  })
}

interface RecordedRequest {
  headers: Record<string, string>
  signal?: AbortSignal
}

function fullResponse(body: ReadableStream<Uint8Array>, total: number, extra: Record<string, string> = {}): Response {
  return new Response(body, {
    status: 200,
    headers: { 'Content-Length': String(total), ETag: '"abc"', ...extra },
  })
}

function rangeResponse(bytes: Buffer, offset: number, breakWith?: unknown): Response {
  return new Response(streamOf(bytes.subarray(offset), breakWith), {
    status: 206,
    headers: {
      'Content-Length': String(bytes.byteLength - offset),
      'Content-Range': `bytes ${offset}-${bytes.byteLength - 1}/${bytes.byteLength}`,
    },
  })
}

function options(
  target: string,
  responses: Array<(request: RecordedRequest) => Response | Promise<Response>>,
  requests: RecordedRequest[],
  overrides: Partial<ResumableDownloadOptions> = {},
): ResumableDownloadOptions {
  return {
    targetPath: target,
    maximumBytes: 1024 * 1024,
    oversizeMessage: '安装包超过安全上限',
    request: async (headers, signal) => {
      requests.push({ headers })
      const next = responses.shift()
      if (!next) throw new Error('unexpected extra request')
      return next({ headers, signal })
    },
    acceptResponse: (response) => {
      if (!response.ok) throw new Error(`HTTP ${response.status}`)
      const header = response.headers.get('content-length')
      return header === null ? null : Number(header)
    },
    wait: async () => undefined,
    ...overrides,
  }
}

function sha256(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex')
}

describe('downloadWithResume', () => {
  it('downloads a package in one go without asking for a range', async () => {
    const target = temporaryTarget()
    const bytes = packageBytes()
    const requests: RecordedRequest[] = []

    const result = await downloadWithResume(options(target, [
      () => fullResponse(streamOf(bytes), bytes.byteLength),
    ], requests))

    expect(result.resumes).toBe(0)
    expect(result.size).toBe(bytes.byteLength)
    expect(result.sha256.toString('hex')).toBe(sha256(bytes))
    expect(fs.readFileSync(target).equals(bytes)).toBe(true)
    expect(requests).toEqual([{ headers: {} }])
  })

  it('picks a broken download up from where it stopped on the same route', async () => {
    const target = temporaryTarget()
    const bytes = packageBytes()
    const cut = 20 * 1024
    const requests: RecordedRequest[] = []
    const progress: number[] = []
    const resumed: Array<[number, number]> = []
    const waits: number[] = []

    const result = await downloadWithResume(options(target, [
      () => fullResponse(streamOf(bytes.subarray(0, cut), new TypeError('fetch failed')), bytes.byteLength),
      () => rangeResponse(bytes, cut),
    ], requests, {
      onProgress: (transferred) => progress.push(transferred),
      onResume: (transferred, total) => resumed.push([transferred, total]),
      wait: async (milliseconds) => { waits.push(milliseconds) },
    }))

    expect(requests[1].headers).toEqual({ Range: `bytes=${cut}-`, 'If-Range': '"abc"' })
    expect(resumed).toEqual([[cut, bytes.byteLength]])
    expect(waits).toEqual([3_000])
    expect(result.resumes).toBe(1)
    expect(result.sha256.toString('hex')).toBe(sha256(bytes))
    expect(fs.readFileSync(target).equals(bytes)).toBe(true)
    // 进度接着走，不回到 0。
    expect(progress.every((value, index) => index === 0 || value > progress[index - 1])).toBe(true)
    expect(progress.at(-1)).toBe(bytes.byteLength)
  })

  it('treats a connection that closed early as a break and resumes it', async () => {
    const target = temporaryTarget()
    const bytes = packageBytes()
    const cut = 8 * 1024
    const requests: RecordedRequest[] = []

    const result = await downloadWithResume(options(target, [
      () => fullResponse(streamOf(bytes.subarray(0, cut)), bytes.byteLength),
      () => rangeResponse(bytes, cut),
    ], requests))

    expect(result.resumes).toBe(1)
    expect(fs.readFileSync(target).equals(bytes)).toBe(true)
  })

  it('hands the original failure back when the route ignores the range, so the caller switches routes', async () => {
    const target = temporaryTarget()
    const bytes = packageBytes()
    const breakError = new TypeError('fetch failed')
    const requests: RecordedRequest[] = []

    const error = await downloadWithResume(options(target, [
      () => fullResponse(streamOf(bytes.subarray(0, 10_000), breakError), bytes.byteLength),
      () => fullResponse(streamOf(bytes), bytes.byteLength),
    ], requests)).catch((cause: unknown) => cause)

    expect(error).toBe(breakError)
    expect(requests).toHaveLength(2)
    expect(fs.existsSync(target)).toBe(false)
  })

  it('refuses a resumed body whose range or total does not match the first response', async () => {
    const target = temporaryTarget()
    const bytes = packageBytes()
    const breakError = new TypeError('fetch failed')
    const requests: RecordedRequest[] = []

    const error = await downloadWithResume(options(target, [
      () => fullResponse(streamOf(bytes.subarray(0, 10_000), breakError), bytes.byteLength),
      () => new Response(streamOf(bytes.subarray(10_000)), {
        status: 206,
        headers: { 'Content-Range': `bytes 10000-${bytes.byteLength}/${bytes.byteLength + 1}` },
      }),
    ], requests)).catch((cause: unknown) => cause)

    expect(error).toBe(breakError)
    expect(fs.existsSync(target)).toBe(false)
  })

  it('does not wait or retry when the route failed before sending anything', async () => {
    const target = temporaryTarget()
    const refused = new TypeError('fetch failed')
    const requests: RecordedRequest[] = []
    let waited = false

    const error = await downloadWithResume(options(target, [
      () => { throw refused },
    ], requests, { wait: async () => { waited = true } })).catch((cause: unknown) => cause)

    expect(error).toBe(refused)
    expect(requests).toHaveLength(1)
    expect(waited).toBe(false)
  })

  it('gives up after two resumes in a row that brought nothing new', async () => {
    const target = temporaryTarget()
    const bytes = packageBytes()
    const requests: RecordedRequest[] = []
    const waits: number[] = []
    const reset = () => { throw new TypeError('fetch failed') }

    const error = await downloadWithResume(options(target, [
      () => fullResponse(streamOf(bytes.subarray(0, 10_000), new TypeError('socket hang up')), bytes.byteLength),
      reset,
      reset,
      reset,
    ], requests, { wait: async (milliseconds) => { waits.push(milliseconds) } })).catch((cause: unknown) => cause)

    expect(error).toBeInstanceOf(TypeError)
    expect(waits).toEqual([3_000, 10_000])
    expect(requests).toHaveLength(3)
    expect(fs.existsSync(target)).toBe(false)
  })

  it('never retries after the user cancelled while waiting to resume', async () => {
    const target = temporaryTarget()
    const bytes = packageBytes()
    const controller = new AbortController()
    const cancelled = new Error('用户取消了')
    const requests: RecordedRequest[] = []

    const error = await downloadWithResume(options(target, [
      () => fullResponse(streamOf(bytes.subarray(0, 10_000), new TypeError('fetch failed')), bytes.byteLength),
    ], requests, {
      signal: controller.signal,
      wait: async () => {
        controller.abort(cancelled)
        throw cancelled
      },
    })).catch((cause: unknown) => cause)

    expect(error).toBe(cancelled)
    expect(requests).toHaveLength(1)
    expect(fs.existsSync(target)).toBe(false)
  })

  it('reports a cancel during the transfer as the cancel, not as a break to resume', async () => {
    const target = temporaryTarget()
    const bytes = packageBytes()
    const controller = new AbortController()
    const cancelled = new Error('用户取消了')
    const requests: RecordedRequest[] = []
    let waited = false

    const error = await downloadWithResume(options(target, [
      () => fullResponse(streamOf(bytes.subarray(0, 10_000), new TypeError('fetch failed')), bytes.byteLength),
    ], requests, {
      signal: controller.signal,
      onProgress: (transferred) => { if (transferred >= 8192) controller.abort(cancelled) },
      wait: async () => { waited = true },
    })).catch((cause: unknown) => cause)

    expect(error).toBe(cancelled)
    expect(waited).toBe(false)
  })

  it('stops at the cancel even when the body already has the next chunks queued', async () => {
    const target = temporaryTarget()
    const bytes = packageBytes()
    const controller = new AbortController()
    const cancelled = new Error('用户取消了')
    const requests: RecordedRequest[] = []
    const progress: number[] = []

    const error = await downloadWithResume(options(target, [
      () => fullResponse(streamOf(bytes), bytes.byteLength),
    ], requests, {
      signal: controller.signal,
      onProgress: (transferred) => {
        progress.push(transferred)
        if (transferred >= 8192) controller.abort(cancelled)
      },
    })).catch((cause: unknown) => cause)

    expect(error).toBe(cancelled)
    expect(progress).toEqual([4096, 8192])
    expect(fs.existsSync(target)).toBe(false)
  })

  it('resumes a transfer that stopped sending data without an error', async () => {
    const target = temporaryTarget()
    const bytes = packageBytes()
    const cut = 4096
    const requests: RecordedRequest[] = []

    const result = await downloadWithResume(options(target, [
      () => fullResponse(neverEndingStream(bytes.subarray(0, cut)), bytes.byteLength),
      () => rangeResponse(bytes, cut),
    ], requests, { idleTimeoutMs: 30 }))

    expect(result.resumes).toBe(1)
    expect(fs.readFileSync(target).equals(bytes)).toBe(true)
  })

  it('names a stalled connection plainly when there is nothing to resume from', async () => {
    const target = temporaryTarget()
    const requests: RecordedRequest[] = []

    const error = await downloadWithResume(options(target, [
      ({ signal }) => new Promise<Response>((_resolve, reject) => {
        signal?.addEventListener('abort', () => reject(signal.reason), { once: true })
      }),
    ], requests, { responseTimeoutMs: 30 })).catch((cause: unknown) => cause)

    expect(error).toBeInstanceOf(DownloadStalledError)
    expect(requests).toHaveLength(1)
  })

  it('never resumes past a body that grew beyond its declared size', async () => {
    const target = temporaryTarget()
    const bytes = packageBytes()
    const requests: RecordedRequest[] = []

    await expect(downloadWithResume(options(target, [
      () => fullResponse(streamOf(bytes), bytes.byteLength - 1),
    ], requests))).rejects.toThrow('安装包超过安全上限')
    expect(requests).toHaveLength(1)
    expect(fs.existsSync(target)).toBe(false)
  })

  it('does not try to resume when the size was never declared', async () => {
    const target = temporaryTarget()
    const bytes = packageBytes()
    const breakError = new TypeError('fetch failed')
    const requests: RecordedRequest[] = []

    const error = await downloadWithResume(options(target, [
      () => new Response(streamOf(bytes.subarray(0, 10_000), breakError), { status: 200 }),
    ], requests, { acceptResponse: () => null })).catch((cause: unknown) => cause)

    expect(error).toBe(breakError)
    expect(requests).toHaveLength(1)
  })
})

describe('download handoff and ownership', () => {
  it('reports the file it exclusively opened before writing and only once across a resume', async () => {
    const target = temporaryTarget()
    const bytes = packageBytes()
    const created = vi.fn((identity: fs.BigIntStats) => {
      const file = fs.lstatSync(target, { bigint: true })
      expect(identity).toMatchObject({ dev: file.dev, ino: file.ino, birthtimeNs: file.birthtimeNs, size: 0n })
    })
    await downloadWithResume(options(target, [
      () => fullResponse(streamOf(bytes.subarray(0, 1024)), bytes.length),
      () => rangeResponse(bytes, 1024),
    ], [], { onFileCreated: created }))
    expect(created).toHaveBeenCalledOnce()
    await expect(downloadWithResume(options(target, [
      () => fullResponse(streamOf(bytes), bytes.length),
    ], [], { onFileCreated: created }))).rejects.toThrow()
    expect(created).toHaveBeenCalledOnce()
    expect(fs.readFileSync(target)).toEqual(bytes)
  })

  it('does not dispatch a cancelled request or a resume after a wait that ignored cancellation', async () => {
    for (const when of ['before', 'wait']) {
      const target = temporaryTarget()
      const controller = new AbortController()
      const reason = new Error('cancelled')
      const calls: RecordedRequest[] = []
      if (when === 'before') controller.abort(reason)
      const result = downloadWithResume(options(target, [
        () => fullResponse(streamOf(Buffer.from('ab')), 4),
        () => rangeResponse(Buffer.from('abcd'), 2),
      ], calls, {
        signal: controller.signal,
        wait: async () => { controller.abort(reason) },
      }))
      await expect(result).rejects.toBe(reason)
      expect(calls).toHaveLength(when === 'before' ? 0 : 1)
      expect(fs.existsSync(target)).toBe(false)
    }
  })

  it('does not start a wait when the resume notice cancels the download', async () => {
    const controller = new AbortController()
    const reason = new Error('cancelled')
    const wait = vi.fn(async () => undefined)
    const calls: RecordedRequest[] = []
    await expect(downloadWithResume(options(temporaryTarget(), [
      () => fullResponse(streamOf(Buffer.from('ab')), 4),
    ], calls, { signal: controller.signal, wait, onResume: () => controller.abort(reason) }))).rejects.toBe(reason)
    expect(wait).not.toHaveBeenCalled()
    expect(calls).toHaveLength(1)
  })

  it.each(['abort', 'timeout', 'late failure'])('discards a late response or failure without touching a newer file after %s', async (when) => {
    const target = temporaryTarget()
    const controller = new AbortController()
    const reason = new Error('cancelled')
    const cancel = vi.fn(async () => { throw new Error('cleanup failed') })
    const acceptResponse = vi.fn(() => 4)
    const onProgress = vi.fn()
    let complete!: (response: Response) => void
    let fail!: (error: Error) => void
    const pending = new Promise<Response>((resolve, reject) => { complete = resolve; fail = reject })
    const calls: RecordedRequest[] = []
    const job = downloadWithResume(options(target, [() => pending], calls, {
      signal: controller.signal, responseTimeoutMs: 40, acceptResponse, onProgress,
    }))
    if (when === 'timeout') await expect(job).rejects.toBeInstanceOf(DownloadStalledError)
    else {
      controller.abort(reason)
      await expect(job).rejects.toBe(reason)
    }
    fs.writeFileSync(target, 'new job')
    if (when === 'late failure') fail(new Error('too late'))
    else complete(new Response(new ReadableStream({ cancel })))
    await new Promise(resolve => setImmediate(resolve))
    expect(cancel).toHaveBeenCalledTimes(when === 'late failure' ? 0 : 1)
    expect(acceptResponse).not.toHaveBeenCalled()
    expect(onProgress).not.toHaveBeenCalled()
    expect(calls).toHaveLength(1)
    expect(fs.readFileSync(target, 'utf8')).toBe('new job')
  })

  it.each(['request', 'rejected', 'declared', 'exists', 'cancelled'])('preserves an existing file and closes any unused response on %s', async (at) => {
    const target = temporaryTarget()
    fs.writeFileSync(target, 'TEST_CACHED')
    const controller = new AbortController()
    const reason = new Error('original error')
    const cancel = vi.fn(() => { throw new Error('cleanup failed') })
    const response = new Response(new ReadableStream({ cancel }))
    const acceptResponse = vi.fn(() => {
      if (at === 'rejected') throw reason
      return at === 'declared' ? 6 : 4
    })
    const job = downloadWithResume(options(target, [() => {
      if (at === 'request') throw reason
      if (at === 'cancelled') controller.abort(reason)
      return response
    }], [], { signal: controller.signal, maximumBytes: 4, acceptResponse }))
    if (at === 'exists') await expect(job).rejects.toMatchObject({ code: 'EEXIST' })
    else if (at === 'declared') await expect(job).rejects.toThrow('安装包超过安全上限')
    else await expect(job).rejects.toBe(reason)
    await new Promise(resolve => setImmediate(resolve))
    expect(fs.readFileSync(target, 'utf8')).toBe('TEST_CACHED')
    expect(cancel).toHaveBeenCalledTimes(at === 'request' ? 0 : 1)
    expect(acceptResponse).toHaveBeenCalledTimes(at === 'request' || at === 'cancelled' ? 0 : 1)
    expect(response.body?.locked).toBe(false)
  })

  it.each(['cancel', 'idle', 'oversize', 'ignored range'])('frees the next queued installation before a stuck %s cleanup settles', async (scenario) => {
    const queue = new InstallationQueue({ claimsOf: resolveInstallationQueueClaims })
    const target = temporaryTarget()
    const controller = new AbortController()
    const reason = new Error('cancelled')
    const broken = new TypeError('connection lost')
    let release!: () => void
    const cancel = vi.fn(() => new Promise<void>(resolve => { release = resolve }))
    const body = new ReadableStream<Uint8Array>({
      start(stream) {
        if (scenario === 'oversize') stream.enqueue(Buffer.from('abcdef'))
        if (scenario === 'cancel') stream.enqueue(Buffer.from('ab'))
      },
      cancel,
    })
    const calls: RecordedRequest[] = []
    const request = () => fullResponse(body, 4)
    const responses = scenario === 'ignored range'
      ? [() => fullResponse(streamOf(Buffer.from('ab'), broken), 4), request]
      : [request]
    const opts = options(target, responses, calls, {
      signal: controller.signal, maximumBytes: 4, idleTimeoutMs: 40,
      onProgress: () => {
        if (scenario === 'cancel') { controller.abort(reason); controller.abort(new Error('again')) }
      },
    })
    const first = queue.enqueue('runtime:node', () => downloadWithResume(opts))
    expect(queue.enqueue('runtime:node', () => downloadWithResume(opts))).toBe(first)
    const failure = first.catch((error: unknown) => error)
    const next = vi.fn(() => fs.writeFileSync(target, 'next', { flag: 'wx' }))
    const second = queue.enqueue('runtime:git', next)
    expect(queue.snapshot().pendingKeys).toEqual(['runtime:git'])
    try {
      await vi.waitFor(() => expect(next).toHaveBeenCalledOnce(), { interval: 5 })
      const error = await failure
      if (scenario === 'idle') expect(error).toBeInstanceOf(DownloadStalledError)
      else if (scenario === 'oversize') expect(error).toEqual(new Error(opts.oversizeMessage))
      else expect(error).toBe(scenario === 'cancel' ? reason : broken)
      expect(body.locked).toBe(false)
      expect(cancel).toHaveBeenCalledOnce()
      expect(calls).toHaveLength(scenario === 'ignored range' ? 2 : 1)
    } finally {
      release?.()
      await Promise.all([failure, second])
    }
    expect(fs.readFileSync(target, 'utf8')).toBe('next')
  })

  it('counts idle time across empty chunks without reporting progress', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      const target = temporaryTarget()
      const onProgress = vi.fn()
      let stream!: ReadableStreamDefaultController<Uint8Array>
      let reading!: () => void
      const started = new Promise<void>(resolve => { reading = resolve })
      const body = new ReadableStream<Uint8Array>({
        start(controller) { stream = controller },
        pull() { reading() },
      }, { highWaterMark: 0 })
      const result = downloadWithResume(options(target, [() => fullResponse(body, 4)], [], {
        idleTimeoutMs: 40, onProgress,
      })).catch((error: unknown) => error)
      await started
      await vi.advanceTimersByTimeAsync(25)
      stream.enqueue(new Uint8Array())
      await vi.advanceTimersByTimeAsync(25)
      if (body.locked) stream.close()
      expect(await result).toBeInstanceOf(DownloadStalledError)
      expect(onProgress).not.toHaveBeenCalled()
      expect(body.locked).toBe(false)
    } finally {
      vi.useRealTimers()
    }
  })

  it('leaves a target rewritten with a different size in place on cancellation', async () => {
    const target = temporaryTarget()
    const controller = new AbortController()
    const reason = new Error('cancelled')
    const job = downloadWithResume(options(target, [() => fullResponse(streamOf(Buffer.from('abcd')), 4)], [], {
      signal: controller.signal,
      onProgress: () => {
        fs.writeFileSync(target, 'next-download')
        controller.abort(reason)
      },
    }))
    await expect(job).rejects.toBe(reason)
    expect(fs.readFileSync(target, 'utf8')).toBe('next-download')
  })

  it.each([true, false])('does not remove or report success for a replaced download path (cancelled: %s)', async (abort) => {
    const target = temporaryTarget()
    const controller = new AbortController()
    const reason = new Error('cancelled')
    const job = downloadWithResume(options(target, [() => fullResponse(streamOf(Buffer.from('abcd')), 4)], [], {
      signal: controller.signal,
      onProgress: () => {
        fs.renameSync(target, target + '.old')
        fs.writeFileSync(target, 'next')
        if (abort) controller.abort(reason)
      },
    }))
    if (abort) await expect(job).rejects.toBe(reason)
    else await expect(job).rejects.toThrow('下载文件')
    expect(fs.readFileSync(target, 'utf8')).toBe('next')
  })

  it.each(['direct', 'etag', 'date'])('releases every reader and reports just the bytes on disk for %s', async (mode) => {
    const bytes = Buffer.from('abcd')
    const target = temporaryTarget()
    const date = 'Mon, 02 Dec 2024 22:15:00 GMT'
    const direct = mode === 'direct'
    const first = fullResponse(streamOf(direct ? bytes : bytes.subarray(0, 2)), 4,
      { ETag: mode === 'date' ? 'W/"abc"' : '"abc"', 'Last-Modified': date })
    const last = rangeResponse(bytes, 2)
    const calls: RecordedRequest[] = []
    const progress: number[] = []
    const result = await downloadWithResume(options(target, [() => first, () => last], calls, {
      maximumBytes: 4, onProgress: count => progress.push(count),
    }))
    expect(calls).toHaveLength(direct ? 1 : 2)
    if (!direct) expect(calls[1].headers).toEqual({ Range: 'bytes=2-', 'If-Range': mode === 'date' ? date : '"abc"' })
    expect(result.sha256.toString('hex')).toBe(sha256(bytes))
    expect(progress).toEqual(direct ? [4] : [2, 4])
    expect(fs.readFileSync(target)).toEqual(bytes)
    expect([first.body?.locked, last.body?.locked]).toEqual([false, false])
  })
})

describe('resume headers', () => {
  it('pins the resumed range to a strong ETag and falls back to Last-Modified', () => {
    expect(buildResumeHeaders(10, { etag: '"v1"', lastModified: 'Mon, 02 Dec 2024 22:15:00 GMT' }))
      .toEqual({ Range: 'bytes=10-', 'If-Range': '"v1"' })
    expect(buildResumeHeaders(10, { etag: 'W/"v1"', lastModified: 'Mon, 02 Dec 2024 22:15:00 GMT' }))
      .toEqual({ Range: 'bytes=10-', 'If-Range': 'Mon, 02 Dec 2024 22:15:00 GMT' })
    expect(buildResumeHeaders(10, { etag: null, lastModified: null })).toEqual({ Range: 'bytes=10-' })
  })

  it('accepts only the exact remaining range of the same-sized file', () => {
    expect(isExpectedContentRange('bytes 10-99/100', 10, 100)).toBe(true)
    expect(isExpectedContentRange('bytes 0-99/100', 10, 100)).toBe(false)
    expect(isExpectedContentRange('bytes 10-98/100', 10, 100)).toBe(false)
    expect(isExpectedContentRange('bytes 10-100/101', 10, 100)).toBe(false)
    expect(isExpectedContentRange('bytes 10-99/*', 10, 100)).toBe(false)
    expect(isExpectedContentRange(null, 10, 100)).toBe(false)
  })

  it('exposes a stall as its own error type', () => {
    expect(new DownloadStalledError().message).toContain('没有新数据')
  })
})

// 时限按固定间隔看单调时钟（awake-deadline.ts），所以拨的是 setInterval 和 performance.now。
function useDeadlineClock(): void {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'performance'] })
}

// #1061 第5条（Node.js）、深查 D-1（Git、Python）：以前满 10 分钟就掐断，换个源从 0 开始；
// 现在没进展才停，另有 30 分钟兜底。
describe('download deadline', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('uses the same limits as the npm download step', () => {
    expect(downloadStallTimeoutMs).toBe(3 * 60_000)
    expect(downloadCeilingMs).toBe(30 * 60_000)
  })

  it('keeps a download that is still receiving bytes alive past the old ten-minute limit', async () => {
    useDeadlineClock()
    const expire = vi.fn()
    const deadline = createDownloadDeadline('下载超时', expire)
    for (let minute = 1; minute <= 20; minute += 1) {
      await vi.advanceTimersByTimeAsync(60_000)
      deadline.progressed(minute * 1024)
    }
    expect(expire).not.toHaveBeenCalled()
    deadline.stop()
  })

  it('ends the download once no new bytes have arrived for the stall window', async () => {
    useDeadlineClock()
    const expire = vi.fn()
    const deadline = createDownloadDeadline('安装包下载超时', expire)
    await vi.advanceTimersByTimeAsync(60_000)
    deadline.progressed(4096)
    // 字节数没变（续传前后报的同一个数）不算进展。
    await vi.advanceTimersByTimeAsync(downloadStallTimeoutMs - 1_000)
    deadline.progressed(4096)
    expect(expire).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1_000)
    expect(expire).toHaveBeenCalledTimes(1)
    expect(expire.mock.calls[0][0]).toEqual(new Error('安装包下载超时'))
  })

  it('still ends a download that trickles forever at the ceiling', async () => {
    useDeadlineClock()
    const expire = vi.fn()
    const deadline = createDownloadDeadline('安装包下载超时', expire)
    let transferred = 0
    for (let elapsed = 30_000; elapsed < downloadCeilingMs; elapsed += 30_000) {
      await vi.advanceTimersByTimeAsync(30_000)
      transferred += 1
      deadline.progressed(transferred)
    }
    expect(expire).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(30_000)
    expect(expire).toHaveBeenCalledTimes(1)
    expect(expire.mock.calls[0][0]).toEqual(new Error('安装包下载超时'))
    await vi.advanceTimersByTimeAsync(downloadStallTimeoutMs)
    expect(expire).toHaveBeenCalledTimes(1)
  })

  it('ends with the words each caller already showed customers', async () => {
    useDeadlineClock()
    for (const message of ['下载超时', 'Python 安装包下载超时']) {
      const expire = vi.fn()
      createDownloadDeadline(message, expire)
      await vi.advanceTimersByTimeAsync(downloadStallTimeoutMs)
      expect(expire).toHaveBeenCalledTimes(1)
      expect(expire.mock.calls[0][0]).toEqual(new Error(message))
    }
  })

  // 睡眠深查 G1：Mac、Windows 上计时器睡着那段也算，合盖超过 3 分钟一醒就到点，这时网还没连上。
  // 合盖用加在单调时钟上的一段跳变来演：跳变以后的第一拍才看得见它，同真机醒来那一刻一样。
  it('does not end a download on wake when the lid stayed shut longer than the stall window', async () => {
    useDeadlineClock()
    let slept = 0
    const expire = vi.fn()
    const deadline = createDownloadDeadline('安装包下载超时', expire, () => performance.now() + slept)
    await vi.advanceTimersByTimeAsync(60_000)
    deadline.progressed(4096)
    await vi.advanceTimersByTimeAsync(60_000)

    slept += 10 * 60_000
    await vi.advanceTimersByTimeAsync(15_000)
    expect(expire).not.toHaveBeenCalled()

    // Woken up, the download gets its whole stall window again, not what was left of it.
    await vi.advanceTimersByTimeAsync(downloadStallTimeoutMs - 1_000)
    expect(expire).not.toHaveBeenCalled()
    deadline.progressed(8192)
    await vi.advanceTimersByTimeAsync(downloadStallTimeoutMs - 1_000)
    expect(expire).not.toHaveBeenCalled()
    deadline.stop()
  })

  it('still ends a download that never moves again after waking up', async () => {
    useDeadlineClock()
    let slept = 0
    const expire = vi.fn()
    createDownloadDeadline('安装包下载超时', expire, () => performance.now() + slept)
    await vi.advanceTimersByTimeAsync(60_000)
    slept += 10 * 60_000
    await vi.advanceTimersByTimeAsync(15_000)
    expect(expire).not.toHaveBeenCalled()

    await vi.advanceTimersByTimeAsync(downloadStallTimeoutMs)
    expect(expire).toHaveBeenCalledTimes(1)
    expect(expire.mock.calls[0][0]).toEqual(new Error('安装包下载超时'))
  })

  it('counts only awake time toward the ceiling', async () => {
    useDeadlineClock()
    let slept = 0
    const expire = vi.fn()
    const deadline = createDownloadDeadline('安装包下载超时', expire, () => performance.now() + slept)
    let transferred = 0
    for (let elapsed = 30_000; elapsed < downloadCeilingMs; elapsed += 30_000) {
      // Twenty minutes asleep a third of the way in: by the wall clock the ceiling passes long
      // before the download has been given thirty awake minutes.
      if (elapsed === 10 * 60_000) slept += 20 * 60_000
      await vi.advanceTimersByTimeAsync(30_000)
      transferred += 1
      deadline.progressed(transferred)
    }
    expect(expire).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(30_000)
    expect(expire).toHaveBeenCalledTimes(1)
  })

  it('does nothing once the download has finished', async () => {
    useDeadlineClock()
    const expire = vi.fn()
    const deadline = createDownloadDeadline('安装包下载超时', expire)
    deadline.stop()
    deadline.progressed(1)
    await vi.advanceTimersByTimeAsync(downloadCeilingMs * 2)
    expect(expire).not.toHaveBeenCalled()
  })
})
