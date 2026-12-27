import fs from 'node:fs'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_CODEX_MODEL } from '../cli-model-defaults'
import type { CodexhostHost } from '../codexhost-host'
import { createHostedChats } from '../native-chat/internal/hosted-chats'
import { createNativeChatService, type NativeChatServiceOptions } from '../native-chat/service'
import { createRig, pairFeishu, xiaoming } from './remote-control.test-support'

// Like ../native-chat/internal/real-tools.test.ts: only runs when XINGMANG_REAL_TOOLS
// names a folder with the recommended Codex, against a model on this machine.
// Feishu is the only thing that is not real here.
const tools = process.env.XINGMANG_REAL_TOOLS
const windows = process.platform === 'win32'
const cleanups: Array<() => Promise<void> | void> = []

afterEach(async () => { for (const cleanUp of cleanups.splice(0).reverse()) await cleanUp() }, 60_000)

interface Reply { readonly text?: string; readonly command?: string; readonly patch?: readonly string[] }

function frames(turn: number, { text, command, patch }: Reply): string {
  const send = (type: string, data: object) => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`
  const item = text
    ? { id: `msg_${turn}`, type: 'message', role: 'assistant', content: [{ type: 'output_text', text, annotations: [] }] }
    : command
      ? { id: `fc_${turn}`, type: 'function_call', call_id: `call_${turn}`, name: 'exec_command', arguments: JSON.stringify({ cmd: command }) }
      : { id: `ct_${turn}`, type: 'custom_tool_call', call_id: `call_${turn}`, name: 'apply_patch', input: ['*** Begin Patch', ...patch ?? [], '*** End Patch', ''].join('\n') }
  const usage = { input_tokens: 10, output_tokens: 5, total_tokens: 15, input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 } }
  return [
    send('response.created', { response: { id: `resp_${turn}` } }),
    send('response.output_item.done', { output_index: 0, item }),
    send('response.completed', { response: { id: `resp_${turn}`, usage } }),
  ].join('')
}

async function start(replies: readonly Reply[]) {
  const root = fs.realpathSync.native(await fs.promises.mkdtemp(path.join(os.tmpdir(), 'xingmang-remote-real-')))
  // Windows holds on to folders of a program for a moment after it has ended.
  cleanups.push(() => fs.promises.rm(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 200 }))
  const home = path.join(root, 'home')
  await fs.promises.mkdir(path.join(home, '.codex'), { recursive: true })
  await fs.promises.mkdir(path.join(home, 'Documents'))
  // What this app writes for customers on Windows.
  if (windows) await fs.promises.writeFile(path.join(home, '.codex', 'config.toml'), '[windows]\nsandbox = "unelevated"\n')
  for (const key of ['HOME', 'USERPROFILE']) vi.stubEnv(key, home)
  for (const key of ['CODEX_HOME', 'CLAUDE_CONFIG_DIR']) vi.stubEnv(key, undefined)
  vi.stubEnv('PATH', [path.join(tools!, 'bin'), '/usr/bin', '/bin'].join(path.delimiter))
  cleanups.push(() => { vi.unstubAllEnvs() })
  const requests: string[] = []
  const site = http.createServer((request, response) => {
    let body = ''
    request.on('data', (chunk) => { body += chunk })
    request.on('end', () => {
      requests.push(body)
      response.writeHead(200, { 'content-type': 'text/event-stream' })
      response.end(frames(requests.length, replies[requests.length - 1] ?? { text: '没有更多回答' }))
    })
  })
  await new Promise<void>((resolve) => { site.listen(0, '127.0.0.1', resolve) })
  cleanups.push(() => {
    site.closeAllConnections()
    site.close()
  })
  const { port } = site.address() as AddressInfo
  const models = [DEFAULT_CODEX_MODEL]
  const options: NativeChatServiceOptions = {
    currentLease: () => xiaoming, chooseFolder: async () => null, userDataPath: path.join(root, 'data'),
    accountService: { getActiveSiteId: () => 'solov', listUsableGroups: async () => [{ name: 'GPT' }], listGroupModels: async () => models } as never,
    coordinator: { resolveCredential: async () => ({ userId: xiaoming.userId, group: 'GPT', apiKey: 'sk-local-fixture-only', models }) as never },
    codexhostHost: { subscribe: () => () => undefined } as unknown as CodexhostHost,
    routes: { lines: () => ({ solov: { line: 'primary', settled: true }, 'solov-api': { line: 'primary', settled: true } }) } as never,
    windowsExecutionMode: 'same-user',
    fetchImpl: (url, init) => {
      const { pathname, search } = new URL(String(url))
      return fetch(`http://127.0.0.1:${port}${pathname}${search}`, init)
    },
  }
  const chat = createNativeChatService(options)
  const chats = createHostedChats(options, chat)
  const rig = createRig(undefined, { chats: chats.port('remote') })
  cleanups.push(async () => {
    await chats.dispose()
    await chat.dispose()
    await rig.cleanUp()
  })
  await pairFeishu(rig)
  async function until<T>(read: () => T | undefined | false): Promise<T> {
    return vi.waitFor(() => {
      const found = read()
      if (!found) throw new Error(JSON.stringify([rig.feishu.said(), rig.feishu.cards.map(({ message }) => message.text), requests.length]))
      return found
    }, { timeout: 60_000, interval: 50 })
  }
  function findFiles(name: string): string[] {
    return fs.readdirSync(root, { recursive: true, encoding: 'utf8' }).filter((file) => path.basename(file) === name).map((file) => path.join(root, file))
  }
  return { root, rig, requests, until, findFiles, hears: (text: string) => until(() => rig.feishu.said().find((said) => said.includes(text))) }
}

describe.runIf(tools)('remote control with the real Codex', { timeout: 180_000 }, () => {
  it('asks the phone before each step, does what was allowed, and never deletes', async () => {
    const f = await start([
      { patch: ['*** Add File: notes.txt', '+hello'] },
      ...(windows ? [{ command: 'Get-Content notes.txt' }] : []),
      { patch: ['*** Delete File: notes.txt'] },
      { text: '整理好了' },
    ])
    const { feishu } = f.rig
    feishu.say('整理一下会议记录')
    const created = await f.until(() => feishu.cards[0])
    expect(created.message.text).toContain('Codex 请求新建或修改文件（第 1 条）')
    expect(created.message.text).toContain('新建 notes.txt')
    expect(f.findFiles('notes.txt')).toEqual([])
    feishu.press(created, 'accept')
    if (windows) {
      const command = await f.until(() => feishu.cards[1])
      expect(command.message.text).toContain('Get-Content notes.txt')
      feishu.press(command, 'accept')
    }
    const refused = await f.hears('请求删除文件')
    expect(refused).toContain('删除 notes.txt\n会永久删除，不能恢复，只能拒绝。')
    expect(refused).not.toContain(f.root)
    expect(feishu.cards).toHaveLength(windows ? 2 : 1)
    const number = windows ? 3 : 2
    feishu.say(`同意 ${number}`)
    await f.hears(`第 ${number} 条只能拒绝`)
    feishu.say(`拒绝 ${number}`)
    await f.hears(`已拒绝第 ${number} 条。`)
    await f.hears('整理好了')
    const [file, ...more] = f.findFiles('notes.txt')
    expect(more).toEqual([])
    expect((await fs.promises.readFile(file, 'utf8')).trimEnd()).toBe('hello')
    if (windows) expect(f.requests[2]).toContain('hello')
    expect(f.requests).toHaveLength(windows ? 4 : 3)
    await vi.waitFor(() => expect(f.rig.remote.runningCount()).toBe(0))
  })

  it('stops the real tool from the phone, and nothing is written', async () => {
    const f = await start([{ patch: ['*** Add File: notes.txt', '+hello'] }])
    const { feishu } = f.rig
    feishu.say('整理一下会议记录')
    const card = await f.until(() => feishu.cards[0])
    feishu.say('停止')
    await f.hears('已停止。')
    expect(card.outcome).toContain('已作废')
    expect(f.findFiles('notes.txt')).toEqual([])
    expect(f.requests).toHaveLength(1)
  })
})
