import { describe, expect, it, vi } from 'vitest'
import type { UiDomainApis } from '../../bridge'
import type { ChatSessionState } from '../../chat/chat-session'
import { createTeamworkStarter } from './start-teamwork'

type Create = UiDomainApis['teamwork']['create']

function fixture(create: (input: Parameters<Create>[0]) => Promise<unknown>, permissionMode: string | null = 'ask') {
  let state = { homeText: '写周报', providerId: 'codex', folderId: null, choices: { codex: { permissionMode } } } as unknown as ChatSessionState
  const type = (homeText: string) => { state = { ...state, homeText } }
  const notify = vi.fn()
  const calls = vi.fn(create)
  const start = createTeamworkStarter({ chat: { getState: () => state, setHomeText: type }, notify })
  return { calls, notify, type, text: () => state.homeText, start: (owner = 'xm:7') => start({ create: calls } as unknown as UiDomainApis['teamwork'], owner) }
}

describe('starting a teamwork from the home page', () => {
  it('starts with the displayed coordinator and its own settings while keeping the home choice', async () => {
    const state = { homeText: '写周报', providerId: 'dsh', folderId: 'picked', choices: { dsh: { permissionMode: 'ask', modelId: 'old' }, codex: { permissionMode: 'ask', modelId: 'own' } } } as unknown as ChatSessionState
    const create = vi.fn(async () => ({ ok: true }))
    const start = createTeamworkStarter({ chat: { getState: () => state, setHomeText: vi.fn() }, notify: vi.fn() })
    await start({ create } as unknown as UiDomainApis['teamwork'], 'xm:7', 'codex')
    expect(create).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ coordinatorProviderId: 'codex', modelId: 'own', text: '写周报', projectId: 'picked' }))
    expect(state.providerId).toBe('dsh')
  })

  it('clears what was sent, but keeps what the customer typed while waiting', async () => {
    const plain = fixture(async () => ({ ok: true }))
    expect(await plain.start()).toBe(plain.calls.mock.calls[0][0].conversationId)
    expect(plain.text()).toBe('')
    const typing = fixture(async () => { typing.type('写周报，还有月报'); return { ok: true } })
    expect(await typing.start()).toBeTruthy()
    expect(typing.text()).toBe('写周报，还有月报')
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
    expect(f.notify).toHaveBeenCalledExactlyOnceWith('未能确认是否已开始。再次发送同一内容，不会重复开始')
    expect(f.text()).toBe('写周报')
    await f.start()
    f.type('写月报')
    await f.start()
    const [first, second, third] = f.calls.mock.calls.map(([input]) => input)
    expect(second).toEqual(first)
    expect(third.conversationId).not.toBe(first.conversationId)
    expect(third.clientRequestId).not.toBe(first.clientRequestId)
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
