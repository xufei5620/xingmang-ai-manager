import { describe, expect, it, vi } from 'vitest'
import { uiErr, uiOk, type ChatDomainService } from '../../../core/index'
import { createFakeBridge, createFakeConversation, settle } from '../fake-bridge'
import { createChatSession } from './chat-session'

async function setup(chat: Partial<ChatDomainService>) {
  const fake = createFakeBridge({ chat: { getConversation: async ({ conversationId }) => uiOk(createFakeConversation(conversationId)), ...chat } })
  const notes: string[] = []
  const session = createChatSession({ chat: fake.bridge.chat, createId: () => 'id', now: () => new Date(0), notify: (text) => notes.push(text) })
  session.signIn('xm:7')
  session.open('talk')
  await settle()
  return { session, notes, diff: () => session.getState().conversations.talk?.diffs.file }
}

describe('conversation file actions', () => {
  it('reuses a ready preview across the two lists without losing its contents', async () => {
    const getFileChangeDiff = vi.fn<ChatDomainService['getFileChangeDiff']>(async (input) =>
      uiOk({ ...input, kind: 'modified' as const, relativePath: '示例.md', diffText: '正文', truncated: true }))
    const { session, diff } = await setup({ getFileChangeDiff })
    await session.requestDiff('talk', 'file')
    await session.requestDiff('talk', 'file')
    expect(getFileChangeDiff).toHaveBeenCalledTimes(1)
    expect(diff()).toEqual({ status: 'ready', text: '正文', truncated: true })
  })

  it('shares pending and successful previews but lets a failed read be retried', async () => {
    const getFileChangeDiff = vi.fn<ChatDomainService['getFileChangeDiff']>(async (input) =>
      uiOk({ ...input, kind: 'modified' as const, relativePath: '列表.json', diffText: '-旧\n+新', truncated: false }))
      .mockResolvedValueOnce(uiErr('FILE_CHANGE_DIFF_UNAVAILABLE', '本次改动暂时无法读取'))
    const { session, diff } = await setup({ getFileChangeDiff })
    const read = () => session.requestDiff('talk', 'file')
    await Promise.all([read(), read()])
    expect(getFileChangeDiff).toHaveBeenCalledExactlyOnceWith({ conversationId: 'talk', changeId: 'file' })
    expect(diff()).toEqual({ status: 'failed', customerMessage: '本次改动暂时无法读取' })
    await read()
    await read()
    expect(getFileChangeDiff).toHaveBeenCalledTimes(2)
    expect(diff()).toEqual({ status: 'ready', text: '-旧\n+新', truncated: false })
  })

  it('coalesces double clicks per target and action, then allows another try', async () => {
    const openFileChangeInSystemApp = vi.fn<ChatDomainService['openFileChangeInSystemApp']>(async (input) =>
      uiOk({ ...input, action: 'revealed-in-folder' as const, customerMessage: '已在文件夹中选中' }))
    const revealFileChangeInFolder = vi.fn<ChatDomainService['revealFileChangeInFolder']>(async () => uiErr('FILE_CHANGE_NOT_FOUND', '文件已移动'))
    const { session, notes } = await setup({ openFileChangeInSystemApp, revealFileChangeInFolder })
    const open = () => session.openFile('talk', 'file')
    const reveal = () => session.revealFile('talk', 'script')
    await Promise.all([open(), open(), reveal(), reveal(), session.openFile('other', 'file')])
    expect(openFileChangeInSystemApp.mock.calls).toEqual([[{ conversationId: 'talk', changeId: 'file' }], [{ conversationId: 'other', changeId: 'file' }]])
    expect(revealFileChangeInFolder).toHaveBeenCalledExactlyOnceWith({ conversationId: 'talk', changeId: 'script' })
    expect(notes.sort()).toEqual(['已在文件夹中选中', '已在文件夹中选中', '文件已移动'].sort())
    await reveal()
    expect(revealFileChangeInFolder).toHaveBeenCalledTimes(2)
  })

  it('drops late messages and previews from the previous account without blocking the new one', async () => {
    const openFileChangeInSystemApp = vi.fn<ChatDomainService['openFileChangeInSystemApp']>(async (input) =>
      uiOk({ ...input, action: 'revealed-in-folder' as const, customerMessage: '上次登录的结果' }))
      .mockResolvedValueOnce(uiErr('FILE_CHANGE_DELETED', '上次登录的失败'))
    const { session, notes, diff } = await setup({
      openFileChangeInSystemApp,
      revealFileChangeInFolder: async () => uiErr('FILE_CHANGE_DELETED', '上次登录的失败'),
      getFileChangeDiff: async (input) => uiOk({ ...input, kind: 'added', relativePath: '旧.md', diffText: '+旧', truncated: false }),
    })
    const first = [session.openFile('talk', 'file'), session.openFile('talk', 'other'), session.revealFile('talk', 'script'), session.requestDiff('talk', 'file')]
    session.signIn('xm:8')
    session.open('talk')
    openFileChangeInSystemApp.mockResolvedValueOnce(uiErr('FILE_CHANGE_NOT_FOUND', '找不到当前文件'))
    await Promise.all([...first, session.openFile('talk', 'file')])
    expect(notes).toEqual(['找不到当前文件'])
    expect(diff()).toBeUndefined()
  })

  it('never displays a thrown error or a canceled operation as a customer message', async () => {
    const { session, notes } = await setup({
      openFileChangeInSystemApp: async () => { throw new Error('private details') },
      revealFileChangeInFolder: async () => uiErr('ACCOUNT_SWITCHED', '旧账号'),
    })
    await session.openFile('talk', 'file')
    await session.revealFile('talk', 'script')
    expect(notes).toEqual(['操作未完成，请重试'])
  })
})
