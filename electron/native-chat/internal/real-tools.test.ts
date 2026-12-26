import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_CODEX_MODEL } from '../../cli-model-defaults'
import type { CodexhostHost } from '../../codexhost-host'
import { createNativeChatService, type NativeChatServiceOptions } from '../service'
import type { UiAccountLease } from '../../ui-bridge/core/common'
import { take } from '../service-scope'
import { createHostedChats } from './hosted-chats'
import type { HostedChatEvent, HostedChatOrigin, HostedChatPermission } from './types'

// Like ../real-tools.test.ts: only runs when XINGMANG_REAL_TOOLS names a folder
// with the recommended versions, against a model on this machine.
const tools = process.env.XINGMANG_REAL_TOOLS
const lease: UiAccountLease = { siteId: 'xm', userId: 7, sessionRevision: 1 }
const cleanups: (() => Promise<void> | void)[] = []
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup() })

type Reply = { text?: string; command?: string; escalate?: boolean; patch?: string }

function frames(turn: number, reply: Reply): string[] {
  const sse = (type: string, data: object) => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`
  const message = { id: `msg_${turn}`, type: 'message', role: 'assistant', content: [{ type: 'output_text', text: reply.text, annotations: [] }] }
  const call = reply.command
    ? {
        id: `fc_${turn}`, type: 'function_call', call_id: `call_${turn}`, name: 'exec_command',
        arguments: JSON.stringify({ cmd: reply.command, ...(reply.escalate ? { sandbox_permissions: 'require_escalated', justification: '要写文件' } : {}) }),
      }
    : reply.patch ? { id: `ct_${turn}`, type: 'custom_tool_call', call_id: `call_${turn}`, name: 'apply_patch', input: reply.patch } : null
  return [
    sse('response.created', { response: { id: `resp_${turn}` } }),
    ...(reply.text ? [
      sse('response.output_item.added', { output_index: 0, item: { ...message, content: [] } }),
      sse('response.output_text.delta', { item_id: message.id, output_index: 0, content_index: 0, delta: reply.text }),
      sse('response.output_item.done', { output_index: 0, item: message }),
    ] : []),
    ...(call ? [sse('response.output_item.done', { output_index: 1, item: call })] : []),
    sse('response.completed', { response: { id: `resp_${turn}`, usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15, input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 } } } }),
  ]
}

async function start(replies: Reply[], options: {
  permission?: HostedChatPermission; origin?: HostedChatOrigin; place?: string; rules?: string
} = {}) {
  const { permission = 'ask-every-write', origin = 'teamwork' } = options
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'xm-hosted-')))
  cleanups.push(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }))
  const home = path.join(root, 'home')
  // Where customers really keep their projects.
  const project = path.join(home, 'Documents', 'project')
  fs.mkdirSync(project, { recursive: true })
  fs.writeFileSync(path.join(project, 'notes.txt'), 'one\n')
  fs.mkdirSync(path.join(home, '.codex', 'rules'), { recursive: true })
  if (options.place && options.rules) {
    const folder = options.place.startsWith('~') ? path.join(home, options.place.slice(2)) : path.join(project, options.place)
    fs.mkdirSync(folder, { recursive: true })
    fs.writeFileSync(path.join(folder, 'default.rules'), options.rules)
  }
  for (const key of ['HOME', 'USERPROFILE']) vi.stubEnv(key, home)
  vi.stubEnv('PATH', [path.join(tools!, 'bin'), '/usr/bin', '/bin'].join(path.delimiter))
  for (const key of ['CODEX_HOME', 'CLAUDE_CONFIG_DIR']) vi.stubEnv(key, undefined)
  cleanups.push(() => { vi.unstubAllEnvs() })
  const requests: string[] = []
  const site = http.createServer((request, response) => {
    let body = ''
    request.on('data', chunk => { body += chunk })
    request.on('end', () => {
      requests.push(body)
      response.writeHead(200, { 'content-type': 'text/event-stream' })
      response.end(frames(requests.length, replies.shift() ?? { text: '没有更多回答' }).join(''))
    })
  })
  await new Promise<void>(resolve => site.listen(0, '127.0.0.1', resolve))
  cleanups.push(() => { site.closeAllConnections(); site.close() })
  const { port } = site.address() as { port: number }
  const models = [DEFAULT_CODEX_MODEL]
  const service: NativeChatServiceOptions = {
    currentLease: () => lease, chooseFolder: async () => null, userDataPath: path.join(root, 'data'),
    accountService: { getActiveSiteId: () => 'solov', listUsableGroups: async () => [{ name: 'GPT' }], listGroupModels: async () => models } as never,
    coordinator: { resolveCredential: async () => ({ userId: lease.userId, group: 'GPT', apiKey: 'sk-local-fixture-only', models }) as never },
    codexhostHost: { subscribe: () => () => {} } as unknown as CodexhostHost,
    routes: { lines: () => ({ solov: { line: 'primary', settled: true }, 'solov-api': { line: 'primary', settled: true } }) } as never,
    windowsExecutionMode: 'same-user',
    fetchImpl: (url, init) => {
      const target = new URL(String(url))
      return fetch(`http://127.0.0.1:${port}${target.pathname}${target.search}`, init)
    },
  }
  const chat = createNativeChatService(service)
  const chats = createHostedChats(service, chat)
  cleanups.push(async () => { await chats.dispose(); await chat.dispose() })
  const entrance = chats.port(origin)
  const events: HostedChatEvent[] = []
  entrance.subscribe(event => events.push(event))
  const opened = await entrance.open({ lease, providerId: 'codex', projectPath: project, permission })
  if (!opened.ok) throw new Error(JSON.stringify(opened))
  const { conversationId } = opened.data
  let count = 0
  const send = () => entrance.send({ lease, conversationId, clientRequestId: `send-${++count}`, text: '改一下文件', permission })
  async function next<T extends HostedChatEvent['type']>(type: T, position = 0): Promise<Extract<HostedChatEvent, { type: T }>> {
    return vi.waitFor(() => {
      const found = events.filter(event => event.type === type)[position]
      if (!found) throw new Error(JSON.stringify(events.slice(-4)))
      return found as Extract<HostedChatEvent, { type: T }>
    }, { timeout: 60_000, interval: 50 })
  }
  return { chat, entrance, conversationId, project, requests, events, send, next }
}

function patch(...lines: string[]): string {
  return ['*** Begin Patch', ...lines, '*** End Patch', ''].join('\n')
}

describe.runIf(tools)('Codex asking before every write', { timeout: 120_000 }, () => {
  it('asks for each patch with full paths, and writes nothing before the answer', async () => {
    const f = await start([
      { patch: patch('*** Add File: made.txt', '+hello') },
      { patch: patch('*** Update File: notes.txt', '@@', '-one', '+two') },
      { text: '好了' },
    ])
    expect(await f.send()).toMatchObject({ outcome: 'accepted' })
    const first = await f.next('approval-opened')
    expect(first.writeTargets).toEqual([{ absolutePath: path.join(f.project, 'made.txt'), change: 'create' }])
    expect(fs.existsSync(path.join(f.project, 'made.txt'))).toBe(false)
    const { conversationId } = f
    take(await f.entrance.respondApproval({ lease, conversationId, requestId: first.request.requestId, decision: 'allow-once' }))
    const second = await f.next('approval-opened', 1)
    expect(second.writeTargets).toEqual([{ absolutePath: path.join(f.project, 'notes.txt'), change: 'modify' }])
    expect(fs.readFileSync(path.join(f.project, 'made.txt'), 'utf8')).toBe('hello\n')
    expect(fs.readFileSync(path.join(f.project, 'notes.txt'), 'utf8')).toBe('one\n')
    take(await f.entrance.respondApproval({ lease, conversationId, requestId: second.request.requestId, decision: 'allow-once' }))
    expect(await f.next('completed')).toMatchObject({ answer: '好了', toolClosed: true, clientRequestId: 'send-1' })
    expect(fs.readFileSync(path.join(f.project, 'notes.txt'), 'utf8')).toBe('two\n')
    expect(f.requests).toHaveLength(3)
  })

  it('writes without asking under the ordinary mode, which is why this one exists', async () => {
    const f = await start([{ patch: patch('*** Add File: made.txt', '+hello') }, { text: '好了' }], { permission: 'ask' })
    await f.send()
    await f.next('completed')
    expect(f.events.filter(event => event.type === 'approval-opened')).toHaveLength(0)
    expect(fs.existsSync(path.join(f.project, 'made.txt'))).toBe(true)
  })

  it('tells Codex why a write was refused, in the very next request', async () => {
    const f = await start([{ patch: patch('*** Add File: made.txt', '+hello') }, { text: '换个地方' }])
    await f.send()
    const { request } = await f.next('approval-opened')
    take(await f.entrance.respondApproval({
      lease, conversationId: f.conversationId, requestId: request.requestId, decision: 'deny', reason: '文件太大，请改写副本',
    }))
    await f.next('completed')
    expect(f.requests).toHaveLength(2)
    expect(f.requests[1]).toContain('文件太大，请改写副本')
    expect(fs.existsSync(path.join(f.project, 'made.txt'))).toBe(false)
  })

  it('cannot write by a command, neither inside nor outside the project', async () => {
    const f = await start([{ command: 'echo no > made.txt; echo no > ../outside.txt; echo no > /tmp/xm-hosted-leak.txt' }, { text: '写不了' }])
    await f.send()
    await f.next('completed')
    for (const file of [path.join(f.project, 'made.txt'), path.join(f.project, '..', 'outside.txt'), '/tmp/xm-hosted-leak.txt']) {
      expect(fs.existsSync(file)).toBe(false)
    }
  })

  const allow = 'prefix_rule(pattern=["touch"], decision="allow")\n'

  it.each(['~/.codex/rules', '.codex/rules'])('still asks for a command that the customer has let through for good in %s', async place => {
    const f = await start([{ command: 'touch made.txt', escalate: true }, { text: '好了' }], { place, rules: allow })
    expect(await f.send()).toMatchObject({ outcome: place.startsWith('~') ? 'accepted' : 'not-sent' })
    if (!place.startsWith('~')) return
    const { request, writeTargets } = await f.next('approval-opened')
    expect(writeTargets).toBeNull()
    take(await f.entrance.respondApproval({ lease, conversationId: f.conversationId, requestId: request.requestId, decision: 'deny' }))
    await f.next('completed')
    expect(fs.existsSync(path.join(f.project, 'made.txt'))).toBe(false)
  })

  it('refuses in a conversation of the home page if it cannot promise to ask', async () => {
    const f = await start([{ command: 'touch made.txt', escalate: true }], { place: '~/.codex/rules', rules: allow, origin: 'remote' })
    expect(await f.send()).toMatchObject({ outcome: 'not-sent', error: { code: 'PERMISSION_MODE_UNSUPPORTED' } })
    expect(f.requests).toHaveLength(0)
  })

  it('works in a conversation of the home page and leaves its settings alone', async () => {
    const f = await start([{ patch: patch('*** Add File: made.txt', '+hello') }, { text: '好了' }], { origin: 'automation' })
    await f.send()
    const { request } = await f.next('approval-opened')
    take(await f.entrance.respondApproval({ lease, conversationId: f.conversationId, requestId: request.requestId, decision: 'allow-once' }))
    await f.next('completed')
    const list = take(await f.chat.listConversations()).items
    expect(list).toMatchObject([{ conversationId: f.conversationId, permissionMode: 'ask' }])
  })

  it('stops, closes the tool, and never lists or mixes hidden conversations', async () => {
    const f = await start([{ patch: patch('*** Add File: made.txt', '+hello') }])
    await f.send()
    await f.next('approval-opened')
    expect(take(await f.entrance.stop({ lease, conversationId: f.conversationId }))).toMatchObject({ toolClosed: true })
    expect(await f.next('stopped')).toMatchObject({ toolClosed: true, hasProgress: true })
    expect(take(await f.chat.listConversations()).items).toEqual([])
    expect(fs.readdirSync(path.join(process.env.HOME!, '.codex'))).toEqual(['rules'])
    expect(f.requests).toHaveLength(1)
  })
})
