import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_CODEX_MODEL } from '../../cli-model-defaults'
import type { CodexhostHost } from '../../codexhost-host'
import { createNativeChatService } from '../../native-chat/service'
import { activeRelocatedFolderPolicy, configureRelocatedFolderAccess, setRelocatedFolderPolicy } from '../../relocated-folders'
import type { ChatDomainEvent } from '../../ui-bridge/core/chat-contract'
import type { UiAccountLease, UiResult } from '../../ui-bridge/core/common'
import { createCodingRuntime } from './coding'

const electron = vi.hoisted(() => ({ showOpenDialog: vi.fn() }))
vi.mock('electron', async (original) => ({ ...await original<object>(), dialog: { showOpenDialog: electron.showOpenDialog }, shell: {} }))

// 跟 native-chat/real-tools.test.ts 一样，不随 npm test 跑：把 XINGMANG_REAL_TOOLS 指到装着正式版工具的
// 文件夹（里面是 bin/）才跑，AI 是本机起的假服务，往外的请求全部走不通。
const tools = process.env.XINGMANG_REAL_TOOLS
const lease: UiAccountLease = { siteId: 'xm', userId: 7, sessionRevision: 1 }
const cleanups: Array<() => Promise<unknown> | void> = []
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup() }, 60_000)

type Reply = { readonly text: string } | { readonly patch: string }

function frames(turn: number, reply: Reply): string {
  const sse = (type: string, data: object) => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`
  const usage = { input_tokens: 10, output_tokens: 5, total_tokens: 15, input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 } }
  const start = sse('response.created', { response: { id: `resp_${turn}` } })
  const end = sse('response.completed', { response: { id: `resp_${turn}`, usage } })
  if ('patch' in reply) {
    const item = { id: `ct_${turn}`, type: 'custom_tool_call', call_id: `call_${turn}`, name: 'apply_patch', input: reply.patch }
    return start + sse('response.output_item.done', { output_index: 0, item }) + end
  }
  const item = { id: `msg_${turn}`, type: 'message', role: 'assistant', content: [{ type: 'output_text', text: reply.text, annotations: [] }] }
  return start + sse('response.output_item.added', { output_index: 0, item: { ...item, content: [] } })
    + sse('response.output_text.delta', { item_id: item.id, output_index: 0, content_index: 0, delta: reply.text })
    + sse('response.output_item.done', { output_index: 0, item }) + end
}

function take<T>(result: UiResult<T, string>): T {
  if (!result.ok) throw new Error(JSON.stringify(result.error))
  return result.data
}

function until<T>(check: () => T | Promise<T>): Promise<T> {
  return vi.waitFor(check, { timeout: 60_000, interval: 50 })
}

/** 每一格发的话里带着自己的记号，假的 AI 照记号认是哪一格来问的；不回答就一直等着。 */
async function startModel() {
  const waiting = new Map<string, http.ServerResponse[]>()
  const all: string[] = []
  let turn = 0
  const site = http.createServer((request, response) => {
    let body = ''
    request.on('data', (chunk) => { body += chunk })
    request.on('end', () => {
      const cell = /CELL-[A-Z]/.exec(body)?.[0] ?? 'other'
      all.push(cell)
      waiting.set(cell, [...waiting.get(cell) ?? [], response])
      response.writeHead(200, { 'content-type': 'text/event-stream' })
      response.flushHeaders()
      response.on('close', () => { waiting.set(cell, (waiting.get(cell) ?? []).filter((open) => open !== response)) })
    })
  })
  await new Promise<void>((resolve) => { site.listen(0, '127.0.0.1', resolve) })
  cleanups.push(() => { site.closeAllConnections(); site.close() })
  const isAsking = (cell: string) => (waiting.get(cell) ?? []).length > 0
  return {
    all,
    isAsking,
    port: (site.address() as { port: number }).port,
    asked: (cell: string) => until(() => expect(isAsking(cell)).toBe(true)),
    async answer(cell: string, reply: Reply) {
      await until(() => expect(isAsking(cell)).toBe(true))
      waiting.get(cell)!.shift()!.end(frames(turn += 1, reply))
    },
  }
}

async function start() {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'xm-coding-codex-')))
  // 程序结束以后，Windows 还会占着它的文件夹一小会儿。
  cleanups.push(() => fs.promises.rm(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 200 }))
  const home = path.join(root, 'home')
  const project = path.join(home, 'Documents', 'shop')
  fs.mkdirSync(project, { recursive: true })
  fs.mkdirSync(path.join(home, '.codex'))
  // 客户电脑上本软件给 Windows 写的就是这一份。
  if (process.platform === 'win32') fs.writeFileSync(path.join(home, '.codex', 'config.toml'), '[windows]\nsandbox = "unelevated"\n')
  fs.writeFileSync(path.join(project, 'notes.txt'), 'one\n')
  const git = (...args: string[]) => execFileSync('git', ['-C', project, '-c', 'user.name=test', '-c', 'user.email=test@example.test', '-c', 'core.autocrlf=false', ...args])
  git('init', '--quiet')
  git('add', '-A')
  git('commit', '--quiet', '-m', 'first')
  for (const key of ['HOME', 'USERPROFILE']) vi.stubEnv(key, home)
  // 给 Codex 单独一个空的临时文件夹，不动这台电脑自己的，也快。
  fs.mkdirSync(path.join(root, 'tmp'))
  for (const key of ['TMP', 'TEMP', 'TMPDIR']) vi.stubEnv(key, path.join(root, 'tmp'))
  vi.stubEnv('PATH', [path.join(tools!, 'bin'), process.env.PATH].join(path.delimiter))
  for (const key of ['CODEX_HOME', 'CLAUDE_CONFIG_DIR', 'NO_PROXY', 'no_proxy']) vi.stubEnv(key, undefined)
  for (const key of ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY']) vi.stubEnv(key, 'http://127.0.0.1:9')
  cleanups.push(() => { vi.unstubAllEnvs() })
  const policy = activeRelocatedFolderPolicy()
  configureRelocatedFolderAccess('same-user', { geteuid: () => 501 })
  cleanups.push(() => setRelocatedFolderPolicy(policy))

  const model = await startModel()
  const models = [DEFAULT_CODEX_MODEL]
  const chat = createNativeChatService({
    currentLease: () => lease, chooseFolder: async () => null, userDataPath: path.join(root, 'data'),
    accountService: { getActiveSiteId: () => 'solov', listUsableGroups: async () => [{ name: 'GPT' }], listGroupModels: async () => models } as never,
    coordinator: { resolveCredential: async () => ({ userId: lease.userId, group: 'GPT', apiKey: 'sk-local-fixture-only', models }) as never },
    codexhostHost: { subscribe: () => () => {} } as unknown as CodexhostHost,
    routes: { lines: () => ({ solov: { line: 'primary', settled: true }, 'solov-api': { line: 'primary', settled: true } }) } as never,
    windowsExecutionMode: 'same-user',
    fetchImpl: (url, init) => {
      const target = new URL(String(url))
      return fetch(`http://127.0.0.1:${model.port}${target.pathname}${target.search}`, init)
    },
  })
  cleanups.push(() => chat.dispose())
  const events: ChatDomainEvent[] = []
  chat.subscribe((event) => { events.push(event) })
  const log = vi.fn()
  electron.showOpenDialog.mockResolvedValue({ canceled: false, filePaths: [project] })
  const runtime = createCodingRuntime({
    userDataDirectory: path.join(root, 'data'), runtimeLog: { log, exception: vi.fn() } as never, accountSessionReady: Promise.resolve(),
    captureAccount: () => ({ lease, isCurrent: () => true }), mainWindow: () => ({}) as never, nativeChat: chat,
    platform: process.platform, windowsExecution: { mode: 'same-user', highIntegrity: false },
  })!
  cleanups.push(async () => { await runtime.quiesce?.(); runtime.dispose?.() })
  const { service } = runtime
  const { projectId } = take(await service.addProject()).project!
  const open = async () => take(await service.createConversation({ projectId, providerId: 'codex' })).conversationId
  const cells = { 'CELL-A': await open(), 'CELL-B': await open() }
  type Cell = keyof typeof cells
  take(await service.saveLayout({ projectId, layout: { windowIds: Object.values(cells) } }))
  let count = 0
  return {
    chat, model, service, project, projectId, cells, events, log,
    say: async (cell: Cell, text: string) => take(await chat.sendMessage({ conversationId: cells[cell], clientRequestId: `send-${count += 1}`, text: `${cell} ${text}` })),
    async conversation(cell: Cell) {
      return take(await service.getWorkspace()).projects[0].conversations.find(({ conversationId }) => conversationId === cells[cell])!
    },
    stateOf(cell: Cell, state: string) {
      return until(async () => expect(await this.conversation(cell)).toMatchObject({ state }))
    },
    heard: (cell: Cell) => events.filter((event) => 'conversationId' in event && event.conversationId === cells[cell]).map(({ type }) => type),
    shown: async (cell: Cell) => take(await chat.getConversation({ conversationId: cells[cell] })).messages.map(({ role, content }) => [role, content]),
  }
}

const patch = ['*** Begin Patch', '*** Update File: notes.txt', '@@', '-one', '+two', '*** End Patch', ''].join('\n')

describe.runIf(tools)('coding windows on the released Codex', { timeout: 180_000 }, () => {
  it('runs two windows side by side, and a change made by one leaves the other alone', async () => {
    const f = await start()
    await f.say('CELL-A', '把 notes.txt 改成 two')
    await f.say('CELL-B', '讲讲这个项目')
    await Promise.all([f.model.asked('CELL-A'), f.model.asked('CELL-B')])
    await Promise.all([f.stateOf('CELL-A', 'running'), f.stateOf('CELL-B', 'running')])
    expect(f.chat.getActiveTurnCount()).toBe(2)

    await f.model.answer('CELL-A', { patch })
    await until(async () => {
      const { state, approval } = await f.conversation('CELL-A')
      if (state === 'awaiting-approval') {
        expect(fs.readFileSync(path.join(f.project, 'notes.txt'), 'utf8')).toBe('one\n')
        take(await f.chat.respondInteractiveRequest({ kind: 'permission', conversationId: f.cells['CELL-A'], requestId: approval!.requestId, decision: 'allow-once' }))
      }
      expect(f.model.isAsking('CELL-A')).toBe(true)
    })
    expect(fs.readFileSync(path.join(f.project, 'notes.txt'), 'utf8')).toBe('two\n')
    expect(await f.conversation('CELL-B')).toMatchObject({ state: 'running' })
    expect(await f.conversation('CELL-B')).not.toHaveProperty('approval')
    await f.model.answer('CELL-A', { text: '改好了' })
    await f.stateOf('CELL-A', 'done')
    expect(await f.conversation('CELL-B')).toMatchObject({ state: 'running' })
    expect(f.model.isAsking('CELL-B')).toBe(true)
    expect(take(await f.service.listChanges({ projectId: f.projectId }))).toMatchObject({ status: 'ready', files: [{ name: 'notes.txt', kind: 'modified', added: 1, removed: 1 }] })

    await f.model.answer('CELL-B', { text: '这是一个小店' })
    await f.stateOf('CELL-B', 'done')
    expect(await f.shown('CELL-A')).toEqual([['user', 'CELL-A 把 notes.txt 改成 two'], ['tool', '文件变更'], ['assistant', '改好了']])
    expect(await f.shown('CELL-B')).toEqual([['user', 'CELL-B 讲讲这个项目'], ['assistant', '这是一个小店']])
    expect(f.heard('CELL-B')).not.toContain('tool-activity')
    expect(f.heard('CELL-B')).not.toContain('interactive-request-opened')
    expect(f.model.all).toEqual(expect.arrayContaining(['CELL-A', 'CELL-B']))
    expect(f.model.all).toHaveLength(3)
    expect(f.log).not.toHaveBeenCalled()
  })

  it('keeps the other window going when one is closed, stopped and removed', async () => {
    const f = await start()
    await f.say('CELL-A', '写一个长一点的说明')
    await f.say('CELL-B', '讲讲这个项目')
    await Promise.all([f.model.asked('CELL-A'), f.model.asked('CELL-B')])

    // 关窗口只是不摆在眼前，两边都接着做。
    take(await f.service.saveLayout({ projectId: f.projectId, layout: { windowIds: [f.cells['CELL-B']] } }))
    expect(f.chat.getActiveTurnCount()).toBe(2)
    take(await f.chat.stopTurn({ conversationId: f.cells['CELL-A'] }))
    await f.stateOf('CELL-A', 'stopped')
    await until(() => expect(f.model.isAsking('CELL-A')).toBe(false))
    expect(f.model.isAsking('CELL-B')).toBe(true)
    expect(await f.conversation('CELL-B')).toMatchObject({ state: 'running' })

    take(await f.chat.removeConversation({ conversationId: f.cells['CELL-A'] }))
    const { conversations, layout } = take(await f.service.getWorkspace()).projects[0]
    expect(conversations.map(({ conversationId }) => conversationId)).toEqual([f.cells['CELL-B']])
    expect(layout).toEqual({ windowIds: [f.cells['CELL-B']] })
    expect(f.model.isAsking('CELL-B')).toBe(true)

    await f.model.answer('CELL-B', { text: '这是一个小店' })
    await f.stateOf('CELL-B', 'done')
    await f.say('CELL-B', '再说一句')
    await f.model.answer('CELL-B', { text: '好的' })
    await until(async () => expect((await f.shown('CELL-B')).at(-1)).toEqual(['assistant', '好的']))
    expect(f.model.all).toEqual(expect.not.arrayContaining(['other']))
    expect(f.model.all).toHaveLength(3)
  })
})
