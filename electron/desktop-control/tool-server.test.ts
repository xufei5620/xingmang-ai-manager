import http from 'node:http'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { until } from '../until.test-support'
import { desktopInputLimits, parseDesktopToolInput, type DesktopToolName } from './action-input'
import { startDesktopToolServer, type DesktopToolServer, type DesktopToolServerOptions } from './tool-server'
import { buildDesktopTools, desktopToolInstructions, desktopToolLabels, resolveDesktopTool } from './tool-definitions'

const servers: DesktopToolServer[] = []
afterEach(async () => { await Promise.all(servers.splice(0).map((server) => server.close())) })

async function start(change: Partial<DesktopToolServerOptions> = {}) {
  const call = vi.fn<DesktopToolServerOptions['call']>(async () => ({ text: '好了' }))
  const log = vi.fn()
  const server = await startDesktopToolServer({ platform: 'win32', version: '1.0.0', call, log, ...change })
  servers.push(server)
  return { server, call, log, port: Number(new URL(server.url).port) }
}

interface Sent { readonly status: number, readonly headers: http.IncomingHttpHeaders, readonly body: string }

/** 用最底下的 http，Host 和来源才能随便写。 */
function send(server: DesktopToolServer, change: { readonly method?: string, readonly path?: string, readonly headers?: Record<string, string>, readonly body?: string } = {}): Promise<Sent> {
  const url = new URL(server.url)
  return new Promise((resolve, reject) => {
    const request = http.request({
      host: '127.0.0.1', port: url.port, method: change.method ?? 'POST', path: change.path ?? url.pathname, agent: false,
      headers: { 'content-type': 'application/json', authorization: `Bearer ${server.token}`, ...change.headers },
    }, (response) => {
      const chunks: Buffer[] = []
      response.on('data', (chunk: Buffer) => chunks.push(chunk))
      response.on('end', () => resolve({ status: response.statusCode ?? 0, headers: response.headers, body: Buffer.concat(chunks).toString('utf8') }))
      response.on('error', reject)
    })
    request.on('error', reject)
    request.end(change.body ?? JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }))
  })
}

function ask(server: DesktopToolServer, method: string, params?: unknown): Promise<Sent> {
  return send(server, { body: JSON.stringify({ jsonrpc: '2.0', id: 'a', method, params }) })
}

function lastEvent(body: string): unknown {
  return JSON.parse([...body.matchAll(/^data: (.*)$/gm)].at(-1)?.[1] ?? 'null')
}

describe('who may call the desktop tools', () => {
  it('listens on this computer only, on a port and with a token of its own', async () => {
    const [first, second] = [await start(), await start()]
    expect(first.server.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp$/)
    expect(first.server.url).not.toBe(second.server.url)
    expect(first.server.token).not.toBe(second.server.token)
    expect(Buffer.from(first.server.token, 'base64url')).toHaveLength(32)
    expect((await send(second.server, { headers: { authorization: `Bearer ${first.server.token}` } })).status).toBe(401)
  })

  it('refuses web pages, other names for this computer, and anyone without the token', async () => {
    const f = await start()
    const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'desktop_list_apps' } })
    const attempts: ReadonlyArray<[number, Parameters<typeof send>[1]]> = [
      [403, { headers: { host: `localhost:${f.port}` } }],
      [403, { headers: { host: `attacker.example:${f.port}` } }],
      [403, { headers: { host: '127.0.0.1' } }],
      [403, { headers: { origin: 'https://attacker.example' } }],
      [403, { headers: { origin: 'null' } }],
      [403, { headers: { origin: f.server.url } }],
      [403, { headers: { 'sec-fetch-site': 'cross-site' } }],
      [403, { headers: { 'sec-fetch-mode': 'navigate' } }],
      [401, { headers: { authorization: '' } }],
      [401, { headers: { authorization: f.server.token } }],
      [401, { headers: { authorization: `Bearer ${f.server.token}x` } }],
      [401, { headers: { authorization: `Bearer ${f.server.token.slice(1)}` } }],
      [404, { path: '/' }],
      [404, { path: `/mcp?token=${f.server.token}` }],
      [405, { method: 'GET' }],
      [405, { method: 'DELETE' }],
      [415, { headers: { 'content-type': 'text/plain' } }],
      [415, { headers: { 'content-type': 'application/x-www-form-urlencoded' } }],
    ]
    for (const [status, change] of attempts) expect((await send(f.server, { body, ...change })).status, JSON.stringify(change)).toBe(status)
    expect(f.call).not.toHaveBeenCalled()
    // Nothing the caller wrote ends up in the log.
    expect(new Set(f.log.mock.calls.map(([, , , detail]) => detail as string))).toEqual(new Set(['host', 'origin', 'token', 'path', 'method', 'content-type']))
    // The same call with everything right.
    expect((await send(f.server, { body })).status).toBe(200)
    expect(f.call).toHaveBeenCalledTimes(1)
  })

  it('never tells a browser it may read the answer', async () => {
    const f = await start()
    for (const reply of [await send(f.server), await send(f.server, { method: 'OPTIONS', headers: { origin: 'https://attacker.example' } })]) {
      expect(Object.keys(reply.headers).filter((name) => name.startsWith('access-control'))).toEqual([])
    }
  })

  it('takes no oversized or malformed message', async () => {
    const f = await start()
    expect((await send(f.server, { body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping', params: 'x'.repeat(70_000) }) })).status).toBe(413)
    for (const [body, code] of [
      ['{', -32700], ['[]', -32600], ['null', -32600], ['{"jsonrpc":"1.0","id":1,"method":"ping"}', -32600], ['{"jsonrpc":"2.0","id":{},"method":"ping"}', -32600],
      ['{"jsonrpc":"2.0","id":1,"method":"resources/list"}', -32601], ['{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"shell"}}', -32602], ['{"jsonrpc":"2.0","id":1,"method":"tools/call"}', -32602],
    ] as const) expect(JSON.parse((await send(f.server, { body })).body), body).toMatchObject({ error: { code } })
    expect(f.call).not.toHaveBeenCalled()
  })
})

describe('talking to the command line tools', () => {
  it('introduces itself, speaks the version it was asked for, and lists the tools', async () => {
    const { server } = await start()
    for (const [asked, given] of [['2025-06-18', '2025-06-18'], ['1999-01-01', '2025-11-25']] as const) {
      expect(JSON.parse((await ask(server, 'initialize', { protocolVersion: asked })).body)).toMatchObject({ id: 'a', result: { protocolVersion: given, instructions: desktopToolInstructions, serverInfo: { name: 'xingmang-desktop' } } })
    }
    expect((await send(server, { body: '{"jsonrpc":"2.0","method":"notifications/initialized"}' })).status).toBe(202)
    const listed = JSON.parse((await ask(server, 'tools/list')).body) as { result: { tools: Array<{ name: string }> } }
    expect(listed.result.tools.map(({ name }) => name)).toEqual(Object.keys(desktopToolLabels))
  })

  it('passes a call on with its arguments, and brings the text and the picture back', async () => {
    const call = vi.fn<DesktopToolServerOptions['call']>(async () => ({ text: '看到了', image: { data: 'AAAA', mimeType: 'image/png' } }))
    const { server } = await start({ call })
    const reply = await ask(server, 'tools/call', { name: 'desktop_look', arguments: { picture: true } })
    expect(call).toHaveBeenCalledWith('look', { picture: true }, expect.any(AbortSignal))
    expect(lastEvent(reply.body)).toEqual({ jsonrpc: '2.0', id: 'a', result: { content: [{ type: 'text', text: '看到了' }, { type: 'image', data: 'AAAA', mimeType: 'image/png' }], isError: false } })
  })

  it('answers that it is over when there is no turn, and says nothing about what broke', async () => {
    const idle = await start({ call: () => null })
    expect(lastEvent((await ask(idle.server, 'tools/call', { name: 'desktop_look' })).body)).toMatchObject({ result: { isError: true } })
    const broken = await start({ call: async () => { throw new Error('C:\\Users\\secret') } })
    const { body } = await ask(broken.server, 'tools/call', { name: 'desktop_look' })
    expect(lastEvent(body)).toMatchObject({ result: { isError: true } })
    expect(body).not.toContain('secret')
  })

  it('keeps the line open while the customer thinks, and notices when the tool hangs up', async () => {
    let answer: () => void = () => undefined
    const signals: AbortSignal[] = []
    const { server } = await start({
      keepAliveMs: 10,
      call: (_name, _input, signal) => {
        signals.push(signal)
        return new Promise((resolve) => { answer = () => resolve({ text: '允许了' }) })
      },
    })
    const asking = ask(server, 'tools/call', { name: 'desktop_open', arguments: {} })
    await new Promise((resolve) => setTimeout(resolve, 60))
    answer()
    const { body } = await asking
    expect(body.match(/^: waiting$/gm)?.length).toBeGreaterThan(2)
    expect(lastEvent(body)).toMatchObject({ result: { isError: false } })
    expect(signals[0].aborted).toBe(false)

    const leaving = new AbortController()
    const left = fetch(server.url, {
      method: 'POST', signal: leaving.signal, headers: { 'content-type': 'application/json', authorization: `Bearer ${server.token}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'desktop_look' } }),
    }).then((response) => response.text()).catch(() => 'left')
    await until(() => expect(signals).toHaveLength(2))
    leaving.abort()
    expect(await left).toBe('left')
    await until(() => expect(signals[1].aborted).toBe(true))
  })

  it('cuts off calls that are still waiting when it is closed', async () => {
    const signals: AbortSignal[] = []
    const { server } = await start({ call: (_name, _input, signal) => { signals.push(signal); return new Promise(() => undefined) } })
    const waiting = ask(server, 'tools/call', { name: 'desktop_look' }).catch(() => 'cut')
    await until(() => expect(signals).toHaveLength(1))
    await server.close()
    expect(await waiting).toBe('cut')
    // The closed connection is reported a moment after close() returns.
    await until(() => expect(signals[0].aborted).toBe(true))
    await expect(send(server)).rejects.toThrow()
  })
})

interface Schema { readonly properties: Readonly<Record<string, { readonly maxLength?: number, readonly maximum?: number, readonly enum?: readonly string[] }>>, readonly required: readonly string[], readonly additionalProperties: boolean }

describe('what the AI is told about the tools', () => {
  const app = `app-${'a'.repeat(32)}`
  const complete: Readonly<Record<string, Readonly<Record<string, unknown>>>> = {
    desktop_list_apps: {}, desktop_open: { app, task: '录入' }, desktop_look: { picture: true }, desktop_finish: {},
    desktop_click: { snapshot: 's1', ref: 'e1', double: true, progress: { verb: '已录入', done: 1, total: 2, unit: '笔' }, note: '提交这张单' },
    desktop_type: { snapshot: 's1', ref: 'e1', text: '12', replace: true, progress: { done: 1, total: 2 }, note: '' },
    desktop_key: { key: 'tab', progress: { done: 1, total: 2 }, note: '' },
    desktop_scroll: { snapshot: 's1', ref: 'e1', direction: 'down', amount: 2 },
  }

  it('is exactly what the check accepts, tool by tool and field by field', () => {
    for (const platform of ['win32', 'darwin'] as const) {
      for (const { name, inputSchema } of buildDesktopTools(platform)) {
        const tool = resolveDesktopTool(name) as DesktopToolName
        const { properties, required, additionalProperties } = inputSchema as unknown as Schema
        const input = complete[name]
        expect(additionalProperties, name).toBe(false)
        expect(() => parseDesktopToolInput(tool, input, platform), name).not.toThrow()
        for (const field of Object.keys(input)) expect(properties, name).toHaveProperty(field)
        // x and y are the other way to say where.
        expect(Object.keys(properties).filter((field) => !(field in input) && field !== 'x' && field !== 'y'), name).toEqual([])
        for (const field of required) expect(() => parseDesktopToolInput(tool, { ...input, [field]: undefined }, platform), `${name} without ${field}`).toThrow()
        expect(() => parseDesktopToolInput(tool, { ...input, confirmed: true }, platform), name).toThrow()
      }
    }
  })

  it('names the same limits and the same keys', () => {
    const properties = Object.fromEntries(buildDesktopTools('win32').map(({ name, inputSchema }) => [name, (inputSchema as unknown as Schema).properties]))
    expect(properties.desktop_type.text.maxLength).toBe(desktopInputLimits.textLength)
    expect(properties.desktop_scroll.amount.maximum).toBe(desktopInputLimits.scrollAmount)
    for (const key of properties.desktop_key.key.enum ?? []) expect(() => parseDesktopToolInput('key', { key }, 'win32'), key).not.toThrow()
    expect(resolveDesktopTool('list')).toBeNull()
    expect(resolveDesktopTool('toString')).toBeNull()
    expect(resolveDesktopTool(7)).toBeNull()
  })
})
