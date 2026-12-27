import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import http, { type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { isRecord } from '../input-guards'
import type { DesktopToolName } from './action-input'
import { providerCopy } from './copy'
import type { DesktopToolReply } from './operator'
import { buildDesktopTools, desktopToolInstructions, desktopToolServerName, resolveDesktopTool } from './tool-definitions'

/**
 * AI 的命令行工具从这里叫到操控会话：本机 127.0.0.1 上的一个随机端口，说 MCP 的 HTTP 那一种话。
 *
 * 一个命令行工具进程一份，口令每份随机，只在它的启动参数里。没有正在进行的那一轮时什么都叫不动。
 * 能叫到这里不等于能操作：每一步仍然从头核、照样要客户点头。
 */

const toolPath = '/mcp'
/** 填一次字最多 2000 个，转义以后也用不了这么多。 */
const maximumRequestBytes = 64 * 1024
const receiveTimeoutMs = 10_000
/** 等客户点头可能要好几分钟，隔一会儿发个空行，对面和系统才不会当它断了。 */
const keepAliveMs = 15_000
const maximumConnections = 16

const protocolVersions: readonly string[] = ['2025-11-25', '2025-06-18', '2025-03-26']

export interface DesktopToolServerOptions {
  readonly platform: 'win32' | 'darwin'
  readonly version: string
  /** 没有正在进行的一轮时给 null。 */
  call(name: DesktopToolName, input: unknown, signal: AbortSignal): Promise<DesktopToolReply> | null
  log(level: 'info' | 'warn', event: string, message: string, detail?: string): void
  readonly keepAliveMs?: number
}

export interface DesktopToolServer {
  readonly url: string
  readonly token: string
  close(): Promise<void>
}

function digest(value: string): Buffer {
  return createHash('sha256').update(value, 'utf8').digest()
}

/** 比对用的时间跟猜对几位没有关系。 */
function matchesToken(header: string | undefined, token: string): boolean {
  return header !== undefined && timingSafeEqual(digest(header), digest(`Bearer ${token}`))
}

type Refusal = readonly [status: number, reason: string]

/**
 * 命令行工具的请求不带来源，带了的是网页发的。Host 要逐字对上，不然网页能借着改过的域名解析绕进来。
 */
export function inspectToolRequest(request: Pick<IncomingMessage, 'method' | 'url' | 'headers'>, expected: { readonly port: number, readonly token: string }): Refusal | null {
  const { headers } = request
  if (headers.host !== `127.0.0.1:${expected.port}`) return [403, 'host']
  if (headers.origin !== undefined || headers['sec-fetch-site'] !== undefined || headers['sec-fetch-mode'] === 'navigate') return [403, 'origin']
  if (!matchesToken(headers.authorization, expected.token)) return [401, 'token']
  if (request.url !== toolPath) return [404, 'path']
  if (request.method !== 'POST') return [405, 'method']
  if (!/^application\/json(?:\s*;|$)/i.test(headers['content-type'] ?? '')) return [415, 'content-type']
  return null
}

async function readBody(request: IncomingMessage): Promise<string | null> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of request as AsyncIterable<Buffer>) {
    size += chunk.length
    if (size > maximumRequestBytes) return null
    chunks.push(chunk)
  }
  return Buffer.concat(chunks).toString('utf8')
}

type MessageId = string | number

function sendJson(response: ServerResponse, status: number, value: unknown): void {
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' })
  response.end(value === undefined ? undefined : JSON.stringify(value))
}

function sendError(response: ServerResponse, id: MessageId | null, code: number, message: string): void {
  sendJson(response, 200, { jsonrpc: '2.0', id, error: { code, message } })
}

export async function startDesktopToolServer(options: DesktopToolServerOptions): Promise<DesktopToolServer> {
  const token = randomBytes(32).toString('base64url')
  const tools = buildDesktopTools(options.platform)
  let port = 0

  async function callTool(id: MessageId, params: unknown, request: IncomingMessage, response: ServerResponse): Promise<void> {
    const name = isRecord(params) ? resolveDesktopTool(params.name) : null
    if (!isRecord(params) || !name) {
      sendError(response, id, -32602, '没有这个工具')
      return
    }
    const gone = new AbortController()
    response.on('close', () => { if (!response.writableFinished) gone.abort() })
    // 先把头发出去，再慢慢等：对面等头的时间比等客户点头短。
    response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' })
    response.write(': waiting\n\n')
    const keepAlive = setInterval(() => response.write(': waiting\n\n'), options.keepAliveMs ?? keepAliveMs)
    let reply: DesktopToolReply
    try {
      reply = await (options.call(name, params.arguments, gone.signal) ?? { text: providerCopy.turnOver, failed: true })
    } catch (error) {
      options.log('warn', 'desktop-control.tool-failed', '电脑操控的工具出错', error instanceof Error ? error.message : String(error))
      reply = { text: providerCopy.failed, failed: true }
    } finally {
      clearInterval(keepAlive)
    }
    if (request.destroyed && response.destroyed) return
    const content = [{ type: 'text', text: reply.text }, ...(reply.image ? [{ type: 'image', ...reply.image }] : [])]
    response.end(`event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id, result: { content, isError: reply.failed === true } })}\n\n`)
  }

  async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const refusal = inspectToolRequest(request, { port, token })
    if (refusal) {
      options.log('warn', 'desktop-control.tool-refused', '拒绝了一个不该来的请求', refusal[1])
      response.setHeader('connection', 'close')
      sendJson(response, refusal[0], undefined)
      return
    }
    const body = await readBody(request)
    if (body === null) {
      response.setHeader('connection', 'close')
      sendJson(response, 413, undefined)
      return
    }
    let message: unknown
    try {
      message = JSON.parse(body)
    } catch {
      sendError(response, null, -32700, '不是 JSON')
      return
    }
    if (!isRecord(message) || message.jsonrpc !== '2.0' || typeof message.method !== 'string') {
      sendError(response, null, -32600, '请求的格式不对')
      return
    }
    const { id, method, params } = message
    if (id === undefined) {
      sendJson(response, 202, undefined)
      return
    }
    if (typeof id !== 'string' && typeof id !== 'number') {
      sendError(response, null, -32600, '请求的编号不对')
      return
    }
    switch (method) {
      case 'initialize': {
        const asked = isRecord(params) ? params.protocolVersion : undefined
        const protocolVersion = protocolVersions.find((version) => version === asked) ?? protocolVersions[0]
        sendJson(response, 200, {
          jsonrpc: '2.0', id,
          result: { protocolVersion, capabilities: { tools: {} }, serverInfo: { name: desktopToolServerName, version: options.version }, instructions: desktopToolInstructions },
        })
        return
      }
      case 'ping':
        sendJson(response, 200, { jsonrpc: '2.0', id, result: {} })
        return
      case 'tools/list':
        sendJson(response, 200, { jsonrpc: '2.0', id, result: { tools } })
        return
      case 'tools/call':
        await callTool(id, params, request, response)
        return
      default:
        sendError(response, id, -32601, '没有这个方法')
    }
  }

  const server = http.createServer((request, response) => {
    handle(request, response).catch((error: unknown) => {
      options.log('warn', 'desktop-control.tool-failed', '电脑操控的工具出错', error instanceof Error ? error.message : String(error))
      response.destroy()
    })
  })
  server.maxConnections = maximumConnections
  server.headersTimeout = receiveTimeoutMs
  server.requestTimeout = receiveTimeoutMs
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', reject)
      resolve()
    })
  })
  server.on('error', (error) => options.log('warn', 'desktop-control.tool-failed', '电脑操控的工具出错', error.message))
  // 监听在 127.0.0.1 的端口上，address() 一定是对象。
  port = (server.address() as AddressInfo).port

  return {
    url: `http://127.0.0.1:${port}${toolPath}`,
    token,
    close: () => new Promise((resolve) => {
      server.close(() => resolve())
      server.closeAllConnections()
    }),
  }
}
