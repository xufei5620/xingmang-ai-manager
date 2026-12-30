import { describe, expect, it } from 'vitest'
import { createReplyWorkStore, editDraft, readyDraft, type DraftPiece } from './reply-work'

const original = readyDraft({
  mailId: 'a', source: { instruction: '周五 联系' }, chineseMeaning: null,
  parts: [
    { kind: 'text', text: '请确认' },
    { kind: 'blank', blankId: 'date', blank: 'date', label: '日期' },
    { kind: 'blank', blankId: 'price', blank: 'price', label: '价格' },
  ],
})

describe('mail drafts at account changes', () => {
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
