import { describe, expect, it, vi } from 'vitest'
import { saveBeforeLeaving, unsavedWorkOf, type UnsavedSource } from './unsaved-work'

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
