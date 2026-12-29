import { describe, expect, it } from 'vitest'
import { readBoundedResponseBytes, readBoundedResponseChunks, readBoundedResponseText } from './bounded-response'

describe('bounded HTTP response reader', () => {
  it('waits for each sink write before reading another chunk and returns the exact byte count', async () => {
    const chunks = [Buffer.from('ab'), Buffer.alloc(0), Buffer.from('c')]
    let pulls = 0
    const response = new Response(new ReadableStream<Uint8Array>({
      pull(controller) {
        const chunk = chunks[pulls++]
        if (chunk) controller.enqueue(chunk)
        else controller.close()
      },
    }, { highWaterMark: 0 }))
    const written: string[] = []
    const total = await readBoundedResponseChunks(response, 3, '测试接口', async (chunk) => {
      const before = pulls
      await new Promise<void>((resolve) => setImmediate(resolve))
      expect(pulls).toBe(before)
      written.push(Buffer.from(chunk).toString())
    })
    expect(written).toEqual(['ab', 'c'])
    expect(total).toBe(3)
    expect(response.body?.locked).toBe(false)
  })

  it('cancels and releases a stream after a sink failure or an abort during the final write', async () => {
    for (const abort of [false, true]) {
      const controller = new AbortController()
      let cancelled = false
      const response = new Response(new ReadableStream<Uint8Array>({
        pull(stream) { stream.enqueue(Buffer.from('ab')) },
        cancel() { cancelled = true },
      }, { highWaterMark: 0 }))
      const error = new Error('write failed')
      await expect(readBoundedResponseChunks(response, 3, '测试接口', async () => {
        if (abort) controller.abort(error)
        else throw error
      }, { guard: { signal: controller.signal } })).rejects.toBe(error)
      expect(cancelled).toBe(true)
      expect(response.body?.locked).toBe(false)
    }
  })

  it('returns a response that fits the byte limit', async () => {
    const response = new Response('中文内容', {
      headers: { 'content-length': String(Buffer.byteLength('中文内容')) },
    })

    await expect(readBoundedResponseText(response, 64, '测试接口')).resolves.toBe('中文内容')
  })

  it.each([undefined, 'identity', 'IDENTITY'])('rejects a short body after a clean EOF with encoding %s', async (encoding) => {
    const headers = new Headers({ 'content-length': '7' })
    if (encoding) headers.set('content-encoding', encoding)
    const response = new Response('中文', { headers })
    await expect(readBoundedResponseBytes(response, 64, '测试接口')).rejects.toThrow('测试接口响应不完整')
    expect(response.body?.locked).toBe(false)
  })

  it('does not compare decoded bytes to a compressed length or guess a missing length', async () => {
    const decoded = new Response('ok', { headers: { 'content-length': '22', 'content-encoding': 'gzip' } })
    await expect(readBoundedResponseText(decoded, 64, '测试接口')).resolves.toBe('ok')
    await expect(readBoundedResponseText(new Response('ok'), 64, '测试接口')).resolves.toBe('ok')
  })

  it('keeps the missing-body contract for HEAD and 304 responses with a representation length', async () => {
    for (const status of [200, 304]) {
      const response = new Response(null, { status, headers: { 'content-length': '7' } })
      await expect(readBoundedResponseBytes(response, 64, '测试接口')).resolves.toHaveLength(0)
      await expect(readBoundedResponseBytes(response, 64, '测试接口', {
        requireNonEmpty: { missingBodyMessage: '测试接口没有内容', emptyMessage: '测试接口为空' },
      })).rejects.toThrow('测试接口没有内容')
    }
  })

  it('rejects an oversized declared content length before consuming the body', async () => {
    const response = new Response('small', { headers: { 'content-length': '4097' } })

    await expect(readBoundedResponseText(response, 4096, '测试接口'))
      .rejects.toThrow('测试接口响应超过 4 KB 安全上限')
  })

  it('rejects a chunked response as soon as the actual body crosses the limit', async () => {
    const response = new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(Buffer.alloc(3072, 0x61))
        controller.enqueue(Buffer.alloc(2048, 0x62))
        controller.close()
      },
    }))

    await expect(readBoundedResponseText(response, 4096, '测试接口'))
      .rejects.toThrow('测试接口响应超过 4 KB 安全上限')
  })

  it('keeps the oversize message a caller passes for both the declared and the streamed length', async () => {
    const declared = new Response('small', { headers: { 'content-length': '4097' } })
    await expect(readBoundedResponseText(declared, 4096, '测试接口', { oversizeMessage: '测试接口响应过大' }))
      .rejects.toThrow(/^测试接口响应过大$/)

    let cancelled = false
    const streamed = new Response(new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(Buffer.alloc(3072, 0x61))
      },
      cancel() {
        cancelled = true
      },
    }))
    await expect(readBoundedResponseText(streamed, 4096, '测试接口', { oversizeMessage: '测试接口响应过大' }))
      .rejects.toThrow(/^测试接口响应过大$/)
    expect(cancelled).toBe(true)
  })

  it('closes the body it refuses to read because of its declared length', async () => {
    let cancelled = false
    const response = new Response(new ReadableStream<Uint8Array>({
      cancel() {
        cancelled = true
      },
    }), { headers: { 'content-length': '4097' } })

    await expect(readBoundedResponseText(response, 4096, '测试接口')).rejects.toThrow('测试接口响应超过 4 KB 安全上限')
    expect(cancelled).toBe(true)
  })

  it('throws the typed error a caller builds instead of the oversize message', async () => {
    class LimitError extends Error {}
    const declared = new Response('small', { headers: { 'content-length': '4097' } })
    await expect(readBoundedResponseBytes(declared, 4096, '测试接口', {
      oversizeMessage: 'unused',
      oversizeError: () => new LimitError('typed'),
    })).rejects.toBeInstanceOf(LimitError)

    const streamed = new Response(Buffer.alloc(4097, 0x61))
    await expect(readBoundedResponseBytes(streamed, 4096, '测试接口', { oversizeError: () => new LimitError('typed') }))
      .rejects.toBeInstanceOf(LimitError)
  })

  it('returns empty content by default and reports each empty case when the caller requires content', async () => {
    const requireNonEmpty = { missingBodyMessage: '测试接口没有内容', emptyMessage: '测试接口为空' }

    await expect(readBoundedResponseBytes(new Response(null), 64, '测试接口')).resolves.toHaveLength(0)
    await expect(readBoundedResponseBytes(new Response(''), 64, '测试接口')).resolves.toHaveLength(0)
    await expect(readBoundedResponseBytes(new Response(null), 64, '测试接口', { requireNonEmpty }))
      .rejects.toThrow(/^测试接口没有内容$/)
    const emptyChunks = new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(0))
        controller.close()
      },
    }))
    await expect(readBoundedResponseBytes(emptyChunks, 64, '测试接口', { requireNonEmpty }))
      .rejects.toThrow(/^测试接口为空$/)
  })

  it('reports every chunk to the guard, empty ones included, and stops when it throws', async () => {
    let chunks = 0
    const counted = new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(0))
        controller.enqueue(Buffer.from('ab'))
        controller.enqueue(Buffer.from('c'))
        controller.close()
      },
    }))
    const guard = { signal: new AbortController().signal, onChunk: () => { chunks += 1 } }
    await expect(readBoundedResponseText(counted, 64, '测试接口', { guard })).resolves.toBe('abc')
    expect(chunks).toBe(3)

    let cancelled = false
    const endless = new Response(new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(new Uint8Array(0))
      },
      cancel() {
        cancelled = true
      },
    }))
    let seen = 0
    const limited = {
      signal: new AbortController().signal,
      onChunk: () => {
        seen += 1
        if (seen > 3) throw new Error('块数过多')
      },
    }
    await expect(readBoundedResponseBytes(endless, 64, '测试接口', { guard: limited })).rejects.toThrow(/^块数过多$/)
    expect(cancelled).toBe(true)
  })

  it('stops a body that ignores its request signal as soon as the guard signal aborts', async () => {
    let cancelled = false
    const stalled = new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(Buffer.from('{'))
      },
      cancel() {
        cancelled = true
      },
    }))
    const controller = new AbortController()
    const reading = readBoundedResponseBytes(stalled, 64, '测试接口', {
      guard: { signal: controller.signal, onChunk: () => undefined },
    })
    const stop = new Error('停止')
    setTimeout(() => controller.abort(stop), 10)

    await expect(reading).rejects.toBe(stop)
    expect(cancelled).toBe(true)
  })

  it('rejects invalid limits', async () => {
    await expect(readBoundedResponseText(new Response(''), 0, '测试接口'))
      .rejects.toThrow('测试接口响应读取上限无效')
  })
})
