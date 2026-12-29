import path from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { connectHostedChats } from '../native-chat/internal/hosted-chats'
import { createNativeChatIndexStore } from '../native-chat/service-index'
import { account, cleanUpServices, fixture } from '../native-chat/service.test-support'
import { until } from '../until.test-support'
import { FakeFolders } from './fake-port.test-support'
import { createHostedGroupChatPort } from './hosted-port'
import { createGroupChatService } from './service'
import { GroupChatStore } from './store'

afterEach(cleanUpServices)

it('saves a missed answer on quit and accepts a follow-up after both chat services restart without resending', async () => {
  const sent: string[] = []
  const first = '第一轮原文，重启后仍要能读到'
  const native = fixture({ onSendMessage({ text }) {
    sent.push(text)
    const answer = sent.length === 1 ? first : '第二轮回复'
    return { deltas: [answer], completionText: answer }
  } })
  const currentLease = () => account
  function launch(home = native.chat) {
    // 每次都从磁盘重建隐藏对话。模拟工具没有历史，不能靠上一进程的内存找回原文。
    const hidden = native.build({ store: createNativeChatIndexStore(path.join(native.root, 'hidden')) })
    const chats = connectHostedChats({ currentLease, home, hidden })
    const port = createHostedGroupChatPort({ port: chats.port('group'), readImage: vi.fn() })
    const group = createGroupChatService({
      root: path.join(native.root, 'groups'), currentLease, port,
      folders: new FakeFolders(path.join(native.root, 'projects')),
      pictures: { draw: vi.fn(), dispose: vi.fn() }, freeBytes: async () => 100 * 1024 ** 3,
    })
    async function quit() {
      await group.prepareToQuit()
      group.dispose()
      port.dispose()
      await chats.dispose()
      await home.dispose()
    }
    return { group, quit }
  }

  let app = launch()
  const write = vi.spyOn(GroupChatStore.prototype, 'writeAnswer').mockRejectedValueOnce(new Error('disk full'))
  try {
    const providerIds = ['codex']
    const started = await app.group.start({ clientRequestId: 'request-1', text: '第一句', providerIds, folder: { kind: 'none' } })
    if (!started.ok) throw new Error(started.error.customerMessage)
    const { groupId } = started.data
    await until(async () => expect(await app.group.getSnapshot()).toMatchObject({
      ok: true, data: { groups: [{ members: [{ state: 'failed', answer: first, failure: { code: 'STORAGE_FAILED' } }] }] },
    }))
    expect(write).toHaveBeenCalledTimes(1)
    await app.quit()
    app = launch(native.build())
    expect(await app.group.readAnswers({ groupId })).toMatchObject({
      ok: true, data: { members: [{ state: 'ready', answer: first }] },
    })
    expect(sent).toEqual(['第一句'])
    expect(await app.group.followUp({ groupId, clientRequestId: 'request-2', text: '第二句', providerIds })).toMatchObject({ ok: true })
    await until(async () => expect(await app.group.readRound({ groupId, round: 2 })).toMatchObject({
      ok: true, data: { answers: [{ providerId: 'codex', text: '第二轮回复' }] },
    }))
    expect(await app.group.readRound({ groupId, round: 1 })).toMatchObject({
      ok: true, data: { answers: [{ providerId: 'codex', text: first }] },
    })
    expect(sent).toEqual(['第一句', '第二句'])
  } finally {
    write.mockRestore()
    await app.quit()
  }
})
