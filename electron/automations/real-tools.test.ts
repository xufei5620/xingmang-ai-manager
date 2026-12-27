import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_CODEX_MODEL } from '../cli-model-defaults'
import type { CodexhostHost } from '../codexhost-host'
import { createHostedChats } from '../native-chat/internal/hosted-chats'
import { createNativeChatService, type NativeChatServiceOptions } from '../native-chat/service'
import type { AutomationRunView } from '../ui-bridge/core/automation-contract'
import type { UiAccountLease } from '../ui-bridge/core/common'
import { ownerOfLease } from './conversation-port'
import { createFolderBook } from './folder-book'
import { createHostedConversations } from './hosted-conversations'
import { createAutomationService } from './service'
import { createAutomationStore } from './store'
import { createUnattendedRateLimiter } from './unattended-rate-limiter'

// 跟 native-chat 里那两份一样：XINGMANG_REAL_TOOLS 指到装着真 Codex 的文件夹才跑，模型是这台电脑上自己起的。
const tools = process.env.XINGMANG_REAL_TOOLS
const lease: UiAccountLease = { siteId: 'xm', userId: 7, sessionRevision: 1 }
const cleanups: (() => Promise<void> | void)[] = []
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup() }, 60_000)

interface Reply { readonly text?: string; readonly patch?: string }

function describeReply(turn: number, { text, patch }: Reply): string {
  const sse = (type: string, data: object) => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`
  const item = patch === undefined
    ? { id: `msg_${turn}`, type: 'message', role: 'assistant', content: [{ type: 'output_text', text, annotations: [] }] }
    : { id: `ct_${turn}`, type: 'custom_tool_call', call_id: `call_${turn}`, name: 'apply_patch', input: patch }
  const usage = { input_tokens: 10, output_tokens: 5, total_tokens: 15, input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 } }
  return sse('response.created', { response: { id: `resp_${turn}` } })
    + sse('response.output_item.done', { output_index: 0, item })
    + sse('response.completed', { response: { id: `resp_${turn}`, usage } })
}

function patch(...lines: string[]): Reply {
  return { patch: ['*** Begin Patch', ...lines, '*** End Patch', ''].join('\n') }
}

async function start(script: readonly Reply[]) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'xm-auto-')))
  // 程序刚退出时，Windows 还会占着它的文件夹一会儿。
  cleanups.push(() => fs.promises.rm(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 200 }))
  const home = path.join(root, 'home')
  const shop = path.join(home, 'Documents', '店里')
  fs.mkdirSync(shop, { recursive: true })
  fs.mkdirSync(path.join(home, '.codex'))
  // 星芒在 Windows 上替客户写的就是这一段。
  fs.writeFileSync(path.join(home, '.codex', 'config.toml'), '[windows]\nsandbox = "unelevated"\n')
  for (const key of ['HOME', 'USERPROFILE']) vi.stubEnv(key, home)
  vi.stubEnv('PATH', [path.join(tools!, 'bin'), '/usr/bin', '/bin'].join(path.delimiter))
  for (const key of ['CODEX_HOME', 'CLAUDE_CONFIG_DIR']) vi.stubEnv(key, undefined)
  cleanups.push(() => { vi.unstubAllEnvs() })

  const replies = [...script]
  let requestCount = 0
  const model = http.createServer((request, response) => {
    request.resume().on('end', () => {
      requestCount += 1
      response.writeHead(200, { 'content-type': 'text/event-stream' })
      response.end(describeReply(requestCount, replies.shift() ?? { text: '没有更多回答' }))
    })
  })
  await new Promise<void>((resolve) => model.listen(0, '127.0.0.1', resolve))
  cleanups.push(() => { model.closeAllConnections(); model.close() })
  const { port } = model.address() as { port: number }
  const models = [DEFAULT_CODEX_MODEL]
  const userDataPath = path.join(root, 'data')
  const chatOptions: NativeChatServiceOptions = {
    currentLease: () => lease, chooseFolder: async () => null, userDataPath,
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
  const chat = createNativeChatService(chatOptions)
  const chats = createHostedChats(chatOptions, chat)
  cleanups.push(async () => { await chats.dispose(); await chat.dispose() })

  // 只有几点是拨出来的，别的都是真的：任务文件、文件夹、对话服务、Codex。
  let current = new Date(2026, 11, 26, 8, 0).getTime()
  const timers = new Set<{ readonly callback: () => void; readonly at: number }>()
  function setTimer(callback: () => void, delayMs: number): () => void {
    const timer = { callback, at: current + delayMs }
    timers.add(timer)
    return () => timers.delete(timer)
  }
  const files = {
    userDataPath,
    storage: { isEncryptionAvailable: () => true, encryptString: (text: string) => Buffer.from(text), decryptString: (data: Buffer) => data.toString() },
  }
  const folders = createFolderBook(files)
  const errors: unknown[] = []
  const service = createAutomationService({
    store: createAutomationStore(files),
    conversations: createHostedConversations(() => chats.port('automation'), folders),
    host: {
      notify: () => undefined,
      chooseFolder: () => folders.add(ownerOfLease(lease), shop),
      resolveFolder: (owner, folderId) => folders.resolve(ownerOfLease(owner), folderId),
      readLaunchAtLogin: async () => null,
      writeLaunchAtLogin: async () => undefined,
    },
    limiter: createUnattendedRateLimiter({ now: () => current, setTimer }),
    now: () => new Date(current),
    setTimer,
    startDelay: () => 0,
    onError: (error) => errors.push(error),
  })
  cleanups.push(() => service.dispose())
  await service.switchAccount(lease)
  return {
    chat, service, shop, errors,
    requestCount: () => requestCount,
    /** 拨到那一刻，中间该响的都响一遍。 */
    async advanceTo(target: Date) {
      for (;;) {
        const next = [...timers].sort((left, right) => left.at - right.at)[0]
        if (!next || next.at > target.getTime()) break
        timers.delete(next)
        current = Math.max(current, next.at)
        next.callback()
        await new Promise((resolve) => { setTimeout(resolve, 20) })
      }
      current = target.getTime()
    },
    /** 最近的那一次变成这个样子为止。 */
    waitForRun(status: AutomationRunView['status']): Promise<AutomationRunView> {
      return vi.waitFor(async () => {
        const reply = await service.getOverview()
        const run = reply.ok ? reply.data.runs[0] : undefined
        if (run?.status !== status) throw new Error(JSON.stringify([run, errors.map(String)]))
        return run
      }, { timeout: 60_000, interval: 50 })
    },
  }
}

describe.runIf(tools)('scheduled tasks with the real Codex', { timeout: 180_000 }, () => {
  it('starts by itself, waits before it writes, writes once allowed in the conversation, and asks again the next day', async () => {
    const f = await start([
      patch('*** Add File: 日报.txt', '+共 41 单'), { text: '日报写好了' },
      patch('*** Update File: 日报.txt', '@@', '-共 41 单', '+共 52 单'), patch('*** Delete File: 日报.txt'), { text: '更新好了' },
    ])
    const report = path.join(f.shop, '日报.txt')
    const folder = await f.service.chooseFolder()
    if (!folder.ok || !folder.data) throw new Error('no folder')
    expect(await f.service.createTask({
      draft: {
        templateId: null, title: '日报', content: '把昨天的销售写成日报', schedule: { frequency: 'daily', time: '09:00' },
        providerId: 'codex', folderId: folder.data.folderId, notifyOnCompletion: true,
      },
    })).toMatchObject({ ok: true })
    // 允许只能在对话里点，走的就是对话页的那个接口。
    async function allowInConversation({ conversationId, pendingRequestId }: AutomationRunView) {
      if (conversationId === null || pendingRequestId === null) throw new Error('nothing to allow')
      return f.chat.respondInteractiveRequest({ kind: 'permission', conversationId, requestId: pendingRequestId, decision: 'allow-once' })
    }

    await f.advanceTo(new Date(2026, 11, 26, 8, 59))
    expect(f.requestCount()).toBe(0)
    await f.advanceTo(new Date(2026, 11, 26, 9, 0))
    const first = await f.waitForRun('awaiting-confirmation')
    expect(first).toMatchObject({ trigger: 'schedule', folderName: '店里', declineOnly: false, pendingChange: { action: 'create', fileName: '日报.txt', fileCount: 1 } })
    expect(fs.existsSync(report)).toBe(false)
    expect(await allowInConversation(first)).toMatchObject({ ok: true })
    expect(await f.waitForRun('completed')).toMatchObject({ runId: first.runId, summary: '日报写好了', requestCount: 1 })
    expect(fs.readFileSync(report, 'utf8')).toBe('共 41 单\n')

    // 昨天允许过，今天照样先问；删除只能拒绝，拒绝了接着做完。
    await f.advanceTo(new Date(2026, 11, 27, 9, 0))
    const second = await f.waitForRun('awaiting-confirmation')
    expect(second.runId).not.toBe(first.runId)
    expect(second).toMatchObject({ declineOnly: false, pendingChange: { action: 'modify', fileName: '日报.txt' } })
    expect(fs.readFileSync(report, 'utf8')).toBe('共 41 单\n')
    expect(await allowInConversation(second)).toMatchObject({ ok: true })
    const deleting = await vi.waitFor(async () => {
      const run = await f.waitForRun('awaiting-confirmation')
      if (run.pendingRequestId === second.pendingRequestId) throw new Error('still the first one')
      return run
    }, { timeout: 60_000, interval: 50 })
    expect(deleting).toMatchObject({ declineOnly: true, pendingChange: { action: 'delete', fileName: '日报.txt', fileCount: 1 } })
    expect(await allowInConversation(deleting)).toMatchObject({ ok: false })
    expect(await f.service.declineRequest({ runId: deleting.runId, requestId: deleting.pendingRequestId! })).toMatchObject({ ok: true })
    expect(await f.waitForRun('completed')).toMatchObject({ runId: second.runId, summary: '更新好了', requestCount: 1 })
    expect(fs.readFileSync(report, 'utf8')).toBe('共 52 单\n')
    expect(f.requestCount()).toBe(5)
    expect(f.errors).toEqual([])
  })
})
