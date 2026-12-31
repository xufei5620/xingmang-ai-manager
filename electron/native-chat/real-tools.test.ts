import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { randomBytes } from 'node:crypto'
import { crc32, deflateSync } from 'node:zlib'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_CODEX_MODEL } from '../cli-model-defaults'
import type { CodexhostHost } from '../codexhost-host'
import { FakeFolders } from '../group-chat/fake-port.test-support'
import { createHostedGroupChatPort } from '../group-chat/hosted-port'
import { createGroupChatService } from '../group-chat/service'
import { applyStandingInstructions } from '../standing-instructions'
import { buildClaudeSystemPromptAddition } from './claude/session-preferences'
import { createHostedChats } from './internal/hosted-chats'
import { createNativeChatService, type NativeChatServiceOptions } from './service'
import type { NativeChatTiming } from './types'
import type { ChatDomainEvent, ChatSendMessageInput } from '../ui-bridge/core/chat-contract'
import type { UiAccountLease } from '../ui-bridge/core/common'
import { decodeNativeChatIndex } from './service-index-codec'
import { take } from './service-scope'

// Drives the released command line tools against a model on this machine. It is
// not part of `npm test`: point XINGMANG_REAL_TOOLS at a folder in which the
// recommended versions are installed, and run it as an ordinary user:
//   npm i -g --prefix /tmp/tools @openai/codex@… @anthropic-ai/claude-code@…
//   cp "$(which node)" /tmp/tools/bin/    # or an older tool next to node is found first
//   XINGMANG_REAL_TOOLS=/tmp/tools npx vitest run electron/native-chat/real-tools.test.ts
const tools = process.env.XINGMANG_REAL_TOOLS
const lease: UiAccountLease = { siteId: 'xm', userId: 7, sessionRevision: 1 }
const cleanups: (() => Promise<void> | void)[] = []
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup() })

type Provider = 'codex' | 'claude'
type Reply = { text?: string; before?: string; command?: string; patch?: string; write?: string; plan?: string; status?: number; hang?: boolean; cut?: boolean }

function frames(provider: Provider, turn: number, reply: Reply): string[] {
  const sse = (type: string, data: object) => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`
  const id = `call_${turn}`
  if (provider === 'claude') {
    const useTool = reply.command ?? reply.write ?? reply.plan
    const input = reply.plan ? { plan: reply.plan } : reply.command ? { command: reply.command, description: '看一眼' } : { file_path: path.resolve(process.env.HOME!, 'project', reply.write ?? ''), content: 'hello\n' }
    return [
      sse('message_start', { message: { id: `msg_${turn}`, type: 'message', role: 'assistant', model: 'claude-sonnet-5-6', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 1 } } }),
      ...(reply.text ? [
        sse('content_block_start', { index: 0, content_block: { type: 'text', text: '' } }),
        ...[...reply.text].map(text => sse('content_block_delta', { index: 0, delta: { type: 'text_delta', text } })),
        sse('content_block_stop', { index: 0 }),
      ] : []),
      ...(useTool ? [
        sse('content_block_start', { index: 1, content_block: { type: 'tool_use', id, name: reply.plan ? 'ExitPlanMode' : reply.command ? 'Bash' : 'Write', input: {} } }),
        sse('content_block_delta', { index: 1, delta: { type: 'input_json_delta', partial_json: JSON.stringify(input) } }),
        sse('content_block_stop', { index: 1 }),
      ] : []),
      sse('message_delta', { delta: { stop_reason: useTool ? 'tool_use' : 'end_turn', stop_sequence: null }, usage: { output_tokens: 5 } }),
      sse('message_stop', {}),
    ]
  }
  const message = { id: `msg_${turn}`, type: 'message', role: 'assistant', content: [{ type: 'output_text', text: reply.text, annotations: [] }] }
  const call = reply.command
    ? { id: `fc_${turn}`, type: 'function_call', call_id: id, name: 'exec_command', arguments: JSON.stringify({ cmd: reply.command, sandbox_permissions: 'require_escalated', justification: '看一眼' }) }
    : reply.patch ? { id: `ct_${turn}`, type: 'custom_tool_call', call_id: id, name: 'apply_patch', input: reply.patch } : null
  return [
    sse('response.created', { response: { id: `resp_${turn}` } }),
    ...(reply.before ? [
      sse('response.output_item.added', { output_index: 0, item: { ...message, id: `pre_${turn}`, phase: 'commentary', content: [] } }),
      sse('response.output_text.delta', { item_id: `pre_${turn}`, output_index: 0, content_index: 0, delta: reply.before }),
      sse('response.output_item.done', { output_index: 0, item: { ...message, id: `pre_${turn}`, phase: 'commentary', content: [{ type: 'output_text', text: reply.before, annotations: [] }] } }),
    ] : []),
    ...(reply.text ? [
      sse('response.output_item.added', { output_index: 0, item: { ...message, content: [] } }),
      ...[...reply.text].map(delta => sse('response.output_text.delta', { item_id: message.id, output_index: 0, content_index: 0, delta })),
      sse('response.output_item.done', { output_index: 0, item: message }),
    ] : []),
    ...(call ? [sse('response.output_item.done', { output_index: 1, item: call })] : []),
    sse('response.completed', { response: { id: `resp_${turn}`, usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15, input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 } } } }),
  ]
}

/** A picture that cannot be made smaller, just under what is sent as it is. */
function noisyPicture(): Buffer {
  const edge = 800
  const chunk = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type), data])
    const size = Buffer.alloc(4)
    const sum = Buffer.alloc(4)
    size.writeUInt32BE(data.length)
    sum.writeUInt32BE(crc32(body))
    return Buffer.concat([size, body, sum])
  }
  const header = Buffer.from([0, 0, edge >> 8, edge & 255, 0, 0, edge >> 8, edge & 255, 8, 2, 0, 0, 0])
  const rows = Buffer.concat(Array.from({ length: edge }, () => Buffer.concat([Buffer.alloc(1), randomBytes(edge * 3)])))
  return Buffer.concat([
    Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', header), chunk('IDAT', deflateSync(rows)), chunk('IEND', Buffer.alloc(0)),
  ])
}

async function start(provider: Provider, replies: (Reply | ((request: string) => Reply))[], more: Partial<NativeChatServiceOptions> = {}) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'xm-real-')))
  cleanups.push(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }))
  const home = path.join(root, 'home')
  // Where customers keep theirs: below the home directory, which gets shortened in logs.
  const project = path.join(home, 'project')
  fs.mkdirSync(project, { recursive: true })
  fs.writeFileSync(path.join(project, 'notes.txt'), 'one\n')
  for (const key of ['HOME', 'USERPROFILE']) vi.stubEnv(key, home)
  vi.stubEnv('PATH', [path.join(tools!, 'bin'), '/usr/bin', '/bin'].join(path.delimiter))
  for (const key of ['CODEX_HOME', 'CLAUDE_CONFIG_DIR', 'ANTHROPIC_BASE_URL', 'ANTHROPIC_API_KEY']) vi.stubEnv(key, undefined)
  cleanups.push(() => { vi.unstubAllEnvs() })

  const requests: string[] = []
  const site = http.createServer((request, response) => {
    let body = ''
    request.on('data', chunk => { body += chunk })
    request.on('end', () => {
      requests.push(request.url + ' ' + body)
      const next = replies.shift() ?? { text: '没有更多回答' }
      const reply = typeof next === 'function' ? next(body) : next
      if (reply.cut) { response.destroy(); return }
      if (reply.status) {
        response.writeHead(reply.status, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ error: { message: '用户额度不足', code: 'insufficient_user_quota', type: 'new_api_error' } }))
        return
      }
      response.writeHead(200, { 'content-type': 'text/event-stream' })
      const all = frames(provider, requests.length, reply)
      if (reply.hang) all.slice(0, -3).forEach(frame => response.write(frame))
      else response.end(all.join(''))
    })
  })
  await new Promise<void>(resolve => site.listen(0, '127.0.0.1', resolve))
  cleanups.push(() => { site.closeAllConnections(); site.close() })
  const { port } = site.address() as { port: number }

  const model = provider === 'codex' ? DEFAULT_CODEX_MODEL : 'claude-sonnet-5-5'
  const group = provider === 'codex' ? 'GPT' : 'Claude-MAX'
  const models = [model]
  // Our relay asks for the line just before it lets a request out.
  const relay: { beforeRequest?: () => void } = {}
  const timings: NativeChatTiming[] = []
  const serviceOptions: NativeChatServiceOptions = {
    onTiming: timing => { timings.push(timing) },
    currentLease: () => lease, chooseFolder: async () => project, userDataPath: path.join(root, 'data'),
    accountService: {
      getActiveSiteId: () => 'solov', listUsableGroups: async () => [{ name: group }], listGroupModels: async () => models,
    } as never,
    coordinator: { resolveCredential: async () => ({ userId: lease.userId, group, apiKey: 'sk-local-fixture-only', models }) as never },
    codexhostHost: { subscribe: () => () => {} } as unknown as CodexhostHost,
    routes: { lines: () => {
      relay.beforeRequest?.()
      return { solov: { line: 'primary', settled: true }, 'solov-api': { line: 'primary', settled: true } }
    } } as never,
    windowsExecutionMode: 'same-user',
    attachments: {
      codec: { decode: () => null }, readLocalFile: async file => fs.readFileSync(file),
      inspectFile: async (file, headBytes) => ({ size: fs.statSync(file).size, head: fs.readFileSync(file).subarray(0, headBytes) }),
      pickFiles: async () => ['picture.png', 'notes.txt'].map(name => path.join(project, name)),
      readClipboardImage: async () => null, readClipboardFiles: async () => [],
    },
    // Everything meant for the site stays on this machine.
    fetchImpl: (url, init) => {
      const target = new URL(String(url))
      return fetch(`http://127.0.0.1:${port}${target.pathname}${target.search}`, init)
    },
    ...more,
  }
  const build = () => createNativeChatService(serviceOptions)
  const chat = build()
  cleanups.push(() => chat.dispose())
  const events: ChatDomainEvent[] = []
  chat.subscribe(event => events.push(event))
  const options = take(await chat.getProviderOptions({ providerId: provider }))
  async function create(permissionMode: 'ask' | 'accept-edits' = 'ask') {
    // Every choice of a folder is good for one conversation.
    const folder = take(await chat.selectProjectFolder()).folder!
    return take(await chat.createConversation({ providerId: provider, permissionMode, projectFolderId: folder.folderId })).conversationId
  }
  let count = 0
  function send(conversationId: string, text = '你好', attachments?: ChatSendMessageInput['attachments']) {
    return chat.submitTurn({ conversationId, clientRequestId: `send-${++count}`, text, ...(attachments ? { attachments } : {}) }, 'home')
  }
  async function until(check: () => boolean | Promise<boolean>) {
    await vi.waitFor(async () => { if (!await check()) throw new Error(JSON.stringify(events.slice(-4))) }, { timeout: 20_000, interval: 2 })
  }
  async function idle() { await until(() => chat.getActiveTurnCount() === 0) }
  async function answer(conversationId: string, decision: 'allow-once' | 'deny') {
    await until(async () => !!take(await chat.getConversation({ conversationId })).pendingRequest)
    const request = take(await chat.getConversation({ conversationId })).pendingRequest!
    const result = await chat.respondInteractiveRequest({ kind: 'permission', conversationId, requestId: request.requestId, decision })
    return { request, result }
  }
  async function shown(conversationId: string) {
    return take(await chat.getConversation({ conversationId })).messages.map(({ role, content }) => [role, content])
  }
  function saved(id: string) {
    const file = path.join(root, 'data', 'native-chat', 'v1', lease.siteId, `user-${lease.userId}`, 'index.json')
    return decodeNativeChatIndex(lease, fs.readFileSync(file, 'utf8')).conversations.find(item => item.conversationId === id)
  }
  return { timings, relay, chat, build, serviceOptions, options, project, saved, requests, events, create, send, idle, answer, shown, until }
}

describe.runIf(tools)('released tools against a model on this machine', () => {
  for (const provider of ['codex', 'claude'] as const) {
    describe(provider, { timeout: 180_000 }, () => {
      it('answers, uses a tool after a yes, and continues in the same conversation', async () => {
        const f = await start(provider, [
          { text: '我看一下文件s', command: 'echo hi > made.txt' }, { text: '看完了sk' }, { text: '第二句s' },
        ])
        const id = await f.create()
        expect(await f.send(id)).toMatchObject({ outcome: 'accepted' })
        const { request, result } = await f.answer(id, 'allow-once')
        await f.idle()
        expect(request).toMatchObject({ kind: 'permission', approval: { kind: 'command', complete: true, aiPurpose: '看一眼' } })
        expect(result.ok).toBe(true)
        expect(f.events.some(event => event.type === 'tool-activity' && event.message.activity?.awaitingApproval)).toBe(true)
        expect(fs.readFileSync(path.join(f.project, 'made.txt'), 'utf8')).toBe('hi\n')
        expect(await f.send(id)).toMatchObject({ outcome: 'accepted' })
        await f.idle()
        const messages = await f.shown(id)
        expect(messages.filter(([role]) => role === 'assistant').map(([, content]) => content)).toEqual(['我看一下文件s', '看完了sk', '第二句s'])
        expect(f.requests).toHaveLength(3)
        expect(f.requests[2]).toContain('我看一下文件s')
        // After a restart the tool's own record says the same, and nothing is asked of the site.
        await f.chat.dispose()
        const again = f.build()
        cleanups.push(() => again.dispose())
        const earlier = take(await again.getConversation({ conversationId: id }))
        const said = ({ role, content }: { role: string; content: string }) => role === 'user' || role === 'assistant' ? [[role, content]] : []
        expect(earlier.messages.flatMap(said)).toEqual(messages.filter(([role]) => role === 'user' || role === 'assistant'))
        expect(earlier.title).toBe('你好')
        expect(f.requests).toHaveLength(3)
      })

      const preferenceCases = (provider === 'claude' ? [true, false] : [true]).flatMap(hidesCommitAttribution =>
        [false, true].map(hidden => ({ hidden, hidesCommitAttribution })))
      it.each(preferenceCases)('isolates instructions independently of attribution (hidden: $hidden, hide attribution: $hidesCommitAttribution)', async ({ hidden, hidesCommitAttribution }) => {
        const wanted = '先说结论，再说原因'
        const f = await start(provider, [{ text: '好的' }], {
          hidden, readClaudePreferences: () => ({ instructions: wanted, hidesCommitAttribution }),
        })
        const home = path.dirname(f.project)
        // What saving it in the settings does: Codex reads this file by itself, and Claude Code is kept from it.
        const saved = applyStandingInstructions(provider, wanted, { userHome: home, codexHome: path.join(home, '.codex') })
        expect(saved.outcome).toBe('written')
        await f.send(await f.create())
        await f.idle()
        expect(f.requests).toHaveLength(1)
        expect(f.requests[0].includes(wanted)).toBe(!hidden)
        if (provider === 'claude') {
          expect(f.requests[0].includes(JSON.stringify(buildClaudeSystemPromptAddition(wanted)).slice(1, -1))).toBe(!hidden)
          expect(f.requests[0].includes(JSON.stringify(buildClaudeSystemPromptAddition('')).slice(1, -1))).toBe(!hidden)
          expect(f.requests[0].includes('Co-Authored-By')).toBe(!hidesCommitAttribution)
        }
      })

      it('opens the tool once for a message, and logs how long each step took', async () => {
        const f = await start(provider, [{ text: '好的' }])
        // The home page has asked for the options by now. Nothing of that reaches the site.
        expect(f.requests).toEqual([])
        const id = await f.create()
        f.timings.length = 0
        await f.send(id)
        await f.idle()
        expect(f.timings.map(({ step }) => step).filter(step => step !== 'find'))
          .toEqual(provider === 'claude' ? ['prepare', 'launch', 'open', 'first-output'] : ['prepare', 'open', 'first-output'])
        for (const timing of f.timings) {
          expect(timing).toEqual({ providerId: provider, step: timing.step, milliseconds: expect.any(Number) })
        }
        expect(f.requests).toHaveLength(1)
      })

      it('passes on a picture and a text file, and shows them again after a restart', async () => {
        const f = await start(provider, [{ text: '看到了' }])
        const picture = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='
        fs.writeFileSync(path.join(f.project, 'picture.png'), Buffer.from(picture, 'base64'))
        const id = await f.create()
        const { added } = take(await f.chat.selectAttachments({ conversationId: id }))
        expect(await f.send(id, '看看这两个', added)).toMatchObject({ outcome: 'accepted' })
        await f.idle()
        expect(f.requests).toHaveLength(1)
        expect(f.requests[0]).toContain('image/png')
        expect(f.requests[0]).toContain('one\\n')
        await f.chat.dispose()
        const again = f.build()
        cleanups.push(() => again.dispose())
        const [first] = take(await again.getConversation({ conversationId: id })).messages
        expect(first).toMatchObject({ role: 'user', attachments: expect.arrayContaining([expect.objectContaining({ kind: 'image' })]) })
      })

      it.runIf(provider === 'codex')('keeps what Codex says on the way apart from its answer, now and after a restart', async () => {
        const f = await start(provider, [{ before: '我先看一下s', text: '看完了s' }])
        const id = await f.create()
        await f.send(id)
        await f.idle()
        const expected = [['user', '你好'], ['assistant', '我先看一下s'], ['assistant', '看完了s']]
        expect(await f.shown(id)).toEqual(expected)
        await f.chat.dispose()
        const again = f.build()
        cleanups.push(() => again.dispose())
        expect(take(await again.getConversation({ conversationId: id })).messages.map(({ role, content }) => [role, content])).toEqual(expected)
      })

      it.runIf(provider === 'codex')('says to start a new conversation once its pictures no longer fit, also for plain text', async () => {
        const f = await start(provider, Array.from({ length: 24 }, () => ({ text: '看到了' })))
        const id = await f.create()
        const failures = () => f.events.flatMap(event => event.type === 'turn-failed' ? [event] : [])
        const sendPicture = async (chat: typeof f.chat, requestId: string) => {
          fs.writeFileSync(path.join(f.project, 'picture.png'), noisyPicture())
          const { added } = take(await chat.selectAttachments({ conversationId: id }))
          return chat.submitTurn({ conversationId: id, clientRequestId: requestId, text: '看看这张', attachments: added, permissionMode: 'ask' }, 'home')
        }
        const tooLarge = { code: 'ATTACHMENT_LIMIT_EXCEEDED', customerMessage: expect.stringContaining('请新建对话'), retryable: false }
        let sent = 0
        let outcome = await sendPicture(f.chat, 'picture-0')
        while (outcome.outcome === 'accepted' && sent < 20) {
          await f.idle()
          sent += 1
          outcome = await sendPicture(f.chat, 'picture-' + sent)
        }
        // Refused before it was sent, so no answer has failed.
        expect(outcome).toMatchObject({ outcome: 'not-sent', error: tooLarge })
        expect(sent).toBeGreaterThan(9)
        expect(f.requests).toHaveLength(sent)
        expect(failures()).toEqual([])
        // Nobody remembers the size after a restart, so there the gateway stops the message. It
        // keeps no spare room: one more picture may still go through the first time.
        await f.chat.dispose()
        let again = f.build()
        cleanups.push(() => again.dispose())
        const events: ChatDomainEvent[] = []
        const sendAfterRestart = async (requestId: string) => {
          again.subscribe(event => events.push(event))
          expect(await sendPicture(again, requestId)).toMatchObject({ outcome: 'accepted' })
          await f.until(() => again.getActiveTurnCount() === 0)
        }
        await sendAfterRestart('after-restart')
        if (!events.some(event => event.type === 'turn-failed')) {
          await again.dispose()
          again = f.build()
          await sendAfterRestart('after-another-restart')
        }
        const total = f.requests.length
        expect(events.find(event => event.type === 'turn-failed')).toMatchObject({ stopReason: 'context-full', requestSent: false, error: tooLarge })
        expect(await again.submitTurn({ conversationId: id, clientRequestId: 'plain', text: '那就只说话', permissionMode: 'ask' }, 'home')).toMatchObject({ outcome: 'not-sent', error: tooLarge })
        expect(f.requests).toHaveLength(total)
        expect(take(await again.getConversation({ conversationId: id })).messages.at(-1)).toMatchObject({ content: expect.any(String) })
      })

      it('names the files before changing them', async () => {
        const f = await start(provider, [
          { text: '写一个', patch: '*** Begin Patch\n*** Add File: made.txt\n+hello\n*** End Patch\n', write: 'made.txt' }, { text: '写好了' },
        ])
        const id = await f.create()
        await f.send(id)
        // Codex writes inside the project by itself in this mode, and only asks for the rest.
        if (provider === 'claude') {
          const { request } = await f.answer(id, 'allow-once')
          expect(request).toMatchObject({ kind: 'permission', approval: { complete: true, files: [{ displayName: 'made.txt' }] } })
        }
        await f.idle()
        expect(fs.readFileSync(path.join(f.project, 'made.txt'), 'utf8')).toBe('hello\n')
      })

      it.runIf(provider === 'claude')('offers local writes without the publishing tools when using the relay', async () => {
        const f = await start(provider, [{ text: '好了' }])
        await f.send(await f.create())
        await f.idle()
        const body = JSON.parse(f.requests[0].slice(f.requests[0].indexOf(' ') + 1))
        const names = body.tools.map((tool: { name: string }) => tool.name)
        expect(names).toContain('Write')
        expect(names.filter((name: string) => name === 'Artifact' || name === 'DesignSync')).toEqual([])
      })

      it.runIf(provider === 'claude')('names an outside page without allowing it and can write inside in the same turn', async () => {
        const f = await start(provider, [
          { text: '先写网页', write: '../outside.html' },
          { text: '改在当前文件夹写', write: 'index.html' },
          { text: '写好了' },
        ])
        const id = await f.create()
        expect(await f.send(id, '写一个单页网页')).toMatchObject({ outcome: 'accepted' })
        const denied = await f.answer(id, 'deny')
        expect(denied.result.ok).toBe(true)
        const inside = await f.answer(id, 'allow-once')
        expect(inside.result.ok).toBe(true)
        await f.idle()
        expect(fs.existsSync(path.join(f.project, '..', 'outside.html'))).toBe(false)
        expect(fs.readFileSync(path.join(f.project, 'index.html'), 'utf8')).toBe('hello\n')
        expect(inside.request).toMatchObject({ approval: { complete: true, files: [{ displayName: 'index.html' }] } })
        expect(denied.request).toMatchObject({
          kind: 'permission', toolName: 'Write',
          approval: { complete: false, files: [{ displayName: 'outside.html', outsideProjectFolder: true }] },
        })
      })

      it.runIf(provider === 'claude')('redirects a group write to its copy without a customer prompt or another turn', async () => {
        let work = ''
        const f = await start(provider, [
          { text: '准备网页', write: 'outside.html' },
          () => ({ text: '写在当前文件夹', write: path.join(work, 'index.html') }),
          { text: '写好了' },
        ])
        const hosted = createHostedChats(f.serviceOptions, f.chat)
        const port = createHostedGroupChatPort({ port: hosted.port('group'), readImage: vi.fn() })
        const open = port.openConversation
        port.openConversation = input => {
          work = input.folderPath
          return open(input)
        }
        const group = createGroupChatService({
          root: path.join(path.dirname(f.project), 'groups'), port, currentLease: () => lease,
          folders: new FakeFolders(f.project), pictures: { draw: vi.fn(), dispose: vi.fn() },
        })
        cleanups.push(async () => { await group.prepareToQuit(); group.dispose(); port.dispose(); await hosted.dispose() })
        const prompts: string[] = []
        group.subscribe(event => {
          if (event.type === 'group-updated' && event.group.members[0].pendingRequest) prompts.push(event.group.members[0].pendingRequest.requestId)
        })
        const started = await group.start({ providerIds: ['claude'], clientRequestId: 'make-site', folder: { kind: 'new' }, text: '做一个咖啡店网页' })
        expect(started).toMatchObject({ ok: true })
        await vi.waitFor(async () => {
          const state = await group.getSnapshot()
          expect(state.ok && state.data.groups[0]?.members[0]?.state).toBe('ready')
        }, { timeout: 60_000, interval: 100 })
        expect(prompts).toEqual([])
        expect(f.requests).toHaveLength(3)
        expect(f.requests[1]).toContain('只能写在当前文件夹里')
        expect(fs.existsSync(path.join(f.project, 'outside.html'))).toBe(false)
        expect(fs.readFileSync(path.join(work, 'index.html'), 'utf8')).toBe('hello\n')
      })

      it.runIf(provider === 'claude')('shows the plan and starts once the customer agrees', async () => {
        // Claude names the only file it may write while planning, and reads the plan from there.
        const planFile = (request: string) => ({ write: /[^"\s\\]*\/plans\/[\w-]+\.md/.exec(request)![0] })
        const f = await start(provider, [planFile, { text: '先想想', plan: 'yes' }, { text: '好', write: 'new/made.txt' }, { text: '写好了' }])
        const id = await f.create()
        take(await f.chat.updateConversationOptions({ conversationId: id, interactionMode: 'plan' }))
        await f.send(id)
        await f.until(async () => !!take(await f.chat.getConversation({ conversationId: id })).pendingRequest)
        const request = take(await f.chat.getConversation({ conversationId: id })).pendingRequest!
        expect(request).toMatchObject({ kind: 'plan', planMarkdown: 'hello\n' })
        take(await f.chat.respondInteractiveRequest({ kind: 'plan', conversationId: id, requestId: request.requestId, decision: 'start-execution' }))
        const { request: write } = await f.answer(id, 'allow-once')
        expect(write).toMatchObject({ kind: 'permission', approval: { complete: true, files: [{ displayName: 'new/made.txt', previewDiff: '+hello' }] } })
        await f.idle()
        expect(fs.readFileSync(path.join(f.project, 'new', 'made.txt'), 'utf8')).toBe('hello\n')
      })

      it.runIf(provider === 'codex')('names a file that Codex may only change after a yes', async () => {
        const f = await start(provider, [{ text: '改一个', patch: '*** Begin Patch\n*** Add File: .codex/made.txt\n+hello\n*** End Patch\n' }, { text: '改好了' }])
        fs.mkdirSync(path.join(f.project, '.codex'))
        const id = await f.create()
        await f.send(id)
        const { request, result } = await f.answer(id, 'allow-once')
        expect(request).toMatchObject({ kind: 'permission', approval: { complete: true, files: [{ displayName: expect.stringContaining('made.txt') }] } })
        expect(result.ok).toBe(true)
        await f.idle()
        expect(fs.readFileSync(path.join(f.project, '.codex', 'made.txt'), 'utf8')).toBe('hello\n')
      })

      it('stops, and asks nothing more of the site', async () => {
        const f = await start(provider, [{ text: '说到一半', hang: true }])
        const id = await f.create()
        await f.send(id)
        await f.until(() => f.events.some(event => event.type === 'message-delta'))
        take(await f.chat.stopTurn({ conversationId: id }))
        await new Promise(resolve => setTimeout(resolve, 3000))
        expect(f.requests).toHaveLength(1)
        expect(f.events.filter(event => event.type === 'turn-stopped')).toHaveLength(1)
      })

      it('starts over after the very first message was stopped before it left', async () => {
        const f = await start(provider, [])
        const id = await f.create()
        let stopping: ReturnType<typeof f.chat.stopTurn> | undefined
        f.relay.beforeRequest = () => {
          // The tool has a number for the conversation by now.
          if (!stopping && f.saved(id)?.nativeSessionId) stopping = f.chat.stopTurn({ conversationId: id })
        }
        expect(await f.send(id)).toMatchObject({ outcome: 'not-sent' })
        expect(await stopping).toMatchObject({ ok: true })
        await f.idle()
        expect(f.requests).toHaveLength(0)
        expect(f.saved(id)?.nativeSessionId).toBeNull()
        expect(await f.send(id)).toMatchObject({ outcome: 'accepted' })
        await f.idle()
        expect((await f.shown(id)).at(-1)).toEqual(['assistant', '没有更多回答'])
        expect(f.requests).toHaveLength(1)
      })

      it.each([
        ['a lost connection', { cut: true }, 'network-disconnected'], ['an empty balance', { status: 403 }, 'insufficient-balance'],
      ] as const)('reports %s once and does not try again', async (_name, reply, stopReason) => {
        const f = await start(provider, [reply])
        const id = await f.create()
        await f.send(id)
        await f.idle()
        await new Promise(resolve => setTimeout(resolve, 3000))
        expect(f.requests).toHaveLength(1)
        expect(f.events.filter(event => event.type === 'turn-failed')).toMatchObject([{ stopReason, hasProgress: false }])
      })
    })
  }
})
