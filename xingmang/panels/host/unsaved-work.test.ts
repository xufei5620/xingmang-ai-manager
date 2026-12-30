import { describe, expect, it, vi } from 'vitest'
import { emptyChatState } from './chat/chat-session'
import { pendingChatDraft, saveBeforeLeaving, unsavedWorkOf, type UnsavedSource } from './unsaved-work'

function createSource(count: number) {
  const listeners = new Set<() => void>()
  let left = count
  return {
    count: () => left,
    save: vi.fn<UnsavedSource['save']>(async () => undefined),
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    listeners,
    stored() { left = 0 },
  }
}

describe('unsaved work', () => {
  it('only reopens the latest settings draft of the current account, separate from mail and boards', () => {
    const work = unsavedWorkOf({})
    const first = vi.fn()
    const next = vi.fn()
    const leave = work.trackSettingsDraft('nickname', first)
    const saved = work.trackSettingsDraft('both', next)
    leave()
    expect(work.settingsDraft).toBe('both')
    expect(work.mailDraft).toBe(false)
    expect(work.count()).toBe(0)
    unsavedWorkOf({}).resumeSettingsDraft()
    expect(next).not.toHaveBeenCalled()
    work.resumeSettingsDraft()
    expect(first).not.toHaveBeenCalled()
    expect(next).toHaveBeenCalledOnce()
    saved()
    expect(work.settingsDraft).toBeUndefined()
    work.resumeSettingsDraft()
    expect(next).toHaveBeenCalledOnce()
  })

  it('tracks mail text for one account independently of canvas and support drafts', () => {
    const work = unsavedWorkOf({})
    const changed = vi.fn()
    work.subscribe(changed)
    const releaseReply = work.trackMailDraft()
    const releaseKeyword = work.trackMailDraft()
    expect(work.mailDraft).toBe(true)
    expect(work.count()).toBe(0)
    expect(unsavedWorkOf({}).mailDraft).toBe(false)
    work.setSupportDraft('screenshot')
    releaseKeyword()
    releaseKeyword()
    expect(work.mailDraft).toBe(true)
    releaseReply()
    expect(work.mailDraft).toBe(false)
    expect(work.supportDraft).toBe('screenshot')
    expect(changed).toHaveBeenCalledTimes(3)
  })

  it('reports only unsaved text and live attachments, including a refused send', () => {
    const shot = { kind: 'image', attachmentId: 'shot', name: 'photo.png', sizeBytes: 7 } as const
    const changed = { ...emptyChatState, homeText: 'private', wordsAtRisk: true }
    expect(pendingChatDraft(changed)).toBe('text')
    expect(pendingChatDraft({ ...changed, homeAttachments: [shot] })).toBe('both')
    expect(pendingChatDraft({ ...changed, wordsAtRisk: false })).toBeUndefined()
    const waiting = {
      status: 'ready', text: '', attachments: [], skills: [], earlier: 'idle', diffs: {}, questionLog: [],
      outgoing: { text: 'hello', attachments: [], status: { kind: 'unsent' } },
      outgoingAttachments: [shot],
    } as const
    expect(pendingChatDraft({ ...emptyChatState, conversations: { a: waiting } })).toBe('attachment')
    expect(pendingChatDraft({ ...emptyChatState, conversations: { a: { ...waiting, outgoing: undefined } } })).toBeUndefined()
  })

  it('distinguishes a live held upload from skill names and restored attachment labels', () => {
    const item = { retryText: '旧问题', modelId: null, reasoningEffort: null, permissionMode: null, interactionMode: null, fastMode: null }
    const view = {
      status: 'ready', text: '', attachments: [], skills: [], earlier: 'idle', diffs: {}, questionLog: [], heldQuestions: [item],
    } as const
    const state = { ...emptyChatState, conversations: { id: view } }
    const held = { heldAttachments: () => [{ key: 'shot', name: 'file', icon: 'image' as const }] }
    expect(pendingChatDraft(state, held)).toBe('attachment')
    expect(pendingChatDraft(state, { heldAttachments: () => [{ key: 'skill:s', name: 's', icon: 'wand-sparkles' }] })).toBeUndefined()
    const restored = { ...view, heldQuestions: [{ ...item, unconfirmed: true }] }
    expect(pendingChatDraft({ ...state, conversations: { id: restored } }, held)).toBeUndefined()
  })

  it('belongs to one signed-in person and adds up what every page reported', () => {
    const scope = {}
    const work = unsavedWorkOf(scope)
    const changed = vi.fn()
    work.subscribe(changed)
    const boards = createSource(2)
    const remove = work.add(boards)
    work.add(createSource(1))
    expect(unsavedWorkOf(scope).count()).toBe(3)
    expect(unsavedWorkOf({}).count()).toBe(0)
    changed.mockClear()
    for (const listener of boards.listeners) listener()
    expect(changed).toHaveBeenCalledOnce()
    remove()
    expect(work.count()).toBe(1)
    expect(boards.listeners.size).toBe(0)
  })

  it('stores once more before leaving and says what is still left', async () => {
    const work = unsavedWorkOf({})
    expect(await saveBeforeLeaving(work)).toBe(0)
    const stored = createSource(1)
    stored.save.mockImplementation(async () => stored.stored())
    const stuck = createSource(2)
    stuck.save.mockRejectedValue(new Error('disk'))
    work.add(stored)
    work.add(stuck)
    expect(await saveBeforeLeaving(work)).toBe(2)
  })

  it('does not hold the window open when a save never comes back', async () => {
    vi.useFakeTimers()
    try {
      const work = unsavedWorkOf({})
      const hanging = createSource(1)
      hanging.save.mockReturnValue(new Promise(() => undefined))
      work.add(hanging)
      const left = saveBeforeLeaving(work, 500)
      await vi.advanceTimersByTimeAsync(500)
      expect(await left).toBe(1)
    } finally {
      vi.useRealTimers()
    }
  })
})
