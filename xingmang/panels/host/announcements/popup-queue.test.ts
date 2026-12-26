import { describe, expect, it } from 'vitest'
import { advancePopupQueue, emptyPopupQueue, type PopupQueue, type PopupQueueAction } from './popup-queue'

function run(...actions: PopupQueueAction[]): PopupQueue {
  return actions.reduce(advancePopupQueue, emptyPopupQueue)
}

describe('announcement popup queue', () => {
  it('shows two new announcements one after the other', () => {
    // The main process names the next one while the first is still being opened.
    const opening = run({ type: 'announced', popupId: 'a' }, { type: 'announced', popupId: 'b' })
    expect(opening.currentId).toBe('a')

    const second = advancePopupQueue(opening, { type: 'finished', id: 'a' })
    expect(second.currentId).toBe('b')

    const done = [{ type: 'announced', popupId: null }, { type: 'finished', id: 'b' }] satisfies PopupQueueAction[]
    expect(done.reduce(advancePopupQueue, second)).toEqual(emptyPopupQueue)
  })

  it('keeps the one being read when nothing else is waiting', () => {
    expect(run({ type: 'announced', popupId: 'a' }, { type: 'announced', popupId: null }).currentId).toBe('a')
  })

  it('does not reopen the one that was just closed or failed to open', () => {
    const closed = run({ type: 'announced', popupId: 'a' }, { type: 'finished', id: 'a' })
    expect(closed).toEqual(emptyPopupQueue)
    expect(advancePopupQueue(closed, { type: 'announced', popupId: 'b' }).currentId).toBe('b')
  })

  it('ignores a late finish of an earlier announcement', () => {
    const second = run({ type: 'announced', popupId: 'a' }, { type: 'announced', popupId: 'b' }, { type: 'finished', id: 'a' })
    expect(advancePopupQueue(second, { type: 'finished', id: 'a' })).toBe(second)
  })
})
