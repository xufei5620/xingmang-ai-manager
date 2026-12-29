import { describe, expect, it } from 'vitest'
import type { ChatFileChangeItem, ChatMessageRecord } from '../../../core/chat-contract'
import { collectChanges } from './work-panel'

function item(relativePath: string, changeId = relativePath): ChatFileChangeItem {
  return { changeId, relativePath, outsideProjectFolder: false, kind: 'modified', isText: true, linesAdded: 1, linesRemoved: 0, diffAvailable: true }
}

function turn(turnId: string, items: ReadonlyArray<ChatFileChangeItem>, change: { complete?: boolean; totalCount?: number } = {}): ChatMessageRecord {
  return { messageId: turnId, turnId, role: 'assistant', content: '', createdAt: '2025-12-26T06:00:00.000Z', status: 'completed', fileChanges: { turnId, items, totalCount: items.length, complete: true, ...change } }
}

describe('changed files of a conversation', () => {
  it('keeps the latest change of a file and lists the latest turn first in its own order', () => {
    const { items, complete } = collectChanges([turn('1', [item('a', 'a1'), item('b', 'b1')]), turn('2', [item('c', 'c2'), item('a', 'a2')])])
    expect(items.map(({ changeId }) => changeId)).toEqual(['c2', 'a2', 'b1'])
    expect(complete).toBe(true)
  })

  it('never hides a file outside the project behind another one of the same name', () => {
    const outside = (changeId: string) => ({ ...item('a', changeId), outsideProjectFolder: true })
    const { items } = collectChanges([turn('1', [outside('x1'), item('a', 'a1')]), turn('2', [outside('x2')])])
    expect(items.map(({ changeId }) => changeId)).toEqual(['x2', 'x1', 'a1'])
  })

  it('drops the old name on rename, even if the new name was then deleted', () => {
    const moved = { ...item('b', 'move'), previousRelativePath: 'a', kind: 'renamed' as const }
    const deleted = { ...item('b', 'end'), kind: 'deleted' as const }
    for (const changes of [[moved], [moved, deleted], [{ ...deleted, previousRelativePath: 'a' }]]) {
      const { items } = collectChanges([turn('1', [item('a')]), turn('2', changes)])
      expect(items).toEqual([changes.at(-1)])
    }
  })

  it('keeps the last write within a turn and any later creation at the former name', () => {
    const moved = { ...item('b', 'move'), previousRelativePath: 'a', kind: 'renamed' as const }
    const { items } = collectChanges([turn('1', [item('a')]), turn('2', [moved, item('b', 'last'), item('a', 'new')])])
    expect(items.map(({ changeId }) => changeId)).toEqual(['last', 'new'])
  })

  it('keeps both final files after a name swap and hides their earlier versions', () => {
    const swapped = [
      { ...item('a', 'was-b'), kind: 'renamed' as const, previousRelativePath: 'b' },
      { ...item('b', 'was-a'), kind: 'renamed' as const, previousRelativePath: 'a' },
    ]
    const earlier = turn('1', [item('a'), item('b'), item('other')])
    for (const files of [swapped, [...swapped].reverse()]) {
      expect(collectChanges([earlier, turn('2', files)]).items).toEqual([...files, item('other')])
    }
  })

  it('says so when any turn could not list everything', () => {
    expect(collectChanges([turn('1', [item('a')], { complete: false }), turn('2', [])]).complete).toBe(false)
    expect(collectChanges([turn('1', [item('a')], { totalCount: 3 })]).complete).toBe(false)
    expect(collectChanges([])).toEqual({ items: [], complete: true })
  })

  it('keeps only the confirmed name after an unconfirmed edit without changing the earlier turn', () => {
    const old = { ...item('note.txt', 'old'), hasLaterUnconfirmedEdit: true as const }
    const other = item('other.txt')
    const messages = [turn('1', [old, other]), turn('2', [], { complete: false })]
    const changes = collectChanges(messages)
    expect(changes.complete).toBe(false)
    expect(changes.items[0]).toMatchObject({ relativePath: 'note.txt', diffAvailable: false })
    expect(changes.items[0]).not.toHaveProperty('linesAdded')
    expect(changes.items[0]).not.toHaveProperty('linesRemoved')
    expect(changes.items[1]).toEqual(other)
    expect(old).toMatchObject({ diffAvailable: true, linesAdded: 1 })
    const latest = item('note.txt', 'new')
    expect(collectChanges([...messages, turn('3', [latest])]).items).toEqual([latest, other])
  })
})
