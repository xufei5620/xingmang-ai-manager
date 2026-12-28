import { createServer, type Server } from 'node:http'
import { Socket, type AddressInfo } from 'node:net'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createDirectFirstFetch } from './direct-first-fetch'

const url = 'https://relay.test/v1/messages'
const post = { method: 'POST', body: '{"model":"m"}' }

function nodeFailure(code: string, detail: Record<string, unknown> = {}): TypeError {
  return new TypeError('fetch failed', { cause: Object.assign(new Error(code), { code, ...detail }) })
}

function setup() {
  const direct = vi.fn<typeof fetch>(async () => new Response('direct'))
  const session = vi.fn<typeof fetch>(async () => new Response('session'))
  const log = vi.fn()
  return { direct, session, log, call: createDirectFirstFetch({ direct, session, log }) }
}

const unsent: Array<[string, unknown]> = [
  ['the name does not resolve', nodeFailure('ENOTFOUND', { syscall: 'getaddrinfo' })],
  ['the connection is refused', nodeFailure('ECONNREFUSED', { syscall: 'connect' })],
  ['connecting takes too long', nodeFailure('UND_ERR_CONNECT_TIMEOUT')],
  ['the system gives up connecting', nodeFailure('ETIMEDOUT', { syscall: 'connect' })],
  ['connecting finds no way to the host', nodeFailure('EHOSTUNREACH', { syscall: 'connect' })],
  ['connecting finds no network', nodeFailure('ENETUNREACH', { syscall: 'connect' })],
  ['no address of the host answers', new TypeError('fetch failed', { cause: new AggregateError([new Error('a'), new Error('b')]) })],
  ['a certificate from the system store is refused', nodeFailure('SELF_SIGNED_CERT_IN_CHAIN')],
]

const maybeSent: Array<[string, unknown]> = [
  ['the connection is reset', nodeFailure('ECONNRESET', { syscall: 'read' })],
  ['the connection closes', nodeFailure('UND_ERR_SOCKET')],
  ['a connection in use times out', nodeFailure('ETIMEDOUT', { syscall: 'read' })],
  ['the host goes away while reading', nodeFailure('EHOSTUNREACH', { syscall: 'read' })],
  ['the network goes away while reading', nodeFailure('ENETUNREACH', { syscall: 'read' })],
  ['the network goes down while reading', nodeFailure('ENETDOWN', { syscall: 'read' })],
  ['the network goes down while writing', nodeFailure('ENETDOWN', { syscall: 'write' })],
  ['the answer never starts', nodeFailure('UND_ERR_HEADERS_TIMEOUT')],
  ['a redirect is refused', new TypeError('fetch failed', { cause: new Error('unexpected redirect') })],
  ['the reason is unknown', new Error('something else')],
]

describe('createDirectFirstFetch', () => {
  it('connects directly and leaves the system proxy alone while that works', async () => {
    const { call, direct, session } = setup()
    expect(await (await call(url, post)).text()).toBe('direct')
    expect(await (await call(url, post)).text()).toBe('direct')
    expect(direct).toHaveBeenCalledTimes(2)
    expect(session).not.toHaveBeenCalled()
  })

  it.each(unsent)('follows the system proxy when %s, and starts there next time', async (_name, error) => {
    const { call, direct, session, log } = setup()
    direct.mockRejectedValue(error)
    expect(await (await call(url, post)).text()).toBe('session')
    expect(session).toHaveBeenCalledWith(url, post)
    expect(await (await call(url, post)).text()).toBe('session')
    expect(direct).toHaveBeenCalledTimes(1)
    expect(session).toHaveBeenCalledTimes(2)
    expect(log).toHaveBeenCalledTimes(1)
  })

  it.each(maybeSent)('never sends the message again when %s; only the next one goes the other way', async (_name, error) => {
    const { call, direct, session } = setup()
    direct.mockRejectedValue(error)
    await expect(call(url, post)).rejects.toBe(error)
    expect(session).not.toHaveBeenCalled()
    expect(await (await call(url, post)).text()).toBe('session')
    expect(direct).toHaveBeenCalledTimes(1)
  })

  it('goes back to connecting directly once the proxy is gone', async () => {
    const { call, direct, session } = setup()
    direct.mockRejectedValueOnce(nodeFailure('ENOTFOUND'))
    await call(url, post)
    session.mockRejectedValue(new Error('net::ERR_PROXY_CONNECTION_FAILED'))
    expect(await (await call(url, post)).text()).toBe('direct')
    expect(await (await call(url, post)).text()).toBe('direct')
    expect(session).toHaveBeenCalledTimes(2)
  })

  it.each(['ERR_PROXY_CONNECTION_FAILED', 'ERR_TUNNEL_CONNECTION_FAILED', 'ERR_NAME_NOT_RESOLVED', 'ERR_CONNECTION_REFUSED', 'ERR_CONNECTION_TIMED_OUT', 'ERR_CERT_AUTHORITY_INVALID'])('connects directly after %s from Chromium', async (code) => {
    const { call, direct, session } = setup()
    direct.mockRejectedValueOnce(nodeFailure('ENOTFOUND'))
    await call(url, post)
    session.mockRejectedValue(new Error(`net::${code}`))
    expect(await (await call(url, post)).text()).toBe('direct')
  })

  it.each(['ERR_ADDRESS_UNREACHABLE', 'ERR_INTERNET_DISCONNECTED', 'ERR_NETWORK_CHANGED', 'ERR_CONNECTION_RESET', 'ERR_TIMED_OUT', 'ERR_SSL_PROTOCOL_ERROR'])('sends nothing again after %s from Chromium, and connects directly next time', async (code) => {
    const { call, direct, session } = setup()
    direct.mockRejectedValueOnce(nodeFailure('ENOTFOUND'))
    await call(url, post)
    session.mockRejectedValue(new Error(`net::${code}`))
    await expect(call(url, post)).rejects.toThrow(code)
    expect(direct).toHaveBeenCalledTimes(1)
    expect(await (await call(url, post)).text()).toBe('direct')
  })

  it('does not send again through a proxy that may have passed the message on', async () => {
    const { call, direct, session } = setup()
    direct.mockRejectedValue(nodeFailure('ENOTFOUND'))
    const lost = new Error('net::ERR_EMPTY_RESPONSE')
    session.mockRejectedValueOnce(lost)
    await expect(call(url, post)).rejects.toBe(lost)
    expect(direct).toHaveBeenCalledTimes(1)
    expect(session).toHaveBeenCalledTimes(1)
  })

  it.each([['ERR_PROXY_CONNECTION_FAILED', 'fetch failed'], ['ERR_INTERNET_DISCONNECTED', 'ERR_INTERNET_DISCONNECTED']])('starts with connecting directly again when neither way works (%s)', async (code, reported) => {
    const { call, direct, session, log } = setup()
    direct.mockRejectedValueOnce(nodeFailure('ENOTFOUND'))
    session.mockRejectedValue(new Error(`net::${code}`))
    await expect(call(url, post)).rejects.toThrow(reported)
    expect(await (await call(url, post)).text()).toBe('direct')
    expect(session).toHaveBeenCalledTimes(1)
    expect(log).not.toHaveBeenCalled()
  })

  it('sends nothing more after a stop, and does not blame the way it went', async () => {
    const { call, direct, session } = setup()
    const controller = new AbortController()
    direct.mockImplementationOnce(async () => {
      controller.abort()
      throw nodeFailure('ENOTFOUND')
    })
    await expect(call(url, { ...post, signal: controller.signal })).rejects.toThrow('fetch failed')
    await call(url, post)
    expect(session).not.toHaveBeenCalled()
  })

  it('does not send a streamed body twice', async () => {
    const { call, direct, session } = setup()
    direct.mockRejectedValue(nodeFailure('ECONNREFUSED'))
    await expect(call(url, { method: 'POST', body: new ReadableStream() })).rejects.toThrow('fetch failed')
    expect(session).not.toHaveBeenCalled()
  })
})

// 上面的错误是照着写的；这里让 Node 真的去连，防它换了说法。
describe('createDirectFirstFetch on the fetch of Node', () => {
  let server: Server | null = null
  afterEach(() => new Promise<void>((resolve) => {
    if (!server) return resolve()
    server.closeAllConnections()
    server.close(() => resolve())
    server = null
  }))

  async function listen(onRequest: Parameters<typeof createServer>[1]): Promise<string> {
    const created = createServer({}, onRequest)
    server = created
    await new Promise<void>((resolve) => created.listen(0, '127.0.0.1', resolve))
    return `http://127.0.0.1:${(created.address() as AddressInfo).port}/`
  }

  it('recognises a port nobody listens on', async () => {
    const address = await listen(() => undefined)
    await new Promise<void>((resolve) => server!.close(() => resolve()))
    server = null
    const session = vi.fn<typeof fetch>(async () => new Response('session'))
    const call = createDirectFirstFetch({ direct: fetch, session })
    expect(await (await call(address, post)).text()).toBe('session')
  })

  it.each([['EHOSTUNREACH', 'read'], ['ENETUNREACH', 'read'], ['ENETDOWN', 'read'], ['EHOSTUNREACH', 'write'], ['ENETUNREACH', 'write'], ['ENETDOWN', 'write']])('does not repeat a message the server had read when the connection then fails with %s on %s', async (code, syscall) => {
    const connect = vi.spyOn(Socket.prototype, 'connect')
    try {
      let received = 0
      const address = await listen((request) => {
        request.resume()
        request.on('end', () => {
          received += 1
          const client = connect.mock.contexts.at(-1) as Socket
          client.destroy(Object.assign(new Error(`${syscall} ${code}`), { code, syscall }))
        })
      })
      const session = vi.fn<typeof fetch>(async () => new Response('session'))
      const call = createDirectFirstFetch({ direct: fetch, session })
      await expect(call(address, post)).rejects.toThrow('fetch failed')
      expect(received).toBe(1)
      expect(session).not.toHaveBeenCalled()
      expect(await (await call(address, post)).text()).toBe('session')
    } finally {
      connect.mockRestore()
    }
  })

  it('does not repeat a message the server had already read', async () => {
    let received = 0
    const address = await listen((request) => {
      request.resume()
      request.on('end', () => { received += 1; request.socket.destroy() })
    })
    const session = vi.fn<typeof fetch>(async () => new Response('session'))
    const call = createDirectFirstFetch({ direct: fetch, session })
    await expect(call(address, post)).rejects.toThrow('fetch failed')
    expect(received).toBe(1)
    expect(session).not.toHaveBeenCalled()
  })
})
