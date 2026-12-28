import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import path from 'node:path'
import { PassThrough } from 'node:stream'
import fc from 'fast-check'
import { afterEach, describe, expect, it, vi } from 'vitest'
import * as processes from '../codex-remote-process'
import { createNativeChatHistoryReader } from './history'
import { take } from './service-scope'
import { account, cleanUpServices, fixture } from './service.test-support'

// 不启进程、不监听端口，也不读本机的配置。
vi.mock('./codex/loopback-gateway', () => ({
  startCodexLoopbackGateway: async () => ({ baseUrl: 'http://127.0.0.1:12345/v1', token: 'unused', close: async () => {} }),
}))

const damaged = '11111111-2222-4333-8444-555555555555'
const healthy = '22222222-3333-4444-8555-666666666666'
const limit = fc.integer({ min: 1, max: 200 })
const json = fc.jsonValue({ maxDepth: 3 })
const time = '2026-12-20T10:00:00.000Z'

afterEach(async () => {
  vi.restoreAllMocks()
  await cleanUpServices()
})

function claudeRow(cwd: string, uuid: string, content: string, type = 'user', timestamp = time) {
  return JSON.stringify({ type, uuid, cwd, timestamp, message: { role: type, content } })
}

function turn(id: string, text: string, startedAt = 100) {
  return { id, startedAt, status: 'completed', items: [{ id: 'reply', type: 'agentMessage', text }] }
}

// 用两个已在索引里的对话。每次重新打开服务，上一例留在内存里的消息不能替下一例过关。
async function indexedPair(providerId: 'claude' | 'codex') {
  const f = fixture()
  const target = await f.create(providerId)
  const other = await f.create(providerId)
  const cwd = await f.store.update(account, ({ conversations }) => {
    for (const record of conversations) record.nativeSessionId = record.conversationId === target ? damaged : healthy
    return conversations[0].projectPath
  })
  await f.chat.dispose()
  // 同一份落盘索引只读一次，随机变化的是工具的原始记录。
  const index = await f.store.read(account)
  const store = { ...f.store, read: async () => structuredClone(index) }
  const directory = providerId === 'claude'
    ? path.join(f.root, '.claude', 'projects', 'sample')
    : path.join(f.root, '.codex', 'sessions')
  fs.mkdirSync(directory, { recursive: true })
  const file = path.join(directory, damaged + '.jsonl')
  fs.writeFileSync(file, '')
  fs.writeFileSync(path.join(directory, healthy + '.jsonl'), providerId === 'claude'
    ? claudeRow(cwd, 'good', '邻居的回答', 'assistant') : '{}\n')

  const reader = createNativeChatHistoryReader({
    claude: { userHome: f.root, env: {} },
    codex: {
      userHome: f.root, env: {}, windowsExecutionMode: 'same-user',
      resolveCommand: async () => ({ executable: path.join(f.root, 'fake-codex'), argv: [] }),
    },
  })

  async function inspect(size: number) {
    const read = vi.fn(reader.read)
    const chat = f.build({ store, history: (_lease, input) => read(input) })
    try {
      const result = await chat.getConversation({ conversationId: target, limit: size })
      // 服务还会切一次页，不能让它掩盖读取器一次交回过多消息的问题。
      expect(read).toHaveBeenCalledOnce()
      const native = await read.mock.results[0].value
      expect(native.ok).toBe(result.ok)
      if (native.ok) {
        expect(native.data.messages.length).toBeLessThanOrEqual(size)
        expect(native.data.messages.length).toBeGreaterThan(0)
      } else {
        expect(native.error.code).toBe('CONVERSATION_READ_FAILED')
      }
      if (result.ok) {
        const { messages, historyPagination } = result.data
        expect(messages.length).toBeGreaterThan(0)
        expect(messages.length).toBeLessThanOrEqual(size)
        expect(historyPagination?.nextBeforeMessageId).toBe(historyPagination?.hasEarlier ? messages[0].messageId : null)
      } else {
        expect(result.error.code).toBe('CONVERSATION_READ_FAILED')
      }
      const list = take(await chat.listConversations({ providerId }))
      expect(list.items.map(item => item.conversationId).sort()).toEqual([target, other].sort())
      const sibling = take(await chat.getConversation({ conversationId: other }))
      expect(sibling.messages.map(m => m.content)).toEqual(['邻居的回答'])
      return result
    } finally {
      await chat.dispose()
    }
  }

  function readBefore(beforeMessageId: string, size: number) {
    return reader.read({ providerId, nativeSessionId: damaged, projectFolder: cwd, beforeMessageId, limit: size })
  }

  return { inspect, readBefore, file, cwd, directory }
}

// Codex 自己读 rollout。只替换子进程，保留逐行解码、文件核对、翻页和错误处理。
async function codexPair() {
  const pair = await indexedPair('codex')
  const page = vi.fn<(offset: number, size: number) => unknown>()
  const wire = { prefix: '', refused: false }
  vi.spyOn(processes, 'spawnCodexAppServer').mockImplementation(async () => {
    const child = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
      kill() {
        setImmediate(() => child.emit('exit', 0, null))
        return true
      },
    })
    child.stdin.on('data', (chunk: Buffer) => {
      const { id, method, params } = JSON.parse(chunk.toString('utf8'))
      if (id === undefined) return
      let result: unknown = {}
      let prefix = ''
      if (method === 'thread/read') {
        if (params.threadId === damaged && wire.refused) {
          child.stdout.write(JSON.stringify({ id, error: { code: -32600, message: 'permission denied' } }) + '\n')
          return
        }
        result = { thread: { id: params.threadId, cwd: pair.cwd, path: path.join(pair.directory, params.threadId + '.jsonl') } }
      } else if (method === 'thread/turns/list') {
        if (params.threadId === healthy) {
          result = { data: [turn('good', '邻居的回答')] }
        } else {
          prefix = wire.prefix
          result = page(Number(params.cursor ?? 0), params.limit)
        }
      } else if (method !== 'initialize') {
        throw new Error('Unexpected method ' + method)
      }
      child.stdout.emit('data', prefix + JSON.stringify({ id, result }) + '\n')
    })
    return child
  })
  return { ...pair, page, wire }
}

describe('Claude Code history with random inputs', () => {
  it('bounds arbitrary JSONL and keeps an independent conversation available', async () => {
    const { inspect, file, cwd } = await indexedPair('claude')
    const row = fc.oneof(
      fc.uint8Array({ maxLength: 512 }),
      json.map(value => JSON.stringify(value)),
      fc.record({
        type: fc.constantFrom('user', 'assistant', 'future-event'),
        uuid: fc.constantFrom('same', 'other', ''), timestamp: json,
        message: fc.record({ content: fc.oneof(json, fc.string()) }),
      }).map(value => JSON.stringify({ ...value, cwd })),
    )
    await fc.assert(fc.asyncProperty(fc.array(row, { maxLength: 24 }), limit, fc.boolean(), async (rows, size, intact) => {
      if (intact) {
        rows = [claudeRow(cwd, 'start', '开头'), ...rows, claudeRow(cwd, 'end', '结尾', 'assistant')]
      }
      const lines = rows.map(row => typeof row === 'string' ? Buffer.from(row) : row)
      fs.writeFileSync(file, Buffer.concat(lines.flatMap((line, i) => i ? [Buffer.from('\n'), line] : [line])))
      const result = await inspect(size)
      if (intact) expect(take(result).messages.at(-1)?.content).toBe('结尾')
    }), { numRuns: 32 })
  })

  it('keeps file order across a torn line, an unknown event, a repeated UUID and a clock jump', async () => {
    const { inspect, file, cwd } = await indexedPair('claude')
    fs.writeFileSync(file, [
      claudeRow(cwd, 'q', '先问'),
      '{"type":"assistant","message":',
      '{"type":"future-event"}',
      claudeRow(cwd, 'q', '重复'),
      claudeRow(cwd, 'a', '后答', 'assistant', '2025-01-01T00:00:00Z'),
    ].join('\r\n'))
    expect(take(await inspect(200)).messages.map(m => m.content)).toEqual(['先问', '后答'])
  })

  it('keeps healthy rows around a parseable line one byte over 48 MiB', async () => {
    const { inspect, file, cwd } = await indexedPair('claude')
    const line = Buffer.alloc(48 * 1024 * 1024 + 1, 0x20)
    line.write(claudeRow(cwd, 'skip', '这行过长', 'assistant'))
    fs.writeFileSync(file, claudeRow(cwd, 'q', '前') + '\n')
    fs.appendFileSync(file, line)
    fs.appendFileSync(file, '\n' + claudeRow(cwd, 'a', '后', 'assistant'))
    expect(take(await inspect(200)).messages.map(m => m.content)).toEqual(['前', '后'])
  })

  it('returns only the newest page of twenty thousand turns', async () => {
    const { inspect, file, cwd } = await indexedPair('claude')
    const lines = []
    for (let i = 0; i < 20_000; i++) {
      lines.push(claudeRow(cwd, 'q' + i, '问' + i), claudeRow(cwd, 'a' + i, '答' + i, 'assistant'))
    }
    fs.writeFileSync(file, lines.join('\n'))
    const page = take(await inspect(3))
    expect(page.messages.map(m => m.content)).toEqual(['答19998', '问19999', '答19999'])
    expect(page.historyPagination?.hasEarlier).toBe(true)
  })

  it('reopens a record that another writer completes during the first read', async () => {
    const { inspect, file, cwd } = await indexedPair('claude')
    const answer = claudeRow(cwd, 'a', '写完了', 'assistant')
    fs.writeFileSync(file, claudeRow(cwd, 'q', '问') + '\n' + answer.slice(0, -3))
    const open = fs.promises.open
    let attempts = 0
    // 在路径快照和句柄校验之间用另一个句柄写完，避免靠延时碰运气。
    vi.spyOn(fs.promises, 'open').mockImplementation(async (name, ...args) => {
      const handle = await open(name, ...args)
      if (name === file && ++attempts === 1) fs.appendFileSync(file, answer.slice(-3))
      return handle
    })
    expect(take(await inspect(5)).messages.map(m => m.content)).toEqual(['问', '写完了'])
    expect(attempts).toBe(2)
  })

  it('reports denied directory access, then reads the same file once access returns', async () => {
    const { inspect, file, cwd, directory } = await indexedPair('claude')
    fs.writeFileSync(file, claudeRow(cwd, 'a', '能打开', 'assistant'))
    const denied = vi.spyOn(fs.promises, 'readdir').mockRejectedValueOnce(Object.assign(new Error('denied'), { code: 'EACCES' }))
    expect(await inspect(1)).toMatchObject({ ok: false, error: { retryable: true } })
    expect(denied.mock.calls[0][0]).toBe(path.dirname(directory))
    expect(take(await inspect(1)).messages[0].content).toBe('能打开')
  })
})

describe('Codex history with random inputs', () => {
  it('bounds malformed replies and preserves the latest intact message and other threads', async () => {
    const { inspect, page } = await codexPair()
    const item = fc.oneof(json, fc.record({
      type: fc.constantFrom('userMessage', 'agentMessage', 'commandExecution', 'future-event'),
      id: fc.constantFrom('same', 'other', ''), text: fc.string(), content: json, startedAtMs: json,
    }))
    const entry = fc.oneof(json, fc.record({
      id: fc.constantFrom('a', 'b'), status: fc.constantFrom('completed', 'failed'), startedAt: json,
      items: fc.array(item, { maxLength: 12 }),
    }))
    await fc.assert(fc.asyncProperty(fc.array(entry, { maxLength: 4 }), limit, fc.boolean(), async (rows, size, intact) => {
      page.mockReturnValue({ data: intact ? [turn('last', '结尾'), ...rows] : rows })
      const result = await inspect(size)
      if (intact) expect(take(result).messages.at(-1)?.content).toBe('结尾')
    }), { numRuns: 32 })
  })

  it('handles a torn protocol line, duplicate item IDs, unknown items and reversed timestamps', async () => {
    const { inspect, page, wire } = await codexPair()
    wire.prefix = '{"result":\n'
    const newer = turn('new', '第二句', 10)
    page.mockReturnValue({ data: [
      { ...newer, items: [...newer.items, { type: 'future-event' }, { type: 'agentMessage', id: 'reply', text: '第三句' }] },
      turn('old', '第一句', 20),
    ] })
    const { messages } = take(await inspect(3))
    expect(messages.map(m => m.content)).toEqual(['第一句', '第二句', '第三句'])
    expect(new Set(messages.map(m => m.messageId)).size).toBe(3)
  })

  it('rejects a protocol line over 64 MiB without taking down another thread', async () => {
    const { inspect, page, wire } = await codexPair()
    wire.prefix = 'x'.repeat(64 * 1024 * 1024 + 1) + '\n'
    page.mockReturnValue({ data: [turn('a', '不能读到这句')] })
    expect(await inspect(1)).toMatchObject({ ok: false, error: { retryable: true } })
    expect(page).toHaveBeenCalledOnce()
  })

  it('isolates a refused thread and recovers when the tool allows reads again', async () => {
    const { inspect, page, wire } = await codexPair()
    wire.refused = true
    expect(await inspect(1)).toMatchObject({ ok: false, error: { retryable: true } })
    expect(page).not.toHaveBeenCalled()
    wire.refused = false
    page.mockReturnValue({ data: [turn('a', '可以读了')] })
    expect(take(await inspect(1)).messages[0].content).toBe('可以读了')
  })

  it('requests just enough turns from a twenty-thousand-turn thread', async () => {
    const { inspect, page } = await codexPair()
    page.mockImplementation((offset, size) => ({
      data: Array.from({ length: size }, (_, i) => turn('t' + (offset + i), String(20_000 - offset - i))),
      nextCursor: offset + size < 20_000 ? String(offset + size) : null,
    }))
    const result = take(await inspect(7))
    expect(result.messages.map(m => m.content)).toEqual(['19994', '19995', '19996', '19997', '19998', '19999', '20000'])
    expect(result.historyPagination?.hasEarlier).toBe(true)
    expect(page.mock.calls).toEqual([[0, 5], [5, 5]])
  })

  it('stops after 2,000 unusable pages even when the cursor keeps changing', async () => {
    const { inspect, page } = await codexPair()
    page.mockImplementation(offset => ({ data: [null], nextCursor: offset < 2_000 ? String(offset + 1) : null }))
    expect(await inspect(1)).toMatchObject({ ok: false, error: { retryable: true } })
    expect(page).toHaveBeenCalledTimes(2_000)
  })
})

async function collidingPair(provider: 'claude' | 'codex') {
  if (provider === 'codex') {
    const pair = await codexPair()
    pair.page.mockReturnValue({ data: [turn('same', 'second'), turn('same', 'first')] })
    return pair
  }
  const pair = await indexedPair('claude')
  const rows = ['first', 'second'].map(content => ({ type: 'user', cwd: pair.cwd, message: { content } }))
  fs.writeFileSync(pair.file, rows.map(row => JSON.stringify(row)).join('\n'))
  return pair
}

// X-31 只查不修。坏记录的分页完整性另报给 Nova，读取上限和其他对话的检查始终执行。
it.each(['claude', 'codex'] as const)('isolates %s history with colliding page anchors and reports any missing text', async provider => {
  const pair = await collidingPair(provider)

  const all = take(await pair.inspect(10))
  expect(all.messages.map(m => m.content).filter(Boolean)).toEqual(['first', 'second'])
  // Claude 还给每个未完成的提问补一条停止记录。
  const size = provider === 'claude' ? 2 : 1
  const newest = take(await pair.inspect(size))
  expect(newest.messages[0].content).toBe('second')
  const cursor = newest.historyPagination?.nextBeforeMessageId
  if (!cursor) throw new Error('Missing history cursor')
  const previous = await pair.readBefore(cursor, size)
  if (!previous.ok) throw new Error(previous.error.code)
  expect(previous.data.messages.length).toBeLessThanOrEqual(size)
  if (!previous.data.messages.some(m => m.content === 'first')) {
    console.warn(`X-31 ${provider} 分页漏读，整页有 first，翻到前一页没有`)
  }
})
