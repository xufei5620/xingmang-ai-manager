import { createHash } from 'node:crypto'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { AiVideoTaskFailed, createAiVideoService, type RecoveryVideoFetch } from './ai-video-service'
import type { StoredAiVideoTask } from './ai-video-task-store'

const task: StoredAiVideoTask = Object.freeze({
  version: 2, userId: 7, taskId: 'paid-1', group: '视频', model: 'model', requestId: 'request-1',
  createdAt: '2026-10-28T00:00:00.000Z', projectId: '9c69d8ae-de04-4051-bb14-474278f17b93',
})
const baseUrl = 'https://relay.example.test'
const poll = baseUrl + '/v1/videos/paid-1'
const content = poll + '/content'
const signed = 'https://cdn.example.test/clip.mp4?signature=test'
const mp4 = Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypisom'), Buffer.alloc(12)])
const sha256 = createHash('sha256').update(mp4).digest('hex')

function completed(extra: Record<string, unknown> = {}): Response {
  return Response.json({ id: task.taskId, status: 'completed', ...extra })
}

function clip(bytes = mp4): Response {
  return new Response(bytes, { headers: { 'Content-Type': 'video/mp4' } })
}

function fixture(answer: (url: string) => Response | Promise<Response>) {
  const forbidden = vi.fn(async (): Promise<never> => { throw new Error('unexpected legacy operation') })
  const readRecoveryKey = vi.fn(async (): Promise<string | undefined> => 'cached')
  const dnsLookup = vi.fn(async () => ['93.184.216.34'])
  const controller = new AbortController()
  const urls: string[] = []
  const fetchImpl = vi.fn<typeof fetch>(async (input) => {
    urls.push(String(input))
    return answer(String(input))
  })
  let get!: RecoveryVideoFetch
  createAiVideoService({
    baseUrl, fetchImpl, dnsLookup, pollIntervalMs: 1, maximumPollIntervalMs: 2, maximumPollOutageMs: 10,
    requestTimeoutMs: 100, readRecoveryKey, registerRecoveryFetch(fetch) { get = fetch },
    credentials: { resolveCredential: forbidden },
    tasks: {
      list: forbidden, reserve: forbidden, commitReservation: forbidden, releaseReservation: forbidden,
      remove: forbidden, finish: forbidden, findFinished: forbidden, markUnconfirmed: forbidden,
      clearUnconfirmed: forbidden, findUnconfirmed: forbidden,
    },
    assets: {
      prepareProject: forbidden, assertWritable: forbidden, beginMp4: forbidden, storeMp4: forbidden,
      readImageDataUri: forbidden, readOwned: forbidden,
    },
  })
  onTestFinished(() => {
    expect(forbidden).not.toHaveBeenCalled()
    for (const [input, init] of fetchImpl.mock.calls) {
      expect(init?.method).toBe('GET')
      expect(init?.body).toBeUndefined()
      expect(init?.signal).toBeInstanceOf(AbortSignal)
      const key = new Headers(init?.headers).get('authorization')
      expect(key).toBe(String(input).startsWith(baseUrl + '/') ? 'Bearer cached' : null)
    }
  })
  let revision = 1
  function assertCurrent(): void {
    if (revision !== 1) throw new Error('会话已变化')
  }
  return {
    run: (source = task) => get(source, controller.signal, assertCurrent),
    stream: (write: (chunk: Buffer) => Promise<void>, beforeDownload?: () => Promise<void>) => get(task, controller.signal, assertCurrent, write, beforeDownload),
    switchBack: () => { revision += 2 },
    controller, urls, readRecoveryKey, dnsLookup,
  }
}

describe('read-only recovery video fetch', () => {
  it('polls only the original task and returns verified bytes without preparing the project or opening old stores', async () => {
    let polls = 0
    const f = fixture((url) => {
      if (url === content) return clip()
      if (++polls === 1) return Response.json({ id: task.taskId, status: 'processing' })
      return completed({ sha256, size_bytes: mp4.length, content_type: 'video/mp4' })
    })
    await expect(f.run()).resolves.toEqual(mp4)
    expect(f.readRecoveryKey).toHaveBeenCalledExactlyOnceWith(7, '视频')
    expect(f.urls).toEqual([poll, poll, content])
  })

  it('never obtains another key or submits a replacement when evidence is missing', async () => {
    const f = fixture(() => completed())
    await expect(f.run({ ...task, taskId: '' })).rejects.toThrow()
    expect(f.readRecoveryKey).not.toHaveBeenCalled()
    f.readRecoveryKey.mockResolvedValue(undefined)
    await expect(f.run()).rejects.toThrow()
    expect(f.urls).toEqual([])
  })

  it.each([
    ['failed', () => completed({ status: 'failed' })],
    ['cancelled', () => completed({ status: 'cancelled' })],
    ['wrong task', () => completed({ id: 'different' })],
    ['forbidden', () => Response.json({}, { status: 403 })],
  ] as const)('retains the task on a %s reply', async (_label, answer) => {
    const f = fixture(answer)
    await expect(f.run()).rejects.toThrow()
    expect(f.urls).toEqual([poll])
  })

  it('tells the server giving up from everything else that ends the wait', async () => {
    for (const [status, over] of [['failed', true], ['cancelled', true], ['exploded', false]] as const) {
      const f = fixture(() => completed({ status, error: { message: '内容不符合要求' } }))
      const error: unknown = await f.run().catch((reason: unknown) => reason)
      expect([status, error instanceof AiVideoTaskFailed]).toEqual([status, over])
    }
    for (const status of [401, 403, 404]) {
      const refused: unknown = await fixture(() => Response.json({ error: { message: 'gone' } }, { status })).run().catch((reason: unknown) => reason)
      expect([status, refused instanceof AiVideoTaskFailed]).toEqual([status, false])
    }
  })

  it('downloads only after the caller is ready for the bytes, and stops waiting for it when cancelled', async () => {
    const f = fixture((url) => url === content ? clip() : completed())
    const seen: string[][] = []
    await f.stream(async () => undefined, async () => { seen.push([...f.urls]) })
    expect(seen).toEqual([[poll]])
    expect(f.urls).toEqual([poll, content])

    const g = fixture((url) => url === content ? clip() : completed())
    const stopped = g.stream(async () => undefined, () => {
      queueMicrotask(() => g.controller.abort(new Error('停下了')))
      return new Promise<void>(() => undefined)
    })
    await expect(stopped).rejects.toThrow('停下了')
    expect(g.urls).toEqual([poll])
  })

  it.each([
    ['size', { size_bytes: mp4.length + 1 }, () => clip()],
    ['digest', { sha256: 'f'.repeat(64) }, () => clip()],
    ['header', {}, () => clip(Buffer.alloc(32))],
    ['range', {}, () => new Response(mp4, { status: 206 })],
    ['truncated body', {}, () => new Response(mp4, { headers: { 'Content-Length': String(mp4.length + 1) } })],
    ['limit', {}, () => new Response(mp4, { headers: { 'Content-Length': String(512 * 1024 * 1024 + 1) } })],
  ] as const)('rejects invalid video %s before delivery', async (_label, descriptor, response) => {
    const f = fixture((url) => url === poll ? completed(descriptor) : response())
    await expect(f.run()).rejects.toThrow()
    expect(f.urls).toEqual([poll, content])
  })

  it.each([{ size_bytes: '24' }, { sha256: 42 }, { size_bytes: 512 * 1024 * 1024 + 1 }])(
    'does not silently ignore invalid integrity metadata %j', async (descriptor) => {
      const f = fixture(() => completed(descriptor))
      await expect(f.run()).rejects.toThrow('校验信息')
      expect(f.urls).toEqual([poll])
    },
  )

  it('drops a bad signed response before using the original relay content endpoint', async () => {
    const f = fixture((url) => {
      if (url === poll) return completed({ url: signed, sha256 })
      return url === signed ? clip(Buffer.alloc(mp4.length)) : clip()
    })
    await expect(f.run()).resolves.toEqual(mp4)
    expect(f.urls).toEqual([poll, signed, content])
  })

  it('bounds the signed host lookup with the request deadline', async () => {
    const f = fixture((url) => url === poll ? completed({ url: signed }) : clip())
    f.dnsLookup.mockImplementation(() => new Promise(() => undefined))
    await expect(f.run()).resolves.toEqual(mp4)
    expect(f.urls).toEqual([poll, content])
  })

  it('stops after the cache lookup when the same account has signed in again', async () => {
    const f = fixture(() => completed())
    f.readRecoveryKey.mockImplementation(async () => { f.switchBack(); return 'cached' })
    await expect(f.run()).rejects.toThrow('会话已变化')
    expect(f.urls).toEqual([])
  })

  it('does not download after a late status reply from an earlier session', async () => {
    const f = fixture(() => { f.switchBack(); return completed() })
    await expect(f.run()).rejects.toThrow('会话已变化')
    expect(f.urls).toEqual([poll])
  })

  it('rechecks the session after redirect DNS lookup before sending the next GET', async () => {
    const f = fixture((url) => url === poll ? completed() : Response.redirect(signed))
    f.dnsLookup.mockImplementation(async () => { f.switchBack(); return ['93.184.216.34'] })
    await expect(f.run()).rejects.toThrow('会话已变化')
    expect(f.urls).toEqual([poll, content])
  })

  it('does not fall back to the relay after a session change during a signed response', async () => {
    const f = fixture((url) => {
      if (url === poll) return completed({ url: signed })
      f.switchBack()
      return Response.json({}, { status: 403 })
    })
    await expect(f.run()).rejects.toThrow('会话已变化')
    expect(f.urls).toEqual([poll, signed])
  })

  it('aborts an unresponsive download body without waiting for another chunk', async () => {
    const cancel = vi.fn()
    const f = fixture((url) => {
      if (url === poll) return completed()
      return new Response(new ReadableStream<Uint8Array>({
        start(stream) { stream.enqueue(mp4) },
        pull() { f.controller.abort(new Error('停止下载')) },
        cancel,
      }))
    })
    await expect(f.run()).rejects.toThrow('停止下载')
    expect(f.urls).toEqual([poll, content])
    expect(cancel).toHaveBeenCalledOnce()
  })
})

describe('streaming recovery video fetch', () => {
  it('verifies split headers, waits for each bounded write and retains only an independent MP4 prefix', async () => {
    const mib = 1024 * 1024
    const file = Buffer.concat([mp4, Buffer.alloc(2 * mib, 1), Buffer.from('end')])
    const digest = createHash('sha256').update(file).digest('hex')
    const received = createHash('sha256')
    const reads = [file.subarray(0, 3), file.subarray(3, 8), file.subarray(8, -3), file.subarray(-3)]
    let written = 0
    let beforeLastRead = 0
    let busy = false
    const f = fixture((url) => {
      if (url === poll) return completed({ size_bytes: file.length, sha256: digest })
      return new Response(new ReadableStream<Uint8Array>({
        pull(controller) {
          if (reads.length === 1) beforeLastRead = written
          const next = reads.shift()
          if (next) controller.enqueue(next)
          else controller.close()
        },
      }, { highWaterMark: 0 }))
    })
    const prefix = await f.stream(async (chunk) => {
      expect(busy).toBe(false)
      busy = true
      expect(chunk.length).toBeGreaterThan(0)
      expect(chunk.length).toBeLessThanOrEqual(mib)
      await Promise.resolve()
      received.update(chunk)
      written += chunk.length
      busy = false
    })
    expect(prefix.buffer.byteLength).toBe(16)
    expect(prefix).toEqual(mp4.subarray(0, 16))
    expect(beforeLastRead).toBe(file.length - 3)
    expect(written).toBe(file.length)
    expect(received.digest('hex')).toBe(digest)
  })

  it.each([
    ['short header', () => clip(mp4.subarray(0, 15))],
    ['wrong header', () => clip(Buffer.alloc(16))],
    ['oversized response', () => new Response(mp4, { headers: { 'Content-Length': String(512 * 1024 * 1024 + 1) } })],
  ] as const)('rejects the %s before writing', async (_reason, response) => {
    const sink = vi.fn(async () => undefined)
    const f = fixture((url) => url === poll ? completed() : response())
    await expect(f.stream(sink)).rejects.toThrow()
    expect(sink).not.toHaveBeenCalled()
  })

  it('can fall back from an invalid signed header before the first write', async () => {
    const f = fixture((url) => {
      if (url === poll) return completed({ url: signed, sha256 })
      return url === signed ? clip(Buffer.alloc(16)) : clip()
    })
    const parts: Buffer[] = []
    await expect(f.stream(async (chunk) => { parts.push(chunk) })).resolves.toEqual(mp4.subarray(0, 16))
    expect(Buffer.concat(parts)).toEqual(mp4)
    expect(f.urls).toEqual([poll, signed, content])
  })

  it('never appends the relay to a signed transfer that failed final integrity checks', async () => {
    const f = fixture((url) => url === poll ? completed({ url: signed, sha256: '9'.repeat(64) }) : clip())
    const sink = vi.fn(async () => undefined)
    await expect(f.stream(sink)).rejects.toThrow('完整性校验')
    expect(sink).toHaveBeenCalled()
    expect(f.urls).toEqual([poll, signed])
  })

  it.each(['session', 'abort', 'write'])('stops within a large transport chunk on %s failure', async (failure) => {
    const file = Buffer.concat([mp4, Buffer.alloc(2 * 1024 * 1024)])
    const f = fixture((url) => url === poll ? completed({ url: signed }) : clip(file))
    const sink = vi.fn(async () => {
      await Promise.resolve()
      if (failure === 'session') f.switchBack()
      if (failure === 'abort') f.controller.abort(new Error('已取消'))
      if (failure === 'write') throw new Error('写入失败')
    })
    await expect(f.stream(sink)).rejects.toThrow(/会话已变化|已取消|写入失败/)
    expect(sink).toHaveBeenCalledOnce()
    expect(f.urls).toEqual([poll, signed])
  })
})
