import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AiChatHistorySnapshot, AiChatHistoryWrite, VideoStudioProjectsSnapshot, VideoStudioProjectsWrite } from '../../../../electron/ipc-contract'
import { markBackgroundWork } from '../../background-work'
import { createConversation, createWorkspace, type ChatWorkspace } from './state'
import { createHistoryWriter, loadChatHistory, registerHistoryFlusher, type LoadedChatHistory } from './storage'
import { chatReplyingImportMessage, createChatTransfer } from './transfer'
import { loadVideoStudioLibrary, serializeVideoStudioItem } from '../video-studio/library'
import { createVideoStudioProject, defaultVideoStudioSettings } from '../video-studio/project'

const scope = 'xm-account:7'
function memoryStorage() {
  const data = new Map<string, string>()
  return { getItem: (key: string) => data.get(key) ?? null, setItem: (key: string, value: string) => { data.set(key, value) }, removeItem: (key: string) => { data.delete(key) } }
}
// Same contract as electron/ai-chat-history-store.ts: rewrite the listed
// conversations, then the index, then drop files the index no longer names.
function memoryFiles() {
  const stores = new Map<string, AiChatHistorySnapshot>()
  // Same contract as electron/video-studio-project-store.ts: one file per video, put and remove by key.
  const videos = new Map<string, VideoStudioProjectsSnapshot>()
  const bridge = {
    readVideoStudioProjects: vi.fn(async (owner: string): Promise<VideoStudioProjectsSnapshot> => structuredClone(videos.get(owner) ?? { index: null, projects: [] })),
    writeVideoStudioProjects: vi.fn(async (input: VideoStudioProjectsWrite) => {
      const current = videos.get(input.scope) ?? { index: null, projects: [] }
      const files = new Map(current.projects.map((file) => [file.key, file.content]))
      for (const file of input.put) files.set(file.key, file.content)
      for (const key of input.remove) files.delete(key)
      videos.set(input.scope, { index: input.index ?? current.index, projects: [...files].map(([key, content]) => ({ key, content })) })
    }),
    readAiChatHistory: vi.fn(async (owner: string): Promise<AiChatHistorySnapshot> => structuredClone(stores.get(owner) ?? { index: null, conversations: [] })),
    writeAiChatHistory: vi.fn(async (input: AiChatHistoryWrite) => {
      const files = new Map((stores.get(input.scope)?.conversations ?? []).map((file) => [file.key, file.content]))
      for (const file of input.put) files.set(file.key, file.content)
      stores.set(input.scope, { index: input.index, conversations: input.keys.map((key) => ({ key, content: files.get(key)! })) })
    }),
  }
  const api = { readHistory: bridge.readAiChatHistory, writeHistory: bridge.writeAiChatHistory }
  return { bridge, api }
}
function conversation(id: string) {
  return { ...createConversation(undefined, id), messages: [{ id: `${id}-message`, role: 'user' as const, content: id, reasoning: '', status: 'complete' as const, createdAt: 1 }] }
}
function ids(loaded: LoadedChatHistory) {
  return new Set(loaded.state.conversations.map((item) => item.id))
}

// R28-2：人在导入时停在聊天页，或者导入中途点进聊天页，聊天页手上的都是导入前那一份。
describe('importing conversations while the chat page is around', () => {
  it('reloads a chat page that was showing during the import, after its last save and the import', async () => {
    const files = memoryFiles()
    const storage = memoryStorage()
    const shown: ChatWorkspace = { ...createWorkspace(scope), conversations: [conversation('on-this-computer')] }
    const opened = await loadChatHistory(files.api, storage, scope)
    const writer = createHistoryWriter(files.api, opened.saved, opened.afterFirstSave)
    let remounted: Promise<LoadedChatHistory> | undefined
    const transfer = createChatTransfer(files.bridge, storage, scope, () => {
      // What the chat page does when it is taken down and put straight back.
      void writer.save({ ...shown, draftConversation: { ...shown.draftConversation, draft: '还没发出去的话' } })
      remounted = loadChatHistory(files.api, storage, scope)
    })
    expect(await transfer.importConversations([conversation('from-old-computer')])).toEqual({ added: 1, updated: 0, skipped: 0, videosAdded: 0, videosSkipped: 0 })
    const reloaded = await remounted!
    expect(ids(reloaded)).toEqual(new Set(['on-this-computer', 'from-old-computer']))
    expect(reloaded.state.draftConversation.draft).toBe('还没发出去的话')
    expect(ids(await loadChatHistory(files.api, storage, scope))).toEqual(new Set(['on-this-computer', 'from-old-computer']))
  })

  it('makes a chat page opened mid-import wait for it', async () => {
    const files = memoryFiles()
    const storage = memoryStorage()
    const write = files.bridge.writeAiChatHistory.getMockImplementation()!
    let release: () => void = () => undefined
    files.bridge.writeAiChatHistory.mockImplementationOnce((input) => new Promise<void>((resolve) => { release = () => { void write(input).then(resolve) } }))
    const unmountChat = vi.fn()
    const importing = createChatTransfer(files.bridge, storage, scope, unmountChat).importConversations([conversation('from-old-computer')])
    await vi.waitFor(() => expect(files.bridge.writeAiChatHistory).toHaveBeenCalledOnce())
    expect(unmountChat).toHaveBeenCalledOnce()
    const opened = loadChatHistory(files.api, storage, scope)
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(files.bridge.readAiChatHistory).toHaveBeenCalledOnce()
    release()
    await importing
    expect(ids(await opened)).toEqual(new Set(['from-old-computer']))
  })
})

describe('saving the open creation page before an import', () => {
  const unregister: (() => void)[] = []
  afterEach(() => {
    for (const remove of unregister.splice(0)) remove()
  })

  it('keeps the page on a failed final write and retries with the same draft before merging', async () => {
    const files = memoryFiles(), storage = memoryStorage()
    const writer = createHistoryWriter(files.api, null)
    const state = createWorkspace(scope)
    state.draftConversation.draft = '没发出去的草稿'
    unregister.push(registerHistoryFlusher(() => writer.save(state)))
    // The unmount cleanup starts a final best-effort save and cannot show an error.
    const unmount = vi.fn(() => { void writer.save(state).catch(() => undefined) })
    const transfer = createChatTransfer(files.bridge, storage, scope, unmount)
    files.bridge.writeAiChatHistory.mockRejectedValueOnce(new Error('disk full'))
    await expect(transfer.importConversations([conversation('imported')])).rejects.toThrow('未保存')
    expect(unmount).not.toHaveBeenCalled()
    expect(files.bridge.readAiChatHistory).not.toHaveBeenCalled()
    expect(await transfer.importConversations([conversation('imported')])).toMatchObject({ added: 1 })
    expect(unmount).toHaveBeenCalledOnce()
    const loaded = await loadChatHistory(files.api, storage, scope)
    expect(loaded.state.draftConversation.draft).toBe('没发出去的草稿')
    expect(ids(loaded)).toEqual(new Set(['imported']))
  })

  it('does not discard a memory-only workspace even when the original files can now be read', async () => {
    const files = memoryFiles(), unmount = vi.fn()
    const transfer = createChatTransfer(files.bridge, memoryStorage(), scope, unmount)
    unregister.push(registerHistoryFlusher(async () => undefined, { scope, isSaved: () => false }))
    await expect(transfer.importConversations([], ['迁移的常用语'])).rejects.toThrow('重新读取')
    await expect(transfer.importConversations([])).rejects.toThrow('未保存')
    expect(await transfer.reloadCreate()).toBe(false)
    expect(unmount).not.toHaveBeenCalled()
    expect(files.bridge.writeAiChatHistory).not.toHaveBeenCalled()
  })

  it('checks the chat draft again after the video write, without unmounting over a new edit', async () => {
    const files = memoryFiles(), unmount = vi.fn()
    const writer = createHistoryWriter(files.api, null)
    let state = createWorkspace(scope)
    unregister.push(registerHistoryFlusher(() => writer.save(state), { scope, isSaved: () => writer.isSaved(state) }))
    unregister.push(registerHistoryFlusher(async () => {
      await writer.save(state)
      state = { ...state, draftConversation: { ...state.draftConversation, draft: '后来又打的字' } }
    }))
    const transfer = createChatTransfer(files.bridge, memoryStorage(), scope, unmount)
    await expect(transfer.importConversations([conversation('imported')])).rejects.toThrow('未保存')
    expect(unmount).not.toHaveBeenCalled()
    expect(files.bridge.readAiChatHistory).not.toHaveBeenCalled()
  })

  it('rechecks the active tasks immediately after saving, including when refreshing for imported works', async () => {
    const files = memoryFiles(), unmount = vi.fn()
    const transfer = createChatTransfer(files.bridge, memoryStorage(), scope, unmount)
    const token = Symbol('video-plan')
    unregister.push(() => markBackgroundWork(token, false))
    unregister.push(registerHistoryFlusher(async () => { markBackgroundWork(token, true, 'video-plan') }))
    await expect(transfer.importConversations([conversation('imported')])).rejects.toThrow('正在编写分镜')
    markBackgroundWork(token, false)
    expect(await transfer.reloadCreate()).toBe(false)
    expect(unmount).not.toHaveBeenCalled()
  })

  it('does not treat a newly mounted page as the one that confirmed its save', async () => {
    const files = memoryFiles(), unmount = vi.fn()
    const transfer = createChatTransfer(files.bridge, memoryStorage(), scope, unmount)
    const replace = registerHistoryFlusher(async () => {
      replace()
      unregister.push(registerHistoryFlusher(async () => undefined, { scope, isSaved: () => true }))
    })
    unregister.push(replace)
    await expect(transfer.importConversations([conversation('imported')])).rejects.toThrow('未保存')
    expect(unmount).not.toHaveBeenCalled()
    expect(files.bridge.readAiChatHistory).not.toHaveBeenCalled()
    expect(await transfer.reloadCreate()).toBe(true)
    expect(unmount).toHaveBeenCalledOnce()
  })

  it('leaves another account alone when the file picker comes back after a switch', async () => {
    const files = memoryFiles(), unmount = vi.fn(), flush = vi.fn(async () => undefined)
    const transfer = createChatTransfer(files.bridge, memoryStorage(), scope, unmount)
    unregister.push(registerHistoryFlusher(flush, { scope: 'api-account:7', isSaved: () => true }))
    await expect(transfer.importConversations([conversation('imported')])).rejects.toThrow('未保存')
    expect(await transfer.reloadCreate()).toBe(false)
    expect(flush).not.toHaveBeenCalled()
    expect(unmount).not.toHaveBeenCalled()
    expect(files.bridge.readAiChatHistory).not.toHaveBeenCalled()
  })
})

// 0.2.24 深查聊天页 C2：一段对话的文件坏了，以前整份读不出来，「迁移到新电脑」也一个都导不出去。
describe('moving to a new computer with one broken conversation file', () => {
  it('exports the conversations that still read and logs the broken one without showing its reason', async () => {
    const files = memoryFiles()
    const storage = memoryStorage()
    await createHistoryWriter(files.api, null).save({ ...createWorkspace(scope), conversations: [conversation('fine'), conversation('broken')] })
    const stored = await files.bridge.readAiChatHistory(scope)
    stored.conversations = stored.conversations.map((file) => file.key === 'broken' ? { ...file, content: '{truncated' } : file)
    files.bridge.readAiChatHistory.mockResolvedValueOnce(stored)
    const reportRendererError = vi.fn(async () => undefined)
    const transfer = createChatTransfer({ ...files.bridge, reportRendererError }, storage, scope, () => undefined)
    const exported = (await transfer.exportChat()).conversations
    expect(exported).toHaveLength(1)
    expect(exported[0]).toMatchObject({ id: 'fine' })
    expect(reportRendererError).toHaveBeenCalledWith({ message: expect.stringContaining('c-broken.json 读不出来'), context: 'chat-history', level: 'warn' })
  })
})

// 0.2.24 Mac 验收 R6：聊天页自动保存最多晚 2 秒，回复刚说完就去设置里导出，以前导出的是上一次存的那份，少了最后一问一答。
describe('exporting right after a reply finished', () => {
  const unregister: (() => void)[] = []
  afterEach(() => {
    for (const remove of unregister.splice(0)) remove()
  })
  function answered(id: string) {
    const asked = conversation(id)
    return { ...asked, messages: [...asked.messages, { id: `${id}-answer`, role: 'assistant' as const, content: '刚说完的回答', reasoning: '', status: 'complete' as const, createdAt: 2 }] }
  }

  it('has the open chat page save what it holds before reading the files', async () => {
    const files = memoryFiles()
    const writer = createHistoryWriter(files.api, null)
    await writer.save({ ...createWorkspace(scope), conversations: [conversation('earlier'), conversation('asking')] })
    // The autosave timer has not fired yet: the page holds the answer, the files do not.
    const onPage: ChatWorkspace = { ...createWorkspace(scope), conversations: [conversation('earlier'), answered('asking')] }
    unregister.push(registerHistoryFlusher(() => writer.save(onPage)))
    const exported = await createChatTransfer(files.bridge, memoryStorage(), scope, () => undefined).exportChat()
    expect(exported.conversations).toHaveLength(2)
    expect(exported.conversations[1]).toMatchObject({ id: 'asking', messages: [{ id: 'asking-message' }, { id: 'asking-answer', content: '刚说完的回答' }] })
  })

  it('still exports what is saved when the chat page cannot save right now', async () => {
    const files = memoryFiles()
    await createHistoryWriter(files.api, null).save({ ...createWorkspace(scope), conversations: [conversation('earlier')] })
    unregister.push(registerHistoryFlusher(async () => { throw new Error('disk full') }))
    const exported = await createChatTransfer(files.bridge, memoryStorage(), scope, () => undefined).exportChat()
    expect(exported.conversations).toHaveLength(1)
    expect(exported.conversations[0]).toMatchObject({ id: 'earlier' })
  })
})

// D41：聊天页藏在设置页后面照样收回复。以前「导入」一点就把聊天页卸下，正在回复、出图的那条被掐断，出图那条可能照样扣了费。
describe('importing conversations while the chat is replying', () => {
  const tokens: symbol[] = []
  function busy(label: string, restartWork?: 'chat' | 'video-compose' | 'video-image' | 'video-plan') {
    const token = Symbol(label)
    tokens.push(token)
    markBackgroundWork(token, true, restartWork)
    return token
  }
  afterEach(() => {
    for (const token of tokens.splice(0)) markBackgroundWork(token, false)
  })

  it('refuses before anything moves, and leaves the chat page and the saved history alone', async () => {
    const files = memoryFiles()
    const unmountChat = vi.fn()
    const transfer = createChatTransfer(files.bridge, memoryStorage(), scope, unmountChat)
    const reply = busy('chat', 'chat')
    expect(() => transfer.assertChatIdle()).toThrow(chatReplyingImportMessage)
    await expect(transfer.importConversations([conversation('from-old-computer')])).rejects.toThrow(chatReplyingImportMessage)
    expect(unmountChat).not.toHaveBeenCalled()
    expect(files.bridge.readAiChatHistory).not.toHaveBeenCalled()
    expect(files.bridge.writeAiChatHistory).not.toHaveBeenCalled()
    markBackgroundWork(reply, false)
    expect(() => transfer.assertChatIdle()).not.toThrow()
    expect(await transfer.importConversations([conversation('from-old-computer')])).toEqual({ added: 1, updated: 0, skipped: 0, videosAdded: 0, videosSkipped: 0 })
    expect(unmountChat).toHaveBeenCalledOnce()
  })

  // B26：分镜页合成视频、出分镜图也在「创作」页上，导入一卸下就断了，合成的白合成，出图的可能照样扣了费。
  it.each([
    ['video-compose', '视频正在合成，请待合成结束后再导入。'],
    ['video-image', '正在生成分镜图片，请待生成结束后再导入。'],
    ['video-plan', '正在编写分镜，请待编写完成后再导入。'],
  ] as const)('refuses while the storyboard is busy with %s, before choosing a file and again right before taking the page down', async (kind, message) => {
    const files = memoryFiles()
    const unmountChat = vi.fn()
    const transfer = createChatTransfer(files.bridge, memoryStorage(), scope, unmountChat)
    const work = busy(kind, kind)
    expect(() => transfer.assertChatIdle()).toThrow(message)
    await expect(transfer.importConversations([conversation('from-old-computer')])).rejects.toThrow(message)
    // 只带作品的文件也一样：后面「创作」要重新挂一次。
    await expect(transfer.importConversations([])).rejects.toThrow(message)
    await transfer.reloadCreate()
    expect(unmountChat).not.toHaveBeenCalled()
    expect(files.bridge.readAiChatHistory).not.toHaveBeenCalled()
    expect(files.bridge.writeAiChatHistory).not.toHaveBeenCalled()
    expect(files.bridge.writeVideoStudioProjects).not.toHaveBeenCalled()
    markBackgroundWork(work, false)
    expect(await transfer.importConversations([conversation('from-old-computer')])).toMatchObject({ added: 1 })
    expect(unmountChat).toHaveBeenCalledOnce()
    await transfer.reloadCreate()
    expect(unmountChat).toHaveBeenCalledTimes(2)
  })

  it('checks once more after waiting in the import queue, in case the storyboard started meanwhile', async () => {
    const files = memoryFiles()
    const unmountChat = vi.fn()
    const transfer = createChatTransfer(files.bridge, memoryStorage(), scope, unmountChat)
    // 设置页选文件、问要不要换设置时，人可能切回分镜页点了合成；导入排在队里还没轮到。
    const queued = transfer.importConversations([conversation('from-old-computer')])
    busy('video-compose', 'video-compose')
    await expect(queued).rejects.toThrow('视频正在合成，请待合成结束后再导入。')
    expect(unmountChat).not.toHaveBeenCalled()
    expect(files.bridge.writeAiChatHistory).not.toHaveBeenCalled()
  })

  it('is not held up by other work that the chat page does not do', async () => {
    const files = memoryFiles()
    const transfer = createChatTransfer(files.bridge, memoryStorage(), scope, () => undefined)
    busy('tool-jobs')
    busy('account-bootstrap')
    expect(() => transfer.assertChatIdle()).not.toThrow()
    expect(await transfer.importConversations([conversation('from-old-computer')])).toEqual({ added: 1, updated: 0, skipped: 0, videosAdded: 0, videosSkipped: 0 })
  })

  it('says it in the exact words the formal wording list gave', () => {
    expect(chatReplyingImportMessage).toBe('聊天正在回复，请待回复完成后再导入。')
  })
})

// Fable 第二轮 Q7：「常用的话」跟聊天记录存在一起，迁移到新电脑时一起带走。
describe('moving saved phrases to a new computer', () => {
  it('exports the saved phrases with the conversations', async () => {
    const files = memoryFiles()
    const storage = memoryStorage()
    await createHistoryWriter(files.api, null).save({ ...createWorkspace(scope), conversations: [conversation('fine')], phrases: ['回答尽量简短', '翻译成英文'] })
    const exported = await createChatTransfer(files.bridge, storage, scope, () => undefined).exportChat()
    expect(exported.phrases).toEqual(['回答尽量简短', '翻译成英文'])
    expect(exported.conversations).toHaveLength(1)
  })

  it('adds imported phrases after the ones already here, without duplicates, even when no conversation is new', async () => {
    const files = memoryFiles()
    const storage = memoryStorage()
    await createHistoryWriter(files.api, null).save({ ...createWorkspace(scope), conversations: [conversation('here')], phrases: ['本机的一句', '两边都有'] })
    const transfer = createChatTransfer(files.bridge, storage, scope, () => undefined)
    expect(await transfer.importConversations([conversation('here')], ['两边都有', '旧电脑的一句'])).toEqual({
      added: 0, updated: 0, skipped: 0, phrases: { added: 1, existing: 1, skipped: 0 }, videosAdded: 0, videosSkipped: 0,
    })
    expect((await loadChatHistory(files.api, storage, scope)).state.phrases).toEqual(['本机的一句', '两边都有', '旧电脑的一句'])
  })

  // B29：只导常用语时，以前写进去了却说「文件中的设置与本机一致，无需修改。」。设置页按这几个数说话。
  it('counts phrases added, already here and left out, counting a phrase repeated in the file once', async () => {
    const files = memoryFiles()
    const storage = memoryStorage()
    const present = Array.from({ length: 29 }, (_, index) => `本机第 ${index} 句`)
    await createHistoryWriter(files.api, null).save({ ...createWorkspace(scope), phrases: present })
    const transfer = createChatTransfer(files.bridge, storage, scope, () => undefined)
    expect((await transfer.importConversations([], ['旧电脑甲', '旧电脑乙', '旧电脑乙', present[0]!])).phrases).toEqual({ added: 1, existing: 1, skipped: 1 })
    files.bridge.writeAiChatHistory.mockClear()
    // 再导一次：甲已经在了，乙还是放不下，什么都不写。
    expect((await transfer.importConversations([], ['旧电脑甲', '旧电脑乙'])).phrases).toEqual({ added: 0, existing: 1, skipped: 1 })
    expect(files.bridge.writeAiChatHistory).not.toHaveBeenCalled()
  })

  it('compares imported phrases the way they are saved, so a key in one is not imported twice', async () => {
    const files = memoryFiles()
    const storage = memoryStorage()
    const transfer = createChatTransfer(files.bridge, storage, scope, () => undefined)
    const withKey = '用这个密钥 sk-live-0123456789abcdef 试一下'
    expect((await transfer.importConversations([], [withKey])).phrases).toEqual({ added: 1, existing: 0, skipped: 0 })
    files.bridge.writeAiChatHistory.mockClear()
    expect((await transfer.importConversations([], [withKey])).phrases).toEqual({ added: 0, existing: 1, skipped: 0 })
    expect(files.bridge.writeAiChatHistory).not.toHaveBeenCalled()
    const saved = (await loadChatHistory(files.api, storage, scope)).state.phrases
    expect(saved).toHaveLength(1)
    expect(saved?.join('')).not.toContain('0123456789abcdef')
  })

  it('leaves the phrase counts out when the file has no phrases', async () => {
    const files = memoryFiles()
    const transfer = createChatTransfer(files.bridge, memoryStorage(), scope, () => undefined)
    expect(await transfer.importConversations([conversation('from-old-computer')])).not.toHaveProperty('phrases')
  })

  it('writes nothing when the file brings no new conversation and no new phrase', async () => {
    const files = memoryFiles()
    const storage = memoryStorage()
    await createHistoryWriter(files.api, null).save({ ...createWorkspace(scope), conversations: [conversation('here')], phrases: ['两边都有'] })
    files.bridge.writeAiChatHistory.mockClear()
    await createChatTransfer(files.bridge, storage, scope, () => undefined).importConversations([conversation('here')], ['两边都有'])
    expect(files.bridge.writeAiChatHistory).not.toHaveBeenCalled()
  })

  it('stops adding imported phrases once this computer holds the most it can', async () => {
    const files = memoryFiles()
    const storage = memoryStorage()
    const present = Array.from({ length: 29 }, (_, index) => `本机第 ${index} 句`)
    await createHistoryWriter(files.api, null).save({ ...createWorkspace(scope), phrases: present })
    await createChatTransfer(files.bridge, storage, scope, () => undefined).importConversations([], ['旧电脑甲', '旧电脑乙'])
    expect((await loadChatHistory(files.api, storage, scope)).state.phrases).toEqual([...present, '旧电脑甲'])
  })
})

// 「搬作品改」：「创作」里的视频分镜跟聊天记录放在同一份文件里。
describe('moving creation videos to a new computer', () => {
  function video(id: string, idea: string) {
    const project = { ...createVideoStudioProject({ ...defaultVideoStudioSettings(), idea }), shots: [{ id: 'shot-0', prompt: '镜头', caption: '', status: 'idle' as const }] }
    return serializeVideoStudioItem({ id, updatedAt: 5, project })
  }

  it('exports the videos this account has with the conversations', async () => {
    const files = memoryFiles()
    await files.bridge.writeVideoStudioProjects({ scope, put: [video('film-1', '海边'), { key: 'broken', content: '[]' }], remove: [] })
    const exported = await createChatTransfer(files.bridge, memoryStorage(), scope, () => undefined).exportChat()
    expect(exported.videoProjects).toEqual([video('film-1', '海边')])
  })

  it('imports videos even when the file brings no conversation, and keeps the one already here', async () => {
    const files = memoryFiles()
    await files.bridge.writeVideoStudioProjects({ scope, put: [video('film-1', '海边')], remove: [] })
    const transfer = createChatTransfer(files.bridge, memoryStorage(), scope, () => undefined)
    expect(await transfer.importConversations([], [], [video('film-1', '山里'), video('film-2', '城市')])).toEqual({ added: 0, updated: 0, skipped: 0, videosAdded: 2, videosSkipped: 0 })
    const stored = await files.bridge.readVideoStudioProjects(scope)
    expect(stored.projects.map((file) => file.key).sort()).toEqual(['film-1', 'film-1-imported', 'film-2'])
    expect(stored.projects.find((file) => file.key === 'film-1')).toEqual(video('film-1', '海边'))
  })

  it('does not write a film if the account changed while reading the local films', async () => {
    const files = memoryFiles()
    let current = true
    files.bridge.readVideoStudioProjects.mockImplementationOnce(async () => {
      current = false
      return { index: null, projects: [] }
    })
    const transfer = createChatTransfer(files.bridge, memoryStorage(), scope, () => undefined)
    await expect(transfer.importConversations([], [], [video('film-1', '海边')], () => current)).rejects.toThrow()
    expect(files.bridge.writeVideoStudioProjects).not.toHaveBeenCalled()
  })

  it('makes the creation page put back mid-import wait until the videos are written', async () => {
    const files = memoryFiles()
    const write = files.bridge.writeVideoStudioProjects.getMockImplementation()!
    let release: () => void = () => undefined
    files.bridge.writeVideoStudioProjects.mockImplementationOnce((input) => new Promise<void>((resolve) => { release = () => { void write(input).then(resolve) } }))
    let reopened: ReturnType<typeof loadVideoStudioLibrary> | undefined
    const reportRendererError = vi.fn(async () => undefined)
    const importing = createChatTransfer(files.bridge, memoryStorage(), scope, () => {
      reopened = loadVideoStudioLibrary({ ...files.bridge, reportRendererError }, scope, null)
    }).importConversations([], [], [video('film-2', '城市')])
    await vi.waitFor(() => expect(files.bridge.writeVideoStudioProjects).toHaveBeenCalledOnce())
    release()
    await importing
    expect((await reopened!).items.map((item) => item.id)).toEqual(['film-2'])
  })
})

// 对话里的图跟着作品一起搬：设置页选「导出全部」时，对话里的图片原样带着；只导聊天记录和设置时照旧换成一句说明。
describe('moving the pictures of a conversation along with the works', () => {
  const asset = { assetId: 'e'.repeat(43), localUrl: `xingmang-asset://image/${'e'.repeat(43)}`, mimeType: 'image/png' as const, fileName: '图.png' }
  function pictured(id: string) {
    const asked = conversation(id)
    return { ...asked, messages: [...asked.messages, { id: `${id}-answer`, role: 'assistant' as const, content: '画好了', reasoning: '', status: 'complete' as const, createdAt: 2, assets: [asset] }] }
  }

  it('keeps the pictures only when asked to export the works too', async () => {
    const files = memoryFiles()
    await createHistoryWriter(files.api, null).save({ ...createWorkspace(scope), conversations: [pictured('drawn')] })
    const transfer = createChatTransfer(files.bridge, memoryStorage(), scope, () => undefined)
    const withWorks = await transfer.exportChat({ withWorks: true })
    expect(withWorks.conversations[0]).toMatchObject({ messages: [{ id: 'drawn-message' }, { id: 'drawn-answer', content: '画好了', assets: [{ assetId: asset.assetId }] }] })
    const alone = await transfer.exportChat()
    expect(alone.conversations[0]).toMatchObject({ messages: [{ id: 'drawn-message' }, { id: 'drawn-answer', content: '画好了\n\n[图片未随记录迁移]' }] })
    expect(JSON.stringify(alone.conversations)).not.toContain(asset.assetId)
  })
})
