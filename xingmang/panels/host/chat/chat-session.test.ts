import { describe, expect, it, vi } from 'vitest'
import { uiErr, uiOk, type ChatDraft, type ChatDraftsSnapshot, type ChatSaveDraftInput, type ChatSaveDraftResult, type SkillForChat, type SkillsErrorCode, type ChatConversationDetail, type ChatBridgeService, type ChatErrorCode, type ChatSendMessageInput, type ChatSendMessageResult, type UiResult } from '../../../core/index'
import { findSendBlock } from '../../pages/home/composer-state'
import { createFakeBridge, createFakeCatalog, createFakeConversation, createFakeMessage, createFakeProvider, settle } from '../fake-bridge'
import { createChatSession, deriveTitle } from './chat-session'
import { emptyChoice, toSelection } from './provider-options'

type SendResult = UiResult<ChatSendMessageResult, ChatErrorCode>

function accepted({ conversationId }: ChatSendMessageInput, turnId = 'turn-1'): SendResult {
  return uiOk({ accepted: true, conversationId, turnId, userMessageId: `${turnId}:user` })
}

async function open(chat: Partial<ChatBridgeService> = {}, owner: string | null = 'xm:7') {
  const sent: ChatSendMessageInput[] = []
  const stored = new Map<string, ChatConversationDetail>()
  const sendMessage = vi.fn(async (input: ChatSendMessageInput): Promise<SendResult> => accepted(input))
  const createConversation = vi.fn(async (input: { readonly title?: string }): Promise<UiResult<ChatConversationDetail, ChatErrorCode>> => {
    const detail = createFakeConversation('talk-1', { title: input.title ?? '新对话' })
    stored.set(detail.conversationId, detail)
    return uiOk(detail)
  })
  const fake = createFakeBridge({
    chat: {
      listProviders: async () => uiOk(createFakeCatalog([createFakeProvider('codex'), createFakeProvider('claude')])),
      getDefaults: async ({ providerId }) => uiOk({ providerId, modelId: `${providerId}-large`, reasoningEffort: 'high', permissionMode: 'ask', interactionMode: 'default', fastMode: null, missingNotices: [], updatedAt: '' } as never),
      listConversations: async () => uiOk({ items: [...stored.values()], nextCursor: null, hasMore: false }),
      getConversation: async ({ conversationId }) => {
        const detail = stored.get(conversationId)
        return detail ? uiOk(detail) : uiErr('CONVERSATION_NOT_FOUND', '对话不存在')
      },
      createConversation,
      ...chat,
      sendMessage: async (input) => {
        sent.push(input)
        return sendMessage(input)
      },
    },
  })
  const notes: string[] = []
  let nextId = 0
  const session = createChatSession({ chat: fake.bridge.chat, createId: () => `id-${nextId += 1}`, now: () => new Date('2026-12-26T00:00:00.000Z'), notify: (text) => notes.push(text) })
  session.connect()
  session.signIn(owner)
  await settle()
  const start = (id: string, turnId: string, text: string) => fake.emit.chat({ type: 'turn-started', sessionRevision: 1, conversationId: id, turnId, message: createFakeMessage(`${turnId}:user`, turnId, 'user', text) })
  return { session, emit: fake.emit.chat, sent, sendMessage, createConversation, stored, notes, start, view: (id: string) => session.getState().conversations[id] }
}

describe('deriveTitle', () => {
  it('uses the first line the customer wrote and never a key', () => {
    expect(deriveTitle('\n  整理  订单\n第二行')).toBe('整理 订单')
    expect(deriveTitle('用 sk-abcdef 登录')).toBeUndefined()
    expect([...deriveTitle('长'.repeat(80)) ?? '']).toHaveLength(40)
    expect(deriveTitle('   ')).toBeUndefined()
  })
})

describe('DeepSeek model selection', () => {
  const flash = 'deepseek-flash'
  const oldFlash = 'deepseek-v4-flash'
  const pro = 'deepseek-v4-pro'

  function catalog(...ids: string[]) {
    return createFakeCatalog([createFakeProvider('dsh', {
      displayName: 'DeepSeek',
      models: ids.map((id, index) => ({ id, displayName: id, isDefault: index === 0, supportsImages: id !== pro, supportsReasoningEffort: false })),
    })])
  }

  it.each([false, true])('merges a late default with just the permission changed at home (removed: %s)', async removed => {
    const saved = { ...emptyChoice, providerId: 'dsh', modelId: flash, permissionMode: 'ask', missingNotices: [], attachmentWarnings: [], updatedAt: '' } as const
    const updateDefaults = vi.fn(async () => uiOk(saved))
    let release!: () => void
    const delayed = new Promise<void>(resolve => { release = resolve })
    const { session, sent, createConversation } = await open({
      listProviders: async () => uiOk(removed ? catalog(pro) : catalog(pro, oldFlash)),
      getDefaults: async () => {
        await delayed
        return uiOk(saved)
      },
      updateDefaults,
    })
    session.setHomeText('保留我的选择')
    session.changeHomeSelection({ permissionId: 'auto' })
    expect(updateDefaults.mock.calls).toEqual([[{ providerId: 'dsh', permissionMode: 'auto' }]])
    await session.sendFromHome()
    expect(createConversation).not.toHaveBeenCalled()
    release()
    await settle()
    expect(session.getState().choices.dsh).toMatchObject({ modelId: removed ? flash : oldFlash, permissionMode: 'auto' })
    createConversation.mockResolvedValueOnce(uiOk(createFakeConversation('new', { providerId: 'dsh', modelId: oldFlash })))
    await session.sendFromHome()
    if (removed) {
      expect(createConversation).not.toHaveBeenCalled()
      expect(session.getState().homeText).toBe('保留我的选择')
      expect(sent).toEqual([])
    } else {
      expect(sent).toEqual([expect.objectContaining({ modelId: oldFlash, permissionMode: 'auto', text: '保留我的选择' })])
    }
  })

  it('keeps the home model unselected on a failed read until the customer chooses it', async () => {
    const { session, sent, createConversation, emit } = await open({
      listProviders: async () => uiOk(catalog(pro, flash)),
      getDefaults: async () => uiErr('NETWORK_ERROR', '读取失败'),
    })
    session.setHomeText('默认选项没有读到')
    await session.sendFromHome()
    expect(createConversation).not.toHaveBeenCalled()
    session.changeHomeSelection({ permissionId: 'auto' })
    emit({ type: 'providers-changed', sessionRevision: 1, snapshot: catalog(pro, flash) })
    await settle()
    await session.sendFromHome()
    expect(session.getState()).toMatchObject({ homeText: '默认选项没有读到', choices: { dsh: { modelId: null, permissionMode: 'auto' } } })
    expect(createConversation).not.toHaveBeenCalled()
    session.changeHomeSelection({ modelId: flash })
    createConversation.mockResolvedValueOnce(uiOk(createFakeConversation('new', { providerId: 'dsh', modelId: flash })))
    await session.sendFromHome()
    expect(sent).toEqual([expect.objectContaining({ modelId: flash, permissionMode: 'auto' })])
  })

  it('keeps a refused DeepSeek message and its file separate until a different model is explicitly retried', async () => {
    const file = { attachmentId: 'file-1', name: '订单.txt', kind: 'text', mimeType: 'text/plain', sizeBytes: 9 } as const
    const limits = { maxCount: 5, maxSingleFileBytes: 1024, maxTotalBytes: 4096, allowedKinds: ['text'] } as const
    const { session, sent, sendMessage, stored, view } = await open({
      listProviders: async () => uiOk(catalog(flash, pro)),
      selectAttachments: async () => uiOk({ canceled: false, added: [file], limits }),
    })
    stored.set('old', createFakeConversation('old', { providerId: 'dsh', modelId: flash }))
    session.open('old')
    await settle()
    await session.addAttachments('old', 'dialog')
    session.setText('old', '请看附件')
    sendMessage.mockResolvedValueOnce(uiErr('MODEL_UNAVAILABLE', '模型暂不可用'))
    session.send('old')
    session.setText('old', '接着写的新话')
    await settle()
    expect(view('old')).toMatchObject({
      text: '接着写的新话', outgoing: { text: '请看附件' }, outgoingAttachments: [file],
      selectingRetry: true, retryChoice: { modelId: null },
    })
    session.changeSelection('old', { permissionId: 'auto' })
    session.changeSelection('old', { modelId: flash })
    session.resend('old')
    expect(sent).toHaveLength(1)
    session.changeSelection('old', { modelId: pro })
    session.selectRetryModel('old', false)
    expect(sent).toHaveLength(1)
    expect(session.choiceFor('old')).toMatchObject({ modelId: pro, permissionMode: 'auto' })
    session.resend('old')
    session.resend('old')
    expect(sent).toHaveLength(2)
    expect(sent[1]).toMatchObject({ text: '请看附件', attachments: [file], modelId: pro, permissionMode: 'auto' })
    expect(view('old')).toMatchObject({ text: '接着写的新话', attachments: [] })
  })

  it('does not offer the refused payer again under a different spelling of Flash', async () => {
    let current = catalog(flash)
    const { session, sent, sendMessage, stored, view } = await open({ listProviders: async () => uiOk(current) })
    stored.set('old', createFakeConversation('old', { providerId: 'dsh', modelId: flash }))
    session.open('old')
    await settle()
    sendMessage.mockImplementationOnce(async () => {
      current = catalog(oldFlash)
      return uiErr('MODEL_UNAVAILABLE', '模型暂不可用')
    })
    session.setText('old', '不换到别的分组')
    session.send('old')
    await settle()
    session.changeSelection('old', { modelId: oldFlash })
    session.resend('old')
    expect(sent).toHaveLength(1)
    expect(session.choiceFor('old').modelId).toBeNull()
    expect(view('old')?.outgoing?.text).toBe('不换到别的分组')
  })

  it('gets the original model only for its own conversation and waits for another click after payment selection is cancelled', async () => {
    const getProviderOptions: ChatBridgeService['getProviderOptions'] = async ({ providerId, conversationId }) => {
      if (conversationId !== 'old') return uiErr('CONVERSATION_NOT_FOUND', '没有这条对话')
      return uiOk({
        ...catalog(pro, oldFlash).providers[0], providerId, selectedModelId: oldFlash, selectedPermissionMode: 'ask',
        selectedInteractionMode: 'default', selectedReasoningEffort: null, selectedFastMode: null,
        attachmentWarnings: [], attachmentLimits: catalog(pro).attachmentLimits,
      })
    }
    const { session, sent, sendMessage, stored, view } = await open({ listProviders: async () => uiOk(catalog(pro)), getProviderOptions })
    stored.set('old', createFakeConversation('old', { providerId: 'dsh', modelId: flash }))
    session.open('old')
    await settle()
    expect(session.getState().providers[0].models.map(model => model.id)).toEqual([pro])
    expect(session.choiceFor('old').modelId).toBe(oldFlash)
    sendMessage.mockResolvedValueOnce(uiErr('MODEL_TEMPORARILY_UNAVAILABLE', '未选择付款分组', { actionHint: 'choose-other-payment' }))
    session.setText('old', '按选择的分组继续')
    session.send('old')
    await settle()
    expect(sent).toEqual([expect.objectContaining({ modelId: oldFlash, text: '按选择的分组继续' })])
    expect(view('old')).toMatchObject({ outgoing: { status: { kind: 'unsent' } }, retryChoice: { modelId: oldFlash } })
    session.setText('old', '保留下一句')
    session.resend('old')
    session.resend('old')
    expect(sent).toHaveLength(2)
    expect(sent[1]).toMatchObject({ modelId: oldFlash, text: '按选择的分组继续' })
    expect(view('old')?.text).toBe('保留下一句')
  })

  it.each(['paste', 'dialog', 'drop'] as const)('checks %s against the resumed conversation models instead of the home list', async source => {
    const options = catalog(flash, pro)
    const selectAttachments = vi.fn<ChatBridgeService['selectAttachments']>(async () =>
      uiOk({ canceled: true, added: [], limits: options.attachmentLimits }))
    const { session, stored } = await open({
      listProviders: async () => uiOk(catalog(flash)),
      getProviderOptions: async ({ providerId }) => uiOk({
        ...options.providers[0], providerId, selectedModelId: pro, selectedPermissionMode: 'ask',
        selectedInteractionMode: 'default', selectedReasoningEffort: null, selectedFastMode: null,
        attachmentWarnings: [], attachmentLimits: options.attachmentLimits,
      }),
      selectAttachments,
    })
    stored.set('old', createFakeConversation('old', { providerId: 'dsh', modelId: pro }))
    session.open('old')
    await settle()
    expect(session.choiceFor('old').modelId).toBe(pro)
    const from = source === 'drop' ? { files: [new File(['image'], '截图.png')], folders: 0 } : source
    await session.addAttachments('old', from)
    expect(selectAttachments).toHaveBeenCalledWith(expect.objectContaining({
      source, conversationId: 'old', modelId: pro, allowedKinds: ['text'],
    }))
    session.changeSelection('old', { modelId: flash })
    await session.addAttachments('old', from)
    expect(selectAttachments).toHaveBeenCalledTimes(2)
    expect(selectAttachments.mock.calls[1][0]).toMatchObject({ source, modelId: flash })
    expect(selectAttachments.mock.calls[1][0]?.allowedKinds).toBeUndefined()
  })

  it('does not offer a replacement that cannot take the image on the original message', async () => {
    const picture = { attachmentId: 'image-1', name: '照片.png', kind: 'image', sizeBytes: 10 } as const
    const limits = { maxCount: 5, maxSingleFileBytes: 1024, maxTotalBytes: 4096, allowedKinds: ['image'] } as const
    const { session, sent, sendMessage, stored, view } = await open({
      listProviders: async () => uiOk(catalog(flash, pro)),
      selectAttachments: async () => uiOk({ canceled: false, added: [picture], limits }),
    })
    stored.set('old', createFakeConversation('old', { providerId: 'dsh', modelId: flash }))
    session.open('old')
    await settle()
    await session.addAttachments('old', 'dialog')
    session.setText('old', '看图')
    sendMessage.mockResolvedValueOnce(uiErr('MODEL_UNAVAILABLE', '原模型暂不可用'))
    session.send('old')
    await settle()
    session.changeSelection('old', { modelId: pro })
    expect(session.choiceFor('old').modelId).toBeNull()
    session.resend('old')
    expect(sent).toHaveLength(1)
    expect(view('old')?.outgoingAttachments).toEqual([picture])
  })

  it('does not send a draft or continue an old Flash conversation on Pro until the customer selects it', async () => {
    const { session, sent, stored, view, notes } = await open({ listProviders: async () => uiOk(catalog(pro)) })
    const original = createFakeConversation('old', { providerId: 'dsh', modelId: flash })
    stored.set('old', original)
    session.open('old')
    await settle()
    session.setText('old', '保留这句话')
    session.changeSelection('old', { permissionId: 'auto' })
    await session.reloadCatalog()
    session.say('old', '继续')
    session.send('old')
    expect(sent).toEqual([])
    expect(notes.at(-1)).toContain('选择模型')
    expect(view('old')).toMatchObject({ text: '保留这句话', detail: { modelId: flash } })
    expect(view('old')?.outgoing).toBeUndefined()
    session.changeSelection('old', { modelId: pro })
    session.send('old')
    expect(sent).toEqual([expect.objectContaining({ conversationId: 'old', modelId: pro, text: '保留这句话', permissionMode: 'auto' })])
  })

  it('waits for an explicit model on a conversation with no verified DeepSeek choice', async () => {
    const { session, stored, view, sent } = await open({ listProviders: async () => uiOk(catalog(pro, flash)) })
    stored.set('old', createFakeConversation('old', { providerId: 'dsh', modelId: null }))
    session.open('old')
    await settle()
    session.setText('old', '继续写')
    session.changeSelection('old', { permissionId: 'auto' })
    session.send('old')
    expect(sent).toEqual([])
    expect(view('old')?.text).toBe('继续写')
    session.changeSelection('old', { modelId: flash })
    session.send('old')
    expect(sent).toEqual([expect.objectContaining({ modelId: flash, permissionMode: 'auto', text: '继续写' })])
  })

  it('sends the currently listed Flash alias and stops retries once that model disappears', async () => {
    const { session, sent, stored, sendMessage, emit, view } = await open({ listProviders: async () => uiOk(catalog(pro, oldFlash)) })
    stored.set('old', createFakeConversation('old', { providerId: 'dsh', modelId: flash }))
    session.open('old')
    await settle()
    sendMessage.mockResolvedValueOnce(uiErr('NETWORK_ERROR', '网络连接失败'))
    session.say('old', '继续')
    await settle()
    expect(sent).toEqual([expect.objectContaining({ modelId: oldFlash })])
    emit({ type: 'providers-changed', sessionRevision: 1, snapshot: catalog(pro) })
    session.resend('old')
    expect(sent).toHaveLength(1)
    expect(view('old')?.outgoing?.text).toBe('继续')
    expect(view('old')?.detail?.modelId).toBe(flash)
  })

  it('keeps a missing home choice through refreshes and does not create a conversation with another model', async () => {
    const { session, sent, createConversation } = await open({
      listProviders: async () => uiOk(catalog(flash)),
      getDefaults: async ({ providerId }) => uiOk({ ...emptyChoice, providerId, modelId: pro, permissionMode: 'ask', missingNotices: [], attachmentWarnings: [], updatedAt: '' }),
    })
    session.setHomeText('先不发送')
    await session.reloadCatalog()
    await session.reloadCatalog()
    await expect(session.sendFromHome()).resolves.toBeUndefined()
    expect(createConversation).not.toHaveBeenCalled()
    expect(session.getState().homeText).toBe('先不发送')
    session.changeHomeSelection({ modelId: flash })
    createConversation.mockResolvedValueOnce(uiOk(createFakeConversation('new', { providerId: 'dsh', modelId: flash })))
    await expect(session.sendFromHome()).resolves.toBe('new')
    expect(sent).toEqual([expect.objectContaining({ modelId: flash, text: '先不发送' })])
  })

  it('keeps the first message as a draft when Flash disappears while creating a conversation', async () => {
    const { session, emit, sent, createConversation, view } = await open({
      listProviders: async () => uiOk(catalog(flash)),
      getDefaults: async ({ providerId }) => uiOk({ ...emptyChoice, providerId, permissionMode: 'ask', missingNotices: [], attachmentWarnings: [], updatedAt: '' }),
    })
    createConversation.mockImplementationOnce(async () => {
      emit({ type: 'providers-changed', sessionRevision: 1, snapshot: catalog(pro) })
      return uiOk(createFakeConversation('new', { providerId: 'dsh', modelId: flash }))
    })
    session.setHomeText('先保留')
    await expect(session.sendFromHome()).resolves.toBe('new')
    expect(createConversation).toHaveBeenCalledWith(expect.objectContaining({ modelId: flash }))
    expect(sent).toEqual([])
    expect(view('new')?.text).toBe('先保留')
  })

  it('does not restore the old menu when a folder picker returns after a catalog change', async () => {
    const { session, emit, sent, createConversation } = await open({
      listProviders: async () => uiOk(catalog(pro, flash)),
      selectProjectFolder: async () => uiOk({ canceled: false, folder: { folderId: 'folder-1', displayName: '网店', isDefaultWorkspace: false } }),
    })
    session.changeHomeSelection({ modelId: flash })
    session.setHomeText('整理订单')
    const picking = session.browseFolder()
    emit({ type: 'providers-changed', sessionRevision: 1, snapshot: catalog(pro) })
    await picking
    await expect(session.sendFromHome()).resolves.toBeUndefined()
    expect(createConversation).not.toHaveBeenCalled()
    expect(sent).toEqual([])
    expect(session.getState()).toMatchObject({ folderId: 'folder-1', homeText: '整理订单', choices: { dsh: { modelId: flash } } })
  })

  it('checks the latest menu again before retrying creation without a title', async () => {
    const { session, emit, sent, createConversation } = await open({ listProviders: async () => uiOk(catalog(pro, flash)) })
    session.changeHomeSelection({ modelId: flash })
    session.setHomeText('整理订单')
    createConversation.mockImplementationOnce(async () => {
      emit({ type: 'providers-changed', sessionRevision: 1, snapshot: catalog(pro) })
      return uiErr('INVALID_INPUT', '无法使用这个名字')
    })
    await expect(session.sendFromHome()).resolves.toBeUndefined()
    expect(createConversation).toHaveBeenCalledOnce()
    expect(sent).toEqual([])
    expect(session.getState()).toMatchObject({ creating: false, homeText: '整理订单' })
  })
})

describe('words that were not sent', () => {
  const owner = { siteId: 'xm', userId: 7 } as const

  async function openWithDrafts(
    saved: ReadonlyArray<ChatDraft> = [], chat: Partial<ChatBridgeService> = {},
    saveDraft = vi.fn(async (_: ChatSaveDraftInput): Promise<UiResult<ChatSaveDraftResult, ChatErrorCode>> => uiOk({ kept: true })),
  ) {
    const handed: ChatDraft[] = []
    const listDrafts = vi.fn(async () => uiOk({ owner, maxTextLength: 50, drafts: saved }))
    const opened = await open({
      listDrafts,
      ...chat,
      async saveDraft(input) {
        const { owner: writer, ...draft } = input
        expect(writer).toEqual(owner)
        handed.push(draft)
        return saveDraft(input)
      },
    })
    return { ...opened, handed, saveDraft, listDrafts }
  }

  it('are handed over as they are written, and taken back once they are sent or deleted', async () => {
    const { session, handed, start } = await openWithDrafts()
    session.setHomeText('写')
    session.setHomeText('写一半')
    session.selectFolder(null)
    session.setHomeText('')
    session.setHomeText('写完了')
    expect(handed).toEqual(['写', '写一半', '', '写完了'].map((text) => ({ conversationId: null, text })))
    handed.length = 0
    const id = await session.sendFromHome() as string
    // 发的时候还说不准到没到，先记着；到了就清掉。
    expect(handed).toEqual([{ conversationId: null, text: '' }, { conversationId: id, text: '', unconfirmedText: '写完了' }])
    start(id, 'turn-1', '写完了')
    await settle()
    expect(handed.slice(2)).toEqual([{ conversationId: id, text: '' }])
    session.setText(id, '下一句')
    expect(handed.at(-1)).toEqual({ conversationId: id, text: '下一句' })
  })

  it('come back in the home page and in each conversation, in front of what was typed meanwhile', async () => {
    let answer: (() => void) | undefined
    const { session, handed, view, stored } = await openWithDrafts([], {
      listDrafts: () => new Promise((resolve) => { answer = () => resolve(uiOk({ owner, maxTextLength: 50, drafts: [{ conversationId: null, text: '上次写的' }, { conversationId: 'talk-1', text: '接着问' }, { conversationId: 'talk-2', text: '第二条' }] })) }),
    })
    for (const id of ['talk-1', 'talk-2']) stored.set(id, createFakeConversation(id))
    session.setHomeText('刚写的')
    session.open('talk-1')
    await settle()
    expect(handed, 'nothing may be handed over before the old words are known').toEqual([])
    answer?.()
    await settle()
    expect(session.getState().homeText).toBe('上次写的\n刚写的')
    expect(view('talk-1')?.text).toBe('接着问')
    expect(handed).toEqual([{ conversationId: null, text: '上次写的\n刚写的' }])
    session.open('talk-2')
    expect(view('talk-2')?.text).toBe('第二条')
    // 清空再打开，不会又冒出来。
    session.setText('talk-2', '')
    session.open('talk-2')
    expect(view('talk-2')?.text).toBe('')
  })

  it.each([false, true])('keeps both busy questions, their choices and the next draft across restarts (late read: %s)', async late => {
    const original: ChatDraft = {
      conversationId: 'talk-1', text: '乙',
      continuation: { modelId: 'codex-large', permissionMode: 'auto', reasoningEffort: 'high', interactionMode: 'default', fastMode: null, retryText: '甲' },
    }
    let finish: (() => void) | undefined
    const { session, stored, sendMessage, sent, handed, view } = await openWithDrafts([original], late ? {
      listDrafts: () => new Promise(resolve => { finish = () => resolve(uiOk({ owner, maxTextLength: 50, drafts: [original] })) }),
    } : {})
    const id = 'talk-1'
    stored.set(id, createFakeConversation(id))
    session.open(id)
    await settle()
    session.changeSelection(id, { permissionId: 'ask', modelId: 'codex-small' })
    sendMessage.mockResolvedValueOnce(uiErr('CONVERSATION_IN_USE', '占用'))
    session.setText(id, '丙')
    session.send(id)
    await settle()
    if (late) finish?.()
    else session.setText(id, '乙')
    await settle()
    expect(sent.map(input => input.text)).toEqual(['丙'])
    expect(view(id)?.text).toBe('乙')
    const saved = handed.at(-1)!
    expect(saved).toMatchObject({
      text: '乙', continuation: { retryText: '丙', permissionMode: 'ask', modelId: 'codex-small' },
      heldQuestions: [original.continuation],
    })
    const reopened = await openWithDrafts([saved])
    reopened.stored.set(id, createFakeConversation(id))
    reopened.session.open(id)
    await settle()
    expect(reopened.sent).toHaveLength(0)
    expect(reopened.view(id)?.outgoing?.text).toBe('丙')
    const first = reopened.view(id)!.heldQuestions![0]
    reopened.session.retryHeld(id, first)
    reopened.session.retryHeld(id, first)
    expect(reopened.sent).toHaveLength(1)
    expect(reopened.sent[0]).toMatchObject({ text: '甲', permissionMode: 'auto', modelId: 'codex-large', reasoningEffort: 'high' })
    expect(reopened.view(id)?.heldQuestions).toMatchObject([{ retryText: '丙', modelId: 'codex-small', permissionMode: 'ask' }])
    expect(reopened.view(id)?.text).toBe('乙')
  })

  async function restoreDuringSend(draft: ChatDraft) {
    let finish!: () => void
    const context = await openWithDrafts([], {
      listDrafts: () => new Promise(resolve => { finish = () => resolve(uiOk({ owner, maxTextLength: 50, drafts: [draft] })) }),
    })
    const id = 'talk-1'
    context.stored.set(id, createFakeConversation(id))
    context.session.open(id)
    await settle()
    let reply!: (result: SendResult) => void
    context.sendMessage.mockImplementationOnce(() => new Promise(resolve => { reply = resolve }))
    context.session.setText(id, '刚发的')
    context.session.send(id)
    finish()
    await settle()
    return { ...context, id, reply }
  }

  it('keeps a late unconfirmed question separate and never offers it as an unsent retry', async () => {
    const extras = [{ kind: 'attachment', name: '示意图.png' }, { kind: 'skill', name: '检查' }] as const
    const { session, id, view, sent, reply, handed } = await restoreDuringSend({
      conversationId: 'talk-1', text: '草稿', unconfirmedText: '旧问题', unconfirmedExtras: extras,
    })
    const held = { retryText: '旧问题', retryExtras: extras, unconfirmed: true }
    expect(view(id)).toMatchObject({ text: '草稿', outgoing: { text: '刚发的' }, heldQuestions: [held] })
    expect(handed.at(-1)).toMatchObject({ unconfirmedText: '刚发的', heldQuestions: [held] })
    reply(uiErr('CONVERSATION_IN_USE', '占用'))
    await settle()
    expect(sent).toHaveLength(1)
    const saved = handed.at(-1)!
    expect(saved).toMatchObject({ continuation: { retryText: '刚发的' }, heldQuestions: [held] })
    const again = await openWithDrafts([saved])
    again.stored.set(id, createFakeConversation(id))
    again.session.open(id)
    await settle()
    const item = again.view(id)!.heldQuestions![0]
    again.session.retryHeld(id, item)
    again.session.dismissRetry(id, item)
    expect(again.sent).toHaveLength(0)
    expect(again.view(id)).toMatchObject({ heldQuestions: [held], text: '草稿', outgoing: { text: '刚发的' } })
    again.session.removeDismissed(id, item)
    expect(again.view(id)?.heldQuestions).toBeUndefined()
    expect(session.getState().conversations[id].heldQuestions).toMatchObject([held])
  })

  it('requires a model for a late fork draft even while a different question is being saved', async () => {
    const choice = { ...emptyChoice, permissionMode: 'ask' } as const
    const { session, id, view, sent, reply, handed } = await restoreDuringSend({
      conversationId: 'talk-1', text: '接着写', continuation: choice,
    })
    expect(view(id)).toMatchObject({ text: '接着写', forkDraft: true, outgoing: { text: '刚发的' } })
    const inFlight = handed.at(-1)!
    expect(inFlight).toMatchObject({ unconfirmedText: '刚发的', forkDraftChoice: choice })
    reply(uiErr('CONVERSATION_IN_USE', '占用'))
    await settle()
    session.send(id)
    expect(sent).toHaveLength(1)
    for (const saved of [inFlight, handed.at(-1)!]) {
      const again = await openWithDrafts([saved])
      again.stored.set(id, createFakeConversation(id))
      again.session.open(id)
      await settle()
      expect(again.session.choiceFor(id).modelId).toBeNull()
      again.session.send(id)
      expect(again.sent).toHaveLength(0)
      expect(again.view(id)?.text).toBe('接着写')
    }
  })

  it('saves a model change for a restored fork without changing the pending question', async () => {
    const id = 'talk-1'
    const continuation = { ...emptyChoice, modelId: 'codex-large', permissionMode: 'ask', retryText: '先前的问题' } as const
    const draft = { conversationId: id, text: '接着写', continuation, forkDraftChoice: emptyChoice }
    const { session, stored, handed, sent } = await openWithDrafts([draft])
    stored.set(id, createFakeConversation(id))
    session.open(id)
    await settle()
    session.changeSelection(id, { modelId: 'codex-small' })
    expect(handed.at(-1)).toMatchObject({ text: draft.text, continuation, forkDraftChoice: { modelId: 'codex-small' } })
    expect(sent).toHaveLength(0)
  })

  it('keeps dismissed text copyable after reopening without rearming the question or losing the next draft', async () => {
    const id = 'talk-1'
    const question = { ...emptyChoice, retryText: '之前的问题', retryExtras: [{ kind: 'attachment', name: '截图' }] } as const
    const { session, stored, handed, view } = await openWithDrafts([{ conversationId: id, text: '下一句', continuation: question }])
    stored.set(id, createFakeConversation(id))
    session.open(id)
    await settle()
    session.dismissRetry(id)
    session.setText(id, '字'.repeat(51))
    expect(handed.at(-1)).toMatchObject({ text: '', heldQuestions: [{ retryText: question.retryText, dismissed: true }] })
    session.setText(id, '新草稿')
    const saved = handed.at(-1)!
    expect(saved.heldQuestions?.[0].retryExtras).toBeUndefined()
    expect(view(id)?.text).toBe('新草稿')
    const reopened = await openWithDrafts([saved])
    reopened.stored.set(id, createFakeConversation(id))
    reopened.session.open(id)
    await settle()
    const inactive = reopened.view(id)!.heldQuestions![0]
    reopened.session.retryHeld(id, inactive)
    reopened.session.resend(id)
    expect(reopened.sent).toHaveLength(0)
    expect(inactive).toMatchObject({ retryText: '之前的问题', dismissed: true })
    reopened.session.send(id)
    expect(reopened.sent.map(input => input.text)).toEqual(['新草稿'])
  })

  it('removes only the dismissed copy and releases its saved slot even when the text repeats', async () => {
    const id = 'talk-1'
    const question = { ...emptyChoice, retryText: '继续' }
    const dismissed = { ...question, dismissed: true }
    const { session, stored, handed, view, sent } = await openWithDrafts([{
      conversationId: id, text: '下一句', heldQuestions: [question, dismissed, { ...dismissed }],
    }])
    stored.set(id, createFakeConversation(id))
    session.open(id)
    await settle()
    const [active, first, second] = view(id)!.heldQuestions!
    session.removeDismissed(id, active)
    session.removeDismissed(id, first)
    session.removeDismissed(id, first)
    expect(view(id)?.heldQuestions).toEqual([active, second])
    expect(view(id)?.heldQuestions?.[1]).toBe(second)
    expect(handed.at(-1)).toEqual({ conversationId: id, text: '下一句', heldQuestions: [active, second] })
    session.dismissRetry(id, active)
    for (const item of view(id)!.heldQuestions!) session.removeDismissed(id, item)
    expect(handed.at(-1)).toEqual({ conversationId: id, text: '下一句' })
    expect(sent).toEqual([])
  })

  it('warns if a full question list cannot be saved and keeps the words in memory', async () => {
    const id = 'talk-1'
    const question = { ...emptyChoice, retryText: '旧问题' }
    const { session, stored, view, notes, saveDraft } = await openWithDrafts([{
      conversationId: id, text: '', continuation: question, heldQuestions: Array.from({ length: 200 }, () => ({ ...question })),
    }])
    stored.set(id, createFakeConversation(id))
    session.open(id)
    await settle()
    saveDraft.mockResolvedValue(uiErr('INVALID_INPUT', '未发送的问题格式错误'))
    session.dismissRetry(id)
    await settle()
    expect(view(id)?.heldQuestions).toHaveLength(201)
    expect(session.hasUnsentWords()).toBe(true)
    expect(notes).toContain('没发出去的文字太多，这一段在退出账号或关闭星芒后不会保留')
  })

  it('are not doubled when the same person signs in again, and those that could not be handed over are tried once more', async () => {
    const { session, handed, saveDraft, listDrafts } = await openWithDrafts([{ conversationId: null, text: '上次写的' }])
    saveDraft.mockResolvedValueOnce(uiErr('ACCOUNT_SWITCHED', '账号已变化'))
    session.setHomeText('上次写的，又加一句')
    await settle()
    session.signIn('xm:7')
    await settle()
    expect(session.getState().homeText).toBe('上次写的，又加一句')
    expect(listDrafts).toHaveBeenCalledTimes(1)
    expect(handed).toEqual([1, 2].map(() => ({ conversationId: null, text: '上次写的，又加一句' })))
  })

  it('are left alone when somebody signs out, and an answer for the person before is ignored', async () => {
    let answer: (() => void) | undefined
    const { session, handed } = await openWithDrafts([{ conversationId: null, text: '客户甲写的' }])
    session.signIn(null)
    expect(handed, 'clearing the screen is not the customer deleting it').toEqual([])
    expect(session.getState().homeText).toBe('')
    session.setHomeText('没有人登录')
    expect(handed).toEqual([])

    const next = await openWithDrafts([], { listDrafts: () => new Promise((resolve) => { answer = () => resolve(uiOk({ owner, maxTextLength: 50, drafts: [{ conversationId: null, text: '客户甲写的' }] })) }) })
    next.session.signIn('xm:8')
    answer?.()
    await settle()
    expect(next.session.getState().homeText).toBe('')
    expect(next.handed).toEqual([])
  })

  it('go back in the box after a failed send, and only what may have arrived is checked against the record', async () => {
    const { session, handed, view, stored, sendMessage } = await openWithDrafts([
      { conversationId: 'talk-1', text: '后面写的', unconfirmedText: '其实到了' },
      { conversationId: 'talk-2', text: '后面写的', unconfirmedText: '真的没到' },
    ])
    stored.set('talk-1', { ...createFakeConversation('talk-1'), messages: [createFakeMessage('m1', 'turn-1', 'user', '其实到了')] })
    stored.set('talk-2', createFakeConversation('talk-2'))
    session.open('talk-1')
    session.open('talk-2')
    await settle()
    expect(view('talk-1')).toMatchObject({ text: '后面写的', outgoing: undefined })
    expect(view('talk-2')).toMatchObject({ text: '后面写的', outgoing: { text: '真的没到', status: { kind: 'blocked', code: 'SEND_UNCONFIRMED' } } })
    expect(handed).toEqual([{ conversationId: 'talk-1', text: '后面写的' }])

    handed.length = 0
    sendMessage.mockResolvedValueOnce(uiErr('NETWORK_ERROR', '没有发送'))
    session.send('talk-1')
    await settle()
    session.setText('talk-1', '另一句')
    expect(handed.at(-1)).toEqual({ conversationId: 'talk-1', text: '后面写的\n另一句' })
  })

  it('are not taken for the same short sentence the customer had said before', async () => {
    const said = (count: number) => Array.from({ length: count }, (_, index) => [
      createFakeMessage(`m${index}`, `turn-${index}`, 'user', '继续'), createFakeMessage(`a${index}`, `turn-${index}`, 'assistant', '好'),
    ]).flat()
    const first = await openWithDrafts()
    first.stored.set('talk-1', { ...createFakeConversation('talk-1'), messages: [createFakeMessage('m', 'turn', 'user', '整理订单'), ...said(2)] })
    first.session.open('talk-1')
    await settle()
    first.sendMessage.mockReturnValueOnce(new Promise(() => undefined))
    first.session.setText('talk-1', '继续')
    first.session.send('talk-1')
    const kept = first.handed.at(-1)!
    expect(kept).toEqual({ conversationId: 'talk-1', text: '', unconfirmedText: '继续', unconfirmedRepeats: 2 })

    // 关掉再打开。编号都换了，只能看连着说了几遍。
    for (const [count, outgoing] of [[2, { text: '继续', status: { code: 'SEND_UNCONFIRMED' } }], [3, undefined]] as const) {
      const again = await openWithDrafts([kept])
      again.stored.set('talk-1', { ...createFakeConversation('talk-1'), messages: said(count).map((message) => ({ ...message, messageId: `history:${message.messageId}` })) })
      again.session.open('talk-1')
      await settle()
      const view = again.view('talk-1')
      if (outgoing) expect(view?.outgoing, 'it never arrived').toMatchObject(outgoing)
      else expect(view?.outgoing, 'it did arrive').toBeUndefined()
      // 又关了一次，记着的还是一样。
      if (outgoing) expect(again.handed).toEqual([])
    }
  })

  it('never clears the last saved words on the way to a refused send when the shelf is full', async () => {
    const id = 'talk-1'
    const original = { conversationId: id, text: '再做一张表' }
    const { session, stored, handed, saveDraft, sendMessage, view } = await openWithDrafts([original])
    stored.set(id, createFakeConversation(id))
    session.open(id)
    await settle()
    saveDraft.mockImplementation(async draft => uiOk(draft.unconfirmedText || draft.continuation
      ? { kept: false, problem: 'no-room' as const } : { kept: true }))
    sendMessage.mockResolvedValueOnce(uiErr('CONVERSATION_IN_USE', '占用'))
    session.send(id)
    await settle()
    expect(view(id)?.outgoing?.status).toMatchObject({ code: 'CONVERSATION_IN_USE' })
    expect(handed).toEqual([
      { conversationId: id, text: '', unconfirmedText: original.text },
      { conversationId: id, text: '', continuation: expect.objectContaining({ retryText: original.text }) },
      original,
    ])
    expect(session.hasUnsentWords()).toBe(true)
  })

  it('never rolls a late no-room reply back over the next draft', async () => {
    const id = 'talk-1'
    const { session, stored, saveDraft, handed, sendMessage } = await openWithDrafts([{ conversationId: id, text: '第一句' }])
    stored.set(id, createFakeConversation(id))
    session.open(id)
    await settle()
    let refuse!: () => void
    saveDraft.mockResolvedValueOnce(uiOk({ kept: true })).mockReturnValueOnce(new Promise(resolve => {
      refuse = () => resolve(uiOk({ kept: false, problem: 'no-room' }))
    }))
    sendMessage.mockResolvedValueOnce(uiErr('CONVERSATION_IN_USE', '占用'))
    session.send(id)
    await settle()
    session.setText(id, '第二句')
    refuse()
    await settle()
    expect(handed.at(-1)).toMatchObject({ text: '第二句', continuation: { retryText: '第一句' } })
  })

  it('saves the next draft as soon as a retry is accepted even when reloading history stalls', async () => {
    const id = 'talk-1'
    const getConversation = vi.fn(async () => uiOk(createFakeConversation(id)))
    const { session, sendMessage, handed, view, sent } = await openWithDrafts([{
      conversationId: id, text: '接着写', continuation: { ...emptyChoice, modelId: 'codex-large', permissionMode: 'ask', retryText: '第一句' },
    }], { getConversation })
    session.open(id)
    await settle()
    getConversation.mockReturnValueOnce(new Promise(() => undefined))
    sendMessage.mockImplementationOnce(async input => accepted(input, 'first'))
    session.resend(id)
    await settle()
    expect(sent).toHaveLength(1)
    expect(getConversation).toHaveBeenCalledTimes(2)
    expect(view(id)?.outgoing).toBeUndefined()
    expect(handed.at(-1)).toEqual({ conversationId: id, text: '接着写' })
    session.resend(id)
    expect(sent).toHaveLength(1)
  })

  it('retires an accepted retry before and after paging back to its question', async () => {
    const id = 'talk-1'
    const question = createFakeMessage('new:user', 'new', 'user', '再整理一次')
    const replies = Array.from({ length: 100 }, (_, i) => createFakeMessage('answer-' + i, 'new', 'assistant', '回复'))
    const getConversation = vi.fn(async () => uiOk(createFakeConversation(id)))
    const { session, sendMessage, sent, handed, view } = await openWithDrafts([], { getConversation })
    session.open(id)
    await settle()
    sendMessage.mockResolvedValueOnce(uiErr('CONVERSATION_IN_USE', '占用'))
    session.setText(id, question.content)
    session.send(id)
    await settle()
    session.setText(id, '下一句')
    sendMessage.mockImplementationOnce(async input => accepted(input, 'new'))
    getConversation.mockResolvedValueOnce(uiOk(createFakeConversation(id, {
      historyPagination: { hasEarlier: true, nextBeforeMessageId: replies[0].messageId }, messages: replies,
    }))).mockResolvedValueOnce(uiOk(createFakeConversation(id, { messages: [question] })))
    session.resend(id)
    await settle()
    expect(view(id)?.detail?.messages).toHaveLength(100)
    expect.soft(view(id)?.outgoing).toBeUndefined()
    expect.soft(handed.at(-1)).toEqual({ conversationId: id, text: '下一句' })
    await session.loadEarlier(id)
    expect(view(id)?.detail?.messages[0]).toEqual(question)
    expect.soft(view(id)?.outgoing).toBeUndefined()
    expect.soft(handed.at(-1)).toEqual({ conversationId: id, text: '下一句' })
    session.resend(id)
    expect(sent).toEqual([sent[0], sent[0]])
  })

  it.each([true, false])('checks the receipt when an occupied retry pushes the same question off the page (accepted: %s)', async confirmed => {
    const id = 'talk-1'
    const before = [
      createFakeMessage('old:user', 'old', 'user', '继续'),
      ...Array.from({ length: 99 }, (_, index) => createFakeMessage('old:' + index, 'old', 'assistant', '旧回复')),
    ]
    const answer = createFakeMessage('new:reply', 'new', 'assistant', '新回复')
    const after = createFakeConversation(id, {
      historyPagination: { hasEarlier: true, nextBeforeMessageId: before[2].messageId },
      messages: [...before.slice(2), createFakeMessage('new:user', 'new', 'user', '继续'), answer],
    })
    const getConversation = vi.fn(async () => uiOk(createFakeConversation(id, { messages: before })))
    const { session, sent, sendMessage, handed, start, emit, view } = await openWithDrafts([], { getConversation })
    session.open(id)
    await settle()
    sendMessage.mockResolvedValueOnce(uiErr('CONVERSATION_IN_USE', '占用'))
    session.setText(id, '继续')
    session.send(id)
    await settle()
    expect(view(id)?.outgoing?.status).toMatchObject({ code: 'CONVERSATION_IN_USE' })
    session.setText(id, '下一句')
    sendMessage.mockImplementationOnce(async input => confirmed ? accepted(input, 'new') : uiErr('SEND_UNCONFIRMED', '请先核对'))
    getConversation.mockImplementationOnce(async () => {
      if (confirmed) {
        start(id, 'new', '继续')
        emit({ type: 'turn-completed', sessionRevision: 1, conversationId: id, turnId: 'new', message: answer, contextUsage: { status: 'unknown', reason: 'provider-unreported' } })
      }
      return uiOk(after)
    })
    session.resend(id)
    await settle()
    expect(sent).toEqual([sent[0], sent[0]])
    expect(view(id)?.detail?.messages).toHaveLength(100)
    expect(view(id)?.detail?.messages.at(-1)?.content).toBe('新回复')
    const draft = handed.at(-1)!
    if (confirmed) {
      session.resend(id)
      expect(sent).toHaveLength(2)
      expect(view(id)?.outgoing).toBeUndefined()
      expect(draft).toEqual({ conversationId: id, text: '下一句' })
    } else {
      expect(view(id)?.outgoing?.status).toEqual({ kind: 'blocked', code: 'SEND_UNCONFIRMED' })
      expect(draft).toMatchObject({ unconfirmedText: '继续', unconfirmedRepeats: 1 })
    }
    const reopened = await openWithDrafts([draft])
    reopened.stored.set(id, after)
    reopened.session.open(id)
    await settle()
    expect(reopened.view(id)?.text).toBe('下一句')
    if (confirmed) expect(reopened.view(id)?.outgoing).toBeUndefined()
    else expect(reopened.view(id)?.outgoing?.status).toEqual({ kind: 'blocked', code: 'SEND_UNCONFIRMED' })
    expect(reopened.sent).toEqual([])
  })

  it('are said not to be kept when they are too long or there is no room, once, and never cut', async () => {
    const { session, handed, notes, saveDraft } = await openWithDrafts()
    session.setHomeText('字'.repeat(50))
    session.setHomeText('字'.repeat(51))
    session.setHomeText('字'.repeat(52))
    await settle()
    expect(notes).toEqual(['这段文字太长，退出账号或关闭星芒后不会保留'])
    expect(handed.map(({ text }) => text.length)).toEqual([50, 0])
    expect(session.hasUnsentWords()).toBe(true)
    session.setHomeText('短了')
    await settle()
    expect(session.hasUnsentWords()).toBe(false)

    saveDraft.mockResolvedValue(uiOk({ kept: false, problem: 'no-room' }))
    session.setHomeText('存不下')
    await settle()
    session.setHomeText('还是存不下')
    await settle()
    expect(notes.slice(1)).toEqual(['没发出去的文字太多，这一段在退出账号或关闭星芒后不会保留'])
    expect(session.hasUnsentWords()).toBe(true)
  })

  it('are said not to be kept when the disk takes nothing, once for all of them until it does again', async () => {
    const { session, notes, saveDraft, stored } = await openWithDrafts()
    stored.set('talk-1', createFakeConversation('talk-1'))
    session.open('talk-1')
    saveDraft.mockResolvedValue(uiOk({ kept: false, problem: 'not-written' }))
    for (const text of ['写', '写不进去']) {
      session.setHomeText(text)
      session.setText('talk-1', text)
      await settle()
    }
    const said = '没发出去的文字没能存到电脑上，退出账号或关闭星芒后不会保留，可能是磁盘满了，或者有别的程序正占着星芒的文件'
    expect(notes).toEqual([said])
    expect(session.hasUnsentWords()).toBe(true)
    saveDraft.mockResolvedValue(uiOk({ kept: true }))
    session.setHomeText('写进去了')
    session.setText('talk-1', '写进去了')
    await settle()
    expect(session.hasUnsentWords()).toBe(false)
    saveDraft.mockResolvedValue(uiOk({ kept: false, problem: 'not-written' }))
    session.setHomeText('又满了')
    await settle()
    expect(notes).toEqual([said, said])
    // 清掉一段不用占地方，不算又写得进去了。
    saveDraft.mockResolvedValue(uiOk({ kept: true }))
    session.setText('talk-1', '')
    await settle()
    saveDraft.mockResolvedValue(uiOk({ kept: false, problem: 'not-written' }))
    session.setHomeText('还是满的')
    await settle()
    expect(notes).toEqual([said, said])
  })

  it.each([
    ['disk-full', '磁盘满了，没发出去的文字存不进电脑，退出账号或关闭星芒后不会保留，请先清理磁盘'],
    ['in-use', '没发出去的文字暂时存不进电脑，可能有别的程序正占着星芒的文件，退出账号或关闭星芒后不会保留'],
  ] as const)('are said not to be kept with the reason when there is one: %s', async (cause, said) => {
    const { session, notes, saveDraft } = await openWithDrafts()
    saveDraft.mockResolvedValue(uiOk({ kept: false, problem: 'not-written', cause }))
    session.setHomeText('写不进去')
    await settle()
    expect(notes).toEqual([said])
  })

  it('are said once not to be kept, even while a shorter one still fits', async () => {
    vi.useFakeTimers()
    try {
      const { session, notes, saveDraft, stored } = await openWithDrafts()
      saveDraft.mockImplementation(async ({ text }) => uiOk(text.length > 10 ? { kept: false, problem: 'not-written' } : { kept: true }))
      stored.set('talk-1', createFakeConversation('talk-1'))
      session.open('talk-1')
      await settle()
      session.setHomeText('写得很长很长很长很长的一大段')
      for (let round = 0; round < 8; round += 1) {
        session.setText('talk-1', `短的 ${round}`)
        await vi.advanceTimersByTimeAsync(5_000)
      }
      expect(notes).toHaveLength(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it('that are only in the main process hold the window open until they are on the disk', async () => {
    vi.useFakeTimers()
    try {
      const saved = [{ conversationId: null, text: '首页的' }, { conversationId: 'talk-1', text: '对话里的' }]
      const saveDraft = vi.fn(async (_: ChatSaveDraftInput): Promise<UiResult<ChatSaveDraftResult, ChatErrorCode>> => uiOk({ kept: false, problem: 'not-written' }))
      const opened = await openWithDrafts([], { listDrafts: async () => uiOk({ owner, maxTextLength: 50, drafts: saved, notWritten: true }) }, saveDraft)
      const { session, handed } = opened
      expect(handed).toEqual(saved)
      expect(session.hasUnsentWords()).toBe(true)
      saveDraft.mockResolvedValue(uiOk({ kept: true }))
      await vi.advanceTimersByTimeAsync(10_000)
      expect(handed).toEqual([...saved, ...saved])
      expect(session.hasUnsentWords()).toBe(false)
    } finally {
      vi.useRealTimers()
    }
  })

  it('that cannot be read yet leave the others alone, and come back in front of what was typed meanwhile', async () => {
    vi.useFakeTimers()
    try {
      const [home, first, second] = [{ conversationId: null, text: '首页上次的' }, { conversationId: 'talk-1', text: '第一段上次的' }, { conversationId: 'talk-2', text: '第二段上次的' }]
      const listDrafts = vi.fn(async (): Promise<UiResult<ChatDraftsSnapshot, ChatErrorCode>> => uiOk({ owner, maxTextLength: 50, drafts: [second], unread: [null, 'talk-1'] }))
      const { session, handed, notes, stored, view } = await openWithDrafts([], { listDrafts })
      for (const id of ['talk-1', 'talk-2']) stored.set(id, createFakeConversation(id))
      session.open('talk-1')
      session.open('talk-2')
      await settle()
      expect(view('talk-2')?.text).toBe('第二段上次的')
      expect(session.hasUnsentWords()).toBe(false)
      session.setText('talk-2', '第二段接着写')
      session.setText('talk-1', '第一段刚写的')
      session.setHomeText('首页刚写的')
      expect(handed, 'nothing may replace what nobody has seen').toEqual([{ conversationId: 'talk-2', text: '第二段接着写' }])
      expect(session.hasUnsentWords()).toBe(true)
      await vi.advanceTimersByTimeAsync(2_000)
      expect(notes).toEqual(['有一段上次没发出去的文字暂时读不出来，读到以前，在那里新写的内容退出账号或关闭星芒后不会保留'])

      listDrafts.mockResolvedValue(uiOk({ owner, maxTextLength: 50, drafts: [home, { ...second, text: '第二段接着写' }], unread: ['talk-1'] }))
      await vi.advanceTimersByTimeAsync(5_000)
      expect(session.getState().homeText).toBe('首页上次的\n首页刚写的')
      expect(view('talk-2')?.text).toBe('第二段接着写')
      expect(handed.slice(1)).toEqual([{ conversationId: null, text: '首页上次的\n首页刚写的' }])

      listDrafts.mockResolvedValue(uiOk({ owner, maxTextLength: 50, drafts: [home, first, second] }))
      await vi.advanceTimersByTimeAsync(15_000)
      expect(view('talk-1')?.text).toBe('第一段上次的\n第一段刚写的')
      expect(handed.slice(2)).toEqual([{ conversationId: 'talk-1', text: '第一段上次的\n第一段刚写的' }])
      expect(session.hasUnsentWords()).toBe(false)
      const asked = listDrafts.mock.calls.length
      await vi.advanceTimersByTimeAsync(120_000)
      expect(listDrafts).toHaveBeenCalledTimes(asked)
      expect(notes).toHaveLength(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it('that turn out to be unreadable for good do not keep the new ones from being kept', async () => {
    vi.useFakeTimers()
    try {
      const listDrafts = vi.fn(async (): Promise<UiResult<ChatDraftsSnapshot, ChatErrorCode>> => uiOk({ owner, maxTextLength: 50, drafts: [], unread: [null] }))
      const { session, handed } = await openWithDrafts([], { listDrafts })
      session.setHomeText('刚写的')
      await settle()
      expect(handed).toEqual([])
      listDrafts.mockResolvedValue(uiOk({ owner, maxTextLength: 50, drafts: [] }))
      await vi.advanceTimersByTimeAsync(2_000)
      expect(handed).toEqual([{ conversationId: null, text: '刚写的' }])
      expect(session.hasUnsentWords()).toBe(false)
    } finally {
      vi.useRealTimers()
    }
  })

  it('stop holding the window open once a later try has written them down', async () => {
    vi.useFakeTimers()
    try {
      const { session, handed, saveDraft, notes } = await openWithDrafts()
      saveDraft.mockResolvedValue(uiOk({ kept: false, problem: 'not-written' }))
      session.setHomeText('写了一半')
      await settle()
      expect(session.hasUnsentWords()).toBe(true)
      await vi.advanceTimersByTimeAsync(10_000)
      expect(handed).toHaveLength(2)
      expect(session.hasUnsentWords()).toBe(true)
      saveDraft.mockResolvedValue(uiOk({ kept: true }))
      await vi.advanceTimersByTimeAsync(10_000)
      expect(handed).toEqual(Array(3).fill({ conversationId: null, text: '写了一半' }))
      expect(session.hasUnsentWords()).toBe(false)
      await vi.advanceTimersByTimeAsync(60_000)
      expect(handed).toHaveLength(3)
      expect(notes).toHaveLength(1)

      saveDraft.mockResolvedValue(uiOk({ kept: false, problem: 'not-written' }))
      session.setHomeText('又写了一半')
      await settle()
      session.signIn(null)
      await vi.advanceTimersByTimeAsync(60_000)
      expect(handed, 'nobody is signed in any more').toHaveLength(4)
    } finally {
      vi.useRealTimers()
    }
  })

  it('say nothing about the disk right after a message was sent, unless something else is still unsent', async () => {
    const { session, notes, saveDraft, stored, sendMessage } = await openWithDrafts()
    for (const id of ['talk-1', 'talk-2']) stored.set(id, createFakeConversation(id))
    session.open('talk-1')
    session.open('talk-2')
    await settle()
    session.setText('talk-1', '发出去的一句')
    await settle()
    saveDraft.mockResolvedValue(uiOk({ kept: false, problem: 'not-written' }))
    sendMessage.mockReturnValueOnce(new Promise(() => undefined))
    session.send('talk-1')
    await settle()
    expect(notes).toEqual([])
    session.setText('talk-2', '另一句')
    await settle()
    expect(notes).toEqual(['没发出去的文字没能存到电脑上，退出账号或关闭星芒后不会保留，可能是磁盘满了，或者有别的程序正占着星芒的文件'])
  })

  it('are asked for again while they cannot be read, and nothing is handed over that would replace them', async () => {
    vi.useFakeTimers()
    try {
      const busy = uiErr('CONVERSATION_READ_FAILED' as const, '没有读到，请稍后重试', { retryable: true })
      const listDrafts = vi.fn(async (): Promise<UiResult<ChatDraftsSnapshot, ChatErrorCode>> => busy)
      const opening = openWithDrafts([], { listDrafts })
      await vi.advanceTimersByTimeAsync(100)
      const { session, handed, notes } = await opening
      session.setHomeText('刚写的')
      expect(notes).toEqual([])
      await vi.advanceTimersByTimeAsync(2_000)
      expect(listDrafts).toHaveBeenCalledTimes(2)
      expect(handed).toEqual([])
      expect(session.hasUnsentWords()).toBe(true)
      expect(notes).toHaveLength(1)
      // 第二次还读不到就说：这时候关了软件，刚写的就没了。说一次，接着试。
      await vi.advanceTimersByTimeAsync(120_000)
      expect(notes).toEqual(['上次没发出去的文字暂时读不出来，现在写的在退出账号或关闭星芒后不会保留'])
      const asked = listDrafts.mock.calls.length
      listDrafts.mockResolvedValue(uiOk({ owner, maxTextLength: 50, drafts: [{ conversationId: null, text: '上次写的' }] }))
      await vi.advanceTimersByTimeAsync(60_000)
      expect(listDrafts).toHaveBeenCalledTimes(asked + 1)
      expect(session.getState().homeText).toBe('上次写的\n刚写的')
      expect(handed).toEqual([{ conversationId: null, text: '上次写的\n刚写的' }])

      listDrafts.mockResolvedValue(busy)
      const again = openWithDrafts([], { listDrafts })
      await vi.advanceTimersByTimeAsync(100)
      const next = await again
      next.session.signIn(null)
      const before = listDrafts.mock.calls.length
      await vi.advanceTimersByTimeAsync(120_000)
      expect(listDrafts, 'nobody is signed in any more').toHaveBeenCalledTimes(before)
    } finally {
      vi.useRealTimers()
    }
  })

  it('hold the window open until the latest change or deletion has reached disk', async () => {
    const { session, view } = await openWithDrafts([{ conversationId: null, text: '上次写的' }], {
      selectAttachments: async () => uiOk({ canceled: false, added: [{ attachmentId: 'a1', name: '表.csv', kind: 'text', sizeBytes: 1 }] } as never),
    })
    expect(session.hasUnsentWords()).toBe(false)
    session.setHomeText('接着写')
    expect(session.hasUnsentWords()).toBe(true)
    await settle()
    expect(session.hasUnsentWords()).toBe(false)
    await session.addAttachments(null, 'dialog')
    expect(session.hasUnsentWords()).toBe(true)
    await settle()
    expect(session.hasUnsentWords()).toBe(false)
    session.setHomeText('')
    session.removeAttachment(null, 'a1')
    expect(session.hasUnsentWords()).toBe(true)
    await settle()
    expect(session.hasUnsentWords()).toBe(false)
    expect(view('talk-1')).toBeUndefined()
  })

  it('ignore an older write receipt while the next choice is still being saved', async () => {
    const { session, saveDraft } = await openWithDrafts()
    const finish: (() => void)[] = []
    saveDraft.mockImplementation(() => new Promise(resolve => { finish.push(() => resolve(uiOk({ kept: true }))) }))
    session.setHomeText('早')
    session.setHomeText('早上好')
    finish[0]()
    await settle()
    expect(session.hasUnsentWords()).toBe(true)
    finish[1]()
    await settle()
    expect(session.hasUnsentWords()).toBe(false)
  })

  describe('and what was chosen for them', () => {
    const skill = { kind: 'skill', name: '周报整理' } as const
    const folder = { kind: 'folder', name: '网店' } as const
    const file = { kind: 'attachment', name: '表.csv' } as const

    async function openWithChoices(saved: ReadonlyArray<ChatDraft> = [], chat: Partial<ChatBridgeService> = {}) {
      const opened = await openWithDrafts(saved, {
        listProviders: async () => uiOk(createFakeCatalog([createFakeProvider('codex', { skillSupport: { supported: true, invocationPrefix: '$', maxSkillsPerMessage: 8 } })])),
        selectAttachments: async () => uiOk({ canceled: false, added: [{ attachmentId: 'a1', name: '表.csv', kind: 'text', sizeBytes: 1 }] } as never),
        selectProjectFolder: async () => uiOk({ canceled: false, folder: { folderId: 'f1', displayName: '网店', isDefaultWorkspace: false } } as never),
        ...chat,
      })
      const { session } = opened
      session.connectSkills({ listForChat: async () => uiOk({ skills: [{ id: '周报整理', name: '周报整理', summary: '' }] }) as never })
      await session.loadSkills('codex')
      return opened
    }

    it('hold the window until skill names reach disk and keep a live folder open', async () => {
      const { session, stored } = await openWithChoices()
      session.toggleSkill(null, '周报整理')
      expect(session.hasUnsentWords()).toBe(true)
      await settle()
      expect(session.hasUnsentWords()).toBe(false)
      session.toggleSkill(null, '周报整理')
      await settle()
      expect(session.hasUnsentWords()).toBe(false)
      await session.browseFolder()
      await settle()
      expect(session.hasUnsentWords()).toBe(true)
      session.selectFolder(null)
      await settle()
      expect(session.hasUnsentWords()).toBe(false)
      stored.set('talk-2', createFakeConversation('talk-2'))
      session.open('talk-2')
      await settle()
      session.toggleSkill('talk-2', '周报整理')
      expect(session.hasUnsentWords()).toBe(true)
      await settle()
      expect(session.hasUnsentWords()).toBe(false)
    })

    it('are kept for the home page only, once they were taken there from a conversation that can take no more', async () => {
      const { session, handed, sendMessage, stored } = await openWithChoices()
      stored.set('talk-2', createFakeConversation('talk-2'))
      session.open('talk-2')
      await settle()
      session.toggleSkill('talk-2', '周报整理')
      session.setText('talk-2', '整理')
      sendMessage.mockResolvedValue(uiErr('ATTACHMENT_LIMIT_EXCEEDED', '这个对话里的图片或内容太多'))
      session.send('talk-2')
      await settle()
      session.carryUnsentHome('talk-2')
      const latest = new Map(handed.map((draft) => [draft.conversationId, draft]))
      expect(latest.get(null)).toEqual({ conversationId: null, text: '整理', extras: [skill] })
      expect(latest.get('talk-2')).toEqual({ conversationId: 'talk-2', text: '' })
    })

    it('name the folder of a conversation they were taken home from, unless one is chosen there', async () => {
      for (const chosen of [false, true]) {
        const { session, handed, sendMessage, stored } = await openWithChoices()
        if (chosen) await session.browseFolder()
        stored.set('talk-2', { ...createFakeConversation('talk-2'), projectFolder: { folderId: 'f9', displayName: '网店', isDefaultWorkspace: false } })
        session.open('talk-2')
        await settle()
        session.setText('talk-2', '整理')
        sendMessage.mockResolvedValue(uiErr('ATTACHMENT_LIMIT_EXCEEDED', '这个对话里的图片或内容太多'))
        session.send('talk-2')
        await settle()
        session.carryUnsentHome('talk-2')
        expect(session.getState()).toMatchObject({ homeText: '整理', homeMissing: chosen ? [] : [folder] })
        expect(handed.filter(({ conversationId }) => conversationId === null).at(-1)).toEqual({ conversationId: null, text: '整理', extras: [folder] })
      }
    })

    it('go into a conversation of their own in the folder chosen instead, leaving the draft at home alone, and stay put otherwise', async () => {
      const reselectProjectFolder = vi.fn<ChatBridgeService['reselectProjectFolder']>()
      const createConversation = vi.fn<ChatBridgeService['createConversation']>()
      const { session, sendMessage, stored } = await openWithChoices([], { reselectProjectFolder, createConversation })
      session.setHomeText('首页写着的')
      stored.set('talk-2', { ...createFakeConversation('talk-2'), projectFolder: { folderId: 'f9', displayName: '网店', isDefaultWorkspace: false } })
      session.open('talk-2')
      await settle()
      session.toggleSkill('talk-2', '周报整理')
      session.setText('talk-2', '整理')
      sendMessage.mockResolvedValue(uiErr('PROJECT_FOLDER_NOT_FOUND', '找不到这段对话的项目文件夹'))
      session.send('talk-2')
      await settle()
      session.setText('talk-2', '按月份')
      const before = session.getState().conversations['talk-2']
      expect(before?.outgoing).toMatchObject({ text: '整理', status: { kind: 'blocked', code: 'PROJECT_FOLDER_NOT_FOUND' } })
      const folderChosen = uiOk({ canceled: false, folder: { folderId: 'f10', displayName: '网店（新）', isDefaultWorkspace: false } })
      reselectProjectFolder.mockResolvedValueOnce(uiOk({ canceled: true, folder: null })).mockResolvedValue(folderChosen)
      expect(await session.chooseProjectFolder('p1', 'talk-2')).toBeUndefined()
      expect(createConversation).not.toHaveBeenCalled()
      createConversation.mockResolvedValueOnce(uiErr('PROVIDER_UNAVAILABLE', '对话没有建成，请重试'))
      expect(await session.chooseProjectFolder('p1', 'talk-2')).toBeUndefined()
      expect(session.getState().conversations['talk-2']).toBe(before)
      createConversation.mockImplementation(async ({ title }) => uiOk(createFakeConversation('talk-3', { title })))
      expect(await session.chooseProjectFolder('p1', 'talk-2')).toEqual({ conversationId: 'talk-3' })
      expect(reselectProjectFolder).toHaveBeenLastCalledWith({ projectId: 'p1' })
      expect(createConversation).toHaveBeenLastCalledWith(expect.objectContaining({ projectFolderId: 'f10', title: expect.stringContaining('整理') }))
      // 放进输入框等客户自己发，没有替他发出去；首页的字和文件夹没有动。
      expect(sendMessage).toHaveBeenCalledTimes(1)
      expect(session.getState()).toMatchObject({ homeText: '首页写着的', folderId: null, homeMissing: [], homeSkills: [] })
      expect(session.getState().conversations['talk-3']).toMatchObject({ text: '整理\n按月份', skills: [{ id: '周报整理' }] })
      expect(session.getState().conversations['talk-3']?.outgoing).toBeUndefined()
      expect(session.getState().conversations['talk-2']).toMatchObject({ text: '', skills: [], outgoing: undefined })
    })

    /** 一句因为文件夹不在了没发出去，重选的新对话还没建好。 */
    async function openMoving() {
      const gone = uiErr('PROJECT_FOLDER_NOT_FOUND' as const, '找不到这段对话的项目文件夹')
      const reselectProjectFolder = vi.fn<ChatBridgeService['reselectProjectFolder']>().mockResolvedValue(uiOk({ canceled: false, folder: { folderId: 'f10', displayName: '网店（新）', isDefaultWorkspace: false } }))
      let answerCreate: () => void = () => undefined
      const createConversation = vi.fn<ChatBridgeService['createConversation']>().mockImplementation(async ({ title }) => {
        await new Promise<void>((resolve) => { answerCreate = resolve })
        return uiOk(createFakeConversation('talk-3', { title }))
      })
      const opened = await openWithChoices([], { reselectProjectFolder, createConversation })
      const { session, sendMessage, stored } = opened
      stored.set('talk-2', { ...createFakeConversation('talk-2'), projectFolder: { folderId: 'f9', displayName: '网店', isDefaultWorkspace: false } })
      session.open('talk-2')
      await settle()
      session.toggleSkill('talk-2', '周报整理')
      session.setText('talk-2', '第一句')
      sendMessage.mockResolvedValue(gone)
      session.send('talk-2')
      await settle()
      return { ...opened, gone, reselectProjectFolder, createConversation, view: (id: string) => session.getState().conversations[id], answerCreate: () => answerCreate() }
    }

    it('leaves edits made while the folder picker is open in the original conversation', async () => {
      const { session, reselectProjectFolder, createConversation, answerCreate, view } = await openMoving()
      let choose!: () => void
      reselectProjectFolder.mockImplementationOnce(() => new Promise(resolve => {
        choose = () => resolve(uiOk({ canceled: false, folder: { folderId: 'f10', displayName: '网店（新）', isDefaultWorkspace: false } }))
      }))
      const moving = session.chooseProjectFolder('p1', 'talk-2')
      session.setText('talk-2', '等着选时补的')
      await session.addAttachments('talk-2', 'dialog')
      session.toggleSkill('talk-2', '周报整理')
      choose()
      await settle()
      answerCreate()
      expect(await moving).toEqual({ conversationId: 'talk-3' })
      expect(view('talk-2')).toMatchObject({ text: '等着选时补的', attachments: [{ attachmentId: 'a1' }], skills: [{ id: '周报整理' }] })
      expect(view('talk-3')).toMatchObject({ text: '第一句', attachments: [], skills: [{ id: '周报整理' }] })
      expect(createConversation.mock.calls[0][0].title).not.toContain('等着选时补的')
    })

    it('does not release the original words before the destination is on disk', async () => {
      const { session, saveDraft, answerCreate, view, handed } = await openMoving()
      let finish!: () => void
      saveDraft.mockImplementation(input => input.conversationId === 'talk-3'
        ? new Promise(resolve => { finish = () => resolve(uiOk({ kept: true })) })
        : Promise.resolve(uiOk({ kept: true })))
      const moving = session.chooseProjectFolder('p1', 'talk-2')
      await settle()
      answerCreate()
      await settle()
      expect(handed.filter(draft => draft.conversationId === 'talk-2').at(-1)?.text).toBe('第一句')
      expect(view('talk-2')?.outgoing?.text).toBe('第一句')
      session.setText('talk-2', '等待写盘时补的')
      finish()
      expect(await moving).toEqual({ conversationId: 'talk-3' })
      expect(view('talk-2')).toMatchObject({ text: '等待写盘时补的', outgoing: undefined })
      expect(view('talk-3')?.text).toBe('第一句')
      expect(handed.filter(draft => draft.conversationId === 'talk-2').at(-1)?.text).toBe('等待写盘时补的')
    })

    async function editDuringSave(paused: string, undo: boolean) {
      const opened = await openMoving()
      const { session, saveDraft, answerCreate } = opened
      session.setText('talk-2', '第二句')
      if (!undo) await session.addAttachments('talk-2', 'dialog')
      const moving = session.chooseProjectFolder('p1', 'talk-2')
      await settle()
      if (undo) session.setText('talk-2', '第二句丙')
      let finish!: () => void
      saveDraft.mockImplementation(input => input.folderMove && input.conversationId === paused && !finish
        ? new Promise(resolve => { finish = () => resolve(uiOk({ kept: true })) })
        : Promise.resolve(uiOk({ kept: true })))
      answerCreate()
      await settle()
      session.setText('talk-2', undo ? '第二句' : '第二句补充')
      finish()
      expect(await moving).toEqual({ conversationId: 'talk-3' })
      return opened
    }

    it.each(['talk-2', 'talk-3'])('keeps an edit undone while saving %s in the original conversation', async paused => {
      const { view, handed, sendMessage } = await editDuringSave(paused, true)
      expect(view('talk-2')).toMatchObject({ text: '第二句', outgoing: undefined })
      expect(view('talk-3')?.text).toBe('第一句')
      expect(handed.filter(draft => draft.conversationId === 'talk-2').at(-1)?.text).toBe('第二句')
      expect(sendMessage).toHaveBeenCalledOnce()
    })

    it.each(['talk-2', 'talk-3'])('does not copy a draft or its file twice when typing during the save of %s', async paused => {
      const { view, handed } = await editDuringSave(paused, false)
      expect(view('talk-2')).toMatchObject({ text: '第二句补充', attachments: [{ attachmentId: 'a1' }], outgoing: undefined })
      expect(view('talk-3')).toMatchObject({ text: '第一句', attachments: [], skills: [{ id: '周报整理' }] })
      const latest = new Map(handed.map(draft => [draft.conversationId, draft]))
      expect(latest.get('talk-2')).toMatchObject({ text: '第二句补充', extras: [file] })
      expect(latest.get('talk-3')).toMatchObject({ text: '第一句', extras: [skill] })
    })

    it('keeps the retry separate if the new folder refuses the draft and moves its file on the next attempt', async () => {
      const { session, stored, sendMessage, saveDraft, view, handed } = await openWithChoices([], {
        reselectProjectFolder: async () => uiOk({ canceled: false, folder: { folderId: 'new', displayName: '新目录', isDefaultWorkspace: false } }),
        createConversation: async () => uiOk(createFakeConversation('talk-3')),
      })
      stored.set('talk-2', createFakeConversation('talk-2'))
      session.open('talk-2')
      await settle()
      await session.addAttachments('talk-2', 'dialog')
      session.setText('talk-2', '处理附件')
      sendMessage.mockResolvedValueOnce(uiErr('CONVERSATION_IN_USE', '对话被占用'))
        .mockResolvedValueOnce(uiErr('PROJECT_FOLDER_NOT_FOUND', '找不到文件夹'))
      session.send('talk-2')
      await settle()
      session.setText('talk-2', '下一句')
      session.resend('talk-2')
      await settle()
      saveDraft.mockImplementation(async input => uiOk(input.conversationId === 'talk-3'
        ? { kept: false, problem: 'no-room' as const } : { kept: true }))
      expect(await session.chooseProjectFolder('p1', 'talk-2')).toBeUndefined()
      expect(handed.at(-1)).toMatchObject({ conversationId: 'talk-2', text: '下一句', continuation: { retryText: '处理附件', retryExtras: [file] } })
      saveDraft.mockResolvedValue(uiOk({ kept: true }))
      expect(await session.chooseProjectFolder('p1', 'talk-2')).toEqual({ conversationId: 'talk-3' })
      expect(view('talk-2')).toMatchObject({ text: '下一句', attachments: [], outgoing: undefined })
      expect(view('talk-3')).toMatchObject({ text: '处理附件', attachments: [{ attachmentId: 'a1' }] })
      expect(sendMessage).toHaveBeenCalledTimes(2)
    })

    it('does not hand a prepared folder move to a different login', async () => {
      const { session, saveDraft, answerCreate, view } = await openMoving()
      let release!: () => void
      saveDraft.mockImplementationOnce(() => new Promise(resolve => { release = () => resolve(uiOk({ kept: true })) }))
      const moving = session.chooseProjectFolder('p1', 'talk-2')
      await settle()
      answerCreate()
      await settle()
      expect(saveDraft).toHaveBeenLastCalledWith(expect.objectContaining({ conversationId: 'talk-2', folderMove: expect.objectContaining({ to: 'talk-3' }) }))
      session.signIn('api:8')
      release()
      expect(await moving).toBeUndefined()
      expect(saveDraft.mock.calls.some(([input]) => input.conversationId === 'talk-3')).toBe(false)
      expect(view('talk-2')).toBeUndefined()
      expect(view('talk-3')).toBeUndefined()
    })

    it.each([
      ['talk-2', uiOk({ kept: false, problem: 'not-written', cause: 'disk-full' } as const), '磁盘'],
      ['talk-3', uiOk({ kept: false, problem: 'not-written', cause: 'in-use' } as const), '占用'],
      ['talk-3', uiOk({ kept: false, problem: 'no-room' } as const), '草稿空间'],
      ['talk-2', uiErr('INVALID_INPUT' as const, '该草稿超过保存上限'), '该草稿超过保存上限'],
    ] as const)('explains a failed move at %s and keeps the original question (%s)', async (id, failure, reason) => {
      const { session, saveDraft, answerCreate, view, notes, sent } = await openMoving()
      saveDraft.mockImplementation(async input => input.folderMove && input.conversationId === id ? failure : uiOk({ kept: true }))
      const moving = session.chooseProjectFolder('p1', 'talk-2')
      await settle()
      answerCreate()
      expect(await moving).toBeUndefined()
      expect(view('talk-2')?.outgoing?.text).toBe('第一句')
      expect(view('talk-3')?.text).toBe('')
      expect(sent).toHaveLength(1)
      expect(notes.at(-1)).toContain(reason)
      expect(notes.at(-1)).toContain('仍在原对话')
      expect(notes.at(-1)).toContain('新对话已保留')
    })

    it('keeps the source available when the new draft does not fit', async () => {
      const { session, saveDraft, answerCreate, view } = await openMoving()
      saveDraft.mockImplementation(async input => uiOk(input.conversationId === 'talk-3'
        ? { kept: false, problem: 'no-room' as const } : { kept: true }))
      const moving = session.chooseProjectFolder('p1', 'talk-2')
      await settle()
      answerCreate()
      expect(await moving).toBeUndefined()
      expect(view('talk-2')?.outgoing?.text).toBe('第一句')
      expect(view('talk-3')?.text).toBe('')
      expect(session.getState().folderMove).toBeNull()
    })

    it('move once however many ways are tried meanwhile, and leave what was written later where it is', async () => {
      const { session, sendMessage, reselectProjectFolder, createConversation, answerCreate, view } = await openMoving()
      const moving = session.chooseProjectFolder('p1', 'talk-2')
      await settle()
      expect(session.getState().folderMove).toEqual({ from: 'talk-2' })
      session.setText('talk-2', '第二句')
      await session.addAttachments('talk-2', 'dialog')
      expect(await session.chooseProjectFolder('p1', 'talk-2')).toBeUndefined()
      expect(await session.chooseProjectFolder('p1', undefined)).toBeUndefined()
      session.resend('talk-2')
      session.send('talk-2')
      session.carryUnsentHome('talk-2')
      await settle()
      expect([reselectProjectFolder.mock.calls.length, createConversation.mock.calls.length, sendMessage.mock.calls.length]).toEqual([1, 1, 1])
      answerCreate()
      expect(await moving).toEqual({ conversationId: 'talk-3' })
      expect(view('talk-3')).toMatchObject({ text: '第一句', attachments: [], skills: [{ id: '周报整理' }] })
      expect(view('talk-2')).toMatchObject({ text: '第二句', attachments: [{ attachmentId: 'a1' }], skills: [], outgoing: undefined })
      expect(session.getState()).toMatchObject({ folderMove: null, homeText: '' })
      // 搬完就放开了，后来写的那一句照样能发。
      session.send('talk-2')
      await settle()
      expect(sendMessage).toHaveBeenCalledTimes(2)
    })

    it('are not moved while a retry of them is on its way, whichever answer it gets', async () => {
      for (const accepted of [false, true]) {
        const { session, gone, sendMessage, reselectProjectFolder, view } = await openMoving()
        session.setText('talk-2', '第二句')
        let answerRetry: () => void = () => undefined
        sendMessage.mockImplementationOnce(async () => {
          await new Promise<void>((resolve) => { answerRetry = resolve })
          return accepted ? uiOk({ accepted: true as const, conversationId: 'talk-2', turnId: 'turn-9', userMessageId: 'message-9' }) : gone
        })
        session.resend('talk-2')
        await settle()
        expect(await session.chooseProjectFolder('p1', 'talk-2')).toBeUndefined()
        expect(await session.chooseProjectFolder('p1', undefined, ['talk-1', 'talk-2'])).toBeUndefined()
        expect(reselectProjectFolder).not.toHaveBeenCalled()
        answerRetry()
        await settle()
        expect(view('talk-2')?.text).toBe('第二句')
        expect(session.getState()).toMatchObject({ folderMove: null, homeText: '' })
        if (!accepted) expect(view('talk-2')?.outgoing).toMatchObject({ text: '第一句', status: { kind: 'blocked' } })
        expect(view('talk-3')).toBeUndefined()
        expect(await session.chooseProjectFolder('p1', undefined, ['talk-1', 'talk-2'])).toEqual({})
        expect(reselectProjectFolder).toHaveBeenCalledOnce()
      }
    })

    it('keep the folder for a new conversation when nothing was left unsent, and choose the ordinary way without a project', async () => {
      const reselectProjectFolder = vi.fn<ChatBridgeService['reselectProjectFolder']>()
      const createConversation = vi.fn<ChatBridgeService['createConversation']>()
      const { session } = await openWithChoices([], { reselectProjectFolder, createConversation })
      expect(await session.chooseProjectFolder(undefined, undefined)).toEqual({})
      expect(session.getState().folderId).not.toBeNull()
      expect(reselectProjectFolder).not.toHaveBeenCalled()
      expect(createConversation).not.toHaveBeenCalled()
    })

    it('name the project a new conversation was to be in once there are words for it, not before', async () => {
      const { session, handed } = await openWithChoices()
      session.startIn({ providerId: 'codex', projectId: 'p1', name: '网店' })
      expect(handed).toEqual([])
      session.setHomeText('整理')
      expect(handed.at(-1)).toEqual({ conversationId: null, text: '整理', extras: [folder] })
    })

    it('restores only the confirmed folder, keeps other missing choices and hands over each new selection', async () => {
      const homeFolder = { folderId: 'restored', displayName: '网店', isDefaultWorkspace: false }
      const draft = { conversationId: null, text: '做周报', extras: [file, skill, folder] }
      const { session, handed, createConversation } = await openWithChoices([], {
        listDrafts: async () => uiOk({ owner, maxTextLength: 50, drafts: [draft], homeFolder }),
      })
      expect(session.getState()).toMatchObject({ homeText: '做周报', folderId: 'restored', homeMissing: [file, skill] })
      expect(handed).toEqual([])
      expect(await session.sendFromHome()).toBeUndefined()
      expect(createConversation).not.toHaveBeenCalled()
      await session.browseFolder()
      expect(handed.at(-1)).toEqual({ ...draft, homeFolderId: 'f1' })
      session.selectFolder('restored')
      expect(handed.at(-1)).toEqual({ ...draft, homeFolderId: 'restored' })
      session.selectFolder(null)
      expect(handed.at(-1)).toEqual({ ...draft, extras: [file, skill] })
    })

    it('keeps the manual selection when a draft arrives after a new choice with the same name', async () => {
      let finish!: () => void
      const { session, handed } = await openWithChoices([], {
        listDrafts: () => new Promise(resolve => {
          finish = () => resolve(uiOk({
            owner, maxTextLength: 50, drafts: [{ conversationId: null, text: '原话', extras: [folder] }],
            homeFolder: { folderId: 'from-disk', displayName: '网店', isDefaultWorkspace: false },
          }))
        }),
      })
      await session.browseFolder()
      session.setHomeText('新字')
      finish()
      await settle()
      expect(session.getState()).toMatchObject({ homeText: '原话\n新字', folderId: 'f1', folders: [{ id: 'f1', name: '网店' }] })
      expect(handed.at(-1)).toEqual({ conversationId: null, text: '原话\n新字', extras: [folder], homeFolderId: 'f1' })
    })

    it('never treats a restored folder label as permission to use a matching project', async () => {
      const first = await openWithChoices()
      await first.session.browseFolder()
      first.session.setHomeText('只给手选的网店')
      const { session, createConversation } = await openWithChoices([first.handed.at(-1)!])
      const project = { providerId: 'codex', projectId: 'p2', name: folder.name }
      session.startIn(project)
      expect(session.getState()).toMatchObject({ homeText: '只给手选的网店', homeMissing: [folder], startProject: null })
      expect(await session.sendFromHome()).toBeUndefined()
      expect(createConversation).not.toHaveBeenCalled()
      session.startIn(project, true)
      expect(session.getState()).toMatchObject({ homeMissing: [], startProject: project })
    })

    it('keeps a late restored folder unconfirmed even if a project was suggested before the read finished', async () => {
      let finish!: () => void
      const { session, createConversation } = await openWithDrafts([], {
        listDrafts: () => new Promise(resolve => {
          finish = () => resolve(uiOk({ owner, maxTextLength: 50, drafts: [{ conversationId: null, text: '旧稿', extras: [folder] }] }))
        }),
      })
      const project = { providerId: 'codex', projectId: 'p2', name: folder.name }
      session.startIn(project)
      finish()
      await settle()
      session.startIn(project)
      expect(session.getState()).toMatchObject({ homeText: '旧稿', homeMissing: [folder], startProject: null })
      expect(await session.sendFromHome()).toBeUndefined()
      expect(createConversation).not.toHaveBeenCalled()
    })

    it('are written down by kind and name only, even before or after words', async () => {
      const { session, handed } = await openWithChoices()
      session.toggleSkill(null, '周报整理')
      await session.browseFolder()
      await session.addAttachments(null, 'dialog')
      expect(handed.at(-1)).toEqual({ conversationId: null, text: '', extras: [file, skill, folder] })
      handed.length = 0
      session.setHomeText('整理')
      session.selectFolder(null)
      session.setHomeText('')
      expect(handed).toEqual([
        { conversationId: null, text: '整理', extras: [file, skill, folder] },
        { conversationId: null, text: '整理', extras: [file, skill] },
        { conversationId: null, text: '', extras: [file, skill] },
      ])
    })

    it('keep a file without words busy when writing fails and release it only on retry success', async () => {
      vi.useFakeTimers()
      try {
        const { session, saveDraft, handed } = await openWithChoices()
        saveDraft.mockResolvedValueOnce(uiOk({ kept: false, problem: 'not-written', cause: 'disk-full' }))
        await session.addAttachments(null, 'dialog')
        await settle()
        expect(handed).toEqual([{ conversationId: null, text: '', extras: [file] }])
        expect(session.hasUnsentWords()).toBe(true)
        await vi.advanceTimersByTimeAsync(10_000)
        expect(handed).toHaveLength(2)
        expect(session.hasUnsentWords()).toBe(false)
      } finally {
        vi.useRealTimers()
      }
    })

    it('preserve a name-only reminder across restarts and require a decision before sending', async () => {
      const { session, stored, sent, handed, createConversation } = await openWithChoices([
        { conversationId: null, text: '', extras: [file, skill] },
        { conversationId: 'talk-2', text: '', extras: [file] },
      ])
      stored.set('talk-2', createFakeConversation('talk-2'))
      session.open('talk-2')
      await settle()
      expect(handed).toEqual([])
      expect(session.hasUnsentWords()).toBe(false)
      session.setHomeText('整理')
      session.setText('talk-2', '看看')
      await session.addAttachments(null, 'dialog')
      expect(session.getState().homeMissing).toEqual([skill])
      expect(await session.sendFromHome()).toBeUndefined()
      session.send('talk-2')
      expect(createConversation).not.toHaveBeenCalled()
      expect(sent).toEqual([])
      session.toggleSkill(null, '周报整理')
      await session.sendFromHome()
      expect(sent[0]).toMatchObject({ text: '整理', attachments: [{ name: file.name }], skillIds: [skill.name] })
      session.dismissMissing('talk-2')
      session.send('talk-2')
      expect(sent[1]).toMatchObject({ text: '看看' })
    })

    it('keeps home folder and skill reminders while a held question gets its own file back', async () => {
      const id = 'talk-2'
      const held = { ...emptyChoice, modelId: 'codex-large', permissionMode: 'ask', retryText: '整理表格', retryExtras: [file] } as const
      const { session, stored, sent, view, createConversation } = await openWithChoices([
        { conversationId: null, text: '接着写', extras: [folder, skill] },
        { conversationId: id, text: '', heldQuestions: [held] },
      ])
      stored.set(id, createFakeConversation(id))
      session.open(id)
      await settle()
      session.retryHeld(id, view(id)!.heldQuestions![0])
      expect(sent).toEqual([])
      await session.reselectRetryAttachments(id)
      session.resend(id)
      expect(sent).toHaveLength(1)
      expect(sent[0]).toMatchObject({ text: held.retryText, attachments: [{ name: file.name }] })
      expect(sent[0].skillIds).toBeUndefined()
      await session.browseFolder()
      expect(session.getState().homeMissing).toEqual([skill])
      expect(await session.sendFromHome()).toBeUndefined()
      expect(createConversation).not.toHaveBeenCalled()
    })

    it.each([true, false])('preserves a shared skill on the next draft only if it was selected for both questions (both: %s)', async both => {
      const id = 'talk-1'
      const original = { ...emptyChoice, modelId: 'codex-large', permissionMode: 'ask', retryText: '做第一周', retryExtras: [skill] } as const
      const { session, stored, handed, sent, view } = await openWithChoices([{
        conversationId: id, text: '做第二周', extras: both ? [skill] : undefined, continuation: original,
      }])
      stored.set(id, createFakeConversation(id))
      session.open(id)
      await settle()
      session.toggleSkill(id, skill.name)
      session.resend(id)
      await settle()
      expect(sent).toHaveLength(1)
      expect(sent[0]).toMatchObject({ text: original.retryText, skillIds: [skill.name] })
      expect(view(id)?.text).toBe('做第二周')
      expect(handed.at(-1)?.extras).toEqual(both ? [skill] : undefined)
      const reopened = await openWithChoices([handed.at(-1)!])
      reopened.stored.set(id, createFakeConversation(id))
      reopened.session.open(id)
      await settle()
      reopened.session.send(id)
      expect(reopened.sent).toHaveLength(both ? 0 : 1)
      session.send(id)
      expect(sent[1].text).toBe('做第二周')
      expect(sent[1].skillIds).toEqual(both ? [skill.name] : undefined)
    })

    it('does not lose the blocked question when the next draft has only a skill name', async () => {
      const id = 'talk-2'
      const first = await openWithChoices()
      first.stored.set(id, createFakeConversation(id))
      first.session.open(id)
      await settle()
      await first.session.addAttachments(id, 'dialog')
      first.sendMessage.mockResolvedValueOnce(uiErr('CONVERSATION_IN_USE', '占用'))
      first.session.setText(id, '整理表格')
      first.session.send(id)
      await settle()
      first.session.toggleSkill(id, skill.name)
      await settle()
      const saved = first.handed.at(-1)!
      expect(saved).toMatchObject({ text: '', extras: [skill], continuation: { retryText: '整理表格', retryExtras: [file] } })
      const again = await openWithChoices([saved])
      again.stored.set(id, createFakeConversation(id))
      again.session.open(id)
      await settle()
      again.session.setText(id, '下一句')
      again.session.send(id)
      again.session.resend(id)
      expect(again.sent).toEqual([])
      expect(again.view(id)).toMatchObject({ text: '下一句', missing: [skill], outgoingMissing: [file] })
      await again.session.reselectRetryAttachments(id)
      again.session.resend(id)
      expect(again.sent).toHaveLength(1)
      expect(again.sent[0]).toMatchObject({ text: '整理表格', attachments: [{ name: file.name }] })
      expect(again.view(id)).toMatchObject({ text: '下一句', missing: [skill] })
    })

    function withAttachedQuestion(id: string, status: 'failed' | 'stopped') {
      return createFakeConversation(id, { messages: [
        {
          ...createFakeMessage('q', 'turn-1', 'user', '原来的问题'),
          attachments: [{ attachmentId: 'expired', name: file.name, kind: 'text', sizeBytes: 1 }], skillIds: [skill.name],
        },
        { ...createFakeMessage('a', 'turn-1', 'assistant', ''), status, hasProgress: false },
      ] })
    }

    it('keeps a failed retry blocked until its named file is selected again', async () => {
      const id = 'talk-2'
      const { session, stored, view, handed, sent } = await openWithChoices()
      stored.set(id, withAttachedQuestion(id, 'failed'))
      session.open(id)
      await settle()
      session.retry(id, 'turn-1')
      expect(view(id)).toMatchObject({ text: '原来的问题', attachments: [], skills: [{ id: skill.name }], missing: [file] })
      expect(handed.at(-1)).toEqual({ conversationId: id, text: '原来的问题', extras: [file, skill] })
      session.send(id)
      expect(sent).toEqual([])
      await session.addAttachments(id, 'dialog')
      session.send(id)
      expect(sent).toHaveLength(1)
      expect(sent[0]).toMatchObject({ text: '原来的问题', attachments: [{ attachmentId: 'a1' }], skillIds: [skill.name] })
    })

    it('keeps both positions of a partly restored same-name pair across restarts', async () => {
      const id = 'talk-2'
      const original = withAttachedQuestion(id, 'failed')
      const first = original.messages[0]
      const attachment = first.attachments![0]
      const before = await openWithChoices()
      before.stored.set(id, { ...original, messages: [{ ...first, skillIds: [], attachments: [attachment, { ...attachment, attachmentId: 'another' }] }] })
      before.session.open(id)
      await settle()
      before.session.retry(id, 'turn-1')
      await before.session.addAttachments(id, 'dialog')
      expect(before.view(id)?.missing).toEqual([file])
      const saved = before.handed.at(-1)!
      expect(saved.extras).toEqual([file, file])
      const after = await openWithChoices([saved])
      after.stored.set(id, original)
      after.session.open(id)
      await settle()
      await after.session.addAttachments(id, 'dialog')
      after.session.send(id)
      expect(after.sent).toEqual([])
      expect(after.view(id)?.missing).toEqual([file])
      after.session.removeAttachment(id, 'a1')
      expect(after.view(id)?.missing).toEqual([file, file])
    })

    it('keeps the original image positions on disk when only the first one has been restored', async () => {
      const id = 'talk-2'
      const one = { attachmentId: 'new', kind: 'image', name: '图表.png', sizeBytes: 10 } as const
      const { session, stored, handed } = await openWithDrafts([], {
        selectAttachments: async () => uiOk({ canceled: false, added: [one], limits: createFakeCatalog([]).attachmentLimits }),
      })
      stored.set(id, createFakeConversation(id, { messages: [{
        ...createFakeMessage('q', 'turn-1', 'user', '对比图片'),
        attachments: [{ ...one, attachmentId: 'old' }, { ...one, attachmentId: 'history:q:2', name: '图片' }],
      }] }))
      session.open(id)
      await settle()
      session.retry(id, 'turn-1')
      await session.addAttachments(id, 'dialog')
      expect(handed.at(-1)?.extras).toEqual([{ kind: 'attachment', name: one.name }, { kind: 'attachment', name: '图片' }])
    })

    it('does not turn a picture awaiting confirmation into a second required file on restart', async () => {
      const id = 'talk-2'
      const chosen = { attachmentId: 'new', kind: 'image', name: '订单.png', sizeBytes: 10 } as const
      const chat: Partial<ChatBridgeService> = {
        selectAttachments: async () => uiOk({ canceled: false, added: [chosen], limits: createFakeCatalog([]).attachmentLimits }),
      }
      const original = createFakeConversation(id, { messages: [{
        ...createFakeMessage('q', 'turn-1', 'user', '看图'),
        attachments: [{ ...chosen, attachmentId: 'history:q:1', name: '图片' }],
      }] })
      const before = await openWithDrafts([], chat)
      before.stored.set(id, original)
      before.session.open(id)
      await settle()
      before.session.retry(id, 'turn-1')
      await before.session.addAttachments(id, 'dialog')
      const saved = before.handed.at(-1)!
      expect(saved.extras).toEqual([{ kind: 'attachment', name: '图片' }])
      const after = await openWithDrafts([saved], chat)
      after.stored.set(id, original)
      after.session.open(id)
      await settle()
      await after.session.addAttachments(id, 'dialog')
      after.session.confirmRetryImage(id, chosen.attachmentId, 0)
      expect(after.handed.at(-1)?.extras).toEqual([{ kind: 'attachment', name: chosen.name }])
      after.session.send(id)
      expect(after.sent[0].attachments).toEqual([chosen])
    })

    it('keeps a stopped retry blocked through editing and restart until explicitly dismissed', async () => {
      const id = 'talk-2'
      const original = withAttachedQuestion(id, 'stopped')
      const before = await openWithChoices()
      before.stored.set(id, original)
      before.session.open(id)
      await settle()
      before.session.retry(id, 'turn-1')
      before.session.setText(id, '')
      before.session.setText(id, '改过的问题')
      before.session.send(id)
      expect(before.sent).toEqual([])
      const { session, stored, view, sent } = await openWithChoices([before.handed.at(-1)!])
      stored.set(id, original)
      session.open(id)
      await settle()
      expect(view(id)).toMatchObject({ text: '改过的问题', missing: [file, skill] })
      session.send(id)
      expect(sent).toEqual([])
      session.dismissMissing(id)
      session.send(id)
      expect(sent.map(input => input.text)).toEqual(['改过的问题'])
      expect(sent[0].attachments).toBeUndefined()
    })

    it.each(['words', 'whitespace', 'attachment', 'skill', 'reminder'])('keeps the next draft separate when retrying with existing %s', async existing => {
      const id = 'talk-2'
      const { session, stored, view, notes, sent } = await openWithChoices(existing === 'reminder' ? [{ conversationId: id, text: '', extras: [file] }] : [])
      stored.set(id, withAttachedQuestion(id, 'failed'))
      session.open(id)
      await settle()
      if (existing === 'words') session.setText(id, '下一句')
      if (existing === 'whitespace') session.setText(id, '  ')
      if (existing === 'attachment') await session.addAttachments(id, 'dialog')
      if (existing === 'skill') session.toggleSkill(id, skill.name)
      const draft = view(id)
      session.retry(id, 'turn-1')
      expect(view(id)).toEqual(draft)
      expect(notes.at(-1)).toContain('草稿')
      expect(sent).toEqual([])
      if (existing === 'words') {
        session.send(id)
        expect(sent[0].text).toBe('下一句')
        expect(sent[0].skillIds).toBeUndefined()
        expect(sent[0].attachments).toBeUndefined()
      }
    })

    it('never resends a restored message without the missing file', async () => {
      const { session, stored, sent, view } = await openWithChoices([
        { conversationId: 'talk-2', text: '', unconfirmedText: '看看', unconfirmedExtras: [file] },
      ])
      stored.set('talk-2', createFakeConversation('talk-2'))
      session.open('talk-2')
      await settle()
      session.resend('talk-2')
      expect(sent).toEqual([])
      expect(view('talk-2')).toMatchObject({ text: '看看', missing: [file] })
      await session.addAttachments('talk-2', 'dialog')
      session.send('talk-2')
      expect(sent[0]).toMatchObject({ text: '看看', attachments: [{ name: file.name }] })
    })

    it('are named when the words come back without them, until they are chosen again or waved away', async () => {
      const { session, handed, view, stored } = await openWithChoices([
        { conversationId: null, text: '上次写的', extras: [file, skill, folder] }, { conversationId: 'talk-2', text: '接着问', extras: [skill] },
      ])
      const missing = () => session.getState().homeMissing
      expect(missing()).toEqual([file, skill, folder])
      expect(session.getState()).toMatchObject({ homeSkills: [], homeAttachments: [], folderId: null })
      expect(session.hasUnsentWords()).toBe(false)
      expect(handed).toEqual([])
      session.setHomeText('上次写的，接着写')
      expect(handed, 'another restart must say it again').toEqual([{ conversationId: null, text: '上次写的，接着写', extras: [file, skill, folder] }])
      session.toggleSkill(null, '周报整理')
      expect(missing()).toEqual([file, folder])
      await session.browseFolder()
      expect(missing()).toEqual([file])
      await session.addAttachments(null, 'dialog')
      expect(missing()).toEqual([])

      stored.set('talk-2', createFakeConversation('talk-2'))
      session.open('talk-2')
      await settle()
      expect(view('talk-2')).toMatchObject({ text: '接着问', skills: [], missing: [skill] })
      handed.length = 0
      session.dismissMissing('talk-2')
      expect(view('talk-2')?.missing ?? []).toEqual([])
      expect(handed).toEqual([{ conversationId: 'talk-2', text: '接着问' }])
    })

    it('are known again by a name too long to be written down in full', async () => {
      const long = `${'很长的文件名'.repeat(30)}.csv`
      const { session, handed } = await openWithChoices([], {
        selectAttachments: async () => uiOk({ canceled: false, added: [{ attachmentId: 'a1', name: long, kind: 'text', sizeBytes: 1 }] } as never),
      })
      session.setHomeText('整理')
      await session.addAttachments(null, 'dialog')
      const kept = handed.at(-1)!
      expect(kept.extras).toEqual([{ kind: 'attachment', name: long.slice(0, 120) }])
      const again = await openWithChoices([kept], {
        selectAttachments: async () => uiOk({ canceled: false, added: [{ attachmentId: 'a2', name: long, kind: 'text', sizeBytes: 1 }] } as never),
      })
      expect(again.session.getState().homeMissing).toEqual(kept.extras)
      await again.session.addAttachments(null, 'dialog')
      expect(again.session.getState().homeMissing).toEqual([])
    })

    it('are of no interest once the words are sent or deleted', async () => {
      const { session } = await openWithChoices([{ conversationId: null, text: '上次写的', extras: [skill] }])
      session.setHomeText('  ')
      expect(session.getState().homeMissing).toEqual([])
      const again = await openWithChoices([{ conversationId: null, text: '上次写的', extras: [skill] }])
      expect(await again.session.sendFromHome()).toBeUndefined()
      expect(again.session.getState().homeMissing).toEqual([skill])
      again.session.dismissMissing(null)
      expect(await again.session.sendFromHome()).toBe('talk-1')
      expect(again.session.getState().homeMissing).toEqual([])
    })

    it('go along with a message that stopped for lack of money, and with one that may have arrived', async () => {
      const { session, handed, view, stored, sendMessage } = await openWithChoices([
        { conversationId: 'talk-3', text: '', unconfirmedText: '其实到了', unconfirmedExtras: [skill] },
        { conversationId: 'talk-4', text: '', unconfirmedText: '真的没到', unconfirmedExtras: [skill] },
      ])
      stored.set('talk-2', createFakeConversation('talk-2'))
      session.open('talk-2')
      await settle()
      sendMessage.mockResolvedValueOnce(uiErr('INSUFFICIENT_BALANCE', '余额不足'))
      session.toggleSkill('talk-2', '周报整理')
      session.setText('talk-2', '整理')
      session.send('talk-2')
      expect(handed.at(-1)).toEqual({ conversationId: 'talk-2', text: '', unconfirmedText: '整理', unconfirmedExtras: [skill] })
      await settle()
      expect(handed.at(-1)).toEqual({ conversationId: 'talk-2', text: '整理', extras: [skill] })

      stored.set('talk-3', { ...createFakeConversation('talk-3'), messages: [createFakeMessage('m1', 'turn-1', 'user', '其实到了')] })
      stored.set('talk-4', createFakeConversation('talk-4'))
      session.open('talk-3')
      session.open('talk-4')
      await settle()
      expect(view('talk-3')).toMatchObject({ outgoing: undefined, text: '' })
      session.setText('talk-3', '下一句')
      expect(handed.at(-1)).toEqual({ conversationId: 'talk-3', text: '下一句' })
      // 客户另发一句，没到的那句退回输入框，当时带着什么也要说。
      session.setText('talk-4', '另一句')
      session.send('talk-4')
      expect(view('talk-4')).toMatchObject({ text: '真的没到', missing: [skill] })
    })

    it('say so when a new login of the same person, or a returned message, has no folder any more', async () => {
      const { session } = await openWithChoices()
      await session.browseFolder()
      session.signIn('xm:7')
      expect(session.getState()).toMatchObject({ folderId: null, homeMissing: [folder] })
      session.dismissMissing(null)
      session.returnToHome('做周报', 'f1', [])
      expect(session.getState()).toMatchObject({ homeText: '做周报', folderId: null, homeMissing: [{ kind: 'folder', name: '' }] })
    })
  })
})

describe('skills that go with one message', () => {
  const report = { id: '周报整理', name: '周报整理', summary: '' }
  const table = { id: 'table', name: 'table', summary: '' }
  const canUseSkills = { skillSupport: { supported: true, invocationPrefix: '$', maxSkillsPerMessage: 2 } } as const

  async function openWithSkills(chat: Partial<ChatBridgeService> = {}) {
    const opened = await open({ listProviders: async () => uiOk(createFakeCatalog([createFakeProvider('codex', canUseSkills), createFakeProvider('claude')])), ...chat })
    const listForChat = vi.fn(async (_: { readonly providerId: string }): Promise<UiResult<{ readonly skills: readonly SkillForChat[] }, SkillsErrorCode>> => uiOk({ skills: [report, table] }))
    opened.session.connectSkills({ listForChat })
    await opened.session.loadSkills('codex')
    return { ...opened, listForChat }
  }

  it('sends the chosen skills once and starts the next message without them', async () => {
    const { session, sent, view, start, emit } = await openWithSkills()
    const finish = (id: string, turnId: string, text: string) => {
      start(id, turnId, text)
      emit({ type: 'turn-completed', sessionRevision: 1, conversationId: id, turnId, message: createFakeMessage(`${turnId}:reply`, turnId, 'assistant', '好的'), contextUsage: { status: 'unknown', reason: 'provider-unreported' } })
    }
    session.toggleSkill(null, report.id)
    session.toggleSkill(null, table.id)
    session.toggleSkill(null, table.id)
    session.setHomeText('整理这一周')
    const id = await session.sendFromHome() as string
    await settle()
    expect(sent[0]).toMatchObject({ text: '整理这一周', skillIds: ['周报整理'] })
    expect([session.getState().homeSkills, view(id)?.skills]).toEqual([[], []])
    finish(id, 'turn-1', '整理这一周')
    session.toggleSkill(id, table.id)
    session.setText(id, '再来一份')
    session.send(id)
    await settle()
    finish(id, 'turn-2', '再来一份')
    session.setText(id, '不带技能')
    session.send(id)
    await settle()
    expect(sent.slice(1).map(({ text, skillIds }) => [text, skillIds])).toEqual([['再来一份', ['table']], ['不带技能', undefined]])
  })

  it('takes no more than one message may carry', async () => {
    const { session, notes, listForChat } = await openWithSkills()
    listForChat.mockResolvedValue(uiOk({ skills: [report, table, { id: 'third', name: 'third', summary: '' }] }))
    await session.loadSkills('codex')
    for (const id of ['周报整理', 'table', 'third', 'unknown']) session.toggleSkill(null, id)
    expect(session.getState().homeSkills.map(({ id }) => id)).toEqual(['周报整理', 'table'])
    expect(notes).toEqual(['每条消息最多使用 2 个技能'])
  })

  it('looks again right before a conversation is made, and makes none when a skill is gone or the list cannot be read', async () => {
    const { session, notes, sent, createConversation, listForChat } = await openWithSkills()
    session.toggleSkill(null, report.id)
    session.setHomeText('整理这一周')
    listForChat.mockResolvedValueOnce(uiErr('FAILED', '技能没有读到'))
    await expect(session.sendFromHome()).resolves.toBeUndefined()
    expect(notes).toEqual(['没有读到技能，消息没有发送，请重试'])
    listForChat.mockResolvedValueOnce(uiOk({ skills: [table] }))
    await expect(session.sendFromHome()).resolves.toBeUndefined()
    expect(session.getState()).toMatchObject({ creating: false, homeText: '整理这一周', homeSkills: [report], skillLists: { codex: { status: 'ready', items: [table] } } })
    expect([createConversation.mock.calls, sent]).toEqual([[], []])
  })

  it('gives the words and the skills back when the main process no longer finds one', async () => {
    const { session, notes, sendMessage, view, listForChat } = await openWithSkills()
    session.toggleSkill(null, report.id)
    session.setHomeText('整理这一周')
    sendMessage.mockResolvedValueOnce(uiErr('SKILL_UNAVAILABLE', '没有找到所选的技能'))
    const id = await session.sendFromHome() as string
    listForChat.mockResolvedValue(uiOk({ skills: [] }))
    await settle()
    expect(view(id)).toMatchObject({ text: '整理这一周', skills: [report], outgoing: undefined })
    expect(session.getState().skillLists.codex).toEqual({ status: 'ready', items: [] })
    expect(notes).toEqual(['没有找到所选的技能'])
  })

  it('keeps the skills with a message that is sent again, under the same number', async () => {
    const { session, sent, sendMessage, view } = await openWithSkills()
    session.toggleSkill(null, report.id)
    session.setHomeText('整理这一周')
    sendMessage.mockResolvedValueOnce(uiErr('NETWORK_ERROR', '网络断开'))
    const id = await session.sendFromHome() as string
    await settle()
    expect(view(id)?.outgoing?.attachments.map(({ name }) => name)).toEqual(['周报整理'])
    session.resend(id)
    await settle()
    expect(sent.map(({ clientRequestId, skillIds }) => [clientRequestId, skillIds])).toEqual([['id-1', ['周报整理']], ['id-1', ['周报整理']]])
  })

  it('keeps what was chosen when the AI is changed, and forgets it for the next person', async () => {
    const { session } = await openWithSkills()
    session.toggleSkill(null, report.id)
    session.selectProvider('claude')
    expect(session.getState().homeSkills).toEqual([report])
    session.signIn('xm:8')
    expect(session.getState()).toMatchObject({ homeSkills: [], skillLists: {} })
  })

  it('looks again for a chosen skill when the page or the window comes back, and only then', async () => {
    const { session, listForChat, stored } = await openWithSkills()
    listForChat.mockClear()
    session.refreshSkills(null)
    expect(listForChat).not.toHaveBeenCalled()
    session.toggleSkill(null, report.id)
    listForChat.mockResolvedValueOnce(uiOk({ skills: [table] }))
    session.refreshSkills(null)
    await settle()
    expect(session.getState().skillLists.codex.items).toEqual([table])
    session.refreshSkills(null)
    await settle()
    expect(session.getState().skillLists.codex.items).toEqual([report, table])
    stored.set('talk-2', createFakeConversation('talk-2'))
    session.open('talk-2')
    await settle()
    session.toggleSkill('talk-2', table.id)
    listForChat.mockClear()
    session.refreshSkills('talk-2')
    expect(listForChat.mock.calls).toEqual([[{ providerId: 'codex' }]])
    // 换成用不了技能的那一家，读了也没有用。
    session.selectProvider('claude')
    session.refreshSkills(null)
    expect(listForChat).toHaveBeenCalledTimes(1)
  })

  it('gives the words and the skills back when the customer stops before anything was sent', async () => {
    const { session, sendMessage, view } = await openWithSkills()
    session.toggleSkill(null, report.id)
    session.setHomeText('整理这一周')
    sendMessage.mockResolvedValueOnce(uiErr('TURN_NOT_RUNNING', '当前没有正在回答的内容。'))
    const id = await session.sendFromHome() as string
    await settle()
    expect(view(id)).toMatchObject({ text: '整理这一周', skills: [report], outgoing: undefined })
  })

  it('shows the newest list when an older read comes back later', async () => {
    const { session, listForChat } = await openWithSkills()
    let finish: (value: UiResult<{ readonly skills: readonly SkillForChat[] }, SkillsErrorCode>) => void = () => undefined
    listForChat.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve }))
    const slow = session.loadSkills('codex')
    listForChat.mockResolvedValueOnce(uiOk({ skills: [table] }))
    await session.loadSkills('codex')
    finish(uiOk({ skills: [report] }))
    await slow
    expect(session.getState().skillLists.codex.items).toEqual([table])
  })
})

describe('a new conversation in a project of a tool', () => {
  const shop = { providerId: 'codex', projectId: 'p1', name: '网店' }

  async function openTalk(chat: Partial<ChatBridgeService> = {}) {
    const opened = await open({ selectProjectFolder: async () => uiOk({ canceled: false, folder: { folderId: 'f1', displayName: '账本', isDefaultWorkspace: false } }), ...chat })
    opened.stored.set('talk-2', { ...createFakeConversation('talk-2'), projectFolder: { folderId: 'f9', displayName: '网店', isDefaultWorkspace: false } })
    opened.session.open('talk-2')
    await settle()
    return opened
  }

  it('is made by the number of the project, not by a folder, and the next one is free again', async () => {
    const { session, createConversation } = await openTalk()
    await session.browseFolder()
    session.startIn(shop, true)
    expect(session.getState()).toMatchObject({ startProject: shop, folderId: null })
    session.setHomeText('整理')
    await session.loadDefaults('claude')
    await session.sendFromHome('claude')
    expect(createConversation).toHaveBeenLastCalledWith(expect.objectContaining({ providerId: 'claude', projectId: 'p1' }))
    expect(createConversation.mock.lastCall?.[0]).not.toHaveProperty('projectFolderId')
    expect(session.getState().startProject).toBeNull()
  })

  it('keeps the words and the project when it could not be made', async () => {
    const createConversation = vi.fn<ChatBridgeService['createConversation']>(async () => uiErr('PROJECT_FOLDER_NOT_FOUND', '无法确认项目文件夹，请重新选择。'))
    const { session, notes } = await openTalk({ createConversation })
    session.startIn(shop)
    session.setHomeText('整理')
    expect(await session.sendFromHome('codex')).toBeUndefined()
    expect(session.getState()).toMatchObject({ homeText: '整理', startProject: shop, creating: false })
    expect(notes).toEqual(['无法确认项目文件夹，请重新选择。'])
  })

  it('starts where the customer is unless they chose a folder or already wrote something for another place', async () => {
    const { session } = await openTalk()
    const place = () => [session.getState().startProject?.projectId ?? null, session.getState().folderId]
    session.startIn(shop)
    session.startIn({ providerId: 'codex', projectId: 'p2', name: '对账' })
    expect(place()).toEqual(['p2', null])
    session.startIn(null)
    expect(place()).toEqual([null, null])
    session.setHomeText('写给新文件夹的')
    session.startIn(shop)
    expect(place()).toEqual([null, null])
    session.startIn(shop, true)
    expect(place()).toEqual(['p1', null])
    session.startIn(null)
    expect(place()).toEqual(['p1', null])
    await session.browseFolder()
    session.setHomeText('')
    session.startIn(shop)
    expect(place()).toEqual([null, 'f1'])
    session.startIn(shop, true)
    session.selectFolder(null)
    expect(place()).toEqual([null, null])
  })

  it('says at home that the project stayed behind only when there are words for it, and finds it again', async () => {
    const { session } = await openTalk()
    session.startIn(shop)
    session.leaveProject()
    expect(session.getState()).toMatchObject({ startProject: null, homeMissing: [] })
    session.startIn(shop)
    session.setHomeText('整理')
    session.leaveProject()
    expect(session.getState()).toMatchObject({ startProject: null, homeText: '整理', homeMissing: [{ kind: 'folder', name: '网店' }] })
    // 在首页点发送会放进新文件夹，客户看过那一句以前发不出去。
    expect(await session.sendFromHome()).toBeUndefined()
    session.startIn({ providerId: 'codex', projectId: 'p2', name: '对账' })
    expect(session.getState()).toMatchObject({ startProject: null, homeMissing: [{ name: '网店' }] })
    session.startIn(shop)
    expect(session.getState()).toMatchObject({ startProject: shop, homeMissing: [] })
  })

  it('does not reconnect a draft to a different project with the same name', async () => {
    const { session, createConversation } = await openTalk()
    session.startIn(shop)
    session.setHomeText('只写给原来的项目')
    session.leaveProject()
    session.startIn({ ...shop, projectId: 'p2' })
    expect(session.getState()).toMatchObject({ startProject: null, homeText: '只写给原来的项目', homeMissing: [{ kind: 'folder', name: shop.name }] })
    expect(await session.sendFromHome('codex')).toBeUndefined()
    expect(createConversation).not.toHaveBeenCalled()
  })

  it('reconnects a renamed project by its original id and forgets it when the draft is cleared', async () => {
    const { session } = await openTalk()
    session.startIn(shop)
    session.setHomeText('整理')
    session.leaveProject()
    const renamed = { ...shop, name: '改名后的网店' }
    session.startIn(renamed)
    expect(session.getState()).toMatchObject({ startProject: renamed, homeMissing: [] })
    session.leaveProject()
    session.setHomeText('')
    session.setHomeText('另一件事')
    session.startIn(shop)
    expect(session.getState()).toMatchObject({ startProject: null, homeText: '另一件事', homeMissing: [] })
  })

  it('does not replace a hand-picked draft folder while repairing another project', async () => {
    const { session } = await openTalk({
      reselectProjectFolder: async () => uiOk({ canceled: false, folder: { folderId: 'f2', displayName: '新位置', isDefaultWorkspace: false } }),
    })
    await session.browseFolder()
    session.setHomeText('留给账本')
    await session.chooseProjectFolder('p2', undefined)
    expect(session.getState()).toMatchObject({ homeText: '留给账本', folderId: 'f1', homeMissing: [] })
  })

  it('requires a fresh choice when the original column removes the draft project, even while at home', async () => {
    for (const away of [false, true]) {
      const { session, createConversation } = await openTalk()
      const project = { ...shop, providerId: 'codex' }
      session.startIn(project)
      session.setHomeText('只给网店')
      if (away) session.leaveProject()
      session.leaveProject({ projectId: shop.projectId, providerId: 'codex' })
      session.startIn(project)
      expect(session.getState()).toMatchObject({ homeText: '只给网店', startProject: null, homeMissing: [{ kind: 'folder', name: shop.name }] })
      expect(await session.sendFromHome()).toBeUndefined()
      expect(createConversation).not.toHaveBeenCalled()
      await session.browseFolder()
      expect(session.getState()).toMatchObject({ folderId: 'f1', homeMissing: [] })
    }
  })

  it('leaves both drafts in place when the folder picker for an unlisted conversation is canceled', async () => {
    const selectProjectFolder = vi.fn<ChatBridgeService['selectProjectFolder']>(async () => uiOk({ canceled: true, folder: null }))
    const { session, sendMessage, createConversation, view } = await openTalk({ selectProjectFolder })
    session.startIn(shop)
    session.setHomeText('另一份草稿')
    session.setText('talk-2', '没发出去的原话')
    sendMessage.mockResolvedValue(uiErr('ATTACHMENT_LIMIT_EXCEEDED', '这个对话里的图片或内容太多'))
    session.send('talk-2')
    await settle()
    await Promise.all([session.continueInNew('talk-2', undefined), session.continueInNew('talk-2', undefined)])
    expect(selectProjectFolder).toHaveBeenCalledTimes(1)
    expect(createConversation).not.toHaveBeenCalled()
    expect(sendMessage).toHaveBeenCalledTimes(1)
    expect(view('talk-2')).toMatchObject({ outgoing: { text: '没发出去的原话' }, forking: false })
    expect(session.getState()).toMatchObject({ homeText: '另一份草稿', startProject: shop })
  })

  it('stays with the same person signing in again and goes with anybody else', async () => {
    const { session } = await openTalk()
    session.startIn(shop)
    session.setHomeText('整理')
    session.signIn('xm:7')
    await settle()
    expect(session.getState()).toMatchObject({ startProject: shop, homeText: '整理', homeMissing: [] })
    session.signIn('xm:8')
    expect(session.getState().startProject).toBeNull()
  })

  it('opens the folder a project uses now by the number of the project, once while it is opening', async () => {
    const openProjectFolder = vi.fn<ChatBridgeService['openProjectFolder']>(async () => uiErr('PROJECT_FOLDER_NOT_FOUND', '无法确认项目文件夹，请重新选择。'))
    const { session, notes } = await open({ openProjectFolder })
    await Promise.all([session.openProject('p1'), session.openProject('p1')])
    expect(openProjectFolder.mock.calls).toEqual([[{ projectId: 'p1' }]])
    expect(notes).toEqual(['无法确认项目文件夹，请重新选择。'])
  })

  it('takes over the words of a conversation that can take no more, leaving the draft at home alone', async () => {
    for (const projectId of ['p1', null]) {
      const { session, sendMessage, createConversation, view } = await openTalk()
      session.setHomeText('首页写着的')
      expect(await session.continueInNew('talk-2', projectId)).toEqual({})
      expect(createConversation).not.toHaveBeenCalled()
      session.setText('talk-2', '整理')
      sendMessage.mockResolvedValue(uiErr('ATTACHMENT_LIMIT_EXCEEDED', '这个对话里的图片或内容太多'))
      session.send('talk-2')
      await settle()
      let answer: () => void = () => undefined
      createConversation.mockImplementationOnce(async () => {
        await new Promise<void>((resolve) => { answer = resolve })
        return uiErr('PROVIDER_UNAVAILABLE', '对话没有建成，请重试')
      })
      const first = session.continueInNew('talk-2', projectId)
      await settle()
      expect(view('talk-2')).toMatchObject({ forking: true })
      // 点两下只建一条，这中间也不能又去重试。
      expect(await session.continueInNew('talk-2', projectId)).toBeUndefined()
      session.resend('talk-2')
      answer()
      expect(await first).toBeUndefined()
      expect(view('talk-2')).toMatchObject({ forking: false, outgoing: { text: '整理' } })
      expect(await session.continueInNew('talk-2', projectId)).toEqual({ conversationId: 'talk-1' })
      expect(createConversation).toHaveBeenCalledTimes(2)
      const input = createConversation.mock.lastCall?.[0]
      if (projectId === null) expect(input).not.toHaveProperty('projectId')
      else expect(input).toMatchObject({ projectId })
      expect(view('talk-1')).toMatchObject({ text: '整理' })
      expect(view('talk-2')).toMatchObject({ text: '', outgoing: undefined })
      expect([sendMessage.mock.calls.length, session.getState().homeText]).toEqual([1, '首页写着的'])
    }
  })
})

describe('chat session on the home page', () => {
  it('deduplicates folder clicks only within the same conversation', async () => {
    const openProjectFolder = vi.fn<ChatBridgeService['openProjectFolder']>(async () => uiOk({ opened: true as const }))
    const { session } = await open({ openProjectFolder })
    await Promise.all([session.openFolder('shared', 'first'), session.openFolder('shared', 'first'), session.openFolder('shared', 'next')])
    expect(openProjectFolder.mock.calls).toEqual([
      [{ folderId: 'shared', conversationId: 'first' }],
      [{ folderId: 'shared', conversationId: 'next' }],
    ])
  })

  it('opens a folder once per sign-in while pending, and never lets the old reply unlock the new one', async () => {
    let finishOld: () => void = () => undefined
    let finishNew: () => void = () => undefined
    const old = new Promise<void>((resolve) => { finishOld = resolve })
    const next = new Promise<void>((resolve) => { finishNew = resolve })
    const openProjectFolder = vi.fn<ChatBridgeService['openProjectFolder']>(async () => uiOk({ opened: true as const }))
      .mockImplementationOnce(async () => { await old; return uiErr('PROJECT_FOLDER_NOT_FOUND', '上次登录的失败') })
      .mockImplementationOnce(async () => { await next; return uiErr('PROJECT_FOLDER_NOT_FOUND', '请重新选择') })
    const { session, notes } = await open({ openProjectFolder })
    const first = session.openFolder('same')
    const duplicate = session.openFolder('same')
    expect(openProjectFolder).toHaveBeenCalledTimes(1)
    session.signIn('xm:8')
    const second = session.openFolder('same')
    finishOld()
    await Promise.all([first, duplicate])
    const repeated = session.openFolder('same')
    await session.openFolder('other')
    expect(openProjectFolder.mock.calls.map(([input]) => input.folderId)).toEqual(['same', 'same', 'other'])
    finishNew()
    await Promise.all([second, repeated])
    expect(notes).toEqual(['请重新选择'])
    await session.openFolder('same')
    expect(openProjectFolder).toHaveBeenCalledTimes(4)
  })

  it('opens the chosen folder by its number, says why it could not, and keeps the choice', async () => {
    const openProjectFolder = vi.fn(async (_: { readonly folderId: string }): Promise<UiResult<{ readonly opened: true }, ChatErrorCode>> => uiOk({ opened: true }))
    const { session, notes } = await open({
      selectProjectFolder: async () => uiOk({ canceled: false, folder: { folderId: 'folder-1', displayName: '网店', isDefaultWorkspace: false } }),
      openProjectFolder,
    })
    await session.browseFolder()
    await session.openFolder('folder-1')
    expect([openProjectFolder.mock.calls, notes]).toEqual([[[{ folderId: 'folder-1' }]], []])
    openProjectFolder.mockResolvedValue(uiErr('PROJECT_FOLDER_NOT_FOUND', '这个文件夹已不存在'))
    await session.openFolder('folder-1')
    expect(notes).toEqual(['这个文件夹已不存在'])
    expect(session.getState().folderId).toBe('folder-1')
  })

  it('sends exactly the options on screen, once, and gives the new conversation back at once', async () => {
    const { session, sent, createConversation, sendMessage, view } = await open()
    sendMessage.mockImplementation(() => new Promise(() => undefined))
    session.changeHomeSelection({ permissionId: 'auto' })
    session.setHomeText('整理订单')
    const [first, second] = await Promise.all([session.sendFromHome(), session.sendFromHome()])
    expect([first, second]).toEqual(['talk-1', undefined])
    expect(createConversation).toHaveBeenCalledOnce()
    expect(createConversation).toHaveBeenCalledWith({ providerId: 'codex', title: '整理订单', modelId: 'codex-large', reasoningEffort: 'high', permissionMode: 'auto', interactionMode: 'default' })
    expect(sent).toEqual([{ conversationId: 'talk-1', clientRequestId: 'id-1', text: '整理订单', modelId: 'codex-large', reasoningEffort: 'high', permissionMode: 'auto', interactionMode: 'default' }])
    expect(session.getState().homeText).toBe('')
    expect(view('talk-1')?.outgoing?.status).toEqual({ kind: 'sending' })
  })

  it('keeps what was typed while the conversation was being created', async () => {
    const { session } = await open()
    session.setHomeText('整理订单')
    const sending = session.sendFromHome()
    session.setHomeText('整理订单，还有发票')
    await sending
    expect(session.getState().homeText).toBe('整理订单，还有发票')
  })

  it('keeps the words when the conversation could not be created', async () => {
    const { session, sent, notes, createConversation } = await open()
    createConversation.mockResolvedValue(uiErr('TOOL_NOT_INSTALLED', '尚未安装 Codex'))
    session.setHomeText('整理订单')
    await expect(session.sendFromHome()).resolves.toBeUndefined()
    expect(session.getState()).toMatchObject({ homeText: '整理订单', creating: false })
    expect(notes).toEqual(['尚未安装 Codex'])
    expect(sent).toEqual([])
  })

  it('creates the conversation without a name when only the name was refused', async () => {
    const { session, createConversation, sent } = await open()
    createConversation.mockResolvedValueOnce(uiErr('INVALID_INPUT', '名称不可用'))
    session.setHomeText('整理订单')
    await expect(session.sendFromHome()).resolves.toBe('talk-1')
    expect(createConversation.mock.calls[1]?.[0]).not.toHaveProperty('title')
    await settle()
    expect(sent).toHaveLength(1)
  })

  it('offers a chosen folder for one conversation only', async () => {
    let picked = 0
    const { session, createConversation } = await open({
      selectProjectFolder: async () => uiOk({ canceled: false, folder: { folderId: `folder-${picked += 1}`, displayName: '网店', isDefaultWorkspace: false } }),
    })
    await session.browseFolder()
    expect(session.getState()).toMatchObject({ folderId: 'folder-1', folders: [{ id: 'folder-1', name: '网店' }] })
    session.setHomeText('整理订单')
    await session.sendFromHome()
    expect(createConversation).toHaveBeenLastCalledWith(expect.objectContaining({ projectFolderId: 'folder-1' }))
    expect(session.getState()).toMatchObject({ folderId: null, folders: [] })
    await session.browseFolder()
    session.setHomeText('再整理一次')
    await session.sendFromHome()
    expect(createConversation).toHaveBeenLastCalledWith(expect.objectContaining({ projectFolderId: 'folder-2' }))
  })

  it('takes a refused folder off the menu and keeps it after any other failure', async () => {
    const { session, createConversation, notes } = await open({
      selectProjectFolder: async () => uiOk({ canceled: false, folder: { folderId: 'folder-1', displayName: '网店', isDefaultWorkspace: false } }),
    })
    await session.browseFolder()
    session.setHomeText('整理订单')
    createConversation.mockResolvedValue(uiErr('TOOL_NOT_INSTALLED', '尚未安装 Codex'))
    await session.sendFromHome()
    expect(session.getState().folderId).toBe('folder-1')
    createConversation.mockResolvedValue(uiErr('INVALID_INPUT', '无法使用这个项目文件夹，请重新选择。'))
    await session.sendFromHome()
    expect(session.getState()).toMatchObject({ folderId: null, folders: [], homeText: '整理订单' })
    expect(notes.at(-1)).toBe('无法使用这个项目文件夹，请重新选择。')
  })

  it('starts with the AI the main process picked and remembers each AI separately', async () => {
    const setDefaultProvider = vi.fn(async () => uiErr('UNSUPPORTED', '') as never)
    const { session } = await open({ setDefaultProvider })
    expect(session.getState().providerId).toBe('codex')
    session.changeHomeSelection({ modelId: 'codex-small' })
    session.selectProvider('claude')
    await settle()
    expect(setDefaultProvider).toHaveBeenCalledWith({ providerId: 'claude' })
    expect(session.getState().choices.claude?.modelId).toBe('claude-large')
    // 小模型没有思考强度，不能把原来那一档带过去。
    expect(session.getState().choices.codex).toMatchObject({ modelId: 'codex-small', reasoningEffort: null })
  })

  it('shows a tool that is not installed when it is picked, without remembering it as the default', async () => {
    const setDefaultProvider = vi.fn(async () => uiOk({}) as never)
    const missing = createFakeProvider('claude', { availability: 'not-installed', models: [], permissionSupport: { supported: false } })
    const { session, emit } = await open({ setDefaultProvider, listProviders: async () => uiOk(createFakeCatalog([createFakeProvider('codex'), missing])) })
    session.selectProvider('claude')
    await settle()
    expect(session.getState().providerId).toBe('claude')
    // 记成默认的话，新客户下次打开软件，它会自己装起来。
    expect(setDefaultProvider).not.toHaveBeenCalled()
    emit({ type: 'providers-changed', sessionRevision: 1, snapshot: createFakeCatalog([createFakeProvider('codex'), createFakeProvider('claude')]) })
    await settle()
    expect(session.getState()).toMatchObject({ providerId: 'claude' })
    expect(session.getState().choices.claude?.modelId).toBe('claude-large')
  })

  it('reports the failure of this reload even with a previous detail on screen', async () => {
    const { session, stored, view } = await open()
    stored.set('talk-1', createFakeConversation('talk-1'))
    session.open('talk-1')
    await settle()
    const before = view('talk-1').detail
    stored.clear()
    expect(await session.reload('talk-1')).toMatchObject({ ok: false, customerMessage: '对话不存在' })
    expect(view('talk-1').detail).toBe(before)
    expect(view('talk-1').detailStale).toBe(true)
  })

  it('preserves the reason until the initial conversation list can be read', async () => {
    const listConversations = vi.fn<ChatBridgeService['listConversations']>().mockResolvedValueOnce(uiErr('UNAUTHENTICATED', '请重新登录后查看记录'))
    const { session } = await open({ listConversations })
    expect(session.getState().list).toMatchObject({ status: 'failed', unreadable: false, failedMessage: '请重新登录后查看记录' })
    listConversations.mockResolvedValue(uiOk({ items: [], nextCursor: null, hasMore: false }))
    await session.reloadList()
    expect(session.getState().list.status).toBe('ready')
    expect(session.getState().list.failedMessage).toBeUndefined()
  })

  it.each([true, false])('keeps the reason and retry policy of an earlier page (retryable: %s)', async retryable => {
    const detail = createFakeConversation('talk-1', { historyPagination: { hasEarlier: true, nextBeforeMessageId: 'cut' } })
    const getConversation = vi.fn<ChatBridgeService['getConversation']>().mockResolvedValueOnce(uiOk(detail))
      .mockResolvedValueOnce(uiErr('CONVERSATION_NOT_FOUND', '找不到这一段记录', { retryable }))
      .mockResolvedValue(uiOk(createFakeConversation('talk-1')))
    const { session, view } = await open({ getConversation })
    session.open('talk-1')
    await settle()
    await session.loadEarlier('talk-1')
    expect(view('talk-1')).toMatchObject({ earlier: 'failed', earlierFailure: { customerMessage: '找不到这一段记录', retryable } })
    await session.loadEarlier('talk-1')
    expect(getConversation).toHaveBeenCalledTimes(retryable ? 3 : 2)
    if (!retryable) await session.reload('talk-1')
    expect(view('talk-1').earlier).toBe('idle')
    expect(view('talk-1').earlierFailure).toBeUndefined()
  })

  it('ignores a late page failure when the same boundary is read again after a fresh detail', async () => {
    const detail = createFakeConversation('talk-1', { historyPagination: { hasEarlier: true, nextBeforeMessageId: 'cut' } })
    let fail!: () => void
    let finish!: () => void
    const getConversation = vi.fn<ChatBridgeService['getConversation']>()
      .mockResolvedValueOnce(uiOk(detail))
      .mockImplementationOnce(() => new Promise(resolve => { fail = () => resolve(uiErr('CONVERSATION_NOT_FOUND', '旧的提示')) }))
      .mockResolvedValueOnce(uiOk(detail))
      .mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve(uiOk(createFakeConversation('talk-1'))) }))
    const { session, view } = await open({ getConversation })
    session.open('talk-1')
    await settle()
    const old = session.loadEarlier('talk-1')
    await session.reload('talk-1')
    const latest = session.loadEarlier('talk-1')
    fail()
    await old
    expect(view('talk-1').earlier).toBe('loading')
    finish()
    await latest
    expect(view('talk-1').earlier).toBe('idle')
    expect(view('talk-1').earlierFailure).toBeUndefined()
  })

  it('reports an unreadable AI list and recovers when it is read again', async () => {
    const listProviders = vi.fn(async () => uiErr('NETWORK_ERROR' as const, '') as never)
    const { session } = await open({ listProviders })
    expect(session.getState().catalog).toBe('failed')
    await expect(session.catalogSettled()).resolves.toBeUndefined()
    listProviders.mockResolvedValue(uiOk(createFakeCatalog([createFakeProvider('codex')])) as never)
    await session.reloadCatalog()
    expect(session.getState()).toMatchObject({ catalog: 'ready', providerId: 'codex' })
  })

  it('keeps the reason for a failed model list only until recovery or account change', async () => {
    const message = '当前账号未登录或登录已过期，请重新登录后再试。'
    let expired = true
    const { session, sent } = await open({
      listProviders: async () => expired ? uiErr('UNAUTHENTICATED', message, { actionHint: 'sign-in' }) : uiOk(createFakeCatalog([createFakeProvider('codex')])),
    })
    expect(session.getState().catalogFailure).toBe(message)
    expired = false
    await session.reloadCatalog()
    expect(session.getState().catalogFailure).toBeUndefined()
    expect(session.getState().catalog).toBe('ready')
    expired = true
    session.signIn('xm:8')
    await settle()
    expect(session.getState().catalogFailure).toBe(message)
    session.signIn(null)
    expect(session.getState().catalogFailure).toBeUndefined()
    expect(sent).toEqual([])
  })

  it('can send again, with the choices made before, once the list lost in an outage has been read again', async () => {
    const { session, emit } = await open()
    const list = (change: object) => emit({ type: 'providers-changed', sessionRevision: 1, snapshot: createFakeCatalog(['codex', 'claude'].map((id) => createFakeProvider(id, change))) })
    const blockedBy = () => {
      const { providers, providerId, choices } = session.getState()
      const provider = providers.find(({ id }) => id === providerId)!
      return findSendBlock(provider, toSelection(provider, choices[providerId] ?? emptyChoice, null), [])
    }
    session.changeHomeSelection({ modelId: 'codex-small', permissionId: 'auto' })
    expect(blockedBy()).toBeUndefined()
    list({ availability: 'unavailable', models: [], permissionSupport: { supported: false } })
    expect(blockedBy()).toBe('Codex 模型读取失败，请检查网络后重试。')
    list({})
    await settle()
    expect(blockedBy()).toBeUndefined()
    expect(session.getState().choices.codex).toMatchObject({ modelId: 'codex-small', permissionMode: 'auto' })
  })

  it('never lets a slow AI list replace a newer one', async () => {
    let answer!: (value: never) => void
    const { session, emit } = await open({ listProviders: () => new Promise((resolve) => { answer = resolve as never }) })
    emit({ type: 'providers-changed', sessionRevision: 1, snapshot: createFakeCatalog([createFakeProvider('claude')]) })
    answer(uiOk(createFakeCatalog([createFakeProvider('codex')])) as never)
    await settle()
    expect(session.getState().providers.map(({ id }) => id)).toEqual(['claude'])
  })

  it('ignores a failed read that arrives after newer models or another account', async () => {
    let fail!: () => void
    const { session, emit } = await open({
      listProviders: () => new Promise(resolve => { fail = () => resolve(uiErr('UNAUTHENTICATED', '上次登录已过期')) }),
    })
    emit({ type: 'providers-changed', sessionRevision: 1, snapshot: createFakeCatalog([createFakeProvider('codex')]) })
    fail()
    await settle()
    expect(session.getState().catalog).toBe('ready')
    expect(session.getState().catalogFailure).toBeUndefined()
    const oldRead = session.reloadCatalog()
    const failOld = fail
    session.signIn('xm:8')
    failOld()
    await oldRead
    expect(session.getState().catalog).toBe('loading')
    expect(session.getState().catalogFailure).toBeUndefined()
    fail()
    await settle()
  })
})

describe('chat session in a conversation', () => {
  async function openTalk(parts?: Partial<ChatBridgeService>) {
    const context = await open(parts)
    context.stored.set('talk-1', createFakeConversation('talk-1'))
    context.session.open('talk-1')
    await settle()
    return context
  }

  const fork = { forked: true, originalUnchanged: true, originalConversationId: 'talk-1', forkedSessionRef: 'talk-2' } as const

  async function movedTalk(parts: Partial<ChatBridgeService> = {}, siteId: 'xm' | 'api' = 'xm') {
    const replacementId = 'a'.repeat(64)
    const forkConversationToCli = vi.fn(async () => uiOk(fork))
    const context = await open({
      getProjectFolderStatus: async () => uiOk({ available: true, replacementId }),
      forkConversationToCli,
      ...parts,
    }, `${siteId}:7`)
    const messages = [createFakeMessage('old', 'previous', 'assistant', '先前已经整理了两页')]
    for (const id of ['talk-1', 'talk-2']) context.stored.set(id, createFakeConversation(id, {
      owner: { siteId, userId: 7 },
      messages, projectFolder: { folderId: 'folder-' + id, displayName: '资料', isDefaultWorkspace: false },
    }))
    context.session.open('talk-1')
    await settle()
    context.sendMessage.mockResolvedValueOnce(uiErr('PROJECT_FOLDER_NOT_FOUND', '找不到项目文件夹'))
    context.session.setText('talk-1', '接着整理第三页')
    context.session.send('talk-1')
    await settle()
    return { ...context, forkConversationToCli, replacementId }
  }

  it('forks a stranded question into the verified folder exactly once without mixing later words or options', async () => {
    const { session, view, sent, replacementId, forkConversationToCli } = await movedTalk()
    expect(await session.findReplacement('talk-1')).toBe(replacementId)
    expect(view('talk-1').outgoing?.replacementId).toBe(replacementId)
    session.setText('talk-1', '下一段另说')
    session.changeSelection('talk-1', { modelId: 'codex-small', permissionId: 'auto' })
    const move = () => session.forkAndResend('talk-1', () => true, replacementId)
    const first = move()
    session.resend('talk-1')
    expect(await move()).toBeUndefined()
    expect(await first).toBe('talk-2')
    await settle()
    expect(forkConversationToCli).toHaveBeenCalledExactlyOnceWith({ conversationId: 'talk-1', replacementId })
    expect(sent).toHaveLength(2)
    expect(sent[1]).toEqual({ ...sent[0], conversationId: 'talk-2', clientRequestId: sent[1].clientRequestId })
    expect(view('talk-2').detail?.messages[0].content).toBe('先前已经整理了两页')
    expect(view('talk-1').outgoing).toBeUndefined()
    expect(view('talk-1').text).toBe('下一段另说')
    expect(await move()).toBeUndefined()
  })

  it.each(['xm', 'api'] as const)('requires a fresh refusal and confirmation after signing back in on %s', async siteId => {
    const next = 'b'.repeat(64)
    const lookup = vi.fn<ChatBridgeService['getProjectFolderStatus']>()
      .mockResolvedValueOnce(uiOk({ available: true, replacementId: 'a'.repeat(64) }))
      .mockResolvedValue(uiOk({ available: true, replacementId: next }))
    const { session, view, sent, emit, sendMessage, replacementId, forkConversationToCli } = await movedTalk({ getProjectFolderStatus: lookup }, siteId)
    expect(await session.findReplacement('talk-1')).toBe(replacementId)
    session.setText('talk-1', '下一段另说')
    session.changeSelection('talk-1', { modelId: 'codex-small', permissionId: 'auto' })
    emit({ type: 'account-scope-reset', sessionRevision: 2, lease: null })
    session.signIn(`${siteId}:7`)
    await settle()
    expect(view('talk-1')).toMatchObject({ text: '下一段另说', outgoing: { text: '接着整理第三页', status: { kind: 'unsent' } } })
    expect(view('talk-1').outgoing?.replacementId).toBeUndefined()
    const move = (id: string) => session.forkAndResend('talk-1', () => true, id)
    expect(await move(replacementId)).toBeUndefined()
    expect(await session.findReplacement('talk-1')).toBeUndefined()
    expect(forkConversationToCli).not.toHaveBeenCalled()
    expect(sent).toHaveLength(1)

    sendMessage.mockResolvedValueOnce(uiErr('PROJECT_FOLDER_NOT_FOUND', '找不到项目文件夹'))
    session.resend('talk-1')
    await settle()
    expect(sent).toEqual([sent[0], sent[0]])
    expect(await session.findReplacement('talk-1')).toBe(next)
    expect(await move(replacementId)).toBeUndefined()
    expect(forkConversationToCli).not.toHaveBeenCalled()
    expect(await Promise.all([move(next), move(next)])).toEqual(['talk-2', undefined])
    await settle()
    expect(forkConversationToCli).toHaveBeenCalledExactlyOnceWith({ conversationId: 'talk-1', replacementId: next })
    expect(sent).toHaveLength(3)
    expect(sent[2]).toEqual({ ...sent[0], conversationId: 'talk-2', clientRequestId: sent[2].clientRequestId })
    expect(view('talk-1').detail?.messages[0].content).toBe('先前已经整理了两页')
    expect(view('talk-1')).toMatchObject({ text: '下一段另说', outgoing: undefined })
  })

  it('waits for a manual resend if the original project folder is back after login', async () => {
    const { session, view, sent, replacementId, forkConversationToCli } = await movedTalk()
    expect(await session.findReplacement('talk-1')).toBe(replacementId)
    session.setText('talk-1', '只留在原处')
    session.signIn('xm:7')
    await settle()
    expect(sent).toHaveLength(1)
    session.resend('talk-1')
    session.resend('talk-1')
    await settle()
    expect(sent).toEqual([sent[0], sent[0]])
    expect(forkConversationToCli).not.toHaveBeenCalled()
    expect(view('talk-1')).toMatchObject({ text: '只留在原处', outgoing: undefined })
  })

  it('retires a stale project fork when the login notification arrives late', async () => {
    const { session, view, sent, notes, replacementId } = await movedTalk({
      forkConversationToCli: async () => uiErr('UNSUPPORTED', '当前工具暂不支持该操作'),
    })
    await session.findReplacement('talk-1')
    session.setText('talk-1', '另一句')
    expect(await session.forkAndResend('talk-1', () => true, replacementId)).toBeUndefined()
    expect(view('talk-1')).toMatchObject({ text: '另一句', outgoing: { text: '接着整理第三页', status: { kind: 'unsent' } } })
    expect(notes.at(-1)).toContain('重新发送')
    expect(sent).toHaveLength(1)
  })

  it('does not send or discard a stranded message when the replacement changes or the user leaves during the copy', async () => {
    for (const current of [true, false]) {
      const { session, sent, replacementId, view } = await movedTalk({
        forkConversationToCli: async () => current ? uiErr('PROJECT_FOLDER_NOT_FOUND', '请重新选择') : uiOk(fork),
      })
      let visiting = true
      await session.findReplacement('talk-1')
      const copying = session.forkAndResend('talk-1', () => visiting, replacementId)
      visiting = current
      expect(await copying).toBeUndefined()
      expect(view('talk-1').outgoing?.text).toBe('接着整理第三页')
      expect(sent).toHaveLength(1)
    }
  })

  it('ignores a directory lookup that finishes after the original question was retried', async () => {
    let done!: () => void
    const { session, view, sent, forkConversationToCli, replacementId } = await movedTalk({
      getProjectFolderStatus: () => new Promise(resolve => {
        done = () => resolve(uiOk({ available: true, replacementId }))
      }),
    })
    const lookup = session.findReplacement('talk-1')
    session.resend('talk-1')
    done()
    expect(await lookup).toBeUndefined()
    await settle()
    await session.forkAndResend('talk-1', () => true, replacementId)
    expect(view('talk-1').outgoing).toBeUndefined()
    expect(forkConversationToCli).not.toHaveBeenCalled()
    expect(sent).toEqual([sent[0], sent[0]])
  })

  async function occupied(parts: Partial<ChatBridgeService> = {}) {
    const context = await openTalk({ forkConversationToCli: async () => uiOk(fork), ...parts })
    context.sendMessage.mockResolvedValueOnce(uiErr('CONVERSATION_IN_USE', '这段对话正在 Codex 里打开着'))
    context.session.setText('talk-1', '接着写')
    context.session.send('talk-1')
    await settle()
    context.session.setText('talk-1', '刚刚打的字')
    return context
  }

  it.each([false, true])('returns a refused Codex continuation to the composer without resending (moved folder: %s)', async moved => {
    const { session, stored, sent, view, sendMessage, notes } = moved ? await movedTalk() : await occupied()
    const original = sent[0].text
    const replacement = moved ? await session.findReplacement('talk-1') : undefined
    stored.set('talk-2', createFakeConversation('talk-2', {
      ...stored.get('talk-2'), lastStopReason: 'insufficient-balance',
      messages: [createFakeMessage('previous', 'old', 'user', '前一轮的问题')],
    }))
    session.setText('talk-1', '下一句另写')
    sendMessage.mockResolvedValueOnce(moved
      ? uiOk({ accepted: false, blocked: { code: 'INSUFFICIENT_BALANCE', actionHint: 'topup', customerMessage: '余额不足' } } as const)
      : uiErr('INSUFFICIENT_BALANCE', '余额不足'))
    expect(await session.forkAndResend('talk-1', () => true, replacement)).toBe('talk-2')
    await settle()
    expect(view('talk-1').text).toBe('下一句另写')
    expect(view('talk-2').text).toBe(original)
    expect(view('talk-2').outgoing).toBeUndefined()
    expect(notes.at(-1)).toContain('余额不足')
    session.noteBalance(0, '$0.00')
    session.noteBalance(10, '$10.00')
    session.retry('talk-2', 'old')
    expect(sent).toHaveLength(2)
    expect(notes.at(-1)).toContain('输入框')
    session.send('talk-2')
    expect(sent[2]).toEqual(sent[1])
  })

  it.each([
    'before receipt', 'after receipt', 'new draft', 'new permission', 'different turn', 'different message', 'progress',
  ] as const)('matches a Codex continuation balance failure to its own receipt (%s)', async timing => {
    const { session, stored, start, emit, sent, view, sendMessage } = await occupied()
    stored.set('talk-2', createFakeConversation('talk-2', { lastStopReason: 'insufficient-balance' }))
    let finish!: () => void
    sendMessage.mockImplementationOnce(input => new Promise<SendResult>(resolve => { finish = () => resolve(accepted(input)) }))
    expect(await session.forkAndResend('talk-1', () => true)).toBe('talk-2')
    if (timing === 'different message') {
      emit({ type: 'turn-started', sessionRevision: 1, conversationId: 'talk-2', turnId: 'turn-1', message: createFakeMessage('other', 'turn-1', 'user', '另一个问题') })
    } else start('talk-2', 'turn-1', '接着写')
    if (timing === 'new draft') session.setText('talk-2', '下一句')
    if (timing === 'new permission') session.changeSelection('talk-2', { permissionId: 'full-access' })
    if (timing !== 'before receipt') {
      finish()
      await settle()
    }
    emit({
      type: 'turn-failed', sessionRevision: 1, conversationId: 'talk-2', turnId: timing === 'different turn' ? 'old' : 'turn-1',
      error: { code: 'INSUFFICIENT_BALANCE', customerMessage: '余额不足', retryable: false },
      stopReason: 'insufficient-balance', hasProgress: timing === 'progress', requestSent: true,
    })
    if (timing === 'before receipt') finish()
    await settle()
    expect(view('talk-2').detail?.lastStopReason).toBe('insufficient-balance')
    const editable = timing === 'before receipt' || timing === 'after receipt'
    expect(view('talk-2').text).toBe(editable ? '接着写' : timing === 'new draft' ? '下一句' : '')
    expect(sent).toHaveLength(2)
  })

  it('counts every screenshot of a refused Codex continuation, so one new picture cannot stand in for two', async () => {
    const shot = { attachmentId: 'new-1', name: '截图', kind: 'image', mimeType: 'image/png', sizeBytes: 10 } as const
    const second = { ...shot, attachmentId: 'new-2' }
    const picks = [[shot], [second]]
    const { session, stored, emit, sent, view, sendMessage } = await occupied({
      selectAttachments: async () => uiOk({ canceled: false, added: picks.shift() ?? [], limits: { maxCount: 5, maxSingleFileBytes: 1024, maxTotalBytes: 4096, allowedKinds: ['image'] } }),
    })
    stored.set('talk-2', createFakeConversation('talk-2', { lastStopReason: 'insufficient-balance' }))
    sendMessage.mockImplementationOnce(async input => accepted(input))
    expect(await session.forkAndResend('talk-1', () => true)).toBe('talk-2')
    emit({
      type: 'turn-started', sessionRevision: 1, conversationId: 'talk-2', turnId: 'turn-1',
      message: { ...createFakeMessage('turn-1:user', 'turn-1', 'user', '接着写'), attachments: [{ ...shot, attachmentId: 'old-1' }, { ...shot, attachmentId: 'old-2' }] },
    })
    await settle()
    emit({
      type: 'turn-failed', sessionRevision: 1, conversationId: 'talk-2', turnId: 'turn-1',
      error: { code: 'INSUFFICIENT_BALANCE', customerMessage: '余额不足', retryable: false },
      stopReason: 'insufficient-balance', hasProgress: false, requestSent: true,
    })
    await settle()
    expect(view('talk-2')).toMatchObject({ text: '接着写', missing: [{ name: '截图' }, { name: '截图' }] })
    await session.addAttachments('talk-2', 'paste')
    session.send('talk-2')
    expect(sent).toHaveLength(2)
    expect(view('talk-2').missing).toEqual([{ kind: 'attachment', name: '截图' }])
    await session.addAttachments('talk-2', 'paste')
    session.send('talk-2')
    session.send('talk-2')
    expect(sent).toHaveLength(3)
    expect(sent[2].attachments).toEqual([shot, second])
  })

  it('keeps a newer draft separate from a refused continuation and never treats an uncertain send as a wallet refusal', async () => {
    for (const code of ['INSUFFICIENT_BALANCE', 'SEND_UNCONFIRMED'] as const) {
      const { session, stored, view, sendMessage, sent } = await occupied()
      stored.set('talk-2', createFakeConversation('talk-2', { lastStopReason: 'insufficient-balance' }))
      let finish!: () => void
      sendMessage.mockImplementationOnce(() => new Promise<SendResult>(resolve => { finish = () => resolve(uiErr(code, '发送未完成')) }))
      await session.forkAndResend('talk-1', () => true)
      if (code === 'INSUFFICIENT_BALANCE') session.setText('talk-2', '接下来再说')
      finish()
      await settle()
      expect(view('talk-2').text).toBe(code === 'INSUFFICIENT_BALANCE' ? '接下来再说' : '')
      expect(view('talk-2').outgoing).toMatchObject({ text: '接着写', status: { kind: 'blocked', code } })
      expect(sent).toHaveLength(2)
    }
  })

  it('keeps a blocked Codex question and reuses its number on retry without also forking', async () => {
    const forkConversationToCli = vi.fn(async () => uiOk(fork))
    const { session, sent, view, notes } = await occupied({ forkConversationToCli })
    expect(view('talk-1')?.outgoing).toMatchObject({ text: '接着写', status: { kind: 'blocked', code: 'CONVERSATION_IN_USE' } })
    expect(notes).toEqual([])
    session.resend('talk-1')
    await session.forkAndResend('talk-1', () => true)
    expect(forkConversationToCli).not.toHaveBeenCalled()
    expect(sent).toEqual([sent[0], sent[0]])
    expect(view('talk-1')?.text).toBe('刚刚打的字')
  })

  it('keeps the model and permission used for the original question even if the next draft has other choices', async () => {
    const { session, stored, sent } = await occupied()
    stored.set('talk-2', createFakeConversation('talk-2'))
    session.changeSelection('talk-1', { modelId: 'codex-small', permissionId: 'auto' })
    expect(await session.forkAndResend('talk-1', () => true)).toBe('talk-2')
    expect(sent[1]).toEqual({ ...sent[0], conversationId: 'talk-2', clientRequestId: sent[1].clientRequestId })
    expect(session.choiceFor('talk-1')).toMatchObject({ modelId: 'codex-small', permissionMode: 'auto' })
  })

  it('changes the original model directly when there is no separate draft and never selects a fallback', async () => {
    const { session, sent, view } = await occupied()
    const id = 'talk-1'
    session.setText(id, '')
    session.changeSelection(id, { modelId: 'codex-small' })
    expect(view(id)?.retryChoice).toMatchObject({ modelId: 'codex-small', permissionMode: 'ask' })
    session.changeSelection(id, { modelId: 'no-longer-listed' })
    session.resend(id)
    expect(sent).toHaveLength(1)
    session.changeSelection(id, { modelId: 'codex-small' })
    session.resend(id)
    expect(sent[1]).toMatchObject({ modelId: 'codex-small', text: '接着写' })
  })

  it.each([false, true])('retries the occupied question with its own options and request number (sign in again: %s)', async signInAgain => {
    const { session, sent, view } = await occupied()
    session.changeSelection('talk-1', { permissionId: 'full-access', modelId: 'codex-small', planMode: true })
    if (signInAgain) session.signIn('xm:7')
    await settle()
    session.resend('talk-1')
    session.resend('talk-1')
    expect(sent).toEqual([sent[0], sent[0]])
    expect(view('talk-1')?.text).toBe('刚刚打的字')
    expect(session.choiceFor('talk-1')).toMatchObject({ modelId: 'codex-small', permissionMode: 'full-access' })
  })

  it.each(['TURN_NOT_RUNNING', 'TURN_ALREADY_RUNNING', 'SKILL_UNAVAILABLE', 'SKILL_UNSUPPORTED'] as const)('leaves a retry rejected with %s on its own bubble', async code => {
    const { session, sendMessage, sent, view } = await occupied()
    const id = 'talk-1'
    session.changeSelection(id, { permissionId: 'full-access', modelId: 'codex-small' })
    sendMessage.mockResolvedValueOnce(uiErr(code, '没有发出'))
    session.resend(id)
    await settle()
    expect(view(id)).toMatchObject({
      text: '刚刚打的字', outgoing: { text: '接着写', status: { kind: 'unsent' } },
      retryChoice: { modelId: 'codex-large', permissionMode: 'ask' },
    })
    session.resend(id)
    expect(sent).toEqual([sent[0], sent[0], sent[0]])
  })

  it.each(['MODEL_UNAVAILABLE', 'MODEL_TEMPORARILY_UNAVAILABLE'] as const)('keeps the original approval on a first-send %s even if the next draft changes while waiting', async code => {
    const { session, sendMessage, sent, view } = await openTalk()
    const id = 'talk-1'
    sendMessage.mockResolvedValueOnce(uiErr(code, '模型暂不可用'))
    session.changeSelection(id, { modelId: 'codex-small', permissionId: 'ask' })
    session.setText(id, '只检查')
    session.send(id)
    session.setText(id, '下一句')
    session.changeSelection(id, { permissionId: 'full-access', planMode: true })
    await settle()
    expect(view(id)?.outgoing?.status).toMatchObject({ kind: 'blocked', code })
    session.selectRetryModel(id)
    session.changeSelection(id, { modelId: 'codex-large' })
    session.resend(id)
    session.resend(id)
    await settle()
    expect(sent).toHaveLength(2)
    expect(sent[1]).toMatchObject({ text: '只检查', modelId: 'codex-large', permissionMode: 'ask', interactionMode: 'default' })
    expect(view(id)?.text).toBe('下一句')
    expect(session.choiceFor(id)).toMatchObject({ modelId: 'codex-small', permissionMode: 'full-access', interactionMode: 'plan' })
  })

  it.each([false, true])('uses the replacement model for the original retry without borrowing the next permission (card: %s)', async card => {
    const { session, sendMessage, sent, view } = await occupied()
    const id = 'talk-1'
    session.changeSelection(id, { permissionId: 'full-access' })
    sendMessage.mockResolvedValueOnce(uiErr('MODEL_TEMPORARILY_UNAVAILABLE', '暂不可用'))
    session.resend(id)
    await settle()
    if (card) session.selectRetryModel(id)
    session.changeSelection(id, { modelId: 'codex-small' })
    expect(view(id)?.selectingRetry).toBeFalsy()
    expect(session.choiceFor(id).permissionMode).toBe('full-access')
    expect(sent).toHaveLength(2)
    session.resend(id)
    session.resend(id)
    expect(sent).toHaveLength(3)
    expect(sent[2]).toMatchObject({ text: '接着写', permissionMode: 'ask', modelId: 'codex-small' })
    expect(view(id)?.text).toBe('刚刚打的字')
  })

  it('keeps the retry button when the original model is refused during a manual retry', async () => {
    const { session, view, sendMessage, sent } = await occupied()
    sendMessage.mockResolvedValueOnce(uiErr('MODEL_UNAVAILABLE', '模型不可用'))
    session.resend('talk-1')
    await settle()
    expect(view('talk-1')).toMatchObject({ outgoing: { text: '接着写', status: { kind: 'unsent' } }, text: '刚刚打的字' })
    session.send('talk-1')
    session.resend('talk-1')
    expect(sent).toHaveLength(2)
    session.changeSelection('talk-1', { modelId: 'codex-small' })
    session.resend('talk-1')
    expect(sent[2]).toMatchObject({ text: '接着写', modelId: 'codex-small' })
  })

  it('does not silently change the model on a failed first send in the copy', async () => {
    const { session, emit, stored, sendMessage, sent } = await occupied()
    stored.set('talk-2', createFakeConversation('talk-2'))
    sendMessage.mockResolvedValueOnce(uiErr('NETWORK_ERROR', '网络中断'))
    expect(await session.forkAndResend('talk-1', () => true)).toBe('talk-2')
    await settle()
    const provider = createFakeProvider('codex')
    emit({ type: 'providers-changed', sessionRevision: 1, snapshot: createFakeCatalog([{ ...provider, models: [{ ...provider.models[0], id: 'other' }] }]) })
    session.resend('talk-2')
    expect(sent).toHaveLength(2)
    expect(session.choiceFor('talk-2').modelId).toBeNull()
    session.changeSelection('talk-2', { modelId: 'other' })
    session.resend('talk-2')
    expect(sent).toHaveLength(3)
    expect(sent[2]).toMatchObject({ text: '接着写', modelId: 'other', conversationId: 'talk-2' })
  })

  it('still requires an explicit model when a saved copy is opened before or after drafts load', async () => {
    const owner = { siteId: 'xm', userId: 7 } as const
    const provider = createFakeProvider('codex')
    const snapshot = createFakeCatalog([{ ...provider, models: [{ ...provider.models[0], id: 'replacement' }] }])
    const drafts = new Map<string | null, ChatDraft>()
    const { session, sent, stored, emit } = await occupied({
      listDrafts: async () => uiOk({ owner, maxTextLength: 200, drafts: [] }),
      saveDraft: async ({ owner: _owner, ...draft }) => {
        drafts.set(draft.conversationId, draft)
        return uiOk({ kept: true })
      },
    })
    stored.set('talk-2', createFakeConversation('talk-2', { permissionMode: 'full-access' }))
    emit({ type: 'providers-changed', sessionRevision: 1, snapshot })
    expect(await session.forkAndResend('talk-1', () => true)).toBe('talk-2')
    expect(sent).toHaveLength(1)
    expect(drafts.get('talk-2')?.text).toBe('接着写')
    expect(drafts.get('talk-1')?.text).toBe('刚刚打的字')
    for (const late of [false, true]) {
      let finish!: () => void
      const reopened = await open({
        listProviders: async () => uiOk(snapshot),
        listDrafts: () => new Promise(resolve => {
          finish = () => resolve(uiOk({ owner, maxTextLength: 200, drafts: [...drafts.values()] }))
          if (!late) finish()
        }),
      })
      reopened.stored.set('talk-2', stored.get('talk-2')!)
      reopened.session.open('talk-2')
      await settle()
      if (late) finish()
      await settle()
      expect(reopened.view('talk-2')?.text).toBe('接着写')
      reopened.session.send('talk-2')
      expect(reopened.sent).toHaveLength(0)
      expect(reopened.session.choiceFor('talk-2')).toMatchObject({ modelId: null, permissionMode: 'ask' })
      reopened.session.changeSelection('talk-2', { modelId: 'replacement' })
      reopened.session.send('talk-2')
      reopened.session.send('talk-2')
      expect(reopened.sent).toHaveLength(1)
      expect(reopened.sent[0]).toMatchObject({ text: '接着写', modelId: 'replacement', permissionMode: 'ask' })
    }
  })

  it('lets the customer reuse an idle copy opened from history after its first read failed', async () => {
    const { session, stored, sent, view } = await occupied()
    expect(await session.forkAndResend('talk-1', () => true)).toBeUndefined()
    stored.set('talk-2', createFakeConversation('talk-2'))
    session.open('talk-2')
    await settle()
    expect(view('talk-2')?.status).toBe('ready')
    expect(await session.forkAndResend('talk-1', () => true)).toBe('talk-2')
    expect(sent.map(input => input.conversationId)).toEqual(['talk-1', 'talk-2'])
    expect(view('talk-1')?.text).toBe('刚刚打的字')
  })

  it('never replaces another draft or resends into it when reopening a copy', async () => {
    const { session, stored, sent, view } = await occupied()
    stored.set('talk-2', createFakeConversation('talk-2'))
    session.open('talk-2')
    await settle()
    session.setText('talk-2', '另一份草稿')
    expect(await session.forkAndResend('talk-1', () => true)).toBeUndefined()
    expect(sent).toHaveLength(1)
    expect(view('talk-2')?.text).toBe('另一份草稿')
    expect(view('talk-1')?.outgoing?.text).toBe('接着写')
  })

  it('offers an explicit retry of the blocked question after signing back in, not an expired fork', async () => {
    const forkConversationToCli = vi.fn(async () => uiOk(fork))
    const { session, sent, view } = await occupied({ forkConversationToCli })
    session.signIn('xm:7')
    await settle()
    expect(view('talk-1')).toMatchObject({ text: '刚刚打的字', outgoing: { text: '接着写', status: { kind: 'unsent' } } })
    await session.forkAndResend('talk-1', () => true)
    expect(forkConversationToCli).not.toHaveBeenCalled()
    expect(sent).toHaveLength(1)
    session.resend('talk-1')
    expect(sent).toEqual([sent[0], sent[0]])
  })

  it('returns a stale fork to a manual retry even if the account change notification is late', async () => {
    const { session, view, sent, notes } = await occupied({ forkConversationToCli: async () => uiErr('UNSUPPORTED', '当前工具暂不支持该操作') })
    expect(await session.forkAndResend('talk-1', () => true)).toBeUndefined()
    expect(view('talk-1')?.outgoing).toMatchObject({ text: '接着写', status: { kind: 'unsent' } })
    expect(notes.at(-1)).toContain('重新发送')
    expect(sent).toHaveLength(1)
  })

  it('cannot dispatch a late copy after a fresh login, even to the same account', async () => {
    let finish!: () => void
    const { session, sent, view } = await occupied({
      forkConversationToCli: () => new Promise(resolve => { finish = () => resolve(uiOk(fork)) }),
    })
    const opening = session.forkAndResend('talk-1', () => true)
    session.signIn('xm:7')
    finish()
    await settle()
    expect(await opening).toBeUndefined()
    expect(sent).toHaveLength(1)
    expect(view('talk-1')).toMatchObject({ text: '刚刚打的字', outgoing: { text: '接着写', status: { kind: 'unsent' } } })
  })

  it('keeps both messages and allows the original retry if the fork or its detail is unusable', async () => {
    const failures: ReadonlyArray<Partial<ChatBridgeService>> = [
      { forkConversationToCli: async () => uiErr('CONVERSATION_READ_FAILED', '对话没有读到') },
      { forkConversationToCli: async () => uiOk({ forked: false, reasonCode: 'SESSION_NOT_READY', customerMessage: '对话还没准备好' }) },
      { forkConversationToCli: async () => uiOk({ ...fork, originalConversationId: 'elsewhere' }) },
      { forkConversationToCli: async () => uiOk({ ...fork, forkedSessionRef: 'talk-1' }) },
      {},
      ...[
        createFakeConversation('wrong-id'),
        createFakeConversation('talk-2', { owner: { siteId: 'xm', userId: 8 } }),
        createFakeConversation('talk-2', { providerId: 'claude' }),
        createFakeConversation('talk-2', { runState: 'failed' }),
        createFakeConversation('talk-2', { runState: 'running' }),
      ].map((detail) => ({ getConversation: async ({ conversationId }: { conversationId: string }) => uiOk(conversationId === 'talk-1' ? createFakeConversation('talk-1') : detail) })),
    ]
    for (const failure of failures) {
      const { session, view, sent, notes } = await occupied(failure)
      expect(await session.forkAndResend('talk-1', () => true)).toBeUndefined()
      expect(view('talk-1')).toMatchObject({ text: '刚刚打的字', outgoing: { text: '接着写', status: { code: 'CONVERSATION_IN_USE' } } })
      expect(notes).toHaveLength(1)
      expect(sent).toHaveLength(1)
      session.resend('talk-1')
      expect(sent).toEqual([sent[0], sent[0]])
    }
  })

  it('ignores a late fork detail when the page, either record or the account scope changes', async () => {
    for (const stop of ['navigate', 'remove', 'switch', 'reset', 'remove-copy', 'start-copy']) {
      let finish!: () => void
      let current = true
      const { session, sent, view, emit } = await occupied({
        getConversation: ({ conversationId }) => conversationId === 'talk-1'
          ? Promise.resolve(uiOk(createFakeConversation(conversationId)))
          : new Promise((resolve) => { finish = () => resolve(uiOk(createFakeConversation(conversationId))) }),
      })
      const opening = session.forkAndResend('talk-1', () => current)
      await settle()
      if (stop === 'navigate') current = false
      if (stop === 'remove') emit({ type: 'conversation-removed', conversationId: 'talk-1', sessionRevision: 1 })
      if (stop === 'switch') session.signIn('xm:8')
      if (stop === 'reset') emit({ type: 'account-scope-reset', sessionRevision: 2, lease: null })
      if (stop === 'remove-copy') emit({ type: 'conversation-removed', conversationId: 'talk-2', sessionRevision: 1 })
      if (stop === 'start-copy') emit({ type: 'turn-started', conversationId: 'talk-2', sessionRevision: 1, turnId: 'turn', message: createFakeMessage('other', 'turn', 'user', '另一句') })
      finish()
      expect(await opening, stop).toBeUndefined()
      expect(sent).toHaveLength(1)
      expect(view('talk-2')).toBeUndefined()
      if (stop === 'remove' || stop === 'switch') expect(view('talk-1')).toBeUndefined()
      else expect(view('talk-1')).toMatchObject({ text: '刚刚打的字', outgoing: { text: '接着写' } })
    }
  })

  it('never resends a message automatically after an uncertain response from the new conversation', async () => {
    const { session, view, sent, stored, sendMessage } = await occupied()
    stored.set('talk-2', createFakeConversation('talk-2'))
    sendMessage.mockResolvedValueOnce(uiErr('SEND_UNCONFIRMED', '请先核对对话内容'))
    expect(await session.forkAndResend('talk-1', () => true)).toBe('talk-2')
    await settle()
    expect(view('talk-1')).toMatchObject({ text: '刚刚打的字', outgoing: undefined })
    expect(view('talk-2')?.outgoing).toMatchObject({ text: '接着写', status: { code: 'SEND_UNCONFIRMED' } })
    expect(sent.map(({ conversationId }) => conversationId)).toEqual(['talk-1', 'talk-2'])
  })

  it('shows the answer as it is written', async () => {
    const { session, start, emit, view } = await openTalk()
    session.setText('talk-1', '你好')
    session.send('talk-1')
    expect(view('talk-1')).toMatchObject({ text: '', outgoing: { text: '你好', status: { kind: 'sending' } } })
    start('talk-1', 'turn-1', '你好')
    await settle()
    expect(view('talk-1')?.outgoing).toBeUndefined()
    expect(view('talk-1')?.detail?.runState).toBe('running')
    emit({ type: 'turn-completed', sessionRevision: 1, conversationId: 'talk-1', turnId: 'turn-1', message: createFakeMessage('turn-1:reply', 'turn-1', 'assistant', '你好，我是 Codex'), contextUsage: { status: 'unknown', reason: 'provider-unreported' } })
    expect(view('talk-1')?.detail).toMatchObject({ runState: 'idle' })
    expect(view('talk-1')?.detail?.messages.map(({ content }) => content)).toEqual(['你好', '你好，我是 Codex'])
  })

  it('sends one message however fast the button is pressed, and none while an answer is running', async () => {
    const { session, start, sent } = await openTalk()
    session.setText('talk-1', '你好')
    session.send('talk-1')
    session.send('talk-1')
    session.say('talk-1', '继续')
    start('talk-1', 'turn-1', '你好')
    await settle()
    session.say('talk-1', '继续')
    await settle()
    expect(sent.map(({ text }) => text)).toEqual(['你好'])
  })

  it('keeps the number when the same unsent words are sent again, and takes a new one once they change', async () => {
    const { session, sent, sendMessage, view } = await openTalk()
    sendMessage.mockResolvedValue(uiErr('NETWORK_ERROR', '网络连接失败'))
    session.setText('talk-1', '你好')
    session.send('talk-1')
    await settle()
    expect(view('talk-1')?.outgoing?.status).toMatchObject({ kind: 'blocked', code: 'NETWORK_ERROR' })
    session.resend('talk-1')
    await settle()
    session.setText('talk-1', '换一句')
    session.send('talk-1')
    await settle()
    expect(sent.map(({ clientRequestId }) => clientRequestId)).toEqual(['id-1', 'id-1', 'id-2'])
  })

  it('never sends again by itself when it cannot know whether the message was sent', async () => {
    for (const failure of [async () => uiErr('SEND_UNCONFIRMED' as const, '请核对对话内容'), async () => uiErr('ACCOUNT_SWITCHED' as const, ''), async () => { throw new Error('gone') }]) {
      const { session, sent, sendMessage, view } = await openTalk()
      sendMessage.mockImplementation(failure)
      session.setText('talk-1', '你好')
      session.send('talk-1')
      await settle()
      expect(sent).toHaveLength(1)
      expect(view('talk-1')?.outgoing?.status).toEqual({ kind: 'blocked', code: 'SEND_UNCONFIRMED' })
      expect(view('talk-1')?.text).toBe('')
    }
  })

  it('shows the message once when reading again proves it did arrive', async () => {
    const { session, sendMessage, stored, view } = await openTalk()
    sendMessage.mockImplementation(async () => {
      stored.set('talk-1', createFakeConversation('talk-1', { messages: [createFakeMessage('m1', 'turn-1', 'user', '你好')] }))
      return uiErr('SEND_UNCONFIRMED', '')
    })
    session.setText('talk-1', '你好')
    session.send('talk-1')
    await settle()
    expect(view('talk-1')?.outgoing).toBeUndefined()
    expect(view('talk-1')?.detail?.messages).toHaveLength(1)
  })

  it('puts the words back when they were stopped before the turn began', async () => {
    const { session, sendMessage, view } = await openTalk()
    sendMessage.mockResolvedValue(uiErr('TURN_NOT_RUNNING', ''))
    session.setText('talk-1', '你好')
    session.send('talk-1')
    await settle()
    expect(view('talk-1')).toMatchObject({ text: '你好', outgoing: undefined })
  })

  for (const stopAnswersFirst of [true, false]) {
    it(`can send again after a stop that came before the turn was recorded, with the ${stopAnswersFirst ? 'stop' : 'send'} answering first`, async () => {
      let answerStop!: () => void
      let answerSend!: () => void
      const stopTurn = vi.fn(() => new Promise<never>((resolve) => { answerStop = () => resolve(uiOk({ stopped: true }) as never) }))
      const { session, sent, sendMessage, view } = await openTalk({ stopTurn })
      sendMessage.mockImplementationOnce(() => new Promise((resolve) => { answerSend = () => resolve(uiErr('TURN_NOT_RUNNING', '')) }))
      session.setText('talk-1', '你好')
      session.send('talk-1')
      void session.stop('talk-1')
      expect(view('talk-1')?.detail?.runState).toBe('stopping')
      const answers = stopAnswersFirst ? [answerStop, answerSend] : [answerSend, answerStop]
      for (const answer of answers) {
        answer()
        await settle()
      }
      expect(view('talk-1')).toMatchObject({ text: '你好', outgoing: undefined, detail: { runState: 'idle' } })
      session.send('talk-1')
      expect(sent).toHaveLength(2)
    })
  }

  it('gives the stop button back when the stop itself failed and the talk could not be read again', async () => {
    const { session, stored, start, view } = await openTalk({ stopTurn: async () => uiErr('NETWORK_ERROR', '停止失败') as never })
    session.setText('talk-1', '你好')
    session.send('talk-1')
    start('talk-1', 'turn-1', '你好')
    await settle()
    stored.clear()
    await session.stop('talk-1')
    expect(view('talk-1')?.detail?.runState).toBe('running')
  })

  it('does not take an earlier message with the same words for the one it is unsure about', async () => {
    const { session, sendMessage, stored, view } = await openTalk()
    stored.set('talk-1', createFakeConversation('talk-1', { messages: [createFakeMessage('m1', 'turn-1', 'user', '继续')] }))
    await session.reload('talk-1')
    sendMessage.mockResolvedValue(uiErr('SEND_UNCONFIRMED', ''))
    session.say('talk-1', '继续')
    await settle()
    expect(view('talk-1')?.outgoing?.status).toEqual({ kind: 'blocked', code: 'SEND_UNCONFIRMED' })
  })

  it('knows whether words are still waiting to be sent', async () => {
    const { session, sendMessage } = await openTalk()
    expect(session.hasUnsentWords()).toBe(false)
    session.setText('talk-1', '你好')
    expect(session.hasUnsentWords()).toBe(true)
    sendMessage.mockResolvedValueOnce(uiErr('SEND_UNCONFIRMED', ''))
    session.send('talk-1')
    await settle()
    expect(session.hasUnsentWords()).toBe(true)
    session.signIn('xm:8')
    expect(session.hasUnsentWords()).toBe(false)
    session.setHomeText('首页')
    expect(session.hasUnsentWords()).toBe(true)
    session.setHomeText('')
    expect(session.hasUnsentWords()).toBe(false)
  })

  it('answers an approval once and lets the customer try again when it was not taken', async () => {
    const respondInteractiveRequest = vi.fn(async () => uiErr('NETWORK_ERROR' as const, '网络连接失败') as never)
    const { session, view, notes } = await openTalk({ respondInteractiveRequest })
    const first = session.respondToApproval('talk-1', 'ask-1', 'allow-once')
    await session.respondToApproval('talk-1', 'ask-1', 'allow-once')
    await first
    expect(respondInteractiveRequest).toHaveBeenCalledTimes(1)
    expect(respondInteractiveRequest).toHaveBeenCalledWith({ kind: 'permission', conversationId: 'talk-1', requestId: 'ask-1', decision: 'allow-once' })
    expect(view('talk-1')?.answeringRequestId).toBeUndefined()
    expect(notes).toEqual(['网络连接失败'])
  })

  it('carries the install hint and explicit retry refusal to the unsent message', async () => {
    const { session, sendMessage, view, emit } = await openTalk()
    const customerMessage = '请在星芒里重新安装 Codex。'
    sendMessage.mockResolvedValueOnce(uiErr('PROVIDER_UNAVAILABLE', customerMessage, { actionHint: 'install-tool', retryable: false }))
    session.say('talk-1', '整理文件')
    await settle()
    expect(view('talk-1').outgoing?.status).toMatchObject({ kind: 'blocked', code: 'PROVIDER_UNAVAILABLE', customerMessage, actionHint: 'install-tool', retryable: false })
    emit({ type: 'providers-changed', sessionRevision: 1, snapshot: createFakeCatalog([createFakeProvider('codex', { availability: 'not-installed', models: [] })]) })
    expect(view('talk-1').outgoing?.status.kind).toBe('blocked')
    emit({ type: 'providers-changed', sessionRevision: 1, snapshot: createFakeCatalog([createFakeProvider('codex')]) })
    expect(view('talk-1').outgoing).toMatchObject({ text: '整理文件', status: { kind: 'unsent' } })
    expect(sendMessage).toHaveBeenCalledTimes(1)
  })

  it('keeps the next step from a declined send receipt too', async () => {
    const { session, sendMessage, view } = await openTalk()
    const blocked = { code: 'TOOL_NOT_CONFIGURED', customerMessage: '当前账号没有可供这个工具使用的模型。', actionHint: 'configure-tool' } as const
    sendMessage.mockResolvedValueOnce(uiOk({ accepted: false, blocked }))
    session.say('talk-1', '整理文件')
    await settle()
    expect(view('talk-1').outgoing?.status).toMatchObject({ kind: 'blocked', ...blocked })
    expect(sendMessage).toHaveBeenCalledTimes(1)
  })

  it('only restores manual sending when the same provider has usable models again', async () => {
    const { session, sendMessage, emit, view } = await openTalk()
    const conversationId = 'talk-1'
    const message = '当前账号没有可供这个工具使用的模型。'
    sendMessage.mockResolvedValueOnce(uiErr('TOOL_NOT_CONFIGURED', message, { actionHint: 'configure-tool' }))
    session.say(conversationId, '原来的问题')
    await settle()
    session.setText(conversationId, '后面写的')
    const reload = (provider: ReturnType<typeof createFakeProvider>) => emit({
      type: 'providers-changed', sessionRevision: 1, snapshot: createFakeCatalog([provider, createFakeProvider('claude')]),
    })
    reload(createFakeProvider('codex', { models: [], availability: 'not-configured', unavailableReason: message }))
    expect(view(conversationId).outgoing?.status.kind).toBe('blocked')
    reload(createFakeProvider('codex'))
    expect(view(conversationId)).toMatchObject({ text: '后面写的', outgoing: { text: '原来的问题', status: { kind: 'unsent' } } })
    expect(sendMessage).toHaveBeenCalledTimes(1)
  })

  it('does not unblock a disabled key on a provider refresh', async () => {
    const { session, sendMessage, view } = await openTalk()
    const customerMessage = '对话用的 API Key 被你停用了'
    sendMessage.mockResolvedValueOnce(uiErr('TOOL_NOT_CONFIGURED', customerMessage))
    session.say('talk-1', '整理文件')
    await settle()
    await session.reloadCatalog()
    expect(view('talk-1').outgoing?.status).toMatchObject({ kind: 'blocked', customerMessage })
    expect(sendMessage).toHaveBeenCalledTimes(1)
  })

  it.each(['CHAT_ALLOWANCE_LIMIT', 'SUBSCRIPTION_LIMIT', 'MODEL_TEMPORARILY_UNAVAILABLE'] as const)('keeps a blocked %s distinct from a wallet failure', async (code) => {
    const { session, sendMessage, view } = await openTalk()
    session.noteBalance(0, '$0.00')
    sendMessage.mockResolvedValueOnce(uiErr(code, '请检查'))
    session.say('talk-1', '继续')
    await settle()
    session.noteBalance(20, '$20.00')
    expect(view('talk-1')?.outgoing?.status).toMatchObject({ kind: 'blocked', code })
    expect(view('talk-1')?.rechargedBalanceLabel).toBeUndefined()
    expect(sendMessage).toHaveBeenCalledTimes(1)
  })

  it.each(['TURN_NOT_RUNNING', 'TURN_ALREADY_RUNNING', 'SKILL_UNAVAILABLE', 'SKILL_UNSUPPORTED', 'CONVERSATION_IN_USE'] as const)('keeps the successful recharge after %s until a new turn is accepted', async code => {
    const { session, stored, view, sendMessage, start } = await openTalk()
    const id = 'talk-2'
    stored.set(id, createFakeConversation(id, {
      lastStopReason: 'insufficient-balance', lastStopHasProgress: false,
      messages: [createFakeMessage('m', 'previous', 'user', '原来的话')],
    }))
    session.open(id)
    await settle()
    session.noteBalance(0, '$0.00')
    session.noteBalance(20, '$20.00')
    sendMessage.mockResolvedValueOnce(uiErr(code, '没有开始'))
    session.retry(id, 'previous')
    await settle()
    if (code === 'CONVERSATION_IN_USE') session.dismissRetry(id)
    expect(view(id)?.rechargedBalanceLabel).toBe('$20.00')
    expect(sendMessage).toHaveBeenCalledTimes(1)
    start(id, 'new', '新问题')
    expect(view(id)?.rechargedBalanceLabel).toBeUndefined()
  })

  it.each(['accepted', 'insufficient'] as const)('retires an old recharge when the next receipt is %s without a start event', async outcome => {
    const { session, stored, view, sendMessage } = await openTalk()
    const id = 'talk-2'
    stored.set(id, createFakeConversation(id, { lastStopReason: 'insufficient-balance' }))
    session.open(id)
    await settle()
    session.noteBalance(0, '$0.00')
    session.noteBalance(20, '$20.00')
    if (outcome === 'insufficient') sendMessage.mockResolvedValueOnce(uiErr('INSUFFICIENT_BALANCE', '余额不足'))
    session.say(id, '再问')
    expect(view(id)?.rechargedBalanceLabel).toBe('$20.00')
    await settle()
    expect(view(id)?.rechargedBalanceLabel).toBeUndefined()
    if (outcome === 'insufficient') expect(view(id)?.outgoing?.status).toMatchObject({ code: 'INSUFFICIENT_BALANCE' })
  })

  it('offers to go on after a recharge only in the conversation that ran out of balance', async () => {
    const { session, stored, view } = await openTalk()
    stored.set('talk-2', createFakeConversation('talk-2', { lastStopReason: 'insufficient-balance' }))
    session.open('talk-2')
    await settle()
    session.noteBalance(0, '$0.00')
    session.noteBalance(0, '$0.00')
    expect(view('talk-2')?.rechargedBalanceLabel).toBeUndefined()
    session.noteBalance(20, '$20.00')
    expect(view('talk-2')?.rechargedBalanceLabel).toBe('$20.00')
    expect(view('talk-1')?.rechargedBalanceLabel).toBeUndefined()
  })
})

describe('chat session across sign-ins', () => {
  it('keeps old text on screen without vouching for it until the refreshed body arrives', async () => {
    const id = 'talk-1'
    const old = createFakeConversation(id, { messages: [createFakeMessage('first', 'one', 'assistant', '旧回答')] })
    const fresh = { ...old, messages: [...old.messages, createFakeMessage('last', 'two', 'assistant', '新回答')] }
    const getConversation = vi.fn<ChatBridgeService['getConversation']>()
      .mockResolvedValueOnce(uiOk(old))
      .mockResolvedValueOnce(uiErr('CONVERSATION_NOT_FOUND', '没读到'))
      .mockResolvedValueOnce(uiOk(fresh))
    const { session, view, emit } = await open({ getConversation })
    session.open(id)
    await settle()
    session.signIn('xm:7')
    expect(view(id).detail?.messages).toEqual(old.messages)
    expect(view(id).detailStale).toBe(true)
    await settle()
    expect(view(id).detailStale).toBe(true)
    emit({ type: 'conversation-status-changed', sessionRevision: 2, conversationId: id })
    expect(view(id).detailStale).toBe(true)
    session.open(id)
    await settle()
    expect(view(id).detail?.messages).toEqual(fresh.messages)
    expect(view(id).detailStale).toBeFalsy()
  })

  it('keeps the words and rereads the talk when the same person signs in again', async () => {
    const { session, stored, view } = await open()
    stored.set('talk-1', createFakeConversation('talk-1'))
    session.open('talk-1')
    await settle()
    session.setText('talk-1', '写到一半')
    session.setHomeText('首页写到一半')
    stored.set('talk-1', createFakeConversation('talk-1', { title: '新名字' }))
    session.signIn('xm:7')
    await settle()
    expect(session.getState().homeText).toBe('首页写到一半')
    expect(view('talk-1')).toMatchObject({ text: '写到一半', detail: { title: '新名字' } })
  })

  it('leaves nothing behind for the next person, not even an answer that comes late', async () => {
    const { session, sendMessage, stored } = await open()
    stored.set('talk-1', createFakeConversation('talk-1'))
    session.open('talk-1')
    await settle()
    let answer!: (result: SendResult) => void
    sendMessage.mockImplementation(() => new Promise((resolve) => { answer = resolve }))
    session.setHomeText('上一个人的话')
    session.setText('talk-1', '你好')
    session.send('talk-1')
    stored.clear()
    session.signIn('xm:8')
    answer(uiErr('NETWORK_ERROR', '网络连接失败'))
    await settle()
    expect(session.getState()).toMatchObject({ homeText: '', conversations: {}, list: { items: [] } })
    session.signIn(null)
    expect(session.getState()).toMatchObject({ providers: [], conversations: {} })
  })

  it('ignores chat events while nobody is signed in', async () => {
    const { session, emit } = await open({}, null)
    emit({ type: 'conversation-created', sessionRevision: 1, conversation: createFakeConversation('talk-9') })
    emit({ type: 'providers-changed', sessionRevision: 1, snapshot: createFakeCatalog([createFakeProvider('codex')]) })
    expect(session.getState()).toMatchObject({ providers: [], list: { items: [] } })
  })
})

describe('the conversation list', () => {
  it('keeps what changed while the list was being read', async () => {
    let finish: ((value: never) => void) | undefined
    const { session, emit } = await open({ listConversations: () => new Promise((resolve) => { finish = resolve as never }) })
    const old = createFakeConversation('talk-2', { title: '旧名字' })
    emit({ type: 'conversation-created', sessionRevision: 1, conversation: createFakeConversation('talk-1', { title: '新对话' }) })
    emit({ type: 'conversation-updated', sessionRevision: 1, conversation: { ...old, title: '新名字' } })
    finish?.(uiOk({ items: [old], nextCursor: null, hasMore: false }) as never)
    await settle()
    expect(session.getState().list.items.map(({ title }) => title).sort()).toEqual(['新名字', '新对话'].sort())
  })
})

describe('questions left open when a turn ends', () => {
  const question = { kind: 'question', requestId: 'ask-1', conversationId: 'talk-1', turnId: 'turn-1', sessionRevision: 1, questions: [{ id: 'q1', question: '用哪种格式？', options: [{ id: 'a', label: '表格' }] }], createdAt: '2026-12-26T00:00:00.000Z' } as never
  const base = { sessionRevision: 1, conversationId: 'talk-1' }

  async function asked() {
    const opened = await open({ respondInteractiveRequest: async () => uiOk({ accepted: true }) as never })
    opened.session.setHomeText('整理订单')
    await opened.session.sendFromHome()
    await settle()
    opened.start('talk-1', 'turn-1', '整理订单')
    opened.emit({ ...base, type: 'interactive-request-opened', request: question })
    await vi.waitFor(() => expect(opened.view('talk-1')?.detail?.pendingRequest).toMatchObject({ requestId: 'ask-1' }))
    return opened
  }

  // The main process withdraws the question first and only then says the turn ended.
  it('keeps the question in the record when the turn is stopped', async () => {
    const { emit, view } = await asked()
    emit({ ...base, type: 'interactive-request-resolved', requestId: 'ask-1' })
    emit({ ...base, type: 'turn-stopped', turnId: 'turn-1', reason: 'user-stopped', hasProgress: false })
    await vi.waitFor(() => expect(view('talk-1')?.questionLog).toMatchObject([{ requestId: 'ask-1', result: { kind: 'unanswered', byCustomer: true } }]))
  })

  it('does not turn an answered question into an unanswered one', async () => {
    const { session, emit, view } = await asked()
    const answering = session.answerQuestion('talk-1', 'ask-1', { answers: { q1: ['a'] } })
    emit({ ...base, type: 'interactive-request-resolved', requestId: 'ask-1' })
    await answering
    await vi.waitFor(() => expect(view('talk-1')?.questionLog).toMatchObject([{ result: { kind: 'answered' } }]))
    emit({ ...base, type: 'turn-stopped', turnId: 'turn-1', reason: 'user-stopped', hasProgress: false })
    await vi.waitFor(() => expect(view('talk-1')?.detail?.runState).not.toBe('running'))
    expect(view('talk-1')?.questionLog).toMatchObject([{ result: { kind: 'answered' } }])
  })
})

describe('the home page while the default tool is being prepared', () => {
  it('follows the default tool until the customer picks one', async () => {
    const { session } = await open({ setDefaultProvider: async () => uiOk({}) as never })
    const others = session.getState().providers.map(({ id }) => id).filter((id) => id !== session.getState().providerId)
    expect(others.length).toBeGreaterThan(0)
    session.followDefaultProvider('missing')
    expect(session.getState().providerId).not.toBe('missing')
    session.followDefaultProvider(others[0])
    expect(session.getState().providerId).toBe(others[0])
    session.selectProvider('codex')
    session.followDefaultProvider(others[0])
    expect(session.getState().providerId).toBe('codex')
  })

  it('keeps both the returned words and what was typed meanwhile', async () => {
    const { session } = await open()
    session.setHomeText('做周报')
    session.clearHome('做周报')
    expect(session.getState().homeText).toBe('')
    session.setHomeText('再画张图')
    session.returnToHome('做周报', null)
    expect(session.getState().homeText).toBe('做周报\n再画张图')
  })

  it('keeps the skills with a message that was queued and returned', async () => {
    const { session } = await open()
    const [report, table] = ['周报整理', 'table'].map((id) => ({ id, name: id, summary: '' }))
    session.returnToHome('做周报', null, [report.id])
    expect(session.getState().homeSkills).toEqual([report])
    session.clearHome('做周报', session.getState().homeSkills)
    expect(session.getState()).toMatchObject({ homeText: '', homeSkills: [] })
    session.returnToHome('做周报', null, [report.id, table.id])
    session.returnToHome('', null, [report.id])
    expect(session.getState().homeSkills).toEqual([report, table])
  })
})

describe('attachments', () => {
  const picture = { attachmentId: 'file-1', name: '截图', kind: 'image', mimeType: 'image/png', sizeBytes: 10 } as const
  const limits = { maxCount: 5, maxSingleFileBytes: 1024, maxTotalBytes: 4096, allowedKinds: ['image'] } as const

  const report = { id: '周报整理', name: '周报整理', summary: '' }

  async function openWithPicture(change: Partial<ChatBridgeService> = {}) {
    const selectAttachments = vi.fn(async () => uiOk({ canceled: false, added: [picture], limits }))
    return { selectAttachments, ...await open({ selectAttachments, removeAttachment: async ({ attachmentId }) => uiOk({ attachmentId, removed: true as const }), ...change }) }
  }

  it('hands over what was dropped, says why a folder is not taken, and never passes files on to the next account', async () => {
    const { session, selectAttachments, notes } = await openWithPicture()
    const file = new File(['你好'], '说明.txt')
    await session.addAttachments(null, { files: [], folders: 1 })
    expect(notes).toEqual(['暂不支持拖入文件夹，请在新建时选择工作文件夹'])
    expect(selectAttachments).not.toHaveBeenCalled()
    await session.addAttachments(null, { files: [file], folders: 0 })
    expect(selectAttachments).toHaveBeenCalledWith(expect.objectContaining({ source: 'drop', files: [{ name: '说明.txt', sizeBytes: 6, bytes: new Uint8Array(Buffer.from('你好')) }] }))
    expect(session.getState().homeAttachments).toEqual([picture])

    selectAttachments.mockClear()
    const reading = session.addAttachments(null, { files: [file], folders: 0 })
    await session.addAttachments(null, { files: [file], folders: 0 })
    expect(notes.at(-1)).toBe('上一次选的还在添加，请稍后再拖一次')
    session.signIn('xm:8')
    await reading
    expect(selectAttachments).not.toHaveBeenCalled()
  })

  it.each([false, true])('keeps attachments and a separate draft when retry needs a new model (sign in again: %s)', async signInAgain => {
    const { session, stored, emit, view, sent, sendMessage } = await openWithPicture()
    const provider = createFakeProvider('codex')
    const replacement = { ...provider.models[0], id: 'another' }
    stored.set('talk-1', createFakeConversation('talk-1', { reasoningEffort: 'high', permissionMode: 'auto' }))
    session.open('talk-1')
    await settle()
    await session.addAttachments('talk-1', 'dialog')
    sendMessage.mockResolvedValueOnce(uiErr('CONVERSATION_IN_USE', '占用'))
    session.setText('talk-1', '看图')
    session.send('talk-1')
    await settle()
    session.setText('talk-1', '单独的草稿')
    session.changeSelection('talk-1', { permissionId: 'full-access' })
    if (signInAgain) session.signIn('xm:7')
    await settle()
    emit({ type: 'providers-changed', sessionRevision: 1, snapshot: createFakeCatalog([{ ...provider, models: [replacement] }]) })
    session.resend('talk-1')
    expect(sent).toHaveLength(1)
    expect(view('talk-1')).toMatchObject({ text: '单独的草稿', outgoing: { text: '看图' }, outgoingAttachments: [picture] })
    expect(session.choiceFor('talk-1').modelId).toBeNull()
    session.resend('talk-1')
    expect(sent).toHaveLength(1)
    session.changeSelection('talk-1', { modelId: 'another' })
    session.resend('talk-1')
    session.resend('talk-1')
    expect(sent).toHaveLength(2)
    expect(sent[1]).toMatchObject({ text: '看图', modelId: 'another', permissionMode: 'auto', reasoningEffort: 'high', attachments: sent[0].attachments })
    expect(view('talk-1')?.text).toBe('单独的草稿')
    expect(session.choiceFor('talk-1').permissionMode).toBe('full-access')
  })

  it('restores the blocked question separately after restart and asks for its file again even if the same words were sent earlier', async () => {
    const owner = { siteId: 'xm', userId: 7 } as const
    let saved: ChatDraft | undefined
    const initial = await openWithPicture({
      listDrafts: async () => uiOk({ owner, maxTextLength: 200, drafts: [] }),
      saveDraft: async ({ owner: _owner, ...draft }) => {
        saved = draft
        return uiOk({ kept: true })
      },
    })
    const detail = createFakeConversation('talk-1', { messages: [createFakeMessage('previous', 'earlier', 'user', '看图')] })
    initial.stored.set('talk-1', detail)
    initial.session.open('talk-1')
    await settle()
    await initial.session.addAttachments('talk-1', 'dialog')
    initial.session.changeSelection('talk-1', { permissionId: 'auto', effortId: 'high' })
    initial.sendMessage.mockResolvedValueOnce(uiErr('CONVERSATION_IN_USE', '占用'))
    initial.session.setText('talk-1', '看图')
    initial.session.send('talk-1')
    await settle()
    initial.session.setText('talk-1', '接下来要做的事')
    expect(saved?.continuation).toMatchObject({ retryText: '看图', retryExtras: [{ kind: 'attachment', name: picture.name }] })
    expect(JSON.stringify(saved)).not.toContain(picture.attachmentId)
    const other = { ...picture, attachmentId: 'other', name: '下一句的图' }
    const added = { ...picture, attachmentId: 'again' }
    const picks = [[other], [added]]
    const { session, sent, view, notes, stored } = await openWithPicture({
      listDrafts: async () => uiOk({ owner, maxTextLength: 200, drafts: saved ? [saved] : [] }),
      selectAttachments: async () => uiOk({ canceled: false, added: picks.shift() ?? [], limits }),
    })
    stored.set('talk-1', detail)
    session.open('talk-1')
    expect(view('talk-1')?.outgoing?.text).toBe('看图')
    await settle()
    expect(sent).toHaveLength(0)
    session.resend('talk-1')
    expect(sent).toHaveLength(0)
    expect(notes.at(-1)).toContain(picture.name)
    await session.addAttachments('talk-1', 'dialog')
    session.resend('talk-1')
    expect(sent).toHaveLength(0)
    await session.reselectRetryAttachments('talk-1')
    session.resend('talk-1')
    expect(sent).toHaveLength(1)
    expect(sent[0]).toMatchObject({ text: '看图', permissionMode: 'auto', reasoningEffort: 'high', attachments: [added] })
    expect(view('talk-1')).toMatchObject({ text: '接下来要做的事', attachments: [other] })
  })

  it('checks new receipts for a held retry with the same words, even after reopening', async () => {
    const id = 'talk-1'
    const owner = { siteId: 'xm', userId: 7 } as const
    const saved: ChatDraft[] = []
    const { session, stored, sent, sendMessage, view } = await openWithPicture({
      listDrafts: async () => uiOk({ owner, maxTextLength: 200, drafts: [] }),
      saveDraft: async ({ owner: _owner, ...draft }) => {
        saved.push(draft)
        return uiOk({ kept: true })
      },
    })
    const history = (count: number) => createFakeConversation(id, {
      messages: Array.from({ length: count }, (_, index) => createFakeMessage('user-' + index, 'turn-' + index, 'user', '继续')),
    })
    stored.set(id, history(1))
    session.open(id)
    await settle()
    await session.addAttachments(id, 'paste')
    for (const text of ['继续', '再总结一下']) {
      sendMessage.mockResolvedValueOnce(uiErr('CONVERSATION_IN_USE', '占用'))
      session.setText(id, text)
      session.send(id)
      await settle()
    }
    sendMessage.mockResolvedValueOnce(uiErr('SEND_UNCONFIRMED', '请先核对'))
    session.retryHeld(id, view(id)!.heldQuestions![0])
    await settle()
    expect(sent).toHaveLength(3)
    expect(sent[2]).toEqual(sent[0])
    expect(view(id)?.outgoing?.status).toMatchObject({ code: 'SEND_UNCONFIRMED' })
    const draft = saved.at(-1)!
    expect(draft).toMatchObject({
      unconfirmedText: '继续', unconfirmedRepeats: 1, unconfirmedExtras: [{ kind: 'attachment', name: '截图' }],
      heldQuestions: [{ retryText: '再总结一下' }],
    })
    const reopened = await openWithPicture({ listDrafts: async () => uiOk({ owner, maxTextLength: 200, drafts: [draft] }) })
    reopened.stored.set(id, history(1))
    reopened.session.open(id)
    await settle()
    expect(reopened.view(id)?.outgoing?.status).toMatchObject({ code: 'SEND_UNCONFIRMED' })
    expect(reopened.view(id)?.outgoingMissing).toEqual(draft.unconfirmedExtras)
    expect(reopened.view(id)?.outgoing?.attachments).toMatchObject([{ name: '截图（未保留）' }])
    expect(reopened.view(id)?.outgoingAttachments).toBeUndefined()
    reopened.stored.set(id, history(2))
    await reopened.session.reload(id)
    expect(reopened.view(id)?.outgoing).toBeUndefined()
    expect(reopened.sent).toEqual([])
  })

  it.each(['paste', 'replace-image'] as const)('restores a screenshot explicitly via %s without sending or taking the next file', async source => {
    const id = 'talk-1'
    const other = { ...picture, attachmentId: 'next' }
    const replacement = { ...picture, attachmentId: 'new', name: '另存的截图.png' }
    const picks = [[other], [replacement]]
    const sources: string[] = []
    const { session, stored, view, sent } = await openWithPicture({
      listDrafts: async () => uiOk({ owner: { siteId: 'xm', userId: 7 }, maxTextLength: 200, drafts: [{
        conversationId: id, text: '下一句', heldQuestions: [{
          ...emptyChoice, modelId: 'codex-large', permissionMode: 'ask', retryText: '原话', retryExtras: [{ kind: 'attachment', name: '截图' }],
        }],
      }] }),
      selectAttachments: async input => {
        sources.push(input?.source ?? 'dialog')
        return uiOk({ canceled: false, added: picks.shift() ?? [], limits })
      },
    })
    stored.set(id, createFakeConversation(id))
    session.open(id)
    await settle()
    await session.addAttachments(id, 'dialog')
    await session.reselectRetryAttachments(id, view(id)!.heldQuestions![0], source)
    expect(sources).toEqual(['dialog', source === 'paste' ? 'paste' : 'dialog'])
    expect(sent).toEqual([])
    expect(view(id)).toMatchObject({ text: '下一句', attachments: [other], outgoingAttachments: [replacement] })
    session.resend(id)
    session.resend(id)
    expect(sent).toHaveLength(1)
    expect(sent[0]).toMatchObject({ text: '原话', permissionMode: 'ask', attachments: [replacement] })
  })

  it('preserves the position of a replaced image across a second restart without taking the next draft', async () => {
    const id = 'talk-1'
    const owner = { siteId: 'xm', userId: 7 } as const
    const first = { ...picture, name: '甲.png' }
    const second = { ...picture, name: '乙.png', attachmentId: 'file-2' }
    const next = { ...first, attachmentId: 'next' }
    const picks = [[first], [next], [first, second]]
    let saved: ChatDraft = {
      conversationId: id, text: '', extras: [{ kind: 'attachment', name: next.name }],
      continuation: {
        ...emptyChoice, modelId: 'codex-large', permissionMode: 'ask', retryText: '以第一张为原图，对比第二张修改图',
        retryExtras: [{ kind: 'attachment', name: '原图.png' }, { kind: 'attachment', name: second.name }],
      },
    }
    async function reopen() {
      const opened = await openWithPicture({
        listDrafts: async () => uiOk({ owner, maxTextLength: 200, drafts: [saved] }),
        saveDraft: async ({ owner: _owner, ...draft }) => {
          saved = draft
          return uiOk({ kept: true })
        },
        selectAttachments: async () => uiOk({ canceled: false, added: picks.shift() ?? [], limits }),
      })
      opened.stored.set(id, createFakeConversation(id))
      opened.session.open(id)
      await settle()
      return opened
    }
    const before = await reopen()
    await before.session.reselectRetryAttachments(id, undefined, 'replace-image')
    expect(before.view(id)?.outgoingMissing).toEqual([{ kind: 'attachment', name: second.name }])
    expect(before.sent).toEqual([])
    const after = await reopen()
    expect(after.view(id)?.missing).toEqual([{ kind: 'attachment', name: next.name }])
    await after.session.addAttachments(id, 'dialog')
    await after.session.reselectRetryAttachments(id)
    after.session.resend(id)
    expect(after.sent).toHaveLength(1)
    expect(after.sent[0].attachments).toEqual([first, second])
    expect(after.view(id)?.attachments).toEqual([next])
  })

  it('keeps documents on either side of a pasted picture when the retry is held and selected again', async () => {
    const id = 'talk-1'
    const before = { ...picture, attachmentId: 'before', kind: 'text' as const, name: '甲.txt' }
    const after = { ...before, attachmentId: 'after', name: '乙.txt' }
    const picks = [[picture], [after, before]]
    const retryExtras = [before, picture, after].map(({ name }) => ({ kind: 'attachment', name } as const))
    const { session, stored, view, sent, sendMessage } = await openWithPicture({
      listDrafts: async () => uiOk({ owner: { siteId: 'xm', userId: 7 }, maxTextLength: 200, drafts: [{
        conversationId: id, text: '', continuation: { ...emptyChoice, modelId: 'codex-large', permissionMode: 'ask', retryText: '按顺序处理', retryExtras },
      }] }),
      selectAttachments: async () => uiOk({ canceled: false, added: picks.shift() ?? [], limits }),
    })
    stored.set(id, createFakeConversation(id))
    session.open(id)
    await settle()
    await session.reselectRetryAttachments(id, undefined, 'paste')
    sendMessage.mockResolvedValueOnce(uiErr('CONVERSATION_IN_USE', '占用'))
    session.setText(id, '另一个问题')
    session.send(id)
    await settle()
    const held = view(id)!.heldQuestions![0]
    expect(held.retryExtras).toEqual(retryExtras)
    await session.reselectRetryAttachments(id, held)
    session.resend(id)
    expect(sent).toHaveLength(2)
    expect(sent[1].attachments).toEqual([before, picture, after])
    expect(view(id)?.heldQuestions?.[0].retryText).toBe('另一个问题')
  })

  it('keeps every screenshot slot when pasting one at a time and still requires the original document', async () => {
    const id = 'talk-1'
    const owner = { siteId: 'xm', userId: 7 } as const
    const screenshot = { kind: 'attachment', name: '截图' } as const
    const document = { kind: 'attachment', name: '说明.txt' } as const
    const retry = { ...emptyChoice, modelId: 'codex-large', permissionMode: 'ask', retryText: '比较两张图' } as const
    const drafts: ChatDraft[] = []
    const picks = [
      [{ ...picture, attachmentId: 'wrong', kind: 'text' as const }],
      [picture],
      [{ ...picture, attachmentId: 'second' }],
      [{ ...picture, attachmentId: 'unrelated', name: '别的.txt', kind: 'text' as const }],
      [{ ...picture, attachmentId: 'report', name: document.name, kind: 'text' as const }],
    ]
    const { session, stored, sent, view } = await openWithPicture({
      listDrafts: async () => uiOk({ owner, maxTextLength: 200, drafts: [{
        conversationId: id, text: '', continuation: { ...retry, retryExtras: [screenshot, screenshot, document] },
      }] }),
      saveDraft: async ({ owner: _owner, ...draft }) => {
        drafts.push(draft)
        return uiOk({ kept: true })
      },
      selectAttachments: async () => uiOk({ canceled: false, added: picks.shift() ?? [], limits }),
    })
    stored.set(id, createFakeConversation(id))
    session.open(id)
    await settle()
    await session.reselectRetryAttachments(id, undefined, 'paste')
    expect(view(id)?.outgoingMissing).toEqual([screenshot, screenshot, document])
    await session.reselectRetryAttachments(id, undefined, 'paste')
    expect(view(id)?.outgoingMissing).toEqual([screenshot, document])
    expect(drafts.at(-1)?.continuation?.retryExtras?.filter(item => item.name === '截图')).toHaveLength(2)
    await session.reselectRetryAttachments(id, undefined, 'paste')
    await session.reselectRetryAttachments(id)
    session.resend(id)
    expect(sent).toEqual([])
    expect(view(id)?.outgoingMissing).toEqual([document])
    await session.reselectRetryAttachments(id)
    session.resend(id)
    expect(sent[0]?.attachments?.map(file => file.attachmentId)).toEqual(['file-1', 'second', 'report'])
  })

  it('does not send two files in an inferred order when their saved names were shortened to the same prefix', async () => {
    const id = 'talk-1'
    const prefix = '图'.repeat(120)
    const files = ['乙', '甲'].map(label => ({ ...picture, attachmentId: label, name: prefix + label + '.png' }))
    const { session, stored, sent, view } = await openWithPicture({
      listDrafts: async () => uiOk({ owner: { siteId: 'xm', userId: 7 }, maxTextLength: 200, drafts: [{
        conversationId: id, text: '下一句', continuation: {
          ...emptyChoice, modelId: 'codex-large', permissionMode: 'ask', retryText: '先原图再修改图',
          retryExtras: files.map(() => ({ kind: 'attachment' as const, name: prefix })),
        },
      }] }),
      selectAttachments: async () => uiOk({ canceled: false, added: files, limits }),
    })
    stored.set(id, createFakeConversation(id))
    session.open(id)
    await settle()
    await session.reselectRetryAttachments(id)
    expect(view(id)?.outgoingAttachments).toEqual(files)
    session.resend(id)
    expect(sent).toHaveLength(0)
    const stale = session.retryOrder(id)!
    stale.onReset()
    await session.reselectRetryAttachments(id)
    stale.onConfirm()
    session.resend(id)
    expect(sent).toHaveLength(0)
    session.retryOrder(id)!.onConfirm()
    expect(sent).toHaveLength(0)
    session.resend(id)
    expect(sent[0].attachments).toEqual(files)
    expect(view(id)?.text).toBe('下一句')
  })

  it('keeps distinct files in place and rejects ambiguous or stale picks for a single retry position', async () => {
    const id = 'talk-1'
    const name = '照片.png'
    const first = { ...picture, attachmentId: 'first', name }
    const second = { ...first, attachmentId: 'second' }
    const report = { ...picture, attachmentId: 'report', name: '说明.txt', kind: 'text' as const, mimeType: 'text/plain' }
    const batch = [{ ...second, attachmentId: 'b' }, { ...first, attachmentId: 'a' }, report]
    const wrong = { ...picture, attachmentId: 'wrong', name: '其他.png' }
    const extra = { ...first, attachmentId: 'extra' }
    const picks = [batch, [], [wrong], [first], [second, extra], [second]]
    const removed: string[] = []
    const { session, stored, sent, view } = await openWithPicture({
      listDrafts: async () => uiOk({ owner: { siteId: 'xm', userId: 7 }, maxTextLength: 200, drafts: [{
        conversationId: id, text: '下一句', continuation: {
          ...emptyChoice, modelId: 'codex-large', permissionMode: 'ask', retryText: '按顺序处理',
          retryExtras: [first, report, second].map(({ name }) => ({ kind: 'attachment' as const, name })),
        },
      }] }),
      selectAttachments: async () => uiOk({ canceled: false, added: picks.shift() ?? [], limits }),
      removeAttachment: async ({ attachmentId }) => {
        removed.push(attachmentId)
        return uiOk({ attachmentId, removed: true as const })
      },
    })
    stored.set(id, createFakeConversation(id))
    session.open(id)
    await settle()
    await session.reselectRetryAttachments(id)
    expect(view(id)?.outgoingAttachments).toEqual([report])
    const stale = session.retryOrder(id)!
    for (const position of [1, 1, 1, 3, 3]) {
      expect(session.retryOrder(id)?.nextPosition).toBe(position)
      await session.reselectRetryAttachments(id)
    }
    expect(removed).toEqual(['b', 'a', 'wrong', 'second', 'extra'])
    stale.onReset()
    stale.onConfirm()
    session.resend(id)
    expect(sent).toHaveLength(0)
    session.retryOrder(id)!.onConfirm()
    expect(sent).toHaveLength(0)
    session.resend(id)
    expect(sent[0].attachments).toEqual([first, report, second])
    expect(view(id)?.text).toBe('下一句')
  })

  it('does not guess between two files with the same name when retrying a restored question', async () => {
    const saved: ChatDraft = {
      conversationId: 'talk-1', text: '下一句',
      continuation: {
        modelId: 'codex-large', reasoningEffort: 'medium', permissionMode: 'ask', interactionMode: 'default', fastMode: null,
        retryText: '看图', retryExtras: [{ kind: 'attachment', name: picture.name }],
      },
    }
    const other = { ...picture, attachmentId: 'other' }
    const selected = { ...picture, attachmentId: 'confirmed' }
    const picks = [[other, picture], [other, selected], [selected]]
    const { session, stored, view, sent } = await openWithPicture({
      listDrafts: async () => uiOk({ owner: { siteId: 'xm', userId: 7 }, maxTextLength: 200, drafts: [saved] }),
      selectAttachments: async () => uiOk({ canceled: false, added: picks.shift() ?? [], limits }),
    })
    stored.set('talk-1', createFakeConversation('talk-1'))
    session.open('talk-1')
    await settle()
    await session.addAttachments('talk-1', 'dialog')
    session.resend('talk-1')
    expect(sent).toHaveLength(0)
    expect(view('talk-1')?.attachments).toEqual([other, picture])
    session.removeAttachment('talk-1', 'other')
    session.resend('talk-1')
    expect(sent).toHaveLength(0)
    await session.reselectRetryAttachments('talk-1')
    session.resend('talk-1')
    expect(sent).toHaveLength(0)
    await session.reselectRetryAttachments('talk-1')
    session.resend('talk-1')
    expect(sent).toHaveLength(1)
    expect(sent[0].attachments).toEqual([selected])
    expect(view('talk-1')?.attachments).toEqual([picture])
  })

  it('unlocks the next draft after choosing an image-capable model for the original retry', async () => {
    const id = 'talk-1'
    const { session, sendMessage, stored, sent, view, emit } = await openWithPicture()
    stored.set(id, createFakeConversation(id))
    session.open(id)
    await settle()
    await session.addAttachments(id, 'dialog')
    sendMessage.mockResolvedValueOnce(uiErr('CONVERSATION_IN_USE', '占用'))
    session.setText(id, '带图的问题')
    session.send(id)
    await settle()
    const provider = createFakeProvider('codex')
    const models = [{ ...provider.models[0], supportsImages: false }, { ...provider.models[1], supportsImages: true }]
    emit({ type: 'providers-changed', sessionRevision: 1, snapshot: createFakeCatalog([{ ...provider, models }]) })
    session.setText(id, '另一份草稿')
    session.selectRetryModel(id)
    session.changeSelection(id, { modelId: 'codex-large' })
    expect(view(id)?.selectingRetry).toBe(true)
    session.changeSelection(id, { modelId: 'codex-small' })
    expect(view(id)?.selectingRetry).toBe(false)
    expect(sent).toHaveLength(1)
    session.resend(id)
    expect(sent[1]).toMatchObject({ text: '带图的问题', modelId: 'codex-small', attachments: [picture] })
    expect(view(id)?.text).toBe('另一份草稿')
  })

  it('allows leaving an incompatible picture retry without losing the text or sending its picture with the next message', async () => {
    const id = 'talk-1'
    const { session, sendMessage, stored, sent, view, emit, notes } = await openWithPicture()
    stored.set(id, createFakeConversation(id))
    session.open(id)
    await settle()
    await session.addAttachments(id, 'dialog')
    sendMessage.mockResolvedValueOnce(uiErr('CONVERSATION_IN_USE', '占用'))
    session.setText(id, '带图的问题')
    session.send(id)
    await settle()
    const provider = createFakeProvider('codex')
    emit({ type: 'providers-changed', sessionRevision: 1, snapshot: createFakeCatalog([{ ...provider, models: [provider.models[1]] }]) })
    session.setText(id, '单独的文字')
    session.resend(id)
    session.changeSelection(id, { modelId: 'codex-small' })
    session.resend(id)
    expect(sent).toHaveLength(1)
    expect(notes.at(-1)).toBe('这个模型看不了图片')
    session.dismissRetry(id)
    expect(view(id)?.outgoing).toBeUndefined()
    expect(view(id)?.heldQuestions).toMatchObject([{ retryText: '带图的问题', dismissed: true }])
    session.send(id)
    expect(sent).toHaveLength(2)
    expect(sent[1].text).toBe('单独的文字')
    expect(sent[1].attachments).toBeUndefined()
  })

  it('never takes a same-named picture from the next draft for a restored question', async () => {
    const id = 'talk-1'
    const saved: ChatDraft = {
      conversationId: id, text: '下一句',
      continuation: { modelId: 'codex-large', permissionMode: 'ask', reasoningEffort: 'high', interactionMode: 'default', fastMode: null,
        retryText: '第一句', retryExtras: [{ kind: 'attachment', name: picture.name }] },
    }
    const again = { ...picture, attachmentId: 'for-first' }
    const picks = [[picture], [again]]
    const { session, stored, sent, view } = await openWithPicture({
      listDrafts: async () => uiOk({ owner: { siteId: 'xm', userId: 7 }, maxTextLength: 200, drafts: [saved] }),
      selectAttachments: async () => uiOk({ canceled: false, added: picks.shift() ?? [], limits }),
    })
    stored.set(id, createFakeConversation(id))
    session.open(id)
    await settle()
    await session.addAttachments(id, 'dialog')
    session.resend(id)
    expect(sent).toEqual([])
    await session.reselectRetryAttachments(id)
    expect(sent).toEqual([])
    session.resend(id)
    expect(sent[0]).toMatchObject({ text: '第一句', attachments: [again] })
    expect(view(id)).toMatchObject({ text: '下一句', attachments: [picture] })
  })

  it('rejects a late attachment after dismissal and leaves the next question untouched', async () => {
    const id = 'talk-1'
    let finish!: () => void
    const removeAttachment = vi.fn(async ({ attachmentId }: { attachmentId: string }) => uiOk({ attachmentId, removed: true as const }))
    const { session, stored, view, sent } = await openWithPicture({
      listDrafts: async () => uiOk({ owner: { siteId: 'xm', userId: 7 }, maxTextLength: 200, drafts: [{
        conversationId: id, text: '下一句', continuation: { ...emptyChoice, retryText: '原话', retryExtras: [{ kind: 'attachment', name: picture.name }] },
      }] }),
      removeAttachment,
      selectAttachments: () => new Promise(resolve => { finish = () => resolve(uiOk({ canceled: false, added: [picture], limits })) }),
    })
    stored.set(id, createFakeConversation(id))
    session.open(id)
    await settle()
    const picking = session.reselectRetryAttachments(id)
    session.dismissRetry(id)
    finish()
    await picking
    expect(view(id)).toMatchObject({ text: '下一句', attachments: [], outgoing: undefined })
    expect(removeAttachment).toHaveBeenCalledWith({ conversationId: id, attachmentId: picture.attachmentId })
    expect(sent).toHaveLength(0)
  })

  it('keeps the picture on its own card when it has expired and requires a new selection there', async () => {
    const id = 'talk-1'
    const { session, stored, sendMessage, view, sent } = await openWithPicture()
    stored.set(id, createFakeConversation(id))
    session.open(id)
    await settle()
    await session.addAttachments(id, 'dialog')
    sendMessage.mockResolvedValueOnce(uiErr('CONVERSATION_IN_USE', '占用')).mockResolvedValueOnce(uiErr('ATTACHMENT_NOT_FOUND', '附件已失效'))
    session.setText(id, '看图')
    session.send(id)
    await settle()
    session.setText(id, '另外的文字')
    session.resend(id)
    await settle()
    expect(view(id)).toMatchObject({ text: '另外的文字', outgoing: { text: '看图' }, outgoingMissing: [{ kind: 'attachment', name: picture.name }] })
    session.resend(id)
    expect(sent).toHaveLength(2)
    await session.reselectRetryAttachments(id)
    session.resend(id)
    expect(sent[2]).toMatchObject({ text: '看图', attachments: [picture] })
  })

  it('keeps identical blocked questions distinct and sends the selected picture only after switching back to a compatible model', async () => {
    const id = 'talk-1'
    const { session, stored, sendMessage, sent, view, emit } = await openWithPicture()
    stored.set(id, createFakeConversation(id))
    session.open(id)
    await settle()
    await session.addAttachments(id, 'dialog')
    sendMessage.mockResolvedValue(uiErr('CONVERSATION_IN_USE', '占用'))
    for (const permissionId of ['auto', 'ask']) {
      session.changeSelection(id, { permissionId })
      session.setText(id, '继续')
      session.send(id)
      await settle()
    }
    const first = view(id)!.heldQuestions![0]
    const provider = createFakeProvider('codex')
    emit({ type: 'providers-changed', sessionRevision: 1, snapshot: createFakeCatalog([{ ...provider, models: [provider.models[1]] }]) })
    session.retryHeld(id, first)
    session.changeSelection(id, { modelId: 'codex-small' })
    session.resend(id)
    expect(sent).toHaveLength(2)
    emit({ type: 'providers-changed', sessionRevision: 1, snapshot: createFakeCatalog([provider]) })
    session.changeSelection(id, { modelId: 'codex-large' })
    expect(sent).toHaveLength(2)
    session.resend(id)
    expect(sent[2]).toMatchObject({ text: '继续', permissionMode: 'auto', attachments: [picture] })
    expect(view(id)?.heldQuestions).toMatchObject([{ retryText: '继续', permissionMode: 'ask' }])
  })

  it('waits for explicit model selection if the chosen model disappears while reading the copy', async () => {
    const provider = createFakeProvider('codex')
    let finish!: () => void
    const { session, sendMessage, sent, view, emit, notes } = await openWithPicture({
      forkConversationToCli: async () => uiOk({ forked: true, originalConversationId: 'talk-1', originalUnchanged: true, forkedSessionRef: 'talk-2' }),
      getConversation: ({ conversationId }) => conversationId === 'talk-1'
        ? Promise.resolve(uiOk(createFakeConversation(conversationId)))
        : new Promise(resolve => { finish = () => resolve(uiOk(createFakeConversation(conversationId))) }),
    })
    session.open('talk-1')
    await settle()
    await session.addAttachments('talk-1', 'dialog')
    sendMessage.mockResolvedValueOnce(uiErr('CONVERSATION_IN_USE', '占用'))
    session.setText('talk-1', '看图')
    session.send('talk-1')
    await settle()
    session.setText('talk-1', '另一个问题')
    const opening = session.forkAndResend('talk-1', () => true)
    await settle()
    const replacement = { ...provider.models[0], id: 'other' }
    emit({ type: 'providers-changed', sessionRevision: 1, snapshot: createFakeCatalog([{ ...provider, models: [replacement] }]) })
    finish()
    expect(await opening).toBe('talk-2')
    expect(sent).toHaveLength(1)
    expect(view('talk-1')?.text).toBe('另一个问题')
    expect(view('talk-2')).toMatchObject({ text: '看图', attachments: [{ attachmentId: picture.attachmentId }] })
    expect(notes.at(-1)).toContain('重新选择模型')
    expect(session.choiceFor('talk-2').modelId).toBeNull()
    session.changeSelection('talk-2', { permissionId: 'ask' })
    session.send('talk-2')
    expect(sent).toHaveLength(1)
    expect(view('talk-2')?.text).toBe('看图')
    session.changeSelection('talk-2', { modelId: 'other' })
    expect(sent).toHaveLength(1)
    emit({ type: 'providers-changed', sessionRevision: 1, snapshot: createFakeCatalog([provider]) })
    session.send('talk-2')
    expect(sent).toHaveLength(1)
    emit({ type: 'providers-changed', sessionRevision: 1, snapshot: createFakeCatalog([{ ...provider, models: [replacement] }]) })
    session.changeSelection('talk-2', { modelId: 'other' })
    session.send('talk-2')
    expect(sent).toHaveLength(2)
    expect(sent[1]).toMatchObject({ conversationId: 'talk-2', text: '看图', modelId: 'other', attachments: sent[0].attachments })
  })

  it('keeps the attached question editable if the tool first reports a missing model at dispatch', async () => {
    const { session, stored, sent, view, sendMessage } = await openWithPicture({
      forkConversationToCli: async () => uiOk({ forked: true, originalConversationId: 'talk-1', originalUnchanged: true, forkedSessionRef: 'talk-2' }),
    })
    stored.set('talk-1', createFakeConversation('talk-1'))
    stored.set('talk-2', createFakeConversation('talk-2'))
    session.open('talk-1')
    await settle()
    await session.addAttachments('talk-1', 'dialog')
    sendMessage.mockResolvedValueOnce(uiErr('CONVERSATION_IN_USE', '占用')).mockResolvedValueOnce(uiErr('MODEL_UNAVAILABLE', '模型不可用'))
    session.setText('talk-1', '看图')
    session.send('talk-1')
    await settle()
    expect(await session.forkAndResend('talk-1', () => true)).toBe('talk-2')
    await settle()
    expect(view('talk-2')).toMatchObject({ text: '看图', attachments: [{ attachmentId: picture.attachmentId }], outgoing: undefined })
    expect(session.choiceFor('talk-2').modelId).toBeNull()
    session.send('talk-2')
    expect(sent).toHaveLength(2)
  })

  it('forks once, waits for the new conversation and sends only the blocked message with all its choices', async () => {
    const provider = createFakeProvider('codex', {
      skillSupport: { supported: true, invocationPrefix: '$', maxSkillsPerMessage: 2 },
      fastModeSupport: { supported: true, defaultEnabled: false, perModel: true },
    })
    const forkConversationToCli = vi.fn(async () => uiOk({ forked: true, originalConversationId: 'talk-1', originalUnchanged: true, forkedSessionRef: 'talk-2' } as const))
    let finish!: () => void
    const { session, sendMessage, sent, view } = await openWithPicture({
      listProviders: async () => uiOk(createFakeCatalog([provider])),
      forkConversationToCli,
      getConversation: ({ conversationId }) => conversationId === 'talk-1'
        ? Promise.resolve(uiOk(createFakeConversation(conversationId)))
        : new Promise((resolve) => { finish = () => resolve(uiOk(createFakeConversation(conversationId, { title: '接着聊' }))) }),
    })
    session.open('talk-1')
    await settle()
    session.connectSkills({ listForChat: async () => uiOk({ skills: [report] }) })
    await session.loadSkills('codex')
    session.toggleSkill('talk-1', report.id)
    session.changeSelection('talk-1', { modelId: 'codex-large', effortId: 'high', permissionId: 'auto', fast: true, planMode: true })
    await session.addAttachments('talk-1', 'dialog')
    sendMessage.mockResolvedValueOnce(uiErr('CONVERSATION_IN_USE', '对话正打开着'))
    sendMessage.mockReturnValueOnce(new Promise(() => undefined))
    session.setText('talk-1', '看图')
    session.send('talk-1')
    await settle()
    const opening = session.forkAndResend('talk-1', () => true)
    void session.forkAndResend('talk-1', () => true)
    session.resend('talk-1')
    await settle()
    expect(forkConversationToCli).toHaveBeenCalledTimes(1)
    expect(forkConversationToCli).toHaveBeenCalledWith({ conversationId: 'talk-1' })
    expect(sent).toHaveLength(1)
    session.setText('talk-1', '后来打的')
    session.changeSelection('talk-1', { effortId: 'medium' })
    session.send('talk-1')
    finish()
    expect(await opening).toBe('talk-2')
    expect(sent[0]).toMatchObject({ modelId: 'codex-large', reasoningEffort: 'high', permissionMode: 'auto', interactionMode: 'plan', fastMode: true, attachments: [picture], skillIds: [report.id] })
    expect(sent).toEqual([sent[0], { ...sent[0], conversationId: 'talk-2', clientRequestId: 'id-2' }])
    expect(view('talk-1')).toMatchObject({ text: '后来打的', outgoing: undefined, outgoingAttachments: undefined, outgoingSkills: undefined })
    expect(view('talk-2')).toMatchObject({ status: 'ready', detail: { title: '接着聊' }, outgoing: { text: '看图', status: { kind: 'sending' } } })
    expect(session.getState().list.items.some(({ conversationId }) => conversationId === 'talk-2')).toBe(true)
    session.resend('talk-1')
    expect(sent).toHaveLength(2)
  })

  it('takes the unsent message home when its conversation can take no more, and leaves any other unsent one where it is', async () => {
    const canUseSkills = { skillSupport: { supported: true, invocationPrefix: '$', maxSkillsPerMessage: 2 } } as const
    const { session, sendMessage, stored, view } = await openWithPicture({ listProviders: async () => uiOk(createFakeCatalog([createFakeProvider('codex', canUseSkills)])) })
    stored.set('talk-1', createFakeConversation('talk-1'))
    session.open('talk-1')
    await settle()
    session.setHomeText('首页原来的字')
    sendMessage.mockResolvedValue(uiErr('NETWORK_ERROR', '网络连接失败'))
    session.connectSkills({ listForChat: async () => uiOk({ skills: [report] }) as never })
    await session.loadSkills('codex')
    session.toggleSkill('talk-1', report.id)
    session.setText('talk-1', '看图')
    await session.addAttachments('talk-1', 'dialog')
    session.send('talk-1')
    await settle()
    session.carryUnsentHome('talk-1')
    expect(session.getState().homeText).toBe('首页原来的字')
    sendMessage.mockResolvedValue(uiErr('ATTACHMENT_LIMIT_EXCEEDED', '这个对话里的图片或内容太多'))
    session.resend('talk-1')
    await settle()
    expect(view('talk-1')?.outgoing).toMatchObject({ text: '看图', status: { kind: 'blocked', code: 'ATTACHMENT_LIMIT_EXCEEDED' } })
    session.carryUnsentHome('talk-1')
    expect(session.getState()).toMatchObject({ homeText: '看图\n首页原来的字', homeAttachments: [{ attachmentId: 'file-1' }], homeSkills: [report] })
    expect(view('talk-1')).toMatchObject({ text: '', attachments: [], skills: [], outgoing: undefined })
  })

  it('sends what was added on the home page along with the words and then lets go of it', async () => {
    const { session, sent, selectAttachments, view } = await openWithPicture()
    expect(session.getState().acceptsAttachments).toBe(true)
    await session.addAttachments(null, 'paste')
    expect(selectAttachments).toHaveBeenCalledWith({ source: 'paste', providerId: 'codex', modelId: 'codex-large', existingAttachmentIds: [] })
    session.setHomeText('看看这张图')
    await session.sendFromHome()
    expect(sent[0]).toMatchObject({ text: '看看这张图', attachments: [picture] })
    expect(session.getState().homeAttachments).toEqual([])
    expect(view('talk-1')?.attachments).toEqual([])
  })

  it('adds the good files and says which one was left out', async () => {
    const { session, selectAttachments, notes } = await openWithPicture()
    const { data } = await selectAttachments() as { data: object }
    selectAttachments.mockResolvedValueOnce(uiOk({ ...data, skippedReason: '“b.png”是空文件，没有内容。' }) as never)
    await session.addAttachments(null, 'dialog')
    expect(session.getState().homeAttachments).toEqual([picture])
    expect(notes).toEqual(['“b.png”是空文件，没有内容。'])
  })

  it('asks for text only when the model cannot look at pictures', async () => {
    const { session, selectAttachments } = await openWithPicture()
    session.changeHomeSelection({ modelId: 'codex-small' })
    await session.addAttachments(null, 'dialog')
    expect(selectAttachments).toHaveBeenCalledWith(expect.objectContaining({ allowedKinds: ['text'] }))
  })

  it('sends the same files under the same number when an unsent message is sent again', async () => {
    const { session, sent, sendMessage, view } = await openWithPicture()
    await session.addAttachments(null, 'dialog')
    session.setHomeText('看图')
    sendMessage.mockResolvedValueOnce(uiErr('BACKEND_GUARD_BLOCKED', '正在切换账号'))
    await session.sendFromHome()
    await settle()
    expect(view('talk-1')?.outgoing).toMatchObject({ status: { kind: 'unsent' }, attachments: [{ key: 'file-1' }] })
    session.resend('talk-1')
    await settle()
    expect(sent[1]).toEqual(sent[0])
  })

  it('puts an unsent message and its files back in the box when a different one is sent instead', async () => {
    const { session, sent, sendMessage, notes, start, view } = await openWithPicture()
    await session.addAttachments(null, 'dialog')
    session.setHomeText('看图')
    sendMessage.mockResolvedValueOnce(uiErr('BACKEND_GUARD_BLOCKED', '正在切换账号'))
    await session.sendFromHome()
    await settle()
    session.setText('talk-1', '先说别的')
    session.send('talk-1')
    expect(view('talk-1')).toMatchObject({ text: '看图', attachments: [picture], outgoing: { text: '先说别的', status: { kind: 'sending' } } })
    expect(notes.at(-1)).toBe('上一句未发送，已放回输入框')
    start('talk-1', 'turn-1', '先说别的')
    await settle()
    expect(sent[1]).toMatchObject({ text: '先说别的' })
    expect(sent[1]).not.toHaveProperty('attachments')
    expect(view('talk-1')).toMatchObject({ text: '看图', attachments: [picture], outgoing: undefined })
  })

  it('does not call a message unsent when it may have arrived', async () => {
    for (const failure of [async () => uiErr('SEND_UNCONFIRMED' as const, ''), async () => uiErr('ACCOUNT_SWITCHED' as const, ''), async () => { throw new Error('gone') }]) {
      const { session, sendMessage, notes, view } = await openWithPicture()
      await session.addAttachments(null, 'dialog')
      session.setHomeText('看图')
      sendMessage.mockImplementationOnce(failure)
      await session.sendFromHome()
      await settle()
      session.setText('talk-1', '先说别的')
      session.send('talk-1')
      expect(view('talk-1')).toMatchObject({ text: '看图', attachments: [picture] })
      expect(notes.at(-1)).toBe('上一句未能确认是否已发送，已放回输入框，请先查看对话再发送')
    }
  })

  it('loses neither message when the second one comes back as well', async () => {
    const { session, sendMessage, view } = await openWithPicture()
    await session.addAttachments(null, 'dialog')
    session.setHomeText('看图')
    sendMessage.mockResolvedValueOnce(uiErr('BACKEND_GUARD_BLOCKED', '')).mockResolvedValueOnce(uiErr('TURN_NOT_RUNNING', ''))
    await session.sendFromHome()
    await settle()
    session.setText('talk-1', '先说别的')
    session.send('talk-1')
    await settle()
    expect(view('talk-1')).toMatchObject({ text: '先说别的\n看图', attachments: [picture], outgoing: undefined })
  })

  it('gives the words back when the files are gone, instead of sending without them', async () => {
    const { session, sent, sendMessage, notes, view } = await openWithPicture()
    await session.addAttachments(null, 'dialog')
    session.setHomeText('看图')
    sendMessage.mockResolvedValueOnce(uiErr('ATTACHMENT_NOT_FOUND', '附件已失效，请重新添加。'))
    await session.sendFromHome()
    await settle()
    expect(view('talk-1')).toMatchObject({ text: '看图', attachments: [], outgoing: undefined })
    expect(notes).toEqual(['附件已失效，请重新添加。'])
    expect(sent).toHaveLength(1)
  })

  it('ignores a stale retry after recovering progress, without blocking the next empty turn', async () => {
    const { session, sent, stored } = await open()
    stored.set('talk-2', createFakeConversation('talk-2', { messages: [
      createFakeMessage('q1', 'turn-1', 'user', '已经做过'),
      { ...createFakeMessage('a1', 'turn-1', 'assistant', '做了一半'), status: 'failed', hasProgress: true },
      createFakeMessage('q2', 'turn-2', 'user', '还没开始'),
      { ...createFakeMessage('a2', 'turn-2', 'system', '回答失败'), status: 'failed', hasProgress: false },
    ] }))
    session.open('talk-2')
    await settle()
    session.retry('talk-2', 'turn-1')
    await settle()
    expect(sent).toEqual([])
    session.retry('talk-2', 'turn-2')
    await settle()
    expect(sent.map(input => input.text)).toEqual(['还没开始'])
  })

  it('never repeats a question without the files it came with', async () => {
    const { session, sent, notes, stored, view } = await openWithPicture()
    stored.set('talk-2', createFakeConversation('talk-2', { messages: [{ ...createFakeMessage('m', 'turn-1', 'user', '看图'), attachments: [picture] }] }))
    session.open('talk-2')
    await settle()
    session.retry('talk-2', 'turn-1')
    await settle()
    expect(sent).toEqual([])
    expect(view('talk-2')?.text).toBe('看图')
    expect(notes).toEqual(['请重新添加附件后再发送'])
  })

  it('does not let an unrelated file or one screenshot stand in for two on retry', async () => {
    const id = 'talk-2'
    const other = { ...picture, attachmentId: 'other', name: '另一张.png' }
    const second = { ...picture, attachmentId: 'second' }
    const picks = [[other], [picture], [second]]
    const { session, stored, sent, view } = await openWithPicture({
      selectAttachments: async () => uiOk({ canceled: false, added: picks.shift() ?? [], limits }),
    })
    stored.set(id, createFakeConversation(id, { messages: [{
      ...createFakeMessage('q', 'turn-1', 'user', '对比两张截图'),
      attachments: ['old-1', 'old-2'].map(attachmentId => ({ ...picture, attachmentId })),
    }] }))
    session.open(id)
    await settle()
    session.retry(id, 'turn-1')
    await session.addAttachments(id, 'dialog')
    session.send(id)
    expect(sent).toEqual([])
    session.removeAttachment(id, other.attachmentId)
    await session.addAttachments(id, 'paste')
    session.send(id)
    expect(sent).toEqual([])
    expect(view(id)?.missing).toContainEqual({ kind: 'attachment', name: picture.name })
    await session.addAttachments(id, 'paste')
    session.send(id)
    expect(sent[0]).toMatchObject({ text: '对比两张截图', attachments: [picture, second] })
  })

  async function retryPictures(names: string[], picks: NonNullable<ChatSendMessageInput['attachments']>[], providerId: 'codex' | 'claude' = 'codex') {
    const id = 'talk-2'
    const opened = await openWithPicture({
      selectAttachments: async () => uiOk({ canceled: false, added: picks.shift() ?? [], limits }),
    })
    opened.stored.set(id, createFakeConversation(id, { providerId, messages: [{
      ...createFakeMessage('q', 'turn-1', 'user', '对比原图'),
      attachments: names.map((name, index) => ({ ...picture, name, attachmentId: 'history:q:' + (index + 1) })),
    }] }))
    opened.session.open(id)
    await settle()
    opened.session.retry(id, 'turn-1')
    return { ...opened, id }
  }

  it.each(['codex', 'claude'] as const)('checks the files still in the composer after removing a partial retry for %s', async provider => {
    const first = { ...picture, name: '甲.png' }
    const second = { ...picture, name: '乙.png', attachmentId: 'second' }
    const { session, id, view, sent } = await retryPictures([first.name, second.name], [[first], [second], [first]], provider)
    await session.addAttachments(id, 'dialog')
    session.removeAttachment(id, first.attachmentId)
    expect(view(id)?.missing?.map(item => item.name)).toEqual([first.name, second.name])
    await session.addAttachments(id, 'dialog')
    session.send(id)
    expect(sent).toEqual([])
    expect(view(id)?.missing).toEqual([{ kind: 'attachment', name: first.name }])
    await session.addAttachments(id, 'dialog')
    session.send(id)
    expect(sent).toHaveLength(1)
    expect(sent[0].attachments).toEqual([first, second])
  })

  it('blocks again after removing one of two matching screenshots until explicitly dismissed', async () => {
    const second = { ...picture, attachmentId: 'second' }
    const { session, id, view, sent } = await retryPictures([picture.name, picture.name], [[picture, second]])
    await session.addAttachments(id, 'dialog')
    expect(view(id)?.missing ?? []).toEqual([])
    session.removeAttachment(id, picture.attachmentId)
    session.send(id)
    expect(sent).toEqual([])
    expect(view(id)?.missing).toEqual([{ kind: 'attachment', name: picture.name }])
    session.dismissMissing(id)
    session.send(id)
    expect(sent[0].attachments).toEqual([second])
  })

  it.each(['dialog', 'paste'] as const)('confirms a history image by its position using the existing %s selection once', async source => {
    const { session, id, view, sent } = await retryPictures(['图片'], [[picture]])
    await session.addAttachments(id, source)
    session.send(id)
    expect(sent).toEqual([])
    expect(view(id)?.missing).toEqual([{ kind: 'attachment', name: '图片' }])
    session.confirmRetryImage(id, picture.attachmentId, 0)
    session.send(id)
    expect(sent).toHaveLength(1)
    expect(sent[0].attachments).toEqual([picture])
  })

  it('never reuses an image for two positions, a removed choice or a named file', async () => {
    const named = { ...picture, name: '甲.png', attachmentId: 'named' }
    const other = { ...picture, attachmentId: 'other' }
    const text = { ...picture, kind: 'text' as const, attachmentId: 'text', name: '记录.txt' }
    const { session, id, sent, view } = await retryPictures(['图片', named.name, '图片'], [[named, text, picture], [other]])
    await session.addAttachments(id, 'dialog')
    session.confirmRetryImage(id, named.attachmentId, 0)
    session.confirmRetryImage(id, text.attachmentId, 0)
    session.confirmRetryImage(id, picture.attachmentId, 1)
    expect(view(id)?.missing).toHaveLength(2)
    session.removeAttachment(id, text.attachmentId)
    session.confirmRetryImage(id, picture.attachmentId, 2)
    session.confirmRetryImage(id, picture.attachmentId, 0)
    expect(view(id)?.missing).toHaveLength(1)
    await session.addAttachments(id, 'paste')
    session.confirmRetryImage(id, other.attachmentId, 0)
    expect(view(id)?.attachments).toEqual([other, named, picture])
    session.removeAttachment(id, other.attachmentId)
    session.confirmRetryImage(id, other.attachmentId, 0)
    session.send(id)
    expect(sent).toEqual([])
    expect(view(id)?.missing).toHaveLength(1)
  })

  it('does not adopt a pending file selection for the next draft when retrying', async () => {
    const id = 'talk-2'
    let choose!: () => void
    const { session, stored, view, sent } = await openWithPicture({
      selectAttachments: () => new Promise(resolve => { choose = () => resolve(uiOk({ canceled: false, added: [picture], limits })) }),
    })
    stored.set(id, createFakeConversation(id, { messages: [{ ...createFakeMessage('q', 'turn-1', 'user', '看图'), attachments: [picture] }] }))
    session.open(id)
    await settle()
    const adding = session.addAttachments(id, 'dialog')
    session.retry(id, 'turn-1')
    choose()
    await adding
    session.send(id)
    expect(sent).toEqual([])
    expect(view(id)).toMatchObject({ text: '', attachments: [picture] })
  })

  it('drops files chosen for somebody who has signed out meanwhile', async () => {
    let choose = (): void => undefined
    const { session } = await openWithPicture({ selectAttachments: () => new Promise((resolve) => { choose = () => resolve(uiOk({ canceled: false, added: [picture], limits })) }) })
    const adding = session.addAttachments(null, 'dialog')
    session.signIn('xm:8')
    choose()
    await adding
    expect(session.getState().homeAttachments).toEqual([])
  })
})

describe('the conversation list', () => {
  it('renames, pins and removes, and forgets the draft of what was removed', async () => {
    const { session, stored, view } = await open({
      updateConversation: async (input) => uiOk(createFakeConversation(input.conversationId, { title: input.title ?? '整理订单', pinned: input.pinned })),
      removeConversation: async ({ conversationId }) => uiOk({ conversationId, removed: true as const }),
    })
    stored.set('talk-1', createFakeConversation('talk-1'))
    session.reloadList()
    session.open('talk-1')
    await settle()
    await session.rename('talk-1', '十二月订单')
    expect(session.getState().list.items[0]).toMatchObject({ title: '十二月订单' })
    expect(view('talk-1')?.detail?.title).toBe('十二月订单')
    await session.pin('talk-1', true)
    expect(session.getState().list.items[0]?.pinned).toBe(true)
    await session.remove('talk-1')
    expect(session.getState().list.items).toEqual([])
    expect(view('talk-1')).toBeUndefined()
  })

  it('takes away a conversation that was removed elsewhere', async () => {
    const { session, stored, emit } = await open()
    stored.set('talk-1', createFakeConversation('talk-1'))
    await session.reloadList()
    emit({ type: 'conversation-removed', sessionRevision: 1, conversationId: 'talk-1' })
    expect(session.getState().list.items).toEqual([])
  })

  /** 跟主程序一样翻页：从 `cursor` 那一段往后数，找不到那一段就拒绝。 */
  async function openPaged(count: number, pinned: number[] = []) {
    const all = Array.from({ length: count }, (_, index) => createFakeConversation(`talk-${index + 1}`, {
      updatedAt: new Date(Date.UTC(2026, 0, 1) - index * 60_000).toISOString(), pinned: pinned.includes(index + 1),
    }))
    const listConversations = vi.fn(async ({ cursor, limit = 50 }: { cursor?: string; limit?: number } = {}) => {
      all.sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.updatedAt.localeCompare(a.updatedAt) || b.conversationId.localeCompare(a.conversationId))
      const start = cursor === undefined ? 0 : all.findIndex(({ conversationId }) => conversationId === cursor) + 1
      if (cursor !== undefined && start === 0) return uiErr('INVALID_INPUT', '操作未完成，请重试。') as never
      const items = all.slice(start, start + limit)
      const hasMore = start + items.length < all.length
      return uiOk({ items, hasMore, nextCursor: hasMore ? items[items.length - 1].conversationId : null }) as never
    })
    const opened = await open({
      listConversations,
      updateConversation: async ({ conversationId, pinned }) => {
        const index = all.findIndex(item => item.conversationId === conversationId)
        all[index] = { ...all[index], pinned }
        return uiOk(all[index])
      },
    })
    const remove = (id: string) => {
      all.splice(all.findIndex(({ conversationId }) => conversationId === id), 1)
      opened.emit({ type: 'conversation-removed', sessionRevision: 1, conversationId: id })
    }
    return { ...opened, all, listConversations, remove, shown: () => opened.session.getState().list.items.map(({ conversationId }) => conversationId) }
  }

  const pinnedEnds = [...Array.from({ length: 49 }, (_, i) => i + 1), 78]

  it('finds the missing page on retry after the oldest pinned conversation moves past it', async () => {
    const { session, listConversations, shown } = await openPaged(78, pinnedEnds)
    expect(session.getState().list.nextCursor).toBe('talk-78')
    listConversations.mockRejectedValueOnce(new Error('failed to read page'))
    await session.loadMore()
    await session.pin('talk-78', false)
    await session.loadMore()
    expect(listConversations).toHaveBeenCalledTimes(2)
    expect(shown()).toHaveLength(50)
    await session.loadMore('retry')
    expect(shown()).toContain('talk-64')
    expect(new Set(shown()).size).toBe(78)
    expect(shown()).toHaveLength(78)
    expect(session.getState().list.nextCursor).toBeNull()
  })

  it('keeps a pin change received during the first read when choosing the next page', async () => {
    const { session, all, emit, shown } = await openPaged(78, pinnedEnds)
    const refresh = session.reloadList()
    const updated = { ...all[49], pinned: false }
    all[49] = updated
    emit({ type: 'conversation-updated', sessionRevision: 1, conversation: updated })
    await refresh
    await session.loadMore()
    expect(shown()).toContain('talk-64')
    expect(shown()).toHaveLength(78)
  })

  it('rejects a late end of history counted from a cursor that moved while paging', async () => {
    const { session, listConversations, shown } = await openPaged(78, pinnedEnds)
    const read = listConversations.getMockImplementation()!
    let resume!: () => void
    listConversations.mockImplementationOnce(async input => {
      await new Promise<void>(resolve => { resume = resolve })
      return read(input)
    })
    const pending = session.loadMore()
    await session.pin('talk-78', false)
    resume()
    await pending
    await session.loadMore()
    expect(shown()).toContain('talk-64')
    expect(shown()).toHaveLength(78)
  })

  it('rechecks from the beginning on click when no earlier pinned row remains', async () => {
    const { session, listConversations, shown } = await openPaged(78, pinnedEnds)
    listConversations.mockRejectedValueOnce(new Error('failed to read page'))
    await session.loadMore()
    for (const number of pinnedEnds) await session.pin(`talk-${number}`, false)
    await session.loadMore()
    expect(listConversations).toHaveBeenCalledTimes(2)
    await session.loadMore('retry')
    await session.loadMore()
    expect(new Set(shown()).size).toBe(78)
    expect(shown()).toHaveLength(78)
  })

  it.each(['refresh', 'retry'])('waits for another click when the same account refresh and retry both fail (%s fails first)', async first => {
    const { session, listConversations, shown } = await openPaged(78)
    listConversations.mockRejectedValueOnce(new Error('failed to read page'))
    await session.loadMore()
    let failRetry!: () => void
    let failRefresh!: () => void
    listConversations.mockImplementationOnce(() => new Promise((_, reject) => { failRetry = () => reject(new Error('retry')) }))
    listConversations.mockImplementationOnce(() => new Promise((_, reject) => { failRefresh = () => reject(new Error('refresh')) }))
    const retry = session.loadMore('retry')
    session.signIn('xm:7')
    if (first === 'refresh') {
      failRefresh()
      await settle()
      failRetry()
    } else {
      failRetry()
      await retry
      failRefresh()
    }
    await retry
    await settle()
    await session.loadMore()
    expect(listConversations.mock.calls.map(([input]) => input?.cursor)).toEqual([undefined, 'talk-50', 'talk-50', undefined])
    expect(session.getState().list).toMatchObject({ loadingMore: false, loadMoreFailed: true, nextCursor: 'talk-50' })
    expect(shown()).toHaveLength(50)
    await session.loadMore('retry')
    expect(shown()).toHaveLength(78)
  })

  it('keeps the failed page for an explicit retry even if the end stays visible', async () => {
    const { session, all, listConversations, shown } = await openPaged(101)
    const firstPage = shown()
    listConversations.mockRejectedValueOnce(new Error('failed to read page'))
    await session.loadMore()
    expect(shown()).toEqual(firstPage)
    await session.loadMore()
    expect(listConversations).toHaveBeenCalledTimes(2)
    expect(session.getState().list).toMatchObject({ status: 'ready', nextCursor: 'talk-50', loadingMore: false, loadMoreFailed: true })

    listConversations.mockResolvedValueOnce(uiErr('INVALID_INPUT', '操作未完成，请重试。') as never)
    await Promise.all([session.loadMore('retry'), session.loadMore('retry')])
    await session.loadMore()
    expect(listConversations).toHaveBeenCalledTimes(3)
    expect(shown()).toEqual(firstPage)
    expect(session.getState().list.loadMoreFailed).toBe(true)

    await session.loadMore('retry')
    expect(listConversations.mock.calls.slice(1).map(([input]) => input?.cursor)).toEqual(['talk-50', 'talk-50', 'talk-50'])
    expect(shown()).toHaveLength(100)
    await session.loadMore()
    expect(shown()).toEqual(all.map(({ conversationId }) => conversationId))
    expect(session.getState().list.loadMoreFailed).toBeFalsy()
  })

  it.each(['before', 'during'])('ignores a page failure started %s a refresh while a newer page is pending', async (when) => {
    const { session, listConversations, shown } = await openPaged(60)
    let fail!: () => void
    let resume!: () => void
    const refresh = when === 'during' ? session.reloadList() : undefined
    listConversations.mockImplementationOnce(() => new Promise((_, reject) => { fail = () => reject(new Error('old page')) }))
    const old = session.loadMore()
    await (refresh ?? session.reloadList())
    const readPage = listConversations.getMockImplementation()!
    const pending = new Promise<void>((resolve) => { resume = resolve })
    listConversations.mockImplementationOnce(async input => {
      await pending
      return readPage(input)
    })
    const fresh = session.loadMore()
    fail()
    await old
    expect(session.getState().list.loadingMore).toBe(true)
    expect(session.getState().list.loadMoreFailed).toBeFalsy()
    await session.loadMore()
    expect(listConversations).toHaveBeenCalledTimes(4)
    resume()
    await fresh
    expect(shown()).toHaveLength(60)
  })

  it('discards a failed page after a different account signs in', async () => {
    const { session, listConversations } = await openPaged(60)
    let fail!: () => void
    listConversations.mockImplementationOnce(() => new Promise((_, reject) => { fail = () => reject(new Error('old account')) }))
    const old = session.loadMore()
    listConversations.mockResolvedValueOnce(uiOk({ items: [], nextCursor: null, hasMore: false }) as never)
    session.signIn('xm:8')
    await settle()
    fail()
    await old
    await session.loadMore('retry')
    expect(session.getState().list).toMatchObject({ status: 'ready', items: [], nextCursor: null, loadingMore: false })
    expect(session.getState().list.loadMoreFailed).toBeFalsy()
    expect(listConversations).toHaveBeenCalledTimes(3)
  })

  it('still reads the older conversations after the one paging continues from is removed', async () => {
    const { session, all, remove, shown } = await openPaged(60)
    remove('talk-50')
    remove('talk-49')
    await session.loadMore()
    expect(shown()).toEqual(all.map(({ conversationId }) => conversationId))
    expect(session.getState().list).toMatchObject({ nextCursor: null, loadingMore: false })
  })

  it('reads the list again when nothing before the removed one is left to continue from', async () => {
    const { session, all, emit, remove, shown } = await openPaged(60)
    // 最后那一段有了新消息，排到最前面，翻页还记着它。
    const last = all.splice(49, 1)[0]
    const bumped = { ...last, updatedAt: '2026-06-01T00:00:00.000Z' }
    all.unshift(bumped)
    emit({ type: 'conversation-updated', sessionRevision: 1, conversationId: bumped.conversationId, conversation: bumped } as never)
    remove('talk-50')
    await settle()
    expect(shown()).toHaveLength(50)
    await session.loadMore()
    expect(shown()).toEqual(all.map(({ conversationId }) => conversationId))
  })

  it('does not bring a conversation back when it was removed while an older page was being read', async () => {
    const { session, all, listConversations, remove, shown } = await openPaged(60)
    let finish: (() => void) | undefined
    const page = uiOk({ items: all.slice(50), hasMore: false, nextCursor: null })
    listConversations.mockImplementationOnce(() => new Promise((resolve) => { finish = () => resolve(page as never) }) as never)
    const loading = session.loadMore()
    remove('talk-55')
    finish?.()
    await loading
    expect(shown()).not.toContain('talk-55')
    await session.loadMore()
    expect(shown()).toEqual(all.map(({ conversationId }) => conversationId))
  })

  it('offers to start over only when the records themselves cannot be read', async () => {
    const listConversations = vi.fn(async () => uiErr('CONVERSATION_RECORDS_UNREADABLE', '对话记录无法读取') as never)
    const resetConversationRecords = vi.fn(async () => uiOk({ reset: true as const }))
    const { session } = await open({ listConversations, resetConversationRecords })
    expect(session.getState().list).toMatchObject({ status: 'failed', unreadable: true })
    listConversations.mockResolvedValue(uiOk({ items: [], nextCursor: null, hasMore: false }) as never)
    await session.startOver()
    expect(resetConversationRecords).toHaveBeenCalledOnce()
    expect(session.getState().list.status).toBe('ready')
  })
})
