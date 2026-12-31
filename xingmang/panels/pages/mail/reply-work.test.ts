import { describe, expect, it } from 'vitest'
import { confirmCopiedReply, createReplyWorkStore, discardReplyEdits, editDraft, readyDraft, type DraftPiece } from './reply-work'

const original = readyDraft({
  mailId: 'a', source: { instruction: '周五 联系' }, chineseMeaning: null,
  parts: [
    { kind: 'text', text: '请确认' },
    { kind: 'blank', blankId: 'date', blank: 'date', label: '日期' },
    { kind: 'blank', blankId: 'price', blank: 'price', label: '价格' },
  ],
})

describe('mail drafts at account changes', () => {
  it('accepts only the copied revision and restores other hand edits without losing pending work', () => {
    const copied = editDraft(original, [{ kind: 'text', text: '已复制' }])
    const other = editDraft(original, original.pieces.slice(1))
    const writing = { status: 'writing' } as const
    const store = createReplyWorkStore()
    store.change('a', work => ({ ...work, chosen: 'next', instruction: '下一份', requested: 'next', drafts: { copied, other, next: writing } }))
    store.change('a', work => confirmCopiedReply(work, 'copied', copied.pieces))
    expect(store.hasDraft()).toBe(true)
    const accepted = store.get('a').drafts.copied
    expect(accepted).toEqual({ ...original, pieces: copied.pieces })
    if (accepted.status !== 'ready') throw new Error('Expected a ready reply')
    const latest = editDraft(accepted, [{ kind: 'text', text: '正在修改' }])
    store.change('a', work => ({ ...work, drafts: { ...work.drafts, copied: latest } }))
    const before = store.get('a')
    expect(confirmCopiedReply(before, 'copied', copied.pieces)).toBe(before)
    store.change('a', discardReplyEdits)
    expect(store.get('a')).toEqual({ ...before, drafts: { copied: accepted, other: original, next: writing } })
    expect(store.get('a').drafts.next).toBe(writing)
    expect(store.get('a').drafts.copied).toMatchObject({ pieces: copied.pieces })
    store.change('a', work => ({ ...work, instruction: '' }))
    expect(store.hasDraft()).toBe(false)
  })

  it('checks every letter, ignoring translations and requirements already saved with the reply', () => {
    const store = createReplyWorkStore()
    store.change('b', (work) => ({ ...work, translation: { status: 'translating' }, instruction: '  ' }))
    expect(store.hasDraft()).toBe(false)
    store.change('a', (work) => ({ ...work, instruction: ' 周五  联系 ' }))
    expect(store.hasDraft()).toBe(true)
    store.change('a', (work) => ({ ...work, drafts: { 'custom:周五 联系': original } }))
    expect(store.hasDraft()).toBe(false)
    store.change('a', (work) => ({ ...work, instruction: '改成周六' }))
    expect(store.hasDraft()).toBe(true)
    store.retain(new Set(['b']))
    expect(store.hasDraft()).toBe(false)
  })

  it('detects blanks and text edits even in an unselected reply, until reverted', () => {
    const store = createReplyWorkStore()
    function change(pieces: readonly DraftPiece[]) {
      store.change('a', (work) => ({ ...work, chosen: 'option:other', drafts: { 'option:other': original, 'custom:周五 联系': editDraft(original, pieces) } }))
    }
    change(original.pieces)
    expect(store.hasDraft()).toBe(false)
    change(original.pieces.map((part) => part.kind === 'blank' && part.blankId === 'price' ? { ...part, value: '50' } : part))
    expect(store.hasDraft()).toBe(true)
    change(original.pieces.map((part) => part.kind === 'text' ? { ...part, text: '请核对' } : part))
    expect(store.hasDraft()).toBe(true)
    change(original.pieces.slice(0, -1))
    expect(store.hasDraft()).toBe(true)
    change(original.pieces.map((part) => ({ ...part })))
    expect(store.hasDraft()).toBe(false)
  })
})
