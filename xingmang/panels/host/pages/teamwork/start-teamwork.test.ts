import { describe, expect, it, vi } from 'vitest'
import type { UiDomainApis } from '../../bridge'
import { createChatSession, emptyChatState, type ChatSessionState } from '../../chat/chat-session'
import { emptyChoice, toComposerProvider, type ChatChoice } from '../../chat/provider-options'
import { createFakeBridge, createFakeProvider } from '../../fake-bridge'
import { createTeamworkStartDraftKeeper } from './start-draft'
import { createTeamworkStarter } from './start-teamwork'

type Create = UiDomainApis['teamwork']['create']

const savedDraft = { ok: true, data: null } as const

/** 分工页自己的输入框，里面已经写好了一句。 */
async function pageDraft(text = '整理资料') {
  const draft = createTeamworkStartDraftKeeper()
  draft.connect({ readStartDraft: async () => ({ ok: true, data: null }), saveStartDraft: async () => savedDraft }, vi.fn())
  await vi.waitFor(() => expect(draft.getState().reading).toBe(false))
  draft.setText(text)
  return draft
}

function fixture(create: (input: Parameters<Create>[0]) => Promise<unknown>, permissionMode: ChatChoice['permissionMode'] = 'ask', draft = createTeamworkStartDraftKeeper()) {
  const notify = vi.fn()
  const chat = createChatSession({ chat: createFakeBridge().bridge.chat, createId: () => 'id', now: () => new Date(0), notify })
  chat.setHomeText('写周报')
  const options: Partial<ChatSessionState> = { catalog: 'ready', providerId: 'codex', choices: { codex: { ...emptyChoice, permissionMode } } }
  const calls = vi.fn(create)
  const starter = createTeamworkStarter({ chat: { ...chat, getState: () => ({ ...chat.getState(), ...options }) }, draft, notify })
  return {
    starter, calls, notify, chat, options, draft, type: chat.setHomeText, text: () => chat.getState().homeText,
    start: (owner = 'xm:7', from: 'home' | 'teamwork' = 'home', coordinator?: string) => starter.start({ create: calls } as unknown as UiDomainApis['teamwork'], owner, from, coordinator),
  }
}

describe('starting a teamwork from the home page', () => {
  it('clears the submitted folder only after acceptance', async () => {
    const f = fixture(async () => ({ ok: true }))
    f.chat.selectFolder('picked')
    const pending = f.start()
    expect(f.chat.getState().folderId).toBe('picked')
    expect(f.calls.mock.calls[0][0].projectId).toBe('picked')
    const first = await pending
    expect(f.chat.getState()).toMatchObject({ homeText: '', folderId: null })
    f.type('写月报')
    const next = f.start()
    expect(f.starter.getState().home?.phase).toBe('creating')
    expect(await next).not.toBe(first)
    expect(f.calls.mock.calls[1][0].projectId).toBeNull()
  })

  it('keeps a replacement folder even when the original words are still in the composer', async () => {
    const f = fixture(async () => ({ ok: true }))
    f.chat.selectFolder('picked')
    const pending = f.start()
    f.chat.selectFolder('another')
    await pending
    expect(f.chat.getState()).toMatchObject({ homeText: '', folderId: 'another' })
  })

  it('ignores a late receipt after the account resets even with identical words and folder', async () => {
    const f = fixture(async () => ({ ok: true }))
    f.chat.selectFolder('picked')
    const pending = f.start()
    f.starter.reset()
    expect(await pending).toBeUndefined()
    expect(f.chat.getState()).toMatchObject({ homeText: '写周报', folderId: 'picked' })
    expect(f.starter.getState()).toEqual({ home: null, teamwork: null })
  })

  it('keeps the folder on refusal or an unknown outcome and retries the same request', async () => {
    for (const lost of [false, true]) {
      const f = fixture(async () => {
        if (lost) throw new Error('gone')
        return { ok: false, error: { customerMessage: '未能创建分工' } }
      })
      f.chat.selectFolder('picked')
      await f.start()
      expect(f.chat.getState()).toMatchObject({ homeText: '写周报', folderId: 'picked' })
      await f.start()
      expect(f.calls.mock.calls[1][0]).toEqual(f.calls.mock.calls[0][0])
    }
  })

  it('issues fresh ids if any submitted setting changes after a lost reply', async () => {
    const f = fixture(async () => { throw new Error('gone') })
    const choice = { ...emptyChoice, permissionMode: 'ask' } as const
    await f.start()
    f.chat.selectFolder('picked')
    await f.start()
    f.options.choices = { codex: { ...choice, permissionMode: 'auto' } }
    await f.start()
    f.options.choices = { codex: { ...choice, modelId: 'large', permissionMode: 'auto' } }
    await f.start()
    const changed = { ...choice, modelId: 'large', reasoningEffort: 'high', permissionMode: 'auto' } as const
    f.options.choices = { codex: changed, claude: changed }
    await f.start()
    await f.start('xm:7', 'home', 'claude')
    const inputs = f.calls.mock.calls.map(([input]) => input)
    expect(new Set(inputs.map(input => input.conversationId)).size).toBe(6)
    expect(new Set(inputs.map(input => input.clientRequestId)).size).toBe(6)
  })

  it('checks the live draft before submitting while a chat is starting or a folder is missing', async () => {
    const f = fixture(async () => ({ ok: true }))
    f.options.creating = true
    await f.start()
    f.options.creating = false
    f.options.homeMissing = [{ kind: 'folder', name: '工作' }]
    await f.start()
    expect(f.calls).not.toHaveBeenCalled()
    expect(f.text()).toBe('写周报')
  })

  it('honors a manual opt-out even after restoring the original words and lets the customer retry with the same ids', async () => {
    const f = fixture(async () => { throw new Error('gone') })
    const pending = f.start()
    f.type('另一个问题')
    f.starter.setHomeTeamwork(false)
    await pending
    f.starter.swapDraft('home')
    expect(f.text()).toBe('写周报')
    expect(f.starter.isHomeTeamworkEnabled()).toBe(false)
    f.starter.swapDraft('home')
    expect(f.text()).toBe('另一个问题')
    expect(f.starter.isHomeTeamworkEnabled()).toBe(false)
    f.starter.swapDraft('home')
    f.starter.setHomeTeamwork(true)
    expect(f.starter.isHomeTeamworkEnabled()).toBe(true)
    await f.start()
    expect(f.calls.mock.calls[1][0]).toEqual(f.calls.mock.calls[0][0])
  })

  it('defaults only the refused home draft to teamwork and forgets explicit choices on reset', async () => {
    const f = fixture(async () => ({ ok: false, error: { customerMessage: '未能创建分工' } }))
    f.starter.setHomeTeamwork(true)
    await f.start()
    expect(f.starter.isHomeTeamworkEnabled()).toBe(true)
    f.type('别的问题')
    expect(f.starter.isHomeTeamworkEnabled()).toBe(false)
    f.starter.setHomeTeamwork(true)
    expect(f.starter.isHomeTeamworkEnabled()).toBe(true)
    f.starter.reset()
    expect(f.starter.isHomeTeamworkEnabled()).toBe(false)
  })

  it('allows just one submission from the home composer even after the draft changes', async () => {
    const f = fixture(async () => ({ ok: true }))
    const first = f.start()
    f.type('写月报')
    const second = f.start()
    expect(f.calls).toHaveBeenCalledTimes(1)
    expect(await first).toBe(f.calls.mock.calls[0][0].conversationId)
    expect(await second).toBeUndefined()
    expect(f.text()).toBe('写月报')
    expect(await f.start()).not.toBe(f.calls.mock.calls[0][0].conversationId)
    expect(f.calls).toHaveBeenCalledTimes(2)
  })

  it('does not clear an identical draft or show a previous account’s late error after switching', async () => {
    for (const ok of [true, false]) {
      const f = fixture(async () => ok ? { ok } : { ok, error: { customerMessage: '原账号创建失败' } })
      const first = f.start('xm:7')
      const second = f.start('api:7')
      expect(f.calls).toHaveBeenCalledTimes(2)
      expect(await first).toBeUndefined()
      expect(await second).toBe(ok ? f.calls.mock.calls[1][0].conversationId : undefined)
      expect(f.notify).toHaveBeenCalledTimes(ok ? 0 : 1)
    }
  })

  it('starts with the displayed coordinator and its own settings while keeping the home choice', async () => {
    const state: ChatSessionState = {
      ...emptyChatState, homeText: '写周报', providerId: 'dsh', folderId: 'picked',
      choices: { dsh: { ...emptyChoice, permissionMode: 'ask', modelId: 'old' }, codex: { ...emptyChoice, permissionMode: 'ask', modelId: 'own' } },
    }
    const create = vi.fn(async () => ({ ok: true }))
    const starter = createTeamworkStarter({ chat: { getState: () => state, setHomeText: vi.fn(), dropFolder: vi.fn() }, draft: createTeamworkStartDraftKeeper(), notify: vi.fn() })
    await starter.start({ create } as unknown as UiDomainApis['teamwork'], 'xm:7', 'home', 'codex')
    expect(create).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ coordinatorProviderId: 'codex', modelId: 'own', text: '写周报', projectId: 'picked' }))
    expect(state.providerId).toBe('dsh')
  })

  it('clears what was sent, but keeps what the customer typed while waiting', async () => {
    const plain = fixture(async () => ({ ok: true }))
    expect(await plain.start()).toBe(plain.calls.mock.calls[0][0].conversationId)
    expect(plain.text()).toBe('')
    const typing = fixture(async () => { typing.type('写周报，还有月报'); return { ok: true } })
    typing.chat.selectFolder('picked')
    expect(await typing.start()).toBeTruthy()
    expect(typing.text()).toBe('写周报，还有月报')
    expect(typing.chat.getState().folderId).toBeNull()
  })

  it('keeps the ids while the customer looks elsewhere and types it again, but not for another account', async () => {
    const f = fixture(async () => { throw new Error('gone') })
    await f.start()
    // 去历史对话看了一眼，回来重新打同一句。
    f.type('')
    f.type('写周报')
    await f.start()
    await f.start('xm:8')
    const ids = f.calls.mock.calls.map(([input]) => input.conversationId)
    expect(ids[1]).toBe(ids[0])
    expect(ids[2]).not.toBe(ids[0])
  })

  it('uses the same ids again after a lost reply, and does not say that nothing happened', async () => {
    const f = fixture(async () => { throw new Error('gone') })
    expect(await f.start()).toBeUndefined()
    expect(f.notify).toHaveBeenCalledExactlyOnceWith('未能确认是否已开始。内容、文件夹和 AI 设置不变时，重试不会重复开始')
    expect(f.text()).toBe('写周报')
    await f.start()
    f.type('写月报')
    await f.start()
    const [first, second, third] = f.calls.mock.calls.map(([input]) => input)
    expect(second).toEqual(first)
    expect(third.conversationId).not.toBe(first.conversationId)
    expect(third.clientRequestId).not.toBe(first.clientRequestId)
  })

  it('releases the submission and keeps the same ids if the bridge throws before returning a promise', async () => {
    const f = fixture(() => { throw new Error('disconnected') })
    expect(await f.start()).toBeUndefined()
    expect(f.text()).toBe('写周报')
    expect(await f.start()).toBeUndefined()
    expect(f.calls).toHaveBeenCalledTimes(2)
    expect(f.calls.mock.calls[1][0]).toEqual(f.calls.mock.calls[0][0])
  })

  it('passes on why it was refused, and asks for a permission instead of doing nothing', async () => {
    const refused = fixture(async () => ({ ok: false, error: { customerMessage: '所选 AI 暂不可用，请更换。' } }))
    await refused.start()
    expect(refused.notify).toHaveBeenCalledExactlyOnceWith('所选 AI 暂不可用，请更换。')
    const unset = fixture(async () => ({ ok: true }), null)
    expect(await unset.start()).toBeUndefined()
    expect(unset.notify).toHaveBeenCalledExactlyOnceWith('请先选择权限')
    expect(unset.calls).not.toHaveBeenCalled()
  })
})

describe('starting a teamwork from its own page', () => {
  const picked = { folderId: 'picked', name: '项目' } as const

  it('sends its own words and folder and leaves the home composer alone', async () => {
    const draft = await pageDraft()
    const f = fixture(async () => ({ ok: true }), 'ask', draft)
    f.chat.selectFolder('home-folder')
    draft.selectFolder(picked)
    expect(await f.start('xm:7', 'teamwork')).toBe(f.calls.mock.calls[0][0].conversationId)
    expect(f.calls.mock.calls[0][0]).toMatchObject({ text: '整理资料', projectId: 'picked' })
    expect(draft.getState()).toMatchObject({ text: '', folder: null })
    expect(f.chat.getState()).toMatchObject({ homeText: '写周报', folderId: 'home-folder' })
  })

  it('lets the home composer and the page submit at the same time without mixing results', async () => {
    const draft = await pageDraft()
    const f = fixture(async ({ text }) => text === '写周报' ? { ok: false, error: { customerMessage: '未能创建分工' } } : { ok: true }, 'ask', draft)
    const [home, page] = await Promise.all([f.start(), f.start('xm:7', 'teamwork')])
    expect(home).toBeUndefined()
    expect(page).toBe(f.calls.mock.calls[1][0].conversationId)
    expect(f.starter.getState()).toMatchObject({ home: { phase: 'failed' }, teamwork: { phase: 'created' } })
    f.starter.opened('teamwork')
    expect(f.starter.isHomeTeamworkEnabled()).toBe(true)
    expect(f.text()).toBe('写周报')
  })

  it('uses the model picked on the page without changing the home default', async () => {
    const draft = await pageDraft()
    const f = fixture(async () => ({ ok: true }), 'ask', draft)
    const codex = toComposerProvider(createFakeProvider('codex'))
    const modelId = codex.models[1].id
    f.options.providers = [codex]
    draft.changeSelection(codex, { modelId })
    await f.start('xm:7', 'teamwork')
    expect(f.calls.mock.calls[0][0]).toMatchObject({ modelId, permissionMode: 'ask' })
    expect(f.options.choices?.codex.modelId).toBe(emptyChoice.modelId)
    await f.start()
    expect(f.calls.mock.calls[1][0]).not.toHaveProperty('modelId')
  })

  it('waits for the saved draft and for a lost folder to be chosen again', async () => {
    const f = fixture(async () => ({ ok: true }))
    f.draft.setText('整理资料')
    await f.start('xm:7', 'teamwork')
    expect(f.calls).not.toHaveBeenCalled()
    const draft = createTeamworkStartDraftKeeper()
    draft.connect({ readStartDraft: async () => ({ ok: true, data: { clientRequestId: 'old', text: '整理资料', folder: null, missingFolder: '工作' } }), saveStartDraft: async () => savedDraft }, vi.fn())
    await vi.waitFor(() => expect(draft.getState().missingFolder).toBe('工作'))
    const lost = fixture(async () => ({ ok: true }), 'ask', draft)
    await lost.start('xm:7', 'teamwork')
    expect(lost.calls).not.toHaveBeenCalled()
    draft.dismissMissing()
    expect(await lost.start('xm:7', 'teamwork')).toBeTruthy()
  })
})
