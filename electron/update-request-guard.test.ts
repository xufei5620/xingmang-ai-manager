import { EventEmitter } from 'node:events'
import { Readable } from 'node:stream'
import { describe, expect, it } from 'vitest'
import { createUpdateRequestGuard } from './update-request-guard'

// Electron's ClientRequest as electron-updater uses it: the response callback is
// attached inside createRequest, before the request is handed back.
class FakeRequest extends EventEmitter {
  aborted = false

  abort(): void {
    this.aborted = true
    this.emit('abort')
  }
}

class FakeExecutor {
  readonly requests: FakeRequest[] = []

  createRequest(_options: unknown, callback: (response: unknown) => void): FakeRequest {
    const request = new FakeRequest()
    request.on('response', callback)
    this.requests.push(request)
    return request
  }
}

// What electron-updater does with a request: it reads the body of a response it takes
// inside the response callback, leaves one it turns down unread, and listens for the
// request's errors.
function libraryRequest(executor: FakeExecutor, takesResponse = true) {
  const responses: unknown[] = []
  const errors: unknown[] = []
  const request = executor.createRequest({}, (response) => {
    responses.push(response)
    if (takesResponse && response instanceof EventEmitter) response.on('data', () => {})
  })
  request.on('error', (error) => { errors.push(error) })
  return { request, responses, errors }
}

describe('update request guard', () => {
  it('wraps nothing when there is no createRequest to wrap', () => {
    expect(createUpdateRequestGuard(null)).toBeNull()
    expect(createUpdateRequestGuard({})).toBeNull()
    expect(createUpdateRequestGuard({ createRequest: 'not a function' })).toBeNull()
  })

  it.each([
    [200, ['text/html; charset=utf-8'], null, true],
    [200, 'text/plain', Buffer.from('<html>portal-private</html>'), true],
    [200, undefined, '  <!doctype html><html>login</html>', true],
    [200, 'text/plain', 'version: 1.2.3\nreleaseNotes: <html>Example</html>', false],
    [302, 'text/html', '<html>redirect</html>', false],
    [403, 'application/json', '{"message":"Forbidden"}', false],
    [407, undefined, null, true],
    [503, 'text/html', '<html>maintenance</html>', false],
  ] as const)('observes the manifest response (%i %s %s) without reading any additional bytes', (statusCode, contentType, body, expected) => {
    const executor = new FakeExecutor()
    const guard = createUpdateRequestGuard(executor)
    const check = guard?.observeCheck()
    const { request } = libraryRequest(executor, body !== null)
    const response = Object.assign(new EventEmitter(), { statusCode, headers: { 'content-type': contentType } })
    request.emit('response', response)
    if (body === null) expect(response.listenerCount('data')).toBe(0)
    else response.emit('data', body)
    response.emit('end')
    check?.stop()
    expect(check?.authentication).toBe(expected)
    expect(JSON.stringify(check)).not.toContain('portal-private')
    expect(request.aborted).toBe(false)
  })

  it('recognizes a split HTML prefix without inspecting markup inside the release notes', () => {
    for (const [first, expected] of [['  <ht', true], ['version: 1\nnotes: <ht', false]] as const) {
      const executor = new FakeExecutor()
      const guard = createUpdateRequestGuard(executor)
      const check = guard?.observeCheck()
      const { request } = libraryRequest(executor, true)
      const response = Object.assign(new EventEmitter(), { statusCode: 200 })
      request.emit('response', response)
      response.emit('data', Buffer.from(first))
      response.emit('data', Buffer.from('ml>private-portal</html>'))
      response.emit('end')
      check?.stop()
      expect(check?.authentication).toBe(expected)
      expect(JSON.stringify(check)).not.toContain('private-portal')
    }
  })

  it('keeps late responses from a previous check and a download out of the current check', () => {
    const executor = new FakeExecutor()
    const guard = createUpdateRequestGuard(executor)
    const previous = guard?.observeCheck()
    const late = libraryRequest(executor)
    previous?.stop()
    const download = libraryRequest(executor)
    const current = guard?.observeCheck()
    for (const { request } of [late, download]) {
      request.emit('response', Object.assign(new EventEmitter(), { statusCode: 407 }))
    }
    current?.stop()
    expect(previous?.authentication).toBe(false)
    expect(current?.authentication).toBe(false)
  })

  it('hands every request and response through and notes when data arrived', () => {
    let now = 1_000
    const executor = new FakeExecutor()
    const guard = createUpdateRequestGuard(executor, () => now)
    expect(guard?.lastReceivedAt()).toBeNull()

    const { request, responses } = libraryRequest(executor)
    expect(executor.requests).toEqual([request])
    const response = new EventEmitter()
    now = 2_000
    request.emit('response', response)
    expect(responses).toEqual([response])
    expect(guard?.lastReceivedAt()).toBe(2_000)

    now = 3_500
    response.emit('data', Buffer.alloc(1))
    expect(guard?.lastReceivedAt()).toBe(3_500)
  })

  it('counts the body bytes of every response electron-updater reads', () => {
    const executor = new FakeExecutor()
    const guard = createUpdateRequestGuard(executor)
    expect(guard?.receivedBytes()).toBe(0)

    const blockmap = libraryRequest(executor)
    const blockmapResponse = new EventEmitter()
    blockmap.request.emit('response', blockmapResponse)
    blockmapResponse.emit('data', Buffer.alloc(300))
    blockmapResponse.emit('data', new Uint8Array(200))
    blockmapResponse.emit('end')
    const range = libraryRequest(executor)
    const rangeResponse = new EventEmitter()
    range.request.emit('response', rangeResponse)
    rangeResponse.emit('data', '星芒')
    rangeResponse.emit('data', undefined)
    expect(guard?.receivedBytes()).toBe(506)

    // 没读的响应体不会从网上下来，也就不算。
    const turnedDown = libraryRequest(executor, false)
    const unread = new Readable({ read() {} })
    turnedDown.request.emit('response', unread)
    expect(unread.listenerCount('data')).toBe(0)
    expect(guard?.receivedBytes()).toBe(506)
  })

  it('keeps a response that fails mid-body from throwing for want of a listener', () => {
    const executor = new FakeExecutor()
    createUpdateRequestGuard(executor)
    for (const takesResponse of [true, false]) {
      const { request } = libraryRequest(executor, takesResponse)
      const response = new EventEmitter()
      request.emit('response', response)
      expect(() => response.emit('error', new Error('net::ERR_CONNECTION_CLOSED'))).not.toThrow()
    }
  })

  it('leaves a response electron-updater turned down unread and stops tracking it', () => {
    let now = 1_000
    const executor = new FakeExecutor()
    const guard = createUpdateRequestGuard(executor, () => now)
    const { request } = libraryRequest(executor, false)
    // Electron's IncomingMessage is a Readable that pulls more of the body off the
    // network only while something reads it.
    const response = new Readable({ read() {} })
    now = 2_000
    request.emit('response', response)
    expect(response.readableFlowing).toBeNull()
    expect(response.listenerCount('data')).toBe(0)
    expect(guard?.lastReceivedAt()).toBe(2_000)
    expect(guard?.abortAll(new Error('update download stalled'))).toBe(0)
    expect(request.aborted).toBe(false)
  })

  it('fails the requests still open the way a dropped connection would', () => {
    const executor = new FakeExecutor()
    const guard = createUpdateRequestGuard(executor)
    const finished = libraryRequest(executor)
    const finishedResponse = new EventEmitter()
    finished.request.emit('response', finishedResponse)
    finishedResponse.emit('end')
    const waiting = libraryRequest(executor)
    const stalled = libraryRequest(executor)
    stalled.request.emit('response', new EventEmitter())

    const reason = new Error('update download stalled')
    expect(guard?.abortAll(reason)).toBe(2)
    expect(waiting.errors).toEqual([reason])
    expect(stalled.errors).toEqual([reason])
    expect([waiting.request.aborted, stalled.request.aborted]).toEqual([true, true])
    expect(finished.errors).toEqual([])
    expect(finished.request.aborted).toBe(false)
    expect(guard?.abortAll(reason)).toBe(0)
  })

  it('forgets requests that already failed or were aborted on their own', () => {
    const executor = new FakeExecutor()
    const guard = createUpdateRequestGuard(executor)
    libraryRequest(executor).request.emit('error', new Error('net::ERR_NAME_NOT_RESOLVED'))
    libraryRequest(executor).request.abort()
    const closed = libraryRequest(executor)
    const response = new EventEmitter()
    closed.request.emit('response', response)
    response.emit('close')
    expect(guard?.abortAll(new Error('update download stalled'))).toBe(0)
  })

  it('still aborts the rest when one request throws', () => {
    const executor = new FakeExecutor()
    const guard = createUpdateRequestGuard(executor)
    const broken = libraryRequest(executor)
    broken.request.abort = () => { throw new Error('already gone') }
    const healthy = libraryRequest(executor)
    expect(guard?.abortAll(new Error('update download stalled'))).toBe(2)
    expect(healthy.request.aborted).toBe(true)
  })

  it('leaves alone what does not look like a request', () => {
    const plain = { id: 1 }
    const executor = { createRequest: () => plain }
    const guard = createUpdateRequestGuard(executor)
    expect(executor.createRequest()).toBe(plain)
    expect(guard?.abortAll(new Error('update download stalled'))).toBe(0)
  })
})
