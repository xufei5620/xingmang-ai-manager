import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  createFakeNativeChatAdapter, type FakeNativeChatAdapter, type FakeNativeChatAdapterConfig, type FakeTurnScript,
} from '../native-chat/fake-adapter.test-support'
import { connectHostedChats } from '../native-chat/internal/hosted-chats'
import { createChatDomain } from '../native-chat/service'
import { createNativeChatIndexStore } from '../native-chat/service-index'
import type { NativeChatRuntimeFactory } from '../native-chat/service-model'
import { createRig, pairFeishu, xiaoming, type Rig } from './remote-control.test-support'

// 从工具真的来要批准开始，走真的对话服务、真的内部入口，一直走到手机上的字。只有工具和飞书是假的。
type Approval = Omit<NonNullable<FakeTurnScript['requireApproval']>, 'approvalId' | 'summary'>

const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  for (const cleanUp of cleanups.splice(0).reverse()) await cleanUp()
})

async function start(ask: Approval | ((project: string) => Approval), config: FakeNativeChatAdapterConfig = {}) {
  const root = fs.realpathSync.native(await fs.promises.mkdtemp(path.join(os.tmpdir(), 'xingmang-remote-hosted-')))
  const project = path.join(root, 'workspace')
  await fs.promises.mkdir(path.join(project, 'web'), { recursive: true })
  await fs.promises.writeFile(path.join(project, 'old.txt'), 'old')
  const tools: FakeNativeChatAdapter[] = []
  const approval = typeof ask === 'function' ? ask(project) : ask
  const defaultScript: FakeTurnScript = { requireApproval: { approvalId: 'a1', summary: '工具自己写的一句', ...approval }, completionText: '做好了' }
  const createRuntime: NativeChatRuntimeFactory = ({ providerId, conversationId }) => {
    const adapter = createFakeNativeChatAdapter({ ...config, defaultScript, providerId: providerId === 'dsh' ? 'deepseek' : providerId })
    if (conversationId) tools.push(adapter)
    return { adapter, beginTurn: async () => undefined, endTurn: () => undefined, hasForwarded: () => true, getSensitiveValues: () => [] }
  }
  const [home, hidden] = ['home', 'hidden'].map((name) => createChatDomain({
    currentLease: () => xiaoming, createRuntime, store: createNativeChatIndexStore(path.join(root, name)), chooseFolder: async () => null,
    listAccountModels: async () => ['fake-model-standard'], defaultProjectPath: () => project,
  }))
  const chats = connectHostedChats({ currentLease: () => xiaoming, home, hidden })
  const rig: Rig = createRig(undefined, { chats: chats.port('remote') })
  cleanups.push(async () => {
    await rig.cleanUp()
    await chats.dispose()
    await home.dispose()
    await fs.promises.rm(root, { recursive: true, force: true })
  })
  await pairFeishu(rig)
  rig.feishu.say('整理一下')
  const { feishu } = rig
  /** 手机上看到的那一条：能同意的是卡片，只能拒绝的是一段字。 */
  const asked = await vi.waitFor(() => {
    const shown = feishu.cards[0]?.message.text ?? feishu.said().find((text) => text.includes('（第 1 条）'))
    if (!shown) throw new Error(feishu.said().join('\n'))
    return shown
  }, { timeout: 10_000 })
  async function hears(text: string): Promise<void> {
    await vi.waitFor(() => expect(feishu.said()).toContainEqual(expect.stringContaining(text)), { timeout: 10_000 })
  }
  return { root, project, home, rig, feishu, asked, hears, decisions: () => tools.flatMap((tool) => tool.getCalls().respondApproval.map(({ decision }) => decision)) }
}

const command = (text: string, more: Record<string, unknown> = {}) => ({ toolName: 'bash', arguments: { command: text, description: '看一眼', ...more } })
const patch = (...changes: ReadonlyArray<Record<string, unknown>>) => ({ toolName: 'fileChange', arguments: { changes } })

describe('from the tool to the phone', () => {
  it.each<[string, Approval, readonly string[]]>([
    ['a command, in full', command('git status'), ['请求运行命令', '命令原文：\ngit status']],
    ['a command nobody can make out', command('node build.js --all'), ['看不出这条命令会做什么', 'node build.js --all']],
    ['a new file', { toolName: 'write', arguments: { file_path: 'notes/new.txt', content: 'x' } }, ['新建 notes/new.txt']],
    ['a file that is replaced as a whole', { toolName: 'write', arguments: { file_path: 'old.txt', content: 'x' } }, ['覆盖已有的 old.txt']],
    ['a file that is changed in places', patch({ path: 'old.txt', kind: { type: 'update' }, diff: '@@\n-old\n+new' }, { path: 'b.txt', kind: { type: 'add' }, diff: 'b' }), ['修改 old.txt\n新建 b.txt']],
    ['a website', { toolName: 'webfetch', arguments: { url: 'https://example.com/a' } }, ['网站：example.com']],
  ])('lets the customer allow %s', async (_name, approval, lines) => {
    const { asked, feishu, hears, decisions, root } = await start(approval)
    for (const line of lines) expect(asked).toContain(line)
    expect(asked).not.toContain(root)
    expect(feishu.cards).toHaveLength(1)
    feishu.press(feishu.cards[0], 'accept')
    await hears('做好了')
    expect(decisions()).toEqual(['allow-once'])
    expect(feishu.cards[0].outcome).toBe('accepted')
  })

  it('says in which folder a command runs, and leaves one outside the project to be refused', async () => {
    const inside = await start((project) => command('npm test', { cwd: path.join(project, 'web') }))
    expect(inside.asked).toContain('在这个文件夹里运行：web\n')
    expect(inside.feishu.cards).toHaveLength(1)
    const outside = await start((project) => command('npm test', { cwd: path.dirname(project) }))
    expect(outside.asked).toContain('命令会用到项目文件夹以外的位置，只能拒绝。')
    for (const { asked, root } of [inside, outside]) expect(asked).not.toContain(root)
  })

  // 第三项是在电脑上能不能同意：真的入口说不完整的，电脑上也只能拒绝，不能叫客户白跑一趟。
  it.each<[string, Approval, 'computer' | 'nowhere', readonly string[]]>([
    ['administrator rights asked for by the command', command('sudo npm test'), 'computer', ['需要管理员权限，不能在手机上同意']],
    ['a step outside the sandbox', command('npm test', { dangerouslyDisableSandbox: true }), 'nowhere', ['需要管理员权限，只能拒绝']],
    ['a wider sandbox', command('npm test', { sandbox_permissions: 'danger-full-access' }), 'nowhere', ['需要管理员权限，只能拒绝']],
    ['a deletion', patch({ path: 'old.txt', kind: { type: 'delete' }, diff: 'old' }), 'nowhere', ['请求删除文件', '删除 old.txt', '会永久删除，不能恢复，只能拒绝']],
    ['a move', patch({ path: 'old.txt', kind: { type: 'update', move_path: 'done/new.txt' }, diff: '' }), 'nowhere', ['移动 old.txt，新的名字是 new.txt', '会删除或移动文件，只能拒绝']],
    ['a change together with a deletion', patch({ path: 'old.txt', kind: { type: 'delete' }, diff: 'old' }, { path: 'b.txt', kind: { type: 'add' }, diff: 'b' }), 'nowhere', ['删除 old.txt\n新建 b.txt']],
    ['a command that may delete', command('rm old.txt'), 'nowhere', ['不能确定会删除哪些文件，只能拒绝']],
    ['a write outside the project', { toolName: 'write', arguments: { file_path: '../outside.txt', content: 'x' } }, 'nowhere', ['内容不完整，只能拒绝']],
    ['a connector', { toolName: 'send', server: 'mail', arguments: { to: 'someone' } }, 'nowhere', ['内容不完整，只能拒绝']],
    ['a search on the web', { toolName: 'WebSearch', arguments: { query: '明天的天气' } }, 'computer', ['在网上搜索“明天的天气”', '需要您在电脑前确认']],
  ])('lets the customer only refuse %s', async (_name, approval, place, lines) => {
    const { asked, feishu, hears, decisions, root } = await start(approval)
    for (const line of lines) expect(asked).toContain(line)
    expect(asked.includes('请到电脑上处理')).toBe(place === 'computer')
    expect(asked).not.toContain('回复「同意 1」')
    expect(asked).not.toContain(root)
    expect(feishu.cards).toHaveLength(0)
    feishu.say('同意 1')
    await hears(place === 'computer' ? '第 1 条不能在手机上同意，请到电脑上处理' : '第 1 条只能拒绝，请回复「拒绝 1」。')
    expect(decisions()).toEqual([])
    feishu.say('拒绝 1')
    await hears('已拒绝第 1 条。')
    expect(decisions()).toEqual(['deny'])
  })

  it('takes no consent once the file is no longer the one that was shown', async () => {
    const { feishu, hears, decisions, project } = await start({ toolName: 'write', arguments: { file_path: 'old.txt', content: 'x' } })
    await fs.promises.writeFile(path.join(project, 'old.txt'), 'something else by now')
    feishu.press(feishu.cards[0], 'accept')
    await hears('没有生效：要改的内容刚刚有变化，第 1 条只能拒绝')
    feishu.say('同意 1')
    await hears('第 1 条只能拒绝，请回复「拒绝 1」。')
    expect(decisions()).toEqual([])
    feishu.say('拒绝 1')
    await hears('已拒绝第 1 条。')
    expect(decisions()).toEqual(['deny'])
  })

  it('does not claim that the computer dealt with an answer the tool never confirmed', async () => {
    const { feishu, hears } = await start(command('git status'), { respondApprovalError: new Error('gone') })
    feishu.press(feishu.cards[0], 'accept')
    await hears('不确定第 1 条有没有生效，请到电脑上查看。')
    expect(feishu.said().join('\n')).not.toMatch(/已在电脑上处理|已同意/)
    expect(feishu.cards[0].outcome).toContain('已作废')
  })

  it('closes the card when somebody answers on the computer first', async () => {
    const { feishu, home } = await start(command('git status'))
    const list = await home.listConversations()
    const conversationId = list.ok ? list.data.items[0].conversationId : ''
    const open = await home.getConversation({ conversationId })
    const request = open.ok ? open.data.pendingRequest : null
    if (request?.kind !== 'permission') throw new Error('电脑上看不到这一条')
    expect(await home.respondInteractiveRequest({ kind: 'permission', conversationId, requestId: request.requestId, sessionRevision: xiaoming.sessionRevision, decision: 'deny' })).toMatchObject({ ok: true })
    await vi.waitFor(() => expect(feishu.cards[0].outcome).toBe('第 1 条已在电脑上处理。'))
  })

  it.each<[string, FakeNativeChatAdapterConfig, string]>([
    ['the tool is gone', {}, '已停止。'],
    ['the tool cannot be closed', { closeReturnsFalse: true, forceTerminateError: new Error('stuck') }, '已要求停止，但没有确认停下。'],
  ])('tells the phone what the receipt of a stop says: %s', async (_name, config, text) => {
    const { feishu, hears, rig, home } = await start(command('git status'), config)
    expect(rig.remote.runningCount()).toBe(1)
    expect(home.getActiveTurns()).toMatchObject([{ origin: 'remote' }])
    feishu.say('停止')
    await hears(text)
    expect(feishu.cards[0].outcome).toContain('已作废')
    await vi.waitFor(() => expect(rig.remote.runningCount()).toBe(0))
    expect(home.getActiveTurnCount()).toBe(0)
  })
})
