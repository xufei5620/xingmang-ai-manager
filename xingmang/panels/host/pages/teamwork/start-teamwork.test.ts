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
  const starter = createTeamworkStarter({ chat: { getState: () => state, setHomeText: type }, notify })
  return { starter, calls, notify, type, text: () => state.homeText, start: (owner = 'xm:7', from: 'home' | 'teamwork' = 'home') => starter.start({ create: calls } as unknown as UiDomainApis['teamwork'], owner, from) }
}

describe('starting a teamwork from the home page', () => {
  it('honors a manual opt-out even after restoring the original words and lets the customer retry with the same ids', async () => {
    const f = fixture(async () => { throw new Error('gone') })
    const pending = f.start()
    f.type('另一个问题')
    f.starter.setHomeTeamwork(false)
    await pending
    f.starter.swapDraft()
    expect(f.text()).toBe('写周报')
    expect(f.starter.isHomeTeamworkEnabled()).toBe(false)
    f.starter.swapDraft()
    expect(f.text()).toBe('另一个问题')
    expect(f.starter.isHomeTeamworkEnabled()).toBe(false)
    f.starter.swapDraft()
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
    await f.start('xm:8', 'teamwork')
    expect(f.starter.isHomeTeamworkEnabled()).toBe(false)
  })

  it('allows just one submission across both entrances even after the draft changes', async () => {
    const f = fixture(async () => ({ ok: true }))
    const first = f.start()
    f.type('写月报')
    const second = f.start('xm:7', 'teamwork')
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
    const state = { homeText: '写周报', providerId: 'dsh', folderId: 'picked', choices: { dsh: { permissionMode: 'ask', modelId: 'old' }, codex: { permissionMode: 'ask', modelId: 'own' } } } as unknown as ChatSessionState
    const create = vi.fn(async () => ({ ok: true }))
    const starter = createTeamworkStarter({ chat: { getState: () => state, setHomeText: vi.fn() }, notify: vi.fn() })
    await starter.start({ create } as unknown as UiDomainApis['teamwork'], 'xm:7', 'home', 'codex')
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
