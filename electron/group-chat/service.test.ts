import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createFakeNativeChatAdapter, type FakeNativeChatAdapter, type FakeTurnScript } from '../native-chat/fake-adapter.test-support'
import { createFakeHostedChatPort } from '../native-chat/internal/fake.test-support'
import { connectHostedChats } from '../native-chat/internal/hosted-chats'
import { createChatDomain } from '../native-chat/service'
import { commandReasons } from '../native-chat/service-interactive-commands'
import { createNativeChatIndexStore } from '../native-chat/service-index'
import { failure } from '../native-chat/service-scope'
import { until } from '../until.test-support'
import { FakeFolders, FakeGroupChatPort } from './fake-port.test-support'
import { createHostedGroupChatPort } from './hosted-port'
import { resolvePageFile } from './page-picture'
import { createGroupChatService, listPreviewPages, memberRequestId, type GroupChatService, type GroupChatServiceOptions } from './service'
import { GroupChatStore, type StoredGroup } from './store'
import { GroupChatError, type GroupChatLease, type GroupChatResult, type GroupChatView } from './types'

vi.mock('electron', () => ({ BrowserWindow: class {}, session: {} }))

let root: string
let port: FakeGroupChatPort
let folders: FakeFolders
let lease: GroupChatLease | null
let service: GroupChatService
let requestCount: number

function createService(options: Partial<GroupChatServiceOptions> = {}): GroupChatService {
  return createGroupChatService({
    root: path.join(root, 'data'),
    port,
    folders,
    pictures: { draw: async () => ({ bytes: Buffer.from('picture'), mimeType: 'image/webp', width: 1120, height: 900 }), dispose: () => undefined },
    currentLease: () => lease,
    freeBytes: async () => 100 * 1024 ** 3,
    stopTimeoutMs: 60,
    ...options,
  })
}

beforeEach(() => {
  // The Windows runner's temp folder is an 8.3 alias, which the real chat service refuses as a project path.
  root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'group-chat-')))
  port = new FakeGroupChatPort()
  folders = new FakeFolders(path.join(root, 'projects'))
  lease = { siteId: 'xm', userId: 7, sessionRevision: 1 }
  requestCount = 0
  service = createService()
})

afterEach(async () => {
  await service.prepareToQuit()
  service.dispose()
  fs.rmSync(root, { recursive: true, force: true })
})

function data<TData>(result: GroupChatResult<TData>): TData {
  if (!result.ok) throw new Error(`${result.error.code} ${result.error.customerMessage}`)
  return result.data
}

/** 照页面上写着的那一条点「重试」「改回写入前」；没有提示时就是撤销。 */
async function undoAsShown(groupId: string, earlier = false): ReturnType<GroupChatService['undoAdoption']> {
  const { unrestoredNoticeId, unrestoredReason, earlierFolder } = await view(groupId)
  const [noticeId, reason] = earlier ? [earlierFolder?.noticeId, earlierFolder?.reason] : [unrestoredNoticeId, unrestoredReason]
  if (!earlier && !noticeId) {
    const preview = await service.previewUndo({ groupId })
    if (!preview.ok) return preview
    return service.undoAdoption({ groupId, previewId: preview.data.previewId })
  }
  return service.undoAdoption({ groupId, ...(earlier ? { earlierFolder: true } : {}), ...(noticeId && reason ? { notice: { noticeId, reason } } : {}) })
}

function nextRequest(): string {
  return `request-${requestCount += 1}`
}

function startInput(extra: Record<string, unknown> = {}) {
  return { clientRequestId: nextRequest(), text: '为花店制作官网', providerIds: ['dsh', 'codex', 'claude'], folder: { kind: 'new' }, ...extra }
}

async function view(groupId: string): Promise<GroupChatView> {
  const group = data(await service.getSnapshot()).groups.find((candidate) => candidate.groupId === groupId)
  if (!group) throw new Error('group missing')
  return group
}

function states(group: GroupChatView): Record<string, string> {
  return Object.fromEntries(group.members.map((member) => [member.providerId, member.state]))
}

async function untilStates(groupId: string, expected: Record<string, string>): Promise<GroupChatView> {
  return until(async () => {
    const group = await view(groupId)
    expect(states(group)).toMatchObject(expected)
    return group
  })
}

/** 开一个群聊，等几家都发出去。 */
async function startRunning(extra: Record<string, unknown> = {}): Promise<GroupChatView> {
  const input = startInput(extra)
  const group = data(await service.start(input))
  const count = (input.providerIds as string[]).length
  await until(() => expect(port.sends).toHaveLength(count))
  return untilStates(group.groupId, Object.fromEntries((input.providerIds as string[]).map((id) => [id, 'running'])))
}

/** 突然退出再打开。前一个还在写盘，等显示的状态都落了盘再换，两个服务才不会同时写。 */
async function reopen(groupId: string, delivered = true): Promise<void> {
  const shown = states(await view(groupId))
  const groupRoot = path.join(root, 'data', 'xm-7', groupId)
  await until(() => {
    const { members } = JSON.parse(fs.readFileSync(path.join(groupRoot, 'group.json'), 'utf8')) as Pick<StoredGroup, 'members'>
    // 工具收到以后还会再记一次。
    if (delivered) expect(members.some((member) => member.sendUnsettled)).toBe(false)
    expect(Object.fromEntries(members.map((member) => [member.providerId, member.state]))).toEqual(shown)
    expect(fs.readdirSync(groupRoot).filter((name) => name.includes('.tmp'))).toEqual([])
  })
  service = createService()
}

async function adoptVersion(groupId: string, providerId: string, version = 1, extra: Record<string, unknown> = {}) {
  const preview = data(await service.previewAdoption({ groupId, providerId, version }))
  return service.adopt({ previewId: preview.previewId, ...extra })
}

describe('sending to several AIs at once', () => {
  it('gives each AI its own copy and sends exactly one turn each', async () => {
    const project = folders.add('shop', { 'index.html': 'old', 'node_modules/x/index.js': 'x', '.env': 'KEY=1' })
    const group = await startRunning({ folder: { kind: 'project', folderId: 'shop' }, attachments: [{ attachmentId: 'photo-1', name: '花.jpg', kind: 'image', sizeBytes: 9 }] })
    expect(port.sends.map((send) => send.text)).toEqual(Array(3).fill('为花店制作官网'))
    const copies = ['dsh', 'codex', 'claude'].map((id) => port.workFolder(id))
    expect(new Set(copies).size).toBe(3)
    for (const copy of copies) {
      expect(copy.startsWith(project)).toBe(false)
      expect(fs.readdirSync(copy)).toEqual(['index.html'])
    }
    expect(group.omitted).toEqual(['dependencies'])
    expect(group.secretFilesIncluded).toBe(false)
    expect(group.attachments).toEqual([{ name: '花.jpg', kind: 'image' }])
    port.finish('dsh', { 'index.html': 'deepseek' })
    port.finish('codex', { 'index.html': 'codex', 'site.css': 'c' })
    port.finish('claude', {}, '只回了话')
    const done = await untilStates(group.groupId, { dsh: 'ready', codex: 'ready', claude: 'ready' })
    expect(done.members.map((member) => member.versions.map(({ number, added, modified }) => [number, added, modified])))
      .toEqual([[[1, 0, 1]], [[1, 1, 1]], []])
    expect(fs.readFileSync(path.join(project, 'index.html'), 'utf8')).toBe('old')
  })

  it('does not let one failure affect the others, and never sends again by itself', async () => {
    const { groupId } = await startRunning()
    port.emit(port.last('dsh'), { type: 'failed', hasProgress: false, failure: { code: 'NETWORK_ERROR', customerMessage: '模型服务繁忙，请稍后重试', retryable: true } })
    port.finish('codex', { 'index.html': 'x' })
    port.finish('claude', { 'index.html': 'y' })
    const group = await untilStates(groupId, { dsh: 'failed', codex: 'ready', claude: 'ready' })
    expect(group.members[0].failure?.customerMessage).toBe('模型服务繁忙，请稍后重试')
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(port.sends).toHaveLength(3)
  })

  it.each(['open', 'send', 'reply'])('shows the model hint without retrying when the model is unavailable during %s', async (stage) => {
    const chats = createFakeHostedChatPort({ origin: 'group', lease })
    const open = vi.spyOn(chats.port, 'open')
    const send = vi.spyOn(chats.port, 'send')
    const unavailable = failure('MODEL_TEMPORARILY_UNAVAILABLE', '上游返回的原文')
    if (stage === 'open') open.mockResolvedValue({ ok: false, error: failure('MODEL_UNAVAILABLE') })
    if (stage === 'send') send.mockResolvedValue({ outcome: 'not-sent', error: unavailable })
    const hosted = createHostedGroupChatPort({ port: chats.port, readImage: vi.fn() })
    service.dispose()
    service = createService({ port: { ...hosted, listMembers: () => port.listMembers() } })
    const { groupId } = data(await service.start(startInput({ providerIds: ['codex'], folder: { kind: 'none' } })))
    if (stage === 'reply') {
      await until(() => expect(chats.turns).toHaveLength(1))
      chats.turns[0].text('已经写下的部分')
      chats.turns[0].fail(unavailable)
    }
    const [member] = (await untilStates(groupId, { codex: 'failed' })).members
    expect(member.failure?.customerMessage).toContain('这个模型暂时用不了，换一个模型试试')
    expect(member.failure?.customerMessage).not.toContain('上游返回的原文')
    expect(member.failure?.customerMessage.includes('扣费')).toBe(stage === 'reply')
    expect(member.hasProgress).toBe(stage === 'reply')
    expect(member.answer).toBe(stage === 'reply' ? '已经写下的部分' : null)
    expect(open).toHaveBeenCalledTimes(1)
    expect(send).toHaveBeenCalledTimes(stage === 'open' ? 0 : 1)
    hosted.dispose()
  })

  it('counts a repeated click once and rejects a reused number with other content', async () => {
    const input = startInput()
    const [first, second] = await Promise.all([service.start(input), service.start(input)])
    expect(data(first).groupId).toBe(data(second).groupId)
    await until(() => expect(port.sends).toHaveLength(3))
    expect(await service.start({ ...input, text: '换一句' })).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } })
    expect(port.sends).toHaveLength(3)
  })

  it('refuses a new group for the same account while checking disk space, then accepts it', async () => {
    folders.add('shop', { a: 'x' })
    let release: () => void = () => undefined
    const freeBytes = vi.fn(async () => Number.MAX_SAFE_INTEGER).mockImplementationOnce(() => new Promise<number>((resolve) => {
      release = () => resolve(Number.MAX_SAFE_INTEGER)
    }))
    service.dispose()
    service = createService({ freeBytes })
    const input = startInput({ folder: { kind: 'project', folderId: 'shop' }, providerIds: ['codex'] })
    const first = service.start(input)
    await until(() => expect(freeBytes).toHaveBeenCalledTimes(1))
    const replay = service.start(input)
    const next = startInput({ text: '换一句', providerIds: ['claude'] })
    const [changed, repeated, edited] = await Promise.all([
      service.start({ ...input, text: '换一句' }),
      service.start({ ...input, clientRequestId: nextRequest() }),
      service.start(next),
    ]).finally(release)
    const group = data(await first)
    expect(data(await replay).groupId).toBe(group.groupId)
    expect(changed).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } })
    for (const result of [repeated, edited]) expect(result).toMatchObject({ ok: false, error: { code: 'MEMBER_BUSY' } })
    expect(data(await service.getSnapshot()).groups).toHaveLength(1)
    await until(() => expect(port.sends).toHaveLength(1))
    expect(data(await service.start(next)).groupId).not.toBe(group.groupId)
    await until(() => expect(port.sends).toHaveLength(2))
  })

  it('keeps group creation separate by account and releases the first after failure', async () => {
    const input = startInput({ providerIds: ['codex'] })
    const members = await port.listMembers()
    let release: () => void = () => undefined
    const listing = vi.spyOn(port, 'listMembers').mockImplementationOnce(() => new Promise((resolve) => {
      release = () => resolve(members)
    }))
    const first = service.start(input)
    await until(() => expect(listing).toHaveBeenCalledTimes(1))
    lease = { siteId: 'api', userId: 7, sessionRevision: 2 }
    const other = data(await service.start(input).finally(release))
    expect(await first).toMatchObject({ ok: false, error: { code: 'ACCOUNT_SWITCHED' } })
    await until(() => expect(port.sends).toHaveLength(1))
    expect(port.sends[0].lease).toEqual(lease)
    lease = { siteId: 'xm', userId: 7, sessionRevision: 3 }
    expect(data(await service.start(startInput({ providerIds: ['claude'] }))).groupId).not.toBe(other.groupId)
    await until(() => expect(port.sends).toHaveLength(2))
  })

  it('shares a failed group start with a replay arriving as the member check finishes', async () => {
    const input = startInput({ providerIds: ['codex'] })
    let finish: () => void = () => undefined
    const listing = vi.spyOn(port, 'listMembers').mockImplementationOnce(() => new Promise((resolve) => {
      finish = () => resolve([])
    }))
    const first = service.start(input)
    await until(() => expect(listing).toHaveBeenCalledTimes(1))
    finish()
    // 查完成员，第一句还没回到界面，恰好又送到一次。
    await Promise.resolve()
    const replay = service.start(input)
    for (const result of await Promise.all([first, replay])) expect(result).toMatchObject({ ok: false, error: { code: 'MEMBER_UNAVAILABLE' } })
    expect(listing).toHaveBeenCalledTimes(1)
    expect(data(await service.getSnapshot()).groups).toHaveLength(0)
    data(await service.start(input))
    await until(() => expect(port.sends).toHaveLength(1))
  })

  it('accepts a turn that finishes before the send call returns', async () => {
    port.outcome = async (send) => {
      port.emit(send, { type: 'completed', answer: '很快' })
      return { status: 'accepted', turnId: send.turnId }
    }
    const group = data(await service.start(startInput({ providerIds: ['codex'], folder: { kind: 'none' } })))
    const done = await untilStates(group.groupId, { codex: 'ready' })
    expect(done.members[0].answer).toBe('很快')
    expect(done.presentation).toBe('answers')
  })

  it('marks a send with no clear result and offers to continue instead of resending', async () => {
    port.outcome = () => { throw new Error('pipe closed') }
    const group = data(await service.start(startInput({ providerIds: ['codex'] })))
    const stuck = await untilStates(group.groupId, { codex: 'interrupted' })
    expect(stuck.members[0]).toMatchObject({ hasProgress: true, failure: { code: 'SEND_UNCONFIRMED' } })
    expect(stuck.members[0].failure?.customerMessage).toContain('可能已扣费')
    expect(port.sends).toHaveLength(1)
    expect(port.stops).toHaveLength(1)
  })

  it.each(['stopped', 'failed'] as const)('keeps the original question and image when an unconfirmed %s event beats the send result', async (type) => {
    const photo = { attachmentId: 'photo-1', name: '花.jpg', kind: 'image', sizeBytes: 9 }
    const { groupId } = await startRunning({ providerIds: ['codex'] })
    port.finish('codex', { a: '初稿' })
    await untilStates(groupId, { codex: 'ready' })
    port.outcome = (send) => {
      if (type === 'stopped') port.emit(send, { type, hasProgress: true, sendUnconfirmed: true })
      else port.emit(send, { type, hasProgress: true, sendUnconfirmed: true, failure: { code: 'NETWORK_ERROR', customerMessage: '网络中断', retryable: true } })
      return { status: 'unknown' }
    }
    data(await service.followUp({ groupId, clientRequestId: nextRequest(), text: '参考这张图', attachments: [photo], providerIds: ['codex'] }))
    await until(() => expect(service.runningCount()).toBe(0))
    const member = (await view(groupId)).members[0]
    expect(member.failure?.code).toBe('SEND_UNCONFIRMED')
    expect(member.failure?.customerMessage).toContain('重复')
    await reopen(groupId)
    expect(port.sends).toHaveLength(2)
    port.outcome = null
    data(await service.resume({ groupId, providerId: 'codex', clientRequestId: nextRequest() }))
    await until(() => expect(port.sends).toHaveLength(3))
    expect(port.last('codex').text).toMatch(/^参考这张图\n\n这段话可能已经发过一次。/)
    expect(port.last('codex').attachments).toEqual([photo])
  })

  it('does not treat waiting for a tool to exit as a receipt when a group restarts', async () => {
    port.confirmStops = false
    port.outcome = (send) => {
      port.emit(send, { type: 'activity', label: '等待退出', sendUnconfirmed: true })
      return { status: 'unknown' }
    }
    const { groupId } = data(await service.start(startInput({ providerIds: ['codex'] })))
    await until(async () => {
      const [member] = (await view(groupId)).members
      expect(member.stopUnconfirmed || member.activity === '等待退出').toBe(true)
    })
    await service.prepareToQuit()
    service.dispose()
    service = createService()
    const [member] = (await view(groupId)).members
    expect(member.failure?.code).toBe('SEND_UNCONFIRMED')
    expect(port.sends).toHaveLength(1)
  })

  it('trusts a matching acceptance that arrives after a provisional stop', async () => {
    port.outcome = (send) => {
      port.emit(send, { type: 'stopped', hasProgress: true, sendUnconfirmed: true })
      return { status: 'accepted', turnId: send.turnId }
    }
    const { groupId } = data(await service.start(startInput({ providerIds: ['codex'] })))
    const stopped = await untilStates(groupId, { codex: 'stopped' })
    expect(stopped.members[0].failure).toBeNull()
    port.outcome = null
    data(await service.resume({ groupId, providerId: 'codex', clientRequestId: nextRequest() }))
    await until(() => expect(port.sends).toHaveLength(2))
    expect(port.last('codex').text).toBe('继续')
  })

  it('only continues when the tool turned out to have the request while it was being stopped', async () => {
    port.outcome = () => { throw new Error('pipe closed') }
    let closeStop: (result: { closed: boolean }) => void = () => undefined
    const stop = vi.spyOn(port, 'stop').mockImplementation(() => new Promise((resolve) => { closeStop = resolve }))
    const { groupId } = data(await service.start(startInput({ providerIds: ['codex'] })))
    await until(() => expect(stop).toHaveBeenCalledTimes(1))
    port.emit(port.last('codex'), { type: 'text', delta: '正在做' })
    closeStop({ closed: true })
    expect((await untilStates(groupId, { codex: 'interrupted' })).members[0]).toMatchObject({ hasProgress: true, failure: null })
    port.outcome = null
    data(await service.resume({ groupId, providerId: 'codex', clientRequestId: nextRequest() }))
    await until(() => expect(port.sends).toHaveLength(2))
    expect(port.last('codex').text).toBe('继续')
  })

  it('keeps counting an unclear send as working until the tool has really stopped', async () => {
    port.outcome = () => ({ status: 'unknown' })
    port.confirmStops = false
    const { groupId } = data(await service.start(startInput({ providerIds: ['codex'] })))
    await until(async () => expect((await view(groupId)).members[0].stopUnconfirmed).toBe(true))
    expect(service.runningCount()).toBe(1)
    expect(await service.resume({ groupId, providerId: 'codex', clientRequestId: nextRequest() })).toMatchObject({ ok: false, error: { code: 'MEMBER_BUSY' } })
    expect(await service.deleteGroup({ groupId })).toMatchObject({ ok: false, error: { code: 'MEMBER_BUSY' } })
    port.confirmStops = true
    expect(data(await service.stop({ groupId })).stopped).toEqual(['codex'])
    expect(port.stops).toHaveLength(2)
    expect(service.runningCount()).toBe(0)
  })

  it('keeps what an unclear send turns out to have made', async () => {
    port.outcome = () => ({ status: 'unknown' })
    port.confirmStops = false
    const { groupId } = data(await service.start(startInput({ providerIds: ['codex'] })))
    await until(async () => expect((await view(groupId)).members[0].stopUnconfirmed).toBe(true))
    port.finish('codex', { a: '1' })
    expect((await untilStates(groupId, { codex: 'ready' })).members[0].versions).toHaveLength(1)
  })

  it('does not take late messages of an earlier turn for the new one', async () => {
    port.outcome = () => ({ status: 'unknown' })
    const { groupId } = data(await service.start(startInput({ providerIds: ['codex'], folder: { kind: 'none' } })))
    await untilStates(groupId, { codex: 'interrupted' })
    const late = port.last('codex')
    port.outcome = async (send) => {
      port.emit(late, { type: 'text', delta: '旧的' })
      port.emit(late, { type: 'completed', answer: '旧的' })
      return { status: 'accepted', turnId: send.turnId }
    }
    data(await service.resume({ groupId, providerId: 'codex', clientRequestId: nextRequest() }))
    await until(() => expect(port.sends).toHaveLength(2))
    port.finish('codex', {}, '新的')
    expect((await untilStates(groupId, { codex: 'ready' })).members[0].answer).toBe('新的')
  })

  it('repeats the words when continuing a send that may never have arrived', async () => {
    port.outcome = () => ({ status: 'unknown' })
    const photo = { attachmentId: 'photo-1', name: '花.jpg', kind: 'image', sizeBytes: 9 }
    const { groupId } = data(await service.start(startInput({ providerIds: ['codex'], attachments: [photo] })))
    for (const count of [2, 3]) {
      await untilStates(groupId, { codex: 'interrupted' })
      data(await service.resume({ groupId, providerId: 'codex', clientRequestId: nextRequest() }))
      await until(() => expect(port.sends).toHaveLength(count))
      expect(port.last('codex').text).toMatch(/^为花店制作官网\n\n这段话可能已经发过一次。[^\n]*$/)
      expect(port.last('codex').attachments).toEqual([photo])
    }
  })

  it('leaves a newer turn alone when the answer to an automatic stop comes late', async () => {
    port.outcome = () => ({ status: 'unknown' })
    port.confirmStops = false
    let release: () => void = () => undefined
    port.beforeStopReturns = () => new Promise((resolve) => { release = resolve })
    const { groupId } = data(await service.start(startInput({ providerIds: ['codex'] })))
    await until(() => expect(port.stops).toHaveLength(1))
    port.beforeStopReturns = null
    port.confirmStops = true
    data(await service.stop({ groupId }))
    port.outcome = null
    data(await service.resume({ groupId, providerId: 'codex', clientRequestId: nextRequest() }))
    await until(() => expect(port.sends).toHaveLength(2))
    release()
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(service.runningCount()).toBe(1)
    port.finish('codex', { a: '1' })
    await untilStates(groupId, { codex: 'ready' })
  })

  it('does not take a late result of a stopped turn for the one after it', async () => {
    const { groupId } = await startRunning({ providerIds: ['codex'], folder: { kind: 'none' } })
    const stopped = port.last('codex')
    // 工具说停了，却没另外报一声这一轮结束。
    port.stop = async () => ({ closed: true })
    expect(data(await service.stop({ groupId })).stopped).toEqual(['codex'])
    port.outcome = async (send) => {
      port.emit(stopped, { type: 'completed', answer: '旧的' })
      port.emit(send, { type: 'text', delta: '新的' })
      return { status: 'unknown' }
    }
    data(await service.resume({ groupId, providerId: 'codex', clientRequestId: nextRequest() }))
    await until(() => expect(port.sends).toHaveLength(2))
    port.finish('codex', {}, '新的')
    expect((await untilStates(groupId, { codex: 'ready' })).members[0].answer).toBe('新的')
  })

  it('stops again when the tool accepts a message after it was stopped', async () => {
    let accept: () => void = () => undefined
    port.outcome = (send) => new Promise((resolve) => { accept = () => resolve({ status: 'accepted', turnId: send.turnId }) })
    const { groupId } = data(await service.start(startInput({ providerIds: ['codex'] })))
    await until(() => expect(port.sends).toHaveLength(1))
    data(await service.stop({ groupId }))
    accept()
    await until(() => expect(port.stops).toHaveLength(2))
  })

  it('does not bring back a request that was settled before the send returned', async () => {
    port.outcome = async (send) => {
      port.emit(send, { type: 'request-opened', request: { kind: 'question', requestId: 'q', conversationId: send.conversationId }, writeTargets: null })
      port.emit(send, { type: 'request-resolved', requestId: 'q' })
      return { status: 'accepted', turnId: send.turnId }
    }
    const { groupId } = data(await service.start(startInput({ providerIds: ['codex'] })))
    expect((await untilStates(groupId, { codex: 'running' })).members[0].pendingRequest).toBeNull()
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect((await view(groupId)).members[0]).toMatchObject({ state: 'running', pendingRequest: null })
  })

  it('copies again when continued while a cancelled copy is still finishing', async () => {
    folders.add('shop', { a: 'x' })
    const copy = fs.promises.copyFile
    let release: () => void = () => undefined
    let copies = 0
    const slow = vi.spyOn(fs.promises, 'copyFile').mockImplementation(async (from, to, mode) => {
      copies += 1
      if (copies === 1) await new Promise<void>((resolve) => { release = resolve })
      return copy(from, to, mode)
    })
    try {
      const { groupId } = data(await service.start(startInput({ folder: { kind: 'project', folderId: 'shop' }, providerIds: ['codex'] })))
      await until(() => expect(copies).toBe(1))
      data(await service.stop({ groupId }))
      data(await service.resume({ groupId, providerId: 'codex', clientRequestId: nextRequest() }))
      release()
      await untilStates(groupId, { codex: 'running' })
      await until(() => expect(port.sends).toHaveLength(1))
    } finally {
      slow.mockRestore()
    }
  })

  it('gives a follow-up the first words and files when they never arrived', async () => {
    port.outcome = () => ({ status: 'rejected', failure: { code: 'INSUFFICIENT_BALANCE', customerMessage: '余额不足', retryable: true } })
    const photo = { attachmentId: 'photo-1', name: '花.jpg', kind: 'image', sizeBytes: 9 }
    const { groupId } = data(await service.start(startInput({ providerIds: ['codex'], attachments: [photo] })))
    await untilStates(groupId, { codex: 'failed' })
    port.outcome = null
    data(await service.followUp({ groupId, clientRequestId: nextRequest(), text: '改成蓝色', providerIds: ['codex'] }))
    await until(() => expect(port.sends).toHaveLength(2))
    expect(port.last('codex').text).toBe('为花店制作官网\n\n补充要求：\n改成蓝色')
    expect(port.last('codex').attachments).toEqual([photo])
  })

  it('never sends under another login, even before it is told about the change', async () => {
    const other: GroupChatLease = { siteId: 'xm', userId: 8, sessionRevision: 2 }
    port.beforeOpen = async () => { lease = other }
    data(await service.start(startInput({ providerIds: ['codex'] })))
    await until(() => expect(port.folders.size).toBe(1))
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(port.sends).toEqual([])
  })

  it('stops quietly when sign-in expires while the conversations are opening', async () => {
    const log = vi.fn()
    service.dispose()
    service = createService({ log })
    let release!: () => void
    const pending = new Promise<void>((resolve) => { release = resolve })
    const opening = vi.fn(async () => {
      await pending
      throw new GroupChatError('UNAUTHENTICATED')
    })
    port.beforeOpen = opening
    const { groupId } = data(await service.start(startInput()))
    await until(() => expect(opening).toHaveBeenCalledTimes(3))
    lease = null
    const stopped = service.handleAccountChange()
    release()
    await stopped
    expect(service.runningCount()).toBe(0)
    expect(port.sends).toEqual([])
    expect(log).not.toHaveBeenCalled()
    lease = { siteId: 'xm', userId: 7, sessionRevision: 2 }
    expect(states(await view(groupId))).toEqual({ dsh: 'stopped', codex: 'stopped', claude: 'stopped' })
  })

  it.each(['group notified first', 'send rejected first', 'chat reset first', 'login renewed first'])('keeps an unsent request when sign-in expires mid-picture: %s', async (order) => {
    const renewed = { ...lease!, sessionRevision: 2 }
    const chats = createFakeHostedChatPort({ origin: 'group', lease })
    const send = vi.spyOn(chats.port, 'send')
    const attachments = [1, 2, 3].map((n) => ({ attachmentId: `photo-${n}`, kind: 'image', name: `图片 ${n}`, sizeBytes: 1 }))
    let finish!: () => void
    const pending = new Promise<void>((resolve) => { finish = resolve })
    const readImage = vi.fn(async (_lease: GroupChatLease, id: string) => {
      if (id === 'photo-2') await pending
      return { bytes: new Uint8Array([Number(id.at(-1))]) }
    })
    const hosted = createHostedGroupChatPort({ port: chats.port, readImage })
    service.dispose()
    // 托管对话的假服务只给名字，借群聊的名单补上是否可用；读图和发送走真的转接。
    service = createService({ port: { ...hosted, listMembers: () => port.listMembers() } })
    const input = startInput({ providerIds: ['codex'], attachments })
    const { groupId } = data(await service.start(input))
    await until(() => expect(readImage).toHaveBeenCalledTimes(2))
    lease = order === 'login renewed first' ? renewed : null
    chats.changeLease(lease)
    if (order === 'group notified first') await service.handleAccountChange()
    if (order === 'chat reset first') chats.accountSwitched(null)
    finish()
    await until(() => expect(service.runningCount()).toBe(0))
    if (order !== 'group notified first') await service.handleAccountChange()
    expect(send).toHaveBeenCalledTimes(order === 'send rejected first' || order === 'login renewed first' ? 1 : 0)
    expect(chats.turns).toEqual([])
    lease = renewed
    chats.accountSwitched(lease)
    await service.handleAccountChange()
    service.announceMissed()
    const group = await view(groupId)
    expect(group.members[0]).toMatchObject({ state: 'stopped', failure: null, hasProgress: false })
    expect(group.requestText).toBe(input.text)
    expect(group.attachments).toEqual(attachments.map(({ name, kind }) => ({ name, kind })))
    expect(chats.turns).toEqual([])
    data(await service.resume({ groupId, providerId: 'codex', clientRequestId: nextRequest() }))
    await until(() => expect(chats.turns).toHaveLength(1))
    expect(chats.turns[0].input).toMatchObject({ lease, text: input.text, images: [1, 2, 3].map((n) => ({ bytes: new Uint8Array([n]) })) })
    data(await service.stop({ groupId }))
    hosted.dispose()
  })

  it.each(['UNAUTHENTICATED', 'ACCOUNT_SWITCHED', 'NETWORK_ERROR'])('keeps a genuine %s rejection visible', async (code) => {
    const failure = { code, customerMessage: '请稍后重试', retryable: true }
    port.outcome = () => {
      if (code === 'NETWORK_ERROR') lease = null
      return { status: 'rejected', failure }
    }
    const { groupId } = data(await service.start(startInput({ providerIds: ['codex'] })))
    await until(() => expect(service.runningCount()).toBe(0))
    lease ??= { siteId: 'xm', userId: 7, sessionRevision: 2 }
    expect((await view(groupId)).members[0]).toMatchObject({ state: 'failed', failure, hasProgress: false })
  })

  it.each(['creating', 'preparing', 'recording'])('never sends when the login changes while %s', async (moment) => {
    folders.add('shop', { a: 'x' })
    const rename = fs.promises.rename
    let writes = 0
    const change = () => { lease = { siteId: 'xm', userId: 7, sessionRevision: 2 } }
    const renaming = vi.spyOn(fs.promises, 'rename').mockImplementation(async (from, to) => {
      await rename(from, to)
      if (!String(to).endsWith('group.json')) return
      writes += 1
      if ((moment === 'creating' && writes === 1) || (moment === 'recording' && port.folders.size === 1)) change()
    })
    const copying = vi.spyOn(fs.promises, 'copyFile').mockImplementation(async (from, to, mode) => {
      if (moment === 'preparing') change()
      fs.copyFileSync(from, to, mode)
    })
    try {
      await service.start(startInput({ folder: { kind: 'project', folderId: 'shop' }, providerIds: ['codex'] }))
      await until(() => expect(lease?.sessionRevision).toBe(2))
      await until(() => expect(service.runningCount()).toBe(0))
      expect(port.sends).toEqual([])
    } finally {
      renaming.mockRestore()
      copying.mockRestore()
    }
  })

  it('refuses an AI that is not installed before creating anything', async () => {
    port.unavailable.add('claude')
    expect(await service.start(startInput())).toMatchObject({ ok: false, error: { code: 'MEMBER_UNAVAILABLE' } })
    expect(data(await service.getSnapshot()).groups).toEqual([])
  })

  it('rejects malformed input', async () => {
    for (const input of [null, {}, startInput({ text: ' ' }), startInput({ providerIds: [] }), startInput({ providerIds: ['../x'] }), startInput({ providerIds: ['codex', 'codex'] }), startInput({ folder: { kind: 'project', folderId: '../x' } })]) {
      expect(await service.start(input)).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } })
    }
    for (const groupId of ['../../x', 1, undefined]) expect(await service.deleteGroup({ groupId })).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } })
  })
})

describe('project folder checks', () => {
  it('stops before copying when space is short', async () => {
    folders.add('shop', { a: 'x' })
    await service.prepareToQuit()
    service = createService({ freeBytes: async () => 1024 })
    expect(await service.start(startInput({ folder: { kind: 'project', folderId: 'shop' } }))).toMatchObject({ ok: false, error: { code: 'INSUFFICIENT_SPACE' } })
    expect(port.sends).toEqual([])
  })

  it('reports size, secrets and what is left out, without any absolute path', async () => {
    const project = folders.add('shop', { 'index.html': 'abc', '.env': 'K=1', '.git/config': 'x' })
    const inspection = data(await service.inspectFolder({ folderId: 'shop' }))
    expect(inspection).toMatchObject({ fileCount: 2, totalBytes: 6, tooLarge: false, secretFiles: ['.env'], omitted: ['version-control'] })
    expect(JSON.stringify(inspection)).not.toContain(project)
  })

  it('does not carry files reached through a link', async () => {
    const project = folders.add('shop', { a: 'x' })
    const outside = path.join(root, 'outside')
    fs.mkdirSync(outside)
    fs.writeFileSync(path.join(outside, 'private.txt'), 'p')
    fs.symlinkSync(outside, path.join(project, 'door'), 'junction')
    const group = await startRunning({ folder: { kind: 'project', folderId: 'shop' }, providerIds: ['codex'] })
    expect(group.omitted).toEqual(['links'])
    expect(fs.readdirSync(port.workFolder('codex'))).toEqual(['a'])
  })

  it('includes secret-looking files only when the customer said so', async () => {
    folders.add('shop', { '.env': 'K=1' })
    const group = await startRunning({ folder: { kind: 'project', folderId: 'shop' }, providerIds: ['codex'], includeSecretFiles: true })
    expect(fs.readdirSync(port.workFolder('codex'))).toEqual(['.env'])
    expect(group.secretFilesIncluded).toBe(true)
  })

  it('starts over after quitting halfway through copying', async () => {
    folders.add('shop', { a: 'whole' })
    const opening = vi.fn(() => new Promise<void>(() => undefined))
    port.beforeOpen = opening
    const group = data(await service.start(startInput({ folder: { kind: 'project', folderId: 'shop' }, providerIds: ['codex'] })))
    const groupRoot = path.join(root, 'data', 'xm-7', group.groupId)
    // 副本出现时旧任务可能还没走到 beforeOpen。等它真的停住再松开新服务的入口。
    await until(() => expect(opening).toHaveBeenCalledWith('codex'))
    await until(() => expect(fs.existsSync(path.join(groupRoot, 'work', 'codex', 'a'))).toBe(true))
    // 退出那一刻：base 只有半份，清单还没写。
    fs.rmSync(path.join(groupRoot, 'base.json'))
    fs.writeFileSync(path.join(groupRoot, 'base', 'a'), 'ha')
    port.beforeOpen = null
    service = createService()
    const reopened = await untilStates(group.groupId, { codex: 'interrupted' })
    expect(reopened.members[0].hasProgress).toBe(false)
    expect(port.sends).toEqual([])
    data(await service.resume({ groupId: group.groupId, providerId: 'codex', clientRequestId: nextRequest() }))
    await until(() => expect(port.sends).toHaveLength(1))
    expect(port.last('codex').text).toBe('为花店制作官网')
    expect(fs.readFileSync(path.join(port.workFolder('codex'), 'a'), 'utf8')).toBe('whole')
  })
})

describe('stopping', () => {
  it('offers to stop only the unfinished peers of the adopted version and keeps their work', async () => {
    const { groupId } = await startRunning()
    const codex = port.last('codex')
    port.emit(codex, { type: 'text', delta: '写到一半' })
    port.emit(codex, { type: 'request-opened', request: { kind: 'permission', conversationId: codex.conversationId, requestId: 'first' }, writeTargets: null })
    const file = path.join(port.workFolder('codex'), 'draft.txt')
    fs.writeFileSync(file, '草稿')
    port.finish('claude', { 'index.html': '花店' })
    await untilStates(groupId, { claude: 'ready', codex: 'awaiting' })
    const adopted = data(await adoptVersion(groupId, 'claude'))
    const afterAdoption = adopted.adoption?.stopOthersId
    expect(afterAdoption).toBeTruthy()
    expect(port.stops).toEqual([])
    expect(states(adopted)).toEqual({ dsh: 'running', codex: 'awaiting', claude: 'ready' })
    const stopped = data(await service.stop({ groupId, afterAdoption }))
    expect(stopped.stopped).toEqual(['dsh', 'codex'])
    expect(stopped.group.members[1]).toMatchObject({ answer: '写到一半', state: 'stopped', pendingRequest: null })
    expect(fs.readFileSync(file, 'utf8')).toBe('草稿')
    expect(stopped.group.adoption).toEqual({ providerId: 'claude', version: 1 })
    expect(port.stops).not.toContain(port.last('claude').conversationId)
    data(await service.resume({ groupId, providerId: 'codex', clientRequestId: nextRequest() }))
    await untilStates(groupId, { codex: 'running' })
    expect(data(await service.stop({ groupId, afterAdoption })).stopped).toEqual([])
    expect(port.stops).toHaveLength(2)
  })

  it('never stops a different round or a new turn from an old adoption notice', async () => {
    const { groupId } = await startRunning()
    port.finish('claude', { 'index.html': '一' })
    port.finish('dsh', { 'index.html': '二' })
    await untilStates(groupId, { claude: 'ready', dsh: 'ready' })
    data(await service.followUp({ groupId, clientRequestId: nextRequest(), providerIds: ['dsh'], text: '写下一版' }))
    await untilStates(groupId, { dsh: 'running' })
    const afterAdoption = data(await adoptVersion(groupId, 'claude')).adoption?.stopOthersId
    expect(afterAdoption).toBeTruthy()
    port.finish('codex', { 'index.html': '三' })
    await untilStates(groupId, { codex: 'ready' })
    data(await service.followUp({ groupId, clientRequestId: nextRequest(), providerIds: ['codex', 'claude'], text: '接着写' }))
    await untilStates(groupId, { dsh: 'running', codex: 'running', claude: 'running' })
    expect(data(await service.stop({ groupId, afterAdoption })).stopped).toEqual([])
    expect(port.stops).toEqual([])
  })

  it('stops one and leaves the others running', async () => {
    const { groupId } = await startRunning()
    const result = data(await service.stop({ groupId, providerId: 'codex' }))
    expect(result).toMatchObject({ stopped: ['codex'], unconfirmed: [] })
    expect(states(result.group)).toEqual({ dsh: 'running', codex: 'stopped', claude: 'running' })
    expect(service.runningCount()).toBe(2)
  })

  it('stops all, and says which one did not confirm', async () => {
    const { groupId } = await startRunning()
    port.confirmStops = false
    const stopping = service.stop({ groupId })
    await until(() => expect(port.stops).toHaveLength(3))
    port.emit(port.last('dsh'), { type: 'stopped', hasProgress: true })
    port.emit(port.last('claude'), { type: 'stopped', hasProgress: false })
    const result = data(await stopping)
    expect(result).toMatchObject({ stopped: ['dsh', 'claude'], unconfirmed: ['codex'] })
    expect(result.group.members[1]).toMatchObject({ state: 'stopping', stopUnconfirmed: true })
    port.emit(port.last('codex'), { type: 'stopped', hasProgress: true })
    expect((await view(groupId)).members[1]).toMatchObject({ state: 'stopped', stopUnconfirmed: false })
  })

  it('costs nothing when cancelled while files are being prepared', async () => {
    folders.add('shop', { a: 'x' })
    let release: () => void = () => undefined
    port.beforeOpen = () => new Promise((resolve) => { release = resolve })
    const group = data(await service.start(startInput({ folder: { kind: 'project', folderId: 'shop' }, providerIds: ['codex'] })))
    await until(async () => expect((await view(group.groupId)).members[0].preparePercent).toBe(100))
    const cancelling = service.cancelStart({ groupId: group.groupId })
    release()
    expect(data(await cancelling)).toEqual({ removed: true })
    expect(port.sends).toEqual([])
    expect(fs.existsSync(path.join(root, 'data', 'xm-7', group.groupId))).toBe(false)
  })

  it('continues after progress and resends after none, only when asked', async () => {
    const { groupId } = await startRunning({ providerIds: ['dsh', 'codex'] })
    port.emit(port.last('dsh'), { type: 'stopped', hasProgress: true })
    port.emit(port.last('codex'), { type: 'stopped', hasProgress: false })
    data(await service.resume({ groupId, providerId: 'dsh', clientRequestId: nextRequest() }))
    data(await service.resume({ groupId, providerId: 'codex', clientRequestId: nextRequest() }))
    await until(() => expect(port.sends).toHaveLength(4))
    expect([port.last('dsh').text, port.last('codex').text]).toEqual(['继续', '为花店制作官网'])
  })

  it('stops what is running when the account changes and hides its groups', async () => {
    const { groupId } = await startRunning()
    const groups: string[] = []
    service.subscribe((event) => { if (event.type === 'group-updated') groups.push(event.group.groupId) })
    lease = { siteId: 'xm', userId: 8, sessionRevision: 2 }
    await service.handleAccountChange()
    expect(port.stops).toHaveLength(3)
    expect(groups).toEqual([])
    expect(data(await service.getSnapshot()).groups).toEqual([])
    expect(await service.stop({ groupId })).toMatchObject({ ok: false, error: { code: 'GROUP_NOT_FOUND' } })
  })
})

describe('approvals', () => {
  it.each(['delivery error', 'wrong receipt', 'unconfirmed receipt'] as const)('stops only the affected AI when the native queue closes without confirming a refusal: %s', async (failure) => {
    const tools = new Map<string, FakeNativeChatAdapter>()
    const currentLease = () => lease
    const chat = createChatDomain({
      currentLease, store: createNativeChatIndexStore(path.join(root, 'chats')),
      chooseFolder: async () => null, defaultProjectPath: () => path.join(root, 'workspace'),
      listAccountModels: async () => ['fake-model-standard'],
      createRuntime({ providerId, conversationId }) {
        const adapter = createFakeNativeChatAdapter({
          providerId: providerId === 'dsh' ? 'deepseek' : providerId,
          defaultScript: providerId === 'claude' ? {
            requireApproval: { approvalId: 'write', toolName: 'write', summary: '写文件', arguments: { file_path: '../outside.html', content: 'x' } },
          } : { completionText: '已完成' },
        })
        if (conversationId) tools.set(providerId, adapter)
        if (providerId === 'claude') {
          if (failure === 'delivery error') adapter.setRespondApprovalError(new Error('offline'))
          else if (failure === 'unconfirmed receipt') vi.spyOn(adapter, 'respondApproval').mockImplementation(async ({ approvalId, decision }) => ({ accepted: false, approvalId, decision }))
          else vi.spyOn(adapter, 'respondApproval').mockResolvedValue({ accepted: true, approvalId: 'other', decision: 'deny' })
        }
        return { adapter, beginTurn: async () => {}, endTurn: () => {}, hasForwarded: () => true, getSensitiveValues: () => [] }
      },
    })
    const chats = connectHostedChats({ currentLease, home: chat, hidden: chat })
    const native = chats.port('group')
    const receipts: boolean[] = []
    native.subscribe(event => {
      if (event.type === 'request-closed') receipts.push(event.confirmed === true)
    })
    const hosted = createHostedGroupChatPort({ port: native, readImage: vi.fn() })
    const stop = vi.spyOn(hosted, 'stop')
    const log = vi.fn()
    service.dispose()
    service = createService({ port: { ...hosted, listMembers: () => port.listMembers() }, log })
    try {
      const { groupId } = data(await service.start(startInput({ providerIds: ['claude', 'codex'] })))
      await until(() => expect(log).toHaveBeenCalledWith('respond', 'REQUEST_EXPIRED'))
      expect(receipts).toEqual([false])
      expect(stop).toHaveBeenCalledTimes(1)
      const group = await untilStates(groupId, { claude: 'stopped', codex: 'ready' })
      expect(group.members[0]).toMatchObject({
        pendingRequest: null, failure: { customerMessage: expect.stringContaining('未能确认') },
      })
      expect(tools.get('claude')?.getCalls().stopTurn).toHaveLength(1)
      expect(tools.get('codex')?.getCalls().stopTurn).toHaveLength(0)
      for (const adapter of tools.values()) expect(adapter.getCalls().sendMessage).toHaveLength(1)
    } finally {
      await service.prepareToQuit()
      hosted.dispose()
      await chats.dispose()
    }
  })

  async function hostedApprovals(providerIds: string[]) {
    const chats = createFakeHostedChatPort({ origin: 'group', lease })
    const hosted = createHostedGroupChatPort({ port: chats.port, readImage: vi.fn() })
    service.dispose()
    service = createService({ port: { ...hosted, listMembers: () => port.listMembers() } })
    const shown: string[] = []
    service.subscribe((event) => {
      if (event.type !== 'group-updated') return
      for (const member of event.group.members) if (member.pendingRequest) shown.push(member.pendingRequest.requestId)
    })
    const project = folders.add('shop', { 'index.html': 'old' })
    const input = startInput({ providerIds, folder: { kind: 'project', folderId: 'shop' } })
    const { groupId } = data(await service.start(input))
    await until(() => expect(chats.turns).toHaveLength(providerIds.length))
    return { chats, groupId, project, shown, clientRequestId: input.clientRequestId }
  }

  it('lets Codex edit its adopted copy after replying and declining an outside write without sending twice', async () => {
    const { chats, groupId, project } = await hostedApprovals(['codex', 'claude'])
    const work = chats.opened().find(input => input.providerId === 'codex')?.projectPath
    if (!work) throw new Error('missing work folder')
    const page = path.join(work, 'index.html')
    const original = path.join(project, 'index.html')
    fs.writeFileSync(page, '<h1>咖啡</h1>')
    for (const turn of chats.turns) turn.complete('好了')
    await untilStates(groupId, { codex: 'ready', claude: 'ready' })
    data(await adoptVersion(groupId, 'codex'))
    data(await service.followUp({ groupId, clientRequestId: nextRequest(), text: '把标题改成红色', providerIds: ['codex'] }))
    await until(() => expect(chats.turns).toHaveLength(3))
    const turn = chats.turns[2]
    turn.text('我会把首页主标题整体改为红色。')
    expect(await turn.askApproval({ writeTargets: [{ absolutePath: original, change: 'modify' }] })).toMatchObject({ decision: 'deny' })
    expect((await view(groupId)).members[0]).toMatchObject({ state: 'running', currentVersion: 1 })
    expect(await turn.askApproval({ writeTargets: [{ absolutePath: page, change: 'modify' }] })).toEqual({ decision: 'allow-once' })
    fs.writeFileSync(page, '<h1 style="color:red">咖啡</h1>')
    turn.complete('标题已改为红色')
    const group = await untilStates(groupId, { codex: 'ready' })
    expect(group.members[0]).toMatchObject({ currentVersion: 2, round: 2 })
    expect(group.members[1].round).toBe(1)
    expect(group.adoption).toEqual({ providerId: 'codex', version: 1 })
    expect(chats.turns).toHaveLength(3)
    expect(fs.readFileSync(original, 'utf8')).toBe('<h1>咖啡</h1>')
    expect(turn.input.text).toMatch(/^把标题改成红色\n\n.*当前文件夹.*副本/)
    expect(turn.input.text).not.toContain(project)
    data(await adoptVersion(groupId, 'codex', 2))
    expect(fs.readFileSync(original, 'utf8')).toBe('<h1 style="color:red">咖啡</h1>')
  })

  it('refuses outside writes without asking and lets both AIs finish, preview and adopt their pages in the same turns', async () => {
    const providerIds = ['codex', 'claude']
    const { chats, groupId, project, shown, clientRequestId } = await hostedApprovals(providerIds)
    for (const providerId of providerIds) {
      const turn = chats.turns.find(({ input }) => input.clientRequestId === memberRequestId(clientRequestId, providerId))!
      const work = chats.opened().find((input) => input.providerId === providerId)?.projectPath
      if (!work) throw new Error('missing work folder')
      const refused = turn.askApproval({
        approval: { kind: 'edit-file', complete: false, files: [
          { displayName: 'index.html', outsideProjectFolder: false },
          { displayName: 'other.html', outsideProjectFolder: true },
        ] },
      })
      expect(shown).toEqual([])
      expect(await refused).toEqual({ decision: 'deny', reason: expect.stringContaining('只能写在当前文件夹里') })
      const absolutePath = path.join(work, 'index.html')
      expect(await turn.askApproval({ writeTargets: [{ absolutePath, change: 'modify' }] })).toEqual({ decision: 'allow-once' })
      fs.writeFileSync(absolutePath, `<p>${providerId}</p>`)
      turn.complete('已完成')
    }
    await untilStates(groupId, { codex: 'ready', claude: 'ready' })
    expect(chats.turns).toHaveLength(2)
    expect(shown).toEqual([])
    const page = path.join(project, 'index.html')
    expect(fs.readFileSync(page, 'utf8')).toBe('old')
    for (const providerId of providerIds) {
      expect(data(await service.getPagePicture({ groupId, providerId, version: 1, device: 'desktop' }))).toMatchObject({ providerId, version: 1 })
      expect(data(await adoptVersion(groupId, providerId)).adoption).toEqual({ providerId, version: 1 })
      expect(fs.readFileSync(page, 'utf8')).toBe(`<p>${providerId}</p>`)
    }
  })

  it('refuses outside moves but keeps commands, deletions and uncertain edits with the customer and ignores a supplied reason', async () => {
    const { chats, groupId } = await hostedApprovals(['dsh'])
    const [turn] = chats.turns
    const outside = { code: 'outside-project-folder' } as const
    const moved = turn.askApproval({ approval: { kind: 'edit-file', complete: false, files: [], showCommandReasons: [outside] } })
    expect((await view(groupId)).members[0].pendingRequest).toBeNull()
    expect(await moved).toEqual({ decision: 'deny', reason: expect.stringContaining('只能写在当前文件夹里') })
    for (const kind of ['command', 'delete-file', 'edit-file'] as const) {
      const decision = turn.askApproval({
        approval: {
          kind, complete: false, files: [{ displayName: 'index.html', outsideProjectFolder: kind !== 'edit-file' }],
          showCommandReasons: kind === 'edit-file' ? [] : [outside],
        },
      })
      const { pendingRequest, state } = (await view(groupId)).members[0]
      expect(state).toBe('awaiting')
      data(await service.respond({ groupId, providerId: 'dsh', response: {
        kind: 'permission', conversationId: turn.input.conversationId, requestId: pendingRequest!.requestId, decision: 'deny', reason: '界面给的理由',
      } }))
      expect(await decision).toEqual({ decision: 'deny' })
    }
    turn.complete()
  })

  it('keeps working when the tool already confirmed the refusal before the reply failed', async () => {
    const { chats, groupId, shown } = await hostedApprovals(['claude'])
    const { respondApproval } = chats.port
    vi.spyOn(chats.port, 'respondApproval').mockImplementationOnce(async (input) => {
      await respondApproval(input)
      throw new Error('late failure')
    })
    const [turn] = chats.turns
    const decision = turn.askApproval({
      approval: { kind: 'edit-file', complete: false, files: [{ displayName: 'other.html', outsideProjectFolder: true }] },
    })
    expect(await decision).toMatchObject({ decision: 'deny' })
    await new Promise((resolve) => setImmediate(resolve))
    expect(states(await view(groupId))).toEqual({ claude: 'running' })
    expect(shown).toEqual([])
    turn.complete()
  })

  it.each(['rejected', 'unanswered'])('stops only that AI when an outside refusal is %s and never offers it to the customer', async (failure) => {
    const { groupId } = await startRunning({ providerIds: ['claude', 'codex'] })
    const send = port.last('claude')
    const respond = vi.spyOn(port, 'respond')
    if (failure === 'rejected') respond.mockRejectedValueOnce(new Error('closed'))
    else respond.mockImplementationOnce(() => new Promise<void>(() => undefined))
    const shown: string[] = []
    service.subscribe((event) => {
      if (event.type === 'group-updated' && event.group.members[0].pendingRequest) shown.push(event.group.members[0].pendingRequest.requestId)
    })
    port.emit(send, {
      type: 'request-opened', request: { kind: 'permission', requestId: 'other', conversationId: send.conversationId },
      writeTargets: { paths: [path.join(port.workFolder('codex'), 'index.html')] },
    })
    await untilStates(groupId, { claude: 'stopped', codex: 'running' })
    expect(shown).toEqual([])
    expect(port.stops).toEqual([send.conversationId])
    expect(port.sends).toHaveLength(2)
  })

  it('replaces a denied command with the next progress and never grants a listing on its description alone', async () => {
    const { chats, groupId } = await hostedApprovals(['codex'])
    const [turn] = chats.turns
    const command = 'ls -l'
    const aiPurpose = '列出文件名和大小'
    const showCommandReasons = commandReasons(command, aiPurpose)
    expect(showCommandReasons).toEqual([])
    const decision = turn.askApproval({ toolName: 'command', approval: { kind: 'command', command, aiPurpose, complete: true, showCommandReasons } })
    const { pendingRequest } = (await untilStates(groupId, { codex: 'awaiting' })).members[0]
    const response = { kind: 'permission', requestId: pendingRequest!.requestId, conversationId: turn.input.conversationId, decision: 'deny' }
    const answered = data(await service.respond({ groupId, providerId: 'codex', response }))
    expect(await decision).toEqual({ decision: 'deny' })
    expect(answered.members[0]).toMatchObject({ activity: '已拒绝，等待 AI 回复', state: 'running', pendingRequest: null })
    turn.text('换一种办法')
    expect((await view(groupId)).members[0]).toMatchObject({ activity: '正在回复', answer: '换一种办法' })
    turn.complete()
  })

  it('replaces the old command only after refusal succeeds and respects newer activity', async () => {
    const { groupId } = await startRunning({ providerIds: ['codex'] })
    const send = port.last('codex')
    const response = { kind: 'permission' as const, conversationId: send.conversationId, requestId: 'p', decision: 'deny' }
    const answer = () => service.respond({ groupId, providerId: 'codex', response })
    port.emit(send, { type: 'activity', label: '正在运行命令' })
    port.emit(send, { type: 'request-opened', request: response, writeTargets: null })
    const reply = vi.spyOn(port, 'respond').mockRejectedValueOnce(new GroupChatError('REQUEST_EXPIRED'))
    expect(await answer()).toMatchObject({ ok: false })
    expect((await view(groupId)).members[0]).toMatchObject({ state: 'awaiting', activity: '正在运行命令' })
    expect(data(await answer()).members[0].activity).toBe('已拒绝，等待 AI 回复')
    port.emit(send, { type: 'activity', label: '正在读取文件' })
    expect((await view(groupId)).members[0].activity).toBe('正在读取文件')
    port.emit(send, { type: 'request-opened', request: response, writeTargets: null })
    reply.mockImplementationOnce(async () => {
      port.emit(send, { type: 'request-resolved', requestId: 'p', confirmed: true })
      port.emit(send, { type: 'activity', label: '正在搜索' })
    })
    expect(data(await answer()).members[0].activity).toBe('正在搜索')
  })

  it.each(['reply', 'command'])('does not let a late refusal overwrite a new %s', async (next) => {
    const { groupId } = await startRunning({ providerIds: ['codex'] })
    const send = port.last('codex')
    const response = { kind: 'permission' as const, conversationId: send.conversationId, requestId: 'first', decision: 'deny' }
    port.emit(send, { type: 'activity', label: '正在运行命令' })
    port.emit(send, { type: 'request-opened', request: response, writeTargets: null })
    vi.spyOn(port, 'respond').mockImplementationOnce(async () => {
      port.emit(send, { type: 'request-resolved', requestId: 'first', confirmed: true })
      if (next === 'reply') port.emit(send, { type: 'text', delta: '先说明情况' })
      else port.emit(send, { type: 'activity', label: '正在运行命令' })
    })
    const answered = data(await service.respond({ groupId, providerId: 'codex', response }))
    expect(answered.members[0].activity).toBe(next === 'reply' ? '正在回复' : '正在运行命令')
  })

  it('answers writes inside the own copy, refuses other places, and shows the rest', async () => {
    const { groupId } = await startRunning({ providerIds: ['codex', 'claude'] })
    const send = port.last('codex')
    const ask = (requestId: string, paths: string[] | null) => port.emit(send, {
      type: 'request-opened',
      request: { kind: 'permission', requestId, conversationId: send.conversationId },
      writeTargets: paths && { paths },
    })
    ask('own', [path.join(port.workFolder('codex'), 'index.html')])
    ask('other', [path.join(port.workFolder('claude'), 'index.html')])
    expect(port.responses.map(({ requestId, decision }) => [requestId, decision])).toEqual([['own', 'allow-once'], ['other', 'deny']])
    expect((await view(groupId)).members[0].state).toBe('running')
    ask('command', null)
    expect((await view(groupId)).members[0]).toMatchObject({ state: 'awaiting', pendingRequest: { requestId: 'command' } })
    const response = { kind: 'permission', requestId: 'command', conversationId: send.conversationId }
    expect(await service.respond({ groupId, providerId: 'codex', response: { ...response, decision: 'allow-always' } })).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } })
    expect(data(await service.respond({ groupId, providerId: 'codex', response: { ...response, decision: 'deny' } })).members[0].state).toBe('running')
    expect(await service.respond({ groupId, providerId: 'codex', response: { ...response, decision: 'deny' } })).toMatchObject({ ok: false, error: { code: 'REQUEST_EXPIRED' } })
  })
})

describe('versions', () => {
  function useHostedCodex(script: (page: string, turn: number) => FakeTurnScript) {
    const currentLease = () => lease
    const sent: string[] = []
    const work: string[] = []
    const chat = createChatDomain({
      currentLease, store: createNativeChatIndexStore(path.join(root, 'chats')),
      chooseFolder: async () => null, defaultProjectPath: () => path.join(root, 'workspace'),
      listAccountModels: async () => ['fake-model-standard'],
      createRuntime({ providerId }) {
        const adapter: FakeNativeChatAdapter = createFakeNativeChatAdapter({
          providerId,
          onSendMessage(input) {
            const folder = adapter.getCalls().openOrResumeSession.at(-1)!.projectFolder
            work.push(folder)
            sent.push(input.text)
            return script(path.join(folder, 'index.html'), sent.length)
          },
        })
        return { adapter, beginTurn: async () => {}, endTurn: () => {}, hasForwarded: () => true, getSensitiveValues: () => [] }
      },
    })
    const chats = connectHostedChats({ currentLease, home: chat, hidden: chat })
    const hosted = createHostedGroupChatPort({ port: chats.port('group'), readImage: vi.fn() })
    service.dispose()
    service = createService({ port: { ...hosted, listMembers: () => port.listMembers() } })
    return { chats, hosted, sent, work }
  }

  it('keeps an interrupted Codex follow-up out of the adopted version until a manual continuation finishes it', async () => {
    const { chats, hosted, sent, work } = useHostedCodex((page, turn) => {
      if (turn === 1) fs.writeFileSync(page, '<h1>咖啡</h1>')
      if (turn === 2) {
        fs.writeFileSync(page, '<h1 style="color:')
        return { deltas: ['我会把首页主标题整体改为红色。'], stopReason: 'interrupted' }
      }
      if (turn === 3) fs.appendFileSync(page, 'red">咖啡</h1>')
      return { deltas: ['已完成'], stopReason: 'completed' }
    })
    try {
      const project = folders.add('cafe', {})
      fs.mkdirSync(project, { recursive: true })
      const page = path.join(project, 'index.html')
      const { groupId } = data(await service.start(startInput({ providerIds: ['codex'], folder: { kind: 'project', folderId: 'cafe' } })))
      await untilStates(groupId, { codex: 'ready' })
      data(await adoptVersion(groupId, 'codex'))
      const target = { groupId, providerId: 'codex' }
      data(await service.followUp({ groupId, clientRequestId: nextRequest(), providerIds: ['codex'], text: '把标题改成红色' }))
      const partial = await until(async () => {
        const [member] = (await view(groupId)).members
        expect(['failed', 'stopped', 'interrupted', 'ready']).toContain(member.state)
        return member
      })
      expect(partial.currentVersion).toBe(1)
      expect(partial.versions).toHaveLength(1)
      expect(partial.hasProgress).toBe(true)
      expect(partial.failure?.customerMessage).toContain('中断')
      expect(partial.answer).toContain('改为红色')
      expect(sent).toHaveLength(2)
      expect(fs.readFileSync(page, 'utf8')).toBe('<h1>咖啡</h1>')
      data(await service.resume({ ...target, clientRequestId: nextRequest() }))
      const [finished] = (await untilStates(groupId, { codex: 'ready' })).members
      expect(sent).toHaveLength(3)
      expect(sent[2]).toBe('继续')
      expect(new Set(work).size).toBe(1)
      expect(finished).toMatchObject({ currentVersion: 2, failure: null, round: 2 })
      expect(data(await service.describeVersion({ ...target, version: 2 })).pages).toEqual(['index.html'])
      expect(fs.readFileSync(page, 'utf8')).toBe('<h1>咖啡</h1>')
      data(await adoptVersion(groupId, 'codex', 2))
      expect(fs.readFileSync(page, 'utf8')).toBe('<h1 style="color:red">咖啡</h1>')
    } finally {
      await service.prepareToQuit()
      hosted.dispose()
      await chats.dispose()
    }
  })

  it.each([
    ['xm', 'permission', true], ['api', 'permission', false],
    ['xm', 'question', false], ['api', 'question', true],
  ] as const)('remembers a stop on %s while Codex awaits a %s even after the prompt closes (progress: %s)', async (siteId, kind, progress) => {
    lease = { siteId, userId: 7, sessionRevision: 1 }
    const partial = '我会把标题改成红色。'
    const { chats, hosted, sent } = useHostedCodex((page, turn) => {
      if (turn === 1) {
        fs.writeFileSync(page, '<h1>咖啡</h1>')
        return { deltas: ['已完成'] }
      }
      return {
        deltas: progress ? [partial] : [],
        actions: progress ? [{ actionId: 'read', actionType: 'read', title: '读取文件' }] : [],
        ...(kind === 'permission'
          ? { requireApproval: { approvalId: 'cmd', toolName: 'bash', summary: '执行命令', arguments: { command: 'git status' } } }
          : { requireQuestion: { questionId: 'color', questions: [{ id: 'q', question: '选哪种红色？', multiSelect: false, options: [{ label: '深红' }] }] } }),
      }
    })
    try {
      fs.mkdirSync(folders.add('cafe', {}), { recursive: true })
      const { groupId } = data(await service.start(startInput({ providerIds: ['codex'], folder: { kind: 'project', folderId: 'cafe' } })))
      await untilStates(groupId, { codex: 'ready' })
      data(await adoptVersion(groupId, 'codex'))
      const events: string[] = []
      hosted.subscribe(event => events.push(event.type))
      data(await service.followUp({ groupId, clientRequestId: nextRequest(), providerIds: ['codex'], text: '把标题改成红色' }))
      const [waiting] = (await untilStates(groupId, { codex: 'awaiting' })).members
      expect(waiting.pendingRequest?.kind).toBe(kind)
      if (progress) expect(waiting.activity).toBe('正在读取文件')
      data(await service.stop({ groupId, providerId: 'codex' }))
      const [stopped] = (await untilStates(groupId, { codex: 'stopped' })).members
      expect(events.slice(-2)).toEqual(['request-resolved', 'stopped'])
      await service.prepareToQuit()
      service.dispose()
      service = createService({ port: { ...hosted, listMembers: () => port.listMembers() } })
      const [reopened] = data(await service.readAnswers({ groupId })).members
      for (const member of [stopped, reopened]) {
        expect(member.state).toBe('stopped')
        expect(member.pendingRequest).toBeNull()
        expect(member.currentVersion).toBe(1)
        expect(member.versions).toHaveLength(1)
        if (progress) {
          expect(member.answer).toBe(partial)
          expect(member.hasProgress).toBe(true)
        }
      }
      expect(sent).toHaveLength(2)
      expect([stopped, reopened].map(member => member.failure?.customerMessage))
        .toEqual(['等待确认时停止，未生成新版本', '等待确认时停止，未生成新版本'])
    } finally {
      await service.prepareToQuit()
      hosted.dispose()
      await chats.dispose()
    }
  })

  it('keeps the pending step on a confirmed close without a stop event, but not after continuing', async () => {
    const { groupId } = await startRunning({ providerIds: ['codex'] })
    port.finish('codex', { 'index.html': '咖啡' })
    await untilStates(groupId, { codex: 'ready' })
    await followUp(groupId, '修改标题', ['codex'])
    const target = { groupId, providerId: 'codex' }
    const turn = port.last('codex')
    port.emit(turn, {
      type: 'request-opened', request: { kind: 'permission', requestId: 'cmd', conversationId: turn.conversationId }, writeTargets: null,
    })
    vi.spyOn(port, 'stop').mockImplementationOnce(async () => {
      port.emit(turn, { type: 'request-resolved', requestId: 'cmd' })
      return { closed: true }
    })
    const [stopped] = data(await service.stop(target)).group.members
    expect(stopped.failure?.customerMessage).toBe('等待确认时停止，未生成新版本')
    data(await service.resume({ ...target, clientRequestId: nextRequest() }))
    await until(() => expect(port.sends).toHaveLength(3))
    expect(port.last('codex').text).toBe('继续')
    const [next] = data(await service.stop(target)).group.members
    expect(next.failure?.customerMessage).toBe('等待回复时停止，未生成新版本')
  })

  it.each([
    ['reply', '部分回复'], ['write', '编辑文件'], ['wait', '等待回复'], ['confirmation', '等待确认'],
  ])('remembers where the adopted Codex follow-up stopped during a %s', async (stage, detail) => {
    fs.mkdirSync(folders.add('cafe', {}), { recursive: true })
    const { groupId } = await startRunning({ providerIds: ['codex'], folder: { kind: 'project', folderId: 'cafe' } })
    port.finish('codex', { 'index.html': '咖啡' })
    await untilStates(groupId, { codex: 'ready' })
    data(await adoptVersion(groupId, 'codex'))
    await followUp(groupId, '把标题改成红色', ['codex'])
    const turn = port.last('codex')
    if (stage !== 'wait') port.emit(turn, { type: 'text', delta: '我会把首页主标题整体改为红色。' })
    if (stage === 'write') port.emit(turn, { type: 'activity', label: '正在编辑文件' })
    expect((await view(groupId)).members[0].state).toBe('running')
    if (stage === 'confirmation') port.emit(turn, {
      type: 'request-opened', request: { kind: 'permission', requestId: 'edit', conversationId: turn.conversationId }, writeTargets: null,
    })
    port.emit(turn, { type: 'stopped', hasProgress: stage !== 'reply' && stage !== 'wait' })
    const [member] = (await untilStates(groupId, { codex: 'stopped' })).members
    expect(member.failure?.customerMessage).toContain(detail)
    expect(member.failure?.customerMessage).toContain('未生成新版本')
    if (stage !== 'wait') expect(member.answer).toContain('红色')
    expect(member.hasProgress).toBe(stage !== 'wait')
    expect(member.currentVersion).toBe(1)
    expect(port.sends).toHaveLength(2)
    await reopen(groupId)
    expect((await view(groupId)).members[0].failure).toEqual(member.failure)
  })

  it('keeps old versions, continues from a chosen one, and shares only the referenced version', async () => {
    folders.add('shop', { 'index.html': 'old' })
    const { groupId } = await startRunning({ folder: { kind: 'project', folderId: 'shop' }, providerIds: ['codex', 'claude'] })
    port.finish('codex', { 'index.html': 'codex 1', 'extra.css': 'x' })
    port.finish('claude', { 'index.html': 'claude 1', 'theme.css': 'pink' })
    await untilStates(groupId, { codex: 'ready', claude: 'ready' })

    data(await service.followUp({ groupId, clientRequestId: nextRequest(), text: '使用 Claude Code 的配色', providerIds: ['codex'], references: [{ providerId: 'claude', version: 1 }] }))
    await until(() => expect(port.sends).toHaveLength(3))
    const work = port.workFolder('codex')
    expect(fs.readFileSync(path.join(work, '_xingmang_reference/claude-1/theme.css'), 'utf8')).toBe('pink')
    expect(port.last('codex').text).toContain('_xingmang_reference/claude-1')
    expect(port.last('codex').text).not.toContain(root)
    port.finish('codex', { 'index.html': 'codex 2', 'extra.css': null })
    const second = await untilStates(groupId, { codex: 'ready' })
    expect(second.members[0].versions).toMatchObject([{ number: 1, request: null }, { number: 2, request: '使用 Claude Code 的配色' }])
    expect(data(await service.describeVersion({ groupId, providerId: 'codex', version: 2 }))).toMatchObject({ files: [{ relativePath: 'index.html', change: 'modified' }], pages: ['index.html'] })

    data(await service.selectVersion({ groupId, providerId: 'codex', version: 1 }))
    data(await service.followUp({ groupId, clientRequestId: nextRequest(), text: '放大字号', providerIds: ['codex'] }))
    await until(() => expect(port.sends).toHaveLength(4))
    expect(fs.readdirSync(work).sort()).toEqual(['extra.css', 'index.html'])
    expect(fs.readFileSync(path.join(work, 'index.html'), 'utf8')).toBe('codex 1')
    expect(port.last('codex').text).toContain('第 1 版')
    port.finish('codex', { 'index.html': 'codex 3' })
    expect((await untilStates(groupId, { codex: 'ready' })).members[0].versions).toHaveLength(3)
  })

  async function followUp(groupId: string, text: string, providerIds: string[]): Promise<void> {
    const sent = port.sends.length
    data(await service.followUp({ groupId, clientRequestId: nextRequest(), text, providerIds }))
    await until(() => expect(port.sends).toHaveLength(sent + providerIds.length))
  }

  async function twoSavedVersions() {
    const { groupId } = await startRunning({ providerIds: ['codex'] })
    port.finish('codex', { 'a.txt': '第一版' })
    await untilStates(groupId, { codex: 'ready' })
    await followUp(groupId, '再改', ['codex'])
    port.finish('codex', { 'a.txt': '第二版' })
    await untilStates(groupId, { codex: 'ready' })
    return { groupId, providerId: 'codex' }
  }

  async function stopWithUnfinishedFiles() {
    const target = await twoSavedVersions()
    await followUp(target.groupId, '加上标题', ['codex'])
    const file = path.join(port.workFolder('codex'), 'a.txt')
    fs.writeFileSync(file, '标题写了一半')
    data(await service.stop(target))
    await untilStates(target.groupId, { codex: 'stopped' })
    return { target, file }
  }

  it.each([1, 2])('resumes unfinished files after browsing version %i and reopening', async (version) => {
    const { target, file } = await stopWithUnfinishedFiles()
    data(await service.selectVersion({ ...target, version: 1 }))
    if (version === 2) data(await service.selectVersion({ ...target, version }))
    await reopen(target.groupId)
    expect((await view(target.groupId)).members[0].currentVersion).toBe(version)
    data(await service.resume({ ...target, clientRequestId: nextRequest() }))
    await until(() => expect(port.sends).toHaveLength(4))
    expect(fs.readFileSync(file, 'utf8')).toBe('标题写了一半')
    expect(port.last('codex').text).toBe('继续')
  })

  it('keeps the selected preview and renews confirmation after resuming and stopping again', async () => {
    const { target, file } = await stopWithUnfinishedFiles()
    const { groupId } = target
    data(await adoptVersion(groupId, 'codex', 2))
    const first = data(await service.selectVersion({ ...target, version: 1 })).members[0].replacePreviewId
    data(await service.resume({ ...target, clientRequestId: nextRequest() }))
    await until(() => expect(port.sends).toHaveLength(4))
    expect(fs.readFileSync(file, 'utf8')).toBe('标题写了一半')
    fs.writeFileSync(file, '标题还差一个字')
    data(await service.stop(target))
    const [stopped] = (await untilStates(groupId, { codex: 'stopped' })).members
    const preview = { currentVersion: 1, unfinishedFromVersion: 2, replacePreviewId: expect.any(String) }
    expect(stopped).toMatchObject(preview)
    expect(stopped.replacePreviewId).not.toBe(first)
    const send = (replacePreviewIds?: unknown) => service.followUp({
      groupId, clientRequestId: nextRequest(), text: '给这版润色一下', providerIds: ['codex'], replacePreviewIds,
    })
    for (const ids of [undefined, [first]]) {
      expect(await send(ids)).toMatchObject({ ok: false, error: { code: 'PREVIEW_EXPIRED' } })
    }
    await reopen(groupId)
    const [reopened] = (await view(groupId)).members
    expect(reopened).toMatchObject(preview)
    expect(port.sends).toHaveLength(4)
    expect(fs.readFileSync(file, 'utf8')).toBe('标题还差一个字')
    data(await send([reopened.replacePreviewId]))
    await until(() => expect(port.sends).toHaveLength(5))
    expect(port.last('codex').text).toContain('第 1 版')
    expect(fs.readFileSync(file, 'utf8')).toBe('第一版')
  })

  it('requires a fresh confirmation to discard unfinished files for the selected version', async () => {
    const { target, file } = await stopWithUnfinishedFiles()
    const choose = async (version: number) => data(await service.selectVersion({ ...target, version })).members[0].replacePreviewId
    const old = await choose(1)
    expect(old).toEqual(expect.any(String))
    const send = (replacePreviewIds?: unknown, clientRequestId = nextRequest()) => service.followUp({
      groupId: target.groupId, clientRequestId, text: '换个标题', providerIds: ['codex'], replacePreviewIds,
    })
    expect(await send()).toMatchObject({ ok: false, error: { code: 'PREVIEW_EXPIRED' } })
    expect(await send(['../bad'])).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } })
    const current = await choose(2)
    expect(await send([old])).toMatchObject({ ok: false, error: { code: 'PREVIEW_EXPIRED' } })
    expect(port.sends).toHaveLength(3)
    expect(fs.readFileSync(file, 'utf8')).toBe('标题写了一半')
    const accepted = nextRequest()
    data(await send([current], accepted))
    await until(() => expect(port.sends).toHaveLength(4))
    expect(fs.readFileSync(file, 'utf8')).toBe('第二版')
    // The page may have lost the receipt. By then there is no version left to confirm.
    data(await send(undefined, accepted))
    expect(port.sends).toHaveLength(4)
    expect(port.last('codex').text).toContain('第 2 版')
  })

  it('remembers the restored version until the next request actually reaches the tool', async () => {
    const target = await twoSavedVersions()
    data(await service.selectVersion({ ...target, version: 1 }))
    port.outcome = () => ({ status: 'rejected', failure: { code: 'NETWORK_ERROR', customerMessage: '网络中断', retryable: true } })
    await followUp(target.groupId, '没有送达', ['codex'])
    await untilStates(target.groupId, { codex: 'failed' })
    await reopen(target.groupId)
    port.outcome = null
    await followUp(target.groupId, '另提要求', ['codex'])
    expect(port.last('codex').text).toContain('第 1 版')
    port.finish('codex', { 'a.txt': '新标题' })
    await untilStates(target.groupId, { codex: 'ready' })
    await followUp(target.groupId, '再加一句', ['codex'])
    expect(port.last('codex').text).toBe('再加一句')
  })

  it('forgets a preview when retrying a finished version save without sending again', async () => {
    const target = await twoSavedVersions()
    await followUp(target.groupId, '加上标题', ['codex'])
    const full = vi.spyOn(fs.promises, 'copyFile').mockRejectedValue(Object.assign(new Error('full'), { code: 'ENOSPC' }))
    try {
      port.finish('codex', { 'a.txt': '有标题的第三版' })
      await untilStates(target.groupId, { codex: 'failed' })
    } finally {
      full.mockRestore()
    }
    data(await service.selectVersion({ ...target, version: 1 }))
    data(await service.resume({ ...target, clientRequestId: nextRequest() }))
    expect((await untilStates(target.groupId, { codex: 'ready' })).members[0].currentVersion).toBe(3)
    expect(port.sends).toHaveLength(3)
    await followUp(target.groupId, '再加一句', ['codex'])
    expect(fs.readFileSync(path.join(port.workFolder('codex'), 'a.txt'), 'utf8')).toBe('有标题的第三版')
    expect(port.last('codex').text).toBe('再加一句')
  })

  async function answersOf(groupId: string, round: number) {
    return Object.fromEntries(data(await service.readRound({ groupId, round })).answers.map(({ providerId, text }) => [providerId, text]))
  }

  it.each(['before sending', 'on rejection'])('preserves the saved prefix when retrying a continuation that failed %s', async (failure) => {
    const { groupId } = await startRunning({ providerIds: ['codex'], folder: { kind: 'none' } })
    const prefix = '前'.repeat(500)
    port.emit(port.last('codex'), { type: 'text', delta: prefix })
    data(await service.stop({ groupId }))
    expect(await answersOf(groupId, 1)).toEqual({ codex: prefix })
    // 等之前的写入结束，只让这次续写的发送记录失败。
    await reopen(groupId)
    if (failure === 'before sending') {
      const persist = GroupChatStore.prototype.save
      const block = vi.spyOn(GroupChatStore.prototype, 'save').mockImplementation(async function (this: GroupChatStore, group) {
        if (group.members[0].sendUnsettled) throw new Error('disk full')
        await persist.call(this, group)
      })
      try {
        data(await service.resume({ groupId, providerId: 'codex', clientRequestId: nextRequest() }))
        await untilStates(groupId, { codex: 'failed' })
        expect(port.sends).toHaveLength(1)
      } finally {
        block.mockRestore()
      }
    } else {
      port.outcome = () => ({ status: 'rejected', failure: { code: 'NETWORK_ERROR', customerMessage: '网络中断', retryable: true } })
      data(await service.resume({ groupId, providerId: 'codex', clientRequestId: nextRequest() }))
      await untilStates(groupId, { codex: 'failed' })
      port.outcome = null
    }
    await reopen(groupId)
    data(await service.resume({ groupId, providerId: 'codex', clientRequestId: nextRequest() }))
    await until(() => expect(port.sends).toHaveLength(failure === 'before sending' ? 2 : 3))
    expect(port.last('codex').text).toContain('继续')
    port.finish('codex', {}, '后段结尾')
    await untilStates(groupId, { codex: 'ready' })
    await reopen(groupId)
    expect(await answersOf(groupId, 1)).toEqual({ codex: `${prefix}\n\n后段结尾` })
  })

  it('publishes the failed state again when a stopped fragment still cannot be saved', async () => {
    const { groupId } = await startRunning({ providerIds: ['codex'] })
    const updates: GroupChatView[] = []
    const unsubscribe = service.subscribe((event) => { if (event.type === 'group-updated') updates.push(event.group) })
    const write = vi.spyOn(GroupChatStore.prototype, 'writeAnswer').mockRejectedValue(new Error('disk full'))
    try {
      port.emit(port.last('codex'), { type: 'text', delta: '暂存这段' })
      data(await service.stop({ groupId }))
      await untilStates(groupId, { codex: 'failed' })
      updates.length = 0
      expect(await service.resume({ groupId, providerId: 'codex', clientRequestId: nextRequest() })).toMatchObject({ ok: false, error: { code: 'STORAGE_FAILED' } })
      expect(updates.at(-1)?.members[0]).toMatchObject({ state: 'failed', hasProgress: true, answer: '暂存这段', failure: { code: 'STORAGE_FAILED' } })
    } finally {
      write.mockRestore()
      unsubscribe()
    }
    await service.prepareToQuit()
    service.dispose()
    service = createService()
    expect(data(await service.readAnswers({ groupId })).members[0]).toMatchObject({ state: 'stopped', answer: '暂存这段' })
    expect(port.sends).toHaveLength(1)
  })

  it('allows an explicit new question after checking an unrecoverable answer, without losing its files or resending', async () => {
    const { groupId } = await startRunning({ providerIds: ['codex'] })
    const write = vi.spyOn(GroupChatStore.prototype, 'writeAnswer').mockRejectedValue(new Error('disk full'))
    try {
      port.finish('codex', { 'a.txt': '留下文件' }, '无法恢复的原文')
      await untilStates(groupId, { codex: 'failed' })
      await service.prepareToQuit()
      service.dispose()
    } finally {
      write.mockRestore()
    }
    service = createService()
    const next = { groupId, clientRequestId: nextRequest(), text: '只发新问题', providerIds: ['codex'] }
    expect(await service.followUp(next)).toMatchObject({ ok: false, error: { code: 'STORAGE_FAILED' } })
    for (let attempt = 0; attempt < 2; attempt++) {
      expect(await service.resume({ groupId, providerId: 'codex', clientRequestId: nextRequest() })).toMatchObject({
        ok: false, error: { code: 'STORAGE_FAILED', customerMessage: expect.stringContaining('追问') },
      })
    }
    expect(port.sends).toHaveLength(1)
    lease = { siteId: 'xm', userId: 7, sessionRevision: 2 }
    expect(await service.followUp(next)).toMatchObject({ ok: false, error: { code: 'STORAGE_FAILED' } })
    expect(await service.resume({ groupId, providerId: 'codex', clientRequestId: nextRequest() })).toMatchObject({ ok: false, error: { code: 'STORAGE_FAILED' } })
    const accepted = data(await service.followUp(next))
    expect(accepted.members[0].versions).toMatchObject([{ number: 1, added: 1 }])
    await until(() => expect(port.sends).toHaveLength(2))
    expect(port.last('codex').text).toBe(next.text)
    port.finish('codex', {}, '第二轮回复')
    await untilStates(groupId, { codex: 'ready' })
    expect(await answersOf(groupId, 2)).toEqual({ codex: '第二轮回复' })
    expect(port.sends).toHaveLength(2)
  })

  it('saves the completed work just once when quit preparation overlaps', async () => {
    const { groupId } = await startRunning({ providerIds: ['codex'] })
    const write = vi.spyOn(GroupChatStore.prototype, 'writeAnswer').mockRejectedValueOnce(new Error('disk full'))
    const updates: GroupChatView[] = []
    const unsubscribe = service.subscribe((event) => { if (event.type === 'group-updated') updates.push(event.group) })
    try {
      port.finish('codex', { 'a.txt': '完整作品' }, '已经做完')
      await untilStates(groupId, { codex: 'failed' })
      updates.length = 0
      await Promise.all([service.prepareToQuit(), service.prepareToQuit()])
      expect(write).toHaveBeenCalledTimes(2)
      expect(updates.map((group) => group.members[0].state)).toEqual(['ready'])
    } finally {
      write.mockRestore()
      unsubscribe()
    }
    service.dispose()
    service = createService()
    expect(data(await service.readAnswers({ groupId })).members[0]).toMatchObject({
      state: 'ready', answer: '已经做完', versions: [{ number: 1, added: 1 }],
    })
    expect(port.sends).toHaveLength(1)
  })

  it('retries a missing result on quit even when the answer file was already saved', async () => {
    const { groupId } = await startRunning({ providerIds: ['codex'] })
    const save = GroupChatStore.prototype.save
    const blocked = vi.spyOn(GroupChatStore.prototype, 'save').mockImplementation(async function (this: GroupChatStore, record) {
      if (record.members[0].resultUnsaved) throw Object.assign(new Error('full'), { code: 'ENOSPC' })
      await save.call(this, record)
    })
    const write = vi.spyOn(GroupChatStore.prototype, 'writeAnswer')
    try {
      port.finish('codex', { 'a.txt': '作品' }, '正文已经存好')
      await untilStates(groupId, { codex: 'failed' })
      expect(await answersOf(groupId, 1)).toEqual({ codex: '正文已经存好' })
      blocked.mockRestore()
      await Promise.all([service.prepareToQuit(), service.prepareToQuit()])
      expect(write).toHaveBeenCalledTimes(1)
    } finally {
      blocked.mockRestore()
      write.mockRestore()
    }
    service.dispose()
    service = createService()
    expect(data(await service.readAnswers({ groupId })).members[0]).toMatchObject({
      state: 'ready', answer: '正文已经存好', currentVersion: 1, versions: [{ number: 1, added: 1 }],
    })
    expect(port.sends).toHaveLength(1)
  })

  it('does not publish a completed version until its group record is saved and only saves on continue', async () => {
    const { groupId } = await startRunning({ providerIds: ['codex'] })
    const updates: GroupChatView[] = []
    const unsubscribe = service.subscribe((event) => { if (event.type === 'group-updated') updates.push(event.group) })
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    let writing = false
    const save = GroupChatStore.prototype.save
    const blocked = vi.spyOn(GroupChatStore.prototype, 'save').mockImplementation(async function (this: GroupChatStore, record) {
      if (record.members[0].state === 'ready') {
        writing = true
        await gate
        throw Object.assign(new Error('full'), { code: 'ENOSPC' })
      }
      await save.call(this, record)
    })
    try {
      port.finish('codex', { 'a.txt': '新文件' }, '上一轮已回答')
      await until(() => expect(writing).toBe(true))
      expect((await view(groupId)).members[0]).toMatchObject({ state: 'running', versions: [] })
      release()
      const failed = (await untilStates(groupId, { codex: 'failed' })).members[0]
      expect(failed).toMatchObject({
        answer: '上一轮已回答', hasProgress: true, versions: [], failure: { code: 'INSUFFICIENT_SPACE' },
      })
      expect(failed.failure?.customerMessage).toContain('继续')
      expect(failed.failure?.customerMessage).toContain('不会再次发送')
      expect(updates.some((group) => group.members[0].state === 'ready')).toBe(false)
      expect(await service.followUp({ groupId, clientRequestId: nextRequest(), text: '下一句', providerIds: ['codex'] })).toMatchObject({ ok: false })
    } finally {
      release()
      blocked.mockRestore()
      unsubscribe()
    }
    data(await service.resume({ groupId, providerId: 'codex', clientRequestId: nextRequest() }))
    await untilStates(groupId, { codex: 'ready' })
    await reopen(groupId)
    expect(data(await service.readAnswers({ groupId })).members[0]).toMatchObject({
      state: 'ready', answer: '上一轮已回答', currentVersion: 1, versions: [{ number: 1, added: 1 }],
    })
    expect(port.sends).toHaveLength(1)
  })

  it('shows how to keep the answer and retries a failed version copy on quit', async () => {
    const { groupId } = await startRunning({ providerIds: ['codex'] })
    const full = vi.spyOn(fs.promises, 'copyFile').mockRejectedValueOnce(Object.assign(new Error('full'), { code: 'ENOSPC' }))
    try {
      port.finish('codex', { 'a.txt': '作品' }, '没有丢')
      const failed = (await untilStates(groupId, { codex: 'failed' })).members[0]
      expect(failed.failure?.customerMessage).toContain('不要关闭')
      expect(failed.failure?.customerMessage).toContain('继续')
      expect(failed.failure?.customerMessage).toContain('不会再次发送')
    } finally {
      full.mockRestore()
    }
    await service.prepareToQuit()
    service.dispose()
    service = createService()
    expect(data(await service.readAnswers({ groupId })).members[0]).toMatchObject({
      state: 'ready', answer: '没有丢', versions: [{ number: 1, added: 1 }],
    })
    expect(port.sends).toHaveLength(1)
  })

  it('shows the original request when returning to a known first-round version after more questions', async () => {
    const { groupId } = await startRunning({ providerIds: ['codex'] })
    port.finish('codex', { 'a.txt': '初稿' })
    await untilStates(groupId, { codex: 'ready' })
    await followUp(groupId, '后面一问', ['codex'])
    port.finish('codex', { 'a.txt': '终稿' })
    await untilStates(groupId, { codex: 'ready' })
    const selected = data(await service.selectVersion({ groupId, providerId: 'codex', version: 1 }))
    expect(selected.members[0].versions[0].request).toBe(selected.rounds[0].text)
  })

  it('does not overwrite a saved continuation with the latest fragment when the history read fails', async () => {
    const { groupId } = await startRunning({ providerIds: ['codex'] })
    port.emit(port.last('codex'), { type: 'text', delta: '前半段' })
    data(await service.stop({ groupId }))
    data(await service.resume({ groupId, providerId: 'codex', clientRequestId: nextRequest() }))
    await until(() => expect(port.sends).toHaveLength(2))
    port.finish('codex', {}, '后半段')
    await untilStates(groupId, { codex: 'ready' })
    await reopen(groupId)
    port.storedAnswers.set(port.last('codex').conversationId, '后半段')
    const read = vi.spyOn(GroupChatStore.prototype, 'readAnswer').mockRejectedValueOnce(new Error('busy'))
    try {
      data(await service.readAnswers({ groupId }))
      expect(await answersOf(groupId, 1)).toEqual({ codex: '前半段\n\n后半段' })
    } finally {
      read.mockRestore()
    }
  })

  it('distinguishes an empty stopped round from a fragment that could not be read', async () => {
    const { groupId } = await startRunning({ providerIds: ['codex', 'claude'] })
    port.emit(port.last('codex'), { type: 'stopped', hasProgress: false })
    port.emit(port.last('claude'), { type: 'stopped', hasProgress: true })
    await untilStates(groupId, { codex: 'stopped', claude: 'stopped' })
    await followUp(groupId, '只问第一家', ['codex'])
    const read = vi.spyOn(GroupChatStore.prototype, 'readAnswer').mockRejectedValue(new Error('busy'))
    try {
      expect(await answersOf(groupId, 1)).toEqual({ codex: null, claude: null })
    } finally {
      read.mockRestore()
    }
    expect(await answersOf(groupId, 1)).toEqual({ codex: '', claude: '' })
    expect(port.sends).toHaveLength(3)
  })

  it('uses the recorded time of an old first version only when it identifies the question', async () => {
    const { groupId } = await startRunning({ providerIds: ['codex'] })
    port.finish('codex', {}, '只聊聊')
    await untilStates(groupId, { codex: 'ready' })
    const second = '请按这次的问题写文件' + '字'.repeat(210)
    await followUp(groupId, second, ['codex'])
    port.finish('codex', { 'a.txt': '首次出文件' })
    await untilStates(groupId, { codex: 'ready' })
    await service.prepareToQuit()
    service.dispose()
    const file = path.join(root, 'data', 'xm-7', groupId, 'group.json')
    const record = JSON.parse(fs.readFileSync(file, 'utf8')) as StoredGroup
    const { round: _round, ...version } = record.members[0].versions[0]
    record.members[0].versions[0] = version
    fs.writeFileSync(file, JSON.stringify(record))
    service = createService()
    expect((await view(groupId)).members[0].versions[0].request).toBe(second)
    service.dispose()
    record.members[0].versions[0] = { ...version, createdAt: 'unknown' }
    fs.writeFileSync(file, JSON.stringify(record))
    service = createService()
    expect((await view(groupId)).members[0].versions[0].request).toBeNull()
  })

  it('keeps a paid answer until it is saved, and only retries saving on continue', async () => {
    const { groupId } = await startRunning({ providerIds: ['codex'] })
    const write = vi.spyOn(GroupChatStore.prototype, 'writeAnswer').mockRejectedValue(new Error('disk full'))
    try {
      port.finish('codex', { 'a.txt': '作品' }, '已经付费的回答')
      const group = await untilStates(groupId, { codex: 'failed' })
      expect(group.members[0]).toMatchObject({
        answer: '已经付费的回答', hasProgress: true, failure: { code: 'STORAGE_FAILED', customerMessage: expect.stringContaining('回复') },
      })
      expect(await service.followUp({ groupId, clientRequestId: nextRequest(), text: '第二句', providerIds: ['codex'] })).toMatchObject({ ok: false })
      expect((await view(groupId)).rounds).toHaveLength(1)
      expect(write).toHaveBeenCalledTimes(1)
    } finally {
      write.mockRestore()
    }
    const resume = { groupId, providerId: 'codex', clientRequestId: nextRequest() }
    await Promise.all([service.resume(resume), service.resume(resume)]).then((results) => results.forEach(data))
    expect((await untilStates(groupId, { codex: 'ready' })).members[0].versions).toHaveLength(1)
    await reopen(groupId)
    expect(await answersOf(groupId, 1)).toEqual({ codex: '已经付费的回答' })
    expect(port.sends).toHaveLength(1)
  })

  it('can recover an unsaved completed answer after restarting without asking the AI again', async () => {
    const { groupId } = await startRunning({ providerIds: ['codex'] })
    const write = vi.spyOn(GroupChatStore.prototype, 'writeAnswer').mockRejectedValue(new Error('disk full'))
    try {
      port.finish('codex', {}, '仍然能找回的回复')
      await untilStates(groupId, { codex: 'failed' })
      await reopen(groupId)
    } finally {
      write.mockRestore()
    }
    port.storedAnswers.set(port.last('codex').conversationId, '上次的回复')
    expect(await service.resume({ groupId, providerId: 'codex', clientRequestId: nextRequest() })).toMatchObject({ ok: false, error: { code: 'STORAGE_FAILED' } })
    expect(await answersOf(groupId, 1)).toEqual({ codex: null })
    port.storedAnswers.set(port.last('codex').conversationId, '仍然能找回的回复')
    data(await service.resume({ groupId, providerId: 'codex', clientRequestId: nextRequest() }))
    await untilStates(groupId, { codex: 'ready' })
    expect(await answersOf(groupId, 1)).toEqual({ codex: '仍然能找回的回复' })
    expect(port.sends).toHaveLength(1)
  })

  it('offers to save a stopped fragment before continuing and preserves the stop', async () => {
    const { groupId } = await startRunning({ providerIds: ['codex'] })
    const write = vi.spyOn(GroupChatStore.prototype, 'writeAnswer').mockRejectedValue(new Error('disk full'))
    try {
      port.emit(port.last('codex'), { type: 'text', delta: '先到这里' })
      data(await service.stop({ groupId }))
      expect(await answersOf(groupId, 1)).toEqual({ codex: null })
      expect((await view(groupId)).members[0]).toMatchObject({ state: 'failed', failure: { code: 'STORAGE_FAILED' }, answer: '先到这里' })
    } finally {
      write.mockRestore()
    }
    const resumed = data(await service.resume({ groupId, providerId: 'codex', clientRequestId: nextRequest() }))
    expect(resumed.members[0]).toMatchObject({ state: 'stopped', failure: null })
    expect(await answersOf(groupId, 1)).toEqual({ codex: '先到这里' })
    expect(port.sends).toHaveLength(1)
  })

  it('rejects an unrecorded follow-up without changing the group, then accepts the same request once', async () => {
    const { groupId } = await startRunning({ providerIds: ['codex'] })
    port.finish('codex', {}, '原先的回复')
    const before = await untilStates(groupId, { codex: 'ready' })
    const input = { groupId, clientRequestId: nextRequest(), text: '改成蓝色\n再写一行', providerIds: ['codex', 'claude'] }
    const save = GroupChatStore.prototype.save
    const blocked = vi.spyOn(GroupChatStore.prototype, 'save').mockImplementation(async function (this: GroupChatStore, record) {
      if (record.rounds?.length === 2) throw Object.assign(new Error('full'), { code: 'ENOSPC' })
      await save.call(this, record)
    })
    try {
      expect(await service.followUp(input)).toMatchObject({ ok: false, error: { code: 'INSUFFICIENT_SPACE' } })
      expect(await view(groupId)).toEqual(before)
      expect(port.sends).toHaveLength(1)
    } finally {
      blocked.mockRestore()
    }
    await Promise.all([service.followUp(input), service.followUp(input)]).then((results) => results.forEach(data))
    await until(() => expect(port.sends).toHaveLength(3))
    port.finish('codex', {}, '新回复')
    port.finish('claude', {}, '也收到了')
    await untilStates(groupId, { codex: 'ready', claude: 'ready' })
    await reopen(groupId)
    expect(data(await service.followUp(input)).rounds.map(({ text }) => text)).toEqual([before.requestText, input.text])
    expect(await answersOf(groupId, 1)).toEqual({ codex: '原先的回复' })
    expect(port.sends).toHaveLength(3)
  })

  it('keeps a parallel member update while a follow-up is being saved', async () => {
    service.dispose()
    let day = 1
    service = createService({ now: () => new Date(Date.UTC(2026, 11, day)) })
    const { groupId } = await startRunning({ providerIds: ['codex', 'claude'] })
    port.finish('codex', {}, '甲')
    await untilStates(groupId, { codex: 'ready' })
    const save = GroupChatStore.prototype.save
    const interleaved = vi.spyOn(GroupChatStore.prototype, 'save').mockImplementation(async function (this: GroupChatStore, record) {
      if (day === 1 && record.rounds?.length === 2) {
        day = 2
        port.emit(port.last('claude'), { type: 'stopped', hasProgress: true })
      }
      await save.call(this, record)
    })
    try {
      const group = data(await service.followUp({ groupId, clientRequestId: nextRequest(), text: '第二轮', providerIds: ['codex'] }))
      expect(group.members[1]).toMatchObject({ round: 1, state: 'stopped' })
      expect(group.updatedAt).toBe('2026-12-02T00:00:00.000Z')
    } finally {
      interleaved.mockRestore()
    }
  })

  it('does not publish a follow-up or start a turn before its write is confirmed', async () => {
    const { groupId } = await startRunning({ providerIds: ['codex'] })
    port.finish('codex', {}, '已写入')
    const before = await untilStates(groupId, { codex: 'ready' })
    let release: () => void = () => undefined
    const gate = new Promise<void>((resolve) => { release = resolve })
    let writing = false
    const save = GroupChatStore.prototype.save
    const slow = vi.spyOn(GroupChatStore.prototype, 'save').mockImplementation(async function (this: GroupChatStore, record) {
      if (record.rounds?.length === 2) {
        writing = true
        await gate
      }
      await save.call(this, record)
    })
    const input = { groupId, clientRequestId: nextRequest(), text: '第二句', providerIds: ['codex'] }
    let acknowledged = false
    const pending = service.followUp(input).then((result) => { acknowledged = true; return result })
    try {
      await until(() => expect(writing).toBe(true))
      expect(acknowledged).toBe(false)
      expect(await view(groupId)).toEqual(before)
      expect(port.sends).toHaveLength(1)
      lease = { siteId: 'xm', userId: 8, sessionRevision: 2 }
      await service.handleAccountChange()
    } finally {
      release()
      slow.mockRestore()
    }
    expect(await pending).toMatchObject({ ok: false, error: { code: 'ACCOUNT_SWITCHED' } })
    expect(data(await service.getSnapshot()).groups).toEqual([])
    lease = { siteId: 'xm', userId: 7, sessionRevision: 3 }
    expect((await view(groupId)).members[0]).toMatchObject({ state: 'interrupted', round: 2 })
    expect(port.sends).toHaveLength(1)
  })

  it('uses the full question that produced each version even when the first turn had no file', async () => {
    const { groupId } = await startRunning({ providerIds: ['codex'] })
    port.finish('codex', {}, '先来讨论一下')
    await untilStates(groupId, { codex: 'ready' })
    const first = '第一版\n' + '甲'.repeat(230) + '保留第一版的结尾'
    const second = '下一版\n' + '乙'.repeat(230) + '保留这一次的结尾'
    for (const text of [first, second]) {
      await followUp(groupId, text, ['codex'])
      port.finish('codex', { 'text.txt': text })
      await untilStates(groupId, { codex: 'ready' })
    }
    await reopen(groupId)
    expect((await view(groupId)).members[0].versions.map(({ request }) => request)).toEqual([first, second])
    const record = JSON.parse(fs.readFileSync(path.join(root, 'data', 'xm-7', groupId, 'group.json'), 'utf8'))
    expect(record.members[0].versions).toMatchObject([{ round: 2 }, { round: 3 }])
  })

  it('replaces a failed fragment on a fresh retry instead of appending it to the new reply', async () => {
    const { groupId } = await startRunning({ providerIds: ['codex'] })
    port.emit(port.last('codex'), { type: 'text', delta: '这次失败了' })
    port.emit(port.last('codex'), { type: 'failed', hasProgress: false, failure: { code: 'NETWORK_ERROR', customerMessage: '网络中断', retryable: true } })
    await untilStates(groupId, { codex: 'failed' })
    expect(await answersOf(groupId, 1)).toEqual({ codex: '这次失败了' })
    data(await service.resume({ groupId, providerId: 'codex', clientRequestId: nextRequest() }))
    await until(() => expect(port.sends).toHaveLength(2))
    port.finish('codex', {}, '新的回复')
    expect((await untilStates(groupId, { codex: 'ready' })).members[0].answer).toBe('新的回复')
    await reopen(groupId)
    expect(await answersOf(groupId, 1)).toEqual({ codex: '新的回复' })
  })

  it('keeps a chat layout when only a member without an answer is asked again', async () => {
    const { groupId } = await startRunning({ providerIds: ['codex', 'claude'] })
    port.finish('codex', {}, '')
    port.emit(port.last('claude'), { type: 'stopped', hasProgress: false })
    expect((await untilStates(groupId, { codex: 'ready', claude: 'stopped' })).presentation).toBe('answers')
    await followUp(groupId, '接着问', ['claude'])
    expect((await view(groupId)).presentation).toBe('answers')
  })

  it('keeps an empty answer distinct from an unreadable one after another round and a restart', async () => {
    const { groupId } = await startRunning({ providerIds: ['codex'] })
    port.finish('codex', {}, '')
    await untilStates(groupId, { codex: 'ready' })
    await followUp(groupId, '下一句', ['codex'])
    port.finish('codex', {}, '新回复')
    await untilStates(groupId, { codex: 'ready' })
    await reopen(groupId)
    expect(await answersOf(groupId, 1)).toEqual({ codex: '' })
  })

  it.each([true, false])('keeps saying that a retry may cost again, also after a restart (request sent: %s)', async (sent) => {
    const { groupId } = await startRunning({ providerIds: ['codex'], folder: { kind: 'none' } })
    port.emit(port.last('codex'), {
      type: 'failed', hasProgress: false, failure: { code: 'PROVIDER_ERROR', customerMessage: '网络已断开', retryable: true },
      ...(sent ? { mayHaveCharged: true as const } : {}),
    })
    const warned = async () => (await view(groupId)).members[0].mayHaveCharged
    await untilStates(groupId, { codex: 'failed' })
    expect(await warned()).toBe(sent ? true : undefined)
    await reopen(groupId)
    expect(await warned()).toBe(sent ? true : undefined)
    data(await service.resume({ groupId, providerId: 'codex', clientRequestId: nextRequest() }))
    // 先写着「正在做」、存好盘才真的发。只等状态的话，磁盘慢时下面写完的还是上一句。
    await until(() => expect(port.sends).toHaveLength(2))
    await untilStates(groupId, { codex: 'running' })
    expect(await warned()).toBeUndefined()
    port.finish('codex', {}, '好了')
    await untilStates(groupId, { codex: 'ready' })
    expect(await warned()).toBeUndefined()
  })

  it('keeps every question with the answers it got, also after a restart', async () => {
    const { groupId } = await startRunning({ providerIds: ['dsh', 'codex'], folder: { kind: 'none' } })
    port.finish('dsh', {}, '一甲')
    port.finish('codex', {}, '一乙')
    await untilStates(groupId, { dsh: 'ready', codex: 'ready' })
    await followUp(groupId, '第二句', ['codex'])
    // 已经是聊天的，接着问的时候不换成空卡片。
    expect((await view(groupId)).presentation).toBe('answers')
    port.finish('codex', {}, '二乙')
    await untilStates(groupId, { codex: 'ready' })
    await followUp(groupId, '第三句', ['dsh', 'codex'])
    port.finish('dsh', {}, '三甲')
    port.finish('codex', {}, '三乙')
    await untilStates(groupId, { dsh: 'ready', codex: 'ready' })
    for (const restarted of [false, true]) {
      // 工具那边只记得最近一次的，还可能已经读不出来。
      if (restarted) await reopen(groupId)
      const group = data(await service.readAnswers({ groupId }))
      expect(group.rounds.map(({ number, text, members }) => [number, text, members])).toEqual([
        [1, '为花店制作官网', [{ providerId: 'dsh', end: 'ready' }, { providerId: 'codex', end: 'ready' }]],
        [2, '第二句', [{ providerId: 'codex', end: 'ready' }]],
        [3, '第三句', [{ providerId: 'dsh', end: null }, { providerId: 'codex', end: null }]],
      ])
      expect(await answersOf(groupId, 1)).toEqual({ dsh: '一甲', codex: '一乙' })
      expect(await answersOf(groupId, 2)).toEqual({ codex: '二乙' })
      expect(group.members.map(({ round, answer }) => [round, answer])).toEqual([[3, '三甲'], [3, '三乙']])
    }
    expect(await service.readRound({ groupId, round: 4 })).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } })
    data(await service.deleteGroup({ groupId }))
    expect(fs.existsSync(path.join(root, 'data', 'xm-7', groupId))).toBe(false)
  })

  it('keeps what was said before a stop, and joins what came after going on', async () => {
    const { groupId } = await startRunning({ providerIds: ['codex'], folder: { kind: 'none' } })
    port.emit(port.last('codex'), { type: 'text', delta: '前一半' })
    data(await service.stop({ groupId }))
    data(await service.resume({ groupId, providerId: 'codex', clientRequestId: nextRequest() }))
    await until(() => expect(port.sends).toHaveLength(2))
    port.finish('codex', {}, '后一半')
    await untilStates(groupId, { codex: 'ready' })
    expect(await answersOf(groupId, 1)).toEqual({ codex: '前一半\n\n后一半' })
    expect((await view(groupId)).members[0].answer).toBe('前一半\n\n后一半')
  })

  it('does not take the answer before for the one to a question that never left', async () => {
    const { groupId } = await startRunning({ providerIds: ['codex'], folder: { kind: 'none' } })
    port.storedAnswers.set(port.last('codex').conversationId, '第一份')
    port.finish('codex', {}, '第一份')
    await untilStates(groupId, { codex: 'ready' })
    port.outcome = () => ({ status: 'rejected', failure: { code: 'NETWORK_ERROR', customerMessage: '网络连接失败', retryable: true } })
    await followUp(groupId, '第二句', ['codex'])
    await untilStates(groupId, { codex: 'failed' })
    await reopen(groupId)
    expect(data(await service.readAnswers({ groupId })).members[0]).toMatchObject({ round: 2, answer: null })
    expect(await answersOf(groupId, 2)).toEqual({ codex: null })
    expect(await answersOf(groupId, 1)).toEqual({ codex: '第一份' })
  })

  it('opens a group from before the rounds were kept, and keeps the rounds from there on', async () => {
    const { groupId } = await startRunning({ providerIds: ['dsh', 'codex'], folder: { kind: 'none' } })
    port.finish('dsh', {}, '一甲')
    port.finish('codex', {}, '一乙')
    await untilStates(groupId, { dsh: 'ready', codex: 'ready' })
    await followUp(groupId, '第二句', ['codex'])
    port.finish('codex', {}, '二乙')
    await untilStates(groupId, { codex: 'ready' })
    port.storedAnswers.set(port.last('codex').conversationId, '二乙')
    await service.prepareToQuit()
    service.dispose()
    const groupRoot = path.join(root, 'data', 'xm-7', groupId)
    const file = path.join(groupRoot, 'group.json')
    const { rounds: _rounds, ...old } = JSON.parse(fs.readFileSync(file, 'utf8')) as StoredGroup
    fs.writeFileSync(file, JSON.stringify({ ...old, members: old.members.map(({ round: _round, ...member }) => member) }))
    fs.rmSync(path.join(groupRoot, 'answers'), { recursive: true })
    service = createService()
    const group = data(await service.readAnswers({ groupId }))
    expect(group.rounds.map(({ text, members }) => [text, members.map(({ providerId }) => providerId)])).toEqual([['为花店制作官网', ['dsh']], ['第二句', ['codex']]])
    expect(group.members.map(({ round, answer }) => [round, answer])).toEqual([[1, null], [2, '二乙']])
    await followUp(groupId, '第三句', ['codex'])
    expect(await answersOf(groupId, 2)).toEqual({ codex: '二乙' })
  })

  it('lets a new AI join from the original files and tells it the first request', async () => {
    folders.add('shop', { 'index.html': 'old' })
    const { groupId } = await startRunning({ folder: { kind: 'project', folderId: 'shop' }, providerIds: ['codex'] })
    port.finish('codex', { 'index.html': 'new' })
    await untilStates(groupId, { codex: 'ready' })
    data(await service.followUp({ groupId, clientRequestId: nextRequest(), text: '更简洁', providerIds: ['grok'] }))
    await until(() => expect(port.sends).toHaveLength(2))
    expect(port.last('grok').text).toBe('为花店制作官网\n\n补充要求：\n更简洁')
    expect(fs.readFileSync(path.join(port.workFolder('grok'), 'index.html'), 'utf8')).toBe('old')
  })

  it('says before sending that a new AI would get more pictures than one message can carry', async () => {
    const photos = Array.from({ length: 9 }, (_, index) => ({ attachmentId: `photo-${index + 1}`, name: `${index + 1}.jpg`, kind: 'image' as const, sizeBytes: 9 }))
    const { groupId } = await startRunning({ providerIds: ['codex'], attachments: photos.slice(0, 5) })
    port.finish('codex', { 'index.html': 'new' })
    await untilStates(groupId, { codex: 'ready' })
    const followUp = (providerIds: string[], attachments: typeof photos) => service.followUp({ groupId, clientRequestId: nextRequest(), text: '更简洁', providerIds, attachments })
    expect(await followUp(['codex', 'grok'], photos.slice(5))).toMatchObject({ ok: false, error: { customerMessage: expect.stringContaining('合计最多 8 张') } })
    expect(port.sends).toHaveLength(1)
    // 同一张又加了一次的只算一张。
    data(await followUp(['grok'], photos.slice(3, 8)))
    await until(() => expect(port.sends).toHaveLength(2))
    expect(port.last('grok').attachments.map(({ attachmentId }) => attachmentId)).toEqual(photos.slice(0, 8).map(({ attachmentId }) => attachmentId))
    port.finish('grok', { 'index.html': 'new' })
    await untilStates(groupId, { grok: 'ready' })
    data(await followUp(['codex'], photos.slice(1)))
    await until(() => expect(port.sends).toHaveLength(3))
  })

  it('says before sending that the pictures are too big together, counting the first ones for a new AI', async () => {
    const photos = Array.from({ length: 5 }, (_, index) => ({ attachmentId: `photo-${index + 1}`, name: `${index + 1}.jpg`, kind: 'image' as const, sizeBytes: 2 * 1024 ** 2 }))
    expect(await service.start(startInput({ providerIds: ['codex'], attachments: photos.slice(0, 4) }))).toMatchObject({ ok: false, error: { customerMessage: '图片合计不能超过 6 MB，请减少图片' } })
    const { groupId } = await startRunning({ providerIds: ['codex'], attachments: photos.slice(0, 2) })
    port.finish('codex', { 'index.html': 'new' })
    await untilStates(groupId, { codex: 'ready' })
    const followUp = (providerIds: string[], attachments: typeof photos) => service.followUp({ groupId, clientRequestId: nextRequest(), text: '更简洁', providerIds, attachments })
    expect(await followUp(['codex', 'grok'], photos.slice(2, 4))).toMatchObject({ ok: false, error: { customerMessage: expect.stringMatching(/还会收到最初的图片，合计不能超过 6 MB/) } })
    expect(port.sends).toHaveLength(1)
    // 原来就在的只收这一次的，不受影响。
    data(await followUp(['codex'], photos.slice(2, 4)))
    await until(() => expect(port.sends).toHaveLength(2))
  })

  it('does not take the project as it is now for the original when the list cannot be read', async () => {
    const project = folders.add('shop', { 'index.html': 'old' })
    const { groupId } = await startRunning({ folder: { kind: 'project', folderId: 'shop' }, providerIds: ['codex'] })
    port.finish('codex', { 'index.html': 'one' })
    await untilStates(groupId, { codex: 'ready' })
    await reopen(groupId)
    fs.writeFileSync(path.join(project, 'index.html'), 'mine')
    const list = path.join(root, 'data', 'xm-7', groupId, 'base.json')
    const away = `${list}.away`
    fs.renameSync(list, away)
    data(await service.followUp({ groupId, clientRequestId: nextRequest(), text: '再改', providerIds: ['codex'] }))
    await untilStates(groupId, { codex: 'failed' })
    expect(fs.existsSync(list)).toBe(false)
    expect(port.sends).toHaveLength(1)
    fs.renameSync(away, list)
    expect(data(await service.previewAdoption({ groupId, providerId: 'codex', version: 1 })).conflicts).toMatchObject([{ reason: 'edited' }])
  })

  it('points at the stored version that a follow-up came back to', async () => {
    const { groupId } = await startRunning({ providerIds: ['codex'] })
    port.finish('codex', { a: 'one' })
    await untilStates(groupId, { codex: 'ready' })
    for (const [text, version] of [['二', null], ['改回二', 1]] as const) {
      if (version !== null) data(await service.selectVersion({ groupId, providerId: 'codex', version }))
      const sent = port.sends.length
      data(await service.followUp({ groupId, clientRequestId: nextRequest(), text, providerIds: ['codex'] }))
      await until(() => expect(port.sends).toHaveLength(sent + 1))
      port.finish('codex', { a: 'two' })
      await untilStates(groupId, { codex: 'ready' })
    }
    expect((await view(groupId)).members[0]).toMatchObject({ currentVersion: 2, versions: [{ number: 1 }, { number: 2 }] })
  })

  it('only saves again when the app quit while saving a finished result', async () => {
    const { groupId } = await startRunning({ providerIds: ['codex'] })
    const file = path.join(root, 'data', 'xm-7', groupId, 'group.json')
    const record = JSON.parse(fs.readFileSync(file, 'utf8'))
    fs.writeFileSync(path.join(port.workFolder('codex'), 'a'), '1')
    await service.prepareToQuit()
    fs.writeFileSync(file, JSON.stringify({ ...record, members: [{ ...record.members[0], state: 'running', resultUnsaved: true }] }))
    service = createService()
    await untilStates(groupId, { codex: 'interrupted' })
    data(await service.resume({ groupId, providerId: 'codex', clientRequestId: nextRequest() }))
    expect((await untilStates(groupId, { codex: 'ready' })).members[0].versions).toHaveLength(1)
    expect(port.sends).toHaveLength(1)
  })

  it('saves a finished result again without paying for another turn', async () => {
    const { groupId } = await startRunning({ providerIds: ['codex'] })
    const copy = fs.promises.copyFile
    const full = vi.spyOn(fs.promises, 'copyFile').mockRejectedValue(Object.assign(new Error('full'), { code: 'ENOSPC' }))
    port.finish('codex', { a: '1' })
    await untilStates(groupId, { codex: 'failed' })
    full.mockRestore()
    expect(fs.promises.copyFile).toBe(copy)
    data(await service.resume({ groupId, providerId: 'codex', clientRequestId: nextRequest() }))
    expect((await untilStates(groupId, { codex: 'ready' })).members[0].versions).toHaveLength(1)
    expect(port.sends).toHaveLength(1)
  })

  it('refuses a follow-up to an AI that is still working', async () => {
    const { groupId } = await startRunning()
    expect(await service.followUp({ groupId, clientRequestId: nextRequest(), text: 'x', providerIds: ['codex'] })).toMatchObject({ ok: false, error: { code: 'MEMBER_BUSY' } })
  })

  it('orders preview pages with the home page first and ignores untouched sites', () => {
    expect(listPreviewPages(['about.html', 'docs/index.html', 'index.html'], ['a.css'])).toEqual(['index.html', 'about.html', 'docs/index.html'])
    expect(listPreviewPages(['index.html'], ['价目表.xlsx'])).toEqual([])
  })
})

describe('writing a version into the project', () => {
  async function twoVersions(extra: Record<string, string> = {}) {
    const project = folders.add('shop', { 'index.html': 'old', 'photo.jpg': 'p' })
    const { groupId } = await startRunning({ folder: { kind: 'project', folderId: 'shop' }, providerIds: ['codex', 'claude'] })
    port.finish('codex', { 'index.html': 'codex', ...extra })
    port.finish('claude', { 'index.html': 'claude', 'photo.jpg': null })
    await untilStates(groupId, { codex: 'ready', claude: 'ready' })
    return { project, groupId, page: path.join(project, 'index.html') }
  }

  it('leaves the project and the adoption intact until the customer confirms the undo preview', async () => {
    const { groupId, page, project } = await twoVersions({ 'extra.css': 'new', 'notes.txt': 'draft' })
    data(await adoptVersion(groupId, 'codex'))
    const notes = path.join(project, 'notes.txt')
    fs.writeFileSync(notes, 'mine')
    const result = await service.undoAdoption({ groupId })
    expect(fs.readFileSync(page, 'utf8')).toBe('codex')
    expect(fs.existsSync(path.join(project, 'extra.css'))).toBe(true)
    expect(result).toMatchObject({ ok: false, error: { code: 'PREVIEW_EXPIRED' } })
    const preview = data(await service.previewUndo({ groupId }))
    expect(preview).toMatchObject({ groupId, restore: ['index.html'], remove: ['extra.css'], kept: ['notes.txt'], blocked: [] })
    expect(JSON.stringify(preview)).not.toContain(JSON.stringify(project).slice(1, -1))
    expect(fs.readFileSync(page, 'utf8')).toBe('codex')
    expect(fs.existsSync(path.join(project, 'extra.css'))).toBe(true)
    expect((await view(groupId)).adoption?.providerId).toBe('codex')
    const input = { groupId, previewId: preview.previewId }
    expect(data(await service.undoAdoption(input))).toMatchObject({ restored: 2, removed: 1, kept: ['notes.txt'], blocked: [], group: { adoption: null } })
    expect(fs.readFileSync(page, 'utf8')).toBe('old')
    expect(fs.existsSync(path.join(project, 'extra.css'))).toBe(false)
    expect(fs.readFileSync(notes, 'utf8')).toBe('mine')
    expect(await service.undoAdoption(input)).toMatchObject({ ok: false, error: { code: 'PREVIEW_EXPIRED' } })
  })

  it('requires a fresh confirmation if even one file changed after the undo preview', async () => {
    const { project, groupId, page } = await twoVersions({ 'new.css': 'new' })
    data(await adoptVersion(groupId, 'codex'))
    const { previewId } = data(await service.previewUndo({ groupId }))
    const extra = path.join(project, 'new.css')
    fs.writeFileSync(extra, 'mine')
    expect(await service.undoAdoption({ groupId, previewId })).toMatchObject({ ok: false, error: { code: 'PREVIEW_EXPIRED' } })
    expect(fs.readFileSync(page, 'utf8')).toBe('codex')
    const next = data(await service.previewUndo({ groupId }))
    expect(next).toMatchObject({ restore: ['index.html'], remove: [], kept: ['new.css'] })
    fs.writeFileSync(extra, 'new')
    expect(await service.undoAdoption({ groupId, previewId: next.previewId })).toMatchObject({ ok: false, error: { code: 'PREVIEW_EXPIRED' } })
    expect(fs.readFileSync(extra, 'utf8')).toBe('new')
    expect(fs.readFileSync(page, 'utf8')).toBe('codex')
  })

  it('asks again when the folder cleanup list changes without changing any file', async () => {
    const { project, groupId, page } = await twoVersions({ 'pages/new.css': 'new' })
    data(await adoptVersion(groupId, 'codex'))
    const pages = path.join(project, 'pages')
    fs.unlinkSync(path.join(pages, 'new.css'))
    const first = data(await service.previewUndo({ groupId }))
    expect(first).toMatchObject({ remove: [], removeDirectories: ['pages'] })
    fs.renameSync(pages, path.join(project, 'other'))
    fs.mkdirSync(pages)
    expect(await service.undoAdoption({ groupId, previewId: first.previewId })).toMatchObject({ ok: false, error: { code: 'PREVIEW_EXPIRED' } })
    expect(fs.readFileSync(page, 'utf8')).toBe('codex')
    const next = data(await service.previewUndo({ groupId }))
    expect(next.removeDirectories).toBeUndefined()
    expect(data(await service.undoAdoption({ groupId, previewId: next.previewId }))).toMatchObject({ restored: 1, removedDirectories: 0 })
    expect(fs.readdirSync(pages)).toEqual([])
  })

  it('does not let a confirmation undo another version, a new login or the preceding write', async () => {
    const { groupId, page } = await twoVersions()
    data(await adoptVersion(groupId, 'codex'))
    const first = data(await service.previewUndo({ groupId }))
    data(await adoptVersion(groupId, 'claude'))
    expect(await service.undoAdoption({ groupId, previewId: first.previewId })).toMatchObject({ ok: false, error: { code: 'PREVIEW_EXPIRED' } })
    const next = data(await service.previewUndo({ groupId }))
    lease = { siteId: 'xm', userId: 7, sessionRevision: 2 }
    await service.handleAccountChange()
    expect(await service.undoAdoption({ groupId, previewId: next.previewId })).toMatchObject({ ok: false, error: { code: 'PREVIEW_EXPIRED' } })
    expect(fs.readFileSync(page, 'utf8')).toBe('claude')
    const { previewId } = data(await service.previewUndo({ groupId }))
    const twice = await Promise.all([service.undoAdoption({ groupId, previewId }), service.undoAdoption({ groupId, previewId })])
    expect(twice.filter((result) => result.ok)).toHaveLength(1)
    expect(fs.readFileSync(page, 'utf8')).toBe('codex')
  })

  it('writes the chosen one when two changed the same file, then switches and undoes in order', async () => {
    const { project, groupId, page } = await twoVersions()
    expect(data(await adoptVersion(groupId, 'codex')).adoption).toEqual({ providerId: 'codex', version: 1 })
    expect(fs.readFileSync(page, 'utf8')).toBe('codex')
    expect(data(await adoptVersion(groupId, 'claude')).adoption?.providerId).toBe('claude')
    expect(fs.readFileSync(page, 'utf8')).toBe('claude')
    expect(fs.existsSync(path.join(project, 'photo.jpg'))).toBe(true)
    expect(data(await undoAsShown(groupId)).group.adoption?.providerId).toBe('codex')
    expect(fs.readFileSync(page, 'utf8')).toBe('codex')
    expect(data(await undoAsShown(groupId)).group.adoption).toBeNull()
    expect(fs.readFileSync(page, 'utf8')).toBe('old')
    expect(await undoAsShown(groupId)).toMatchObject({ ok: false, error: { code: 'ADOPTION_NOT_FOUND' } })
  })

  it('records the chosen version when the project already has the same files, and can take it back', async () => {
    const { groupId, page } = await twoVersions()
    fs.writeFileSync(page, 'codex')
    const preview = data(await service.previewAdoption({ groupId, providerId: 'codex', version: 1 }))
    expect(preview).toMatchObject({ added: [], modified: [], conflicts: [], deletions: [] })
    expect(data(await service.adopt({ previewId: preview.previewId })).adoption).toEqual({ providerId: 'codex', version: 1 })
    expect(data(await undoAsShown(groupId)).group.adoption).toBeNull()
    expect(fs.readFileSync(page, 'utf8')).toBe('codex')
  })

  it('never overwrites a file the customer changed meanwhile', async () => {
    const { groupId, page } = await twoVersions()
    fs.writeFileSync(page, 'mine')
    const preview = data(await service.previewAdoption({ groupId, providerId: 'codex', version: 1 }))
    expect(preview.conflicts).toMatchObject([{ relativePath: 'index.html', reason: 'edited' }])
    data(await service.adopt({ previewId: preview.previewId }))
    expect(fs.readFileSync(page, 'utf8')).toBe('mine')
  })

  it('asks again when files changed after the customer looked, and uses a confirmation once', async () => {
    const { groupId, page } = await twoVersions()
    const preview = data(await service.previewAdoption({ groupId, providerId: 'codex', version: 1 }))
    fs.writeFileSync(page, 'mine')
    for (let attempt = 0; attempt < 2; attempt += 1) {
      expect(await service.adopt({ previewId: preview.previewId })).toMatchObject({ ok: false, error: { code: 'PREVIEW_EXPIRED' } })
    }
    expect(fs.readFileSync(page, 'utf8')).toBe('mine')
  })

  it('requires a new preview after sign-in expires even if the same person comes back', async () => {
    const { groupId, page } = await twoVersions()
    const { previewId } = data(await service.previewAdoption({ groupId, providerId: 'codex', version: 1 }))
    lease = null
    await service.handleAccountChange()
    lease = { siteId: 'xm', userId: 7, sessionRevision: 2 }
    expect(await service.adopt({ previewId })).toMatchObject({ ok: false, error: { code: 'PREVIEW_EXPIRED' } })
    expect(fs.readFileSync(page, 'utf8')).toBe('old')
    expect(data(await adoptVersion(groupId, 'codex')).adoption).toEqual({ providerId: 'codex', version: 1 })
  })

  it('does not recreate an expired preview when the folder check finishes late', async () => {
    const { groupId } = await twoVersions()
    let release!: () => void
    const waiting = new Promise<void>((resolve) => { release = resolve })
    const lookup = vi.spyOn(folders, 'resolve').mockImplementationOnce(async (id) => {
      await waiting
      return folders.known.get(id) ?? null
    })
    const pending = service.previewAdoption({ groupId, providerId: 'codex', version: 1 })
    await until(() => expect(lookup).toHaveBeenCalled())
    lease = null
    await service.handleAccountChange()
    lease = { siteId: 'xm', userId: 7, sessionRevision: 2 }
    release()
    expect(await pending).toMatchObject({ ok: false, error: { code: 'ACCOUNT_SWITCHED' } })
  })

  it('creates the folder only when a version is written', async () => {
    const { groupId } = await startRunning({ providerIds: ['codex'] })
    port.finish('codex', { 'index.html': 'x' })
    await untilStates(groupId, { codex: 'ready' })
    expect(folders.known.size).toBe(0)
    const group = data(await adoptVersion(groupId, 'codex'))
    expect(group.folder).toMatchObject({ kind: 'project', name: '花店官网' })
    const folder = [...folders.known.values()][0].path
    expect(fs.readFileSync(path.join(folder, 'index.html'), 'utf8')).toBe('x')
  })

  it('creates one folder even when two versions were looked at before the first write', async () => {
    const { groupId } = await startRunning({ providerIds: ['codex', 'claude'] })
    port.finish('codex', { a: 'codex' })
    port.finish('claude', { a: 'claude' })
    await untilStates(groupId, { codex: 'ready', claude: 'ready' })
    const [first, second] = [
      data(await service.previewAdoption({ groupId, providerId: 'codex', version: 1 })),
      data(await service.previewAdoption({ groupId, providerId: 'claude', version: 1 })),
    ]
    data(await service.adopt({ previewId: first.previewId }))
    expect(await service.adopt({ previewId: second.previewId })).toMatchObject({ ok: false, error: { code: 'PREVIEW_EXPIRED' } })
    expect(folders.known.size).toBe(1)
  })

  it('reports a write that failed, with the files it could not put back', async () => {
    const project = folders.add('shop', { 'a.html': 'old', 'b.html': 'old' })
    const { groupId } = await startRunning({ folder: { kind: 'project', folderId: 'shop' }, providerIds: ['codex'] })
    port.finish('codex', { 'a.html': 'new', 'b.html': 'new' })
    await untilStates(groupId, { codex: 'ready' })
    const updates: { writePercent: number | null; unrestoredFiles: readonly string[] }[] = []
    const unsubscribe = service.subscribe((event) => { if (event.type === 'group-updated') updates.push(event.group) })
    const real = fs.promises.rename
    let stuck = false
    const busy = vi.spyOn(fs.promises, 'rename').mockImplementation(async (from, to) => {
      if (String(to) === path.join(project, 'b.html')) stuck = true
      if (stuck && String(to).startsWith(project + path.sep)) throw Object.assign(new Error('in use'), { code: 'EBUSY' })
      return real(from, to)
    })
    try {
      expect((await adoptVersion(groupId, 'codex')).ok).toBe(false)
    } finally {
      busy.mockRestore()
      unsubscribe()
    }
    expect(updates.at(-1)).toMatchObject({ writePercent: null, unrestoredFiles: ['a.html'] })
    expect(fs.readFileSync(path.join(project, 'a.html'), 'utf8')).toBe('new')
  })

  it('asks where to put it when the group has no folder', async () => {
    const { groupId } = await startRunning({ providerIds: ['codex'], folder: { kind: 'none' } })
    port.finish('codex', { 'index.html': 'x' })
    await untilStates(groupId, { codex: 'ready' })
    expect(await service.previewAdoption({ groupId, providerId: 'codex', version: 1 })).toMatchObject({ ok: false, error: { customerMessage: '请选择保存位置' } })
    const project = folders.add('shop', { 'index.html': 'customer' })
    const preview = data(await service.previewAdoption({ groupId, providerId: 'codex', version: 1, destination: { kind: 'project', folderId: 'shop' } }))
    expect(preview.conflicts).toMatchObject([{ reason: 'exists' }])
    expect(data(await service.adopt({ previewId: preview.previewId })).folder.folderId).toBe('shop')
    expect(fs.readFileSync(path.join(project, 'index.html'), 'utf8')).toBe('customer')
  })

  it('remembers which project it wrote to when the last record could not be saved', async () => {
    const { groupId } = await startRunning({ providerIds: ['codex'], folder: { kind: 'none' } })
    port.finish('codex', { 'index.html': 'x' })
    await untilStates(groupId, { codex: 'ready' })
    const project = folders.add('shop', { other: 'y' })
    folders.add('another', { 'index.html': 'x' })
    const preview = data(await service.previewAdoption({ groupId, providerId: 'codex', version: 1, destination: { kind: 'project', folderId: 'shop' } }))
    const { rename } = fs.promises
    const failing = vi.spyOn(fs.promises, 'rename').mockImplementation(async (from, to) => {
      if (String(to).endsWith('group.json') && fs.existsSync(path.join(project, 'index.html'))) throw Object.assign(new Error('full'), { code: 'ENOSPC' })
      await rename(from, to)
    })
    try {
      data(await service.adopt({ previewId: preview.previewId }))
    } finally {
      failing.mockRestore()
    }
    service = createService()
    expect((await view(groupId)).folder).toMatchObject({ kind: 'project', folderId: 'shop' })
    // 换不了别的项目：那里同样内容的文件是客户自己的，不能拿上一个项目的账本去认。
    const next = data(await service.previewAdoption({ groupId, providerId: 'codex', version: 1, destination: { kind: 'project', folderId: 'another' } }))
    expect(next.folderName).toBe('shop')
  })

  it('finishes the books after a restart between writing and recording', async () => {
    const { groupId, page } = await twoVersions()
    data(await adoptVersion(groupId, 'codex'))
    const file = path.join(root, 'data', 'xm-7', groupId, 'group.json')
    const record = JSON.parse(fs.readFileSync(file, 'utf8'))
    fs.writeFileSync(file, JSON.stringify({ ...record, pendingAdoption: record.adoptions[0], adoptions: [], ledger: { written: {}, settled: {} } }))
    service = createService()
    expect((await view(groupId)).adoption?.providerId).toBe('codex')
    data(await undoAsShown(groupId))
    expect(fs.readFileSync(page, 'utf8')).toBe('old')
  })

  /** 两个文件只写了一个。全写完的不算写到一半。 */
  async function powerCut() {
    const { project, groupId, page } = await twoVersions({ 'extra.css': 'new' })
    data(await adoptVersion(groupId, 'codex'))
    fs.rmSync(path.join(project, 'extra.css'))
    const groupRoot = path.join(root, 'data', 'xm-7', groupId)
    const record = JSON.parse(fs.readFileSync(path.join(groupRoot, 'group.json'), 'utf8'))
    const [adoption] = record.adoptions
    fs.writeFileSync(path.join(groupRoot, 'group.json'), JSON.stringify({ ...record, pendingAdoption: adoption, adoptions: [] }))
    const journalFile = path.join(groupRoot, 'adoptions', adoption.adoptionId, 'journal.json')
    fs.writeFileSync(journalFile, JSON.stringify({ ...JSON.parse(fs.readFileSync(journalFile, 'utf8')), phase: 'applying' }))
    return { project, groupId, page, groupRoot }
  }

  it('puts files back after losing power halfway', async () => {
    const { groupId, page } = await powerCut()
    service = createService()
    expect((await view(groupId)).adoption).toBeNull()
    await until(() => expect(fs.readFileSync(page, 'utf8')).toBe('old'))
  })

  it('keeps the only backup until everything is back', async () => {
    const { project, groupId, page, groupRoot } = await powerCut()
    const away = `${project}-unplugged`
    fs.renameSync(project, away)
    service = createService()
    await until(async () => expect((await view(groupId)).unrestoredFiles).toEqual(['extra.css', 'index.html']))
    expect((await service.deleteGroup({ groupId })).ok).toBe(false)
    expect((await undoAsShown(groupId)).ok).toBe(false)
    expect(fs.existsSync(path.join(groupRoot, 'adoptions'))).toBe(true)
    fs.renameSync(away, project)
    const real = fs.promises.rename
    const busy = vi.spyOn(fs.promises, 'rename').mockImplementation(async (from, to) => {
      if (String(to) === page) throw Object.assign(new Error('in use'), { code: 'EBUSY' })
      return real(from, to)
    })
    try {
      const preview = await service.previewAdoption({ groupId, providerId: 'claude', version: 1 })
      if (preview.ok) expect((await service.adopt({ previewId: preview.data.previewId })).ok).toBe(false)
      expect(fs.readFileSync(page, 'utf8')).toBe('codex')
      expect((await view(groupId)).unrestoredFiles).toEqual(['index.html'])
    } finally {
      busy.mockRestore()
    }
    expect(data(await undoAsShown(groupId)).group).toMatchObject({ unrestoredFiles: [], adoption: null })
    expect(fs.readFileSync(page, 'utf8')).toBe('old')
    data(await service.deleteGroup({ groupId }))
  })

  it.each([1, 2])('keeps all %i busy originals recoverable when undo restores nothing', async (count) => {
    const { groupId, project, page } = await twoVersions(count === 1 ? {} : { 'photo.jpg': 'new photo' })
    data(await adoptVersion(groupId, 'codex'))
    const names = ['index.html', 'photo.jpg'].slice(0, count)
    const files = names.map((name) => path.join(project, name))
    const rename = fs.promises.rename
    const busy = vi.spyOn(fs.promises, 'rename').mockImplementation(async (from, to) => {
      if (files.includes(String(to))) throw Object.assign(new Error('in use'), { code: 'EBUSY' })
      return rename(from, to)
    })
    try {
      const result = data(await undoAsShown(groupId))
      expect(result.restored).toBe(0)
      expect([...result.blocked].sort()).toEqual(names)
      expect(result.group).toMatchObject({ undoPending: true, unrestoredReason: 'busy', unrestoredFiles: result.blocked })
      await reopen(groupId)
      expect(data(await service.previewDeletion({ groupId })).unrestoredFiles).toEqual(names)
      expect(await view(groupId)).toMatchObject({ undoPending: true, unrestoredReason: 'busy', unrestoredFiles: result.blocked })
      expect(await service.deleteGroup({ groupId })).toMatchObject({ ok: false, error: { code: 'STORAGE_FAILED' } })
      expect(fs.readFileSync(page, 'utf8')).toBe('codex')
    } finally {
      busy.mockRestore()
    }
    expect(data(await undoAsShown(groupId))).toMatchObject({ restored: count, group: { unrestoredFiles: [], adoption: null } })
    expect(fs.readFileSync(page, 'utf8')).toBe('old')
    expect(fs.readFileSync(path.join(project, 'photo.jpg'), 'utf8')).toBe('p')
    data(await service.deleteGroup({ groupId }))
  })

  it('keeps a partially undone adoption visible and protects its backup until the busy file is restored', async () => {
    const { groupId, project, page } = await twoVersions({ 'extra.css': 'new' })
    data(await adoptVersion(groupId, 'codex'))
    const { previewId } = data(await service.previewUndo({ groupId }))
    const rename = fs.promises.rename
    const busy = vi.spyOn(fs.promises, 'rename').mockImplementation(async (from, to) => {
      if (String(to) === page) throw Object.assign(new Error('in use'), { code: 'EBUSY' })
      return rename(from, to)
    })
    try {
      const result = data(await service.undoAdoption({ groupId, previewId }))
      expect(result).toMatchObject({ restored: 1, blocked: ['index.html'] })
      expect(fs.existsSync(path.join(project, 'extra.css'))).toBe(false)
      const notice = { unrestoredFiles: ['index.html'], unrestoredReason: 'busy', unrestoredNoticeId: expect.any(String) }
      expect(result.group).toMatchObject(notice)
      await reopen(groupId)
      expect(data(await service.previewDeletion({ groupId })).unrestoredFiles).toEqual(['index.html'])
      await until(async () => expect(await view(groupId)).toMatchObject(notice))
      expect(data(await service.previewDeletion({ groupId })).unrestoredFiles).toEqual(['index.html'])
      expect(await service.deleteGroup({ groupId })).toMatchObject({ ok: false, error: { code: 'STORAGE_FAILED' } })
      expect(fs.readFileSync(page, 'utf8')).toBe('codex')
    } finally {
      busy.mockRestore()
    }
    expect(data(await undoAsShown(groupId)).group).toMatchObject({ unrestoredFiles: [], adoption: null })
    expect(fs.readFileSync(page, 'utf8')).toBe('old')
    data(await service.deleteGroup({ groupId }))
  })

  it('requires another preview for a backup that was already unreadable before a partial undo', async () => {
    const { groupId, page } = await twoVersions({ 'extra.css': 'new' })
    data(await adoptVersion(groupId, 'codex'))
    const records = path.join(root, 'data', 'xm-7', groupId, 'adoptions')
    const folder = path.join(records, fs.readdirSync(records)[0], 'backup')
    const backup = path.join(folder, fs.readdirSync(folder)[0])
    fs.renameSync(backup, backup + '.away')
    const preview = data(await service.previewUndo({ groupId }))
    expect(preview.blocked).toEqual(['index.html'])
    const result = data(await service.undoAdoption({ groupId, previewId: preview.previewId }))
    expect(result).toMatchObject({ restored: 1, blocked: ['index.html'], group: { unrestoredFiles: ['index.html'], unrestoredNoticeId: null } })
    fs.renameSync(backup + '.away', backup)
    await reopen(groupId)
    await until(async () => expect((await view(groupId)).unrestoredFiles).toEqual(['index.html']))
    expect(data(await service.previewDeletion({ groupId })).unrestoredFiles).toEqual(['index.html'])
    expect((await service.deleteGroup({ groupId })).ok).toBe(false)
    expect(fs.readFileSync(page, 'utf8')).toBe('codex')
    const next = data(await service.previewUndo({ groupId }))
    expect(next.restore).toEqual(['index.html'])
    expect(data(await service.undoAdoption({ groupId, previewId: next.previewId })).group.unrestoredFiles).toEqual([])
    expect(fs.readFileSync(page, 'utf8')).toBe('old')
  })

  it('finishes an undo that lost power halfway', async () => {
    const { project, groupId, page } = await twoVersions({ 'extra.css': 'new' })
    data(await adoptVersion(groupId, 'codex'))
    fs.rmSync(path.join(project, 'extra.css'))
    const adoptions = path.join(root, 'data', 'xm-7', groupId, 'adoptions')
    const file = path.join(adoptions, fs.readdirSync(adoptions)[0], 'journal.json')
    fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, 'utf8')), phase: 'undoing' }))
    service = createService()
    await until(async () => expect((await view(groupId)).adoption).toBeNull())
    expect(fs.readFileSync(page, 'utf8')).toBe('old')
  })

  it('can undo again after a file was in use', async () => {
    const { groupId, page } = await twoVersions()
    data(await adoptVersion(groupId, 'codex'))
    const rename = fs.promises.rename
    const busy = vi.spyOn(fs.promises, 'rename').mockImplementation(async (from, to) => {
      if (String(to) === page) throw Object.assign(new Error('in use'), { code: 'EBUSY' })
      return rename(from, to)
    })
    expect(data(await undoAsShown(groupId))).toMatchObject({ blocked: ['index.html'], group: { adoption: { providerId: 'codex' } } })
    busy.mockRestore()
    expect(data(await undoAsShown(groupId))).toMatchObject({ blocked: [], group: { adoption: null } })
    expect(fs.readFileSync(page, 'utf8')).toBe('old')
  })
})

describe('after a restart', () => {
  it('retries a prepared follow-up with the same words and references', async () => {
    const { groupId } = await startRunning({ providerIds: ['codex', 'claude'] })
    port.finish('codex', { a: '1' })
    port.finish('claude', { b: 'pink' })
    await untilStates(groupId, { codex: 'ready', claude: 'ready' })
    port.outcome = () => ({ status: 'rejected', failure: { code: 'NETWORK_ERROR', customerMessage: '网络连接失败', retryable: true } })
    data(await service.followUp({ groupId, clientRequestId: nextRequest(), text: '换配色', providerIds: ['codex'], references: [{ providerId: 'claude', version: 1 }] }))
    await untilStates(groupId, { codex: 'failed' })
    const words = port.last('codex').text
    port.outcome = null
    await reopen(groupId)
    data(await service.resume({ groupId, providerId: 'codex', clientRequestId: nextRequest() }))
    await until(() => expect(port.sends).toHaveLength(4))
    expect(port.last('codex').text).toBe(words)
    expect(fs.existsSync(path.join(port.workFolder('codex'), '_xingmang_reference/claude-1/b'))).toBe(true)
  })

  it('marks unfinished work, sends nothing, and reads answers from the tool', async () => {
    const { groupId } = await startRunning()
    port.finish('dsh', { a: '1' }, '做好了')
    await untilStates(groupId, { dsh: 'ready' })
    await reopen(groupId)
    const group = await untilStates(groupId, { dsh: 'ready', codex: 'interrupted', claude: 'interrupted' })
    // 消息中心靠它报「未完成」。
    expect(group.members.every(({ finishedAt }) => finishedAt !== undefined)).toBe(true)
    expect(port.sends).toHaveLength(3)
    expect(group.members[0].answer).toBeNull()
    port.storedAnswers.set(port.last('dsh').conversationId, '做好了')
    expect(data(await service.readAnswers({ groupId })).members[0].answer).toBe('做好了')
  })

  it('keeps working when one record is damaged, and says so', async () => {
    const first = await startRunning({ providerIds: ['codex'] })
    fs.mkdirSync(path.join(root, 'data', 'xm-7', 'aaaaaaaaaaaa'))
    fs.writeFileSync(path.join(root, 'data', 'xm-7', 'aaaaaaaaaaaa', 'group.json'), '{')
    await reopen(first.groupId)
    const snapshot = data(await service.getSnapshot())
    expect(snapshot.unreadable).toBe(1)
    expect(snapshot.groups.map((group) => group.groupId)).toEqual([first.groupId])
  })

  it('keeps the request when it was stopped before the send was confirmed', async () => {
    let settleSend: (outcome: { status: 'unknown' }) => void = () => undefined
    port.outcome = () => new Promise((resolve) => { settleSend = resolve })
    const photo = { attachmentId: 'photo-1', name: '花.jpg', kind: 'image', sizeBytes: 9 }
    const { groupId } = data(await service.start(startInput({ providerIds: ['codex'], attachments: [photo] })))
    await until(() => expect(port.sends).toHaveLength(1))
    vi.spyOn(port, 'stop').mockResolvedValue({ closed: true })
    data(await service.stop({ groupId }))
    settleSend({ status: 'unknown' })
    expect((await untilStates(groupId, { codex: 'stopped' })).members[0].failure?.code).toBe('SEND_UNCONFIRMED')
    port.outcome = null
    data(await service.resume({ groupId, providerId: 'codex', clientRequestId: nextRequest() }))
    await until(() => expect(port.sends).toHaveLength(2))
    expect(port.last('codex').text).toMatch(/^为花店制作官网\n\n这段话可能已经发过一次。/)
    expect(port.last('codex').attachments).toHaveLength(1)
  })

  it('keeps the request when the app quit just before it was sent', async () => {
    let quit = false
    port.outcome = () => quit ? { status: 'accepted', turnId: 'late' } : new Promise(() => undefined)
    const photo = { attachmentId: 'photo-1', name: '花.jpg', kind: 'image', sizeBytes: 9 }
    const { groupId } = data(await service.start(startInput({ providerIds: ['codex'], attachments: [photo] })))
    await until(() => expect(port.sends).toHaveLength(1))
    await reopen(groupId, false)
    quit = true
    expect((await untilStates(groupId, { codex: 'interrupted' })).members[0].failure?.code).toBe('SEND_UNCONFIRMED')
    data(await service.resume({ groupId, providerId: 'codex', clientRequestId: nextRequest() }))
    await until(() => expect(port.sends).toHaveLength(2))
    expect(port.last('codex').text).toMatch(/^为花店制作官网\n\n这段话可能已经发过一次。/)
    expect(port.last('codex').attachments).toEqual([photo])
  })

  it('still recognises a repeated click', async () => {
    const input = startInput({ providerIds: ['codex'] })
    const { groupId } = data(await service.start(input))
    await untilStates(groupId, { codex: 'running' })
    await reopen(groupId)
    expect(data(await service.start(input)).groupId).toBe(groupId)
    expect(port.sends).toHaveLength(1)
  })
})

describe('deleting', () => {
  it('says what would be lost, refuses while running, and leaves the project alone', async () => {
    const project = folders.add('shop', { a: 'old' })
    const { groupId } = await startRunning({ folder: { kind: 'project', folderId: 'shop' }, providerIds: ['codex'] })
    expect(await service.deleteGroup({ groupId })).toMatchObject({ ok: false, error: { code: 'MEMBER_BUSY' } })
    port.finish('codex', { a: 'new' })
    await untilStates(groupId, { codex: 'ready' })
    const preview = data(await service.previewDeletion({ groupId }))
    expect(preview.unusedVersions).toEqual([{ providerId: 'codex', version: 1 }])
    expect(preview.totalBytes).toBeGreaterThan(0)
    data(await service.deleteGroup({ groupId }))
    expect(data(await service.getSnapshot()).groups).toEqual([])
    expect(fs.existsSync(path.join(root, 'data', 'xm-7', groupId))).toBe(false)
    expect(fs.readFileSync(path.join(project, 'a'), 'utf8')).toBe('old')
  })

  async function finished() {
    const { groupId } = await startRunning({ providerIds: ['codex'] })
    port.finish('codex', { a: '1' })
    await untilStates(groupId, { codex: 'ready' })
    return { groupId, groupRoot: path.join(root, 'data', 'xm-7', groupId) }
  }

  it('lets go of the folder first, and deletes nothing when a tool will not', async () => {
    const { groupId, groupRoot } = await finished()
    port.confirmCloses = false
    expect(await service.deleteGroup({ groupId })).toMatchObject({ ok: false, error: { code: 'MEMBER_BUSY' } })
    expect(fs.existsSync(path.join(groupRoot, 'group.json'))).toBe(true)
    port.confirmCloses = true
    data(await service.deleteGroup({ groupId }))
    expect(port.closes).toHaveLength(2)
  })

  it('keeps the whole group when its folder is in use, and it still works', async () => {
    const { groupId, groupRoot } = await finished()
    const rename = fs.promises.rename
    const busy = vi.spyOn(fs.promises, 'rename').mockImplementation(async (from, to) => {
      if (String(from) === groupRoot) throw Object.assign(new Error('in use'), { code: 'EBUSY' })
      return rename(from, to)
    })
    try {
      expect(await service.deleteGroup({ groupId })).toMatchObject({ ok: false, error: { code: 'FILE_IN_USE' } })
    } finally {
      busy.mockRestore()
    }
    expect(data(await service.describeVersion({ groupId, providerId: 'codex', version: 1 })).files).toHaveLength(1)
    data(await service.followUp({ groupId, clientRequestId: nextRequest(), text: '再改', providerIds: ['codex'] }))
    await until(() => expect(port.sends).toHaveLength(2))
  })

  it('finishes an interrupted removal at the next start', async () => {
    const { groupId } = await finished()
    const leftover = path.join(root, 'data', 'xm-7', '.removed-aaaaaaaaaaaa-1')
    fs.mkdirSync(leftover)
    fs.writeFileSync(path.join(leftover, 'a'), 'x')
    await reopen(groupId)
    expect(data(await service.getSnapshot())).toMatchObject({ unreadable: 0, groups: [{ groupId }] })
    await until(() => expect(fs.existsSync(leftover)).toBe(false))
  })

  it('sends nothing while a group is being deleted', async () => {
    const { groupId, groupRoot } = await finished()
    port.finish('codex', {})
    const rename = fs.promises.rename
    let release: () => void = () => undefined
    let waiting = false
    const slow = vi.spyOn(fs.promises, 'rename').mockImplementation(async (from, to) => {
      if (String(from) === groupRoot) {
        waiting = true
        await new Promise<void>((resolve) => { release = resolve })
      }
      return rename(from, to)
    })
    try {
      const deleting = service.deleteGroup({ groupId })
      await until(() => expect(waiting).toBe(true))
      expect((await service.followUp({ groupId, clientRequestId: nextRequest(), text: '再改', providerIds: ['codex'] })).ok).toBe(false)
      expect((await service.resume({ groupId, providerId: 'codex', clientRequestId: nextRequest() })).ok).toBe(false)
      release()
      data(await deleting)
      expect(port.sends).toHaveLength(1)
    } finally {
      slow.mockRestore()
    }
  })

  it('measures a group while its files keep changing', async () => {
    const { groupId } = await startRunning({ providerIds: ['codex'] })
    const churn = path.join(port.workFolder('codex'), 'churn')
    let going = true
    const writing = (async () => {
      while (going) {
        await fs.promises.mkdir(churn, { recursive: true })
        await Promise.all(Array.from({ length: 20 }, (_, index) => fs.promises.writeFile(path.join(churn, String(index)), 'x')))
        await fs.promises.rm(churn, { recursive: true, force: true })
      }
    })()
    for (let index = 0; index < 40; index += 1) expect((await service.previewDeletion({ groupId })).ok).toBe(true)
    going = false
    await writing
  })
})

describe('page pictures', () => {
  async function drawing(files: Record<string, string>, draw: GroupChatServiceOptions['pictures']['draw']) {
    await service.prepareToQuit()
    service = createService({ pictures: { draw, dispose: () => undefined } })
    folders.add('shop', { 'old.css': 'body{}', 'notes.txt': 'n' })
    const { groupId } = await startRunning({ folder: { kind: 'project', folderId: 'shop' }, providerIds: ['codex'] })
    port.finish('codex', files)
    await untilStates(groupId, { codex: 'ready' })
    return { groupId, providerId: 'codex', version: 1, device: 'desktop' as const }
  }

  it('hands over only the files of that version and draws each picture once', async () => {
    const draw = vi.fn<GroupChatServiceOptions['pictures']['draw']>(async (request) => {
      expect(request.page).toBe('index.html')
      expect(['index.html', 'old.css', '../group.json', 'extra.js'].map(request.hasFile)).toEqual([true, true, false, false])
      expect(String(await request.readFile('index.html'))).toBe('<p>hi')
      expect(String(await request.readFile('old.css'))).toBe('body{}')
      await expect(request.readFile('../group.json')).rejects.toThrow()
      return { bytes: Buffer.from('ok'), mimeType: 'image/webp', width: 1120, height: 800 }
    })
    const input = await drawing({ 'index.html': '<p>hi' }, draw)
    const [first, second] = await Promise.all([service.getPagePicture(input), service.getPagePicture(input)])
    expect(data(first)).toEqual({ providerId: 'codex', version: 1, device: 'desktop', url: 'data:image/webp;base64,b2s=', width: 1120, height: 800 })
    expect(second).toEqual(first)
    expect(draw).toHaveBeenCalledTimes(1)
    expect((await service.getPagePicture({ ...input, device: 'tv' })).ok).toBe(false)
  })

  it('resolves mixed-case references to the actual names in the base and version before reading', async () => {
    const loaded: Array<[string | null, string | null]> = []
    const input = await drawing({ 'index.html': '<img src="img/logo.png">', 'Img/Logo.PNG': 'logo' }, async (request) => {
      for (const path of ['img/logo.png', 'OLD.CSS', 'other/logo.png']) {
        const name = resolvePageFile(`https://version.invalid/${path}`, request.hasFile, request.resolveFile)
        loaded.push([name, name === null ? null : String(await request.readFile(name))])
      }
      return { bytes: Buffer.from('ok'), mimeType: 'image/webp', width: 1120, height: 800 }
    })
    data(await service.getPagePicture(input))
    expect(loaded).toEqual([['Img/Logo.PNG', 'logo'], ['old.css', 'body{}'], [null, null]])
  })

  it('has no picture for results that are not a page, and tries again after a failure', async () => {
    const draw = vi.fn<GroupChatServiceOptions['pictures']['draw']>().mockRejectedValue(new Error('gone'))
    const input = await drawing({ 'report.csv': 'a,b' }, draw)
    expect(data(await service.getPagePicture(input))).toBeNull()
    port.finish('codex', {})
    data(await service.followUp({ groupId: input.groupId, clientRequestId: nextRequest(), text: '做网页', providerIds: ['codex'] }))
    await until(() => expect(port.sends).toHaveLength(2))
    port.finish('codex', { 'index.html': '<p>' })
    await until(async () => expect(data(await service.describeVersion({ ...input, version: 2 })).pages).toEqual(['index.html']))
    expect((await service.getPagePicture({ ...input, version: 2 })).ok).toBe(false)
    expect((await service.getPagePicture({ ...input, version: 2 })).ok).toBe(false)
    expect(draw).toHaveBeenCalledTimes(2)
  })

  it.each(['another login', 'deletion'])('stops drawing on %s', async (reason) => {
    const draw = vi.fn<GroupChatServiceOptions['pictures']['draw']>(({ signal }) => new Promise((_resolve, reject) => signal?.addEventListener('abort', () => reject(signal.reason))))
    const input = await drawing({ 'index.html': '<p>' }, draw)
    const picture = service.getPagePicture(input)
    await until(() => expect(draw).toHaveBeenCalled())
    if (reason === 'deletion') data(await service.deleteGroup({ groupId: input.groupId }))
    else {
      lease = { siteId: 'xm', userId: 8, sessionRevision: 2 }
      await service.handleAccountChange()
    }
    expect(await picture).toMatchObject({ ok: false, error: { code: 'CANCELLED' } })
  })
})

describe('a project folder that is gone', () => {
  it('saves the whole version to a new folder, and later versions follow it there', async () => {
    folders.add('shop', { 'index.html': 'old', 'logo.svg': 'logo' })
    const { groupId } = await startRunning({ folder: { kind: 'project', folderId: 'shop' }, providerIds: ['codex'] })
    port.finish('codex', { 'index.html': 'new' })
    await untilStates(groupId, { codex: 'ready' })
    data(await adoptVersion(groupId, 'codex'))
    const version = { groupId, providerId: 'codex', version: 1 }

    // 文件夹还在的时候，不许换地方。
    expect(data(await service.previewAdoption({ ...version, destination: { kind: 'new' } }))).toMatchObject({ folderName: 'shop', added: [] })
    folders.known.delete('shop')
    expect(await service.previewAdoption(version)).toMatchObject({ ok: false, error: { code: 'FOLDER_UNAVAILABLE' } })

    const preview = data(await service.previewAdoption({ ...version, destination: { kind: 'new' } }))
    expect(preview).toMatchObject({ added: ['index.html', 'logo.svg'], conflicts: [], deletions: [] })
    const saved = data(await service.adopt({ previewId: preview.previewId }))
    const folder = folders.known.get(saved.folder.folderId ?? '')
    expect(fs.readdirSync(folder?.path ?? '').sort()).toEqual(['index.html', 'logo.svg'])
    expect(saved).toMatchObject({ folder: { missing: false }, adoption: { providerId: 'codex', version: 1 } })
    data(await undoAsShown(groupId))
    expect(fs.readdirSync(folder?.path ?? '')).toEqual([])
    expect(await undoAsShown(groupId)).toMatchObject({ ok: false, error: { code: 'ADOPTION_NOT_FOUND' } })
    expect(data(await service.previewAdoption(version)).added).toEqual(['index.html', 'logo.svg'])
  })

  it('ignores what a check of the old folder says once the project has moved to a new one', async () => {
    folders.add('shop', { 'index.html': 'old' })
    const { groupId } = await startRunning({ folder: { kind: 'project', folderId: 'shop' }, providerIds: ['codex'] })
    port.finish('codex', { 'index.html': 'new' })
    await untilStates(groupId, { codex: 'ready' })
    folders.known.delete('shop')
    const version = { groupId, providerId: 'codex', version: 1 }
    const preview = data(await service.previewAdoption({ ...version, destination: { kind: 'new' } }))
    const resolve = folders.resolve.bind(folders)
    let answer = () => {}
    const late = vi.spyOn(folders, 'resolve').mockImplementationOnce(() => new Promise((done) => { answer = () => done(null) }))
    await service.getSnapshot()
    expect(late).toHaveBeenCalledTimes(1)
    late.mockImplementation(resolve)
    data(await service.adopt({ previewId: preview.previewId }))
    const missing: boolean[] = []
    const unsubscribe = service.subscribe((event) => { if (event.type === 'group-updated') missing.push(event.group.folder.missing) })
    answer()
    await new Promise((done) => setTimeout(done, 0))
    unsubscribe()
    expect(missing).not.toContain(true)
    expect(data(await service.getSnapshot()).groups[0].folder.missing).toBe(false)
  })

  it('tells the interface as soon as a preview finds the folder gone or back', async () => {
    folders.add('shop', { 'index.html': 'old' })
    const { groupId } = await startRunning({ folder: { kind: 'project', folderId: 'shop' }, providerIds: ['codex'] })
    port.finish('codex', { 'index.html': 'new' })
    await untilStates(groupId, { codex: 'ready' })
    const missing: boolean[] = []
    const unsubscribe = service.subscribe((event) => { if (event.type === 'group-updated') missing.push(event.group.folder.missing) })
    const known = folders.known.get('shop')
    folders.known.delete('shop')
    const version = { groupId, providerId: 'codex', version: 1 }
    expect(await service.previewAdoption(version)).toMatchObject({ ok: false, error: { code: 'FOLDER_UNAVAILABLE' } })
    expect(missing.at(-1)).toBe(true)
    expect(data(await service.previewAdoption({ ...version, destination: { kind: 'new' } })).added).toEqual(['index.html'])
    if (known) folders.known.set('shop', known)
    expect(data(await service.previewAdoption({ ...version, destination: { kind: 'new' } }))).toMatchObject({ folderName: 'shop', modified: ['index.html'] })
    expect(missing.at(-1)).toBe(false)

    // 看过以后、写入以前没的，和重新打开这一页时才发现的，也一样。
    const preview = data(await service.previewAdoption(version))
    folders.known.delete('shop')
    expect((await service.adopt({ previewId: preview.previewId })).ok).toBe(false)
    expect(missing.at(-1)).toBe(true)
    if (known) folders.known.set('shop', known)
    data(await service.getSnapshot())
    await until(() => expect(missing.at(-1)).toBe(false))
    unsubscribe()
  })

  it('writes nowhere when the folder came back before the customer confirmed', async () => {
    folders.add('shop', { 'index.html': 'old' })
    const { groupId } = await startRunning({ folder: { kind: 'project', folderId: 'shop' }, providerIds: ['codex'] })
    port.finish('codex', { 'index.html': 'new' })
    await untilStates(groupId, { codex: 'ready' })
    const known = folders.known.get('shop')
    folders.known.delete('shop')
    const preview = data(await service.previewAdoption({ groupId, providerId: 'codex', version: 1, destination: { kind: 'new' } }))
    if (known) folders.known.set('shop', known)
    expect(await service.adopt({ previewId: preview.previewId })).toMatchObject({ ok: false, error: { code: 'PREVIEW_EXPIRED' } })
    expect([...folders.known.keys()]).toEqual(['shop'])
  })

  /** 项目在一块移动硬盘上，拔下来以后名单里和磁盘上都没有了。 */
  async function onRemovableDrive(extra: Record<string, string> = {}) {
    const project = folders.add('shop', { 'index.html': 'old' })
    const { groupId } = await startRunning({ folder: { kind: 'project', folderId: 'shop' }, providerIds: ['codex'] })
    port.finish('codex', { 'index.html': 'new', ...extra })
    await untilStates(groupId, { codex: 'ready' })
    data(await adoptVersion(groupId, 'codex'))
    const known = { name: 'shop', path: project }
    return {
      groupId,
      page: path.join(project, 'index.html'),
      groupRoot: path.join(root, 'data', 'xm-7', groupId),
      unplug: () => {
        fs.renameSync(project, `${project}-away`)
        folders.known.delete('shop')
      },
      plugIn: () => {
        fs.renameSync(`${project}-away`, project)
        folders.known.set('shop', known)
      },
    }
  }

  /** 写到一半时拔掉的：写进去的文件没退回去。 */
  async function unpluggedHalfway() {
    const drive = await onRemovableDrive({ 'extra.css': 'new' })
    const { groupId, groupRoot, page } = drive
    fs.rmSync(path.join(path.dirname(page), 'extra.css'))
    const recordFile = path.join(groupRoot, 'group.json')
    const record = JSON.parse(fs.readFileSync(recordFile, 'utf8'))
    const [adoption] = record.adoptions
    fs.writeFileSync(recordFile, JSON.stringify({ ...record, pendingAdoption: { ...adoption, folder: { folderId: 'shop', name: 'shop' } }, adoptions: [] }))
    const journalFile = path.join(groupRoot, 'adoptions', adoption.adoptionId, 'journal.json')
    fs.writeFileSync(journalFile, JSON.stringify({ ...JSON.parse(fs.readFileSync(journalFile, 'utf8')), phase: 'applying' }))
    drive.unplug()
    service = createService()
    await until(async () => expect(await view(groupId)).toMatchObject({ unrestoredFiles: ['extra.css', 'index.html'], folder: { missing: true } }))
    return drive
  }

  async function saveElsewhere(groupId: string) {
    const preview = data(await service.previewAdoption({ groupId, providerId: 'codex', version: 1, destination: { kind: 'new' } }))
    const saved = data(await service.adopt({ previewId: preview.previewId }))
    return { saved, folder: folders.known.get(saved.folder.folderId ?? '')?.path ?? '' }
  }

  it('can still be saved elsewhere when it vanished halfway through a write, and is put right once it is back and the customer says so', async () => {
    const { groupId, page, plugIn } = await unpluggedHalfway()
    const { saved, folder } = await saveElsewhere(groupId)
    expect(saved).toMatchObject({ unrestoredFiles: [], folder: { missing: false }, adoption: { providerId: 'codex', version: 1 } })
    expect(fs.readFileSync(path.join(folder, 'index.html'), 'utf8')).toBe('new')

    service = createService()
    await view(groupId)
    plugIn()
    expect(fs.readFileSync(page, 'utf8')).toBe('new')
    await until(async () => expect((await view(groupId)).earlierFolder).toEqual({ noticeId: expect.any(String), name: 'shop', unrestoredFiles: ['index.html'], reason: 'changed' }))
    expect(fs.readFileSync(page, 'utf8')).toBe('new')
    expect(data(await undoAsShown(groupId, true))).toMatchObject({ restored: 1, kept: [], blocked: [] })
    expect(fs.readFileSync(page, 'utf8')).toBe('old')
    expect(await view(groupId)).toMatchObject({ folder: { folderId: saved.folder.folderId }, adoption: { version: 1 } })
    expect(fs.readFileSync(path.join(folder, 'index.html'), 'utf8')).toBe('new')
  })

  it('can be deleted after vanishing halfway through a write, once the customer saw what is lost', async () => {
    const { groupId, groupRoot } = await unpluggedHalfway()
    expect((await service.deleteGroup({ groupId })).ok).toBe(false)
    expect(fs.existsSync(groupRoot)).toBe(true)
    expect(data(await service.previewDeletion({ groupId })).unrestoredFiles).toEqual(['index.html'])
    data(await service.deleteGroup({ groupId }))
    expect(fs.existsSync(groupRoot)).toBe(false)
  })

  it('asks before deleting the backup of a folder that was left behind, and touches nothing there when it is back', async () => {
    const { groupId, page, plugIn } = await unpluggedHalfway()
    await saveElsewhere(groupId)
    expect((await service.deleteGroup({ groupId })).ok).toBe(false)
    expect(data(await service.previewDeletion({ groupId })).unrestoredFiles).toEqual(['index.html'])
    plugIn()
    data(await service.deleteGroup({ groupId }))
    expect(fs.readFileSync(page, 'utf8')).toBe('new')
  })

  it.each(['before', 'after'])('undoes what was written to the old folder when it is back %s undoing the new one', async (order) => {
    const { groupId, page, unplug, plugIn } = await onRemovableDrive()
    unplug()
    const { folder } = await saveElsewhere(groupId)
    service = createService()
    await view(groupId)
    if (order === 'before') plugIn()
    data(await undoAsShown(groupId))
    expect(fs.readdirSync(folder)).toEqual([])
    if (order === 'after') {
      expect(await view(groupId)).toMatchObject({ adoption: null, folder: { missing: false } })
      plugIn()
    }
    await until(async () => expect(await view(groupId)).toMatchObject({ adoption: { providerId: 'codex', version: 1 }, folder: { folderId: 'shop', missing: false } }))
    expect(fs.readFileSync(page, 'utf8')).toBe('new')
    expect(data(await undoAsShown(groupId))).toMatchObject({ restored: 1, group: { adoption: null } })
    expect(fs.readFileSync(page, 'utf8')).toBe('old')
  })

  it('files a new folder under the account that asked for it, even when someone else signs in meanwhile', async () => {
    const { groupId } = await startRunning({ providerIds: ['codex'] })
    port.finish('codex', { 'index.html': 'new' })
    await untilStates(groupId, { codex: 'ready' })
    const preview = data(await service.previewAdoption({ groupId, providerId: 'codex', version: 1 }))
    const create = folders.create.bind(folders)
    vi.spyOn(folders, 'create').mockImplementation((...input) => {
      lease = { siteId: 'xm', userId: 8, sessionRevision: 2 }
      return create(...input)
    })
    await service.adopt({ previewId: preview.previewId })
    expect(folders.makers).toEqual([{ siteId: 'xm', userId: 7 }])
  })
})
